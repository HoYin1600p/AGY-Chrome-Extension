import type {
  DialogOpeningEvent,
  OperationContext,
  PhysicalAttachmentId,
} from "./m3-ports.js";
import { scheduleDialogClearWatch } from "./tab-scheduler-cleanup.js";
import {
  checkDrainComplete,
  reconcileSupersededDrainingLane,
} from "./tab-scheduler-drain.js";
import {
  demoteLaneToUnattached,
  fenceSupersededExecutingLane,
  promoteLaneToPhysical,
  reconcileSupersededReservedLane,
  retireDisplacedCdpOps,
  teardownLaneTimersAndSubs,
  terminateAndDropLane,
} from "./tab-scheduler-lane.js";
import {
  getExistingLane,
  getPublishedPhysicalAttachId,
} from "./tab-scheduler-queries.js";
import {
  acquireDrainToken,
  clearAllSchedulerRegistries,
  clearForcedDetachTimer,
  deletePendingCleanupForAttachId,
  purgePendingCleanupsForTab,
  recordRecentlyRetiredPhysicalId,
  refreshHeldTokens,
  releaseActionToken,
  releaseDrainToken,
} from "./tab-scheduler-registry.js";
import {
  type LaneState,
  type SchedulerState,
  createAbortError,
  hasPendingDrainWork,
  isDialogForPhysical,
  makeDialogActiveError,
} from "./tab-scheduler-types.js";

export function reconcileConfirmedPhysicalAttach(
  state: SchedulerState,
  lane: LaneState,
  physicalAttachId: PhysicalAttachmentId,
): void {
  if (lane.physicalAttachId === null) {
    for (const op of lane.unsettledOps.values()) {
      if (op.kind === "cdp" && op.physicalAttachId === null) {
        op.physicalAttachId = physicalAttachId;
      }
    }
    promoteLaneToPhysical(state, lane, physicalAttachId);
    if (lane.execution === "idle" && hasPendingDrainWork(lane)) {
      lane.execution = "draining";
      acquireDrainToken(state, lane);
      checkDrainComplete(state, lane);
    } else if (lane.execution === "draining") {
      refreshHeldTokens(state, lane);
      checkDrainComplete(state, lane);
    } else if (lane.execution === "executing") {
      refreshHeldTokens(state, lane);
    }
    return;
  }
  if (lane.physicalAttachId === physicalAttachId) return;
  if (lane.execution === "draining" && lane.activeOp === null) {
    reconcileSupersededDrainingLane(state, lane, physicalAttachId);
  } else if (lane.execution === "idle" && lane.activeOp === null) {
    clearForcedDetachTimer(lane);
    if (lane.dialogClearController) {
      lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
      lane.dialogClearController = null;
    }
    retireDisplacedCdpOps(lane, physicalAttachId);
    demoteLaneToUnattached(state, lane);
    promoteLaneToPhysical(state, lane, physicalAttachId);
    if (hasPendingDrainWork(lane)) {
      lane.execution = "draining";
      acquireDrainToken(state, lane);
      checkDrainComplete(state, lane);
    }
  } else if (lane.execution === "executing" && lane.activeOp !== null) {
    fenceSupersededExecutingLane(state, lane, physicalAttachId);
  } else {
    reconcileSupersededReservedLane(state, lane, physicalAttachId);
  }
}

function handleDialogOpening(
  state: SchedulerState,
  lane: LaneState,
  event: DialogOpeningEvent,
): void {
  const matchesLanePhys = isDialogForPhysical(
    lane.tabId,
    lane.physicalAttachId,
    event.physicalAttachId,
  );
  if (matchesLanePhys) {
    // Disarm forced detach recovery: a modal dialog legitimately stalls CDP.
    clearForcedDetachTimer(lane);
  }

  // Record dialog on active operation only when it belongs to that operation's attachment.
  if (
    lane.activeOp &&
    !lane.activeOp.terminated &&
    isDialogForPhysical(
      lane.tabId,
      lane.activeOp.boundPhysicalId ?? lane.physicalAttachId,
      event.physicalAttachId,
    )
  ) {
    lane.activeOp.progress.interruptedByDialog = event.info;
  }

  // Fail fast all queued FIFO normal-lane waiters so they do not wait behind a modal dialog.
  if (lane.waiters.length > 0) {
    const err = makeDialogActiveError(event.dialogGeneration);
    const waiters = lane.waiters.splice(0, lane.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(err);
    }
  }

  // Ensure forced-detach recovery & deferred cleanups resume once this dialog clears.
  if (
    matchesLanePhys &&
    (lane.execution === "draining" || lane.unsettledOps.size > 0 || lane.cleanups.size > 0)
  ) {
    scheduleDialogClearWatch(state, lane, (l) => checkDrainComplete(state, l));
  }
}

function attachLaneDialogSubscription(state: SchedulerState, lane: LaneState): void {
  if (lane.dialogOpenUnsubscribe) return;
  lane.dialogOpenUnsubscribe = state.deps.dialogCoordinator.subscribeDialogOpening(
    lane.tabId,
    (event: DialogOpeningEvent) => {
      handleDialogOpening(state, lane, event);
    },
  );
}

export function getOrCreateLane(state: SchedulerState, tabId: number): LaneState {
  const livePhysicalId = getPublishedPhysicalAttachId(state, tabId) ?? null;
  const existingKey = state.laneKeyByTabId.get(tabId);
  let lane = existingKey !== undefined ? state.lanesByKey.get(existingKey) : undefined;

  let displacedPhysicalIds: Set<PhysicalAttachmentId> | undefined;
  if (lane && livePhysicalId === null && lane.physicalAttachId !== null) {
    const oldPhysical = lane.physicalAttachId;
    state.focusEmulationByAttachId.delete(oldPhysical);
    deletePendingCleanupForAttachId(state, lane.tabId, oldPhysical);
    if (lane.execution === "idle" && lane.activeOp === null && lane.waiters.length === 0) {
      displacedPhysicalIds = new Set<PhysicalAttachmentId>([
        ...lane.supersededPhysicalIds,
        oldPhysical,
      ]);
      terminateAndDropLane(state, lane, "Debugger detached.");
      lane = undefined;
    } else if (lane.execution === "idle" && lane.activeOp === null) {
      demoteLaneToUnattached(state, lane);
    }
  } else if (lane && livePhysicalId !== null && lane.physicalAttachId !== livePhysicalId) {
    reconcileConfirmedPhysicalAttach(state, lane, livePhysicalId);
  }

  if (!lane) {
    const key = livePhysicalId ?? `tab:${tabId}`;
    const existingByKey = state.lanesByKey.get(key);
    if (existingByKey) {
      lane = existingByKey;
      lane.tabId = tabId;
      state.laneKeyByTabId.set(tabId, key);
    } else {
      lane = {
        key,
        tabId,
        physicalAttachId: livePhysicalId,
        execution: "idle",
        activeOp: null,
        actionToken: null,
        drainToken: null,
        unsettledOps: new Map(),
        waiters: [],
        cleanups: new Map(),
        supersededPhysicalIds: displacedPhysicalIds ?? new Set(),
        focusEmulationEnabled:
          livePhysicalId !== null && state.focusEmulationByAttachId.has(livePhysicalId),
        forcedDetachTimer: null,
        forcedDetachTimerPhysicalId: null,
        dialogClearController: null,
        dialogOpenUnsubscribe: null,
        activeCleanupRun: null,
      };
      if (livePhysicalId !== null) {
        const pending = state.pendingCleanupsByAttachId.get(livePhysicalId);
        if (pending) {
          for (const [k, fn] of pending) {
            lane.cleanups.set(k, fn);
          }
          deletePendingCleanupForAttachId(state, tabId, livePhysicalId);
        }
      }
      state.lanesByKey.set(key, lane);
      state.laneKeyByTabId.set(tabId, key);
      attachLaneDialogSubscription(state, lane);
    }
  }

  return lane;
}

export function handlePhysicalAttach(
  state: SchedulerState,
  tabId: number,
  physicalAttachId: PhysicalAttachmentId,
): void {
  const lane = getExistingLane(state, tabId);
  if (!lane) return;
  const readiness = state.deps.attachmentCoordinator.getReadiness(tabId);
  if (readiness === "detaching" || readiness === "detach_failed") return;
  if (getPublishedPhysicalAttachId(state, tabId) !== physicalAttachId) return;
  reconcileConfirmedPhysicalAttach(state, lane, physicalAttachId);
}

export async function ensureFocusEmulation(
  state: SchedulerState,
  tabId: number,
  ctx: OperationContext,
): Promise<void> {
  ctx.assertActive();
  const physicalAttachId =
    getPublishedPhysicalAttachId(state, tabId) ?? ctx.physicalAttachId;
  if (state.focusEmulationByAttachId.has(physicalAttachId)) {
    return;
  }
  const lane = getExistingLane(state, tabId);
  if (lane && lane.focusEmulationEnabled && lane.physicalAttachId === physicalAttachId) {
    return;
  }

  await ctx.scopedCdp.sendCommand(
    { tabId },
    "Emulation.setFocusEmulationEnabled",
    { enabled: true },
    ctx.getAttachmentGeneration(),
  );

  state.focusEmulationByAttachId.add(physicalAttachId);
  if (lane) {
    lane.focusEmulationEnabled = true;
  }
}

export function onTabRemoved(state: SchedulerState, tabId: number): void {
  const coordPhysId = state.deps.attachmentCoordinator.getPhysicalAttachId(tabId);
  if (coordPhysId !== undefined) {
    recordRecentlyRetiredPhysicalId(state, coordPhysId);
  }
  const transportPhysId = state.deps.cdp.getPhysicalAttachId?.(tabId);
  if (transportPhysId !== undefined) {
    recordRecentlyRetiredPhysicalId(state, transportPhysId);
  }
  const lane = getExistingLane(state, tabId);
  if (!lane) {
    purgePendingCleanupsForTab(state, tabId);
    state.retiredPhysicalIdsByTab.delete(tabId);
    return;
  }
  if (lane.physicalAttachId !== null) {
    recordRecentlyRetiredPhysicalId(state, lane.physicalAttachId);
    state.focusEmulationByAttachId.delete(lane.physicalAttachId);
    deletePendingCleanupForAttachId(state, tabId, lane.physicalAttachId);
  }
  purgePendingCleanupsForTab(state, tabId);
  terminateAndDropLane(state, lane, `Tab ${tabId} was closed.`);
  state.retiredPhysicalIdsByTab.delete(tabId);
}

export function onEmergencyStop(state: SchedulerState): void {
  const allLanes = Array.from(state.lanesByKey.values());
  for (const lane of allLanes) {
    if (lane.physicalAttachId !== null) {
      state.focusEmulationByAttachId.delete(lane.physicalAttachId);
      deletePendingCleanupForAttachId(state, lane.tabId, lane.physicalAttachId);
    }
    terminateAndDropLane(state, lane, "Emergency stop activated.");
  }
  clearAllSchedulerRegistries(state);
}

export function disposeScheduler(
  state: SchedulerState,
  detachUnsubscribe: () => void,
  physicalLifecycleUnsubscribe: (() => void) | null,
): void {
  state.disposed = true;
  detachUnsubscribe();
  physicalLifecycleUnsubscribe?.();
  for (const lane of state.lanesByKey.values()) {
    teardownLaneTimersAndSubs(lane);
    releaseActionToken(lane);
    releaseDrainToken(lane);
  }
  clearAllSchedulerRegistries(state);
}
