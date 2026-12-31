import { PROTOCOL_VERSION_MAX } from "../shared/generated/limits.js";
import type {
  ActiveDialogEntry,
  DialogInput,
  DialogOutput,
  Envelope,
  SnapshotOutput,
  SnapshotSkipReason,
  StatusOutput,
  TabSummary,
} from "../shared/generated/protocol.js";
import { buildActionDelta } from "./action-delta.js";
import type { RequesterContext } from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  DIALOG_LANE_WAIT_MS,
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  capturePostActionSnapshot,
  capturePreActionNavState,
} from "./post-action-snapshot.js";
import { readTabWithAbort } from "./post-action-snapshot-guards.js";
import { normalizeIncludeSnapshot, validateOptionalBoolean } from "./post-action-snapshot-validate.js";

const DIALOG_META_READ_CAP_MS = 500;
import { buildTabSummary, getDisplayTabUrl, validateTabUrls } from "./tab-handlers.js";
import {
  type M1SharedDeps,
  assertLeaseOwnership,
  assertOperationAllowedForHandoff,
  assertRequestMutationAllowed,
  assertRequestNotPaused,
  buildTabRuntimeState,
  getM4GateForEnvelope,
  makeRequesterContext,
  originFromUrlString,
} from "./m1-handlers-shared.js";

async function resolveDialogOriginPolicy(
  deps: M1SharedDeps,
  params: DialogInput,
): Promise<string> {
  // On a tab without a populated frame tree, verify top-level tab URL policy before handling.
  if (!(deps.targetResolver.hasFrameTree?.(params.tabId) ?? false) && deps.tabsApi) {
    let tab: chrome.tabs.Tab;
    try {
      tab = await deps.tabsApi.get(params.tabId);
    } catch {
      throw new PolicyError(
        makeProtocolError(
          "TAB_NOT_FOUND",
          `Tab ${params.tabId} was not found.`,
          "not_started",
          false,
        ),
      );
    }
    const urlCheck = validateTabUrls(deps.policy, tab, true);
    if (!urlCheck.ok) {
      throw new PolicyError(urlCheck.error);
    }
    return getDisplayTabUrl(tab, "about:blank");
  }
  return "about:blank";
}

async function checkDialogApprovalGate(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: DialogInput,
  lease: LeaseRecord,
  requester: RequesterContext,
  initialOriginUrl: string,
  signal: AbortSignal,
): Promise<void> {
  const gate = getM4GateForEnvelope(deps, env);
  if (!gate || !deps.dialogCoordinator) return;

  let dialogOriginUrl = initialOriginUrl;
  const activeDialogInfo = deps.dialogCoordinator.getDialogInfoForRequester(
    params.tabId,
    requester,
  );
  if (activeDialogInfo?.url) {
    dialogOriginUrl = activeDialogInfo.url;
  } else if (dialogOriginUrl === "about:blank" && deps.tabsApi) {
    try {
      const tab = await deps.tabsApi.get(params.tabId);
      dialogOriginUrl = getDisplayTabUrl(tab, "about:blank");
    } catch {
      // Best-effort metadata fetch.
    }
  }
  const origin = originFromUrlString(dialogOriginUrl);
  const redactedOrigin = deps.redactor ? deps.redactor.redactUrl(origin) : origin;
  const normalizedParamsHash = await computeNormalizedParamsHash("browser_dialog", params);
  const gateRes = await gate.checkOrConsume({
    context: "dialog_control",
    tabId: params.tabId,
    commandName: "browser_dialog",
    origin: dialogOriginUrl,
    targetOrigins: [origin],
    normalizedParamsHash,
    resolvedTargets: [],
    leaseGeneration: lease.leaseGeneration,
    attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
    topDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
    targetFrameDocumentGeneration: deps.policy.getDocumentGeneration(params.tabId),
    authorityRevision: deps.humanHandoff?.getTabAuthorityRevision(params.tabId) ?? 0,
    dialogGeneration: params.dialogGeneration,
    humanDetails: {
      commandName: "browser_dialog",
      context: "dialog_control",
      tabId: params.tabId,
      origin: redactedOrigin,
      targetOrigins: [redactedOrigin],
      summary: `${params.action === "accept" ? "Accept" : "Dismiss"} ${activeDialogInfo?.dialogType ?? "browser"} dialog on ${redactedOrigin}`,
      actionDescription: `Handle active JavaScript dialog (${params.action})`,
      dialogType: activeDialogInfo?.dialogType,
    },
    redactedSummary: `${params.action === "accept" ? "Accept" : "Dismiss"} dialog on ${redactedOrigin}`,
  });
  if (!gateRes.ok) {
    throw new PolicyError(gateRes.error);
  }
  assertRequestMutationAllowed(deps, signal);
  assertOperationAllowedForHandoff(deps, params.tabId, "browser_dialog");
  assertLeaseOwnership(deps, params.tabId, env);
}

async function fetchDialogTabMetadata(
  policy: M1SharedDeps["policy"],
  tabsApi: M1SharedDeps["tabsApi"],
  tabId: number,
  fallback: { readonly url: string; readonly title: string },
  signal?: AbortSignal,
  remainingMs?: number,
): Promise<{ readonly url: string; readonly title: string; readonly blocked: boolean }> {
  if (!tabsApi) {
    return { ...fallback, blocked: false };
  }
  if (signal?.aborted || (remainingMs !== undefined && remainingMs <= 0)) {
    return { ...fallback, blocked: false };
  }
  const readController = new AbortController();
  const onParentAbort = (): void => readController.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const timeoutMs =
    remainingMs !== undefined
      ? Math.min(DIALOG_META_READ_CAP_MS, remainingMs)
      : DIALOG_META_READ_CAP_MS;
  const timer = setTimeout(() => readController.abort(), timeoutMs);
  try {
    const readRes = await readTabWithAbort(tabsApi, tabId, readController.signal);
    if (readRes.aborted) {
      return { ...fallback, blocked: false };
    }
    if (!readRes.tab || !validateTabUrls(policy, readRes.tab, true).ok) {
      return { ...fallback, blocked: true };
    }
    return {
      url: getDisplayTabUrl(readRes.tab, fallback.url),
      title: readRes.tab.title ?? fallback.title,
      blocked: false,
    };
  } catch {
    // Best-effort metadata fetch; never attach debugger.
    return { ...fallback, blocked: false };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

export async function handleDialogCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: DialogInput,
  signal: AbortSignal,
  deadlineAt?: number,
): Promise<DialogOutput> {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  assertRequestNotPaused(deps);
  assertOperationAllowedForHandoff(deps, params.tabId, "browser_dialog");
  if (!deps.dialogCoordinator) {
    throw new PolicyError(
      makeProtocolError(
        "INTERNAL_ERROR",
        "Dialog coordinator is not configured.",
        "not_started",
        false,
      ),
    );
  }
  const lease = assertLeaseOwnership(deps, params.tabId, env);
  const requester = makeRequesterContext(env);
  const dialogOriginUrl = await resolveDialogOriginPolicy(deps, params);

  // Context 3: dialog control-lane approval gate (strict mode) while dialog is active.
  await checkDialogApprovalGate(deps, env, params, lease, requester, dialogOriginUrl, signal);

  const wantSnapshot = normalizeIncludeSnapshot(params.includeSnapshot);
  const allowNavigationFollow = params.action === "accept";
  const preActionNavState =
    wantSnapshot && allowNavigationFollow
      ? capturePreActionNavState(
          {
            policy: deps.policy,
            targetResolver: deps.targetResolver,
            lifecycleTracker: deps.lifecycleTracker,
            now: deps.now,
          },
          params.tabId,
          deps.policy.getDocumentGeneration(params.tabId),
        )
      : undefined;
  const authorityRevision = deps.humanHandoff?.getTabAuthorityRevision(params.tabId);

  const result = await deps.dialogCoordinator.handleDialog(
    params.tabId,
    params,
    lease,
    requester,
    signal,
  );

  const effectiveDeadlineAt = deadlineAt ?? deps.now() + deps.navigationTimeoutMs;
  const approvedFallbackMeta = { url: dialogOriginUrl, title: "" };
  const fetchedMeta = await fetchDialogTabMetadata(
    deps.policy,
    deps.tabsApi,
    params.tabId,
    approvedFallbackMeta,
    signal,
    effectiveDeadlineAt - deps.now(),
  );
  let url = fetchedMeta.url;
  let title = fetchedMeta.title;
  let urlTruncated: boolean | undefined;
  let titleTruncated: boolean | undefined;

  // Re-check requester authorization after awaiting metadata fetch so follow-up
  // dialog disclosure always matches current lease/origin policy.
  let followUpDialog = deps.dialogCoordinator.getDialogInfoForRequester(
    params.tabId,
    requester,
  );

  let summary = followUpDialog
    ? `Dialog ${result.accepted ? "accepted" : "dismissed"}; follow-up dialog opened`
    : `Dialog ${result.accepted ? "accepted" : "dismissed"}`;

  let snapshot: SnapshotOutput | undefined;
  let snapshotSettled: boolean | undefined;
  let snapshotSkippedReason: SnapshotSkipReason | undefined;

  if (wantSnapshot) {
    if (followUpDialog) {
      snapshotSkippedReason = "dialog_active";
    } else if (deps.attachmentCoordinator && deps.dialogCoordinator) {
      const outcome = await capturePostActionSnapshot({
        deps: {
          policy: deps.policy,
          tabsApi: deps.tabsApi,
          targetResolver: deps.targetResolver,
          attachmentCoordinator: deps.attachmentCoordinator,
          dialogCoordinator: deps.dialogCoordinator,
          lifecycleTracker: deps.lifecycleTracker,
          scheduler: deps.tabScheduler,
          isPaused: deps.isEffectivelyPaused,
          isHandoffBlocked: deps.humanHandoff
            ? (tId) => deps.humanHandoff!.isAdmissionBlocked(tId)
            : undefined,
          getTabAuthorityRevision: deps.humanHandoff
            ? (tId) => deps.humanHandoff!.getTabAuthorityRevision(tId)
            : undefined,
          now: deps.now,
          redactor: deps.redactor,
          cdp: deps.debuggerTransport,
          snapshotSettleConfig: deps.snapshotSettleConfig,
        },
        tabId: params.tabId,
        lease,
        deadlineAtMs: effectiveDeadlineAt,
        signal,
        summary,
        url,
        title,
        runtimeState: buildTabRuntimeState(deps, params.tabId),
        acquireNormalLane: true,
        laneWaitMs: DIALOG_LANE_WAIT_MS,
        allowNavigationFollow,
        preActionNavState,
        authorityRevision,
        estimateCandidateResponse: (candidateDelta) => ({
          v: 1,
          kind: "response",
          id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
          body: {
            status: "ok",
            result: {
              tool: "browser_dialog",
              data: {
                tabId: params.tabId,
                dialogGeneration: result.dialogGeneration,
                handled: result.handled,
                delta: candidateDelta,
              },
            },
          },
        }),
      });
      if ("snapshot" in outcome) {
        snapshot = outcome.snapshot;
        snapshotSettled = outcome.snapshotSettled;
        url = snapshot.url;
        urlTruncated = snapshot.urlTruncated;
        title = snapshot.title;
        titleTruncated = snapshot.titleTruncated;
      } else {
        snapshotSkippedReason = outcome.snapshotSkippedReason;
        if (snapshotSkippedReason === "blocked_origin" || fetchedMeta.blocked) {
          url = approvedFallbackMeta.url;
          title = approvedFallbackMeta.title;
        }
      }
      followUpDialog = deps.dialogCoordinator.getDialogInfoForRequester(
        params.tabId,
        requester,
      );
      summary = followUpDialog
        ? `Dialog ${result.accepted ? "accepted" : "dismissed"}; follow-up dialog opened`
        : `Dialog ${result.accepted ? "accepted" : "dismissed"}`;
    } else {
      snapshotSkippedReason = "capture_failed";
    }
  }

  const delta = buildActionDelta({
    attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
    documentGeneration: deps.policy.getDocumentGeneration(params.tabId),
    url,
    urlTruncated,
    title,
    titleTruncated,
    focusedRef: null,
    runtimeState: buildTabRuntimeState(deps, params.tabId),
    dialog: followUpDialog,
    summary,
    redactor: deps.redactor,
    snapshot,
    snapshotSettled,
    snapshotSkippedReason,
  });

  return {
    tabId: params.tabId,
    dialogGeneration: result.dialogGeneration,
    handled: result.handled,
    delta,
  };
}

export async function handleStatusCommand(
  deps: M1SharedDeps,
  requester: RequesterContext = {},
): Promise<StatusOutput> {
  const identity = deps.getIdentity();
  const hostGeneration = deps.getHostGeneration();
  const leases = deps.policy.listLeases();
  const controlledTabs: TabSummary[] = [];

  if (deps.tabsApi) {
    for (const lease of leases) {
      try {
        const tab = await deps.tabsApi.get(lease.tabId);
        controlledTabs.push(
          buildTabSummary(tab, buildTabRuntimeState(deps, lease.tabId), lease, deps.redactor),
        );
      } catch {
        // Tab may have just closed before reconciliation ran.
      }
    }
  }

  const activeDialogs: ActiveDialogEntry[] = [];
  if (deps.dialogCoordinator) {
    // Ensure requester-aware authorization runs through DialogCoordinator (never attaches debugger).
    const allowedDialogs = deps.dialogCoordinator.listActiveDialogsForRequester(requester);
    const allowedByGen = new Set(allowedDialogs.map((d) => d.dialogGeneration));
    for (const lease of leases) {
      const info = deps.dialogCoordinator.getDialogInfoForRequester(lease.tabId, requester);
      if (info && allowedByGen.has(info.dialogGeneration)) {
        activeDialogs.push({ tabId: lease.tabId, dialog: info });
      }
    }
  } else {
    activeDialogs.push(...deps.getActiveDialogs());
  }

  const connected = deps.isConnected();
  const profileLabel = identity.profileLabel ?? null;
  const pendingApprovals = deps.approvalStore
    ? deps.approvalStore.listPendingForClient(requester.clientSessionId ?? "")
    : deps.getPendingApprovals();

  return {
    activeDialogs,
    activeProfileId: identity.profileId,
    autonomyMode: deps.getAutonomyMode(),
    browserSessionId: identity.browserSessionId,
    connected,
    controlledTabs,
    hostGeneration,
    instanceId: identity.instanceId,
    paused: deps.isEffectivelyPaused(),
    pendingApprovals,
    profileId: identity.profileId,
    profileLabel,
    profiles: [
      {
        browserName: "chrome",
        browserSessionId: identity.browserSessionId,
        connected,
        extensionVersion: identity.extensionVersion ?? "0.1.4",
        hostGeneration: hostGeneration ?? "0",
        isDefault: true,
        profileId: identity.profileId,
        profileLabel,
      },
    ],
    protocolVersion: PROTOCOL_VERSION_MAX,
  };
}
