import type {
  NetworkEntry,
  NetworkInput,
  NetworkOutput,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { CdpPort, StorageSessionLike } from "./debugger-transport.js";
import type { PhysicalAttachmentId, RequesterContext } from "./m3-ports.js";
import {
  NETWORK_BODY_MAX_BYTES,
  TELEMETRY_SEQ_BLOCK_SIZE,
} from "./m4-constants.js";
import type {
  CaptureRevision,
  NetworkBufferPort,
  RedactorPort,
  TelemetryCdpEvent,
} from "./m4-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { truncateUtf8ScalarSafe, utf8ByteLength } from "./provenance.js";

export const DEFAULT_NETWORK_RING_CAPACITY = 500;
export const DEFAULT_NETWORK_TAB_BODY_BUDGET_BYTES = 512 * 1024;
export const DEFAULT_NETWORK_SEQ_STORAGE_KEY = "agy_m4_network_seq_v1";
const MAX_ERROR_TEXT_BYTES = 4 * 1024;
const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const U64_MAX = 18446744073709551615n;

export interface NetworkBufferDeps {
  readonly redactor: RedactorPort;
  readonly cdp?: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration">;
  readonly storage?: StorageSessionLike;
  readonly storageKey?: string;
  readonly seqBlockSize?: number;
  readonly maxEntriesPerTab?: number;
  readonly maxBodyBytesPerEntry?: number;
  readonly maxTotalBodyBytesPerTab?: number;
  readonly sessionTracker?: CdpSessionTracker;
  readonly isFrameAndAncestorsAllowedById?: (tabId: number, frameId: string) => boolean;
  readonly getRootFrameId?: (tabId: number) => string | undefined;
  readonly isPaused?: () => boolean;
  readonly initialBodiesEnabled?: boolean;
  readonly now?: () => number;
}

interface InternalNetworkRecord {
  entry: NetworkEntry;
  frameId: string | null;
  sessionId: string | null;
  origin: string;
  bodyBytes: number;
  rawBody: string | null;
}

interface PendingRequestMeta {
  readonly requestId: string;
  readonly method: string;
  readonly url: string;
  readonly resourceType: string | null;
  readonly frameId: string | null;
  readonly sessionId: string | null;
  readonly timestampMs: number;
  readonly captureRevision: CaptureRevision;
  mimeType: string | null;
  status: number | null;
  encodedDataLength: number | null;
  record: InternalNetworkRecord | null;
}

interface TabNetworkState {
  entries: InternalNetworkRecord[];
  pending: Map<string, PendingRequestMeta>;
  evicted: boolean;
  totalBodyBytes: number;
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

function isTextOrJsonMime(mimeType: string | null | undefined): boolean {
  if (!mimeType) return false;
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return false;
  if (base.startsWith("text/")) return true;
  if (base === "application/json" || base.endsWith("+json")) return true;
  if (base === "application/xml" || base.endsWith("+xml")) return true;
  if (
    base === "application/javascript" ||
    base === "application/x-javascript" ||
    base === "application/ecmascript" ||
    base === "application/x-www-form-urlencoded" ||
    base === "image/svg+xml"
  ) {
    return true;
  }
  return false;
}

function decodeBase64Utf8(b64: string): string | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

function normalizeOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "opaque";
  } catch {
    return "opaque";
  }
}

/**
 * Per-tab network telemetry ring buffer (`500` entries/tab by default) with
 * persisted `seq` blocks of `100` in `chrome.storage.session`, `captureRevision`
 * fencing at ingestion / async `getResponseBody` completion / read,
 * text/JSON MIME-only body capture capped at `64 KiB`/entry and `512 KiB`/tab,
 * dual capture/disclosure gating, and unified redaction.
 */
export class NetworkBuffer implements NetworkBufferPort {
  private readonly redactor: RedactorPort;
  private readonly cdp: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration"> | undefined;
  private readonly storage: StorageSessionLike | undefined;
  private readonly storageKey: string;
  private readonly seqBlockSize: bigint;
  private readonly maxEntriesPerTab: number;
  private readonly maxBodyBytesPerEntry: number;
  private readonly maxTotalBodyBytesPerTab: number;
  private readonly sessionTracker: CdpSessionTracker | undefined;
  private readonly isFrameAndAncestorsAllowedById:
    | ((tabId: number, frameId: string) => boolean)
    | undefined;
  private readonly getRootFrameId: ((tabId: number) => string | undefined) | undefined;
  private readonly isPaused: (() => boolean) | undefined;
  private readonly now: () => number;

  private readonly tabs = new Map<number, TabNetworkState>();
  private bodiesEnabled: boolean;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private nextSeqCursor = 1n;
  private seqBlockEnd = 1n;
  private reserveChain: Promise<void> = Promise.resolve();
  private inFlightReserve: Promise<void> | null = null;
  private pendingCommits: Array<() => void> = [];
  private drainingCommits = false;
  private fallbackRevision: CaptureRevision = 1;

  constructor(deps: NetworkBufferDeps) {
    this.redactor = deps.redactor;
    this.cdp = deps.cdp;
    this.storage = deps.storage ?? globalThis.chrome?.storage?.session;
    this.storageKey = deps.storageKey ?? DEFAULT_NETWORK_SEQ_STORAGE_KEY;
    this.seqBlockSize = BigInt(Math.max(1, deps.seqBlockSize ?? TELEMETRY_SEQ_BLOCK_SIZE));
    this.maxEntriesPerTab = Math.max(1, deps.maxEntriesPerTab ?? DEFAULT_NETWORK_RING_CAPACITY);
    this.maxBodyBytesPerEntry = Math.max(1, deps.maxBodyBytesPerEntry ?? NETWORK_BODY_MAX_BYTES);
    this.maxTotalBodyBytesPerTab = Math.max(
      this.maxBodyBytesPerEntry,
      deps.maxTotalBodyBytesPerTab ?? DEFAULT_NETWORK_TAB_BODY_BUDGET_BYTES,
    );
    this.sessionTracker = deps.sessionTracker;
    this.isFrameAndAncestorsAllowedById = deps.isFrameAndAncestorsAllowedById;
    this.getRootFrameId = deps.getRootFrameId;
    this.isPaused = deps.isPaused;
    this.bodiesEnabled = deps.initialBodiesEnabled === true;
    this.now = deps.now ?? Date.now;
  }

  private getOrCreateTab(tabId: number): TabNetworkState {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        entries: [],
        pending: new Map(),
        evicted: false,
        totalBodyBytes: 0,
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
      const persistedEnd = parseU64(record.network, this.seqBlockEnd);
      const start = persistedEnd > this.nextSeqCursor ? persistedEnd : this.nextSeqCursor;
      const newEnd = start + this.seqBlockSize;
      record.network = newEnd.toString(10);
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
      tab.pending.clear();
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
      tab.pending.clear();
      tab.evicted = false;
      tab.totalBodyBytes = 0;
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

  public setBodiesEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.bodiesEnabled === next) {
      return;
    }
    this.bodiesEnabled = next;
    // Toggle invalidates captureRevision on all tabs so in-flight getResponseBody
    // callbacks cannot repopulate after toggle.
    this.invalidateCapture(undefined);
    if (!next) {
      for (const tab of this.tabs.values()) {
        for (const rec of tab.entries) {
          rec.rawBody = null;
          rec.bodyBytes = 0;
          rec.entry.responseBody = null;
        }
        tab.totalBodyBytes = 0;
      }
    }
  }

  public setHumanControlActive(tabId: number, active: boolean): void {
    const tab = this.getOrCreateTab(tabId);
    tab.humanControlActive = active;
    if (active) {
      tab.pending.clear();
    }
    if (this.sessionTracker) {
      tab.localCaptureRevision = this.sessionTracker.setHumanControlActive(tabId, active);
    } else {
      this.invalidateCapture(tabId);
    }
  }

  private isFrameAllowed(tabId: number, frameId: string | null, sessionId: string | null): boolean {
    if (!this.isFrameAndAncestorsAllowedById) return true;
    const effectiveFrameId = frameId ?? (!sessionId ? this.getRootFrameId?.(tabId) : undefined);
    if (!effectiveFrameId) {
      // Fail closed when policy callback is configured and frame cannot be verified.
      return false;
    }
    return this.isFrameAndAncestorsAllowedById(tabId, effectiveFrameId);
  }

  private pushRecord(
    tab: TabNetworkState,
    expectedRevision: CaptureRevision,
    record: InternalNetworkRecord,
  ): boolean {
    if (
      tab.humanControlActive ||
      this.isPaused?.() ||
      this.getCaptureRevision(this.findTabId(tab)) !== expectedRevision
    ) {
      return false;
    }
    tab.entries.push(record);
    if (tab.entries.length > this.maxEntriesPerTab) {
      const evicted = tab.entries.shift();
      tab.evicted = true;
      if (evicted && evicted.bodyBytes > 0) {
        tab.totalBodyBytes = Math.max(0, tab.totalBodyBytes - evicted.bodyBytes);
        evicted.rawBody = null;
        evicted.bodyBytes = 0;
      }
    }
    if (this.seqBlockEnd - this.nextSeqCursor <= 10n && !this.inFlightReserve) {
      void this.reserveNextBlock().catch(() => undefined);
    }
    return true;
  }

  private findTabId(target: TabNetworkState): number {
    for (const [id, state] of this.tabs.entries()) {
      if (state === target) return id;
    }
    return -1;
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
        // Ignore storage failure on background seq block reserve.
      } finally {
        this.drainingCommits = false;
        if (this.pendingCommits.length > 0) {
          this.drainPendingCommits();
        }
      }
    })();
  }

  private allocateAndCommitRecord(
    tabId: number,
    tab: TabNetworkState,
    expectedRevision: CaptureRevision,
    build: (seq: string) => InternalNetworkRecord,
    onCommitted?: (rec: InternalNetworkRecord) => void,
  ): void {
    const commit = (): void => {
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
      const rec = build(seq);
      if (this.pushRecord(tab, expectedRevision, rec)) {
        onCommitted?.(rec);
      }
    };

    if (this.nextSeqCursor < this.seqBlockEnd && this.pendingCommits.length === 0) {
      commit();
      return;
    }
    this.pendingCommits.push(commit);
    if (this.pendingCommits.length > this.maxEntriesPerTab) {
      this.pendingCommits.shift();
      tab.evicted = true;
    }
    this.drainPendingCommits();
  }

  private fetchResponseBody(
    tabId: number,
    tab: TabNetworkState,
    meta: PendingRequestMeta,
    expectedRevision: CaptureRevision,
  ): void {
    if (!this.bodiesEnabled || !this.cdp) return;
    if (!isTextOrJsonMime(meta.mimeType)) return;
    if (
      meta.encodedDataLength !== null &&
      meta.encodedDataLength > this.maxBodyBytesPerEntry * 4
    ) {
      return;
    }
    if (tab.humanControlActive || this.isPaused?.()) return;
    if (!this.isFrameAllowed(tabId, meta.frameId, meta.sessionId)) return;

    const target: chrome.debugger.DebuggerSession = meta.sessionId
      ? { tabId, sessionId: meta.sessionId }
      : { tabId };
    const attGen = this.cdp.getAttachmentGeneration(tabId);

    void this.cdp
      .sendCommand<{ body?: string; base64Encoded?: boolean }>(
        target,
        "Network.getResponseBody",
        { requestId: meta.requestId },
        attGen,
      )
      .then((res) => {
        // Strict captureRevision + policy fence after async CDP completion.
        if (
          !this.bodiesEnabled ||
          this.tabs.get(tabId) !== tab ||
          tab.humanControlActive ||
          this.isPaused?.() ||
          this.getCaptureRevision(tabId) !== expectedRevision ||
          !this.isFrameAllowed(tabId, meta.frameId, meta.sessionId)
        ) {
          return;
        }
        const record = meta.record;
        if (!record || !tab.entries.includes(record)) {
          return;
        }
        if (typeof res?.body !== "string") {
          return;
        }
        const preCapBytes = this.maxBodyBytesPerEntry * 2;
        const rawBody = res.base64Encoded
          ? (() => {
              const maxB64Len = Math.ceil(preCapBytes / 3) * 4;
              const bounded =
                res.body.length > maxB64Len
                  ? res.body.slice(0, maxB64Len - (maxB64Len % 4))
                  : res.body;
              return decodeBase64Utf8(bounded);
            })()
          : res.body;
        if (rawBody === null) {
          return;
        }
        const preCapped = truncateUtf8ScalarSafe(rawBody, preCapBytes).value;
        const redacted = this.redactor.redactText(preCapped);
        const capped = truncateUtf8ScalarSafe(redacted, this.maxBodyBytesPerEntry);
        const bodyBytes = utf8ByteLength(capped.value);
        if (tab.totalBodyBytes + bodyBytes > this.maxTotalBodyBytesPerTab) {
          return;
        }
        record.rawBody = capped.value;
        record.bodyBytes = bodyBytes;
        tab.totalBodyBytes += bodyBytes;
        const wrapped = formatStrictUntrustedContent(record.origin, capped.value);
        record.entry.responseBody = this.redactor.redactUntrusted(wrapped);
      })
      .catch(() => {
        // Ignore unavailable/evicted CDP response bodies cleanly.
      });
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    // Drop expendable telemetry during hydration.
    if (!this.initialized) {
      return;
    }
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;

    const method = event.method;
    if (
      method !== "Network.requestWillBeSent" &&
      method !== "Network.responseReceived" &&
      method !== "Network.loadingFinished" &&
      method !== "Network.loadingFailed"
    ) {
      return;
    }

    const tab = this.getOrCreateTab(tabId);
    if (tab.humanControlActive || this.isPaused?.()) {
      return;
    }

    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;
    if (!params) return;

    const requestId = typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) return;

    const sessionId = event.source.sessionId ?? null;
    const key = `${sessionId ?? "__root__"}:${requestId}`;

    if (method === "Network.requestWillBeSent") {
      const request =
        params.request && typeof params.request === "object"
          ? (params.request as Record<string, unknown>)
          : undefined;
      const url = typeof request?.url === "string" ? request.url : "";
      const methodName = typeof request?.method === "string" ? request.method : "GET";
      const frameId = typeof params.frameId === "string" ? params.frameId : null;
      const resourceType =
        typeof params.type === "string" ? params.type : null;

      if (!this.isFrameAllowed(tabId, frameId, sessionId)) {
        return;
      }

      const captureRevision = this.getCaptureRevision(tabId);
      const ts =
        typeof params.wallTime === "number" && Number.isFinite(params.wallTime)
          ? Math.round(params.wallTime * 1000)
          : Math.round(this.now());

      const meta: PendingRequestMeta = {
        requestId,
        method: methodName,
        url,
        resourceType,
        frameId,
        sessionId,
        timestampMs: Math.max(0, ts),
        captureRevision,
        mimeType: null,
        status: null,
        encodedDataLength: null,
        record: null,
      };
      tab.pending.set(key, meta);
      if (tab.pending.size > this.maxEntriesPerTab * 2) {
        const oldestKey = tab.pending.keys().next().value;
        if (oldestKey !== undefined) {
          tab.pending.delete(oldestKey);
        }
      }
      return;
    }

    const meta = tab.pending.get(key);
    if (!meta) return;
    if (this.getCaptureRevision(tabId) !== meta.captureRevision) {
      tab.pending.delete(key);
      return;
    }
    if (!this.isFrameAllowed(tabId, meta.frameId, meta.sessionId)) {
      tab.pending.delete(key);
      return;
    }

    if (method === "Network.responseReceived") {
      const response =
        params.response && typeof params.response === "object"
          ? (params.response as Record<string, unknown>)
          : undefined;
      if (!response) return;
      meta.status = typeof response.status === "number" ? response.status : null;
      meta.mimeType = typeof response.mimeType === "string" ? response.mimeType : null;

      if (!meta.record) {
        const origin = normalizeOrigin(meta.url);
        const redactedUrl = this.redactor.redactUrl(meta.url);
        this.allocateAndCommitRecord(
          tabId,
          tab,
          meta.captureRevision,
          (seq) => ({
            entry: {
              seq,
              requestId: meta.requestId,
              method: meta.method,
              url: redactedUrl,
              status: meta.status,
              mimeType: meta.mimeType,
              resourceType: meta.resourceType,
              errorText: null,
              responseBody: null,
              timestampMs: meta.timestampMs,
            },
            frameId: meta.frameId,
            sessionId: meta.sessionId,
            origin,
            bodyBytes: 0,
            rawBody: null,
          }),
          (rec) => {
            meta.record = rec;
          },
        );
      } else {
        meta.record.entry.status = meta.status;
        meta.record.entry.mimeType = meta.mimeType;
      }
      return;
    }

    if (method === "Network.loadingFinished") {
      if (
        typeof params.encodedDataLength === "number" &&
        Number.isFinite(params.encodedDataLength) &&
        params.encodedDataLength >= 0
      ) {
        meta.encodedDataLength = params.encodedDataLength;
      }
      if (meta.record) {
        this.fetchResponseBody(tabId, tab, meta, meta.captureRevision);
      }
      tab.pending.delete(key);
      return;
    }

    if (method === "Network.loadingFailed") {
      const rawErrorText = typeof params.errorText === "string" ? params.errorText : "Request failed";
      const preCappedError = truncateUtf8ScalarSafe(rawErrorText, MAX_ERROR_TEXT_BYTES * 2).value;
      const redactedError = this.redactor.redactErrorText(preCappedError);
      const origin = normalizeOrigin(meta.url);
      const wrappedError = formatStrictUntrustedContent(origin, redactedError, {
        maxBytes: MAX_ERROR_TEXT_BYTES,
      });
      const finalError = this.redactor.redactUntrusted(wrappedError);
      if (meta.record) {
        meta.record.entry.errorText = finalError;
      } else {
        const redactedUrl = this.redactor.redactUrl(meta.url);
        this.allocateAndCommitRecord(
          tabId,
          tab,
          meta.captureRevision,
          (seq) => ({
            entry: {
              seq,
              requestId: meta.requestId,
              method: meta.method,
              url: redactedUrl,
              status: meta.status,
              mimeType: meta.mimeType,
              resourceType: meta.resourceType,
              errorText: finalError,
              responseBody: null,
              timestampMs: meta.timestampMs,
            },
            frameId: meta.frameId,
            sessionId: meta.sessionId,
            origin,
            bodyBytes: 0,
            rawBody: null,
          }),
        );
      }
      tab.pending.delete(key);
    }
  }

  public async read(
    params: NetworkInput,
    _lease: LeaseRecord,
    _requester: RequesterContext,
  ): Promise<NetworkOutput> {
    await this.ensureInit();
    const tabId = params.tabId;
    const readRev = this.getCaptureRevision(tabId);
    const tab = this.getOrCreateTab(tabId);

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

    const discloseBodies = this.bodiesEnabled && params.includeBodies === true;
    const snapshot = tab.entries.slice();
    const wasEvicted = tab.evicted;

    const allocatedHighWater =
      this.nextSeqCursor > 1n ? (this.nextSeqCursor - 1n).toString(10) : "0";

    if (this.getCaptureRevision(tabId) !== readRev) {
      return {
        tabId,
        bodiesEnabled: this.bodiesEnabled,
        entries: [],
        nextSeq: allocatedHighWater,
        truncated: true,
      };
    }

    let gapBeforeFirst = false;
    if (wasEvicted && sinceSeqBig !== null && snapshot.length > 0) {
      const firstSeq = BigInt(snapshot[0]!.entry.seq);
      if (firstSeq > sinceSeqBig + 1n) {
        gapBeforeFirst = true;
      }
    } else if (wasEvicted && sinceSeqBig === null) {
      gapBeforeFirst = true;
    }

    const filtered: NetworkEntry[] = [];
    for (const rec of snapshot) {
      const e = rec.entry;
      const seqBig = BigInt(e.seq);
      if (sinceSeqBig !== null && seqBig <= sinceSeqBig) continue;
      if (params.statusMin !== undefined && params.statusMin !== null) {
        if (e.status === null || e.status === undefined || e.status < params.statusMin) continue;
      }
      if (params.statusMax !== undefined && params.statusMax !== null) {
        if (e.status === null || e.status === undefined || e.status > params.statusMax) continue;
      }
      const redactedCandidate: NetworkEntry = this.redactor.redactNetworkEntry({
        ...e,
        responseBody: discloseBodies ? e.responseBody ?? null : null,
      });
      if (!discloseBodies) {
        redactedCandidate.responseBody = null;
      }
      if (params.urlPattern && !redactedCandidate.url.includes(params.urlPattern)) {
        continue;
      }
      filtered.push(redactedCandidate);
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
      bodiesEnabled: this.bodiesEnabled,
      entries,
      nextSeq,
      truncated: gapBeforeFirst || truncatedByLimit,
    };
  }

  public async clear(tabId: number): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (tab) {
      tab.entries = [];
      tab.pending.clear();
      tab.evicted = false;
      tab.totalBodyBytes = 0;
    }
    this.invalidateCapture(tabId);
  }
}

export function createNetworkBuffer(deps: NetworkBufferDeps): NetworkBuffer {
  return new NetworkBuffer(deps);
}
