import type {
  DownloadAttributionConfidence,
  DownloadEntry,
  DownloadState,
  DownloadsInput,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import type { RedactorPort } from "./m4-ports.js";

export const DEFAULT_HINT_WINDOW_MS = 15_000;
export const DEFAULT_AMBIGUITY_SETTLE_MS = 50;
export const MAX_FILENAME_BYTES = 1024;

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

export interface DownloadHint {
  readonly tabId: number;
  readonly url: string;
  readonly normalizedUrl: string;
  readonly suggestedFilename: string;
  readonly createdAtMs: number;
}

export interface InternalDownloadRecord {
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

export function stripDirectoryPrefix(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  const slashIdx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (slashIdx >= 0) {
    return trimmed.slice(slashIdx + 1);
  }
  return trimmed;
}

export function normalizeUrlForMatch(rawUrl: string): string {
  const hashIdx = rawUrl.indexOf("#");
  return hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
}

export function normalizeOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "opaque";
  } catch {
    return "opaque";
  }
}

export function mapDownloadState(raw: string | undefined): DownloadState {
  if (raw === "complete") return "complete";
  if (raw === "interrupted") return "interrupted";
  return "in_progress";
}

export function parseStartTimeMs(raw: string | undefined, fallbackMs: number): number {
  if (!raw) return Math.max(0, Math.round(fallbackMs));
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0
    ? Math.round(parsed)
    : Math.max(0, Math.round(fallbackMs));
}

export function parseEndTimeMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : null;
}

export function safeNonNegativeInt(raw: number | undefined, fallback = 0): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return fallback;
  return Math.floor(raw);
}

export function isFiniteNonNegativeNumber(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0;
}

export function computeInitialTotalBytes(item: chrome.downloads.DownloadItem): number | null {
  if (isFiniteNonNegativeNumber(item.totalBytes)) {
    return Math.floor(item.totalBytes);
  }
  if (isFiniteNonNegativeNumber(item.fileSize)) {
    return Math.floor(item.fileSize);
  }
  return null;
}

export function computeInitialBytesReceived(
  item: chrome.downloads.DownloadItem,
  state: DownloadState,
  totalBytes: number | null,
): number {
  let bytesReceived = safeNonNegativeInt(item.bytesReceived, 0);
  if (state === "complete") {
    if (typeof item.fileSize === "number" && Number.isFinite(item.fileSize) && item.fileSize > 0) {
      bytesReceived = Math.max(bytesReceived, Math.floor(item.fileSize));
    } else if (totalBytes !== null && totalBytes > 0) {
      bytesReceived = Math.max(bytesReceived, totalBytes);
    }
  }
  return bytesReceived;
}

function applyByteSizeDelta(
  rec: InternalDownloadRecord,
  delta: chrome.downloads.DownloadDelta,
  nextState: DownloadState,
): number | null {
  if (isFiniteNonNegativeNumber(delta.totalBytes?.current)) {
    rec.totalBytes = Math.floor(delta.totalBytes.current);
  }
  let authoritativeFileSize: number | null = null;
  if (isFiniteNonNegativeNumber(delta.fileSize?.current)) {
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
  return authoritativeFileSize;
}

export function applyDownloadDelta(
  rec: InternalDownloadRecord,
  delta: chrome.downloads.DownloadDelta,
): void {
  if (delta.filename?.current) {
    const base = stripDirectoryPrefix(delta.filename.current);
    if (base) {
      rec.rawBasename = base;
    }
  }
  const nextState = delta.state?.current ? mapDownloadState(delta.state.current) : rec.state;
  const authoritativeFileSize = applyByteSizeDelta(rec, delta, nextState);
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
}

export function matchesDownloadListFilter(
  rec: InternalDownloadRecord,
  params: DownloadsInput,
): boolean {
  if (params.sinceMs !== undefined && params.sinceMs !== null && rec.startedAtMs < params.sinceMs) {
    return false;
  }
  if (params.state !== undefined && params.state !== null && rec.state !== params.state) {
    return false;
  }
  if (params.tabId !== undefined && params.tabId !== null) {
    // Return entries attributed to the queried tab plus ambiguous/profile_wide
    // downloads (never leak another tab's high-confidence download).
    if (rec.tabId !== params.tabId && rec.tabId !== null) {
      return false;
    }
  }
  return true;
}

export function wrapDownloadFilename(
  redactor: RedactorPort,
  rec: InternalDownloadRecord,
): UntrustedPageContent {
  const base = stripDirectoryPrefix(rec.rawBasename) || "download";
  const redacted = redactor.redactText(base);
  const wrapped = formatStrictUntrustedContent(rec.origin, redacted, {
    maxBytes: MAX_FILENAME_BYTES,
  });
  return redactor.redactUntrusted(wrapped);
}

export function toDownloadWireEntry(
  redactor: RedactorPort,
  rec: InternalDownloadRecord,
): DownloadEntry {
  return {
    id: rec.id,
    url: redactor.redactUrl(rec.rawUrl),
    filename: wrapDownloadFilename(redactor, rec),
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
