import type {
  ConsoleEntry,
  ConsoleInput,
  ConsoleLevel,
  ConsoleOutput,
} from "../shared/generated/protocol.js";
import type { CaptureRevision, RedactorPort, TelemetryCdpEvent } from "./m4-ports.js";
import {
  type TelemetryBufferCore,
  type TelemetryTabBase,
  asRecord,
  buildReadPage,
  parseReadParams,
  redactAndWrapContent,
  throwInvalidParam,
} from "./telemetry-buffer-core.js";

const MAX_CONSOLE_TEXT_BYTES = 16 * 1024;

export const VALID_CONSOLE_LEVELS = new Set<ConsoleLevel>([
  "debug",
  "log",
  "info",
  "warn",
  "error",
]);

export const CONSOLE_CDP_METHODS = new Set([
  "Runtime.consoleAPICalled",
  "Runtime.exceptionThrown",
  "Log.entryAdded",
]);

export type TabConsoleState = TelemetryTabBase<ConsoleEntry>;

interface ParsedConsoleEvent {
  level: ConsoleLevel;
  origin: string;
  text: string;
  url: string | null;
  lineNumber: number | null;
  timestampMs: number;
}

const CONSOLE_TYPE_LEVEL: Record<string, ConsoleLevel> = {
  debug: "debug",
  trace: "debug",
  info: "info",
  warning: "warn",
  warn: "warn",
  error: "error",
  assert: "error",
};

const LOG_LEVEL_MAP: Record<string, ConsoleLevel> = {
  verbose: "debug",
  info: "info",
  warning: "warn",
  error: "error",
};

export function mapConsoleType(raw: unknown): ConsoleLevel {
  return typeof raw === "string" ? (CONSOLE_TYPE_LEVEL[raw] ?? "log") : "log";
}

export function mapLogLevel(raw: unknown): ConsoleLevel {
  return typeof raw === "string" ? (LOG_LEVEL_MAP[raw] ?? "log") : "log";
}

export function formatRemoteObject(arg: unknown): string {
  if (arg === null || arg === undefined || typeof arg !== "object") return String(arg);
  const rec = arg as Record<string, unknown>;
  if (typeof rec.unserializableValue === "string") return rec.unserializableValue;
  if ("value" in rec) {
    if (typeof rec.value === "string") return rec.value;
    if (rec.value === null) return "null";
    if (typeof rec.value === "number" || typeof rec.value === "boolean") return String(rec.value);
    try {
      return JSON.stringify(rec.value);
    } catch {
      return String(rec.value);
    }
  }
  if (typeof rec.description === "string") return rec.description;
  if (typeof rec.subtype === "string") return `[${rec.subtype}]`;
  return typeof rec.type === "string" ? `[${rec.type}]` : "[object]";
}

export function normalizeTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) {
    return Math.max(0, Math.round(fallbackMs));
  }
  if (raw > 1e11) return Math.round(raw);
  if (raw > 1e8) return Math.round(raw * 1000);
  return Math.max(0, Math.round(fallbackMs));
}

function readSourceLocation(source: Record<string, unknown> | undefined): {
  url: string | null;
  lineNumber: number | null;
} {
  const url = typeof source?.url === "string" && source.url.length > 0 ? source.url : null;
  const lineNumber =
    typeof source?.lineNumber === "number" && Number.isInteger(source.lineNumber)
      ? source.lineNumber
      : null;
  return { url, lineNumber };
}

function resolveConsoleFrame(
  core: TelemetryBufferCore<ConsoleEntry, TabConsoleState>,
  tabId: number,
  sessionId: string | null | undefined,
  executionContextId: number | undefined,
): { allowed: boolean; origin: string } {
  let frameId: string | undefined;
  let origin = "opaque";
  if (typeof executionContextId === "number" && core.sessionTracker) {
    const ctx = core.sessionTracker.getContextByExecutionContextId(
      tabId,
      sessionId,
      executionContextId,
    );
    if (ctx) {
      frameId = ctx.frameId;
      origin = ctx.origin;
    }
  }
  return { allowed: core.isFrameAllowed(tabId, frameId, sessionId), origin };
}

function parseConsoleEventPayload(
  core: TelemetryBufferCore<ConsoleEntry, TabConsoleState>,
  tabId: number,
  event: TelemetryCdpEvent,
  params: Record<string, unknown>,
): ParsedConsoleEvent | null {
  const nowMs = core.now();
  const sessionId = event.source.sessionId;
  const pickOrigin = (frameOrigin: string, url: string | null) =>
    frameOrigin !== "opaque" ? frameOrigin : (url ?? "opaque");

  if (event.method === "Runtime.consoleAPICalled") {
    const ctxId =
      typeof params.executionContextId === "number" ? params.executionContextId : undefined;
    const frameCheck = resolveConsoleFrame(core, tabId, sessionId, ctxId);
    if (!frameCheck.allowed) return null;
    const args = Array.isArray(params.args) ? params.args : [];
    const stackFrames = asRecord(params.stackTrace)?.callFrames;
    const topFrame = Array.isArray(stackFrames) ? asRecord(stackFrames[0]) : undefined;
    const loc = readSourceLocation(topFrame);
    return {
      level: mapConsoleType(params.type),
      origin: pickOrigin(frameCheck.origin, loc.url),
      text: args.map(formatRemoteObject).join(" "),
      ...loc,
      timestampMs: normalizeTimestampMs(params.timestamp, nowMs),
    };
  }

  if (event.method === "Runtime.exceptionThrown") {
    const details = asRecord(params.exceptionDetails);
    if (!details) return null;
    const ctxId =
      typeof details.executionContextId === "number" ? details.executionContextId : undefined;
    const frameCheck = resolveConsoleFrame(core, tabId, sessionId, ctxId);
    if (!frameCheck.allowed) return null;
    const baseText = typeof details.text === "string" ? details.text : "Uncaught exception";
    const exDesc = asRecord(details.exception) ? formatRemoteObject(details.exception) : "";
    const text = exDesc && !baseText.includes(exDesc) ? `${baseText}: ${exDesc}` : baseText;
    const loc = readSourceLocation(details);
    return {
      level: "error",
      origin: pickOrigin(frameCheck.origin, loc.url),
      text,
      ...loc,
      timestampMs: normalizeTimestampMs(details.timestamp, nowMs),
    };
  }

  const entry = asRecord(params.entry);
  if (!entry) return null;
  const frameCheck = resolveConsoleFrame(core, tabId, sessionId, undefined);
  if (!frameCheck.allowed) return null;
  const loc = readSourceLocation(entry);
  return {
    level: mapLogLevel(entry.level),
    origin: pickOrigin(frameCheck.origin, loc.url),
    text: typeof entry.text === "string" ? entry.text : "",
    ...loc,
    timestampMs: normalizeTimestampMs(entry.timestamp, nowMs),
  };
}

export function processConsoleCdpEvent(
  core: TelemetryBufferCore<ConsoleEntry, TabConsoleState>,
  redactor: RedactorPort,
  event: TelemetryCdpEvent,
): void {
  const eligible = core.canAcceptEvent(event, CONSOLE_CDP_METHODS);
  if (!eligible) return;
  const { tabId, tab } = eligible;
  const expectedRevision: CaptureRevision = core.getCaptureRevision(tabId);
  if (core.sessionTracker && !core.sessionTracker.recordAndCheckConsoleEvent(event)) return;
  const params = asRecord(event.params);
  if (!params) return;

  const parsed = parseConsoleEventPayload(core, tabId, event, params);
  if (!parsed) return;

  core.allocateAndCommit(tabId, tab, expectedRevision, (seq) => {
    const redactedUrl = parsed.url ? redactor.redactUrl(parsed.url) : null;
    return {
      seq,
      level: parsed.level,
      text: redactAndWrapContent(redactor, parsed.origin, parsed.text, MAX_CONSOLE_TEXT_BYTES),
      timestampMs: parsed.timestampMs,
      ...(redactedUrl !== null ? { url: redactedUrl } : {}),
      ...(parsed.lineNumber !== null ? { lineNumber: parsed.lineNumber } : {}),
    };
  });
}

export async function readConsoleBuffer(
  core: TelemetryBufferCore<ConsoleEntry, TabConsoleState>,
  redactor: RedactorPort,
  params: ConsoleInput,
  clearTab: (tabId: number) => Promise<void>,
): Promise<ConsoleOutput> {
  await core.ensureInit();
  const tabId = params.tabId;
  const readRev = core.getCaptureRevision(tabId);
  const tab = core.getOrCreateTab(tabId);

  if (params.level != null && !VALID_CONSOLE_LEVELS.has(params.level)) {
    throwInvalidParam(`Invalid console level "${String(params.level)}".`);
  }
  const { sinceSeqBig, limit } = parseReadParams(
    params.sinceSeq,
    params.limit,
    core.maxEntriesPerTab,
  );
  const snapshot = tab.entries.slice();
  const allocatedHighWater = core.allocatedHighWater();

  if (core.getCaptureRevision(tabId) !== readRev) {
    return { tabId, entries: [], nextSeq: allocatedHighWater, truncated: true };
  }

  const filtered: ConsoleEntry[] = [];
  for (const entry of snapshot) {
    if (sinceSeqBig !== null && BigInt(entry.seq) <= sinceSeqBig) continue;
    if (params.level && entry.level !== params.level) continue;
    filtered.push({
      ...entry,
      text: redactor.redactUntrusted(entry.text),
      ...(entry.url != null ? { url: redactor.redactUrl(entry.url) } : {}),
    });
    if (filtered.length > limit) break;
  }

  const page = buildReadPage(
    filtered,
    limit,
    allocatedHighWater,
    tab.evicted,
    sinceSeqBig,
    snapshot[0]?.seq,
  );
  if (params.clear === true) await clearTab(tabId);
  return { tabId, ...page };
}
