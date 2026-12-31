import type {
  Envelope,
  SessionLeaseInfo,
  SnapshotSkipReason,
  TabOpenInput,
  TabOpenOutput,
  TabRuntimeState,
  TabSummary,
} from "../shared/generated/protocol.js";
import type { M1SharedDeps } from "./m1-handlers-shared.js";
import { buildTabRuntimeState, createAbortError, isAbortError } from "./m1-handlers-shared.js";
import type { OperationContext } from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import {
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  MIN_INLINE_SNAPSHOT_DEADLINE_MS,
  capturePostActionSnapshot,
} from "./post-action-snapshot.js";
import { isDialogActiveError } from "./post-action-snapshot-guards.js";
import { normalizeIncludeSnapshot, validateOptionalBoolean } from "./post-action-snapshot-validate.js";
import { buildTabSummary, validateTabUrls } from "./tab-handlers-helpers.js";
import { handleTabOpen } from "./tab-handlers.js";

const INITIAL_LOAD_POLL_MS = 25;
const ENRICH_REPLY_RESERVE_MS = 500;
const TAB_OPEN_ENRICH_CAP_MS = 4_000;
const TAB_OPEN_INITIAL_LOAD_MAX_MS = 2_000;

type LoadWaitOutcome =
  | { readonly ok: true; readonly tab: chrome.tabs.Tab }
  | { readonly ok: false; readonly reason: SnapshotSkipReason };

function stripResumeCredential(lease: SessionLeaseInfo): SessionLeaseInfo {
  const { resumeCredential: _omitted, ...rest } = lease;
  return rest;
}

function buildReturnedLease(
  baseLease: SessionLeaseInfo,
  liveLease?: LeaseRecord,
  fallbackAttachGen?: string,
): SessionLeaseInfo {
  const lease: SessionLeaseInfo = {
    attachmentGeneration:
      liveLease?.attachmentGeneration ?? fallbackAttachGen ?? baseLease.attachmentGeneration ?? null,
    browserSessionId: baseLease.browserSessionId,
    documentGeneration: liveLease?.documentGeneration ?? baseLease.documentGeneration ?? null,
    leaseGeneration: baseLease.leaseGeneration,
    profileId: baseLease.profileId,
    sessionHandle: baseLease.sessionHandle,
    tabId: baseLease.tabId,
  };
  // Preserve ONLY the original owner's resumeCredential on the extension->host wire
  // so ClientPool can store and strip it before MCP callers see the response.
  if (baseLease.resumeCredential !== undefined) {
    lease.resumeCredential = baseLease.resumeCredential;
  }
  return lease;
}

function buildRefreshedTabSummary(
  baseTab: TabSummary,
  snapshot: Pick<TabSummary, "url" | "urlTruncated" | "title" | "titleTruncated">,
  runtimeState: TabRuntimeState,
): TabSummary {
  return {
    ...baseTab,
    runtimeState,
    url: snapshot.url,
    urlTruncated: snapshot.urlTruncated,
    title: snapshot.title,
    titleTruncated: snapshot.titleTruncated,
  };
}

function redactBlockedTabSummary(baseTab: TabSummary, runtimeState: TabRuntimeState): TabSummary {
  return {
    tabId: baseTab.tabId,
    windowId: baseTab.windowId,
    active: baseTab.active,
    controlled: baseTab.controlled,
    groupId: baseTab.groupId,
    leaseGeneration: baseTab.leaseGeneration,
    runtimeState,
    title: "",
    titleTruncated: false,
    url: "about:blank",
    urlTruncated: false,
  };
}

function sanitizeBaseTab(deps: M1SharedDeps, baseTab: TabSummary, tabId: number): TabSummary {
  const url = baseTab.url.trim();
  if (url === "" || !deps.policy.checkUrlAllowed(url).ok) {
    return redactBlockedTabSummary(baseTab, buildTabRuntimeState(deps, tabId));
  }
  return baseTab;
}

function isDeadlineAbort(signal: AbortSignal): boolean {
  const msg = signal.reason instanceof Error ? signal.reason.message : "";
  return msg.toLowerCase().includes("deadline");
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? createAbortError("Operation cancelled."));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason ?? createAbortError("Operation cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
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

function hasPendingUrl(tab: chrome.tabs.Tab): boolean {
  return typeof tab.pendingUrl === "string" && tab.pendingUrl.trim() !== "";
}

function getCommittedTabUrl(tab: chrome.tabs.Tab): string {
  return typeof tab.url === "string" ? tab.url.trim() : "";
}

function isBareBlankUrl(rawUrl: string): boolean {
  const lower = rawUrl.trim().toLowerCase();
  return lower === "" || lower === "about:blank";
}

function isTabInitiallyLoaded(tab: chrome.tabs.Tab, requestedUrl: string): boolean {
  if (tab.status !== "complete") return false;
  if (hasPendingUrl(tab)) return false;
  const committedUrl = getCommittedTabUrl(tab);
  if (committedUrl === "") return false;
  const req = requestedUrl.trim().toLowerCase();
  return req === "" || req === "about:blank" || !isBareBlankUrl(committedUrl);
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
  readonly isTimedOut: () => boolean;
}): Promise<LoadWaitOutcome> {
  const { deps, tabId, requestedUrl, baseLease, env, authorityRev, deadlineAt, signal, isTimedOut } =
    options;
  const tabsApi = deps.tabsApi;
  if (!tabsApi) return Promise.resolve({ ok: false, reason: "capture_failed" });
  const remainingMs = deadlineAt - deps.now();
  if (remainingMs <= 0) return Promise.resolve({ ok: false, reason: "deadline_insufficient" });

  return new Promise<LoadWaitOutcome>((resolve) => {
    let settled = false;
    let sawTopCommit = false;
    let navSeq = 0;

    const authOrReason = (fallback: SnapshotSkipReason): SnapshotSkipReason =>
      checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev) ?? fallback;
    const onUpdated = (id: number, _info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab): void => {
      if (id === tabId && isTabInitiallyLoaded(tab, requestedUrl)) finish({ ok: true, tab });
    };
    const onRemoved = (id: number): void => {
      if (id === tabId) finish({ ok: false, reason: "capture_failed" });
    };
    const onBeforeNavigate = (details: { tabId: number; frameId: number }): void => {
      if (details.tabId === tabId && details.frameId === 0) navSeq += 1;
    };
    const onCommitted = (details: { tabId: number; frameId: number }): void => {
      if (details.tabId === tabId && details.frameId === 0) {
        sawTopCommit = true;
        navSeq += 1;
      }
    };
    const onError = (details: { tabId: number; frameId: number; error: string }): void => {
      if (details.tabId !== tabId || details.frameId !== 0) return;
      if (sawTopCommit || details.error !== "net::ERR_ABORTED") {
        finish({ ok: false, reason: "capture_failed" });
        return;
      }
      // Pre-commit net::ERR_ABORTED (e.g. download or HTTP 204): re-read the tab
      // and finish early if no replacement navigation is pending or started.
      const seqAtAbort = navSeq;
      void tabsApi.get(tabId).then(
        (tab) => {
          if (settled || seqAtAbort !== navSeq) return;
          const auth = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
          if (auth) {
            finish({ ok: false, reason: auth });
            return;
          }
          if (!validateTabUrls(deps.policy, tab, false).ok) {
            finish({ ok: false, reason: "blocked_origin" });
            return;
          }
          if (isTabInitiallyLoaded(tab, requestedUrl)) {
            finish({ ok: true, tab });
            return;
          }
          if (tab.status !== "loading" && !hasPendingUrl(tab)) {
            finish({ ok: false, reason: "capture_failed" });
          }
        },
        () => {
          if (!settled) finish({ ok: false, reason: "capture_failed" });
        },
      );
    };
    const onAbort = (): void => {
      const fallback: SnapshotSkipReason =
        isTimedOut() || isDeadlineAbort(signal) ? "deadline_insufficient" : "capture_failed";
      finish({ ok: false, reason: authOrReason(fallback) });
    };
    const timer = setTimeout(
      () => finish({ ok: false, reason: "deadline_insufficient" }),
      Math.max(1, remainingMs),
    );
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
      deps.webNavigationApi?.onBeforeNavigate?.removeListener(onBeforeNavigate);
      deps.webNavigationApi?.onCommitted?.removeListener(onCommitted);
      deps.webNavigationApi?.onErrorOccurred?.removeListener(onError);
      resolve(outcome);
    };

    // Subscribe to all lifecycle events BEFORE calling tabsApi.get(tabId).
    tabsApi.onUpdated?.addListener(onUpdated);
    tabsApi.onRemoved?.addListener(onRemoved);
    deps.webNavigationApi?.onBeforeNavigate?.addListener(onBeforeNavigate);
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

function mapEnrichError(err: unknown, timedOut: boolean): SnapshotSkipReason {
  if (isDialogActiveError(err)) return "dialog_active";
  if (timedOut) return "deadline_insufficient";
  if (err instanceof PolicyError) {
    const code = err.protocolError.code;
    if (code === "TIMEOUT") return "deadline_insufficient";
    if (code === "PROTECTED_ORIGIN" || code === "OWN_ORIGIN_BLOCKED") return "blocked_origin";
    if (code === "PAUSED_BY_USER" || code === "TAB_LEASE_CONFLICT") return "authority_changed";
  }
  if (isAbortError(err) && err instanceof Error && err.message.toLowerCase().includes("deadline")) {
    return "deadline_insufficient";
  }
  return "capture_failed";
}

async function prepareAndCaptureTabOpen(options: {
  readonly deps: M1SharedDeps;
  readonly env: Extract<Envelope, { kind: "request" }>;
  readonly baseTab: TabSummary;
  readonly safeBaseTab: TabSummary;
  readonly baseLease: SessionLeaseInfo;
  readonly requestedUrl: string;
  readonly liveTab: chrome.tabs.Tab;
  readonly authorityRev: number | undefined;
  readonly enrichDeadlineAt: number;
  readonly isEnrichTimedOut: () => boolean;
  readonly laneCtx: OperationContext | undefined;
  readonly opSignal: AbortSignal;
}): Promise<TabOpenOutput> {
  const {
    deps,
    env,
    baseTab,
    safeBaseTab,
    baseLease,
    requestedUrl,
    authorityRev,
    enrichDeadlineAt,
    isEnrichTimedOut,
    laneCtx,
    opSignal,
  } = options;
  const tabId = baseLease.tabId;
  const fallbackLease = buildReturnedLease(baseLease);
  const skip = (
    snapshotSkippedReason: SnapshotSkipReason,
    lease: SessionLeaseInfo = fallbackLease,
  ): TabOpenOutput => ({
    tab:
      snapshotSkippedReason === "blocked_origin"
        ? redactBlockedTabSummary(baseTab, buildTabRuntimeState(deps, tabId))
        : safeBaseTab,
    lease,
    snapshotSkippedReason,
  });

  const authReason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
  if (authReason) return skip(authReason);
  const matchedLease = getMatchingOriginalLease(deps, tabId, baseLease, env)!;
  const liveTab = deps.tabsApi
    ? await raceWithSignal(deps.tabsApi.get(tabId), opSignal)
    : options.liveTab;

  // Enforce URL policy strictly BEFORE debugger attachment/preparation.
  if (!validateTabUrls(deps.policy, liveTab, true).ok) return skip("blocked_origin");
  // Recheck readiness after lane acquisition so we do not attach mid-navigation.
  if (!isTabInitiallyLoaded(liveTab, requestedUrl)) return skip("navigation_pending");
  if (isEnrichTimedOut() || enrichDeadlineAt - deps.now() < MIN_INLINE_SNAPSHOT_DEADLINE_MS) {
    return skip("deadline_insufficient");
  }
  if (!deps.attachmentCoordinator || !deps.dialogCoordinator) return skip("capture_failed");

  const cdp = laneCtx?.scopedCdp ?? deps.debuggerTransport;
  const prepared = await deps.attachmentCoordinator.ensureFullyPrepared(tabId, matchedLease, cdp, opSignal);
  const freshLease = getMatchingOriginalLease(deps, tabId, baseLease, env);
  if (!freshLease) return skip("authority_changed");
  const authAfterAttach = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
  if (authAfterAttach) return skip(authAfterAttach);

  const returnedLease = buildReturnedLease(baseLease, freshLease, prepared.attachmentGeneration);
  const estimateLease = stripResumeCredential(returnedLease);
  const liveTabSummary = deps.tabsApi
    ? buildTabSummary(liveTab, buildTabRuntimeState(deps, tabId), freshLease, deps.redactor)
    : safeBaseTab;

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
      getTabAuthorityRevision: deps.humanHandoff
        ? (id) => deps.humanHandoff!.getTabAuthorityRevision(id)
        : undefined,
      now: deps.now,
      redactor: deps.redactor,
      cdp,
      snapshotSettleConfig: deps.snapshotSettleConfig,
    },
    tabId,
    lease: freshLease,
    deadlineAtMs: enrichDeadlineAt,
    signal: opSignal,
    summary: "",
    url: liveTabSummary.url,
    title: liveTabSummary.title,
    runtimeState: liveTabSummary.runtimeState,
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
            tab: buildRefreshedTabSummary(
              liveTabSummary,
              candidateDelta.snapshot ?? candidateDelta,
              buildTabRuntimeState(deps, tabId),
            ),
            lease: estimateLease,
            snapshot: candidateDelta.snapshot,
            snapshotSettled: candidateDelta.snapshotSettled,
          },
        },
      },
    }),
  });

  if ("snapshot" in outcome) {
    return {
      tab: buildRefreshedTabSummary(
        liveTabSummary,
        outcome.snapshot,
        buildTabRuntimeState(deps, tabId),
      ),
      lease: returnedLease,
      snapshot: outcome.snapshot,
      snapshotSettled: outcome.snapshotSettled,
    };
  }
  return skip(outcome.snapshotSkippedReason, returnedLease);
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
  const fallbackLease = buildReturnedLease(baseLease);
  const safeBaseTab = sanitizeBaseTab(deps, base.tab, tabId);
  const authorityRev = deps.humanHandoff?.getTabAuthorityRevision(tabId);
  const startNow = deps.now();
  const effectiveDeadlineAt = deadlineAt ?? startNow + deps.navigationTimeoutMs;
  const enrichDeadlineAt = Math.min(
    effectiveDeadlineAt - ENRICH_REPLY_RESERVE_MS,
    startNow + TAB_OPEN_ENRICH_CAP_MS,
  );
  const skipResult = (
    snapshotSkippedReason: SnapshotSkipReason,
    lease: SessionLeaseInfo = fallbackLease,
  ): TabOpenOutput => ({
    tab:
      snapshotSkippedReason === "blocked_origin"
        ? redactBlockedTabSummary(base.tab, buildTabRuntimeState(deps, tabId))
        : safeBaseTab,
    lease,
    snapshotSkippedReason,
  });

  if (enrichDeadlineAt - startNow < MIN_INLINE_SNAPSHOT_DEADLINE_MS) {
    return skipResult("deadline_insufficient");
  }

  const enrichController = new AbortController();
  let enrichTimedOut = false;
  const onParentAbort = (): void => {
    enrichController.abort(signal.reason ?? createAbortError("Operation cancelled."));
  };
  if (signal.aborted) {
    onParentAbort();
  } else {
    signal.addEventListener("abort", onParentAbort, { once: true });
  }
  const enrichTimer = setTimeout(() => {
    enrichTimedOut = true;
    enrichController.abort(createAbortError("Enrichment deadline exceeded."));
  }, Math.max(1, enrichDeadlineAt - startNow));

  try {
    const authReason = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
    if (authReason) return skipResult(authReason);

    const loadDeadlineAt = Math.min(
      enrichDeadlineAt - MIN_INLINE_SNAPSHOT_DEADLINE_MS,
      deps.now() + TAB_OPEN_INITIAL_LOAD_MAX_MS,
    );
    const loadOutcome = await waitForInitialTabLoad({
      deps,
      tabId,
      requestedUrl: params.url,
      baseLease,
      env,
      authorityRev,
      deadlineAt: loadDeadlineAt,
      signal: enrichController.signal,
      isTimedOut: () => enrichTimedOut,
    });
    if (!loadOutcome.ok) return skipResult(loadOutcome.reason);

    const authAfterLoad = checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev);
    if (authAfterLoad) return skipResult(authAfterLoad);
    const matchedLease = getMatchingOriginalLease(deps, tabId, baseLease, env);
    if (!matchedLease) return skipResult("authority_changed");
    if (enrichTimedOut || enrichDeadlineAt - deps.now() < MIN_INLINE_SNAPSHOT_DEADLINE_MS) {
      return skipResult("deadline_insufficient");
    }

    const runWithLane = (laneCtx: OperationContext | undefined, opSignal: AbortSignal) =>
      prepareAndCaptureTabOpen({
        deps,
        env,
        baseTab: base.tab,
        safeBaseTab,
        baseLease,
        requestedUrl: params.url,
        liveTab: loadOutcome.tab,
        authorityRev,
        enrichDeadlineAt,
        isEnrichTimedOut: () => enrichTimedOut,
        laneCtx,
        opSignal,
      });
    const result = deps.tabScheduler
      ? await deps.tabScheduler.runNormalLane(
          tabId,
          matchedLease,
          enrichDeadlineAt,
          enrichController.signal,
          (ctx) => runWithLane(ctx, ctx.signal),
        )
      : await runWithLane(undefined, enrichController.signal);
    return {
      ...result,
      tab: {
        ...result.tab,
        runtimeState: buildTabRuntimeState(deps, tabId),
      },
    };
  } catch (err) {
    const reason =
      checkAuthorityAndDialog(deps, tabId, baseLease, env, authorityRev) ??
      mapEnrichError(err, enrichTimedOut);
    return skipResult(reason);
  } finally {
    clearTimeout(enrichTimer);
    signal.removeEventListener("abort", onParentAbort);
  }
}
