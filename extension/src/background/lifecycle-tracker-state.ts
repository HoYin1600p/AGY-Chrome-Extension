import type { LoadState } from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  LifecycleTrackerPort,
  PhysicalAttachmentId,
  WaitLoadStateResult,
} from "./m3-ports.js";
import type {
  TabRemovedEventLike,
  WebNavigationCommittedEventLike,
  WebNavigationErrorEventLike,
} from "./navigation-wait-types.js";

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

export const MAX_RETIRED_LOADERS = 64;

export type PendingNavigationPhase = "none" | "pre_commit" | "post_commit";

export interface LoaderMilestones {
  commitAtMs: number | null;
  domContentLoadedAtMs: number | null;
  loadAtMs: number | null;
  networkIdleAtMs: number | null;
}

export interface StashedMilestones extends LoaderMilestones {
  loaderId: string | null;
  awaitingNewLoaderId: boolean;
  quarantinedLoaders: string[];
}

export interface LoadStateWaiter {
  state: LoadState;
  requireFreshAfter: number | undefined;
  resolve: (result: WaitLoadStateResult) => void;
  cleanup: () => void;
}

export interface TabLifecycleState {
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

export function createEmptyTabLifecycleState(): TabLifecycleState {
  return {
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
}

export function getMilestoneAtMs(tab: TabLifecycleState, state: LoadState): number | null {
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

export function clearMilestones(milestones: LoaderMilestones, includeCommit: boolean): void {
  if (includeCommit) {
    milestones.commitAtMs = null;
  }
  milestones.domContentLoadedAtMs = null;
  milestones.loadAtMs = null;
  milestones.networkIdleAtMs = null;
}

export function snapshotMilestones(tab: TabLifecycleState): StashedMilestones {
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

export function resetPendingState(tab: TabLifecycleState, clearQuarantine: boolean): void {
  tab.pendingPhase = "none";
  tab.pendingEpoch = null;
  tab.pendingReason = undefined;
  tab.pendingUrl = undefined;
  tab.stashed = null;
  tab.newLoaderCommittedDuringPending = false;
  if (clearQuarantine) {
    tab.awaitingNewLoaderId = false;
    tab.quarantinedLoaders.clear();
  }
}

export function finishPendingNavigation(tab: TabLifecycleState): void {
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
  resetPendingState(tab, false);
}

function trimBoundedOrder(
  order: string[],
  collection: { delete(key: string): boolean },
  maxSize: number,
): void {
  while (order.length > maxSize) {
    const oldest = order.shift();
    if (oldest !== undefined) {
      collection.delete(oldest);
    }
  }
}

export function unretireLoader(tab: TabLifecycleState, loaderId: string): void {
  if (!tab.retiredLoaders.delete(loaderId)) return;
  const idx = tab.retiredLoaderOrder.indexOf(loaderId);
  if (idx !== -1) {
    tab.retiredLoaderOrder.splice(idx, 1);
  }
}

export function retireLoader(tab: TabLifecycleState, loaderId: string | null): void {
  if (!loaderId || tab.retiredLoaders.has(loaderId)) return;
  tab.retiredLoaders.add(loaderId);
  tab.retiredLoaderOrder.push(loaderId);
  trimBoundedOrder(tab.retiredLoaderOrder, tab.retiredLoaders, MAX_RETIRED_LOADERS);
}

export function switchLoader(
  tab: TabLifecycleState,
  loaderId: string,
  clearCommit: boolean,
): boolean {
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
}

export function recordLoaderHistory(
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
    trimBoundedOrder(tab.loaderHistoryOrder, tab.loaderHistory, MAX_RETIRED_LOADERS);
  }
  entry[field] = ts;
}

export function isStateSatisfied(
  tab: TabLifecycleState,
  state: LoadState,
  requireFreshAfter: number | undefined,
): boolean {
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
  return requireFreshAfter === undefined || ts > requireFreshAfter;
}

export function notifyWaiters(tab: TabLifecycleState): void {
  if (tab.waiters.size === 0) return;
  for (const waiter of Array.from(tab.waiters)) {
    if (isStateSatisfied(tab, waiter.state, waiter.requireFreshAfter)) {
      tab.waiters.delete(waiter);
      waiter.cleanup();
      waiter.resolve({ satisfied: true, loaderId: tab.loaderId });
    }
  }
}

export function failWaiters(tab: TabLifecycleState, loaderId: string | null): void {
  if (tab.waiters.size === 0) return;
  for (const waiter of Array.from(tab.waiters)) {
    tab.waiters.delete(waiter);
    waiter.cleanup();
    waiter.resolve({ satisfied: false, loaderId });
  }
}

export function settlePendingNavigation(tab: TabLifecycleState): void {
  if (tab.pendingPhase !== "none") {
    finishPendingNavigation(tab);
  }
  notifyWaiters(tab);
}
