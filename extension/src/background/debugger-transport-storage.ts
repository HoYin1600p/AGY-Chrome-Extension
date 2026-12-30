import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import type { PhysicalAttachmentId } from "./m3-ports.js";
import {
  type ChromeDebuggerLike,
  DebuggerTransportError,
  type TransportState,
  U64_DECIMAL_PATTERN,
  U64_MAX,
} from "./debugger-transport-types.js";

export function defaultPhysicalAttachId(state: TransportState): PhysicalAttachmentId {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `phys-${globalThis.crypto.randomUUID()}`;
  }
  state.localPhysicalCounter += 1;
  return `phys-${Date.now().toString(36)}-${state.localPhysicalCounter}`;
}

export function getDetachEpochState(state: TransportState, tabId: number): number {
  return state.detachEpochByTab.get(tabId) ?? 0;
}

export function bumpDetachEpoch(state: TransportState, tabId: number): number {
  const next = getDetachEpochState(state, tabId) + 1;
  state.detachEpochByTab.set(tabId, next);
  return next;
}

export function clearTabAttachmentState(state: TransportState, tabId: number): void {
  state.attachedByTab.delete(tabId);
  state.physicalAttachIdByTab.delete(tabId);
  state.detachStateByTab.delete(tabId);
  state.reservedGenerationByTab.delete(tabId);
  state.programmaticDetachOwnerByTab.delete(tabId);
}

export function isDetachBlockingState(state: TransportState, tabId: number): boolean {
  const detachState = state.detachStateByTab.get(tabId);
  return detachState === "detaching" || detachState === "detach_failed";
}

export function isCurrentAttachmentIdentity(
  state: TransportState,
  tabId: number,
  epoch: number,
  gen: AttachmentGeneration | undefined,
  physId: PhysicalAttachmentId | undefined,
): boolean {
  return (
    getDetachEpochState(state, tabId) === epoch &&
    state.attachedByTab.get(tabId) === gen &&
    state.physicalAttachIdByTab.get(tabId) === physId
  );
}

export function allocateNextGeneration(state: TransportState): AttachmentGeneration {
  if (state.nextAttachmentGeneration > U64_MAX) {
    throw new DebuggerTransportError(
      "INTERNAL_ERROR",
      "attachmentGeneration u64::MAX exhausted.",
      false,
    );
  }
  const generation = state.nextAttachmentGeneration.toString(10);
  state.nextAttachmentGeneration += 1n;
  return generation;
}

export function ensureListenersState(state: TransportState): void {
  if (state.listenersRegistered || !state.debuggerApi) return;
  state.debuggerApi.onEvent.addListener(state.handleNativeEvent);
  state.debuggerApi.onDetach.addListener(state.handleNativeDetach);
  state.listenersRegistered = true;
}

export function disposeListenersState(state: TransportState): void {
  if (!state.listenersRegistered || !state.debuggerApi) return;
  state.debuggerApi.onEvent.removeListener(state.handleNativeEvent);
  state.debuggerApi.onDetach.removeListener(state.handleNativeDetach);
  state.listenersRegistered = false;
}

export function requireDebuggerApi(state: TransportState): ChromeDebuggerLike {
  if (!state.debuggerApi) {
    throw new DebuggerTransportError(
      "INTERNAL_ERROR",
      "chrome.debugger API is unavailable.",
    );
  }
  ensureListenersState(state);
  return state.debuggerApi;
}

async function enqueueStorageSet(
  state: TransportState,
  payload: Record<string, unknown>,
): Promise<void> {
  state.persistChain = state.persistChain.then(
    () => state.storage!.set(payload),
    () => state.storage!.set(payload),
  );
  await state.persistChain;
}

export async function persistCounter(state: TransportState): Promise<void> {
  if (!state.storage) return;
  await enqueueStorageSet(state, {
    [state.storageKey]: state.nextAttachmentGeneration.toString(10),
  });
}

export async function persistUserDetached(state: TransportState): Promise<void> {
  if (!state.storage) return;
  if (state.loadPromise) {
    state.pendingPersistUserDetached = true;
    return;
  }
  await enqueueStorageSet(state, {
    [state.userDetachedStorageKey]: Array.from(state.userDetachedTabs),
  });
}

export async function readPersistedTransportState(state: TransportState): Promise<void> {
  const raw = await state.storage!.get([state.storageKey, state.userDetachedStorageKey]);
  const value = raw[state.storageKey];
  if (typeof value === "string" && U64_DECIMAL_PATTERN.test(value)) {
    const parsed = BigInt(value);
    if (parsed > state.nextAttachmentGeneration) {
      state.nextAttachmentGeneration = parsed;
    }
  }

  // Merge stored userDetachedTabs into the live set rather than clearing it,
  // so any canceled_by_user event arriving during load() is preserved.
  const detached = raw[state.userDetachedStorageKey];
  if (Array.isArray(detached)) {
    for (const item of detached) {
      if (typeof item === "number" && Number.isInteger(item) && item >= 0) {
        state.userDetachedTabs.add(item);
      }
    }
  }
}
