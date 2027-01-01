import { describe, expect, it, vi } from "vitest";
import type { Envelope } from "../../shared/generated/protocol.js";
import { validateEnvelopeInput } from "../../shared/generated/validators.js";
import {
  BACKOFF_DELAYS_MS,
  NATIVE_HOST_NAME,
  NativeBridge,
  type NativePortLike,
  RECONNECT_ALARM_NAME,
  type StorageAreaLike,
  computeBackoffDelayMs,
} from "../native-bridge.js";

function createMemoryStorage(): StorageAreaLike {
  const map = new Map<string, unknown>();
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string" && map.has(keys)) {
        out[keys] = map.get(keys);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, v);
      }
    },
  };
}

function createFakePort(): NativePortLike & {
  sent: Envelope[];
  emitMessage(msg: unknown): void;
  emitDisconnect(): void;
} {
  const msgListeners = new Set<(message: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const sent: Envelope[] = [];

  return {
    sent,
    postMessage(message: unknown) {
      sent.push(message as Envelope);
    },
    disconnect: vi.fn(),
    onMessage: {
      addListener(cb) {
        msgListeners.add(cb);
      },
    },
    onDisconnect: {
      addListener(cb) {
        disconnectListeners.add(cb);
      },
    },
    emitMessage(msg: unknown) {
      for (const cb of msgListeners) cb(msg);
    },
    emitDisconnect() {
      for (const cb of disconnectListeners) cb();
    },
  };
}

const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe("NativeBridge", () => {
  it("runs single-flight connect and transitions DISCONNECTED -> CONNECTING -> HANDSHAKING -> RECONCILING -> READY", async () => {
    const ports: ReturnType<typeof createFakePort>[] = [];
    const states: string[] = [];
    const onReconcile = vi.fn(async () => {});
    const runtime = {
      connectNative: vi.fn((host: string) => {
        expect(host).toBe(NATIVE_HOST_NAME);
        const port = createFakePort();
        ports.push(port);
        return port;
      }),
      getManifest: () => ({ version: "0.1.0" }),
    };

    const bridge = new NativeBridge({
      runtime,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onStateChange: (next) => states.push(next),
      onReconcile,
    });

    await Promise.all([bridge.connect(), bridge.connect(), bridge.connect()]);
    expect(runtime.connectNative).toHaveBeenCalledTimes(1);
    expect(ports[0]!.sent).toHaveLength(1);
    const hello = ports[0]!.sent[0]!;
    expect(hello.kind).toBe("hello");
    expect(validateEnvelopeInput(hello)).toBe(true);

    const id = bridge.getIdentity()!;
    ports[0]!.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_host_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "4",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });

    await flush();
    expect(onReconcile).toHaveBeenCalledTimes(1);
    expect(bridge.getState()).toBe("READY");
    expect(bridge.getHostGeneration()).toBe("4");
    expect(states).toEqual(["CONNECTING", "HANDSHAKING", "RECONCILING", "READY"]);
  });

  it("ignores delayed onMessage and onDisconnect callbacks from a replaced port", async () => {
    const ports: ReturnType<typeof createFakePort>[] = [];
    const onEnvelope = vi.fn(async () => {});
    const alarms = { create: vi.fn() };
    const runtime = {
      connectNative: vi.fn(() => {
        const port = createFakePort();
        ports.push(port);
        return port;
      }),
    };

    const bridge = new NativeBridge({
      runtime,
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      alarms,
      onEnvelope,
    });

    await bridge.connect();
    const firstPort = ports[0]!;
    // Disconnect port 1 and reconnect port 2 via alarm.
    firstPort.emitDisconnect();
    expect(bridge.getState()).toBe("DISCONNECTED");
    expect(alarms.create).toHaveBeenCalledWith(RECONNECT_ALARM_NAME, expect.any(Object));

    await bridge.handleAlarm(RECONNECT_ALARM_NAME);
    const secondPort = ports[1]!;
    const id = bridge.getIdentity()!;
    secondPort.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_2",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "2",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();
    expect(bridge.getState()).toBe("READY");

    // Stale callbacks from firstPort MUST be ignored!
    firstPort.emitMessage({ v: 1, kind: "ping", id: "stale_ping", timestampMs: 1 });
    firstPort.emitDisconnect();
    await flush();
    expect(onEnvelope).not.toHaveBeenCalled();
    expect(bridge.getState()).toBe("READY");
  });

  it("rejects invalid inbound envelopes safely without crashing and transitions to DRAINING on host.draining", async () => {
    const port = createFakePort();
    const rejected: string[] = [];
    const onDraining = vi.fn();
    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onRejectedMessage: (reason) => rejected.push(reason),
      onDraining,
    });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    port.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();
    expect(bridge.getState()).toBe("READY");

    // Invalid schema envelope.
    port.emitMessage({ v: 1, kind: "bogus" });
    // Valid schema but forbidden direction (browser event host->ext).
    port.emitMessage({
      v: 1,
      kind: "event",
      seq: "1",
      timestampMs: 10,
      event: {
        type: "session.paused",
        profileId: id.profileId,
        browserSessionId: id.browserSessionId,
      },
    });
    await flush();
    expect(rejected).toHaveLength(2);
    expect(bridge.getState()).toBe("READY");

    // Valid host.draining transitions to DRAINING.
    port.emitMessage({
      v: 1,
      kind: "event",
      seq: "2",
      timestampMs: 20,
      event: {
        type: "host.draining",
        hostGeneration: "1",
        reason: "upgrade",
        deadlineMs: 5000,
      },
    });
    await flush();
    expect(bridge.getState()).toBe("DRAINING");
    expect(onDraining).toHaveBeenCalledTimes(1);
  });

  it("computes bounded exponential backoff delays with jitter", () => {
    // random() = 0.5 -> jitterFactor = 1.0 (exact base schedule)
    expect(BACKOFF_DELAYS_MS.map((_, i) => computeBackoffDelayMs(i, () => 0.5))).toEqual([
      1000, 2000, 5000, 15000, 30000,
    ]);
    expect(computeBackoffDelayMs(99, () => 0.5)).toBe(30000);
    expect(computeBackoffDelayMs(0, () => 0)).toBe(800);
    expect(computeBackoffDelayMs(0, () => 1)).toBe(1200);
  });

  it("drops stale cross-portGeneration replies and aborts in-flight signal on disconnect", async () => {
    const ports: ReturnType<typeof createFakePort>[] = [];
    let capturedCtx: { reply: (e: Envelope) => boolean; signal: AbortSignal } | null = null;
    const bridge = new NativeBridge({
      runtime: {
        connectNative: () => {
          const port = createFakePort();
          ports.push(port);
          return port;
        },
      },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onEnvelope: async (_env, ctx) => {
        capturedCtx = ctx;
      },
    });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    ports[0]!.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();

    ports[0]!.emitMessage({
      v: 1,
      kind: "request",
      id: "fwd-1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_status", params: {} },
    });
    await flush();
    expect(capturedCtx).not.toBeNull();

    // Port 1 disconnects and port 2 connects.
    ports[0]!.emitDisconnect();
    expect(capturedCtx!.signal.aborted).toBe(true);

    await bridge.handleAlarm(RECONNECT_ALARM_NAME);
    const id2 = bridge.getIdentity()!;
    // instanceId must be regenerated fresh per connection/SW instance.
    expect(id2.instanceId).toBe(id.instanceId);
    ports[1]!.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_2",
      negotiatedVersion: 1,
      profileId: id2.profileId,
      browserSessionId: id2.browserSessionId,
      hostGeneration: "2",
      instanceId: "inst_host_2",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();

    // Replying through the old port's ctx MUST be dropped.
    const sentBefore = ports[1]!.sent.length;
    const delivered = capturedCtx!.reply({
      v: 1,
      kind: "response",
      id: "fwd-1",
      body: {
        status: "error",
        error: { code: "INTERNAL_ERROR", message: "stale", outcome: "unknown", retryable: false },
      },
    });
    expect(delivered).toBe(false);
    expect(ports[1]!.sent.length).toBe(sentBefore);
  });

  it("transitions to DISCONNECTED (not READY) when onReconcile throws", async () => {
    const port = createFakePort();
    const sharedLocal = createMemoryStorage();
    const sharedSession = createMemoryStorage();
    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: sharedLocal,
      sessionStorage: sharedSession,
      onReconcile: async () => {
        throw new Error("storage hydration failed");
      },
    });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    port.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();
    expect(bridge.getState()).toBe("DISCONNECTED");
    expect(port.disconnect).toHaveBeenCalledTimes(1);

    // Cold-start simulation: new NativeBridge sharing storage keeps profileId and
    // browserSessionId, but generates a fresh in-memory instanceId.
    const coldBridge = new NativeBridge({
      runtime: { connectNative: () => createFakePort() },
      localStorage: sharedLocal,
      sessionStorage: sharedSession,
    });
    const coldId = await coldBridge.ensureIdentity();
    expect(coldId.profileId).toBe(id.profileId);
    expect(coldId.browserSessionId).toBe(id.browserSessionId);
    expect(coldId.instanceId).not.toBe(id.instanceId);
  });

  it("times out silent HANDSHAKING to DISCONNECTED and schedules reconnect alarm", async () => {
    const port = createFakePort();
    const alarms = { create: vi.fn() };
    const rejected: string[] = [];
    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      alarms,
      handshakeTimeoutMs: 30,
      onRejectedMessage: (reason) => rejected.push(reason),
    });

    await bridge.connect();
    expect(bridge.getState()).toBe("HANDSHAKING");

    await new Promise<void>((r) => setTimeout(r, 60));
    expect(bridge.getState()).toBe("DISCONNECTED");
    expect(port.disconnect).toHaveBeenCalledTimes(1);
    expect(alarms.create).toHaveBeenCalledWith(RECONNECT_ALARM_NAME, expect.any(Object));
    expect(rejected).toContain("HANDSHAKE_TIMEOUT");
  });

  it("transitions to DISCONNECTED and schedules alarm when ensureIdentity() storage read fails", async () => {
    const alarms = { create: vi.fn() };
    const rejected: string[] = [];
    const bridge = new NativeBridge({
      runtime: { connectNative: () => createFakePort() },
      localStorage: {
        get: async () => {
          throw new Error("storage unavailable");
        },
        set: async () => {},
      },
      sessionStorage: createMemoryStorage(),
      alarms,
      onRejectedMessage: (reason) => rejected.push(reason),
    });

    await bridge.connect();
    expect(bridge.getState()).toBe("DISCONNECTED");
    expect(alarms.create).toHaveBeenCalledWith(RECONNECT_ALARM_NAME, expect.any(Object));
    expect(rejected).toContain("IDENTITY_INIT_FAILED");
  });

  it("reports structured SendFailureReason via sendDetailed and replyDetailed", async () => {
    const port = createFakePort();
    let capturedReplyDetailed:
      | ((e: Envelope) => { ok: true } | { ok: false; reason: string; message: string })
      | null = null;
    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onEnvelope: async (_env, ctx) => {
        capturedReplyDetailed = ctx.replyDetailed;
      },
    });

    // Not connected yet.
    expect(
      bridge.sendDetailed({ v: 1, kind: "ping", id: "p0", timestampMs: 1 }),
    ).toMatchObject({ ok: false, reason: "not_connected" });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    port.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();

    // Valid send.
    expect(
      bridge.sendDetailed({ v: 1, kind: "pong", id: "p1", timestampMs: 2 }),
    ).toEqual({ ok: true });

    // Invalid direction (request is host->ext only).
    expect(
      bridge.sendDetailed({
        v: 1,
        kind: "request",
        id: "p_bad",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5000,
        command: { tool: "browser_status", params: {} },
      }),
    ).toMatchObject({ ok: false, reason: "invalid_envelope" });

    // Capture replyDetailed and test payload_too_large (> 32 MiB).
    port.emitMessage({
      v: 1,
      kind: "request",
      id: "req_big",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_status", params: {} },
    });
    await flush();
    expect(capturedReplyDetailed).not.toBeNull();
    const huge = "x".repeat(33_554_433);
    expect(
      capturedReplyDetailed!({
        v: 1,
        kind: "response",
        id: "req_big",
        body: {
          status: "error",
          error: { code: "INTERNAL_ERROR", message: huge, outcome: "unknown", retryable: false },
        },
      }),
    ).toMatchObject({ ok: false, reason: "payload_too_large" });

    // post_message_failed.
    const origPost = port.postMessage;
    port.postMessage = () => {
      throw new Error("port broken");
    };
    expect(
      capturedReplyDetailed!({
        v: 1,
        kind: "response",
        id: "req_big",
        body: {
          status: "error",
          error: { code: "INTERNAL_ERROR", message: "ok", outcome: "unknown", retryable: false },
        },
      }),
    ).toMatchObject({ ok: false, reason: "post_message_failed" });
    port.postMessage = origPost;
  });

  it("fences onReconcile via ctx.isPortCurrent when the port disconnects or rotates mid-reconcile", async () => {
    const ports: ReturnType<typeof createFakePort>[] = [];
    const committed: string[] = [];
    let releaseFirstReconcile!: () => void;
    let firstCtxCurrentAtCommit: boolean | null = null;
    let firstReconcileEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      firstReconcileEntered = r;
    });
    let callCount = 0;

    const bridge = new NativeBridge({
      runtime: {
        connectNative: () => {
          const port = createFakePort();
          ports.push(port);
          return port;
        },
      },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onReconcile: async (helloAck, ctx) => {
        callCount += 1;
        if (callCount === 1) {
          expect(ctx.isPortCurrent()).toBe(true);
          firstReconcileEntered();
          await new Promise<void>((r) => {
            releaseFirstReconcile = r;
          });
          firstCtxCurrentAtCommit = ctx.isPortCurrent();
          if (!ctx.isPortCurrent()) {
            return;
          }
          committed.push(`gen_${helloAck.hostGeneration}`);
        } else {
          expect(ctx.isPortCurrent()).toBe(true);
          committed.push(`gen_${helloAck.hostGeneration}`);
        }
      },
    });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    ports[0]!.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await enteredPromise;

    // Disconnect port 0 and reconnect port 1 while port 0's reconcile is still suspended.
    ports[0]!.emitDisconnect();
    await bridge.connect();
    ports[1]!.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_2",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "2",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await flush();

    // Now resume port 0's stale reconcile; ctx.isPortCurrent() must be false!
    releaseFirstReconcile();
    await flush();

    expect(firstCtxCurrentAtCommit).toBe(false);
    expect(committed).toEqual(["gen_2"]);
    expect(bridge.getState()).toBe("READY");
    expect(bridge.getHostConnectionId()).toBe("conn_2");
  });

  it("defers resume_sessions_request until RECONCILING finishes while keeping ping unblocked", async () => {
    const port = createFakePort();
    let releaseReconcile!: () => void;
    let reconcileEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      reconcileEntered = r;
    });
    const observed: Array<{ kind: string; state: string }> = [];

    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onReconcile: async () => {
        reconcileEntered();
        await new Promise<void>((r) => {
          releaseReconcile = r;
        });
      },
      onEnvelope: (env) => {
        observed.push({ kind: env.kind, state: bridge.getState() });
        if (env.kind === "ping") {
          return { v: 1, kind: "pong", id: env.id, timestampMs: Date.now() };
        }
        return null;
      },
    });

    await bridge.connect();
    const hello = port.sent[0] as { clientVersion: string };
    expect(hello.clientVersion).toBe("0.1.8");

    const id = bridge.getIdentity()!;
    port.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await enteredPromise;
    expect(bridge.getState()).toBe("RECONCILING");

    // Queue resume_sessions_request AND ping while RECONCILING.
    port.emitMessage({
      v: 1,
      kind: "resume_sessions_request",
      id: "res_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      claims: [{ session: "sess_1", resumeCredential: "a".repeat(64) }],
    });
    port.emitMessage({
      v: 1,
      kind: "ping",
      id: "ping_mid",
      timestampMs: Date.now(),
    });
    await flush();

    // ping MUST have run immediately during RECONCILING; resume_sessions_request MUST wait.
    expect(observed).toEqual([{ kind: "ping", state: "RECONCILING" }]);

    // Now finish reconcile -> resume_sessions_request runs in READY.
    releaseReconcile();
    await flush();
    expect(observed).toEqual([
      { kind: "ping", state: "RECONCILING" },
      { kind: "resume_sessions_request", state: "READY" },
    ]);
  });

  it("drops queued resume_sessions_request if onReconcile fails mid-barrier", async () => {
    const port = createFakePort();
    let rejectReconcile!: (err: Error) => void;
    let reconcileEntered!: () => void;
    const enteredPromise = new Promise<void>((r) => {
      reconcileEntered = r;
    });
    const observed: string[] = [];

    const bridge = new NativeBridge({
      runtime: { connectNative: () => port },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onReconcile: async () => {
        reconcileEntered();
        await new Promise<void>((_r, reject) => {
          rejectReconcile = reject;
        });
      },
      onEnvelope: (env) => {
        observed.push(env.kind);
        return null;
      },
    });

    await bridge.connect();
    const id = bridge.getIdentity()!;
    port.emitMessage({
      v: 1,
      kind: "hello_ack",
      connectionId: "conn_1",
      negotiatedVersion: 1,
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      hostGeneration: "1",
      instanceId: "inst_host",
      capabilities: [],
      resumedSessions: [],
    });
    await enteredPromise;

    port.emitMessage({
      v: 1,
      kind: "resume_sessions_request",
      id: "res_fail",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      claims: [{ session: "sess_1", resumeCredential: "b".repeat(64) }],
    });
    await flush();

    rejectReconcile(new Error("reconcile boom"));
    await flush();
    expect(observed).toEqual([]);
    expect(bridge.getState()).toBe("DISCONNECTED");
  });
});
