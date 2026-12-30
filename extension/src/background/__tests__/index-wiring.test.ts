import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Envelope, Settings } from "../../shared/generated/protocol.js";
import { createApprovalStore } from "../approval-store.js";
import { createHumanHandoffManager } from "../human-handoff.js";
import {
  APPROVAL_EXPIRY_ALARM_NAME,
  APPROVALS_STORAGE_KEY,
  HANDOFF_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
} from "../m4-constants.js";
import { PAUSE_STORAGE_KEY } from "../min-policy.js";
import { PROFILE_SYNC_PING_PREFIX, type NativePortLike } from "../native-bridge.js";
import { TabScheduler } from "../tab-scheduler.js";

function createMemoryStorage(initial?: Record<string, unknown>) {
  const data = new Map<string, unknown>();
  if (initial) {
    for (const [k, v] of Object.entries(initial)) {
      data.set(k, structuredClone(v));
    }
  }
  return {
    data,
    setAccessLevel: vi.fn(async () => undefined),
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
      if (keys === undefined || keys === null) {
        return Object.fromEntries([...data.entries()].map(([k, v]) => [k, structuredClone(v)]));
      }
      if (typeof keys === "string") {
        return data.has(keys) ? { [keys]: structuredClone(data.get(keys)) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (data.has(k)) out[k] = structuredClone(data.get(k));
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = data.has(k) ? structuredClone(data.get(k)) : def;
      }
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) data.delete(k);
    }),
  };
}

interface FakeChromeHarness {
  localStorage: ReturnType<typeof createMemoryStorage>;
  sessionStorage: ReturnType<typeof createMemoryStorage>;
  posted: unknown[];
  disconnected: boolean;
  emitNativeMessage: (msg: unknown) => void;
  emitNativeDisconnect: () => void;
  emitCdpEvent: (
    source: chrome.debugger.DebuggerSession,
    method: string,
    params?: unknown,
  ) => void;
  emitCommand: (cmd: string) => void;
  emitAlarm: (name: string) => void;
  emitTabRemoved: (tabId: number) => void;
  emitWebNavCommitted: (
    details: Partial<chrome.webNavigation.WebNavigationTransitionCallbackDetails> & {
      tabId: number;
      frameId: number;
      url: string;
    },
  ) => void;
  sendUiMessage: (msg: Record<string, unknown>) => Promise<{
    ok: boolean;
    state?: {
      connected: boolean;
      paused: boolean;
      emergencyStopLatched: boolean;
      settings: Settings;
      pendingApprovals?: Array<{ approvalId: string; commandName: string }>;
      openHandoffs: Array<{
        tabId: number;
        handoffId: string;
        state: string;
        drainUnresolved?: boolean;
        approvalId?: string;
      }>;
      controlledTabs: Array<{ tabId: number }>;
    };
    error?: string;
  }>;
  sendNativeAndWaitResponse: (env: Envelope) => Promise<Extract<Envelope, { kind: "response" }>>;
  makePostThrowOnce: (err: Error) => void;
  setBlockedDomain: (domain: string) => void;
  scriptingExecute: ReturnType<typeof vi.fn>;
  tabs: Map<number, chrome.tabs.Tab>;
  debuggerSendCommand: ReturnType<typeof vi.fn>;
  readyPromise: () => Promise<void>;
  getPortCount: () => number;
  getPort: () => NativePortLike | null;
}

const EXT_ID = "testextensionid0123456789abcdef";

function installFakeChrome(options: {
  initialLocal?: Record<string, unknown>;
  initialSession?: Record<string, unknown>;
  initialTabs?: chrome.tabs.Tab[];
  postFailOnMatch?: (msg: unknown) => boolean;
} = {}): FakeChromeHarness {
  const localStorage = createMemoryStorage(options.initialLocal);
  const sessionStorage = createMemoryStorage(options.initialSession);
  const tabs = new Map<number, chrome.tabs.Tab>();
  for (const t of options.initialTabs ?? []) {
    if (typeof t.id === "number") tabs.set(t.id, { ...t });
  }

  const runtimeMessageListeners: Array<
    (msg: unknown, sender: chrome.runtime.MessageSender, sendResponse: (res?: unknown) => void) => boolean | void
  > = [];
  const webNavCommittedListeners: Array<
    (details: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => void
  > = [];
  const cdpEventListeners: Array<
    (source: chrome.debugger.DebuggerSession, method: string, params?: unknown) => void
  > = [];
  const cdpDetachListeners: Array<
    (source: chrome.debugger.Debuggee, reason: string) => void
  > = [];
  const commandListeners: Array<(cmd: string) => void> = [];
  const alarmListeners: Array<(alarm: chrome.alarms.Alarm) => void> = [];
  const tabRemovedListeners: Array<(tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void> = [];

  const posted: unknown[] = [];
  let disconnected = false;
  let portCount = 0;
  let currentPort: NativePortLike | null = null;
  let portMsgListeners: Array<(msg: unknown) => void> = [];
  let portDisconnectListeners: Array<() => void> = [];
  let throwNextPost: Error | null = null;
  const responseWaiters = new Map<string, (env: Extract<Envelope, { kind: "response" }>) => void>();

  const scriptingExecute = vi.fn(async () => [{ result: true }]);
  const debuggerSendCommand = vi.fn(async (_target: unknown, method: string) => {
    if (method === "Page.getFrameTree") {
      return {
        frameTree: {
          frame: { id: "F_ROOT", url: "https://allowed.example/" },
          childFrames: [],
        },
      };
    }
    return {};
  });

  const makePort = (): NativePortLike => {
    portCount += 1;
    portMsgListeners = [];
    portDisconnectListeners = [];
    disconnected = false;
    const port: NativePortLike = {
      postMessage(msg: unknown) {
        if (throwNextPost) {
          const err = throwNextPost;
          throwNextPost = null;
          throw err;
        }
        if (options.postFailOnMatch?.(msg)) {
          throw new Error("Simulated port write failure");
        }
        posted.push(msg);
        if (
          msg &&
          typeof msg === "object" &&
          (msg as { kind?: string }).kind === "response"
        ) {
          const resp = msg as Extract<Envelope, { kind: "response" }>;
          const waiter = responseWaiters.get(resp.id);
          if (waiter) {
            responseWaiters.delete(resp.id);
            waiter(resp);
          }
        }
      },
      disconnect() {
        disconnected = true;
        for (const cb of [...portDisconnectListeners]) cb();
      },
      onMessage: {
        addListener: (cb) => portMsgListeners.push(cb),
        removeListener: (cb) => {
          portMsgListeners = portMsgListeners.filter((x) => x !== cb);
        },
      },
      onDisconnect: {
        addListener: (cb) => portDisconnectListeners.push(cb),
        removeListener: (cb) => {
          portDisconnectListeners = portDisconnectListeners.filter((x) => x !== cb);
        },
      },
    };
    currentPort = port;
    return port;
  };

  const chromeStub = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
      getManifest: () => ({ version: "0.1.0" }),
      getContexts: vi.fn(async () => [
        {
          contextType: "SIDE_PANEL",
          documentUrl: `chrome-extension://${EXT_ID}/sidepanel.html`,
          documentId: "doc_sp_1",
          tabId: -1,
        },
      ]),
      connectNative: vi.fn(() => makePort()),
      sendMessage: vi.fn(async () => undefined),
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onMessage: {
        addListener: (cb: (typeof runtimeMessageListeners)[number]) => {
          runtimeMessageListeners.push(cb);
        },
      },
    },
    storage: {
      local: localStorage,
      session: sessionStorage,
    },
    alarms: {
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => true),
      onAlarm: {
        addListener: (cb: (typeof alarmListeners)[number]) => alarmListeners.push(cb),
      },
    },
    tabs: {
      get: vi.fn(async (tabId: number) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error(`Tab ${tabId} not found`);
        return { ...t };
      }),
      query: vi.fn(async () => [...tabs.values()].map((t) => ({ ...t }))),
      create: vi.fn(async (props: chrome.tabs.CreateProperties) => {
        const id = 100 + tabs.size + 1;
        const tab: chrome.tabs.Tab = {
          id,
          index: 0,
          windowId: props.windowId ?? 1,
          active: props.active ?? false,
          pinned: false,
          highlighted: false,
          incognito: false,
          selected: false,
          discarded: false,
          autoDiscardable: true,
          groupId: -1,
          url: props.url ?? "about:blank",
          title: "New",
          frozen: false,
          lastAccessed: Date.now(),
        };
        tabs.set(id, tab);
        return { ...tab };
      }),
      update: vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error("not found");
        const next = { ...t, ...(props.url ? { url: props.url } : {}) };
        tabs.set(tabId, next);
        return { ...next };
      }),
      remove: vi.fn(async (ids: number | number[]) => {
        for (const id of Array.isArray(ids) ? ids : [ids]) tabs.delete(id);
      }),
      reload: vi.fn(async () => undefined),
      goBack: vi.fn(async () => undefined),
      goForward: vi.fn(async () => undefined),
      sendMessage: vi.fn(async () => undefined),
      onRemoved: {
        addListener: (cb: (typeof tabRemovedListeners)[number]) => {
          tabRemovedListeners.push(cb);
        },
        removeListener: (cb: (typeof tabRemovedListeners)[number]) => {
          const idx = tabRemovedListeners.indexOf(cb);
          if (idx >= 0) tabRemovedListeners.splice(idx, 1);
        },
      },
      onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabGroups: {
      update: vi.fn(async () => undefined),
    },
    windows: {
      create: vi.fn(async () => ({ id: 1, tabs: [] })),
      getLastFocused: vi.fn(async () => ({ id: 1 })),
    },
    webNavigation: {
      onCommitted: {
        addListener: (cb: (typeof webNavCommittedListeners)[number]) => {
          webNavCommittedListeners.push(cb);
        },
        removeListener: (cb: (typeof webNavCommittedListeners)[number]) => {
          const idx = webNavCommittedListeners.indexOf(cb);
          if (idx >= 0) webNavCommittedListeners.splice(idx, 1);
        },
      },
      onBeforeNavigate: { addListener: vi.fn(), removeListener: vi.fn() },
      onReferenceFragmentUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onHistoryStateUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onErrorOccurred: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    debugger: {
      attach: vi.fn(async () => undefined),
      detach: vi.fn(async () => undefined),
      sendCommand: debuggerSendCommand,
      getTargets: vi.fn(async () =>
        [...tabs.values()].map((t) => ({ id: `t_${t.id}`, tabId: t.id, type: "page", attached: false })),
      ),
      onEvent: {
        addListener: (cb: (typeof cdpEventListeners)[number]) => cdpEventListeners.push(cb),
        removeListener: vi.fn(),
      },
      onDetach: {
        addListener: (cb: (typeof cdpDetachListeners)[number]) => cdpDetachListeners.push(cb),
        removeListener: vi.fn(),
      },
    },
    scripting: {
      executeScript: scriptingExecute,
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    },
    notifications: {
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => undefined),
    },
    downloads: {
      onCreated: { addListener: vi.fn() },
      onChanged: { addListener: vi.fn() },
    },
    commands: {
      onCommand: {
        addListener: (cb: (typeof commandListeners)[number]) => commandListeners.push(cb),
      },
    },
    extension: {
      isAllowedFileSchemeAccess: vi.fn(async () => true),
    },
  };

  (globalThis as Record<string, unknown>).chrome = chromeStub;

  const sendUiMessage: FakeChromeHarness["sendUiMessage"] = (msg) =>
    new Promise((resolve) => {
      const sender: chrome.runtime.MessageSender = {
        id: EXT_ID,
        url: `chrome-extension://${EXT_ID}/sidepanel.html`,
        origin: `chrome-extension://${EXT_ID}`,
        documentId: "doc_sp_1",
      };
      for (const cb of runtimeMessageListeners) {
        cb(msg, sender, (res) => resolve(res as Awaited<ReturnType<FakeChromeHarness["sendUiMessage"]>>));
      }
    });

  const emitNativeMessage = (msg: unknown) => {
    for (const cb of [...portMsgListeners]) cb(msg);
  };

  const emitNativeDisconnect = () => {
    disconnected = true;
    for (const cb of [...portDisconnectListeners]) cb();
  };

  const sendNativeAndWaitResponse = (env: Envelope) =>
    new Promise<Extract<Envelope, { kind: "response" }>>((resolve) => {
      if (env.kind === "request" || env.kind === "upload_dispatch") {
        responseWaiters.set(env.id, resolve);
      }
      emitNativeMessage(env);
    });

  const readyPromise = async () => {
    await vi.waitFor(() => {
      expect(
        posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello"),
      ).toBe(true);
    });
    const hello = posted.find(
      (m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello",
    ) as { profileId: string; browserSessionId: string };
    emitNativeMessage({
      v: 1,
      kind: "hello_ack",
      negotiatedVersion: 1,
      connectionId: "conn_host",
      hostGeneration: "1",
      instanceId: "inst_host",
      profileId: hello.profileId,
      browserSessionId: hello.browserSessionId,
      capabilities: ["broker.v1"],
      resumedSessions: [],
      stagingRoot: "/stage",
    });
    await vi.waitFor(() => {
      expect(
        posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "ping"),
      ).toBe(true);
    });
    const ping = posted.find(
      (m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "ping",
    ) as { id: string };
    emitNativeMessage({ v: 1, kind: "pong", id: ping.id, timestampMs: Date.now() });
    await new Promise((r) => setTimeout(r, 15));
  };

  return {
    localStorage,
    sessionStorage,
    posted,
    get disconnected() {
      return disconnected;
    },
    emitNativeMessage,
    emitNativeDisconnect,
    emitCdpEvent(source, method, params) {
      for (const cb of [...cdpEventListeners]) cb(source, method, params);
    },
    emitCommand(cmd) {
      for (const cb of [...commandListeners]) cb(cmd);
    },
    emitAlarm(name) {
      for (const cb of [...alarmListeners]) {
        cb({ name, scheduledTime: Date.now(), persistAcrossSessions: false });
      }
    },
    emitTabRemoved(tabId) {
      tabs.delete(tabId);
      for (const cb of [...tabRemovedListeners]) {
        cb(tabId, { windowId: 1, isWindowClosing: false });
      }
    },
    emitWebNavCommitted(details) {
      for (const cb of [...webNavCommittedListeners]) {
        cb({
          timeStamp: Date.now(),
          transitionType: "link",
          transitionQualifiers: [],
          processId: 1,
          documentId: "d1",
          documentLifecycle: "active",
          frameType: "outermost_frame",
          ...details,
        } as chrome.webNavigation.WebNavigationTransitionCallbackDetails);
      }
    },
    sendUiMessage,
    sendNativeAndWaitResponse,
    makePostThrowOnce(err: Error) {
      throwNextPost = err;
    },
    setBlockedDomain(domain: string) {
      void sendUiMessage({
        type: "ui.settings_update",
        settings: { domainRules: { allow: [], block: [domain] } },
      });
    },
    scriptingExecute,
    tabs,
    debuggerSendCommand,
    readyPromise,
    getPortCount: () => portCount,
    getPort: () => currentPort,
  };
}

function makeTab(id: number, url = "https://allowed.example/"): chrome.tabs.Tab {
  return {
    id,
    index: 0,
    windowId: 1,
    active: true,
    pinned: false,
    highlighted: false,
    incognito: false,
    selected: false,
    discarded: false,
    autoDiscardable: true,
    groupId: -1,
    url,
    title: "Test Tab",
    frozen: false,
    lastAccessed: Date.now(),
  };
}

async function flushMicrotasks(ticks = 5): Promise<void> {
  for (let i = 0; i < ticks; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("index.ts real MV3 service-worker wiring (M4 R2)", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).chrome;
  });

  it("(a) Pause -> Resume x2 -> Pause leaves paused: true and denies reads with PAUSED_BY_USER", async () => {
    const harness = installFakeChrome({ initialTabs: [makeTab(10)] });
    await import("../index.js");
    await harness.readyPromise();

    // Claim tab 10 so we can issue a read.
    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "c1",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 10 } },
    });
    expect(claim.body.status).toBe("ok");

    // Pause -> Resume -> Resume -> Pause.
    const p1 = await harness.sendUiMessage({ type: "ui.pause", reason: "first_pause" });
    expect(p1.ok).toBe(true);
    expect(p1.state?.paused).toBe(true);

    const r1 = await harness.sendUiMessage({ type: "ui.resume" });
    expect(r1.ok).toBe(true);
    expect(r1.state?.paused).toBe(false);

    const r2 = await harness.sendUiMessage({ type: "ui.resume" });
    expect(r2.ok).toBe(true);
    expect(r2.state?.paused).toBe(false);

    const p2 = await harness.sendUiMessage({ type: "ui.pause", reason: "second_pause" });
    expect(p2.ok).toBe(true);
    expect(p2.state?.paused).toBe(true);

    const readRes = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "snap1",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 10 } },
    });
    expect(readRes.body.status).toBe("error");
    if (readRes.body.status === "error") {
      expect(readRes.body.error.code).toBe("PAUSED_BY_USER");
    }
  });

  it("(b) Persisted paused: true -> SW restart -> Resume -> Pause keeps epoch synchronized", async () => {
    const harness = installFakeChrome({
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "persisted_from_prev_sw" },
      },
      initialTabs: [makeTab(11)],
    });
    await import("../index.js");
    await harness.readyPromise();

    const s0 = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(s0.ok).toBe(true);
    expect(s0.state?.paused).toBe(true);

    const resumed = await harness.sendUiMessage({ type: "ui.resume" });
    expect(resumed.ok).toBe(true);
    expect(resumed.state?.paused).toBe(false);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(false);

    const pausedAgain = await harness.sendUiMessage({ type: "ui.pause", reason: "post_restart_pause" });
    expect(pausedAgain.ok).toBe(true);
    expect(pausedAgain.state?.paused).toBe(true);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(true);
  });

  it("(c) Emergency Stop persists paused: true across SW restart", async () => {
    const h1 = installFakeChrome({ initialTabs: [makeTab(12)] });
    await import("../index.js");
    await h1.readyPromise();

    const stopRes = await h1.sendUiMessage({ type: "ui.emergency_stop", reason: "panic" });
    expect(stopRes.ok).toBe(true);
    expect(stopRes.state?.paused).toBe(true);
    expect(stopRes.state?.emergencyStopLatched).toBe(true);
    expect((h1.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(true);

    // Simulate SW restart with the exact persisted storage snapshot.
    const persistedSession = Object.fromEntries(h1.sessionStorage.data.entries());
    const persistedLocal = Object.fromEntries(h1.localStorage.data.entries());
    vi.resetModules();

    const h2 = installFakeChrome({
      initialLocal: persistedLocal,
      initialSession: persistedSession,
      initialTabs: [makeTab(12)],
    });
    await import("../index.js");
    await h2.readyPromise();

    const afterRestart = await h2.sendUiMessage({ type: "ui.get_state" });
    expect(afterRestart.ok).toBe(true);
    expect(afterRestart.state?.paused).toBe(true);
  });

  it("(d) Real TabScheduler + HumanHandoff past drain ceiling retains handoff_pending/drainUnresolved, rejects resolveFromUi, and transitions once incumbent settles", async () => {
    const store = new Map<string, unknown>();
    const storage = {
      async get(keys?: string | string[] | Record<string, unknown> | null) {
        if (typeof keys === "string") return store.has(keys) ? { [keys]: store.get(keys) } : {};
        return Object.fromEntries(store.entries());
      },
      async set(items: Record<string, unknown>) {
        for (const [k, v] of Object.entries(items)) store.set(k, structuredClone(v));
      },
    };
    const cdp = {
      sendCommand: vi.fn(async () => ({})),
      onEvent: vi.fn(() => () => undefined),
      onDetach: vi.fn(() => () => undefined),
      isAttached: () => true,
      getAttachmentGeneration: () => "1",
    };
    const attachmentCoordinator = {
      getReadiness: () => "fully_prepared" as const,
      getAttachmentGeneration: () => "1",
      getPhysicalAttachId: () => "phys_1",
      registerUser: () => ({ id: "u1", release: vi.fn() }),
      ensureFullyPrepared: async () => ({ attachmentGeneration: "1", physicalAttachId: "phys_1" }),
      ensureDialogObservable: async () => ({ attachmentGeneration: "1", physicalAttachId: "phys_1" }),
      subscribePhysicalLifecycle: () => () => undefined,
      isRecoveryEligible: () => true,
      countOtherUsers: () => 0,
      hasDialog: () => false,
    };
    const dialogCoordinator = {
      hasActiveDialog: () => false,
      getActiveDialog: () => null,
      subscribeDialogOpening: () => () => undefined,
      waitForDialogState: async () => null,
    };

    const holder: { handoff?: ReturnType<typeof createHumanHandoffManager> } = {};
    const scheduler = new TabScheduler({
      cdp: cdp as never,
      attachmentCoordinator: attachmentCoordinator as never,
      dialogCoordinator: dialogCoordinator as never,
      isTabBlocked: (tabId) => holder.handoff?.getTabState(tabId) === "waiting_for_human",
      isAdmissionBlocked: (tabId) => holder.handoff?.isAdmissionBlocked(tabId) ?? false,
      getTabAuthorityRevision: (tabId) => holder.handoff?.getTabAuthorityRevision(tabId) ?? 0,
    });

    const approvalStore = createApprovalStore({ storage });
    const handoffRef = createHumanHandoffManager({
      storage,
      drainCeilingMs: 30,
      getPendingApprovalCount: () => approvalStore.listPendingForUi().length,
      drainTab: (tabId) => scheduler.waitUntilHandoffDrained(tabId),
    });
    holder.handoff = handoffRef;
    await handoffRef.ensureInit();

    let finishIncumbent!: () => void;
    const incumbentStarted = new Promise<void>((resolve) => {
      void scheduler.runNormalLane(
        20,
        {
          tabId: 20,
          session: "s1",
          ownerConnectionId: "c1",
          clientSessionId: "client_a",
          leaseGeneration: "1",
          documentGeneration: "1",
          resumeCredential: "rc",
        },
        Date.now() + 5_000,
        new AbortController().signal,
        async () => {
          resolve();
          await new Promise<void>((r) => {
            finishIncumbent = r;
          });
          return "ok";
        },
      );
    });
    await incumbentStarted;

    const handoffPromise = handoffRef.requestHuman({
      env: {
        v: 1,
        kind: "request",
        id: "h1",
        clientSessionId: "client_a",
        connectionId: "c1",
        session: "s1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_request_human",
          params: { tabId: 20, reason: "MFA", prompt: "Enter code", timeoutMs: 2_000 },
        },
      },
      params: { tabId: 20, reason: "MFA", prompt: "Enter code", timeoutMs: 2_000 },
      lease: {
        tabId: 20,
        session: "s1",
        ownerConnectionId: "c1",
        clientSessionId: "client_a",
        leaseGeneration: "1",
        documentGeneration: "1",
        resumeCredential: "rc",
      },
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
    });

    await vi.waitFor(() => {
      const open = handoffRef.getOpenHandoff(20);
      expect(open?.state).toBe("handoff_pending");
      expect(open?.drainUnresolved).toBe(true);
    });

    const openPending = handoffRef.getOpenHandoff(20)!;
    const premature = await handoffRef.resolveFromUi({
      tabId: 20,
      handoffId: openPending.handoffId,
      status: "completed",
    });
    expect(premature).toBe(false);
    expect(handoffRef.getOpenHandoff(20)?.state).toBe("handoff_pending");

    // Settle incumbent -> transitions to waiting_for_human cleanly.
    finishIncumbent();
    await vi.waitFor(() => {
      const open = handoffRef.getOpenHandoff(20);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.drainUnresolved).toBe(false);
    });

    const resolved = await handoffRef.resolveFromUi({
      tabId: 20,
      handoffId: openPending.handoffId,
      status: "completed",
      note: "Done",
    });
    expect(resolved).toBe(true);
    const out = await handoffPromise;
    expect(out.status).toBe("completed");
    scheduler.dispose();
  });

  it("(e) SW restart during waiting_for_human restores humanControlActive and suppresses networkBuffer capture", async () => {
    const tabId = 25;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          version: 1,
          byTab: {
            [String(tabId)]: {
              authorityRevision: 3,
              open: {
                handoffId: "ho_restart_1",
                tabId,
                clientSessionId: "client_a",
                reason: "Login",
                prompt: "Sign in",
                state: "waiting_for_human",
                authorityRevision: 3,
                createdAtMs: Date.now() - 5_000,
                expiresAtMs: Date.now() + 60_000,
                drainUnresolved: false,
              },
            },
          },
        },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    // Verify handoff restored.
    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(st.state?.openHandoffs.some((h) => h.tabId === tabId && h.state === "waiting_for_human")).toBe(true);

    // Emit network event on the waiting_for_human tab; must be suppressed.
    harness.emitCdpEvent({ tabId }, "Network.requestWillBeSent", {
      requestId: "r_suppressed",
      frameId: "F_ROOT",
      request: { url: "https://allowed.example/secret-during-human", method: "POST" },
      timestamp: 100,
    });
    harness.emitCdpEvent({ tabId }, "Network.loadingFinished", {
      requestId: "r_suppressed",
      timestamp: 101,
    });

    // Emit a read on the tab — must be blocked with PAUSED_BY_USER (not even returning captured traffic).
    const readRes = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net1",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(readRes.body.status).toBe("error");
    if (readRes.body.status === "error") {
      expect(["PAUSED_BY_USER", "TAB_NOT_CONTROLLED"]).toContain(readRes.body.error.code);
    }

    // Complete handoff and claim the tab; suppressed network event must NOT appear.
    const open = st.state!.openHandoffs.find((h) => h.tabId === tabId)!;
    const resDone = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: open.handoffId,
      status: "completed",
    });
    expect(resDone.ok).toBe(true);

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_25",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const netAfter = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net_after",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(netAfter.body.status).toBe("ok");
    if (netAfter.body.status === "ok" && netAfter.body.result.tool === "browser_network") {
      expect(
        netAfter.body.result.data.entries.some((e) => e.url.includes("secret-during-human")),
      ).toBe(false);
    }
  });

  it("(f) Failed ProfileUpdated emission aborts onReconcile before pingBarrier/READY; success sends profile-correlated ping", async () => {
    // Failure path: drop profile.updated -> must NOT send ping or stay connected.
    const hFail = installFakeChrome({
      postFailOnMatch: (msg) =>
        typeof msg === "object" &&
        msg !== null &&
        (msg as { kind?: string; event?: { type?: string } }).kind === "event" &&
        (msg as { event?: { type?: string } }).event?.type === "profile.updated",
    });
    await import("../index.js");
    await vi.waitFor(() => {
      expect(
        hFail.posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello"),
      ).toBe(true);
    });
    const helloFail = hFail.posted.find(
      (m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello",
    ) as { profileId: string; browserSessionId: string };
    hFail.emitNativeMessage({
      v: 1,
      kind: "hello_ack",
      negotiatedVersion: 1,
      connectionId: "conn_h1",
      hostGeneration: "1",
      instanceId: "inst_h1",
      profileId: helloFail.profileId,
      browserSessionId: helloFail.browserSessionId,
      capabilities: ["broker.v1"],
      resumedSessions: [],
      stagingRoot: "/stage",
    });
    await flushMicrotasks(8);
    expect(
      hFail.posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "ping"),
    ).toBe(false);
    expect(hFail.disconnected).toBe(true);

    // Success path: profile.updated seq matches ping_sync_profile_<seq>_...
    vi.resetModules();
    const hOk = installFakeChrome();
    await import("../index.js");
    await vi.waitFor(() => {
      expect(
        hOk.posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello"),
      ).toBe(true);
    });
    const helloOk = hOk.posted.find(
      (m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "hello",
    ) as { profileId: string; browserSessionId: string };
    hOk.emitNativeMessage({
      v: 1,
      kind: "hello_ack",
      negotiatedVersion: 1,
      connectionId: "conn_h2",
      hostGeneration: "2",
      instanceId: "inst_h2",
      profileId: helloOk.profileId,
      browserSessionId: helloOk.browserSessionId,
      capabilities: ["broker.v1"],
      resumedSessions: [],
      stagingRoot: "/stage",
    });
    await vi.waitFor(() => {
      expect(
        hOk.posted.some((m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "ping"),
      ).toBe(true);
    });
    const profileEv = hOk.posted.find(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        (m as { kind?: string; event?: { type?: string } }).kind === "event" &&
        (m as { event?: { type?: string } }).event?.type === "profile.updated",
    ) as { seq: string };
    const pingEv = hOk.posted.find(
      (m) => typeof m === "object" && m !== null && (m as { kind?: string }).kind === "ping",
    ) as { id: string };
    expect(profileEv).toBeDefined();
    expect(pingEv.id.startsWith(`${PROFILE_SYNC_PING_PREFIX}${profileEv.seq}_`)).toBe(true);
  });

  it("(g) lastKnownTopFrameByTab blocks telemetry immediately on blocked Page.frameNavigated and webNavigation.onCommitted", async () => {
    const tabId = 33;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness.readyPromise();

    // Block target domain.
    const upd = await harness.sendUiMessage({
      type: "ui.settings_update",
      settings: { domainRules: { allow: [], block: ["blocked.example"] } },
    });
    expect(upd.ok).toBe(true);

    // Claim tab and enable console capture so framesById is populated with allowed.example.
    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_33",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const initConsole = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_init",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(initConsole.body.status).toBe("ok");

    // 1. CDP Page.frameNavigated to blocked.example followed IMMEDIATELY (synchronously, before microtasks!)
    //    by a console event on the same top frameId.
    harness.emitCdpEvent({ tabId }, "Page.frameNavigated", {
      frame: { id: "F_ROOT", url: "https://blocked.example/secret" },
    });
    harness.emitCdpEvent({ tabId }, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ type: "string", value: "LEAK_ON_CDP_NAV" }],
      timestamp: 10,
      stackTrace: { callFrames: [{ url: "https://blocked.example/app.js", functionName: "", scriptId: "1", lineNumber: 1, columnNumber: 1 }] },
    });
    harness.emitCdpEvent({ tabId }, "Log.entryAdded", {
      entry: {
        source: "javascript",
        level: "info",
        text: "LEAK_LOG_ON_CDP_NAV",
        timestamp: 11,
        url: "https://blocked.example/app.js",
      },
    });
    await flushMicrotasks();

    // 2. Navigate back to allowed, then fire webNavigation.onCommitted to blocked.example
    //    synchronously followed by a Log.entryAdded event (before async handleTopFrameCommitted!).
    harness.emitCdpEvent({ tabId }, "Page.frameNavigated", {
      frame: { id: "F_ROOT", url: "https://allowed.example/ok" },
    });
    harness.emitWebNavCommitted({
      tabId,
      frameId: 0,
      url: "https://blocked.example/webnav-secret",
    });
    harness.emitCdpEvent({ tabId }, "Log.entryAdded", {
      entry: {
        source: "javascript",
        level: "info",
        text: "LEAK_ON_WEBNAV_COMMIT",
        timestamp: 12,
        url: "https://blocked.example/webnav.js",
      },
    });
    await flushMicrotasks();

    const conRes = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_check",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(conRes.body.status).toBe("ok");
    if (conRes.body.status === "ok" && conRes.body.result.tool === "browser_console") {
      const joined = conRes.body.result.data.entries.map((e) => e.text?.content ?? "").join("\n");
      expect(joined).not.toContain("LEAK_ON_CDP_NAV");
      expect(joined).not.toContain("LEAK_LOG_ON_CDP_NAV");
      expect(joined).not.toContain("LEAK_ON_WEBNAV_COMMIT");
    }
  });

  it("(h) linked requireApproval handoff recovers after expiry, top-frame navigation, Pause, and SW restart during handoff_pending", async () => {
    const tabId = 41;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_41",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // 1. Top-frame navigation MUST NOT invalidate linked approval grant; Approve succeeds.
    const handoffNav = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_nav",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Login", prompt: "Sign in", requireApproval: true, timeoutMs: 8_000 },
      },
    });
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(st.state?.openHandoffs.find((h) => h.tabId === tabId)?.state).toBe("waiting_for_human");
      expect((st.state?.openHandoffs.find((h) => h.tabId === tabId) as { approvalId?: string } | undefined)?.approvalId).toBeTruthy();
    });
    harness.emitCdpEvent({ tabId }, "Page.frameNavigated", {
      frame: { id: "F_ROOT", url: "https://allowed.example/after-login" },
    });
    await flushMicrotasks();

    const stNav = await harness.sendUiMessage({ type: "ui.get_state" });
    const hoNav = stNav.state!.openHandoffs.find((h) => h.tabId === tabId)! as unknown as {
      handoffId: string;
      approvalId: string;
    };
    const approveNav = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: hoNav.approvalId,
    });
    expect(approveNav.ok).toBe(true);
    const navResp = await handoffNav;
    expect(navResp.body.status).toBe("ok");
    if (navResp.body.status === "ok" && navResp.body.result.tool === "browser_request_human") {
      expect(navResp.body.result.data.status).toBe("approved");
    }

    // 2. Pause invalidates linked grant: Approve fails closed, Reject clears handoff cleanly.
    const handoffPause = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_pause",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
      },
    });
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect((st.state?.openHandoffs.find((h) => h.tabId === tabId) as { approvalId?: string } | undefined)?.approvalId).toBeTruthy();
    });
    await harness.sendUiMessage({ type: "ui.pause", reason: "operator_pause" });
    await harness.sendUiMessage({ type: "ui.resume" });

    const stPause = await harness.sendUiMessage({ type: "ui.get_state" });
    const hoPause = stPause.state!.openHandoffs.find((h) => h.tabId === tabId)! as unknown as {
      handoffId: string;
      approvalId: string;
    };
    const approveInvalidated = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: hoPause.handoffId,
      status: "approved",
    });
    expect(approveInvalidated.ok).toBe(false);

    const rejectInvalidated = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: hoPause.handoffId,
      status: "rejected",
      note: "Dismiss invalidated",
    });
    expect(rejectInvalidated.ok).toBe(true);
    const pauseResp = await handoffPause;
    expect(pauseResp.body.status).toBe("ok");
    if (pauseResp.body.status === "ok" && pauseResp.body.result.tool === "browser_request_human") {
      expect(pauseResp.body.result.data.status).toBe("rejected");
    }

    // 3. Expired linked grant: Approve fails closed, Reject clears handoff cleanly.
    const handoffExp = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_exp",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Short TTL", prompt: "Act fast", requireApproval: true, timeoutMs: 1_000 },
      },
    });
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect((st.state?.openHandoffs.find((h) => h.tabId === tabId) as { approvalId?: string } | undefined)?.approvalId).toBeTruthy();
    });
    const expResp = await handoffExp;
    expect(expResp.body.status).toBe("ok");
    if (expResp.body.status === "ok" && expResp.body.result.tool === "browser_request_human") {
      expect(expResp.body.result.data.status).toBe("timed_out");
    }
    const stExp = await harness.sendUiMessage({ type: "ui.get_state" });
    const hoExp = stExp.state!.openHandoffs.find((h) => h.tabId === tabId)! as unknown as {
      handoffId: string;
      approvalId: string;
    };
    const approveExpired = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: hoExp.approvalId,
    });
    expect(approveExpired.ok).toBe(false);
    const rejectExpired = await harness.sendUiMessage({
      type: "ui.reject",
      approvalId: hoExp.approvalId,
      reason: "Expired",
    });
    expect(rejectExpired.ok).toBe(true);
    const stAfterExp = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(stAfterExp.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);

    // 4. SW restart during handoff_pending promotes to waiting_for_human; ui.approve/ui.reject while pending rejected without mutating grant.
    const persistedSession = Object.fromEntries(harness.sessionStorage.data.entries());
    const persistedLocal = Object.fromEntries(harness.localStorage.data.entries());
    const linkedApprovalId = "appr_pending_drain_test";
    persistedSession[HANDOFF_STORAGE_KEY] = {
      byTab: {
        [String(tabId)]: {
          authorityRevision: 9,
          open: {
            handoffId: "ho_pending_drain",
            tabId,
            clientSessionId: "client_a",
            reason: "Draining",
            prompt: "Wait",
            state: "handoff_pending",
            authorityRevision: 9,
            createdAtMs: Date.now() - 2_000,
            expiresAtMs: Date.now() + 60_000,
            requireApproval: true,
            approvalId: linkedApprovalId,
            drainUnresolved: true,
          },
        },
      },
    };
    vi.resetModules();
    const hRestart = installFakeChrome({
      initialLocal: persistedLocal,
      initialSession: persistedSession,
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await hRestart.readyPromise();

    const stRestart = await hRestart.sendUiMessage({ type: "ui.get_state" });
    const hoRestart = stRestart.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(hoRestart?.state).toBe("waiting_for_human");
    expect(hoRestart?.drainUnresolved).toBe(false);
    // Reject clears even missing/terminal grant.
    const dismiss = await hRestart.sendUiMessage({
      type: "ui.reject",
      approvalId: linkedApprovalId,
      reason: "Cleared post-restart",
    });
    expect(dismiss.ok).toBe(true);
    expect((await hRestart.sendUiMessage({ type: "ui.get_state" })).state?.openHandoffs).toHaveLength(0);
  });

  it("(i) real index.ts ui.approve and ui.reject reject without mutating grant while linked handoff is handoff_pending", async () => {
    const tabId = 42;
    let releaseDrain!: () => void;
    const realSchedulerMod = await vi.importActual<typeof import("../tab-scheduler.js")>(
      "../tab-scheduler.js",
    );
    vi.doMock("../tab-scheduler.js", () => ({
      ...realSchedulerMod,
      TabScheduler: class extends realSchedulerMod.TabScheduler {
        override waitUntilHandoffDrained(): Promise<void> {
          return new Promise<void>((resolve) => {
            releaseDrain = resolve;
          });
        }
      },
    }));
    try {
      const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
      await import("../index.js");
      await harness.readyPromise();

      const claim = await harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "claim_42",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 5_000,
        command: { tool: "browser_tab_claim", params: { tabId } },
      });
      expect(claim.body.status).toBe("ok");

      const handoffPromise = harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "ho_live_pending",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 15_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Draining",
            prompt: "Wait",
            requireApproval: true,
            timeoutMs: 12_000,
          },
        },
      });

      // Wait until the 5s drain ceiling fires, leaving state="handoff_pending" WITH a linked approvalId attached.
      await vi.waitFor(
        async () => {
          const st = await harness.sendUiMessage({ type: "ui.get_state" });
          const ho = st.state?.openHandoffs.find((h) => h.tabId === tabId) as
            | { state: string; drainUnresolved?: boolean; approvalId?: string }
            | undefined;
          expect(ho?.state).toBe("handoff_pending");
          expect(ho?.drainUnresolved).toBe(true);
          expect(ho?.approvalId).toBeTruthy();
        },
        { timeout: 7_500, interval: 100 },
      );

      const stPending = await harness.sendUiMessage({ type: "ui.get_state" });
      const hoPending = stPending.state!.openHandoffs.find((h) => h.tabId === tabId) as unknown as {
        handoffId: string;
        approvalId: string;
      };

      const approveWhilePending = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: hoPending.approvalId,
      });
      expect(approveWhilePending.ok).toBe(false);
      expect(approveWhilePending.error).toContain("draining");

      const rejectWhilePending = await harness.sendUiMessage({
        type: "ui.reject",
        approvalId: hoPending.approvalId,
        reason: "Too early",
      });
      expect(rejectWhilePending.ok).toBe(false);
      expect(rejectWhilePending.error).toContain("draining");

      // Grant MUST still be pending once the drain finally settles, so Approve succeeds cleanly.
      releaseDrain();
      await vi.waitFor(async () => {
        const st = await harness.sendUiMessage({ type: "ui.get_state" });
        expect(st.state?.openHandoffs.find((h) => h.tabId === tabId)?.state).toBe(
          "waiting_for_human",
        );
      });

      const approveAfterDrain = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: hoPending.approvalId,
      });
      expect(approveAfterDrain.ok).toBe(true);

      const handoffResp = await handoffPromise;
      expect(handoffResp.body.status).toBe("ok");
      if (handoffResp.body.status === "ok" && handoffResp.body.result.tool === "browser_request_human") {
        expect(handoffResp.body.result.data.status).toBe("approved");
      }
    } finally {
      releaseDrain?.();
      vi.doUnmock("../tab-scheduler.js");
    }
  }, 15_000);

  it("(j) real Network.responseReceived + loadingFinished without clearing lease is suppressed after SW restart during waiting_for_human", async () => {
    const tabId = 44;
    const h1 = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await h1.readyPromise();

    // Claim tab and enable network capture.
    const claim = await h1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_44",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");
    if (claim.body.status !== "ok" || claim.body.result.tool !== "browser_tab_claim") {
      throw new Error("expected claim ok");
    }
    const leaseInfo = claim.body.result.data.lease;

    const netInit = await h1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net_init_44",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(netInit.body.status).toBe("ok");

    // Persist waiting_for_human while KEEPING the existing lease persisted in storage.
    const persistedSession = Object.fromEntries(h1.sessionStorage.data.entries());
    const persistedLocal = Object.fromEntries(h1.localStorage.data.entries());
    persistedSession[HANDOFF_STORAGE_KEY] = {
      byTab: {
        [String(tabId)]: {
          authorityRevision: 2,
          open: {
            handoffId: "ho_net_restart",
            tabId,
            clientSessionId: "client_a",
            reason: "Login",
            prompt: "Sign in",
            state: "waiting_for_human",
            authorityRevision: 2,
            createdAtMs: Date.now() - 2_000,
            expiresAtMs: Date.now() + 60_000,
            drainUnresolved: false,
          },
        },
      },
    };

    vi.resetModules();
    const h2 = installFakeChrome({
      initialLocal: persistedLocal,
      initialSession: persistedSession,
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await h2.readyPromise();

    // Resume the exact same lease across SW restart (do NOT release or re-claim).
    h2.emitNativeMessage({
      v: 1,
      kind: "resume_sessions_request",
      id: "resume_44",
      clientSessionId: "client_a",
      connectionId: "conn_2",
      claims: [
        {
          session: leaseInfo.sessionHandle,
          resumeCredential: leaseInfo.resumeCredential,
        },
      ],
    });
    await vi.waitFor(() => {
      expect(
        h2.posted.some(
          (m) =>
            typeof m === "object" &&
            m !== null &&
            (m as { kind?: string; id?: string }).kind === "resume_sessions_response" &&
            (m as { id?: string }).id === "resume_44",
        ),
      ).toBe(true);
    });

    // Emit a real network request lifecycle during waiting_for_human; must be suppressed.
    h2.emitCdpEvent({ tabId }, "Network.requestWillBeSent", {
      requestId: "req_during_human",
      frameId: "F_ROOT",
      request: { url: "https://allowed.example/during-human-secret", method: "POST" },
      timestamp: 200,
    });
    h2.emitCdpEvent({ tabId }, "Network.responseReceived", {
      requestId: "req_during_human",
      frameId: "F_ROOT",
      response: { url: "https://allowed.example/during-human-secret", status: 200, statusText: "OK", headers: {}, mimeType: "application/json" },
      timestamp: 201,
    });
    h2.emitCdpEvent({ tabId }, "Network.loadingFinished", {
      requestId: "req_during_human",
      timestamp: 202,
    });
    await flushMicrotasks();

    // Complete handoff WITHOUT releasing or re-claiming the lease!
    const done = await h2.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: "ho_net_restart",
      status: "completed",
    });
    expect(done.ok).toBe(true);

    // Confirm real capture works now on the SAME resumed lease (control check so test cannot false-positive).
    const netEnable = await h2.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net_enable_44",
      clientSessionId: "client_a",
      connectionId: "conn_2",
      session: leaseInfo.sessionHandle,
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(netEnable.body.status).toBe("ok");

    h2.emitCdpEvent({ tabId }, "Network.requestWillBeSent", {
      requestId: "req_after_human",
      frameId: "F_ROOT",
      request: { url: "https://allowed.example/after-human-visible", method: "GET" },
      timestamp: 300,
    });
    h2.emitCdpEvent({ tabId }, "Network.responseReceived", {
      requestId: "req_after_human",
      frameId: "F_ROOT",
      response: { url: "https://allowed.example/after-human-visible", status: 200, statusText: "OK", headers: {}, mimeType: "text/plain" },
      timestamp: 301,
    });
    h2.emitCdpEvent({ tabId }, "Network.loadingFinished", {
      requestId: "req_after_human",
      timestamp: 302,
    });
    await flushMicrotasks();

    const netCheck = await h2.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net_check_44",
      clientSessionId: "client_a",
      connectionId: "conn_2",
      session: leaseInfo.sessionHandle,
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(netCheck.body.status).toBe("ok");
    if (netCheck.body.status === "ok" && netCheck.body.result.tool === "browser_network") {
      const urls = netCheck.body.result.data.entries.map((e) => e.url);
      expect(urls.some((u) => u.includes("during-human-secret"))).toBe(false);
      expect(urls.some((u) => u.includes("after-human-visible"))).toBe(true);
    }
  });

  it("(k) tab-wide denial blocks child frames on blocked top-frame nav and webNavigation.onCommitted with no prior cache entry", async () => {
    const tabId = 46;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    harness.debuggerSendCommand.mockImplementation(async (_target: unknown, method: string) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "F_ROOT", url: "https://allowed.example/" },
            childFrames: [
              { frame: { id: "F_CHILD", parentId: "F_ROOT", url: "https://allowed.example/embed" } },
            ],
          },
        };
      }
      return {};
    });
    await import("../index.js");
    await harness.readyPromise();

    await harness.sendUiMessage({
      type: "ui.settings_update",
      settings: { domainRules: { allow: [], block: ["blocked.example"] } },
    });

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_46",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Populate frame tree with allowed root + allowed child frame.
    const conInit = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_init_46",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(conInit.body.status).toBe("ok");

    // 1. webNavigation.onCommitted with NO prior lastKnownTopFrameByTab entry sets tab-wide denial.
    harness.emitWebNavCommitted({
      tabId,
      frameId: 0,
      url: "https://blocked.example/no-cache-entry",
    });
    // Child frame console/network event must be blocked immediately!
    harness.emitCdpEvent({ tabId }, "Log.entryAdded", {
      entry: {
        source: "javascript",
        level: "info",
        text: "LEAK_CHILD_AFTER_WEBNAV_NO_CACHE",
        timestamp: 20,
        url: "https://allowed.example/child.js",
      },
    });
    harness.emitCdpEvent({ tabId }, "Network.requestWillBeSent", {
      requestId: "net_child_blocked",
      frameId: "F_CHILD",
      request: { url: "https://allowed.example/child-secret", method: "GET" },
      timestamp: 21,
    });
    await flushMicrotasks();

    const conCheck = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_check_46",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(conCheck.body.status).toBe("ok");
    if (conCheck.body.status === "ok" && conCheck.body.result.tool === "browser_console") {
      const joined = conCheck.body.result.data.entries.map((e) => e.text?.content ?? "").join("\n");
      expect(joined).not.toContain("LEAK_CHILD_AFTER_WEBNAV_NO_CACHE");
    }

    const netCheck = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "net_check_46",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_network", params: { tabId } },
    });
    expect(netCheck.body.status).toBe("ok");
    if (netCheck.body.status === "ok" && netCheck.body.result.tool === "browser_network") {
      expect(
        netCheck.body.result.data.entries.some((e) => e.url.includes("child-secret")),
      ).toBe(false);
    }
  });

  it("(l) pause/stop/resume persistence failures surface clear { ok: false } errors, keep paused state & block commands, suppress session.resumed on failure/supersede, and recover on retry", async () => {
    const harness = installFakeChrome({ initialTabs: [makeTab(50)] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_50",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 50 } },
    });
    expect(claim.body.status).toBe("ok");

    const countSessionResumed = () =>
      harness.posted.filter(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { kind?: string; event?: { type?: string } }).kind === "event" &&
          (m as { event?: { type?: string } }).event?.type === "session.resumed",
      ).length;

    let failPauseWrite = true;
    let holdResumeWrite = false;
    let releaseResumeWrite!: () => void;
    let resumeWriteStartedResolve!: () => void;
    const resumeWriteStarted = new Promise<void>((resolve) => {
      resumeWriteStartedResolve = resolve;
    });

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (PAUSE_STORAGE_KEY in items) {
        if (failPauseWrite) {
          throw new Error("session storage quota exceeded");
        }
        const pauseVal = items[PAUSE_STORAGE_KEY] as { paused?: boolean } | undefined;
        if (holdResumeWrite && pauseVal?.paused === false) {
          holdResumeWrite = false;
          resumeWriteStartedResolve();
          await new Promise<void>((resolve) => {
            releaseResumeWrite = resolve;
          });
        }
      }
      return origSet(items);
    });

    // Emergency stop fails persistence -> returns { ok: false } with in-memory message + root cause.
    const stopFail = await harness.sendUiMessage({
      type: "ui.emergency_stop",
      reason: "panic_storage_fail",
    });
    expect(stopFail.ok).toBe(false);
    expect(stopFail.error).toContain("Emergency stop latched in memory");
    expect(stopFail.error).toContain("session storage quota exceeded");

    const stateAfterStopFail = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(stateAfterStopFail.state?.paused).toBe(true);
    expect(stateAfterStopFail.state?.emergencyStopLatched).toBe(true);

    // Pause persistence failure also propagates clear in-memory message + root cause.
    const pauseFail = await harness.sendUiMessage({ type: "ui.pause", reason: "retry_pause" });
    expect(pauseFail.ok).toBe(false);
    expect(pauseFail.error).toContain("Paused in memory");
    expect(pauseFail.error).toContain("session storage quota exceeded");

    // Once storage recovers, retrying pause persists cleanly.
    failPauseWrite = false;
    const pauseOk = await harness.sendUiMessage({ type: "ui.pause", reason: "recovered_pause" });
    expect(pauseOk.ok).toBe(true);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(true);

    // Resume persistence failure surfaces { ok: false }, keeps paused: true, blocks automation, and emits NO session.resumed.
    const resumedBefore = countSessionResumed();
    failPauseWrite = true;
    const resumeFail = await harness.sendUiMessage({ type: "ui.resume" });
    expect(resumeFail.ok).toBe(false);
    expect(resumeFail.error).toContain("session storage quota exceeded");
    expect(resumeFail.state?.paused).toBe(true);
    expect(countSessionResumed()).toBe(resumedBefore);

    const blockedWhilePaused = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "snap_50_blocked",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 50 } },
    });
    expect(blockedWhilePaused.body.status).toBe("error");
    if (blockedWhilePaused.body.status === "error") {
      expect(blockedWhilePaused.body.error.code).toBe("PAUSED_BY_USER");
    }

    // Retry after storage recovers transitions cleanly to paused: false and emits session.resumed.
    failPauseWrite = false;
    const resumeRetry = await harness.sendUiMessage({ type: "ui.resume" });
    expect(resumeRetry.ok).toBe(true);
    expect(resumeRetry.state?.paused).toBe(false);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(false);
    expect(countSessionResumed()).toBe(resumedBefore + 1);

    // Concurrent ui.emergency_stop while ui.resume persistence is in flight supersedes resume.
    const pauseBeforeRace = await harness.sendUiMessage({ type: "ui.pause", reason: "race_pause" });
    expect(pauseBeforeRace.ok).toBe(true);
    const resumedBeforeRace = countSessionResumed();

    holdResumeWrite = true;
    const inFlightResume = harness.sendUiMessage({ type: "ui.resume" });
    await resumeWriteStarted;

    const concurrentStop = harness.sendUiMessage({
      type: "ui.emergency_stop",
      reason: "race_stop",
    });
    releaseResumeWrite();

    const [raceResumeRes, raceStopRes] = await Promise.all([inFlightResume, concurrentStop]);
    expect(raceResumeRes.ok).toBe(false);
    expect(raceResumeRes.error).toContain("superseded");
    expect(raceStopRes.ok).toBe(true);
    expect(countSessionResumed()).toBe(resumedBeforeRace);

    const afterRaceState = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(afterRaceState.state?.paused).toBe(true);
    expect(afterRaceState.state?.emergencyStopLatched).toBe(true);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(true);
  });

  it("(m) approving an expired or invalidated linked handoff returns actionable Reject recovery message", async () => {
    const tabId = 51;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_51",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const handoffPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_51",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Short TTL", prompt: "Act fast", requireApproval: true, timeoutMs: 1_000 },
      },
    });
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect((st.state?.openHandoffs.find((h) => h.tabId === tabId) as { approvalId?: string } | undefined)?.approvalId).toBeTruthy();
    });
    await handoffPromise;

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    const ho = st.state!.openHandoffs.find((h) => h.tabId === tabId)! as unknown as {
      handoffId: string;
      approvalId: string;
    };

    const approveViaUi = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: ho.approvalId,
    });
    expect(approveViaUi.ok).toBe(false);
    expect(approveViaUi.error).toBe(
      "The linked approval expired or was invalidated; use Reject to return control.",
    );

    const approveViaHandoffResolve = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: ho.handoffId,
      status: "approved",
    });
    expect(approveViaHandoffResolve.ok).toBe(false);
    expect(approveViaHandoffResolve.error).toBe(
      "The linked approval expired or was invalidated; use Reject to return control.",
    );

    // Reject still clears the handoff cleanly.
    const rejectRes = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId: ho.handoffId,
      status: "rejected",
      note: "Cleared after expiry",
    });
    expect(rejectRes.ok).toBe(true);
    expect((await harness.sendUiMessage({ type: "ui.get_state" })).state?.openHandoffs).toHaveLength(0);
  });

  it("(n) unblocking a domain in settings clears deniedTopFrameTabs immediately without navigating or detaching", async () => {
    const tabId = 52;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    harness.debuggerSendCommand.mockImplementation(async (_target: unknown, method: string) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "F_ROOT", url: "https://allowed.example/" },
            childFrames: [],
          },
        };
      }
      return {};
    });
    await import("../index.js");
    await harness.readyPromise();

    await harness.sendUiMessage({
      type: "ui.settings_update",
      settings: { domainRules: { allow: [], block: ["toggle.example"] } },
    });

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_52",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const conInit = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_init_52",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(conInit.body.status).toBe("ok");

    // Navigate to blocked domain -> deniedTopFrameTabs blocks telemetry.
    harness.debuggerSendCommand.mockImplementation(async (_target: unknown, method: string) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "F_ROOT", url: "https://toggle.example/" },
            childFrames: [],
          },
        };
      }
      return {};
    });
    harness.emitCdpEvent({ tabId }, "Page.frameNavigated", {
      frame: { id: "F_ROOT", url: "https://toggle.example/page" },
    });
    await flushMicrotasks();

    harness.emitCdpEvent({ tabId }, "Log.entryAdded", {
      entry: {
        source: "javascript",
        level: "info",
        text: "SHOULD_BE_BLOCKED_BEFORE_UNBLOCK",
        timestamp: 50,
        url: "https://toggle.example/app.js",
      },
    });
    await flushMicrotasks();

    // Unblock toggle.example in settings WITHOUT navigating or detaching.
    const unblock = await harness.sendUiMessage({
      type: "ui.settings_update",
      settings: { domainRules: { allow: [], block: [] } },
    });
    expect(unblock.ok).toBe(true);
    await flushMicrotasks();

    harness.emitCdpEvent({ tabId }, "Log.entryAdded", {
      entry: {
        source: "javascript",
        level: "info",
        text: "VISIBLE_AFTER_UNBLOCK",
        timestamp: 51,
        url: "https://toggle.example/app.js",
      },
    });
    await flushMicrotasks();

    const conCheck = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "con_check_52",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_console", params: { tabId } },
    });
    expect(conCheck.body.status).toBe("ok");
    if (conCheck.body.status === "ok" && conCheck.body.result.tool === "browser_console") {
      const joined = conCheck.body.result.data.entries.map((e) => e.text?.content ?? "").join("\n");
      expect(joined).not.toContain("SHOULD_BE_BLOCKED_BEFORE_UNBLOCK");
      expect(joined).toContain("VISIBLE_AFTER_UNBLOCK");
    }
  });

  it("(o) M4-R5: unlinked browser_request_human grant is filtered from pendingApprovals and blocked from standalone ui.approve/ui.reject until linked", async () => {
    const tabId = 53;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_53",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Pause inside alarms.create (after approvalStore commits the grant in memory,
    // before createGrant resolves back to humanHandoff for linkage).
    let holdAlarm = true;
    let releaseAlarm!: () => void;
    let alarmHitResolve!: () => void;
    const alarmHit = new Promise<void>((resolve) => {
      alarmHitResolve = resolve;
    });
    const alarmsApi = (
      globalThis as unknown as { chrome: { alarms: { create: ReturnType<typeof vi.fn> } } }
    ).chrome.alarms;
    alarmsApi.create.mockImplementation(async (name: string) => {
      if (holdAlarm && name === APPROVAL_EXPIRY_ALARM_NAME) {
        holdAlarm = false;
        alarmHitResolve();
        await new Promise<void>((resolve) => {
          releaseAlarm = resolve;
        });
      }
    });

    const handoffPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_53",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
      },
    });

    await alarmHit;

    // Extract the newly persisted browser_request_human approvalId while linkage is still incomplete.
    const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; binding: { commandName: string } }>;
    };
    const grant = persisted.grants.find((g) => g.binding.commandName === "browser_request_human")!;
    expect(grant).toBeTruthy();

    // Unlinked browser_request_human grant must be hidden from pendingApprovals.
    const stUnlinked = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(
      stUnlinked.state?.pendingApprovals?.some((a) => a.approvalId === grant.approvalId),
    ).toBe(false);

    // Standalone ui.approve and ui.reject must fail closed without mutating the grant.
    const approveEarly = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: grant.approvalId,
    });
    expect(approveEarly.ok).toBe(false);
    expect(approveEarly.error).toBe("Linked handoff is not ready yet.");

    const rejectEarly = await harness.sendUiMessage({
      type: "ui.reject",
      approvalId: grant.approvalId,
      reason: "Too early",
    });
    expect(rejectEarly.ok).toBe(false);
    expect(rejectEarly.error).toBe("Linked handoff is not ready yet.");

    // Release alarm so linkage finishes; grant stays pending and is now exposed & approvable.
    releaseAlarm();
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(
        st.state?.pendingApprovals?.some((a) => a.approvalId === grant.approvalId),
      ).toBe(true);
      expect(
        st.state?.openHandoffs.find((h) => h.tabId === tabId)?.approvalId,
      ).toBe(grant.approvalId);
    });

    const approveLinked = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: grant.approvalId,
    });
    expect(approveLinked.ok).toBe(true);

    const handoffResp = await handoffPromise;
    expect(handoffResp.body.status).toBe("ok");
    if (handoffResp.body.status === "ok" && handoffResp.body.result.tool === "browser_request_human") {
      expect(handoffResp.body.result.data.status).toBe("approved");
    }
  });

  it("(p) M4-R5: startup hydration invalidates orphaned browser_request_human grants with no open handoff", async () => {
    const nowMs = Date.now();
    const makeGrantRecord = (
      approvalId: string,
      commandName: "browser_request_human" | "browser_click",
      tabId: number,
    ) => ({
      approvalId,
      operationId: `op_${approvalId}`,
      status: "pending" as const,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs: nowMs + 60_000,
        commandName,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName,
        tabId,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: approvalId,
        expiresAtMs: nowMs + 60_000,
      },
    });

    const harness = installFakeChrome({
      initialTabs: [makeTab(54, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          byTab: {
            "54": {
              authorityRevision: 2,
              open: {
                handoffId: "ho_linked_54",
                tabId: 54,
                clientSessionId: "client_a",
                reason: "Confirm",
                prompt: "Approve?",
                state: "waiting_for_human",
                authorityRevision: 2,
                createdAtMs: nowMs - 1_000,
                expiresAtMs: nowMs + 60_000,
                requireApproval: true,
                approvalId: "appr_linked_54",
                drainUnresolved: false,
              },
            },
          },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            makeGrantRecord("appr_linked_54", "browser_request_human", 54),
            makeGrantRecord("appr_orphan_99", "browser_request_human", 99),
            makeGrantRecord("appr_click_54", "browser_click", 54),
          ],
        },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(st.ok).toBe(true);
    const pendingIds = (st.state?.pendingApprovals ?? []).map((a) => a.approvalId).sort();
    expect(pendingIds).toEqual(["appr_click_54", "appr_linked_54"]);

    const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
    };
    const byId = new Map(persisted.grants.map((g) => [g.approvalId, g]));
    expect(byId.get("appr_orphan_99")?.status).toBe("invalidated");
    expect(byId.get("appr_orphan_99")?.statusReason).toBe("orphaned_handoff_grant");
    expect(byId.get("appr_linked_54")?.status).toBe("pending");
    expect(byId.get("appr_click_54")?.status).toBe("pending");
  });

  it("(q) M4-R6: delayed getContexts during ui.resume with synchronous emergency-stop mid-auth returns superseded and emits no session.resumed", async () => {
    const harness = installFakeChrome({
      initialTabs: [makeTab(55, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "initial_pause" },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    const countSessionResumed = () =>
      harness.posted.filter(
        (m) =>
          typeof m === "object" &&
          m !== null &&
          (m as { kind?: string; event?: { type?: string } }).kind === "event" &&
          (m as { event?: { type?: string } }).event?.type === "session.resumed",
      ).length;

    const getContextsMock = (
      globalThis as unknown as {
        chrome: { runtime: { getContexts: ReturnType<typeof vi.fn> } };
      }
    ).chrome.runtime.getContexts;
    const origGetContexts = getContextsMock.getMockImplementation() as (
      filter: unknown,
    ) => Promise<unknown>;
    let releaseAuth!: () => void;
    let authEnteredResolve!: () => void;
    const authEntered = new Promise<void>((resolve) => {
      authEnteredResolve = resolve;
    });
    getContextsMock.mockImplementationOnce(async (filter: unknown) => {
      authEnteredResolve();
      await new Promise<void>((resolve) => {
        releaseAuth = resolve;
      });
      return origGetContexts(filter);
    });

    const beforeResumed = countSessionResumed();
    const resumePromise = harness.sendUiMessage({ type: "ui.resume" });
    await authEntered;

    // Synchronous emergency stop while ui.resume is still suspended inside getContexts().
    harness.emitCommand("emergency-stop");
    releaseAuth();

    const res = await resumePromise;
    expect(res.ok).toBe(false);
    expect(res.error).toContain("superseded");
    expect(res.state?.paused).toBe(true);
    expect(res.state?.emergencyStopLatched).toBe(true);
    expect(countSessionResumed()).toBe(beforeResumed);

    await flushMicrotasks();
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(true);
  });

  it("(r) M4-R6: duplicate concurrent ui.resume calls both return ok: true with paused: false", async () => {
    const harness = installFakeChrome({
      initialTabs: [makeTab(56, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "initial_pause" },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    let holdFirstResume = true;
    let releaseFirstResume!: () => void;
    let firstWriteStartedResolve!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => {
      firstWriteStartedResolve = resolve;
    });

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      const val = items[PAUSE_STORAGE_KEY] as { paused?: boolean } | undefined;
      if (holdFirstResume && val?.paused === false) {
        holdFirstResume = false;
        firstWriteStartedResolve();
        await new Promise<void>((resolve) => {
          releaseFirstResume = resolve;
        });
      }
      return origSet(items);
    });

    const r1Promise = harness.sendUiMessage({ type: "ui.resume" });
    await firstWriteStarted;
    const r2Promise = harness.sendUiMessage({ type: "ui.resume" });
    releaseFirstResume();

    const [r1, r2] = await Promise.all([r1Promise, r2Promise]);
    expect(r1.ok).toBe(true);
    expect(r1.state?.paused).toBe(false);
    expect(r2.ok).toBe(true);
    expect(r2.state?.paused).toBe(false);
    expect((harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as { paused: boolean }).paused).toBe(false);
  });

  it("(s) M4-R6: failed ui.resume returns clear 'Still paused: state could not be saved (...)' error", async () => {
    const harness = installFakeChrome({
      initialTabs: [makeTab(57, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "initial_pause" },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (PAUSE_STORAGE_KEY in items) {
        throw new Error("disk full");
      }
      return origSet(items);
    });

    const res = await harness.sendUiMessage({ type: "ui.resume" });
    expect(res.ok).toBe(false);
    expect(res.error).toBe("Still paused: state could not be saved (disk full).");
    expect(res.state?.paused).toBe(true);
  });

  it("(t) M4-R6: approved handoff grant survives SW restart while pending orphan becomes invalidated", async () => {
    const nowMs = Date.now();
    const makeGrantRecord = (
      approvalId: string,
      status: "pending" | "approved",
      tabId: number,
    ) => ({
      approvalId,
      operationId: `op_${approvalId}`,
      status,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName: "browser_request_human" as const,
        tabId,
        origin: "https://allowed.example",
        status,
        summary: approvalId,
        expiresAtMs: nowMs + 60_000,
      },
    });

    const harness = installFakeChrome({
      initialTabs: [makeTab(58, "https://allowed.example/")],
      initialSession: {
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            makeGrantRecord("appr_approved_58", "approved", 58),
            makeGrantRecord("appr_pending_orphan_59", "pending", 59),
          ],
        },
      },
    });
    await import("../index.js");
    await harness.readyPromise();

    await harness.sendUiMessage({ type: "ui.get_state" });
    const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
    };
    const byId = new Map(persisted.grants.map((g) => [g.approvalId, g]));
    expect(byId.get("appr_approved_58")?.status).toBe("approved");
    expect(byId.get("appr_pending_orphan_59")?.status).toBe("invalidated");
    expect(byId.get("appr_pending_orphan_59")?.statusReason).toBe("orphaned_handoff_grant");

    const store = createApprovalStore({ storage: harness.sessionStorage });
    await store.ensureInit();
    expect(store.getStatus("appr_approved_58")).toBe("approved");
    const outcome = await store.waitForStatus({
      approvalId: "appr_approved_58",
      clientSessionId: "client_a",
      profileId: "prof_1",
      browserSessionId: "bs_1",
      tabId: 58,
      targetStatus: "approved",
      signal: new AbortController().signal,
      deadlineAtMs: nowMs + 5_000,
    });
    expect(outcome.satisfied).toBe(true);
    expect(outcome.status).toBe("approved");
  });

  it("(u) M4-R6: unpublished browser_request_human grant is hidden from client list, UI snapshot, notifications, and badge until published", async () => {
    const tabId = 60;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          alarms: { create: ReturnType<typeof vi.fn> };
          notifications: { create: ReturnType<typeof vi.fn> };
          action: { setBadgeText: ReturnType<typeof vi.fn> };
        };
      }
    ).chrome;

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_60",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Clear notification & badge spies right as approvalStore persists the unpublished grant
    // so earlier handoff-open badge updates do not conflate with approval observer behavior.
    const origSet = harness.sessionStorage.set.getMockImplementation() as (
      items: Record<string, unknown>,
    ) => Promise<void>;
    let clearedForGrant = false;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (!clearedForGrant && APPROVALS_STORAGE_KEY in items) {
        clearedForGrant = true;
        chromeMock.notifications.create.mockClear();
        chromeMock.action.setBadgeText.mockClear();
      }
      return origSet(items);
    });

    let holdAlarm = true;
    let releaseAlarm!: () => void;
    let alarmHitResolve!: () => void;
    const alarmHit = new Promise<void>((resolve) => {
      alarmHitResolve = resolve;
    });
    chromeMock.alarms.create.mockImplementation(async (name: string) => {
      if (holdAlarm && name === APPROVAL_EXPIRY_ALARM_NAME) {
        holdAlarm = false;
        alarmHitResolve();
        await new Promise<void>((resolve) => {
          releaseAlarm = resolve;
        });
      }
    });

    const handoffPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_60",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
      },
    });
    await alarmHit;

    // Grant is persisted with unpublished: true and hidden everywhere.
    const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; unpublished?: boolean; binding: { commandName: string } }>;
    };
    const grant = persisted.grants.find((g) => g.binding.commandName === "browser_request_human")!;
    expect(grant.unpublished).toBe(true);

    const storeCheck = createApprovalStore({ storage: harness.sessionStorage });
    await storeCheck.ensureInit();
    expect(storeCheck.listPendingForClient("client_a")).toEqual([]);
    expect(storeCheck.listPendingForUi()).toEqual([]);

    const stBefore = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(stBefore.state?.pendingApprovals ?? []).toEqual([]);
    expect(
      chromeMock.notifications.create.mock.calls.some(
        (call) => String(call[0]).includes(grant.approvalId),
      ),
    ).toBe(false);
    expect(
      chromeMock.action.setBadgeText.mock.calls.some(
        (call) => (call[0] as { text?: string })?.text === "!",
      ),
    ).toBe(false);

    // Release alarm so attachment + publishGrant complete.
    releaseAlarm();
    await vi.waitFor(async () => {
      const stAfter = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(stAfter.state?.pendingApprovals?.some((a) => a.approvalId === grant.approvalId)).toBe(true);
    });

    await vi.waitFor(() => {
      expect(
        chromeMock.notifications.create.mock.calls.some(
          (call) => String(call[0]).includes(grant.approvalId),
        ),
      ).toBe(true);
      expect(
        chromeMock.action.setBadgeText.mock.calls.some(
          (call) => (call[0] as { text?: string })?.text === "!",
        ),
      ).toBe(true);
    });

    const approveRes = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: grant.approvalId,
    });
    expect(approveRes.ok).toBe(true);
    const hoResp = await handoffPromise;
    expect(hoResp.body.status).toBe("ok");
  });

  it("(v) M4-R6: startup orphan reconciliation failure retries and succeeds on next privileged UI call", async () => {
    const nowMs = Date.now();
    const orphanRecord = {
      approvalId: "appr_retry_orphan_61",
      operationId: "op_retry_orphan_61",
      status: "pending" as const,
      unpublished: true as const,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId: 61,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId: "appr_retry_orphan_61",
        operationId: "op_retry_orphan_61",
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId: 61,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: "orphan",
        actionDescription: "orphan",
      },
      summary: {
        approvalId: "appr_retry_orphan_61",
        operationId: "op_retry_orphan_61",
        commandName: "browser_request_human" as const,
        tabId: 61,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: "orphan",
        expiresAtMs: nowMs + 60_000,
      },
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(61, "https://allowed.example/")],
        initialSession: {
          [APPROVALS_STORAGE_KEY]: {
            grants: [orphanRecord],
          },
        },
      });
      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      let failOnce = true;
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (failOnce && APPROVALS_STORAGE_KEY in items) {
          failOnce = false;
          throw new Error("transient orphan reconcile write error");
        }
        return origSet(items);
      });

      await import("../index.js");
      await harness.readyPromise();

      // First reconciliation attempt failed during startup; orphan is still pending.
      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes("orphaned handoff grant reconciliation failed"),
        ),
      ).toBe(true);
      const beforeRetry = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(beforeRetry.grants[0]?.status).toBe("pending");

      // Next privileged UI call triggers retry reconciliation and invalidates the orphan.
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(st.ok).toBe(true);
      await vi.waitFor(() => {
        const afterRetry = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
          grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
        };
        expect(afterRetry.grants[0]?.status).toBe("invalidated");
        expect(afterRetry.grants[0]?.statusReason).toBe("orphaned_handoff_grant");
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(w) M4-R7: restart with open handoff + unpublished linked grant publishes it for approve/reject and transitions expired unpublished grant cleanly", async () => {
    const nowMs = Date.now();
    const makeGrantRecord = (
      approvalId: string,
      tabId: number,
      expiresAtMs: number,
    ) => ({
      approvalId,
      operationId: `op_${approvalId}`,
      status: "pending" as const,
      unpublished: true as const,
      exemptFromTopFrameNavigation: true,
      createdAtMs: nowMs - 10_000,
      expiresAtMs,
      updatedAtMs: nowMs - 10_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName: "browser_request_human" as const,
        tabId,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: approvalId,
        expiresAtMs,
      },
    });

    const makeOpenHandoff = (handoffId: string, tabId: number, approvalId: string, expiresAtMs: number) => ({
      authorityRevision: 1,
      open: {
        handoffId,
        tabId,
        clientSessionId: "client_a",
        reason: "Confirm",
        prompt: "Approve?",
        state: "waiting_for_human",
        authorityRevision: 1,
        createdAtMs: nowMs - 10_000,
        expiresAtMs,
        approvalId,
        requireApproval: true,
        drainUnresolved: false,
      },
    });

    // Sub-case 1: live unpublished linked grant is published on restart and ui.approve succeeds.
    const hApprove = installFakeChrome({
      initialTabs: [makeTab(70, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          byTab: { "70": makeOpenHandoff("ho_pub_70", 70, "appr_pub_70", nowMs + 60_000) },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [makeGrantRecord("appr_pub_70", 70, nowMs + 60_000)],
        },
      },
    });
    await import("../index.js");
    await hApprove.readyPromise();

    const stApprove = await hApprove.sendUiMessage({ type: "ui.get_state" });
    expect(stApprove.state?.pendingApprovals?.some((a) => a.approvalId === "appr_pub_70")).toBe(true);
    const approveRes = await hApprove.sendUiMessage({ type: "ui.approve", approvalId: "appr_pub_70" });
    expect(approveRes.ok).toBe(true);
    const persistedApprove = hApprove.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; unpublished?: boolean }>;
    };
    expect(persistedApprove.grants[0]?.status).toBe("approved");
    expect(persistedApprove.grants[0]?.unpublished).toBeUndefined();

    // Sub-case 2: live unpublished linked grant is published on restart and ui.reject succeeds.
    vi.resetModules();
    const hReject = installFakeChrome({
      initialTabs: [makeTab(71, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          byTab: { "71": makeOpenHandoff("ho_pub_71", 71, "appr_pub_71", nowMs + 60_000) },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [makeGrantRecord("appr_pub_71", 71, nowMs + 60_000)],
        },
      },
    });
    await import("../index.js");
    await hReject.readyPromise();

    const rejectRes = await hReject.sendUiMessage({
      type: "ui.reject",
      approvalId: "appr_pub_71",
      reason: "declined",
    });
    expect(rejectRes.ok).toBe(true);
    const persistedReject = hReject.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; unpublished?: boolean }>;
    };
    expect(persistedReject.grants[0]?.status).toBe("rejected");
    expect(persistedReject.grants[0]?.unpublished).toBeUndefined();

    // Sub-case 3: already-expired unpublished linked grant transitions to expired at startup
    // so ui.reject recovers cleanly immediately.
    vi.resetModules();
    const hExpired = installFakeChrome({
      initialTabs: [makeTab(72, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          byTab: { "72": makeOpenHandoff("ho_exp_72", 72, "appr_exp_72", nowMs - 1_000) },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [makeGrantRecord("appr_exp_72", 72, nowMs - 1_000)],
        },
      },
    });
    await import("../index.js");
    await hExpired.readyPromise();

    const stExpired = await hExpired.sendUiMessage({ type: "ui.get_state" });
    expect(stExpired.state?.pendingApprovals ?? []).toEqual([]);
    const persistedBeforeReject = hExpired.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string }>;
    };
    expect(persistedBeforeReject.grants[0]?.status).toBe("expired");

    const recoverRes = await hExpired.sendUiMessage({
      type: "ui.reject",
      approvalId: "appr_exp_72",
      reason: "clear_expired",
    });
    expect(recoverRes.ok).toBe(true);
    expect(recoverRes.state?.openHandoffs ?? []).toEqual([]);
  });

  it("(x) M4-R7: startup orphan reconciliation retry overlapping live browser_request_human preserves live grant and coalesces concurrent retries", async () => {
    const nowMs = Date.now();
    const tabId = 73;
    const orphanRecord = {
      approvalId: "appr_startup_orphan_73",
      operationId: "op_startup_orphan_73",
      status: "pending" as const,
      unpublished: true as const,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId: 74,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId: "appr_startup_orphan_73",
        operationId: "op_startup_orphan_73",
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId: 74,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: "startup orphan",
        actionDescription: "startup orphan",
      },
      summary: {
        approvalId: "appr_startup_orphan_73",
        operationId: "op_startup_orphan_73",
        commandName: "browser_request_human" as const,
        tabId: 74,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: "startup orphan",
        expiresAtMs: nowMs + 60_000,
      },
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
        initialSession: {
          [APPROVALS_STORAGE_KEY]: {
            grants: [orphanRecord],
          },
        },
      });
      const chromeMock = (
        globalThis as unknown as {
          chrome: {
            alarms: { create: ReturnType<typeof vi.fn> };
          };
        }
      ).chrome;
      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      let failStartupOnce = true;
      let orphanInvalidateWrites = 0;
      let holdRetryWrite = false;
      let releaseRetryWrite!: () => void;
      let retryWriteEnteredResolve!: () => void;
      const retryWriteEntered = new Promise<void>((resolve) => {
        retryWriteEnteredResolve = resolve;
      });
      let prevOrphanStatus = "pending";
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (failStartupOnce && APPROVALS_STORAGE_KEY in items) {
          failStartupOnce = false;
          throw new Error("transient startup orphan error");
        }
        if (APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{ approvalId: string; status: string }>;
          };
          const orphan = payload.grants.find((g) => g.approvalId === "appr_startup_orphan_73");
          if (orphan?.status === "invalidated" && prevOrphanStatus !== "invalidated") {
            orphanInvalidateWrites += 1;
            prevOrphanStatus = orphan.status;
            if (holdRetryWrite) {
              holdRetryWrite = false;
              retryWriteEnteredResolve();
              await new Promise<void>((resolve) => {
                releaseRetryWrite = resolve;
              });
            }
          }
        }
        return origSet(items);
      });

      await import("../index.js");
      await harness.readyPromise();

      // Claim tab 73 and pause live grant creation right after createGrant writes it (still unpublished & unattached).
      const claim = await harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "claim_73",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 5_000,
        command: { tool: "browser_tab_claim", params: { tabId } },
      });
      expect(claim.body.status).toBe("ok");

      let holdAlarm = true;
      let releaseAlarm!: () => void;
      let alarmHitResolve!: () => void;
      const alarmHit = new Promise<void>((resolve) => {
        alarmHitResolve = resolve;
      });
      chromeMock.alarms.create.mockImplementation(async (name: string) => {
        if (holdAlarm && name === APPROVAL_EXPIRY_ALARM_NAME) {
          holdAlarm = false;
          alarmHitResolve();
          await new Promise<void>((resolve) => {
            releaseAlarm = resolve;
          });
        }
      });

      const liveHandoffPromise = harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "ho_73",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
        },
      });
      await alarmHit;

      // Trigger concurrent retries while the live grant is still unpublished and unattached.
      // Because createGrant holds approvalStore's txChain across alarms.create, these
      // retries coalesce on startupReconcileInFlight and queue directly behind createGrant.
      holdRetryWrite = true;
      const retryUiPromise = harness.sendUiMessage({ type: "ui.get_state" });
      harness.emitAlarm("coalesce_check_1");
      harness.emitAlarm("coalesce_check_2");
      await flushMicrotasks();

      // Release alarm so createGrant finishes and the coalesced retry runs.
      // With M4-R14 fail-closed in-memory invalidation, createGrant's persistSnapshot
      // may already have durably flushed the invalidated orphan (clearing the pending
      // flush flag so the coalesced retry performs zero duplicate writes).
      releaseAlarm();
      if (orphanInvalidateWrites === 0) {
        await retryWriteEntered;
        releaseRetryWrite();
      }
      await retryUiPromise;
      await flushMicrotasks();

      await vi.waitFor(() => {
        const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
          grants: Array<{ approvalId: string; status: string; statusReason?: string; unpublished?: boolean }>;
        };
        const orphan = persisted.grants.find((g) => g.approvalId === "appr_startup_orphan_73");
        const live = persisted.grants.find((g) => g.approvalId !== "appr_startup_orphan_73");
        expect(orphan?.status).toBe("invalidated");
        expect(orphan?.statusReason).toBe("orphaned_handoff_grant");
        expect(live?.status).toBe("pending");
        expect(live?.unpublished).toBeUndefined();
      });
      expect(orphanInvalidateWrites).toBe(1);

      const persistedFinal = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string }>;
      };
      const liveId = persistedFinal.grants.find((g) => g.approvalId !== "appr_startup_orphan_73")!.approvalId;
      const approveRes = await harness.sendUiMessage({ type: "ui.approve", approvalId: liveId });
      expect(approveRes.ok).toBe(true);
      expect((await liveHandoffPromise).body.status).toBe("ok");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(y) M4-R7: user Reject carrying operator note 'handoff_already_resolved' produces a rejected grant (not invalidated)", async () => {
    const tabId = 75;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_75",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_75",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
      },
    });

    let approvalId = "";
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      const found = st.state?.pendingApprovals?.find((a) => a.commandName === "browser_request_human");
      expect(found).toBeDefined();
      approvalId = found!.approvalId;
    });

    const rejectRes = await harness.sendUiMessage({
      type: "ui.reject",
      approvalId,
      reason: "handoff_already_resolved",
    });
    expect(rejectRes.ok).toBe(true);
    const hoResp = await hoPromise;
    expect(hoResp.body.status).toBe("ok");

    const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
    };
    const grant = persisted.grants.find((g) => g.approvalId === approvalId);
    expect(grant?.status).toBe("rejected");
    expect(grant?.statusReason).toBe("handoff_already_resolved");
  });

  it("(z) M4-R8: grant expiry during live attach preserves handoff barrier, lets waiter time out, and allows Reject recovery", async () => {
    const tabId = 80;
    const realNow = Date.now;
    let clockOffsetMs = 0;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + clockOffsetMs);
    try {
      const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
      await import("../index.js");
      await harness.readyPromise();

      const claim = await harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "claim_80",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 5_000,
        command: { tool: "browser_tab_claim", params: { tabId } },
      });
      expect(claim.body.status).toBe("ok");

      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      let jumpedClock = false;
      const seenUnpublished = new Set<string>();
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        await origSet(items);
        if (!jumpedClock && APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{
              approvalId: string;
              status: string;
              unpublished?: boolean;
              binding: { commandName: string };
            }>;
          };
          for (const g of payload.grants) {
            if (g.binding.commandName !== "browser_request_human") continue;
            if (g.unpublished === true) {
              seenUnpublished.add(g.approvalId);
            } else if (seenUnpublished.has(g.approvalId) && g.status === "pending") {
              // Simulate expiry right after publishGrant's first persistSnapshot commits.
              jumpedClock = true;
              clockOffsetMs += 10_000;
            }
          }
        }
      });

      const hoPromise = harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "ho_80",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Confirm",
            prompt: "Approve?",
            requireApproval: true,
            timeoutMs: 1_000,
          },
        },
      });

      const hoResp = await hoPromise;
      expect(hoResp.body.status).toBe("ok");
      if (hoResp.body.status === "ok" && hoResp.body.result.tool === "browser_request_human") {
        expect(hoResp.body.result.data.status).toBe("timed_out");
      }
      expect(jumpedClock).toBe(true);

      const stAfter = await harness.sendUiMessage({ type: "ui.get_state" });
      const open = stAfter.state?.openHandoffs.find((h) => h.tabId === tabId);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.approvalId).toBeTruthy();
      expect(stAfter.state?.pendingApprovals ?? []).toEqual([]);

      const approveExpired = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: open!.approvalId!,
      });
      expect(approveExpired.ok).toBe(false);
      expect(approveExpired.error).toBe(
        "The linked approval expired or was invalidated; use Reject to return control.",
      );

      const rejectRecovery = await harness.sendUiMessage({
        type: "ui.reject",
        approvalId: open!.approvalId!,
        reason: "dismiss_expired",
      });
      expect(rejectRecovery.ok).toBe(true);
      expect(rejectRecovery.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("(aa) M4-R8: startup publication retry overlapping onTabClosed emits 0 stale pending notifications when tab closes first", async () => {
    const nowMs = Date.now();
    const tabId = 81;
    const approvalId = "appr_startup_close_81";
    const handoffId = "ho_startup_close_81";
    const grantRecord = {
      approvalId,
      operationId: `op_${approvalId}`,
      status: "pending" as const,
      unpublished: true as const,
      exemptFromTopFrameNavigation: true,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName: "browser_request_human" as const,
        tabId,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: approvalId,
        expiresAtMs: nowMs + 60_000,
      },
    };

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            byTab: {
              [String(tabId)]: {
                authorityRevision: 1,
                open: {
                  handoffId,
                  tabId,
                  clientSessionId: "client_a",
                  reason: "Confirm",
                  prompt: "Approve?",
                  state: "waiting_for_human",
                  authorityRevision: 1,
                  createdAtMs: nowMs - 1_000,
                  expiresAtMs: nowMs + 60_000,
                  requireApproval: true,
                  approvalId,
                  drainUnresolved: false,
                },
              },
            },
          },
          [APPROVALS_STORAGE_KEY]: { grants: [grantRecord] },
        },
      });
      const chromeMock = (
        globalThis as unknown as {
          chrome: { notifications: { create: ReturnType<typeof vi.fn> } };
        }
      ).chrome;
      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      let failStartupPublishOnce = true;
      let holdCloseWrite = false;
      let closeWriteEnteredResolve!: () => void;
      const closeWriteEntered = new Promise<void>((resolve) => {
        closeWriteEnteredResolve = resolve;
      });
      let releaseCloseWrite!: () => void;
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (failStartupPublishOnce && APPROVALS_STORAGE_KEY in items) {
          failStartupPublishOnce = false;
          throw new Error("transient startup publish failure");
        }
        if (holdCloseWrite && HANDOFF_STORAGE_KEY in items) {
          holdCloseWrite = false;
          closeWriteEnteredResolve();
          await new Promise<void>((resolve) => {
            releaseCloseWrite = resolve;
          });
        }
        return origSet(items);
      });

      await import("../index.js");
      await harness.readyPromise();

      expect(
        warnSpy.mock.calls.some((call) =>
          String(call[0]).includes("startup linked handoff grant publish failed"),
        ),
      ).toBe(true);
      chromeMock.notifications.create.mockClear();

      // Close tab and hold its handoff-clear write so the retry overlaps while onTabClosed owns the lock.
      holdCloseWrite = true;
      harness.emitTabRemoved(tabId);
      await closeWriteEntered;

      harness.emitAlarm("retry_during_tab_close");
      await flushMicrotasks(2);
      releaseCloseWrite();

      await vi.waitFor(() => {
        const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
          grants: Array<{ approvalId: string; status: string; unpublished?: boolean }>;
        };
        const g = persisted.grants.find((x) => x.approvalId === approvalId);
        expect(g?.status).toBe("invalidated");
        expect(g?.unpublished).toBe(true);
      });
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(st.state?.openHandoffs ?? []).toEqual([]);
      expect(st.state?.pendingApprovals ?? []).toEqual([]);
      expect(
        chromeMock.notifications.create.mock.calls.some((call) =>
          String(call[0]).includes(approvalId),
        ),
      ).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(ab) M4-R8: immediate ui.approve awaits startup retry on a 2nd crashed tab and succeeds on first click", async () => {
    const nowMs = Date.now();
    const makeGrantRecord = (approvalId: string, tabId: number) => ({
      approvalId,
      operationId: `op_${approvalId}`,
      status: "pending" as const,
      unpublished: true as const,
      exemptFromTopFrameNavigation: true,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 1_000,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName: "browser_request_human" as const,
        tabId,
        origin: "https://allowed.example",
        status: "pending" as const,
        summary: approvalId,
        expiresAtMs: nowMs + 60_000,
      },
    });
    const makeOpenHandoff = (handoffId: string, tabId: number, approvalId: string) => ({
      authorityRevision: 1,
      open: {
        handoffId,
        tabId,
        clientSessionId: "client_a",
        reason: "Confirm",
        prompt: "Approve?",
        state: "waiting_for_human",
        authorityRevision: 1,
        createdAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        requireApproval: true,
        approvalId,
        drainUnresolved: false,
      },
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const harness = installFakeChrome({
        initialTabs: [
          makeTab(82, "https://allowed.example/"),
          makeTab(83, "https://allowed.example/"),
        ],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            byTab: {
              "82": makeOpenHandoff("ho_crash_82", 82, "appr_crash_82"),
              "83": makeOpenHandoff("ho_crash_83", 83, "appr_crash_83"),
            },
          },
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              makeGrantRecord("appr_crash_82", 82),
              makeGrantRecord("appr_crash_83", 83),
            ],
          },
        },
      });
      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      let failCount = 2;
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (failCount > 0 && APPROVALS_STORAGE_KEY in items) {
          failCount -= 1;
          throw new Error("transient startup publish failure");
        }
        return origSet(items);
      });

      await import("../index.js");
      await harness.readyPromise();

      // Immediate ui.approve on the 2nd crashed tab WITHOUT a prior ui.get_state call.
      const approveRes = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: "appr_crash_83",
      });
      expect(approveRes.ok).toBe(true);

      const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; unpublished?: boolean }>;
      };
      const byId = new Map(persisted.grants.map((g) => [g.approvalId, g]));
      expect(byId.get("appr_crash_83")?.status).toBe("approved");
      expect(byId.get("appr_crash_83")?.unpublished).toBeUndefined();
      expect(byId.get("appr_crash_82")?.status).toBe("pending");
      expect(byId.get("appr_crash_82")?.unpublished).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(ac) M4-R8: reattached waitForStatus overlapping failed publication observes 'invalidated' promptly", async () => {
    const tabId = 84;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const chromeMock = (
      globalThis as unknown as {
        chrome: { notifications: { create: ReturnType<typeof vi.fn> } };
      }
    ).chrome;

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_84",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    const seenUnpublished = new Set<string>();
    let targetApprovalId = "";
    let publishEnteredResolve!: () => void;
    const publishEntered = new Promise<void>((resolve) => {
      publishEnteredResolve = resolve;
    });
    let rejectPublish!: (err: Error) => void;
    let trappedPublish = false;

    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (!trappedPublish && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{
            approvalId: string;
            status: string;
            unpublished?: boolean;
            binding: { commandName: string };
          }>;
        };
        for (const g of payload.grants) {
          if (g.binding.commandName !== "browser_request_human") continue;
          if (g.unpublished === true) {
            seenUnpublished.add(g.approvalId);
          } else if (seenUnpublished.has(g.approvalId) && g.status === "pending") {
            trappedPublish = true;
            targetApprovalId = g.approvalId;
            chromeMock.notifications.create.mockClear();
            publishEnteredResolve();
            await new Promise<void>((_resolve, reject) => {
              rejectPublish = reject;
            });
          }
        }
      }
      return origSet(items);
    });

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_84",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 8_000 },
      },
    });
    await publishEntered;

    // Attach waitForStatus('invalidated') while the grant is still unpublished and publish is paused.
    const waitStartMs = Date.now();
    const waitPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "wait_84",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_wait",
        params: {
          tabId,
          condition: {
            kind: "approval",
            approvalId: targetApprovalId,
            targetStatus: "invalidated",
          },
          timeoutMs: 5_000,
        },
      },
    });
    await flushMicrotasks(2);

    // Fail publication -> rollback + invalidateGrant must wake waitForStatus promptly with 0 public notifications.
    rejectPublish(new Error("publish write failed"));

    const [hoResp, waitResp] = await Promise.all([hoPromise, waitPromise]);
    expect(hoResp.body.status).toBe("error");
    expect(waitResp.body.status).toBe("ok");
    if (waitResp.body.status === "ok" && waitResp.body.result.tool === "browser_wait") {
      expect(waitResp.body.result.data.satisfied).toBe(true);
    }
    expect(Date.now() - waitStartMs).toBeLessThan(2_000);
    expect(
      chromeMock.notifications.create.mock.calls.some((call) =>
        String(call[0]).includes(targetApprovalId),
      ),
    ).toBe(false);
  });

  it("(ad) M4-R9: pause invalidation during live linked-approval attachment preserves waiting_for_human and Reject recovery", async () => {
    const tabId = 85;
    const harness = installFakeChrome({ initialTabs: [makeTab(tabId, "https://allowed.example/")] });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "claim_85",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    let holdAttachPersist = true;
    let attachEnteredResolve!: () => void;
    const attachEntered = new Promise<void>((resolve) => {
      attachEnteredResolve = resolve;
    });
    let releaseAttachPersist!: () => void;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (holdAttachPersist && HANDOFF_STORAGE_KEY in items) {
        const snap = items[HANDOFF_STORAGE_KEY] as {
          byTab?: Record<string, { open?: { approvalId?: string } | null }>;
        };
        if (snap.byTab?.[String(tabId)]?.open?.approvalId) {
          holdAttachPersist = false;
          attachEnteredResolve();
          await new Promise<void>((resolve) => {
            releaseAttachPersist = resolve;
          });
        }
      }
      return origSet(items);
    });

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "ho_85",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true, timeoutMs: 200 },
      },
    });
    await attachEntered;

    // Pause while the handoff holds its unpublished approval attachment write.
    const pauseRes = await harness.sendUiMessage({ type: "ui.pause", reason: "pause_during_attach" });
    expect(pauseRes.ok).toBe(true);

    // Wait briefly so invalidateAll runs against the unpublished grant.
    await vi.waitFor(() => {
      const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ status: string; binding: { commandName: string } }>;
      };
      const grant = persisted?.grants.find((g) => g.binding.commandName === "browser_request_human");
      expect(grant?.status).toBe("invalidated");
    });

    // Release attachment write -> publishGrant returns "unavailable" (NOT thrown).
    releaseAttachPersist();

    const hoResp = await hoPromise;
    expect(hoResp.body.status).toBe("ok");
    if (hoResp.body.status === "ok" && hoResp.body.result.tool === "browser_request_human") {
      expect(hoResp.body.result.data.status).toBe("timed_out");
    }

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(open?.state).toBe("waiting_for_human");
    expect(open?.approvalId).toBeTruthy();

    // Approve is refused cleanly; Reject recovery clears the handoff.
    const approveRes = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId: open!.approvalId!,
    });
    expect(approveRes.ok).toBe(false);
    const rejectRes = await harness.sendUiMessage({
      type: "ui.reject",
      approvalId: open!.approvalId!,
      reason: "dismiss_invalidated",
    });
    expect(rejectRes.ok).toBe(true);
    expect(rejectRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
  });

  it("(ae) M4-R9: SW restart with already-invalidated/approved grant reconciles in 1 pass with zero retry loop on subsequent ui.get_state", async () => {
    const nowMs = Date.now();
    const makeGrantRecord = (approvalId: string, tabId: number, status: "invalidated" | "approved") => ({
      approvalId,
      operationId: `op_${approvalId}`,
      status,
      unpublished: true as const,
      exemptFromTopFrameNavigation: true,
      createdAtMs: nowMs - 1_000,
      expiresAtMs: nowMs + 60_000,
      updatedAtMs: nowMs - 500,
      binding: {
        profileId: "prof_1",
        browserSessionId: "bs_1",
        clientSessionId: "client_a",
        tabId,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        topDocumentGeneration: "1",
        targetFrameDocumentGeneration: "1",
        authorityRevision: 1,
        origins: ["https://allowed.example"],
        commandName: "browser_request_human" as const,
        normalizedParamsHash: "a".repeat(64),
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        approvalId,
        operationId: `op_${approvalId}`,
        expiresAtMs: nowMs + 60_000,
        commandName: "browser_request_human" as const,
        context: "normal_lane" as const,
        tabId,
        origin: "https://allowed.example",
        targetOrigins: ["https://allowed.example"],
        summary: approvalId,
        actionDescription: approvalId,
      },
      summary: {
        approvalId,
        operationId: `op_${approvalId}`,
        commandName: "browser_request_human" as const,
        tabId,
        origin: "https://allowed.example",
        status,
        summary: approvalId,
        expiresAtMs: nowMs + 60_000,
      },
    });
    const makeOpenHandoff = (handoffId: string, tabId: number, approvalId: string) => ({
      authorityRevision: 1,
      open: {
        handoffId,
        tabId,
        clientSessionId: "client_a",
        reason: "Confirm",
        prompt: "Approve?",
        state: "waiting_for_human",
        authorityRevision: 1,
        createdAtMs: nowMs - 1_000,
        expiresAtMs: nowMs + 60_000,
        requireApproval: true,
        approvalId,
        drainUnresolved: false,
      },
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ApprovalStore: FreshApprovalStore } = await import("../approval-store.js");
    const publishSpy = vi.spyOn(FreshApprovalStore.prototype, "publishGrant");
    try {
      const harness = installFakeChrome({
        initialTabs: [
          makeTab(86, "https://allowed.example/"),
          makeTab(87, "https://allowed.example/"),
          makeTab(88, "https://allowed.example/"),
        ],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            byTab: {
              "86": makeOpenHandoff("ho_term_86", 86, "appr_term_86"),
              "87": makeOpenHandoff("ho_term_87", 87, "appr_term_87"),
              "88": makeOpenHandoff("ho_term_88", 88, "appr_missing_88"),
            },
          },
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              makeGrantRecord("appr_term_86", 86, "invalidated"),
              makeGrantRecord("appr_term_87", 87, "approved"),
            ],
          },
        },
      });

      await import("../index.js");
      await harness.readyPromise();

      // Multiple subsequent ui.get_state polls must produce zero startup retries.
      for (let i = 0; i < 4; i++) {
        const st = await harness.sendUiMessage({ type: "ui.get_state" });
        expect(st.ok).toBe(true);
        expect(st.state?.openHandoffs.some((h) => h.tabId === 86)).toBe(true);
        expect(st.state?.openHandoffs.some((h) => h.tabId === 87)).toBe(true);
        expect(st.state?.openHandoffs.some((h) => h.tabId === 88)).toBe(true);
      }

      const callsById = new Map<string, number>();
      for (const [id] of publishSpy.mock.calls) {
        callsById.set(id, (callsById.get(id) ?? 0) + 1);
      }
      expect(callsById.get("appr_term_86")).toBe(1);
      expect(callsById.get("appr_term_87")).toBe(1);
      expect(callsById.get("appr_missing_88")).toBe(1);
      expect(publishSpy).toHaveBeenCalledTimes(3);

      const retryWarnings = warnSpy.mock.calls.filter((call) =>
        String(call[0]).includes("startup linked handoff grant publish failed"),
      );
      expect(retryWarnings).toEqual([]);
    } finally {
      publishSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("(af) M4-R9: delayed refreshAttentionBadge suppresses stale approval notification and status transition calls clearApprovalNotification", async () => {
    const tabId = 88;
    const nowMs = Date.now();
    const approvalId = "appr_notif_88";
    const handoffId = "ho_notif_88";
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          byTab: {
            [String(tabId)]: {
              authorityRevision: 1,
              open: {
                handoffId,
                tabId,
                clientSessionId: "client_a",
                reason: "Confirm",
                prompt: "Approve?",
                state: "waiting_for_human",
                authorityRevision: 1,
                createdAtMs: nowMs - 1_000,
                expiresAtMs: nowMs + 60_000,
                requireApproval: true,
                approvalId,
                drainUnresolved: false,
              },
            },
          },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            {
              approvalId,
              operationId: `op_${approvalId}`,
              status: "pending" as const,
              unpublished: true as const,
              exemptFromTopFrameNavigation: true,
              createdAtMs: nowMs - 1_000,
              expiresAtMs: nowMs + 60_000,
              updatedAtMs: nowMs - 1_000,
              binding: {
                profileId: "prof_1",
                browserSessionId: "bs_1",
                clientSessionId: "client_a",
                tabId,
                leaseGeneration: "1",
                attachmentGeneration: "1",
                topDocumentGeneration: "1",
                targetFrameDocumentGeneration: "1",
                authorityRevision: 1,
                origins: ["https://allowed.example"],
                commandName: "browser_request_human" as const,
                normalizedParamsHash: "a".repeat(64),
                resolvedTargets: [],
                policyRev: 1,
              },
              humanDetails: {
                approvalId,
                operationId: `op_${approvalId}`,
                expiresAtMs: nowMs + 60_000,
                commandName: "browser_request_human" as const,
                context: "normal_lane" as const,
                tabId,
                origin: "https://allowed.example",
                targetOrigins: ["https://allowed.example"],
                summary: approvalId,
                actionDescription: approvalId,
              },
              summary: {
                approvalId,
                operationId: `op_${approvalId}`,
                commandName: "browser_request_human" as const,
                tabId,
                origin: "https://allowed.example",
                status: "pending" as const,
                summary: approvalId,
                expiresAtMs: nowMs + 60_000,
              },
            },
          ],
        },
      },
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          action: { setBadgeText: ReturnType<typeof vi.fn> };
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;

    // Delay badge refreshes once the unpublished grant is published.
    const pendingBadgeReleases: Array<() => void> = [];
    let holdBadge = false;
    chromeMock.action.setBadgeText.mockImplementation(async () => {
      if (holdBadge) {
        await new Promise<void>((resolve) => {
          pendingBadgeReleases.push(resolve);
        });
      }
    });

    // Enable badge hold when startup publishes the approval grant.
    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; unpublished?: boolean; status: string }>;
        };
        const g = payload.grants.find((x) => x.approvalId === approvalId);
        if (g && g.status === "pending" && g.unpublished === undefined) {
          holdBadge = true;
        }
      }
      return origSet(items);
    });

    await import("../index.js");
    await harness.readyPromise();

    // Pause/invalidate the approval while notifyPendingApproval is stuck awaiting refreshAttentionBadge.
    const pauseRes = await harness.sendUiMessage({ type: "ui.pause", reason: "invalidate_before_notify" });
    expect(pauseRes.ok).toBe(true);

    // Wait for invalidation and verify clearApprovalNotification was invoked.
    await vi.waitFor(() => {
      expect(chromeMock.notifications.clear).toHaveBeenCalledWith(`agy_approval_${approvalId}`);
    });

    // Release delayed badge refresh calls -> stale notification must NOT be created.
    holdBadge = false;
    while (pendingBadgeReleases.length > 0) {
      pendingBadgeReleases.shift()!();
    }
    await flushMicrotasks(4);

    expect(
      chromeMock.notifications.create.mock.calls.some((call) =>
        String(call[0]).includes(approvalId),
      ),
    ).toBe(false);
  });

  it.each([
    { label: "pause", tabId: 89, mode: "pause" as const },
    { label: "emergency_stop", tabId: 90, mode: "emergency_stop" as const },
    { label: "pause_and_resume_epoch_bump", tabId: 91, mode: "pause_resume" as const },
  ])(
    "(ag) M4-R11: $label during createLinkedApproval chrome.tabs.get() suppresses approval publication and preserves Reject recovery",
    async ({ tabId, mode }) => {
      const harness = installFakeChrome({
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
      });
      const chromeMock = (
        globalThis as unknown as {
          chrome: {
            tabs: { get: ReturnType<typeof vi.fn> };
            notifications: {
              create: ReturnType<typeof vi.fn>;
              clear: ReturnType<typeof vi.fn>;
            };
          };
        }
      ).chrome;
      const visibleNotifications = new Set<string>();
      chromeMock.notifications.create.mockImplementation(async (id: string) => {
        visibleNotifications.add(id);
        return id;
      });
      chromeMock.notifications.clear.mockImplementation(async (id: string) => {
        return visibleNotifications.delete(id);
      });

      await import("../index.js");
      await harness.readyPromise();

      // Disable HUD overlay so syncOverlayForTab does not issue chrome.tabs.get()
      // and the intercepted call strictly gates createLinkedApproval.
      const initState = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(initState.ok).toBe(true);
      const hudOffRes = await harness.sendUiMessage({
        type: "ui.settings_update",
        settings: { ...initState.state!.settings, showTakeoverHud: false },
      });
      expect(hudOffRes.ok).toBe(true);

      const claim = await harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: `claim_${tabId}`,
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 5_000,
        command: { tool: "browser_tab_claim", params: { tabId } },
      });
      expect(claim.body.status).toBe("ok");

      const origTabsGet = chromeMock.tabs.get.getMockImplementation()! as (
        requestedTabId: number,
      ) => Promise<unknown>;
      let holdTabsGet = true;
      let tabsGetEnteredResolve!: () => void;
      const tabsGetEntered = new Promise<void>((resolve) => {
        tabsGetEnteredResolve = resolve;
      });
      let releaseTabsGet!: () => void;
      chromeMock.tabs.get.mockImplementation(async (requestedTabId: number) => {
        if (holdTabsGet && requestedTabId === tabId) {
          holdTabsGet = false;
          tabsGetEnteredResolve();
          await new Promise<void>((resolve) => {
            releaseTabsGet = resolve;
          });
        }
        return origTabsGet(requestedTabId);
      });

      const hoPromise = harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: `ho_${tabId}`,
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Confirm",
            prompt: "Approve?",
            requireApproval: true,
            timeoutMs: 250,
          },
        },
      });
      await tabsGetEntered;

      // Verify zero grants exist in approvalStore/UI before the authority transition begins.
      const midState = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(midState.ok).toBe(true);
      expect(midState.state?.pendingApprovals ?? []).toEqual([]);
      const rawBeforeTransition = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as
        | { grants?: unknown[] }
        | undefined;
      expect(rawBeforeTransition?.grants ?? []).toEqual([]);

      if (mode === "pause") {
        const pauseRes = await harness.sendUiMessage({
          type: "ui.pause",
          reason: "pause_during_create",
        });
        expect(pauseRes.ok).toBe(true);
      } else if (mode === "emergency_stop") {
        const stopRes = await harness.sendUiMessage({
          type: "ui.emergency_stop",
          reason: "stop_during_create",
        });
        expect(stopRes.ok).toBe(true);
      } else {
        const pauseRes = await harness.sendUiMessage({
          type: "ui.pause",
          reason: "pause_before_resume_during_create",
        });
        expect(pauseRes.ok).toBe(true);
        const resumeRes = await harness.sendUiMessage({ type: "ui.resume" });
        expect(resumeRes.ok).toBe(true);
      }

      releaseTabsGet();

      const hoResp = await hoPromise;
      expect(hoResp.body.status).toBe("ok");
      if (hoResp.body.status === "ok" && hoResp.body.result.tool === "browser_request_human") {
        expect(hoResp.body.result.data.status).toBe(
          mode === "emergency_stop" ? "cancelled" : "timed_out",
        );
      }

      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(st.ok).toBe(true);
      expect(st.state?.pendingApprovals ?? []).toEqual([]);
      expect(
        [...visibleNotifications].filter((id) => id.startsWith("agy_approval_")),
      ).toEqual([]);

      const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.approvalId).toBeTruthy();

      const approveRes = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: open!.approvalId!,
      });
      expect(approveRes.ok).toBe(false);

      const rejectRes = await harness.sendUiMessage({
        type: "ui.reject",
        approvalId: open!.approvalId!,
        reason: "reject_after_superseded_create",
      });
      expect(rejectRes.ok).toBe(true);
      expect(rejectRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
      expect(
        [...visibleNotifications].filter((id) => id.startsWith("agy_approval_")),
      ).toEqual([]);
    },
  );

  it("(ah) M4-R10: deferred notifications.create racing ui.reject leaves zero visible approval notifications after settlement", async () => {
    const tabId = 92;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;
    const visibleNotifications = new Set<string>();
    let holdApprovalCreate = true;
    let createEnteredResolve!: () => void;
    const createEntered = new Promise<void>((resolve) => {
      createEnteredResolve = resolve;
    });
    let releaseCreate!: () => void;
    let createdApprovalNotifId = "";
    chromeMock.notifications.create.mockImplementation(async (id: string) => {
      if (holdApprovalCreate && id.startsWith("agy_approval_")) {
        holdApprovalCreate = false;
        createdApprovalNotifId = id;
        createEnteredResolve();
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
      }
      visibleNotifications.add(id);
      return id;
    });
    chromeMock.notifications.clear.mockImplementation(async (id: string) => {
      return visibleNotifications.delete(id);
    });

    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: { tabId, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      },
    });
    await createEntered;

    const approvalId = createdApprovalNotifId.replace(/^agy_approval_/, "");
    const rejectRes = await harness.sendUiMessage({
      type: "ui.reject",
      approvalId,
      reason: "reject_during_create",
    });
    expect(rejectRes.ok).toBe(true);
    await hoPromise;

    releaseCreate();
    await vi.waitFor(() => {
      expect(
        chromeMock.notifications.clear.mock.calls.filter(
          (call) => call[0] === createdApprovalNotifId,
        ).length,
      ).toBeGreaterThanOrEqual(2);
    });
    expect(
      [...visibleNotifications].filter((id) => id.startsWith("agy_approval_")),
    ).toEqual([]);
  });

  it("(ai) M4-R11: already-paused browser_request_human(requireApproval: true) publishes, notifies, and allows ui.approve", async () => {
    const tabId = 93;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;
    const visibleNotifications = new Set<string>();
    chromeMock.notifications.create.mockImplementation(async (id: string) => {
      visibleNotifications.add(id);
      return id;
    });
    chromeMock.notifications.clear.mockImplementation(async (id: string) => {
      return visibleNotifications.delete(id);
    });

    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const pauseRes = await harness.sendUiMessage({
      type: "ui.pause",
      reason: "already_paused_before_handoff",
    });
    expect(pauseRes.ok).toBe(true);

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: {
          tabId,
          reason: "Confirm while paused",
          prompt: "Approve while paused?",
          requireApproval: true,
        },
      },
    });

    let approvalId = "";
    await vi.waitFor(async () => {
      const st = await harness.sendUiMessage({ type: "ui.get_state" });
      const pending = st.state?.pendingApprovals ?? [];
      expect(pending.length).toBe(1);
      approvalId = pending[0]!.approvalId;
      expect(visibleNotifications.has(`agy_approval_${approvalId}`)).toBe(true);
    });

    const approveRes = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId,
    });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);

    const hoResp = await hoPromise;
    expect(hoResp.body.status).toBe("ok");
    if (hoResp.body.status === "ok" && hoResp.body.result.tool === "browser_request_human") {
      expect(hoResp.body.result.data.status).toBe("approved");
      expect(hoResp.body.result.data.approvalId).toBe(approvalId);
    }
  });

  it("(aj) M4-R11: startup persisted paused=true with unpublished linked grant suppresses publish/notify, preserves waiting_for_human, and allows ui.handoff_resolve(rejected)", async () => {
    const tabId = 94;
    const handoffId = "hf_r11_startup_paused";
    const approvalId = "appr_r11_startup_paused";
    const nowMs = Date.now();
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "user_pause" },
        [HANDOFF_STORAGE_KEY]: {
          byTab: {
            [String(tabId)]: {
              authorityRevision: 1,
              open: {
                handoffId,
                tabId,
                clientSessionId: "client_a",
                reason: "Confirm",
                prompt: "Approve?",
                state: "waiting_for_human" as const,
                authorityRevision: 1,
                createdAtMs: nowMs - 1_000,
                expiresAtMs: nowMs + 60_000,
                requireApproval: true,
                approvalId,
                drainUnresolved: false,
              },
            },
          },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            {
              approvalId,
              operationId: `op_${approvalId}`,
              status: "pending" as const,
              unpublished: true as const,
              exemptFromTopFrameNavigation: true,
              createdAtMs: nowMs - 1_000,
              expiresAtMs: nowMs + 60_000,
              updatedAtMs: nowMs - 1_000,
              binding: {
                profileId: "prof_1",
                browserSessionId: "bs_1",
                clientSessionId: "client_a",
                tabId,
                leaseGeneration: "1",
                attachmentGeneration: "1",
                topDocumentGeneration: "1",
                targetFrameDocumentGeneration: "1",
                authorityRevision: 1,
                origins: ["https://allowed.example"],
                commandName: "browser_request_human" as const,
                normalizedParamsHash: "b".repeat(64),
                resolvedTargets: [],
                policyRev: 1,
              },
              humanDetails: {
                approvalId,
                operationId: `op_${approvalId}`,
                expiresAtMs: nowMs + 60_000,
                commandName: "browser_request_human" as const,
                context: "normal_lane" as const,
                tabId,
                origin: "https://allowed.example",
                targetOrigins: ["https://allowed.example"],
                summary: approvalId,
                actionDescription: approvalId,
              },
              summary: {
                approvalId,
                operationId: `op_${approvalId}`,
                commandName: "browser_request_human" as const,
                tabId,
                origin: "https://allowed.example",
                status: "pending" as const,
                summary: approvalId,
                expiresAtMs: nowMs + 60_000,
              },
            },
          ],
        },
      },
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;
    const visibleNotifications = new Set<string>();
    chromeMock.notifications.create.mockImplementation(async (id: string) => {
      visibleNotifications.add(id);
      return id;
    });
    chromeMock.notifications.clear.mockImplementation(async (id: string) => {
      return visibleNotifications.delete(id);
    });

    await import("../index.js");
    await harness.readyPromise();

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(st.ok).toBe(true);
    expect(st.state?.paused).toBe(true);
    expect(st.state?.pendingApprovals ?? []).toEqual([]);
    expect(
      chromeMock.notifications.create.mock.calls.some((call) =>
        String(call[0]).startsWith("agy_approval_"),
      ),
    ).toBe(false);
    expect([...visibleNotifications].filter((id) => id.startsWith("agy_approval_"))).toEqual([]);

    const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(open?.state).toBe("waiting_for_human");
    expect(open?.approvalId).toBe(approvalId);

    const approveRes = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId,
    });
    expect(approveRes.ok).toBe(false);

    const resolveRes = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId,
      status: "rejected",
      note: "rejected_while_paused_after_startup",
    });
    expect(resolveRes.ok).toBe(true);
    expect(resolveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
  });

  it("(ak) M4-R11: pause during publishGrant Write #1 creates zero pending approval notifications", async () => {
    const tabId = 95;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;
    const visibleNotifications = new Set<string>();
    chromeMock.notifications.create.mockImplementation(async (id: string) => {
      visibleNotifications.add(id);
      return id;
    });
    chromeMock.notifications.clear.mockImplementation(async (id: string) => {
      return visibleNotifications.delete(id);
    });

    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    let intercepted = false;
    harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (!intercepted && APPROVALS_STORAGE_KEY in items) {
        const payload = items[APPROVALS_STORAGE_KEY] as {
          grants: Array<{ approvalId: string; status: string; unpublished?: boolean; binding: { tabId: number } }>;
        };
        const target = payload.grants.find(
          (g) => g.binding.tabId === tabId && g.status === "pending" && g.unpublished === undefined,
        );
        if (target) {
          intercepted = true;
          await origSet(items);
          // Pause directly inside Write #1 before publishGrant commits in memory.
          const pauseRes = await harness.sendUiMessage({
            type: "ui.pause",
            reason: "pause_during_publish_write1",
          });
          expect(pauseRes.ok).toBe(true);
          return;
        }
      }
      return origSet(items);
    });

    const hoPromise = harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: {
          tabId,
          reason: "Confirm",
          prompt: "Approve?",
          requireApproval: true,
          timeoutMs: 250,
        },
      },
    });

    const hoResp = await hoPromise;
    expect(intercepted).toBe(true);
    expect(hoResp.body.status).toBe("ok");

    expect(
      chromeMock.notifications.create.mock.calls.some((call) =>
        String(call[0]).startsWith("agy_approval_"),
      ),
    ).toBe(false);
    expect([...visibleNotifications].filter((id) => id.startsWith("agy_approval_"))).toEqual([]);

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(st.state?.pendingApprovals ?? []).toEqual([]);
    const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(open?.state).toBe("waiting_for_human");
    expect(
      (await harness.sendUiMessage({ type: "ui.approve", approvalId: open!.approvalId! })).ok,
    ).toBe(false);
    expect(
      (
        await harness.sendUiMessage({
          type: "ui.handoff_resolve",
          tabId,
          handoffId: open!.handoffId,
          status: "rejected",
        })
      ).ok,
    ).toBe(true);
  });

  it("(al) M4-R11: failed supersession invalidation write preserves waiting_for_human, rejects ui.approve, allows ui.handoff_resolve(rejected), and flushes durably on next ui.get_state", async () => {
    const tabId = 96;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    const chromeMock = (
      globalThis as unknown as {
        chrome: {
          notifications: {
            create: ReturnType<typeof vi.fn>;
            clear: ReturnType<typeof vi.fn>;
          };
        };
      }
    ).chrome;
    chromeMock.notifications.create.mockImplementation(async (id: string) => id);
    chromeMock.notifications.clear.mockImplementation(async () => true);

    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness.sessionStorage.set.getMockImplementation()!;
    let write1Seen = false;
    let failInvalidationWrites = false;
    let supersessionGrantId = "";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{
              approvalId: string;
              status: string;
              unpublished?: boolean;
              binding: { tabId: number };
            }>;
          };
          const target = payload.grants.find((g) => g.binding.tabId === tabId);
          if (!write1Seen && target && target.status === "pending" && target.unpublished === undefined) {
            write1Seen = true;
            supersessionGrantId = target.approvalId;
            await origSet(items);
            const pauseRes = await harness.sendUiMessage({
              type: "ui.pause",
              reason: "pause_during_write1_before_fail",
            });
            expect(pauseRes.ok).toBe(true);
            const resumeRes = await harness.sendUiMessage({ type: "ui.resume" });
            expect(resumeRes.ok).toBe(true);
            failInvalidationWrites = true;
            return;
          }
          if (failInvalidationWrites) {
            throw new Error("simulated supersession invalidation persist failure");
          }
        }
        return origSet(items);
      });

      const hoPromise = harness.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: `ho_${tabId}`,
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Confirm",
            prompt: "Approve?",
            requireApproval: true,
            timeoutMs: 250,
          },
        },
      });

      const hoResp = await hoPromise;
      expect(write1Seen).toBe(true);
      expect(hoResp.body.status).toBe("ok");

      // While approval storage writes keep failing, waiting_for_human stays open,
      // ui.approve fails, and ui.handoff_resolve(rejected) succeeds cleanly.
      const stDuringOutage = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(stDuringOutage.ok).toBe(true);
      expect(stDuringOutage.state?.pendingApprovals ?? []).toEqual([]);
      const open = stDuringOutage.state?.openHandoffs.find((h) => h.tabId === tabId);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.approvalId).toBe(supersessionGrantId);

      const approveRes = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: supersessionGrantId,
      });
      expect(approveRes.ok).toBe(false);

      const stalePersisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(
        stalePersisted.grants.find((g) => g.approvalId === supersessionGrantId)?.status,
      ).toBe("pending");

      const resolveRes = await harness.sendUiMessage({
        type: "ui.handoff_resolve",
        tabId,
        handoffId: open!.handoffId,
        status: "rejected",
        note: "rejected_during_storage_outage",
      });
      expect(resolveRes.ok).toBe(true);
      expect(resolveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);

      // Restore storage and verify the next ui.get_state flushes the durable invalidation.
      failInvalidationWrites = false;
      const stAfterRecovery = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(stAfterRecovery.ok).toBe(true);

      const flushedPersisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{
          approvalId: string;
          status: string;
          statusReason?: string;
          unpublished?: boolean;
        }>;
      };
      expect(
        flushedPersisted.grants.find((g) => g.approvalId === supersessionGrantId),
      ).toMatchObject({
        status: "invalidated",
        statusReason: "superseded",
        unpublished: true,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(am) M4-R12: SW restart after Write #1 publishPending supersession + Pause+Resume + failed invalidation write invalidates grant before UI/approve and preserves waiting_for_human", async () => {
    const tabId = 97;
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness1.readyPromise();

    const claim = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness1.sessionStorage.set.getMockImplementation()!;
    let write1Seen = false;
    let failInvalidationWrites = false;
    let supersessionGrantId = "";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness1.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{
              approvalId: string;
              status: string;
              unpublished?: boolean;
              publishPending?: boolean;
              createdAuthorityEpoch?: number;
              binding: { tabId: number };
            }>;
          };
          const target = payload.grants.find((g) => g.binding.tabId === tabId);
          if (
            !write1Seen &&
            target &&
            target.status === "pending" &&
            target.unpublished === true &&
            target.publishPending === true
          ) {
            write1Seen = true;
            supersessionGrantId = target.approvalId;
            await origSet(items);
            const pauseRes = await harness1.sendUiMessage({
              type: "ui.pause",
              reason: "pause_during_r12_write1",
            });
            expect(pauseRes.ok).toBe(true);
            const resumeRes = await harness1.sendUiMessage({ type: "ui.resume" });
            expect(resumeRes.ok).toBe(true);
            failInvalidationWrites = true;
            return;
          }
          if (failInvalidationWrites) {
            throw new Error("simulated r12 write1 invalidation persist failure");
          }
        }
        return origSet(items);
      });

      const hoResp = await harness1.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: `ho_${tabId}`,
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Confirm W1",
            prompt: "Approve W1?",
            requireApproval: true,
            timeoutMs: 250,
          },
        },
      });
      expect(write1Seen).toBe(true);
      expect(hoResp.body.status).toBe("ok");

      const persistedPause = harness1.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
        paused: boolean;
        authorityEpoch?: number;
      };
      expect(persistedPause.paused).toBe(false);
      expect(persistedPause.authorityEpoch).toBeGreaterThanOrEqual(2);

      const persistedApprovals = harness1.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{
          approvalId: string;
          status: string;
          unpublished?: boolean;
          publishPending?: boolean;
          createdAuthorityEpoch?: number;
        }>;
      };
      expect(
        persistedApprovals.grants.find((g) => g.approvalId === supersessionGrantId),
      ).toMatchObject({
        status: "pending",
        unpublished: true,
        publishPending: true,
        createdAuthorityEpoch: 0,
      });

      // Simulate full MV3 service-worker restart using persisted storage.
      const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
      const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
      vi.resetModules();
      const harness2 = installFakeChrome({
        initialLocal: savedLocal,
        initialSession: savedSession,
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
      });
      await import("../index.js");
      await harness2.readyPromise();

      const st = await harness2.sendUiMessage({ type: "ui.get_state" });
      expect(st.ok).toBe(true);
      expect(st.state?.pendingApprovals ?? []).toEqual([]);
      const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.approvalId).toBe(supersessionGrantId);

      const approveRes = await harness2.sendUiMessage({
        type: "ui.approve",
        approvalId: supersessionGrantId,
      });
      expect(approveRes.ok).toBe(false);

      const resolveRes = await harness2.sendUiMessage({
        type: "ui.handoff_resolve",
        tabId,
        handoffId: open!.handoffId,
        status: "rejected",
        note: "rejected_after_r12_w1_restart",
      });
      expect(resolveRes.ok).toBe(true);
      expect(resolveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);

      const postRestartApprovals = harness2.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(
        postRestartApprovals.grants.find((g) => g.approvalId === supersessionGrantId),
      ).toMatchObject({
        status: "invalidated",
        statusReason: "superseded_authority_epoch",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(an) M4-R12: SW restart after Write #2 supersession + Pause+Resume + failed invalidation write invalidates grant via persistedAuthorityEpoch before UI/approve and preserves waiting_for_human", async () => {
    const tabId = 98;
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness1.readyPromise();

    const claim = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    const origSet = harness1.sessionStorage.set.getMockImplementation()!;
    let write2Seen = false;
    let failInvalidationWrites = false;
    let supersessionGrantId = "";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness1.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{
              approvalId: string;
              status: string;
              unpublished?: boolean;
              publishPending?: boolean;
              createdAuthorityEpoch?: number;
              binding: { tabId: number };
            }>;
          };
          const target = payload.grants.find((g) => g.binding.tabId === tabId);
          if (
            !write2Seen &&
            target &&
            target.status === "pending" &&
            target.unpublished === undefined &&
            target.publishPending === undefined
          ) {
            write2Seen = true;
            supersessionGrantId = target.approvalId;
            await origSet(items);
            const pauseRes = await harness1.sendUiMessage({
              type: "ui.pause",
              reason: "pause_during_r12_write2",
            });
            expect(pauseRes.ok).toBe(true);
            const resumeRes = await harness1.sendUiMessage({ type: "ui.resume" });
            expect(resumeRes.ok).toBe(true);
            failInvalidationWrites = true;
            return;
          }
          if (failInvalidationWrites) {
            throw new Error("simulated r12 write2 invalidation persist failure");
          }
        }
        return origSet(items);
      });

      const hoResp = await harness1.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: `ho_${tabId}`,
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_request_human",
          params: {
            tabId,
            reason: "Confirm W2",
            prompt: "Approve W2?",
            requireApproval: true,
            timeoutMs: 250,
          },
        },
      });
      expect(write2Seen).toBe(true);
      expect(hoResp.body.status).toBe("ok");

      const persistedPause = harness1.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
        paused: boolean;
        authorityEpoch?: number;
      };
      expect(persistedPause.paused).toBe(false);
      expect(persistedPause.authorityEpoch).toBeGreaterThanOrEqual(2);

      // Confirm on disk Write #2 cleared hidden markers while retaining createdAuthorityEpoch: 0.
      const stale = harness1.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{
          approvalId: string;
          status: string;
          unpublished?: boolean;
          publishPending?: boolean;
          createdAuthorityEpoch?: number;
        }>;
      };
      const staleTarget = stale.grants.find((g) => g.approvalId === supersessionGrantId);
      expect(staleTarget?.status).toBe("pending");
      expect(staleTarget?.unpublished).toBeUndefined();
      expect(staleTarget?.publishPending).toBeUndefined();
      expect(staleTarget?.createdAuthorityEpoch).toBe(0);

      // Simulate full MV3 service-worker restart using persisted storage.
      const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
      const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
      vi.resetModules();
      const harness2 = installFakeChrome({
        initialLocal: savedLocal,
        initialSession: savedSession,
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
      });
      await import("../index.js");
      await harness2.readyPromise();

      const st = await harness2.sendUiMessage({ type: "ui.get_state" });
      expect(st.ok).toBe(true);
      expect(st.state?.pendingApprovals ?? []).toEqual([]);
      const open = st.state?.openHandoffs.find((h) => h.tabId === tabId);
      expect(open?.state).toBe("waiting_for_human");
      expect(open?.approvalId).toBe(supersessionGrantId);

      const approveRes = await harness2.sendUiMessage({
        type: "ui.approve",
        approvalId: supersessionGrantId,
      });
      expect(approveRes.ok).toBe(false);

      const resolveRes = await harness2.sendUiMessage({
        type: "ui.handoff_resolve",
        tabId,
        handoffId: open!.handoffId,
        status: "rejected",
        note: "rejected_after_r12_w2_restart",
      });
      expect(resolveRes.ok).toBe(true);
      expect(resolveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);

      const postRestartApprovals = harness2.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(
        postRestartApprovals.grants.find((g) => g.approvalId === supersessionGrantId),
      ).toMatchObject({
        status: "invalidated",
        statusReason: "superseded_authority_epoch",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(ao) M4-R13: cold-start Emergency Stop before ensureInit with persisted unpaused epoch 2 persists epoch 3 and stays paused across restart", async () => {
    let releaseHydration!: () => void;
    const hydrationGate = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    const harness1 = installFakeChrome({
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: false, authorityEpoch: 2 },
      },
      initialTabs: [makeTab(101, "https://allowed.example/")],
    });
    const origGet = harness1.sessionStorage.get.getMockImplementation()!;
    harness1.sessionStorage.get.mockImplementation(async (keys) => {
      await hydrationGate;
      return origGet(keys);
    });

    await import("../index.js");
    // Fire emergency-stop hotkey BEFORE ensureInit() finishes loading persisted epoch 2.
    harness1.emitCommand("emergency-stop");
    releaseHydration();
    await harness1.readyPromise();
    await flushMicrotasks(8);

    const persisted1 = harness1.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
      paused: boolean;
      authorityEpoch?: number;
    };
    expect(persisted1.paused).toBe(true);
    expect(persisted1.authorityEpoch).toBe(3);

    // Second SW restart must remain paused at epoch 3.
    const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
    const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
    vi.resetModules();
    const harness2 = installFakeChrome({
      initialLocal: savedLocal,
      initialSession: savedSession,
      initialTabs: [makeTab(101, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness2.readyPromise();

    const st = await harness2.sendUiMessage({ type: "ui.get_state" });
    expect(st.ok).toBe(true);
    expect(st.state?.paused).toBe(true);
  });

  it("(ap) M4-R13: cold-start ui.resume before ensureInit with persisted paused epoch 3 succeeds on first click with epoch 4", async () => {
    let releaseHydration!: () => void;
    const hydrationGate = new Promise<void>((resolve) => {
      releaseHydration = resolve;
    });
    const harness = installFakeChrome({
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: true, reason: "persisted_pause", authorityEpoch: 3 },
      },
      initialTabs: [makeTab(102, "https://allowed.example/")],
    });
    const origGet = harness.sessionStorage.get.getMockImplementation()!;
    harness.sessionStorage.get.mockImplementation(async (keys) => {
      await hydrationGate;
      return origGet(keys);
    });

    await import("../index.js");
    // Dispatch ui.resume while ensureInit() is still blocked on hydration.
    const resumePromise = harness.sendUiMessage({ type: "ui.resume" });
    await flushMicrotasks(2);
    releaseHydration();
    const resumeRes = await resumePromise;

    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.state?.paused).toBe(false);
    const persisted = harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
      paused: boolean;
      authorityEpoch?: number;
    };
    expect(persisted.paused).toBe(false);
    expect(persisted.authorityEpoch).toBe(4);
  });

  it("(aq) M4-R13: already-paused published handoff approval survives SW restart and can still be approved", async () => {
    const tabId = 103;
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness1.readyPromise();

    const claim = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Pause first, then request a handoff requiring approval while paused.
    const pauseRes = await harness1.sendUiMessage({ type: "ui.pause", reason: "paused_before_handoff" });
    expect(pauseRes.ok).toBe(true);

    const hoResp = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: {
          tabId,
          reason: "Confirm while paused",
          prompt: "Approve?",
          requireApproval: true,
          timeoutMs: 150,
        },
      },
    });
    expect(hoResp.body.status).toBe("ok");

    const st1 = await harness1.sendUiMessage({ type: "ui.get_state" });
    expect(st1.state?.paused).toBe(true);
    const open1 = st1.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(open1?.approvalId).toBeTruthy();
    expect(st1.state?.pendingApprovals?.some((a) => a.approvalId === open1?.approvalId)).toBe(true);

    // Restart SW while still paused and verify the published same-epoch approval survives and can be approved.
    const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
    const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
    vi.resetModules();
    const harness2 = installFakeChrome({
      initialLocal: savedLocal,
      initialSession: savedSession,
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness2.readyPromise();

    const st2 = await harness2.sendUiMessage({ type: "ui.get_state" });
    expect(st2.ok).toBe(true);
    expect(st2.state?.paused).toBe(true);
    expect(st2.state?.pendingApprovals?.some((a) => a.approvalId === open1!.approvalId)).toBe(true);

    const approveRes = await harness2.sendUiMessage({
      type: "ui.approve",
      approvalId: open1!.approvalId!,
    });
    expect(approveRes.ok).toBe(true);
    expect(approveRes.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
  });

  it("(ar) M4-R13: pause+resume during drainTab before createLinkedApproval + failed invalidation write + SW restart invalidates grant via initialGlobalEpoch", async () => {
    const tabId = 104;
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    let releaseIncumbent!: () => void;
    let incumbentInFlight = false;
    const incumbentGate = new Promise<void>((resolve) => {
      releaseIncumbent = resolve;
    });
    const origSendCmd = harness1.debuggerSendCommand.getMockImplementation()! as (
      target: unknown,
      method: string,
      params?: unknown,
    ) => Promise<unknown>;
    harness1.debuggerSendCommand.mockImplementation(async (target: unknown, method: string, params?: unknown) => {
      if (method === "Accessibility.getFullAXTree") {
        incumbentInFlight = true;
        await incumbentGate;
      }
      return origSendCmd(target, method, params);
    });

    await import("../index.js");
    await harness1.readyPromise();

    const claim = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Start an incumbent snapshot so drainTab blocks until we release it.
    const snapPromise = harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `snap_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: { tool: "browser_snapshot", params: { tabId } },
    });
    await vi.waitFor(() => expect(incumbentInFlight).toBe(true));

    // Start handoff while epoch is 0; requestHuman captures initialGlobalEpoch = 0 before drainTab.
    const hoPromise = harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 10_000,
      command: {
        tool: "browser_request_human",
        params: {
          tabId,
          reason: "Drain epoch race",
          prompt: "Approve?",
          requireApproval: true,
          timeoutMs: 250,
        },
      },
    });
    await vi.waitFor(async () => {
      const st = await harness1.sendUiMessage({ type: "ui.get_state" });
      expect(st.state?.openHandoffs.some((h) => h.tabId === tabId && h.state === "handoff_pending")).toBe(true);
    });

    // Fail invalidation writes on APPROVALS_STORAGE_KEY once pause+resume happens during drainTab,
    // while still allowing createGrant's initial write to persist the stale grant on disk.
    const origSet = harness1.sessionStorage.set.getMockImplementation()!;
    let capturedGrantId = "";
    let createdSeen = false;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness1.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          const payload = items[APPROVALS_STORAGE_KEY] as {
            grants: Array<{ approvalId: string; status: string; binding: { tabId: number } }>;
          };
          const rec = payload.grants.find((g) => g.binding.tabId === tabId);
          if (rec && rec.status === "pending" && !createdSeen) {
            createdSeen = true;
            capturedGrantId = rec.approvalId;
            return origSet(items);
          }
          if (createdSeen) {
            throw new Error("simulated r13 drain invalidation persist failure");
          }
        }
        return origSet(items);
      });

      const pauseRes = await harness1.sendUiMessage({ type: "ui.pause", reason: "pause_in_drain" });
      expect(pauseRes.ok).toBe(true);
      const resumeRes = await harness1.sendUiMessage({ type: "ui.resume" });
      expect(resumeRes.ok).toBe(true);

      // Release incumbent so drainTab finishes and createLinkedApproval runs.
      releaseIncumbent();
      await snapPromise;
      await hoPromise;

      expect(capturedGrantId).not.toBe("");
      const stale = harness1.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; createdAuthorityEpoch?: number }>;
      };
      expect(stale.grants.find((g) => g.approvalId === capturedGrantId)?.createdAuthorityEpoch).toBe(0);

      // Restart SW and confirm grant is invalidated via persisted authority epoch.
      const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
      const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
      vi.resetModules();
      const harness2 = installFakeChrome({
        initialLocal: savedLocal,
        initialSession: savedSession,
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
      });
      await import("../index.js");
      await harness2.readyPromise();

      const st2 = await harness2.sendUiMessage({ type: "ui.get_state" });
      expect(st2.state?.pendingApprovals ?? []).toEqual([]);
      const postApprovals = harness2.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(postApprovals.grants.find((g) => g.approvalId === capturedGrantId)).toMatchObject({
        status: "invalidated",
        statusReason: "superseded_authority_epoch",
      });
    } finally {
      releaseIncumbent();
      warnSpy.mockRestore();
    }
  });

  it("(as) M4-R13: ordinary approved browser_tab_open grant + failed invalidation write + Pause+Resume + SW restart is invalidated before continuation consume", async () => {
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(105, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness1.readyPromise();

    const upd = await harness1.sendUiMessage({
      type: "ui.settings_update",
      settings: { autonomyMode: "strict" },
    });
    expect(upd.ok).toBe(true);

    const openPending = await harness1.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: "tab_open_1",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_open", params: { url: "https://allowed.example/next" } },
    });
    expect(openPending.body.status).toBe("error");
    if (openPending.body.status !== "error") return;
    expect(openPending.body.error.code).toBe("APPROVAL_PENDING");
    const details = openPending.body.error.details as {
      approvalId: string;
      operationId: string;
    };

    const approveRes = await harness1.sendUiMessage({
      type: "ui.approve",
      approvalId: details.approvalId,
    });
    expect(approveRes.ok).toBe(true);

    // Fail APPROVALS_STORAGE_KEY writes during pause so approved grant stays on disk.
    const origSet = harness1.sessionStorage.set.getMockImplementation()!;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      harness1.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          throw new Error("simulated r13 tab_open invalidation write failure");
        }
        return origSet(items);
      });

      const pauseRes = await harness1.sendUiMessage({ type: "ui.pause", reason: "pause_after_approve" });
      expect(pauseRes.ok).toBe(true);
      const resumeRes = await harness1.sendUiMessage({ type: "ui.resume" });
      expect(resumeRes.ok).toBe(true);

      const stale = harness1.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; createdAuthorityEpoch?: number }>;
      };
      expect(stale.grants.find((g) => g.approvalId === details.approvalId)).toMatchObject({
        status: "approved",
        createdAuthorityEpoch: 0,
      });

      // Restart SW and verify grant is invalidated before continuation consume.
      const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
      const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
      vi.resetModules();
      const harness2 = installFakeChrome({
        initialLocal: savedLocal,
        initialSession: savedSession,
        initialTabs: [makeTab(105, "https://allowed.example/")],
      });
      await import("../index.js");
      await harness2.readyPromise();

      const replay = await harness2.sendNativeAndWaitResponse({
        v: 1,
        kind: "request",
        id: "tab_open_replay",
        clientSessionId: "client_a",
        connectionId: "conn_1",
        session: "sess_1",
        deadlineMs: 5_000,
        approvalContinuation: {
          approvalId: details.approvalId,
          operationId: details.operationId,
        },
        command: { tool: "browser_tab_open", params: { url: "https://allowed.example/next" } },
      });
      expect(replay.body.status).toBe("error");
      if (replay.body.status === "error") {
        expect(replay.body.error.code).toBe("APPROVAL_INVALIDATED");
      }

      const postApprovals = harness2.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(postApprovals.grants.find((g) => g.approvalId === details.approvalId)).toMatchObject({
        status: "invalidated",
        statusReason: "superseded_authority_epoch",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(at) M4-R14: cold-start Emergency Stop persists when approval storage throws during ensureInit startup supersession", async () => {
    const staleGrantId = "appr_r14_stale_startup";
    const harness1 = installFakeChrome({
      initialTabs: [makeTab(106, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: false, authorityEpoch: 2 },
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            {
              approvalId: staleGrantId,
              operationId: "op_r14_stale_startup",
              status: "pending",
              binding: {
                profileId: "prof_1",
                browserSessionId: "bs_1",
                clientSessionId: "client_a",
                tabId: 106,
                leaseGeneration: "1",
                attachmentGeneration: "1",
                topDocumentGeneration: "1",
                targetFrameDocumentGeneration: "1",
                authorityRevision: 1,
                origins: ["https://allowed.example"],
                commandName: "browser_click",
                normalizedParamsHash: "a".repeat(64),
                resolvedTargets: [],
                policyRev: 1,
              },
              humanDetails: {
                approvalId: staleGrantId,
                operationId: "op_r14_stale_startup",
                expiresAtMs: Date.now() + 60_000,
                commandName: "browser_click",
                context: "normal_lane",
                tabId: 106,
                origin: "https://allowed.example",
                targetOrigins: ["https://allowed.example"],
                summary: "stale startup grant",
                actionDescription: "click",
              },
              summary: {
                approvalId: staleGrantId,
                operationId: "op_r14_stale_startup",
                commandName: "browser_click",
                tabId: 106,
                origin: "https://allowed.example",
                status: "pending",
                summary: "stale startup grant",
                expiresAtMs: Date.now() + 60_000,
              },
              createdAtMs: Date.now() - 1_000,
              expiresAtMs: Date.now() + 60_000,
              updatedAtMs: Date.now() - 1_000,
              createdAuthorityEpoch: 1,
            },
          ],
        },
      },
    });
    const origSet = harness1.sessionStorage.set.getMockImplementation()!;
    harness1.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (APPROVALS_STORAGE_KEY in items) {
        throw new Error("simulated approval storage write failure on startup supersession");
      }
      return origSet(items);
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await import("../index.js");
      await flushMicrotasks(4);

      // Fire Emergency Stop despite approval storage failing during ensureInit() supersession.
      harness1.emitCommand("emergency-stop");
      await flushMicrotasks(8);

      const persisted1 = harness1.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
        paused: boolean;
        authorityEpoch?: number;
      };
      expect(persisted1.paused).toBe(true);
      expect(persisted1.authorityEpoch).toBe(3);

      // Also verify ui.pause works cleanly under the same failing approval storage condition.
      const pauseRes = await harness1.sendUiMessage({ type: "ui.pause", reason: "ui_pause_r14" });
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.state?.paused).toBe(true);

      // Restart with storage recovered and verify paused: true + epoch >= 4 persists and stale grant is invalidated.
      const savedLocal = Object.fromEntries(harness1.localStorage.data.entries());
      const savedSession = Object.fromEntries(harness1.sessionStorage.data.entries());
      vi.resetModules();
      const harness2 = installFakeChrome({
        initialLocal: savedLocal,
        initialSession: savedSession,
        initialTabs: [makeTab(106, "https://allowed.example/")],
      });
      await import("../index.js");
      await harness2.readyPromise();

      const st2 = await harness2.sendUiMessage({ type: "ui.get_state" });
      expect(st2.ok).toBe(true);
      expect(st2.state?.paused).toBe(true);
      expect(st2.state?.pendingApprovals ?? []).toEqual([]);
      const postPause = harness2.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
        paused: boolean;
        authorityEpoch?: number;
      };
      expect(postPause.paused).toBe(true);
      expect(postPause.authorityEpoch).toBeGreaterThanOrEqual(3);
      const postApprovals = harness2.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(postApprovals.grants.find((g) => g.approvalId === staleGrantId)).toMatchObject({
        status: "invalidated",
        statusReason: "superseded_authority_epoch",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(au) M4-R14: live resumeGlobal invalidates prior-epoch published handoff grants identically to restart", async () => {
    const tabId = 107;
    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
    });
    await import("../index.js");
    await harness.readyPromise();

    const claim = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `claim_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId } },
    });
    expect(claim.body.status).toBe("ok");

    // Pause first (epoch 1), then open a handoff requiring approval while paused (created at epoch 1).
    const pauseRes = await harness.sendUiMessage({ type: "ui.pause", reason: "pause_before_ho" });
    expect(pauseRes.ok).toBe(true);

    const hoResp = await harness.sendNativeAndWaitResponse({
      v: 1,
      kind: "request",
      id: `ho_${tabId}`,
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_request_human",
        params: {
          tabId,
          reason: "Paused handoff approval",
          prompt: "Approve?",
          requireApproval: true,
          timeoutMs: 250,
        },
      },
    });
    expect(hoResp.body.status).toBe("ok");

    const stPaused = await harness.sendUiMessage({ type: "ui.get_state" });
    const open = stPaused.state?.openHandoffs.find((h) => h.tabId === tabId);
    expect(open?.approvalId).toBeTruthy();
    const approvalId = open!.approvalId!;
    expect(stPaused.state?.pendingApprovals?.some((a) => a.approvalId === approvalId)).toBe(true);

    // Live resume increments epoch to 2 and MUST invalidate the epoch-1 handoff approval grant.
    const resumeRes = await harness.sendUiMessage({ type: "ui.resume" });
    expect(resumeRes.ok).toBe(true);
    expect(resumeRes.state?.paused).toBe(false);

    await vi.waitFor(async () => {
      const stAfter = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(stAfter.state?.pendingApprovals?.some((a) => a.approvalId === approvalId)).toBe(false);
    });

    const approvals = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
    };
    expect(approvals.grants.find((g) => g.approvalId === approvalId)).toMatchObject({
      status: "invalidated",
      statusReason: "resumed_authority_epoch",
    });

    const approveAfterResume = await harness.sendUiMessage({
      type: "ui.approve",
      approvalId,
    });
    expect(approveAfterResume.ok).toBe(false);
  });

  it("(av) M4-R14: ensureAuthorityHydrated retry after setAccessLevel failure preserves already-latched Emergency Stop", async () => {
    const harness = installFakeChrome({
      initialTabs: [makeTab(108, "https://allowed.example/")],
      initialSession: {
        [PAUSE_STORAGE_KEY]: { paused: false, authorityEpoch: 2 },
      },
    });
    let failFirstAccessLevel = true;
    const origSetAccessLevel = harness.sessionStorage.setAccessLevel.getMockImplementation()!;
    harness.sessionStorage.setAccessLevel.mockImplementation(async () => {
      if (failFirstAccessLevel) {
        failFirstAccessLevel = false;
        throw new Error("transient setAccessLevel error");
      }
      return origSetAccessLevel();
    });

    await import("../index.js");
    await flushMicrotasks(4);

    // Now trigger Emergency Stop; retry of ensureAuthorityHydrated() runs policy.load() (paused: false, epoch 2)
    // and MUST preserve the latched emergency stop and persist paused: true with epoch 3.
    harness.emitCommand("emergency-stop");
    await flushMicrotasks(8);

    const persisted = harness.sessionStorage.data.get(PAUSE_STORAGE_KEY) as {
      paused: boolean;
      authorityEpoch?: number;
    };
    expect(persisted.paused).toBe(true);
    expect(persisted.authorityEpoch).toBe(3);

    const st = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(st.ok).toBe(true);
    expect(st.state?.paused).toBe(true);
    expect(st.state?.emergencyStopLatched).toBe(true);
  });

  it("(aw) M4-R20: SW restart with expired approved linked handoff refuses approval, persists expired, and accepts rejection to clear barrier", async () => {
    const tabId = 109;
    const handoffId = "ho_r20_expired_approved";
    const approvalId = "appr_r20_expired_approved";
    const nowMs = Date.now();
    const expiredAtMs = nowMs - 1_000;

    const harness = installFakeChrome({
      initialTabs: [makeTab(tabId, "https://allowed.example/")],
      initialSession: {
        [HANDOFF_STORAGE_KEY]: {
          version: 1,
          byTab: {
            [String(tabId)]: {
              authorityRevision: 2,
              open: {
                handoffId,
                tabId,
                clientSessionId: "client_a",
                reason: "Expired approved handoff",
                prompt: "Approve?",
                state: "waiting_for_human",
                authorityRevision: 2,
                createdAtMs: nowMs - 60_000,
                expiresAtMs: nowMs + 60_000,
                drainUnresolved: false,
                approvalId,
                requireApproval: true,
              },
            },
          },
        },
        [APPROVALS_STORAGE_KEY]: {
          grants: [
            {
              approvalId,
              operationId: "op_r20_expired_approved",
              status: "approved",
              binding: {
                profileId: "prof_1",
                browserSessionId: "bs_1",
                clientSessionId: "client_a",
                tabId,
                leaseGeneration: "1",
                attachmentGeneration: "1",
                topDocumentGeneration: "1",
                targetFrameDocumentGeneration: "1",
                authorityRevision: 2,
                origins: ["https://allowed.example"],
                commandName: "browser_request_human",
                normalizedParamsHash: `handoff:${tabId}:2`,
                resolvedTargets: [],
                policyRev: 1,
              },
              humanDetails: {
                approvalId,
                operationId: "op_r20_expired_approved",
                expiresAtMs: expiredAtMs,
                commandName: "browser_request_human",
                context: "normal_lane",
                tabId,
                origin: "https://allowed.example",
                targetOrigins: ["https://allowed.example"],
                summary: "Expired approved handoff",
                actionDescription: "Approve?",
                handoffReason: "Expired approved handoff",
                handoffPrompt: "Approve?",
              },
              summary: {
                approvalId,
                operationId: "op_r20_expired_approved",
                commandName: "browser_request_human",
                tabId,
                origin: "https://allowed.example",
                status: "approved",
                summary: "Expired approved handoff",
                expiresAtMs: expiredAtMs,
              },
              createdAtMs: nowMs - 60_000,
              expiresAtMs: expiredAtMs,
              updatedAtMs: nowMs - 2_000,
              exemptFromTopFrameNavigation: true,
              createdAuthorityEpoch: 0,
            },
          ],
        },
      },
    });

    await import("../index.js");
    await harness.readyPromise();

    // (a) Attempting to approve/resolve the expired handoff as "approved" is refused and grant is expired.
    const approveAttempt = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId,
      status: "approved",
    });
    expect(approveAttempt.ok).toBe(false);
    expect(approveAttempt.error).toMatch(/expired|invalidated/i);

    const stAfterApprove = await harness.sendUiMessage({ type: "ui.get_state" });
    expect(stAfterApprove.state?.openHandoffs.some((h) => h.tabId === tabId && h.handoffId === handoffId)).toBe(true);
    const approvalsAfterApprove = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
      grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
    };
    expect(approvalsAfterApprove.grants.find((g) => g.approvalId === approvalId)).toMatchObject({
      status: "expired",
      statusReason: "expired",
    });

    // (b) Rejecting the expired handoff is accepted and clears the handoff barrier.
    const rejectAttempt = await harness.sendUiMessage({
      type: "ui.handoff_resolve",
      tabId,
      handoffId,
      status: "rejected",
      note: "expired_handoff_cleared",
    });
    expect(rejectAttempt.ok).toBe(true);
    expect(rejectAttempt.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
  });

  it("(ax) M4-R20: live linked handoff with approved grant that expires after SW boot refuses approve via reconcileIfExpired and accepts reject", async () => {
    const tabId = 110;
    const handoffId = "ho_r20_live_expired_approved";
    const approvalId = "appr_r20_live_expired_approved";
    const baseNow = Date.now();
    const soonExpiresAtMs = baseNow + 20_000;
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);

    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(tabId, "https://allowed.example/")],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            version: 1,
            byTab: {
              [String(tabId)]: {
                authorityRevision: 2,
                open: {
                  handoffId,
                  tabId,
                  clientSessionId: "client_a",
                  reason: "Live expiring approved handoff",
                  prompt: "Approve?",
                  state: "waiting_for_human",
                  authorityRevision: 2,
                  createdAtMs: baseNow - 5_000,
                  expiresAtMs: baseNow + 120_000,
                  drainUnresolved: false,
                  approvalId,
                  requireApproval: true,
                },
              },
            },
          },
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId,
                operationId: "op_r20_live_expired_approved",
                status: "approved",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 2,
                  origins: ["https://allowed.example"],
                  commandName: "browser_request_human",
                  normalizedParamsHash: `handoff:${tabId}:2`,
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId,
                  operationId: "op_r20_live_expired_approved",
                  expiresAtMs: soonExpiresAtMs,
                  commandName: "browser_request_human",
                  context: "normal_lane",
                  tabId,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Live expiring approved handoff",
                  actionDescription: "Approve?",
                  handoffReason: "Live expiring approved handoff",
                  handoffPrompt: "Approve?",
                },
                summary: {
                  approvalId,
                  operationId: "op_r20_live_expired_approved",
                  commandName: "browser_request_human",
                  tabId,
                  origin: "https://allowed.example",
                  status: "approved",
                  summary: "Live expiring approved handoff",
                  expiresAtMs: soonExpiresAtMs,
                },
                createdAtMs: baseNow - 5_000,
                expiresAtMs: soonExpiresAtMs,
                updatedAtMs: baseNow - 1_000,
                exemptFromTopFrameNavigation: true,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      await import("../index.js");
      await harness.readyPromise();

      // Advance clock past the approved grant's TTL while SW is live (before alarm fires).
      dateSpy.mockReturnValue(soonExpiresAtMs + 500);

      const approveAttempt = await harness.sendUiMessage({
        type: "ui.handoff_resolve",
        tabId,
        handoffId,
        status: "approved",
      });
      expect(approveAttempt.ok).toBe(false);
      expect(approveAttempt.error).toMatch(/expired|invalidated/i);

      const approvalsAfterApprove = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string; statusReason?: string }>;
      };
      expect(approvalsAfterApprove.grants.find((g) => g.approvalId === approvalId)).toMatchObject({
        status: "expired",
        statusReason: "expired",
      });

      const rejectAttempt = await harness.sendUiMessage({
        type: "ui.handoff_resolve",
        tabId,
        handoffId,
        status: "rejected",
        note: "live_expired_handoff_cleared",
      });
      expect(rejectAttempt.ok).toBe(true);
      expect(rejectAttempt.state?.openHandoffs.some((h) => h.tabId === tabId)).toBe(false);
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("(ay) M4-R21: boot with expired persisted approvals when approval storage writes fail still succeeds for ensureInit, ui.get_state, ui.approve, and ui.reject", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const handoffTabId = 111;
      const ordinaryTabId = 112;
      const handoffId = "ho_r21_boot_fail";
      const handoffApprovalId = "appr_r21_boot_fail_handoff";
      const ordinaryApprovalId = "appr_r21_boot_fail_ordinary";
      const nowMs = Date.now();
      const expiredAtMs = nowMs - 2_000;

      const harness = installFakeChrome({
        initialTabs: [
          makeTab(handoffTabId, "https://allowed.example/"),
          makeTab(ordinaryTabId, "https://allowed.example/"),
        ],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            version: 1,
            byTab: {
              [String(handoffTabId)]: {
                authorityRevision: 2,
                open: {
                  handoffId,
                  tabId: handoffTabId,
                  clientSessionId: "client_a",
                  reason: "Expired handoff during write failure",
                  prompt: "Approve?",
                  state: "waiting_for_human",
                  authorityRevision: 2,
                  createdAtMs: nowMs - 60_000,
                  expiresAtMs: nowMs + 60_000,
                  drainUnresolved: false,
                  approvalId: handoffApprovalId,
                  requireApproval: true,
                },
              },
            },
          },
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId: handoffApprovalId,
                operationId: "op_r21_boot_fail_handoff",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: handoffTabId,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 2,
                  origins: ["https://allowed.example"],
                  commandName: "browser_request_human",
                  normalizedParamsHash: `handoff:${handoffTabId}:2`,
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: handoffApprovalId,
                  operationId: "op_r21_boot_fail_handoff",
                  expiresAtMs: expiredAtMs,
                  commandName: "browser_request_human",
                  context: "normal_lane",
                  tabId: handoffTabId,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Expired handoff during write failure",
                  actionDescription: "Approve?",
                  handoffReason: "Expired handoff during write failure",
                  handoffPrompt: "Approve?",
                },
                summary: {
                  approvalId: handoffApprovalId,
                  operationId: "op_r21_boot_fail_handoff",
                  commandName: "browser_request_human",
                  tabId: handoffTabId,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Expired handoff during write failure",
                  expiresAtMs: expiredAtMs,
                },
                createdAtMs: nowMs - 60_000,
                expiresAtMs: expiredAtMs,
                updatedAtMs: nowMs - 60_000,
                exemptFromTopFrameNavigation: true,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: ordinaryApprovalId,
                operationId: "op_r21_boot_fail_ordinary",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: ordinaryTabId,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "a".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: ordinaryApprovalId,
                  operationId: "op_r21_boot_fail_ordinary",
                  expiresAtMs: expiredAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: ordinaryTabId,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Expired ordinary click",
                  actionDescription: "Click submit",
                },
                summary: {
                  approvalId: ordinaryApprovalId,
                  operationId: "op_r21_boot_fail_ordinary",
                  commandName: "browser_click",
                  tabId: ordinaryTabId,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Expired ordinary click",
                  expiresAtMs: expiredAtMs,
                },
                createdAtMs: nowMs - 60_000,
                expiresAtMs: expiredAtMs,
                updatedAtMs: nowMs - 60_000,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      // Fail only approval storage writes while handoff storage remains writable.
      const origSet = harness.sessionStorage.set.getMockImplementation()!;
      harness.sessionStorage.set.mockImplementation(async (items: Record<string, unknown>) => {
        if (APPROVALS_STORAGE_KEY in items) {
          throw new Error("simulated approval storage write failure");
        }
        return origSet(items);
      });

      await import("../index.js");
      await harness.readyPromise();

      // ensureInit() and ui.get_state succeed cleanly with neither expired approval shown.
      const stateRes = await harness.sendUiMessage({ type: "ui.get_state" });
      expect(stateRes.ok).toBe(true);
      expect(stateRes.state?.pendingApprovals).toEqual([]);
      expect(
        stateRes.state?.openHandoffs.some((h) => h.tabId === handoffTabId && h.handoffId === handoffId),
      ).toBe(true);

      // ui.approve refuses expired ordinary and handoff approvals cleanly without failing boot.
      const approveOrdinary = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: ordinaryApprovalId,
      });
      expect(approveOrdinary.ok).toBe(false);
      expect(approveOrdinary.error).toMatch(/no longer pending/i);

      const approveHandoff = await harness.sendUiMessage({
        type: "ui.approve",
        approvalId: handoffApprovalId,
      });
      expect(approveHandoff.ok).toBe(false);
      expect(approveHandoff.error).toMatch(/expired|invalidated/i);

      // ui.reject on expired ordinary approval returns cleanly; ui.reject on expired handoff clears it.
      const rejectOrdinary = await harness.sendUiMessage({
        type: "ui.reject",
        approvalId: ordinaryApprovalId,
        reason: "already_expired",
      });
      expect(rejectOrdinary.ok).toBe(false);
      expect(rejectOrdinary.error).toMatch(/no longer pending/i);

      const rejectHandoff = await harness.sendUiMessage({
        type: "ui.reject",
        approvalId: handoffApprovalId,
        reason: "clear_expired_handoff",
      });
      expect(rejectHandoff.ok).toBe(true);
      expect(rejectHandoff.state?.openHandoffs.some((h) => h.tabId === handoffTabId)).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("(az) M4-R21: ordinary and pending handoff approvals that expire while asleep or on alarm clear Chrome notifications", async () => {
    const baseNow = Date.now();
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    try {
      // (a) Expired while service worker was asleep (cleared during wake hydration).
      const sleepHandoffTab = 113;
      const sleepOrdinaryTab = 114;
      const sleepHandoffId = "ho_r21_sleep_notif";
      const sleepHandoffApprovalId = "appr_r21_sleep_notif_handoff";
      const sleepOrdinaryApprovalId = "appr_r21_sleep_notif_ordinary";
      const alarmOrdinaryTab = 115;
      const alarmHandoffTab = 116;
      const alarmHandoffId = "ho_r21_alarm_notif";
      const alarmOrdinaryApprovalId = "appr_r21_alarm_notif_ordinary";
      const alarmHandoffApprovalId = "appr_r21_alarm_notif_handoff";

      const expiredAtMs = baseNow - 1_000;
      const alarmExpiresAtMs = baseNow + 10_000;

      const harness = installFakeChrome({
        initialTabs: [
          makeTab(sleepHandoffTab, "https://allowed.example/"),
          makeTab(sleepOrdinaryTab, "https://allowed.example/"),
          makeTab(alarmOrdinaryTab, "https://allowed.example/"),
          makeTab(alarmHandoffTab, "https://allowed.example/"),
        ],
        initialSession: {
          [HANDOFF_STORAGE_KEY]: {
            version: 1,
            byTab: {
              [String(sleepHandoffTab)]: {
                authorityRevision: 2,
                open: {
                  handoffId: sleepHandoffId,
                  tabId: sleepHandoffTab,
                  clientSessionId: "client_a",
                  reason: "Sleep expired handoff",
                  prompt: "Approve?",
                  state: "waiting_for_human",
                  authorityRevision: 2,
                  createdAtMs: baseNow - 60_000,
                  expiresAtMs: baseNow + 60_000,
                  drainUnresolved: false,
                  approvalId: sleepHandoffApprovalId,
                  requireApproval: true,
                },
              },
              [String(alarmHandoffTab)]: {
                authorityRevision: 2,
                open: {
                  handoffId: alarmHandoffId,
                  tabId: alarmHandoffTab,
                  clientSessionId: "client_a",
                  reason: "Alarm expired handoff",
                  prompt: "Approve?",
                  state: "waiting_for_human",
                  authorityRevision: 2,
                  createdAtMs: baseNow - 5_000,
                  expiresAtMs: baseNow + 60_000,
                  drainUnresolved: false,
                  approvalId: alarmHandoffApprovalId,
                  requireApproval: true,
                },
              },
            },
          },
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId: sleepHandoffApprovalId,
                operationId: "op_r21_sleep_notif_handoff",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: sleepHandoffTab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 2,
                  origins: ["https://allowed.example"],
                  commandName: "browser_request_human",
                  normalizedParamsHash: `handoff:${sleepHandoffTab}:2`,
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: sleepHandoffApprovalId,
                  operationId: "op_r21_sleep_notif_handoff",
                  expiresAtMs: expiredAtMs,
                  commandName: "browser_request_human",
                  context: "normal_lane",
                  tabId: sleepHandoffTab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Sleep expired handoff",
                  actionDescription: "Approve?",
                  handoffReason: "Sleep expired handoff",
                  handoffPrompt: "Approve?",
                },
                summary: {
                  approvalId: sleepHandoffApprovalId,
                  operationId: "op_r21_sleep_notif_handoff",
                  commandName: "browser_request_human",
                  tabId: sleepHandoffTab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Sleep expired handoff",
                  expiresAtMs: expiredAtMs,
                },
                createdAtMs: baseNow - 60_000,
                expiresAtMs: expiredAtMs,
                updatedAtMs: baseNow - 60_000,
                exemptFromTopFrameNavigation: true,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: sleepOrdinaryApprovalId,
                operationId: "op_r21_sleep_notif_ordinary",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: sleepOrdinaryTab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "b".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: sleepOrdinaryApprovalId,
                  operationId: "op_r21_sleep_notif_ordinary",
                  expiresAtMs: expiredAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: sleepOrdinaryTab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Sleep expired ordinary",
                  actionDescription: "Click button",
                },
                summary: {
                  approvalId: sleepOrdinaryApprovalId,
                  operationId: "op_r21_sleep_notif_ordinary",
                  commandName: "browser_click",
                  tabId: sleepOrdinaryTab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Sleep expired ordinary",
                  expiresAtMs: expiredAtMs,
                },
                createdAtMs: baseNow - 60_000,
                expiresAtMs: expiredAtMs,
                updatedAtMs: baseNow - 60_000,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: alarmOrdinaryApprovalId,
                operationId: "op_r21_alarm_notif_ordinary",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: alarmOrdinaryTab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "c".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: alarmOrdinaryApprovalId,
                  operationId: "op_r21_alarm_notif_ordinary",
                  expiresAtMs: alarmExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: alarmOrdinaryTab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Alarm expired ordinary",
                  actionDescription: "Click button",
                },
                summary: {
                  approvalId: alarmOrdinaryApprovalId,
                  operationId: "op_r21_alarm_notif_ordinary",
                  commandName: "browser_click",
                  tabId: alarmOrdinaryTab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Alarm expired ordinary",
                  expiresAtMs: alarmExpiresAtMs,
                },
                createdAtMs: baseNow - 5_000,
                expiresAtMs: alarmExpiresAtMs,
                updatedAtMs: baseNow - 5_000,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: alarmHandoffApprovalId,
                operationId: "op_r21_alarm_notif_handoff",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: alarmHandoffTab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 2,
                  origins: ["https://allowed.example"],
                  commandName: "browser_request_human",
                  normalizedParamsHash: `handoff:${alarmHandoffTab}:2`,
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: alarmHandoffApprovalId,
                  operationId: "op_r21_alarm_notif_handoff",
                  expiresAtMs: alarmExpiresAtMs,
                  commandName: "browser_request_human",
                  context: "normal_lane",
                  tabId: alarmHandoffTab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Alarm expired handoff",
                  actionDescription: "Approve?",
                  handoffReason: "Alarm expired handoff",
                  handoffPrompt: "Approve?",
                },
                summary: {
                  approvalId: alarmHandoffApprovalId,
                  operationId: "op_r21_alarm_notif_handoff",
                  commandName: "browser_request_human",
                  tabId: alarmHandoffTab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Alarm expired handoff",
                  expiresAtMs: alarmExpiresAtMs,
                },
                createdAtMs: baseNow - 5_000,
                expiresAtMs: alarmExpiresAtMs,
                updatedAtMs: baseNow - 5_000,
                exemptFromTopFrameNavigation: true,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      await import("../index.js");
      await harness.readyPromise();

      const notificationsClear = (
        globalThis as unknown as {
          chrome: { notifications: { clear: ReturnType<typeof vi.fn> } };
        }
      ).chrome.notifications.clear;

      // Both sleep-expired grants MUST have their notifications cleared during wake hydration.
      await vi.waitFor(() => {
        expect(notificationsClear).toHaveBeenCalledWith(`agy_approval_${sleepOrdinaryApprovalId}`);
        expect(notificationsClear).toHaveBeenCalledWith(`agy_approval_${sleepHandoffApprovalId}`);
      });
      expect(notificationsClear).not.toHaveBeenCalledWith(`agy_approval_${alarmOrdinaryApprovalId}`);
      expect(notificationsClear).not.toHaveBeenCalledWith(`agy_approval_${alarmHandoffApprovalId}`);

      // (b) Advance clock past alarm grants' TTL and trigger expiry alarm.
      dateSpy.mockReturnValue(alarmExpiresAtMs + 1_000);
      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);

      await vi.waitFor(() => {
        expect(notificationsClear).toHaveBeenCalledWith(`agy_approval_${alarmOrdinaryApprovalId}`);
        expect(notificationsClear).toHaveBeenCalledWith(`agy_approval_${alarmHandoffApprovalId}`);
      });
    } finally {
      dateSpy.mockRestore();
    }
  });

  it("(ba) M4-R22: warm-worker expiry alarm clears expired notification and keeps remaining grant scheduled when storage.set fails", async () => {
    const baseNow = Date.now();
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const grantATab = 117;
      const grantBTab = 118;
      const grantAId = "appr_r22_alarm_fail_a";
      const grantBId = "appr_r22_alarm_fail_b";
      const grantAExpiresAtMs = baseNow + 10_000;
      const grantBExpiresAtMs = baseNow + 60_000;

      const harness = installFakeChrome({
        initialTabs: [
          makeTab(grantATab, "https://allowed.example/"),
          makeTab(grantBTab, "https://allowed.example/"),
        ],
        initialSession: {
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId: grantAId,
                operationId: "op_r22_alarm_fail_a",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: grantATab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "d".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: grantAId,
                  operationId: "op_r22_alarm_fail_a",
                  expiresAtMs: grantAExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: grantATab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Alarm fail expired grant A",
                  actionDescription: "Click A",
                },
                summary: {
                  approvalId: grantAId,
                  operationId: "op_r22_alarm_fail_a",
                  commandName: "browser_click",
                  tabId: grantATab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Alarm fail expired grant A",
                  expiresAtMs: grantAExpiresAtMs,
                },
                createdAtMs: baseNow - 1_000,
                expiresAtMs: grantAExpiresAtMs,
                updatedAtMs: baseNow - 1_000,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: grantBId,
                operationId: "op_r22_alarm_fail_b",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: grantBTab,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "e".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: grantBId,
                  operationId: "op_r22_alarm_fail_b",
                  expiresAtMs: grantBExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: grantBTab,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "Alarm fail unexpired grant B",
                  actionDescription: "Click B",
                },
                summary: {
                  approvalId: grantBId,
                  operationId: "op_r22_alarm_fail_b",
                  commandName: "browser_click",
                  tabId: grantBTab,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "Alarm fail unexpired grant B",
                  expiresAtMs: grantBExpiresAtMs,
                },
                createdAtMs: baseNow - 1_000,
                expiresAtMs: grantBExpiresAtMs,
                updatedAtMs: baseNow - 1_000,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      await import("../index.js");
      await harness.readyPromise();

      const chromeGlobal = (
        globalThis as unknown as {
          chrome: {
            notifications: { clear: ReturnType<typeof vi.fn> };
            alarms: { create: ReturnType<typeof vi.fn> };
          };
        }
      ).chrome;
      chromeGlobal.notifications.clear.mockClear();
      chromeGlobal.alarms.create.mockClear();

      harness.sessionStorage.set.mockRejectedValueOnce(new Error("simulated warm alarm storage error"));
      dateSpy.mockReturnValue(grantAExpiresAtMs + 1_000);
      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);

      await vi.waitFor(() => {
        expect(chromeGlobal.notifications.clear).toHaveBeenCalledWith(`agy_approval_${grantAId}`);
        expect(chromeGlobal.alarms.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
          when: grantBExpiresAtMs,
        });
      });
      expect(chromeGlobal.notifications.clear).not.toHaveBeenCalledWith(`agy_approval_${grantBId}`);
      expect(warnSpy).toHaveBeenCalledWith(
        "[agy-approval] failed to persist alarm expiry; committing expired in memory",
      );
    } finally {
      warnSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("(bb) M4-R24: cold-start approval storage.get failure on expiry alarm schedules 5s retry without unhandled rejections and recovers on next alarm", async () => {
    const baseNow = 1_700_000_000_000;
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const overdueId = "appr_r24_overdue";
      const remainingId = "appr_r24_remaining";
      const overdueExpiresAtMs = baseNow - 1_000;
      const remainingExpiresAtMs = baseNow + 60_000;

      const harness = installFakeChrome({
        initialTabs: [
          makeTab(121, "https://allowed.example/"),
          makeTab(122, "https://allowed.example/"),
        ],
        initialSession: {
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId: overdueId,
                operationId: "op_r24_overdue",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: 121,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "a".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: overdueId,
                  operationId: "op_r24_overdue",
                  expiresAtMs: overdueExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: 121,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "M4-R24 overdue grant",
                  actionDescription: "Click overdue",
                },
                summary: {
                  approvalId: overdueId,
                  operationId: "op_r24_overdue",
                  commandName: "browser_click",
                  tabId: 121,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "M4-R24 overdue grant",
                  expiresAtMs: overdueExpiresAtMs,
                },
                createdAtMs: baseNow - 10_000,
                expiresAtMs: overdueExpiresAtMs,
                updatedAtMs: baseNow - 10_000,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: remainingId,
                operationId: "op_r24_remaining",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: 122,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "b".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: remainingId,
                  operationId: "op_r24_remaining",
                  expiresAtMs: remainingExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: 122,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "M4-R24 remaining grant",
                  actionDescription: "Click remaining",
                },
                summary: {
                  approvalId: remainingId,
                  operationId: "op_r24_remaining",
                  commandName: "browser_click",
                  tabId: 122,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "M4-R24 remaining grant",
                  expiresAtMs: remainingExpiresAtMs,
                },
                createdAtMs: baseNow - 10_000,
                expiresAtMs: remainingExpiresAtMs,
                updatedAtMs: baseNow - 10_000,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      const origSessionGet = harness.sessionStorage.get.getMockImplementation()!;
      let failApprovalRead = true;
      harness.sessionStorage.get.mockImplementation(async (keys) => {
        const requestsApprovals =
          keys === APPROVALS_STORAGE_KEY ||
          (Array.isArray(keys) && keys.includes(APPROVALS_STORAGE_KEY));
        if (failApprovalRead && requestsApprovals) {
          throw new Error("simulated approval storage read failure");
        }
        return origSessionGet(keys);
      });

      await import("../index.js");
      await flushMicrotasks();

      const chromeGlobal = (
        globalThis as unknown as {
          chrome: {
            alarms: { create: ReturnType<typeof vi.fn> };
            notifications: { clear: ReturnType<typeof vi.fn> };
            runtime: { sendMessage: ReturnType<typeof vi.fn> };
          };
        }
      ).chrome;
      chromeGlobal.alarms.create.mockClear();
      chromeGlobal.notifications.clear.mockClear();
      chromeGlobal.runtime.sendMessage.mockClear();
      warnSpy.mockClear();

      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
        );
        expect(chromeGlobal.alarms.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
          when: baseNow + 5_000,
        });
      });
      await flushMicrotasks();
      expect(unhandled).toEqual([]);

      // Recovery: next expiry alarm hydrates, expires overdue grant, notifies observers/UI, and schedules remaining grant.
      failApprovalRead = false;
      chromeGlobal.alarms.create.mockClear();
      chromeGlobal.notifications.clear.mockClear();
      chromeGlobal.runtime.sendMessage.mockClear();

      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);
      await vi.waitFor(() => {
        expect(chromeGlobal.notifications.clear).toHaveBeenCalledWith(`agy_approval_${overdueId}`);
        expect(chromeGlobal.runtime.sendMessage).toHaveBeenCalled();
        expect(chromeGlobal.alarms.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
          when: remainingExpiresAtMs,
        });
      });
      expect(chromeGlobal.notifications.clear).not.toHaveBeenCalledWith(
        `agy_approval_${remainingId}`,
      );
      const persisted = harness.sessionStorage.data.get(APPROVALS_STORAGE_KEY) as {
        grants: Array<{ approvalId: string; status: string }>;
      };
      expect(persisted.grants.find((g) => g.approvalId === overdueId)?.status).toBe("expired");
      expect(persisted.grants.find((g) => g.approvalId === remainingId)?.status).toBe("pending");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warnSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("(bc) M4-R24: cold-start setAccessLevel failure on expiry alarm schedules 5s retry without reading approval storage", async () => {
    const baseNow = 1_700_000_010_000;
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(baseNow);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(123, "https://allowed.example/")],
      });
      harness.sessionStorage.setAccessLevel.mockRejectedValue(
        new Error("simulated setAccessLevel failure"),
      );

      await import("../index.js");
      await flushMicrotasks();

      const chromeGlobal = (
        globalThis as unknown as {
          chrome: { alarms: { create: ReturnType<typeof vi.fn> } };
        }
      ).chrome;
      chromeGlobal.alarms.create.mockClear();
      harness.sessionStorage.get.mockClear();
      warnSpy.mockClear();

      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
        );
        expect(chromeGlobal.alarms.create).toHaveBeenCalledWith(APPROVAL_EXPIRY_ALARM_NAME, {
          when: baseNow + 5_000,
        });
      });
      await flushMicrotasks();

      const approvalReads = harness.sessionStorage.get.mock.calls.filter(([keys]) => {
        return (
          keys === APPROVALS_STORAGE_KEY ||
          (Array.isArray(keys) && keys.includes(APPROVALS_STORAGE_KEY))
        );
      });
      expect(approvalReads).toHaveLength(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warnSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });

  it("(bd) M4-R25: settingsStore rejection while approvalStore alarms.create is pending awaits in-flight init, expires due grant, and never schedules 5s retry", async () => {
    const baseNow = 1_700_000_020_000;
    const earliestExpiresAtMs = baseNow + 1_000;
    const laterExpiresAtMs = baseNow + 60_000;
    const retryExpiresAtMs = baseNow + 5_000;
    const approvalId = "appr_r25_active";
    const laterApprovalId = "appr_r25_later";
    let nowMs = baseNow;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const harness = installFakeChrome({
        initialTabs: [makeTab(124, "https://allowed.example/")],
        initialSession: {
          [APPROVALS_STORAGE_KEY]: {
            grants: [
              {
                approvalId,
                operationId: "op_r25_active",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: 124,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "c".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId,
                  operationId: "op_r25_active",
                  expiresAtMs: earliestExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: 124,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "M4-R25 active grant",
                  actionDescription: "Click active",
                },
                summary: {
                  approvalId,
                  operationId: "op_r25_active",
                  commandName: "browser_click",
                  tabId: 124,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "M4-R25 active grant",
                  expiresAtMs: earliestExpiresAtMs,
                },
                createdAtMs: baseNow - 1_000,
                expiresAtMs: earliestExpiresAtMs,
                updatedAtMs: baseNow - 1_000,
                createdAuthorityEpoch: 0,
              },
              {
                approvalId: laterApprovalId,
                operationId: "op_r25_later",
                status: "pending",
                binding: {
                  profileId: "prof_1",
                  browserSessionId: "bs_1",
                  clientSessionId: "client_a",
                  tabId: 124,
                  leaseGeneration: "1",
                  attachmentGeneration: "1",
                  topDocumentGeneration: "1",
                  targetFrameDocumentGeneration: "1",
                  authorityRevision: 1,
                  origins: ["https://allowed.example"],
                  commandName: "browser_click",
                  normalizedParamsHash: "d".repeat(64),
                  resolvedTargets: [],
                  policyRev: 1,
                },
                humanDetails: {
                  approvalId: laterApprovalId,
                  operationId: "op_r25_later",
                  expiresAtMs: laterExpiresAtMs,
                  commandName: "browser_click",
                  context: "normal_lane",
                  tabId: 124,
                  origin: "https://allowed.example",
                  targetOrigins: ["https://allowed.example"],
                  summary: "M4-R25 later grant",
                  actionDescription: "Click later",
                },
                summary: {
                  approvalId: laterApprovalId,
                  operationId: "op_r25_later",
                  commandName: "browser_click",
                  tabId: 124,
                  origin: "https://allowed.example",
                  status: "pending",
                  summary: "M4-R25 later grant",
                  expiresAtMs: laterExpiresAtMs,
                },
                createdAtMs: baseNow - 1_000,
                expiresAtMs: laterExpiresAtMs,
                updatedAtMs: baseNow - 1_000,
                createdAuthorityEpoch: 0,
              },
            ],
          },
        },
      });

      const chromeGlobal = (
        globalThis as unknown as {
          chrome: {
            alarms: { create: ReturnType<typeof vi.fn> };
            notifications: { clear: ReturnType<typeof vi.fn> };
            runtime: { sendMessage: ReturnType<typeof vi.fn> };
          };
        }
      ).chrome;

      const scheduledAlarms: Array<{ name: string; when: number }> = [];
      let alarmCreateEntered!: () => void;
      const alarmCreateEnteredPromise = new Promise<void>((resolve) => {
        alarmCreateEntered = resolve;
      });
      let releaseAlarmCreate!: () => void;
      const alarmCreateGate = new Promise<void>((resolve) => {
        releaseAlarmCreate = resolve;
      });
      let deferredAlarmSeen = false;
      chromeGlobal.alarms.create.mockImplementation(
        async (name: string, alarmInfo: { when: number }) => {
          scheduledAlarms.push({ name, when: alarmInfo.when });
          if (!deferredAlarmSeen && name === APPROVAL_EXPIRY_ALARM_NAME && alarmInfo.when === earliestExpiresAtMs) {
            deferredAlarmSeen = true;
            alarmCreateEntered();
            await alarmCreateGate;
          }
        },
      );

      const origLocalGet = harness.localStorage.get.getMockImplementation()!;
      let settingsGetEntered!: () => void;
      const settingsGetEnteredPromise = new Promise<void>((resolve) => {
        settingsGetEntered = resolve;
      });
      let rejectSettingsGet!: (err: Error) => void;
      const settingsGetGate = new Promise<void>((_resolve, reject) => {
        rejectSettingsGet = reject;
      });
      let settingsGetCalls = 0;
      harness.localStorage.get.mockImplementation(async (keys) => {
        const requestsSettings =
          keys === SETTINGS_STORAGE_KEY ||
          (Array.isArray(keys) && keys.includes(SETTINGS_STORAGE_KEY));
        if (requestsSettings) {
          settingsGetCalls += 1;
          if (settingsGetCalls === 1) {
            settingsGetEntered();
            await settingsGetGate;
          }
          throw new Error("simulated settings storage failure");
        }
        return origLocalGet(keys);
      });

      await import("../index.js");
      await Promise.all([alarmCreateEnteredPromise, settingsGetEnteredPromise]);

      // Trigger expiry alarm while both settingsStore read and approvalStore alarms.create are pending.
      harness.emitAlarm(APPROVAL_EXPIRY_ALARM_NAME);
      // Reject settingsStore read while approvalStore's earliest alarms.create is still pending.
      rejectSettingsGet(new Error("simulated settings storage failure"));
      await flushMicrotasks();

      const approvalAlarmDeadlines = () =>
        scheduledAlarms
          .filter((a) => a.name === APPROVAL_EXPIRY_ALARM_NAME)
          .map((a) => a.when);

      // M4-R27: while approvalStore's init is still in-flight, ONLY the earliest grant deadline may be scheduled (no 5s retry).
      expect(approvalAlarmDeadlines()).toEqual([earliestExpiresAtMs]);
      expect(approvalAlarmDeadlines()).not.toContain(retryExpiresAtMs);
      expect(warnSpy).not.toHaveBeenCalledWith(
        "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
      );

      // Advance clock past grant 1 expiry BEFORE releasing alarms.create so onExpiryAlarm genuinely expires grant 1.
      nowMs = earliestExpiresAtMs + 100;
      const postAdvanceRetryExpiresAtMs = nowMs + 5_000;
      releaseAlarmCreate();
      await flushMicrotasks();

      const finalApprovalDeadlines = approvalAlarmDeadlines();
      expect(finalApprovalDeadlines).not.toContain(retryExpiresAtMs);
      expect(finalApprovalDeadlines).not.toContain(postAdvanceRetryExpiresAtMs);
      expect(finalApprovalDeadlines).toEqual([earliestExpiresAtMs, laterExpiresAtMs]);
      expect(warnSpy).not.toHaveBeenCalledWith(
        "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
      );

      const persistedApprovals = harness.sessionStorage.set.mock.calls
        .map(([items]) => (items as Record<string, { grants?: Array<{ approvalId: string; status: string }> }>)[APPROVALS_STORAGE_KEY])
        .filter((v): v is { grants: Array<{ approvalId: string; status: string }> } => Boolean(v?.grants));
      expect(persistedApprovals.length).toBeGreaterThanOrEqual(1);
      const latestGrants = persistedApprovals.at(-1)!.grants;
      expect(latestGrants.find((g) => g.approvalId === approvalId)?.status).toBe("expired");
      expect(latestGrants.find((g) => g.approvalId === laterApprovalId)?.status).toBe("pending");

      // M4-R27: human-handoff.ts clears approval notifications using `agy_approval_${approvalId}`.
      expect(chromeGlobal.notifications.clear).toHaveBeenCalledWith(`agy_approval_${approvalId}`);
      expect(chromeGlobal.notifications.clear).not.toHaveBeenCalledWith(
        `agy_approval_${laterApprovalId}`,
      );
      expect(chromeGlobal.runtime.sendMessage).toHaveBeenCalledWith({ type: "ui.state_changed" });

      expect(scheduledAlarms.at(-1)).toEqual({
        name: APPROVAL_EXPIRY_ALARM_NAME,
        when: laterExpiresAtMs,
      });
      const approvalReads = harness.sessionStorage.get.mock.calls.filter(([keys]) => {
        return (
          keys === APPROVALS_STORAGE_KEY ||
          (Array.isArray(keys) && keys.includes(APPROVALS_STORAGE_KEY))
        );
      });
      expect(approvalReads).toHaveLength(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warnSpy.mockRestore();
      dateSpy.mockRestore();
    }
  });
});
