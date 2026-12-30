import type { CleanupDispatchContext, OperationCleanupFn } from "./m3-ports.js";
import { type CleanupCdpHooks, createTrackedCleanupCdp } from "./tab-scheduler-cdp.js";
import {
  getExistingLane,
  getPublishedPhysicalAttachId,
  resolveActiveDialog,
  resolveActiveDialogForLane,
} from "./tab-scheduler-queries.js";
import { acquireDrainToken } from "./tab-scheduler-registry.js";
import type { LaneState, SchedulerState } from "./tab-scheduler-types.js";

export function scheduleDialogClearWatch(
  state: SchedulerState,
  lane: LaneState,
  onCheckDrainComplete: (lane: LaneState) => void,
): void {
  if (lane.dialogClearController) return;
  if (
    lane.unsettledOps.size === 0 &&
    lane.cleanups.size === 0 &&
    lane.execution !== "draining"
  ) {
    return;
  }

  const controller = new AbortController();
  lane.dialogClearController = controller;
  const expectedPhysicalId = lane.physicalAttachId;

  void state.deps.dialogCoordinator
    .waitForDialogState(lane.tabId, false, controller.signal)
    .then(() => {
      if (lane.dialogClearController === controller) {
        lane.dialogClearController = null;
      }
      if (controller.signal.aborted) return;
      if (expectedPhysicalId !== null && lane.physicalAttachId !== expectedPhysicalId) {
        return;
      }
      if (getExistingLane(state, lane.tabId) !== lane) return;
      if (resolveActiveDialogForLane(state, lane) !== null) {
        scheduleDialogClearWatch(state, lane, onCheckDrainComplete);
        return;
      }
      // Rearm forced-detach recovery if raw CDP work remains unsettled, and drain pending cleanups.
      if (lane.execution === "draining") {
        onCheckDrainComplete(lane);
      } else if (
        lane.execution === "idle" &&
        (lane.cleanups.size > 0 || lane.unsettledOps.size > 0)
      ) {
        lane.execution = "draining";
        acquireDrainToken(state, lane);
        onCheckDrainComplete(lane);
      }
    })
    .catch(() => {
      if (lane.dialogClearController === controller) {
        lane.dialogClearController = null;
      }
    });
}

export async function runDeferredCleanups(
  state: SchedulerState,
  lane: LaneState,
  hooks: CleanupCdpHooks,
): Promise<void> {
  if (lane.activeCleanupRun !== null) return;
  if (lane.cleanups.size === 0) return;
  if (resolveActiveDialog(state, lane.tabId) !== null) {
    scheduleDialogClearWatch(state, lane, hooks.checkDrainComplete);
    return;
  }
  const physicalAttachId =
    lane.physicalAttachId ?? getPublishedPhysicalAttachId(state, lane.tabId);
  if (!physicalAttachId) {
    lane.cleanups.clear();
    return;
  }

  const readiness = state.deps.attachmentCoordinator.getReadiness(lane.tabId);
  if (
    readiness === "detached" ||
    readiness === "detaching" ||
    readiness === "detach_failed"
  ) {
    lane.cleanups.clear();
    return;
  }

  const runToken = Symbol("cleanup-run");
  lane.activeCleanupRun = runToken;
  const allEntries = Array.from(lane.cleanups.entries());
  lane.cleanups.clear();
  const priorityEntries: Array<[string, OperationCleanupFn]> = [];
  const deferredReleaseEntries: Array<[string, OperationCleanupFn]> = [];
  for (const entry of allEntries) {
    if (entry[0].startsWith("release:")) {
      deferredReleaseEntries.push(entry);
    } else {
      priorityEntries.push(entry);
    }
  }
  const entries = [...priorityEntries, ...deferredReleaseEntries];
  const cleanupCtx: CleanupDispatchContext = {
    tabId: lane.tabId,
    physicalAttachId,
    getCurrentAttachmentGeneration: () =>
      state.deps.attachmentCoordinator.getAttachmentGeneration(lane.tabId),
    cdp: createTrackedCleanupCdp(state, lane, physicalAttachId, hooks),
  };

  try {
    for (let i = 0; i < entries.length; i++) {
      if (lane.activeCleanupRun !== runToken || lane.physicalAttachId !== physicalAttachId) {
        return;
      }
      const [, fn] = entries[i]!;
      if (resolveActiveDialog(state, lane.tabId) !== null) {
        for (let j = i; j < entries.length; j++) {
          const [remKey, remFn] = entries[j]!;
          if (!lane.cleanups.has(remKey)) {
            lane.cleanups.set(remKey, remFn);
          }
        }
        scheduleDialogClearWatch(state, lane, hooks.checkDrainComplete);
        return;
      }
      try {
        await fn(cleanupCtx);
      } catch {
        // Cleanup errors are best-effort and must not wedge the lane.
      }
      if (lane.activeCleanupRun !== runToken || lane.physicalAttachId !== physicalAttachId) {
        return;
      }
    }
  } finally {
    if (lane.activeCleanupRun === runToken) {
      lane.activeCleanupRun = null;
    }
  }
}
