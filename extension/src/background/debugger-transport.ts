import type {
  AttachmentGeneration,
  ErrorCode,
  ProtocolError,
} from "../shared/generated/protocol.js";
import type {
  DetachOrigin,
  PhysicalAttachmentId,
  ReservedLogicalGeneration,
} from "./m3-ports.js";

export const ATTACHMENT_GEN_STORAGE_KEY = "agy_m1_attachment_gen_v1";
export const USER_DETACHED_STORAGE_KEY = "agy_m1_user_detached_v1";
export const CDP_PROTOCOL_VERSION = "1.3";
export const DEFAULT_MAX_BUFFERED_EVENTS = 256;

const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;

export type TabDetachState = "detached" | "attached" | "detaching" | "detach_failed";

export interface StorageSessionLike {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface DebuggerEventApiLike<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
  removeListener(callback: T): void;
}

export interface ChromeDebuggerLike {
  attach(target: chrome.debugger.Debuggee, requiredVersion: string): Promise<void>;
  detach(target: chrome.debugger.Debuggee): Promise<void>;
  sendCommand(
    target: chrome.debugger.DebuggerSession,
    method: string,
    commandParams?: Record<string, unknown>,
  ): Promise<unknown>;
  getTargets(): Promise<chrome.debugger.TargetInfo[]>;
  onEvent: DebuggerEventApiLike<
    (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void
  >;
  onDetach: DebuggerEventApiLike<
    (source: chrome.debugger.Debuggee, reason: string) => void
  >;
}

export interface CdpEventPayload {
  source: chrome.debugger.DebuggerSession;
  method: string;
  params?: object;
  attachmentGeneration?: AttachmentGeneration;
}

export interface CdpDetachPayload {
  tabId?: number;
  source: chrome.debugger.Debuggee;
  reason: string;
  detachOrigin: DetachOrigin;
  attachmentGeneration?: AttachmentGeneration;
  canceledByUser: boolean;
}

export type CdpEventListener = (event: CdpEventPayload) => void;
export type CdpDetachListener = (event: CdpDetachPayload) => void;
export type CdpBufferOverflowListener = (tabId: number | undefined) => void;

export interface ReservedRestoredAttachmentGeneration {
  readonly tabId: number;
  readonly generation: AttachmentGeneration;
  readonly startEpoch: number;
  readonly physicalAttachId: PhysicalAttachmentId;
}

export interface CdpPort {
  attach(tabId: number): Promise<AttachmentGeneration>;
  detach(tabId: number, expectedAttachmentGeneration?: AttachmentGeneration): Promise<void>;
  sendCommand<T = unknown>(
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: AttachmentGeneration,
    signal?: AbortSignal,
  ): Promise<T>;
  getTargets(): Promise<chrome.debugger.TargetInfo[]>;
  onEvent(listener: CdpEventListener): () => void;
  onDetach(listener: CdpDetachListener): () => void;
  getAttachmentGeneration(tabId: number): AttachmentGeneration | undefined;
  getPhysicalAttachId?(tabId: number): PhysicalAttachmentId | undefined;
  getDetachState?(tabId: number): TabDetachState;
  getDetachEpoch?(tabId: number): number;
  reserveLogicalGeneration?(tabId: number): Promise<ReservedLogicalGeneration | undefined>;
  commitLogicalGeneration?(reservation: ReservedLogicalGeneration): boolean;
  abortReservedGeneration?(reservation: ReservedLogicalGeneration): void;
  isAttached(tabId: number): boolean;
  isUserDetached?(tabId: number): boolean;
  clearUserDetached?(tabId: number): void;
  restoreAttachment?(
    tabId: number,
    generation: AttachmentGeneration,
    physicalAttachId?: PhysicalAttachmentId,
  ): void;
  reserveRestoredAttachmentGeneration?(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<ReservedRestoredAttachmentGeneration | undefined>;
  commitRestoredAttachmentGeneration?(
    reservation: ReservedRestoredAttachmentGeneration,
  ): boolean;
  allocateRestoredAttachmentGeneration?(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<AttachmentGeneration | undefined>;
  clearLocalAttachment?(tabId: number): void;
  listAttachedTabs?(): Map<number, AttachmentGeneration>;
  getInFlightAttachTabs?(): number[];
  invalidatePendingAttaches?(): number[];
  onBufferOverflow?(listener: CdpBufferOverflowListener): () => void;
  hasBufferOverflow?(tabId?: number): boolean;
  clearBufferOverflow?(tabId?: number): void;
}

function createAbortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" ? signal.reason : "CDP command aborted.",
  );
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function isConfirmedAlreadyDetachedMessage(lower: string): boolean {
  return (
    lower.includes("not attached") ||
    lower.includes("no tab with given id") ||
    lower.includes("target closed")
  );
}

function isExpendableTelemetryEvent(method: string): boolean {
  if (
    method === "Runtime.consoleAPICalled" ||
    method === "Runtime.exceptionThrown" ||
    method === "Log.entryAdded"
  ) {
    return true;
  }
  if (method.startsWith("Network.") || method.startsWith("Runtime.executionContext")) {
    return true;
  }
  return false;
}

function isCriticalBufferedEvent(method: string): boolean {
  if (method.startsWith("Page.javascriptDialog")) return true;
  if (method.startsWith("Target.")) return true;
  switch (method) {
    case "Page.frameNavigated":
    case "Page.navigatedWithinDocument":
    case "Page.frameStartedLoading":
    case "Page.frameStoppedLoading":
    case "Page.lifecycleEvent":
    case "Page.frameAttached":
    case "Page.frameDetached":
      return true;
    default:
      return false;
  }
}

type BufferedEntry =
  | {
      kind: "event";
      source: chrome.debugger.DebuggerSession;
      method: string;
      params?: object;
      attachmentGeneration?: AttachmentGeneration;
      critical: boolean;
    }
  | {
      kind: "detach";
      payload: CdpDetachPayload;
      critical: true;
    };

export class DebuggerTransportError extends Error {
  public readonly protocolError: ProtocolError;

  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "DebuggerTransportError";
    this.protocolError = {
      code,
      message,
      outcome: "not_started",
      retryable,
    };
  }
}

export function classifyAttachError(err: unknown): { code: ErrorCode; message: string } {
  const message = err instanceof Error ? err.message : String(err);
  const lower = message.toLowerCase();
  if (
    lower.includes("chrome-extension://") ||
    lower.includes("extensions gallery") ||
    (lower.includes("extension") && lower.includes("frame"))
  ) {
    return {
      code: "ATTACH_BLOCKED_BY_EXTENSION_FRAME",
      message,
    };
  }
  return {
    code: "ATTACH_DENIED",
    message,
  };
}

export interface DebuggerTransportOptions {
  debuggerApi?: ChromeDebuggerLike;
  storage?: StorageSessionLike;
  storageKey?: string;
  userDetachedStorageKey?: string;
  maxBufferedEvents?: number;
  generatePhysicalAttachId?: () => PhysicalAttachmentId;
  onBufferOverflow?: CdpBufferOverflowListener;
}

/**
 * Wrapper around `chrome.debugger` 1.3 with verified detach accounting,
 * stable per-tab `physicalAttachId`, two-step logical generation rotation,
 * lossless pre-hydration event buffering for critical events, and strict
 * no-auto-reattach semantics on `canceled_by_user`.
 */
interface ProgrammaticDetachOwner {
  readonly epoch: number;
  readonly gen: AttachmentGeneration | undefined;
  readonly physId: PhysicalAttachmentId | undefined;
}

interface InFlightDetachEntry {
  readonly promise: Promise<void>;
  readonly startEpoch: number;
  readonly startGen: AttachmentGeneration | undefined;
  readonly startPhysId: PhysicalAttachmentId | undefined;
}

export class DebuggerTransport implements CdpPort {
  private readonly debuggerApi: ChromeDebuggerLike | undefined;
  private readonly storage: StorageSessionLike | undefined;
  private readonly storageKey: string;
  private readonly userDetachedStorageKey: string;
  private readonly maxBufferedEvents: number;
  private readonly generatePhysicalAttachIdFn: () => PhysicalAttachmentId;

  private readonly attachedByTab = new Map<number, AttachmentGeneration>();
  private readonly physicalAttachIdByTab = new Map<number, PhysicalAttachmentId>();
  private readonly detachStateByTab = new Map<number, "detaching" | "detach_failed">();
  private readonly reservedGenerationByTab = new Map<number, ReservedLogicalGeneration>();
  private readonly programmaticDetachOwnerByTab = new Map<number, ProgrammaticDetachOwner>();
  private readonly detachEpochByTab = new Map<number, number>();
  private readonly userDetachedTabs = new Set<number>();
  private readonly inFlightAttach = new Map<number, Promise<AttachmentGeneration>>();
  private readonly inFlightDetach = new Map<number, InFlightDetachEntry>();
  private readonly pendingRestorations = new Set<number>();
  private readonly eventListeners = new Set<CdpEventListener>();
  private readonly detachListeners = new Set<CdpDetachListener>();
  private readonly overflowListeners = new Set<CdpBufferOverflowListener>();

  private readonly preHydrationBuffer: BufferedEntry[] = [];
  private nonCriticalBufferedCount = 0;
  private readonly overflowedTabs = new Set<number>();
  private globalOverflowed = false;

  private nextAttachmentGeneration = 1n;
  private localPhysicalCounter = 0;
  private listenersRegistered = false;
  private persistChain: Promise<void> = Promise.resolve();
  private loadPromise: Promise<void> | null = null;
  private hydrationBufferOpen = false;
  private pendingPersistUserDetached = false;

  private readonly handleNativeEvent = (
    source: chrome.debugger.DebuggerSession,
    method: string,
    params?: object,
  ): void => {
    const attachmentGeneration =
      typeof source.tabId === "number" ? this.attachedByTab.get(source.tabId) : undefined;
    if (this.isBufferingForHydration()) {
      if (isExpendableTelemetryEvent(method)) {
        // Drop expendable telemetry during SW hydration so it never bloats
        // preHydrationBuffer or triggers buffer overflow.
        return;
      }
      this.enqueueBufferedEvent(source, method, params, attachmentGeneration);
      return;
    }
    this.emitEvent({
      source,
      method,
      params,
      attachmentGeneration,
    });
  };

  private readonly handleNativeDetach = (
    source: chrome.debugger.Debuggee,
    reason: string,
  ): void => {
    const tabId = typeof source.tabId === "number" ? source.tabId : undefined;
    const attachmentGeneration = tabId !== undefined ? this.attachedByTab.get(tabId) : undefined;
    let detachOrigin: DetachOrigin = "browser";
    if (tabId !== undefined) {
      const owner = this.programmaticDetachOwnerByTab.get(tabId);
      if (
        owner !== undefined &&
        owner.epoch === this.getDetachEpoch(tabId) &&
        owner.gen === this.attachedByTab.get(tabId) &&
        owner.physId === this.physicalAttachIdByTab.get(tabId)
      ) {
        this.programmaticDetachOwnerByTab.delete(tabId);
        detachOrigin = "programmatic";
      }
    }

    // Clear internal attachment state immediately on confirmed Chrome detach
    // and NEVER silently auto-reattach.
    if (tabId !== undefined) {
      this.bumpDetachEpoch(tabId);
      this.clearTabAttachmentState(tabId);
      if (reason === "canceled_by_user") {
        this.userDetachedTabs.add(tabId);
        void this.persistUserDetached().catch(() => undefined);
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

    if (this.isBufferingForHydration()) {
      this.preHydrationBuffer.push({ kind: "detach", payload, critical: true });
      return;
    }

    this.emitDetach(payload);
  };

  constructor(options: DebuggerTransportOptions = {}) {
    this.debuggerApi = options.debuggerApi ?? globalThis.chrome?.debugger;
    this.storage = options.storage ?? globalThis.chrome?.storage?.session;
    this.storageKey = options.storageKey ?? ATTACHMENT_GEN_STORAGE_KEY;
    this.userDetachedStorageKey = options.userDetachedStorageKey ?? USER_DETACHED_STORAGE_KEY;
    this.maxBufferedEvents = Math.max(1, options.maxBufferedEvents ?? DEFAULT_MAX_BUFFERED_EVENTS);
    this.generatePhysicalAttachIdFn =
      options.generatePhysicalAttachId ?? (() => this.defaultPhysicalAttachId());
    if (options.onBufferOverflow) {
      this.overflowListeners.add(options.onBufferOverflow);
    }
    this.ensureListeners();
  }

  private defaultPhysicalAttachId(): PhysicalAttachmentId {
    if (typeof globalThis.crypto?.randomUUID === "function") {
      return `phys-${globalThis.crypto.randomUUID()}`;
    }
    this.localPhysicalCounter += 1;
    return `phys-${Date.now().toString(36)}-${this.localPhysicalCounter}`;
  }

  private isBufferingForHydration(): boolean {
    return this.hydrationBufferOpen || this.loadPromise !== null;
  }

  private emitEvent(payload: CdpEventPayload): void {
    for (const listener of this.eventListeners) {
      listener(payload);
    }
  }

  private emitDetach(payload: CdpDetachPayload): void {
    for (const listener of this.detachListeners) {
      listener(payload);
    }
  }

  private notifyOverflow(tabId: number | undefined): void {
    if (tabId !== undefined) {
      this.overflowedTabs.add(tabId);
    } else {
      this.globalOverflowed = true;
    }
    for (const listener of this.overflowListeners) {
      listener(tabId);
    }
  }

  private enqueueBufferedEvent(
    source: chrome.debugger.DebuggerSession,
    method: string,
    params: object | undefined,
    attachmentGeneration: AttachmentGeneration | undefined,
  ): void {
    const critical = isCriticalBufferedEvent(method);
    if (!critical && this.nonCriticalBufferedCount >= this.maxBufferedEvents) {
      const idx = this.preHydrationBuffer.findIndex(
        (entry) => entry.kind === "event" && !entry.critical,
      );
      if (idx !== -1) {
        const dropped = this.preHydrationBuffer.splice(idx, 1)[0];
        this.nonCriticalBufferedCount -= 1;
        const droppedTabId =
          dropped && dropped.kind === "event" && typeof dropped.source.tabId === "number"
            ? dropped.source.tabId
            : typeof source.tabId === "number"
              ? source.tabId
              : undefined;
        this.notifyOverflow(droppedTabId);
      }
    }

    this.preHydrationBuffer.push({
      kind: "event",
      source,
      method,
      params,
      attachmentGeneration,
      critical,
    });
    if (!critical) {
      this.nonCriticalBufferedCount += 1;
    }
  }

  private flushPreHydrationBuffer(): void {
    if (this.preHydrationBuffer.length === 0) return;
    const entries = this.preHydrationBuffer.splice(0, this.preHydrationBuffer.length);
    this.nonCriticalBufferedCount = 0;

    for (const entry of entries) {
      if (entry.kind === "detach") {
        for (const listener of this.detachListeners) {
          try {
            listener(entry.payload);
          } catch {
            // Isolate listener errors so remaining buffered events still replay.
          }
        }
        continue;
      }
      const tabId = typeof entry.source.tabId === "number" ? entry.source.tabId : undefined;
      const liveGen = tabId !== undefined ? this.attachedByTab.get(tabId) : undefined;
      const payload: CdpEventPayload = {
        source: entry.source,
        method: entry.method,
        params: entry.params,
        // Re-stamp logical generation on replay when a live attachment exists.
        attachmentGeneration: liveGen ?? entry.attachmentGeneration,
      };
      for (const listener of this.eventListeners) {
        try {
          listener(payload);
        } catch {
          // Isolate listener errors so remaining buffered events still replay.
        }
      }
    }
  }

  private clearTabAttachmentState(tabId: number): void {
    this.attachedByTab.delete(tabId);
    this.physicalAttachIdByTab.delete(tabId);
    this.detachStateByTab.delete(tabId);
    this.reservedGenerationByTab.delete(tabId);
    this.programmaticDetachOwnerByTab.delete(tabId);
  }

  private allocateNextGeneration(): AttachmentGeneration {
    if (this.nextAttachmentGeneration > U64_MAX) {
      throw new DebuggerTransportError(
        "INTERNAL_ERROR",
        "attachmentGeneration u64::MAX exhausted.",
        false,
      );
    }
    const generation = this.nextAttachmentGeneration.toString(10);
    this.nextAttachmentGeneration += 1n;
    return generation;
  }

  /**
   * Explicitly pauses event delivery into the lossless pre-hydration buffer
   * before calling `load()`. Remains open until `finishHydrationBuffer()` is
   * called explicitly (independent of when `load()` finishes).
   */
  public beginHydrationBuffer(): void {
    this.hydrationBufferOpen = true;
  }

  /** Ends explicit hydration buffering and replays queued events once `load()` is done. */
  public finishHydrationBuffer(): void {
    this.hydrationBufferOpen = false;
    if (!this.loadPromise) {
      this.flushPreHydrationBuffer();
    }
  }

  public ensureListeners(): void {
    if (this.listenersRegistered || !this.debuggerApi) return;
    this.debuggerApi.onEvent.addListener(this.handleNativeEvent);
    this.debuggerApi.onDetach.addListener(this.handleNativeDetach);
    this.listenersRegistered = true;
  }

  public dispose(): void {
    if (!this.listenersRegistered || !this.debuggerApi) return;
    this.debuggerApi.onEvent.removeListener(this.handleNativeEvent);
    this.debuggerApi.onDetach.removeListener(this.handleNativeDetach);
    this.listenersRegistered = false;
  }

  public async load(): Promise<void> {
    if (!this.storage) {
      if (!this.hydrationBufferOpen) {
        this.flushPreHydrationBuffer();
      }
      return;
    }
    const run = async (): Promise<void> => {
      const raw = await this.storage!.get([this.storageKey, this.userDetachedStorageKey]);
      const value = raw[this.storageKey];
      if (typeof value === "string" && U64_DECIMAL_PATTERN.test(value)) {
        const parsed = BigInt(value);
        if (parsed > this.nextAttachmentGeneration) {
          this.nextAttachmentGeneration = parsed;
        }
      }

      // Merge stored userDetachedTabs into the live set rather than clearing it,
      // so any canceled_by_user event arriving during load() is preserved.
      const detached = raw[this.userDetachedStorageKey];
      if (Array.isArray(detached)) {
        for (const item of detached) {
          if (typeof item === "number" && Number.isInteger(item) && item >= 0) {
            this.userDetachedTabs.add(item);
          }
        }
      }
    };

    const p = run();
    this.loadPromise = p;
    try {
      await p;
    } finally {
      if (this.loadPromise === p) {
        this.loadPromise = null;
      }
    }

    if (this.pendingPersistUserDetached) {
      this.pendingPersistUserDetached = false;
      await this.persistUserDetached();
    }

    // Do NOT close an explicit beginHydrationBuffer() window here; only flush
    // automatically when load() itself was the sole reason buffering opened.
    if (!this.hydrationBufferOpen) {
      this.flushPreHydrationBuffer();
    }
  }

  private async persistCounter(): Promise<void> {
    if (!this.storage) return;
    const payload = { [this.storageKey]: this.nextAttachmentGeneration.toString(10) };
    this.persistChain = this.persistChain.then(
      () => this.storage!.set(payload),
      () => this.storage!.set(payload),
    );
    await this.persistChain;
  }

  private async persistUserDetached(): Promise<void> {
    if (!this.storage) return;
    if (this.loadPromise) {
      this.pendingPersistUserDetached = true;
      return;
    }
    const payload = { [this.userDetachedStorageKey]: Array.from(this.userDetachedTabs) };
    this.persistChain = this.persistChain.then(
      () => this.storage!.set(payload),
      () => this.storage!.set(payload),
    );
    await this.persistChain;
  }

  private requireApi(): ChromeDebuggerLike {
    if (!this.debuggerApi) {
      throw new DebuggerTransportError(
        "INTERNAL_ERROR",
        "chrome.debugger API is unavailable.",
      );
    }
    this.ensureListeners();
    return this.debuggerApi;
  }

  private async probeTargetAttached(tabId: number): Promise<boolean> {
    if (!this.debuggerApi) return false;
    try {
      const targets = await this.debuggerApi.getTargets();
      return targets.some((t) => t.tabId === tabId && t.attached === true);
    } catch {
      // Fail closed when target state cannot be confirmed.
      return true;
    }
  }

  private async cleanupFailedPendingAttach(api: ChromeDebuggerLike, tabId: number): Promise<void> {
    if (this.attachedByTab.has(tabId)) return;
    const ownMarker: ProgrammaticDetachOwner = {
      epoch: this.getDetachEpoch(tabId),
      gen: this.attachedByTab.get(tabId),
      physId: this.physicalAttachIdByTab.get(tabId),
    };
    this.programmaticDetachOwnerByTab.set(tabId, ownMarker);
    try {
      await api.detach({ tabId });
    } catch (err) {
      const lower = (err instanceof Error ? err.message : String(err)).toLowerCase();
      if (!isConfirmedAlreadyDetachedMessage(lower)) {
        const stillAttached = await this.probeTargetAttached(tabId);
        if (
          stillAttached &&
          this.programmaticDetachOwnerByTab.get(tabId) === ownMarker &&
          this.getDetachEpoch(tabId) === ownMarker.epoch &&
          !this.attachedByTab.has(tabId)
        ) {
          this.detachStateByTab.set(tabId, "detach_failed");
        }
      }
    } finally {
      if (this.programmaticDetachOwnerByTab.get(tabId) === ownMarker) {
        this.programmaticDetachOwnerByTab.delete(tabId);
      }
    }
  }

  public async attach(tabId: number): Promise<AttachmentGeneration> {
    const pending = this.inFlightAttach.get(tabId);
    if (pending) {
      return pending;
    }

    const detachState = this.detachStateByTab.get(tabId);
    if (detachState === "detaching" || detachState === "detach_failed") {
      throw new DebuggerTransportError(
        "CDP_COMMAND_FAILED",
        `Cannot attach tab ${tabId} while detach state is "${detachState}".`,
        false,
      );
    }

    const existing = this.attachedByTab.get(tabId);
    if (existing !== undefined) {
      return existing;
    }

    const api = this.requireApi();
    const startEpoch = this.getDetachEpoch(tabId);
    const promise = (async (): Promise<AttachmentGeneration> => {
      try {
        await api.attach({ tabId }, CDP_PROTOCOL_VERSION);
      } catch (err) {
        const classified = classifyAttachError(err);
        throw new DebuggerTransportError(classified.code, classified.message, false);
      }

      if (this.getDetachEpoch(tabId) !== startEpoch || this.userDetachedTabs.has(tabId)) {
        await this.cleanupFailedPendingAttach(api, tabId);
        throw new DebuggerTransportError(
          this.userDetachedTabs.has(tabId) ? "DEBUGGER_DETACHED_BY_USER" : "CDP_COMMAND_FAILED",
          "Attachment invalidated while attach was pending.",
          false,
        );
      }

      const generation = this.allocateNextGeneration();
      try {
        await this.persistCounter();
      } catch (err) {
        await this.cleanupFailedPendingAttach(api, tabId);
        throw err;
      }

      if (this.getDetachEpoch(tabId) !== startEpoch || this.userDetachedTabs.has(tabId)) {
        await this.cleanupFailedPendingAttach(api, tabId);
        throw new DebuggerTransportError(
          this.userDetachedTabs.has(tabId) ? "DEBUGGER_DETACHED_BY_USER" : "CDP_COMMAND_FAILED",
          "Attachment invalidated during persistence.",
          false,
        );
      }

      const physicalAttachId =
        this.physicalAttachIdByTab.get(tabId) ?? this.generatePhysicalAttachIdFn();
      this.physicalAttachIdByTab.set(tabId, physicalAttachId);
      this.attachedByTab.set(tabId, generation);
      this.detachStateByTab.delete(tabId);
      return generation;
    })();

    this.inFlightAttach.set(tabId, promise);
    try {
      return await promise;
    } finally {
      this.inFlightAttach.delete(tabId);
    }
  }

  public async detach(
    tabId: number,
    expectedAttachmentGeneration?: AttachmentGeneration,
  ): Promise<void> {
    const pending = this.inFlightDetach.get(tabId);
    const pendingOwnsLive =
      pending !== undefined &&
      this.getDetachEpoch(tabId) === pending.startEpoch &&
      this.attachedByTab.get(tabId) === pending.startGen &&
      this.physicalAttachIdByTab.get(tabId) === pending.startPhysId;
    if (pendingOwnsLive) {
      if (
        expectedAttachmentGeneration === undefined ||
        expectedAttachmentGeneration === pending.startGen
      ) {
        return pending.promise;
      }
      return;
    }

    const currentGen = this.attachedByTab.get(tabId);
    const currentDetachState = this.detachStateByTab.get(tabId);
    if (
      expectedAttachmentGeneration !== undefined &&
      currentGen !== expectedAttachmentGeneration &&
      (currentDetachState !== "detach_failed" || currentGen !== undefined)
    ) {
      return;
    }

    const startEpoch = this.bumpDetachEpoch(tabId);
    const startGen = this.attachedByTab.get(tabId);
    const startPhysId = this.physicalAttachIdByTab.get(tabId);
    const isStillSameAttachment = (): boolean =>
      this.getDetachEpoch(tabId) === startEpoch &&
      this.attachedByTab.get(tabId) === startGen &&
      this.physicalAttachIdByTab.get(tabId) === startPhysId;

    const wasTracked = startGen !== undefined || startPhysId !== undefined;
    if (!this.debuggerApi) {
      this.clearTabAttachmentState(tabId);
      return;
    }

    if (!wasTracked && currentDetachState === undefined) {
      const ownMarker: ProgrammaticDetachOwner = {
        epoch: startEpoch,
        gen: startGen,
        physId: startPhysId,
      };
      this.programmaticDetachOwnerByTab.set(tabId, ownMarker);
      const detachUntracked = (async (): Promise<void> => {
        try {
          await this.debuggerApi!.detach({ tabId });
        } catch {
          // Tab was not locally tracked and detach confirms it is absent/detached.
        } finally {
          if (this.programmaticDetachOwnerByTab.get(tabId) === ownMarker) {
            this.programmaticDetachOwnerByTab.delete(tabId);
          }
        }
      })();
      const entry: InFlightDetachEntry = {
        promise: detachUntracked,
        startEpoch,
        startGen,
        startPhysId,
      };
      this.inFlightDetach.set(tabId, entry);
      try {
        await detachUntracked;
      } finally {
        if (this.inFlightDetach.get(tabId) === entry) {
          this.inFlightDetach.delete(tabId);
        }
      }
      return;
    }

    // Transition attached -> detaching without deleting local state until Chrome
    // confirms detach (or throws a confirmed-detached message / getTargets confirms gone).
    this.detachStateByTab.set(tabId, "detaching");
    const ownMarker: ProgrammaticDetachOwner = {
      epoch: startEpoch,
      gen: startGen,
      physId: startPhysId,
    };
    this.programmaticDetachOwnerByTab.set(tabId, ownMarker);

    const detachPromise = (async (): Promise<void> => {
      try {
        await this.debuggerApi!.detach({ tabId });
        if (isStillSameAttachment()) {
          this.clearTabAttachmentState(tabId);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const lower = message.toLowerCase();
        if (isConfirmedAlreadyDetachedMessage(lower)) {
          if (isStillSameAttachment()) {
            this.clearTabAttachmentState(tabId);
          }
        } else {
          const stillAttached = await this.probeTargetAttached(tabId);
          if (!isStillSameAttachment()) {
            return;
          }
          if (!stillAttached) {
            this.clearTabAttachmentState(tabId);
          } else {
            // Retain local state for retry accounting and keep sendCommand rejected.
            this.detachStateByTab.set(tabId, "detach_failed");
            throw new DebuggerTransportError(
              "CDP_COMMAND_FAILED",
              `Detach failed for tab ${tabId}: ${message}`,
              true,
            );
          }
        }
      } finally {
        if (this.programmaticDetachOwnerByTab.get(tabId) === ownMarker) {
          this.programmaticDetachOwnerByTab.delete(tabId);
        }
      }
    })();

    const entry: InFlightDetachEntry = {
      promise: detachPromise,
      startEpoch,
      startGen,
      startPhysId,
    };
    this.inFlightDetach.set(tabId, entry);
    try {
      await detachPromise;
    } finally {
      if (this.inFlightDetach.get(tabId) === entry) {
        this.inFlightDetach.delete(tabId);
      }
    }
  }

  public async sendCommand<T = unknown>(
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: AttachmentGeneration,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw createAbortErrorFromSignal(signal);
    }

    if (typeof target.tabId === "number") {
      const detachState = this.detachStateByTab.get(target.tabId);
      if (detachState === "detaching" || detachState === "detach_failed") {
        throw new DebuggerTransportError(
          "CDP_COMMAND_FAILED",
          `Tab ${target.tabId} is ${detachState}; CDP command "${method}" rejected.`,
          false,
        );
      }
    }

    if (
      expectedAttachmentGeneration !== undefined &&
      typeof target.tabId === "number" &&
      this.attachedByTab.get(target.tabId) !== expectedAttachmentGeneration
    ) {
      throw new DebuggerTransportError(
        "CDP_COMMAND_FAILED",
        "Attachment generation mismatch before CDP dispatch.",
        false,
      );
    }

    const api = this.requireApi();
    try {
      const commandPromise = api.sendCommand(target, method, params);
      if (!signal) {
        return (await commandPromise) as T;
      }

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
    } catch (err) {
      if (isAbortError(err) || signal?.aborted) {
        throw isAbortError(err) ? err : createAbortErrorFromSignal(signal!);
      }
      const message = err instanceof Error ? err.message : String(err);
      const lower = message.toLowerCase();
      if (
        !target.sessionId &&
        typeof target.tabId === "number" &&
        (lower.includes("not attached") ||
          lower.includes("target closed") ||
          lower.includes("detached while handling command"))
      ) {
        if (
          expectedAttachmentGeneration === undefined ||
          this.attachedByTab.get(target.tabId) === expectedAttachmentGeneration
        ) {
          this.clearTabAttachmentState(target.tabId);
        }
      }
      throw new DebuggerTransportError("CDP_COMMAND_FAILED", message, false);
    }
  }

  public async getTargets(): Promise<chrome.debugger.TargetInfo[]> {
    const api = this.requireApi();
    return api.getTargets();
  }

  /**
   * Step 1 of two-step logical generation rotation: reserves and persists a
   * fresh generation without replacing the currently active logical owner.
   */
  public async reserveLogicalGeneration(
    tabId: number,
  ): Promise<ReservedLogicalGeneration | undefined> {
    if (this.userDetachedTabs.has(tabId)) return undefined;
    if (this.detachStateByTab.has(tabId)) return undefined;
    const physicalAttachId = this.physicalAttachIdByTab.get(tabId);
    const previousGeneration = this.attachedByTab.get(tabId);
    if (!physicalAttachId || previousGeneration === undefined) {
      return undefined;
    }

    const startEpoch = this.getDetachEpoch(tabId);
    const nextGeneration = this.allocateNextGeneration();
    await this.persistCounter();

    if (
      this.getDetachEpoch(tabId) !== startEpoch ||
      this.userDetachedTabs.has(tabId) ||
      this.detachStateByTab.has(tabId) ||
      this.physicalAttachIdByTab.get(tabId) !== physicalAttachId ||
      this.attachedByTab.get(tabId) !== previousGeneration
    ) {
      return undefined;
    }

    const reservation: ReservedLogicalGeneration = {
      tabId,
      physicalAttachId,
      previousGeneration,
      nextGeneration,
    };
    this.reservedGenerationByTab.set(tabId, reservation);
    return reservation;
  }

  /**
   * Step 2a: atomically commits a previously reserved logical generation if
   * the physical attachment and prior owner are still live.
   */
  public commitLogicalGeneration(reservation: ReservedLogicalGeneration): boolean {
    const current = this.reservedGenerationByTab.get(reservation.tabId);
    if (
      !current ||
      current.physicalAttachId !== reservation.physicalAttachId ||
      current.nextGeneration !== reservation.nextGeneration ||
      current.previousGeneration !== reservation.previousGeneration
    ) {
      return false;
    }
    if (
      this.detachStateByTab.has(reservation.tabId) ||
      this.physicalAttachIdByTab.get(reservation.tabId) !== reservation.physicalAttachId ||
      this.attachedByTab.get(reservation.tabId) !== reservation.previousGeneration
    ) {
      this.reservedGenerationByTab.delete(reservation.tabId);
      return false;
    }
    this.reservedGenerationByTab.delete(reservation.tabId);
    this.attachedByTab.set(reservation.tabId, reservation.nextGeneration);
    return true;
  }

  /**
   * Step 2b: aborts a reserved logical generation, leaving the original owner intact.
   */
  public abortReservedGeneration(reservation: ReservedLogicalGeneration): void {
    const current = this.reservedGenerationByTab.get(reservation.tabId);
    if (
      current &&
      current.physicalAttachId === reservation.physicalAttachId &&
      current.nextGeneration === reservation.nextGeneration
    ) {
      this.reservedGenerationByTab.delete(reservation.tabId);
    }
  }

  private bumpDetachEpoch(tabId: number): number {
    const next = (this.detachEpochByTab.get(tabId) ?? 0) + 1;
    this.detachEpochByTab.set(tabId, next);
    return next;
  }

  public getDetachEpoch(tabId: number): number {
    return this.detachEpochByTab.get(tabId) ?? 0;
  }

  public getDetachState(tabId: number): TabDetachState {
    const detachState = this.detachStateByTab.get(tabId);
    if (detachState) return detachState;
    return this.attachedByTab.has(tabId) ? "attached" : "detached";
  }

  public getPhysicalAttachId(tabId: number): PhysicalAttachmentId | undefined {
    return this.physicalAttachIdByTab.get(tabId);
  }

  public getAttachmentGeneration(tabId: number): AttachmentGeneration | undefined {
    return this.attachedByTab.get(tabId);
  }

  public isAttached(tabId: number): boolean {
    return !this.detachStateByTab.has(tabId) && this.attachedByTab.has(tabId);
  }

  public isUserDetached(tabId: number): boolean {
    return this.userDetachedTabs.has(tabId);
  }

  public clearUserDetached(tabId: number): void {
    if (this.userDetachedTabs.delete(tabId)) {
      void this.persistUserDetached().catch(() => undefined);
    }
  }

  public restoreAttachment(
    tabId: number,
    generation: AttachmentGeneration,
    physicalAttachId?: PhysicalAttachmentId,
  ): void {
    if (!U64_DECIMAL_PATTERN.test(generation)) return;
    this.attachedByTab.set(tabId, generation);
    this.detachStateByTab.delete(tabId);
    this.reservedGenerationByTab.delete(tabId);
    this.physicalAttachIdByTab.set(
      tabId,
      physicalAttachId ?? this.physicalAttachIdByTab.get(tabId) ?? this.generatePhysicalAttachIdFn(),
    );
    if (this.userDetachedTabs.delete(tabId)) {
      void this.persistUserDetached().catch(() => undefined);
    }
    const parsed = BigInt(generation);
    if (parsed >= this.nextAttachmentGeneration) {
      this.nextAttachmentGeneration = parsed + 1n;
    }
  }

  public async reserveRestoredAttachmentGeneration(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<ReservedRestoredAttachmentGeneration | undefined> {
    if (this.userDetachedTabs.has(tabId)) {
      return undefined;
    }
    const startEpoch = expectedDetachEpoch ?? this.getDetachEpoch(tabId);
    if (this.getDetachEpoch(tabId) !== startEpoch) {
      return undefined;
    }
    const generation = this.allocateNextGeneration();
    this.pendingRestorations.add(tabId);
    try {
      await this.persistCounter();
    } finally {
      this.pendingRestorations.delete(tabId);
    }
    if (this.getDetachEpoch(tabId) !== startEpoch || this.userDetachedTabs.has(tabId)) {
      return undefined;
    }
    const detachState = this.detachStateByTab.get(tabId);
    if (detachState === "detaching" || detachState === "detach_failed") {
      return undefined;
    }
    return {
      tabId,
      generation,
      startEpoch,
      physicalAttachId:
        physicalAttachId ??
        this.physicalAttachIdByTab.get(tabId) ??
        this.generatePhysicalAttachIdFn(),
    };
  }

  public commitRestoredAttachmentGeneration(
    reservation: ReservedRestoredAttachmentGeneration,
  ): boolean {
    if (this.userDetachedTabs.has(reservation.tabId)) {
      return false;
    }
    if (this.getDetachEpoch(reservation.tabId) !== reservation.startEpoch) {
      return false;
    }
    const detachState = this.detachStateByTab.get(reservation.tabId);
    if (detachState === "detaching" || detachState === "detach_failed") {
      return false;
    }
    this.attachedByTab.set(reservation.tabId, reservation.generation);
    this.detachStateByTab.delete(reservation.tabId);
    this.reservedGenerationByTab.delete(reservation.tabId);
    this.physicalAttachIdByTab.set(reservation.tabId, reservation.physicalAttachId);
    return true;
  }

  public async allocateRestoredAttachmentGeneration(
    tabId: number,
    expectedDetachEpoch?: number,
    physicalAttachId?: PhysicalAttachmentId,
  ): Promise<AttachmentGeneration | undefined> {
    const reservation = await this.reserveRestoredAttachmentGeneration(
      tabId,
      expectedDetachEpoch,
      physicalAttachId,
    );
    if (!reservation) return undefined;
    return this.commitRestoredAttachmentGeneration(reservation)
      ? reservation.generation
      : undefined;
  }

  public clearLocalAttachment(tabId: number): void {
    this.clearTabAttachmentState(tabId);
  }

  public listAttachedTabs(): Map<number, AttachmentGeneration> {
    return new Map(this.attachedByTab);
  }

  public getInFlightAttachTabs(): number[] {
    const ids = new Set<number>(this.inFlightAttach.keys());
    for (const id of this.pendingRestorations) {
      ids.add(id);
    }
    return Array.from(ids);
  }

  /**
   * Synchronously bumps detach epochs for all in-flight attach and restoration
   * calls so any late-completing `chrome.debugger.attach` or cold adoption is
   * invalidated immediately.
   */
  public invalidatePendingAttaches(): number[] {
    const ids = new Set<number>(this.inFlightAttach.keys());
    for (const id of this.pendingRestorations) {
      ids.add(id);
    }
    const tabIds = Array.from(ids);
    for (const tabId of tabIds) {
      this.bumpDetachEpoch(tabId);
    }
    return tabIds;
  }

  public onEvent(listener: CdpEventListener): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  public onDetach(listener: CdpDetachListener): () => void {
    this.detachListeners.add(listener);
    return () => {
      this.detachListeners.delete(listener);
    };
  }

  public onBufferOverflow(listener: CdpBufferOverflowListener): () => void {
    this.overflowListeners.add(listener);
    return () => {
      this.overflowListeners.delete(listener);
    };
  }

  public hasBufferOverflow(tabId?: number): boolean {
    if (tabId === undefined) {
      return this.globalOverflowed || this.overflowedTabs.size > 0;
    }
    return this.globalOverflowed || this.overflowedTabs.has(tabId);
  }

  public clearBufferOverflow(tabId?: number): void {
    if (tabId === undefined) {
      this.globalOverflowed = false;
      this.overflowedTabs.clear();
      return;
    }
    this.overflowedTabs.delete(tabId);
  }
}
