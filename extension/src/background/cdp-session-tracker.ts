import type { CaptureRevision, TelemetryCdpEvent } from "./m4-ports.js";
import type { PhysicalAttachmentId } from "./m3-ports.js";
import type { CdpPort } from "./debugger-transport.js";

const ROOT_SESSION_KEY = "__root__";
const DEFAULT_MAX_DEDUPE_PER_SESSION = 2000;
const DEFAULT_MAX_HUMAN_WINDOWS = 64;

export type CaptureRevisionReason =
  | "pause"
  | "resume"
  | "body_toggle"
  | "clear"
  | "lease_change"
  | "handoff"
  | "detach"
  | "prepare";

export interface DefaultContextRecord {
  readonly tabId: number;
  readonly physicalAttachId: PhysicalAttachmentId;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly frameId: string;
  readonly docRevision: number;
  readonly contextId: number;
  readonly uniqueContextId: string | null;
  readonly origin: string;
}

export interface DefaultContextQuery {
  readonly tabId: number;
  readonly physicalAttachId?: PhysicalAttachmentId | null;
  readonly sessionId?: string | null;
  readonly sessionIncarnation?: number | null;
  readonly frameId: string;
  readonly docRevision?: number;
}

export interface CdpSessionTrackerDeps {
  readonly cdp?: Pick<CdpPort, "sendCommand" | "getAttachmentGeneration" | "getPhysicalAttachId">;
  readonly getSessionIncarnation?: (tabId: number, sessionId: string | null) => number | null;
  readonly getDocRevision?: (tabId: number, frameId: string) => number;
  readonly isHumanControlActive?: (tabId: number) => boolean;
  readonly now?: () => number;
  readonly maxDedupePerSession?: number;
}

interface HumanControlWindow {
  startMs: number;
  endMs: number | null;
}

interface SessionEnableState {
  readonly sessionId: string | null;
  sessionIncarnation: number | null;
  runtimeEnabled: boolean;
  logEnabled: boolean;
  networkEnabled: boolean;
  replaying: boolean;
  inFlightEnable: Map<"runtime" | "log" | "network", Promise<void>>;
  contextsById: Map<number, DefaultContextRecord>;
  contextByFrameAndDoc: Map<string, DefaultContextRecord>;
  contextByUniqueId: Map<string, DefaultContextRecord>;
  dedupeSet: Set<string>;
  dedupeQueue: string[];
}

interface TabSessionState {
  physicalAttachId: PhysicalAttachmentId | null;
  captureRevision: CaptureRevision;
  humanControlActive: boolean;
  humanWindows: HumanControlWindow[];
  desiredLog: boolean;
  desiredNetwork: boolean;
  desiredRuntime: boolean;
  sessions: Map<string, SessionEnableState>;
}

function sessionKey(sessionId: string | null | undefined): string {
  return sessionId && sessionId.length > 0 ? sessionId : ROOT_SESSION_KEY;
}

function frameDocKey(
  sessionIncarnation: number | null,
  docRevision: number,
  frameId: string,
): string {
  return `${sessionIncarnation === null ? "null" : String(sessionIncarnation)}:${docRevision}:${frameId}`;
}

function normalizeOrigin(raw: string | undefined): string {
  if (!raw || raw === "null") return "opaque";
  try {
    const parsed = new URL(raw);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : "opaque";
  } catch {
    return "opaque";
  }
}

function extractEventTimestampMs(method: string, params: Record<string, unknown> | undefined): number | null {
  if (!params) return null;
  let raw: unknown;
  if (method === "Runtime.consoleAPICalled") {
    raw = params.timestamp;
  } else if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails;
    if (details && typeof details === "object") {
      raw = (details as Record<string, unknown>).timestamp;
    }
  } else if (method === "Log.entryAdded") {
    const entry = params.entry;
    if (entry && typeof entry === "object") {
      raw = (entry as Record<string, unknown>).timestamp;
    }
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    return null;
  }
  // Chrome CDP Runtime/Log timestamps are epoch milliseconds (or occasionally seconds).
  if (raw > 1e11) {
    return raw;
  }
  if (raw > 1e8) {
    return raw * 1000;
  }
  return null;
}

function serializeRemoteObjectPreview(obj: unknown): string {
  if (!obj || typeof obj !== "object") {
    return String(obj ?? "");
  }
  const rec = obj as Record<string, unknown>;
  if ("value" in rec && rec.value !== undefined) {
    if (typeof rec.value === "string") return rec.value.slice(0, 256);
    try {
      return JSON.stringify(rec.value).slice(0, 256);
    } catch {
      return String(rec.value).slice(0, 256);
    }
  }
  if (typeof rec.unserializableValue === "string") {
    return rec.unserializableValue.slice(0, 128);
  }
  if (typeof rec.description === "string") {
    return rec.description.slice(0, 256);
  }
  return typeof rec.type === "string" ? rec.type : "";
}

function computeConsoleFingerprint(
  method: string,
  params: Record<string, unknown> | undefined,
  uniqueContextId: string | null,
): string {
  if (!params) return `${method}|empty`;
  const ts = extractEventTimestampMs(method, params);
  const tsKey = ts !== null ? String(ts) : "no-ts";
  if (method === "Runtime.consoleAPICalled") {
    const ctxId = typeof params.executionContextId === "number" ? String(params.executionContextId) : "";
    const type = typeof params.type === "string" ? params.type : "log";
    const args = Array.isArray(params.args)
      ? params.args.slice(0, 16).map(serializeRemoteObjectPreview).join("\x1f")
      : "";
    return `${method}|${uniqueContextId ?? ctxId}|${type}|${tsKey}|${args}`;
  }
  if (method === "Runtime.exceptionThrown") {
    const details =
      params.exceptionDetails && typeof params.exceptionDetails === "object"
        ? (params.exceptionDetails as Record<string, unknown>)
        : {};
    const ctxId = typeof details.executionContextId === "number" ? String(details.executionContextId) : "";
    const text = typeof details.text === "string" ? details.text.slice(0, 256) : "";
    const url = typeof details.url === "string" ? details.url.slice(0, 256) : "";
    const line = typeof details.lineNumber === "number" ? String(details.lineNumber) : "";
    const col = typeof details.columnNumber === "number" ? String(details.columnNumber) : "";
    return `${method}|${uniqueContextId ?? ctxId}|${tsKey}|${text}|${url}|${line}:${col}`;
  }
  if (method === "Log.entryAdded") {
    const entry =
      params.entry && typeof params.entry === "object"
        ? (params.entry as Record<string, unknown>)
        : {};
    const source = typeof entry.source === "string" ? entry.source : "";
    const level = typeof entry.level === "string" ? entry.level : "";
    const text = typeof entry.text === "string" ? entry.text.slice(0, 256) : "";
    const url = typeof entry.url === "string" ? entry.url.slice(0, 256) : "";
    const line = typeof entry.lineNumber === "number" ? String(entry.lineNumber) : "";
    return `${method}|${source}|${level}|${tsKey}|${text}|${url}|${line}`;
  }
  return `${method}|${tsKey}`;
}

/**
 * Tracks default main-world execution contexts keyed by
 * `(tabId, physicalAttachId, sessionIncarnation, frameId, docRevision)` plus
 * `uniqueContextId`, manages `Runtime.disable` -> `Runtime.enable` cold-start
 * replay with per-session dedupe and human-control window suppression, manages
 * lazy `Log.enable` / `Network.enable` per root & child OOPIF session, and
 * owns the independent `captureRevision` counter.
 */
export class CdpSessionTracker {
  private readonly deps: CdpSessionTrackerDeps;
  private readonly now: () => number;
  private readonly maxDedupePerSession: number;
  private readonly tabs = new Map<number, TabSessionState>();
  private nextCaptureRevision: CaptureRevision = 1;

  constructor(deps: CdpSessionTrackerDeps = {}) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.maxDedupePerSession = Math.max(
      1,
      deps.maxDedupePerSession ?? DEFAULT_MAX_DEDUPE_PER_SESSION,
    );
  }

  private allocateRevision(): CaptureRevision {
    this.nextCaptureRevision += 1;
    return this.nextCaptureRevision;
  }

  private getOrCreateTab(tabId: number): TabSessionState {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = {
        physicalAttachId: this.deps.cdp?.getPhysicalAttachId?.(tabId) ?? null,
        captureRevision: this.allocateRevision(),
        humanControlActive: false,
        humanWindows: [],
        desiredLog: false,
        desiredNetwork: false,
        desiredRuntime: false,
        sessions: new Map(),
      };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private getOrCreateSession(
    tabId: number,
    tab: TabSessionState,
    sessionId: string | null | undefined,
  ): SessionEnableState {
    const key = sessionKey(sessionId);
    let session = tab.sessions.get(key);
    const normalizedSessionId = key === ROOT_SESSION_KEY ? null : key;
    if (!session) {
      session = {
        sessionId: normalizedSessionId,
        sessionIncarnation:
          this.deps.getSessionIncarnation?.(tabId, normalizedSessionId) ?? null,
        runtimeEnabled: false,
        logEnabled: false,
        networkEnabled: false,
        replaying: false,
        inFlightEnable: new Map(),
        contextsById: new Map(),
        contextByFrameAndDoc: new Map(),
        contextByUniqueId: new Map(),
        dedupeSet: new Set(),
        dedupeQueue: [],
      };
      tab.sessions.set(key, session);
    }
    return session;
  }

  public getCaptureRevision(tabId: number): CaptureRevision {
    return this.getOrCreateTab(tabId).captureRevision;
  }

  public invalidateCapture(tabId?: number, _reason?: CaptureRevisionReason): CaptureRevision {
    if (tabId !== undefined) {
      const tab = this.getOrCreateTab(tabId);
      tab.captureRevision = this.allocateRevision();
      return tab.captureRevision;
    }
    const rev = this.allocateRevision();
    for (const tab of this.tabs.values()) {
      tab.captureRevision = rev;
    }
    return rev;
  }

  public onPauseChanged(_paused: boolean): CaptureRevision {
    return this.invalidateCapture(undefined, _paused ? "pause" : "resume");
  }

  public onBodyCaptureToggled(): CaptureRevision {
    return this.invalidateCapture(undefined, "body_toggle");
  }

  public onBufferCleared(tabId: number): CaptureRevision {
    return this.invalidateCapture(tabId, "clear");
  }

  public onLeaseChanged(tabId: number): CaptureRevision {
    return this.invalidateCapture(tabId, "lease_change");
  }

  public onHandoffChanged(tabId: number): CaptureRevision {
    return this.invalidateCapture(tabId, "handoff");
  }

  public setHumanControlActive(
    tabId: number,
    active: boolean,
    startedAtMs?: number,
  ): CaptureRevision {
    const tab = this.getOrCreateTab(tabId);
    const nowMs = this.now();
    const windowStartMs =
      typeof startedAtMs === "number" && Number.isFinite(startedAtMs) && startedAtMs >= 0
        ? startedAtMs
        : nowMs;
    if (active) {
      if (!tab.humanControlActive) {
        tab.humanControlActive = true;
        tab.humanWindows.push({ startMs: windowStartMs, endMs: null });
        if (tab.humanWindows.length > DEFAULT_MAX_HUMAN_WINDOWS) {
          tab.humanWindows.shift();
        }
        return this.invalidateCapture(tabId, "handoff");
      }
      const last = tab.humanWindows[tab.humanWindows.length - 1];
      if (last && last.endMs === null && windowStartMs < last.startMs) {
        last.startMs = windowStartMs;
      }
      return tab.captureRevision;
    }
    if (tab.humanControlActive) {
      tab.humanControlActive = false;
      const last = tab.humanWindows[tab.humanWindows.length - 1];
      if (last && last.endMs === null) {
        last.endMs = Math.max(last.startMs, nowMs);
      }
      return this.invalidateCapture(tabId, "handoff");
    }
    return tab.captureRevision;
  }

  public isTimestampInHumanWindow(tabId: number, timestampMs: number | null): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab) return false;
    if (tab.humanControlActive || this.deps.isHumanControlActive?.(tabId)) {
      return true;
    }
    if (timestampMs === null) return false;
    for (const win of tab.humanWindows) {
      const end = win.endMs ?? Number.POSITIVE_INFINITY;
      if (timestampMs >= win.startMs && timestampMs <= end) {
        return true;
      }
    }
    return false;
  }

  public onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    const tab = this.getOrCreateTab(tabId);
    const changed = tab.physicalAttachId !== physicalAttachId;
    tab.physicalAttachId = physicalAttachId;
    if (changed) {
      // Physical reattach invalidates all prior session enable flags and contexts.
      tab.sessions.clear();
      tab.captureRevision = this.allocateRevision();
      this.getOrCreateSession(tabId, tab, null);
      if (this.deps.cdp) {
        void this.reenableDesiredDomains(tabId, null).catch(() => undefined);
      }
    }
  }

  public onTabDetached(tabId: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab) return;
    tab.physicalAttachId = null;
    tab.sessions.clear();
    tab.captureRevision = this.allocateRevision();
  }

  public onTabClosed(tabId: number): void {
    this.tabs.delete(tabId);
  }

  public onCdpEvent(event: TelemetryCdpEvent): void {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;
    const sessionId = event.source.sessionId ?? null;
    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;

    if (event.method === "Target.attachedToTarget") {
      const childSessionId = typeof params?.sessionId === "string" ? params.sessionId : null;
      const targetInfo =
        params?.targetInfo && typeof params.targetInfo === "object"
          ? (params.targetInfo as Record<string, unknown>)
          : undefined;
      if (childSessionId && targetInfo?.type === "iframe") {
        const tab = this.getOrCreateTab(tabId);
        this.getOrCreateSession(tabId, tab, childSessionId);
        if (this.deps.cdp && (tab.desiredLog || tab.desiredNetwork)) {
          void this.reenableDesiredDomains(tabId, childSessionId).catch(() => undefined);
        }
      }
      return;
    }

    if (event.method === "Target.detachedFromTarget") {
      const childSessionId = typeof params?.sessionId === "string" ? params.sessionId : null;
      if (childSessionId) {
        const tab = this.tabs.get(tabId);
        tab?.sessions.delete(sessionKey(childSessionId));
      }
      return;
    }

    if (event.method === "Runtime.executionContextCreated") {
      const context =
        params?.context && typeof params.context === "object"
          ? (params.context as Record<string, unknown>)
          : undefined;
      if (!context) return;
      const auxData =
        context.auxData && typeof context.auxData === "object"
          ? (context.auxData as Record<string, unknown>)
          : undefined;
      // Only track default main-world execution contexts (ignore isolated worlds).
      if (auxData?.isDefault !== true) return;
      if (auxData.type !== undefined && auxData.type !== "default") return;
      const contextId = context.id;
      const frameId = typeof auxData.frameId === "string" ? auxData.frameId : "";
      if (typeof contextId !== "number" || !Number.isInteger(contextId) || frameId === "") {
        return;
      }
      const tab = this.getOrCreateTab(tabId);
      const physId = tab.physicalAttachId ?? this.deps.cdp?.getPhysicalAttachId?.(tabId);
      if (!physId) return;
      tab.physicalAttachId = physId;

      const session = this.getOrCreateSession(tabId, tab, sessionId);
      const sessionIncarnation =
        this.deps.getSessionIncarnation?.(tabId, session.sessionId) ?? session.sessionIncarnation;
      session.sessionIncarnation = sessionIncarnation;
      const docRevision = this.deps.getDocRevision?.(tabId, frameId) ?? 0;
      const uniqueContextId = typeof context.uniqueId === "string" ? context.uniqueId : null;
      const origin = normalizeOrigin(typeof context.origin === "string" ? context.origin : undefined);

      const record: DefaultContextRecord = {
        tabId,
        physicalAttachId: physId,
        sessionId: session.sessionId,
        sessionIncarnation,
        frameId,
        docRevision,
        contextId,
        uniqueContextId,
        origin,
      };

      const prev = session.contextsById.get(contextId);
      if (prev) {
        session.contextByFrameAndDoc.delete(
          frameDocKey(prev.sessionIncarnation, prev.docRevision, prev.frameId),
        );
        if (prev.uniqueContextId) {
          session.contextByUniqueId.delete(prev.uniqueContextId);
        }
      }
      session.contextsById.set(contextId, record);
      session.contextByFrameAndDoc.set(
        frameDocKey(sessionIncarnation, docRevision, frameId),
        record,
      );
      if (uniqueContextId) {
        session.contextByUniqueId.set(uniqueContextId, record);
      }
      return;
    }

    if (event.method === "Runtime.executionContextDestroyed") {
      const contextId = typeof params?.executionContextId === "number" ? params.executionContextId : null;
      const uniqueId =
        typeof params?.executionContextUniqueId === "string"
          ? params.executionContextUniqueId
          : null;
      const tab = this.tabs.get(tabId);
      const session = tab?.sessions.get(sessionKey(sessionId));
      if (!session) return;
      const existing =
        (contextId !== null ? session.contextsById.get(contextId) : undefined) ??
        (uniqueId !== null ? session.contextByUniqueId.get(uniqueId) : undefined);
      if (existing) {
        session.contextsById.delete(existing.contextId);
        const key = frameDocKey(existing.sessionIncarnation, existing.docRevision, existing.frameId);
        if (session.contextByFrameAndDoc.get(key) === existing) {
          session.contextByFrameAndDoc.delete(key);
        }
        if (existing.uniqueContextId) {
          session.contextByUniqueId.delete(existing.uniqueContextId);
        }
      }
      return;
    }

    if (event.method === "Runtime.executionContextsCleared") {
      const tab = this.tabs.get(tabId);
      const session = tab?.sessions.get(sessionKey(sessionId));
      if (!session) return;
      session.contextsById.clear();
      session.contextByFrameAndDoc.clear();
      session.contextByUniqueId.clear();
      return;
    }

    if (event.method === "Page.frameNavigated") {
      const frame =
        params?.frame && typeof params.frame === "object"
          ? (params.frame as Record<string, unknown>)
          : undefined;
      const frameId = typeof frame?.id === "string" ? frame.id : "";
      if (!frameId) return;
      const tab = this.tabs.get(tabId);
      const session = tab?.sessions.get(sessionKey(sessionId));
      if (!session) return;
      for (const [id, rec] of Array.from(session.contextsById.entries())) {
        if (rec.frameId === frameId) {
          session.contextsById.delete(id);
          session.contextByFrameAndDoc.delete(
            frameDocKey(rec.sessionIncarnation, rec.docRevision, rec.frameId),
          );
          if (rec.uniqueContextId) {
            session.contextByUniqueId.delete(rec.uniqueContextId);
          }
        }
      }
    }
  }

  /**
   * Resolves the exact default main-world execution context for a frame.
   * NEVER falls back to the top frame or origin-only matching.
   */
  public resolveDefaultContext(query: DefaultContextQuery): DefaultContextRecord | null {
    const tab = this.tabs.get(query.tabId);
    if (!tab || !query.frameId) return null;
    if (query.physicalAttachId && tab.physicalAttachId !== query.physicalAttachId) {
      return null;
    }
    if (!tab.physicalAttachId) return null;

    const searchSessions: SessionEnableState[] =
      query.sessionId !== undefined
        ? (() => {
            const s = tab.sessions.get(sessionKey(query.sessionId));
            return s ? [s] : [];
          })()
        : Array.from(tab.sessions.values());

    for (const session of searchSessions) {
      const expectedIncarnation =
        query.sessionIncarnation !== undefined
          ? query.sessionIncarnation
          : this.deps.getSessionIncarnation?.(query.tabId, session.sessionId) ??
            session.sessionIncarnation;
      const expectedDocRev =
        query.docRevision !== undefined
          ? query.docRevision
          : this.deps.getDocRevision?.(query.tabId, query.frameId);

      if (expectedDocRev !== undefined) {
        const direct = session.contextByFrameAndDoc.get(
          frameDocKey(expectedIncarnation, expectedDocRev, query.frameId),
        );
        if (direct && direct.physicalAttachId === tab.physicalAttachId) {
          return direct;
        }
      } else {
        for (const rec of session.contextsById.values()) {
          if (
            rec.frameId === query.frameId &&
            rec.physicalAttachId === tab.physicalAttachId &&
            rec.sessionIncarnation === expectedIncarnation
          ) {
            return rec;
          }
        }
      }
    }
    return null;
  }

  public getContextByExecutionContextId(
    tabId: number,
    sessionId: string | null | undefined,
    executionContextId: number,
  ): DefaultContextRecord | null {
    const tab = this.tabs.get(tabId);
    const session = tab?.sessions.get(sessionKey(sessionId));
    return session?.contextsById.get(executionContextId) ?? null;
  }

  /**
   * Deduplicates replayed console/exception/log events per session and skips
   * any event generated while human control is active on the tab.
   *
   * Returns `true` if the event should be ingested, `false` if skipped/duplicate.
   */
  public recordAndCheckConsoleEvent(event: TelemetryCdpEvent): boolean {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return false;
    const tab = this.getOrCreateTab(tabId);
    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;

    const tsMs = extractEventTimestampMs(event.method, params);
    if (this.isTimestampInHumanWindow(tabId, tsMs)) {
      return false;
    }

    const session = this.getOrCreateSession(tabId, tab, event.source.sessionId ?? null);
    let uniqueContextId: string | null = null;
    if (event.method === "Runtime.consoleAPICalled" && typeof params?.executionContextId === "number") {
      uniqueContextId = session.contextsById.get(params.executionContextId)?.uniqueContextId ?? null;
    } else if (event.method === "Runtime.exceptionThrown") {
      const details =
        params?.exceptionDetails && typeof params.exceptionDetails === "object"
          ? (params.exceptionDetails as Record<string, unknown>)
          : undefined;
      if (typeof details?.executionContextId === "number") {
        uniqueContextId = session.contextsById.get(details.executionContextId)?.uniqueContextId ?? null;
      }
    }

    const fingerprint = computeConsoleFingerprint(event.method, params, uniqueContextId);
    if (session.dedupeSet.has(fingerprint)) {
      return false;
    }
    session.dedupeSet.add(fingerprint);
    session.dedupeQueue.push(fingerprint);
    if (session.dedupeQueue.length > this.maxDedupePerSession) {
      const evicted = session.dedupeQueue.shift();
      if (evicted !== undefined) {
        session.dedupeSet.delete(evicted);
      }
    }
    return true;
  }

  public isDomainEnabled(
    tabId: number,
    domain: "runtime" | "log" | "network",
    sessionId: string | null = null,
  ): boolean {
    const session = this.tabs.get(tabId)?.sessions.get(sessionKey(sessionId));
    if (!session) return false;
    switch (domain) {
      case "runtime":
        return session.runtimeEnabled;
      case "log":
        return session.logEnabled;
      case "network":
        return session.networkEnabled;
    }
  }

  public listSessionIds(tabId: number): Array<string | null> {
    const tab = this.tabs.get(tabId);
    if (!tab) return [];
    return Array.from(tab.sessions.values(), (s) => s.sessionId);
  }

  /**
   * Executes `Runtime.disable` -> `Runtime.enable` to replay all live default
   * main-world execution contexts and buffered console messages for a session.
   */
  public async replayRuntime(
    tabId: number,
    sessionId: string | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    const cdp = this.deps.cdp;
    if (!cdp) {
      throw new Error("CdpPort is required for replayRuntime.");
    }
    const tab = this.getOrCreateTab(tabId);
    tab.desiredRuntime = true;
    const expectedPhysId = tab.physicalAttachId ?? cdp.getPhysicalAttachId?.(tabId) ?? null;
    if (expectedPhysId) {
      tab.physicalAttachId = expectedPhysId;
    }
    const session = this.getOrCreateSession(tabId, tab, sessionId);
    const existing = session.inFlightEnable.get("runtime");
    if (existing) {
      return existing;
    }

    const attGen = cdp.getAttachmentGeneration(tabId);
    const target: chrome.debugger.DebuggerSession = session.sessionId
      ? { tabId, sessionId: session.sessionId }
      : { tabId };

    const taskRef: { p?: Promise<void> } = {};
    const task = (async (): Promise<void> => {
      session.replaying = true;
      try {
        try {
          await cdp.sendCommand(target, "Runtime.disable", {}, attGen, signal);
        } catch {
          // Benign if Runtime was not previously enabled on this session.
        }
        if (this.tabs.get(tabId) !== tab || (expectedPhysId && tab.physicalAttachId !== expectedPhysId)) {
          return;
        }
        session.contextsById.clear();
        session.contextByFrameAndDoc.clear();
        session.contextByUniqueId.clear();
        session.runtimeEnabled = false;

        await cdp.sendCommand(target, "Runtime.enable", {}, attGen, signal);
        if (this.tabs.get(tabId) !== tab || (expectedPhysId && tab.physicalAttachId !== expectedPhysId)) {
          return;
        }
        session.runtimeEnabled = true;
      } finally {
        session.replaying = false;
        if (taskRef.p && session.inFlightEnable.get("runtime") === taskRef.p) {
          session.inFlightEnable.delete("runtime");
        }
      }
    })();

    taskRef.p = task;
    session.inFlightEnable.set("runtime", task);
    return task;
  }

  private async ensureDomainEnabled(
    tabId: number,
    domain: "log" | "network",
    sessionId: string | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    const cdp = this.deps.cdp;
    if (!cdp) {
      throw new Error(`CdpPort is required to enable ${domain}.`);
    }
    const tab = this.getOrCreateTab(tabId);
    if (domain === "log") {
      tab.desiredLog = true;
    } else {
      tab.desiredNetwork = true;
    }
    const expectedPhysId = tab.physicalAttachId ?? cdp.getPhysicalAttachId?.(tabId) ?? null;
    if (expectedPhysId) {
      tab.physicalAttachId = expectedPhysId;
    }
    const session = this.getOrCreateSession(tabId, tab, sessionId);
    if (domain === "log" ? session.logEnabled : session.networkEnabled) {
      return;
    }
    const existing = session.inFlightEnable.get(domain);
    if (existing) {
      return existing;
    }

    const attGen = cdp.getAttachmentGeneration(tabId);
    const target: chrome.debugger.DebuggerSession = session.sessionId
      ? { tabId, sessionId: session.sessionId }
      : { tabId };
    const method = domain === "log" ? "Log.enable" : "Network.enable";

    const taskRef: { p?: Promise<void> } = {};
    const task = (async (): Promise<void> => {
      try {
        await cdp.sendCommand(target, method, {}, attGen, signal);
        if (this.tabs.get(tabId) !== tab || (expectedPhysId && tab.physicalAttachId !== expectedPhysId)) {
          return;
        }
        if (domain === "log") {
          session.logEnabled = true;
        } else {
          session.networkEnabled = true;
        }
      } finally {
        if (taskRef.p && session.inFlightEnable.get(domain) === taskRef.p) {
          session.inFlightEnable.delete(domain);
        }
      }
    })();

    taskRef.p = task;
    session.inFlightEnable.set(domain, task);
    return task;
  }

  public ensureLogEnabled(
    tabId: number,
    sessionId: string | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.ensureDomainEnabled(tabId, "log", sessionId, signal);
  }

  public ensureNetworkEnabled(
    tabId: number,
    sessionId: string | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.ensureDomainEnabled(tabId, "network", sessionId, signal);
  }

  public async reenableDesiredDomains(
    tabId: number,
    sessionId: string | null = null,
    signal?: AbortSignal,
  ): Promise<void> {
    const tab = this.tabs.get(tabId);
    if (!tab || !this.deps.cdp) return;
    const tasks: Promise<void>[] = [];
    if (tab.desiredLog) {
      tasks.push(this.ensureLogEnabled(tabId, sessionId, signal));
    }
    if (tab.desiredNetwork) {
      tasks.push(this.ensureNetworkEnabled(tabId, sessionId, signal));
    }
    if (tab.desiredRuntime) {
      tasks.push(this.replayRuntime(tabId, sessionId, signal));
    }
    await Promise.all(tasks);
  }

  public dispose(): void {
    this.tabs.clear();
  }
}

export function createCdpSessionTracker(deps: CdpSessionTrackerDeps = {}): CdpSessionTracker {
  return new CdpSessionTracker(deps);
}
