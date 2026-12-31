import type { DocumentGeneration, SnapshotSkipReason } from "../shared/generated/protocol.js";
import type { LifecycleTrackerPort } from "./m3-ports.js";
import type { MinPolicy } from "./min-policy.js";
import {
  type BaselineFence,
  type PostActionSnapshotDeps,
  checkIdentityFence,
  getLiveDocGen,
} from "./post-action-snapshot-guards.js";

export const NAV_AUTO_FOLLOW_MAX_MS = 1_800;
export const POST_ACTION_PIPELINE_MAX_MS = 4_000;
const FOLLOW_AUTHORITY_POLL_MS = 25;
const IDLE_FALLBACK_DEBOUNCE_MS = 50;

export interface PreActionNavState {
  readonly loaderId: string | null;
  readonly docGen: DocumentGeneration;
  readonly navRev: number | undefined;
  readonly dispatchTs: number;
}

export interface PreActionNavSource {
  readonly policy: MinPolicy;
  readonly targetResolver: { getTabNavRevision?(tabId: number): number };
  readonly lifecycleTracker?: Pick<LifecycleTrackerPort, "getCurrentLoaderId">;
  readonly now?: () => number;
}

export type FollowPendingNavigationOutcome =
  | { readonly kind: "followed"; readonly docGen: DocumentGeneration; readonly navRev: number | undefined }
  | { readonly kind: "idle_fallback"; readonly docGen: DocumentGeneration; readonly navRev: number | undefined }
  | { readonly kind: "skip"; readonly reason: SnapshotSkipReason };

/**
 * Captures pre-dispatch document identity without marking speculative pending
 * navigation state.
 */
export function capturePreActionNavState(
  source: PreActionNavSource,
  tabId: number,
  fallbackDocGen: DocumentGeneration,
): PreActionNavState {
  const nowFn = source.now ?? Date.now;
  return {
    loaderId: source.lifecycleTracker?.getCurrentLoaderId(tabId) ?? null,
    docGen: getLiveDocGen(source.policy, tabId, fallbackDocGen),
    navRev: source.targetResolver.getTabNavRevision?.(tabId),
    dispatchTs: nowFn(),
  };
}

/**
 * Checks whether top-frame navigation state has drifted from the captured
 * baseline fence (used to abort DOM settle early when a navigation begins).
 */
export function hasNavigationDrift(
  deps: PostActionSnapshotDeps,
  fence: BaselineFence,
): boolean {
  return (
    Boolean(deps.lifecycleTracker?.hasUnresolvedNavigation(fence.tabId)) ||
    getLiveDocGen(deps.policy, fence.tabId, fence.docGen) !== fence.docGen ||
    (fence.navRev !== undefined &&
      deps.targetResolver.getTabNavRevision !== undefined &&
      deps.targetResolver.getTabNavRevision(fence.tabId) !== fence.navRev)
  );
}

function hasQualifyingTransition(
  deps: PostActionSnapshotDeps,
  tabId: number,
  pre: PreActionNavState,
  resultLoaderId: string | null,
): boolean {
  const liveDocGen = getLiveDocGen(deps.policy, tabId, pre.docGen);
  if (liveDocGen !== pre.docGen) {
    return true;
  }
  const liveNavRev = deps.targetResolver.getTabNavRevision?.(tabId);
  if (pre.navRev !== undefined && liveNavRev !== undefined && liveNavRev !== pre.navRev) {
    return true;
  }
  const liveLoaderId = resultLoaderId ?? deps.lifecycleTracker?.getCurrentLoaderId(tabId) ?? null;
  return liveLoaderId !== null && liveLoaderId !== pre.loaderId;
}

function evaluateFollowLoadResult(options: {
  readonly deps: PostActionSnapshotDeps;
  readonly fence: BaselineFence;
  readonly preState: PreActionNavState;
  readonly loadRes: { readonly satisfied: boolean; readonly loaderId: string | null };
  readonly abortReason: SnapshotSkipReason | null;
}): FollowPendingNavigationOutcome {
  const { deps, fence, preState, loadRes, abortReason } = options;
  const postReason = checkIdentityFence(deps, fence);
  if (postReason !== null) {
    return { kind: "skip", reason: postReason };
  }
  const liveDocGen = getLiveDocGen(deps.policy, fence.tabId, preState.docGen);
  const liveNavRev = deps.targetResolver.getTabNavRevision?.(fence.tabId);
  const isIdleSameDoc =
    !deps.lifecycleTracker?.hasUnresolvedNavigation(fence.tabId) &&
    liveDocGen === preState.docGen;
  if (loadRes.satisfied) {
    if (abortReason !== null && abortReason !== "navigation_pending") {
      return { kind: "skip", reason: abortReason };
    }
    if (hasQualifyingTransition(deps, fence.tabId, preState, loadRes.loaderId)) {
      return { kind: "followed", docGen: liveDocGen, navRev: liveNavRev };
    }
    return isIdleSameDoc
      ? { kind: "idle_fallback", docGen: liveDocGen, navRev: liveNavRev }
      : { kind: "skip", reason: "navigation_pending" };
  }
  // Authoritative aborts (dialog, authority loss, caller cancel, hard deadline) win.
  if (abortReason !== null && abortReason !== "navigation_pending") {
    return { kind: "skip", reason: abortReason };
  }
  // Evaluate verified same-doc idle BEFORE timer-originated `navigation_pending` so
  // download/204 stop-only aborts always resolve cleanly as idle fallback.
  if (isIdleSameDoc) {
    return { kind: "idle_fallback", docGen: liveDocGen, navRev: liveNavRev };
  }
  return { kind: "skip", reason: abortReason ?? "navigation_pending" };
}

/**
 * Follows a single verified top-frame navigation triggered by an action within
 * the shared pipeline deadline (`<= NAV_AUTO_FOLLOW_MAX_MS`).
 *
 * Exits immediately on dialog open, pause, handoff, lease loss, or attachment
 * drift. Never accepts a stale pre-dispatch `"load"` milestone as fresh, and
 * falls back cleanly when a download/204 navigation aborts back to idle (even
 * when Chrome sends only `Page.frameStoppedLoading` without `onErrorOccurred`).
 */
export async function followPendingNavigation(options: {
  readonly deps: PostActionSnapshotDeps;
  readonly fence: BaselineFence;
  readonly preState: PreActionNavState;
  readonly pipelineDeadlineAtMs: number;
  readonly parentSignal: AbortSignal;
}): Promise<FollowPendingNavigationOutcome> {
  const { deps, fence, preState, pipelineDeadlineAtMs, parentSignal } = options;
  const nowFn = deps.now ?? Date.now;
  const initialReason = checkIdentityFence(deps, fence);
  if (initialReason !== null) {
    return { kind: "skip", reason: initialReason };
  }
  if (!deps.lifecycleTracker) {
    return { kind: "skip", reason: "navigation_pending" };
  }
  const remainingAtStart = pipelineDeadlineAtMs - nowFn();
  const pipelineCapped = remainingAtStart <= NAV_AUTO_FOLLOW_MAX_MS;
  const followBudgetMs = Math.min(NAV_AUTO_FOLLOW_MAX_MS, remainingAtStart);
  if (followBudgetMs <= 0) {
    return { kind: "skip", reason: "deadline_insufficient" };
  }
  if (parentSignal.aborted) {
    return { kind: "skip", reason: checkIdentityFence(deps, fence) ?? "capture_failed" };
  }

  const controller = new AbortController();
  let abortReason: SnapshotSkipReason | null = null;
  let idleSinceMs: number | null = null;
  const stop = (reason: SnapshotSkipReason): void => {
    abortReason ??= reason;
    if (!controller.signal.aborted) {
      controller.abort(new DOMException(reason, "AbortError"));
    }
  };
  const stopIdleFallback = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(new DOMException("idle_fallback", "AbortError"));
    }
  };
  const onParentAbort = (): void => stop("capture_failed");
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  const unsubDialog = deps.dialogCoordinator.subscribeDialogOpening(fence.tabId, () => {
    stop("dialog_active");
  });
  const timer = setTimeout(() => {
    // Guard against 1 ms timer jitter misclassifying deadline_insufficient when
    // pipelineDeadlineAtMs was the binding cap at timer arm time.
    const isDeadline = pipelineCapped || nowFn() >= pipelineDeadlineAtMs;
    stop(isDeadline ? "deadline_insufficient" : "navigation_pending");
  }, followBudgetMs);
  const poll = setInterval(() => {
    const idReason = checkIdentityFence(deps, fence);
    if (idReason !== null) {
      stop(idReason);
      return;
    }
    const unresolved = Boolean(deps.lifecycleTracker?.hasUnresolvedNavigation(fence.tabId));
    const liveDocGen = getLiveDocGen(deps.policy, fence.tabId, preState.docGen);
    const liveNavRev = deps.targetResolver.getTabNavRevision?.(fence.tabId);
    const liveLoaderId = deps.lifecycleTracker?.getCurrentLoaderId(fence.tabId) ?? null;
    const sameDocUnchanged =
      !unresolved &&
      liveDocGen === preState.docGen &&
      (preState.navRev === undefined || liveNavRev === preState.navRev) &&
      liveLoaderId === preState.loaderId;
    if (!sameDocUnchanged) {
      idleSinceMs = null;
      return;
    }
    const now = nowFn();
    if (idleSinceMs === null) {
      idleSinceMs = now;
    } else if (now - idleSinceMs >= IDLE_FALLBACK_DEBOUNCE_MS) {
      stopIdleFallback();
    }
  }, FOLLOW_AUTHORITY_POLL_MS);

  try {
    const loadRes = await deps.lifecycleTracker.waitForLoadState(
      fence.tabId,
      "load",
      controller.signal,
      { requireFreshAfter: preState.dispatchTs },
    );
    return evaluateFollowLoadResult({ deps, fence, preState, loadRes, abortReason });
  } catch {
    return {
      kind: "skip",
      reason: checkIdentityFence(deps, fence) ?? abortReason ?? "navigation_pending",
    };
  } finally {
    clearInterval(poll);
    clearTimeout(timer);
    unsubDialog();
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}
