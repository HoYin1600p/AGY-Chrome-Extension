import type {
  DownloadEntry,
  DownloadsInput,
  DownloadsOutput,
  WaitOutput,
} from "../shared/generated/protocol.js";
import { DOWNLOAD_BUFFER_MAX_ENTRIES } from "./m4-constants.js";
import type {
  DownloadTrackerPort,
  RedactorPort,
  TelemetryCdpEvent,
  WaitForDownloadInput,
} from "./m4-ports.js";
import type { RequesterContext } from "./m3-ports.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";
import {
  buildRecordFromDownloadItem,
  downgradeCompetingNoReferrerDownloads,
  findMatchingDownloadCandidate,
  recordDownloadWillBeginHint,
  removeHintsForTab,
} from "./download-tracker-attribution.js";
import {
  DEFAULT_AMBIGUITY_SETTLE_MS,
  DEFAULT_HINT_WINDOW_MS,
  type DownloadEventApiLike,
  type DownloadHint,
  type DownloadTrackerDeps,
  type DownloadsApiLike,
  type InternalDownloadRecord,
  applyDownloadDelta,
  matchesDownloadListFilter,
  toDownloadWireEntry,
  wrapDownloadFilename,
} from "./download-tracker-helpers.js";

export type { DownloadEventApiLike, DownloadTrackerDeps, DownloadsApiLike };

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
    const nowWall = this.now();
    const { record, normUrl, referrer } = buildRecordFromDownloadItem({
      item,
      nowWall,
      nowPerf: this.perfNow(),
      hints: this.hints,
      recordsById: this.recordsById,
      hintWindowMs: this.hintWindowMs,
    });

    if (!this.recordsById.has(record.id)) {
      this.recordOrder.push(record.id);
    }
    this.recordsById.set(record.id, record);

    while (this.recordOrder.length > this.maxEntries) {
      const oldestId = this.recordOrder.shift();
      if (oldestId !== undefined) {
        this.recordsById.delete(oldestId);
      }
    }

    // If this download collides (identical URL, no referrer) with another recent
    // download, retroactively downgrade competing records to "ambiguous".
    if (referrer === "") {
      downgradeCompetingNoReferrerDownloads(
        this.recordsById,
        normUrl,
        nowWall,
        this.hintWindowMs,
        record.id,
      );
    }

    this.notifyListeners();
  };

  public readonly handleDownloadChanged = (delta: chrome.downloads.DownloadDelta): void => {
    const rec = this.recordsById.get(String(delta.id));
    if (!rec) return;
    applyDownloadDelta(rec, delta);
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

  public onCdpEvent(event: TelemetryCdpEvent): void {
    const recorded = recordDownloadWillBeginHint(
      this.hints,
      this.recordsById,
      event,
      this.now(),
      this.hintWindowMs,
    );
    if (recorded) {
      this.notifyListeners();
    }
  }

  public onTabClosed(tabId: number): void {
    removeHintsForTab(this.hints, tabId);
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
      const rec = this.recordsById.get(this.recordOrder[i]!);
      if (!rec || !matchesDownloadListFilter(rec, params)) continue;
      results.push(toDownloadWireEntry(this.redactor, rec));
    }

    return { downloads: results };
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
          matchedValue: matched ? wrapDownloadFilename(this.redactor, matched) : null,
          delta: null,
        });
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new PolicyError(
            makeProtocolError(
              "CANCELLED",
              "Download wait cancelled by caller.",
              "not_started",
              false,
            ),
          ),
        );
      };

      const evaluate = (): void => {
        if (settled) return;
        const candidate = findMatchingDownloadCandidate(
          this.recordOrder,
          this.recordsById,
          input,
          this.redactor,
        );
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
          const recheck = findMatchingDownloadCandidate(
            this.recordOrder,
            this.recordsById,
            input,
            this.redactor,
          );
          if (
            recheck &&
            recheck.tabId === input.tabId &&
            recheck.attributionConfidence === "high"
          ) {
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
