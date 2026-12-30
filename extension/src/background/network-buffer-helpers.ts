import type { NetworkEntry } from "../shared/generated/protocol.js";
import { formatStrictUntrustedContent } from "./action-delta.js";
import type { CdpPort } from "./debugger-transport.js";
import type { CaptureRevision, RedactorPort, TelemetryCdpEvent } from "./m4-ports.js";
import { truncateUtf8ScalarSafe, utf8ByteLength } from "./provenance.js";
import {
  type TelemetryBufferCore,
  type TelemetryTabBase,
  asRecord,
  redactAndWrapContent,
} from "./telemetry-buffer-core.js";

export const MAX_NETWORK_ERROR_TEXT_BYTES = 4 * 1024;

export interface InternalNetworkRecord {
  entry: NetworkEntry;
  frameId: string | null;
  sessionId: string | null;
  origin: string;
  bodyBytes: number;
  rawBody: string | null;
}

export interface PendingRequestMeta {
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

export interface TabNetworkState extends TelemetryTabBase<InternalNetworkRecord> {
  pending: Map<string, PendingRequestMeta>;
  totalBodyBytes: number;
}

export interface NetworkRuntimeContext {
  readonly core: TelemetryBufferCore<InternalNetworkRecord, TabNetworkState>;
  readonly redactor: RedactorPort;
  readonly cdp: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration"> | undefined;
  readonly maxBodyBytesPerEntry: number;
  readonly maxTotalBodyBytesPerTab: number;
  isBodiesEnabled: () => boolean;
}

export const NETWORK_CDP_METHODS = new Set([
  "Network.requestWillBeSent",
  "Network.responseReceived",
  "Network.loadingFinished",
  "Network.loadingFailed",
]);

const TEXT_APP_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/x-www-form-urlencoded",
  "image/svg+xml",
]);

export function isTextOrJsonMime(mimeType: string | null | undefined): boolean {
  const base = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return false;
  return (
    base.startsWith("text/") ||
    base.endsWith("+json") ||
    base.endsWith("+xml") ||
    TEXT_APP_MIMES.has(base)
  );
}

export function decodeBase64Utf8(b64: string): string | null {
  try {
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return null;
  }
}

export function normalizeOrigin(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "opaque";
  } catch {
    return "opaque";
  }
}

function buildNetworkRecord(
  redactor: RedactorPort,
  meta: PendingRequestMeta,
  seq: string,
  errorText: NetworkEntry["errorText"],
): InternalNetworkRecord {
  return {
    entry: {
      seq,
      requestId: meta.requestId,
      method: meta.method,
      url: redactor.redactUrl(meta.url),
      status: meta.status,
      mimeType: meta.mimeType,
      resourceType: meta.resourceType,
      errorText,
      responseBody: null,
      timestampMs: meta.timestampMs,
    },
    frameId: meta.frameId,
    sessionId: meta.sessionId,
    origin: normalizeOrigin(meta.url),
    bodyBytes: 0,
    rawBody: null,
  };
}

function decodeResponseBodyText(
  res: { body?: string; base64Encoded?: boolean } | undefined,
  preCapBytes: number,
): string | null {
  if (typeof res?.body !== "string") return null;
  if (!res.base64Encoded) return res.body;
  const maxB64Len = Math.ceil(preCapBytes / 3) * 4;
  const bounded =
    res.body.length > maxB64Len ? res.body.slice(0, maxB64Len - (maxB64Len % 4)) : res.body;
  return decodeBase64Utf8(bounded);
}

function canCommitResponseBody(
  ctx: NetworkRuntimeContext,
  tabId: number,
  tab: TabNetworkState,
  meta: PendingRequestMeta,
  expectedRevision: CaptureRevision,
): boolean {
  return (
    ctx.isBodiesEnabled() &&
    ctx.core.tabs.get(tabId) === tab &&
    !tab.humanControlActive &&
    !ctx.core.isPaused?.() &&
    ctx.core.getCaptureRevision(tabId) === expectedRevision &&
    ctx.core.isFrameAllowed(tabId, meta.frameId, meta.sessionId)
  );
}

export function fetchNetworkResponseBody(
  ctx: NetworkRuntimeContext,
  tabId: number,
  tab: TabNetworkState,
  meta: PendingRequestMeta,
  expectedRevision: CaptureRevision,
): void {
  if (!ctx.isBodiesEnabled() || !ctx.cdp || !isTextOrJsonMime(meta.mimeType)) return;
  if (meta.encodedDataLength !== null && meta.encodedDataLength > ctx.maxBodyBytesPerEntry * 4) {
    return;
  }
  if (tab.humanControlActive || ctx.core.isPaused?.()) return;
  if (!ctx.core.isFrameAllowed(tabId, meta.frameId, meta.sessionId)) return;

  const target: chrome.debugger.DebuggerSession = meta.sessionId
    ? { tabId, sessionId: meta.sessionId }
    : { tabId };
  const attGen = ctx.cdp.getAttachmentGeneration(tabId);

  void ctx.cdp
    .sendCommand<{ body?: string; base64Encoded?: boolean }>(
      target,
      "Network.getResponseBody",
      { requestId: meta.requestId },
      attGen,
    )
    .then((res) => {
      if (!canCommitResponseBody(ctx, tabId, tab, meta, expectedRevision)) return;
      const record = meta.record;
      if (!record || !tab.entries.includes(record)) return;
      const preCapBytes = ctx.maxBodyBytesPerEntry * 2;
      const rawBody = decodeResponseBodyText(res, preCapBytes);
      if (rawBody === null) return;
      const preCapped = truncateUtf8ScalarSafe(rawBody, preCapBytes).value;
      const redacted = ctx.redactor.redactText(preCapped);
      const capped = truncateUtf8ScalarSafe(redacted, ctx.maxBodyBytesPerEntry);
      const bodyBytes = utf8ByteLength(capped.value);
      if (tab.totalBodyBytes + bodyBytes > ctx.maxTotalBodyBytesPerTab) return;
      record.rawBody = capped.value;
      record.bodyBytes = bodyBytes;
      tab.totalBodyBytes += bodyBytes;
      const wrapped = formatStrictUntrustedContent(record.origin, capped.value);
      record.entry.responseBody = ctx.redactor.redactUntrusted(wrapped);
    })
    .catch(() => {
      // Ignore unavailable or evicted CDP response bodies.
    });
}

function handleRequestWillBeSent(
  ctx: NetworkRuntimeContext,
  tabId: number,
  tab: TabNetworkState,
  params: Record<string, unknown>,
  requestId: string,
  sessionId: string | null,
): void {
  const frameId = typeof params.frameId === "string" ? params.frameId : null;
  if (!ctx.core.isFrameAllowed(tabId, frameId, sessionId)) return;
  const request = asRecord(params.request);
  const ts =
    typeof params.wallTime === "number" && Number.isFinite(params.wallTime)
      ? Math.round(params.wallTime * 1000)
      : Math.round(ctx.core.now());
  const key = `${sessionId ?? "__root__"}:${requestId}`;
  tab.pending.set(key, {
    requestId,
    method: typeof request?.method === "string" ? request.method : "GET",
    url: typeof request?.url === "string" ? request.url : "",
    resourceType: typeof params.type === "string" ? params.type : null,
    frameId,
    sessionId,
    timestampMs: Math.max(0, ts),
    captureRevision: ctx.core.getCaptureRevision(tabId),
    mimeType: null,
    status: null,
    encodedDataLength: null,
    record: null,
  });
  if (tab.pending.size > ctx.core.maxEntriesPerTab * 2) {
    const oldestKey = tab.pending.keys().next().value;
    if (oldestKey !== undefined) tab.pending.delete(oldestKey);
  }
}

function handleResponseReceived(
  ctx: NetworkRuntimeContext,
  tabId: number,
  tab: TabNetworkState,
  meta: PendingRequestMeta,
  params: Record<string, unknown>,
): void {
  const response = asRecord(params.response);
  if (!response) return;
  meta.status = typeof response.status === "number" ? response.status : null;
  meta.mimeType = typeof response.mimeType === "string" ? response.mimeType : null;
  if (!meta.record) {
    ctx.core.allocateAndCommit(
      tabId,
      tab,
      meta.captureRevision,
      (seq) => buildNetworkRecord(ctx.redactor, meta, seq, null),
      (rec) => {
        meta.record = rec;
      },
    );
    return;
  }
  meta.record.entry.status = meta.status;
  meta.record.entry.mimeType = meta.mimeType;
}

function handleLoadingFailed(
  ctx: NetworkRuntimeContext,
  tabId: number,
  tab: TabNetworkState,
  meta: PendingRequestMeta,
  params: Record<string, unknown>,
): void {
  const rawErrorText = typeof params.errorText === "string" ? params.errorText : "Request failed";
  const finalError = redactAndWrapContent(
    ctx.redactor,
    normalizeOrigin(meta.url),
    rawErrorText,
    MAX_NETWORK_ERROR_TEXT_BYTES,
    true,
  );
  if (meta.record) {
    meta.record.entry.errorText = finalError;
    return;
  }
  ctx.core.allocateAndCommit(tabId, tab, meta.captureRevision, (seq) =>
    buildNetworkRecord(ctx.redactor, meta, seq, finalError),
  );
}

export function processNetworkCdpEvent(ctx: NetworkRuntimeContext, event: TelemetryCdpEvent): void {
  const eligible = ctx.core.canAcceptEvent(event, NETWORK_CDP_METHODS);
  if (!eligible) return;
  const params = asRecord(event.params);
  const requestId = typeof params?.requestId === "string" ? params.requestId : "";
  if (!params || !requestId) return;

  const { tabId, tab } = eligible;
  const sessionId = event.source.sessionId ?? null;
  if (event.method === "Network.requestWillBeSent") {
    handleRequestWillBeSent(ctx, tabId, tab, params, requestId, sessionId);
    return;
  }

  const key = `${sessionId ?? "__root__"}:${requestId}`;
  const meta = tab.pending.get(key);
  if (!meta) return;
  if (
    ctx.core.getCaptureRevision(tabId) !== meta.captureRevision ||
    !ctx.core.isFrameAllowed(tabId, meta.frameId, meta.sessionId)
  ) {
    tab.pending.delete(key);
    return;
  }
  if (event.method === "Network.responseReceived") {
    handleResponseReceived(ctx, tabId, tab, meta, params);
    return;
  }
  if (event.method === "Network.loadingFinished") {
    const len = params.encodedDataLength;
    if (typeof len === "number" && Number.isFinite(len) && len >= 0) meta.encodedDataLength = len;
    if (meta.record) fetchNetworkResponseBody(ctx, tabId, tab, meta, meta.captureRevision);
    tab.pending.delete(key);
    return;
  }
  handleLoadingFailed(ctx, tabId, tab, meta, params);
  tab.pending.delete(key);
}
