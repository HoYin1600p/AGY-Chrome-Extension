import type { PhysicalAttachmentId } from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { getExistingLane } from "./tab-scheduler-queries.js";
import {
  clearForcedDetachTimer,
  clearHandoffBarrierIfDrained,
  deletePendingCleanupForAttachId,
  markPhysicalIdRetired,
  notifyDrainComplete,
  recordRecentlyRetiredPhysicalId,
  refreshHeldTokens,
  releaseActionToken,
  releaseDrainToken,
} from "./tab-scheduler-registry.js";
import {
  type LaneState,
  type SchedulerState,
  createAbortError,
} from "./tab-scheduler-types.js";

export function retireDisplacedCdpOps(
  lane: LaneState,
  nextPhysicalId: PhysicalAttachmentId | null,
): void {
  const oldPhysical = lane.physicalAttachId;
  for (const [opId, op] of Array.from(lane.unsettledOps.entries())) {
    if (op.kind !== "cdp") continue;
    if (
      nextPhysicalId === null ||
      op.physicalAttachId === null ||
      op.physicalAttachId === oldPhysical ||
      op.physicalAttachId !== nextPhysicalId
    ) {
      lane.unsettledOps.delete(opId);
    }
  }
}

export function promoteLaneToPhysical(
  state: SchedulerState,
  lane: LaneState,
  physicalAttachId: PhysicalAttachmentId,
): void {
  state.lanesByKey.delete(lane.key);
  lane.key = physicalAttachId;
  lane.physicalAttachId = physicalAttachId;
  lane.supersededPhysicalIds.clear();
  state.lanesByKey.set(physicalAttachId, lane);
  state.laneKeyByTabId.set(lane.tabId, physicalAttachId);
  const pending = state.pendingCleanupsByAttachId.get(physicalAttachId);
  if (pending) {
    for (const [k, fn] of pending) {
      if (!lane.cleanups.has(k)) lane.cleanups.set(k, fn);
    }
    deletePendingCleanupForAttachId(state, lane.tabId, physicalAttachId);
  }
  if (state.focusEmulationByAttachId.has(physicalAttachId)) {
    lane.focusEmulationEnabled = true;
  }
  if (
    lane.activeOp !== null &&
    !lane.activeOp.terminated &&
    lane.activeOp.boundPhysicalId === null
  ) {
    lane.activeOp.boundPhysicalId = physicalAttachId;
  }
}

export function demoteLaneToUnattached(state: SchedulerState, lane: LaneState): void {
  const oldPhysical = lane.physicalAttachId;
  if (oldPhysical !== null) {
    markPhysicalIdRetired(state, lane.tabId, oldPhysical);
    lane.supersededPhysicalIds.add(oldPhysical);
    state.focusEmulationByAttachId.delete(oldPhysical);
    deletePendingCleanupForAttachId(state, lane.tabId, oldPhysical);
  }
  lane.cleanups.clear();
  lane.activeCleanupRun = null;
  lane.focusEmulationEnabled = false;
  state.lanesByKey.delete(lane.key);
  lane.physicalAttachId = null;
  lane.key = `tab:${lane.tabId}`;
  state.lanesByKey.set(lane.key, lane);
  state.laneKeyByTabId.set(lane.tabId, lane.key);
}

export function teardownLaneTimersAndSubs(lane: LaneState): void {
  clearForcedDetachTimer(lane);
  if (lane.dialogClearController) {
    lane.dialogClearController.abort(createAbortError("Lane torn down."));
    lane.dialogClearController = null;
  }
  if (lane.dialogOpenUnsubscribe) {
    lane.dialogOpenUnsubscribe();
    lane.dialogOpenUnsubscribe = null;
  }
}

export function terminateAndDropLane(
  state: SchedulerState,
  lane: LaneState,
  reason: string,
): void {
  teardownLaneTimersAndSubs(lane);
  if (lane.activeOp) {
    lane.activeOp.terminated = true;
    lane.activeOp.unsubscribeDialog?.();
    lane.activeOp.unsubscribeDialog = null;
    if (!lane.activeOp.controller.signal.aborted) {
      lane.activeOp.controller.abort(createAbortError(reason));
    }
    lane.activeOp = null;
  }
  lane.unsettledOps.clear();
  lane.cleanups.clear();
  if (lane.physicalAttachId !== null) {
    markPhysicalIdRetired(state, lane.tabId, lane.physicalAttachId);
  }
  lane.supersededPhysicalIds.clear();
  lane.activeCleanupRun = null;
  lane.focusEmulationEnabled = false;
  lane.execution = "idle";
  releaseActionToken(lane);
  releaseDrainToken(lane);

  if (lane.waiters.length > 0) {
    const err = new PolicyError(
      makeProtocolError("CANCELLED", reason, "not_started", false),
    );
    const waiters = lane.waiters.splice(0, lane.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(err);
    }
  }

  state.lanesByKey.delete(lane.key);
  if (state.laneKeyByTabId.get(lane.tabId) === lane.key) {
    state.laneKeyByTabId.delete(lane.tabId);
  }
  clearHandoffBarrierIfDrained(state, lane.tabId);
  notifyDrainComplete(state, lane.tabId);
}

export function reconcileSupersededReservedLane(
  state: SchedulerState,
  lane: LaneState,
  livePhysicalId: PhysicalAttachmentId,
): void {
  clearForcedDetachTimer(lane);
  if (lane.dialogClearController) {
    lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
    lane.dialogClearController = null;
  }
  retireDisplacedCdpOps(lane, livePhysicalId);
  demoteLaneToUnattached(state, lane);
  promoteLaneToPhysical(state, lane, livePhysicalId);
  refreshHeldTokens(state, lane);
}

export function fenceSupersededExecutingLane(
  state: SchedulerState,
  lane: LaneState,
  livePhysicalId: PhysicalAttachmentId,
): void {
  if (lane.activeOp) {
    lane.activeOp.terminated = true;
    lane.activeOp.terminationReason = "Debugger attachment changed.";
    lane.activeOp.unsubscribeDialog?.();
    lane.activeOp.unsubscribeDialog = null;
    if (!lane.activeOp.controller.signal.aborted) {
      lane.activeOp.controller.abort(createAbortError("Debugger attachment changed."));
    }
  }
  reconcileSupersededReservedLane(state, lane, livePhysicalId);
}

export function handlePhysicalDetach(
  state: SchedulerState,
  tabId: number,
  expectedPhysicalAttachId?: PhysicalAttachmentId,
): void {
  const { cdp, attachmentCoordinator } = state.deps;
  const lane = getExistingLane(state, tabId);
  if (expectedPhysicalAttachId !== undefined) {
    recordRecentlyRetiredPhysicalId(state, expectedPhysicalAttachId);
    const hadPendingForPhys =
      state.pendingCleanupsByAttachId.has(expectedPhysicalAttachId) ||
      state.focusEmulationByAttachId.has(expectedPhysicalAttachId);
    if (lane !== undefined || hadPendingForPhys) {
      markPhysicalIdRetired(state, tabId, expectedPhysicalAttachId);
    }
    state.focusEmulationByAttachId.delete(expectedPhysicalAttachId);
    deletePendingCleanupForAttachId(state, tabId, expectedPhysicalAttachId);
  }
  if (!lane) return;
  if (
    expectedPhysicalAttachId !== undefined &&
    lane.physicalAttachId === null &&
    lane.supersededPhysicalIds.has(expectedPhysicalAttachId)
  ) {
    lane.supersededPhysicalIds.delete(expectedPhysicalAttachId);
    refreshHeldTokens(state, lane);
    return;
  }
  if (
    expectedPhysicalAttachId !== undefined &&
    lane.physicalAttachId !== null &&
    lane.physicalAttachId !== expectedPhysicalAttachId
  ) {
    refreshHeldTokens(state, lane);
    return;
  }
  if (expectedPhysicalAttachId !== undefined && cdp.isAttached(tabId)) {
    if (typeof cdp.getPhysicalAttachId === "function") {
      const liveTransportPhysId = cdp.getPhysicalAttachId(tabId);
      if (
        liveTransportPhysId !== undefined &&
        liveTransportPhysId !== expectedPhysicalAttachId
      ) {
        refreshHeldTokens(state, lane);
        return;
      }
    } else {
      const publishedPhysId = attachmentCoordinator.getPhysicalAttachId(tabId);
      const publishedGen = attachmentCoordinator.getAttachmentGeneration(tabId);
      const transportGen = cdp.getAttachmentGeneration(tabId);
      if (
        (publishedPhysId !== undefined && publishedPhysId !== expectedPhysicalAttachId) ||
        (publishedPhysId === undefined && transportGen !== undefined) ||
        (publishedGen !== undefined &&
          transportGen !== undefined &&
          transportGen !== publishedGen)
      ) {
        refreshHeldTokens(state, lane);
        return;
      }
    }
  }
  if (lane.physicalAttachId !== null) {
    state.focusEmulationByAttachId.delete(lane.physicalAttachId);
    deletePendingCleanupForAttachId(state, tabId, lane.physicalAttachId);
  }
  terminateAndDropLane(state, lane, "Debugger detached.");
}
