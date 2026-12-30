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

export const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
export const U64_MAX = 18446744073709551615n;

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

export interface DebuggerTransportOptions {
  debuggerApi?: ChromeDebuggerLike;
  storage?: StorageSessionLike;
  storageKey?: string;
  userDetachedStorageKey?: string;
  maxBufferedEvents?: number;
  generatePhysicalAttachId?: () => PhysicalAttachmentId;
  onBufferOverflow?: CdpBufferOverflowListener;
}

export type BufferedEntry =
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

export interface ProgrammaticDetachOwner {
  readonly epoch: number;
  readonly gen: AttachmentGeneration | undefined;
  readonly physId: PhysicalAttachmentId | undefined;
}

export interface InFlightDetachEntry {
  readonly promise: Promise<void>;
  readonly startEpoch: number;
  readonly startGen: AttachmentGeneration | undefined;
  readonly startPhysId: PhysicalAttachmentId | undefined;
}

export interface TransportState {
  readonly debuggerApi: ChromeDebuggerLike | undefined;
  readonly storage: StorageSessionLike | undefined;
  readonly storageKey: string;
  readonly userDetachedStorageKey: string;
  readonly maxBufferedEvents: number;
  readonly generatePhysicalAttachIdFn: () => PhysicalAttachmentId;
  readonly attachedByTab: Map<number, AttachmentGeneration>;
  readonly physicalAttachIdByTab: Map<number, PhysicalAttachmentId>;
  readonly detachStateByTab: Map<number, "detaching" | "detach_failed">;
  readonly reservedGenerationByTab: Map<number, ReservedLogicalGeneration>;
  readonly programmaticDetachOwnerByTab: Map<number, ProgrammaticDetachOwner>;
  readonly detachEpochByTab: Map<number, number>;
  readonly userDetachedTabs: Set<number>;
  readonly inFlightAttach: Map<number, Promise<AttachmentGeneration>>;
  readonly inFlightDetach: Map<number, InFlightDetachEntry>;
  readonly pendingRestorations: Set<number>;
  readonly eventListeners: Set<CdpEventListener>;
  readonly detachListeners: Set<CdpDetachListener>;
  readonly overflowListeners: Set<CdpBufferOverflowListener>;
  readonly preHydrationBuffer: BufferedEntry[];
  nonCriticalBufferedCount: number;
  readonly overflowedTabs: Set<number>;
  globalOverflowed: boolean;
  nextAttachmentGeneration: bigint;
  localPhysicalCounter: number;
  listenersRegistered: boolean;
  persistChain: Promise<void>;
  loadPromise: Promise<void> | null;
  hydrationBufferOpen: boolean;
  pendingPersistUserDetached: boolean;
  handleNativeEvent: (
    source: chrome.debugger.DebuggerSession,
    method: string,
    params?: object,
  ) => void;
  handleNativeDetach: (source: chrome.debugger.Debuggee, reason: string) => void;
}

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

export function createAbortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" ? signal.reason : "CDP command aborted.",
  );
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function isConfirmedAlreadyDetachedMessage(lower: string): boolean {
  return (
    lower.includes("not attached") ||
    lower.includes("no tab with given id") ||
    lower.includes("target closed")
  );
}

export function isExpendableTelemetryEvent(method: string): boolean {
  if (
    method === "Runtime.consoleAPICalled" ||
    method === "Runtime.exceptionThrown" ||
    method === "Log.entryAdded"
  ) {
    return true;
  }
  return method.startsWith("Network.") || method.startsWith("Runtime.executionContext");
}

export function isCriticalBufferedEvent(method: string): boolean {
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
