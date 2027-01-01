import { validateEnvelopeDirection } from "../shared/admission.js";
import {
  assertExtToNativeSize,
  assertNativeToExtSize,
  measureUtf8Bytes,
} from "../shared/framing.js";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "../shared/generated/limits.js";
import type {
  BridgeEvent,
  BrowserSessionId,
  ConnectionId,
  Envelope,
  HostGeneration,
  InstanceId,
  ProfileId,
} from "../shared/generated/protocol.js";
import { validateEnvelopeInput } from "../shared/generated/validators.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";

export const NATIVE_HOST_NAME = "io.github.hoyin1600p.agy_chrome";
export const RECONNECT_ALARM_NAME = "agy_native_bridge_reconnect";
export const PROFILE_ID_STORAGE_KEY = "agy_profile_id_v1";
export const SESSION_IDENTITY_STORAGE_KEY = "agy_session_identity_v1";
export const PROFILE_SYNC_PING_PREFIX = "ping_sync_profile_";
export const BACKOFF_DELAYS_MS = [1000, 2000, 5000, 15000, 30000] as const;
export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 5000;

export type BridgeState =
  | "DISCONNECTED"
  | "CONNECTING"
  | "HANDSHAKING"
  | "RECONCILING"
  | "READY"
  | "DRAINING";

export interface StorageAreaLike {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface PortEventLike<T extends (...args: never[]) => void> {
  addListener(callback: T): void;
  removeListener?(callback: T): void;
}

export interface NativePortLike {
  postMessage(message: unknown): void;
  disconnect(): void;
  onMessage: PortEventLike<(message: unknown) => void>;
  onDisconnect: PortEventLike<() => void>;
}

export interface RuntimeApiLike {
  connectNative(application: string): NativePortLike;
  getManifest?(): { version?: string };
  lastError?: { message?: string };
}

export interface AlarmsApiLike {
  create(name: string, alarmInfo: { when?: number; delayInMinutes?: number }): void | Promise<void>;
  clear?(name: string): Promise<boolean> | undefined;
}

export interface BridgeIdentity {
  profileId: ProfileId;
  browserSessionId: BrowserSessionId;
  instanceId: InstanceId;
}

export type HelloAckEnvelope = Extract<Envelope, { kind: "hello_ack" }>;
export type HostDrainingEvent = Extract<BridgeEvent, { type: "host.draining" }>;

export type SendFailureReason =
  | "not_connected"
  | "invalid_envelope"
  | "payload_too_large"
  | "post_message_failed";

export type SendResult =
  | { ok: true }
  | { ok: false; reason: SendFailureReason; message: string };

export interface InboundEnvelopeContext {
  portGeneration: number;
  signal: AbortSignal;
  reply: (response: Envelope) => boolean;
  replyDetailed: (response: Envelope) => SendResult;
}

export interface ReconcileContext {
  portGeneration: number;
  isPortCurrent: () => boolean;
  pingBarrier: (timeoutMsOrProfileEventSeq?: number | string, profileEventSeq?: string) => Promise<void>;
}

export interface NativeBridgeOptions {
  hostName?: string;
  clientName?: string;
  extensionVersion?: string;
  capabilities?: readonly string[];
  runtime?: RuntimeApiLike;
  localStorage?: StorageAreaLike;
  sessionStorage?: StorageAreaLike;
  alarms?: AlarmsApiLike;
  now?: () => number;
  random?: () => number;
  randomHex?: (byteLength?: number) => string;
  handshakeTimeoutMs?: number;
  onReconcile?: (helloAck: HelloAckEnvelope, ctx: ReconcileContext) => Promise<void> | void;
  onEnvelope?: (
    env: Envelope,
    ctx: InboundEnvelopeContext,
  ) => Promise<Envelope | null | undefined> | Promise<void> | Envelope | null | undefined;
  onDraining?: (event: HostDrainingEvent) => void;
  onStateChange?: (next: BridgeState, prev: BridgeState) => void;
  onRejectedMessage?: (reason: string, raw: unknown) => void;
}

const VALID_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function defaultRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeJsonTree<T>(value: T): T {
  if (typeof value === "string") {
    return sanitizeOutgoingString(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonTree(item)) as T;
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      Object.defineProperty(out, k, {
        value: sanitizeJsonTree(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out as T;
  }
  return value;
}

/**
 * Computes exponential backoff with ±20% jitter across `[1s, 2s, 5s, 15s, 30s]`.
 */
export function computeBackoffDelayMs(attempt: number, random: () => number = Math.random): number {
  const idx = Math.min(Math.max(0, attempt), BACKOFF_DELAYS_MS.length - 1);
  const base = BACKOFF_DELAYS_MS.at(idx) ?? 1000;
  const jitterFactor = 0.8 + random() * 0.4;
  return Math.max(100, Math.round(base * jitterFactor));
}

/**
 * Native Messaging bridge with explicit state machine, single-flight connect,
 * `portGeneration` callback fencing, exponential backoff, strict envelope
 * admission/validation, and UTF-16 surrogate sanitization.
 */
export class NativeBridge {
  private readonly hostName: string;
  private readonly clientName: string;
  private readonly extensionVersion: string;
  private readonly capabilities: string[];
  private readonly runtime: RuntimeApiLike | undefined;
  private readonly localStorage: StorageAreaLike | undefined;
  private readonly sessionStorage: StorageAreaLike | undefined;
  private readonly alarms: AlarmsApiLike | undefined;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly randomHex: (byteLength?: number) => string;
  private readonly handshakeTimeoutMs: number;

  private readonly onReconcile?: (
    helloAck: HelloAckEnvelope,
    ctx: ReconcileContext,
  ) => Promise<void> | void;
  private readonly onEnvelope?: (
    env: Envelope,
    ctx: InboundEnvelopeContext,
  ) => Promise<Envelope | null | undefined> | Promise<void> | Envelope | null | undefined;
  private readonly onDraining?: (event: HostDrainingEvent) => void;
  private readonly onStateChange?: (next: BridgeState, prev: BridgeState) => void;
  private readonly onRejectedMessage?: (reason: string, raw: unknown) => void;

  private state: BridgeState = "DISCONNECTED";
  private port: NativePortLike | null = null;
  private portGeneration = 0;
  private portAbortController: AbortController | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private connectPromise: Promise<void> | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private resolveReconcile: (() => void) | null = null;
  private reconnectAttempt = 0;
  private eventSeq = 1n;
  private stopped = false;

  private identity: BridgeIdentity | null = null;
  private hostGeneration: HostGeneration | null = null;
  private hostConnectionId: ConnectionId | null = null;
  private stagingRoot: string | null = null;
  private stagingRootHostGeneration: HostGeneration | null = null;
  private lastClientNonce: string | null = null;
  private pingSeq = 1;
  private readonly pendingPongs = new Map<
    string,
    {
      portGeneration: number;
      resolve: () => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: NativeBridgeOptions = {}) {
    const chromeGlobal = (
      globalThis as {
        chrome?: {
          runtime?: RuntimeApiLike;
          storage?: { local?: StorageAreaLike; session?: StorageAreaLike };
          alarms?: AlarmsApiLike;
        };
      }
    ).chrome;
    this.hostName = options.hostName ?? NATIVE_HOST_NAME;
    this.clientName = options.clientName ?? "agy-chrome-extension";
    this.runtime = options.runtime ?? chromeGlobal?.runtime;
    this.extensionVersion =
      options.extensionVersion ?? this.runtime?.getManifest?.().version ?? "0.1.8";
    this.capabilities = options.capabilities ? [...options.capabilities] : [];
    this.localStorage = options.localStorage ?? chromeGlobal?.storage?.local;
    this.sessionStorage = options.sessionStorage ?? chromeGlobal?.storage?.session;
    this.alarms = options.alarms ?? chromeGlobal?.alarms;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? Math.random;
    this.randomHex = options.randomHex ?? defaultRandomHex;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

    this.onReconcile = options.onReconcile;
    this.onEnvelope = options.onEnvelope;
    this.onDraining = options.onDraining;
    this.onStateChange = options.onStateChange;
    this.onRejectedMessage = options.onRejectedMessage;
  }

  public getState(): BridgeState {
    return this.state;
  }

  public getPortGeneration(): number {
    return this.portGeneration;
  }

  public getIdentity(): BridgeIdentity | null {
    return this.identity ? { ...this.identity } : null;
  }

  public getHostGeneration(): HostGeneration | null {
    return this.hostGeneration;
  }

  public getHostConnectionId(): ConnectionId | null {
    return this.hostConnectionId;
  }

  /**
   * Returns the host-advertised `stagingRoot` only when bound to the currently
   * active `hostGeneration` and port; otherwise returns `null`.
   */
  public getStagingRoot(): string | null {
    if (
      this.hostGeneration === null ||
      this.stagingRootHostGeneration === null ||
      this.stagingRootHostGeneration !== this.hostGeneration
    ) {
      return null;
    }
    return this.stagingRoot;
  }

  public getLastClientNonce(): string | null {
    return this.lastClientNonce;
  }

  /**
   * Sends an ordered `ping` on the current port generation and resolves only
   * when the matching `pong` arrives on the same generation.
   */
  public sendPingAndAwaitPong(
    timeoutMs: number = this.handshakeTimeoutMs,
    expectedPortGeneration: number = this.portGeneration,
    profileEventSeq?: string,
  ): Promise<void> {
    if (!this.port || this.portGeneration !== expectedPortGeneration) {
      return Promise.reject(new Error("Native messaging port is not active for ping barrier."));
    }
    const pingId =
      typeof profileEventSeq === "string" && /^\d+$/.test(profileEventSeq)
        ? `${PROFILE_SYNC_PING_PREFIX}${profileEventSeq}_${expectedPortGeneration}_${this.pingSeq}`
        : `ping_sync_${expectedPortGeneration}_${this.pingSeq}`;
    this.pingSeq += 1;

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.pendingPongs.get(pingId);
        if (pending && pending.portGeneration === expectedPortGeneration) {
          this.pendingPongs.delete(pingId);
          reject(new Error("Timed out awaiting ordered settings-sync pong."));
        }
      }, Math.max(10, timeoutMs));

      this.pendingPongs.set(pingId, {
        portGeneration: expectedPortGeneration,
        resolve,
        reject,
        timer,
      });

      const sendRes = this.sendDetailed({
        v: 1,
        kind: "ping",
        id: pingId,
        timestampMs: this.now(),
      });
      if (!sendRes.ok) {
        clearTimeout(timer);
        this.pendingPongs.delete(pingId);
        reject(new Error(`Failed to send ping barrier: ${sendRes.message}`));
      }
    });
  }

  private rejectAllPendingPongs(reason: string): void {
    for (const [id, pending] of this.pendingPongs.entries()) {
      clearTimeout(pending.timer);
      this.pendingPongs.delete(id);
      pending.reject(new Error(reason));
    }
  }

  private clearStagingRoot(): void {
    this.stagingRoot = null;
    this.stagingRootHostGeneration = null;
  }

  private setState(next: BridgeState): void {
    if (this.state === next) return;
    const prev = this.state;
    this.state = next;
    this.onStateChange?.(next, prev);
  }

  public async ensureIdentity(): Promise<BridgeIdentity> {
    if (this.identity) return { ...this.identity };

    let profileId: string | undefined;
    if (this.localStorage) {
      const localData = await this.localStorage.get(PROFILE_ID_STORAGE_KEY);
      const stored = Object.getOwnPropertyDescriptor(localData, PROFILE_ID_STORAGE_KEY)?.value;
      if (typeof stored === "string" && VALID_ID_PATTERN.test(stored)) {
        profileId = stored;
      }
    }
    if (!profileId) {
      profileId = `prof_${this.randomHex(16)}`;
      if (this.localStorage) {
        await this.localStorage.set({ [PROFILE_ID_STORAGE_KEY]: profileId });
      }
    }

    let browserSessionId: string | undefined;
    if (this.sessionStorage) {
      const sessionData = await this.sessionStorage.get(SESSION_IDENTITY_STORAGE_KEY);
      const stored = Object.getOwnPropertyDescriptor(
        sessionData,
        SESSION_IDENTITY_STORAGE_KEY,
      )?.value;
      if (typeof stored === "object" && stored !== null && !Array.isArray(stored)) {
        const rec = stored as Record<string, unknown>;
        if (typeof rec.browserSessionId === "string" && VALID_ID_PATTERN.test(rec.browserSessionId)) {
          browserSessionId = rec.browserSessionId;
        }
      }
    }
    if (!browserSessionId) {
      browserSessionId = `bs_${this.randomHex(16)}`;
      if (this.sessionStorage) {
        await this.sessionStorage.set({
          [SESSION_IDENTITY_STORAGE_KEY]: { browserSessionId },
        });
      }
    }

    // instanceId is scoped to this service-worker cold start (never persisted).
    const instanceId = `inst_${this.randomHex(16)}`;

    this.identity = { profileId, browserSessionId, instanceId };
    return { ...this.identity };
  }

  /**
   * Single-flight connection initiation. Safe to invoke concurrently from
   * startup, alarms, or user actions.
   */
  public connect(): Promise<void> {
    if (this.connectPromise) {
      return this.connectPromise;
    }
    if (
      this.port &&
      (this.state === "CONNECTING" ||
        this.state === "HANDSHAKING" ||
        this.state === "RECONCILING" ||
        this.state === "READY")
    ) {
      return Promise.resolve();
    }

    this.stopped = false;
    const promise = this.doConnect().finally(() => {
      if (this.connectPromise === promise) {
        this.connectPromise = null;
      }
    });
    this.connectPromise = promise;
    return promise;
  }

  private async doConnect(): Promise<void> {
    if (!this.runtime) {
      this.setState("DISCONNECTED");
      this.scheduleReconnect();
      return;
    }

    this.setState("CONNECTING");
    let identity: BridgeIdentity;
    try {
      identity = await this.ensureIdentity();
    } catch (err) {
      this.onRejectedMessage?.("IDENTITY_INIT_FAILED", err);
      this.setState("DISCONNECTED");
      if (!this.stopped) {
        this.scheduleReconnect();
      }
      return;
    }

    if (this.stopped) {
      this.setState("DISCONNECTED");
      return;
    }

    // Fence any previously attached port callbacks before creating the new port.
    this.abortActivePort("Replaced by a new native host connection.");
    this.portGeneration += 1;
    const myGen = this.portGeneration;
    const abortController = new AbortController();

    let port: NativePortLike;
    try {
      port = this.runtime.connectNative(this.hostName);
    } catch (err) {
      if (myGen === this.portGeneration) {
        this.onRejectedMessage?.("CONNECT_FAILED", err);
        this.port = null;
        this.portAbortController = null;
        this.setState("DISCONNECTED");
        this.scheduleReconnect();
      }
      return;
    }

    this.port = port;
    this.portAbortController = abortController;
    this.hostGeneration = null;
    this.hostConnectionId = null;
    this.clearStagingRoot();

    port.onMessage.addListener((rawMessage: unknown) => {
      if (myGen !== this.portGeneration || this.port !== port) {
        // Stale port callback — silently ignore.
        return;
      }
      void this.handleInboundMessage(myGen, rawMessage);
    });

    port.onDisconnect.addListener(() => {
      if (myGen !== this.portGeneration || this.port !== port) {
        // Stale port callback — silently ignore.
        return;
      }
      this.handlePortDisconnect(myGen);
    });

    this.setState("HANDSHAKING");
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (myGen === this.portGeneration && this.state === "HANDSHAKING") {
        this.onRejectedMessage?.("HANDSHAKE_TIMEOUT", { hostName: this.hostName });
        this.disconnectAndReconnect(myGen);
      }
    }, Math.max(10, this.handshakeTimeoutMs));

    const clientNonce = this.randomHex(32);
    this.lastClientNonce = clientNonce;

    const hello: Envelope = {
      v: 1,
      kind: "hello",
      clientName: this.clientName,
      clientVersion: this.extensionVersion,
      minProtocolVersion: PROTOCOL_VERSION_MIN,
      maxProtocolVersion: PROTOCOL_VERSION_MAX,
      clientNonce,
      capabilities: [...this.capabilities],
      profileId: identity.profileId,
      browserSessionId: identity.browserSessionId,
      instanceId: identity.instanceId,
    };

    if (!this.send(hello)) {
      if (myGen === this.portGeneration) {
        this.disconnectAndReconnect(myGen);
      }
    }
  }

  private async handleInboundMessage(myGen: number, rawMessage: unknown): Promise<void> {
    let serialized: string;
    try {
      serialized = JSON.stringify(rawMessage);
      if (typeof serialized !== "string") {
        this.onRejectedMessage?.("NON_SERIALIZABLE_FRAME", rawMessage);
        return;
      }
      assertNativeToExtSize(measureUtf8Bytes(serialized));
    } catch (err) {
      this.onRejectedMessage?.(
        err instanceof Error ? err.message : "INVALID_FRAME_SIZE",
        rawMessage,
      );
      return;
    }

    if (!validateEnvelopeInput(rawMessage)) {
      this.onRejectedMessage?.("SCHEMA_VALIDATION_FAILED", rawMessage);
      return;
    }

    const env = rawMessage as Envelope;
    const admission = validateEnvelopeDirection(env, "nmh_host_to_ext");
    if (!admission.ok) {
      this.onRejectedMessage?.(admission.message, rawMessage);
      return;
    }

    if (env.kind === "hello_ack") {
      await this.handleHelloAck(myGen, env);
      return;
    }

    if (env.kind === "auth_error") {
      this.onRejectedMessage?.(`${env.code}: ${env.message}`, env);
      this.disconnectAndReconnect(myGen);
      return;
    }

    if (env.kind === "pong") {
      const pending = this.pendingPongs.get(env.id);
      if (pending && pending.portGeneration === myGen) {
        clearTimeout(pending.timer);
        this.pendingPongs.delete(env.id);
        pending.resolve();
      }
      return;
    }

    if (env.kind === "event" && env.event.type === "host.draining") {
      this.setState("DRAINING");
      this.clearStagingRoot();
      this.rejectAllPendingPongs("Host is draining.");
      this.abortActivePort("Host is draining.");
      this.onDraining?.(env.event);
      return;
    }

    if (!(await this.awaitReconcileBarrier(myGen, env.kind))) {
      return;
    }

    const activeController = this.portAbortController;
    const replyDetailed = (response: Envelope): SendResult => {
      if (myGen !== this.portGeneration || !this.port) {
        this.onRejectedMessage?.("STALE_PORT_REPLY_DROPPED", response);
        return {
          ok: false,
          reason: "not_connected",
          message: "Native messaging port is no longer active.",
        };
      }
      return this.sendDetailed(response);
    };
    const ctx: InboundEnvelopeContext = {
      portGeneration: myGen,
      signal: activeController ? activeController.signal : new AbortController().signal,
      reply: (response: Envelope): boolean => replyDetailed(response).ok,
      replyDetailed,
    };

    // Gate ordinary requests until reconciliation has completed and state is READY.
    if (
      (env.kind === "request" || env.kind === "upload_dispatch") &&
      this.state !== "READY"
    ) {
      ctx.reply({
        v: 1,
        kind: "response",
        id: env.id,
        body: {
          status: "error",
          error: {
            code: "INTERNAL_ERROR",
            message: `Bridge is not ready (state=${this.state}).`,
            outcome: "not_started",
            retryable: true,
          },
        },
      });
      return;
    }

    try {
      const response = await this.onEnvelope?.(env, ctx);
      if (response) {
        ctx.reply(response);
      }
    } catch (err) {
      this.onRejectedMessage?.(
        err instanceof Error ? err.message : "HANDLER_ERROR",
        env,
      );
    }
  }

  private async awaitReconcileBarrier(myGen: number, kind: Envelope["kind"]): Promise<boolean> {
    if (
      kind !== "resume_sessions_request" &&
      kind !== "client_disconnected" &&
      kind !== "session_closed"
    ) {
      return true;
    }
    const pending = this.reconcilePromise;
    if (!pending) {
      return true;
    }
    await pending.catch(() => undefined);
    return myGen === this.portGeneration && this.port !== null;
  }

  private async handleHelloAck(myGen: number, env: HelloAckEnvelope): Promise<void> {
    if (this.state !== "HANDSHAKING") {
      this.onRejectedMessage?.(`Unexpected hello_ack in state ${this.state}.`, env);
      return;
    }

    if (
      env.negotiatedVersion < PROTOCOL_VERSION_MIN ||
      env.negotiatedVersion > PROTOCOL_VERSION_MAX
    ) {
      this.onRejectedMessage?.(
        `Unsupported negotiated version ${env.negotiatedVersion}.`,
        env,
      );
      this.disconnectAndReconnect(myGen);
      return;
    }

    if (myGen !== this.portGeneration || this.getState() !== "HANDSHAKING") {
      return;
    }

    this.clearHandshakeTimer();
    this.hostGeneration = env.hostGeneration;
    this.hostConnectionId = env.connectionId;
    this.stagingRoot =
      typeof env.stagingRoot === "string" && env.stagingRoot.trim() !== ""
        ? env.stagingRoot
        : null;
    this.stagingRootHostGeneration = env.hostGeneration;
    this.setState("RECONCILING");

    const isPortCurrent = (): boolean =>
      myGen === this.portGeneration && this.getState() === "RECONCILING";
    const pingBarrier = (
      timeoutMsOrProfileEventSeq?: number | string,
      profileEventSeq?: string,
    ): Promise<void> => {
      if (typeof timeoutMsOrProfileEventSeq === "string") {
        return this.sendPingAndAwaitPong(
          this.handshakeTimeoutMs,
          myGen,
          timeoutMsOrProfileEventSeq,
        );
      }
      return this.sendPingAndAwaitPong(timeoutMsOrProfileEventSeq, myGen, profileEventSeq);
    };

    let releaseReconcile!: () => void;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseReconcile = resolve;
    });
    this.reconcilePromise = barrierPromise;
    this.resolveReconcile = releaseReconcile;

    try {
      await this.onReconcile?.(env, { portGeneration: myGen, isPortCurrent, pingBarrier });
      if (!isPortCurrent()) {
        return;
      }
      this.reconnectAttempt = 0;
      this.setState("READY");
    } catch (err) {
      if (myGen !== this.portGeneration) {
        return;
      }
      this.onRejectedMessage?.(
        err instanceof Error ? err.message : "RECONCILE_FAILED",
        env,
      );
      this.disconnectAndReconnect(myGen);
    } finally {
      if (this.reconcilePromise === barrierPromise) {
        this.reconcilePromise = null;
        this.resolveReconcile = null;
      }
      releaseReconcile();
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private abortActivePort(reason: string): void {
    const resolveReconcile = this.resolveReconcile;
    this.reconcilePromise = null;
    this.resolveReconcile = null;
    resolveReconcile?.();
    this.rejectAllPendingPongs(reason);
    const controller = this.portAbortController;
    if (controller && !controller.signal.aborted) {
      const err = new Error(reason);
      err.name = "AbortError";
      controller.abort(err);
    }
  }

  private handlePortDisconnect(myGen: number): void {
    if (myGen !== this.portGeneration) return;
    this.clearHandshakeTimer();
    this.clearStagingRoot();
    this.abortActivePort("Native messaging port disconnected.");
    this.portGeneration += 1;
    this.port = null;
    this.portAbortController = null;
    this.hostConnectionId = null;
    this.setState("DISCONNECTED");
    if (!this.stopped) {
      this.scheduleReconnect();
    }
  }

  private disconnectAndReconnect(myGen: number): void {
    if (myGen !== this.portGeneration) return;
    this.clearHandshakeTimer();
    this.clearStagingRoot();
    this.abortActivePort("Native messaging port reconnecting.");
    const activePort = this.port;
    this.portGeneration += 1;
    this.port = null;
    this.portAbortController = null;
    this.hostConnectionId = null;
    if (activePort) {
      try {
        activePort.disconnect();
      } catch {
        // Ignore disconnect errors on torn-down ports.
      }
    }
    this.setState("DISCONNECTED");
    if (!this.stopped) {
      this.scheduleReconnect();
    }
  }

  public disconnect(): void {
    this.stopped = true;
    this.clearHandshakeTimer();
    this.clearStagingRoot();
    this.abortActivePort("Native bridge disconnected.");
    const activePort = this.port;
    this.portGeneration += 1;
    this.port = null;
    this.portAbortController = null;
    this.hostConnectionId = null;
    if (activePort) {
      try {
        activePort.disconnect();
      } catch {
        // Ignore disconnect errors.
      }
    }
    void this.alarms?.clear?.(RECONNECT_ALARM_NAME);
    this.setState("DISCONNECTED");
  }

  public scheduleReconnect(): number {
    const delayMs = computeBackoffDelayMs(this.reconnectAttempt, this.random);
    this.reconnectAttempt += 1;
    if (this.alarms) {
      void this.alarms.create(RECONNECT_ALARM_NAME, {
        when: this.now() + delayMs,
      });
    }
    return delayMs;
  }

  public handleAlarm(alarmName: string): Promise<void> | undefined {
    if (alarmName !== RECONNECT_ALARM_NAME || this.stopped) {
      return undefined;
    }
    return this.connect();
  }

  public sendDetailed(envelope: Envelope): SendResult {
    if (!this.port) {
      return {
        ok: false,
        reason: "not_connected",
        message: "Native messaging port is not connected.",
      };
    }
    const sanitized = sanitizeJsonTree(envelope);
    const admission = validateEnvelopeDirection(sanitized, "nmh_ext_to_host");
    if (!admission.ok) {
      this.onRejectedMessage?.(admission.message, sanitized);
      return {
        ok: false,
        reason: "invalid_envelope",
        message: admission.message,
      };
    }
    try {
      const json = JSON.stringify(sanitized);
      assertExtToNativeSize(measureUtf8Bytes(json));
    } catch (err) {
      const message = err instanceof Error ? err.message : "OUTBOUND_FRAME_TOO_LARGE";
      this.onRejectedMessage?.(message, sanitized);
      return {
        ok: false,
        reason: "payload_too_large",
        message,
      };
    }
    try {
      this.port.postMessage(sanitized);
    } catch (err) {
      const message = err instanceof Error ? err.message : "POST_MESSAGE_FAILED";
      this.onRejectedMessage?.(message, sanitized);
      return {
        ok: false,
        reason: "post_message_failed",
        message,
      };
    }
    return { ok: true };
  }

  public send(envelope: Envelope): boolean {
    return this.sendDetailed(envelope).ok;
  }

  public emitEventDetailed(event: BridgeEvent): string | null {
    const seq = this.eventSeq.toString(10);
    this.eventSeq += 1n;
    const sent = this.send({
      v: 1,
      kind: "event",
      seq,
      timestampMs: this.now(),
      event,
    });
    return sent ? seq : null;
  }

  public emitEvent(event: BridgeEvent): boolean {
    return this.emitEventDetailed(event) !== null;
  }
}
