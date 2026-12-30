import type {
  ConsoleEntry,
  ConsoleInput,
  ConsoleLevel,
  ConsoleOutput,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { StorageSessionLike } from "./debugger-transport.js";
import type { PhysicalAttachmentId, RequesterContext } from "./m3-ports.js";
import { TELEMETRY_SEQ_BLOCK_SIZE } from "./m4-constants.js";
import type {
  CaptureRevision,
  ConsoleBufferPort,
  RedactorPort,
  TelemetryCdpEvent,
} from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { truncateUtf8ScalarSafe } from "./provenance.js";

export const DEFAULT_CONSOLE_RING_CAPACITY = 500;
export const DEFAULT_CONSOLE_SEQ_STORAGE_KEY = "agy_m4_console_seq_v1";
const MAX_CONSOLE_TEXT_BYTES = 16 * 1024;
const PRE_REDACT_CONSOLE_MAX_BYTES = MAX_CONSOLE_TEXT_BYTES * 2;
const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;

const VALID_LEVELS = new Set<ConsoleLevel>(["debug", "log", "info", "warn", "error"]);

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

interface TabConsoleState {
  entries: ConsoleEntry[];
  evicted: boolean;
  physicalAttachId: PhysicalAttachmentId | null;
  humanControlActive: boolean;
  localCaptureRevision: CaptureRevision;
}

function parseU64(value: unknown, fallback: bigint): bigint {
  if (typeof value === "string" && U64_DECIMAL_PATTERN.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= U64_MAX) return parsed;
  }
  return fallback;
}

function mapConsoleType(raw: unknown): ConsoleLevel {
  switch (raw) {
    case "debug":
    case "trace":
      return "debug";
    case "info":
      return "info";
    case "warning":
    case "warn":
      return "warn";
    case "error":
    case "assert":
      return "error";
    default:
      return "log";
  }
}

function mapLogLevel(raw: unknown): ConsoleLevel {
  switch (raw) {
    case "verbose":
      return "debug";
    case "info":
      return "info";
    case "warning":
      return "warn";
    case "error":
      return "error";
    default:
      return "log";
  }
}

function formatRemoteObject(arg: unknown): string {
  if (arg === null || arg === undefined) return String(arg);
  if (typeof arg !== "object") return String(arg);
  const rec = arg as Record<string, unknown>;
  if (typeof rec.unserializableValue === "string") {
    return rec.unserializableValue;
  }
  if ("value" in rec) {
    if (typeof rec.value === "string") return rec.value;
    if (rec.value === null) return "null";
    if (typeof rec.value === "number" || typeof rec.value === "boolean") {
      return String(rec.value);
    }
    try {
      return JSON.stringify(rec.value);
    } catch {
      return String(rec.value);
    }
  }
  if (typeof rec.description === "string") {
    return rec.description;
  }
  if (typeof rec.subtype === "string") {
    return `[${rec.subtype}]`;
  }
  return typeof rec.type === "string" ? `[${rec.type}]` : "[object]";
}

function normalizeTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return Math.max(0, Math.round(fallbackMs));
  }
  if (raw > 1e11) {
    return Math.round(raw);
  }
  if (raw > 1e8) {
    return Math.round(raw * 1000);
  }
  return Math.max(0, Math.round(fallbackMs));
}

function redactAndWrap(
  redactor: RedactorPort,
  origin: string,
  text: string,
): UntrustedPageContent {
  const preCapped = truncateUtf8ScalarSafe(text, PRE_REDACT_CONSOLE_MAX_BYTES).value;
  const redacted = redactor.redactText(preCapped);
  const wrapped = formatStrictUntrustedContent(origin, redacted, {
    maxBytes: MAX_CONSOLE_TEXT_BYTES,
  });
  return redactor.redactUntrusted(wrapped);
}

/**
 * Per-tab console telemetry ring buffer (`500` entries/tab by default) with
 * persisted `seq` blocks of `100` in `chrome.storage.session`, `captureRevision`
 * fencing at ingestion / seq allocation / read, `waiting_for_human` suspension,
 * frame-policy filtering, and unified redaction.
 */
export class ConsoleBuffer implements ConsoleBufferPort {
  private readonly redactor: RedactorPort;
  private readonly storage: StorageSessionLike | undefined;
  private readonly storageKey: string;
  private readonly seqBlockSize: bigint;
  private readonly maxEntriesPerTab: number;
  private readonly sessionTracker: CdpSessionTracker | undefined;
  private readonly isFrameAndAncestorsAllowedById:
    | ((tabId: number, frameId: string) => boolean)
    | undefined;
  private readonly getRootFrameId: ((tabId: number) => string | undefined) | undefined;
  private readonly isPaused: (() => boolean) | undefined;
  private readonly now: () => number;

  private readonly tabs = new Map<number, TabConsoleState>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextSeqCursor = 1n;
  private seqBlockEnd = 1n;
  private reserveChain: Promise<void> = Promise.resolve();
  private inFlightReserve: Promise<void> | null = null;
  private pendingCommits: Array<() => void> = [];
  private drainingCommits = false;
  private fallbackRevision: CaptureRevision = 1;

  constructor(deps: ConsoleBufferDeps) {
    this.redactor = deps.redactor;
    this.storage = deps.storage ?? globalThis.chrome?.storage?.session;
    this.storageKey = deps.storageKey ?? DEFAULT_CONSOLE_SEQ_STORAGE_KEY;
    this.seqBlockSize = BigInt(Math.max(1, deps.seqBlockSize ?? TELEMETRY_SEQ_BLOCK_SIZE));
    this.maxEntriesPerTab = Math.max(1, deps.maxEntriesPerTab ?? DEFAULT_CONSOLE_RING_CAPACITY);
    this.sessionTracker = deps.sessionTracker;
    this.isFrameAndAncestorsAllowedById = deps.isFrameAndAncestorsAllowedById;
    this.getRootFrameId = deps.getRootFrameId;
    this.isPaused = deps.isPaused;
    this.now = deps.now ?? Date.now;
  }

  private getOrCreateTab(tabId: number): TabConsoleState {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        entries: [],
        evicted: false,
        physicalAttachId: null,
        humanControlActive: false,
        localCaptureRevision: this.getCaptureRevision(tabId),
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private getCaptureRevision(tabId: number): CaptureRevision {
    if (this.sessionTracker) {
      return this.sessionTracker.getCaptureRevision(tabId);
    }
    return this.tabs.get(tabId)?.localCaptureRevision ?? this.fallbackRevision;
  }

  private async reserveNextBlock(): Promise<void> {
    if (this.inFlightReserve) {
      return this.inFlightReserve;
    }
    const run = async (): Promise<void> => {
      if (!this.storage) {
        const start = this.seqBlockEnd;
        if (this.nextSeqCursor < start) {
          this.nextSeqCursor = start;
        }
        this.seqBlockEnd = start + this.seqBlockSize;
        return;
      }
      const existingRaw = await this.storage.get(this.storageKey);
      const record =
        existingRaw[this.storageKey] && typeof existingRaw[this.storageKey] === "object"
          ? { ...(existingRaw[this.storageKey] as Record<string, unknown>) }
          : {};
      const persistedEnd = parseU64(record.console, this.seqBlockEnd);
      const start = persistedEnd > this.nextSeqCursor ? persistedEnd : this.nextSeqCursor;
      const newEnd = start + this.seqBlockSize;
      record.console = newEnd.toString(10);
      await this.storage.set({ [this.storageKey]: record });
      this.nextSeqCursor = start;
      this.seqBlockEnd = newEnd;
    };

    const p = this.reserveChain.then(run, run);
    this.reserveChain = p.catch(() => undefined);
    this.inFlightReserve = p;
    try {
      await p;
    } finally {
      if (this.inFlightReserve === p) {
        this.inFlightReserve = null;
      }
    }
  }

  public async ensureInit(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await this.reserveNextBlock();
      this.initialized = true;
    })();
    try {
      await this.initPromise;
    } finally {
      this.initPromise = null;
    }
  }

  public onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    const tab = this.getOrCreateTab(tabId);
    tab.physicalAttachId = physicalAttachId;
    this.sessionTracker?.onTabPrepared(tabId, physicalAttachId);
  }

  public onTabDetached(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.physicalAttachId = null;
    }
    this.sessionTracker?.onTabDetached(tabId);
  }

  public onTabClosed(tabId: number): void {
    this.tabs.delete(tabId);
    this.sessionTracker?.onTabClosed(tabId);
  }

  public onLeaseChanged(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.entries = [];
      tab.evicted = false;
    }
    this.invalidateCapture(tabId);
  }

  public invalidateCapture(tabId?: number): CaptureRevision {
    if (this.sessionTracker) {
      const rev = this.sessionTracker.invalidateCapture(tabId);
      if (tabId !== undefined) {
        const tab = this.tabs.get(tabId);
        if (tab) tab.localCaptureRevision = rev;
      } else {
        for (const tab of this.tabs.values()) {
          tab.localCaptureRevision = rev;
        }
      }
      return rev;
    }
    this.fallbackRevision += 1;
    if (tabId !== undefined) {
      const tab = this.getOrCreateTab(tabId);
      tab.localCaptureRevision = this.fallbackRevision;
      return tab.localCaptureRevision;
    }
    for (const tab of this.tabs.values()) {
      tab.localCaptureRevision = this.fallbackRevision;
    }
    return this.fallbackRevision;
  }

  public setHumanControlActive(tabId: number, active: boolean): void {
    const tab = this.getOrCreateTab(tabId);
    tab.humanControlActive = active;
    if (this.sessionTracker) {
      tab.localCaptureRevision = this.sessionTracker.setHumanControlActive(tabId, active);
    } else {
      this.invalidateCapture(tabId);
    }
  }

  private resolveAndCheckFrame(
    tabId: number,
    sessionId: string | null | undefined,
    executionContextId: number | undefined,
  ): { allowed: boolean; origin: string } {
    let frameId: string | undefined;
    let origin = "opaque";

    if (typeof executionContextId === "number" && this.sessionTracker) {
      const ctx = this.sessionTracker.getContextByExecutionContextId(
        tabId,
        sessionId,
        executionContextId,
      );
      if (ctx) {
        frameId = ctx.frameId;
        origin = ctx.origin;
      }
    }

    if (!frameId && !sessionId) {
      frameId = this.getRootFrameId?.(tabId);
    }

    if (this.isFrameAndAncestorsAllowedById) {
      if (!frameId) {
        // Cannot verify frame policy — fail closed.
        return { allowed: false, origin };
      }
      if (!this.isFrameAndAncestorsAllowedById(tabId, frameId)) {
        return { allowed: false, origin };
      }
    }
    return { allowed: true, origin };
  }

  private drainPendingCommits(): void {
    if (this.drainingCommits) return;
    this.drainingCommits = true;
    void (async () => {
      try {
        while (this.pendingCommits.length > 0) {
          if (this.nextSeqCursor >= this.seqBlockEnd) {
            await this.reserveNextBlock();
          }
          const next = this.pendingCommits.shift();
          next?.();
        }
      } catch {
        // Leave pending commits empty if storage reservation fails permanently.
      } finally {
        this.drainingCommits = false;
        if (this.pendingCommits.length > 0) {
          this.drainPendingCommits();
        }
      }
    })();
  }

  private appendEntry(
    tabId: number,
    expectedRevision: CaptureRevision,
    level: ConsoleLevel,
    origin: string,
    rawText: string,
    url: string | null,
    lineNumber: number | null,
    timestampMs: number,
  ): void {
    const tab = this.getOrCreateTab(tabId);
    if (
      tab.humanControlActive ||
      this.isPaused?.() ||
      this.getCaptureRevision(tabId) !== expectedRevision
    ) {
      return;
    }

    const commitWithSeq = (): void => {
      if (
        this.tabs.get(tabId) !== tab ||
        tab.humanControlActive ||
        this.isPaused?.() ||
        this.getCaptureRevision(tabId) !== expectedRevision
      ) {
        return;
      }
      if (this.nextSeqCursor >= this.seqBlockEnd || this.nextSeqCursor > U64_MAX) {
        return;
      }
      const seq = this.nextSeqCursor.toString(10);
      this.nextSeqCursor += 1n;

      const redactedUrl = url ? this.redactor.redactUrl(url) : null;
      const entry: ConsoleEntry = {
        seq,
        level,
        text: redactAndWrap(this.redactor, origin, rawText),
        timestampMs,
        ...(redactedUrl !== null ? { url: redactedUrl } : {}),
        ...(lineNumber !== null ? { lineNumber } : {}),
      };

      tab.entries.push(entry);
      if (tab.entries.length > this.maxEntriesPerTab) {
        tab.entries.shift();
        tab.evicted = true;
      }

      // Prefetch next persisted block ahead of exhaustion.
      if (this.seqBlockEnd - this.nextSeqCursor <= 10n && !this.inFlightReserve) {
        void this.reserveNextBlock().catch(() => undefined);
      }
    };

    if (this.nextSeqCursor < this.seqBlockEnd && this.pendingCommits.length === 0) {
      commitWithSeq();
      return;
    }

    this.pendingCommits.push(commitWithSeq);
    if (this.pendingCommits.length > this.maxEntriesPerTab) {
      this.pendingCommits.shift();
      tab.evicted = true;
    }
    this.drainPendingCommits();
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    // Drop expendable telemetry while hydrating.
    if (!this.initialized) {
      return;
    }
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;

    if (
      event.method !== "Runtime.consoleAPICalled" &&
      event.method !== "Runtime.exceptionThrown" &&
      event.method !== "Log.entryAdded"
    ) {
      return;
    }

    const tab = this.getOrCreateTab(tabId);
    if (tab.humanControlActive || this.isPaused?.()) {
      return;
    }

    const expectedRevision = this.getCaptureRevision(tabId);
    if (this.sessionTracker && !this.sessionTracker.recordAndCheckConsoleEvent(event)) {
      return;
    }

    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;
    if (!params) return;

    const nowMs = this.now();

    if (event.method === "Runtime.consoleAPICalled") {
      const ctxId =
        typeof params.executionContextId === "number" ? params.executionContextId : undefined;
      const frameCheck = this.resolveAndCheckFrame(tabId, event.source.sessionId, ctxId);
      if (!frameCheck.allowed) return;

      const args = Array.isArray(params.args) ? params.args : [];
      const text = args.map(formatRemoteObject).join(" ");
      const stackTrace =
        params.stackTrace && typeof params.stackTrace === "object"
          ? (params.stackTrace as Record<string, unknown>)
          : undefined;
      const callFrames = Array.isArray(stackTrace?.callFrames) ? stackTrace.callFrames : [];
      const topFrame =
        callFrames[0] && typeof callFrames[0] === "object"
          ? (callFrames[0] as Record<string, unknown>)
          : undefined;
      const url = typeof topFrame?.url === "string" && topFrame.url.length > 0 ? topFrame.url : null;
      const lineNumber =
        typeof topFrame?.lineNumber === "number" && Number.isInteger(topFrame.lineNumber)
          ? topFrame.lineNumber
          : null;
      const origin = frameCheck.origin !== "opaque" ? frameCheck.origin : url ?? "opaque";

      this.appendEntry(
        tabId,
        expectedRevision,
        mapConsoleType(params.type),
        origin,
        text,
        url,
        lineNumber,
        normalizeTimestampMs(params.timestamp, nowMs),
      );
      return;
    }

    if (event.method === "Runtime.exceptionThrown") {
      const details =
        params.exceptionDetails && typeof params.exceptionDetails === "object"
          ? (params.exceptionDetails as Record<string, unknown>)
          : undefined;
      if (!details) return;
      const ctxId =
        typeof details.executionContextId === "number" ? details.executionContextId : undefined;
      const frameCheck = this.resolveAndCheckFrame(tabId, event.source.sessionId, ctxId);
      if (!frameCheck.allowed) return;

      const baseText = typeof details.text === "string" ? details.text : "Uncaught exception";
      const exDesc =
        details.exception && typeof details.exception === "object"
          ? formatRemoteObject(details.exception)
          : "";
      const text = exDesc && !baseText.includes(exDesc) ? `${baseText}: ${exDesc}` : baseText;
      const url = typeof details.url === "string" && details.url.length > 0 ? details.url : null;
      const lineNumber =
        typeof details.lineNumber === "number" && Number.isInteger(details.lineNumber)
          ? details.lineNumber
          : null;
      const origin = frameCheck.origin !== "opaque" ? frameCheck.origin : url ?? "opaque";

      this.appendEntry(
        tabId,
        expectedRevision,
        "error",
        origin,
        text,
        url,
        lineNumber,
        normalizeTimestampMs(details.timestamp, nowMs),
      );
      return;
    }

    if (event.method === "Log.entryAdded") {
      const entry =
        params.entry && typeof params.entry === "object"
          ? (params.entry as Record<string, unknown>)
          : undefined;
      if (!entry) return;
      const frameCheck = this.resolveAndCheckFrame(tabId, event.source.sessionId, undefined);
      if (!frameCheck.allowed) return;

      const text = typeof entry.text === "string" ? entry.text : "";
      const url = typeof entry.url === "string" && entry.url.length > 0 ? entry.url : null;
      const lineNumber =
        typeof entry.lineNumber === "number" && Number.isInteger(entry.lineNumber)
          ? entry.lineNumber
          : null;
      const origin = frameCheck.origin !== "opaque" ? frameCheck.origin : url ?? "opaque";

      this.appendEntry(
        tabId,
        expectedRevision,
        mapLogLevel(entry.level),
        origin,
        text,
        url,
        lineNumber,
        normalizeTimestampMs(entry.timestamp, nowMs),
      );
    }
  }

  public async read(
    params: ConsoleInput,
    _lease: LeaseRecord,
    _requester: RequesterContext,
  ): Promise<ConsoleOutput> {
    await this.ensureInit();
    const tabId = params.tabId;
    const readRev = this.getCaptureRevision(tabId);
    const tab = this.getOrCreateTab(tabId);

    if (params.level !== undefined && params.level !== null && !VALID_LEVELS.has(params.level)) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          `Invalid console level "${String(params.level)}".`,
          "not_started",
          false,
        ),
      );
    }

    let sinceSeqBig: bigint | null = null;
    if (params.sinceSeq !== undefined && params.sinceSeq !== null) {
      if (typeof params.sinceSeq !== "string" || !U64_DECIMAL_PATTERN.test(params.sinceSeq)) {
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            "sinceSeq must be a canonical decimal u64 string.",
            "not_started",
            false,
          ),
        );
      }
      sinceSeqBig = BigInt(params.sinceSeq);
      if (sinceSeqBig > U64_MAX) {
        throw new PolicyError(
          makeProtocolError("INVALID_PARAMS", "sinceSeq exceeds u64::MAX.", "not_started", false),
        );
      }
    }

    const limit =
      params.limit !== undefined && params.limit !== null ? Math.floor(params.limit) : this.maxEntriesPerTab;
    if (!Number.isInteger(limit) || limit < 1) {
      throw new PolicyError(
        makeProtocolError("INVALID_PARAMS", "limit must be a positive integer.", "not_started", false),
      );
    }

    const snapshot = tab.entries.slice();
    const wasEvicted = tab.evicted;

    const allocatedHighWater =
      this.nextSeqCursor > 1n ? (this.nextSeqCursor - 1n).toString(10) : "0";

    if (this.getCaptureRevision(tabId) !== readRev) {
      return {
        tabId,
        entries: [],
        nextSeq: allocatedHighWater,
        truncated: true,
      };
    }

    const filtered: ConsoleEntry[] = [];
    let gapBeforeFirst = false;
    if (wasEvicted && sinceSeqBig !== null && snapshot.length > 0) {
      const firstSeq = BigInt(snapshot[0]!.seq);
      if (firstSeq > sinceSeqBig + 1n) {
        gapBeforeFirst = true;
      }
    } else if (wasEvicted && sinceSeqBig === null) {
      gapBeforeFirst = true;
    }

    for (const entry of snapshot) {
      const entrySeq = BigInt(entry.seq);
      if (sinceSeqBig !== null && entrySeq <= sinceSeqBig) {
        continue;
      }
      if (params.level && entry.level !== params.level) {
        continue;
      }
      filtered.push({
        ...entry,
        text: this.redactor.redactUntrusted(entry.text),
        ...(entry.url !== undefined && entry.url !== null
          ? { url: this.redactor.redactUrl(entry.url) }
          : {}),
      });
    }

    const truncatedByLimit = filtered.length > limit;
    const entries = truncatedByLimit ? filtered.slice(0, limit) : filtered;
    const lastEntry = entries[entries.length - 1];
    const nextSeq =
      truncatedByLimit && lastEntry
        ? lastEntry.seq
        : allocatedHighWater;

    if (params.clear === true) {
      await this.clear(tabId);
    }

    return {
      tabId,
      entries,
      nextSeq,
      truncated: gapBeforeFirst || truncatedByLimit,
    };
  }

  public async clear(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.entries = [];
      tab.evicted = false;
    }
    this.invalidateCapture(tabId);
  }
}

export function createConsoleBuffer(deps: ConsoleBufferDeps): ConsoleBuffer {
  return new ConsoleBuffer(deps);
}
