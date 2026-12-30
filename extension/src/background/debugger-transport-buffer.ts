import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import {
  bumpDetachEpoch,
  clearTabAttachmentState,
  isCurrentAttachmentIdentity,
  persistUserDetached,
} from "./debugger-transport-storage.js";
import {
  type CdpDetachPayload,
  type CdpEventPayload,
  type TransportState,
  isCriticalBufferedEvent,
  isExpendableTelemetryEvent,
} from "./debugger-transport-types.js";
import type { DetachOrigin } from "./m3-ports.js";

export function isBufferingForHydration(state: TransportState): boolean {
  return state.hydrationBufferOpen || state.loadPromise !== null;
}

function emitEvent(state: TransportState, payload: CdpEventPayload): void {
  for (const listener of state.eventListeners) {
    listener(payload);
  }
}

function emitDetach(state: TransportState, payload: CdpDetachPayload): void {
  for (const listener of state.detachListeners) {
    listener(payload);
  }
}

function notifyOverflow(state: TransportState, tabId: number | undefined): void {
  if (tabId !== undefined) {
    state.overflowedTabs.add(tabId);
  } else {
    state.globalOverflowed = true;
  }
  for (const listener of state.overflowListeners) {
    listener(tabId);
  }
}

function enqueueBufferedEvent(
  state: TransportState,
  source: chrome.debugger.DebuggerSession,
  method: string,
  params: object | undefined,
  attachmentGeneration: AttachmentGeneration | undefined,
): void {
  const critical = isCriticalBufferedEvent(method);
  if (!critical && state.nonCriticalBufferedCount >= state.maxBufferedEvents) {
    const idx = state.preHydrationBuffer.findIndex(
      (entry) => entry.kind === "event" && !entry.critical,
    );
    if (idx !== -1) {
      const dropped = state.preHydrationBuffer.splice(idx, 1)[0];
      state.nonCriticalBufferedCount -= 1;
      const droppedTabId =
        dropped && dropped.kind === "event" && typeof dropped.source.tabId === "number"
          ? dropped.source.tabId
          : typeof source.tabId === "number"
            ? source.tabId
            : undefined;
      notifyOverflow(state, droppedTabId);
    }
  }

  state.preHydrationBuffer.push({
    kind: "event",
    source,
    method,
    params,
    attachmentGeneration,
    critical,
  });
  if (!critical) {
    state.nonCriticalBufferedCount += 1;
  }
}

function notifyIsolated<T>(listeners: Set<(payload: T) => void>, payload: T): void {
  for (const listener of listeners) {
    try {
      listener(payload);
    } catch {
      // Isolate listener errors so remaining buffered events still replay.
    }
  }
}

export function flushPreHydrationBuffer(state: TransportState): void {
  if (state.preHydrationBuffer.length === 0) return;
  const entries = state.preHydrationBuffer.splice(0, state.preHydrationBuffer.length);
  state.nonCriticalBufferedCount = 0;

  for (const entry of entries) {
    if (entry.kind === "detach") {
      notifyIsolated(state.detachListeners, entry.payload);
      continue;
    }
    const tabId = typeof entry.source.tabId === "number" ? entry.source.tabId : undefined;
    const liveGen = tabId !== undefined ? state.attachedByTab.get(tabId) : undefined;
    const payload: CdpEventPayload = {
      source: entry.source,
      method: entry.method,
      params: entry.params,
      // Re-stamp logical generation on replay when a live attachment exists.
      attachmentGeneration: liveGen ?? entry.attachmentGeneration,
    };
    notifyIsolated(state.eventListeners, payload);
  }
}

export function handleNativeEventState(
  state: TransportState,
  source: chrome.debugger.DebuggerSession,
  method: string,
  params?: object,
): void {
  const attachmentGeneration =
    typeof source.tabId === "number" ? state.attachedByTab.get(source.tabId) : undefined;
  if (isBufferingForHydration(state)) {
    if (isExpendableTelemetryEvent(method)) {
      // Drop expendable telemetry during SW hydration so it never bloats
      // preHydrationBuffer or triggers buffer overflow.
      return;
    }
    enqueueBufferedEvent(state, source, method, params, attachmentGeneration);
    return;
  }
  emitEvent(state, {
    source,
    method,
    params,
    attachmentGeneration,
  });
}

export function handleNativeDetachState(
  state: TransportState,
  source: chrome.debugger.Debuggee,
  reason: string,
): void {
  const tabId = typeof source.tabId === "number" ? source.tabId : undefined;
  const attachmentGeneration = tabId !== undefined ? state.attachedByTab.get(tabId) : undefined;
  let detachOrigin: DetachOrigin = "browser";
  if (tabId !== undefined) {
    const owner = state.programmaticDetachOwnerByTab.get(tabId);
    if (
      owner !== undefined &&
      isCurrentAttachmentIdentity(state, tabId, owner.epoch, owner.gen, owner.physId)
    ) {
      state.programmaticDetachOwnerByTab.delete(tabId);
      detachOrigin = "programmatic";
    }
  }

  // Clear internal attachment state immediately on confirmed Chrome detach
  // and NEVER silently auto-reattach.
  if (tabId !== undefined) {
    bumpDetachEpoch(state, tabId);
    clearTabAttachmentState(state, tabId);
    if (reason === "canceled_by_user") {
      state.userDetachedTabs.add(tabId);
      void persistUserDetached(state).catch(() => undefined);
    }
  }

  const payload: CdpDetachPayload = {
    tabId,
    source,
    reason,
    detachOrigin,
    attachmentGeneration,
    canceledByUser: reason === "canceled_by_user",
  };

  if (isBufferingForHydration(state)) {
    state.preHydrationBuffer.push({ kind: "detach", payload, critical: true });
    return;
  }

  emitDetach(state, payload);
}

export function hasBufferOverflowState(state: TransportState, tabId?: number): boolean {
  if (tabId === undefined) {
    return state.globalOverflowed || state.overflowedTabs.size > 0;
  }
  return state.globalOverflowed || state.overflowedTabs.has(tabId);
}

export function clearBufferOverflowState(state: TransportState, tabId?: number): void {
  if (tabId === undefined) {
    state.globalOverflowed = false;
    state.overflowedTabs.clear();
    return;
  }
  state.overflowedTabs.delete(tabId);
}
