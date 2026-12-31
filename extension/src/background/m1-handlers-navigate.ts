import type {
  Envelope,
  NavigateInput,
  NavigateOutput,
  SnapshotOutput,
  SnapshotSkipReason,
} from "../shared/generated/protocol.js";
import { buildActionDelta } from "./action-delta.js";
import type { OperationContext } from "./m3-ports.js";
import { type LeaseRecord, type OwnershipToken, PolicyError, makeProtocolError } from "./min-policy.js";
import { createNavigationWait, validateWaitUntil } from "./navigation-wait.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  capturePostActionSnapshot,
} from "./post-action-snapshot.js";
import { normalizeIncludeSnapshot, validateOptionalBoolean } from "./post-action-snapshot-validate.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers.js";
import {
  type M1SharedDeps,
  assertLeaseOwnership,
  assertRequestMutationAllowed,
  buildTabRuntimeState,
  getM4GateForEnvelope,
  originFromUrlString,
} from "./m1-handlers-shared.js";

type TrackRawFn = <T>(
  label: string,
  factory: () => Promise<T>,
  options?: { kind?: "cdp" | "navigation" | "other" },
) => Promise<T>;

type MarkProgressFn = (patch: {
  mutatingDispatched?: boolean;
  decisiveDispatched?: boolean;
}) => void;

function assertNavigateLeaseCurrent(
  deps: M1SharedDeps,
  token: OwnershipToken,
  tabId: number,
  outcome: "not_started" | "unknown",
  retryable: boolean,
  message: string,
): void {
  if (!deps.policy.isLeaseCurrent(token)) {
    throw new PolicyError(makeProtocolError("TAB_LEASE_CONFLICT", message, outcome, retryable));
  }
}

async function prepareNavigateUrls(
  deps: M1SharedDeps,
  params: NavigateInput,
): Promise<{ targetUrl: string | undefined; initialUrl: string | undefined }> {
  // Pre-navigation policy check.
  if (params.action === "goto") {
    if (typeof params.url !== "string" || params.url.trim() === "") {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "browser_navigate with action 'goto' requires a non-empty url.",
          "not_started",
          false,
        ),
      );
    }
    const check = deps.policy.checkUrlAllowed(params.url);
    if (!check.ok) {
      throw new PolicyError(check.error);
    }
    const targetUrl = check.url.href;
    let initialUrl: string | undefined;
    try {
      const currentTab = await deps.tabsApi!.get(params.tabId);
      initialUrl = getDisplayTabUrl(currentTab, "");
    } catch {
      initialUrl = undefined;
    }
    return { targetUrl, initialUrl };
  }

  const currentTab = await deps.tabsApi!.get(params.tabId);
  const initialUrl = getDisplayTabUrl(currentTab, "");
  const currentCheck = validateTabUrls(deps.policy, currentTab, true);
  if (!currentCheck.ok) {
    throw new PolicyError(currentCheck.error);
  }
  return { targetUrl: undefined, initialUrl };
}

interface NavigateGateParams {
  env: Extract<Envelope, { kind: "request" }>;
  params: NavigateInput;
  lease: LeaseRecord;
  token: OwnershipToken;
  startDocGen: string;
  navUrl: string;
  opSignal: AbortSignal;
}

async function checkNavigateApprovalGate(
  deps: M1SharedDeps,
  args: NavigateGateParams,
): Promise<void> {
  const gate = getM4GateForEnvelope(deps, args.env);
  if (!gate) return;

  const { params, lease, token, startDocGen, navUrl, opSignal } = args;
  const navOrigin = originFromUrlString(navUrl);
  const redactedUrl = deps.redactor ? deps.redactor.redactUrl(navUrl) : navUrl;
  const normalizedParamsHash = await computeNormalizedParamsHash("browser_navigate", params);
  const gateRes = await gate.checkOrConsume({
    context: "normal_lane",
    tabId: params.tabId,
    commandName: "browser_navigate",
    origin: navUrl,
    targetOrigins: [navOrigin],
    normalizedParamsHash,
    resolvedTargets: [],
    leaseGeneration: lease.leaseGeneration,
    attachmentGeneration: deps.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
    topDocumentGeneration: startDocGen,
    targetFrameDocumentGeneration: startDocGen,
    authorityRevision: deps.humanHandoff?.getTabAuthorityRevision(params.tabId) ?? 0,
    humanDetails: {
      commandName: "browser_navigate",
      context: "normal_lane",
      tabId: params.tabId,
      origin: navOrigin,
      targetOrigins: [navOrigin],
      summary: `Navigate (${params.action}) to ${redactedUrl}`,
      actionDescription: `Navigate tab ${params.tabId} (${params.action}) to ${redactedUrl}`,
    },
    redactedSummary: `Navigate (${params.action}) to ${redactedUrl}`,
  });
  if (!gateRes.ok) {
    throw new PolicyError(gateRes.error);
  }
  assertRequestMutationAllowed(deps, opSignal);
  assertNavigateLeaseCurrent(
    deps,
    token,
    params.tabId,
    "not_started",
    true,
    `Control lease for tab ${params.tabId} changed during approval.`,
  );
}

interface ExecuteNavigateActionParams {
  params: NavigateInput;
  targetUrl: string | undefined;
  initialUrl: string | undefined;
  waitUntil: "commit" | "load";
  opSignal: AbortSignal;
  remainingMs: number;
  trackRaw: TrackRawFn;
  markProgress?: MarkProgressFn;
}

async function executeNavigateAction(
  deps: M1SharedDeps,
  args: ExecuteNavigateActionParams,
): Promise<void> {
  const { params, targetUrl, initialUrl, waitUntil, opSignal, remainingMs, trackRaw, markProgress } =
    args;
  const waitHandle = createNavigationWait(
    {
      onUpdated: deps.tabsApi!.onUpdated,
      onRemoved: deps.tabsApi!.onRemoved,
      onBeforeNavigate: deps.webNavigationApi?.onBeforeNavigate,
      onCommitted: deps.webNavigationApi?.onCommitted,
      onReferenceFragmentUpdated: deps.webNavigationApi?.onReferenceFragmentUpdated,
      onHistoryStateUpdated: deps.webNavigationApi?.onHistoryStateUpdated,
      onErrorOccurred: deps.webNavigationApi?.onErrorOccurred,
    },
    params.tabId,
    waitUntil,
    opSignal,
    remainingMs,
    { action: params.action, targetUrl, initialUrl: initialUrl || undefined },
  );

  // Track navigation settlement independently from caller timeout/abort.
  const settlement = (
    waitHandle as { settlementPromise?: Promise<void>; promise: Promise<void> }
  ).settlementPromise ?? waitHandle.promise;
  const navEpoch = deps.lifecycleTracker?.markPendingNavigation(
    params.tabId,
    params.action,
    params.action === "goto" ? targetUrl : undefined,
  );
  const expectedNavEpoch = typeof navEpoch === "number" ? navEpoch : undefined;
  const trackedSettlement = trackRaw(`navigation:${params.action}`, () => settlement, {
    kind: "navigation",
  });
  void trackedSettlement.then(
    () => {
      deps.lifecycleTracker?.clearPendingNavigation(params.tabId, expectedNavEpoch);
    },
    () => {
      deps.lifecycleTracker?.clearPendingNavigation(params.tabId, expectedNavEpoch);
    },
  );

  try {
    assertRequestMutationAllowed(deps, opSignal);
    markProgress?.({ mutatingDispatched: true, decisiveDispatched: true });
    await trackRaw(
      `tabs.${params.action}`,
      () => {
        switch (params.action) {
          case "goto":
            return deps.tabsApi!.update(params.tabId, { url: targetUrl }).then(() => undefined);
          case "reload":
            return deps.tabsApi!.reload(params.tabId);
          case "back":
            return deps.tabsApi!.goBack(params.tabId);
          case "forward":
            return deps.tabsApi!.goForward(params.tabId);
        }
      },
      { kind: "other" },
    );
  } catch (err) {
    // The browser rejected starting the navigation itself; fully remove listeners.
    waitHandle.cancel();
    throw err;
  }

  try {
    await waitHandle.promise;
  } catch (err) {
    if (
      deps.tabScheduler &&
      typeof (waitHandle as { cancelCaller?: () => void }).cancelCaller === "function"
    ) {
      (waitHandle as { cancelCaller: () => void }).cancelCaller();
    } else {
      waitHandle.cancel();
    }
    throw err;
  }
}

async function finalizeNavigateResult(
  deps: M1SharedDeps,
  params: NavigateInput,
  lease: LeaseRecord,
  token: OwnershipToken,
  startDocGen: string,
  targetUrl: string | undefined,
  waitUntil: "commit" | "load",
  deadlineAt: number,
  opSignal: AbortSignal,
  ctx?: OperationContext,
): Promise<NavigateOutput> {
  assertNavigateLeaseCurrent(
    deps,
    token,
    params.tabId,
    "unknown",
    false,
    `Control lease for tab ${params.tabId} is no longer active.`,
  );

  const updatedTab = await deps.tabsApi!.get(params.tabId);
  assertNavigateLeaseCurrent(
    deps,
    token,
    params.tabId,
    "unknown",
    false,
    `Control lease for tab ${params.tabId} is no longer active.`,
  );

  // Post-navigation policy check (catches redirects and pendingUrl transitions).
  const postCheck = validateTabUrls(deps.policy, updatedTab, true);
  if (!postCheck.ok) {
    throw new PolicyError({
      ...postCheck.error,
      outcome: "completed",
    });
  }

  const finalRawUrl = getDisplayTabUrl(updatedTab, targetUrl ?? "about:blank");
  // Avoid double-bumping when an authoritative top-frame commit event already
  // incremented documentGeneration during this navigation.
  let documentGeneration = deps.policy.getDocumentGeneration(params.tabId);
  if (documentGeneration === startDocGen) {
    documentGeneration = await deps.policy.bumpDocumentGeneration(
      params.tabId,
      token.leaseGeneration,
    );
    deps.targetResolver.onDocumentNavigated(params.tabId);
  }

  let url = finalRawUrl;
  let urlTruncated: boolean | undefined;
  let title = updatedTab.title ?? "";
  let titleTruncated: boolean | undefined;
  const summary = `Navigated (${params.action}) to ${finalRawUrl}`;
  const runtimeState = buildTabRuntimeState(deps, params.tabId);
  let snapshot: SnapshotOutput | undefined;
  let snapshotSettled: boolean | undefined;
  let snapshotSkippedReason: SnapshotSkipReason | undefined;

  if (normalizeIncludeSnapshot(params.includeSnapshot)) {
    if (deps.attachmentCoordinator && deps.dialogCoordinator) {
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
        deadlineAtMs: deadlineAt,
        signal: opSignal,
        summary,
        url: finalRawUrl,
        title,
        runtimeState,
        skipSnapshotSettle: waitUntil !== "commit",
        ctx,
        estimateCandidateResponse: (candidateDelta) => ({
          v: 1,
          kind: "response",
          id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
          body: {
            status: "ok",
            result: {
              tool: "browser_navigate",
              data: { tabId: params.tabId, delta: candidateDelta },
            },
          },
        }),
      });
      if ("snapshot" in outcome) {
        snapshot = outcome.snapshot;
        snapshotSettled = outcome.snapshotSettled;
        url = outcome.snapshot.url;
        urlTruncated = outcome.snapshot.urlTruncated;
        title = outcome.snapshot.title;
        titleTruncated = outcome.snapshot.titleTruncated;
      } else {
        snapshotSkippedReason = outcome.snapshotSkippedReason;
      }
    } else {
      snapshotSkippedReason = "capture_failed";
    }
  }

  const delta = buildActionDelta({
    attachmentGeneration:
      ctx?.getAttachmentGeneration() ??
      deps.debuggerTransport.getAttachmentGeneration(params.tabId) ??
      null,
    documentGeneration,
    url,
    urlTruncated,
    title,
    titleTruncated,
    focusedRef: null,
    runtimeState: buildTabRuntimeState(deps, params.tabId),
    dialog: null,
    summary,
    redactor: deps.redactor,
    snapshot,
    snapshotSettled,
    snapshotSkippedReason,
  });

  return {
    tabId: params.tabId,
    delta,
  };
}

interface RunNavigateBodyParams {
  env: Extract<Envelope, { kind: "request" }>;
  params: NavigateInput;
  lease: LeaseRecord;
  deadlineAt: number;
  opSignal: AbortSignal;
  trackRaw: TrackRawFn;
  markProgress?: MarkProgressFn;
  ctx?: OperationContext;
}

async function runNavigateBody(
  deps: M1SharedDeps,
  args: RunNavigateBodyParams,
): Promise<NavigateOutput> {
  const { env, params, lease, deadlineAt, opSignal, trackRaw, markProgress, ctx } = args;
  const token = deps.policy.makeOwnershipToken(lease);
  const startDocGen = deps.policy.getDocumentGeneration(params.tabId);
  const waitUntil = validateWaitUntil(params.waitUntil);

  const { targetUrl, initialUrl } = await prepareNavigateUrls(deps, params);

  assertRequestMutationAllowed(deps, opSignal);
  assertNavigateLeaseCurrent(
    deps,
    token,
    params.tabId,
    "not_started",
    false,
    `Control lease for tab ${params.tabId} is no longer active.`,
  );

  // Ensure dialog observability before navigating so beforeunload dialogs are captured.
  if (deps.attachmentCoordinator) {
    await deps.attachmentCoordinator.ensureDialogObservable(params.tabId, lease, opSignal);
  }

  assertRequestMutationAllowed(deps, opSignal);
  assertNavigateLeaseCurrent(
    deps,
    token,
    params.tabId,
    "not_started",
    false,
    `Control lease for tab ${params.tabId} is no longer active.`,
  );

  // Context 4: navigate approval gate (strict mode) after ensureDialogObservable.
  await checkNavigateApprovalGate(deps, {
    env,
    params,
    lease,
    token,
    startDocGen,
    navUrl: targetUrl ?? initialUrl ?? "about:blank",
    opSignal,
  });

  const remainingMs = Math.max(10, Math.min(deps.navigationTimeoutMs, deadlineAt - deps.now()));
  await executeNavigateAction(deps, {
    params,
    targetUrl,
    initialUrl,
    waitUntil,
    opSignal,
    remainingMs,
    trackRaw,
    markProgress,
  });

  return finalizeNavigateResult(
    deps,
    params,
    lease,
    token,
    startDocGen,
    targetUrl,
    waitUntil,
    deadlineAt,
    opSignal,
    ctx,
  );
}

export async function handleNavigateCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: NavigateInput,
  signal: AbortSignal,
  deadlineAt: number,
): Promise<NavigateOutput> {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  assertRequestMutationAllowed(deps, signal);
  const lease = assertLeaseOwnership(deps, params.tabId, env);

  if (!deps.tabsApi) {
    throw new PolicyError(
      makeProtocolError("INTERNAL_ERROR", "chrome.tabs API is unavailable.", "not_started", false),
    );
  }

  if (deps.tabScheduler) {
    return deps.tabScheduler.runNormalLane(params.tabId, lease, deadlineAt, signal, (ctx) =>
      runNavigateBody(deps, {
        env,
        params,
        lease,
        deadlineAt,
        opSignal: ctx.signal,
        trackRaw: (label, factory, options) => ctx.trackRawOperation(label, factory, options),
        markProgress: (patch) => {
          if (patch.mutatingDispatched) ctx.progress.mutatingDispatched = true;
          if (patch.decisiveDispatched) ctx.progress.decisiveDispatched = true;
        },
        ctx,
      }),
    );
  }

  // Legacy fallback when no TabScheduler is wired.
  if (deps.navigatingTabs.has(params.tabId)) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Tab ${params.tabId} already has an in-flight navigation.`,
        "not_started",
        true,
      ),
    );
  }
  deps.navigatingTabs.add(params.tabId);
  try {
    return await runNavigateBody(deps, {
      env,
      params,
      lease,
      deadlineAt,
      opSignal: signal,
      trackRaw: (_label, factory) => factory(),
    });
  } finally {
    deps.navigatingTabs.delete(params.tabId);
  }
}
