import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import {
  clearBufferOverflowState,
  flushPreHydrationBuffer,
  handleNativeDetachState,
  handleNativeEventState,
  hasBufferOverflowState,
} from "./debugger-transport-buffer.js";
import {
  abortReservedGenerationState,
  allocateRestoredAttachmentGenerationState,
  commitLogicalGenerationState,
  commitRestoredAttachmentGenerationState,
  getInFlightAttachTabsState,
  invalidatePendingAttachesState,
  reserveLogicalGenerationState,
  reserveRestoredAttachmentGenerationState,
  restoreAttachmentState,
} from "./debugger-transport-generations.js";
import { attachTab, detachTab, sendCdpCommand } from "./debugger-transport-lifecycle.js";
import {
  clearTabAttachmentState,
  defaultPhysicalAttachId,
  disposeListenersState,
  ensureListenersState,
  getDetachEpochState,
  persistUserDetached,
  readPersistedTransportState,
  requireDebuggerApi,
} from "./debugger-transport-storage.js";
import {
  ATTACHMENT_GEN_STORAGE_KEY,
  CDP_PROTOCOL_VERSION,
  type CdpBufferOverflowListener,
  type CdpDetachListener,
  type CdpDetachPayload,
  type CdpEventListener,
  type CdpEventPayload,
  type CdpPort,
  type ChromeDebuggerLike,
  DEFAULT_MAX_BUFFERED_EVENTS,
  type DebuggerEventApiLike,
  DebuggerTransportError,
  type DebuggerTransportOptions,
  type ReservedRestoredAttachmentGeneration,
  type StorageSessionLike,
  type TabDetachState,
  type TransportState,
  USER_DETACHED_STORAGE_KEY,
  classifyAttachError,
} from "./debugger-transport-types.js";
import type { PhysicalAttachmentId, ReservedLogicalGeneration } from "./m3-ports.js";

export {
  ATTACHMENT_GEN_STORAGE_KEY,
  CDP_PROTOCOL_VERSION,
  DEFAULT_MAX_BUFFERED_EVENTS,
  DebuggerTransportError,
  USER_DETACHED_STORAGE_KEY,
  classifyAttachError,
};
export type {
  CdpBufferOverflowListener,
  CdpDetachListener,
  CdpDetachPayload,
  CdpEventListener,
  CdpEventPayload,
  CdpPort,
  ChromeDebuggerLike,
  DebuggerEventApiLike,
  DebuggerTransportOptions,
  ReservedRestoredAttachmentGeneration,
  StorageSessionLike,
  TabDetachState,
};

/**
 * Wrapper around `chrome.debugger` 1.3 with verified detach accounting,
 * stable per-tab `physicalAttachId`, two-step logical generation rotation,
 * lossless pre-hydration event buffering for critical events, and strict
 * no-auto-reattach semantics on `canceled_by_user`.
 */
export class DebuggerTransport implements CdpPort {
  private readonly state: TransportState;

  constructor(options: DebuggerTransportOptions = {}) {
    const state: TransportState = {
      debuggerApi: options.debuggerApi ?? globalThis.chrome?.debugger,
      storage: options.storage ?? globalThis.chrome?.storage?.session,
      storageKey: options.storageKey ?? ATTACHMENT_GEN_STORAGE_KEY,
      userDetachedStorageKey: options.userDetachedStorageKey ?? USER_DETACHED_STORAGE_KEY,
      maxBufferedEvents: Math.max(1, options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS),
      generatePhysicalAttachIdFn:
        options.generatePhysicalAttachId ?? (() => defaultPhysicalAttachId(state)),
      attachedByTab: new Map<number, AttachmentGeneration>(),
      physicalAttachIdByTab: new Map<number, PhysicalAttachmentId>(),
      detachStateByTab: new Map<number, "detaching" | "detach_failed">(),
      reservedGenerationByTab: new Map<number, ReservedLogicalGeneration>(),
      programmaticDetachOwnerByTab: new Map(),
      detachEpochByTab: new Map<number, number>(),
      userDetachedTabs: new Set<number>(),
      inFlightAttach: new Map(),
      inFlightDetach: new Map(),
      pendingRestorations: new Set<number>(),
      eventListeners: new Set<CdpEventListener>(),
      detachListeners: new Set<CdpDetachListener>(),
      overflowListeners: new Set<CdpBufferOverflowListener>(),
      preHydrationBuffer: [],
      nonCriticalBufferedCount: 0,
      overflowedTabs: new Set<number>(),
      globalOverflowed: false,
      nextAttachmentGeneration: 1n,
      localPhysicalCounter: 0,
      listenersRegistered: false,
      persistChain: Promise.resolve(),
      loadPromise: null,
      hydrationBufferOpen: false,
      pendingPersistUserDetached: false,
      handleNativeEvent: (source, method, params) => {
        handleNativeEventState(state, source, method, params);
      },
      handleNativeDetach: (source, reason) => {
        handleNativeDetachState(state, source, reason);
      },
    };
    this.state = state;
    if (options.onBufferOverflow) {
      this.state.overflowListeners.add(options.onBufferOverflow);
    }
    this.ensureListeners();
  }

  /**
   * Explicitly pauses event delivery into the lossless pre-hydration buffer
   * before calling `load()`. Remains open until `finishHydrationBuffer()` is
   * called explicitly (independent of when `load()` finishes).
   */
  public beginHydrationBuffer(): void {
    this.state.hydrationBufferOpen = true;
  }

  /** Ends explicit hydration buffering and replays queued events once `load()` is done. */
  public finishHydrationBuffer(): void {
    this.state.hydrationBufferOpen = false;
    if (!this.state.loadPromise) {
      flushPreHydrationBuffer(this.state);
    }
  }

  public ensureListeners(): void {
    ensureListenersState(this.state);
  }

  public dispose(): void {
    disposeListenersState(this.state);
  }

  public async load(): Promise<void> {
    if (!this.state.storage) {
      if (!this.state.hydrationBufferOpen) {
        flushPreHydrationBuffer(this.state);
      }
      return;
    }

    const p = readPersistedTransportState(this.state);
    this.state.loadPromise = p;
    try {
      await p;
    } finally {
      if (this.state.loadPromise === p) {
        this.state.loadPromise = null;
      }
    }

    if (this.state.pendingPersistUserDetached) {
      this.state.pendingPersistUserDetached = false;
      await persistUserDetached(this.state);
    }

    // Do NOT close an explicit beginHydrationBuffer() window here; only flush
    // automatically when load() itself was the sole reason buffering opened.
    if (!this.state.hydrationBufferOpen) {
      flushPreHydrationBuffer(this.state);
    }
  }

  public attach(tabId: number): Promise<AttachmentGeneration> {
    return attachTab(this.state, tabId);
  }

  public detach(
    tabId: number,
    expectedAttachmentGeneration?: AttachmentGeneration,
  ): Promise<void> {
    return detachTab(this.state, tabId, expectedAttachmentGeneration);
  }

  public sendCommand<T = unknown>(
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: AttachmentGeneration,
    signal?: AbortSignal,
  ): Promise<T> {
    return sendCdpCommand<T>(
      this.state,
      target,
      method,
      params,
      expectedAttachmentGeneration,
      signal,
    );
  }

  public async getTargets(): Promise<chrome.debugger.TargetInfo[]> {
    const api = requireDebuggerApi(this.state);
    return api.getTargets();
  }

  /**
   * Step 1 of two-step logical generation rotation: reserves and persists a
   * fresh generation without replacing the currently active logical owner.
   */
  public reserveLogicalGeneration(
    tabId: number,
  ): Promise<ReservedLogicalGeneration | undefined> {
    return reserveLogicalGenerationState(this.state, tabId);
  }

  /**
   * Step 2a: atomically commits a previously reserved logical generation if
   * the physical attachment and prior owner are still live.
   */
  public commitLogicalGeneration(reservation: ReservedLogicalGeneration): boolean {
    return commitLogicalGenerationState(this.state, reservation);
  }

  /**
   * Step 2b: aborts a reserved logical generation, leaving the original owner intact.
   */
  public abortReservedGeneration(reservation: ReservedLogicalGeneration): void {
    abortReservedGenerationState(this.state, reservation);
  }

  public getDetachEpoch(tabId: number): number {
    return getDetachEpochState(this.state, tabId);
  }

  public getDetachState(tabId: number): TabDetachState {
    const detachState = this.state.detachStateByTab.get(tabId);
    if (detachState) return detachState;
    return this.state.attachedByTab.has(tabId) ? "attached" : "detached";
  }

  public getPhysicalAttachId(tabId: number): PhysicalAttachmentId | undefined {
    return this.state.physicalAttachIdByTab.get(tabId);
  }

  public getAttachmentGeneration(tabId: number): AttachmentGeneration | undefined {
    return this.state.attachedByTab.get(tabId);
  }

  public isAttached(tabId: number): boolean {
    return !this.state.detachStateByTab.has(tabId) && this.state.attachedByTab.has(tabId);
  }

  public isUserDetached(tabId: number): boolean {
    return this.state.userDetachedTabs.has(tabId);
  }

  public clearUserDetached(tabId: number): void {
    if (this.state.userDetachedTabs.delete(tabId)) {
      void persistUserDetached(this.state).catch(() => undefined);
    }
  }

  public restoreAttachment(
    tabId: number,
    generation: AttachmentGeneration,
    physicalAttachId?: PhysicalAttachmentId,
  ): void {
    restoreAttachmentState(this.state, tabId, generation, physicalAttachId);
  }

  public reserveRestoredAttachmentGeneration(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<ReservedRestoredAttachmentGeneration | undefined> {
    return reserveRestoredAttachmentGenerationState(
      this.state,
      tabId,
      expectedDetachEpoch,
      physicalAttachId,
    );
  }

  public commitRestoredAttachmentGeneration(
    reservation: ReservedRestoredAttachmentGeneration,
  ): boolean {
    return commitRestoredAttachmentGenerationState(this.state, reservation);
  }

  public allocateRestoredAttachmentGeneration(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<AttachmentGeneration | undefined> {
    return allocateRestoredAttachmentGenerationState(
      this.state,
      tabId,
      expectedDetachEpoch,
      physicalAttachId,
    );
  }

  public clearLocalAttachment(tabId: number): void {
    clearTabAttachmentState(this.state, tabId);
  }

  public listAttachedTabs(): Map<number, AttachmentGeneration> {
    return new Map(this.state.attachedByTab);
  }

  public getInFlightAttachTabs(): number[] {
    return getInFlightAttachTabsState(this.state);
  }

  /**
   * Synchronously bumps detach epochs for all in-flight attach and restoration
   * calls so any late-completing `chrome.debugger.attach` or cold adoption is
   * invalidated immediately.
   */
  public invalidatePendingAttaches(): number[] {
    return invalidatePendingAttachesState(this.state);
  }

  public onEvent(listener: CdpEventListener): () => void {
    this.state.eventListeners.add(listener);
    return () => {
      this.state.eventListeners.delete(listener);
    };
  }

  public onDetach(listener: CdpDetachListener): () => void {
    this.state.detachListeners.add(listener);
    return () => {
      this.state.detachListeners.delete(listener);
    };
  }

  public onBufferOverflow(listener: CdpBufferOverflowListener): () => void {
    this.state.overflowListeners.add(listener);
    return () => {
      this.state.overflowListeners.delete(listener);
    };
  }

  public hasBufferOverflow(tabId?: number): boolean {
    return hasBufferOverflowState(this.state, tabId);
  }

  public clearBufferOverflow(tabId?: number): void {
    clearBufferOverflowState(this.state, tabId);
  }
}
