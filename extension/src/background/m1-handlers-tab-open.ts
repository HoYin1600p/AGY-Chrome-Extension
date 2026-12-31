import type {
  Envelope,
  SessionLeaseInfo,
  SnapshotSkipReason,
  TabOpenInput,
  TabOpenOutput,
} from "../shared/generated/protocol.js";
import type { M1SharedDeps } from "./m1-handlers-shared.js";
import { buildTabRuntimeState } from "./m1-handlers-shared.js";
import type { OperationContext } from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import {
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  MIN_INLINE_SNAPSHOT_DEADLINE_MS,
  capturePostActionSnapshot,
} from "./post-action-snapshot.js";
import { isDialogActiveError } from "./post-action-snapshot-guards.js";
import { normalizeIncludeSnapshot, validateOptionalBoolean } from "./post-action-snapshot-validate.js";
import { getDisplayTabUrl, validateTabUrls } from "./tab-handlers-helpers.js";
import { handleTabOpen } from "./tab-handlers.js";

const INITIAL_LOAD_POLL_MS = 25;

type LoadWaitOutcome =
  | { readonly ok: true; readonly tab: chrome.tabs.Tab }
  | { readonly ok: false; readonly reason: SnapshotSkipReason };

function stripResumeCredential(
  baseLease: SessionLeaseInfo,
  liveLease?: LeaseRecord,
  fallbackAttachGen?: string,
): SessionLeaseInfo {
  return {
    attachmentGeneration: liveLease?.attachmentGeneration ?? fallbackAttachGen ?? baseLease.attachmentGeneration ?? null,
    browserSessionId: baseLease.browserSessionId,
    documentGeneration: liveLease?.documentGeneration ?? baseLease.documentGeneration ?? null,
    leaseGeneration: baseLease.leaseGeneration,
    profileId: baseLease.profileId,
    sessionHandle: baseLease.sessionHandle,
    tabId: baseLease.tabId,
  };
}

function getMatchingOriginalLease(
  deps: M1SharedDeps,
  tabId: number,
  baseLease: SessionLeaseInfo,
  env: Extract<Envelope, { kind: "request" }>,
): LeaseRecord | null {
  const live = deps.policy.getLeaseForTab(tabId);
  if (!live) return null;
  const sameOwner =
    live.leaseGeneration === baseLease.leaseGeneration &&
    live.session === baseLease.sessionHandle &&
    live.clientSessionId === env.clientSessionId &&
    (!env.connectionId || live.ownerConnectionId === env.connectionId);
  if (!sameOwner) return null;
  const current =
    typeof deps.policy.isLeaseCurrent !== "function" ||
    deps.policy.isLeaseCurrent({
      tabId,
      session: live.session,
      connectionId: live.ownerConnectionId,
      leaseGeneration: live.leaseGeneration,
    });
  return current ? live : null;
}

function checkAuthorityAndDialog(
  deps: M1SharedDeps,
  tabId: number,
  baseLease: SessionLeaseInfo,
  env: Extract<Envelope, { kind: "request" }>,
  authorityRev: number | undefined,
): SnapshotSkipReason | null {
  if (deps.dialogCoordinator?.hasActiveDialog(tabId)) return "dialog_active";
  const revChanged =
    authorityRev !== undefined &&
    deps.humanHandoff?.getTabAuthorityRevision(tabId) !== authorityRev;
  if (deps.isEffectivelyPaused() || deps.humanHandoff?.isAdmissionBlocked(tabId) || revChanged) {
    return "authority_changed";
  }
  return getMatchingOriginalLease(deps, tabId, baseLease, env) ? null : "authority_changed";
}

function isTabInitiallyLoaded(tab: chrome.tabs.Tab, requestedUrl: string): boolean {
  if (tab.status === "loading") return false;
  const displayUrl = getDisplayTabUrl(tab, "").toLowerCase();
  const req = requestedUrl.trim().toLowerCase();
  const isBareBlank = displayUrl === "" || displayUrl === "about:blank";
  return req === "" || req === "about:blank" || !isBareBlank;
}

function waitForInitialTabLoad(options: {
  readonly deps: M1SharedDeps;
  readonly tabId: number;
  readonly requestedUrl: string;
  readonly baseLease: SessionLeaseInfo;
  readonly env: Extract<Envelope, { kind: "request" }>;
  readonly authorityRev: number | undefined;
  readonly deadlineAt: number;
  readonly signal: AbortSignal;
}): Promise<LoadWaitOutcome> {
  const { deps, tabId, requestedUrl, baseLease, env, authorityRev, deadlineAt, signal } = options;
  const tabsApi = deps.tabsApi;
  if (!tabsApi) return Promise.resolve({ ok: false, reason: "capture_failed" });
  const remainingMs = deadlineAt - deps.now();
  if (remainingMs <= 0) return Promise.resolve({ ok: false, reason: "deadline_insufficient" });

  return new Promise<LoadWaitOutcome>((resolve) => {
    let settled = false;
    let sawTopCommit = false;
    const authOrCapture = (): SnapshotSkipReason =>
      checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev) ?? "capture_failed";
    const onUpdated = (id: number, _info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab): void => {
      if (id === tabId && isTabInitiallyLoaded(tab, requestedUrl)) finish({ ok: true, tab });
    };
    const onRemoved = (id: number): void => {
      if (id === tabId) finish({ ok: false, reason: "capture_failed" });
    };
    const onCommitted = (details: { tabId: number; frameId: number }): void => {
      if (details.tabId === tabId && details.frameId === 0) sawTopCommit = true;
    };
    const onError = (details: { tabId: number; frameId: number; error: string }): void => {
      if (details.tabId === tabId && details.frameId === 0 && (sawTopCommit || details.error !== "net::ERR_ABORTED")) {
        finish({ ok: false, reason: "capture_failed" });
      }
    };
    const onAbort = (): void => finish({ ok: false, reason: authOrCapture() });
    const timer = setTimeout(() => finish({ ok: false, reason: "deadline_insufficient" }), Math.max(1, remainingMs));
    const poll = setInterval(() => {
      const reason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
      if (reason) finish({ ok: false, reason });
    }, INITIAL_LOAD_POLL_MS);

    const finish = (outcome: LoadWaitOutcome): void => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      tabsApi.onUpdated?.removeListener(onUpdated);
      tabsApi.onRemoved?.removeListener(onRemoved);
      deps.webNavigationApi?.onCommitted?.removeListener(onCommitted);
      deps.webNavigationApi?.onErrorOccurred?.removeListener(onError);
      resolve(outcome);
    };

    // Subscribe to all lifecycle events BEFORE calling tabsApi.get(tabId).
    tabsApi.onUpdated?.addListener(onUpdated);
    tabsApi.onRemoved?.addListener(onRemoved);
    deps.webNavigationApi?.onCommitted?.addListener(onCommitted);
    deps.webNavigationApi?.onErrorOccurred?.addListener(onError);
    signal.addEventListener("abort", onAbort, { once: true });

    if (signal.aborted) {
      onAbort();
      return;
    }
    void tabsApi.get(tabId).then(
      (tab) => {
        if (isTabInitiallyLoaded(tab, requestedUrl)) finish({ ok: true, tab });
      },
      () => finish({ ok: false, reason: "capture_failed" }),
    );
  });
}

function mapEnrichError(err: unknown): SnapshotSkipReason {
  if (isDialogActiveError(err)) return "dialog_active";
  if (err instanceof PolicyError) {
    const code = err.protocolError.code;
    if (code === "PROTECTED_ORIGIN" || code === "OWN_ORIGIN_BLOCKED") return "blocked_origin";
    if (code === "PAUSED_BY_USER" || code === "TAB_LEASE_CONFLICT") return "authority_changed";
  }
  return "capture_failed";
}

async function prepareAndCaptureTabOpen(options: {
  readonly deps: M1SharedDeps;
  readonly env: Extract<Envelope, { kind: "request" }>;
  readonly base: TabOpenOutput;
  readonly baseLease: SessionLeaseInfo;
  readonly liveTab: chrome.tabs.Tab;
  readonly authorityRev: number | undefined;
  readonly deadlineAt: number;
  readonly laneCtx: OperationContext | undefined;
  readonly opSignal: AbortSignal;
}): Promise<TabOpenOutput> {
  const { deps, env, base, baseLease, authorityRev, deadlineAt, laneCtx, opSignal } = options;
  const tabId = baseLease.tabId;
  const skip = (snapshotSkippedReason: SnapshotSkipReason, lease = stripResumeCredential(baseLease)): TabOpenOutput => ({
    tab: base.tab,
    lease,
    snapshotSkippedReason,
  });
  const authReason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
  if (authReason) return skip(authReason);
  const matchedLease = getMatchingOriginalLease(deps, tabId, baseLease, env)!;
  const liveTab = deps.tabsApi ? await deps.tabsApi.get(tabId) : options.liveTab;
  // Enforce URL policy strictly BEFORE debugger attachment/preparation.
  if (!validateTabUrls(deps.policy, liveTab, true).ok) return skip("blocked_origin");
  if (!deps.attachmentCoordinator || !deps.dialogCoordinator) return skip("capture_failed");

  const cdp = laneCtx?.scopedCdp ?? deps.debuggerTransport;
  const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(tabId, matchedLease, cdp, opSignal);
  const freshLease = getMatchingOriginalLease(deps, tabId, baseLease, env);
  if (!freshLease) return skip("authority_changed");

  const sanitizedLease = stripResumeCredential(baseLease, freshLease, prepared.attachmentGeneration);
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
      isHandoffBlocked: deps.humanHandoff ? (id) => deps.humanHandoff!.isAdmissionBlocked(id) : undefined,
      getTabAuthorityRevision: deps.humanHandoff ? (id) => deps.humanHandoff!.getTabAuthorityRevision(id) : undefined,
      now: deps.now,
      redactor: deps.redactor,
      cdp,
      snapshotSettleConfig: deps.snapshotSettleConfig,
    },
    tabId,
    lease: freshLease,
    deadlineAtMs: deadlineAt,
    signal: opSignal,
    summary: "",
    url: getDisplayTabUrl(liveTab, base.tab.url),
    title: liveTab.title ?? base.tab.title,
    runtimeState: buildTabRuntimeState(deps, tabId),
    skipSnapshotSettle: false,
    allowNavigationFollow: false,
    authorityRevision: authorityRev,
    ctx: laneCtx,
    estimateCandidateResponse: (candidateDelta) => ({
      v: 1,
      kind: "response",
      id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
      body: {
        status: "ok",
        result: {
          tool: "browser_tab_open",
          data: {
            tab: base.tab,
            lease: sanitizedLease,
            snapshot: candidateDelta.snapshot,
            snapshotSettled: candidateDelta.snapshotSettled,
          },
        },
      },
    }),
  });
  return "snapshot" in outcome
    ? { tab: base.tab, lease: sanitizedLease, snapshot: outcome.snapshot, snapshotSettled: outcome.snapshotSettled }
    : skip(outcome.snapshotSkippedReason, sanitizedLease);
}

/**
 * Handles `browser_tab_open` with early `includeSnapshot` cross-field validation
 * and a strictly non-throwing post-create snapshot enrichment boundary.
 */
export async function handleTabOpenCommand(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" }>,
  params: TabOpenInput,
  signal: AbortSignal,
  deadlineAt?: number,
): Promise<TabOpenOutput> {
  validateOptionalBoolean(params.includeSnapshot, "includeSnapshot");
  if (params.includeSnapshot === true && params.claim === false) {
    throw new PolicyError(
      makeProtocolError(
        "INVALID_PARAMS",
        "includeSnapshot cannot be true when claim is false.",
        "not_started",
        false,
      ),
    );
  }

  const base = await handleTabOpen(deps.getTabHandlerDeps(), env, params, signal);
  if (!normalizeIncludeSnapshot(params.includeSnapshot) || !base.lease) return base;

  const baseLease = base.lease;
  const tabId = baseLease.tabId;
  const fallbackLease = stripResumeCredential(baseLease);
  const authorityRev = deps.humanHandoff?.getTabAuthorityRevision(tabId);
  const effectiveDeadlineAt = deadlineAt ?? deps.now() + deps.navigationTimeoutMs;

  try {
    if (effectiveDeadlineAt - deps.now() < MIN_INLINE_SNAPSHOT_DEADLINE_MS) {
      return { tab: base.tab, lease: fallbackLease, snapshotSkippedReason: "deadline_insufficient" };
    }
    const authReason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
    if (authReason) return { tab: base.tab, lease: fallbackLease, snapshotSkippedReason: authReason };

    const loadOutcome = await waitForInitialTabLoad({
      deps,
      tabId,
      requestedUrl: params.url,
      baseLease,
      env,
      authorityRev,
      deadlineAt: effectiveDeadlineAt,
      signal,
    });
    if (!loadOutcome.ok) return { tab: base.tab, lease: fallbackLease, snapshotSkippedReason: loadOutcome.reason };
    const matchedLease = getMatchingOriginalLease(deps, tabId, baseLease, env);
    if (!matchedLease) return { tab: base.tab, lease: fallbackLease, snapshotSkippedReason: "authority_changed" };

    const runWithLane = (laneCtx: OperationContext | undefined, opSignal: AbortSignal) =>
      prepareAndCaptureTabOpen({
        deps,
        env,
        base,
        baseLease,
        liveTab: loadOutcome.tab,
        authorityRev,
        deadlineAt: effectiveDeadlineAt,
        laneCtx,
        opSignal,
      });
    return deps.tabScheduler
      ? await deps.tabScheduler.runNormalLane(tabId, matchedLease, effectiveDeadlineAt, signal, (ctx) =>
          runWithLane(ctx, ctx.signal),
        )
      : await runWithLane(undefined, signal);
  } catch (err) {
    const reason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev) ?? mapEnrichError(err);
    return { tab: base.tab, lease: fallbackLease, snapshotSkippedReason: reason };
  }
}
