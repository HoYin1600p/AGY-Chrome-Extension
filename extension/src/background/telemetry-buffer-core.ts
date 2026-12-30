import type { UntrustedPageContent } from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { StorageSessionLike } from "./debugger-transport.js";
import type { PhysicalAttachmentId } from "./m3-ports.js";
import { TELEMETRY_SEQ_BLOCK_SIZE } from "./m4-constants.js";
import type { CaptureRevision, RedactorPort, TelemetryCdpEvent } from "./m4-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import { truncateUtf8ScalarSafe } from "./provenance.js";

const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;
const noop = () => undefined;

export interface TelemetryTabBase<TEntry> {
  entries: TEntry[];
  evicted: boolean;
  physicalAttachId: PhysicalAttachmentId | null;
  humanControlActive: boolean;
  localCaptureRevision: CaptureRevision;
}

export interface TelemetryBufferCoreDeps<TEntry, TTab extends TelemetryTabBase<TEntry>> {
  readonly storage?: StorageSessionLike;
  readonly storageKey: string;
  readonly storageField: string;
  readonly seqBlockSize?: number;
  readonly maxEntriesPerTab: number;
  readonly sessionTracker?: CdpSessionTracker;
  readonly isFrameAndAncestorsAllowedById?: (tabId: number, frameId: string) => boolean;
  readonly getRootFrameId?: (tabId: number) => string | undefined;
  readonly isPaused?: () => boolean;
  readonly now: () => number;
  readonly createTabState: (localCaptureRevision: CaptureRevision) => TTab;
  readonly onResetTab?: (tab: TTab) => void;
  readonly onDetachTab?: (tab: TTab) => void;
  readonly onEvictEntry?: (tab: TTab, evicted: TEntry) => void;
  readonly onHumanControlEnabled?: (tab: TTab) => void;
}

interface PendingCommit<TEntry, TTab> {
  tabId: number;
  tab: TTab;
  expectedRevision: CaptureRevision;
  build: (seq: string) => TEntry;
  onCommitted?: (entry: TEntry) => void;
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function parseU64(value: unknown, fallback: bigint): bigint {
  if (typeof value === "string" && U64_DECIMAL_PATTERN.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= U64_MAX) return parsed;
  }
  return fallback;
}

export function throwInvalidParam(message: string): never {
  throw new PolicyError(makeProtocolError("INVALID_PARAMS", message, "not_started", false));
}

export function parseReadParams(
  rawSinceSeq: string | null | undefined,
  rawLimit: number | null | undefined,
  defaultLimit: number,
): { sinceSeqBig: bigint | null; limit: number } {
  const sinceSeqBig = rawSinceSeq == null ? null : parseU64(rawSinceSeq, -1n);
  if (sinceSeqBig === -1n) {
    throwInvalidParam("sinceSeq must be a canonical decimal u64 string.");
  }
  const limit = rawLimit != null ? Math.floor(rawLimit) : defaultLimit;
  if (!Number.isInteger(limit) || limit < 1) throwInvalidParam("limit must be a positive integer.");
  return { sinceSeqBig, limit };
}

export function buildReadPage<T extends { seq: string }>(
  filtered: T[],
  limit: number,
  allocatedHighWater: string,
  wasEvicted: boolean,
  sinceSeqBig: bigint | null,
  firstSeq: string | undefined,
): { entries: T[]; nextSeq: string; truncated: boolean } {
  const gapBeforeFirst =
    wasEvicted &&
    (sinceSeqBig === null || (firstSeq !== undefined && BigInt(firstSeq) > sinceSeqBig + 1n));
  const truncatedByLimit = filtered.length > limit;
  const entries = filtered.slice(0, limit);
  return {
    entries,
    nextSeq: truncatedByLimit ? entries[entries.length - 1]!.seq : allocatedHighWater,
    truncated: gapBeforeFirst || truncatedByLimit,
  };
}

export function redactAndWrapContent(
  redactor: RedactorPort,
  origin: string,
  text: string,
  maxBytes: number,
  useErrorRedactor = false,
): UntrustedPageContent {
  const preCapped = truncateUtf8ScalarSafe(text, maxBytes * 2).value;
  const redacted = useErrorRedactor
    ? redactor.redactErrorText(preCapped)
    : redactor.redactText(preCapped);
  const wrapped = formatStrictUntrustedContent(origin, redacted, { maxBytes });
  return redactor.redactUntrusted(wrapped);
}

/**
 * Shared telemetry ring buffer infrastructure for console and network buffers:
 * persisted `seq` block reservation, capture-revision fencing, attach/detach
 * lifecycle, human-control suspension, ring eviction, and frame allowlisting.
 */
export class TelemetryBufferCore<TEntry, TTab extends TelemetryTabBase<TEntry>> {
  private readonly deps: TelemetryBufferCoreDeps<TEntry, TTab>;
  private readonly storage: StorageSessionLike | undefined;
  private readonly seqBlockSize: bigint;
  public readonly maxEntriesPerTab: number;
  public readonly sessionTracker: CdpSessionTracker | undefined;
  public readonly now: () => number;

  public readonly isPaused: (() => boolean) | undefined;

  public readonly tabs = new Map<number, TTab>();
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextSeqCursor = 1n;
  private seqBlockEnd = 1n;
  private reserveChain: Promise<void> = Promise.resolve();
  private inFlightReserve: Promise<void> | null = null;
  private pendingCommits: Array<PendingCommit<TEntry, TTab>> = [];
  private drainingCommits = false;
  private fallbackRevision: CaptureRevision = 1;

  constructor(deps: TelemetryBufferCoreDeps<TEntry, TTab>) {
    this.deps = deps;
    this.storage = deps.storage ?? globalThis.chrome?.storage?.session;
    this.seqBlockSize = BigInt(Math.max(1, deps.seqBlockSize ?? TELEMETRY_SEQ_BLOCK_SIZE));
    this.maxEntriesPerTab = Math.max(1, deps.maxEntriesPerTab);
    this.sessionTracker = deps.sessionTracker;
    this.now = deps.now;
    this.isPaused = deps.isPaused;
  }

  public getOrCreateTab(tabId: number): TTab {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = this.deps.createTabState(this.getCaptureRevision(tabId));
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  public getCaptureRevision(tabId: number): CaptureRevision {
    if (this.sessionTracker) return this.sessionTracker.getCaptureRevision(tabId);
    return this.tabs.get(tabId)?.localCaptureRevision ?? this.fallbackRevision;
  }

  public allocatedHighWater(): string {
    return this.nextSeqCursor > 1n ? (this.nextSeqCursor - 1n).toString(10) : "0";
  }

  public canAcceptEvent(
    event: TelemetryCdpEvent,
    methods: ReadonlySet<string>,
  ): { tabId: number; tab: TTab } | null {
    const tabId = event.source.tabId;
    if (!this.initialized || typeof tabId !== "number" || !methods.has(event.method)) return null;
    const tab = this.getOrCreateTab(tabId);
    return tab.humanControlActive || this.isPaused?.() ? null : { tabId, tab };
  }

  private async runReserveBlock(): Promise<void> {
    if (!this.storage) {
      const start = this.seqBlockEnd;
      if (this.nextSeqCursor < start) this.nextSeqCursor = start;
      this.seqBlockEnd = start + this.seqBlockSize;
      return;
    }
    const existingRaw = await this.storage.get(this.deps.storageKey);
    const record: Record<string, unknown> = { ...asRecord(existingRaw[this.deps.storageKey]) };
    const persistedEnd = parseU64(record[this.deps.storageField], this.seqBlockEnd);
    const start = persistedEnd > this.nextSeqCursor ? persistedEnd : this.nextSeqCursor;
    const newEnd = start + this.seqBlockSize;
    record[this.deps.storageField] = newEnd.toString(10);
    await this.storage.set({ [this.deps.storageKey]: record });
    this.nextSeqCursor = start;
    this.seqBlockEnd = newEnd;
  }

  private async reserveNextBlock(): Promise<void> {
    if (this.inFlightReserve) return this.inFlightReserve;
    const run = this.runReserveBlock.bind(this);
    const p = this.reserveChain.then(run, run);
    this.reserveChain = p.catch(noop);
    this.inFlightReserve = p;
    try {
      await p;
    } finally {
      this.inFlightReserve = null;
    }
  }

  public async ensureInit(): Promise<void> {
    if (this.initialized) return;
    const p = (this.initPromise ??= this.reserveNextBlock());
    try {
      await p;
      this.initialized = true;
    } finally {
      if (this.initPromise === p) this.initPromise = null;
    }
  }

  public onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    this.getOrCreateTab(tabId).physicalAttachId = physicalAttachId;
    this.sessionTracker?.onTabPrepared(tabId, physicalAttachId);
  }

  public onTabDetached(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.physicalAttachId = null;
      this.deps.onDetachTab?.(tab);
    }
    this.sessionTracker?.onTabDetached(tabId);
  }

  public onTabClosed(tabId: number): void {
    this.tabs.delete(tabId);
    this.sessionTracker?.onTabClosed(tabId);
  }

  public clearTab(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.entries = [];
      tab.evicted = false;
      this.deps.onResetTab?.(tab);
    }
    this.invalidateCapture(tabId);
  }

  public invalidateCapture(tabId?: number): CaptureRevision {
    const rev = this.sessionTracker
      ? this.sessionTracker.invalidateCapture(tabId)
      : ++this.fallbackRevision;
    const targets = tabId === undefined ? this.tabs.values() : [this.tabs.get(tabId)];
    for (const tab of targets) if (tab) tab.localCaptureRevision = rev;
    return rev;
  }

  public setHumanControlActive(tabId: number, active: boolean): void {
    const tab = this.getOrCreateTab(tabId);
    tab.humanControlActive = active;
    if (active) this.deps.onHumanControlEnabled?.(tab);
    if (this.sessionTracker) {
      tab.localCaptureRevision = this.sessionTracker.setHumanControlActive(tabId, active);
    } else {
      this.invalidateCapture(tabId);
    }
  }

  public isFrameAllowed(
    tabId: number,
    frameId: string | null | undefined,
    sessionId: string | null | undefined,
  ): boolean {
    if (!this.deps.isFrameAndAncestorsAllowedById) return true;
    const effectiveFrameId = frameId ?? (!sessionId ? this.deps.getRootFrameId?.(tabId) : undefined);
    // Fail closed when policy callback is configured and frame cannot be verified.
    return effectiveFrameId ? this.deps.isFrameAndAncestorsAllowedById(tabId, effectiveFrameId) : false;
  }

  private isRevisionLive(tabId: number, tab: TTab, expectedRevision: CaptureRevision): boolean {
    return (
      this.tabs.get(tabId) === tab &&
      !tab.humanControlActive &&
      !this.isPaused?.() &&
      this.getCaptureRevision(tabId) === expectedRevision
    );
  }

  private commitRecord(item: PendingCommit<TEntry, TTab>): void {
    if (!this.isRevisionLive(item.tabId, item.tab, item.expectedRevision)) return;
    if (this.nextSeqCursor >= this.seqBlockEnd || this.nextSeqCursor > U64_MAX) return;
    const seq = this.nextSeqCursor.toString(10);
    this.nextSeqCursor += 1n;
    const entry = item.build(seq);
    item.tab.entries.push(entry);
    if (item.tab.entries.length > this.maxEntriesPerTab) {
      item.tab.evicted = true;
      const evicted = item.tab.entries.shift()!;
      this.deps.onEvictEntry?.(item.tab, evicted);
    }
    if (this.seqBlockEnd - this.nextSeqCursor <= 10n) {
      void this.reserveNextBlock().catch(noop);
    }
    item.onCommitted?.(entry);
  }

  private async drainPendingCommits(): Promise<void> {
    if (this.drainingCommits) return;
    this.drainingCommits = true;
    try {
      while (this.pendingCommits.length > 0) {
        if (this.nextSeqCursor >= this.seqBlockEnd) await this.reserveNextBlock();
        this.commitRecord(this.pendingCommits.shift()!);
      }
    } catch {
      // Ignore storage failure during background sequence reservation.
    } finally {
      this.drainingCommits = false;
      if (this.pendingCommits.length > 0) void this.drainPendingCommits();
    }
  }

  public allocateAndCommit(
    tabId: number,
    tab: TTab,
    expectedRevision: CaptureRevision,
    build: (seq: string) => TEntry,
    onCommitted?: (entry: TEntry) => void,
  ): void {
    if (!this.isRevisionLive(tabId, tab, expectedRevision)) return;
    const item: PendingCommit<TEntry, TTab> = { tabId, tab, expectedRevision, build, onCommitted };
    if (this.nextSeqCursor < this.seqBlockEnd && this.pendingCommits.length === 0) {
      this.commitRecord(item);
      return;
    }
    this.pendingCommits.push(item);
    if (this.pendingCommits.length > this.maxEntriesPerTab) {
      this.pendingCommits.shift();
      tab.evicted = true;
    }
    void this.drainPendingCommits();
  }
}
