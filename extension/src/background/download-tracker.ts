import type {
  DownloadAttributionConfidence,
  DownloadEntry,
  DownloadState,
  DownloadsInput,
  DownloadsOutput,
  UntrustedPageContent,
  WaitOutput,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import { DOWNLOAD_BUFFER_MAX_ENTRIES } from "./m4-constants.js";
import type {
  DownloadTrackerPort,
  RedactorPort,
  TelemetryCdpEvent,
  WaitForDownloadInput,
} from "./m4-ports.js";
import type { RequesterContext } from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

const DEFAULT_HINT_WINDOW_MS = 15_000;
const DEFAULT_AMBIGUITY_SETTLE_MS = 50;
const MAX_FILENAME_BYTES = 1024;

export interface DownloadEventApiLike<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
  removeListener(callback: T): void;
}

export interface DownloadsApiLike {
  readonly onCreated?: DownloadEventApiLike<(item: chrome.downloads.DownloadItem) => void>;
  readonly onChanged?: DownloadEventApiLike<(delta: chrome.downloads.DownloadDelta) => void>;
}

export interface DownloadTrackerDeps {
  readonly redactor: RedactorPort;
  readonly downloadsApi?: DownloadsApiLike;
  readonly autoRegisterListeners?: boolean;
  readonly maxEntries?: number;
  readonly hintWindowMs?: number;
  readonly ambiguitySettleMs?: number;
  readonly now?: () => number;
  readonly perfNow?: () => number;
}

interface DownloadHint {
  readonly tabId: number;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly suggestedFilename: string;
  readonly createdAtMs: number;
}

interface InternalDownloadRecord {
  readonly id: string;
  readonly rawUrl: string;
  readonly referrer: string;
  rawBasename: string;
  state: DownloadState;
  bytesReceived: number;
  totalBytes: number | null;
  mimeType: string | null;
  danger: string | null;
  startedAtMs: number;
  endedAtMs: number | null;
  tabId: number | null;
  attributionConfidence: DownloadAttributionConfidence;
  createdAtPerfMs: number;
  origin: string;
}

function stripDirectoryPrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slashIdx >= 0) {
    return trimmed.slice(slashIdx + 1);
  }
  return trimmed;
}

function normalizeUrlForMatch(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf("#");
  return hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
}

function normalizeOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "opaque";
  } catch {
    return "opaque";
  }
}

function mapDownloadState(raw: string | undefined): DownloadState {
  if (raw === "complete") return "complete";
  if (raw === "interrupted") return "interrupted";
  return "in_progress";
}

function parseStartTimeMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return Math.max(0, Math.round(fallbackMs));
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.round(parsed)
    : Math.max(0, Math.round(fallbackMs));
}

function parseEndTimeMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

function safeNonNegativeInt(raw: number | undefined, fallback = 0): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.floor(raw);
}

/**
 * Heuristic download attribution tracker.
 *
 * Per Spike C (`Page.downloadWillBegin.guid` and `chrome.downloads.onCreated.id`
 * share zero common join key):
 * - Heuristic attribution is capped at `"high"` (never `"exact"` without a
 *   direct shared identifier).
 * - Simultaneous identical-URL/no-referrer downloads or multi-tab hint
 *   collisions are marked `"ambiguous"`.
 * - Unattributed downloads are marked `"profile_wide"`.
 * - Filenames are stripped to basename only (`suggestedFilename` fallback while
 *   `onCreated.filename === ""`) and wrapped via `RedactorPort`.
 */
export class DownloadTracker implements DownloadTrackerPort {
  private readonly redactor: RedactorPort;
  private readonly downloadsApi: DownloadsApiLike | undefined;
  private readonly maxEntries: number;
  private readonly hintWindowMs: number;
  private readonly ambiguitySettleMs: number;
  private readonly autoRegisterListeners: boolean;
  private readonly now: () => number;
  private readonly perfNow: () => number;

  private readonly recordsById = new Map<string, InternalDownloadRecord>();
  private readonly recordOrder: string[] = [];
  private readonly hints: DownloadHint[] = [];
  private readonly listeners = new Set<() => void>();
  private listenersRegistered = false;

  public readonly handleDownloadCreated = (item: chrome.downloads.DownloadItem): void => {
    const id = String(item.id);
    const nowWall = this.now();
    const nowPerf = this.perfNow();
    const rawUrl = item.finalUrl || item.url || "";
    const normUrl = normalizeUrlForMatch(rawUrl);
    const rawOrigUrl = item.url || rawUrl;
    const normOrigUrl = normalizeUrlForMatch(rawOrigUrl);
    const referrer = typeof item.referrer === "string" ? item.referrer.trim() : "";

    this.pruneHints(nowWall);

    const matchingHints = this.hints.filter(
      (h) => h.normalizedUrl === normUrl || h.normalizedUrl === normOrigUrl,
    );
    const hintTabs = new Set<number>(matchingHints.map((h) => h.tabId));

    const onCreatedBase = stripDirectoryPrefix(item.filename || "");
    const suggestedFromHint =
      matchingHints.find((h) => h.suggestedFilename.length > 0)?.suggestedFilename ?? "";
    const rawBasename = onCreatedBase || suggestedFromHint || "download";

    const attribution = this.computeAttribution(
      normUrl,
      normOrigUrl,
      referrer,
      hintTabs,
      nowWall,
      id,
    );

    const state = mapDownloadState(item.state);
    const totalBytes =
      typeof item.totalBytes === "number" && Number.isFinite(item.totalBytes) && item.totalBytes >= 0
        ? Math.floor(item.totalBytes)
        : typeof item.fileSize === "number" && Number.isFinite(item.fileSize) && item.fileSize >= 0
          ? Math.floor(item.fileSize)
          : null;
    let bytesReceived = safeNonNegativeInt(item.bytesReceived, 0);
    if (state === "complete") {
      if (typeof item.fileSize === "number" && Number.isFinite(item.fileSize) && item.fileSize > 0) {
        bytesReceived = Math.max(bytesReceived, Math.floor(item.fileSize));
      } else if (totalBytes !== null && totalBytes > 0) {
        bytesReceived = Math.max(bytesReceived, totalBytes);
      }
    }

    const record: InternalDownloadRecord = {
      id,
      rawUrl,
      referrer,
      rawBasename,
      state,
      bytesReceived,
      totalBytes,
      mimeType: typeof item.mime === "string" && item.mime.length > 0 ? item.mime : null,
      danger: typeof item.danger === "string" && item.danger.length > 0 ? item.danger : null,
      startedAtMs: parseStartTimeMs(item.startTime, nowWall),
      endedAtMs: parseEndTimeMs(item.endTime),
      tabId: attribution.tabId,
      attributionConfidence: attribution.confidence,
      createdAtPerfMs: nowPerf,
      origin: normalizeOrigin(rawUrl),
    };

    if (!this.recordsById.has(id)) {
      this.recordOrder.push(id);
    }
    this.recordsById.set(id, record);

    while (this.recordOrder.length > this.maxEntries) {
      const oldestId = this.recordOrder.shift();
      if (oldestId !== undefined) {
        this.recordsById.delete(oldestId);
      }
    }

    // If this download collides (identical URL, no referrer) with another recent
    // download, retroactively downgrade competing records to "ambiguous".
    if (referrer === "") {
      this.downgradeCompetingNoReferrerDownloads(normUrl, nowWall, id);
    }

    this.notifyListeners();
  };

  public readonly handleDownloadChanged = (delta: chrome.downloads.DownloadDelta): void => {
    const id = String(delta.id);
    const rec = this.recordsById.get(id);
    if (!rec) return;

    if (delta.filename?.current) {
      const base = stripDirectoryPrefix(delta.filename.current);
      if (base) {
        rec.rawBasename = base;
      }
    }
    const nextState = delta.state?.current ? mapDownloadState(delta.state.current) : rec.state;
    if (
      typeof delta.totalBytes?.current === "number" &&
      Number.isFinite(delta.totalBytes.current) &&
      delta.totalBytes.current >= 0
    ) {
      rec.totalBytes = Math.floor(delta.totalBytes.current);
    }
    let authoritativeFileSize: number | null = null;
    if (
      typeof delta.fileSize?.current === "number" &&
      Number.isFinite(delta.fileSize.current) &&
      delta.fileSize.current >= 0
    ) {
      const fileSize = Math.floor(delta.fileSize.current);
      authoritativeFileSize = fileSize;
      if (
        rec.totalBytes === null ||
        rec.totalBytes === 0 ||
        (nextState === "complete" && fileSize > 0)
      ) {
        rec.totalBytes = fileSize;
      }
      if (nextState === "complete") {
        rec.bytesReceived = Math.max(rec.bytesReceived, fileSize);
      } else if (fileSize > rec.bytesReceived && rec.totalBytes === fileSize) {
        rec.bytesReceived = fileSize;
      }
    }
    if (delta.state?.current) {
      rec.state = nextState;
    }
    if (
      rec.state === "complete" &&
      (authoritativeFileSize === null || authoritativeFileSize === 0)
    ) {
      rec.bytesReceived = Math.max(rec.bytesReceived, rec.totalBytes ?? 0);
    }
    if (delta.endTime?.current) {
      rec.endedAtMs = parseEndTimeMs(delta.endTime.current);
    }
    if (delta.danger?.current) {
      rec.danger = delta.danger.current;
    }
    if (delta.mime?.current) {
      rec.mimeType = delta.mime.current;
    }

    this.notifyListeners();
  };

  constructor(deps: DownloadTrackerDeps) {
    this.redactor = deps.redactor;
    this.downloadsApi = deps.downloadsApi ?? globalThis.chrome?.downloads;
    this.maxEntries = Math.max(1, deps.maxEntries ?? DOWNLOAD_BUFFER_MAX_ENTRIES);
    this.hintWindowMs = Math.max(1, deps.hintWindowMs ?? DEFAULT_HINT_WINDOW_MS);
    this.ambiguitySettleMs = Math.max(0, deps.ambiguitySettleMs ?? DEFAULT_AMBIGUITY_SETTLE_MS);
    this.autoRegisterListeners = deps.autoRegisterListeners !== false;
    this.now = deps.now ?? Date.now;
    this.perfNow =
      deps.perfNow ??
      (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    if (this.autoRegisterListeners) {
      this.registerListeners();
    }
  }

  public registerListeners(): void {
    if (this.listenersRegistered || !this.downloadsApi) return;
    this.downloadsApi.onCreated?.addListener(this.handleDownloadCreated);
    this.downloadsApi.onChanged?.addListener(this.handleDownloadChanged);
    this.listenersRegistered = true;
  }

  public dispose(): void {
    if (this.listenersRegistered && this.downloadsApi) {
      this.downloadsApi.onCreated?.removeListener(this.handleDownloadCreated);
      this.downloadsApi.onChanged?.removeListener(this.handleDownloadChanged);
      this.listenersRegistered = false;
    }
    this.listeners.clear();
  }

  public async ensureInit(): Promise<void> {
    if (this.autoRegisterListeners) {
      this.registerListeners();
    }
  }

  private notifyListeners(): void {
    for (const listener of Array.from(this.listeners)) {
      listener();
    }
  }

  private pruneHints(nowMs: number): void {
    const cutoff = nowMs - this.hintWindowMs;
    while (this.hints.length > 0 && this.hints[0]!.createdAtMs < cutoff) {
      this.hints.shift();
    }
  }

  private computeAttribution(
    normUrl: string,
    normOrigUrl: string,
    referrer: string,
    hintTabs: ReadonlySet<number>,
    nowMs: number,
    selfId: string,
  ): { tabId: number | null; confidence: DownloadAttributionConfidence } {
    // Check simultaneous identical-URL/no-referrer downloads.
    const cutoff = nowMs - this.hintWindowMs;
    let hasCompetingNoReferrer = false;
    if (referrer === "") {
      for (const other of this.recordsById.values()) {
        if (other.id === selfId) continue;
        if (other.startedAtMs < cutoff) continue;
        const otherNorm = normalizeUrlForMatch(other.rawUrl);
        if (other.referrer === "" && (otherNorm === normUrl || otherNorm === normOrigUrl)) {
          hasCompetingNoReferrer = true;
          break;
        }
      }
    }

    if (hintTabs.size > 1 || hasCompetingNoReferrer) {
      return { tabId: null, confidence: "ambiguous" };
    }
    if (hintTabs.size === 1) {
      const tabId = hintTabs.values().next().value!;
      // Per Spike C: cap heuristic attribution at "high" (never claim "exact").
      return { tabId, confidence: "high" };
    }
    return { tabId: null, confidence: "profile_wide" };
  }

  private downgradeCompetingNoReferrerDownloads(
    normUrl: string,
    nowMs: number,
    selfId: string,
  ): void {
    const cutoff = nowMs - this.hintWindowMs;
    for (const other of this.recordsById.values()) {
      if (other.id === selfId) continue;
      if (other.startedAtMs < cutoff) continue;
      if (other.referrer === "" && normalizeUrlForMatch(other.rawUrl) === normUrl) {
        other.tabId = null;
        other.attributionConfidence = "ambiguous";
      }
    }
  }

  private downgradeCompetingHintsForUrl(normUrl: string, newTabId: number, nowMs: number): void {
    const cutoff = nowMs - this.hintWindowMs;
    for (const rec of this.recordsById.values()) {
      if (rec.startedAtMs < cutoff) continue;
      if (normalizeUrlForMatch(rec.rawUrl) !== normUrl) continue;
      if (rec.tabId !== null && rec.tabId !== newTabId) {
        rec.tabId = null;
        rec.attributionConfidence = "ambiguous";
      }
    }
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    if (event.method !== "Page.downloadWillBegin") return;
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;
    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;
    if (!params) return;

    const url = typeof params.url === "string" ? params.url : "";
    if (!url) return;
    const suggestedFilename =
      typeof params.suggestedFilename === "string"
        ? stripDirectoryPrefix(params.suggestedFilename)
        : "";
    const nowMs = this.now();
    this.pruneHints(nowMs);

    const normalizedUrl = normalizeUrlForMatch(url);
    this.hints.push({
      tabId,
      url,
      normalizedUrl,
      suggestedFilename,
      createdAtMs: nowMs,
    });

    // If a download already landed for this URL from a different tab within the
    // hint window, downgrade it to "ambiguous".
    this.downgradeCompetingHintsForUrl(normalizedUrl, tabId, nowMs);
    this.notifyListeners();
  }

  public onTabClosed(tabId: number): void {
    for (let i = this.hints.length - 1; i >= 0; i--) {
      if (this.hints[i]!.tabId === tabId) {
        this.hints.splice(i, 1);
      }
    }
  }

  private wrapFilename(rec: InternalDownloadRecord): UntrustedPageContent {
    const base = stripDirectoryPrefix(rec.rawBasename) || "download";
    const redacted = this.redactor.redactText(base);
    const wrapped = formatStrictUntrustedContent(rec.origin, redacted, {
      maxBytes: MAX_FILENAME_BYTES,
    });
    return this.redactor.redactUntrusted(wrapped);
  }

  private toWireEntry(rec: InternalDownloadRecord): DownloadEntry {
    return {
      id: rec.id,
      url: this.redactor.redactUrl(rec.rawUrl),
      filename: this.wrapFilename(rec),
      state: rec.state,
      bytesReceived: rec.bytesReceived,
      totalBytes: rec.totalBytes,
      mimeType: rec.mimeType,
      danger: rec.danger,
      startedAtMs: rec.startedAtMs,
      endedAtMs: rec.endedAtMs,
      tabId: rec.tabId,
      attributionConfidence: rec.attributionConfidence,
    };
  }

  public async list(
    params: DownloadsInput,
    _requester: RequesterContext,
  ): Promise<DownloadsOutput> {
    const limit =
      params.limit !== undefined && params.limit !== null
        ? Math.max(1, Math.floor(params.limit))
        : this.maxEntries;

    const results: DownloadEntry[] = [];
    for (let i = this.recordOrder.length - 1; i >= 0 && results.length < limit; i--) {
      const id = this.recordOrder[i]!;
      const rec = this.recordsById.get(id);
      if (!rec) continue;
      if (params.sinceMs !== undefined && params.sinceMs !== null && rec.startedAtMs < params.sinceMs) {
        continue;
      }
      if (params.state !== undefined && params.state !== null && rec.state !== params.state) {
        continue;
      }
      if (params.tabId !== undefined && params.tabId !== null) {
        // Return entries attributed to the queried tab plus ambiguous/profile_wide
        // downloads (never leak another tab's high-confidence download).
        if (rec.tabId !== params.tabId && rec.tabId !== null) {
          continue;
        }
      }
      results.push(this.toWireEntry(rec));
    }

    return { downloads: results };
  }

  private findCandidateMatch(input: WaitForDownloadInput): InternalDownloadRecord | null {
    const needle =
      input.filenameContains && input.filenameContains.length > 0
        ? input.filenameContains.toLowerCase()
        : null;

    for (let i = this.recordOrder.length - 1; i >= 0; i--) {
      const rec = this.recordsById.get(this.recordOrder[i]!);
      if (!rec) continue;
      if (rec.tabId !== input.tabId || rec.attributionConfidence !== "high") {
        continue;
      }
      if (rec.state !== input.state) {
        continue;
      }
      if (needle !== null) {
        const redactedBase = this.redactor.redactText(stripDirectoryPrefix(rec.rawBasename));
        if (!redactedBase.toLowerCase().includes(needle)) {
          continue;
        }
      }
      return rec;
    }
    return null;
  }

  /**
   * Subscribe-before-check download wait with an ambiguity settle window so
   * simultaneous competing downloads cannot produce a premature positive match.
   */
  public async waitForDownload(input: WaitForDownloadInput): Promise<WaitOutput> {
    const startPerf = this.perfNow();
    const startWall = this.now();
    const remainingWallMs = Math.max(0, input.deadlineAtMs - startWall);
    const monoDeadline = startPerf + remainingWallMs;

    const elapsedMs = (): number => Math.max(0, Math.round(this.perfNow() - startPerf));

    return new Promise<WaitOutput>((resolve, reject) => {
      let settled = false;
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        this.listeners.delete(onUpdate);
        if (settleTimer !== null) {
          clearTimeout(settleTimer);
          settleTimer = null;
        }
        if (deadlineTimer !== null) {
          clearTimeout(deadlineTimer);
          deadlineTimer = null;
        }
        input.signal.removeEventListener("abort", onAbort);
      };

      const finish = (satisfied: boolean, matched: InternalDownloadRecord | null): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          tabId: input.tabId,
          satisfied,
          elapsedMs: elapsedMs(),
          matchedValue: matched ? this.wrapFilename(matched) : null,
          delta: null,
        });
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new PolicyError(
            makeProtocolError("CANCELLED", "Download wait cancelled by caller.", "not_started", false),
          ),
        );
      };

      const evaluate = (): void => {
        if (settled) return;
        const candidate = this.findCandidateMatch(input);
        if (!candidate) {
          if (settleTimer !== null) {
            clearTimeout(settleTimer);
            settleTimer = null;
          }
          return;
        }

        const ageMs = this.perfNow() - candidate.createdAtPerfMs;
        const waitSettleMs = Math.max(0, this.ambiguitySettleMs - ageMs);
        if (waitSettleMs <= 0) {
          // Verify attribution is still "high" and tab matches.
          if (candidate.tabId === input.tabId && candidate.attributionConfidence === "high") {
            finish(true, candidate);
          }
          return;
        }

        if (settleTimer !== null) {
          clearTimeout(settleTimer);
        }
        const boundedSettle = Math.min(waitSettleMs, Math.max(0, monoDeadline - this.perfNow()));
        settleTimer = setTimeout(() => {
          settleTimer = null;
          if (settled) return;
          const recheck = this.findCandidateMatch(input);
          if (recheck && recheck.tabId === input.tabId && recheck.attributionConfidence === "high") {
            finish(true, recheck);
          }
        }, boundedSettle);
      };

      const onUpdate = (): void => {
        evaluate();
      };

      // Subscribe BEFORE checking existing records.
      this.listeners.add(onUpdate);

      if (input.signal.aborted) {
        onAbort();
        return;
      }
      input.signal.addEventListener("abort", onAbort, { once: true });

      const msUntilDeadline = Math.max(0, monoDeadline - this.perfNow());
      deadlineTimer = setTimeout(() => {
        finish(false, null);
      }, msUntilDeadline);

      evaluate();
    });
  }
}

export function createDownloadTracker(deps: DownloadTrackerDeps): DownloadTracker {
  return new DownloadTracker(deps);
}
