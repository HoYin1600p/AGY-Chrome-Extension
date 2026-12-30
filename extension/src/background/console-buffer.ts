import type { ConsoleEntry, ConsoleInput, ConsoleOutput } from "../shared/generated/protocol.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import {
  type TabConsoleState,
  processConsoleCdpEvent,
  readConsoleBuffer,
} from "./console-buffer-helpers.js";
import type { StorageSessionLike } from "./debugger-transport.js";
import type { PhysicalAttachmentId, RequesterContext } from "./m3-ports.js";
import type {
  CaptureRevision,
  ConsoleBufferPort,
  RedactorPort,
  TelemetryCdpEvent,
} from "./m4-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import { TelemetryBufferCore } from "./telemetry-buffer-core.js";

export const DEFAULT_CONSOLE_RING_CAPACITY = 500;
export const DEFAULT_CONSOLE_SEQ_STORAGE_KEY = "agy_m4_console_seq_v1";

export interface ConsoleBufferDeps {
  readonly redactor: RedactorPort;
  readonly storage?: StorageSessionLike;
  readonly storageKey?: string;
  readonly seqBlockSize?: number;
  readonly maxEntriesPerTab?: number;
  readonly sessionTracker?: CdpSessionTracker;
  readonly isFrameAndAncestorsAllowedById?: (tabId: number, frameId: string) => boolean;
  readonly getRootFrameId?: (tabId: number) => string | undefined;
  readonly isPaused?: () => boolean;
  readonly now?: () => number;
}

/**
 * Per-tab console telemetry ring buffer (`500` entries/tab by default) with
 * persisted `seq` blocks of `100` in `chrome.storage.session`, `captureRevision`
 * fencing at ingestion / seq allocation / read, `waiting_for_human` suspension,
 * frame-policy filtering, and unified redaction.
 */
export class ConsoleBuffer implements ConsoleBufferPort {
  private readonly core: TelemetryBufferCore<ConsoleEntry, TabConsoleState>;
  private readonly redactor: RedactorPort;

  constructor(deps: ConsoleBufferDeps) {
    this.redactor = deps.redactor;
    this.core = new TelemetryBufferCore<ConsoleEntry, TabConsoleState>({
      storage: deps.storage,
      storageKey: deps.storageKey ?? DEFAULT_CONSOLE_SEQ_STORAGE_KEY,
      storageField: "console",
      seqBlockSize: deps.seqBlockSize,
      maxEntriesPerTab: deps.maxEntriesPerTab ?? DEFAULT_CONSOLE_RING_CAPACITY,
      sessionTracker: deps.sessionTracker,
      isFrameAndAncestorsAllowedById: deps.isFrameAndAncestorsAllowedById,
      getRootFrameId: deps.getRootFrameId,
      isPaused: deps.isPaused,
      now: deps.now ?? Date.now,
      createTabState: (localCaptureRevision) => ({
        entries: [],
        evicted: false,
        physicalAttachId: null,
        humanControlActive: false,
        localCaptureRevision,
      }),
    });
  }

  public ensureInit(): Promise<void> {
    return this.core.ensureInit();
  }

  public onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    this.core.onTabPrepared(tabId, physicalAttachId);
  }

  public onTabDetached(tabId: number): void {
    this.core.onTabDetached(tabId);
  }

  public onTabClosed(tabId: number): void {
    this.core.onTabClosed(tabId);
  }

  public onLeaseChanged(tabId: number): void {
    this.core.clearTab(tabId);
  }

  public invalidateCapture(tabId?: number): CaptureRevision {
    return this.core.invalidateCapture(tabId);
  }

  public setHumanControlActive(tabId: number, active: boolean): void {
    this.core.setHumanControlActive(tabId, active);
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    processConsoleCdpEvent(this.core, this.redactor, event);
  }

  public read(
    params: ConsoleInput,
    _lease: LeaseRecord,
    _requester: RequesterContext,
  ): Promise<ConsoleOutput> {
    return readConsoleBuffer(this.core, this.redactor, params, (tabId) => this.clear(tabId));
  }

  public clear(tabId: number): Promise<void> {
    this.core.clearTab(tabId);
    return Promise.resolve();
  }
}

export function createConsoleBuffer(deps: ConsoleBufferDeps): ConsoleBuffer {
  return new ConsoleBuffer(deps);
}
