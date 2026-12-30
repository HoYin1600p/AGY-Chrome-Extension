import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MCP_OUTPUT_BUDGET_BYTES } from "../../shared/framing.js";
import type { ReadTextOutput, SnapshotOutput } from "../../shared/generated/protocol.js";
import { validateEnvelopeInput } from "../../shared/generated/validators.js";
import type { CdpPort } from "../debugger-transport.js";
import { M1Handlers, type TabsApiLike } from "../m1-handlers.js";
import { MinPolicy } from "../min-policy.js";
import type { TargetResolverLike } from "../read-handlers.js";
import { MAX_CONCURRENT_SCREENSHOTS } from "../screenshot-capture.js";
import { type ElementRefEntry, TargetResolver } from "../target-resolver.js";

const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const ONE_BY_ONE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

const origOffscreenCanvas = globalThis.OffscreenCanvas;
const origCreateImageBitmap = globalThis.createImageBitmap;

afterEach(() => {
  if (origOffscreenCanvas === undefined) {
    delete (globalThis as Record<string, unknown>).OffscreenCanvas;
  } else {
    globalThis.OffscreenCanvas = origOffscreenCanvas;
  }
  if (origCreateImageBitmap === undefined) {
    delete (globalThis as Record<string, unknown>).createImageBitmap;
  } else {
    globalThis.createImageBitmap = origCreateImageBitmap;
  }
});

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
      const existing = attached.get(tabId);
      if (existing !== undefined) return existing;
      const gen = String(nextGen++);
      attached.set(tabId, gen);
      return gen;
    }),
    detach: vi.fn(async (tabId: number, expectedGen?: string) => {
      if (expectedGen !== undefined && attached.get(tabId) !== expectedGen) {
        return;
      }
      attached.delete(tabId);
      userDetached.delete(tabId);
    }),
    sendCommand: vi.fn(async (_target, method) => {
      if (method === "Page.captureScreenshot") {
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1 },
          cssContentSize: { width: 800, height: 600 },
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

function makeFixture(
  targetResolverOverrides?: Partial<TargetResolverLike>,
  screenshotTimeoutMs = 2_000,
) {
  let seq = 1;
  const policy = new MinPolicy({
    ownExtensionId: OWN_EXT_ID,
    randomHex: () => (seq++).toString(16).padStart(64, "0"),
  });
  const cdp = createFakeCdpPort();
  const tabs = new Map<number, chrome.tabs.Tab>();
  tabs.set(10, {
    id: 10,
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
    url: "https://example.com/app",
    title: "App",
  });

  const tabsApi: TabsApiLike = {
    get: vi.fn(async (tabId: number) => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error(`No tab ${tabId}`);
      return { ...tab };
    }),
    query: vi.fn(async () => Array.from(tabs.values(), (t) => ({ ...t }))),
    create: vi.fn(async () => tabs.get(10)!),
    update: vi.fn(async () => tabs.get(10)!),
    remove: vi.fn(async (ids) => {
      for (const id of Array.isArray(ids) ? ids : [ids]) tabs.delete(id);
    }),
    reload: vi.fn(async () => {}),
    goBack: vi.fn(async () => {}),
    goForward: vi.fn(async () => {}),
  };

  const sampleSnapshot: SnapshotOutput = {
    tabId: 10,
    url: "https://example.com/app",
    urlTruncated: false,
    title: "App",
    titleTruncated: false,
    documentGeneration: "1",
    attachmentGeneration: "1",
    nodeCount: 1,
    truncated: false,
    refs: [
      {
        ref: "@e1",
        role: "button",
        origin: "https://example.com",
        documentGeneration: "1",
        frameId: "frame_root",
        name: {
          origin: "https://example.com",
          boundary: "agy-untrusted-0011223344556677",
          content: "Submit",
        },
      },
    ],
    content: {
      origin: "https://example.com",
      boundary: "agy-untrusted-0011223344556677",
      content: '- button "Submit" [@e1]',
    },
  };

  const sampleVisibleRefs: ElementRefEntry[] = [
    {
      ref: "@e1",
      role: "button",
      name: "Submit",
      frameId: "frame_root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://example.com",
      backendNodeId: 101,
      nodeId: 10,
      documentGeneration: "1",
      attachmentGeneration: "1",
      boundingBox: { x: 20, y: 40, width: 100, height: 32 },
    },
  ];

  const sampleReadText: ReadTextOutput = {
    tabId: 10,
    documentGeneration: "1",
    byteLength: 11,
    truncated: false,
    content: {
      origin: "https://example.com",
      boundary: "agy-untrusted-8899aabbccddeeff",
      content: "Hello world",
    },
  };

  const targetResolver: TargetResolverLike = {
    captureSnapshot: vi.fn(async () => ({
      snapshot: sampleSnapshot,
      visibleRefs: sampleVisibleRefs,
    })),
    readText: vi.fn(async () => sampleReadText),
    getVisibleRefs: vi.fn(() => []),
    verifyScreenshotFramePolicy: vi.fn(async (tabId: number) => ({
      attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
    })),
    hasProtectedFrames: vi.fn(() => false),
    getProtectedObservationRevision: vi.fn(() => 0),
    getTabNavRevision: vi.fn(() => 0),
    getLayoutMetrics: vi.fn(async () => ({
      devicePixelRatio: 2,
      viewportWidth: 1280,
      viewportHeight: 720,
    })),
    onTabDetached: vi.fn(),
    onDocumentNavigated: vi.fn(),
    ...targetResolverOverrides,
  };

  const handlers = new M1Handlers({
    policy,
    debuggerTransport: cdp,
    tabsApi,
    targetResolver,
    getIdentity: () => ({
      profileId: "prof_1",
      browserSessionId: "bs_1",
      instanceId: "inst_1",
    }),
    screenshotTimeoutMs,
    screenshotOrphanCeilingMs: 50,
  });

  return { policy, cdp, tabs, tabsApi, targetResolver, handlers, sampleVisibleRefs };
}

function installFakeOffscreenCanvas(bitmapWidth = 800, bitmapHeight = 600) {
  const strokeRects: Array<{ x: number; y: number; w: number; h: number; style: string }> = [];
  const fillTexts: Array<{ text: string; x: number; y: number }> = [];
  const outBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

  const fakeCtx = {
    font: "",
    textBaseline: "top",
    globalAlpha: 1,
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    save: vi.fn(),
    restore: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(function (this: { strokeStyle: string }, x: number, y: number, w: number, h: number) {
      strokeRects.push({ x, y, w, h, style: this.strokeStyle });
    }),
    measureText: vi.fn((text: string) => ({ width: text.length * 7 })),
    fillText: vi.fn((text: string, x: number, y: number) => {
      fillTexts.push({ text, x, y });
    }),
  };

  const createdCanvases: Array<{ width: number; height: number }> = [];
  class FakeOffscreenCanvas {
    public width: number;
    public height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      createdCanvases.push({ width, height });
    }
    getContext() {
      return fakeCtx;
    }
    async convertToBlob() {
      return {
        arrayBuffer: async () => outBytes.buffer.slice(0),
      };
    }
  }

  (globalThis as Record<string, unknown>).OffscreenCanvas = FakeOffscreenCanvas;
  (globalThis as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({
    width: bitmapWidth,
    height: bitmapHeight,
    close: vi.fn(),
  }));

  return { strokeRects, fillTexts, createdCanvases, fakeCtx };
}

describe("read-handlers", () => {
  it("dispatches browser_snapshot and browser_read_text with lease, pause, and options forwarding", async () => {
    const { policy, targetResolver, handlers } = makeFixture();
    await policy.createLease({
      session: "sess_r",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });

    const snapRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_snap",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r",
      deadlineMs: 5_000,
      command: {
        tool: "browser_snapshot",
        params: { tabId: 10, interactiveOnly: true, maxDepth: 4, maxNodes: 100 },
      },
    });
    expect(validateEnvelopeInput(snapRes)).toBe(true);
    expect(targetResolver.captureSnapshot).toHaveBeenCalledWith(
      10,
      "1",
      {
        frameId: undefined,
        includeHidden: undefined,
        interactiveOnly: true,
        maxDepth: 4,
        maxNodes: 100,
      },
      expect.any(AbortSignal),
    );

    const readRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_read",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r",
      deadlineMs: 5_000,
      command: {
        tool: "browser_read_text",
        params: {
          tabId: 10,
          maxBytes: 256,
          target: {
            type: "ref",
            ref: "@e1",
            expectedAttachmentGeneration: "1",
            expectedDocumentGeneration: "1",
          },
        },
      },
    });
    expect(validateEnvelopeInput(readRes)).toBe(true);
    expect(targetResolver.readText).toHaveBeenCalledWith(
      10,
      "1",
      {
        frameId: undefined,
        maxBytes: 256,
        target: {
          type: "ref",
          ref: "@e1",
          expectedAttachmentGeneration: "1",
          expectedDocumentGeneration: "1",
        },
      },
      expect.any(AbortSignal),
    );

    // Paused state blocks read commands.
    await policy.setPaused(true, "emergency_stop_command");
    const pausedSnap = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_snap_paused",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 10 } },
    });
    expect(
      pausedSnap?.kind === "response" &&
        pausedSnap.body.status === "error" &&
        pausedSnap.body.error.code,
    ).toBe("PAUSED_BY_USER");
  });

  it("renders SoM annotations with real DPR, resize scaling, clip offset, and auto-captures refs when cache is empty", async () => {
    const canvas = installFakeOffscreenCanvas(800, 600);
    const { policy, cdp, targetResolver, handlers, sampleVisibleRefs } = makeFixture();
    await policy.createLease({
      session: "sess_som",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });

    // 1. annotate: true with empty cache -> auto-calls captureSnapshot, scales by DPR=2 and resize=0.5 (maxDimension=400).
    const res = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_som",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_som",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: {
          tabId: 10,
          annotate: true,
          fullPage: true,
          maxDimension: 400,
          clip: { x: 10, y: 15, width: 300, height: 200 },
        },
      },
    });
    expect(validateEnvelopeInput(res)).toBe(true);
    expect(targetResolver.captureSnapshot).toHaveBeenCalledTimes(1);
    expect(cdp.sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Page.captureScreenshot",
      {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 10, y: 15, width: 300, height: 200, scale: 1 },
      },
      "1",
      undefined,
    );
    if (
      res?.kind === "response" &&
      res.body.status === "ok" &&
      res.body.result.tool === "browser_screenshot"
    ) {
      expect(res.body.result.data.annotated).toBe(true);
      expect(res.body.result.data.devicePixelRatio).toBe(2);
      expect(res.body.result.data.width).toBe(400);
      expect(res.body.result.data.height).toBe(300);
    } else {
      expect.unreachable("expected annotated screenshot ok");
    }

    // Box (x=20, y=40, w=100, h=32) minus clip (10, 15) = (10, 25, 100, 32),
    // scaled by DPR(2) * resize(0.5) = 1.0 -> (10, 25, 100, 32).
    expect(canvas.createdCanvases[0]).toEqual({ width: 400, height: 300 });
    expect(canvas.strokeRects[0]).toMatchObject({ x: 10, y: 25, w: 100, h: 32 });
    expect(canvas.fillTexts[0]?.text).toBe("@e1");

    // 2. When getVisibleRefs returns cached refs, captureSnapshot is NOT re-called.
    vi.mocked(targetResolver.getVisibleRefs).mockReturnValue(sampleVisibleRefs);
    vi.mocked(targetResolver.captureSnapshot).mockClear();
    await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_som_cached",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_som",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(targetResolver.captureSnapshot).not.toHaveBeenCalled();

    // 3. Invalid clip rejected with INVALID_PARAMS.
    const badClip = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_ss_bad_clip",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_som",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: { tabId: 10, clip: { x: 0, y: 0, width: 0, height: 10 } },
      },
    });
    expect(
      badClip?.kind === "response" &&
        badClip.body.status === "error" &&
        badClip.body.error.code,
    ).toBe("INVALID_PARAMS");
  });

  it("enforces MAX_CONCURRENT_SCREENSHOTS = 2 across distinct tabs and exact 8 MiB serialized base64 budget", async () => {
    expect(MAX_CONCURRENT_SCREENSHOTS).toBe(2);
    const { policy, cdp, tabs, handlers } = makeFixture();
    for (const id of [10, 11, 12]) {
      tabs.set(id, { ...tabs.get(10)!, id });
      await policy.createLease({
        session: `sess_conc_${id}`,
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: id,
      });
      cdp.attached.set(id, "1");
    }

    const resolvers: Array<() => void> = [];
    let captureCalls = 0;
    vi.mocked(cdp.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.captureScreenshot") {
        captureCalls += 1;
        await new Promise<void>((resolve) => {
          resolvers.push(resolve);
        });
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const p1 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_c1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_conc_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    const p2 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_c2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_conc_11",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 11 } },
    });
    const p3 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_c3",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_conc_12",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 12 } },
    });

    await new Promise<void>((r) => setTimeout(r, 15));
    expect(captureCalls).toBe(2);

    // Release first capture -> third enters automatically.
    resolvers[0]?.();
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(captureCalls).toBe(3);

    resolvers[1]?.();
    resolvers[2]?.();
    const results = await Promise.all([p1, p2, p3]);
    for (const r of results) {
      expect(r?.kind === "response" && r.body.status === "ok").toBe(true);
    }

    // Exact 8 MiB serialized base64 budget check.
    const overBudget = "A".repeat(DEFAULT_MCP_OUTPUT_BUDGET_BYTES + 1);
    vi.mocked(cdp.sendCommand).mockImplementationOnce(async () => ({ data: overBudget }) as never);
    const overRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_over",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_conc_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      overRes?.kind === "response" &&
        overRes.body.status === "error" &&
        overRes.body.error.code,
    ).toBe("PAYLOAD_TOO_LARGE");
  });

  it("Fix Round 1 & 2: scrolled/zoomed clip & fullPage coords, SoM refreshRefBoxes, protected-frame refusal, max-1 per tab, nav-mid-read STALE_ELEMENT_REF, and orphan permit ceiling", async () => {
    const canvas = installFakeOffscreenCanvas(1200, 1600);
    const refreshRefBoxes = vi.fn(async (_tabId: number, _docGen: string, refs: ElementRefEntry[]) =>
      refs.map((r) => ({ ...r, boundingBox: { x: 50, y: 120, width: 80, height: 30 } })),
    );
    const hasProtectedFrames = vi.fn(() => false);
    const navRevs = new Map<number, number>([[10, 0], [11, 0], [12, 0]]);
    const { policy, cdp, tabs, handlers, sampleVisibleRefs } = makeFixture({
      getVisibleRefs: vi.fn(() => sampleVisibleRefs),
      refreshRefBoxes,
      hasProtectedFrames,
      getTabNavRevision: (tabId) => navRevs.get(tabId) ?? 0,
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
    });

    for (const id of [10, 11, 12]) {
      tabs.set(id, { ...tabs.get(10)!, id });
      await policy.createLease({
        session: `sess_fr_${id}`,
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: id,
      });
      cdp.attached.set(id, "1");
    }

    // 1. Scrolled & zoomed clip adds pageX/pageY and multiplies by zoom.
    vi.mocked(cdp.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 25, pageY: 400, zoom: 2 },
          cssContentSize: { width: 1200, height: 1600 },
        } as never;
      }
      if (method === "Page.captureScreenshot") {
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const scrolledClipRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_scrolled_clip",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: {
          tabId: 10,
          clip: { x: 10, y: 20, width: 300, height: 200 },
        },
      },
    });
    expect(scrolledClipRes?.kind === "response" && scrolledClipRes.body.status === "ok").toBe(true);
    expect(cdp.sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Page.captureScreenshot",
      {
        format: "png",
        clip: { x: 70, y: 840, width: 600, height: 400, scale: 1 },
      },
      "1",
      undefined,
    );

    // 2. fullPage without clip passes zoomed full contentSize clip and shifts SoM boxes by (-pageX, -pageY).
    canvas.strokeRects.length = 0;
    const fullPageRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_fullpage_som",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: { tabId: 10, fullPage: true, annotate: true },
      },
    });
    expect(fullPageRes?.kind === "response" && fullPageRes.body.status === "ok").toBe(true);
    expect(refreshRefBoxes).toHaveBeenCalledTimes(1);
    expect(cdp.sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Page.captureScreenshot",
      {
        format: "png",
        captureBeyondViewport: true,
        clip: { x: 0, y: 0, width: 2400, height: 3200, scale: 1 },
      },
      "1",
      undefined,
    );
    // Refreshed box (50, 120, 80, 30) + scroll offset (25, 400) = (75, 520, 80, 30) at DPR=1.
    expect(canvas.strokeRects[0]).toMatchObject({ x: 75, y: 520, w: 80, h: 30 });

    // 3. Protected frame refuses screenshot with SCREENSHOT_UNAVAILABLE (not_started, retryable: false).
    hasProtectedFrames.mockReturnValueOnce(true);
    const blockedRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_blocked_ss",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(blockedRes?.kind).toBe("response");
    if (blockedRes?.kind === "response" && blockedRes.body.status === "error") {
      expect(blockedRes.body.error.code).toBe("SCREENSHOT_UNAVAILABLE");
      expect(blockedRes.body.error.retryable).toBe(false);
    } else {
      expect.unreachable("expected protected frame error");
    }

    // 4. Max 1 in-flight screenshot per tab rejects a duplicate on tab 10 immediately.
    let resolveDupCapture!: () => void;
    vi.mocked(cdp.sendCommand).mockImplementationOnce(
      async () =>
        new Promise<{ data: string }>((resolve) => {
          resolveDupCapture = () => resolve({ data: ONE_BY_ONE_PNG_BASE64 });
        }) as never,
    );
    const dup1 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_dup_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    const dup2 = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_dup_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      dup2?.kind === "response" &&
        dup2.body.status === "error" &&
        dup2.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    resolveDupCapture();
    expect((await dup1)?.kind === "response").toBe(true);

    // 5. Delayed read rejected with TAB_LEASE_CONFLICT after lease release, and STALE_ELEMENT_REF on mid-read nav.
    let resolveDelayedText!: (v: ReadTextOutput) => void;
    let f2NavRev = 0;
    const f2 = makeFixture({
      getTabNavRevision: () => f2NavRev,
      readText: vi.fn(
        () =>
          new Promise<ReadTextOutput>((resolve) => {
            resolveDelayedText = resolve;
          }),
      ),
    });
    await f2.policy.createLease({
      session: "sess_rel",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    const navReadPromise = f2.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_nav_read",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_rel",
      deadlineMs: 5_000,
      command: { tool: "browser_read_text", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    f2NavRev = 1;
    resolveDelayedText({
      tabId: 10,
      documentGeneration: "1",
      byteLength: 2,
      truncated: false,
      content: { origin: "https://example.com", boundary: "agy-untrusted-0000000000000000", content: "ok" },
    });
    const navReadRes = await navReadPromise;
    expect(
      navReadRes?.kind === "response" &&
        navReadRes.body.status === "error" &&
        navReadRes.body.error.code,
    ).toBe("STALE_ELEMENT_REF");

    const readPromise = f2.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_delayed_read",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_rel",
      deadlineMs: 5_000,
      command: { tool: "browser_read_text", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await f2.policy.releaseTabLease(10, "sess_rel", "released");
    resolveDelayedText({
      tabId: 10,
      documentGeneration: "1",
      byteLength: 2,
      truncated: false,
      content: { origin: "https://example.com", boundary: "agy-untrusted-0000000000000000", content: "ok" },
    });
    const delayedReadRes = await readPromise;
    expect(
      delayedReadRes?.kind === "response" &&
        delayedReadRes.body.status === "error" &&
        delayedReadRes.body.error.code,
    ).toBe("TAB_LEASE_CONFLICT");

    // 6. Hung cancelled CDP capture holds permit initially, then orphan ceiling detaches & frees slot.
    vi.mocked(cdp.detach).mockClear();
    const cdpResolvers: Array<() => void> = [];
    let cdpCaptureCalls = 0;
    vi.mocked(cdp.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.captureScreenshot") {
        cdpCaptureCalls += 1;
        await new Promise<void>((resolve) => {
          cdpResolvers.push(resolve);
        });
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const s1 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_hold_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    const s2 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_hold_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_11",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 11 } },
    });
    const s3 = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_hold_3",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_fr_12",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 12 } },
    });

    await new Promise<void>((r) => setTimeout(r, 15));
    expect(cdpCaptureCalls).toBe(2);

    // Cancel s1 while its CDP promise is STILL pending: s3 stays queued before orphan ceiling.
    await handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_hold_1",
    });
    const res1 = await s1;
    expect(
      res1?.kind === "response" &&
        res1.body.status === "error" &&
        res1.body.error.code,
    ).toBe("CANCELLED");
    expect(cdpCaptureCalls).toBe(2);

    // After orphan ceiling (50ms), s1 is fenced-detached and s3 automatically starts!
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(cdp.detach).toHaveBeenCalledWith(10, "1");
    expect(cdpCaptureCalls).toBe(3);

    cdpResolvers[1]?.();
    cdpResolvers[2]?.();
    cdpResolvers[0]?.();
    const [res2, res3] = await Promise.all([s2, s3]);
    expect(res2?.kind === "response" && res2.body.status === "ok").toBe(true);
    expect(res3?.kind === "response" && res3.body.status === "ok").toBe(true);
  });

  it("times out hung screenshot preflight within screenshotTimeoutMs without blocking healthy tabs", async () => {
    const { policy, cdp, tabs, targetResolver, handlers } = makeFixture(undefined, 50);
    tabs.set(20, { ...tabs.get(10)!, id: 20 });
    tabs.set(21, { ...tabs.get(10)!, id: 21 });
    await policy.createLease({
      session: "sess_hang_20",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 20,
    });
    await policy.createLease({
      session: "sess_ok_21",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 21,
    });
    cdp.attached.set(20, "1");
    cdp.attached.set(21, "1");

    vi.mocked(targetResolver.verifyScreenshotFramePolicy).mockImplementation(
      async (tabId, sig) => {
        if (tabId === 20) {
          await new Promise<never>((_resolve, reject) => {
            sig?.addEventListener(
              "abort",
              () => reject(sig.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })),
              { once: true },
            );
          });
        }
        return { attachmentGeneration: "1" };
      },
    );

    const start = Date.now();
    const hungRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_preflight_hang",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_hang_20",
      deadlineMs: 30_000,
      command: { tool: "browser_screenshot", params: { tabId: 20 } },
    });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(2_000);
    expect(
      hungRes?.kind === "response" &&
        hungRes.body.status === "error" &&
        hungRes.body.error.code === "SCREENSHOT_UNAVAILABLE" &&
        hungRes.body.error.retryable === true,
    ).toBe(true);
    expect(cdp.detach).toHaveBeenCalledWith(20, "1");

    // Healthy tab screenshot immediately after must succeed.
    const okRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_preflight_ok",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_ok_21",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 21 } },
    });
    expect(okRes?.kind === "response" && okRes.body.status === "ok").toBe(true);
  });

  it("Round 3: hung convertToBlob releases global slot, missing clip metrics fails closed, scroll-delta shifts SoM boxes, and preflight timeout never detaches replacement gen 2", async () => {
    // 1. Hung OffscreenCanvas.convertToBlob() does NOT exhaust the 2 global slots.
    let resolveBlob!: () => void;
    let blobCalls = 0;
    const fakeCtx = {
      font: "",
      textBaseline: "top",
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      save: vi.fn(),
      restore: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      strokeRect: vi.fn(),
      measureText: vi.fn((t: string) => ({ width: t.length * 7 })),
      fillText: vi.fn(),
    };
    const outBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    class HangingCanvas {
      constructor(public width: number, public height: number) {}
      getContext() {
        return fakeCtx;
      }
      async convertToBlob() {
        blobCalls += 1;
        if (blobCalls <= 2) {
          await new Promise<void>((r) => {
            resolveBlob = r;
          });
        }
        return { arrayBuffer: async () => outBytes.buffer.slice(0) };
      }
    }
    (globalThis as Record<string, unknown>).OffscreenCanvas = HangingCanvas;
    (globalThis as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({
      width: 200,
      height: 100,
      close: vi.fn(),
    }));

    const f = makeFixture(undefined, 2_000);
    for (const id of [10, 11, 12]) {
      f.tabs.set(id, { ...f.tabs.get(10)!, id });
      await f.policy.createLease({
        session: `sess_enc_${id}`,
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        tabId: id,
      });
      f.cdp.attached.set(id, "1");
    }
    const p1 = f.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_enc_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_enc_10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, format: "jpeg", maxDimension: 100 } },
    });
    const p2 = f.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_enc_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_enc_11",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 11, format: "jpeg", maxDimension: 100 } },
    });
    await new Promise<void>((r) => setTimeout(r, 20));
    expect(blobCalls).toBe(2);

    // 3rd tab screenshot MUST succeed while tab 10 & 11 are still stuck in convertToBlob()!
    const res3 = await f.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_enc_3",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_enc_12",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 12, format: "png" } },
    });
    expect(res3?.kind === "response" && res3.body.status === "ok").toBe(true);
    // Clean up pending encoders.
    resolveBlob?.();
    await Promise.allSettled([p1, p2]);

    // 2. Missing Page.getLayoutMetrics on clip/fullPage fails closed with SCREENSHOT_UNAVAILABLE.
    vi.mocked(f.cdp.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getLayoutMetrics") throw new Error("metrics failed");
      return { data: ONE_BY_ONE_PNG_BASE64 } as never;
    });
    const noMetricsRes = await f.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_no_metrics",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_enc_12",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: { tabId: 12, clip: { x: 0, y: 0, width: 100, height: 100 } },
      },
    });
    expect(
      noMetricsRes?.kind === "response" &&
        noMetricsRes.body.status === "error" &&
        noMetricsRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");

    // 3. Scroll delta shifts SoM annotation boxes when page scrolls while waiting for slot.
    const canvas = installFakeOffscreenCanvas(800, 600);
    let metricsCall = 0;
    const fScroll = makeFixture({
      getVisibleRefs: vi.fn(() => [
        {
          ref: "@e1",
          role: "button",
          name: "Go",
          frameId: "frame_root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://example.com",
          backendNodeId: 1,
          nodeId: 1,
          documentGeneration: "1",
          attachmentGeneration: "1",
          boundingBox: { x: 40, y: 200, width: 100, height: 30 },
        },
      ]),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
    });
    await fScroll.policy.createLease({
      session: "sess_sc",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fScroll.cdp.attached.set(10, "1");
    vi.mocked(fScroll.cdp.sendCommand).mockImplementation(async (_target, method) => {
      if (method === "Page.getLayoutMetrics") {
        metricsCall += 1;
        // Calls 1-2 (stable box measurement bracket): pageY=100. Call 3 (post-slot capture): pageY=150.
        return {
          cssVisualViewport: { pageX: 0, pageY: metricsCall <= 2 ? 100 : 150, zoom: 1 },
          cssContentSize: { width: 800, height: 2000 },
        } as never;
      }
      return { data: ONE_BY_ONE_PNG_BASE64 } as never;
    });
    const scrollSomRes = await fScroll.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_scroll_som",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_sc",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(scrollSomRes?.kind === "response" && scrollSomRes.body.status === "ok").toBe(true);
    // Box y shifted by (boxPageY - pageY) = (100 - 150) = -50 -> 200 - 50 = 150.
    expect(canvas.strokeRects[0]).toMatchObject({ x: 40, y: 150, w: 100, h: 30 });

    // 4. Preflight timeout with replaced attachment gen 1 -> 2 detaches ONLY gen 1 and calls onTabDetached.
    const fGen = makeFixture(undefined, 40);
    await fGen.policy.createLease({
      session: "sess_gen",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fGen.cdp.attached.set(10, "1");
    vi.mocked(fGen.targetResolver.verifyScreenshotFramePolicy).mockImplementationOnce(
      async (_tabId, sig) => {
        // Simulate replacement attachment gen 2 occurring before gen 1 times out.
        fGen.cdp.attached.set(10, "2");
        await new Promise<never>((_resolve, reject) => {
          sig?.addEventListener(
            "abort",
            () => reject(sig.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          );
        });
        return { attachmentGeneration: "1" };
      },
    );
    const genRes = await fGen.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_gen_to",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_gen",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      genRes?.kind === "response" &&
        genRes.body.status === "error" &&
        genRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    expect(fGen.cdp.detach).toHaveBeenCalledWith(10, "1");
    expect(fGen.cdp.detach).not.toHaveBeenCalledWith(10, "2");
    expect(fGen.targetResolver.onTabDetached).not.toHaveBeenCalled();
  });

  it("Round 4: real TargetResolver preserves gen 2 refs on gen 1 timeout, encode orphan holds per-tab slot, empty {} metrics fails clip/fullPage, failed optional baseline skips shift, hung updateAttachmentGeneration times out, and lock-queued screenshot preserves shared attach", async () => {
    // 1. Real TargetResolver: timed-out screenshot on gen 1 MUST NOT wipe gen 2's cached refs or reset @e1.
    const policy1 = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const cdp1 = createFakeCdpPort();
    const tabs1 = new Map<number, chrome.tabs.Tab>([
      [
        10,
        {
          id: 10,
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
        },
      ],
    ]);
    const tabsApi1: TabsApiLike = {
      get: vi.fn(async (id) => ({ ...tabs1.get(id)! })),
      query: vi.fn(async () => Array.from(tabs1.values())),
      create: vi.fn(async () => tabs1.get(10)!),
      update: vi.fn(async () => tabs1.get(10)!),
      remove: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      goBack: vi.fn(async () => {}),
      goForward: vi.fn(async () => {}),
    };
    await policy1.createLease({
      session: "sess_real_tr",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp1.attached.set(10, "1");
    let blockFirstMetrics = true;
    const realResolver = new TargetResolver({
      policy: policy1,
      debuggerTransport: cdp1,
      externalTopFrameNavigation: true,
    });
    vi.mocked(cdp1.sendCommand).mockImplementation(async (_target, method, _params, _gen, sig) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: { frame: { id: "fr_1", url: "https://example.com/" } },
        } as never;
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "ax_root",
              ignored: false,
              role: { value: "RootWebArea" },
              name: { value: "Doc" },
              childIds: ["ax_btn"],
            },
            {
              nodeId: "ax_btn",
              ignored: false,
              role: { value: "button" },
              name: { value: "Go" },
              backendDOMNodeId: 77,
              parentId: "ax_root",
            },
          ],
        } as never;
      }
      if (method === "DOM.getDocument") {
        return {
          root: { nodeId: 1, nodeType: 9, nodeName: "#document", frameId: "fr_1", children: [] },
        } as never;
      }
      if (method === "Page.getLayoutMetrics") {
        if (blockFirstMetrics) {
          blockFirstMetrics = false;
          // Replace gen 1 -> gen 2 and capture a snapshot on gen 2 while gen 1 is hanging!
          cdp1.attached.set(10, "2");
          await new Promise<never>((_resolve, reject) => {
            sig?.addEventListener(
              "abort",
              () => reject(sig.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })),
              { once: true },
            );
          });
        }
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 },
          cssContentSize: { width: 800, height: 600 },
        } as never;
      }
      return {} as never;
    });
    const h1 = new M1Handlers({
      policy: policy1,
      debuggerTransport: cdp1,
      tabsApi: tabsApi1,
      targetResolver: realResolver,
      getIdentity: () => ({ profileId: "prof_1", browserSessionId: "bs_1", instanceId: "inst_1" }),
      screenshotTimeoutMs: 40,
      screenshotOrphanCeilingMs: 40,
    });
    const gen1ShotP = h1.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_g1_to",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_real_tr",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 10));
    // While gen 1's preflight/metrics hangs, gen 2 is now live; capture snapshot on gen 2 -> @e1.
    const snap2a = await realResolver.captureSnapshot(10, "1", { interactiveOnly: true });
    expect(snap2a.visibleRefs[0]?.ref).toBe("@e1");
    const gen1ShotRes = await gen1ShotP;
    expect(
      gen1ShotRes?.kind === "response" &&
        gen1ShotRes.body.status === "error" &&
        gen1ShotRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    // Gen 2's cached refs MUST still be intact, and next snapshot MUST allocate @e2 (not @e1)!
    expect(realResolver.getVisibleRefs(10, "1")[0]?.ref).toBe("@e1");
    const snap2b = await realResolver.captureSnapshot(10, "1", { interactiveOnly: true });
    expect(snap2b.visibleRefs[0]?.ref).toBe("@e2");
    realResolver.dispose();

    // 2. Same-tab retry while hung convertToBlob() is within orphan ceiling rejects immediately.
    const encResolvers: Array<() => void> = [];
    let encCount = 0;
    const outBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    class StalledEncoderCanvas {
      constructor(public width: number, public height: number) {}
      getContext() {
        return {
          font: "",
          textBaseline: "top",
          globalAlpha: 1,
          fillStyle: "",
          strokeStyle: "",
          lineWidth: 1,
          save: vi.fn(),
          restore: vi.fn(),
          drawImage: vi.fn(),
          fillRect: vi.fn(),
          strokeRect: vi.fn(),
          measureText: vi.fn((t: string) => ({ width: t.length * 7 })),
          fillText: vi.fn(),
        };
      }
      async convertToBlob() {
        encCount += 1;
        await new Promise<void>((r) => encResolvers.push(r));
        return { arrayBuffer: async () => outBytes.buffer.slice(0) };
      }
    }
    (globalThis as Record<string, unknown>).OffscreenCanvas = StalledEncoderCanvas;
    (globalThis as Record<string, unknown>).createImageBitmap = vi.fn(async () => ({
      width: 200,
      height: 100,
      close: vi.fn(),
    }));
    const fEnc = makeFixture(undefined, 40);
    fEnc.tabs.set(11, { ...fEnc.tabs.get(10)!, id: 11 });
    await fEnc.policy.createLease({
      session: "sess_e10",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    await fEnc.policy.createLease({
      session: "sess_e11",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 11,
    });
    fEnc.cdp.attached.set(10, "1");
    fEnc.cdp.attached.set(11, "1");
    const firstEncP = fEnc.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_e10_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_e10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, format: "jpeg", maxDimension: 100 } },
    });
    await new Promise<void>((r) => setTimeout(r, 15));
    expect(encCount).toBe(1);
    // Same-tab retry while encoder is still within orphan ceiling rejects immediately.
    const retryEncRes = await fEnc.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_e10_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_e10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, format: "jpeg", maxDimension: 100 } },
    });
    expect(
      retryEncRes?.kind === "response" &&
        retryEncRes.body.status === "error" &&
        retryEncRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    expect(encCount).toBe(1);
    // Healthy other tab succeeds without global slot leak.
    const otherTabRes = await fEnc.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_e11",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_e11",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 11, format: "png" } },
    });
    expect(otherTabRes?.kind === "response" && otherTabRes.body.status === "ok").toBe(true);
    await firstEncP;
    for (const r of encResolvers) r();

    // 3. Empty {} Page.getLayoutMetrics rejects BOTH clip and fullPage with SCREENSHOT_UNAVAILABLE.
    const fEmpty = makeFixture(undefined, 200);
    await fEmpty.policy.createLease({
      session: "sess_emp",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fEmpty.cdp.attached.set(10, "1");
    vi.mocked(fEmpty.cdp.sendCommand).mockImplementation(async (_t, method) => {
      if (method === "Page.getLayoutMetrics") return {} as never;
      return { data: ONE_BY_ONE_PNG_BASE64 } as never;
    });
    const emptyClip = await fEmpty.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_emp_clip",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_emp",
      deadlineMs: 5_000,
      command: {
        tool: "browser_screenshot",
        params: { tabId: 10, clip: { x: 0, y: 0, width: 100, height: 100 } },
      },
    });
    expect(
      emptyClip?.kind === "response" &&
        emptyClip.body.status === "error" &&
        emptyClip.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    const emptyFull = await fEmpty.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_emp_full",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_emp",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, fullPage: true } },
    });
    expect(
      emptyFull?.kind === "response" &&
        emptyFull.body.status === "error" &&
        emptyFull.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");

    // 4. Failed optional scroll baseline skips delta shift cleanly (no synthetic-zero shift).
    const canvas = installFakeOffscreenCanvas(800, 600);
    let mCall = 0;
    const fNoBase = makeFixture({
      getVisibleRefs: vi.fn(() => [
        {
          ref: "@e1",
          role: "button",
          name: "Go",
          frameId: "frame_root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://example.com",
          backendNodeId: 1,
          nodeId: 1,
          documentGeneration: "1",
          attachmentGeneration: "1",
          boundingBox: { x: 40, y: 200, width: 100, height: 30 },
        },
      ]),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
    });
    await fNoBase.policy.createLease({
      session: "sess_nb",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fNoBase.cdp.attached.set(10, "1");
    vi.mocked(fNoBase.cdp.sendCommand).mockImplementation(async (_t, method) => {
      if (method === "Page.getLayoutMetrics") {
        mCall += 1;
        if (mCall === 1) throw new Error("transient scroll error");
        return { cssVisualViewport: { pageX: 0, pageY: 500, zoom: 1 } } as never;
      }
      return { data: ONE_BY_ONE_PNG_BASE64 } as never;
    });
    const noBaseRes = await fNoBase.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_no_base",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_nb",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(noBaseRes?.kind === "response" && noBaseRes.body.status === "ok").toBe(true);
    // Must stay at (40, 200), NOT shifted by synthetic (0 - 500) = -500!
    expect(canvas.strokeRects[0]).toMatchObject({ x: 40, y: 200, w: 100, h: 30 });

    // 5. Hung policy.updateAttachmentGeneration respects screenshotTimeoutMs.
    const fHangPersist = makeFixture(undefined, 40);
    await fHangPersist.policy.createLease({
      session: "sess_hp",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    let releasePersist!: () => void;
    vi.spyOn(fHangPersist.policy, "updateAttachmentGeneration").mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releasePersist = resolve;
        }),
    );
    const hangPersistRes = await fHangPersist.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_hp",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_hp",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      hangPersistRes?.kind === "response" &&
        hangPersistRes.body.status === "error" &&
        hangPersistRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    releasePersist();

    // 6. Queued annotated screenshot waiting behind another snapshot's lock does NOT detach shared debugger on timeout.
    const fQueue = makeFixture(
      {
        getVisibleRefs: vi.fn(() => []),
        captureSnapshot: vi.fn(
          async (_tabId, _docGen, _opts, sig) =>
            new Promise<never>((_resolve, reject) => {
              sig?.addEventListener(
                "abort",
                () => reject(sig.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })),
                { once: true },
              );
            }),
        ),
      },
      40,
    );
    await fQueue.policy.createLease({
      session: "sess_q",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fQueue.cdp.attached.set(10, "1");
    const snapHoldP = fQueue.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_q_snap",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_q",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    const qShotRes = await fQueue.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_q_shot",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_q",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(
      qShotRes?.kind === "response" &&
        qShotRes.body.status === "error" &&
        qShotRes.body.error.code,
    ).toBe("SCREENSHOT_UNAVAILABLE");
    expect(fQueue.cdp.detach).not.toHaveBeenCalled();
    await fQueue.handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_q_snap",
    });
    await snapHoldP;
  });

  it("Round 5: pinned ownedAttachmentGen rejects gen 1->2 during updateAttachmentGeneration, orphan ceiling spares shared active snapshot, and mid-measurement scroll does not double-apply shift", async () => {
    // 1. Old screenshot gen 1 blocked in updateAttachmentGeneration while gen 2 replaces it
    //    -> fails with STALE_ELEMENT_REF and NEVER adopts or detaches gen 2.
    const fPin = makeFixture(undefined, 200);
    await fPin.policy.createLease({
      session: "sess_pin",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    let releaseUpdate!: () => void;
    vi.spyOn(fPin.policy, "updateAttachmentGeneration").mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseUpdate = resolve;
        }),
    );
    const oldShotP = fPin.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_pin_old",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_pin",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(fPin.cdp.attached.get(10)).toBe("1");
    // Replace gen 1 -> gen 2 while gen 1 is blocked in updateAttachmentGeneration.
    fPin.cdp.attached.set(10, "2");
    releaseUpdate();
    const oldShotRes = await oldShotP;
    expect(
      oldShotRes?.kind === "response" &&
        oldShotRes.body.status === "error" &&
        oldShotRes.body.error.code,
    ).toBe("STALE_ELEMENT_REF");
    expect(fPin.cdp.detach).not.toHaveBeenCalledWith(10, "2");
    expect(fPin.targetResolver.onTabDetached).not.toHaveBeenCalled();

    // 2. Cancelled hung capture whose orphan ceiling expires while another active snapshot
    //    is running on the same tab -> frees slot & inFlightCaptureTabs without detaching.
    const fShare = makeFixture(
      {
        captureSnapshot: vi.fn(
          async (_t, _d, _o, sig) =>
            new Promise<never>((_resolve, reject) => {
              sig?.addEventListener(
                "abort",
                () => reject(sig.reason ?? Object.assign(new Error("aborted"), { name: "AbortError" })),
                { once: true },
              );
            }),
        ),
      },
      2_000,
    );
    await fShare.policy.createLease({
      session: "sess_sh",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fShare.cdp.attached.set(10, "1");
    let resolveHungCapture!: () => void;
    vi.mocked(fShare.cdp.sendCommand).mockImplementationOnce(
      async () =>
        new Promise<{ data: string }>((resolve) => {
          resolveHungCapture = () => resolve({ data: ONE_BY_ONE_PNG_BASE64 });
        }) as never,
    );
    const hungShotP = fShare.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_sh_shot",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_sh",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 10));
    const activeSnapP = fShare.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_sh_snap",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_sh",
      deadlineMs: 5_000,
      command: { tool: "browser_snapshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 5));
    await fShare.handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_sh_shot",
    });
    const hungShotRes = await hungShotP;
    expect(
      hungShotRes?.kind === "response" &&
        hungShotRes.body.status === "error" &&
        hungShotRes.body.error.code,
    ).toBe("CANCELLED");
    // Wait past orphanCeilingMs (50ms in makeFixture).
    await new Promise<void>((r) => setTimeout(r, 80));
    // Must NOT detach the active snapshot's debugger!
    expect(fShare.cdp.detach).not.toHaveBeenCalled();
    // Next screenshot on tab 10 can enter (inFlightCaptureTabs was cleared by orphan ceiling).
    const retryRes = await fShare.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_sh_retry",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_sh",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(retryRes?.kind === "response" && retryRes.body.status === "ok").toBe(true);
    await fShare.handlers.handleEnvelope({
      v: 1,
      kind: "cancel",
      clientSessionId: "cs_1",
      requestId: "r_sh_snap",
    });
    resolveHungCapture();
    await activeSnapP;

    // 3. Scroll occurring mid-measurement (before=0, after=100, retry before=100, after=100, final=100)
    //    does NOT double-apply a 100px shift!
    const canvas = installFakeOffscreenCanvas(800, 600);
    let mCalls = 0;
    const fMid = makeFixture({
      getVisibleRefs: vi.fn(() => [
        {
          ref: "@e1",
          role: "button",
          name: "Btn",
          frameId: "frame_root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://example.com",
          backendNodeId: 1,
          nodeId: 1,
          documentGeneration: "1",
          attachmentGeneration: "1",
          // Measured at final scroll pageY=100.
          boundingBox: { x: 40, y: 200, width: 100, height: 30 },
        },
      ]),
      refreshRefBoxes: vi.fn(async (_t, _d, refs) => refs),
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
    });
    await fMid.policy.createLease({
      session: "sess_mid",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    fMid.cdp.attached.set(10, "1");
    vi.mocked(fMid.cdp.sendCommand).mockImplementation(async (_t, method) => {
      if (method === "Page.getLayoutMetrics") {
        mCalls += 1;
        // Call 1 (before1): 0, Call 2 (after1): 100 (unstable!), Calls 3-5 (before2, after2, postSlot): 100.
        return { cssVisualViewport: { pageX: 0, pageY: mCalls === 1 ? 0 : 100, zoom: 1 } } as never;
      }
      return { data: ONE_BY_ONE_PNG_BASE64 } as never;
    });
    const midRes = await fMid.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_mid",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_mid",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(midRes?.kind === "response" && midRes.body.status === "ok").toBe(true);
    // Stable retry measured at pageY=100 and captured at pageY=100 -> box stays at (40, 200), NO double shift!
    expect(canvas.strokeRects[0]).toMatchObject({ x: 40, y: 200, w: 100, h: 30 });
  });

  it("Round 10: filterLiveRefs removes refs retired mid-capture before SoM annotation encoding", async () => {
    const canvas = installFakeOffscreenCanvas(800, 600);
    const refA: ElementRefEntry = {
      ref: "@e1",
      role: "button",
      name: "Keep",
      frameId: "frame_root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://example.com",
      backendNodeId: 1,
      nodeId: 1,
      documentGeneration: "1",
      attachmentGeneration: "1",
      boundingBox: { x: 10, y: 20, width: 80, height: 24 },
    };
    const refB: ElementRefEntry = {
      ref: "@e2",
      role: "button",
      name: "Retired",
      frameId: "frame_child",
      sessionId: "sess_child",
      sessionIncarnation: 1,
      origin: "https://example.com",
      backendNodeId: 2,
      nodeId: 2,
      documentGeneration: "1",
      attachmentGeneration: "1",
      boundingBox: { x: 120, y: 20, width: 80, height: 24 },
    };
    let captureReturned = false;
    const filterLiveRefs = vi.fn((_t: number, _d: string, refs: ReadonlyArray<ElementRefEntry>) =>
      captureReturned ? refs.filter((r) => r.ref !== "@e2") : [...refs],
    );
    const f = makeFixture({
      getVisibleRefs: vi.fn(() => [refA, refB]),
      refreshRefBoxes: vi.fn(async (_t, _d, refs) => refs),
      filterLiveRefs,
      getLayoutMetrics: vi.fn(async () => ({
        devicePixelRatio: 1,
        viewportWidth: 800,
        viewportHeight: 600,
      })),
    });
    await f.policy.createLease({
      session: "sess_r10",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    f.cdp.attached.set(10, "1");
    vi.mocked(f.cdp.sendCommand).mockImplementation(async (_t, method) => {
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1 } } as never;
      }
      if (method === "Page.captureScreenshot") {
        captureReturned = true;
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const res = await f.handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r10_filter",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r10",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(res?.kind === "response" && res.body.status === "ok").toBe(true);
    expect(filterLiveRefs).toHaveBeenCalledWith(10, "1", [refA, refB]);
    // 1 surviving annotation draws 3 strokeRects (white halo, colored border, badge border);
    // if @e2 were not filtered, there would be 6.
    expect(canvas.strokeRects).toHaveLength(3);
    expect(canvas.strokeRects[0]).toMatchObject({ x: 10, y: 20, w: 80, h: 24 });
    expect(canvas.fillTexts.map((t) => t.text)).toEqual(["@e1"]);
  });

  it("Round 11: real TargetResolver excludes a ref retired during screenshot capture from SoM annotations", async () => {
    const canvas = installFakeOffscreenCanvas(800, 600);
    const { policy, cdp, tabsApi } = makeFixture();
    await policy.createLease({
      session: "sess_r11_real",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp.attached.set(10, "1");

    const listeners = new Set<Parameters<typeof cdp.onEvent>[0]>();
    cdp.onEvent = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const realWithListener = new TargetResolver({
      policy,
      debuggerTransport: cdp,
      externalTopFrameNavigation: true,
    });

    vi.mocked(cdp.sendCommand).mockImplementation(async (_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "fr_root", url: "https://example.com/" },
            childFrames: [{ frame: { id: "fr_child", parentId: "fr_root", url: "https://example.com/c", loaderId: "C1" } }],
          },
        } as never;
      }
      if (method === "DOM.getDocument") {
        return {
          root: { nodeId: 1, nodeType: 9, nodeName: "#document", frameId: "fr_root", children: [] },
        } as never;
      }
      if (method === "Accessibility.getFullAXTree") {
        if ((params as { frameId?: string } | undefined)?.frameId === "fr_child") {
          return {
            nodes: [
              {
                nodeId: "ax_child_btn",
                ignored: false,
                role: { value: "button" },
                name: { value: "ChildGo" },
                frameId: "fr_child",
                backendDOMNodeId: 88,
              },
            ],
          } as never;
        }
        return {
          nodes: [
            {
              nodeId: "ax_root",
              ignored: false,
              role: { value: "RootWebArea" },
              name: { value: "Doc" },
              childIds: ["ax_root_btn"],
            },
            {
              nodeId: "ax_root_btn",
              ignored: false,
              role: { value: "button" },
              name: { value: "RootGo" },
              backendDOMNodeId: 77,
              parentId: "ax_root",
            },
          ],
        } as never;
      }
      if (method === "DOM.getBoxModel") {
        const bId = (params as { backendNodeId?: number } | undefined)?.backendNodeId;
        if (bId === 88) {
          return { model: { content: [120, 20, 200, 20, 200, 44, 120, 44] } } as never;
        }
        return { model: { content: [10, 20, 90, 20, 90, 44, 10, 44] } } as never;
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1, scale: 1, clientWidth: 800, clientHeight: 600 },
        } as never;
      }
      if (method === "Runtime.evaluate") {
        if (typeof (params as { expression?: string } | undefined)?.expression === "string" &&
            (params as { expression: string }).expression.includes("devicePixelRatio")) {
          return { result: { value: 1 } } as never;
        }
        return { result: { value: { url: "https://example.com/", title: "Doc" } } } as never;
      }
      if (method === "Page.captureScreenshot") {
        // Retire only the child frame ref while Page.captureScreenshot is in flight.
        for (const listener of listeners) {
          listener({
            source: { tabId: 10 },
            method: "Page.frameNavigated",
            params: {
              frame: { id: "fr_child", parentId: "fr_root", url: "https://example.com/c-nav", loaderId: "C2" },
            },
          });
        }
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const realHandlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: realWithListener,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => Date.now(),
    });

    const snap = await realWithListener.captureSnapshot(10, "1");
    expect(snap.visibleRefs.map((r) => r.ref)).toEqual(["@e1", "@e2"]);

    const res = await realHandlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r11_real_ss",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r11_real",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(res?.kind === "response" && res.body.status === "ok").toBe(true);
    // Only @e1 (root frame) survives; @e2 (fr_child) was retired mid-capture and excluded before encoding.
    expect(canvas.fillTexts.map((t) => t.text)).toEqual(["@e1"]);
    expect(canvas.strokeRects).toHaveLength(3);
    realWithListener.dispose();
  });

  it("Round 17: handleScreenshot encodes SoM box on unchanged hierarchy and omits stale SoM box when ancestor X becomes OOPIF mid-capture while keeping valid ref", async () => {
    const canvas = installFakeOffscreenCanvas(800, 600);
    const { policy, cdp, tabsApi } = makeFixture();
    await policy.createLease({
      session: "sess_r17_geom",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp.attached.set(10, "1");

    const listeners = new Set<Parameters<typeof cdp.onEvent>[0]>();
    cdp.onEvent = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const resolver = new TargetResolver({
      policy,
      debuggerTransport: cdp,
      externalTopFrameNavigation: true,
    });

    let switchAncestorOnCapture = false;
    vi.mocked(cdp.sendCommand).mockImplementation(async (target, method, params) => {
      if (target.sessionId === "sess_r17_c") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "fr_c", parentId: "fr_p", url: "https://child.example.com/c" } } } as never;
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } } as never;
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "ax_c",
                role: { value: "button" },
                name: { value: "ChildBtn" },
                frameId: "fr_c",
                backendDOMNodeId: 1701,
              },
            ],
          } as never;
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [10, 10, 60, 10, 60, 34, 10, 34] } } as never;
        }
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 400, clientHeight: 300 },
            cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1, scale: 1 },
          } as never;
        }
        return {} as never;
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "fr_root", url: "https://example.com/" },
            childFrames: [
              {
                frame: { id: "fr_x", parentId: "fr_root", url: "https://example.com/x" },
                childFrames: [
                  {
                    frame: { id: "fr_p", parentId: "fr_x", url: "https://example.com/p" },
                    childFrames: [{ frame: { id: "fr_c", parentId: "fr_p", url: "https://child.example.com/c" } }],
                  },
                ],
              },
            ],
          },
        } as never;
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            frameId: "fr_root",
            children: [
              {
                nodeId: 2,
                backendNodeId: 1710,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "fr_x",
                contentDocument: {
                  nodeId: 3,
                  nodeType: 9,
                  nodeName: "#document",
                  children: [
                    {
                      nodeId: 4,
                      backendNodeId: 1711,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      frameId: "fr_p",
                      contentDocument: {
                        nodeId: 5,
                        nodeType: 9,
                        nodeName: "#document",
                        children: [{ nodeId: 6, backendNodeId: 1712, nodeType: 1, nodeName: "IFRAME", frameId: "fr_c" }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        } as never;
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } } as never;
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] } as never;
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1, scale: 1, clientWidth: 800, clientHeight: 600 },
        } as never;
      }
      if (method === "Runtime.evaluate") {
        if (
          typeof (params as { expression?: string } | undefined)?.expression === "string" &&
          (params as { expression: string }).expression.includes("devicePixelRatio")
        ) {
          return { result: { value: 1 } } as never;
        }
        return { result: { value: { url: "https://example.com/", title: "Doc" } } } as never;
      }
      if (method === "Page.captureScreenshot") {
        if (switchAncestorOnCapture) {
          // Switch intervening same-process ancestor fr_x to an allowed OOPIF mid-capture.
          for (const listener of listeners) {
            listener({
              source: { tabId: 10 },
              method: "Target.attachedToTarget",
              params: {
                sessionId: "sess_fr_x_oopif",
                targetInfo: { targetId: "fr_x", type: "iframe", url: "https://other.example.com/x" },
              },
            });
          }
        }
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const realHandlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: resolver,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => Date.now(),
    });

    await resolver.ensureTabPrepared(10);
    for (const listener of listeners) {
      listener({
        source: { tabId: 10 },
        method: "Target.attachedToTarget",
        params: {
          sessionId: "sess_r17_c",
          targetInfo: { targetId: "fr_c", type: "iframe", url: "https://child.example.com/c" },
        },
      });
    }
    const snap = await resolver.captureSnapshot(10, "1");
    const cRef = snap.visibleRefs.find((r) => r.frameId === "fr_c")!;
    expect(cRef.boundingBox).toBeDefined();

    // Positive encoding control: unchanged hierarchy encodes the SoM box.
    const controlRes = await realHandlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r17_geom_ss_ctrl",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r17_geom",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(controlRes?.kind === "response" && controlRes.body.status === "ok").toBe(true);
    expect(canvas.fillTexts).toHaveLength(1);
    expect(canvas.fillTexts[0]?.text).toBe(cRef.ref);
    expect(canvas.strokeRects).toHaveLength(3);

    // Clear recorded draws, then switch ancestor fr_x to an OOPIF during capture.
    canvas.fillTexts.length = 0;
    canvas.strokeRects.length = 0;
    switchAncestorOnCapture = true;

    const res = await realHandlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r17_geom_ss",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r17_geom",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10, annotate: true } },
    });
    expect(res?.kind === "response" && res.body.status === "ok").toBe(true);
    // Stale SoM box omitted before encoding while valid ref stays resolvable in TargetResolver.
    expect(canvas.fillTexts).toEqual([]);
    expect(canvas.strokeRects).toEqual([]);
    expect(
      resolver.resolveRefTarget(
        10,
        { type: "ref", ref: cRef.ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      ).ref,
    ).toBe(cRef.ref);
    resolver.dispose();
  });

  it("Round 18: protected-to-safe child nav mid-capture rejects handleScreenshot with retryable SCREENSHOT_UNAVAILABLE via protectedObservationRevision", async () => {
    installFakeOffscreenCanvas(800, 600);
    const { policy, cdp, tabsApi } = makeFixture();
    await policy.createLease({
      session: "sess_r18_obs",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp.attached.set(10, "1");

    const listeners = new Set<Parameters<typeof cdp.onEvent>[0]>();
    cdp.onEvent = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    const resolver = new TargetResolver({
      policy,
      debuggerTransport: cdp,
      externalTopFrameNavigation: true,
    });

    let childUrl = "https://child.example.com/initial";
    let flickerProtectedOnCapture = true;
    vi.mocked(cdp.sendCommand).mockImplementation(async (target, method) => {
      if (target.sessionId === "sess_r18_c") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "fr_r18_c", parentId: "fr_root", url: childUrl } } } as never;
        }
        return {} as never;
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "fr_root", url: "https://example.com/" },
            childFrames: [{ frame: { id: "fr_r18_c", parentId: "fr_root", url: childUrl } }],
          },
        } as never;
      }
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1, scale: 1, clientWidth: 800, clientHeight: 600 },
        } as never;
      }
      if (method === "Page.captureScreenshot") {
        if (flickerProtectedOnCapture) {
          flickerProtectedOnCapture = false;
          childUrl = "https://child.example.com/safe";
          for (const listener of listeners) {
            listener({
              source: { tabId: 10, sessionId: "sess_r18_c" },
              method: "Page.frameNavigated",
              params: {
                frame: { id: "fr_r18_c", parentId: "fr_root", url: "chrome-extension://own-ext-id/secret.html" },
              },
            });
          }
          for (const listener of listeners) {
            listener({
              source: { tabId: 10, sessionId: "sess_r18_c" },
              method: "Page.frameNavigated",
              params: {
                frame: { id: "fr_r18_c", parentId: "fr_root", url: childUrl },
              },
            });
          }
        }
        return { data: ONE_BY_ONE_PNG_BASE64 } as never;
      }
      return {} as never;
    });

    const realHandlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi,
      targetResolver: resolver,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
      now: () => Date.now(),
    });

    await resolver.ensureTabPrepared(10);
    for (const listener of listeners) {
      listener({
        source: { tabId: 10 },
        method: "Target.attachedToTarget",
        params: {
          sessionId: "sess_r18_c",
          targetInfo: { targetId: "fr_r18_c", type: "iframe", url: childUrl },
        },
      });
    }

    const r1 = await realHandlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r18_obs_1",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r18_obs",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(resolver.hasProtectedFrames(10)).toBe(false);
    expect(r1?.kind === "response" && r1.body.status === "error").toBe(true);
    if (r1?.kind === "response" && r1.body.status === "error") {
      expect(r1.body.error.code).toBe("SCREENSHOT_UNAVAILABLE");
      expect(r1.body.error.retryable).toBe(true);
    }

    // Subsequent independent screenshot succeeds cleanly.
    const r2 = await realHandlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r18_obs_2",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r18_obs",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(r2?.kind === "response" && r2.body.status === "ok").toBe(true);
    resolver.dispose();
  });

  it("M3: captures protectedObservationRevision BEFORE verifyScreenshotFramePolicy, routes detaches via AttachmentCoordinator, and releases global permit on modal dialog without detaching", async () => {
    const { policy, cdp, tabs, targetResolver } = makeFixture(undefined, 80);
    await policy.createLease({
      session: "sess_m3",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp.attached.set(10, "1");

    let obsRev = 0;
    vi.mocked(targetResolver.getProtectedObservationRevision).mockImplementation(() => obsRev);
    vi.mocked(targetResolver.verifyScreenshotFramePolicy).mockImplementationOnce(async () => {
      // Simulate protected observation flickering during preflight itself.
      obsRev += 1;
      return { attachmentGeneration: "1" };
    });

    const detachTab = vi.fn(async () => true);
    const registerUser = vi.fn(() => ({
      id: "tok_1",
      tabId: 10,
      kind: "screenshot" as const,
      physicalAttachId: "phys_10",
      release: vi.fn(),
    }));
    let dialogActive = false;
    const dialogListeners = new Set<(e: { tabId: number; physicalAttachId: string; dialogGeneration: string; info: { dialogGeneration: string; dialogType: "alert"; hasBrowserHandler: false; message: { origin: string; boundary: string; content: string }; url: string }; openedSeq: number }) => void>();

    const attachmentCoordinator = {
      getReadiness: () => "fully_prepared" as const,
      getPhysicalAttachId: () => "phys_10",
      getAttachmentGeneration: () => "1",
      attachOnly: vi.fn(),
      ensureDialogObservable: vi.fn(),
      ensureFullyPrepared: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab,
      emergencyDetachAll: vi.fn(async () => {}),
      registerUser,
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };
    const dialogCoordinator = {
      getActiveDialog: () =>
        dialogActive
          ? {
              tabId: 10,
              physicalAttachId: "phys_10",
              dialogGeneration: "9",
              state: "open" as const,
              info: {
                dialogGeneration: "9",
                dialogType: "alert" as const,
                hasBrowserHandler: false,
                message: {
                  origin: "https://example.com",
                  boundary: "agy-untrusted-0000000000000000",
                  content: "Hi",
                },
                url: "https://example.com/",
              },
              originatingOriginAllowed: true,
              openedSeq: 1,
            }
          : undefined,
      getDialogInfoForRequester: () => null,
      listActiveDialogsForRequester: () => [],
      hasActiveDialog: () => dialogActive,
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: (_tabId: number, cb: (e: { tabId: number; physicalAttachId: string; dialogGeneration: string; info: { dialogGeneration: string; dialogType: "alert"; hasBrowserHandler: false; message: { origin: string; boundary: string; content: string }; url: string }; openedSeq: number }) => void) => {
        dialogListeners.add(cb);
        return () => dialogListeners.delete(cb);
      },
      onPhysicalAttach: vi.fn(),
      onPhysicalDetach: vi.fn(),
      adoptPersistedDialog: vi.fn(async () => undefined),
    };

    const { createTabScheduler } = await import("../tab-scheduler.js");
    const tabScheduler = createTabScheduler({
      cdp,
      attachmentCoordinator,
      dialogCoordinator,
    });

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi: {
        get: vi.fn(async (id) => ({ ...tabs.get(id)! })),
        query: vi.fn(async () => Array.from(tabs.values())),
        create: vi.fn(async () => tabs.get(10)!),
        update: vi.fn(async () => tabs.get(10)!),
        remove: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
        goBack: vi.fn(async () => {}),
        goForward: vi.fn(async () => {}),
      },
      targetResolver,
      attachmentCoordinator,
      dialogCoordinator,
      tabScheduler,
      screenshotTimeoutMs: 80,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    // 1. Protected obs revision bump DURING verifyScreenshotFramePolicy must refuse screenshot.
    const rPreflight = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m3_obs_preflight",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m3",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      rPreflight?.kind === "response" &&
        rPreflight.body.status === "error" &&
        rPreflight.body.error.code === "SCREENSHOT_UNAVAILABLE" &&
        rPreflight.body.error.retryable === true,
    ).toBe(true);

    // 2. Dialog opening mid-capture fails fast with dialog_active and does NOT detach modal tab.
    vi.mocked(cdp.sendCommand).mockImplementationOnce(() => new Promise(() => {}));
    const midCapturePromise = handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m3_modal",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m3",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    await new Promise<void>((r) => setTimeout(r, 15));
    dialogActive = true;
    for (const listener of dialogListeners) {
      listener({
        tabId: 10,
        physicalAttachId: "phys_10",
        dialogGeneration: "9",
        info: {
          dialogGeneration: "9",
          dialogType: "alert",
          hasBrowserHandler: false,
          message: {
            origin: "https://example.com",
            boundary: "agy-untrusted-0000000000000000",
            content: "Hi",
          },
          url: "https://example.com/",
        },
        openedSeq: 1,
      });
    }
    const modalRes = await midCapturePromise;
    expect(modalRes?.kind === "response" && modalRes.body.status === "error").toBe(true);
    if (modalRes?.kind === "response" && modalRes.body.status === "error") {
      expect(modalRes.body.error.code).toBe("CDP_COMMAND_FAILED");
      expect(modalRes.body.error.outcome).toBe("not_started");
      expect(modalRes.body.error.retryable).toBe(true);
      expect(modalRes.body.error.details).toEqual({
        reason: "dialog_active",
        dialogGeneration: "9",
      });
    }
    await new Promise<void>((r) => setTimeout(r, 110));
    expect(detachTab).not.toHaveBeenCalled();
    expect(cdp.detach).not.toHaveBeenCalled();
  });

  it("R11: skips wasAlreadyAttached fast path and routes through attachOnly when getPhysicalAttachId exists and returns undefined", async () => {
    const { policy, cdp, tabs, targetResolver } = makeFixture(undefined, 80);
    await policy.createLease({
      session: "sess_r11",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    cdp.attached.set(10, "1");
    // Provide getPhysicalAttachId returning undefined while coordGen === transportGen === "1".
    (cdp as { getPhysicalAttachId?: (tabId: number) => string | undefined }).getPhysicalAttachId =
      () => undefined;

    const attachOnly = vi.fn(async () => ({
      physicalAttachId: "phys_10_real",
      attachmentGeneration: "1",
    }));
    const attachmentCoordinator = {
      getReadiness: () => "fully_prepared" as const,
      getPhysicalAttachId: () => "phys_10_real",
      getAttachmentGeneration: () => "1",
      attachOnly,
      ensureDialogObservable: vi.fn(),
      ensureFullyPrepared: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => {}),
      registerUser: vi.fn(() => ({
        id: "tok_r11",
        tabId: 10,
        kind: "read" as const,
        physicalAttachId: "phys_10_real",
        release: vi.fn(),
      })),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };

    const handlers = new M1Handlers({
      policy,
      debuggerTransport: cdp,
      tabsApi: {
        get: vi.fn(async (id) => ({ ...tabs.get(id)! })),
        query: vi.fn(async () => Array.from(tabs.values())),
        create: vi.fn(async () => tabs.get(10)!),
        update: vi.fn(async () => tabs.get(10)!),
        remove: vi.fn(async () => {}),
        goBack: vi.fn(async () => {}),
        goForward: vi.fn(async () => {}),
        reload: vi.fn(async () => {}),
      },
      targetResolver,
      attachmentCoordinator,
      getIdentity: () => ({
        profileId: "prof_1",
        browserSessionId: "bs_1",
        instanceId: "inst_1",
      }),
    });

    await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_r11_phys_undef",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_r11",
      deadlineMs: 5_000,
      command: { tool: "browser_read_text", params: { tabId: 10 } },
    });
    expect(attachOnly).toHaveBeenCalledTimes(1);
  });

  it("M5: handleScreenshot baselines documentGeneration after ensureAttachedForRead while fencing bumps during preflight and capture", async () => {
    const { policy, cdp, targetResolver, handlers } = makeFixture();
    await policy.createLease({
      session: "sess_m5_shot",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    const preAttachDocGen = policy.getDocumentGeneration(10);
    const events: string[] = [];
    const origGetDocGen = policy.getDocumentGeneration.bind(policy);
    const getDocGenSpy = vi.spyOn(policy, "getDocumentGeneration").mockImplementation((tabId) => {
      const gen = origGetDocGen(tabId);
      events.push(`getDocGen:${gen}`);
      return gen;
    });
    vi.mocked(targetResolver.getTabNavRevision).mockImplementation(() => {
      events.push("getNavRev:0");
      return 0;
    });

    // 1. Document generation bump during initial attach succeeds with the post-attach documentGeneration.
    let expectedPostAttachDocGen = preAttachDocGen;
    vi.mocked(cdp.attach).mockImplementationOnce(async (tabId: number) => {
      expectedPostAttachDocGen = await policy.bumpDocumentGeneration(tabId);
      events.push(`attach_bumped:${expectedPostAttachDocGen}`);
      cdp.attached.set(tabId, "1");
      return "1";
    });
    const okRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m5_attach_bump",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m5_shot",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(okRes?.kind === "response" && okRes.body.status === "ok").toBe(true);
    expect(expectedPostAttachDocGen).not.toBe(preAttachDocGen);
    const attachIdx = events.indexOf(`attach_bumped:${expectedPostAttachDocGen}`);
    expect(attachIdx).toBeGreaterThanOrEqual(0);
    expect(events[attachIdx + 1]).toBe(`getDocGen:${expectedPostAttachDocGen}`);
    expect(events[attachIdx + 2]).toBe("getNavRev:0");
    getDocGenSpy.mockRestore();

    // 2. Document generation bump during verifyScreenshotFramePolicy still throws STALE_ELEMENT_REF.
    vi.mocked(targetResolver.verifyScreenshotFramePolicy).mockImplementationOnce(async (tabId: number) => {
      await policy.bumpDocumentGeneration(tabId);
      return { attachmentGeneration: "1" };
    });
    const preflightBumpRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m5_preflight_bump",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m5_shot",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(
      preflightBumpRes?.kind === "response" &&
        preflightBumpRes.body.status === "error" &&
        preflightBumpRes.body.error.code === "STALE_ELEMENT_REF",
    ).toBe(true);

    // 3. Document generation bump during Page.captureScreenshot still throws STALE_ELEMENT_REF.
    const sendSpy = cdp.sendCommand as unknown as ReturnType<typeof vi.fn>;
    const defaultSend = sendSpy.getMockImplementation() as
      | ((...args: unknown[]) => unknown)
      | undefined;
    sendSpy.mockImplementation(async (target: unknown, method: string, params: unknown, gen: unknown, signal: unknown) => {
      if (method === "Page.captureScreenshot") {
        await policy.bumpDocumentGeneration(10);
        return { data: ONE_BY_ONE_PNG_BASE64 };
      }
      return defaultSend ? defaultSend(target, method, params, gen, signal) : {};
    });
    const captureBumpRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m5_capture_bump",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m5_shot",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    if (defaultSend) sendSpy.mockImplementation(defaultSend);
    expect(
      captureBumpRes?.kind === "response" &&
        captureBumpRes.body.status === "error" &&
        captureBumpRes.body.error.code === "STALE_ELEMENT_REF",
    ).toBe(true);
  });

  it("M5-R2: handleScreenshot fences tabNavRevision-only drift during preflight and capture with STALE_ELEMENT_REF", async () => {
    const { policy, cdp, targetResolver, handlers } = makeFixture();
    await policy.createLease({
      session: "sess_m5_r2_nav_rev",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      tabId: 10,
    });
    const initialDocGen = policy.getDocumentGeneration(10);
    const sendSpy = cdp.sendCommand as unknown as ReturnType<typeof vi.fn>;
    const countCaptureCalls = () =>
      sendSpy.mock.calls.filter((call) => call[1] === "Page.captureScreenshot").length;
    let navRev = 0;
    vi.mocked(targetResolver.getTabNavRevision).mockImplementation(() => navRev);

    // 1. tabNavRevision-only bump during verifyScreenshotFramePolicy throws STALE_ELEMENT_REF.
    vi.mocked(targetResolver.verifyScreenshotFramePolicy).mockImplementationOnce(async () => {
      navRev += 1;
      return { attachmentGeneration: "1" };
    });
    const preflightNavRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m5_r2_preflight_nav",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m5_r2_nav_rev",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    expect(countCaptureCalls()).toBe(0);
    expect(policy.getDocumentGeneration(10)).toBe(initialDocGen);
    expect(
      preflightNavRes?.kind === "response" &&
        preflightNavRes.body.status === "error" &&
        preflightNavRes.body.error.code === "STALE_ELEMENT_REF",
    ).toBe(true);

    // 2. tabNavRevision-only bump during Page.captureScreenshot throws STALE_ELEMENT_REF.
    const defaultSend = sendSpy.getMockImplementation() as
      | ((...args: unknown[]) => unknown)
      | undefined;
    sendSpy.mockImplementation(
      async (target: unknown, method: string, params: unknown, gen: unknown, signal: unknown) => {
        if (method === "Page.captureScreenshot") {
          navRev += 1;
          return { data: ONE_BY_ONE_PNG_BASE64 };
        }
        return defaultSend ? defaultSend(target, method, params, gen, signal) : {};
      },
    );
    const captureNavRes = await handlers.handleEnvelope({
      v: 1,
      kind: "request",
      id: "r_m5_r2_capture_nav",
      clientSessionId: "cs_1",
      connectionId: "conn_1",
      session: "sess_m5_r2_nav_rev",
      deadlineMs: 5_000,
      command: { tool: "browser_screenshot", params: { tabId: 10 } },
    });
    if (defaultSend) sendSpy.mockImplementation(defaultSend);
    expect(countCaptureCalls()).toBe(1);
    expect(policy.getDocumentGeneration(10)).toBe(initialDocGen);
    expect(
      captureNavRes?.kind === "response" &&
        captureNavRes.body.status === "error" &&
        captureNavRes.body.error.code === "STALE_ELEMENT_REF",
    ).toBe(true);
  });
});
