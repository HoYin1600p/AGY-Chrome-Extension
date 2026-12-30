import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  DialogOpeningEvent,
  PhysicalAttachmentId,
  TrackRawOperationOptions,
} from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  getExistingLane,
  getPublishedPhysicalAttachId,
  resolveActiveDialog,
} from "./tab-scheduler-queries.js";
import {
  type LaneState,
  type SchedulerState,
  createAbortError,
  extractLateObjectId,
  makeDialogActiveError,
} from "./tab-scheduler-types.js";

function proxyBaseCdpMethods(baseCdp: CdpPort): Omit<CdpPort, "sendCommand"> {
  return {
    attach: (id) => baseCdp.attach(id),
    detach: (id, expectedGen) => baseCdp.detach(id, expectedGen),
    getTargets: () => baseCdp.getTargets(),
    onEvent: (listener) => baseCdp.onEvent(listener),
    onDetach: (listener) => baseCdp.onDetach(listener),
    getAttachmentGeneration: (id) => baseCdp.getAttachmentGeneration(id),
    getDetachEpoch: baseCdp.getDetachEpoch
      ? (id) => baseCdp.getDetachEpoch!(id)
      : undefined,
    isAttached: (id) => baseCdp.isAttached(id),
    isUserDetached: baseCdp.isUserDetached
      ? (id) => baseCdp.isUserDetached!(id)
      : undefined,
    clearUserDetached: baseCdp.clearUserDetached
      ? (id) => baseCdp.clearUserDetached!(id)
      : undefined,
    restoreAttachment: baseCdp.restoreAttachment
      ? (id, gen) => baseCdp.restoreAttachment!(id, gen)
      : undefined,
    allocateRestoredAttachmentGeneration: baseCdp.allocateRestoredAttachmentGeneration
      ? (id, epoch) => baseCdp.allocateRestoredAttachmentGeneration!(id, epoch)
      : undefined,
    clearLocalAttachment: baseCdp.clearLocalAttachment
      ? (id) => baseCdp.clearLocalAttachment!(id)
      : undefined,
  };
}

export interface CleanupCdpHooks {
  readonly armForcedDetachTimer: (lane: LaneState) => void;
  readonly checkDrainComplete: (lane: LaneState) => void;
}

export function createTrackedCleanupCdp(
  state: SchedulerState,
  lane: LaneState,
  cleanupPhysicalAttachId: PhysicalAttachmentId,
  hooks: CleanupCdpHooks,
): CdpPort {
  const baseCdp = state.deps.cdp;
  return {
    ...proxyBaseCdpMethods(baseCdp),
    sendCommand: <T = unknown>(
      target: chrome.debugger.DebuggerSession,
      method: string,
      params?: Record<string, unknown>,
      expectedAttachmentGeneration?: AttachmentGeneration,
      signal?: AbortSignal,
    ): Promise<T> => {
      if (
        getExistingLane(state, lane.tabId) !== lane ||
        lane.physicalAttachId !== cleanupPhysicalAttachId ||
        getPublishedPhysicalAttachId(state, lane.tabId) !== cleanupPhysicalAttachId
      ) {
        return Promise.reject(
          new PolicyError(
            makeProtocolError(
              "CANCELLED",
              "Physical attachment changed before cleanup command dispatched.",
              "not_started",
              false,
            ),
          ),
        );
      }
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error
            ? signal.reason
            : createAbortError("Cleanup command aborted before dispatch."),
        );
      }
      const opId = state.nextOpId++;
      lane.unsettledOps.set(opId, {
        id: opId,
        label: `cleanup:${method}`,
        kind: "cdp",
        physicalAttachId: cleanupPhysicalAttachId,
      });
      hooks.armForcedDetachTimer(lane);
      let p: Promise<T>;
      try {
        p = baseCdp.sendCommand<T>(
          target,
          method,
          params,
          expectedAttachmentGeneration,
          undefined,
        );
      } catch (err) {
        lane.unsettledOps.delete(opId);
        hooks.armForcedDetachTimer(lane);
        throw err;
      }
      const onSettle = (): void => {
        if (lane.physicalAttachId !== cleanupPhysicalAttachId) return;
        if (!lane.unsettledOps.delete(opId)) return;
        if (lane.execution === "draining" && lane.activeCleanupRun === null) {
          hooks.checkDrainComplete(lane);
        } else {
          hooks.armForcedDetachTimer(lane);
        }
      };
      p.then(onSettle, onSettle);
      if (!signal) {
        return p;
      }
      return new Promise<T>((resolve, reject) => {
        let settled = false;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : createAbortError("Cleanup command aborted."),
          );
        };
        const cleanupListener = (): void => {
          signal.removeEventListener("abort", onAbort);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        p.then(
          (val) => {
            if (settled) return;
            settled = true;
            cleanupListener();
            resolve(val);
          },
          (err) => {
            if (settled) return;
            settled = true;
            cleanupListener();
            reject(err);
          },
        );
      });
    },
  };
}

export interface ScopedCdpOptions {
  readonly tabId: number;
  readonly opSignal: AbortSignal;
  readonly trackRaw: <T>(
    label: string,
    factory: () => Promise<T>,
    options?: TrackRawOperationOptions,
  ) => Promise<T>;
  readonly assertActive: () => void;
  readonly onDialogOpened?: (event: DialogOpeningEvent) => void;
  readonly isDialogForThisOp?: (dialogPhysId: PhysicalAttachmentId) => boolean;
  readonly getMismatchOutcome?: () => "unknown" | "not_started";
  readonly onLateObjectId?: (
    target: chrome.debugger.DebuggerSession,
    objectId: string,
  ) => void;
}

export function createScopedCdp(
  state: SchedulerState,
  options: ScopedCdpOptions,
): CdpPort {
  const {
    tabId,
    opSignal,
    trackRaw,
    assertActive,
    onDialogOpened,
    isDialogForThisOp,
    getMismatchOutcome,
    onLateObjectId,
  } = options;
  const baseCdp = state.deps.cdp;
  const dialogCoordinator = state.deps.dialogCoordinator;

  const checkDialogMismatch = (): boolean => {
    const activeRec =
      typeof dialogCoordinator.getActiveDialog === "function"
        ? dialogCoordinator.getActiveDialog(tabId)
        : undefined;
    if (
      isDialogForThisOp &&
      activeRec !== undefined &&
      !isDialogForThisOp(activeRec.physicalAttachId)
    ) {
      return true;
    }
    return false;
  };

  const makeAttachmentChangedError = (outcomeFallback: "unknown" | "not_started"): PolicyError =>
    new PolicyError(
      makeProtocolError(
        "CANCELLED",
        "Debugger attachment changed.",
        getMismatchOutcome?.() ?? outcomeFallback,
        false,
      ),
    );

  return {
    ...proxyBaseCdpMethods(baseCdp),
    sendCommand: async <T = unknown>(
      target: chrome.debugger.DebuggerSession,
      method: string,
      params?: Record<string, unknown>,
      expectedAttachmentGeneration?: AttachmentGeneration,
      _signal?: AbortSignal,
    ): Promise<T> => {
      assertActive();
      const activeDialog = resolveActiveDialog(state, tabId);
      if (activeDialog !== null) {
        if (checkDialogMismatch()) {
          throw makeAttachmentChangedError("not_started");
        }
        throw makeDialogActiveError(activeDialog.dialogGeneration);
      }

      // Always dispatch raw CDP with signal: undefined so Chrome's true settlement is tracked.
      const rawPromise = trackRaw(
        `cdp:${method}`,
        () =>
          baseCdp.sendCommand<T>(
            target,
            method,
            params,
            expectedAttachmentGeneration,
            undefined,
          ),
        { kind: "cdp" },
      );

      return new Promise<T>((resolve, reject) => {
        let settled = false;
        let unsubDialog: (() => void) | null = null;

        const finish = (cb: () => void): void => {
          if (settled) return;
          settled = true;
          opSignal.removeEventListener("abort", onAbort);
          if (_signal) {
            _signal.removeEventListener("abort", onCallerSignalAbort);
          }
          if (unsubDialog) {
            unsubDialog();
            unsubDialog = null;
          }
          cb();
        };

        const onAbort = (): void => {
          finish(() => reject(opSignal.reason ?? createAbortError()));
        };

        const onCallerSignalAbort = (): void => {
          finish(() => reject(_signal?.reason ?? createAbortError()));
        };

        unsubDialog = dialogCoordinator.subscribeDialogOpening(
          tabId,
          (event: DialogOpeningEvent) => {
            if (isDialogForThisOp && !isDialogForThisOp(event.physicalAttachId)) {
              finish(() => reject(makeAttachmentChangedError("unknown")));
              return;
            }
            onDialogOpened?.(event);
            finish(() => reject(makeDialogActiveError(event.dialogGeneration)));
          },
        );

        rawPromise.then(
          (res) => {
            if (settled) {
              const lateObjectId = extractLateObjectId(method, res);
              if (lateObjectId) {
                onLateObjectId?.(target, lateObjectId);
              }
              return;
            }
            finish(() => resolve(res));
          },
          (err: unknown) => finish(() => reject(err)),
        );

        const postSubDialog = resolveActiveDialog(state, tabId);
        if (postSubDialog !== null) {
          if (checkDialogMismatch()) {
            finish(() => reject(makeAttachmentChangedError("unknown")));
            return;
          }
          finish(() => reject(makeDialogActiveError(postSubDialog.dialogGeneration)));
          return;
        }
        if (opSignal.aborted) {
          onAbort();
          return;
        }
        if (_signal?.aborted) {
          onCallerSignalAbort();
          return;
        }

        opSignal.addEventListener("abort", onAbort, { once: true });
        if (_signal) {
          _signal.addEventListener("abort", onCallerSignalAbort, { once: true });
        }
      });
    },
  };
}
