import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import {
  allocateNextGeneration,
  bumpDetachEpoch,
  clearTabAttachmentState,
  getDetachEpochState,
  isCurrentAttachmentIdentity,
  isDetachBlockingState,
  persistCounter,
  requireDebuggerApi,
} from "./debugger-transport-storage.js";
import {
  CDP_PROTOCOL_VERSION,
  type ChromeDebuggerLike,
  DebuggerTransportError,
  type InFlightDetachEntry,
  type ProgrammaticDetachOwner,
  type TransportState,
  classifyAttachError,
  createAbortErrorFromSignal,
  isAbortError,
  isConfirmedAlreadyDetachedMessage,
} from "./debugger-transport-types.js";

async function probeTargetAttached(state: TransportState, tabId: number): Promise<boolean> {
  if (!state.debuggerApi) return false;
  try {
    const targets = await state.debuggerApi.getTargets();
    return targets.some((t) => t.tabId === tabId && t.attached === true);
  } catch {
    // Fail closed when target state cannot be confirmed.
    return true;
  }
}

function clearOwnerMarkerIfCurrent(
  state: TransportState,
  tabId: number,
  ownMarker: ProgrammaticDetachOwner,
): void {
  if (state.programmaticDetachOwnerByTab.get(tabId) === ownMarker) {
    state.programmaticDetachOwnerByTab.delete(tabId);
  }
}

async function cleanupFailedPendingAttach(
  state: TransportState,
  api: ChromeDebuggerLike,
  tabId: number,
): Promise<void> {
  if (state.attachedByTab.has(tabId)) return;
  const ownMarker: ProgrammaticDetachOwner = {
    epoch: getDetachEpochState(state, tabId),
    gen: state.attachedByTab.get(tabId),
    physId: state.physicalAttachIdByTab.get(tabId),
  };
  state.programmaticDetachOwnerByTab.set(tabId, ownMarker);
  try {
    await api.detach({ tabId });
  } catch (err) {
    const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
    if (!isConfirmedAlreadyDetachedMessage(lower)) {
      const stillAttached = await probeTargetAttached(state, tabId);
      if (
        stillAttached &&
        state.programmaticDetachOwnerByTab.get(tabId) === ownMarker &&
        getDetachEpochState(state, tabId) === ownMarker.epoch &&
        !state.attachedByTab.has(tabId)
      ) {
        state.detachStateByTab.set(tabId, "detach_failed");
      }
    }
  } finally {
    clearOwnerMarkerIfCurrent(state, tabId, ownMarker);
  }
}

function makeInvalidationError(state: TransportState, tabId: number, message: string): DebuggerTransportError {
  return new DebuggerTransportError(
    state.userDetachedTabs.has(tabId) ? "DEBUGGER_DETACHED_BY_USER" : "CDP_COMMAND_FAILED",
    message,
    false,
  );
}

export async function attachTab(
  state: TransportState,
  tabId: number,
): Promise<AttachmentGeneration> {
  const pending = state.inFlightAttach.get(tabId);
  if (pending) return pending;

  const detachState = state.detachStateByTab.get(tabId);
  if (detachState === "detaching" || detachState === "detach_failed") {
    throw new DebuggerTransportError(
      "CDP_COMMAND_FAILED",
      `Cannot attach tab ${tabId} while detach state is "${detachState}".`,
      false,
    );
  }

  const existing = state.attachedByTab.get(tabId);
  if (existing !== undefined) return existing;

  const api = requireDebuggerApi(state);
  const startEpoch = getDetachEpochState(state, tabId);
  const promise = (async (): Promise<AttachmentGeneration> => {
    try {
      await api.attach({ tabId }, CDP_PROTOCOL_VERSION);
    } catch (err) {
      const classified = classifyAttachError(err);
      throw new DebuggerTransportError(classified.code, classified.message, false);
    }

    if (getDetachEpochState(state, tabId) !== startEpoch || state.userDetachedTabs.has(tabId)) {
      await cleanupFailedPendingAttach(state, api, tabId);
      throw makeInvalidationError(state, tabId, "Attachment invalidated while attach was pending.");
    }

    const generation = allocateNextGeneration(state);
    try {
      await persistCounter(state);
    } catch (err) {
      await cleanupFailedPendingAttach(state, api, tabId);
      throw err;
    }

    if (getDetachEpochState(state, tabId) !== startEpoch || state.userDetachedTabs.has(tabId)) {
      await cleanupFailedPendingAttach(state, api, tabId);
      throw makeInvalidationError(state, tabId, "Attachment invalidated during persistence.");
    }

    const physicalAttachId =
      state.physicalAttachIdByTab.get(tabId) ?? state.generatePhysicalAttachIdFn();
    state.physicalAttachIdByTab.set(tabId, physicalAttachId);
    state.attachedByTab.set(tabId, generation);
    state.detachStateByTab.delete(tabId);
    return generation;
  })();

  state.inFlightAttach.set(tabId, promise);
  try {
    return await promise;
  } finally {
    state.inFlightAttach.delete(tabId);
  }
}

async function trackInFlightDetach(
  state: TransportState,
  tabId: number,
  entry: InFlightDetachEntry,
): Promise<void> {
  state.inFlightDetach.set(tabId, entry);
  try {
    await entry.promise;
  } finally {
    if (state.inFlightDetach.get(tabId) === entry) {
      state.inFlightDetach.delete(tabId);
    }
  }
}

async function runTrackedDetach(
  state: TransportState,
  tabId: number,
  ownMarker: ProgrammaticDetachOwner,
): Promise<void> {
  const isSame = (): boolean =>
    isCurrentAttachmentIdentity(state, tabId, ownMarker.epoch, ownMarker.gen, ownMarker.physId);
  try {
    await state.debuggerApi!.detach({ tabId });
    if (isSame()) {
      clearTabAttachmentState(state, tabId);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isConfirmedAlreadyDetachedMessage(message.toLowerCase())) {
      if (isSame()) {
        clearTabAttachmentState(state, tabId);
      }
      return;
    }
    const stillAttached = await probeTargetAttached(state, tabId);
    if (!isSame()) return;
    if (!stillAttached) {
      clearTabAttachmentState(state, tabId);
      return;
    }
    // Retain local state for retry accounting and keep sendCommand rejected.
    state.detachStateByTab.set(tabId, "detach_failed");
    throw new DebuggerTransportError(
      "CDP_COMMAND_FAILED",
      `Detach failed for tab ${tabId}: ${message}`,
      true,
    );
  } finally {
    clearOwnerMarkerIfCurrent(state, tabId, ownMarker);
  }
}

export async function detachTab(
  state: TransportState,
  tabId: number,
  expectedAttachmentGeneration?: AttachmentGeneration,
): Promise<void> {
  const pending = state.inFlightDetach.get(tabId);
  if (
    pending !== undefined &&
    isCurrentAttachmentIdentity(state, tabId, pending.startEpoch, pending.startGen, pending.startPhysId)
  ) {
    if (
      expectedAttachmentGeneration === undefined ||
      expectedAttachmentGeneration === pending.startGen
    ) {
      return pending.promise;
    }
    return;
  }

  const currentGen = state.attachedByTab.get(tabId);
  const currentDetachState = state.detachStateByTab.get(tabId);
  if (
    expectedAttachmentGeneration !== undefined &&
    currentGen !== expectedAttachmentGeneration &&
    (currentDetachState !== "detach_failed" || currentGen !== undefined)
  ) {
    return;
  }

  const startEpoch = bumpDetachEpoch(state, tabId);
  const startGen = state.attachedByTab.get(tabId);
  const startPhysId = state.physicalAttachIdByTab.get(tabId);
  if (!state.debuggerApi) {
    clearTabAttachmentState(state, tabId);
    return;
  }

  const ownMarker: ProgrammaticDetachOwner = { epoch: startEpoch, gen: startGen, physId: startPhysId };
  const wasTracked = startGen !== undefined || startPhysId !== undefined;
  state.programmaticDetachOwnerByTab.set(tabId, ownMarker);

  if (!wasTracked && currentDetachState === undefined) {
    const detachUntracked = (async (): Promise<void> => {
      try {
        await state.debuggerApi!.detach({ tabId });
      } catch {
        // Tab was not locally tracked and detach confirms it is absent/detached.
      } finally {
        clearOwnerMarkerIfCurrent(state, tabId, ownMarker);
      }
    })();
    await trackInFlightDetach(state, tabId, {
      promise: detachUntracked,
      startEpoch,
      startGen,
      startPhysId,
    });
    return;
  }

  // Transition attached -> detaching without deleting local state until Chrome
  // confirms detach (or throws a confirmed-detached message / getTargets confirms gone).
  state.detachStateByTab.set(tabId, "detaching");
  await trackInFlightDetach(state, tabId, {
    promise: runTrackedDetach(state, tabId, ownMarker),
    startEpoch,
    startGen,
    startPhysId,
  });
}

async function raceWithAbortSignal<T>(
  commandPromise: Promise<unknown>,
  signal: AbortSignal,
): Promise<T> {
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortErrorFromSignal(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // Prevent unhandled rejection if abort wins before the underlying promise settles.
  commandPromise.catch(() => undefined);
  try {
    return (await Promise.race([commandPromise, abortPromise])) as T;
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

function maybeClearDetachedTabOnCommandError(
  state: TransportState,
  target: chrome.debugger.DebuggerSession,
  lowerMessage: string,
  expectedAttachmentGeneration?: AttachmentGeneration,
): void {
  if (target.sessionId || typeof target.tabId !== "number") return;
  const confirmsDetach =
    lowerMessage.includes("not attached") ||
    lowerMessage.includes("target closed") ||
    lowerMessage.includes("detached while handling command");
  if (!confirmsDetach) return;
  if (
    expectedAttachmentGeneration === undefined ||
    state.attachedByTab.get(target.tabId) === expectedAttachmentGeneration
  ) {
    clearTabAttachmentState(state, target.tabId);
  }
}

function assertCommandAllowed(
  state: TransportState,
  target: chrome.debugger.DebuggerSession,
  method: string,
  expectedAttachmentGeneration?: AttachmentGeneration,
): void {
  if (typeof target.tabId !== "number") return;
  if (isDetachBlockingState(state, target.tabId)) {
    const detachState = state.detachStateByTab.get(target.tabId);
    throw new DebuggerTransportError(
      "CDP_COMMAND_FAILED",
      `Tab ${target.tabId} is ${detachState}; CDP command "${method}" rejected.`,
      false,
    );
  }
  if (
    expectedAttachmentGeneration !== undefined &&
    state.attachedByTab.get(target.tabId) !== expectedAttachmentGeneration
  ) {
    throw new DebuggerTransportError(
      "CDP_COMMAND_FAILED",
      "Attachment generation mismatch before CDP dispatch.",
      false,
    );
  }
}

export async function sendCdpCommand<T = unknown>(
  state: TransportState,
  target: chrome.debugger.DebuggerSession,
  method: string,
  params?: Record<string, unknown>,
  expectedAttachmentGeneration?: AttachmentGeneration,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    throw createAbortErrorFromSignal(signal);
  }
  assertCommandAllowed(state, target, method, expectedAttachmentGeneration);

  const api = requireDebuggerApi(state);
  try {
    const commandPromise = api.sendCommand(target, method, params);
    if (!signal) {
      return (await commandPromise) as T;
    }
    return await raceWithAbortSignal<T>(commandPromise, signal);
  } catch (err) {
    if (isAbortError(err) || signal?.aborted) {
      throw isAbortError(err) ? err : createAbortErrorFromSignal(signal!);
    }
    const message = err instanceof Error ? err.message : String(err);
    maybeClearDetachedTabOnCommandError(
      state,
      target,
      message.toLowerCase(),
      expectedAttachmentGeneration,
    );
    throw new DebuggerTransportError("CDP_COMMAND_FAILED", message, false);
  }
}
