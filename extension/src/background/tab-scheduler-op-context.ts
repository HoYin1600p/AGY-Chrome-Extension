import type { DocumentGeneration } from "../shared/generated/protocol.js";
import type {
  OperationContext,
  TrackRawOperationOptions,
} from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { createScopedCdp } from "./tab-scheduler-cdp.js";
import { scheduleDialogClearWatch } from "./tab-scheduler-cleanup.js";
import { checkDrainComplete } from "./tab-scheduler-drain.js";
import {
  assertOperationActive,
  ensureOperationPhysicalId,
} from "./tab-scheduler-op-guards.js";
import {
  getExistingLane,
  getPublishedPhysicalAttachId,
  resolveActiveDialog,
} from "./tab-scheduler-queries.js";
import {
  acquireDrainToken,
  deletePendingCleanupForAttachId,
  registerSchedulerResource,
} from "./tab-scheduler-registry.js";
import {
  type ActiveOperation,
  type LaneState,
  type SchedulerState,
  isDialogForPhysical,
} from "./tab-scheduler-types.js";

function createLateObjectReleaseHandler(
  state: SchedulerState,
  tabId: number,
  activeLane: LaneState,
  activeOp: ActiveOperation,
): (target: chrome.debugger.DebuggerSession, objectId: string) => void {
  return (target, objectId) => {
    const physId = activeOp.boundPhysicalId ?? activeLane.physicalAttachId;
    if (
      !physId ||
      getExistingLane(state, tabId) !== activeLane ||
      activeLane.physicalAttachId !== physId
    ) {
      return;
    }
    const releaseKey = `release:${target.tabId ?? tabId}:${target.sessionId ?? "root"}:${objectId}`;
    registerSchedulerResource(state, tabId, physId, releaseKey, async (c) => {
      const gen = c.getCurrentAttachmentGeneration();
      if (!gen) return;
      const releaseSignal =
        typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(500)
          : new AbortController().signal;
      await c.cdp
        .sendCommand(target, "Runtime.releaseObject", { objectId }, gen, releaseSignal)
        .catch(() => undefined);
    });
    if (resolveActiveDialog(state, tabId) === null) {
      if (activeLane.execution === "draining") {
        checkDrainComplete(state, activeLane);
      } else if (activeLane.execution === "idle" && activeLane.activeCleanupRun === null) {
        activeLane.execution = "draining";
        acquireDrainToken(state, activeLane);
        checkDrainComplete(state, activeLane);
      }
    } else {
      scheduleDialogClearWatch(state, activeLane, (l) => checkDrainComplete(state, l));
    }
  };
}

function createTrackRawOperation(
  state: SchedulerState,
  tabId: number,
  activeLane: LaneState,
  activeOp: ActiveOperation,
  assertActive: () => void,
): <R>(
  label: string,
  factory: () => Promise<R>,
  options?: TrackRawOperationOptions,
) => Promise<R> {
  return <R>(
    label: string,
    factory: () => Promise<R>,
    options?: TrackRawOperationOptions,
  ): Promise<R> => {
    assertActive();
    const opId = state.nextOpId++;
    const kind = options?.kind ?? "other";
    activeLane.unsettledOps.set(opId, {
      id: opId,
      label,
      kind,
      physicalAttachId:
        kind === "cdp"
          ? (activeOp.boundPhysicalId ??
            activeLane.physicalAttachId ??
            getPublishedPhysicalAttachId(state, tabId) ??
            null)
          : null,
    });
    let p: Promise<R>;
    try {
      p = factory();
    } catch (err) {
      activeLane.unsettledOps.delete(opId);
      checkDrainComplete(state, activeLane);
      throw err;
    }
    const onSettle = (): void => {
      if (!activeLane.unsettledOps.delete(opId)) return;
      checkDrainComplete(state, activeLane);
    };
    p.then(onSettle, onSettle);
    return p;
  };
}

export interface BuildOperationContextInput {
  readonly tabId: number;
  readonly activeLane: LaneState;
  readonly activeOp: ActiveOperation;
  readonly lease: LeaseRecord;
  readonly deadlineAtMs: number;
}

export function buildOperationContext(
  state: SchedulerState,
  input: BuildOperationContextInput,
): OperationContext {
  const { tabId, activeLane, activeOp, lease, deadlineAtMs } = input;
  const { progress, controller: opController } = activeOp;
  const ensurePhysicalId = () =>
    ensureOperationPhysicalId(state, tabId, activeLane, activeOp);
  const assertActive = () =>
    assertOperationActive(state, {
      tabId,
      activeLane,
      activeOp,
      lease,
      deadlineAtMs,
    });
  const trackRawOperation = createTrackRawOperation(
    state,
    tabId,
    activeLane,
    activeOp,
    assertActive,
  );
  const scopedCdp = createScopedCdp(state, {
    tabId,
    opSignal: opController.signal,
    trackRaw: trackRawOperation,
    assertActive,
    onDialogOpened: (event) => {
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
    isDialogForThisOp: (dialogPhysId) =>
      isDialogForPhysical(
        tabId,
        activeOp.boundPhysicalId ?? activeLane.physicalAttachId,
        dialogPhysId,
      ),
    getMismatchOutcome: () => (progress.mutatingDispatched ? "unknown" : "not_started"),
    onLateObjectId: createLateObjectReleaseHandler(state, tabId, activeLane, activeOp),
  });

  const isStaleBoundLane = (): boolean =>
    activeOp.terminated ||
    (activeOp.boundPhysicalId !== null &&
      activeLane.physicalAttachId !== null &&
      activeLane.physicalAttachId !== activeOp.boundPhysicalId);

  return {
    tabId,
    get physicalAttachId() {
      return ensurePhysicalId();
    },
    getAttachmentGeneration: () =>
      state.deps.attachmentCoordinator.getAttachmentGeneration(tabId),
    getLiveDocumentGeneration: () => state.deps.getDocumentGeneration?.(tabId),
    assertDocumentGeneration: (expectedDocGen: DocumentGeneration) => {
      assertActive();
      const liveDocGen = state.deps.getDocumentGeneration?.(tabId);
      if (liveDocGen !== undefined && liveDocGen !== expectedDocGen) {
        throw new PolicyError(
          makeProtocolError(
            "STALE_ELEMENT_REF",
            `Tab ${tabId} navigated (expected documentGeneration ${expectedDocGen}, got ${liveDocGen}).`,
            progress.mutatingDispatched ? "unknown" : "not_started",
            !progress.mutatingDispatched,
          ),
        );
      }
    },
    scopedCdp,
    signal: opController.signal,
    progress,
    deadlineAtMs,
    trackRawOperation,
    isTerminated: () => activeOp.terminated,
    assertActive,
    registerCleanup: (key, fn) => {
      if (isStaleBoundLane()) return;
      const physId = ensurePhysicalId();
      registerSchedulerResource(state, tabId, physId, key, fn);
    },
    unregisterCleanup: (key) => {
      if (isStaleBoundLane()) return;
      activeLane.cleanups.delete(key);
      const physId = activeLane.physicalAttachId;
      if (physId) {
        const pending = state.pendingCleanupsByAttachId.get(physId);
        if (pending) {
          pending.delete(key);
          if (pending.size === 0) {
            deletePendingCleanupForAttachId(state, tabId, physId);
          }
        }
      }
    },
  };
}
