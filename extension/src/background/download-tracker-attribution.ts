import type { DownloadAttributionConfidence } from "../shared/generated/protocol.js";
import type { RedactorPort, TelemetryCdpEvent, WaitForDownloadInput } from "./m4-ports.js";
import {
  type DownloadHint,
  type InternalDownloadRecord,
  computeInitialBytesReceived,
  computeInitialTotalBytes,
  mapDownloadState,
  normalizeOrigin,
  normalizeUrlForMatch,
  parseEndTimeMs,
  parseStartTimeMs,
  stripDirectoryPrefix,
} from "./download-tracker-helpers.js";

export interface AttributionResult {
  tabId: number | null;
  confidence: DownloadAttributionConfidence;
}

export interface ComputeAttributionParams {
  recordsById: ReadonlyMap<string, InternalDownloadRecord>;
  normUrl: string;
  normOrigUrl: string;
  referrer: string;
  hintTabs: ReadonlySet<number>;
  nowMs: number;
  hintWindowMs: number;
  selfId: string;
}

export interface BuildDownloadRecordParams {
  item: chrome.downloads.DownloadItem;
  nowWall: number;
  nowPerf: number;
  hints: DownloadHint[];
  recordsById: ReadonlyMap<string, InternalDownloadRecord>;
  hintWindowMs: number;
}

export function pruneDownloadHints(
  hints: DownloadHint[],
  nowMs: number,
  hintWindowMs: number,
): void {
  const cutoff = nowMs - hintWindowMs;
  while (hints.length > 0 && hints[0]!.createdAtMs < cutoff) {
    hints.shift();
  }
}

function hasCompetingNoReferrerDownload(
  recordsById: ReadonlyMap<string, InternalDownloadRecord>,
  normUrl: string,
  normOrigUrl: string,
  cutoff: number,
  selfId: string,
): boolean {
  for (const other of recordsById.values()) {
    if (other.id === selfId || other.startedAtMs < cutoff) continue;
    const otherNorm = normalizeUrlForMatch(other.rawUrl);
    if (other.referrer === "" && (otherNorm === normUrl || otherNorm === normOrigUrl)) {
      return true;
    }
  }
  return false;
}

export function computeDownloadAttribution(params: ComputeAttributionParams): AttributionResult {
  const cutoff = params.nowMs - params.hintWindowMs;
  const hasCompetingNoReferrer =
    params.referrer === "" &&
    hasCompetingNoReferrerDownload(
      params.recordsById,
      params.normUrl,
      params.normOrigUrl,
      cutoff,
      params.selfId,
    );

  if (params.hintTabs.size > 1 || hasCompetingNoReferrer) {
    return { tabId: null, confidence: "ambiguous" };
  }
  if (params.hintTabs.size === 1) {
    const tabId = params.hintTabs.values().next().value!;
    // Per Spike C: cap heuristic attribution at "high" (never claim "exact").
    return { tabId, confidence: "high" };
  }
  return { tabId: null, confidence: "profile_wide" };
}

export function downgradeCompetingNoReferrerDownloads(
  recordsById: ReadonlyMap<string, InternalDownloadRecord>,
  normUrl: string,
  nowMs: number,
  hintWindowMs: number,
  selfId: string,
): void {
  const cutoff = nowMs - hintWindowMs;
  for (const other of recordsById.values()) {
    if (other.id === selfId || other.startedAtMs < cutoff) continue;
    if (other.referrer === "" && normalizeUrlForMatch(other.rawUrl) === normUrl) {
      other.tabId = null;
      other.attributionConfidence = "ambiguous";
    }
  }
}

export function downgradeCompetingHintsForUrl(
  recordsById: ReadonlyMap<string, InternalDownloadRecord>,
  normUrl: string,
  newTabId: number,
  nowMs: number,
  hintWindowMs: number,
): void {
  const cutoff = nowMs - hintWindowMs;
  for (const rec of recordsById.values()) {
    if (rec.startedAtMs < cutoff) continue;
    if (normalizeUrlForMatch(rec.rawUrl) !== normUrl) continue;
    if (rec.tabId !== null && rec.tabId !== newTabId) {
      rec.tabId = null;
      rec.attributionConfidence = "ambiguous";
    }
  }
}

export function buildRecordFromDownloadItem(
  params: BuildDownloadRecordParams,
): { record: InternalDownloadRecord; normUrl: string; referrer: string } {
  const { item, nowWall, nowPerf, hints, recordsById, hintWindowMs } = params;
  const id = String(item.id);
  const rawUrl = item.finalUrl || item.url || "";
  const normUrl = normalizeUrlForMatch(rawUrl);
  const rawOrigUrl = item.url || rawUrl;
  const normOrigUrl = normalizeUrlForMatch(rawOrigUrl);
  const referrer = typeof item.referrer === "string" ? item.referrer.trim() : "";

  pruneDownloadHints(hints, nowWall, hintWindowMs);

  const matchingHints = hints.filter(
    (h) => h.normalizedUrl === normUrl || h.normalizedUrl === normOrigUrl,
  );
  const hintTabs = new Set<number>(matchingHints.map((h) => h.tabId));

  const onCreatedBase = stripDirectoryPrefix(item.filename || "");
  const suggestedFromHint =
    matchingHints.find((h) => h.suggestedFilename.length > 0)?.suggestedFilename ?? "";
  const rawBasename = onCreatedBase || suggestedFromHint || "download";

  const attribution = computeDownloadAttribution({
    recordsById,
    normUrl,
    normOrigUrl,
    referrer,
    hintTabs,
    nowMs: nowWall,
    hintWindowMs,
    selfId: id,
  });

  const state = mapDownloadState(item.state);
  const totalBytes = computeInitialTotalBytes(item);
  const bytesReceived = computeInitialBytesReceived(item, state, totalBytes);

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

  return { record, normUrl, referrer };
}

export function recordDownloadWillBeginHint(
  hints: DownloadHint[],
  recordsById: ReadonlyMap<string, InternalDownloadRecord>,
  event: TelemetryCdpEvent,
  nowMs: number,
  hintWindowMs: number,
): boolean {
  if (event.method !== "Page.downloadWillBegin") return false;
  const tabId = event.source.tabId;
  if (typeof tabId !== "number") return false;
  const params =
    event.params && typeof event.params === "object"
      ? (event.params as Record<string, unknown>)
      : undefined;
  if (!params) return false;

  const url = typeof params.url === "string" ? params.url : "";
  if (!url) return false;
  const suggestedFilename =
    typeof params.suggestedFilename === "string"
      ? stripDirectoryPrefix(params.suggestedFilename)
      : "";
  pruneDownloadHints(hints, nowMs, hintWindowMs);

  const normalizedUrl = normalizeUrlForMatch(url);
  hints.push({
    tabId,
    url,
    normalizedUrl,
    suggestedFilename,
    createdAtMs: nowMs,
  });

  // If a download already landed for this URL from a different tab within the
  // hint window, downgrade it to "ambiguous".
  downgradeCompetingHintsForUrl(recordsById, normalizedUrl, tabId, nowMs, hintWindowMs);
  return true;
}

export function removeHintsForTab(hints: DownloadHint[], tabId: number): void {
  for (let i = hints.length - 1; i >= 0; i--) {
    if (hints[i]!.tabId === tabId) {
      hints.splice(i, 1);
    }
  }
}

export function findMatchingDownloadCandidate(
  recordOrder: readonly string[],
  recordsById: ReadonlyMap<string, InternalDownloadRecord>,
  input: WaitForDownloadInput,
  redactor: RedactorPort,
): InternalDownloadRecord | null {
  const needle =
    input.filenameContains && input.filenameContains.length > 0
      ? input.filenameContains.toLowerCase()
      : null;

  for (let i = recordOrder.length - 1; i >= 0; i--) {
    const rec = recordsById.get(recordOrder[i]!);
    if (!rec) continue;
    if (rec.tabId !== input.tabId || rec.attributionConfidence !== "high") {
      continue;
    }
    if (rec.state !== input.state) {
      continue;
    }
    if (needle !== null) {
      const redactedBase = redactor.redactText(stripDirectoryPrefix(rec.rawBasename));
      if (!redactedBase.toLowerCase().includes(needle)) {
        continue;
      }
    }
    return rec;
  }
  return null;
}
