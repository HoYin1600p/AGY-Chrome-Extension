import type { PhysicalAttachmentId } from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  runDeferredCleanups,
  scheduleDialogClearWatch,
} from "./tab-scheduler-cleanup.js";
import {
  demoteLaneToUnattached,
  handlePhysicalDetach,
  promoteLaneToPhysical,
  retireDisplacedCdpOps,
} from "./tab-scheduler-lane.js";
import {
  getExistingLane,
  getPublishedPhysicalAttachId,
  getTabAuthorityRevision,
  isTabAdmissionBlocked,
  isTabFullyBlocked,
  resolveActiveDialog,
  resolveActiveDialogForLane,
} from "./tab-scheduler-queries.js";
import {
  acquireActionToken,
  acquireDrainToken,
  clearForcedDetachTimer,
  clearHandoffBarrierIfDrained,
  notifyDrainComplete,
  refreshHeldTokens,
  releaseActionToken,
  releaseDrainToken,
} from "./tab-scheduler-registry.js";
import {
  type LaneState,
  type SchedulerState,
  createAbortError,
  hasPendingDrainWork,
  hasUnsettledCdpOps,
  makeDialogActiveError,
  makeNotStartedCancelError,
  makeTabBlockedError,
} from "./tab-scheduler-types.js";

export function armForcedDetachTimerIfNeeded(
  state: SchedulerState,
  lane: LaneState,
): void {
  if (lane.execution !== "draining") {
    clearForcedDetachTimer(lane);
    return;
  }
  if (!hasUnsettledCdpOps(lane)) {
    // Never force-detach for slow navigation settlement or non-CDP ops.
    clearForcedDetachTimer(lane);
    return;
  }
  if (resolveActiveDialogForLane(state, lane) !== null) {
    clearForcedDetachTimer(lane);
    scheduleDialogClearWatch(state, lane, (l) => checkDrainComplete(state, l));
    return;
  }
  if (lane.forcedDetachTimer !== null) {
    if (lane.forcedDetachTimerPhysicalId === lane.physicalAttachId) return;
    clearForcedDetachTimer(lane);
  }

  const targetPhysicalId = lane.physicalAttachId;
  lane.forcedDetachTimerPhysicalId = targetPhysicalId;
  const { cdp, attachmentCoordinator, forcedDetachCeilingMs } = state.deps;
  lane.forcedDetachTimer = setTimeout(() => {
    lane.forcedDetachTimer = null;
    lane.forcedDetachTimerPhysicalId = null;
    if (lane.execution !== "draining") return;
    if (!hasUnsettledCdpOps(lane)) return;
    if (resolveActiveDialogForLane(state, lane) !== null) {
      scheduleDialogClearWatch(state, lane, (l) => checkDrainComplete(state, l));
      return;
    }
    if (lane.physicalAttachId !== targetPhysicalId) return;
    const hasPendingTransportAttach =
      cdp.getInFlightAttachTabs?.().includes(lane.tabId) === true;
    if (
      targetPhysicalId === null &&
      (hasPendingTransportAttach ||
        (cdp.isAttached(lane.tabId) &&
          getPublishedPhysicalAttachId(state, lane.tabId) === undefined))
    ) {
      armForcedDetachTimerIfNeeded(state, lane);
      return;
    }

    void attachmentCoordinator
      .detachTab(lane.tabId, "forced_drain_timeout", {
        force: true,
        expectedPhysicalAttachId: targetPhysicalId ?? undefined,
        origin: "programmatic",
      })
      .then((detached) => {
        // Handle confirmed physical detach even if Chrome emits no separate native onDetach event.
        if (
          getExistingLane(state, lane.tabId) !== lane ||
          lane.physicalAttachId !== targetPhysicalId ||
          lane.execution !== "draining"
        ) {
          return;
        }
        if (detached) {
          handlePhysicalDetach(state, lane.tabId, targetPhysicalId ?? undefined);
          return;
        }
        const readiness = attachmentCoordinator.getReadiness(lane.tabId);
        if (readiness === "detaching" || readiness === "detach_failed") {
          return;
        }
        const livePhysicalId = getPublishedPhysicalAttachId(state, lane.tabId) ?? null;
        if (livePhysicalId === null) {
          armForcedDetachTimerIfNeeded(state, lane);
          return;
        }
        if (livePhysicalId !== targetPhysicalId) {
          reconcileSupersededDrainingLane(state, lane, livePhysicalId);
        }
      })
      .catch(() => undefined);
  }, Math.max(10, forcedDetachCeilingMs));
}

export function wakeNextWaiterIfIdle(state: SchedulerState, lane: LaneState): void {
  if (lane.execution !== "idle") return;
  if (hasPendingDrainWork(lane)) {
    // Never admit the next normal-lane op while cleanup or unsettled raw ops remain.
    lane.execution = "draining";
    acquireDrainToken(state, lane);
    checkDrainComplete(state, lane);
    return;
  }
  if (lane.waiters.length === 0) return;

  if (lane.activeOp === null) {
    const livePhysicalId = getPublishedPhysicalAttachId(state, lane.tabId) ?? null;
    if (livePhysicalId !== lane.physicalAttachId) {
      demoteLaneToUnattached(state, lane);
      if (livePhysicalId !== null) {
        promoteLaneToPhysical(state, lane, livePhysicalId);
      }
    }
    if (hasPendingDrainWork(lane)) {
      lane.execution = "draining";
      acquireDrainToken(state, lane);
      checkDrainComplete(state, lane);
      return;
    }
  }

  const dialog = resolveActiveDialog(state, lane.tabId);
  if (dialog !== null) {
    const err = makeDialogActiveError(dialog.dialogGeneration);
    const waiters = lane.waiters.splice(0, lane.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(err);
    }
    return;
  }

  while (lane.waiters.length > 0) {
    const next = lane.waiters.shift()!;
    next.cleanup();
    if (next.signal.aborted) {
      next.reject(makeNotStartedCancelError(next.signal));
      continue;
    }
    if (state.deps.now() >= next.deadlineAtMs) {
      next.reject(
        new PolicyError(
          makeProtocolError(
            "TIMEOUT",
            "Request deadline exceeded while queued on tab scheduler.",
            "not_started",
            false,
          ),
        ),
      );
      continue;
    }
    if (state.deps.isPaused()) {
      next.reject(
        new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            "Browser control is paused by the user.",
            "not_started",
            false,
          ),
        ),
      );
      continue;
    }
    if (isTabAdmissionBlocked(state, next.tabId)) {
      next.reject(
        makeTabBlockedError(
          next.tabId,
          "not_started",
          isTabFullyBlocked(state, next.tabId) ? "waiting_for_human" : "handoff_pending",
        ),
      );
      continue;
    }
    if (getTabAuthorityRevision(state, next.tabId) !== next.authorityRevision) {
      next.reject(
        makeTabBlockedError(next.tabId, "not_started", "authority_revision_changed"),
      );
      continue;
    }
    if (!state.deps.isLeaseCurrent(next.lease)) {
      next.reject(
        new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${next.tabId} is no longer active.`,
            "not_started",
            false,
          ),
        ),
      );
      continue;
    }
    // Synchronously reserve the lane BEFORE waking the queued caller so no new
    // idle arrival can race ahead of it in the same microtask turn.
    lane.execution = "executing";
    acquireActionToken(state, lane);
    clearForcedDetachTimer(lane);
    next.execute();
    return;
  }
}

export function revertReservedExecution(state: SchedulerState, lane: LaneState): void {
  releaseActionToken(lane);
  if (lane.execution !== "executing" || lane.activeOp !== null) return;
  if (hasPendingDrainWork(lane)) {
    lane.execution = "draining";
    acquireDrainToken(state, lane);
    checkDrainComplete(state, lane);
    return;
  }
  lane.execution = "idle";
  releaseDrainToken(lane);
  clearHandoffBarrierIfDrained(state, lane.tabId);
  notifyDrainComplete(state, lane.tabId);
  wakeNextWaiterIfIdle(state, lane);
}

export function checkDrainComplete(state: SchedulerState, lane: LaneState): void {
  if (lane.execution !== "draining") return;
  if (lane.unsettledOps.size > 0) {
    armForcedDetachTimerIfNeeded(state, lane);
    return;
  }
  if (lane.activeCleanupRun !== null) return;
  clearForcedDetachTimer(lane);

  if (lane.cleanups.size > 0) {
    if (resolveActiveDialog(state, lane.tabId) !== null) {
      // Keep lane in draining state with drain token held until dialog clears and cleanups run.
      scheduleDialogClearWatch(state, lane, (l) => checkDrainComplete(state, l));
      return;
    }
    const beforePhys = lane.physicalAttachId;
    void runDeferredCleanups(state, lane, {
      armForcedDetachTimer: (l) => armForcedDetachTimerIfNeeded(state, l),
      checkDrainComplete: (l) => checkDrainComplete(state, l),
    }).finally(() => {
      if (getExistingLane(state, lane.tabId) !== lane) return;
      if (lane.physicalAttachId !== beforePhys) return;
      if (lane.execution === "draining") {
        checkDrainComplete(state, lane);
      }
    });
    return;
  }

  lane.execution = "idle";
  releaseDrainToken(lane);
  clearHandoffBarrierIfDrained(state, lane.tabId);
  notifyDrainComplete(state, lane.tabId);
  wakeNextWaiterIfIdle(state, lane);
}

export function reconcileSupersededDrainingLane(
  state: SchedulerState,
  lane: LaneState,
  livePhysicalId: PhysicalAttachmentId | null,
): void {
  clearForcedDetachTimer(lane);
  if (lane.dialogClearController) {
    lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
    lane.dialogClearController = null;
  }
  retireDisplacedCdpOps(lane, livePhysicalId);
  demoteLaneToUnattached(state, lane);
  if (livePhysicalId !== null) {
    promoteLaneToPhysical(state, lane, livePhysicalId);
  }
  if (hasPendingDrainWork(lane)) {
    lane.execution = "draining";
    refreshHeldTokens(state, lane);
    acquireDrainToken(state, lane);
    checkDrainComplete(state, lane);
    return;
  }
  lane.execution = "idle";
  releaseDrainToken(lane);
  clearHandoffBarrierIfDrained(state, lane.tabId);
  notifyDrainComplete(state, lane.tabId);
  wakeNextWaiterIfIdle(state, lane);
}
