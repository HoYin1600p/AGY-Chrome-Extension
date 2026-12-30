import { describe, expect, it, vi } from "vitest";
import type { Envelope } from "../../shared/generated/protocol.js";
import { createActionExecutor } from "../action-executor.js";
import { createActionTarget } from "../action-target.js";
import { createAttachmentCoordinator } from "../attachment-coordinator.js";
import {
  type ChromeDebuggerLike,
  DebuggerTransport,
  type StorageSessionLike,
} from "../debugger-transport.js";
import { createDialogCoordinator } from "../dialog-coordinator.js";
import { createLifecycleTracker } from "../lifecycle-tracker.js";
import { M1Handlers } from "../m1-handlers.js";
import { MinPolicy } from "../min-policy.js";
import type { TabUpdatedEventLike, WebNavigationCommittedDetails } from "../navigation-wait.js";
import type { TabsApiLike } from "../tab-handlers.js";
import { TabScheduler, createTabScheduler } from "../tab-scheduler.js";
import { TargetResolver } from "../target-resolver.js";
import { createWaitHandlers } from "../wait-handlers.js";

const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

function createMemoryStorage(): StorageSessionLike & {
  data: Map<string, unknown>;
  blockNextGet?: (release: Promise<void>) => void;
} {
  const data = new Map<string, unknown>();
  let nextGetGate: Promise<void> | null = null;
  return {
    data,
    blockNextGet(release: Promise<void>) {
      nextGetGate = release;
    },
    async get(keys) {
      if (nextGetGate) {
        const g = nextGetGate;
        nextGetGate = null;
        await g;
      }
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (data.has(keys)) out[keys] = structuredClone(data.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (data.has(k)) out[k] = structuredClone(data.get(k));
        }
      } else if (keys && typeof keys === "object") {
        for (const [k, def] of Object.entries(keys)) {
          out[k] = data.has(k) ? structuredClone(data.get(k)) : structuredClone(def);
        }
      } else {
        for (const [k, v] of data.entries()) out[k] = structuredClone(v);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    },
  };
}

interface FakeStackOptions {
  storage?: ReturnType<typeof createMemoryStorage>;
  forcedDetachCeilingMs?: number;
  screenshotTimeoutMs?: number;
  navigationTimeoutMs?: number;
  sendCommandHandler?: (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown>;
  attachHandler?: (target: chrome.debugger.Debuggee) => Promise<void>;
  detachHandler?: (target: chrome.debugger.Debuggee) => Promise<void>;
  goBackHandler?: (tabId: number) => Promise<void>;
  isPausedOverride?: () => boolean;
}

function createRealM3Stack(options: FakeStackOptions = {}) {
  const storage = options.storage ?? createMemoryStorage();
  const tabs = new Map<number, chrome.tabs.Tab>();
  const attachedTabs = new Set<number>();
  const eventListeners = new Set<
    (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void
  >();
  const detachListeners = new Set<
    (source: chrome.debugger.Debuggee, reason: string) => void
  >();
  const updatedListeners = new Set<
    (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
  >();
  const committedListeners = new Set<(details: WebNavigationCommittedDetails) => void>();
  const removedListeners = new Set<
    (tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void
  >();

  let pausedLatch = false;
  const isPaused = () => pausedLatch || (options.isPausedOverride?.() ?? false) || policy.isPaused();

  const dispatchedMethods: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];

  const defaultSendCommand = async (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> => {
    dispatchedMethods.push({ method, params, sessionId: target.sessionId });
    if (options.sendCommandHandler) {
      const handled = await options.sendCommandHandler(target, method, params);
      if (handled !== undefined) return handled;
    }
    switch (method) {
      case "Page.enable":
      case "DOM.enable":
      case "Accessibility.enable":
      case "Page.setLifecycleEventsEnabled":
      case "Target.setAutoAttach":
      case "Emulation.setFocusEmulationEnabled":
      case "Input.dispatchMouseEvent":
      case "Input.dispatchKeyEvent":
      case "Input.insertText":
      case "Page.handleJavaScriptDialog":
        return {};
      case "Page.getFrameTree": {
        const tab = target.tabId !== undefined ? tabs.get(target.tabId) : undefined;
        return {
          frameTree: {
            frame: {
              id: "root",
              loaderId: "L1",
              url: tab?.url ?? "https://example.com/",
              securityOrigin: "https://example.com",
              mimeType: "text/html",
            },
            childFrames: [],
          },
        };
      }
      case "Target.getTargets":
        return { targetInfos: [] };
      case "Page.getLayoutMetrics":
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, zoom: 1, scale: 1 },
          visualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, zoom: 1, scale: 1 },
          cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 },
          cssContentSize: { x: 0, y: 0, width: 800, height: 1200 },
          contentSize: { x: 0, y: 0, width: 800, height: 1200 },
        };
      case "DOM.getDocument":
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", childNodeCount: 1 } };
      case "Accessibility.getFullAXTree":
        return {
          nodes: [
            {
              nodeId: "ax1",
              role: { type: "role", value: "button" },
              name: { type: "computedString", value: "Go" },
              backendDOMNodeId: 10,
              childIds: [],
            },
          ],
        };
      case "DOM.getBoxModel":
        return {
          model: {
            content: [10, 10, 110, 10, 110, 50, 10, 50],
            padding: [10, 10, 110, 10, 110, 50, 10, 50],
            border: [10, 10, 110, 10, 110, 50, 10, 50],
            margin: [10, 10, 110, 10, 110, 50, 10, 50],
            width: 100,
            height: 40,
          },
        };
      case "DOM.describeNode":
        return { node: { nodeId: 10, backendNodeId: 10, nodeName: "BUTTON", localName: "button", attributes: [] } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: 10, frameId: "root" };
      case "DOM.scrollIntoViewIfNeeded":
        return {};
      case "Page.createIsolatedWorld":
        return { executionContextId: 99 };
      case "DOM.resolveNode":
        return { object: { objectId: "obj_10" } };
      case "Runtime.callFunctionOn": {
        const fn = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
        if (fn.includes("__exhausted")) {
          return { result: { type: "object", value: null } };
        }
        return { result: { type: "boolean", value: true } };
      }
      case "Runtime.evaluate":
        return { result: { type: "string", value: "ok" } };
      default:
        return {};
    }
  };

  const debuggerApi: ChromeDebuggerLike = {
    attach: vi.fn(async (target) => {
      if (options.attachHandler) {
        await options.attachHandler(target);
      }
      if (typeof target.tabId === "number") attachedTabs.add(target.tabId);
    }),
    detach: vi.fn(async (target) => {
      if (options.detachHandler) {
        await options.detachHandler(target);
      }
      if (typeof target.tabId === "number") attachedTabs.delete(target.tabId);
    }),
    sendCommand: vi.fn(defaultSendCommand),
    getTargets: vi.fn(async () =>
      Array.from(tabs.values()).map((t) => ({
        id: `target_${t.id}`,
        tabId: t.id,
        type: "page" as const,
        attached: attachedTabs.has(t.id!),
        title: t.title ?? "",
        url: t.url ?? "about:blank",
      })),
    ) as ChromeDebuggerLike["getTargets"],
    onEvent: {
      addListener: (cb) => void eventListeners.add(cb),
      removeListener: (cb) => void eventListeners.delete(cb),
    },
    onDetach: {
      addListener: (cb) => void detachListeners.add(cb),
      removeListener: (cb) => void detachListeners.delete(cb),
    },
  };

  const onUpdated: TabUpdatedEventLike = {
    addListener: (cb) => void updatedListeners.add(cb),
    removeListener: (cb) => void updatedListeners.delete(cb),
  };

  const tabsApi: TabsApiLike = {
    get: vi.fn(async (tabId: number) => {
      const t = tabs.get(tabId);
      if (!t) throw new Error(`No tab ${tabId}`);
      return { ...t };
    }),
    query: vi.fn(async () => Array.from(tabs.values(), (t) => ({ ...t }))),
    create: vi.fn(async (props) => {
      const id = 500 + tabs.size;
      const t: chrome.tabs.Tab = {
        id,
        index: 0,
        windowId: 1,
        highlighted: false,
        active: props.active ?? false,
        pinned: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
        url: props.url ?? "about:blank",
        title: "New",
      };
      tabs.set(id, t);
      return { ...t };
    }),
    update: vi.fn(async (tabId, props) => {
      const t = tabs.get(tabId);
      if (!t) throw new Error(`No tab ${tabId}`);
      const next = { ...t, ...props };
      tabs.set(tabId, next);
      return { ...next };
    }),
    remove: vi.fn(async (tabIds) => {
      const list = Array.isArray(tabIds) ? tabIds : [tabIds];
      for (const id of list) tabs.delete(id);
    }),
    reload: vi.fn(async () => {}),
    goBack: vi.fn(async (tabId: number) => {
      if (options.goBackHandler) await options.goBackHandler(tabId);
    }),
    goForward: vi.fn(async () => {}),
    onUpdated,
    onRemoved: {
      addListener: (cb) => void removedListeners.add(cb),
      removeListener: (cb) => void removedListeners.delete(cb),
    },
  };

  const webNavigationApi = {
    onCommitted: {
      addListener: (cb: (d: WebNavigationCommittedDetails) => void) => void committedListeners.add(cb),
      removeListener: (cb: (d: WebNavigationCommittedDetails) => void) => void committedListeners.delete(cb),
    },
  };

  const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID, storage });
  const debuggerTransport = new DebuggerTransport({ debuggerApi, storage });
  const targetResolver = new TargetResolver({
    policy,
    debuggerTransport,
    externalTopFrameNavigation: true,
  });
  const actionTarget = createActionTarget(targetResolver);
  const dialogCoordinator = createDialogCoordinator({
    cdp: debuggerTransport,
    policy: {
      checkUrlAllowed: (u) => policy.checkUrlAllowed(u),
      isPaused,
      getLeaseForTab: (id) => policy.getLeaseForTab(id),
    },
    storage,
    isFrameAllowed: (tabId, frameId) => {
      if (!(targetResolver.hasFrameTree?.(tabId) ?? false)) {
        return !targetResolver.hasProtectedFrames(tabId);
      }
      return targetResolver.isFrameAndAncestorsAllowedById(tabId, frameId);
    },
  });
  const lifecycleTracker = createLifecycleTracker({
    cdp: debuggerTransport,
    webNavigation: webNavigationApi,
    tabs: tabsApi,
    managedDetach: true,
  });
  const attachmentCoordinator = createAttachmentCoordinator({
    cdp: debuggerTransport,
    policy,
    targetResolver,
    dialogCoordinator,
    lifecycleTracker,
    isPaused,
  });
  attachmentCoordinator.subscribePhysicalLifecycle?.({
    onDetach: (tabId) => {
      targetResolver.onTabDetached(tabId);
    },
  });
  const scheduler = createTabScheduler({
    cdp: debuggerTransport,
    attachmentCoordinator,
    dialogCoordinator,
    lifecycleTracker,
    isPaused,
    isLeaseCurrent: (lease) => policy.isLeaseCurrent(policy.makeOwnershipToken(lease)),
    getDocumentGeneration: (tabId) => policy.getDocumentGeneration(tabId),
    forcedDetachCeilingMs: options.forcedDetachCeilingMs ?? 100,
  });
  const actionExecutor = createActionExecutor({
    policy,
    tabsApi,
    targetResolver,
    actionTarget,
    attachmentCoordinator,
    dialogCoordinator,
    lifecycleTracker,
    scheduler,
    isPaused,
  });
  const waitHandlers = createWaitHandlers({
    policy,
    cdp: debuggerTransport,
    tabsApi,
    webNavigationApi,
    targetResolver,
    actionTarget,
    attachmentCoordinator,
    dialogCoordinator,
    lifecycleTracker,
    scheduler,
    isPaused,
  });

  const handlers = new M1Handlers({
    policy,
    debuggerTransport,
    targetResolver,
    attachmentCoordinator,
    dialogCoordinator,
    lifecycleTracker,
    tabScheduler: scheduler,
    actionExecutor,
    waitHandlers,
    tabsApi,
    webNavigationApi,
    screenshotTimeoutMs: options.screenshotTimeoutMs ?? 80,
    navigationTimeoutMs: options.navigationTimeoutMs ?? 200,
    getIdentity: () => ({
      profileId: "prof_int",
      browserSessionId: "bs_int",
      instanceId: "inst_int",
    }),
    isPaused,
  });

  const addTab = (id: number, url = "https://example.com/") => {
    tabs.set(id, {
      id,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: true,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url,
      title: "Page",
    });
  };

  const emitCdpEvent = (
    tabId: number,
    method: string,
    params?: object,
    sessionId?: string,
  ) => {
    const source: chrome.debugger.DebuggerSession = sessionId ? { tabId, sessionId } : { tabId };
    for (const cb of Array.from(eventListeners)) {
      cb(source, method, params);
    }
  };

  const emitBrowserDetach = (tabId: number, reason = "canceled_by_user") => {
    attachedTabs.delete(tabId);
    for (const cb of Array.from(detachListeners)) {
      cb({ tabId }, reason);
    }
  };

  const emitCommit = (tabId: number, url: string) => {
    const t = tabs.get(tabId);
    if (t) tabs.set(tabId, { ...t, url });
    for (const cb of Array.from(committedListeners)) {
      cb({ tabId, frameId: 0, url });
    }
  };

  const emitTabComplete = (tabId: number) => {
    const t = tabs.get(tabId);
    if (!t) return;
    for (const cb of Array.from(updatedListeners)) {
      cb(tabId, { status: "complete" }, { ...t });
    }
  };

  const sendReq = (
    id: string,
    command: Extract<Envelope, { kind: "request" }>["command"],
    opts: { session?: string; connectionId?: string; clientSessionId?: string; deadlineMs?: number } = {},
  ) =>
    handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id,
      clientSessionId: opts.clientSessionId ?? "cs_1",
      connectionId: opts.connectionId ?? "conn_1",
      session: opts.session ?? "sess_1",
      deadlineMs: opts.deadlineMs ?? 5_000,
      command,
    });

  return {
    storage,
    tabs,
    attachedTabs,
    dispatchedMethods,
    debuggerApi,
    tabsApi,
    policy,
    debuggerTransport,
    targetResolver,
    actionTarget,
    dialogCoordinator,
    lifecycleTracker,
    attachmentCoordinator,
    scheduler,
    handlers,
    addTab,
    emitCdpEvent,
    emitBrowserDetach,
    emitCommit,
    emitTabComplete,
    sendReq,
    setPausedLatch: (v: boolean) => {
      pausedLatch = v;
    },
    dispose: () => {
      (scheduler as TabScheduler).dispose?.();
      dialogCoordinator.dispose();
      lifecycleTracker.dispose();
      attachmentCoordinator.dispose();
      targetResolver.dispose();
      debuggerTransport.dispose();
    },
  };
}

describe("M3 real-module integration", () => {
  it("1. rejected browser_navigate(back) returns lane to idle so subsequent click succeeds", async () => {
    const s = createRealM3Stack({
      goBackHandler: async () => {
        throw new Error("Cannot navigate back");
      },
    });
    s.addTab(101);
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 101,
    });

    const backRes = await s.sendReq("r_back", {
      tool: "browser_navigate",
      params: { tabId: 101, action: "back" },
    });
    expect(backRes?.kind === "response" && backRes.body.status === "error").toBe(true);
    expect(s.scheduler.getExecutionState(101)).toBe("idle");

    const snap = await s.sendReq("r_snap", {
      tool: "browser_snapshot",
      params: { tabId: 101 },
    });
    expect(snap?.kind === "response" && snap.body.status === "ok").toBe(true);
    const clickRes = await s.sendReq("r_click", {
      tool: "browser_click",
      params: {
        tabId: 101,
        target: { type: "coords", x: 30, y: 25, expectedDocumentGeneration: s.policy.getDocumentGeneration(101) },
      },
    });
    expect(clickRes?.kind === "response" && clickRes.body.status === "ok").toBe(true);
    s.dispose();
  });

  it("2. queued coords click behind committing nav fails with STALE_ELEMENT_REF and zero mouse input", async () => {
    const s = createRealM3Stack();
    s.addTab(102, "https://example.com/a");
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 102,
    });
    const startDocGen = s.policy.getDocumentGeneration(102);

    const navP = s.sendReq("r_nav", {
      tool: "browser_navigate",
      params: { tabId: 102, action: "goto", url: "https://example.com/b" },
    });
    await new Promise<void>((r) => setTimeout(r, 15));
    const clickP = s.sendReq("r_click_stale", {
      tool: "browser_click",
      params: {
        tabId: 102,
        target: {
          type: "coords",
          x: 20,
          y: 20,
          expectedDocumentGeneration: startDocGen,
        },
      },
    });
    await new Promise<void>((r) => setTimeout(r, 10));

    s.emitCommit(102, "https://example.com/b");
    await s.handlers.handleTopFrameCommitted(102, "https://example.com/b", "webnav");
    s.emitTabComplete(102);

    const [navRes, clickRes] = await Promise.all([navP, clickP]);
    expect(navRes?.kind === "response" && navRes.body.status === "ok").toBe(true);
    expect(clickRes?.kind === "response" && clickRes.body.status === "error").toBe(true);
    if (clickRes?.kind === "response" && clickRes.body.status === "error") {
      expect(clickRes.body.error.code).toBe("STALE_ELEMENT_REF");
    }
    expect(s.dispatchedMethods.filter((m) => m.method === "Input.dispatchMouseEvent")).toHaveLength(0);
    s.dispose();
  });

  it("3. browser_fill_form with occluded submitTarget returns outcome=unknown and retryable=false", async () => {
    let fieldMode = true;
    const s = createRealM3Stack({
      sendCommandHandler: async (_t, method, params) => {
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "ax1",
                role: { type: "role", value: "textbox" },
                name: { type: "computedString", value: "Name" },
                backendDOMNodeId: 10,
                childIds: [],
              },
              {
                nodeId: "ax2",
                role: { type: "role", value: "button" },
                name: { type: "computedString", value: "Submit" },
                backendDOMNodeId: 20,
                childIds: [],
              },
            ],
          };
        }
        if (method === "DOM.describeNode") {
          const bid = (params as { backendNodeId?: number })?.backendNodeId;
          if (bid === 20) {
            return { node: { nodeId: 20, backendNodeId: 20, nodeName: "BUTTON", localName: "button", attributes: ["type", "submit"] } };
          }
          if (bid === 99) {
            return { node: { nodeId: 99, backendNodeId: 99, nodeName: "DIV", localName: "div", attributes: [] } };
          }
          return { node: { nodeId: 10, backendNodeId: 10, nodeName: "INPUT", localName: "input", attributes: ["type", "text"] } };
        }
        if (method === "DOM.getNodeForLocation") {
          const x = (params as { x?: number })?.x ?? 0;
          if (x > 150) return { backendNodeId: 99, frameId: "root" }; // overlay covers submit!
          return { backendNodeId: 10, frameId: "root" };
        }
        if (method === "DOM.getBoxModel") {
          const bid = (params as { backendNodeId?: number })?.backendNodeId;
          if (bid === 20) {
            return {
              model: {
                content: [200, 10, 300, 10, 300, 50, 200, 50],
                padding: [200, 10, 300, 10, 300, 50, 200, 50],
                border: [200, 10, 300, 10, 300, 50, 200, 50],
                margin: [200, 10, 300, 10, 300, 50, 200, 50],
                width: 100,
                height: 40,
              },
            };
          }
          return undefined;
        }
        if (method === "DOM.resolveNode") {
          const bid = (params as { backendNodeId?: number })?.backendNodeId;
          return { object: { objectId: bid === 20 ? "obj_20" : bid === 99 ? "obj_99" : "obj_10" } };
        }
        if (method === "Runtime.callFunctionOn") {
          const oid = (params as { objectId?: string })?.objectId;
          const fn = String((params as { functionDeclaration?: string })?.functionDeclaration ?? "");
          if (fn.includes("__exhausted")) {
            return { result: { type: "object", value: null } };
          }
          if (fn.includes("options")) {
            return {
              result: {
                type: "object",
                value:
                  oid === "obj_20"
                    ? { tagName: "button", inputType: "submit", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }
                    : { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: fieldMode ? "" : "Alice" },
              },
            };
          }
          if (fn.includes("activeElement")) {
            return { result: { type: "boolean", value: true } };
          }
          if (fn.includes("contains")) {
            return { result: { type: "boolean", value: false } };
          }
          if (oid === "obj_10") {
            return { result: { type: "string", value: "Alice" } };
          }
          return { result: { type: "boolean", value: true } };
        }
        if (method === "Input.insertText") {
          fieldMode = false;
          return {};
        }
        return undefined;
      },
    });
    s.addTab(103);
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 103,
    });
    await s.sendReq("r_snap3", { tool: "browser_snapshot", params: { tabId: 103 } });
    const attGen = s.debuggerTransport.getAttachmentGeneration(103)!;

    const formRes = await s.sendReq("r_form3", {
      tool: "browser_fill_form",
      params: {
        tabId: 103,
        fields: [
          {
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: attGen },
            kind: "text",
            value: "Alice",
          },
        ],
        submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: attGen },
      },
    });
    expect(formRes?.kind === "response" && formRes.body.status === "error").toBe(true);
    if (formRes?.kind === "response" && formRes.body.status === "error") {
      expect(formRes.body.error.outcome).toBe("unknown");
      expect(formRes.body.error.retryable).toBe(false);
    }
    s.dispose();
  });

  it("4. active scheduled action/drain protects attachment from screenshot timeout recovery", async () => {
    let releaseAction!: () => void;
    const s = createRealM3Stack({
      screenshotTimeoutMs: 40,
      forcedDetachCeilingMs: 500,
      sendCommandHandler: async (_t, method) => {
        if (method === "Page.captureScreenshot") {
          return new Promise(() => {});
        }
        return undefined;
      },
    });
    s.addTab(104);
    const lease = await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 104,
    });
    await s.attachmentCoordinator.ensureFullyPrepared(104, lease, s.debuggerTransport, new AbortController().signal);

    const actionP = s.scheduler.runNormalLane(
      104,
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        await new Promise<void>((resolve) => {
          releaseAction = resolve;
        });
      },
    );
    await new Promise<void>((r) => setTimeout(r, 10));

    const ssRes = await s.sendReq("r_ss4", {
      tool: "browser_screenshot",
      params: { tabId: 104 },
    });
    expect(ssRes?.kind === "response" && ssRes.body.status === "error").toBe(true);
    await new Promise<void>((r) => setTimeout(r, 100));
    expect(s.debuggerApi.detach).not.toHaveBeenCalled();

    releaseAction();
    await actionP;
    s.dispose();
  });

  it("5. browser_wait(dialog, active: false) returns satisfied=false on timeout and CANCELLED on abort", async () => {
    const s = createRealM3Stack();
    await s.dialogCoordinator.load();
    s.addTab(105);
    const lease = await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 105,
    });
    await s.attachmentCoordinator.ensureDialogObservable(105, lease, new AbortController().signal);
    s.emitCdpEvent(105, "Page.javascriptDialogOpening", {
      url: "https://example.com/",
      message: "Stay open",
      type: "alert",
      hasBrowserHandler: false,
    });
    expect(s.dialogCoordinator.hasActiveDialog(105)).toBe(true);

    const timeoutRes = await s.sendReq("r_wait_dlg_to", {
      tool: "browser_wait",
      params: {
        tabId: 105,
        condition: { kind: "dialog", active: false },
        timeoutMs: 60,
      },
    }, { deadlineMs: 3_000 });
    expect(timeoutRes?.kind === "response" && timeoutRes.body.status === "ok").toBe(true);
    if (timeoutRes?.kind === "response" && timeoutRes.body.status === "ok" && timeoutRes.body.result.tool === "browser_wait") {
      expect(timeoutRes.body.result.data.satisfied).toBe(false);
    }

    const cancelP = s.sendReq("r_wait_dlg_cancel", {
      tool: "browser_wait",
      params: {
        tabId: 105,
        condition: { kind: "dialog", active: false },
        timeoutMs: 5_000,
      },
    });
    await new Promise<void>((r) => setTimeout(r, 15));
    await s.handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_wait_dlg_cancel",
    });
    const cancelRes = await cancelP;
    expect(cancelRes?.kind === "response" && cancelRes.body.status === "error").toBe(true);
    if (cancelRes?.kind === "response" && cancelRes.body.status === "error") {
      expect(cancelRes.body.error.code).toBe("CANCELLED");
    }
    s.dispose();
  });

  it("6. cold SW hydration buffers Page.javascriptDialogOpening during load() and flushes with monotonic dialogGeneration", async () => {
    const sharedStorage = createMemoryStorage();
    await sharedStorage.set({
      agy_m3_dialog_gen_v1: { nextBlockStart: "50" },
    });

    const s = createRealM3Stack({ storage: sharedStorage });
    s.addTab(106);
    const lease = await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 106,
    });
    await s.attachmentCoordinator.ensureDialogObservable(106, lease, new AbortController().signal);

    let releaseLoad!: () => void;
    sharedStorage.blockNextGet?.(
      new Promise<void>((r) => {
        releaseLoad = r;
      }),
    );
    s.debuggerTransport.beginHydrationBuffer?.();
    const loadP = Promise.all([
      s.debuggerTransport.load(),
      s.dialogCoordinator.load(),
    ]);

    // Dialog event arrives while storage hydration is still blocked.
    s.emitCdpEvent(106, "Page.javascriptDialogOpening", {
      url: "https://example.com/",
      message: "Hydrated dialog",
      type: "alert",
      hasBrowserHandler: false,
    });
    expect(s.dialogCoordinator.hasActiveDialog(106)).toBe(false);

    releaseLoad();
    await loadP;
    s.debuggerTransport.finishHydrationBuffer?.();

    const active = s.dialogCoordinator.getActiveDialog(106);
    expect(active).toBeDefined();
    expect(BigInt(active!.dialogGeneration)).toBeGreaterThanOrEqual(50n);
    s.dispose();
  });

  it("7. read-first tab tracks attachment in AttachmentCoordinator and browser detach clears active dialog", async () => {
    const s = createRealM3Stack();
    await s.dialogCoordinator.load();
    s.addTab(107);
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 107,
    });

    const snap = await s.sendReq("r_snap7", {
      tool: "browser_snapshot",
      params: { tabId: 107 },
    });
    expect(snap?.kind === "response" && snap.body.status === "ok").toBe(true);
    expect(s.attachmentCoordinator.getPhysicalAttachId(107)).toBeDefined();

    s.emitCdpEvent(107, "Page.javascriptDialogOpening", {
      url: "https://example.com/",
      message: "Gone on detach",
      type: "alert",
      hasBrowserHandler: false,
    });
    expect(s.dialogCoordinator.hasActiveDialog(107)).toBe(true);

    s.emitBrowserDetach(107, "canceled_by_user");
    expect(s.dialogCoordinator.hasActiveDialog(107)).toBe(false);
    expect(s.attachmentCoordinator.getReadiness(107)).toBe("detached");
    s.dispose();
  });

  it("8. emergency stop during in-flight attach detaches late attach and blocks browser_dialog with PAUSED_BY_USER", async () => {
    let releaseAttach!: () => void;
    const s = createRealM3Stack({
      attachHandler: async () => {
        await new Promise<void>((r) => {
          releaseAttach = r;
        });
      },
    });
    s.addTab(108);
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 108,
    });

    const snapP = s.sendReq("r_snap8", {
      tool: "browser_snapshot",
      params: { tabId: 108 },
    });
    await new Promise<void>((r) => setTimeout(r, 15));

    // Latch emergency stop while chrome.debugger.attach is still in flight.
    s.setPausedLatch(true);
    s.handlers.onEmergencyStop();
    void s.attachmentCoordinator.emergencyDetachAll();

    releaseAttach();
    const snapRes = await snapP;
    expect(snapRes?.kind === "response" && snapRes.body.status === "error").toBe(true);
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(s.debuggerApi.detach).toHaveBeenCalled();

    const dlgRes = await s.sendReq("r_dlg8", {
      tool: "browser_dialog",
      params: { tabId: 108, dialogGeneration: "1", action: "accept" },
    });
    expect(
      dlgRes?.kind === "response" &&
        dlgRes.body.status === "error" &&
        dlgRes.body.error.code === "PAUSED_BY_USER",
    ).toBe(true);
    s.dispose();
  });

  it("9. stale portGeneration reconcile cannot mutate newer connection, and cold SW restart adopts dialog across rotated logical gen", async () => {
    const sharedStorage = createMemoryStorage();
    const s1 = createRealM3Stack({ storage: sharedStorage });
    await s1.policy.load();
    await s1.debuggerTransport.load();
    await s1.dialogCoordinator.load();
    s1.addTab(109);
    const lease = await s1.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 109,
    });
    const att = await s1.attachmentCoordinator.ensureDialogObservable(
      109,
      lease,
      new AbortController().signal,
    );
    await s1.policy.updateAttachmentGeneration(109, att.attachmentGeneration);

    s1.emitCdpEvent(109, "Page.javascriptDialogOpening", {
      url: "https://example.com/",
      message: "Survives restart",
      type: "confirm",
      hasBrowserHandler: false,
    });
    const origDlgGen = s1.dialogCoordinator.getActiveDialog(109)!.dialogGeneration;

    // Stale reconcile with isPortCurrent() === false MUST NOT clear lease generation.
    await s1.handlers.reconcile(false, () => false);
    expect(s1.policy.getLeaseForTab(109)?.attachmentGeneration).toBe(att.attachmentGeneration);
    await new Promise<void>((r) => setTimeout(r, 5));
    s1.dispose();

    // Cold restart stack backed by same storage adopts persisted dialog across rotated logical gen.
    const s2 = createRealM3Stack({ storage: sharedStorage });
    s2.addTab(109);
    s2.attachedTabs.add(109);
    await s2.policy.load();
    await s2.debuggerTransport.load();
    await s2.dialogCoordinator.load();

    await s2.handlers.reconcile(true, () => true);
    const adopted = s2.dialogCoordinator.getActiveDialog(109);
    expect(adopted?.dialogGeneration).toBe(origDlgGen);
    expect(s2.policy.getLeaseForTab(109)?.attachmentGeneration).not.toBe(att.attachmentGeneration);
    s2.dispose();
  });

  it("10. TabScheduler wake handoff + deferred cleanup behind dialog has zero overlap and rearms forced detach without native onDetach", async () => {
    let resolveRaw!: () => void;
    const order: string[] = [];
    const s = createRealM3Stack({
      forcedDetachCeilingMs: 50,
      detachHandler: async () => {
        // Deliberately emit NO native onDetach event.
      },
      sendCommandHandler: async (_t, method) => {
        if (method === "Runtime.evaluate") {
          return new Promise<void>((resolve) => {
            resolveRaw = resolve;
          });
        }
        return undefined;
      },
    });
    await s.dialogCoordinator.load();
    s.addTab(110);
    const lease = await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 110,
    });
    await s.attachmentCoordinator.ensureDialogObservable(110, lease, new AbortController().signal);

    // Run op1 with unsettled CDP command + cleanup deferred behind an open dialog.
    const op1 = s.scheduler.runNormalLane(
      110,
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        order.push("op1");
        ctx.registerCleanup("held", async () => {
          order.push("cleanup");
        });
        const p = ctx.scopedCdp.sendCommand({ tabId: 110 }, "Runtime.evaluate", { expression: "1" });
        s.emitCdpEvent(110, "Page.javascriptDialogOpening", {
          url: "https://example.com/",
          message: "Blocks drain",
          type: "alert",
          hasBrowserHandler: false,
        });
        await p.catch(() => undefined);
      },
    );
    await op1;
    expect(s.scheduler.getExecutionState(110)).toBe("draining");

    // Forced detach must NOT fire while dialog is open.
    await new Promise<void>((r) => setTimeout(r, 90));
    expect(s.debuggerApi.detach).not.toHaveBeenCalled();

    // Close dialog via CDP event; cleanup still waits for raw op settlement, then forced detach rearms & fires!
    s.emitCdpEvent(110, "Page.javascriptDialogClosed", { result: true });
    await new Promise<void>((r) => setTimeout(r, 110));
    expect(s.debuggerApi.detach).toHaveBeenCalled();
    expect(s.scheduler.getExecutionState(110)).toBe("idle");

    // Unblock leaked raw promise cleanly.
    resolveRaw?.();
    s.dispose();
  });

  it("11. fresh-tab browser_wait(load_state) with zero prior snapshot succeeds on replayed dt=0 lifecycle event", async () => {
    const s = createRealM3Stack({
      sendCommandHandler: async (target, method) => {
        if (method === "Page.setLifecycleEventsEnabled" && typeof target.tabId === "number") {
          const tabId = target.tabId;
          // Simulate Chrome's dt=0 lifecycle replay burst right when enabled.
          queueMicrotask(() => {
            s.emitCdpEvent(tabId, "Page.lifecycleEvent", {
              frameId: "root",
              loaderId: "L1",
              name: "init",
              timestamp: 1,
            });
            s.emitCdpEvent(tabId, "Page.lifecycleEvent", {
              frameId: "root",
              loaderId: "L1",
              name: "commit",
              timestamp: 2,
            });
            s.emitCdpEvent(tabId, "Page.lifecycleEvent", {
              frameId: "root",
              loaderId: "L1",
              name: "DOMContentLoaded",
              timestamp: 3,
            });
            s.emitCdpEvent(tabId, "Page.lifecycleEvent", {
              frameId: "root",
              loaderId: "L1",
              name: "load",
              timestamp: 4,
            });
          });
          return {};
        }
        return undefined;
      },
    });
    await s.dialogCoordinator.load();
    s.addTab(111, "https://example.com/fresh");
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 111,
    });

    // Zero prior browser_snapshot!
    const waitRes = await s.sendReq("r_wait_fresh", {
      tool: "browser_wait",
      params: {
        tabId: 111,
        condition: { kind: "load_state", state: "load" },
        timeoutMs: 1_000,
      },
    });
    expect(waitRes?.kind === "response" && waitRes.body.status === "ok").toBe(true);
    if (
      waitRes?.kind === "response" &&
      waitRes.body.status === "ok" &&
      waitRes.body.result.tool === "browser_wait"
    ) {
      expect(waitRes.body.result.data.satisfied).toBe(true);
    }
    s.dispose();
  });

  it("12. programmatic detach (release + re-claim) cleanly separates old lane from new queued actions", async () => {
    const s = createRealM3Stack();
    await s.dialogCoordinator.load();
    s.addTab(112);
    await s.policy.createLease({
      session: "sess_a",
      ownerConnectionId: "conn_a",
      clientSessionId: "cs_a",
      tabId: 112,
    });
    await s.sendReq(
      "r_snap_12",
      { tool: "browser_snapshot", params: { tabId: 112 } },
      { session: "sess_a", connectionId: "conn_a", clientSessionId: "cs_a" },
    );
    const relRes = await s.sendReq(
      "r_rel_12",
      { tool: "browser_tab_release", params: { tabId: 112, closeTab: false } },
      { session: "sess_a", connectionId: "conn_a", clientSessionId: "cs_a" },
    );
    expect(relRes?.kind === "response" && relRes.body.status === "ok").toBe(true);

    const claimRes = await s.sendReq(
      "r_claim_12",
      { tool: "browser_tab_claim", params: { tabId: 112 } },
      { session: "sess_b", connectionId: "conn_b", clientSessionId: "cs_b" },
    );
    expect(claimRes?.kind === "response" && claimRes.body.status === "ok").toBe(true);

    const snapB = await s.sendReq(
      "r_snap_12b",
      { tool: "browser_snapshot", params: { tabId: 112 } },
      { session: "sess_b", connectionId: "conn_b", clientSessionId: "cs_b" },
    );
    expect(snapB?.kind === "response" && snapB.body.status === "ok").toBe(true);

    const docGen = s.policy.getDocumentGeneration(112);
    const [c1, c2] = await Promise.all([
      s.sendReq(
        "r_c1",
        {
          tool: "browser_click",
          params: { tabId: 112, target: { type: "coords", x: 20, y: 20, expectedDocumentGeneration: docGen } },
        },
        { session: "sess_b", connectionId: "conn_b", clientSessionId: "cs_b" },
      ),
      s.sendReq(
        "r_c2",
        {
          tool: "browser_click",
          params: { tabId: 112, target: { type: "coords", x: 20, y: 20, expectedDocumentGeneration: docGen } },
        },
        { session: "sess_b", connectionId: "conn_b", clientSessionId: "cs_b" },
      ),
    ]);
    expect(c1?.kind === "response" && c1.body.status === "ok").toBe(true);
    expect(c2?.kind === "response" && c2.body.status === "ok").toBe(true);
    s.dispose();
  });

  it("13. browser_tab_release while text/URL wait is polling aborts wait with zero subsequent attach/eval", async () => {
    const s = createRealM3Stack({
      sendCommandHandler: async (_t, method) => {
        if (method === "Runtime.evaluate") {
          return { result: { type: "object", value: { matched: false, snippet: "" } } };
        }
        return undefined;
      },
    });
    await s.dialogCoordinator.load();
    s.addTab(113, "https://example.com/start");
    await s.policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 113,
    });

    // 1. Real text wait polling hits Runtime.evaluate before release, then stops immediately with zero re-attach/eval after release.
    const textWaitP = s.sendReq("r_wait_text_rel", {
      tool: "browser_wait",
      params: {
        tabId: 113,
        condition: { kind: "text", text: "never appears", present: true },
        timeoutMs: 5_000,
      },
    });
    await new Promise<void>((r) => setTimeout(r, 60));
    const evalsBeforeTextRelease = s.dispatchedMethods.filter((m) => m.method === "Runtime.evaluate").length;
    const attachesBeforeTextRelease = vi.mocked(s.debuggerApi.attach).mock.calls.length;
    expect(evalsBeforeTextRelease).toBeGreaterThanOrEqual(1);

    const relTextRes = await s.sendReq("r_rel_13_text", {
      tool: "browser_tab_release",
      params: { tabId: 113, closeTab: false },
    });
    expect(relTextRes?.kind === "response" && relTextRes.body.status === "ok").toBe(true);
    const textWaitRes = await textWaitP;
    expect(textWaitRes?.kind === "response" && textWaitRes.body.status === "error").toBe(true);
    await new Promise<void>((r) => setTimeout(r, 60));
    expect(s.dispatchedMethods.filter((m) => m.method === "Runtime.evaluate").length).toBe(
      evalsBeforeTextRelease,
    );
    expect(vi.mocked(s.debuggerApi.attach).mock.calls.length).toBe(attachesBeforeTextRelease);

    // 2. Re-claim and verify URL wait also aborts cleanly on release.
    await s.sendReq("r_claim_13_url", {
      tool: "browser_tab_claim",
      params: { tabId: 113 },
    });
    const urlWaitP = s.sendReq("r_wait_rel", {
      tool: "browser_wait",
      params: {
        tabId: 113,
        condition: { kind: "url", pattern: "https://example.com/never" },
        timeoutMs: 5_000,
      },
    });
    await new Promise<void>((r) => setTimeout(r, 20));
    const evalsBeforeUrlRelease = s.dispatchedMethods.filter((m) => m.method === "Runtime.evaluate").length;

    const relRes = await s.sendReq("r_rel_13", {
      tool: "browser_tab_release",
      params: { tabId: 113, closeTab: false },
    });
    expect(relRes?.kind === "response" && relRes.body.status === "ok").toBe(true);

    const waitRes = await urlWaitP;
    expect(waitRes?.kind === "response" && waitRes.body.status === "error").toBe(true);
    expect(s.dispatchedMethods.filter((m) => m.method === "Runtime.evaluate").length).toBe(
      evalsBeforeUrlRelease,
    );
    s.dispose();
  });

  it("14. forced-drain timeout on an OOPIF tab purges stale sessions from targetResolver even without native onDetach", async () => {
    let detachCount = 0;
    const s = createRealM3Stack({
      forcedDetachCeilingMs: 50,
      detachHandler: async () => {
        detachCount += 1;
        // Deliberately emit NO native onDetach event.
      },
      sendCommandHandler: async (_t, method) => {
        if (method === "DOM.resolveNode") {
          return new Promise(() => {});
        }
        return undefined;
      },
    });
    const origOnTabDetached = s.targetResolver.onTabDetached.bind(s.targetResolver);
    const onTabDetachedSpy = vi.fn();
    vi.spyOn(s.targetResolver, "onTabDetached").mockImplementation((tabId, expectedGen) => {
      onTabDetachedSpy(tabId);
      origOnTabDetached(tabId, expectedGen);
    });
    await s.dialogCoordinator.load();
    s.addTab(115);
    const lease = await s.policy.createLease({
      session: "sess_2",
      ownerConnectionId: "conn_2",
      clientSessionId: "cs_2",
      tabId: 115,
    });
    await s.attachmentCoordinator.ensureFullyPrepared(
      115,
      lease,
      s.debuggerTransport,
      new AbortController().signal,
    );
    s.emitCdpEvent(115, "Target.attachedToTarget", {
      sessionId: "oopif_stale_115",
      targetInfo: {
        targetId: "child_115",
        type: "iframe",
        url: "https://child.example/",
        attached: true,
      },
    });
    expect(s.targetResolver.getSessionIncarnation(115, "oopif_stale_115")).not.toBeNull();

    const ac = new AbortController();
    const drainOp = s.scheduler.runNormalLane(
      115,
      lease,
      Date.now() + 5_000,
      ac.signal,
      async (ctx) => {
        const p = ctx.scopedCdp.sendCommand({ tabId: 115 }, "DOM.resolveNode", { backendNodeId: 1 });
        ac.abort(new Error("caller abort"));
        await p.catch(() => undefined);
      },
    );
    await drainOp;
    expect(s.scheduler.getExecutionState(115)).toBe("draining");
    await new Promise<void>((r) => setTimeout(r, 110));

    expect(detachCount).toBeGreaterThanOrEqual(1);
    expect(onTabDetachedSpy).toHaveBeenCalledWith(115);
    expect(s.targetResolver.getSessionIncarnation(115, "oopif_stale_115")).toBeNull();
    expect(s.scheduler.getExecutionState(115)).toBe("idle");
    expect(s.policy.getLeaseForTab(115)).toBeDefined();
    expect(s.policy.getLeaseForTab(115)?.attachmentGeneration).toBeUndefined();

    // Hydrate a fresh MinPolicy from the same session storage and confirm attachmentGeneration stays cleared.
    const reloadedPolicy = new MinPolicy({ ownExtensionId: OWN_EXT_ID, storage: s.storage });
    await reloadedPolicy.load();
    const reloadedLease = reloadedPolicy.getLeaseForTab(115);
    expect(reloadedLease).toBeDefined();
    expect(reloadedLease?.attachmentGeneration).toBeUndefined();
    s.dispose();
  });

  it("15. R6 end-to-end M1Handlers.reconcile propagates storage error keeping lease gen N + dialog, then recovers on rehydrated stack", async () => {
    const sharedStorage = createMemoryStorage();
    const s1 = createRealM3Stack({ storage: sharedStorage });
    await s1.policy.load();
    await s1.debuggerTransport.load();
    await s1.dialogCoordinator.load();
    s1.addTab(116);
    const lease = await s1.policy.createLease({
      session: "sess_116",
      ownerConnectionId: "conn_116",
      clientSessionId: "cs_116",
      tabId: 116,
    });
    const att = await s1.attachmentCoordinator.ensureDialogObservable(
      116,
      lease,
      new AbortController().signal,
    );
    await s1.policy.updateAttachmentGeneration(116, att.attachmentGeneration);
    s1.emitCdpEvent(116, "Page.javascriptDialogOpening", {
      url: "https://example.com/",
      message: "Survive reconcile storage fail",
      type: "confirm",
      hasBrowserHandler: false,
    });
    const origDlgGen = s1.dialogCoordinator.getActiveDialog(116)!.dialogGeneration;
    await new Promise<void>((r) => setTimeout(r, 10));
    s1.dispose();

    // Cold stack #2: reject ONLY the agy_m1_leases_v1 write whose payload carries
    // the newly allocated attachmentGeneration (not freezeAllForHostRestart!).
    const origSet = sharedStorage.set.bind(sharedStorage);
    let failNewGenLeaseWriteOnce = true;
    let sawGetTargets = false;
    let sawPrepareTransition = false;
    sharedStorage.set = async (items) => {
      if ("agy_m3_active_dialogs_v1" in items) {
        const dialogs = items.agy_m3_active_dialogs_v1 as Array<{
          tabId: number;
          pendingLogicalGeneration?: string;
        }>;
        if (dialogs.some((d) => d.tabId === 116 && d.pendingLogicalGeneration !== undefined)) {
          sawPrepareTransition = true;
        }
      }
      if (failNewGenLeaseWriteOnce && "agy_m1_leases_v1" in items) {
        const persisted = items.agy_m1_leases_v1 as {
          leases?: Array<{ tabId: number; attachmentGeneration?: string }>;
        };
        const entry = persisted.leases?.find((l) => l.tabId === 116);
        if (
          entry?.attachmentGeneration !== undefined &&
          entry.attachmentGeneration !== att.attachmentGeneration
        ) {
          failNewGenLeaseWriteOnce = false;
          throw new Error("reconcile storage failed");
        }
      }
      return origSet(items);
    };
    const s2 = createRealM3Stack({ storage: sharedStorage });
    const origGetTargets = s2.debuggerApi.getTargets;
    s2.debuggerApi.getTargets = vi.fn(async () => {
      sawGetTargets = true;
      return origGetTargets();
    });
    s2.addTab(116);
    s2.attachedTabs.add(116);
    await s2.policy.load();
    await s2.debuggerTransport.load();
    await s2.dialogCoordinator.load();
    await expect(s2.handlers.reconcile(true, () => true)).rejects.toThrow(
      "reconcile storage failed",
    );
    expect(sawGetTargets).toBe(true);
    expect(sawPrepareTransition).toBe(true);
    expect(s2.policy.getLeaseForTab(116)?.attachmentGeneration).toBe(att.attachmentGeneration);
    s2.dispose();

    // Cold stack #3: storage recovers -> reconcile() succeeds and adopts both tab & dialog!
    const s3 = createRealM3Stack({ storage: sharedStorage });
    s3.addTab(116);
    s3.attachedTabs.add(116);
    await s3.policy.load();
    await s3.debuggerTransport.load();
    await s3.dialogCoordinator.load();
    await s3.handlers.reconcile(true, () => true);
    expect(s3.dialogCoordinator.getActiveDialog(116)?.dialogGeneration).toBe(origDlgGen);
    expect(s3.policy.getLeaseForTab(116)?.attachmentGeneration).not.toBe(att.attachmentGeneration);
    s3.dispose();
  });

  it("16. R8 M1Handlers.reconcile preserves lease.attachmentGeneration and persisted dialog on detaching/detach_failed", async () => {
    for (const detachState of ["detaching", "detach_failed"] as const) {
      const sharedStorage = createMemoryStorage();
      const s1 = createRealM3Stack({ storage: sharedStorage });
      await s1.policy.load();
      await s1.debuggerTransport.load();
      await s1.dialogCoordinator.load();
      s1.addTab(117);
      const lease = await s1.policy.createLease({
        session: `sess_117_${detachState}`,
        ownerConnectionId: "conn_117",
        clientSessionId: "cs_117",
        tabId: 117,
      });
      const att = await s1.attachmentCoordinator.ensureDialogObservable(
        117,
        lease,
        new AbortController().signal,
      );
      await s1.policy.updateAttachmentGeneration(117, att.attachmentGeneration);
      s1.emitCdpEvent(117, "Page.javascriptDialogOpening", {
        url: "https://example.com/",
        message: "Keep me while detaching",
        type: "alert",
        hasBrowserHandler: false,
      });
      const origDlgGen = s1.dialogCoordinator.getActiveDialog(117)!.dialogGeneration;
      await new Promise<void>((r) => setTimeout(r, 10));
      s1.dispose();

      const s2 = createRealM3Stack({ storage: sharedStorage });
      s2.addTab(117);
      s2.attachedTabs.add(117);
      await s2.policy.load();
      await s2.debuggerTransport.load();
      await s2.dialogCoordinator.load();
      vi.spyOn(s2.debuggerTransport, "getDetachState").mockReturnValue(detachState);
      vi.spyOn(s2.debuggerTransport, "isAttached").mockReturnValue(false);
      await s2.handlers.reconcile(true, () => true);

      expect(s2.policy.getLeaseForTab(117)?.attachmentGeneration).toBe(att.attachmentGeneration);
      expect(s2.dialogCoordinator.getActiveDialog(117)).toBeUndefined();
      // Confirm the persisted dialog record survived in storage!
      const raw = await sharedStorage.get(["agy_m3_active_dialogs_v1"]);
      const dialogs = raw.agy_m3_active_dialogs_v1 as Array<{ tabId: number; dialogGeneration: string }>;
      expect(dialogs.some((d) => d.tabId === 117 && d.dialogGeneration === origDlgGen)).toBe(true);
      s2.dispose();
    }
  });

  it("17. R8/R9 concurrent browser_read_text waits on inFlightAttach via deterministic barrier (including stale G1 in tabs + G2 in flight)", async () => {
    const sharedStorage = createMemoryStorage();
    const s = createRealM3Stack({ storage: sharedStorage });
    await s.policy.load();
    await s.debuggerTransport.load();
    await s.dialogCoordinator.load();
    s.addTab(118);
    const lease = await s.policy.createLease({
      session: "sess_118",
      ownerConnectionId: "conn_118",
      clientSessionId: "cs_118",
      tabId: 118,
    });
    // First establish a published G1 entry in coordinator tabs, then simulate transport moving on
    // without removing G1 from tabs so read 2 MUST still route through inFlightAttach.
    const a1 = await s.attachmentCoordinator.attachOnly(118, lease, new AbortController().signal);
    s.debuggerTransport.clearLocalAttachment(118);
    expect(s.attachmentCoordinator.getAttachmentGeneration(118)).toBe(a1.attachmentGeneration);

    const prepSpy = vi.spyOn(s.targetResolver, "ensureTabPrepared");
    const attachApiSpy = vi.spyOn(s.debuggerApi, "attach");
    attachApiSpy.mockClear();

    let attachOnlyCalls = 0;
    let resolveRead2Entered!: () => void;
    const read2Entered = new Promise<void>((resolve) => {
      resolveRead2Entered = resolve;
    });
    const origAttachOnly = s.attachmentCoordinator.attachOnly;
    s.attachmentCoordinator.attachOnly = async (...args) => {
      attachOnlyCalls += 1;
      if (attachOnlyCalls === 2) {
        resolveRead2Entered();
      }
      return origAttachOnly(...args);
    };

    let releasePersist!: () => void;
    let gatePersist = true;
    const origSet = sharedStorage.set.bind(sharedStorage);
    sharedStorage.set = async (items) => {
      if (gatePersist && "agy_m1_leases_v1" in items) {
        gatePersist = false;
        await new Promise<void>((resolve) => {
          releasePersist = resolve;
        });
        throw new Error("attach lease persist boom");
      }
      return origSet(items);
    };

    const read1P = s.sendReq(
      "r_read_1",
      { tool: "browser_read_text", params: { tabId: 118 } },
      { session: "sess_118", connectionId: "conn_118", clientSessionId: "cs_118" },
    );
    await vi.waitFor(() => expect(releasePersist).toBeDefined());
    expect(s.debuggerTransport.isAttached(118)).toBe(true);

    let read2Settled = false;
    const read2P = s
      .sendReq(
        "r_read_2",
        { tool: "browser_read_text", params: { tabId: 118 } },
        { session: "sess_118", connectionId: "conn_118", clientSessionId: "cs_118" },
      )
      .finally(() => {
        read2Settled = true;
      });
    // Deterministic barrier: prove read 2 entered attachOnly BEFORE releasing lease persistence.
    await read2Entered;
    expect(read2Settled).toBe(false);
    expect(prepSpy).not.toHaveBeenCalled();
    expect(attachApiSpy).toHaveBeenCalledTimes(1);

    releasePersist();
    const [r1, r2] = await Promise.all([read1P, read2P]);
    expect(r1?.kind === "response" && r1.body.status === "error").toBe(true);
    expect(r2?.kind === "response" && r2.body.status === "error").toBe(true);
    expect(prepSpy).not.toHaveBeenCalled();
    expect(attachApiSpy).toHaveBeenCalledTimes(1);
    expect(s.debuggerTransport.isAttached(118)).toBe(false);
    s.dispose();
  });

  it("18. R15 managed lifecycle detach preserves waiter on suppressed unpublished rollback detach and terminates once on published detach", async () => {
    const s = createRealM3Stack();
    await s.policy.load();
    await s.debuggerTransport.load();
    await s.dialogCoordinator.load();
    s.addTab(119);
    const lease = await s.policy.createLease({
      session: "sess_119",
      ownerConnectionId: "conn_119",
      clientSessionId: "cs_119",
      tabId: 119,
    });

    // (a) Suppressed unpublished rollback native detach preserves an active waitForLoadState waiter.
    const detachSpy = vi.spyOn(s.lifecycleTracker, "onPhysicalDetach");
    let waiterResolved = false;
    const waitP = s.lifecycleTracker
      .waitForLoadState(119, "load", new AbortController().signal)
      .then((res) => {
        waiterResolved = true;
        return res;
      });
    const origUpdate = s.policy.updateAttachmentGenerationIfMatches.bind(s.policy);
    vi.spyOn(s.policy, "updateAttachmentGenerationIfMatches").mockImplementationOnce(
      async (tabId, exp, next) => {
        await origUpdate(tabId, exp, next);
        // Simulate native detach arriving while unpublished attach is in flight.
        s.emitBrowserDetach(119, "replaced_with_devtools");
        throw new Error("unpublished attach fail");
      },
    );
    await expect(
      s.attachmentCoordinator.attachOnly(119, lease, new AbortController().signal),
    ).rejects.toThrow("unpublished attach fail");
    await Promise.resolve();
    expect(waiterResolved).toBe(false);
    expect(detachSpy).toHaveBeenCalledTimes(0);

    // (b) Confirmed published attach + native detach terminates the pending waiter cleanly once.
    const a1 = await s.attachmentCoordinator.attachOnly(
      119,
      s.policy.getLeaseForTab(119)!,
      new AbortController().signal,
    );
    expect(a1.attachmentGeneration).toBeDefined();
    s.emitBrowserDetach(119, "target_closed");
    const res = await waitP;
    expect(res.satisfied).toBe(false);
    expect(waiterResolved).toBe(true);
    expect(detachSpy).toHaveBeenCalledTimes(1);
    s.dispose();
  });
});
