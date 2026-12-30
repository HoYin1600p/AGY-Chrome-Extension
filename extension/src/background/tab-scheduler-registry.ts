import type { OperationCleanupFn, PhysicalAttachmentId } from "./m3-ports.js";
import { getExistingLane, isLaneDrained } from "./tab-scheduler-queries.js";
import {
  type LaneState,
  type SchedulerState,
  makeTabBlockedError,
} from "./tab-scheduler-types.js";

export function notifyDrainComplete(state: SchedulerState, tabId: number): void {
  const waiters = state.drainWaitersByTab.get(tabId);
  if (!waiters || waiters.size === 0) return;
  state.drainWaitersByTab.delete(tabId);
  for (const resolve of waiters) {
    resolve();
  }
}

export function notifyDrainCompleteAll(state: SchedulerState): void {
  for (const tabId of Array.from(state.drainWaitersByTab.keys())) {
    notifyDrainComplete(state, tabId);
  }
}

export function clearHandoffBarrierIfDrained(state: SchedulerState, tabId: number): void {
  if (state.handoffDrainBarriers.has(tabId) && isLaneDrained(state, tabId)) {
    state.handoffDrainBarriers.delete(tabId);
  }
}

export function acquireHandoffBarrierAndRejectWaiters(
  state: SchedulerState,
  tabId: number,
): void {
  state.handoffDrainBarriers.add(tabId);

  // Reject already-queued waiters immediately so they do not wait behind a handoff.
  const existingLane = getExistingLane(state, tabId);
  if (existingLane && existingLane.waiters.length > 0) {
    const err = makeTabBlockedError(tabId, "not_started", "handoff_pending");
    const waiters = existingLane.waiters.splice(0, existingLane.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(err);
    }
  }
}

export function trackPendingCleanupAttachId(
  state: SchedulerState,
  tabId: number,
  physicalAttachId: PhysicalAttachmentId,
): void {
  let set = state.pendingCleanupAttachIdsByTab.get(tabId);
  if (!set) {
    set = new Set();
    state.pendingCleanupAttachIdsByTab.set(tabId, set);
  }
  set.add(physicalAttachId);
}

export function deletePendingCleanupForAttachId(
  state: SchedulerState,
  tabId: number,
  physicalAttachId: PhysicalAttachmentId,
): void {
  state.pendingCleanupsByAttachId.delete(physicalAttachId);
  const set = state.pendingCleanupAttachIdsByTab.get(tabId);
  if (set) {
    set.delete(physicalAttachId);
    if (set.size === 0) {
      state.pendingCleanupAttachIdsByTab.delete(tabId);
    }
  }
}

export function purgePendingCleanupsForTab(state: SchedulerState, tabId: number): void {
  const tracked = state.pendingCleanupAttachIdsByTab.get(tabId);
  if (tracked) {
    for (const physId of tracked) {
      recordRecentlyRetiredPhysicalId(state, physId);
      state.pendingCleanupsByAttachId.delete(physId);
      state.focusEmulationByAttachId.delete(physId);
    }
    state.pendingCleanupAttachIdsByTab.delete(tabId);
  }
}

export function recordRecentlyRetiredPhysicalId(
  state: SchedulerState,
  physicalAttachId: PhysicalAttachmentId,
): void {
  if (state.recentlyRetiredPhysicalIds.has(physicalAttachId)) {
    state.recentlyRetiredPhysicalIds.delete(physicalAttachId);
  }
  state.recentlyRetiredPhysicalIds.add(physicalAttachId);
  while (state.recentlyRetiredPhysicalIds.size > 256) {
    const oldest = state.recentlyRetiredPhysicalIds.values().next().value;
    if (oldest === undefined) break;
    state.recentlyRetiredPhysicalIds.delete(oldest);
  }
}

export function markPhysicalIdRetired(
  state: SchedulerState,
  tabId: number,
  physicalAttachId: PhysicalAttachmentId,
): void {
  recordRecentlyRetiredPhysicalId(state, physicalAttachId);
  let set = state.retiredPhysicalIdsByTab.get(tabId);
  if (set) {
    // Refresh LRU insertion order for tabId.
    state.retiredPhysicalIdsByTab.delete(tabId);
  } else {
    set = new Set();
  }
  state.retiredPhysicalIdsByTab.set(tabId, set);
  while (state.retiredPhysicalIdsByTab.size > 256) {
    const oldestTab = state.retiredPhysicalIdsByTab.keys().next().value;
    if (oldestTab === undefined) break;
    state.retiredPhysicalIdsByTab.delete(oldestTab);
  }
  if (set.has(physicalAttachId)) {
    set.delete(physicalAttachId);
  }
  set.add(physicalAttachId);
  while (set.size > 32) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function acquireActionToken(state: SchedulerState, lane: LaneState): void {
  if (lane.actionToken) return;
  const tok = state.deps.attachmentCoordinator.registerUser(lane.tabId, "action");
  lane.actionToken = tok ?? null;
}

export function releaseActionToken(lane: LaneState): void {
  const tok = lane.actionToken;
  if (!tok) return;
  lane.actionToken = null;
  tok.release();
}

export function acquireDrainToken(state: SchedulerState, lane: LaneState): void {
  if (lane.drainToken) return;
  const tok = state.deps.attachmentCoordinator.registerUser(lane.tabId, "drain");
  lane.drainToken = tok ?? null;
}

export function releaseDrainToken(lane: LaneState): void {
  const tok = lane.drainToken;
  if (!tok) return;
  lane.drainToken = null;
  tok.release();
}

export function refreshHeldTokens(state: SchedulerState, lane: LaneState): void {
  if (lane.actionToken !== null) {
    lane.actionToken.release();
    lane.actionToken = null;
    acquireActionToken(state, lane);
  }
  if (lane.drainToken !== null) {
    lane.drainToken.release();
    lane.drainToken = null;
    acquireDrainToken(state, lane);
  }
}

export function clearForcedDetachTimer(lane: LaneState): void {
  if (lane.forcedDetachTimer !== null) {
    clearTimeout(lane.forcedDetachTimer);
    lane.forcedDetachTimer = null;
  }
  lane.forcedDetachTimerPhysicalId = null;
}

export function registerSchedulerResource(
  state: SchedulerState,
  tabId: number,
  physicalAttachId: PhysicalAttachmentId,
  key: string,
  cleanup: OperationCleanupFn,
): void {
  const lane = getExistingLane(state, tabId);
  if (
    state.retiredPhysicalIdsByTab.get(tabId)?.has(physicalAttachId) ||
    state.recentlyRetiredPhysicalIds.has(physicalAttachId)
  ) {
    return;
  }
  if (physicalAttachId.startsWith("tab:")) {
    if (lane && lane.physicalAttachId === null && lane.key === physicalAttachId) {
      lane.cleanups.set(key, cleanup);
    }
    return;
  }
  if (lane && (lane.physicalAttachId === physicalAttachId || lane.key === physicalAttachId)) {
    lane.cleanups.set(key, cleanup);
    return;
  }
  const byPhys = state.lanesByKey.get(physicalAttachId);
  if (byPhys) {
    byPhys.cleanups.set(key, cleanup);
    return;
  }
  let pending = state.pendingCleanupsByAttachId.get(physicalAttachId);
  if (!pending) {
    pending = new Map();
    state.pendingCleanupsByAttachId.set(physicalAttachId, pending);
  }
  trackPendingCleanupAttachId(state, tabId, physicalAttachId);
  pending.set(key, cleanup);
}

export function clearAllSchedulerRegistries(state: SchedulerState): void {
  state.focusEmulationByAttachId.clear();
  state.pendingCleanupsByAttachId.clear();
  state.pendingCleanupAttachIdsByTab.clear();
  state.retiredPhysicalIdsByTab.clear();
  state.recentlyRetiredPhysicalIds.clear();
  state.handoffDrainBarriers.clear();
  notifyDrainCompleteAll(state);
}
