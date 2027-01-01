import { describe, expect, it, vi } from "vitest";
import { MAX_TAB_METADATA_LEN } from "../../shared/generated/limits.js";
import type { Envelope } from "../../shared/generated/protocol.js";
import { validateEnvelopeInput } from "../../shared/generated/validators.js";
import { type CdpPort, DebuggerTransport } from "../debugger-transport.js";
import { TargetResolver } from "../target-resolver.js";
import {
  M1Handlers,
  type TabUpdatedEventLike,
  type TabsApiLike,
  type WebNavigationCommittedEventLike,
  type WebNavigationErrorEventLike,
} from "../m1-handlers.js";
import type {
  WebNavigationCommittedDetails,
  WebNavigationErrorDetails,
} from "../navigation-wait.js";
import { MinPolicy, PolicyError, makeProtocolError } from "../min-policy.js";
import { createTabScheduler } from "../tab-scheduler.js";

const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

// Minimal valid 1x1 PNG (width=1, height=1).
const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function createFakeCdpPort(): CdpPort & {
  attached: Map<number, string>;
  userDetached: Set<number>;
} {
  const attached = new Map<number, string>();
  const userDetached = new Set<number>();
  let nextGen = 1;

  return {
    attached,
    userDetached,
    attach: vi.fn(async (tabId: number) => {
      const gen = String(nextGen++);
      attached.set(tabId, gen);
      return gen;
    }),
    detach: vi.fn(async (tabId: number) => {
      attached.delete(tabId);
      userDetached.delete(tabId);
    }),
    sendCommand: vi.fn(async (_target, method) => {
      if (method === "Page.captureScreenshot") {
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame_root", url: "https://example.com/" },
          },
        } as never;
      }
      return {} as never;
    }),
    getTargets: vi.fn(async () => []),
    onEvent: () => () => {},
    onDetach: () => () => {},
    getAttachmentGeneration: vi.fn((tabId: number) => attached.get(tabId)),
    isAttached: vi.fn((tabId: number) => attached.has(tabId)),
    isUserDetached: vi.fn((tabId: number) => userDetached.has(tabId)),
    restoreAttachment: vi.fn((tabId: number, gen: string) => {
      attached.set(tabId, gen);
    }),
    clearLocalAttachment: vi.fn((tabId: number) => {
      attached.delete(tabId);
    }),
  };
}

function createFakeTabsApi() {
  const tabs = new Map<number, chrome.tabs.Tab>();
  const updatedListeners = new Set<
    (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
  >();
  let nextId = 100;

  const onUpdated: TabUpdatedEventLike = {
    addListener(cb) {
      updatedListeners.add(cb);
    },
    removeListener(cb) {
      updatedListeners.delete(cb);
    },
  };

  const api: TabsApiLike = {
    get: vi.fn(async (tabId: number) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab ${tabId}`);
      return { ...tab };
    }),
    query: vi.fn(async () => Array.from(tabs.values(), (t) => ({ ...t }))),
    create: vi.fn(async (props) => {
      const id = nextId++;
      const tab: chrome.tabs.Tab = {
        id,
        index: 0,
        windowId: props.windowId ?? 1,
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
        title: "Created Tab",
      };
      tabs.set(id, tab);
      return { ...tab };
    }),
    update: vi.fn(async (tabId, props) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab ${tabId}`);
      const updated = { ...tab, ...props };
      tabs.set(tabId, updated);
      return { ...updated };
    }),
    remove: vi.fn(async (tabIds: number | number[]) => {
      const list = Array.isArray(tabIds) ? tabIds : [tabIds];
      for (const id of list) {
        tabs.delete(id);
      }
    }),
    reload: vi.fn(async () => {}),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
    group: vi.fn(async () => 77),
  };

  return { api, tabs, onUpdated, updatedListeners };
}

function makeFixture(opts?: { withOnUpdated?: boolean; navigationTimeoutMs?: number }) {
  let seq = 1;
  const policy = new MinPolicy({
    ownExtensionId: OWN_EXT_ID,
    randomHex: () => (seq++).toString(16).padStart(64, "0"),
  });
  const cdp = createFakeCdpPort();
  const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
  if (opts?.withOnUpdated) {
    tabsApi.onUpdated = onUpdated;
  }
  const tabGroupsApi = {
    update: vi.fn(async (groupId: number, props: chrome.tabGroups.UpdateProperties) => ({
      id: groupId,
      collapsed: false,
      color: props.color ?? ("cyan" as const),
      shared: false,
      title: props.title,
      windowId: 1,
    })),
  };

  const targetResolver = {
    captureSnapshot: vi.fn(),
    readText: vi.fn(),
    getVisibleRefs: vi.fn(() => []),
    verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
      attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
    })),
    hasProtectedFrames: vi.fn(() => false),
    getProtectedObservationRevision: vi.fn(() => 0),
    getTabNavRevision: vi.fn(() => 0),
    getLayoutMetrics: vi.fn(async () => ({
      devicePixelRatio: 1,
      viewportWidth: 800,
      viewportHeight: 600,
    })),
    onTabDetached: vi.fn(),
    onDocumentNavigated: vi.fn(),
  };

  const handlers = new M1Handlers({
    policy,
    debuggerTransport: cdp,
    targetResolver,
    tabsApi,
    tabGroupsApi,
    getIdentity: () => ({
      profileId: "prof_1",
      browserSessionId: "bs_1",
      instanceId: "inst_1",
      extensionVersion: "0.1.0",
    }),
    getHostGeneration: () => "3",
    isConnected: () => true,
    screenshotTimeoutMs: 50,
    navigationTimeoutMs: opts?.navigationTimeoutMs ?? 15_000,
  });

  return { policy, cdp, tabsApi, tabGroupsApi, tabs, updatedListeners, handlers };
}

describe("M1Handlers", () => {
  it("handles browser_status with schema-valid StatusOutput", async () => {
    const { handlers } = makeFixture();
    const res = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_status",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_status", params: {} },
    });

    expect(res).not.toBeNull();
    expect(validateEnvelopeInput(res)).toBe(true);
    if (res?.kind === "response" && res.body.status === "ok" && res.body.result.tool === "browser_status") {
      expect(res.body.result.data.connected).toBe(true);
      expect(res.body.result.data.activeProfileId).toBe("prof_1");
      expect(res.body.result.data.hostGeneration).toBe("3");
      expect(res.body.result.data.profiles[0]?.extensionVersion).toBe("0.1.0");
    }
  });

  it("blocks own-origin and chrome:// in browser_tab_open BEFORE calling chrome.tabs.create and reuses agyGroupId", async () => {
    const { handlers, tabsApi } = makeFixture();

    const ownRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_own",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: {
        tool: "browser_tab_open",
        params: { url: `chrome-extension://${OWN_EXT_ID}/popup.html` },
      },
    });
    expect(ownRes?.kind === "response" && ownRes.body.status === "error" && ownRes.body.error.code).toBe(
      "OWN_ORIGIN_BLOCKED",
    );

    const chromeRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_chrome",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: {
        tool: "browser_tab_open",
        params: { url: "chrome://settings" },
      },
    });
    expect(
      chromeRes?.kind === "response" && chromeRes.body.status === "error" && chromeRes.body.error.code,
    ).toBe("PROTECTED_ORIGIN");
    expect(tabsApi.create).not.toHaveBeenCalled();

    // Open two tabs in same window: second must reuse cached groupId 77.
    const okRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_open_ok",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com" } },
    });
    expect(validateEnvelopeInput(okRes)).toBe(true);
    if (okRes?.kind === "response" && okRes.body.status === "ok" && okRes.body.result.tool === "browser_tab_open") {
      expect(okRes.body.result.data.lease?.resumeCredential).toMatch(/^[0-9a-f]{64}$/);
      expect(okRes.body.result.data.tab.controlled).toBe(true);
    }

    await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_open_ok_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.org" } },
    });
    expect(tabsApi.group).toHaveBeenNthCalledWith(2, {
      tabIds: [101],
      groupId: 77,
    });
  });

  it("handles browser_navigate (goto/reload/back/forward), rejects unsupported waitUntil, cleans up listeners on throw, and truncates metadata", async () => {
    const { handlers, tabsApi, tabs, updatedListeners } = makeFixture({
      withOnUpdated: true,
      navigationTimeoutMs: 60,
    });
    const openRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com" } },
    });
    if (
      openRes?.kind !== "response" ||
      openRes.body.status !== "ok" ||
      openRes.body.result.tool !== "browser_tab_open"
    ) {
      expect.unreachable("open failed");
    }
    const tabId = openRes.body.result.data.tab.tabId;

    // Missing URL on goto rejected.
    const missingUrl = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_bad_goto",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId, action: "goto" } },
    });
    expect(
      missingUrl?.kind === "response" && missingUrl.body.status === "error" && missingUrl.body.error.code,
    ).toBe("INVALID_PARAMS");

    // Unsupported waitUntil rejected cleanly.
    const badWait = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_bad_wait",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: {
        tool: "browser_navigate",
        params: { tabId, action: "goto", url: "https://example.org", waitUntil: "network_idle" },
      },
    });
    expect(
      badWait?.kind === "response" && badWait.body.status === "error" && badWait.body.error.code,
    ).toBe("INVALID_PARAMS");

    // Throw inside tabsApi.update MUST clean up onUpdated listener.
    vi.mocked(tabsApi.update).mockRejectedValueOnce(new Error("tab crashed"));
    const throwRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_throw",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId, action: "goto", url: "https://example.org" } },
    });
    expect(throwRes?.kind === "response" && throwRes.body.status === "error").toBe(true);
    expect(updatedListeners.size).toBe(0);

    // Timeout returns typed TIMEOUT error with retryable: false.
    const timeoutRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_timeout",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId, action: "reload" } },
    });
    expect(
      timeoutRes?.kind === "response" && timeoutRes.body.status === "error" && timeoutRes.body.error.code,
    ).toBe("TIMEOUT");
    if (timeoutRes?.kind === "response" && timeoutRes.body.status === "error") {
      expect(timeoutRes.body.error.retryable).toBe(false);
    }
    expect(updatedListeners.size).toBe(0);

    // Valid goto with long title triggers truncateMetadata.
    const longTitle = "T".repeat(MAX_TAB_METADATA_LEN + 50);
    tabs.set(tabId, { ...tabs.get(tabId)!, title: longTitle });
    vi.mocked(tabsApi.update).mockImplementationOnce(async (id, props) => {
      const updated = { ...tabs.get(id)!, ...props };
      tabs.set(id, updated);
      for (const cb of updatedListeners) cb(id, { status: "complete" }, updated);
      return updated;
    });
    const gotoRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_goto",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nav",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId, action: "goto", url: "https://example.org/a" } },
    });
    expect(validateEnvelopeInput(gotoRes)).toBe(true);
    if (gotoRes?.kind === "response" && gotoRes.body.status === "ok" && gotoRes.body.result.tool === "browser_navigate") {
      expect(gotoRes.body.result.data.delta.title.length).toBe(MAX_TAB_METADATA_LEN);
      expect(gotoRes.body.result.data.delta.titleTruncated).toBe(true);
    }
  });

  it("captures background tab strictly via CDP (no captureVisibleTab), blocks empty url + protected pendingUrl, respects canceled_by_user, and parses PNG dimensions", async () => {
    const { handlers, cdp, tabs } = makeFixture();
    const openRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open_ss",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ss",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com", active: false } },
    });
    if (
      openRes?.kind !== "response" ||
      openRes.body.status !== "ok" ||
      openRes.body.result.tool !== "browser_tab_open"
    ) {
      expect.unreachable("open failed");
    }
    const tabId = openRes.body.result.data.tab.tabId;

    // Background tab screenshot attaches CDP and captures via Page.captureScreenshot.
    const okSs = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_ok",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ss",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId, format: "png" } },
    });
    expect(validateEnvelopeInput(okSs)).toBe(true);
    expect(cdp.attach).toHaveBeenCalledWith(tabId);
    expect(cdp.sendCommand).toHaveBeenCalledWith(
      { tabId },
      "Page.captureScreenshot",
      { format: "png" },
      expect.any(String),
      undefined,
    );
    if (okSs?.kind === "response" && okSs.body.status === "ok" && okSs.body.result.tool === "browser_screenshot") {
      expect(okSs.body.result.data.width).toBe(1);
      expect(okSs.body.result.data.height).toBe(1);
    }

    // Empty tab.url + protected tab.pendingUrl MUST fail closed.
    tabs.set(tabId, { ...tabs.get(tabId)!, url: "", pendingUrl: "chrome://settings" });
    const pendingRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_pending",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ss",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId, format: "png" } },
    });
    expect(
      pendingRes?.kind === "response" && pendingRes.body.status === "error" && pendingRes.body.error.code,
    ).toBe("PROTECTED_ORIGIN");

    // Restore valid URL, simulate user detach -> MUST refuse silent auto-reattach.
    tabs.set(tabId, { ...tabs.get(tabId)!, url: "https://example.com", pendingUrl: undefined });
    cdp.attached.delete(tabId);
    cdp.userDetached.add(tabId);
    const detachedRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_detached",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ss",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId, format: "png" } },
    });
    expect(
      detachedRes?.kind === "response" && detachedRes.body.status === "error" && detachedRes.body.error.code,
    ).toBe("DEBUGGER_DETACHED_BY_USER");

    // Timeout returns SCREENSHOT_UNAVAILABLE.
    cdp.userDetached.delete(tabId);
    cdp.attached.set(tabId, "1");
    vi.mocked(cdp.sendCommand).mockImplementationOnce(
      () => new Promise<never>(() => {}),
    );
    const timeoutRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_timeout",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ss",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId, format: "png" } },
    });
    expect(
      timeoutRes?.kind === "response" && timeoutRes.body.status === "error" && timeoutRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
  });

  it("restores live CDP attachments in reconcile(), enforces pause latch, and cancels in-flight requests", async () => {
    const { handlers, policy, cdp, tabs } = makeFixture();
    const openRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open_res",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_res",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com" } },
    });
    if (
      openRes?.kind !== "response" ||
      openRes.body.status !== "ok" ||
      openRes.body.result.tool !== "browser_tab_open"
    ) {
      expect.unreachable("open failed");
    }
    const tabId = openRes.body.result.data.tab.tabId;
    const initialCred = openRes.body.result.data.lease!.resumeCredential!;
    await policy.updateAttachmentGeneration(tabId, "9");

    // Simulate reconcile after SW restart with target.attached === true.
    vi.mocked(cdp.getTargets).mockResolvedValueOnce([
      {
        id: "t1",
        tabId,
        attached: true,
        type: "page",
        title: "Example",
        url: "https://example.com",
      },
    ]);
    await handlers.reconcile(true);
    expect(cdp.restoreAttachment).toHaveBeenCalledWith(tabId, "9");
    // Host-restart reconcile froze lease until client resumes.
    expect(policy.verifyLeaseOwner(tabId, "sess_res", "conn_1").ok).toBe(false);

    const resumeRes = await handlers.handleEnvelope({
      v: 1,
      kind: "resume_sessions_request",
      id: "res_1",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      claims: [{ session: "sess_res", resumeCredential: initialCred }],
    });
    expect(resumeRes?.kind).toBe("resume_sessions_response");
    if (resumeRes?.kind === "resume_sessions_response") {
      expect(resumeRes.resumed).toHaveLength(1);
      expect(resumeRes.resumed[0]!.resumeCredential).not.toBe(initialCred);
    }
    expect(policy.verifyLeaseOwner(tabId, "sess_res", "conn_2").ok).toBe(true);

    // Pause latch blocks mutating commands.
    await policy.setPaused(true, "emergency_stop_command");
    const pausedRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_paused",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      session: "sess_res",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.net" } },
    });
    expect(
      pausedRes?.kind === "response" && pausedRes.body.status === "error" && pausedRes.body.error.code,
    ).toBe("PAUSED_BY_USER");
    await policy.setPaused(false);

    // Cancel an in-flight CDP screenshot capture.
    tabs.set(tabId, { ...tabs.get(tabId)!, url: "https://example.com" });
    cdp.attached.set(tabId, "9");
    vi.mocked(cdp.sendCommand).mockImplementationOnce(
      () => new Promise<never>(() => {}),
    );
    const reqPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_cancel_me",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      session: "sess_res",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId } },
    });

    await new Promise<void>((r) => setTimeout(r, 10));
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_cancel_me",
      reason: "user aborted",
    });

    const cancelledRes: Envelope | null = await reqPromise;
    expect(
      cancelledRes?.kind === "response" &&
        cancelledRes.body.status === "error" &&
        cancelledRes.body.error.code,
    ).toBe("CANCELLED");
  });

  it("aborts client_disconnected during tabs.create, blocks paused screenshot attach, detaches on prune/expiry, and ignores stale complete before onCommitted", async () => {
    let nowMs = 10_000;
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      now: () => nowMs,
      graceMs: 1_000,
      randomHex: (() => {
        let s = 1;
        return () => (s++).toString(16).padStart(64, "0");
      })(),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const committedListeners = new Set<(details: WebNavigationCommittedDetails) => void>();
    const onCommitted: WebNavigationCommittedEventLike = {
      addListener(cb) {
        committedListeners.add(cb);
      },
      removeListener(cb) {
        committedListeners.delete(cb);
      },
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      webNavigationApi: { onCommitted },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => nowMs,
    });

    // 1. client_disconnected during pending tabs.create aborts and creates NO lease.
    let resolveCreate!: (tab: chrome.tabs.Tab) => void;
    vi.mocked(tabsApi.create).mockImplementationOnce(
      () =>
        new Promise<chrome.tabs.Tab>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const openPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open_disc",
      clientSessionId: "cs_disc",
      connectionId: "conn_disc",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await handlers.handleEnvelope({
      v: 1,
      kind: "client_disconnected",
      clientSessionId: "cs_disc",
      connectionId: "conn_disc",
      reason: "eof",
    });
    resolveCreate({
      id: 201,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com",
      title: "Late Tab",
    });
    const discRes = await openPromise;
    expect(discRes?.kind === "response" && discRes.body.status === "error").toBe(true);
    expect(policy.getLeaseForTab(201)).toBeUndefined();

    // 2. browser_screenshot while paused fails with PAUSED_BY_USER and performs 0 attaches.
    tabs.set(202, {
      id: 202,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com",
      title: "Paused Tab",
    });
    await policy.createLease({
      session: "sess_live",
      ownerConnectionId: "conn_live",
      clientSessionId: "cs_live",
      tabId: 202,
    });
    await policy.setPaused(true, "emergency_stop_command");
    const pausedSs = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_paused",
      clientSessionId: "cs_live",
      connectionId: "conn_live",
      session: "sess_live",
      deadlineMs: 5000,
      command: { tool: "browser_screenshot", params: { tabId: 202 } },
    });
    expect(
      pausedSs?.kind === "response" && pausedSs.body.status === "error" && pausedSs.body.error.code,
    ).toBe("PAUSED_BY_USER");
    expect(cdp.attach).not.toHaveBeenCalled();
    await policy.setPaused(false);

    // 3. Stale `complete` event before webNavigation.onCommitted is ignored.
    let navDone = false;
    const navPromise = handlers
      .handleEnvelope({
        v: 1,
        kind: "request",
        id: "r_nav_commit",
        clientSessionId: "cs_live",
        connectionId: "conn_live",
        session: "sess_live",
        deadlineMs: 5000,
        command: { tool: "browser_navigate", params: { tabId: 202, action: "goto", url: "https://example.org" } },
      })
      .then((res) => {
        navDone = true;
        return res;
      });
    await new Promise<void>((r) => setTimeout(r, 5));
    // Fire stale complete before commit -> must NOT finish yet.
    for (const cb of updatedListeners) cb(202, { status: "complete" }, tabs.get(202)!);
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(navDone).toBe(false);
    // Fire top-frame commit, then complete -> finishes cleanly.
    for (const cb of committedListeners) cb({ tabId: 202, frameId: 0, url: "https://example.org" });
    for (const cb of updatedListeners) cb(202, { status: "complete" }, tabs.get(202)!);
    const navRes = await navPromise;
    expect(navRes?.kind === "response" && navRes.body.status === "ok").toBe(true);

    // 4. reconcile() propagates getTargets() errors instead of wiping live leases.
    vi.mocked(cdp.getTargets).mockRejectedValueOnce(new Error("cdp down"));
    await expect(handlers.reconcile(false)).rejects.toThrow("cdp down");
    expect(policy.getLeaseForTab(202)).toBeDefined();

    // 5. sweepExpiredLeases() detaches debugger and invokes callback.
    await policy.freezeForDisconnect("cs_live", "conn_live", "drop");
    nowMs += 1_500;
    const closedTabs: number[] = [];
    await handlers.sweepExpiredLeases((lease) => closedTabs.push(lease.tabId));
    expect(closedTabs).toEqual([202]);
    expect(cdp.detach).toHaveBeenCalledWith(202);
  });

  it("handles same-doc #fragment/SPA nav, onErrorOccurred, overlapping nav, profileId mismatch, warm reconcile clear, and pause during getLastFocused/get", async () => {
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      randomHex: (() => {
        let s = 1;
        return () => (s++).toString(16).padStart(64, "0");
      })(),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const fragmentListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const historyListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const errorListeners = new Set<(d: WebNavigationErrorDetails) => void>();
    const onReferenceFragmentUpdated: WebNavigationCommittedEventLike = {
      addListener: (cb) => void fragmentListeners.add(cb),
      removeListener: (cb) => void fragmentListeners.delete(cb),
    };
    const onHistoryStateUpdated: WebNavigationCommittedEventLike = {
      addListener: (cb) => void historyListeners.add(cb),
      removeListener: (cb) => void historyListeners.delete(cb),
    };
    const onErrorOccurred: WebNavigationErrorEventLike = {
      addListener: (cb) => void errorListeners.add(cb),
      removeListener: (cb) => void errorListeners.delete(cb),
    };

    let resolveLastFocused!: (w: chrome.windows.Window) => void;
    const windowsApi = {
      create: vi.fn(async () => undefined),
      getLastFocused: vi.fn(
        () =>
          new Promise<chrome.windows.Window>((resolve) => {
            resolveLastFocused = resolve;
          }),
      ),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabScheduler: createTabScheduler({
        cdp,
        attachmentCoordinator: {
          getReadiness: (id) => (cdp.isAttached(id) ? "fully_prepared" : "detached"),
          getPhysicalAttachId: (id) => (cdp.isAttached(id) ? `phys_${id}` : undefined),
          getAttachmentGeneration: (id) => cdp.getAttachmentGeneration(id),
          attachOnly: vi.fn(),
          ensureDialogObservable: vi.fn(),
          ensureFullyPrepared: vi.fn(),
          reserveLogicalGeneration: vi.fn(),
          commitLogicalGeneration: vi.fn(),
          abortReservedGeneration: vi.fn(),
          detachTab: vi.fn(async (id, _r, opts) => {
            await cdp.detach(id, opts?.expectedLogicalGeneration);
            return true;
          }),
          emergencyDetachAll: vi.fn(),
          registerUser: vi.fn(),
          countOtherUsers: vi.fn(() => 0),
          isRecoveryEligible: vi.fn(() => true),
          reconcileAttachment: vi.fn(),
          markUnprepared: vi.fn(),
          onPhysicalDetach: vi.fn(),
        },
        dialogCoordinator: {
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          listActiveDialogsForRequester: () => [],
          hasActiveDialog: () => false,
          handleDialog: vi.fn(),
          waitForDialogState: vi.fn(async () => null),
          subscribeDialogOpening: () => () => {},
          onPhysicalAttach: vi.fn(),
          onPhysicalDetach: vi.fn(),
          adoptPersistedDialog: vi.fn(async () => undefined),
        },
      }),
      tabsApi,
      windowsApi,
      webNavigationApi: {
        onReferenceFragmentUpdated,
        onHistoryStateUpdated,
        onErrorOccurred,
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    // 1. Mismatched explicit profileId rejected with PROFILE_NOT_FOUND.
    const badProf = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_bad_prof",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      profileId: "prof_other",
      deadlineMs: 5000,
      command: { tool: "browser_status", params: {} },
    });
    expect(
      badProf?.kind === "response" && badProf.body.status === "error" && badProf.body.error.code,
    ).toBe("PROFILE_NOT_FOUND");

    // 2. #fragment goto & SPA history back/forward + onErrorOccurred + overlapping nav exclusion.
    tabs.set(301, {
      id: 301,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com",
      title: "SPA",
    });
    await policy.createLease({
      session: "sess_spa",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 301,
    });

    // Fragment goto resolves via onReferenceFragmentUpdated.
    const fragPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_frag",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_spa",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId: 301, action: "goto", url: "https://example.com/#s1" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));

    // Different-owner overlapping navigate on same tab rejected with TAB_LEASE_CONFLICT.
    const diffOwnerOverlap = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_overlap_other",
      clientSessionId: "cs_other",
      connectionId: "conn_other",
      session: "sess_other",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId: 301, action: "reload" } },
    });
    expect(
      diffOwnerOverlap?.kind === "response" &&
        diffOwnerOverlap.body.status === "error" &&
        diffOwnerOverlap.body.error.code,
    ).toBe("TAB_LEASE_CONFLICT");

    // Same-owner overlapping navigate queues FIFO behind in-flight nav via TabScheduler.
    const reloadCallsBefore = vi.mocked(tabsApi.reload).mock.calls.length;
    const queuedReloadPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_overlap",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_spa",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId: 301, action: "reload" } },
    });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(vi.mocked(tabsApi.reload).mock.calls.length).toBe(reloadCallsBefore);

    for (const cb of fragmentListeners) cb({ tabId: 301, frameId: 0, url: "https://example.com/#s1" });
    const fragRes = await fragPromise;
    expect(fragRes?.kind === "response" && fragRes.body.status === "ok").toBe(true);

    // Wait for queued reload to start and complete after fragPromise settles.
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(vi.mocked(tabsApi.reload).mock.calls.length).toBe(reloadCallsBefore + 1);
    for (const cb of updatedListeners) cb(301, { status: "complete" }, tabs.get(301)!);
    const queuedRes = await queuedReloadPromise;
    expect(queuedRes?.kind === "response" && queuedRes.body.status === "ok").toBe(true);

    // SPA back resolves via onHistoryStateUpdated.
    const spaPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_spa_back",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_spa",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId: 301, action: "back" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of historyListeners) cb({ tabId: 301, frameId: 0, url: "https://example.com/" });
    const spaRes = await spaPromise;
    expect(spaRes?.kind === "response" && spaRes.body.status === "ok").toBe(true);

    // onErrorOccurred fails promptly with CDP_COMMAND_FAILED.
    const errPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_nav_err",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_spa",
      deadlineMs: 5000,
      command: { tool: "browser_navigate", params: { tabId: 301, action: "reload" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of errorListeners) cb({ tabId: 301, frameId: 0, error: "net::ERR_NAME_NOT_RESOLVED" });
    const errRes = await errPromise;
    expect(
      errRes?.kind === "response" && errRes.body.status === "error" && errRes.body.error.code,
    ).toBe("CDP_COMMAND_FAILED");

    // 3. Warm reconcile() clears stale in-memory attachedByTab when target.attached !== true.
    cdp.attached.set(301, "4");
    vi.mocked(cdp.getTargets).mockResolvedValueOnce([
      { id: "t301", tabId: 301, attached: false, type: "page", title: "SPA", url: "https://example.com/" },
    ]);
    await handlers.reconcile(false);
    expect(cdp.clearLocalAttachment).toHaveBeenCalledWith(301);
    expect(cdp.isAttached(301)).toBe(false);

    // 4. emergency-stop during pending getLastFocused performs 0 post-stop tabs.create/tabs.group.
    const openPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open_pause",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await policy.setPaused(true, "emergency_stop_command");
    resolveLastFocused({
      id: 1,
      alwaysOnTop: false,
      focused: true,
      incognito: false,
    });
    const pauseOpenRes = await openPromise;
    expect(
      pauseOpenRes?.kind === "response" &&
        pauseOpenRes.body.status === "error" &&
        pauseOpenRes.body.error.code,
    ).toBe("PAUSED_BY_USER");
    expect(tabsApi.create).not.toHaveBeenCalled();
    expect(tabsApi.group).not.toHaveBeenCalled();
  });

  it("covers R4 polish: pre-commit abort, replaceState attribution, outer nav timeout, OOPIF reconcile, pause on attached tab, post-create pause details, and shared-attach cancel", async () => {
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      randomHex: (() => {
        let s = 1;
        return () => (s++).toString(16).padStart(64, "0");
      })(),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const beforeListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const committedListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const historyListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const errorListeners = new Set<(d: WebNavigationErrorDetails) => void>();

    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      targetResolver,
      tabsApi,
      webNavigationApi: {
        onBeforeNavigate: {
          addListener: (cb) => void beforeListeners.add(cb),
          removeListener: (cb) => void beforeListeners.delete(cb),
        },
        onCommitted: {
          addListener: (cb) => void committedListeners.add(cb),
          removeListener: (cb) => void committedListeners.delete(cb),
        },
        onHistoryStateUpdated: {
          addListener: (cb) => void historyListeners.add(cb),
          removeListener: (cb) => void historyListeners.delete(cb),
        },
        onErrorOccurred: {
          addListener: (cb) => void errorListeners.add(cb),
          removeListener: (cb) => void errorListeners.delete(cb),
        },
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      navigationTimeoutMs: 5_000,
    });

    tabs.set(401, {
      id: 401,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Page",
    });
    await policy.createLease({
      session: "sess_r4",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 401,
    });

    // (a)(b)(c) goto over pending load:
    //   - pre-beforeNavigate net::ERR_ABORTED ignored
    //   - pre-commit replaceState to unrelated URL ignored
    //   - post-commit replaceState in "load" mode ignored until status === "complete"
    let navDone = false;
    const gotoPromise = handlers
      .handleEnvelope({
        v: 1,
        kind: "request",
        id: "r_r4_goto",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        session: "sess_r4",
        deadlineMs: 5_000,
        command: { tool: "browser_navigate", params: { tabId: 401, action: "goto", url: "https://example.com/target" } },
      })
      .then((res) => {
        navDone = true;
        return res;
      });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of errorListeners) cb({ tabId: 401, frameId: 0, error: "net::ERR_ABORTED" });
    for (const cb of historyListeners) cb({ tabId: 401, frameId: 0, url: "https://example.com/other" });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(navDone).toBe(false);

    for (const cb of beforeListeners) cb({ tabId: 401, frameId: 0, url: "https://example.com/target" });
    for (const cb of committedListeners) cb({ tabId: 401, frameId: 0, url: "https://example.com/target" });
    for (const cb of historyListeners) cb({ tabId: 401, frameId: 0, url: "https://example.com/target" });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(navDone).toBe(false);

    for (const cb of updatedListeners) cb(401, { status: "complete" }, tabs.get(401)!);
    const gotoRes = await gotoPromise;
    expect(gotoRes?.kind === "response" && gotoRes.body.status === "ok").toBe(true);

    // (d) Outer request deadline timeout on browser_navigate returns retryable: false.
    const outerTimeoutRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_outer_to",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r4",
      deadlineMs: 25,
      command: { tool: "browser_navigate", params: { tabId: 401, action: "reload" } },
    });
    expect(outerTimeoutRes?.kind).toBe("response");
    if (outerTimeoutRes?.kind === "response" && outerTimeoutRes.body.status === "error") {
      expect(outerTimeoutRes.body.error.code).toBe("TIMEOUT");
      expect(outerTimeoutRes.body.error.retryable).toBe(false);
    } else {
      expect.unreachable("expected timeout error");
    }

    // (e) OOPIF sub-target (attached: false) sharing tabId with attached page target
    //     MUST preserve local attachment & lease.attachmentGeneration.
    cdp.attached.set(401, "12");
    await policy.updateAttachmentGeneration(401, "12");
    vi.mocked(cdp.getTargets).mockResolvedValueOnce([
      { id: "p401", tabId: 401, attached: true, type: "page", title: "Page", url: "https://example.com/" },
      { id: "f401", tabId: 401, attached: false, type: "other", title: "Subframe", url: "https://other.example/" },
    ]);
    await handlers.reconcile(false);
    expect(cdp.clearLocalAttachment).not.toHaveBeenCalledWith(401);
    expect(cdp.isAttached(401)).toBe(true);
    expect(policy.getLeaseForTab(401)?.attachmentGeneration).toBe("12");

    // (f) Pause during tabs.get() on already-attached tab blocks Page.captureScreenshot.
    let resolveTabGet!: (tab: chrome.tabs.Tab) => void;
    vi.mocked(tabsApi.get).mockImplementationOnce(
      () =>
        new Promise<chrome.tabs.Tab>((resolve) => {
          resolveTabGet = resolve;
        }),
    );
    const attachedSsPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_pause_get",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r4",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 401 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await policy.setPaused(true, "emergency_stop_command");
    resolveTabGet(tabs.get(401)!);
    const pausedSsRes = await attachedSsPromise;
    expect(
      pausedSsRes?.kind === "response" &&
        pausedSsRes.body.status === "error" &&
        pausedSsRes.body.error.code,
    ).toBe("PAUSED_BY_USER");
    expect(cdp.sendCommand).not.toHaveBeenCalled();

    // (g) Pause AFTER tabs.create succeeds returns outcome: "unknown" with { tabId } in details.
    await policy.setPaused(false);
    vi.mocked(tabsApi.create).mockImplementationOnce(async () => {
      await policy.setPaused(true, "emergency_stop_command");
      return {
        id: 499,
        index: 0,
        windowId: 1,
        highlighted: false,
        active: false,
        pinned: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
        url: "https://example.com/",
        title: "Created Before Pause",
      };
    });
    const postCreateRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_post_create_pause",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    expect(postCreateRes?.kind).toBe("response");
    if (postCreateRes?.kind === "response" && postCreateRes.body.status === "error") {
      expect(postCreateRes.body.error.code).toBe("PAUSED_BY_USER");
      expect(postCreateRes.body.error.outcome).toBe("unknown");
      expect(postCreateRes.body.error.details).toEqual({ tabId: 499 });
    } else {
      expect.unreachable("expected post-create paused error");
    }

    // (h) Concurrent screenshot cancellation does NOT detach a surviving read's shared attach.
    await policy.setPaused(false);
    cdp.attached.delete(401);
    let resolveAttach!: (gen: string) => void;
    const sharedAttachPromise = new Promise<string>((resolve) => {
      resolveAttach = resolve;
    });
    vi.mocked(cdp.attach).mockImplementation(() => sharedAttachPromise);
    vi.mocked(targetResolver.readText).mockResolvedValueOnce({
      tabId: 401,
      documentGeneration: "1",
      byteLength: 2,
      truncated: false,
      content: {
        origin: "https://example.com",
        boundary: "agy-untrusted-0000000000000000",
        content: "ok",
      },
    });
    const ss1 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_shared_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r4",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 401 } },
    });
    const ss2 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_shared_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r4",
      deadlineMs: 5_000,
      command: { tool: "browser_read_text", params: { tabId: 401 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_shared_1",
    });
    cdp.attached.set(401, "13");
    resolveAttach("13");
    const [res1, res2] = await Promise.all([ss1, ss2]);
    expect(res1?.kind === "response" && res1.body.status === "error" && res1.body.error.code).toBe(
      "CANCELLED",
    );
    expect(res2?.kind === "response" && res2.body.status === "ok").toBe(true);
    expect(cdp.detach).not.toHaveBeenCalledWith(401);
    expect(cdp.detach).not.toHaveBeenCalledWith(401, "13");
  });

  it("preserves tabId, outcome=unknown, retryable=false, and TIMEOUT vs CANCELLED when tabs.group rejects or resolves after abort, and tightens nav attribution", async () => {
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      randomHex: (() => {
        let s = 1;
        return () => (s++).toString(16).padStart(64, "0");
      })(),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const beforeListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const committedListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const errorListeners = new Set<(d: WebNavigationErrorDetails) => void>();

    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      targetResolver,
      tabsApi,
      webNavigationApi: {
        onBeforeNavigate: {
          addListener: (cb) => void beforeListeners.add(cb),
          removeListener: (cb) => void beforeListeners.delete(cb),
        },
        onCommitted: {
          addListener: (cb) => void committedListeners.add(cb),
          removeListener: (cb) => void committedListeners.delete(cb),
        },
        onErrorOccurred: {
          addListener: (cb) => void errorListeners.add(cb),
          removeListener: (cb) => void errorListeners.delete(cb),
        },
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      navigationTimeoutMs: 5_000,
    });

    const makeTab = (id: number): chrome.tabs.Tab => ({
      id,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "T",
    });

    // (a) tabs.group rejects after cancel -> CANCELLED, unknown, retryable: false, { tabId }
    let rejectGroupCancel!: (e: Error) => void;
    tabsApi.create = vi.fn(async () => {
      const t = makeTab(601);
      tabs.set(601, t);
      return t;
    });
    tabsApi.group = vi.fn(
      () => new Promise<number>((_, reject) => {
        rejectGroupCancel = reject;
      }),
    );
    const pCancel = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_grp_cancel",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_grp_cancel",
    });
    rejectGroupCancel(new Error("group failed"));
    const resCancel = await pCancel;
    expect(resCancel?.kind).toBe("response");
    if (resCancel?.kind === "response" && resCancel.body.status === "error") {
      expect(resCancel.body.error.code).toBe("CANCELLED");
      expect(resCancel.body.error.outcome).toBe("unknown");
      expect(resCancel.body.error.retryable).toBe(false);
      expect(resCancel.body.error.details).toEqual({ tabId: 601 });
    } else {
      expect.unreachable("expected CANCELLED error with tabId");
    }

    // (b) tabs.group rejects after deadline -> TIMEOUT, unknown, retryable: false, { tabId }
    let rejectGroupTimeout!: (e: Error) => void;
    tabsApi.create = vi.fn(async () => {
      const t = makeTab(602);
      tabs.set(602, t);
      return t;
    });
    tabsApi.group = vi.fn(
      () => new Promise<number>((_, reject) => {
        rejectGroupTimeout = reject;
      }),
    );
    const pDeadlineRej = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_grp_timeout_rej",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 25,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    await new Promise<void>((r) => setTimeout(r, 45));
    rejectGroupTimeout(new Error("group failed late"));
    const resDeadlineRej = await pDeadlineRej;
    if (resDeadlineRej?.kind === "response" && resDeadlineRej.body.status === "error") {
      expect(resDeadlineRej.body.error.code).toBe("TIMEOUT");
      expect(resDeadlineRej.body.error.outcome).toBe("unknown");
      expect(resDeadlineRej.body.error.retryable).toBe(false);
      expect(resDeadlineRej.body.error.details).toEqual({ tabId: 602 });
    } else {
      expect.unreachable("expected TIMEOUT error with tabId");
    }

    // (c) tabs.group resolves after deadline -> TIMEOUT, unknown, retryable: false, { tabId }
    let resolveGroupTimeout!: (gid: number) => void;
    tabsApi.create = vi.fn(async () => {
      const t = makeTab(603);
      tabs.set(603, t);
      return t;
    });
    tabsApi.group = vi.fn(
      () => new Promise<number>((resolve) => {
        resolveGroupTimeout = resolve;
      }),
    );
    const pDeadlineRes = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_grp_timeout_res",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 25,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    await new Promise<void>((r) => setTimeout(r, 45));
    resolveGroupTimeout(99);
    const resDeadlineRes = await pDeadlineRes;
    if (resDeadlineRes?.kind === "response" && resDeadlineRes.body.status === "error") {
      expect(resDeadlineRes.body.error.code).toBe("TIMEOUT");
      expect(resDeadlineRes.body.error.outcome).toBe("unknown");
      expect(resDeadlineRes.body.error.retryable).toBe(false);
      expect(resDeadlineRes.body.error.details).toEqual({ tabId: 603 });
    } else {
      expect.unreachable("expected TIMEOUT error with tabId");
    }

    // (d) stale pre-start onCommitted ignored & late superseded ERR_ABORTED after onBeforeNavigate ignored
    tabs.set(604, makeTab(604));
    await policy.createLease({
      session: "sess_attr",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 604,
    });
    let navDone = false;
    const navPromise = handlers
      .handleEnvelope({
        v: 1,
        kind: "request",
        id: "r_attr_nav",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        session: "sess_attr",
        deadlineMs: 5_000,
        command: {
          tool: "browser_navigate",
          params: { tabId: 604, action: "goto", url: "https://example.com/final", waitUntil: "commit" },
        },
      })
      .then((res) => {
        navDone = true;
        return res;
      });
    await new Promise<void>((r) => setTimeout(r, 5));
    // Stale commit before onBeforeNavigate must be ignored.
    for (const cb of committedListeners) cb({ tabId: 604, frameId: 0, url: "https://example.com/old" });
    await new Promise<void>((r) => setTimeout(r, 5));
    expect(navDone).toBe(false);
    // New navigation starts, then late ERR_ABORTED for prior URL arrives — must be ignored.
    for (const cb of beforeListeners) cb({ tabId: 604, frameId: 0, url: "https://example.com/final" });
    for (const cb of errorListeners) {
      cb({ tabId: 604, frameId: 0, error: "net::ERR_ABORTED", url: "https://example.com/old" });
    }
    await new Promise<void>((r) => setTimeout(r, 5));
    expect(navDone).toBe(false);
    // Real commit finishes commit-mode navigation cleanly.
    for (const cb of committedListeners) cb({ tabId: 604, frameId: 0, url: "https://example.com/final" });
    for (const cb of updatedListeners) cb(604, { status: "complete" }, tabs.get(604)!);
    const navRes = await navPromise;
    expect(navRes?.kind === "response" && navRes.body.status === "ok").toBe(true);
  });

  it("M2.0 regressions: superseded reload A->B fails, redirected-download abort-then-complete fails promptly, and delayed createLease rolls back lease", async () => {
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      randomHex: (() => {
        let s = 1;
        return () => (s++).toString(16).padStart(64, "0");
      })(),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const beforeListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const committedListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const errorListeners = new Set<(d: WebNavigationErrorDetails) => void>();

    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      targetResolver,
      tabsApi,
      webNavigationApi: {
        onBeforeNavigate: {
          addListener: (cb) => void beforeListeners.add(cb),
          removeListener: (cb) => void beforeListeners.delete(cb),
        },
        onCommitted: {
          addListener: (cb) => void committedListeners.add(cb),
          removeListener: (cb) => void committedListeners.delete(cb),
        },
        onErrorOccurred: {
          addListener: (cb) => void errorListeners.add(cb),
          removeListener: (cb) => void errorListeners.delete(cb),
        },
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      navigationTimeoutMs: 5_000,
    });

    const makeTab = (id: number, url = "https://a.example/"): chrome.tabs.Tab => ({
      id,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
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

    tabs.set(701, makeTab(701, "https://a.example/"));
    await policy.createLease({
      session: "sess_m20",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 701,
    });

    // (1) Superseded reload A -> B MUST reject cleanly (never return ok on B).
    const reloadPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_superseded_reload",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m20",
      deadlineMs: 5_000,
      command: { tool: "browser_navigate", params: { tabId: 701, action: "reload" } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of beforeListeners) cb({ tabId: 701, frameId: 0, url: "https://a.example/" });
    // Second top-frame onBeforeNavigate to a different URL B supersedes reload A.
    for (const cb of beforeListeners) cb({ tabId: 701, frameId: 0, url: "https://b.example/" });
    for (const cb of committedListeners) cb({ tabId: 701, frameId: 0, url: "https://b.example/" });
    for (const cb of updatedListeners) cb(701, { status: "complete" }, tabs.get(701)!);
    const reloadRes = await reloadPromise;
    expect(reloadRes?.kind).toBe("response");
    if (reloadRes?.kind === "response" && reloadRes.body.status === "error") {
      expect(reloadRes.body.error.code).toBe("CDP_COMMAND_FAILED");
      expect(reloadRes.body.error.outcome).toBe("unknown");
      expect(reloadRes.body.error.retryable).toBe(false);
    } else {
      expect.unreachable("expected superseded reload error");
    }

    // (2) Redirected download: ignored net::ERR_ABORTED on redirect target followed by
    //     tabs.onUpdated status === "complete" while !committed fails promptly.
    const dlPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_redirect_dl",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m20",
      deadlineMs: 5_000,
      command: {
        tool: "browser_navigate",
        params: { tabId: 701, action: "goto", url: "https://a.example/start" },
      },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of beforeListeners) {
      cb({ tabId: 701, frameId: 0, url: "https://a.example/start" });
    }
    for (const cb of errorListeners) {
      cb({
        tabId: 701,
        frameId: 0,
        error: "net::ERR_ABORTED",
        url: "https://cdn.example/archive.zip",
      });
    }
    for (const cb of updatedListeners) cb(701, { status: "complete" }, tabs.get(701)!);
    const dlRes = await dlPromise;
    expect(dlRes?.kind).toBe("response");
    if (dlRes?.kind === "response" && dlRes.body.status === "error") {
      expect(dlRes.body.error.code).toBe("CDP_COMMAND_FAILED");
      expect(dlRes.body.error.outcome).toBe("unknown");
      expect(dlRes.body.error.retryable).toBe(false);
    } else {
      expect.unreachable("expected redirected-download abort error");
    }

    // (3) Delayed createLease deadline rolls back the persisted lease and returns TIMEOUT / unknown / retryable: false / { tabId }.
    const origCreateLease = policy.createLease.bind(policy);
    let resolveDelayedLease!: () => void;
    const createLeaseSpy = vi
      .spyOn(policy, "createLease")
      .mockImplementationOnce(async (input) => {
        const record = await origCreateLease(input);
        await new Promise<void>((resolve) => {
          resolveDelayedLease = resolve;
        });
        return record;
      });

    tabsApi.create = vi.fn(async () => {
      const t = makeTab(702, "https://example.com/");
      tabs.set(702, t);
      return t;
    });

    const openDelayedPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_delayed_lease",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 25,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    await new Promise<void>((r) => setTimeout(r, 45));
    resolveDelayedLease();
    const delayedRes = await openDelayedPromise;
    createLeaseSpy.mockRestore();

    expect(delayedRes?.kind).toBe("response");
    if (delayedRes?.kind === "response" && delayedRes.body.status === "error") {
      expect(delayedRes.body.error.code).toBe("TIMEOUT");
      expect(delayedRes.body.error.outcome).toBe("unknown");
      expect(delayedRes.body.error.retryable).toBe(false);
      expect(delayedRes.body.error.details).toEqual({ tabId: 702 });
    } else {
      expect.unreachable("expected delayed createLease TIMEOUT error");
    }
    expect(policy.getLeaseForTab(702)).toBeUndefined();
  });

  it("handles browser_tab_list, browser_tab_claim (conflict & atomic takeover), and browser_tab_release (with & without closeTab)", async () => {
    let seq = 1;
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      randomHex: () => (seq++).toString(16).padStart(64, "0"),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    const onTabDetached = vi.fn();
    const onSessionDisplaced = vi.fn();

    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached,
      rotateLogicalGeneration: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver,
      onSessionDisplaced,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    const addTab = (id: number, url: string, pendingUrl?: string) => {
      tabs.set(id, {
        id,
        index: 0,
        windowId: 1,
        highlighted: false,
        active: false,
        pinned: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        frozen: false,
        lastAccessed: 0,
        url,
        pendingUrl,
        title: `Tab ${id}`,
      });
    };

    addTab(801, "https://one.example/");
    addTab(802, "https://two.example/");
    addTab(803, "", "chrome://settings");

    // 1. Open/claim tab 801 by opening or claiming it directly.
    const claimMissing = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_missing",
      clientSessionId: "cs_a",
      connectionId: "conn_a",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 9999 } },
    });
    expect(
      claimMissing?.kind === "response" &&
        claimMissing.body.status === "error" &&
        claimMissing.body.error.code,
    ).toBe("TAB_NOT_FOUND");

    // Empty url + protected pendingUrl MUST fail closed.
    const claimProtected = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_protected",
      clientSessionId: "cs_a",
      connectionId: "conn_a",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 803 } },
    });
    expect(
      claimProtected?.kind === "response" &&
        claimProtected.body.status === "error" &&
        claimProtected.body.error.code,
    ).toBe("PROTECTED_ORIGIN");

    // Claim tab 801 cleanly.
    const claimRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_801",
      clientSessionId: "cs_a",
      connectionId: "conn_a",
      session: "sess_a",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 801, reason: "test" } },
    });
    expect(validateEnvelopeInput(claimRes)).toBe(true);
    let sessionALeaseGen = "";
    if (
      claimRes?.kind === "response" &&
      claimRes.body.status === "ok" &&
      claimRes.body.result.tool === "browser_tab_claim"
    ) {
      expect(claimRes.body.result.data.tab.tabId).toBe(801);
      expect(claimRes.body.result.data.tab.controlled).toBe(true);
      expect(claimRes.body.result.data.lease.resumeCredential).toMatch(/^[0-9a-f]{64}$/);
      sessionALeaseGen = claimRes.body.result.data.lease.leaseGeneration;
    } else {
      expect.unreachable("expected claim ok");
    }

    // 2. browser_tab_list: includeAll false -> only 801; includeAll true -> all 3.
    const listControlled = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_list_ctrl",
      clientSessionId: "cs_a",
      connectionId: "conn_a",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_list", params: { includeAll: false } },
    });
    expect(validateEnvelopeInput(listControlled)).toBe(true);
    if (
      listControlled?.kind === "response" &&
      listControlled.body.status === "ok" &&
      listControlled.body.result.tool === "browser_tab_list"
    ) {
      expect(listControlled.body.result.data.tabs.map((t) => t.tabId)).toEqual([801]);
    } else {
      expect.unreachable("expected list ok");
    }

    const listAll = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_list_all",
      clientSessionId: "cs_a",
      connectionId: "conn_a",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_list", params: { includeAll: true } },
    });
    expect(validateEnvelopeInput(listAll)).toBe(true);
    if (
      listAll?.kind === "response" &&
      listAll.body.status === "ok" &&
      listAll.body.result.tool === "browser_tab_list"
    ) {
      expect(listAll.body.result.data.tabs.map((t) => t.tabId)).toEqual([801, 802, 803]);
    } else {
      expect.unreachable("expected list all ok");
    }

    // 3. Conflict without takeover.
    const conflictRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_conflict",
      clientSessionId: "cs_b",
      connectionId: "conn_b",
      session: "sess_b",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 801, takeover: false } },
    });
    expect(
      conflictRes?.kind === "response" &&
        conflictRes.body.status === "error" &&
        conflictRes.body.error.code,
    ).toBe("TAB_LEASE_CONFLICT");

    // 4. Atomic takeover preserves physical attachment, rotates logical gen, and notifies session_closed.
    cdp.attached.set(801, "4");
    const takeoverRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_takeover",
      clientSessionId: "cs_b",
      connectionId: "conn_b",
      session: "sess_b",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 801, takeover: true } },
    });
    expect(validateEnvelopeInput(takeoverRes)).toBe(true);
    if (
      takeoverRes?.kind === "response" &&
      takeoverRes.body.status === "ok" &&
      takeoverRes.body.result.tool === "browser_tab_claim"
    ) {
      expect(takeoverRes.body.result.data.lease.sessionHandle).toBe("sess_b");
      expect(takeoverRes.body.result.data.lease.leaseGeneration).not.toBe(sessionALeaseGen);
    } else {
      expect.unreachable("expected takeover ok");
    }
    expect(onTabDetached).not.toHaveBeenCalled();
    expect(cdp.detach).not.toHaveBeenCalled();
    expect(targetResolver.rotateLogicalGeneration).toHaveBeenCalledWith(801, "5");
    expect(onSessionDisplaced).toHaveBeenCalledTimes(1);
    expect(onSessionDisplaced.mock.calls[0]?.[0]?.session).toBe("sess_a");
    expect(onSessionDisplaced.mock.calls[0]?.[1]).toBe("takeover");

    // 5. Release without closeTab keeps tab open.
    const releaseKeep = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_release_keep",
      clientSessionId: "cs_b",
      connectionId: "conn_b",
      session: "sess_b",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_release", params: { tabId: 801, closeTab: false } },
    });
    expect(validateEnvelopeInput(releaseKeep)).toBe(true);
    if (
      releaseKeep?.kind === "response" &&
      releaseKeep.body.status === "ok" &&
      releaseKeep.body.result.tool === "browser_tab_release"
    ) {
      expect(releaseKeep.body.result.data).toEqual({ tabId: 801, released: true, closed: false });
    } else {
      expect.unreachable("expected release ok");
    }
    expect(tabs.has(801)).toBe(true);
    expect(policy.getLeaseForTab(801)).toBeUndefined();

    // 6. Claim 802 and release with closeTab: true removes the tab.
    await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_claim_802",
      clientSessionId: "cs_b",
      connectionId: "conn_b",
      session: "sess_b",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 802 } },
    });
    const releaseClose = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_release_close",
      clientSessionId: "cs_b",
      connectionId: "conn_b",
      session: "sess_b",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_release", params: { tabId: 802, closeTab: true } },
    });
    expect(validateEnvelopeInput(releaseClose)).toBe(true);
    if (
      releaseClose?.kind === "response" &&
      releaseClose.body.status === "ok" &&
      releaseClose.body.result.tool === "browser_tab_release"
    ) {
      expect(releaseClose.body.result.data).toEqual({ tabId: 802, released: true, closed: true });
    } else {
      expect.unreachable("expected release close ok");
    }
    expect(tabs.has(802)).toBe(false);
  });

  it("Fix Round 1: 3-client takeover serialization, cancelled release safety, external commit docGen bump/dedup, and post-commit redirect", async () => {
    let seq = 1;
    let nowMs = 50_000;
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      now: () => nowMs,
      randomHex: () => (seq++).toString(16).padStart(64, "0"),
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs, onUpdated, updatedListeners } = createFakeTabsApi();
    tabsApi.onUpdated = onUpdated;

    const beforeListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const committedListeners = new Set<(d: WebNavigationCommittedDetails) => void>();
    const displaced: Array<{ session: string; reason: string }> = [];

    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver,
      webNavigationApi: {
        onBeforeNavigate: {
          addListener: (cb) => void beforeListeners.add(cb),
          removeListener: (cb) => void beforeListeners.delete(cb),
        },
        onCommitted: {
          addListener: (cb) => void committedListeners.add(cb),
          removeListener: (cb) => void committedListeners.delete(cb),
        },
      },
      onSessionDisplaced: (lease, reason) => displaced.push({ session: lease.session, reason }),
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => nowMs,
    });

    tabs.set(901, {
      id: 901,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://start.example/",
      title: "Start",
    });

    // 1. 3-client atomic takeover race serializes cleanly in FIFO order without detaching.
    await policy.createLease({
      session: "sess_0",
      ownerConnectionId: "conn_0",
      clientSessionId: "cs_0",
      tabId: 901,
    });
    cdp.attached.set(901, "10");

    const t1 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_tk_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_1",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 901, takeover: true } },
    });
    const t2 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_tk_2",
      clientSessionId: "cs_2",
      connectionId: "conn_2",
      session: "sess_2",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 901, takeover: true } },
    });
    const t3 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_tk_3",
      clientSessionId: "cs_3",
      connectionId: "conn_3",
      session: "sess_3",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_claim", params: { tabId: 901, takeover: true } },
    });

    const [r1, r2, r3] = await Promise.all([t1, t2, t3]);
    expect(r1?.kind === "response" && r1.body.status === "ok").toBe(true);
    expect(r2?.kind === "response" && r2.body.status === "ok").toBe(true);
    expect(r3?.kind === "response" && r3.body.status === "ok").toBe(true);
    expect(cdp.detach).not.toHaveBeenCalled();
    expect(policy.getLeaseForTab(901)?.session).toBe("sess_3");
    expect(displaced.map((d) => d.session)).toEqual(["sess_0", "sess_1", "sess_2"]);

    // 2. Cancelled release with closeTab: true MUST NOT close a new owner's tab.
    let resolveReleaseDetach!: () => void;
    vi.mocked(cdp.detach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveReleaseDetach = resolve;
        }),
    );
    const relPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_rel_cancel",
      clientSessionId: "cs_3",
      connectionId: "conn_3",
      session: "sess_3",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_release", params: { tabId: 901, closeTab: true } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_3",
      requestId: "r_rel_cancel",
    });
    // New owner claims tab 901 while release detach is still pending.
    await policy.createLease({
      session: "sess_new_owner",
      ownerConnectionId: "conn_new",
      clientSessionId: "cs_new",
      tabId: 901,
    });
    resolveReleaseDetach();
    const relRes = await relPromise;
    expect(
      relRes?.kind === "response" &&
        relRes.body.status === "error" &&
        relRes.body.error.code,
    ).toBe("CANCELLED");
    expect(tabsApi.remove).not.toHaveBeenCalled();
    expect(tabs.has(901)).toBe(true);
    expect(policy.getLeaseForTab(901)?.session).toBe("sess_new_owner");

    // 3. External top-frame commit bumps documentGeneration and deduplicates twin webnav+cdp events.
    const genBefore = policy.getDocumentGeneration(901);
    await handlers.handleTopFrameCommitted(901, "https://ext.example/page", "webnav");
    await handlers.handleTopFrameCommitted(901, "https://ext.example/page", "cdp");
    expect(policy.getDocumentGeneration(901)).toBe((BigInt(genBefore) + 1n).toString(10));
    expect(targetResolver.onDocumentNavigated).toHaveBeenCalledTimes(1);

    // Same URL from same source (genuine reload) DOES bump again.
    nowMs += 100;
    await handlers.handleTopFrameCommitted(901, "https://ext.example/page", "webnav");
    expect(policy.getDocumentGeneration(901)).toBe((BigInt(genBefore) + 2n).toString(10));

    // 4. Client-side redirect (second onBeforeNavigate) AFTER commit MUST succeed.
    const navPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_post_commit_redir",
      clientSessionId: "cs_new",
      connectionId: "conn_new",
      session: "sess_new_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_navigate",
        params: { tabId: 901, action: "goto", url: "https://first.example/" },
      },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of beforeListeners) cb({ tabId: 901, frameId: 0, url: "https://first.example/" });
    for (const cb of committedListeners) cb({ tabId: 901, frameId: 0, url: "https://first.example/" });
    // Second top-frame onBeforeNavigate AFTER commit (client-side redirect).
    for (const cb of beforeListeners) cb({ tabId: 901, frameId: 0, url: "https://second.example/" });
    for (const cb of committedListeners) cb({ tabId: 901, frameId: 0, url: "https://second.example/" });
    for (const cb of updatedListeners) cb(901, { status: "complete" }, tabs.get(901)!);
    const navRes = await navPromise;
    expect(navRes?.kind === "response" && navRes.body.status === "ok").toBe(true);
  });

  it("Round 2: hash-stripped commit dedup, handleTabRemoved session_closed, session_closed leaseGeneration/tabIds=[] handling, reconcile allocateRestoredAttachmentGeneration, and post-release pause outcome=unknown", async () => {
    let seq = 1;
    const nowMs = 100_000;
    const policy = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      now: () => nowMs,
      randomHex: () => (seq++).toString(16).padStart(64, "0"),
    });
    const cdp = createFakeCdpPort();
    cdp.allocateRestoredAttachmentGeneration = vi.fn(async (tabId: number) => {
      cdp.attached.set(tabId, "42");
      return "42";
    });
    const { api: tabsApi, tabs } = createFakeTabsApi();
    const displaced: Array<{ session: string; reason: string; tabId: number }> = [];
    const targetResolver = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
        attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver,
      onSessionDisplaced: (lease, reason) =>
        displaced.push({ session: lease.session, reason, tabId: lease.tabId }),
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => nowMs,
    });

    const tabObj = (id: number): chrome.tabs.Tab => ({
      id,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: `Tab ${id}`,
    });
    tabs.set(950, tabObj(950));
    tabs.set(951, tabObj(951));
    tabs.set(952, tabObj(952));

    const l950 = await policy.createLease({
      session: "sess_950",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_x",
      tabId: 950,
    });
    await policy.createLease({
      session: "sess_951",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_x",
      tabId: 951,
    });
    await policy.createLease({
      session: "sess_952",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_y",
      tabId: 952,
    });

    // 1. Hash-stripped cross-source dedup consumes paired entry cleanly.
    await handlers.handleTopFrameCommitted(950, "https://example.com/a#one", "webnav");
    await handlers.handleTopFrameCommitted(950, "https://example.com/a#two", "cdp");
    expect(policy.getDocumentGeneration(950)).toBe("2");
    // Paired entry was consumed, so a subsequent cdp commit bumps again.
    await handlers.handleTopFrameCommitted(950, "https://example.com/a#three", "cdp");
    expect(policy.getDocumentGeneration(950)).toBe("3");

    // 2. handleTabRemoved cleans up, releases lease, detaches, and emits tab_closed.
    cdp.attached.set(952, "9");
    await handlers.handleTabRemoved(952);
    expect(policy.getLeaseForTab(952)).toBeUndefined();
    expect(cdp.detach).toHaveBeenCalledWith(952, "9");
    expect(displaced).toContainEqual({ session: "sess_952", reason: "tab_closed", tabId: 952 });

    // 3. session_closed honors leaseGeneration and releases all leases when tabIds=[] and !session.
    await handlers.handleEnvelope({
      v: 1,
      kind: "session_closed",
      clientSessionId: "cs_x",
      session: "sess_950",
      leaseGeneration: "999",
      reason: "stale",
      tabIds: [950],
    });
    expect(policy.getLeaseForTab(950)).toBeDefined();

    await handlers.handleEnvelope({
      v: 1,
      kind: "session_closed",
      clientSessionId: "cs_x",
      reason: "client_exit",
      tabIds: [],
    });
    expect(policy.getLeaseForTab(950)).toBeUndefined();
    expect(policy.getLeaseForTab(951)).toBeUndefined();

    // 4. reconcile allocates fresh restored attachmentGeneration for live attached tab.
    await policy.createLease({
      session: "sess_reconc",
      ownerConnectionId: "conn_r",
      clientSessionId: "cs_r",
      tabId: 950,
    });
    await policy.updateAttachmentGeneration(950, "5");
    vi.mocked(cdp.getTargets).mockResolvedValueOnce([
      { id: "p950", tabId: 950, attached: true, type: "page", title: "P", url: "https://example.com/" },
    ]);
    await handlers.reconcile(false);
    expect(cdp.allocateRestoredAttachmentGeneration).toHaveBeenCalledWith(950, undefined);
    expect(policy.getLeaseForTab(950)?.attachmentGeneration).toBe("42");

    // 5. handleTabRelease({ closeTab: true }) paused during detach returns outcome: "unknown".
    cdp.attached.set(950, "42");
    vi.mocked(cdp.detach).mockImplementationOnce(async () => {
      await policy.setPaused(true, "emergency_stop_command");
    });
    const relPaused = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_rel_paused_after",
      clientSessionId: "cs_r",
      connectionId: "conn_r",
      session: "sess_reconc",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_release", params: { tabId: 950, closeTab: true } },
    });
    expect(relPaused?.kind).toBe("response");
    if (relPaused?.kind === "response" && relPaused.body.status === "error") {
      expect(relPaused.body.error.code).toBe("PAUSED_BY_USER");
      expect(relPaused.body.error.outcome).toBe("unknown");
      expect(relPaused.body.error.details).toEqual({ tabId: 950 });
    } else {
      expect.unreachable("expected post-release PAUSED_BY_USER unknown");
    }
    expect(tabsApi.remove).not.toHaveBeenCalledWith(950);
    expect(l950.leaseGeneration).toBeTruthy();
  });

  it("Round 3: emergency stop during pending real DebuggerTransport attach, reconcile user-detach & mid-getTargets cancel, tab closed during open grouping, stale session_closed generation, sync commit invalidation, and post-commit same-URL reload", async () => {
    const makeTab = (id: number, url = "https://example.com/"): chrome.tabs.Tab => ({
      id,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url,
      title: `Tab ${id}`,
    });

    // 1. Emergency stop during pending real DebuggerTransport.attach() detaches it cleanly.
    const detachListeners = new Set<(source: chrome.debugger.Debuggee, reason: string) => void>();
    const eventListeners = new Set<(source: chrome.debugger.Debuggee, method: string, params?: object) => void>();
    let resolveRealAttach!: () => void;
    const fakeDebuggerApi = {
      attach: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveRealAttach = resolve;
          }),
      ),
      detach: vi.fn(async () => {}),
      sendCommand: vi.fn(async () => ({})),
      getTargets: vi.fn(async () => []),
      onEvent: {
        addListener: (cb: (source: chrome.debugger.Debuggee, method: string, params?: object) => void) =>
          void eventListeners.add(cb),
        removeListener: (cb: (source: chrome.debugger.Debuggee, method: string, params?: object) => void) =>
          void eventListeners.delete(cb),
      },
      onDetach: {
        addListener: (cb: (source: chrome.debugger.Debuggee, reason: string) => void) =>
          void detachListeners.add(cb),
        removeListener: (cb: (source: chrome.debugger.Debuggee, reason: string) => void) =>
          void detachListeners.delete(cb),
      },
    };
    const realTransport = new DebuggerTransport({ debuggerApi: fakeDebuggerApi });
    const policy1 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const { api: tabs1, tabs: tmap1 } = createFakeTabsApi();
    tmap1.set(1001, makeTab(1001));
    await policy1.createLease({
      session: "sess_es",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 1001,
    });
    const h1 = new M1Handlers({
      policy: policy1,
      debuggerTransport: realTransport,
      tabsApi: tabs1,
      targetResolver: {
        captureSnapshot: vi.fn(),
        readText: vi.fn(),
        getVisibleRefs: vi.fn(() => []),
        verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
        hasProtectedFrames: vi.fn(() => false),
        getProtectedObservationRevision: vi.fn(() => 0),
        getTabNavRevision: vi.fn(() => 0),
        getLayoutMetrics: vi.fn(async () => ({
          devicePixelRatio: 1,
          viewportWidth: 800,
          viewportHeight: 600,
        })),
        onTabDetached: vi.fn(),
        onDocumentNavigated: vi.fn(),
      },
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    const snapP = h1.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_es_attach",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_es",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 1001 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await policy1.setPaused(true, "emergency_stop_command");
    h1.abortAll("emergency stop");
    resolveRealAttach();
    const snapRes = await snapP;
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(snapRes?.kind === "response" && snapRes.body.status === "error").toBe(true);
    expect(fakeDebuggerApi.detach).toHaveBeenCalledWith({ tabId: 1001 });
    expect(realTransport.isAttached(1001)).toBe(false);

    // 2. reconcile() respects user-detached tab (even if attached by another client) and mid-getTargets canceled_by_user.
    const policy2 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const { api: tabs2, tabs: tmap2 } = createFakeTabsApi();
    tmap2.set(1002, makeTab(1002));
    tmap2.set(1003, makeTab(1003));
    await policy2.createLease({
      session: "sess_u",
      ownerConnectionId: "conn_u",
      clientSessionId: "cs_u",
      tabId: 1002,
      attachmentGeneration: "3",
    });
    await policy2.createLease({
      session: "sess_m",
      ownerConnectionId: "conn_m",
      clientSessionId: "cs_m",
      tabId: 1003,
      attachmentGeneration: "4",
    });
    const detSet2 = new Set<number>([1002]);
    let epoch1003 = 1;
    const cdp2 = createFakeCdpPort();
    cdp2.isUserDetached = vi.fn((id: number) => detSet2.has(id));
    cdp2.getDetachEpoch = vi.fn((id: number) => (id === 1003 ? epoch1003 : 0));
    cdp2.allocateRestoredAttachmentGeneration = vi.fn(async (id: number, expectedEpoch?: number) => {
      if (detSet2.has(id)) return undefined;
      if (id === 1003 && expectedEpoch !== epoch1003) return undefined;
      return "99";
    });
    vi.mocked(cdp2.getTargets).mockImplementationOnce(async () => {
      // Simulate canceled_by_user firing mid-getTargets on tab 1003.
      epoch1003 += 1;
      detSet2.add(1003);
      return [
        { id: "p1002", tabId: 1002, attached: true, type: "page", title: "U", url: "https://example.com/" },
        { id: "p1003", tabId: 1003, attached: true, type: "page", title: "M", url: "https://example.com/" },
      ];
    });
    const h2 = new M1Handlers({
      policy: policy2,
      debuggerTransport: cdp2,
      tabsApi: tabs2,
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    await h2.reconcile(false);
    expect(cdp2.allocateRestoredAttachmentGeneration).not.toHaveBeenCalledWith(1002, expect.anything());
    expect(policy2.getLeaseForTab(1002)?.attachmentGeneration).toBeUndefined();
    expect(policy2.getLeaseForTab(1003)?.attachmentGeneration).toBeUndefined();

    // 3. Tab closed during handleTabOpen grouping throws TAB_NOT_FOUND and creates NO lease.
    const policy3 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const { api: tabs3, tabs: tmap3 } = createFakeTabsApi();
    tabs3.create = vi.fn(async () => {
      const t = makeTab(1004);
      tmap3.set(1004, t);
      return t;
    });
    tabs3.group = vi.fn(async () => {
      tmap3.delete(1004);
      return 77;
    });
    const h3 = new M1Handlers({
      policy: policy3,
      debuggerTransport: createFakeCdpPort(),
      tabsApi: tabs3,
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    const closedOpen = await h3.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_open_closed_grp",
      clientSessionId: "cs_3",
      connectionId: "conn_3",
      deadlineMs: 5_000,
      command: { tool: "browser_tab_open", params: { url: "https://example.com/" } },
    });
    expect(
      closedOpen?.kind === "response" &&
        closedOpen.body.status === "error" &&
        closedOpen.body.error.code,
    ).toBe("TAB_NOT_FOUND");
    expect(policy3.getLeaseForTab(1004)).toBeUndefined();

    // 4. Stale session_closed with wrong leaseGeneration MUST NOT cancel active read.
    let resolveActiveRead!: (v: {
      tabId: number;
      documentGeneration: string;
      byteLength: number;
      truncated: boolean;
      content: { origin: string; boundary: string; content: string };
    }) => void;
    const tr4 = {
      captureSnapshot: vi.fn(),
      readText: vi.fn(
        () =>
          new Promise<{
            tabId: number;
            documentGeneration: string;
            byteLength: number;
            truncated: boolean;
            content: { origin: string; boundary: string; content: string };
          }>((resolve) => {
            resolveActiveRead = resolve;
          }),
      ),
      getVisibleRefs: vi.fn(() => []),
      verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
      hasProtectedFrames: vi.fn(() => false),
      getProtectedObservationRevision: vi.fn(() => 0),
      getTabNavRevision: vi.fn(() => 0),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };
    const policy4 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const { api: tabs4, tabs: tmap4 } = createFakeTabsApi();
    tmap4.set(1005, makeTab(1005));
    const lease4 = await policy4.createLease({
      session: "sess_live4",
      ownerConnectionId: "conn_4",
      clientSessionId: "cs_4",
      tabId: 1005,
    });
    const h4 = new M1Handlers({
      policy: policy4,
      debuggerTransport: createFakeCdpPort(),
      tabsApi: tabs4,
      targetResolver: tr4,
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    const activeReadP = h4.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_active_read4",
      clientSessionId: "cs_4",
      connectionId: "conn_4",
      session: "sess_live4",
      deadlineMs: 5_000,
      command: { tool: "browser_read_text", params: { tabId: 1005 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await h4.handleEnvelope({
      v: 1,
      kind: "session_closed",
      clientSessionId: "cs_4",
      session: "sess_live4",
      leaseGeneration: "999",
      reason: "stale",
      tabIds: [1005],
    });
    resolveActiveRead({
      tabId: 1005,
      documentGeneration: lease4.documentGeneration,
      byteLength: 2,
      truncated: false,
      content: { origin: "https://example.com", boundary: "agy-untrusted-0000000000000000", content: "ok" },
    });
    const activeReadRes = await activeReadP;
    expect(activeReadRes?.kind === "response" && activeReadRes.body.status === "ok").toBe(true);

    // 5. Post-commit same-URL onBeforeNavigate resets committed so stale complete cannot finish early.
    const { api: tabs5, tabs: tmap5, onUpdated: onUpd5, updatedListeners: updL5 } = createFakeTabsApi();
    tabs5.onUpdated = onUpd5;
    tmap5.set(1006, makeTab(1006, "https://same.example/"));
    const beforeL5 = new Set<(d: WebNavigationCommittedDetails) => void>();
    const commL5 = new Set<(d: WebNavigationCommittedDetails) => void>();
    const policy5 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    await policy5.createLease({
      session: "sess_5",
      ownerConnectionId: "conn_5",
      clientSessionId: "cs_5",
      tabId: 1006,
    });
    const h5 = new M1Handlers({
      policy: policy5,
      debuggerTransport: createFakeCdpPort(),
      tabsApi: tabs5,
      webNavigationApi: {
        onBeforeNavigate: {
          addListener: (cb) => void beforeL5.add(cb),
          removeListener: (cb) => void beforeL5.delete(cb),
        },
        onCommitted: {
          addListener: (cb) => void commL5.add(cb),
          removeListener: (cb) => void commL5.delete(cb),
        },
      },
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    let nav5Done = false;
    const nav5P = h5
      .handleEnvelope({
        v: 1,
        kind: "request",
        id: "r_same_url_reset",
        clientSessionId: "cs_5",
        connectionId: "conn_5",
        session: "sess_5",
        deadlineMs: 5_000,
        command: { tool: "browser_navigate", params: { tabId: 1006, action: "reload" } },
      })
      .then((res) => {
        nav5Done = true;
        return res;
      });
    await new Promise<void>((r) => setTimeout(r, 5));
    for (const cb of beforeL5) cb({ tabId: 1006, frameId: 0, url: "https://same.example/" });
    for (const cb of commL5) cb({ tabId: 1006, frameId: 0, url: "https://same.example/" });
    // Post-commit same-URL onBeforeNavigate resets committed -> stale complete MUST NOT resolve yet.
    for (const cb of beforeL5) cb({ tabId: 1006, frameId: 0, url: "https://same.example/" });
    for (const cb of updL5) cb(1006, { status: "complete" }, tmap5.get(1006)!);
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(nav5Done).toBe(false);
    // Once the second navigation commits and completes, it resolves cleanly.
    for (const cb of commL5) cb({ tabId: 1006, frameId: 0, url: "https://same.example/" });
    for (const cb of updL5) cb(1006, { status: "complete" }, tmap5.get(1006)!);
    const nav5Res = await nav5P;
    expect(nav5Res?.kind === "response" && nav5Res.body.status === "ok").toBe(true);

    // 6. Coordinate read after handleTopFrameCommitted while unrelated tab storage tx is blocked immediately returns STALE_ELEMENT_REF.
    let releaseBlockedStorage!: () => void;
    let blockNextWrite = false;
    const storageMap = new Map<string, unknown>();
    const policy6 = new MinPolicy({
      ownExtensionId: OWN_EXT_ID,
      storage: {
        async get() {
          return Object.fromEntries(storageMap.entries());
        },
        async set(items) {
          if (blockNextWrite) {
            blockNextWrite = false;
            await new Promise<void>((r) => {
              releaseBlockedStorage = r;
            });
          }
          for (const [k, v] of Object.entries(items)) {
            storageMap.set(k, JSON.parse(JSON.stringify(v)));
          }
        },
      },
    });
    const { api: tabs6, tabs: tmap6 } = createFakeTabsApi();
    tmap6.set(1007, makeTab(1007));
    tmap6.set(1008, makeTab(1008));
    await policy6.createLease({
      session: "sess_6a",
      ownerConnectionId: "conn_6",
      clientSessionId: "cs_6",
      tabId: 1007,
    });
    await policy6.createLease({
      session: "sess_6b",
      ownerConnectionId: "conn_6",
      clientSessionId: "cs_6",
      tabId: 1008,
    });
    const cdp6 = createFakeCdpPort();
    cdp6.attached.set(1007, "1");
    cdp6.sendCommand = vi.fn(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame_root_1007", url: "https://example.com/" },
          },
        } as never;
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 1, nodeId: 1, frameId: "frame_root_1007" } as never;
      }
      return {} as never;
    });
    const realResolver6 = new TargetResolver({
      policy: policy6,
      debuggerTransport: cdp6,
      externalTopFrameNavigation: true,
    });
    const h6 = new M1Handlers({
      policy: policy6,
      debuggerTransport: cdp6,
      tabsApi: tabs6,
      targetResolver: realResolver6,
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
    });
    blockNextWrite = true;
    const blockedOtherTab = policy6.updateAttachmentGeneration(1008, "5");
    await new Promise<void>((r) => setTimeout(r, 0));
    const commitP = h6.handleTopFrameCommitted(1007, "https://example.com/new", "webnav");
    // While tab 1008's storage tx is blocked, tab 1007's docGen is ALREADY bumped to "2".
    expect(policy6.getDocumentGeneration(1007)).toBe("2");
    const staleCoordRead = await h6.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_stale_coord_blocked",
      clientSessionId: "cs_6",
      connectionId: "conn_6",
      session: "sess_6a",
      deadlineMs: 5_000,
      command: {
        tool: "browser_read_text",
        params: {
          tabId: 1007,
          target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
        },
      },
    });
    expect(staleCoordRead?.kind).toBe("response");
    if (staleCoordRead?.kind === "response" && staleCoordRead.body.status === "error") {
      expect(staleCoordRead.body.error.code).toBe("STALE_ELEMENT_REF");
    } else {
      expect.unreachable("expected STALE_ELEMENT_REF error");
    }
    releaseBlockedStorage();
    await Promise.all([blockedOtherTab, commitP]);
    realResolver6.dispose();
  });

  it("M3: routes all 8 M3 tools, enforces progress-aware error precedence, requester-aware status, and non-mutating TIMEOUT retryability", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    tabs.set(701, {
      id: 701,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "M3",
    });
    await policy.createLease({
      session: "sess_owner",
      ownerConnectionId: "conn_owner",
      clientSessionId: "cs_owner",
      tabId: 701,
    });

    const sampleDelta = {
      documentGeneration: "1",
      runtimeState: {
        attachment: "attached" as const,
        execution: "idle" as const,
        humanAuthority: "active" as const,
        activeDialogGeneration: null,
      },
      summary: "ok",
      title: "M3",
      titleTruncated: false,
      url: "https://example.com/",
      urlTruncated: false,
    };

    const actionExecutor = {
      click: vi.fn(async () => {
        const err = new Error("aborted with progress") as Error & {
          name: string;
          protocolError: {
            code: "CDP_COMMAND_FAILED";
            message: string;
            outcome: "unknown";
            retryable: false;
            details: { stepsCompleted: number };
          };
        };
        err.name = "AbortError";
        err.protocolError = {
          code: "CDP_COMMAND_FAILED",
          message: "progress preserved",
          outcome: "unknown",
          retryable: false,
          details: { stepsCompleted: 2 },
        };
        throw err;
      }),
      type: vi.fn(async () => ({ tabId: 701, charsTyped: 2, delta: sampleDelta })),
      pressKey: vi.fn(async () => ({ tabId: 701, delta: sampleDelta })),
      fillForm: vi.fn(async () => ({ tabId: 701, filledCount: 1, delta: sampleDelta })),
      pointer: vi.fn(async () => ({
        tabId: 701,
        startPoint: { x: 0, y: 0 },
        endPoint: null,
        delta: sampleDelta,
      })),
      scroll: vi.fn(async () => ({
        tabId: 701,
        scrollX: 0,
        scrollY: 100,
        delta: sampleDelta,
      })),
    };

    const waitHandlers = {
      wait: vi.fn(async () => ({
        tabId: 701,
        satisfied: true,
        elapsedMs: 5,
        matchedValue: null,
        delta: sampleDelta,
      })),
    };

    const ownerDialogInfo = {
      dialogGeneration: "3",
      dialogType: "alert" as const,
      hasBrowserHandler: false,
      message: {
        origin: "https://example.com",
        boundary: "agy-untrusted-0000000000000000",
        content: "secret prompt",
      },
      url: "https://example.com/",
    };

    const dialogCoordinator = {
      getActiveDialog: () => undefined,
      getDialogInfoForRequester: (_tabId: number, req: { clientSessionId?: string }) =>
        req.clientSessionId === "cs_owner" ? ownerDialogInfo : null,
      listActiveDialogsForRequester: (req: { clientSessionId?: string }) =>
        req.clientSessionId === "cs_owner" ? [ownerDialogInfo] : [],
      hasActiveDialog: () => false,
      handleDialog: vi.fn(async () => ({
        tabId: 701,
        dialogGeneration: "3",
        handled: true as const,
        accepted: true,
        followUpDialog: null,
      })),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: () => () => {},
      onPhysicalAttach: vi.fn(),
      onPhysicalDetach: vi.fn(),
      adoptPersistedDialog: vi.fn(async () => undefined),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      actionExecutor,
      waitHandlers,
      dialogCoordinator,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    // 1. Progress-aware protocolError takes precedence over AbortError!
    const clickRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_click",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_click",
        params: {
          tabId: 701,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
        },
      },
    });
    expect(clickRes?.kind === "response" && clickRes.body.status === "error").toBe(true);
    if (clickRes?.kind === "response" && clickRes.body.status === "error") {
      expect(clickRes.body.error.code).toBe("CDP_COMMAND_FAILED");
      expect(clickRes.body.error.outcome).toBe("unknown");
      expect(clickRes.body.error.retryable).toBe(false);
      expect(clickRes.body.error.details).toEqual({ stepsCompleted: 2 });
    }

    // 2. Remaining M3 tools dispatch cleanly.
    const rType = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_type",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: { tool: "browser_type", params: { tabId: 701, text: "hi" } },
    });
    expect(rType?.kind === "response" && rType.body.status === "ok").toBe(true);

    const rPress = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_press",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: { tool: "browser_press_key", params: { tabId: 701, key: "Enter" } },
    });
    expect(rPress?.kind === "response" && rPress.body.status === "ok").toBe(true);

    const rForm = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_form",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_fill_form",
        params: {
          tabId: 701,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
              kind: "text",
              value: "x",
            },
          ],
        },
      },
    });
    expect(rForm?.kind === "response" && rForm.body.status === "ok").toBe(true);

    const rPtr = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ptr",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_pointer",
        params: {
          tabId: 701,
          action: "hover",
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
        },
      },
    });
    expect(rPtr?.kind === "response" && rPtr.body.status === "ok").toBe(true);

    const rScroll = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_scroll",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: { tool: "browser_scroll", params: { tabId: 701, deltaX: 0, deltaY: 100 } },
    });
    expect(rScroll?.kind === "response" && rScroll.body.status === "ok").toBe(true);

    const rDialog = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_dialog",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 701, dialogGeneration: "3", action: "accept" },
      },
    });
    expect(rDialog?.kind === "response" && rDialog.body.status === "ok").toBe(true);
    if (
      rDialog?.kind === "response" &&
      rDialog.body.status === "ok" &&
      rDialog.body.result.tool === "browser_dialog"
    ) {
      // Fallback picks up follow-up dialog already active in DialogCoordinator even when result.followUpDialog was null.
      expect(rDialog.body.result.data.delta.dialog?.dialogGeneration).toBe("3");
      expect(rDialog.body.result.data.delta.summary).toContain("follow-up dialog opened");
    } else {
      expect.unreachable("expected browser_dialog ok");
    }

    const rWait = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_wait",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: { tabId: 701, condition: { kind: "load_state", state: "load" } },
      },
    });
    expect(rWait?.kind === "response" && rWait.body.status === "ok").toBe(true);

    // 3. Requester-aware browser_status hides dialog payload from foreign requester.
    const statusOwner = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_st_owner",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 5_000,
      command: { tool: "browser_status", params: {} },
    });
    const statusForeign = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_st_foreign",
      clientSessionId: "cs_other",
      connectionId: "conn_other",
      deadlineMs: 5_000,
      command: { tool: "browser_status", params: {} },
    });
    if (
      statusOwner?.kind === "response" &&
      statusOwner.body.status === "ok" &&
      statusOwner.body.result.tool === "browser_status"
    ) {
      expect(statusOwner.body.result.data.activeDialogs).toHaveLength(1);
    } else {
      expect.unreachable("expected owner status ok");
    }
    if (
      statusForeign?.kind === "response" &&
      statusForeign.body.status === "ok" &&
      statusForeign.body.result.tool === "browser_status"
    ) {
      expect(statusForeign.body.result.data.activeDialogs).toHaveLength(0);
    } else {
      expect.unreachable("expected foreign status ok");
    }
    expect(cdp.attach).not.toHaveBeenCalled();

    // 4. TIMEOUT is retryable: false for mutating tools, retryable: true for browser_wait.
    actionExecutor.type.mockImplementationOnce(
      ((
        _env: unknown,
        _params: unknown,
        _lease: unknown,
        _deadline: unknown,
        sig: AbortSignal,
      ) =>
        new Promise((_resolve, reject) => {
          sig.addEventListener("abort", () => reject(sig.reason), { once: true });
        })) as never,
    );
    const typeTimeout = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_type_to",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 25,
      command: { tool: "browser_type", params: { tabId: 701, text: "slow" } },
    });
    expect(
      typeTimeout?.kind === "response" &&
        typeTimeout.body.status === "error" &&
        typeTimeout.body.error.code === "TIMEOUT" &&
        typeTimeout.body.error.retryable === false,
    ).toBe(true);

    waitHandlers.wait.mockImplementationOnce(
      ((
        _env: unknown,
        _params: unknown,
        _lease: unknown,
        _deadline: unknown,
        sig: AbortSignal,
      ) =>
        new Promise((_resolve, reject) => {
          sig.addEventListener("abort", () => reject(sig.reason), { once: true });
        })) as never,
    );
    const waitTimeout = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_wait_to",
      clientSessionId: "cs_owner",
      connectionId: "conn_owner",
      session: "sess_owner",
      deadlineMs: 25,
      command: {
        tool: "browser_wait",
        params: { tabId: 701, condition: { kind: "load_state", state: "load" } },
      },
    });
    expect(
      waitTimeout?.kind === "response" &&
        waitTimeout.body.status === "error" &&
        waitTimeout.body.error.code === "TIMEOUT" &&
        waitTimeout.body.error.retryable === true,
    ).toBe(true);
  });
});

describe("OPT-5 browser_tab_open includeSnapshot", () => {
  function makeOpt5Fixture(
    initialTabOverrides: Partial<chrome.tabs.Tab> = {},
    opts: {
      withWebNav?: boolean;
      withScheduler?: boolean;
      now?: () => number;
    } = {},
  ) {
    const { policy, cdp, tabsApi, tabGroupsApi, tabs, updatedListeners } = makeFixture({
      withOnUpdated: true,
    });
    const removedListeners = new Set<(tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void>();
    tabsApi.onRemoved = {
      addListener: (cb) => removedListeners.add(cb),
      removeListener: (cb) => removedListeners.delete(cb),
    };
    const beforeNavListeners = new Set<(details: { tabId: number; frameId: number; url?: string }) => void>();
    const committedListeners = new Set<(details: { tabId: number; frameId: number; url?: string }) => void>();
    const errorListeners = new Set<(details: { tabId: number; frameId: number; error: string; url?: string }) => void>();
    const webNavigationApi = opts.withWebNav
      ? {
          onBeforeNavigate: {
            addListener: (cb: (details: { tabId: number; frameId: number; url?: string }) => void) =>
              beforeNavListeners.add(cb),
            removeListener: (cb: (details: { tabId: number; frameId: number; url?: string }) => void) =>
              beforeNavListeners.delete(cb),
          },
          onCommitted: {
            addListener: (cb: (details: { tabId: number; frameId: number; url?: string }) => void) =>
              committedListeners.add(cb),
            removeListener: (cb: (details: { tabId: number; frameId: number; url?: string }) => void) =>
              committedListeners.delete(cb),
          },
          onErrorOccurred: {
            addListener: (cb: (details: { tabId: number; frameId: number; error: string; url?: string }) => void) =>
              errorListeners.add(cb),
            removeListener: (cb: (details: { tabId: number; frameId: number; error: string; url?: string }) => void) =>
              errorListeners.delete(cb),
          },
        }
      : undefined;

    let paused = false;
    let handoffBlocked = false;
    let authorityRev = 1;
    const humanHandoff = {
      isAdmissionBlocked: vi.fn(() => handoffBlocked),
      isOperationAllowedDuringHandoff: vi.fn(() => !handoffBlocked),
      getTabState: vi.fn(() => (handoffBlocked ? "waiting_for_human" : "none")),
      getTabAuthorityRevision: vi.fn(() => authorityRev),
      requestHuman: vi.fn(),
    };

    const origCreate = tabsApi.create as unknown as (props: chrome.tabs.CreateProperties) => Promise<chrome.tabs.Tab>;
    tabsApi.create = vi.fn(async (props) => {
      const created = await origCreate(props);
      const patched = { ...created, ...initialTabOverrides };
      tabs.set(patched.id!, patched);
      return { ...patched };
    });

    const attachmentCoordinator = {
      getReadiness: vi.fn(() => "fully_prepared" as const),
      getPhysicalAttachId: vi.fn(() => "phys-opt5"),
      getAttachmentGeneration: vi.fn(() => "7"),
      attachOnly: vi.fn(async () => ({ physicalAttachId: "phys-opt5", attachmentGeneration: "7" })),
      ensureDialogObservable: vi.fn(async () => ({ physicalAttachId: "phys-opt5", attachmentGeneration: "7" })),
      ensureFullyPrepared: vi.fn(async (tabId: number) => {
        cdp.attached.set(tabId, "7");
        await policy.updateAttachmentGeneration(tabId, "7");
        return { physicalAttachId: "phys-opt5", attachmentGeneration: "7" };
      }),
      reserveLogicalGeneration: vi.fn(async () => undefined),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => {}),
      registerUser: vi.fn((tabId: number, kind: string) => ({
        id: `tok-${kind}`,
        tabId,
        kind: kind as "read",
        physicalAttachId: "phys-opt5",
        release: vi.fn(),
      })),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };
    const dialogCoordinator = {
      hasActiveDialog: vi.fn(() => false),
      getActiveDialog: vi.fn(() => undefined),
      getDialogInfoForRequester: vi.fn(() => null),
      listActiveDialogsForRequester: vi.fn(() => []),
      subscribeDialogOpening: vi.fn(() => () => {}),
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(),
      onPhysicalAttach: vi.fn(),
      onPhysicalDetach: vi.fn(),
      adoptPersistedDialog: vi.fn(async () => undefined),
    };
    const targetResolver = {
      captureSnapshot: vi.fn(
        async (
          tabId: number,
          docGen: string,
          _opts?: { maxSerializedContentBytes?: number },
        ) => {
          const live = tabs.get(tabId);
          const snapUrl = live?.url || "https://example.com/";
          const snapTitle = live?.title ?? "Example";
          return {
            snapshot: {
              tabId,
              attachmentGeneration: "7",
              documentGeneration: docGen,
              url: snapUrl,
              urlTruncated: false,
              title: snapTitle,
              titleTruncated: false,
              nodeCount: 1,
              truncated: false,
              content: { origin: "https://example.com", boundary: "b", content: '[@e1] button "Go"' },
              refs: [],
            },
            visibleRefs: [],
            publish: () => true,
          };
        },
      ),
      getTabNavRevision: vi.fn(() => 1),
      hasFrameTree: vi.fn(() => true),
      onTabDetached: vi.fn(),
      onDocumentNavigated: vi.fn(),
    };

    const tabScheduler = opts.withScheduler
      ? {
          runNormalLane: vi.fn(
            async (
              tabId: number,
              _lease: unknown,
              _deadlineAt: number,
              signal: AbortSignal,
              fn: (ctx: unknown) => Promise<unknown>,
            ) =>
              fn({
                tabId,
                scopedCdp: cdp,
                signal,
                getAttachmentGeneration: () => cdp.getAttachmentGeneration(tabId) ?? "7",
                assertActive: () => {},
                isTerminated: () => false,
              }),
          ),
          getRuntimeStateSnapshot: vi.fn((tabId: number) => ({
            execution: "idle" as "idle" | "executing",
            state: {
              attachment: cdp.isAttached(tabId) ? ("attached" as const) : ("detached" as const),
              execution: "idle" as "idle" | "executing",
              humanAuthority: paused ? ("paused" as const) : ("active" as const),
              activeDialogGeneration: null,
            },
          })),
        }
      : undefined;

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      targetResolver: targetResolver as never,
      attachmentCoordinator: attachmentCoordinator as never,
      dialogCoordinator: dialogCoordinator as never,
      tabScheduler: tabScheduler as never,
      humanHandoff: humanHandoff as never,
      tabsApi,
      tabGroupsApi,
      webNavigationApi: webNavigationApi as never,
      isPaused: () => paused,
      now: opts.now,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
        extensionVersion: "0.1.8",
      }),
      getHostGeneration: () => "3",
      isConnected: () => true,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const expectAllListenersCleaned = () => {
      expect(updatedListeners.size).toBe(0);
      expect(removedListeners.size).toBe(0);
      expect(beforeNavListeners.size).toBe(0);
      expect(committedListeners.size).toBe(0);
      expect(errorListeners.size).toBe(0);
    };

    return {
      policy,
      cdp,
      tabsApi,
      tabs,
      updatedListeners,
      removedListeners,
      beforeNavListeners,
      committedListeners,
      errorListeners,
      attachmentCoordinator,
      targetResolver,
      tabScheduler,
      humanHandoff,
      handlers,
      setPaused: (v: boolean) => {
        paused = v;
      },
      setHandoffBlocked: (v: boolean) => {
        handoffBlocked = v;
        authorityRev += 1;
      },
      expectAllListenersCleaned,
    };
  }

  function expectTabOpenOk(res: Awaited<ReturnType<M1Handlers["handleEnvelope"]>>) {
    expect(res?.kind).toBe("response");
    if (res?.kind !== "response") throw new Error("expected response");
    expect(res.body.status).toBe("ok");
    if (res.body.status !== "ok") throw new Error("expected ok body");
    expect(res.body.result.tool).toBe("browser_tab_open");
    if (res.body.result.tool !== "browser_tab_open") throw new Error("expected browser_tab_open");
    return res.body.result.data;
  }

  it("rejects claim: false && includeSnapshot: true with INVALID_PARAMS before creating any tab", async () => {
    const { handlers, tabsApi } = makeOpt5Fixture();
    const res = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_bad",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", claim: false, includeSnapshot: true },
      },
    });
    expect(
      res?.kind === "response" &&
        res.body.status === "error" &&
        res.body.error.code === "INVALID_PARAMS" &&
        res.body.error.outcome === "not_started",
    ).toBe(true);
    expect(tabsApi.create).not.toHaveBeenCalled();
  });

  it("captures already-complete and still-loading tabs, refreshes tab summary, and preserves resumeCredential on wire", async () => {
    // Already complete
    const completeFix = makeOpt5Fixture({ status: "complete", url: "https://example.com/", title: "Example" });
    const r1 = await completeFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_complete",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    const d1 = expectTabOpenOk(r1);
    const stored1 = completeFix.policy.getLeaseForTab(100)!;
    expect(d1.lease?.attachmentGeneration).toBe("7");
    expect(d1.lease?.resumeCredential).toBe(stored1.resumeCredential);
    expect(d1.tab.runtimeState.attachment).toBe("attached");
    expect(d1.tab.url).toBe("https://example.com/");
    expect(d1.tab.title).toBe("Example");
    expect(d1.snapshot?.refs).toEqual([]);
    expect(d1.snapshotSettled).toBe(false);
    expect(d1.snapshotSkippedReason).toBeUndefined();
    completeFix.expectAllListenersCleaned();

    // Committed but still loading -> waits for onUpdated status: "complete"
    const loadFix = makeOpt5Fixture({ status: "loading", url: "https://example.com/", title: "" });
    const pending = loadFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_loading",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const tab = loadFix.tabs.get(100)!;
    const loaded = { ...tab, status: "complete" as const, title: "Loaded" };
    loadFix.tabs.set(100, loaded);
    for (const cb of loadFix.updatedListeners) {
      cb(100, { status: "complete" }, loaded);
    }
    const d2 = expectTabOpenOk(await pending);
    const stored2 = loadFix.policy.getLeaseForTab(100)!;
    expect(d2.lease?.attachmentGeneration).toBe("7");
    expect(d2.lease?.resumeCredential).toBe(stored2.resumeCredential);
    expect(d2.snapshot?.url).toBe("https://example.com/");
    expect(d2.snapshot?.title).toBe("Loaded");
    expect(d2.tab.runtimeState.attachment).toBe("attached");
    expect(d2.tab.url).toBe("https://example.com/");
    expect(d2.tab.title).toBe("Loaded");
    loadFix.expectAllListenersCleaned();
  });

  it("does not treat status undefined/unloaded with pendingUrl as loaded and handles about:blank", async () => {
    const undefFix = makeOpt5Fixture({
      status: undefined,
      url: "",
      pendingUrl: "https://example.com/",
      title: "",
    });
    const pending = undefFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_undef",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(undefFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();

    // Still unloaded with pendingUrl -> still must not attach
    const unloaded = { ...undefFix.tabs.get(100)!, status: "unloaded" as const, url: "", pendingUrl: "https://example.com/" };
    undefFix.tabs.set(100, unloaded);
    for (const cb of undefFix.updatedListeners) {
      cb(100, { status: "unloaded" }, unloaded);
    }
    await new Promise((r) => setTimeout(r, 15));
    expect(undefFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();

    // Now complete with committed url and no pendingUrl
    const complete = { ...unloaded, status: "complete" as const, url: "https://example.com/", pendingUrl: undefined, title: "Ready" };
    undefFix.tabs.set(100, complete);
    for (const cb of undefFix.updatedListeners) {
      cb(100, { status: "complete" }, complete);
    }
    const d = expectTabOpenOk(await pending);
    expect(d.snapshot?.title).toBe("Ready");
    expect(d.tab.title).toBe("Ready");
    undefFix.expectAllListenersCleaned();

    // about:blank target with status: "complete" and url: "about:blank" succeeds immediately
    const blankFix = makeOpt5Fixture({ status: "complete", url: "about:blank", title: "" });
    const dBlank = expectTabOpenOk(
      await blankFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_blank",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "about:blank", includeSnapshot: true },
        },
      }),
    );
    expect(dBlank.snapshot?.url).toBe("about:blank");
    expect(dBlank.tab.runtimeState.attachment).toBe("attached");
    blankFix.expectAllListenersCleaned();
  });

  it("sanitizes blocked_origin metadata, preserves original owner credential on displaced lease, and maps errors safely", async () => {
    // Blocked tab returned directly from tabs.create
    const blockedFix = makeOpt5Fixture({ status: "complete", url: "chrome://settings/", title: "Settings" });
    const dBlocked = expectTabOpenOk(
      await blockedFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_blocked",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(blockedFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
    expect(dBlocked.snapshotSkippedReason).toBe("blocked_origin");
    expect(dBlocked.tab.url).toBe("about:blank");
    expect(dBlocked.tab.title).toBe("");
    expect(JSON.stringify(dBlocked.tab)).not.toContain("chrome://settings");
    expect(JSON.stringify(dBlocked.tab)).not.toContain("Settings");
    expect(dBlocked.lease?.resumeCredential).toBe(blockedFix.policy.getLeaseForTab(100)!.resumeCredential);
    blockedFix.expectAllListenersCleaned();

    // Allowed initial tab that redirects to blocked origin during load
    const redirBlockedFix = makeOpt5Fixture({ status: "loading", url: "https://example.com/", title: "Example" });
    const pendingRedir = redirBlockedFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_blocked_redir",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    const blockedTab = { ...redirBlockedFix.tabs.get(100)!, status: "complete" as const, url: "chrome://settings/", title: "Settings" };
    redirBlockedFix.tabs.set(100, blockedTab);
    for (const cb of redirBlockedFix.updatedListeners) {
      cb(100, { status: "complete" }, blockedTab);
    }
    const dRedirBlocked = expectTabOpenOk(await pendingRedir);
    expect(redirBlockedFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
    expect(dRedirBlocked.snapshotSkippedReason).toBe("blocked_origin");
    expect(dRedirBlocked.tab.url).toBe("about:blank");
    expect(dRedirBlocked.tab.title).toBe("");
    redirBlockedFix.expectAllListenersCleaned();

    // Displaced lease during preparation: must preserve ORIGINAL owner's credential, never displaced owner's
    const dispFix = makeOpt5Fixture({ status: "complete", url: "https://example.com/", title: "Example" });
    let originalCred: string | undefined;
    let otherCred: string | undefined;
    dispFix.attachmentCoordinator.ensureFullyPrepared.mockImplementationOnce(async (tabId: number) => {
      originalCred = dispFix.policy.getLeaseForTab(tabId)?.resumeCredential;
      const displaced = await dispFix.policy.swapLeaseForTakeover({
        tabId,
        session: "sess_other",
        ownerConnectionId: "conn_other",
        clientSessionId: "cs_other",
      });
      otherCred = displaced.lease.resumeCredential;
      return { physicalAttachId: "phys-opt5", attachmentGeneration: "7" };
    });
    const dDisp = expectTabOpenOk(
      await dispFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_disp",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(dDisp.snapshotSkippedReason).toBe("authority_changed");
    expect(originalCred).toBeTruthy();
    expect(otherCred).toBeTruthy();
    expect(otherCred).not.toBe(originalCred);
    expect(dDisp.lease?.resumeCredential).toBe(originalCred);
    expect(dDisp.lease?.sessionHandle).not.toBe("sess_other");
    dispFix.expectAllListenersCleaned();

    // ensureFullyPrepared throws -> still returns { tab, lease, snapshotSkippedReason: "capture_failed" }
    const errFix = makeOpt5Fixture({ status: "complete", url: "https://example.com/", title: "Example" });
    errFix.attachmentCoordinator.ensureFullyPrepared.mockRejectedValueOnce(new Error("attach exploded"));
    const dErr = expectTabOpenOk(
      await errFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_err",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(dErr.tab.tabId).toBe(100);
    expect(dErr.lease?.leaseGeneration).toBeDefined();
    expect(dErr.lease?.resumeCredential).toBe(errFix.policy.getLeaseForTab(100)!.resumeCredential);
    expect(dErr.snapshotSkippedReason).toBe("capture_failed");
    errFix.expectAllListenersCleaned();

    // PolicyError("TIMEOUT") from ensureFullyPrepared maps to deadline_insufficient (never TIMEOUT error)
    const toErrFix = makeOpt5Fixture({ status: "complete", url: "https://example.com/", title: "Example" });
    toErrFix.attachmentCoordinator.ensureFullyPrepared.mockRejectedValueOnce(
      new PolicyError(makeProtocolError("TIMEOUT", "attach timed out", "not_started", true)),
    );
    const dToErr = expectTabOpenOk(
      await toErrFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_to_err",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 5_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(dToErr.snapshotSkippedReason).toBe("deadline_insufficient");
    expect(dToErr.lease?.resumeCredential).toBe(toErrFix.policy.getLeaseForTab(100)!.resumeCredential);
    toErrFix.expectAllListenersCleaned();
  });

  it("caps enrichment wait with reply headroom when a page never completes and cleans up listeners", async () => {
    vi.useFakeTimers();
    try {
      const fix = makeOpt5Fixture(
        { status: "loading", url: "", pendingUrl: "https://example.com/", title: "" },
        { withWebNav: true, now: () => Date.now() },
      );
      const pending = fix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_never_loads",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 30_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      });
      // Advance just past TAB_OPEN_INITIAL_LOAD_MAX_MS (2_000 ms), far before 30_000 ms deadline.
      await vi.advanceTimersByTimeAsync(2_050);
      const d = expectTabOpenOk(await pending);
      expect(d.snapshotSkippedReason).toBe("deadline_insufficient");
      expect(d.lease?.resumeCredential).toBe(fix.policy.getLeaseForTab(100)!.resumeCredential);
      expect(fix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
      fix.expectAllListenersCleaned();

      // Tight outer deadline (1_000 ms - 500 ms reserve < 750 ms min) skips immediately without attaching
      const tightFix = makeOpt5Fixture({ status: "complete", url: "https://example.com/", title: "Example" });
      const dTight = expectTabOpenOk(
        await tightFix.handlers.handleEnvelope({
          v: 1,
          kind: "request",
          id: "opt5_tight",
          clientSessionId: "cs_1",
          connectionId: "conn_1",
          deadlineMs: 1_000,
          command: {
            tool: "browser_tab_open",
            params: { url: "https://example.com/", includeSnapshot: true },
          },
        }),
      );
      expect(dTight.snapshotSkippedReason).toBe("deadline_insufficient");
      expect(tightFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
      tightFix.expectAllListenersCleaned();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles pre-commit ERR_ABORTED (download/204), webNavigation errors, tab close, and pause/handoff mid-wait", async () => {
    // Download/204 pre-commit net::ERR_ABORTED with no replacement pendingUrl finishes early
    const dlFix = makeOpt5Fixture(
      { status: "loading", url: "", pendingUrl: "https://example.com/file.zip", title: "" },
      { withWebNav: true },
    );
    const pDl = dlFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_dl",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/file.zip", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    dlFix.tabs.set(100, { ...dlFix.tabs.get(100)!, status: "complete", url: "about:blank", pendingUrl: undefined });
    for (const cb of dlFix.errorListeners) {
      cb({ tabId: 100, frameId: 0, error: "net::ERR_ABORTED" });
    }
    const dDl = expectTabOpenOk(await pDl);
    expect(dDl.snapshotSkippedReason).toBe("capture_failed");
    dlFix.expectAllListenersCleaned();

    // Non-ERR_ABORTED webNavigation.onErrorOccurred finishes early
    const navErrFix = makeOpt5Fixture(
      { status: "loading", url: "", pendingUrl: "https://example.com/", title: "" },
      { withWebNav: true },
    );
    const pNavErr = navErrFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_nav_err",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    for (const cb of navErrFix.errorListeners) {
      cb({ tabId: 100, frameId: 0, error: "net::ERR_CONNECTION_REFUSED" });
    }
    const dNavErr = expectTabOpenOk(await pNavErr);
    expect(dNavErr.snapshotSkippedReason).toBe("capture_failed");
    navErrFix.expectAllListenersCleaned();

    // Tab closed mid-wait (tabs.onRemoved)
    const rmFix = makeOpt5Fixture(
      { status: "loading", url: "", pendingUrl: "https://example.com/", title: "" },
      { withWebNav: true },
    );
    const pRm = rmFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_rm",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    for (const cb of rmFix.removedListeners) {
      cb(100, { windowId: 1, isWindowClosing: false });
    }
    const dRm = expectTabOpenOk(await pRm);
    expect(dRm.snapshotSkippedReason).toBe("capture_failed");
    rmFix.expectAllListenersCleaned();

    // Pause/handoff mid-wait
    const handoffFix = makeOpt5Fixture(
      { status: "loading", url: "", pendingUrl: "https://example.com/", title: "" },
      { withWebNav: true },
    );
    const pHandoff = handoffFix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "opt5_handoff",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_tab_open",
        params: { url: "https://example.com/", includeSnapshot: true },
      },
    });
    await new Promise((r) => setTimeout(r, 15));
    handoffFix.setHandoffBlocked(true);
    const dHandoff = expectTabOpenOk(await pHandoff);
    expect(dHandoff.snapshotSkippedReason).toBe("authority_changed");
    handoffFix.expectAllListenersCleaned();
  });

  it("uses tabScheduler.runNormalLane with capped enrichDeadlineAt and rechecks readiness after lane acquisition", async () => {
    const clock = 1_000;
    const schedFix = makeOpt5Fixture(
      { status: "complete", url: "https://example.com/", title: "Scheduled" },
      { withScheduler: true, now: () => clock },
    );
    const dSched = expectTabOpenOk(
      await schedFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_sched",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(schedFix.tabScheduler?.runNormalLane).toHaveBeenCalledTimes(1);
    const passedDeadline = schedFix.tabScheduler!.runNormalLane.mock.calls[0]![2] as number;
    expect(passedDeadline).toBeLessThanOrEqual(clock + 4_000);
    expect(passedDeadline).toBeLessThan(clock + 10_000);
    expect(dSched.snapshot?.title).toBe("Scheduled");
    expect(dSched.tab.runtimeState.attachment).toBe("attached");
    expect(dSched.lease?.resumeCredential).toBe(schedFix.policy.getLeaseForTab(100)!.resumeCredential);
    schedFix.expectAllListenersCleaned();

    // Tab begins navigating again while waiting for lane -> navigation_pending without attaching
    const driftFix = makeOpt5Fixture(
      { status: "complete", url: "https://example.com/", title: "Initial" },
      { withScheduler: true, now: () => clock },
    );
    driftFix.tabScheduler!.runNormalLane.mockImplementationOnce(
      async (tabId, _lease, _dl, signal, fn) => {
        driftFix.tabs.set(tabId, {
          ...driftFix.tabs.get(tabId)!,
          status: "loading",
          pendingUrl: "https://example.com/next",
        });
        return fn({
          tabId,
          scopedCdp: driftFix.cdp,
          signal,
          getAttachmentGeneration: () => "7",
          assertActive: () => {},
          isTerminated: () => false,
        });
      },
    );
    const dDrift = expectTabOpenOk(
      await driftFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_sched_drift",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(driftFix.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
    expect(dDrift.snapshotSkippedReason).toBe("navigation_pending");
    driftFix.expectAllListenersCleaned();
  });

  it("accounts for refreshed snapshot emoji title growth in MCP byte budget and refreshes runtimeState after lane completion", async () => {
    const clock = 2_000;
    const growEmojiTitle = "😀".repeat(600);
    const overflowEmojiTitle = "😀".repeat(1_500);
    const measureMcpBytes = (data: unknown): number => {
      const inner = JSON.stringify({
        v: 1,
        kind: "response",
        id: "00000000-0000-4000-8000-000000000000",
        body: { status: "ok", result: { tool: "browser_tab_open", data } },
      });
      return new TextEncoder().encode(
        JSON.stringify({ content: [{ type: "text", text: inner }], isError: false }),
      ).length;
    };

    // Case 1: Moderate emoji title (600 chars = 2,400 B each in tab + snapshot) grows between initial
    // sampling (title: "") and snapshot serialization. First capture overflows because content ignores
    // tab.title growth; recapture shrinks content to fit -> final MCP-wrapped response <= 10,240 B.
    const growFix = makeOpt5Fixture(
      { status: "complete", url: "https://example.com/", title: "" },
      { withScheduler: true, now: () => clock },
    );
    let executing = false;
    let sawExecuting = false;
    growFix.tabScheduler!.runNormalLane.mockImplementationOnce(
      async (tabId, _lease, _dl, signal, fn) => {
        executing = true;
        try {
          return await fn({
            tabId,
            scopedCdp: growFix.cdp,
            signal,
            getAttachmentGeneration: () => growFix.cdp.getAttachmentGeneration(tabId) ?? "7",
            assertActive: () => {},
            isTerminated: () => false,
          });
        } finally {
          executing = false;
        }
      },
    );
    growFix.tabScheduler!.getRuntimeStateSnapshot.mockImplementation((tabId: number) => {
      if (executing) sawExecuting = true;
      return {
        execution: executing ? ("executing" as const) : ("idle" as const),
        state: {
          attachment: growFix.cdp.isAttached(tabId) ? ("attached" as const) : ("detached" as const),
          execution: executing ? ("executing" as const) : ("idle" as const),
          humanAuthority: "active" as const,
          activeDialogGeneration: null,
        },
      };
    });
    growFix.targetResolver.captureSnapshot.mockImplementation(
      async (
        tabId: number,
        docGen: string,
        opts?: { maxSerializedContentBytes?: number },
      ) => {
        const cap = opts?.maxSerializedContentBytes ?? 1_000;
        const contentStr = "a".repeat(Math.max(100, cap));
        return {
          snapshot: {
            tabId,
            attachmentGeneration: "7",
            documentGeneration: docGen,
            url: "https://example.com/",
            urlTruncated: false,
            title: growEmojiTitle,
            titleTruncated: false,
            nodeCount: 1,
            truncated: true,
            content: { origin: "https://example.com", boundary: "b", content: contentStr },
            refs: [],
          },
          visibleRefs: [],
          publish: () => true,
        };
      },
    );

    const dGrow = expectTabOpenOk(
      await growFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_emoji_grow",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(sawExecuting).toBe(true);
    expect(dGrow.tab.runtimeState.execution).toBe("idle");
    expect(dGrow.snapshot).toBeDefined();
    expect(dGrow.tab.title).toBe(dGrow.snapshot!.title);
    const { resumeCredential: _rc, ...leaseWithoutCred } = dGrow.lease!;
    const wrappedBytes = measureMcpBytes({ ...dGrow, lease: leaseWithoutCred });
    expect(wrappedBytes).toBeLessThanOrEqual(10_240);
    growFix.expectAllListenersCleaned();

    // Case 2: Snapshot with 1,500 emoji title (6,000 B each in tab + snapshot) exceeds 10,240 B
    // even with empty content -> skipped as output_budget_exceeded and runtimeState is idle.
    const overflowFix = makeOpt5Fixture(
      { status: "complete", url: "https://example.com/", title: "" },
      { withScheduler: true, now: () => clock },
    );
    overflowFix.targetResolver.captureSnapshot.mockImplementation(
      async (tabId: number, docGen: string) => ({
        snapshot: {
          tabId,
          attachmentGeneration: "7",
          documentGeneration: docGen,
          url: "https://example.com/",
          urlTruncated: false,
          title: overflowEmojiTitle,
          titleTruncated: false,
          nodeCount: 1,
          truncated: false,
          content: { origin: "https://example.com", boundary: "b", content: "x".repeat(4_000) },
          refs: [],
        },
        visibleRefs: [],
        publish: () => true,
      }),
    );
    const dOverflow = expectTabOpenOk(
      await overflowFix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "opt5_emoji_overflow",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 10_000,
        command: {
          tool: "browser_tab_open",
          params: { url: "https://example.com/", includeSnapshot: true },
        },
      }),
    );
    expect(dOverflow.snapshot).toBeUndefined();
    expect(dOverflow.snapshotSkippedReason).toBe("output_budget_exceeded");
    expect(dOverflow.tab.runtimeState.execution).toBe("idle");
    overflowFix.expectAllListenersCleaned();
  });

  it("syncs browser_navigate delta metadata with captured snapshot when title changes before capture", async () => {
    const clock = 2_000;
    const fix = makeOpt5Fixture(
      { status: "complete", url: "https://example.com/start", title: "Start" },
      { withScheduler: false, now: () => clock },
    );
    const opened = expectTabOpenOk(
      await fix.handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "nav_sync_open",
        clientSessionId: "cs_1",
        connectionId: "conn_1",
        deadlineMs: 10_000,
        command: { tool: "browser_tab_open", params: { url: "https://example.com/start", claim: true } },
      }),
    );
    const tabId = opened.tab.tabId;
    const session = opened.lease!.sessionHandle;

    const initialLongTitle = "T".repeat(MAX_TAB_METADATA_LEN + 100);
    const finalShortTitle = "Done";
    vi.mocked(fix.tabsApi.update).mockImplementationOnce(async (id, props) => {
      const updated = {
        ...fix.tabs.get(id)!,
        ...props,
        status: "complete" as const,
        url: typeof props.url === "string" ? props.url : "https://example.com/final",
        title: initialLongTitle,
      };
      fix.tabs.set(id, updated);
      for (const cb of fix.updatedListeners) cb(id, { status: "complete" }, updated);
      return updated;
    });
    fix.targetResolver.captureSnapshot.mockImplementationOnce(
      async (tId: number, docGen: string, opts?: { maxSerializedContentBytes?: number }) => {
        const cap = opts?.maxSerializedContentBytes ?? 1_000;
        // Simulate title changing between updatedTab and snapshot capture.
        const live = fix.tabs.get(tId)!;
        fix.tabs.set(tId, { ...live, title: finalShortTitle });
        return {
          snapshot: {
            tabId: tId,
            attachmentGeneration: "7",
            documentGeneration: docGen,
            url: "https://example.com/final",
            urlTruncated: false,
            title: finalShortTitle,
            titleTruncated: false,
            nodeCount: 1,
            truncated: true,
            content: {
              origin: "https://example.com",
              boundary: "b",
              content: "a".repeat(Math.max(100, cap)),
            },
            refs: [],
          },
          visibleRefs: [],
          publish: () => true,
        };
      },
    );

    const navRes = await fix.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "nav_sync_title",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session,
      deadlineMs: 10_000,
      command: {
        tool: "browser_navigate",
        params: {
          tabId,
          action: "goto",
          url: "https://example.com/final",
          waitUntil: "load",
          includeSnapshot: true,
        },
      },
    });
    expect(navRes?.kind).toBe("response");
    if (navRes?.kind !== "response" || navRes.body.status !== "ok" || navRes.body.result.tool !== "browser_navigate") {
      throw new Error(`expected browser_navigate ok response, got ${JSON.stringify(navRes)}`);
    }
    const navData = navRes.body.result.data;
    expect(navData.delta.snapshot).toBeDefined();
    expect(navData.delta.url).toBe(navData.delta.snapshot!.url);
    expect(navData.delta.urlTruncated).toBe(false);
    expect(navData.delta.title).toBe(finalShortTitle);
    expect(navData.delta.titleTruncated).toBe(false);

    const mcpWrapped = {
      content: [{ type: "text", text: JSON.stringify(navData) }],
    };
    expect(new TextEncoder().encode(JSON.stringify(mcpWrapped)).byteLength).toBeLessThanOrEqual(10_240);
    fix.expectAllListenersCleaned();
  });

  it("synchronously retires connection on client_disconnected before freezeForDisconnect resolves and skips aborted resume_sessions_request", async () => {
    const { policy, handlers } = makeFixture();
    const lease = await policy.createLease({
      session: "sess_race",
      ownerConnectionId: "conn_dead",
      clientSessionId: "cs_race",
      tabId: 50,
    });

    // Hold freezeForDisconnect so resume runs before freeze resolves.
    let releaseFreeze!: () => void;
    const freezeSpy = vi.spyOn(policy, "freezeForDisconnect").mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseFreeze = () => resolve(1);
        }),
    );

    const disconnectPromise = handlers.handleEnvelope({
      v: 1,
      kind: "client_disconnected",
      clientSessionId: "cs_race",
      connectionId: "conn_dead",
      reason: "eof",
    });

    // Synchronously retired BEFORE awaiting freezeForDisconnect!
    expect(policy.isConnectionRetired("cs_race", "conn_dead")).toBe(true);

    const resumed = await handlers.handleEnvelope({
      v: 1,
      kind: "resume_sessions_request",
      id: "res_race",
      clientSessionId: "cs_race",
      connectionId: "conn_dead",
      claims: [{ session: "sess_race", resumeCredential: lease.resumeCredential }],
    });
    expect(resumed).toEqual({
      v: 1,
      kind: "resume_sessions_response",
      id: "res_race",
      connectionId: "conn_dead",
      resumed: [],
    });

    releaseFreeze();
    await disconnectPromise;
    freezeSpy.mockRestore();

    // Aborted ctx.signal skips resumeClaims entirely.
    const resumeSpy = vi.spyOn(policy, "resumeClaims");
    const ac = new AbortController();
    ac.abort(new Error("port closed"));
    const skipped = await handlers.handleEnvelope(
      {
        v: 1,
        kind: "resume_sessions_request",
        id: "res_aborted",
        clientSessionId: "cs_race",
        connectionId: "conn_new",
        claims: [{ session: "sess_race", resumeCredential: lease.resumeCredential }],
      },
      { signal: ac.signal },
    );
    expect(skipped).toBeNull();
    expect(resumeSpy).not.toHaveBeenCalled();
    resumeSpy.mockRestore();
  });

  it("allows cancel and deadline expiry to abort requests waiting on waitForPendingLeaseMutations", async () => {
    const { policy, handlers } = makeFixture({ navigationTimeoutMs: 5_000 });
    let releaseBarrier!: () => void;
    const waitSpy = vi.spyOn(policy, "waitForPendingLeaseMutations").mockImplementation(
      (signal?: AbortSignal) =>
        new Promise<void>((resolve, reject) => {
          releaseBarrier = resolve;
          signal?.addEventListener(
            "abort",
            () => {
              const err =
                signal.reason instanceof Error
                  ? signal.reason
                  : Object.assign(new Error("Aborted"), { name: "AbortError" });
              reject(err);
            },
            { once: true },
          );
        }),
    );

    // 1. Cancel aborts a request parked at the barrier.
    const reqPromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_cancel_barrier",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 5_000,
      command: { tool: "browser_status", params: {} },
    });
    await Promise.resolve();
    expect(handlers.isRequestInFlight("req_cancel_barrier")).toBe(true);
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      requestId: "req_cancel_barrier",
      clientSessionId: "cs_1",
      reason: "user cancelled",
    });
    const cancelRes = await reqPromise;
    expect(cancelRes?.kind).toBe("response");
    if (cancelRes?.kind === "response") {
      expect(cancelRes.body.status).toBe("error");
      if (cancelRes.body.status === "error") {
        expect(cancelRes.body.error.code).toBe("CANCELLED");
      }
    }

    // 2. Deadline expiry aborts a request parked at the barrier.
    const timeoutRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_timeout_barrier",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      deadlineMs: 25,
      command: { tool: "browser_status", params: {} },
    });
    expect(timeoutRes?.kind).toBe("response");
    if (timeoutRes?.kind === "response") {
      expect(timeoutRes.body.status).toBe("error");
      if (timeoutRes.body.status === "error") {
        expect(timeoutRes.body.error.code).toBe("TIMEOUT");
        expect(timeoutRes.body.error.retryable).toBe(true);
      }
    }

    releaseBarrier();
    waitSpy.mockRestore();
  });

  it("fails closed before handler dispatch when durable previousResumeCredential purge fails, and blocks replay across reload after success", async () => {
    const store = new Map<string, unknown>();
    let holdNextSet = false;
    let rejectHeldSet = false;
    let releaseHeldSet!: () => void;
    let heldSetStartedResolve!: () => void;
    let heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    const storage = {
      async get(keys: string | string[] | null | undefined) {
        const out: Record<string, unknown> = {};
        if (typeof keys === "string") {
          if (store.has(keys)) out[keys] = store.get(keys);
        } else if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) out[k] = store.get(k);
          }
        } else {
          for (const [k, v] of store.entries()) out[k] = v;
        }
        return out;
      },
      async set(items: Record<string, unknown>) {
        if (holdNextSet) {
          holdNextSet = false;
          heldSetStartedResolve();
          await new Promise<void>((resolve, reject) => {
            releaseHeldSet = () => {
              if (rejectHeldSet) {
                reject(new Error("storage write rejected"));
              } else {
                resolve();
              }
            };
          });
        }
        for (const [k, v] of Object.entries(items)) {
          store.set(k, JSON.parse(JSON.stringify(v)));
        }
      },
    };

    let seq = 1;
    const randomHex = () => (seq++).toString(16).padStart(64, "0");
    const policy = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    tabs.set(300, {
      id: 300,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Example",
    });
    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: {
        captureSnapshot: vi.fn(),
        readText: vi.fn(),
        getVisibleRefs: vi.fn(() => []),
        verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
          attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
        })),
        hasProtectedFrames: vi.fn(() => false),
        getProtectedObservationRevision: vi.fn(() => 0),
        getTabNavRevision: vi.fn(() => 0),
        getLayoutMetrics: vi.fn(async () => ({
          devicePixelRatio: 1,
          viewportWidth: 800,
          viewportHeight: 600,
        })),
        onTabDetached: vi.fn(),
        onDocumentNavigated: vi.fn(),
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    const initial = await policy.createLease({
      session: "sess_h3",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 300,
    });
    const credA = initial.resumeCredential;
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    const resumed = await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_h3", resumeCredential: credA },
    ]);
    const credB = resumed[0]!.resumeCredential;

    // 1. Delayed + rejected storage.set() fails closed before running CDP/handler.
    holdNextSet = true;
    rejectHeldSet = true;
    const failReq = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_h3_fail",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      session: "sess_h3",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 300, format: "png" } },
    });
    await heldSetStarted;
    expect(cdp.attach).not.toHaveBeenCalled();
    releaseHeldSet();
    const failRes = await failReq;
    expect(failRes?.kind).toBe("response");
    if (failRes?.kind === "response") {
      expect(failRes.body.status).toBe("error");
    }
    expect(cdp.attach).not.toHaveBeenCalled();
    expect(policy.getLeaseForTab(300)?.previousResumeCredential).toBe(credA);

    const afterFailReload = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    await afterFailReload.load();
    expect(afterFailReload.getLeaseForTab(300)?.previousResumeCredential).toBe(credA);

    // 2. Delayed + succeeding storage.set() waits before dispatch and durably purges credA.
    heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    holdNextSet = true;
    rejectHeldSet = false;
    const okReq = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_h3_ok",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      session: "sess_h3",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 300, format: "png" } },
    });
    await heldSetStarted;
    expect(cdp.attach).not.toHaveBeenCalled();
    releaseHeldSet();
    const okRes = await okReq;
    expect(okRes?.kind === "response" && okRes.body.status === "ok").toBe(true);
    expect(cdp.attach).toHaveBeenCalledTimes(1);

    const afterOkReload = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    await afterOkReload.load();
    expect(afterOkReload.getLeaseForTab(300)?.previousResumeCredential).toBeUndefined();
    expect(await afterOkReload.freezeForDisconnect("cs_1", "conn_2", "drop")).toBe(1);
    expect(
      await afterOkReload.resumeClaims("cs_1", "conn_3", [
        { session: "sess_h3", resumeCredential: credA },
      ]),
    ).toEqual([]);
    expect(
      await afterOkReload.resumeClaims("cs_1", "conn_3", [
        { session: "sess_h3", resumeCredential: credB },
      ]),
    ).toHaveLength(1);
  });

  it("aborts held pre-dispatch purge at deadline with TIMEOUT/not_started and maps rejected purge to INTERNAL_ERROR/not_started/retryable", async () => {
    const store = new Map<string, unknown>();
    let holdNextSet = false;
    let rejectNextSet = false;
    let releaseHeldSet: (() => void) | undefined;
    let heldSetStartedResolve!: () => void;
    const heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    const storage = {
      async get(keys: string | string[] | null | undefined) {
        const out: Record<string, unknown> = {};
        if (typeof keys === "string") {
          if (store.has(keys)) out[keys] = store.get(keys);
        } else if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) out[k] = store.get(k);
          }
        } else {
          for (const [k, v] of store.entries()) out[k] = v;
        }
        return out;
      },
      async set(items: Record<string, unknown>) {
        if (rejectNextSet) {
          rejectNextSet = false;
          throw new Error("disk full");
        }
        if (holdNextSet) {
          holdNextSet = false;
          heldSetStartedResolve();
          await new Promise<void>((resolve) => {
            releaseHeldSet = resolve;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          store.set(k, JSON.parse(JSON.stringify(v)));
        }
      },
    };

    let seq = 1;
    const randomHex = () => (seq++).toString(16).padStart(64, "0");
    const policy = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    tabs.set(301, {
      id: 301,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Example",
    });
    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: {
        captureSnapshot: vi.fn(),
        readText: vi.fn(),
        getVisibleRefs: vi.fn(() => []),
        verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
          attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
        })),
        hasProtectedFrames: vi.fn(() => false),
        getProtectedObservationRevision: vi.fn(() => 0),
        getTabNavRevision: vi.fn(() => 0),
        getLayoutMetrics: vi.fn(async () => ({
          devicePixelRatio: 1,
          viewportWidth: 800,
          viewportHeight: 600,
        })),
        onTabDetached: vi.fn(),
        onDocumentNavigated: vi.fn(),
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    const initial = await policy.createLease({
      session: "sess_r3_purge",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 301,
    });
    const credA = initial.resumeCredential;
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_r3_purge", resumeCredential: credA },
    ]);

    // (a) Held purge storage.set() past deadline returns TIMEOUT/not_started promptly and never dispatches late.
    holdNextSet = true;
    const timeoutStart = Date.now();
    const timeoutReq = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_r3_timeout",
      clientSessionId: "cs_1",
      connectionId: "conn_2",
      session: "sess_r3_purge",
      deadlineMs: 50,
      command: { tool: "browser_screenshot", params: { tabId: 301, format: "png" } },
    });
    await heldSetStarted;
    expect(cdp.attach).not.toHaveBeenCalled();

    const timeoutRes = await timeoutReq;
    const elapsedMs = Date.now() - timeoutStart;
    expect(elapsedMs).toBeLessThan(1_000);
    expect(timeoutRes?.kind).toBe("response");
    if (timeoutRes?.kind === "response") {
      expect(timeoutRes.body.status).toBe("error");
      if (timeoutRes.body.status === "error") {
        expect(timeoutRes.body.error.code).toBe("TIMEOUT");
        expect(timeoutRes.body.error.outcome).toBe("not_started");
        expect(timeoutRes.body.error.retryable).toBe(true);
      }
    }
    expect(cdp.attach).not.toHaveBeenCalled();

    // Release storage write later and confirm no late dispatch fires.
    releaseHeldSet?.();
    await policy.waitForPendingLeaseMutations();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(cdp.attach).not.toHaveBeenCalled();

    // (b) Rejected purge write returns INTERNAL_ERROR/not_started/retryable and restores previousResumeCredential.
    await policy.freezeForDisconnect("cs_1", "conn_2", "eof_2");
    const credB = policy.getLeaseForTab(301)!.resumeCredential;
    await policy.resumeClaims("cs_1", "conn_3", [
      { session: "sess_r3_purge", resumeCredential: credB },
    ]);
    expect(policy.getLeaseForTab(301)?.previousResumeCredential).toBe(credB);

    rejectNextSet = true;
    const rejectRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "req_r3_reject",
      clientSessionId: "cs_1",
      connectionId: "conn_3",
      session: "sess_r3_purge",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 301, format: "png" } },
    });
    expect(rejectRes?.kind).toBe("response");
    if (rejectRes?.kind === "response") {
      expect(rejectRes.body.status).toBe("error");
      if (rejectRes.body.status === "error") {
        expect(rejectRes.body.error.code).toBe("INTERNAL_ERROR");
        expect(rejectRes.body.error.outcome).toBe("not_started");
        expect(rejectRes.body.error.retryable).toBe(true);
        expect(rejectRes.body.error.message).toContain("disk full");
      }
    }
    expect(cdp.attach).not.toHaveBeenCalled();
    expect(policy.getLeaseForTab(301)?.previousResumeCredential).toBe(credB);

    const afterRejectReload = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    await afterRejectReload.load();
    expect(afterRejectReload.getLeaseForTab(301)?.previousResumeCredential).toBe(credB);
  });

  it("fails closed with TIMEOUT/not_started when clock passes deadline as pre-dispatch purge resolves before timeout timer fires", async () => {
    const store = new Map<string, unknown>();
    let holdNextSet = false;
    let releaseHeldSet: (() => void) | undefined;
    let heldSetStartedResolve!: () => void;
    let heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    const storage = {
      async get(keys: string | string[] | null | undefined) {
        const out: Record<string, unknown> = {};
        if (typeof keys === "string") {
          if (store.has(keys)) out[keys] = store.get(keys);
        } else if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) out[k] = store.get(k);
          }
        } else {
          for (const [k, v] of store.entries()) out[k] = v;
        }
        return out;
      },
      async set(items: Record<string, unknown>) {
        if (holdNextSet) {
          holdNextSet = false;
          heldSetStartedResolve();
          await new Promise<void>((resolve) => {
            releaseHeldSet = resolve;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          store.set(k, JSON.parse(JSON.stringify(v)));
        }
      },
    };

    let nowMs = 0;
    let seq = 1;
    const randomHex = () => (seq++).toString(16).padStart(64, "0");
    const policy = new MinPolicy({
      storage,
      ownExtensionId: OWN_EXT_ID,
      randomHex,
      now: () => nowMs,
    });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    tabs.set(302, {
      id: 302,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Example",
    });
    const captureSnapshot = vi.fn();
    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: {
        captureSnapshot,
        readText: vi.fn(),
        getVisibleRefs: vi.fn(() => []),
        verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
          attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
        })),
        hasProtectedFrames: vi.fn(() => false),
        getProtectedObservationRevision: vi.fn(() => 0),
        getTabNavRevision: vi.fn(() => 0),
        getLayoutMetrics: vi.fn(async () => ({
          devicePixelRatio: 1,
          viewportWidth: 800,
          viewportHeight: 600,
        })),
        onTabDetached: vi.fn(),
        onDocumentNavigated: vi.fn(),
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => nowMs,
    });
    const releaseLeaseSpy = vi.spyOn(policy, "releaseTabLease");

    vi.useFakeTimers();
    try {
      const initial = await policy.createLease({
        session: "sess_deadline_purge",
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: 302,
      });
      await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
      await policy.resumeClaims("cs_1", "conn_2", [
        { session: "sess_deadline_purge", resumeCredential: initial.resumeCredential },
      ]);

      // Mutating command: browser_tab_release -> TIMEOUT, not_started, retryable: false.
      holdNextSet = true;
      const releaseReq = handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "req_deadline_release",
        clientSessionId: "cs_1",
        connectionId: "conn_2",
        session: "sess_deadline_purge",
        deadlineMs: 50,
        command: { tool: "browser_tab_release", params: { tabId: 302, closeTab: false } },
      });
      await heldSetStarted;
      expect(releaseLeaseSpy).not.toHaveBeenCalled();
      expect(cdp.attach).not.toHaveBeenCalled();

      // Advance clock past deadlineAt (50) while timer callback has not fired.
      nowMs = 51;
      releaseHeldSet?.();
      const releaseRes = await releaseReq;
      expect(releaseRes?.kind).toBe("response");
      if (releaseRes?.kind === "response") {
        expect(releaseRes.body.status).toBe("error");
        if (releaseRes.body.status === "error") {
          expect(releaseRes.body.error.code).toBe("TIMEOUT");
          expect(releaseRes.body.error.outcome).toBe("not_started");
          expect(releaseRes.body.error.retryable).toBe(false);
        }
      }
      expect(releaseLeaseSpy).not.toHaveBeenCalled();
      expect(policy.getLeaseForTab(302)).toBeDefined();
      expect(cdp.attach).not.toHaveBeenCalled();

      // Non-mutating command: browser_snapshot -> TIMEOUT, not_started, retryable: true.
      await policy.freezeForDisconnect("cs_1", "conn_2", "eof_2");
      const credB = policy.getLeaseForTab(302)!.resumeCredential;
      await policy.resumeClaims("cs_1", "conn_3", [
        { session: "sess_deadline_purge", resumeCredential: credB },
      ]);

      heldSetStarted = new Promise<void>((resolve) => {
        heldSetStartedResolve = resolve;
      });
      releaseHeldSet = undefined;
      holdNextSet = true;
      const snapshotReq = handlers.handleEnvelope({
        v: 1,
        kind: "request",
        id: "req_deadline_snapshot",
        clientSessionId: "cs_1",
        connectionId: "conn_3",
        session: "sess_deadline_purge",
        deadlineMs: 50,
        command: { tool: "browser_snapshot", params: { tabId: 302 } },
      });
      await heldSetStarted;
      expect(cdp.attach).not.toHaveBeenCalled();
      expect(captureSnapshot).not.toHaveBeenCalled();

      // Advance clock past deadlineAt (51 + 50 = 101) while timer callback has not fired.
      nowMs = 102;
      (releaseHeldSet as (() => void) | undefined)?.();
      const snapshotRes = await snapshotReq;
      expect(snapshotRes?.kind).toBe("response");
      if (snapshotRes?.kind === "response") {
        expect(snapshotRes.body.status).toBe("error");
        if (snapshotRes.body.status === "error") {
          expect(snapshotRes.body.error.code).toBe("TIMEOUT");
          expect(snapshotRes.body.error.outcome).toBe("not_started");
          expect(snapshotRes.body.error.retryable).toBe(true);
        }
      }
      expect(cdp.attach).not.toHaveBeenCalled();
      expect(captureSnapshot).not.toHaveBeenCalled();
    } finally {
      releaseHeldSet?.();
      vi.useRealTimers();
      releaseLeaseSpy.mockRestore();
    }
  });

  it("aborts held pre-dispatch purge promptly on external abort signal with CANCELLED/not_started and zero late dispatch", async () => {
    const store = new Map<string, unknown>();
    let holdNextSet = false;
    let releaseHeldSet: (() => void) | undefined;
    let heldSetStartedResolve!: () => void;
    let heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    const storage = {
      async get(keys: string | string[] | null | undefined) {
        const out: Record<string, unknown> = {};
        if (typeof keys === "string") {
          if (store.has(keys)) out[keys] = store.get(keys);
        } else if (Array.isArray(keys)) {
          for (const k of keys) {
            if (store.has(k)) out[k] = store.get(k);
          }
        } else {
          for (const [k, v] of store.entries()) out[k] = v;
        }
        return out;
      },
      async set(items: Record<string, unknown>) {
        if (holdNextSet) {
          holdNextSet = false;
          heldSetStartedResolve();
          await new Promise<void>((resolve) => {
            releaseHeldSet = resolve;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          store.set(k, JSON.parse(JSON.stringify(v)));
        }
      },
    };

    let seq = 1;
    const randomHex = () => (seq++).toString(16).padStart(64, "0");
    const policy = new MinPolicy({ storage, ownExtensionId: OWN_EXT_ID, randomHex });
    const cdp = createFakeCdpPort();
    const { api: tabsApi, tabs } = createFakeTabsApi();
    tabs.set(303, {
      id: 303,
      index: 0,
      windowId: 1,
      highlighted: false,
      active: false,
      pinned: false,
      incognito: false,
      selected: false,
      discarded: false,
      autoDiscardable: true,
      groupId: -1,
      frozen: false,
      lastAccessed: 0,
      url: "https://example.com/",
      title: "Example",
    });
    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: {
        captureSnapshot: vi.fn(),
        readText: vi.fn(),
        getVisibleRefs: vi.fn(() => []),
        verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
          attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
        })),
        hasProtectedFrames: vi.fn(() => false),
        getProtectedObservationRevision: vi.fn(() => 0),
        getTabNavRevision: vi.fn(() => 0),
        getLayoutMetrics: vi.fn(async () => ({
          devicePixelRatio: 1,
          viewportWidth: 800,
          viewportHeight: 600,
        })),
        onTabDetached: vi.fn(),
        onDocumentNavigated: vi.fn(),
      },
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    const initial = await policy.createLease({
      session: "sess_abort_purge",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 303,
    });
    await policy.freezeForDisconnect("cs_1", "conn_1", "eof");
    await policy.resumeClaims("cs_1", "conn_2", [
      { session: "sess_abort_purge", resumeCredential: initial.resumeCredential },
    ]);

    const ac = new AbortController();
    holdNextSet = true;
    const abortStart = Date.now();
    const abortReq = handlers.handleEnvelope(
      {
        v: 1,
        kind: "request",
        id: "req_abort_purge",
        clientSessionId: "cs_1",
        connectionId: "conn_2",
        session: "sess_abort_purge",
        deadlineMs: 5_000,
        command: { tool: "browser_screenshot", params: { tabId: 303, format: "png" } },
      },
      { signal: ac.signal },
    );
    await heldSetStarted;
    expect(cdp.attach).not.toHaveBeenCalled();

    ac.abort(new Error("connection dropped"));
    const abortRes = await abortReq;
    expect(Date.now() - abortStart).toBeLessThan(1_000);
    expect(abortRes?.kind).toBe("response");
    if (abortRes?.kind === "response") {
      expect(abortRes.body.status).toBe("error");
      if (abortRes.body.status === "error") {
        expect(abortRes.body.error.code).toBe("CANCELLED");
        expect(abortRes.body.error.outcome).toBe("not_started");
        expect(abortRes.body.error.retryable).toBe(false);
      }
    }
    expect(cdp.attach).not.toHaveBeenCalled();

    // Resolving the held storage write later must not trigger late dispatch.
    releaseHeldSet?.();
    await policy.waitForPendingLeaseMutations();
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(cdp.attach).not.toHaveBeenCalled();

    // External abort whose message contains "deadline" must still classify as CANCELLED.
    heldSetStarted = new Promise<void>((resolve) => {
      heldSetStartedResolve = resolve;
    });
    releaseHeldSet = undefined;
    await policy.freezeForDisconnect("cs_1", "conn_2", "eof2");
    const latestCred = policy.getLeaseForTab(303)!.resumeCredential;
    await policy.resumeClaims("cs_1", "conn_3", [
      { session: "sess_abort_purge", resumeCredential: latestCred },
    ]);
    const acDeadlineMsg = new AbortController();
    holdNextSet = true;
    const abortDeadlineMsgReq = handlers.handleEnvelope(
      {
        v: 1,
        kind: "request",
        id: "req_abort_deadline_msg",
        clientSessionId: "cs_1",
        connectionId: "conn_3",
        session: "sess_abort_purge",
        deadlineMs: 5_000,
        command: { tool: "browser_screenshot", params: { tabId: 303, format: "png" } },
      },
      { signal: acDeadlineMsg.signal },
    );
    await heldSetStarted;
    acDeadlineMsg.abort(new Error("user cancelled before deadline"));
    const abortDeadlineMsgRes = await abortDeadlineMsgReq;
    expect(abortDeadlineMsgRes?.kind).toBe("response");
    if (abortDeadlineMsgRes?.kind === "response") {
      expect(abortDeadlineMsgRes.body.status).toBe("error");
      if (abortDeadlineMsgRes.body.status === "error") {
        expect(abortDeadlineMsgRes.body.error.code).toBe("CANCELLED");
        expect(abortDeadlineMsgRes.body.error.outcome).toBe("not_started");
        expect(abortDeadlineMsgRes.body.error.retryable).toBe(false);
      }
    }
    (releaseHeldSet as (() => void) | undefined)?.();
    await policy.waitForPendingLeaseMutations();
    expect(cdp.attach).not.toHaveBeenCalled();
  });
});
