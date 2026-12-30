import type { LoadState } from "../shared/generated/protocol.js";
import type { CdpEventPayload, CdpPort } from "./debugger-transport.js";
import type {
  LifecycleTrackerPort,
  PhysicalAttachmentId,
  WaitLoadStateOptions,
  WaitLoadStateResult,
} from "./m3-ports.js";
import type {
  TabRemovedEventLike,
  WebNavigationCommittedDetails,
  WebNavigationCommittedEventLike,
  WebNavigationErrorDetails,
  WebNavigationErrorEventLike,
} from "./navigation-wait.js";

export interface LifecycleTrackerWebNavigationApi {
  onBeforeNavigate?: WebNavigationCommittedEventLike;
  onCommitted?: WebNavigationCommittedEventLike;
  onErrorOccurred?: WebNavigationErrorEventLike;
}

export interface LifecycleTrackerTabsApi {
  onRemoved?: TabRemovedEventLike;
}

export interface LifecycleTrackerDeps {
  cdp: Pick<CdpPort, "onEvent" | "onDetach">;
  webNavigation?: LifecycleTrackerWebNavigationApi;
  tabs?: LifecycleTrackerTabsApi;
  now?: () => number;
  readonly managedDetach?: boolean;
}

export interface LifecycleTracker extends LifecycleTrackerPort {
  setTopFrameId(tabId: number, frameId: string): void;
  markPendingNavigation(tabId: number, reason?: string, targetUrl?: string): number;
  dispose(): void;
}

const MAX_RETIRED_LOADERS = 64;

type PendingNavigationPhase = "none" | "pre_commit" | "post_commit";

interface LoaderMilestones {
  commitAtMs: number | null;
  domContentLoadedAtMs: number | null;
  loadAtMs: number | null;
  networkIdleAtMs: number | null;
}

interface StashedMilestones extends LoaderMilestones {
  loaderId: string | null;
  awaitingNewLoaderId: boolean;
  quarantinedLoaders: string[];
}

interface LoadStateWaiter {
  state: LoadState;
  requireFreshAfter: number | undefined;
  resolve: (result: WaitLoadStateResult) => void;
  cleanup: () => void;
}

interface TabLifecycleState {
  physicalAttachId?: PhysicalAttachmentId;
  topFrameId?: string;
  loaderId: string | null;
  retiredLoaders: Set<string>;
  retiredLoaderOrder: string[];
  loaderHistory: Map<string, LoaderMilestones>;
  loaderHistoryOrder: string[];
  quarantinedLoaders: Set<string>;
  awaitingNewLoaderId: boolean;
  pendingEpoch: number | null;
  pendingPhase: PendingNavigationPhase;
  pendingReason?: string;
  pendingUrl?: string;
  newLoaderCommittedDuringPending: boolean;
  stashed: StashedMilestones | null;
  commitAtMs: number | null;
  domContentLoadedAtMs: number | null;
  loadAtMs: number | null;
  networkIdleAtMs: number | null;
  waiters: Set<LoadStateWaiter>;
}

function getMilestoneAtMs(tab: TabLifecycleState, state: LoadState): number | null {
  switch (state) {
    case "commit":
      return tab.commitAtMs;
    case "dom_content_loaded":
      return tab.domContentLoadedAtMs;
    case "load":
      return tab.loadAtMs;
    case "network_idle":
      return tab.networkIdleAtMs;
  }
}

function clearMilestones(tab: TabLifecycleState, includeCommit: boolean): void {
  if (includeCommit) {
    tab.commitAtMs = null;
  }
  tab.domContentLoadedAtMs = null;
  tab.loadAtMs = null;
  tab.networkIdleAtMs = null;
}

function snapshotMilestones(tab: TabLifecycleState): StashedMilestones {
  return {
    loaderId: tab.loaderId,
    commitAtMs: tab.commitAtMs,
    domContentLoadedAtMs: tab.domContentLoadedAtMs,
    loadAtMs: tab.loadAtMs,
    networkIdleAtMs: tab.networkIdleAtMs,
    awaitingNewLoaderId: tab.awaitingNewLoaderId,
    quarantinedLoaders: Array.from(tab.quarantinedLoaders),
  };
}

function finishPendingNavigation(tab: TabLifecycleState): void {
  if (!tab.newLoaderCommittedDuringPending) {
    if (tab.stashed) {
      tab.loaderId = tab.stashed.loaderId;
      tab.commitAtMs = tab.stashed.commitAtMs;
      tab.domContentLoadedAtMs = tab.stashed.domContentLoadedAtMs;
      tab.loadAtMs = tab.stashed.loadAtMs;
      tab.networkIdleAtMs = tab.stashed.networkIdleAtMs;
      tab.awaitingNewLoaderId = tab.stashed.awaitingNewLoaderId;
      tab.quarantinedLoaders = new Set(tab.stashed.quarantinedLoaders);
    } else {
      tab.awaitingNewLoaderId = false;
      tab.quarantinedLoaders.clear();
    }
  } else if (!tab.awaitingNewLoaderId) {
    tab.quarantinedLoaders.clear();
  }
  // When newLoaderCommittedDuringPending && awaitingNewLoaderId, preserve
  // awaitingNewLoaderId and quarantinedLoaders until a replacement CDP loaderId arrives.
  tab.pendingPhase = "none";
  tab.pendingEpoch = null;
  tab.pendingReason = undefined;
  tab.pendingUrl = undefined;
  tab.stashed = null;
  tab.newLoaderCommittedDuringPending = false;
}

function urlsMatch(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

function unretireLoader(tab: TabLifecycleState, loaderId: string): void {
  if (!tab.retiredLoaders.delete(loaderId)) return;
  const idx = tab.retiredLoaderOrder.indexOf(loaderId);
  if (idx !== -1) {
    tab.retiredLoaderOrder.splice(idx, 1);
  }
}

function retireLoader(tab: TabLifecycleState, loaderId: string | null): void {
  if (!loaderId || tab.retiredLoaders.has(loaderId)) return;
  tab.retiredLoaders.add(loaderId);
  tab.retiredLoaderOrder.push(loaderId);
  while (tab.retiredLoaderOrder.length > MAX_RETIRED_LOADERS) {
    const oldest = tab.retiredLoaderOrder.shift();
    if (oldest !== undefined) {
      tab.retiredLoaders.delete(oldest);
    }
  }
}

function recordLoaderHistory(
  tab: TabLifecycleState,
  loaderId: string | null,
  field: keyof LoaderMilestones,
  ts: number | null,
): void {
  if (!loaderId) return;
  let entry = tab.loaderHistory.get(loaderId);
  if (!entry) {
    entry = {
      commitAtMs: null,
      domContentLoadedAtMs: null,
      loadAtMs: null,
      networkIdleAtMs: null,
    };
    tab.loaderHistory.set(loaderId, entry);
    tab.loaderHistoryOrder.push(loaderId);
    while (tab.loaderHistoryOrder.length > MAX_RETIRED_LOADERS) {
      const oldest = tab.loaderHistoryOrder.shift();
      if (oldest !== undefined) {
        tab.loaderHistory.delete(oldest);
      }
    }
  }
  entry[field] = ts;
}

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
      state = {
        loaderId: null,
        retiredLoaders: new Set(),
        retiredLoaderOrder: [],
        loaderHistory: new Map(),
        loaderHistoryOrder: [],
        quarantinedLoaders: new Set(),
        awaitingNewLoaderId: false,
        pendingEpoch: null,
        pendingPhase: "none",
        newLoaderCommittedDuringPending: false,
        stashed: null,
        commitAtMs: null,
        domContentLoadedAtMs: null,
        loadAtMs: null,
        networkIdleAtMs: null,
        waiters: new Set(),
      };
      tabs.set(tabId, state);
    }
    return state;
  };

  const isStateSatisfied = (
    tab: TabLifecycleState,
    state: LoadState,
    requireFreshAfter: number | undefined,
  ): boolean => {
    if (tab.pendingPhase === "pre_commit" && state !== "commit") {
      // While navigation has not yet committed, prior-document milestones must
      // not satisfy dom_content_loaded / load / network_idle.
      return false;
    }
    if (
      tab.pendingPhase === "post_commit" &&
      state !== "commit" &&
      state !== "dom_content_loaded"
    ) {
      // Once committed, DOMContentLoaded on the new document may satisfy
      // immediately while load / network_idle still wait for completion.
      return false;
    }
    const ts = getMilestoneAtMs(tab, state);
    if (ts === null) return false;
    if (requireFreshAfter !== undefined) {
      return ts > requireFreshAfter;
    }
    return true;
  };

  const notifyWaiters = (tab: TabLifecycleState): void => {
    if (tab.waiters.size === 0) return;
    for (const waiter of Array.from(tab.waiters)) {
      if (isStateSatisfied(tab, waiter.state, waiter.requireFreshAfter)) {
        tab.waiters.delete(waiter);
        waiter.cleanup();
        waiter.resolve({ satisfied: true, loaderId: tab.loaderId });
      }
    }
  };

  const failWaiters = (tab: TabLifecycleState, loaderId: string | null): void => {
    if (tab.waiters.size === 0) return;
    for (const waiter of Array.from(tab.waiters)) {
      tab.waiters.delete(waiter);
      waiter.cleanup();
      waiter.resolve({ satisfied: false, loaderId });
    }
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

  const switchLoader = (tab: TabLifecycleState, loaderId: string, clearCommit: boolean): boolean => {
    // Reject events belonging to an already-retired older loader.
    if (tab.retiredLoaders.has(loaderId)) {
      return false;
    }
    if (tab.loaderId !== loaderId) {
      if (tab.loaderId !== null) {
        retireLoader(tab, tab.loaderId);
      }
      tab.loaderId = loaderId;
      clearMilestones(tab, clearCommit);
    }
    return true;
  };

  const recordBfcacheRestore = (tab: TabLifecycleState, loaderId?: string): void => {
    const ts = now();
    if (loaderId !== undefined) {
      unretireLoader(tab, loaderId);
      tab.quarantinedLoaders.delete(loaderId);
      if (!switchLoader(tab, loaderId, false)) return;
    }
    const priorNetworkIdle =
      loaderId !== undefined ? (tab.loaderHistory.get(loaderId)?.networkIdleAtMs ?? null) : null;
    tab.commitAtMs = ts;
    tab.domContentLoadedAtMs = ts;
    tab.loadAtMs = ts;
    // Never manufacture networkIdleAtMs: only preserve previously observed idle.
    tab.networkIdleAtMs = priorNetworkIdle;
    recordLoaderHistory(tab, tab.loaderId, "commitAtMs", ts);
    recordLoaderHistory(tab, tab.loaderId, "domContentLoadedAtMs", ts);
    recordLoaderHistory(tab, tab.loaderId, "loadAtMs", ts);
    tab.pendingPhase = "none";
    tab.pendingEpoch = null;
    tab.pendingReason = undefined;
    tab.pendingUrl = undefined;
    tab.stashed = null;
    tab.newLoaderCommittedDuringPending = false;
    tab.awaitingNewLoaderId = false;
    tab.quarantinedLoaders.clear();
    notifyWaiters(tab);
  };

  const recordCommit = (tab: TabLifecycleState, loaderId?: string): void => {
    const ts = now();
    if (loaderId !== undefined) {
      // Authoritative Page.frameNavigated may restore a loader ID; unretire
      // and switch before clearing quarantine.
      unretireLoader(tab, loaderId);
      tab.quarantinedLoaders.delete(loaderId);
      if (!switchLoader(tab, loaderId, false)) return;
      tab.awaitingNewLoaderId = false;
      tab.quarantinedLoaders.clear();
      tab.pendingUrl = undefined;
      if (tab.pendingPhase !== "none") {
        tab.newLoaderCommittedDuringPending = true;
      }
      recordLoaderHistory(tab, loaderId, "commitAtMs", ts);
    } else if (tab.pendingPhase !== "none") {
      // webNavigation.onCommitted has no CDP loaderId: advance to post_commit
      // while keeping awaitingNewLoaderId and quarantinedLoaders intact until
      // a replacement CDP loaderId arrives.
      tab.newLoaderCommittedDuringPending = true;
      tab.pendingUrl = undefined;
    }
    tab.commitAtMs = ts;
    if (tab.pendingPhase === "pre_commit") {
      tab.pendingPhase = "post_commit";
    }
    notifyWaiters(tab);
  };

  const recordLifecycleEvent = (
    tab: TabLifecycleState,
    name: string,
    loaderId?: string,
  ): void => {
    const ts = now();

    // While a navigation is pending OR awaiting a replacement CDP loaderId,
    // quarantine lifecycle events whose loaderId is missing, quarantined, or
    // still equal to the prior loader.
    if (
      (tab.pendingPhase !== "none" || tab.awaitingNewLoaderId) &&
      (loaderId === undefined ||
        tab.quarantinedLoaders.has(loaderId) ||
        (tab.awaitingNewLoaderId && loaderId === tab.loaderId))
    ) {
      if (
        tab.pendingPhase !== "none" &&
        tab.stashed &&
        !tab.stashed.awaitingNewLoaderId &&
        (loaderId === undefined ||
          (loaderId === tab.stashed.loaderId &&
            !tab.stashed.quarantinedLoaders.includes(loaderId)))
      ) {
        switch (name) {
          case "init":
            tab.stashed.commitAtMs = null;
            tab.stashed.domContentLoadedAtMs = null;
            tab.stashed.loadAtMs = null;
            tab.stashed.networkIdleAtMs = null;
            break;
          case "commit":
            tab.stashed.commitAtMs = ts;
            break;
          case "DOMContentLoaded":
            tab.stashed.domContentLoadedAtMs = ts;
            break;
          case "load":
            tab.stashed.loadAtMs = ts;
            break;
          case "networkIdle":
            tab.stashed.networkIdleAtMs = ts;
            break;
          default:
            break;
        }
      }
      return;
    }

    if (loaderId !== undefined) {
      if (!switchLoader(tab, loaderId, name === "init")) {
        return;
      }
      tab.awaitingNewLoaderId = false;
      tab.quarantinedLoaders.clear();
    }

    switch (name) {
      case "init":
        clearMilestones(tab, true);
        break;
      case "commit":
        tab.commitAtMs = ts;
        recordLoaderHistory(tab, tab.loaderId, "commitAtMs", ts);
        if (loaderId !== undefined && tab.pendingPhase !== "none" && tab.stashed?.loaderId !== loaderId) {
          tab.newLoaderCommittedDuringPending = true;
        }
        if (tab.pendingPhase === "pre_commit") {
          tab.pendingPhase = "post_commit";
        }
        break;
      case "DOMContentLoaded":
        tab.domContentLoadedAtMs = ts;
        recordLoaderHistory(tab, tab.loaderId, "domContentLoadedAtMs", ts);
        if (tab.pendingPhase === "pre_commit") {
          tab.pendingPhase = "post_commit";
        }
        break;
      case "load":
        tab.loadAtMs = ts;
        recordLoaderHistory(tab, tab.loaderId, "loadAtMs", ts);
        tab.pendingPhase = "none";
        tab.pendingEpoch = null;
        tab.pendingReason = undefined;
        tab.pendingUrl = undefined;
        tab.stashed = null;
        tab.newLoaderCommittedDuringPending = false;
        tab.awaitingNewLoaderId = false;
        tab.quarantinedLoaders.clear();
        break;
      case "networkIdle":
        tab.networkIdleAtMs = ts;
        recordLoaderHistory(tab, tab.loaderId, "networkIdleAtMs", ts);
        break;
      default:
        return;
    }

    notifyWaiters(tab);
  };

  const isTopFrameCdpEvent = (
    tab: TabLifecycleState,
    source: chrome.debugger.DebuggerSession,
    frameId: string | undefined,
  ): boolean => {
    if (source.sessionId) return false;
    if (tab.topFrameId !== undefined && frameId !== undefined && frameId !== tab.topFrameId) {
      return false;
    }
    return true;
  };

  const handleCdpEvent = (event: CdpEventPayload): void => {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;
    if (event.source.sessionId) return;

    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;

    switch (event.method) {
      case "Page.frameNavigated": {
        const frame =
          params?.frame && typeof params.frame === "object"
            ? (params.frame as Record<string, unknown>)
            : undefined;
        if (!frame) return;
        // Ignore subframe navigations.
        if (typeof frame.parentId === "string" && frame.parentId.length > 0) return;
        const tab = getOrCreateTab(tabId);
        if (typeof frame.id === "string") {
          tab.topFrameId = frame.id;
        }
        const loaderId = typeof frame.loaderId === "string" ? frame.loaderId : undefined;
        const isBfcacheRestore = params?.type === "BackForwardCacheRestore";
        if (isBfcacheRestore) {
          recordBfcacheRestore(tab, loaderId);
        } else {
          // Map authoritative top-frame Page.frameNavigated to commit.
          recordCommit(tab, loaderId);
        }
        break;
      }

      case "Page.lifecycleEvent": {
        if (!params) return;
        const frameId = typeof params.frameId === "string" ? params.frameId : undefined;
        const name = typeof params.name === "string" ? params.name : undefined;
        if (!name) return;
        const tab = getOrCreateTab(tabId);
        // Do NOT latch topFrameId from an unverified Page.lifecycleEvent (dt=0
        // bursts may include same-process child iframes). Require explicit
        // setTopFrameId() or authoritative top-frame Page.frameNavigated.
        if (tab.topFrameId === undefined) return;
        if (!isTopFrameCdpEvent(tab, event.source, frameId)) return;
        const loaderId = typeof params.loaderId === "string" ? params.loaderId : undefined;
        recordLifecycleEvent(tab, name, loaderId);
        break;
      }

      case "Page.frameStartedLoading": {
        const frameId = typeof params?.frameId === "string" ? params.frameId : undefined;
        const tab = getOrCreateTab(tabId);
        if (tab.topFrameId === undefined) return;
        if (!isTopFrameCdpEvent(tab, event.source, frameId)) return;
        // Preserve pendingEpoch & pendingUrl when confirming an already-open pre_commit nav.
        if (tab.pendingPhase === "pre_commit") {
          break;
        }
        // Preserve any pendingUrl already captured by webNavigation.onBeforeNavigate.
        beginPendingNavigation(tab, "frameStartedLoading", undefined, false);
        break;
      }

      case "Page.frameStoppedLoading": {
        const frameId = typeof params?.frameId === "string" ? params.frameId : undefined;
        const tab = tabs.get(tabId);
        if (!tab || tab.topFrameId === undefined) return;
        if (!isTopFrameCdpEvent(tab, event.source, frameId)) return;
        if (tab.pendingPhase !== "none") {
          finishPendingNavigation(tab);
        }
        notifyWaiters(tab);
        break;
      }

      default:
        break;
    }
  };

  const handleWebNavBeforeNavigate = (details: WebNavigationCommittedDetails): void => {
    if (details.frameId !== 0) return;
    const tab = getOrCreateTab(details.tabId);
    tab.pendingUrl = details.url;
  };

  const handleWebNavCommitted = (details: WebNavigationCommittedDetails): void => {
    if (details.frameId !== 0) return;
    const tab = getOrCreateTab(details.tabId);
    // Map authoritative top-frame webNavigation.onCommitted to commit.
    recordCommit(tab);
  };

  const handleWebNavError = (details: WebNavigationErrorDetails): void => {
    if (details.frameId !== 0) return;
    const tab = tabs.get(details.tabId);
    if (!tab) return;
    // Ignore superseded net::ERR_ABORTED after commit, or pre_commit for a different URL.
    if (details.error === "net::ERR_ABORTED") {
      if (tab.pendingPhase === "post_commit") {
        return;
      }
      if (
        tab.pendingPhase === "pre_commit" &&
        details.url !== undefined &&
        tab.pendingUrl !== undefined &&
        !urlsMatch(details.url, tab.pendingUrl)
      ) {
        return;
      }
    }
    if (tab.pendingPhase !== "none") {
      finishPendingNavigation(tab);
    }
    failWaiters(tab, tab.loaderId);
  };

  const handleTabRemoved = (tabId: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    failWaiters(tab, null);
  };

  const unsubscribeCdpEvent = deps.cdp.onEvent(handleCdpEvent);
  const unsubscribeCdpDetach = deps.managedDetach
    ? () => undefined
    : deps.cdp.onDetach((event) => {
        if (event.tabId !== undefined) {
          onPhysicalDetach(event.tabId);
        }
      });
  deps.webNavigation?.onBeforeNavigate?.addListener(handleWebNavBeforeNavigate);
  deps.webNavigation?.onCommitted?.addListener(handleWebNavCommitted);
  deps.webNavigation?.onErrorOccurred?.addListener(handleWebNavError);
  deps.tabs?.onRemoved?.addListener(handleTabRemoved);

  const onTabPrepared = (tabId: number, physicalAttachId: PhysicalAttachmentId): void => {
    const tab = getOrCreateTab(tabId);
    tab.physicalAttachId = physicalAttachId;
  };

  const setTopFrameId = (tabId: number, frameId: string): void => {
    if (!frameId) return;
    const tab = getOrCreateTab(tabId);
    tab.topFrameId = frameId;
  };

  const onPhysicalDetach = (tabId: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    tabs.delete(tabId);
    failWaiters(tab, null);
  };

  const markPendingNavigation = (tabId: number, reason?: string, targetUrl?: string): number => {
    const tab = getOrCreateTab(tabId);
    return beginPendingNavigation(tab, reason, targetUrl);
  };

  const clearPendingNavigation = (tabId: number, expectedEpoch?: number): void => {
    const tab = tabs.get(tabId);
    if (!tab) return;
    if (expectedEpoch !== undefined && tab.pendingEpoch !== expectedEpoch) {
      return;
    }
    if (tab.pendingPhase !== "none") {
      finishPendingNavigation(tab);
    }
    notifyWaiters(tab);
  };

  const hasUnresolvedNavigation = (tabId: number): boolean => {
    const phase = tabs.get(tabId)?.pendingPhase ?? "none";
    return phase !== "none";
  };

  const getCurrentLoaderId = (tabId: number): string | null => {
    return tabs.get(tabId)?.loaderId ?? null;
  };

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
    deps.webNavigation?.onBeforeNavigate?.removeListener(handleWebNavBeforeNavigate);
    deps.webNavigation?.onCommitted?.removeListener(handleWebNavCommitted);
    deps.webNavigation?.onErrorOccurred?.removeListener(handleWebNavError);
    deps.tabs?.onRemoved?.removeListener(handleTabRemoved);
    for (const tab of tabs.values()) {
      failWaiters(tab, null);
    }
    tabs.clear();
  };

  return {
    onTabPrepared,
    setTopFrameId,
    onPhysicalDetach,
    markPendingNavigation,
    clearPendingNavigation,
    hasUnresolvedNavigation,
    getCurrentLoaderId,
    waitForLoadState,
    dispose,
  };
}
