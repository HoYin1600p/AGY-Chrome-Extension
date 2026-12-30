import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionProgress,
  DialogOpeningEvent,
  OperationContext,
  TrackRawOperationOptions,
} from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { createScopedCdp } from "./tab-scheduler-cdp.js";
import {
  checkDrainComplete,
  revertReservedExecution,
  wakeNextWaiterIfIdle,
} from "./tab-scheduler-drain.js";
import { getOrCreateLane } from "./tab-scheduler-lifecycle.js";
import { buildOperationContext } from "./tab-scheduler-op-context.js";
import { assertAdmissionEligible } from "./tab-scheduler-op-guards.js";
import {
  assertNoActiveDialog,
  getExistingLane,
  getPublishedPhysicalAttachId,
  getTabAuthorityRevision,
  resolveActiveDialog,
} from "./tab-scheduler-queries.js";
import {
  acquireActionToken,
  acquireDrainToken,
  clearForcedDetachTimer,
  clearHandoffBarrierIfDrained,
  notifyDrainComplete,
  releaseActionToken,
  releaseDrainToken,
} from "./tab-scheduler-registry.js";
import {
  type ActiveOperation,
  type LaneState,
  type QueuedWaiter,
  type SchedulerState,
  createAbortError,
  hasPendingDrainWork,
  isDialogForPhysical,
  makeDialogActiveError,
  makeNotStartedCancelError,
} from "./tab-scheduler-types.js";

function enqueueLaneWaiter(
  state: SchedulerState,
  lane: LaneState,
  tabId: number,
  lease: LeaseRecord,
  deadlineAtMs: number,
  signal: AbortSignal,
  authorityRevision: number,
  front: boolean,
  beforeWait?: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const waiter: QueuedWaiter = {
      id: state.nextWaiterId++,
      tabId,
      lease,
      deadlineAtMs,
      signal,
      authorityRevision,
      execute: resolve,
      reject,
      cleanup: () => {
        signal.removeEventListener("abort", onAbort);
      },
    };
    const onAbort = (): void => {
      const idx = lane.waiters.indexOf(waiter);
      if (idx >= 0) {
        lane.waiters.splice(idx, 1);
        waiter.cleanup();
        reject(makeNotStartedCancelError(signal));
      }
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (front) {
      lane.waiters.unshift(waiter);
    } else {
      lane.waiters.push(waiter);
    }
    beforeWait?.();
  });
}

export async function raceWithDialogOpen<T>(
  state: SchedulerState,
  tabId: number,
  factory: (scopedCdp: CdpPort, opSignal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  assertNoActiveDialog(state, tabId);
  if (signal.aborted) {
    throw makeNotStartedCancelError(signal);
  }

  const opController = new AbortController();
  let dialogError: PolicyError | null = null;
  let settled = false;

  const onExternalAbort = (): void => {
    if (!opController.signal.aborted) {
      opController.abort(signal.reason ?? createAbortError());
    }
  };
  signal.addEventListener("abort", onExternalAbort, { once: true });

  const trackIfLaneExists = <R>(
    label: string,
    rawFactory: () => Promise<R>,
    options?: TrackRawOperationOptions,
  ): Promise<R> => {
    const lane = getExistingLane(state, tabId);
    const opId = state.nextOpId++;
    const kind = options?.kind ?? "other";
    if (lane) {
      lane.unsettledOps.set(opId, {
        id: opId,
        label,
        kind,
        physicalAttachId:
          kind === "cdp"
            ? (lane.physicalAttachId ?? getPublishedPhysicalAttachId(state, tabId) ?? null)
            : null,
      });
    }
    const p = rawFactory();
    const onSettle = (): void => {
      if (lane) {
        if (!lane.unsettledOps.delete(opId)) return;
        checkDrainComplete(state, lane);
      }
    };
    p.then(onSettle, onSettle);
    return p;
  };

  let rejectRace!: (err: unknown) => void;
  const dialogRacePromise = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });

  const unsubDialog = state.deps.dialogCoordinator.subscribeDialogOpening(
    tabId,
    (event: DialogOpeningEvent) => {
      if (settled) return;
      const err = makeDialogActiveError(event.dialogGeneration);
      dialogError = err;
      if (!opController.signal.aborted) {
        opController.abort(err);
      }
      rejectRace(err);
    },
  );

  const postSubDialog = resolveActiveDialog(state, tabId);
  if (postSubDialog !== null) {
    settled = true;
    unsubDialog();
    signal.removeEventListener("abort", onExternalAbort);
    throw makeDialogActiveError(postSubDialog.dialogGeneration);
  }

  const scopedCdp = createScopedCdp(state, {
    tabId,
    opSignal: opController.signal,
    trackRaw: trackIfLaneExists,
    assertActive: () => {
      if (settled) {
        throw new PolicyError(
          makeProtocolError("CANCELLED", "Operation already terminated.", "not_started", false),
        );
      }
      if (dialogError) {
        throw dialogError;
      }
      if (opController.signal.aborted) {
        throw opController.signal.reason ?? createAbortError();
      }
    },
    onDialogOpened: (event) => {
      if (!dialogError) {
        dialogError = makeDialogActiveError(event.dialogGeneration);
      }
    },
  });

  try {
    const opPromise = Promise.resolve().then(() => factory(scopedCdp, opController.signal));
    const result = await Promise.race([opPromise, dialogRacePromise]);
    if (dialogError) {
      throw dialogError;
    }
    assertNoActiveDialog(state, tabId);
    return result;
  } catch (err) {
    if (dialogError) {
      throw dialogError;
    }
    const active = resolveActiveDialog(state, tabId);
    if (active !== null) {
      throw makeDialogActiveError(active.dialogGeneration);
    }
    throw err;
  } finally {
    settled = true;
    unsubDialog();
    signal.removeEventListener("abort", onExternalAbort);
  }
}

export async function runNormalLane<T>(
  state: SchedulerState,
  tabId: number,
  lease: LeaseRecord,
  deadlineAtMs: number,
  signal: AbortSignal,
  op: (ctx: OperationContext) => Promise<T>,
): Promise<T> {
  assertAdmissionEligible(state, tabId, lease, deadlineAtMs, signal);
  const capturedAuthorityRevision = getTabAuthorityRevision(state, tabId);
  const reservedLane = getOrCreateLane(state, tabId);

  if (reservedLane.execution !== "idle" || hasPendingDrainWork(reservedLane)) {
    if (reservedLane.execution === "idle") {
      reservedLane.execution = "draining";
      acquireDrainToken(state, reservedLane);
      checkDrainComplete(state, reservedLane);
    }
    await enqueueLaneWaiter(
      state,
      reservedLane,
      tabId,
      lease,
      deadlineAtMs,
      signal,
      capturedAuthorityRevision,
      false,
    );
  } else {
    reservedLane.execution = "executing";
    acquireActionToken(state, reservedLane);
    clearForcedDetachTimer(reservedLane);
  }

  const assertWaiterEligible = (): void => {
    assertAdmissionEligible(
      state,
      tabId,
      lease,
      deadlineAtMs,
      signal,
      capturedAuthorityRevision,
    );
  };

  // Never execute on a freshly recreated idle lane if the reserved lane was dropped mid-handoff.
  let activeLane = getExistingLane(state, tabId);
  while (
    activeLane === reservedLane &&
    activeLane.execution === "executing" &&
    activeLane.activeOp === null &&
    hasPendingDrainWork(activeLane)
  ) {
    try {
      assertWaiterEligible();
    } catch (err) {
      revertReservedExecution(state, activeLane);
      throw err;
    }
    const laneToRevert = activeLane;
    await enqueueLaneWaiter(
      state,
      reservedLane,
      tabId,
      lease,
      deadlineAtMs,
      signal,
      capturedAuthorityRevision,
      true,
      () => {
        revertReservedExecution(state, laneToRevert);
      },
    );
    activeLane = getExistingLane(state, tabId);
  }
  if (
    activeLane !== reservedLane ||
    activeLane.execution !== "executing" ||
    activeLane.activeOp !== null
  ) {
    if (activeLane === reservedLane) {
      revertReservedExecution(state, activeLane);
    }
    throw new PolicyError(
      makeProtocolError(
        "CANCELLED",
        "Operation lane was torn down before execution started.",
        "not_started",
        false,
      ),
    );
  }

  // Re-check dialog, abort, pause, and live ownership before running.
  try {
    assertWaiterEligible();
  } catch (err) {
    revertReservedExecution(state, activeLane);
    throw err;
  }

  const opController = new AbortController();
  const onExternalAbort = (): void => {
    if (!opController.signal.aborted) {
      opController.abort(signal.reason ?? createAbortError());
    }
  };
  signal.addEventListener("abort", onExternalAbort, { once: true });

  const progress: ActionProgress = {
    phase: "preparing",
    mutatingDispatched: false,
    decisiveDispatched: false,
    confirmed: false,
    witnessKind: "decisive_dispatched_or_settled",
    stepsCompleted: 0,
  };

  const activeOp: ActiveOperation = {
    controller: opController,
    progress,
    opSignal: opController.signal,
    authorityRevision: capturedAuthorityRevision,
    boundPhysicalId: activeLane.physicalAttachId,
    terminated: false,
    unsubscribeDialog: null,
  };
  activeLane.activeOp = activeOp;

  activeOp.unsubscribeDialog = state.deps.dialogCoordinator.subscribeDialogOpening(
    tabId,
    (event: DialogOpeningEvent) => {
      if (
        !activeOp.terminated &&
        isDialogForPhysical(
          tabId,
          activeOp.boundPhysicalId ?? activeLane.physicalAttachId,
          event.physicalAttachId,
        )
      ) {
        progress.interruptedByDialog = event.info;
      }
    },
  );

  const ctx = buildOperationContext(state, {
    tabId,
    activeLane,
    activeOp,
    lease,
    deadlineAtMs,
  });

  try {
    return await op(ctx);
  } finally {
    activeOp.terminated = true;
    activeOp.unsubscribeDialog?.();
    activeOp.unsubscribeDialog = null;
    signal.removeEventListener("abort", onExternalAbort);
    if (activeLane.activeOp === activeOp) {
      activeLane.activeOp = null;
    }
    // Transition executing -> draining -> idle, swapping action token for drain token.
    if (activeLane.execution === "executing") {
      if (hasPendingDrainWork(activeLane)) {
        activeLane.execution = "draining";
        acquireDrainToken(state, activeLane);
        releaseActionToken(activeLane);
        checkDrainComplete(state, activeLane);
      } else {
        activeLane.execution = "idle";
        releaseActionToken(activeLane);
        releaseDrainToken(activeLane);
        clearHandoffBarrierIfDrained(state, activeLane.tabId);
        notifyDrainComplete(state, activeLane.tabId);
        wakeNextWaiterIfIdle(state, activeLane);
      }
    } else {
      releaseActionToken(activeLane);
    }
  }
}
