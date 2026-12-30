import type { LoadState } from "../shared/generated/protocol.js";
import type {
  PhysicalAttachmentId,
  WaitLoadStateOptions,
  WaitLoadStateResult,
} from "./m3-ports.js";
import { createLifecycleEventHandlers } from "./lifecycle-tracker-events.js";
import {
  type LifecycleTracker,
  type LifecycleTrackerDeps,
  type LoadStateWaiter,
  type TabLifecycleState,
  clearMilestones,
  createEmptyTabLifecycleState,
  failWaiters,
  isStateSatisfied,
  settlePendingNavigation,
  snapshotMilestones,
} from "./lifecycle-tracker-state.js";

export type {
  LifecycleTracker,
  LifecycleTrackerDeps,
  LifecycleTrackerTabsApi,
  LifecycleTrackerWebNavigationApi,
} from "./lifecycle-tracker-state.js";

/**
 * Tracks top-frame loader identity, navigation epochs with prior-loader
 * quarantine, evidence-based BFCache restores, and lifecycle milestones
 * (`commit`, `dom_content_loaded`, `load`, `network_idle`). Never satisfies
 * `load_state` from a fallback timer.
 */
export function createLifecycleTracker(deps: LifecycleTrackerDeps): LifecycleTracker {
  const now = deps.now ?? (() => Date.now());
  const tabs = new Map<number, TabLifecycleState>();
  // Tracker-wide monotonic epoch so detach + reattach never reuses an older settlement epoch.
  let nextNavEpoch = 1;

  const getOrCreateTab = (tabId: number): TabLifecycleState => {
    let state = tabs.get(tabId);
    if (!state) {
      state = createEmptyTabLifecycleState();
      tabs.set(tabId, state);
    }
    return state;
  };

  const removeAndFailTab = (tabId: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    failWaiters(tab, null);
  };

  const beginPendingNavigation = (
    tab: TabLifecycleState,
    reason?: string,
    targetUrl?: string,
    replacePendingUrl = true,
  ): number => {
    const epoch = nextNavEpoch++;
    tab.pendingEpoch = epoch;
    // Snapshot rollback baseline from the latest committed document BEFORE
    // quarantining current loaderId so A -> B commits -> C starts -> C aborts
    // rolls back cleanly to B (with B un-quarantined when not awaiting a new loader).
    if (tab.pendingPhase === "none" || tab.newLoaderCommittedDuringPending) {
      tab.stashed = snapshotMilestones(tab);
    }
    if (tab.loaderId !== null) {
      tab.quarantinedLoaders.add(tab.loaderId);
    }
    tab.newLoaderCommittedDuringPending = false;
    tab.awaitingNewLoaderId = true;
    clearMilestones(tab, true);
    tab.pendingPhase = "pre_commit";
    tab.pendingReason = reason;
    if (replacePendingUrl) {
      tab.pendingUrl = targetUrl;
    }
    return epoch;
  };

  const handlers = createLifecycleEventHandlers({
    now,
    getTab: (tabId) => tabs.get(tabId),
    getOrCreateTab,
    beginPendingNavigation,
    removeAndFailTab,
  });

  const unsubscribeCdpEvent = deps.cdp.onEvent(handlers.handleCdpEvent);
  const unsubscribeCdpDetach = deps.managedDetach
    ? () => undefined
    : deps.cdp.onDetach((event) => {
        if (event.tabId !== undefined) {
          removeAndFailTab(event.tabId);
        }
      });
  deps.webNavigation?.onBeforeNavigate?.addListener(handlers.handleWebNavBeforeNavigate);
  deps.webNavigation?.onCommitted?.addListener(handlers.handleWebNavCommitted);
  deps.webNavigation?.onErrorOccurred?.addListener(handlers.handleWebNavError);
  deps.tabs?.onRemoved?.addListener(handlers.handleTabRemoved);

  const onTabPrepared = (tabId: number, physicalAttachId: PhysicalAttachmentId): void => {
    getOrCreateTab(tabId).physicalAttachId = physicalAttachId;
  };

  const setTopFrameId = (tabId: number, frameId: string): void => {
    if (!frameId) return;
    getOrCreateTab(tabId).topFrameId = frameId;
  };

  const markPendingNavigation = (tabId: number, reason?: string, targetUrl?: string): number =>
    beginPendingNavigation(getOrCreateTab(tabId), reason, targetUrl);

  const clearPendingNavigation = (tabId: number, expectedEpoch?: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    if (expectedEpoch !== undefined && tab.pendingEpoch !== expectedEpoch) {
      return;
    }
    settlePendingNavigation(tab);
  };

  const hasUnresolvedNavigation = (tabId: number): boolean =>
    (tabs.get(tabId)?.pendingPhase ?? "none") !== "none";

  const getCurrentLoaderId = (tabId: number): string | null =>
    tabs.get(tabId)?.loaderId ?? null;

  const waitForLoadState = (
    tabId: number,
    state: LoadState,
    signal: AbortSignal,
    options?: WaitLoadStateOptions,
  ): Promise<WaitLoadStateResult> => {
    const tab = getOrCreateTab(tabId);
    if (signal.aborted) {
      return Promise.resolve({ satisfied: false, loaderId: tab.loaderId });
    }
    if (isStateSatisfied(tab, state, options?.requireFreshAfter)) {
      return Promise.resolve({ satisfied: true, loaderId: tab.loaderId });
    }

    return new Promise<WaitLoadStateResult>((resolve) => {
      const onAbort = (): void => {
        tab.waiters.delete(waiter);
        waiter.cleanup();
        resolve({ satisfied: false, loaderId: tab.loaderId });
      };

      const waiter: LoadStateWaiter = {
        state,
        requireFreshAfter: options?.requireFreshAfter,
        resolve,
        cleanup: () => {
          signal.removeEventListener("abort", onAbort);
        },
      };

      tab.waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
  };

  const dispose = (): void => {
    unsubscribeCdpEvent();
    unsubscribeCdpDetach();
    deps.webNavigation?.onBeforeNavigate?.removeListener(handlers.handleWebNavBeforeNavigate);
    deps.webNavigation?.onCommitted?.removeListener(handlers.handleWebNavCommitted);
    deps.webNavigation?.onErrorOccurred?.removeListener(handlers.handleWebNavError);
    deps.tabs?.onRemoved?.removeListener(handlers.handleTabRemoved);
    for (const tab of tabs.values()) {
      failWaiters(tab, null);
    }
    tabs.clear();
  };

  return {
    onTabPrepared,
    setTopFrameId,
    onPhysicalDetach: removeAndFailTab,
    markPendingNavigation,
    clearPendingNavigation,
    hasUnresolvedNavigation,
    getCurrentLoaderId,
    waitForLoadState,
    dispose,
  };
}
