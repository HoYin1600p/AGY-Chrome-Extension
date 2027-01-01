import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type {
  CdpEventListener,
  CdpEventPayload,
  CdpPort,
  StorageSessionLike,
} from "../debugger-transport.js";
import { MinPolicy, PolicyError, makeProtocolError } from "../min-policy.js";
import { createUntrustedBoundary, utf8ByteLength, wrapUntrustedContent } from "../provenance.js";
import { defaultRedactor } from "../redactor.js";
import {
  MAX_READ_TEXT_BYTES,
  MAX_SNAPSHOT_CONTENT_BYTES,
  REF_COUNTERS_STORAGE_KEY,
  TargetResolver,
  buildTextWaitExpression,
  mapQuadPoint,
} from "../target-resolver.js";

const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const ORIGIN_A = "http://127.0.0.1:41001";
const ORIGIN_B = "http://127.0.0.1:41002";

interface RecordedCommand {
  target: chrome.debugger.DebuggerSession;
  method: string;
  params?: Record<string, unknown>;
}

function createMemoryStorage(): StorageSessionLike {
  const map = new Map<string, unknown>();
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (map.has(keys)) out[keys] = map.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (map.has(k)) out[k] = map.get(k);
        }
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

function createFakeCdpPort(
  handler: (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: string,
    signal?: AbortSignal,
  ) => Promise<unknown> | unknown,
) {
  let nextGen = 1;
  const attached = new Map<number, string>();
  const userDetached = new Set<number>();
  const eventListeners = new Set<CdpEventListener>();
  const commands: RecordedCommand[] = [];

  const port: CdpPort = {
    attach: vi.fn(async (tabId: number) => {
      if (!attached.has(tabId)) {
        attached.set(tabId, String(nextGen++));
      }
      return attached.get(tabId)!;
    }),
    detach: vi.fn(async (tabId: number, expectedAttachmentGeneration?: string) => {
      if (
        expectedAttachmentGeneration !== undefined &&
        attached.get(tabId) !== expectedAttachmentGeneration
      ) {
        return;
      }
      attached.delete(tabId);
    }),
    sendCommand: vi.fn(
      async (
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>,
        expectedAttachmentGeneration?: string,
        signal?: AbortSignal,
      ): Promise<unknown> => {
        commands.push({ target, method, params });
        return handler(target, method, params, expectedAttachmentGeneration, signal);
      },
    ) as unknown as CdpPort["sendCommand"],
    getTargets: vi.fn(async () => []),
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    onDetach() {
      return () => {};
    },
    getAttachmentGeneration(tabId) {
      return attached.get(tabId);
    },
    isAttached(tabId) {
      return attached.has(tabId);
    },
    isUserDetached(tabId) {
      return userDetached.has(tabId);
    },
    clearLocalAttachment(tabId) {
      attached.delete(tabId);
    },
  };

  return {
    port,
    commands,
    userDetached,
    emitEvent(payload: CdpEventPayload) {
      for (const listener of eventListeners) listener(payload);
    },
    bumpAttachment(tabId: number) {
      const gen = String(nextGen++);
      attached.set(tabId, gen);
      return gen;
    },
  };
}

function fixedRandomHex(seq: string[]): (bytes?: number) => string {
  let idx = 0;
  return () => seq[idx++ % seq.length]!;
}

describe("provenance", () => {
  it("creates unique lowercase boundaries matching agy-untrusted-<16 hex>", () => {
    const boundary = createUntrustedBoundary(() => "ABCDEF0123456789");
    expect(boundary).toBe("agy-untrusted-abcdef0123456789");

    const randBoundary = createUntrustedBoundary();
    expect(randBoundary).toMatch(/^agy-untrusted-[0-9a-f]{16}$/);
  });

  it("sanitizes unpaired surrogates, normalizes origin, and truncates on UTF-8 scalar boundaries", () => {
    const wrapped = wrapUntrustedContent(
      `${ORIGIN_A}/page?foo=bar`,
      "A😀B\uD800C",
      { maxBytes: 4, randomHex: () => "0123456789abcdef" },
    );
    // "A" (1 byte) + "😀" (4 bytes = 5 > 4) => truncates cleanly before emoji!
    expect(wrapped.content).toEqual({
      origin: ORIGIN_A,
      boundary: "agy-untrusted-0123456789abcdef",
      content: "A",
    });
    expect(wrapped.truncated).toBe(true);
    expect(wrapped.byteLength).toBe(1);

    const exact = wrapUntrustedContent("not-a-url", "A😀\uD800", {
      maxBytes: 8,
      randomHex: () => "fedcba9876543210",
    });
    // "A" (1) + "😀" (4) + U+FFFD (3) = 8 bytes exact
    expect(exact.content.origin).toBe("opaque");
    expect(exact.content.content).toBe("A😀\uFFFD");
    expect(exact.truncated).toBe(false);
    expect(exact.byteLength).toBe(8);
  });
});

describe("TargetResolver", () => {
  it("maps OOPIF flattened sessions and projects coordinates with bilinear mapQuadPoint", async () => {
    // Verify pure mapQuadPoint bilinear math directly.
    const quad = [100, 50, 300, 50, 310, 250, 90, 250];
    expect(mapQuadPoint(quad, 0, 0)).toEqual({ x: 100, y: 50 });
    expect(mapQuadPoint(quad, 1, 0)).toEqual({ x: 300, y: 50 });
    expect(mapQuadPoint(quad, 0.5, 0.5)).toEqual({ x: 200, y: 150 });

    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-b") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-b", parentId: "frame-root", url: `${ORIGIN_B}/frame.html` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "b-root",
                role: { value: "RootWebArea" },
                name: { value: "Child Frame" },
                frameId: "frame-b",
                childIds: ["b-btn"],
              },
              {
                nodeId: "b-btn",
                role: { value: "button" },
                name: { value: "OOPIF Button" },
                frameId: "frame-b",
                backendDOMNodeId: 202,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 202) {
          // Local 100x40 button at (50, 60) inside a 200x200 child viewport.
          return {
            model: {
              content: [50, 60, 150, 60, 150, 100, 50, 100],
              border: [50, 60, 150, 60, 150, 100, 50, 100],
            },
          };
        }
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 200, clientHeight: 200 } };
        }
        return {};
      }

      // Root session
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "frame-root", url: `${ORIGIN_A}/oopif.html` },
            childFrames: [{ frame: { id: "frame-b", parentId: "frame-root", url: `${ORIGIN_B}/frame.html` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/oopif.html`, title: "OOPIF Host" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 10,
                backendNodeId: 110,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "frame-b",
                attributes: ["id", "oopif-frame", "src", `${ORIGIN_B}/frame.html`],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 110) {
        // Iframe quad scaled 2x and shifted to (100, 50) in root viewport.
        return {
          model: {
            content: [100, 50, 500, 50, 500, 450, 100, 450],
            border: [100, 50, 500, 50, 500, 450, 100, 450],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r-root",
              role: { value: "RootWebArea" },
              name: { value: "OOPIF Host" },
              frameId: "frame-root",
              childIds: ["r-btn"],
            },
            {
              nodeId: "r-btn",
              role: { value: "button" },
              name: { value: "Root Button" },
              frameId: "frame-root",
              backendDOMNodeId: 101,
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 101) {
        return { model: { border: [10, 20, 90, 20, 90, 50, 10, 50], content: [10, 20, 90, 20, 90, 50, 10, 50] } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      randomHex: fixedRandomHex(["1111222233334444"]),
    });

    fake.emitEvent({
      source: { tabId: 7 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-b",
        targetInfo: { targetId: "frame-b", type: "iframe", url: `${ORIGIN_B}/frame.html` },
      },
    });

    const { snapshot, visibleRefs } = await resolver.captureSnapshot(7, "1");
    expect(snapshot.content.origin).toBe(ORIGIN_A);
    expect(snapshot.content.boundary).toBe("agy-untrusted-1111222233334444");
    expect(snapshot.refs.map((r) => ({ ref: r.ref, origin: r.origin, frameId: r.frameId }))).toEqual([
      { ref: "@e1", origin: ORIGIN_A, frameId: "frame-root" },
      { ref: "@e2", origin: ORIGIN_B, frameId: "frame-b" },
    ]);

    const oopifRef = visibleRefs.find((r) => r.ref === "@e2")!;
    expect(oopifRef.sessionId).toBe("sess-b");
    // Local (50,60)-(150,100) in 200x200 viewport mapped into [100,50..500,450] (2x scale):
    // x = 100 + (50/200)*400 = 200, y = 50 + (60/200)*400 = 170
    // width = (100/200)*400 = 200, height = (40/200)*400 = 80
    expect(oopifRef.boundingBox).toEqual({ x: 200, y: 170, width: 200, height: 80 });

    // ensureTabPrepared is idempotent per attachmentGeneration and recursive on allowed child sessions.
    const setAutoAttachCalls = fake.commands.filter(
      (c) => !c.target.sessionId && c.method === "Target.setAutoAttach",
    );
    expect(setAutoAttachCalls).toHaveLength(1);
    expect(
      fake.commands.some((c) => c.target.sessionId === "sess-b" && c.method === "Page.enable"),
    ).toBe(true);
    expect(
      fake.commands.some(
        (c) => c.target.sessionId === "sess-b" && c.method === "Target.setAutoAttach",
      ),
    ).toBe(true);
    await resolver.ensureTabPrepared(7);
    expect(
      fake.commands.filter((c) => !c.target.sessionId && c.method === "Target.setAutoAttach"),
    ).toHaveLength(1);

    // Child-only frameId snapshot is attributed to the child's actual origin.
    const childOnly = await resolver.captureSnapshot(7, "1", { frameId: "frame-b" });
    expect(childOnly.snapshot.content.origin).toBe(ORIGIN_B);
    expect(childOnly.snapshot.url).toBe(`${ORIGIN_B}/frame.html`);

    resolver.dispose();
  });

  it("skips and redacts disallowed chrome-extension:// iframes with ZERO DOM/AX calls", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-ext") {
        throw new Error(`Must NEVER send ${method} to disallowed extension iframe session!`);
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/login` },
            childFrames: [
              { frame: { id: "own-ext-frame", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/popup.html` } },
              { frame: { id: "other-ext-frame", parentId: "root", url: "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/inject.html" } },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/login`, title: "Login" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Login" }, frameId: "root", childIds: ["ext-leak"] },
            { nodeId: "ext-leak", role: { value: "textbox" }, name: { value: "SECRET" }, frameId: "own-ext-frame" },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 3 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-ext",
        targetInfo: {
          targetId: "other-ext-frame",
          type: "iframe",
          url: "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/inject.html",
        },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(3, "1");
    expect(snapshot.content.content).toContain("redacted: OWN_ORIGIN_BLOCKED");
    expect(snapshot.content.content).toContain("redacted: PROTECTED_ORIGIN");
    expect(snapshot.content.content).not.toContain("SECRET");
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-ext")).toEqual([]);
    expect(resolver.hasBlockedFrames(3)).toBe(true);

    // Requesting a disallowed frameId directly must fail with FRAME_NOT_FOUND.
    await expect(
      resolver.captureSnapshot(3, "1", { frameId: "own-ext-frame" }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "FRAME_NOT_FOUND",
    );
    await expect(
      resolver.readText(3, "1", { frameId: "missing-frame" }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "FRAME_NOT_FOUND",
    );
    resolver.dispose();
  });

  it("pierces open Shadow DOM and skips closed Shadow DOM", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/shadow-and-forms.html` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/shadow-and-forms.html`, title: "Shadow" } } };
      }
      if (method === "DOM.getDocument") {
        expect(params).toEqual({ depth: -1, pierce: true });
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 404,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Open Shadow Submit"],
                      },
                    ],
                  },
                  {
                    nodeId: 5,
                    nodeType: 11,
                    shadowRootType: "closed",
                    children: [
                      {
                        nodeId: 6,
                        backendNodeId: 606,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Closed Shadow Hidden"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Shadow" }, frameId: "root" }],
        };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 404) {
        return { model: { border: [5, 5, 105, 5, 105, 35, 5, 35], content: [5, 5, 105, 5, 105, 35, 5, 35] } };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 404) {
        return { object: { objectId: "obj-404" } };
      }
      if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-404") {
        return { result: { type: "boolean", value: true } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot, visibleRefs } = await resolver.captureSnapshot(5, "1");
    expect(snapshot.content.content).toContain("Open Shadow Submit");
    expect(snapshot.content.content).not.toContain("Closed Shadow Hidden");
    expect(visibleRefs).toHaveLength(1);
    expect(visibleRefs[0]!.backendNodeId).toBe(404);
    resolver.dispose();
  });

  it("enforces STALE_ELEMENT_REF on attachment/document generation mismatch and clears state on navigation", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Page" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "b", role: { value: "button" }, name: { value: "Go" }, frameId: "root", backendDOMNodeId: 11 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(9, "2");
    expect(snapshot.attachmentGeneration).toBe("1");

    // Valid resolution
    const entry = resolver.resolveRefTarget(
      9,
      { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "2" },
      "1",
      "2",
    );
    expect(entry.backendNodeId).toBe(11);

    // Attachment generation mismatch
    expect(() =>
      resolver.resolveRefTarget(
        9,
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "99", expectedDocumentGeneration: "2" },
        "1",
        "2",
      ),
    ).toThrowError(PolicyError);
    try {
      resolver.resolveRefTarget(
        9,
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "99" },
        "1",
        "2",
      );
    } catch (err) {
      expect((err as PolicyError).protocolError.code).toBe("STALE_ELEMENT_REF");
    }

    // Document generation mismatch
    try {
      resolver.resolveRefTarget(
        9,
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "2",
      );
      expect.unreachable("Expected STALE_ELEMENT_REF");
    } catch (err) {
      expect((err as PolicyError).protocolError.code).toBe("STALE_ELEMENT_REF");
    }

    // Navigation clears cached refs & prepared generation immediately.
    fake.emitEvent({
      source: { tabId: 9 },
      method: "Page.frameNavigated",
      params: { frame: { id: "root", url: `${ORIGIN_A}/next` } },
    });
    expect(resolver.getVisibleRefs(9, "2")).toEqual([]);
    resolver.dispose();
  });

  it("truncates readText safely by UTF-8 bytes and attaches provenance boundary", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/article` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: "hi 😀 world" } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      randomHex: fixedRandomHex(["aabbccddeeff0011"]),
    });

    const result = await resolver.readText(4, "1", { maxBytes: 5 });
    // "hi " (3 bytes) + "😀" (4 bytes = 7 > 5) => truncates cleanly to "hi " (3 bytes)
    expect(result).toEqual({
      tabId: 4,
      documentGeneration: "1",
      content: {
        origin: ORIGIN_A,
        boundary: "agy-untrusted-aabbccddeeff0011",
        content: "hi ",
      },
      truncated: true,
      byteLength: 3,
    });

    // Respects user-detached tabs
    fake.userDetached.add(8);
    await expect(resolver.ensureTabPrepared(8)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "DEBUGGER_DETACHED_BY_USER",
    );
    resolver.dispose();
  });

  it("supports readText ref/coords targeting and getLayoutMetrics DPR fallback", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "p", role: { value: "button" }, name: { value: "Info" }, frameId: "root", backendDOMNodeId: 77 },
          ],
        };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 77, frameId: "root", nodeId: 7 };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 77) {
        return { object: { objectId: "obj-77" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: "Target text content" } };
      }
      if (method === "Runtime.releaseObject") {
        return {};
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { clientWidth: 1280, clientHeight: 720, scale: 1.5 } };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (expr.includes("devicePixelRatio")) {
          return { result: { value: 2 } };
        }
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Page" } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.captureSnapshot(12, "3");

    const byRef = await resolver.readText(12, "3", {
      target: {
        type: "ref",
        ref: "@e1",
        expectedAttachmentGeneration: "1",
        expectedDocumentGeneration: "3",
      },
    });
    expect(byRef.content.content).toBe("Target text content");

    const byCoords = await resolver.readText(12, "3", {
      target: { type: "coords", x: 10, y: 20, expectedDocumentGeneration: "3" },
    });
    expect(byCoords.content.content).toBe("Target text content");

    await expect(
      resolver.readText(12, "3", {
        target: { type: "coords", x: 10, y: 20, expectedDocumentGeneration: "2" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    const metrics = await resolver.getLayoutMetrics(12);
    expect(metrics).toEqual({
      devicePixelRatio: 2,
      viewportWidth: 1280,
      viewportHeight: 720,
    });
    resolver.dispose();
  });

  it("keeps ref numbers monotonic across snapshots and retires old refs to STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Page" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "h", role: { value: "heading" }, name: { value: "Title" }, frameId: "root", backendDOMNodeId: 10 },
            { nodeId: "b", role: { value: "button" }, name: { value: "Save" }, frameId: "root", backendDOMNodeId: 11 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const s1 = await resolver.captureSnapshot(1, "1", { interactiveOnly: false });
    expect(s1.snapshot.refs.map((r) => r.ref)).toEqual(["@e1", "@e2"]);

    // Second snapshot with changed filter in same docGen must advance monotonically.
    const s2 = await resolver.captureSnapshot(1, "1", { interactiveOnly: true });
    expect(s2.snapshot.refs.map((r) => r.ref)).toEqual(["@e3"]);

    // Retired @e1 must fail with STALE_ELEMENT_REF, never resolve to a new element.
    expect(() =>
      resolver.resolveRefTarget(
        1,
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      ),
    ).toThrowError(PolicyError);
    try {
      resolver.resolveRefTarget(
        1,
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      );
    } catch (err) {
      expect((err as PolicyError).protocolError.code).toBe("STALE_ELEMENT_REF");
    }

    expect(
      resolver.resolveRefTarget(
        1,
        { type: "ref", ref: "@e3", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      ).backendNodeId,
    ).toBe(11);
    resolver.dispose();
  });

  it("keeps live OOPIF sessionsById across navigation and toggles autoAttach on cold start", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-oopif") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-oopif", parentId: "root", url: `${ORIGIN_B}/f.html` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "ob", role: { value: "button" }, name: { value: "Child" }, frameId: "frame-oopif", backendDOMNodeId: 90 },
            ],
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/oopif.html` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/oopif.html`, title: "Host" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    // Simulate cold start with an already-attached tab.
    fake.bumpAttachment(2);
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(2);
    const autoAttachStates = fake.commands
      .filter((c) => !c.target.sessionId && c.method === "Target.setAutoAttach")
      .map((c) => c.params?.autoAttach);
    expect(autoAttachStates).toEqual([false, true]);

    fake.emitEvent({
      source: { tabId: 2 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-oopif",
        targetInfo: { targetId: "frame-oopif", type: "iframe", url: `${ORIGIN_B}/f.html` },
      },
    });
    const first = await resolver.captureSnapshot(2, "1");
    expect(first.snapshot.refs.some((r) => r.origin === ORIGIN_B)).toBe(true);

    // Navigate top-level document while still attached: OOPIF session MUST survive!
    resolver.onDocumentNavigated(2);
    const second = await resolver.captureSnapshot(2, "2");
    expect(second.snapshot.refs.some((r) => r.origin === ORIGIN_B)).toBe(true);
    // Ref numbering continues monotonically across navigation in the same attachment.
    expect(second.snapshot.refs[0]!.ref).toBe("@e2");
    resolver.dispose();
  });

  it("fails closed on Page.getFrameTree error, unregistered srcdoc iframe, and coords on unknown frame", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let failFrameTree = true;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        if (failFrameTree) throw new Error("FrameTree unavailable");
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        throw new Error("Runtime.evaluate must NOT run when root frame tree fails!");
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "unregistered-srcdoc",
                contentDocument: {
                  nodeId: 3,
                  nodeType: 9,
                  nodeName: "#document",
                  shadowRoots: [
                    {
                      nodeId: 4,
                      nodeType: 11,
                      shadowRootType: "open",
                      children: [
                        { nodeId: 5, backendNodeId: 55, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "Srcdoc Leak"] },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 55, frameId: "unregistered-srcdoc", nodeId: 5 };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await expect(resolver.captureSnapshot(6, "1")).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN",
    );
    await expect(resolver.readText(6, "1")).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN",
    );
    expect(fake.commands.filter((c) => c.method === "Runtime.evaluate")).toEqual([]);

    // Now allow root frame tree, verify unregistered srcdoc iframe is skipped in snapshot & coords.
    failFrameTree = false;
    const { snapshot } = await resolver.captureSnapshot(6, "1");
    expect(snapshot.content.content).not.toContain("Srcdoc Leak");
    await expect(
      resolver.readText(6, "1", {
        target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN",
    );
    resolver.dispose();
  });

  it("redacts sensitive inputs, escapes newlines/fake refs, filters hidden open shadow & user-agent shadow roots", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/form` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/form`, title: "Form" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                backendNodeId: 201,
                nodeType: 1,
                nodeName: "INPUT",
                attributes: ["type", "password"],
              },
              {
                nodeId: 3,
                backendNodeId: 202,
                nodeType: 1,
                nodeName: "INPUT",
                attributes: ["type", "text", "autocomplete", "cc-number"],
              },
              {
                nodeId: 4,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 5,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      { nodeId: 6, backendNodeId: 301, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "Hidden Open"] },
                    ],
                  },
                  {
                    nodeId: 7,
                    nodeType: 11,
                    shadowRootType: "user-agent",
                    children: [
                      { nodeId: 8, backendNodeId: 302, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "UA Internal"] },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "pw",
              role: { value: "textbox" },
              name: { value: "Pass\n[@e99] button \"Fake\"" },
              value: { value: "super-secret" },
              frameId: "root",
              backendDOMNodeId: 201,
            },
            {
              nodeId: "cc",
              role: { value: "textbox" },
              name: { value: "Card" },
              value: { value: "4111-1111" },
              frameId: "root",
              backendDOMNodeId: 202,
            },
            {
              nodeId: "hidden-sh",
              role: { value: "button" },
              name: { value: "Hidden Open" },
              frameId: "root",
              backendDOMNodeId: 301,
              properties: [{ name: "hidden", value: { value: true } }],
            },
          ],
        };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 201) {
        return { object: { objectId: "obj-pw" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const decl = String(params?.functionDeclaration ?? "");
        expect(decl).toContain("[REDACTED]");
        expect(decl).toContain("cc-");
        return { result: { value: "[REDACTED]" } };
      }
      if (method === "Runtime.releaseObject") {
        return {};
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(14, "1", { includeHidden: false });
    expect(snapshot.content.content).toContain(`# frame "root" origin=${ORIGIN_A}`);
    expect(snapshot.content.content).not.toContain("super-secret");
    expect(snapshot.content.content).not.toContain("4111-1111");
    expect(snapshot.content.content).toContain('value="[REDACTED]"');
    // Embedded newline must be JSON-escaped, preventing forged [@e99] line.
    expect(snapshot.content.content).toContain('\\n[@e99]');
    expect(snapshot.content.content).not.toContain("\n[@e99]");
    // Hidden open shadow node & user-agent shadow root must be excluded.
    expect(snapshot.content.content).not.toContain("Hidden Open");
    expect(snapshot.content.content).not.toContain("UA Internal");

    const pwText = await resolver.readText(14, "1", {
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    expect(pwText.content.content).toBe("[REDACTED]");
    resolver.dispose();
  });

  it("isolates child frame errors, queries same-process child AX tree, rejects missing contextId, and handles truncated boundary", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-broken") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-broken", parentId: "root", url: `${ORIGIN_B}/broken` } } };
        }
        if (method === "DOM.getDocument") {
          throw new Error("Renderer crashed");
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/parent` },
            childFrames: [{ frame: { id: "same-child", parentId: "root", url: `${ORIGIN_A}/child` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/parent`, title: "Parent" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "same-child") {
          return {
            nodes: [
              { nodeId: "sc-btn", role: { value: "button" }, name: { value: "Same Child Button" }, frameId: "same-child", backendDOMNodeId: 501 },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "r-btn", role: { value: "button" }, name: { value: "Root Button" }, frameId: "root", backendDOMNodeId: 500 },
          ],
        };
      }
      if (method === "Page.createIsolatedWorld") {
        return {};
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 500) {
        throw new Error("No node with given id found");
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 15 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-broken",
        targetInfo: { targetId: "frame-broken", type: "iframe", url: `${ORIGIN_B}/broken` },
      },
    });

    // Exactly 2 nodes total with maxNodes=2 => truncated MUST be false!
    const exact = await resolver.captureSnapshot(15, "1", { maxNodes: 2 });
    expect(exact.snapshot.nodeCount).toBe(2);
    expect(exact.snapshot.truncated).toBe(false);
    expect(exact.snapshot.content.content).toContain("Same Child Button");
    expect(exact.snapshot.content.content).toContain('unavailable]');

    // With maxNodes=1 => truncated MUST be true!
    const cut = await resolver.captureSnapshot(15, "1", { maxNodes: 1 });
    expect(cut.snapshot.nodeCount).toBe(1);
    expect(cut.snapshot.truncated).toBe(true);

    // Missing executionContextId must throw CDP_COMMAND_FAILED (never fall back to root).
    await expect(resolver.readText(15, "1", { frameId: "same-child" })).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
    );

    // DOM.resolveNode missing-node error maps to STALE_ELEMENT_REF.
    await expect(
      resolver.readText(15, "1", {
        target: { type: "ref", ref: cut.snapshot.refs[0]!.ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    // Conflicting frameId & target rejected; maxBytes cap enforced.
    await expect(
      resolver.readText(15, "1", {
        frameId: "same-child",
        target: { type: "ref", ref: cut.snapshot.refs[0]!.ref, frameId: "root", expectedAttachmentGeneration: "1" },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "INVALID_PARAMS",
    );
    await expect(
      resolver.readText(15, "1", { maxBytes: MAX_READ_TEXT_BYTES + 1 }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "INVALID_PARAMS",
    );

    // AbortSignal cancels captureSnapshot cleanly.
    const ac = new AbortController();
    ac.abort(Object.assign(new Error("cancelled"), { name: "AbortError" }));
    await expect(resolver.captureSnapshot(15, "1", {}, ac.signal)).rejects.toThrow("cancelled");
    resolver.dispose();
  });

  it("refreshRefBoxes preserves existing ref IDs and omits boundingBox when ancestor OOPIF quad is missing", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-q") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-q", parentId: "root", url: `${ORIGIN_B}/q` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "qb", role: { value: "button" }, name: { value: "Q" }, frameId: "frame-q", backendDOMNodeId: 801 },
            ],
          };
        }
        if (method === "DOM.getBoxModel" && params?.backendNodeId === 801) {
          return { model: { border: [10, 10, 50, 10, 50, 40, 10, 40], content: [10, 10, 50, 10, 50, 40, 10, 40] } };
        }
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 100, clientHeight: 100 } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/p` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/p`, title: "P" } } };
      }
      if (method === "DOM.getDocument") {
        // Deliberately omit IFRAME node so ancestor quad is missing.
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "rb", role: { value: "button" }, name: { value: "R" }, frameId: "root", backendDOMNodeId: 800 },
          ],
        };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 800) {
        return { model: { border: [5, 5, 25, 5, 25, 25, 5, 25], content: [5, 5, 25, 5, 25, 25, 5, 25] } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 16 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-q",
        targetInfo: { targetId: "frame-q", type: "iframe", url: `${ORIGIN_B}/q` },
      },
    });

    const { visibleRefs } = await resolver.captureSnapshot(16, "1");
    expect(visibleRefs.map((r) => r.ref)).toEqual(["@e1", "@e2"]);
    // Root ref has box; OOPIF ref omits box because ancestor quad is missing.
    expect(visibleRefs[0]!.boundingBox).toEqual({ x: 5, y: 5, width: 20, height: 20 });
    expect(visibleRefs[1]!.boundingBox).toBeUndefined();

    const refreshed = await resolver.refreshRefBoxes(16, "1", visibleRefs);
    expect(refreshed.map((r) => r.ref)).toEqual(["@e1", "@e2"]);
    expect(refreshed[0]!.boundingBox).toEqual({ x: 5, y: 5, width: 20, height: 20 });
    expect(refreshed[1]!.boundingBox).toBeUndefined();
    resolver.dispose();
  });

  it("resolves pre-commit empty OOPIF URLs via getTargets() and Target.getTargetInfo without clobbering from root stub", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-gt") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-gt", parentId: "root", url: `${ORIGIN_B}/via-get-targets` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "gt-btn", role: { value: "button" }, name: { value: "GT Button" }, frameId: "frame-gt", backendDOMNodeId: 901 },
            ],
          };
        }
        return {};
      }
      if (target.sessionId === "sess-ti") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-ti", parentId: "root", url: `${ORIGIN_B}/via-target-info` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "ti-btn", role: { value: "button" }, name: { value: "TI Button" }, frameId: "frame-ti", backendDOMNodeId: 902 },
            ],
          };
        }
        return {};
      }
      // Root session
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/oopif.html` },
            childFrames: [
              { frame: { id: "frame-gt", parentId: "root", url: "" } },
              { frame: { id: "frame-ti", parentId: "root", url: "" } },
            ],
          },
        };
      }
      if (method === "Target.getTargetInfo" && params?.targetId === "frame-ti") {
        return { targetInfo: { targetId: "frame-ti", type: "iframe", url: `${ORIGIN_B}/via-target-info` } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/oopif.html`, title: "OOPIF" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r-btn", role: { value: "button" }, name: { value: "Root Button" }, frameId: "root", backendDOMNodeId: 900 },
          ],
        };
      }
      return {};
    });

    (fake.port.getTargets as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: "frame-gt", type: "other", url: `${ORIGIN_B}/via-get-targets`, title: "GT", attached: true },
    ]);

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    // Pre-commit empty URLs emitted by Chrome before iframe navigation commits.
    fake.emitEvent({
      source: { tabId: 17 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-gt",
        targetInfo: { targetId: "frame-gt", type: "iframe", url: "" },
      },
    });
    fake.emitEvent({
      source: { tabId: 17 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-ti",
        targetInfo: { targetId: "frame-ti", type: "iframe", url: "about:blank" },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(17, "1");
    expect(snapshot.refs.some((r) => r.origin === ORIGIN_A)).toBe(true);
    expect(snapshot.refs.some((r) => r.origin === ORIGIN_B && r.frameId === "frame-gt")).toBe(true);
    expect(snapshot.refs.some((r) => r.origin === ORIGIN_B && r.frameId === "frame-ti")).toBe(true);
    expect(snapshot.content.content).toContain("GT Button");
    expect(snapshot.content.content).toContain("TI Button");
    // Root Target.getTargetInfo must NOT be called for frame-gt because getTargets() resolved it.
    expect(
      fake.commands.some(
        (c) => !c.target.sessionId && c.method === "Target.getTargetInfo" && c.params?.targetId === "frame-gt",
      ),
    ).toBe(false);
    resolver.dispose();
  });

  it("keeps pre-commit OOPIFs redacted fail-closed when Target.getTargetInfo resolves to blocked URL or fails", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const forbiddenMethods = new Set([
      "Page.enable",
      "Page.getFrameTree",
      "DOM.enable",
      "DOM.getDocument",
      "Accessibility.enable",
      "Accessibility.getFullAXTree",
      "Runtime.evaluate",
      "Target.setAutoAttach",
    ]);

    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId && forbiddenMethods.has(method)) {
        throw new Error(`Must NEVER send ${method} to blocked/unresolved OOPIF ${target.sessionId}`);
      }
      if (method === "Target.getTargetInfo" && !target.sessionId) {
        if (params?.targetId === "frame-ext") {
          return {
            targetInfo: {
              targetId: "frame-ext",
              type: "iframe",
              url: "chrome-extension://zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz/secret.html",
            },
          };
        }
        if (params?.targetId === "frame-err") {
          throw new Error("Target info unavailable");
        }
      }
      if (method === "Target.getTargetInfo" && target.sessionId === "sess-err") {
        return { targetInfo: { targetId: "frame-err", type: "iframe", url: "" } };
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/host` },
            childFrames: [
              { frame: { id: "frame-ext", parentId: "root", url: "" } },
              { frame: { id: "frame-err", parentId: "root", url: "" } },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/host`, title: "Host" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 18 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-ext",
        targetInfo: { targetId: "frame-ext", type: "iframe", url: "" },
      },
    });
    fake.emitEvent({
      source: { tabId: 18 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-err",
        targetInfo: { targetId: "frame-err", type: "iframe", url: "" },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(18, "1");
    expect(snapshot.content.content).toContain('[frame "frame-ext" redacted: PROTECTED_ORIGIN]');
    expect(snapshot.content.content).toContain('[frame "frame-err" redacted: PROTECTED_ORIGIN]');
    expect(resolver.hasBlockedFrames(18)).toBe(true);
    expect(
      fake.commands.filter((c) => c.target.sessionId !== undefined && forbiddenMethods.has(c.method)),
    ).toEqual([]);
    resolver.dispose();
  });

  it("handles overlapping AX nodeIds across root/OOPIF sessions and external parentId on OOPIF root", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-oopif") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-oopif", parentId: "root", url: `${ORIGIN_B}/inner` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          // Deliberately reuse nodeId "1" and "2" AND set external parentId "999" on RootWebArea.
          return {
            nodes: [
              {
                nodeId: "1",
                parentId: "999",
                role: { value: "RootWebArea" },
                name: { value: "Inner Frame" },
                frameId: "frame-oopif",
                childIds: ["2"],
              },
              {
                nodeId: "2",
                parentId: "1",
                role: { value: "button" },
                name: { value: "Inner Click" },
                frameId: "frame-oopif",
                backendDOMNodeId: 1002,
              },
            ],
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/outer` },
            childFrames: [{ frame: { id: "frame-oopif", parentId: "root", url: `${ORIGIN_B}/inner` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/outer`, title: "Outer" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "1", role: { value: "RootWebArea" }, name: { value: "Outer" }, frameId: "root", childIds: ["2"] },
            { nodeId: "2", parentId: "1", role: { value: "button" }, name: { value: "Outer Click" }, frameId: "root", backendDOMNodeId: 1001 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 19 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-oopif",
        targetInfo: { targetId: "frame-oopif", type: "iframe", url: `${ORIGIN_B}/inner` },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(19, "1");
    expect(snapshot.refs.some((r) => r.origin === ORIGIN_A && r.name?.content === "Outer Click")).toBe(true);
    expect(snapshot.refs.some((r) => r.origin === ORIGIN_B && r.name?.content === "Inner Click")).toBe(true);
    expect(snapshot.content.content).toContain("Outer Click");
    expect(snapshot.content.content).toContain("Inner Click");
    resolver.dispose();
  });

  it("handles maxDepth without dropping sibling OOPIF frames", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-oopif") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-b", parentId: "root", url: `${ORIGIN_B}/b` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "ob", role: { value: "button" }, name: { value: "OOPIF Still Visited" }, frameId: "frame-b", backendDOMNodeId: 2 },
            ],
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Root" },
              frameId: "root",
              childIds: ["deep1"],
            },
            {
              nodeId: "deep1",
              role: { value: "button" },
              name: { value: "Depth1" },
              frameId: "root",
              childIds: ["deep2"],
            },
            {
              nodeId: "deep2",
              role: { value: "button" },
              name: { value: "Depth2Cut" },
              frameId: "root",
            },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 30 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-oopif",
        targetInfo: { targetId: "frame-b", type: "iframe", url: `${ORIGIN_B}/b` },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(30, "1", { maxDepth: 1 });
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.content.content).toContain("Depth1");
    expect(snapshot.content.content).not.toContain("Depth2Cut");
    // Sibling OOPIF must still be traversed even though root hit maxDepth!
    expect(snapshot.content.content).toContain("OOPIF Still Visited");
    resolver.dispose();
  });

  it("discards stale Target.getTargetInfo result when metadataRevision changes mid-flight", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let resolveProbe!: (v: unknown) => void;
    const fake = createFakeCdpPort((target, method) => {
      if (method === "Page.getFrameTree" && !target.sessionId) {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Target.getTargetInfo" && !target.sessionId) {
        return new Promise((resolve) => {
          resolveProbe = resolve;
        });
      }
      if (target.sessionId === "sess-race") {
        throw new Error(`Must NOT send ${method} to blocked OOPIF!`);
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 31 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-race",
        targetInfo: { targetId: "frame-race", type: "iframe", url: "about:blank" },
      },
    });

    const snapPromise = resolver.captureSnapshot(31, "1");
    await vi.waitFor(() => expect(resolveProbe).toBeDefined());
    // Live event reports a blocked extension origin while probe is in flight.
    fake.emitEvent({
      source: { tabId: 31 },
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: {
          targetId: "frame-race",
          type: "iframe",
          url: `chrome-extension://${OWN_EXT_ID}/secret.html`,
        },
      },
    });
    // Stale probe falsely returns an allowed origin; must be discarded!
    resolveProbe({ targetInfo: { url: `${ORIGIN_B}/stale-allowed` } });

    const { snapshot } = await snapPromise;
    expect(snapshot.content.content).toContain("redacted: OWN_ORIGIN_BLOCKED");
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-race")).toEqual([]);
    resolver.dispose();
  });

  it("handles same-process descendant frame inside OOPIF without overwriting sessionRootFrameId", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-o") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "frame-o", parentId: "root", url: `${ORIGIN_B}/outer` },
              childFrames: [
                { frame: { id: "frame-n", parentId: "frame-o", url: `${ORIGIN_B}/inner` } },
              ],
            },
          };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          if (params?.frameId === "frame-n") {
            return {
              nodes: [
                { nodeId: "nb", role: { value: "button" }, name: { value: "Nested In OOPIF" }, frameId: "frame-n", backendDOMNodeId: 901 },
              ],
            };
          }
          return { nodes: [] };
        }
        if (method === "Page.createIsolatedWorld" && params?.frameId === "frame-n") {
          return { executionContextId: 42 };
        }
        if (method === "Runtime.evaluate" && params?.contextId === 42) {
          return { result: { value: "Inner OOPIF Child Text" } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 32 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-o",
        targetInfo: { targetId: "frame-o", type: "iframe", url: `${ORIGIN_B}/outer` },
      },
    });

    // Descendant frame navigation must NOT overwrite OOPIF's sessionRootFrameId / url / origin.
    fake.emitEvent({
      source: { tabId: 32, sessionId: "sess-o" },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-n", parentId: "frame-o", url: `${ORIGIN_B}/inner` } },
    });

    const snap = await resolver.captureSnapshot(32, "1", { frameId: "frame-n" });
    expect(snap.snapshot.content.content).toContain("Nested In OOPIF");
    expect(snap.snapshot.content.origin).toBe(ORIGIN_B);

    const text = await resolver.readText(32, "1", { frameId: "frame-n" });
    expect(text.content.content).toBe("Inner OOPIF Child Text");
    expect(text.content.origin).toBe(ORIGIN_B);
    expect(
      fake.commands.some(
        (c) =>
          c.target.sessionId === "sess-o" &&
          c.method === "Page.createIsolatedWorld" &&
          c.params?.frameId === "frame-n",
      ),
    ).toBe(true);
    resolver.dispose();
  });

  it("redacts sensitive AX inputs without domMatch/children, textarea autocomplete, and filters hidden/zero-box open shadow nodes", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/form` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/form`, title: "Form" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                backendNodeId: 210,
                nodeType: 1,
                nodeName: "TEXTAREA",
                attributes: ["autocomplete", "one-time-code"],
              },
              {
                nodeId: 3,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 4,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 5,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["style", "display:none"],
                        children: [
                          { nodeId: 6, backendNodeId: 601, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "CssHiddenBtn"] },
                        ],
                      },
                      { nodeId: 7, backendNodeId: 602, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "ZeroBoxBtn"] },
                      { nodeId: 8, backendNodeId: 603, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "VisibleBtn"] },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "orphan-input",
              role: { value: "textbox" },
              name: { value: "Mystery Input" },
              value: { value: "orphan-secret" },
              frameId: "root",
              childIds: ["orphan-child"],
            },
            {
              nodeId: "orphan-child",
              role: { value: "StaticText" },
              name: { value: "orphan-secret" },
              frameId: "root",
            },
            {
              nodeId: "otp",
              role: { value: "textbox" },
              name: { value: "OTP" },
              value: { value: "999888" },
              frameId: "root",
              backendDOMNodeId: 210,
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        if (params?.backendNodeId === 602) {
          return { model: { border: [0, 0, 0, 0, 0, 0, 0, 0], content: [0, 0, 0, 0, 0, 0, 0, 0] } };
        }
        if (params?.backendNodeId === 603) {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40], content: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 603) {
        return { object: { objectId: "obj-603" } };
      }
      if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-603") {
        return { result: { type: "boolean", value: true } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(33, "1", { includeHidden: false });
    expect(snapshot.content.content).not.toContain("orphan-secret");
    expect(snapshot.content.content).not.toContain("999888");
    expect(snapshot.content.content).not.toContain("CssHiddenBtn");
    expect(snapshot.content.content).not.toContain("ZeroBoxBtn");
    expect(snapshot.content.content).toContain("VisibleBtn");
    resolver.dispose();
  });

  it("persists monotonic ref high-water marks across reload and fences mid-snapshot nav without corrupting cached refs", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let delayAx = false;
    let releaseAx!: () => void;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Page" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (delayAx) {
          return new Promise((resolve) => {
            releaseAx = () =>
              resolve({
                nodes: [
                  { nodeId: "b2", role: { value: "button" }, name: { value: "Stale" }, frameId: "root", backendDOMNodeId: 2 },
                ],
              });
          });
        }
        return {
          nodes: [
            { nodeId: "b1", role: { value: "button" }, name: { value: "Live" }, frameId: "root", backendDOMNodeId: 1 },
          ],
        };
      }
      return {};
    });

    const r1 = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      storage,
      externalTopFrameNavigation: true,
    });
    const first = await r1.captureSnapshot(40, "1");
    expect(first.snapshot.refs.map((r) => r.ref)).toEqual(["@e1"]);
    const stored = await storage.get([REF_COUNTERS_STORAGE_KEY]);
    expect((stored[REF_COUNTERS_STORAGE_KEY] as Record<string, { nextRefNum: number }>)["40"]?.nextRefNum).toBe(2);

    // externalTopFrameNavigation: true ignores root Page.frameNavigated internally.
    const revBefore = r1.getTabNavRevision(40);
    fake.emitEvent({
      source: { tabId: 40 },
      method: "Page.frameNavigated",
      params: { frame: { id: "root", url: `${ORIGIN_A}/other` } },
    });
    expect(r1.getTabNavRevision(40)).toBe(revBefore);
    r1.dispose();

    // New resolver hydrated from storage resumes monotonic ref numbering at @e2.
    const r2 = new TargetResolver({ debuggerTransport: fake.port, policy, storage });
    await r2.load();
    const second = await r2.captureSnapshot(40, "1");
    expect(second.snapshot.refs.map((r) => r.ref)).toEqual(["@e2"]);

    // Mid-snapshot navigation aborts atomic commit with retryable STALE_ELEMENT_REF.
    delayAx = true;
    const inflight = r2.captureSnapshot(40, "1");
    await vi.waitFor(() => expect(releaseAx).toBeDefined());
    r2.onDocumentNavigated(40);
    releaseAx();
    await expect(inflight).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    // Cached refs remain clean (empty after nav), not corrupted with stale mid-flight output.
    expect(r2.getVisibleRefs(40, "1")).toEqual([]);
    r2.dispose();
  });

  it("verifyScreenshotFramePolicy allows benign srcdoc/about:blank/errored child frames and blocks protected origins", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childProtected = false;
    let failRootTree = false;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-err") {
        if (method === "Page.getFrameTree") throw new Error("transient frame error");
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (failRootTree) throw new Error("root failed");
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/page` },
            childFrames: [
              { frame: { id: "srcdoc", parentId: "root", url: "about:srcdoc" } },
              {
                frame: {
                  id: "child2",
                  parentId: "root",
                  url: childProtected ? `chrome-extension://${OWN_EXT_ID}/ui.html` : "data:text/html,hi",
                },
              },
            ],
          },
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 44 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-err",
        targetInfo: { targetId: "frame-err", type: "iframe", url: `${ORIGIN_B}/err` },
      },
    });

    // Benign srcdoc + data: + transiently errored child MUST succeed!
    const ok = await resolver.verifyScreenshotFramePolicy(44);
    expect(ok.attachmentGeneration).toBe("1");
    expect(resolver.hasProtectedFrames(44)).toBe(false);

    // Concrete protected child frame MUST fail with SCREENSHOT_UNAVAILABLE.
    childProtected = true;
    await expect(resolver.verifyScreenshotFramePolicy(44)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(44)).toBe(true);

    // Unverifiable root frame tree MUST fail with SCREENSHOT_UNAVAILABLE.
    childProtected = false;
    failRootTree = true;
    await expect(resolver.verifyScreenshotFramePolicy(44)).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    resolver.dispose();
  });

  it("serializes overlapping captureSnapshot calls with zero duplicate refs and fences nav during ref persistence", async () => {
    let releasePersist!: () => void;
    let holdPersist = false;
    const storage: StorageSessionLike = {
      async get() {
        return {};
      },
      set() {
        if (!holdPersist) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releasePersist = resolve;
        });
      },
    };
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Page" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "b1", role: { value: "button" }, name: { value: "One" }, frameId: "root", backendDOMNodeId: 1 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy, storage });
    const [s1, s2] = await Promise.all([
      resolver.captureSnapshot(51, "1"),
      resolver.captureSnapshot(51, "1"),
    ]);
    const allRefs = [...s1.snapshot.refs.map((r) => r.ref), ...s2.snapshot.refs.map((r) => r.ref)];
    expect(new Set(allRefs).size).toBe(2);
    expect(allRefs).toEqual(["@e1", "@e2"]);

    // Navigation during recordRefCounterHighWater must abort commit with retryable STALE_ELEMENT_REF.
    holdPersist = true;
    const p3 = resolver.captureSnapshot(51, "1");
    await vi.waitFor(() => expect(releasePersist).toBeDefined());
    resolver.onDocumentNavigated(51);
    releasePersist();
    await expect(p3).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    expect(resolver.getVisibleRefs(51, "1")).toEqual([]);
    resolver.dispose();
  });

  it("discards stale child Page.getFrameTree and rejected Target.getTargetInfo after newer protected targetInfoChanged", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let resolveChildTree!: (v: unknown) => void;
    let rejectProbe!: (e: unknown) => void;

    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-c" && method === "Page.getFrameTree") {
        return new Promise((resolve) => {
          resolveChildTree = resolve;
        });
      }
      if (!target.sessionId && method === "Target.getTargetInfo") {
        return new Promise((_resolve, reject) => {
          rejectProbe = reject;
        });
      }
      if (method === "Page.getFrameTree" && !target.sessionId) {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 52 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-c",
        targetInfo: { targetId: "frame-c", type: "iframe", url: `${ORIGIN_B}/ok` },
      },
    });
    const snap1 = resolver.captureSnapshot(52, "1");
    await vi.waitFor(() => expect(resolveChildTree).toBeDefined());
    // Live protected update arrives before stale child Page.getFrameTree resolves.
    fake.emitEvent({
      source: { tabId: 52 },
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: {
          targetId: "frame-c",
          type: "iframe",
          url: `chrome-extension://${OWN_EXT_ID}/blocked.html`,
        },
      },
    });
    resolveChildTree({
      frameTree: { frame: { id: "frame-c", parentId: "root", url: `${ORIGIN_B}/ok` } },
    });
    // Mid-snapshot child origin transition discards stale child Page.getFrameTree,
    // keeps root refs, redacts the blocked child, and preserves protected verdict.
    const r1 = await snap1;
    expect(r1.snapshot.content.content).toContain('[frame "frame-c" redacted: OWN_ORIGIN_BLOCKED]');
    expect(r1.snapshot.refs.every((r) => r.frameId !== "frame-c")).toBe(true);
    expect(resolver.hasProtectedFrames(52)).toBe(true);

    // Rejected Target.getTargetInfo after newer protected targetInfoChanged must keep blocked verdict.
    fake.emitEvent({
      source: { tabId: 53 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-p",
        targetInfo: { targetId: "frame-p", type: "iframe", url: "about:blank" },
      },
    });
    const snap2 = resolver.captureSnapshot(53, "1");
    await vi.waitFor(() => expect(rejectProbe).toBeDefined());
    fake.emitEvent({
      source: { tabId: 53 },
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: {
          targetId: "frame-p",
          type: "iframe",
          url: `chrome-extension://${OWN_EXT_ID}/blocked2.html`,
        },
      },
    });
    rejectProbe(new Error("probe failed"));
    const r2 = await snap2;
    expect(r2.snapshot.content.content).toContain("redacted: OWN_ORIGIN_BLOCKED");
    expect(resolver.hasProtectedFrames(53)).toBe(true);
    resolver.dispose();
  });

  it("fences child frame navigation mid-readText and mid-captureSnapshot", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseEval!: () => void;
    let releaseAx!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-nav") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-nav", parentId: "root", url: `${ORIGIN_B}/child` } } };
        }
        if (method === "Runtime.evaluate") {
          return new Promise((resolve) => {
            releaseEval = () => resolve({ result: { value: "stale-child" } });
          });
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return new Promise((resolve) => {
            releaseAx = () => resolve({ nodes: [] });
          });
        }
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 54 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-nav",
        targetInfo: { targetId: "frame-nav", type: "iframe", url: `${ORIGIN_B}/child` },
      },
    });

    const readP = resolver.readText(54, "1", { frameId: "frame-nav" });
    await vi.waitFor(() => expect(releaseEval).toBeDefined());
    fake.emitEvent({
      source: { tabId: 54, sessionId: "sess-nav" },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-nav", parentId: "root", url: `${ORIGIN_B}/child2` } },
    });
    releaseEval();
    await expect(readP).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    const snapP = resolver.captureSnapshot(54, "1");
    await vi.waitFor(() => expect(releaseAx).toBeDefined());
    fake.emitEvent({
      source: { tabId: 54, sessionId: "sess-nav" },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-nav", parentId: "root", url: `${ORIGIN_B}/child3` } },
    });
    releaseAx();
    // Page-wide captureSnapshot uses scoped child-frame fencing: keeps root, marks changed child.
    const snapRes = await snapP;
    expect(snapRes.snapshot.content.content).toContain('[frame "frame-nav" changed during capture]');
    expect(snapRes.snapshot.refs.every((r) => r.frameId !== "frame-nav")).toBe(true);
    resolver.dispose();
  });

  it("suppresses children of ignored sensitive textarea, redacts unmatched listbox, and keeps oversized AX line consistent", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let oversized = false;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/s` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/s`, title: "S" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                backendNodeId: 700,
                nodeType: 1,
                nodeName: "TEXTAREA",
                attributes: ["autocomplete", "one-time-code"],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (oversized) {
          return {
            nodes: [
              {
                nodeId: "huge",
                role: { value: "button" },
                name: { value: "x".repeat(MAX_SNAPSHOT_CONTENT_BYTES + 100) },
                frameId: "root",
                backendDOMNodeId: 799,
              },
            ],
          };
        }
        return {
          nodes: [
            {
              nodeId: "ig-otp",
              ignored: true,
              role: { value: "textbox" },
              frameId: "root",
              backendDOMNodeId: 700,
              childIds: ["ig-otp-text"],
            },
            {
              nodeId: "ig-otp-text",
              role: { value: "StaticText" },
              name: { value: "LEAKED_OTP_CHILD" },
              frameId: "root",
            },
            {
              nodeId: "lb",
              role: { value: "listbox" },
              name: { value: "Unmatched List" },
              value: { value: "LIST_SECRET" },
              frameId: "root",
            },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(55, "1");
    expect(snapshot.content.content).not.toContain("LEAKED_OTP_CHILD");
    expect(snapshot.content.content).not.toContain("LIST_SECRET");
    expect(snapshot.content.content).toContain('value="[REDACTED]"');

    oversized = true;
    const hugeSnap = await resolver.captureSnapshot(55, "1");
    expect(hugeSnap.snapshot.nodeCount).toBe(0);
    expect(hugeSnap.snapshot.truncated).toBe(true);
    expect(hugeSnap.snapshot.refs).toEqual([]);
    resolver.dispose();
  });

  it("omits redundant InlineTextBox children while keeping StaticText in snapshots", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: {
              id: "root",
              url: `${ORIGIN_A}/`,
              securityOrigin: ORIGIN_A,
            },
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/`, title: "Inline Text Test" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "root-ax",
              role: { value: "RootWebArea" },
              name: { value: "Inline Text Test" },
              frameId: "root",
              childIds: ["st-1"],
            },
            {
              nodeId: "st-1",
              role: { value: "StaticText" },
              name: { value: "Upload or Drag Image" },
              frameId: "root",
              childIds: ["itb-1"],
            },
            {
              nodeId: "itb-1",
              role: { value: "InlineTextBox" },
              name: { value: "Upload or Drag Image" },
              frameId: "root",
              backendDOMNodeId: 808,
            },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(56, "1");
    expect(snapshot.content.content).toContain('StaticText "Upload or Drag Image"');
    expect(snapshot.content.content).not.toContain("InlineTextBox");
    expect(snapshot.nodeCount).toBe(2);
    resolver.dispose();
  });

  it("allows root about:blank tab while keeping OOPIF about:blank#frag redacted", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-frag") {
        if (method === "Target.getTargetInfo") {
          return { targetInfo: { url: "about:blank#frag" } };
        }
        throw new Error(`Must NOT send ${method} to placeholder OOPIF!`);
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: "about:blank" } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "about:blank", title: "" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 56 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-frag",
        targetInfo: { targetId: "frame-frag", type: "iframe", url: "about:blank#frag" },
      },
    });

    const { snapshot } = await resolver.captureSnapshot(56, "1");
    expect(snapshot.content.origin).toBe("opaque");
    expect(snapshot.content.content).toContain("redacted: PROTECTED_ORIGIN");
    // Only the URL-only Target.getTargetInfo probe is permitted for placeholder OOPIFs;
    // zero DOM, AX, Page, or Runtime commands may be sent.
    expect(
      fake.commands.filter(
        (c) => c.target.sessionId === "sess-frag" && c.method !== "Target.getTargetInfo",
      ),
    ).toEqual([]);
    resolver.dispose();
  });

  it("isolates AbortSignal across concurrent ensureTabPrepared callers", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releasePageEnable!: () => void;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.enable") {
        return new Promise((resolve) => {
          releasePageEnable = () => resolve({});
        });
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const acA = new AbortController();
    const callerA = resolver.ensureTabPrepared(57, acA.signal);
    const callerB = resolver.ensureTabPrepared(57);

    await vi.waitFor(() => expect(releasePageEnable).toBeDefined());
    acA.abort(Object.assign(new Error("caller-a-cancelled"), { name: "AbortError" }));
    await expect(callerA).rejects.toThrow("caller-a-cancelled");

    releasePageEnable();
    await expect(callerB).resolves.toBe("1");
    resolver.dispose();
  });

  it("onTabDetached with stale expectedAttachmentGeneration preserves replacement attachment cache and ref high-water mark", async () => {
    const storage = createMemoryStorage();
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/p` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/p`, title: "P" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "b", role: { value: "button" }, name: { value: "Btn" }, frameId: "root", backendDOMNodeId: 1 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy, storage });
    fake.bumpAttachment(60); // gen "1"
    fake.bumpAttachment(60); // gen "2"
    const s1 = await resolver.captureSnapshot(60, "1");
    expect(s1.snapshot.attachmentGeneration).toBe("2");
    expect(s1.snapshot.refs.map((r) => r.ref)).toEqual(["@e1"]);

    // Stale detach for gen "1" MUST NOT wipe gen "2" cache or ref counter.
    resolver.onTabDetached(60, "1");
    expect(resolver.getVisibleRefs(60, "1").map((r) => r.ref)).toEqual(["@e1"]);
    const s2 = await resolver.captureSnapshot(60, "1");
    expect(s2.snapshot.refs.map((r) => r.ref)).toEqual(["@e2"]);

    // reuseCachedIfPresent returns cached refs without retiring or running another capture.
    const axCountBefore = fake.commands.filter((c) => c.method === "Accessibility.getFullAXTree").length;
    const cached = await resolver.captureSnapshot(60, "1", { reuseCachedIfPresent: true });
    expect(cached.snapshot.refs.map((r) => r.ref)).toEqual(["@e2"]);
    expect(fake.commands.filter((c) => c.method === "Accessibility.getFullAXTree").length).toBe(axCountBefore);
    resolver.dispose();
  });

  it("handles scoped child fence: root preserved on child change, new iframe allowed, Page.frameDetached drops refs, requested frameId throws", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseChildAx!: () => void;
    let mode: "change" | "new" | "detach" | "target" = "change";
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-ch") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-ch", parentId: "root", url: `${ORIGIN_B}/ch` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return new Promise((resolve) => {
            releaseChildAx = () =>
              resolve({
                nodes: [
                  { nodeId: "cb", role: { value: "button" }, name: { value: "ChildBtn" }, frameId: "frame-ch", backendDOMNodeId: 91 },
                ],
              });
          });
        }
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames:
              mode === "detach"
                ? [{ frame: { id: "same-ch", parentId: "root", url: `${ORIGIN_A}/same` } }]
                : [],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "same-ch") {
          return new Promise((resolve) => {
            releaseChildAx = () =>
              resolve({
                nodes: [
                  { nodeId: "sb", role: { value: "button" }, name: { value: "SameBtn" }, frameId: "same-ch", backendDOMNodeId: 92 },
                ],
              });
          });
        }
        return {
          nodes: [
            { nodeId: "rb", role: { value: "button" }, name: { value: "RootBtn" }, frameId: "root", backendDOMNodeId: 90 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-ch",
        targetInfo: { targetId: "frame-ch", type: "iframe", url: `${ORIGIN_B}/ch` },
      },
    });

    // 1. Child nav mid-snapshot keeps root refs and marks changed child.
    const pChange = resolver.captureSnapshot(61, "1");
    await vi.waitFor(() => expect(releaseChildAx).toBeDefined());
    fake.emitEvent({
      source: { tabId: 61, sessionId: "sess-ch" },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-ch", parentId: "root", url: `${ORIGIN_B}/ch2` } },
    });
    releaseChildAx();
    const rChange = await pChange;
    expect(rChange.snapshot.content.content).toContain("RootBtn");
    expect(rChange.snapshot.content.content).toContain('[frame "frame-ch" changed during capture]');
    expect(rChange.snapshot.refs.some((r) => r.frameId === "root")).toBe(true);
    expect(rChange.snapshot.refs.some((r) => r.frameId === "frame-ch")).toBe(false);

    // 2. Newly added uncaptured iframe loading mid-snapshot succeeds cleanly.
    mode = "new";
    releaseChildAx = undefined!;
    const pNew = resolver.captureSnapshot(61, "1");
    await vi.waitFor(() => expect(releaseChildAx).toBeDefined());
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-brand-new",
        targetInfo: { targetId: "frame-new", type: "iframe", url: `${ORIGIN_B}/new` },
      },
    });
    releaseChildAx();
    const rNew = await pNew;
    expect(rNew.snapshot.content.content).toContain("RootBtn");
    expect(rNew.snapshot.content.content).toContain("ChildBtn");

    // 3. Page.frameDetached mid-snapshot succeeds and drops removed child's refs.
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Target.detachedFromTarget",
      params: { sessionId: "sess-ch" },
    });
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Target.detachedFromTarget",
      params: { sessionId: "sess-brand-new" },
    });
    mode = "detach";
    releaseChildAx = undefined!;
    const pDetach = resolver.captureSnapshot(61, "1");
    await vi.waitFor(() => expect(releaseChildAx).toBeDefined());
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Page.frameDetached",
      params: { frameId: "same-ch" },
    });
    releaseChildAx();
    const rDetach = await pDetach;
    expect(rDetach.snapshot.content.content).toContain("RootBtn");
    expect(rDetach.snapshot.content.content).toContain('[frame "same-ch" changed during capture]');
    expect(rDetach.snapshot.refs.some((r) => r.frameId === "same-ch")).toBe(false);

    // 4. Requested frameId changing mid-snapshot throws retryable STALE_ELEMENT_REF.
    mode = "target";
    fake.emitEvent({
      source: { tabId: 61 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-ch",
        targetInfo: { targetId: "frame-ch", type: "iframe", url: `${ORIGIN_B}/ch` },
      },
    });
    releaseChildAx = undefined!;
    const pTarget = resolver.captureSnapshot(61, "1", { frameId: "frame-ch" });
    await vi.waitFor(() => expect(releaseChildAx).toBeDefined());
    fake.emitEvent({
      source: { tabId: 61, sessionId: "sess-ch" },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-ch", parentId: "root", url: `${ORIGIN_B}/ch-nav` } },
    });
    releaseChildAx();
    await expect(pTarget).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    resolver.dispose();
  });

  it("handles all 3 refreshFrameTree races atomically without overwriting live verdicts", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseOopifBTree!: () => void;
    let releaseTargets!: () => void;
    let raceMode: "oopif-a" | "same-child" | "replace" = "oopif-a";

    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-a") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "frame-a", parentId: "root", url: `${ORIGIN_B}/a` } } };
        }
        return {};
      }
      if (target.sessionId === "sess-b" && method === "Page.getFrameTree") {
        return new Promise((resolve) => {
          releaseOopifBTree = () =>
            resolve({ frameTree: { frame: { id: "frame-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
        });
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames:
              raceMode === "same-child"
                ? [{ frame: { id: "same-race", parentId: "root", url: `${ORIGIN_A}/ok` } }]
                : [],
          },
        };
      }
      return {};
    });

    vi.mocked(fake.port.getTargets).mockImplementation(() => {
      if (raceMode === "same-child" || raceMode === "replace") {
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      }
      return Promise.resolve([]);
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    // Race 1: OOPIF A becomes protected during OOPIF B Page.getFrameTree.
    fake.emitEvent({
      source: { tabId: 62 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-a", targetInfo: { targetId: "frame-a", type: "iframe", url: `${ORIGIN_B}/a` } },
    });
    fake.emitEvent({
      source: { tabId: 62 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-b", targetInfo: { targetId: "frame-b", type: "iframe", url: `${ORIGIN_B}/b` } },
    });
    const r1 = resolver.verifyScreenshotFramePolicy(62);
    await vi.waitFor(() => expect(releaseOopifBTree).toBeDefined());
    fake.emitEvent({
      source: { tabId: 62 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "frame-a", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/x.html` } },
    });
    releaseOopifBTree();
    await expect(r1).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(62)).toBe(true);

    // Race 2: Same-process child becomes protected during getTargets().
    raceMode = "same-child";
    releaseTargets = undefined!;
    fake.emitEvent({
      source: { tabId: 63 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-x", targetInfo: { targetId: "frame-x", type: "iframe", url: `${ORIGIN_B}/x` } },
    });
    const r2 = resolver.verifyScreenshotFramePolicy(63);
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 63 },
      method: "Page.frameNavigated",
      params: { frame: { id: "same-race", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/y.html` } },
    });
    releaseTargets();
    await expect(r2).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(63)).toBe(true);

    // Race 3: OOPIF detached & replaced with protected OOPIF during getTargets().
    raceMode = "replace";
    releaseTargets = undefined!;
    fake.emitEvent({
      source: { tabId: 64 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-old", targetInfo: { targetId: "frame-old", type: "iframe", url: `${ORIGIN_B}/old` } },
    });
    const r3 = resolver.verifyScreenshotFramePolicy(64);
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 64 },
      method: "Target.detachedFromTarget",
      params: { sessionId: "sess-old" },
    });
    fake.emitEvent({
      source: { tabId: 64 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-new", targetInfo: { targetId: "frame-new", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/z.html` } },
    });
    releaseTargets();
    await expect(r3).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(64)).toBe(true);
    resolver.dispose();
  });

  it("keeps withSnapshotLock serialized for caller C when middle waiter B aborts", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let activeSnapshots = 0;
    let maxConcurrent = 0;
    let releaseFirst!: () => void;
    let firstHeld = true;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/lock` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/lock`, title: "Lock" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        activeSnapshots += 1;
        maxConcurrent = Math.max(maxConcurrent, activeSnapshots);
        if (firstHeld) {
          firstHeld = false;
          return new Promise((resolve) => {
            releaseFirst = () => {
              activeSnapshots -= 1;
              resolve({ nodes: [] });
            };
          });
        }
        activeSnapshots -= 1;
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const acB = new AbortController();
    const callA = resolver.captureSnapshot(65, "1");
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    const callB = resolver.captureSnapshot(65, "1", {}, acB.signal);
    acB.abort(Object.assign(new Error("b-cancelled"), { name: "AbortError" }));
    await expect(callB).rejects.toThrow("b-cancelled");

    const callC = resolver.captureSnapshot(65, "1");
    // Give microtasks a chance; C MUST still be waiting for A.
    await Promise.resolve();
    await Promise.resolve();
    expect(maxConcurrent).toBe(1);
    releaseFirst();
    await Promise.all([callA, callC]);
    expect(maxConcurrent).toBe(1);
    resolver.dispose();
  });

  it("redacts mirrored sensitive listbox AX name and omits OTP text in open-shadow fallback FORM", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/sens` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/sens`, title: "Sens" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 3,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 810,
                        nodeType: 1,
                        nodeName: "FORM",
                        children: [
                          {
                            nodeId: 5,
                            backendNodeId: 811,
                            nodeType: 1,
                            nodeName: "TEXTAREA",
                            attributes: ["autocomplete", "one-time-code"],
                            children: [{ nodeId: 6, nodeType: 3, nodeName: "#text", nodeValue: "OTP_SECRET_999" }],
                          },
                          {
                            nodeId: 7,
                            nodeType: 3,
                            nodeName: "#text",
                            nodeValue: "Public Form Label",
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "lb1",
              role: { value: "listbox" },
              name: { value: "MIRRORED_SECRET" },
              value: { value: "MIRRORED_SECRET" },
              frameId: "root",
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 810) {
        return { model: { border: [0, 0, 100, 0, 100, 40, 0, 40], content: [0, 0, 100, 0, 100, 40, 0, 40] } };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 810) {
        return { object: { objectId: "obj-810" } };
      }
      if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-810") {
        return { result: { type: "boolean", value: true } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(66, "1");
    expect(snapshot.content.content).not.toContain("MIRRORED_SECRET");
    expect(snapshot.content.content).not.toContain("OTP_SECRET_999");
    expect(snapshot.content.content).toContain("Public Form Label");
    expect(snapshot.refs.every((r) => !r.name?.content?.includes("MIRRORED_SECRET"))).toBe(true);
    resolver.dispose();
  });

  it("blocks about:blank urlFragment/#/? on same-process child frames and avoids unhandled rejections on failed prepare", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let failPrepare = false;
    const fake = createFakeCdpPort((_target, method) => {
      if (failPrepare && method === "Page.enable") {
        return Promise.reject(new Error("prepare boom"));
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: "about:blank" },
            childFrames: [
              { frame: { id: "frag", parentId: "root", url: "about:blank", urlFragment: "#child" } },
              { frame: { id: "hash", parentId: "root", url: "about:blank#" } },
              { frame: { id: "query", parentId: "root", url: "about:blank?" } },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: "about:blank", title: "" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(67, "1");
    expect(snapshot.content.origin).toBe("opaque");
    expect(snapshot.content.content).toContain('[frame "frag" redacted: PROTECTED_ORIGIN]');
    expect(snapshot.content.content).toContain('[frame "hash" redacted: PROTECTED_ORIGIN]');
    expect(snapshot.content.content).toContain('[frame "query" redacted: PROTECTED_ORIGIN]');

    // Failed ensureTabPrepared must reject cleanly without an unhandled rejection from prepare.finally().
    failPrepare = true;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(resolver.ensureTabPrepared(68)).rejects.toThrow("prepare boom");
      await new Promise<void>((r) => setTimeout(r, 0));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    resolver.dispose();
  });

  it("reconciles child protected nav during root Page.getFrameTree, cross-session Page.frameDetached, and descendant ancestry blocking", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseRootTree!: () => void;
    let releaseBTree!: () => void;
    let phase: "root-race" | "cross-detach" | "ancestry" = "root-race";

    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-a") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "frame-a", parentId: "root", url: `${ORIGIN_B}/a` },
              childFrames: [
                { frame: { id: "frame-a-child", parentId: "frame-a", url: `${ORIGIN_B}/a-sub` } },
              ],
            },
          };
        }
        if (method === "Page.createIsolatedWorld" || method === "Runtime.evaluate") {
          throw new Error(`Must NOT dispatch ${method} for descendant of blocked OOPIF!`);
        }
        return {};
      }
      if (target.sessionId === "sess-b" && method === "Page.getFrameTree") {
        if (phase === "ancestry") {
          return new Promise((resolve) => {
            releaseBTree = () =>
              resolve({ frameTree: { frame: { id: "frame-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
          });
        }
        return { frameTree: { frame: { id: "frame-b", parentId: "root", url: `${ORIGIN_B}/b` } } };
      }
      if (target.sessionId === "sess-nested-oopif") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "nested-oopif", parentId: "same-parent", url: `${ORIGIN_B}/nested` } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "no", role: { value: "button" }, name: { value: "NestedOopifBtn" }, frameId: "nested-oopif", backendDOMNodeId: 77 },
            ],
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (phase === "root-race") {
          return new Promise((resolve) => {
            releaseRootTree = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [{ frame: { id: "same-root-race", parentId: "root", url: `${ORIGIN_A}/ok` } }],
                },
              });
          });
        }
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames:
              phase === "cross-detach"
                ? [{ frame: { id: "same-parent", parentId: "root", url: `${ORIGIN_A}/parent` } }]
                : [],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "same-parent") {
          return { nodes: [] };
        }
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    // 1. Same-process child navigates to chrome-extension:// DURING root Page.getFrameTree await.
    const vp = resolver.verifyScreenshotFramePolicy(70);
    await vi.waitFor(() => expect(releaseRootTree).toBeDefined());
    fake.emitEvent({
      source: { tabId: 70 },
      method: "Page.frameNavigated",
      params: { frame: { id: "same-root-race", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/x.html` } },
    });
    releaseRootTree();
    await expect(vp).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(70)).toBe(true);

    // 2. Cross-session Page.frameDetached removes nested OOPIF descendant ref & session.
    phase = "cross-detach";
    fake.emitEvent({
      source: { tabId: 71 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-nested-oopif",
        targetInfo: { targetId: "nested-oopif", type: "iframe", url: `${ORIGIN_B}/nested` },
      },
    });
    fake.emitEvent({
      source: { tabId: 71 },
      method: "Page.frameNavigated",
      params: { frame: { id: "nested-oopif", parentId: "same-parent", url: `${ORIGIN_B}/nested` } },
    });
    const beforeDetach = await resolver.captureSnapshot(71, "1");
    expect(beforeDetach.snapshot.refs.some((r) => r.frameId === "nested-oopif")).toBe(true);
    fake.emitEvent({
      source: { tabId: 71 },
      method: "Page.frameDetached",
      params: { frameId: "same-parent" },
    });
    expect(resolver.getVisibleRefs(71, "1").some((r) => r.frameId === "nested-oopif")).toBe(false);

    // 3. OOPIF A becoming protected during OOPIF B Page.getFrameTree blocks A's same-process child.
    phase = "ancestry";
    fake.emitEvent({
      source: { tabId: 72 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-a", targetInfo: { targetId: "frame-a", type: "iframe", url: `${ORIGIN_B}/a` } },
    });
    fake.emitEvent({
      source: { tabId: 72 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-b", targetInfo: { targetId: "frame-b", type: "iframe", url: `${ORIGIN_B}/b` } },
    });
    const snapAnc = resolver.captureSnapshot(72, "1");
    await vi.waitFor(() => expect(releaseBTree).toBeDefined());
    fake.emitEvent({
      source: { tabId: 72 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "frame-a", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/a.html` } },
    });
    releaseBTree();
    await snapAnc;
    phase = "cross-detach";
    // After parent OOPIF A becomes blocked, targeted readText on frame-a-child must refuse
    // (STALE_ELEMENT_REF once pruned from framesById, or FRAME_NOT_FOUND) with ZERO JS/world calls.
    await expect(resolver.readText(72, "1", { frameId: "frame-a-child" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        (err.protocolError.code === "STALE_ELEMENT_REF" ||
          err.protocolError.code === "FRAME_NOT_FOUND"),
    );
    expect(
      fake.commands.filter(
        (c) =>
          c.target.sessionId === "sess-a" &&
          (c.method === "Page.createIsolatedWorld" || c.method === "Runtime.evaluate"),
      ),
    ).toEqual([]);
    resolver.dispose();
  });

  it("redacts sensitive SELECT>OPTION subtree, preserves harmless unmatched textbox label, and handles DOM-phase/coords/detach races", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseDoc!: () => void;
    let releaseTargets!: () => void;
    let mode: "select" | "dom-nav" | "coords-nav" | "detach-refresh" = "select";

    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/r` },
            childFrames:
              mode === "dom-nav" || mode === "coords-nav"
                ? [{ frame: { id: "child-r", parentId: "root", url: `${ORIGIN_A}/child` } }]
                : [],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r`, title: "R" } } };
      }
      if (method === "DOM.getDocument") {
        if (mode === "dom-nav") {
          return new Promise((resolve) => {
            releaseDoc = () => resolve({ root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } });
          });
        }
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 3,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 910,
                        nodeType: 1,
                        nodeName: "SELECT",
                        attributes: ["autocomplete", "one-time-code"],
                        children: [
                          {
                            nodeId: 5,
                            backendNodeId: 911,
                            nodeType: 1,
                            nodeName: "OPTION",
                            children: [{ nodeId: 6, nodeType: 3, nodeName: "#text", nodeValue: "PRETEND_OTP" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "child-r") {
          return {
            nodes: [
              { nodeId: "cb", role: { value: "button" }, name: { value: "ChildNavBtn" }, frameId: "child-r", backendDOMNodeId: 920 },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "em", role: { value: "textbox" }, name: { value: "Email" }, value: { value: "alice@example.com" }, frameId: "root" },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [1, 1, 50, 1, 50, 20, 1, 20], content: [1, 1, 50, 1, 50, 20, 1, 20] } };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 920, frameId: "child-r", nodeId: 9 };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-920" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: "ok" } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    // 1. Open-shadow SELECT[autocomplete=one-time-code] > OPTION("PRETEND_OTP") omitted;
    // harmless unmatched textbox label "Email" preserved while value "alice@example.com" is redacted.
    const { snapshot } = await resolver.captureSnapshot(75, "1");
    expect(snapshot.content.content).not.toContain("PRETEND_OTP");
    expect(snapshot.refs.every((r) => !r.name?.content?.includes("PRETEND_OTP"))).toBe(true);
    expect(snapshot.content.content).toContain('"Email"');
    expect(snapshot.content.content).not.toContain("alice@example.com");

    // 2. includeHidden: true + child nav between DOM.getDocument and child AX read drops changed child.
    mode = "dom-nav";
    const pDomNav = resolver.captureSnapshot(76, "1", { includeHidden: true });
    await vi.waitFor(() => expect(releaseDoc).toBeDefined());
    fake.emitEvent({
      source: { tabId: 76 },
      method: "Page.frameNavigated",
      params: { frame: { id: "child-r", parentId: "root", url: `${ORIGIN_A}/child-new` } },
    });
    releaseDoc();
    const rDomNav = await pDomNav;
    expect(rDomNav.snapshot.content.content).toContain('[frame "child-r" changed during capture]');
    expect(rDomNav.snapshot.refs.some((r) => r.frameId === "child-r")).toBe(false);

    // 3. readText({ frameId, target: coords }) detects child nav during getTargets() -> STALE_ELEMENT_REF.
    mode = "coords-nav";
    fake.emitEvent({
      source: { tabId: 77 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-dummy", targetInfo: { targetId: "dummy", type: "iframe", url: `${ORIGIN_B}/d` } },
    });
    await resolver.captureSnapshot(77, "1");
    vi.mocked(fake.port.getTargets).mockImplementationOnce(
      () => new Promise((resolve) => { releaseTargets = () => resolve([]); }),
    );
    const pCoords = resolver.readText(77, "1", {
      frameId: "child-r",
      target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
    });
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 77 },
      method: "Page.frameNavigated",
      params: { frame: { id: "child-r", parentId: "root", url: `${ORIGIN_A}/child-coords-nav` } },
    });
    releaseTargets();
    await expect(pCoords).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );

    // 4. Target detached during refreshFrameTree throws STALE_ELEMENT_REF (not FRAME_NOT_FOUND).
    mode = "detach-refresh";
    releaseTargets = undefined!;
    vi.mocked(fake.port.getTargets).mockImplementationOnce(
      () => new Promise((resolve) => { releaseTargets = () => resolve([]); }),
    );
    const pDet = resolver.readText(77, "1", { frameId: "child-r" });
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 77 },
      method: "Page.frameDetached",
      params: { frameId: "child-r" },
    });
    releaseTargets();
    await expect(pDet).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    resolver.dispose();
  });

  it("fences competing refreshes in reverse order, swap during root refresh, fresh blocked parent, and ancestry races", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let rootTreeCount = 0;
    let releaseFirstRoot!: () => void;
    let releaseSwapRoot!: () => void;
    let releaseNewParentRoot!: () => void;
    let releaseIsolated!: () => void;
    let releasePersist!: () => void;
    let holdPersist = false;
    let phase: "competing" | "swap" | "new-parent" | "new-parent-ready" | "isolated-race" | "snap-persist" = "competing";

    const storage: StorageSessionLike = {
      async get() { return {}; },
      set() {
        if (!holdPersist) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releasePersist = resolve;
        });
      },
    };

    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-own") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "own-root", parentId: "root", url: `${ORIGIN_B}/own` },
              childFrames: [
                { frame: { id: "own-child", parentId: "own-root", url: `${ORIGIN_B}/own-sub` } },
              ],
            },
          };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          if (phase === "snap-persist" && params?.frameId === "own-child") {
            return {
              nodes: [
                { nodeId: "oc", role: { value: "button" }, name: { value: "SubBtn" }, frameId: "own-child", backendDOMNodeId: 505 },
              ],
            };
          }
          return { nodes: [] };
        }
        if (method === "Page.createIsolatedWorld" && params?.frameId === "own-child") {
          return new Promise((resolve) => {
            releaseIsolated = () => resolve({ executionContextId: 99 });
          });
        }
        if (method === "Runtime.evaluate" && phase === "isolated-race") {
          throw new Error("Must NOT dispatch Runtime.evaluate after owning OOPIF became protected!");
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        rootTreeCount += 1;
        if (phase === "competing" && rootTreeCount === 1) {
          return new Promise((resolve) => {
            releaseFirstRoot = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/stale` },
                },
              });
          });
        }
        if (phase === "swap") {
          return new Promise((resolve) => {
            releaseSwapRoot = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [
                    { frame: { id: "swap-child", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/blocked.html` } },
                  ],
                },
              });
          });
        }
        if (phase === "new-parent") {
          return new Promise((resolve) => {
            releaseNewParentRoot = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [
                    {
                      frame: { id: "blocked-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                      childFrames: [
                        { frame: { id: "new-oopif", parentId: "blocked-parent", url: `${ORIGIN_B}/ok` } },
                      ],
                    },
                  ],
                },
              });
          });
        }
        if (phase === "new-parent-ready") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "blocked-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                  childFrames: [
                    { frame: { id: "new-oopif", parentId: "blocked-parent", url: `${ORIGIN_B}/ok` } },
                  ],
                },
              ],
            },
          };
        }
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/fresh` } } };
      }
      if (method === "Runtime.evaluate") {
        if (typeof params?.expression === "string" && params.expression.includes("innerText")) {
          return { result: { value: "Fresh" } };
        }
        return { result: { value: { url: `${ORIGIN_A}/fresh`, title: "Fresh" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy, storage });

    // 1. Single-flight refreshFrameTree serializes overlapping callers FIFO without spurious supersession STALE_ELEMENT_REF.
    const rSlow = resolver.readText(80, "1");
    await vi.waitFor(() => expect(releaseFirstRoot).toBeDefined());
    const vQueued = resolver.verifyScreenshotFramePolicy(80);
    // Queued caller must NOT dispatch a second root Page.getFrameTree while rSlow holds the gate.
    await Promise.resolve();
    await Promise.resolve();
    expect(rootTreeCount).toBe(1);
    releaseFirstRoot();
    await expect(rSlow).resolves.toMatchObject({ tabId: 80 });
    await expect(vQueued).resolves.toEqual({ attachmentGeneration: "1" });
    expect(rootTreeCount).toBe(2);

    // 2. Page.frameDetached({ reason: "swap" }) during root refresh preserves fresh protected verdict.
    // Seed tab 81 resolver state first so the cached allowed entry is actually established.
    phase = "swap";
    await resolver.ensureTabPrepared(81);
    fake.emitEvent({
      source: { tabId: 81 },
      method: "Page.frameNavigated",
      params: { frame: { id: "swap-child", parentId: "root", url: `${ORIGIN_A}/old-ok` } },
    });
    const vpSwap = resolver.verifyScreenshotFramePolicy(81);
    await vi.waitFor(() => expect(releaseSwapRoot).toBeDefined());
    fake.emitEvent({
      source: { tabId: 81 },
      method: "Page.frameDetached",
      params: { frameId: "swap-child", reason: "swap" },
    });
    releaseSwapRoot();
    await expect(vpSwap).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(81)).toBe(true);

    // 3. Newly-attached OOPIF during root refresh uses fresh tree's authoritative blocked parent.
    phase = "new-parent";
    const vpParent = resolver.verifyScreenshotFramePolicy(82);
    await vi.waitFor(() => expect(releaseNewParentRoot).toBeDefined());
    fake.emitEvent({
      source: { tabId: 82 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-new-child",
        targetInfo: { targetId: "new-oopif", type: "iframe", url: `${ORIGIN_B}/ok` },
      },
    });
    releaseNewParentRoot();
    await expect(vpParent).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(82)).toBe(true);
    // Keep protected-parent -> new-oopif present in Page.getFrameTree for follow-up readText refusal.
    phase = "new-parent-ready";
    const childCmdsBefore = fake.commands.filter(
      (c) =>
        c.target.sessionId === "sess-new-child" &&
        (c.method === "Runtime.evaluate" || c.method === "Page.createIsolatedWorld"),
    ).length;
    await expect(resolver.readText(82, "1", { frameId: "new-oopif" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "FRAME_NOT_FOUND",
    );
    expect(
      fake.commands.filter(
        (c) =>
          c.target.sessionId === "sess-new-child" &&
          (c.method === "Runtime.evaluate" || c.method === "Page.createIsolatedWorld"),
      ).length,
    ).toBe(childCmdsBefore);

    // 4. Owning OOPIF becoming protected while Page.createIsolatedWorld is pending prevents Runtime.evaluate.
    phase = "isolated-race";
    fake.emitEvent({
      source: { tabId: 83 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-own",
        targetInfo: { targetId: "own-root", type: "iframe", url: `${ORIGIN_B}/own` },
      },
    });
    await resolver.captureSnapshot(83, "1");
    const readIso = resolver.readText(83, "1", { frameId: "own-child" });
    await vi.waitFor(() => expect(releaseIsolated).toBeDefined());
    fake.emitEvent({
      source: { tabId: 83 },
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: { targetId: "own-root", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
      },
    });
    releaseIsolated();
    await expect(readIso).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );

    // 5. Owning OOPIF becoming protected during targeted captureSnapshot recordRefCounterHighWater() rejects publication.
    phase = "snap-persist";
    fake.emitEvent({
      source: { tabId: 84 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-own",
        targetInfo: { targetId: "own-root", type: "iframe", url: `${ORIGIN_B}/own` },
      },
    });
    await resolver.captureSnapshot(84, "1");
    holdPersist = true;
    const snapPersist = resolver.captureSnapshot(84, "1", { frameId: "own-child" });
    await vi.waitFor(() => expect(releasePersist).toBeDefined());
    fake.emitEvent({
      source: { tabId: 84 },
      method: "Target.targetInfoChanged",
      params: {
        targetInfo: { targetId: "own-root", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
      },
    });
    releasePersist();
    await expect(snapPersist).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    resolver.dispose();
  });

  it("verifyScreenshotFramePolicy rejects root about:blank#frag/#/? and allows bare root about:blank", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let rootUrl = "about:blank";
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: rootUrl } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    // Bare root about:blank succeeds.
    await expect(resolver.verifyScreenshotFramePolicy(88)).resolves.toEqual({
      attachmentGeneration: "1",
    });

    // Root about:blank#frag, about:blank#, and about:blank? all fail with SCREENSHOT_UNAVAILABLE.
    for (const bad of ["about:blank#frag", "about:blank#", "about:blank?"]) {
      rootUrl = bad;
      await expect(resolver.verifyScreenshotFramePolicy(88)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
    }
    resolver.dispose();
  });

  it("R7-1: losing refresh clones live entries and defers domainsEnabled until final commit fence", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseSlowChildTree!: () => void;
    let firstChildTree = true;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-iso") {
        if (method === "Page.getFrameTree") {
          if (firstChildTree) {
            firstChildTree = false;
            // Losing refresh pauses AFTER enabling child domains (on child Page.getFrameTree).
            return new Promise((resolve) => {
              releaseSlowChildTree = () =>
                resolve({
                  frameTree: {
                    frame: {
                      id: "frame-iso",
                      parentId: "root",
                      url: `chrome-extension://${OWN_EXT_ID}/stale-protected.html`,
                    },
                  },
                });
            });
          }
          return { frameTree: { frame: { id: "frame-iso", parentId: "root", url: `${ORIGIN_B}/ok` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "frame-iso", parentId: "root", url: `${ORIGIN_B}/ok` } }],
          },
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(101);
    fake.emitEvent({
      source: { tabId: 101 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-iso", targetInfo: { targetId: "frame-iso", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });

    // Losing refresh enables child domains (deferred!) and pauses on child Page.getFrameTree.
    const losing = resolver.verifyScreenshotFramePolicy(101);
    await vi.waitFor(() => expect(releaseSlowChildTree).toBeDefined());

    // Live topology event updates frame-iso while losing refresh is in flight.
    fake.emitEvent({
      source: { tabId: 101 },
      method: "Page.frameNavigated",
      params: { frame: { id: "frame-iso", parentId: "root", url: `${ORIGIN_B}/ok` } },
    });

    // Under single-flight refreshFrameTree, a second caller queues behind losing.
    const second = resolver.verifyScreenshotFramePolicy(101);
    await Promise.resolve();
    await Promise.resolve();
    expect(
      fake.commands.filter((c) => c.target.sessionId === "sess-iso" && c.method === "Page.enable").length,
    ).toBe(1);

    // Losing refresh receives stale protected URL after live event -> throws retryable STALE_ELEMENT_REF
    // without mutating live state.framesById entries or marking domainsEnabled=true.
    releaseSlowChildTree();
    await expect(losing).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );

    // Queued second refresh runs after losing fails; because losing deferred domainsEnabled,
    // second runs its own child Page.enable (>= 2 total calls) and succeeds cleanly.
    const winning = await second;
    expect(winning.attachmentGeneration).toBe("1");
    expect(resolver.hasBlockedFrames(101)).toBe(false);
    expect(resolver.hasProtectedFrames(101)).toBe(false);
    const childEnables = fake.commands.filter(
      (c) => c.target.sessionId === "sess-iso" && c.method === "Page.enable",
    );
    expect(childEnables.length).toBeGreaterThanOrEqual(2);
    resolver.dispose();
  });

  it("R7-2: swap reconciliation preserves fresh protected verdicts in independent single-frame fixtures", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const exemptUrls = ["about:srcdoc", "data:text/plain,hello", "about:blank#old"];

    // Cases 1-3: each exempt URL in its own independent single-frame fixture.
    for (let i = 0; i < exemptUrls.length; i++) {
      let releaseRoot!: () => void;
      const fake = createFakeCdpPort((_target, method) => {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseRoot = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [
                    { frame: { id: "ch", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
                  ],
                },
              });
          });
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const tabId = 110 + i;
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({
        source: { tabId },
        method: "Page.frameNavigated",
        params: { frame: { id: "ch", parentId: "root", url: exemptUrls[i]! } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(tabId);
      await vi.waitFor(() => expect(releaseRoot).toBeDefined());
      fake.emitEvent({
        source: { tabId },
        method: "Page.frameDetached",
        params: { frameId: "ch", reason: "swap" },
      });
      releaseRoot();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(tabId)).toBe(true);
      resolver.dispose();
    }

    // Case 4: newly-attached allowed OOPIF vs fresh protected rootTree.
    {
      let releaseRoot!: () => void;
      const fake = createFakeCdpPort((_target, method) => {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseRoot = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [
                    { frame: { id: "ch-new", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/q.html` } },
                  ],
                },
              });
          });
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(114);
      const vp = resolver.verifyScreenshotFramePolicy(114);
      await vi.waitFor(() => expect(releaseRoot).toBeDefined());
      fake.emitEvent({
        source: { tabId: 114 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-new-allowed", targetInfo: { targetId: "ch-new", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      releaseRoot();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(114)).toBe(true);
      resolver.dispose();
    }

    // Case 5: already-attached OOPIF with contradictory getTargets() exempt URL vs fresh protected rootTree.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-contra") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "ch-contra", parentId: "root", url: "data:text/plain,hello" } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "ch-contra", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/r.html` } },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockResolvedValue([
        {
          id: "ch-contra",
          type: "iframe" as unknown as "other",
          title: "",
          url: "data:text/plain,hello",
          attached: true,
        },
      ]);
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(115);
      fake.emitEvent({
        source: { tabId: 115 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-contra", targetInfo: { targetId: "ch-contra", type: "iframe", url: "data:text/plain,hello" } },
      });
      await expect(resolver.verifyScreenshotFramePolicy(115)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(115)).toBe(true);
      resolver.dispose();
    }
  });

  it("R7-3a: same-URL Target.targetInfoChanged preserves fresh protected-parent ancestry on initial attach", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // Case 1: initial attach under protected-parent + same-URL targetInfoChanged during getTargets().
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-anc") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "oopif-child", parentId: "protected-parent", url: `${ORIGIN_B}/child` } } };
          }
          if (method === "Runtime.evaluate" || method === "Page.createIsolatedWorld") {
            throw new Error(`Must NOT execute ${method} on child under protected parent!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                  childFrames: [
                    { frame: { id: "oopif-child", parentId: "protected-parent", url: `${ORIGIN_B}/child` } },
                  ],
                },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(120);
      fake.emitEvent({
        source: { tabId: 120 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-anc", targetInfo: { targetId: "oopif-child", type: "iframe", url: `${ORIGIN_B}/child` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(120);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 120 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "oopif-child", type: "iframe", url: `${ORIGIN_B}/child` } },
      });
      holdTargets = false;
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      await expect(resolver.readText(120, "1", { frameId: "oopif-child" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          (err.protocolError.code === "FRAME_NOT_FOUND" ||
            err.protocolError.code === "STALE_ELEMENT_REF"),
      );
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-anc" &&
            (c.method === "Runtime.evaluate" || c.method === "Page.createIsolatedWorld"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }
  });

  it("R7-3b: previously confirmed OOPIF reparented under protected-parent with same-URL targetInfoChanged dispatches zero DOM/AX", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let reparented = false;
    let releaseTargets!: () => void;
    let holdTargets = false;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-anc") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: {
                id: "oopif-child",
                parentId: reparented ? "protected-parent" : "root",
                url: `${ORIGIN_B}/child`,
              },
            },
          };
        }
        if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
          if (reparented) {
            throw new Error(`Must NOT dispatch ${method} to reparented OOPIF under protected parent!`);
          }
          return method === "DOM.getDocument"
            ? { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } }
            : { nodes: [] };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (!reparented) {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "oopif-child", parentId: "root", url: `${ORIGIN_B}/child` } }],
            },
          };
        }
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                childFrames: [{ frame: { id: "oopif-child", parentId: "protected-parent", url: `${ORIGIN_B}/child` } }],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });
    vi.mocked(fake.port.getTargets).mockImplementation(() => {
      if (!holdTargets) return Promise.resolve([]);
      return new Promise((resolve) => {
        releaseTargets = () => resolve([]);
      });
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(121);
    fake.emitEvent({
      source: { tabId: 121 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-anc", targetInfo: { targetId: "oopif-child", type: "iframe", url: `${ORIGIN_B}/child` } },
    });
    // Confirm oopif-child directly under root first.
    await resolver.captureSnapshot(121, "1");
    const cmdCountBefore = fake.commands.filter(
      (c) =>
        c.target.sessionId === "sess-anc" &&
        (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
    ).length;

    // Reparent under protected-parent and hold getTargets() while same-URL targetInfoChanged arrives.
    reparented = true;
    holdTargets = true;
    const snapP = resolver.captureSnapshot(121, "1");
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 121 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "oopif-child", type: "iframe", url: `${ORIGIN_B}/child` } },
    });
    holdTargets = false;
    releaseTargets();

    await snapP;
    expect(
      fake.commands.filter(
        (c) =>
          c.target.sessionId === "sess-anc" &&
          (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
      ).length,
    ).toBe(cmdCountBefore);
    expect(resolver.hasProtectedFrames(121)).toBe(true);
    resolver.dispose();
  });

  it("R7-3c: provisional about:blank OOPIF + Target.targetInfoChanged(allowed) during sibling Page.getFrameTree preserves protected-parent", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let holdSibling = true;
    let releaseSiblingTree!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-sib") {
        if (method === "Page.getFrameTree") {
          if (holdSibling) {
            holdSibling = false;
            return new Promise((resolve) => {
              releaseSiblingTree = () =>
                resolve({ frameTree: { frame: { id: "sib", parentId: "root", url: `${ORIGIN_B}/sib` } } });
            });
          }
          return { frameTree: { frame: { id: "sib", parentId: "root", url: `${ORIGIN_B}/sib` } } };
        }
        return {};
      }
      if (target.sessionId === "sess-blank") {
        if (method === "Runtime.evaluate" || method === "Page.createIsolatedWorld") {
          throw new Error(`Must NOT execute ${method} on blocked provisional child!`);
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              { frame: { id: "sib", parentId: "root", url: `${ORIGIN_B}/sib` } },
              {
                frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                childFrames: [{ frame: { id: "blank-child", parentId: "protected-parent", url: "about:blank" } }],
              },
            ],
          },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(122);
    fake.emitEvent({
      source: { tabId: 122 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-sib", targetInfo: { targetId: "sib", type: "iframe", url: `${ORIGIN_B}/sib` } },
    });
    fake.emitEvent({
      source: { tabId: 122 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-blank", targetInfo: { targetId: "blank-child", type: "iframe", url: "about:blank" } },
    });
    const vp = resolver.verifyScreenshotFramePolicy(122);
    await vi.waitFor(() => expect(releaseSiblingTree).toBeDefined());
    fake.emitEvent({
      source: { tabId: 122 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "blank-child", type: "iframe", url: `${ORIGIN_B}/upgraded` } },
    });
    releaseSiblingTree();
    await expect(vp).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(122)).toBe(true);
    await expect(resolver.readText(122, "1", { frameId: "blank-child" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        (err.protocolError.code === "FRAME_NOT_FOUND" ||
          err.protocolError.code === "STALE_ELEMENT_REF"),
    );
    resolver.dispose();
  });

  it("R7-4: refresh-discovered origin change (no CDP event) bumps revisions and invalidates in-flight readText and targeted snapshot", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childOrigin = ORIGIN_B;
    let releaseIsolated!: () => void;
    let releasePersist!: () => void;
    let holdPersist = false;
    let holdIsolated = false;

    const storage: StorageSessionLike = {
      async get() { return {}; },
      set() {
        if (!holdPersist) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releasePersist = resolve;
        });
      },
    };

    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-r74") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "r74-root", parentId: "root", url: `${childOrigin}/outer` },
              childFrames: [
                { frame: { id: "r74-child", parentId: "r74-root", url: `${childOrigin}/inner` } },
              ],
            },
          };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          if (params?.frameId === "r74-child") {
            return {
              nodes: [
                { nodeId: "btn", role: { value: "button" }, name: { value: "Go" }, frameId: "r74-child", backendDOMNodeId: 741 },
              ],
            };
          }
          return { nodes: [] };
        }
        if (method === "Page.createIsolatedWorld" && params?.frameId === "r74-child") {
          if (holdIsolated) {
            return new Promise((resolve) => {
              releaseIsolated = () => resolve({ executionContextId: 74 });
            });
          }
          return { executionContextId: 74 };
        }
        if (method === "Runtime.evaluate" && holdIsolated) {
          throw new Error("Must NOT dispatch Runtime.evaluate after refresh-discovered origin change!");
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r74-root", parentId: "root", url: `${childOrigin}/outer` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy, storage });
    fake.emitEvent({
      source: { tabId: 130 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r74", targetInfo: { targetId: "r74-root", type: "iframe", url: `${ORIGIN_B}/outer` } },
    });
    await resolver.captureSnapshot(130, "1");

    // 1. In-flight isolated-world readText invalidated by silent refresh-discovered origin change.
    holdIsolated = true;
    const readP = resolver.readText(130, "1", { frameId: "r74-child" });
    await vi.waitFor(() => expect(releaseIsolated).toBeDefined());
    childOrigin = "http://127.0.0.1:41999";
    await resolver.verifyScreenshotFramePolicy(130);
    releaseIsolated();
    await expect(readP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );

    // 2. Targeted captureSnapshot awaiting recordRefCounterHighWater() invalidated by silent origin change.
    holdIsolated = false;
    holdPersist = true;
    const snapP = resolver.captureSnapshot(130, "1", { frameId: "r74-child" });
    await vi.waitFor(() => expect(releasePersist).toBeDefined());
    childOrigin = "http://127.0.0.1:41888";
    await resolver.verifyScreenshotFramePolicy(130);
    releasePersist();
    await expect(snapP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    resolver.dispose();
  });

  it("R7-5: Target.detachedFromTarget during getTargets() removes OOPIF cleanly with no phantom frame", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseTargets!: () => void;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              { frame: { id: "phantom-oopif", parentId: "root", url: `${ORIGIN_B}/ok` } },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    vi.mocked(fake.port.getTargets).mockImplementationOnce(
      () => new Promise((resolve) => { releaseTargets = () => resolve([]); }),
    );

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    fake.emitEvent({
      source: { tabId: 140 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-phantom", targetInfo: { targetId: "phantom-oopif", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });

    const snapP = resolver.captureSnapshot(140, "1");
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 140 },
      method: "Target.detachedFromTarget",
      params: { sessionId: "sess-phantom" },
    });
    releaseTargets();

    const { snapshot } = await snapP;
    expect(snapshot.content.content).not.toContain("phantom-oopif");
    expect(resolver.hasBlockedFrames(140)).toBe(false);
    resolver.dispose();
  });

  it("R7-6: verifyScreenshotFramePolicy rethrows retryable STALE_ELEMENT_REF unchanged", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let firstRoot = true;
    let releaseFirstRoot!: () => void;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        if (firstRoot) {
          firstRoot = false;
          return new Promise((resolve) => {
            releaseFirstRoot = () =>
              resolve({ frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } });
          });
        }
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(150);
    const losing = resolver.verifyScreenshotFramePolicy(150);
    await vi.waitFor(() => expect(releaseFirstRoot).toBeDefined());
    // Bump tabNavRevision mid-refresh so the final fence throws retryable STALE_ELEMENT_REF.
    resolver.onDocumentNavigated(150);
    releaseFirstRoot();
    await expect(losing).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    await expect(resolver.verifyScreenshotFramePolicy(150)).resolves.toEqual({
      attachmentGeneration: "1",
    });
    resolver.dispose();
  });

  it("R7-5b: same-frame-ID replacement mid-refresh (protected->allowed, allowed->protected) and staged descendant removal after owner child Page.getFrameTree", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // 1. protected -> allowed replacement performed mid-refresh (during getTargets()).
    {
      let allowed = false;
      let holdTargets = false;
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-new-ok") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "rep-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          if (method === "Runtime.evaluate") {
            return { result: { value: "REPLACED_ALLOWED" } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: {
                    id: "rep-f",
                    parentId: "root",
                    url: allowed ? `${ORIGIN_B}/ok` : `chrome-extension://${OWN_EXT_ID}/p.html`,
                  },
                },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(160);
      fake.emitEvent({
        source: { tabId: 160 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-old-prot", targetInfo: { targetId: "rep-f", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      await expect(resolver.verifyScreenshotFramePolicy(160)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      holdTargets = true;
      const midP = resolver.verifyScreenshotFramePolicy(160);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 160 },
        method: "Target.detachedFromTarget",
        params: { sessionId: "sess-old-prot" },
      });
      allowed = true;
      fake.emitEvent({
        source: { tabId: 160 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-new-ok", targetInfo: { targetId: "rep-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      holdTargets = false;
      releaseTargets();
      // Old protected session detached and a new allowed incarnation replaced it during getTargets(),
      // so the refresh passes cleanly and routes readText to the replacement session.
      await expect(midP).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.hasProtectedFrames(160)).toBe(false);
      const read = await resolver.readText(160, "1", { frameId: "rep-f" });
      expect(read.content.content).toBe("REPLACED_ALLOWED");
      resolver.dispose();
    }

    // 2. allowed -> protected replacement performed mid-refresh (during getTargets()).
    {
      let allowed = true;
      let holdTargets = false;
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-ok-first") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "rep-g", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: {
                    id: "rep-g",
                    parentId: "root",
                    url: allowed ? `${ORIGIN_B}/ok` : `chrome-extension://${OWN_EXT_ID}/p.html`,
                  },
                },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(161);
      fake.emitEvent({
        source: { tabId: 161 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-ok-first", targetInfo: { targetId: "rep-g", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      await expect(resolver.verifyScreenshotFramePolicy(161)).resolves.toEqual({ attachmentGeneration: "1" });
      holdTargets = true;
      const midP = resolver.verifyScreenshotFramePolicy(161);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 161 },
        method: "Target.detachedFromTarget",
        params: { sessionId: "sess-ok-first" },
      });
      allowed = false;
      fake.emitEvent({
        source: { tabId: 161 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-prot-next", targetInfo: { targetId: "rep-g", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      holdTargets = false;
      releaseTargets();
      await expect(midP).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(161)).toBe(true);
      resolver.dispose();
    }

    // 3. Staged-only descendant removal AFTER owner child Page.getFrameTree returns (while sibling awaits Page.getFrameTree).
    {
      let releaseSibling!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-owner") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "owner-f", parentId: "root", url: `${ORIGIN_B}/owner` },
                childFrames: [{ frame: { id: "owner-desc", parentId: "owner-f", url: `${ORIGIN_B}/desc` } }],
              },
            };
          }
          return {};
        }
        if (target.sessionId === "sess-sib") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseSibling = () =>
                resolve({ frameTree: { frame: { id: "sib-f", parentId: "root", url: `${ORIGIN_B}/sib` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "owner-f", parentId: "root", url: `${ORIGIN_B}/owner` } },
                { frame: { id: "sib-f", parentId: "root", url: `${ORIGIN_B}/sib` } },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(162);
      fake.emitEvent({
        source: { tabId: 162 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-owner", targetInfo: { targetId: "owner-f", type: "iframe", url: `${ORIGIN_B}/owner` } },
      });
      fake.emitEvent({
        source: { tabId: 162 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-sib", targetInfo: { targetId: "sib-f", type: "iframe", url: `${ORIGIN_B}/sib` } },
      });
      const snapP = resolver.captureSnapshot(162, "1");
      // By the time sess-sib awaits Page.getFrameTree, sess-owner's child Page.getFrameTree has already returned owner-desc!
      await vi.waitFor(() => expect(releaseSibling).toBeDefined());
      fake.emitEvent({
        source: { tabId: 162 },
        method: "Target.detachedFromTarget",
        params: { sessionId: "sess-owner" },
      });
      releaseSibling();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).not.toContain("owner-desc");
      expect(snapshot.content.content).not.toContain("owner-f");
      resolver.dispose();
    }
  });

  it("R8-1: older refresh A committing changed allowed URL causes newer refresh B (protected child omitted from root tree) to throw retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseChildA!: () => void;
    let releaseChildB!: () => void;
    let childCalls = 0;

    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r81") {
        if (method === "Page.getFrameTree") {
          childCalls += 1;
          if (childCalls === 1) {
            return new Promise((resolve) => {
              releaseChildA = () =>
                resolve({
                  frameTree: { frame: { id: "oopif-r81", parentId: "root", url: `${ORIGIN_B}/step2` } },
                });
            });
          }
          return new Promise((resolve) => {
            releaseChildB = () =>
              resolve({
                frameTree: {
                  frame: { id: "oopif-r81", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/evil.html` },
                },
              });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        // Root tree omits the OOPIF so both A and B depend on child Page.getFrameTree.
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(201);
    fake.emitEvent({
      source: { tabId: 201 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r81", targetInfo: { targetId: "oopif-r81", type: "iframe", url: `${ORIGIN_B}/step1` } },
    });

    // Older refresh A starts first and commits changed allowed URL (/step2).
    const refreshA = resolver.verifyScreenshotFramePolicy(201);
    await vi.waitFor(() => expect(releaseChildA).toBeDefined());
    // Newer refresh B queues behind A under single-flight refreshFrameTree.
    const refreshB = resolver.verifyScreenshotFramePolicy(201);
    await Promise.resolve();
    await Promise.resolve();
    expect(childCalls).toBe(1);

    releaseChildA();
    await expect(refreshA).resolves.toEqual({ attachmentGeneration: "1" });

    // B now executes its own refresh and sees protected URL -> must refuse screenshot preflight.
    await vi.waitFor(() => expect(releaseChildB).toBeDefined());
    releaseChildB();
    await expect(refreshB).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(201)).toBe(true);
    resolver.dispose();
  });

  it("R8-2: ad/embed OOPIF detaching or closing mid-Page.enable does not block verifyScreenshotFramePolicy, readText, or captureSnapshot", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const runDetachCase = async (
      tabId: number,
      op: (resolver: TargetResolver) => Promise<void>,
      mode: "detach_event" | "target_closed_error",
    ) => {
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-ad") {
          if (method === "Page.enable") {
            if (mode === "detach_event") {
              fake.emitEvent({
                source: { tabId },
                method: "Target.detachedFromTarget",
                params: { sessionId: "sess-ad" },
              });
              return {};
            }
            throw new Error("Target closed");
          }
          if (
            method === "DOM.enable" ||
            method === "Accessibility.enable" ||
            method === "Target.setAutoAttach"
          ) {
            throw new Error(`Must NOT dispatch ${method} to detached ad OOPIF!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        if (method === "Runtime.evaluate") {
          if (typeof params?.expression === "string" && params.expression.includes("location.href")) {
            return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
          }
          return { result: { value: "Root OK" } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [] };
        }
        return {};
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-ad", targetInfo: { targetId: "ad-frame", type: "iframe", url: `${ORIGIN_B}/ad` } },
      });

      await op(resolver);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-ad" &&
            (c.method === "DOM.enable" ||
              c.method === "Accessibility.enable" ||
              c.method === "Target.setAutoAttach"),
        ),
      ).toEqual([]);
      resolver.dispose();
    };

    await runDetachCase(202, async (r) => {
      await expect(r.verifyScreenshotFramePolicy(202)).resolves.toEqual({ attachmentGeneration: "1" });
    }, "detach_event");
    await runDetachCase(222, async (r) => {
      const read = await r.readText(222, "1");
      expect(read.content.content).toContain("Root OK");
    }, "detach_event");
    await runDetachCase(223, async (r) => {
      const snap = await r.captureSnapshot(223, "1");
      expect(snap.snapshot.tabId).toBe(223);
    }, "detach_event");
    await runDetachCase(224, async (r) => {
      await expect(r.verifyScreenshotFramePolicy(224)).resolves.toEqual({ attachmentGeneration: "1" });
    }, "target_closed_error");
  });

  it("R8-3: newly attached OOPIF entering via mid-refresh reconciliation becoming protected mid-Page.enable dispatches zero DOM/AX/autoAttach commands", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const runMidRefreshCase = async (tabId: number, frameId: string, sessionId: string, targeted: boolean) => {
      let holdTargets = true;
      let releaseTargets!: () => void;
      let releaseEnable!: () => void;
      let firstEnable = true;

      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === sessionId) {
          if (method === "Page.enable") {
            if (firstEnable) {
              firstEnable = false;
              return new Promise((resolve) => {
                releaseEnable = () => resolve({});
              });
            }
            return {};
          }
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: frameId, parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          if (
            method === "DOM.enable" ||
            method === "Accessibility.enable" ||
            method === "Target.setAutoAttach" ||
            method === "DOM.getDocument" ||
            method === "Accessibility.getFullAXTree"
          ) {
            throw new Error(`Must NOT dispatch ${method} to protected OOPIF!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: frameId, parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [] };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      // Seed a harmless session so refreshFrameTree enters getTargets().
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId: `${sessionId}-seed`, targetInfo: { targetId: `${frameId}-seed`, type: "iframe", url: `${ORIGIN_B}/seed` } },
      });

      const snapP = resolver.captureSnapshot(tabId, "1", targeted ? { frameId } : {});
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      // Attach OOPIF mid-refresh while rootTree already lists it under root -> enters via reconciliation with domainsEnabled: false.
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId, targetInfo: { targetId: frameId, type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      holdTargets = false;
      releaseTargets();

      await vi.waitFor(() => expect(releaseEnable).toBeDefined());
      fake.emitEvent({
        source: { tabId },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: frameId, type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseEnable();

      if (targeted) {
        await expect(snapP).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "STALE_ELEMENT_REF" &&
            err.protocolError.retryable === true,
        );
      } else {
        const { snapshot } = await snapP;
        expect(snapshot.content.content).toMatch(
          new RegExp(`\\[frame "${frameId}" (redacted: OWN_ORIGIN_BLOCKED|changed during capture)\\]`),
        );
      }
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === sessionId &&
            (c.method === "DOM.enable" ||
              c.method === "Accessibility.enable" ||
              c.method === "Target.setAutoAttach" ||
              c.method === "DOM.getDocument" ||
              c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    };

    await runMidRefreshCase(203, "r83-f", "sess-r83", false);
    await runMidRefreshCase(213, "r83-ft", "sess-r83-t", true);
  });

  it("R8-4: harmless provisional confirmation succeeds on targeted readText/captureSnapshot while material change rejects with STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childUrl = `${ORIGIN_B}/page`;
    let childOriginChanged = false;
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-prov") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: {
                id: "prov-f",
                parentId: "root",
                url: childUrl,
                loaderId: childOriginChanged ? "L2" : "L1",
              },
            },
          };
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: "PROV_TEXT" } };
        }
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        if (method === "Accessibility.getFullAXTree") {
          if (params?.frameId === undefined || params?.frameId === "prov-f") {
            return {
              nodes: [{ nodeId: "pbtn", role: { value: "button" }, name: { value: "ProvBtn" }, frameId: "prov-f", backendDOMNodeId: 841 }],
            };
          }
          return { nodes: [] };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "prov-f", parentId: "root", url: childUrl } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(204);
    fake.emitEvent({
      source: { tabId: 204 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-prov", targetInfo: { targetId: "prov-f", type: "iframe", url: `${ORIGIN_B}/page` } },
    });

    // 1. Harmless first provisional confirmation succeeds on targeted readText.
    const read = await resolver.readText(204, "1", { frameId: "prov-f" });
    expect(read.content.content).toBe("PROV_TEXT");

    // 2. Harmless first provisional confirmation succeeds on targeted captureSnapshot (fresh tab).
    fake.emitEvent({
      source: { tabId: 205 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-prov", targetInfo: { targetId: "prov-f", type: "iframe", url: `${ORIGIN_B}/page` } },
    });
    const snap = await resolver.captureSnapshot(205, "1", { frameId: "prov-f" });
    expect(snap.visibleRefs[0]?.name).toBe("ProvBtn");

    // 3. Material origin/document change on a provisional frame rejects with retryable STALE_ELEMENT_REF.
    childUrl = "http://127.0.0.1:49876/other";
    childOriginChanged = true;
    const evalsBefore = fake.commands.filter(
      (c) => c.target.sessionId === "sess-prov" && c.method === "Runtime.evaluate",
    ).length;
    fake.emitEvent({
      source: { tabId: 206 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-prov", targetInfo: { targetId: "prov-f", type: "iframe", url: `${ORIGIN_B}/page` } },
    });
    await expect(resolver.readText(206, "1", { frameId: "prov-f" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    expect(
      fake.commands.filter(
        (c) => c.target.sessionId === "sess-prov" && c.method === "Runtime.evaluate",
      ).length,
    ).toBe(evalsBefore);
    resolver.dispose();
  });

  it("R8-5: silent same-process frame replacement, parent ID replacement, and stable-ID parent loaderId replacement reject ref-only readText with zero DOM.resolveNode", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childLoader = "L1";
    let childParent = "p1";
    let parentLoader = "P1";

    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: childParent, parentId: "root", url: `${ORIGIN_A}/parent`, loaderId: parentLoader },
                childFrames: [
                  { frame: { id: "child-r85", parentId: childParent, url: `${ORIGIN_A}/child`, loaderId: childLoader } },
                ],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "child-r85") {
          return {
            nodes: [{ nodeId: "btn85", role: { value: "button" }, name: { value: "RefBtn" }, frameId: "child-r85", backendDOMNodeId: 851 }],
          };
        }
        return { nodes: [] };
      }
      if (method === "DOM.resolveNode") {
        throw new Error("Must NOT dispatch DOM.resolveNode after silent frame/parent replacement!");
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const snap = await resolver.captureSnapshot(207, "1");
    const ref = snap.visibleRefs[0]!.ref;

    // 1. Silent same-process frame replacement (loaderId L1 -> L2, no CDP event).
    childLoader = "L2";
    await expect(
      resolver.readText(207, "1", {
        target: {
          type: "ref",
          ref,
          expectedAttachmentGeneration: "1",
          expectedDocumentGeneration: "1",
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    // 2. Fresh snapshot, then silent parent ID replacement (p1 -> p2, no CDP event).
    const snap2 = await resolver.captureSnapshot(207, "1");
    const ref2 = snap2.visibleRefs[0]!.ref;
    childParent = "p2";
    await expect(
      resolver.readText(207, "1", {
        target: {
          type: "ref",
          ref: ref2,
          expectedAttachmentGeneration: "1",
          expectedDocumentGeneration: "1",
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    // 3. Fresh snapshot, then stable-ID parent loaderId replacement (P1 -> P2) with unchanged child fields.
    const snap3 = await resolver.captureSnapshot(207, "1");
    const ref3 = snap3.visibleRefs[0]!.ref;
    parentLoader = "P2";
    await expect(
      resolver.readText(207, "1", {
        target: {
          type: "ref",
          ref: ref3,
          expectedAttachmentGeneration: "1",
          expectedDocumentGeneration: "1",
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
    expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
    resolver.dispose();
  });

  it("R8-6: SPA hash change with unchanged loaderId succeeds on targeted readText, and protected->allowed mid-refresh throws retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childUrl = `${ORIGIN_A}/spa#one`;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "spa-f", parentId: "root", url: childUrl, loaderId: "L-SPA" } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 66 };
      if (method === "Runtime.evaluate") return { result: { value: "SPA_OK" } };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.readText(208, "1", { frameId: "spa-f" });
    // SPA hash change with unchanged loaderId must NOT falsely throw STALE_ELEMENT_REF.
    childUrl = `${ORIGIN_A}/spa#two`;
    const spaRead = await resolver.readText(208, "1", { frameId: "spa-f" });
    expect(spaRead.content.content).toBe("SPA_OK");

    // Genuine protected -> allowed transition mid-refresh throws retryable STALE_ELEMENT_REF and succeeds on retry.
    let childUrl2 = `chrome-extension://${OWN_EXT_ID}/p.html`;
    let releaseFirst!: () => void;
    let firstRoot = true;
    const fake2 = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-tr") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "tr-f", parentId: "root", url: childUrl2 },
            },
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        if (firstRoot) {
          firstRoot = false;
          const snapshotUrl = childUrl2;
          return new Promise((resolve) => {
            releaseFirst = () =>
              resolve({
                frameTree: {
                  frame: { id: "root", url: `${ORIGIN_A}/root` },
                  childFrames: [{ frame: { id: "tr-f", parentId: "root", url: snapshotUrl } }],
                },
              });
          });
        }
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "tr-f", parentId: "root", url: childUrl2 } }],
          },
        };
      }
      return {};
    });
    const resolver2 = new TargetResolver({ debuggerTransport: fake2.port, policy });
    await resolver2.ensureTabPrepared(209);
    fake2.emitEvent({
      source: { tabId: 209 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-tr", targetInfo: { targetId: "tr-f", type: "iframe", url: childUrl2 } },
    });
    const transitioning = resolver2.verifyScreenshotFramePolicy(209);
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    // Frame transitions from protected -> allowed mid-refresh via CDP event.
    childUrl2 = `${ORIGIN_B}/allowed`;
    fake2.emitEvent({
      source: { tabId: 209 },
      method: "Page.frameNavigated",
      params: { frame: { id: "tr-f", parentId: "root", url: childUrl2 } },
    });
    releaseFirst();
    await expect(transitioning).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    await expect(resolver2.verifyScreenshotFramePolicy(209)).resolves.toEqual({ attachmentGeneration: "1" });
    resolver.dispose();
    resolver2.dispose();
  });

  it("R8-7: continuous OOPIF churn adding new sessions during captureSnapshot terminates cleanly after capturing only the snapshotted session list", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let spawned = 0;
    const fake = createFakeCdpPort((target, method) => {
      if (method === "Page.getFrameTree") {
        if (target.sessionId === "sess-seed") {
          return { frameTree: { frame: { id: "seed-oopif", parentId: "root", url: `${ORIGIN_B}/seed` } } };
        }
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "seed-oopif", parentId: "root", url: `${ORIGIN_B}/seed` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        if (target.sessionId === "sess-seed" && spawned === 0) {
          for (let i = 1; i <= 3; i++) {
            spawned += 1;
            fake.emitEvent({
              source: { tabId: 210 },
              method: "Target.attachedToTarget",
              params: {
                sessionId: `sess-churn-${spawned}`,
                targetInfo: { targetId: `churn-${spawned}`, type: "iframe", url: `${ORIGIN_B}/c${spawned}` },
              },
            });
          }
        }
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(210);
    fake.emitEvent({
      source: { tabId: 210 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-seed", targetInfo: { targetId: "seed-oopif", type: "iframe", url: `${ORIGIN_B}/seed` } },
    });

    const { snapshot } = await resolver.captureSnapshot(210, "1");
    expect(snapshot.tabId).toBe(210);
    expect(spawned).toBeGreaterThanOrEqual(2);
    expect(fake.commands.filter((c) => c.target.sessionId?.startsWith("sess-churn-"))).toEqual([]);
    resolver.dispose();
  });

  it("R9-1: refresh A committing protected allowed=false while B pauses inside Page.enable stops B before DOM/AX/autoAttach/getFrameTree", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childCalls = 0;
    let enableCalls = 0;
    let releaseEnableB!: () => void;
    let releaseTreeA!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r91") {
        if (method === "Page.enable") {
          enableCalls += 1;
          if (enableCalls === 2) {
            return new Promise((resolve) => {
              releaseEnableB = () => resolve({});
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          childCalls += 1;
          if (childCalls === 1) {
            return new Promise((resolve) => {
              releaseTreeA = () =>
                resolve({
                  frameTree: {
                    frame: { id: "r91-f", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                  },
                });
            });
          }
          throw new Error("Refresh B must NOT dispatch Page.getFrameTree after A published protected!");
        }
        if (
          enableCalls >= 2 &&
          (method === "DOM.enable" ||
            method === "Accessibility.enable" ||
            method === "Target.setAutoAttach")
        ) {
          throw new Error(`Refresh B must NOT dispatch ${method} after A published protected!`);
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(301);
    fake.emitEvent({
      source: { tabId: 301 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r91", targetInfo: { targetId: "r91-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });

    const refreshA = resolver.verifyScreenshotFramePolicy(301);
    await vi.waitFor(() => expect(releaseTreeA).toBeDefined());
    const refreshB = resolver.verifyScreenshotFramePolicy(301);
    await Promise.resolve();
    await Promise.resolve();
    expect(enableCalls).toBe(1);
    expect(releaseEnableB).toBeUndefined();

    const domEnableBefore = fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "DOM.enable").length;
    const axEnableBefore = fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Accessibility.enable").length;
    const autoAttachBefore = fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Target.setAutoAttach").length;
    const treeBefore = fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Page.getFrameTree").length;

    // A commits protected allowed=false (bumps publicationRevision).
    releaseTreeA();
    await expect(refreshA).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );

    // B runs after A under single-flight -> sees committed protected session and dispatches zero enable/getFrameTree commands.
    await expect(refreshB).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        (err.protocolError.code === "SCREENSHOT_UNAVAILABLE" || err.protocolError.code === "STALE_ELEMENT_REF"),
    );
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "DOM.enable").length).toBe(domEnableBefore);
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Accessibility.enable").length).toBe(axEnableBefore);
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Target.setAutoAttach").length).toBe(autoAttachBefore);
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r91" && c.method === "Page.getFrameTree").length).toBe(treeBefore);
    resolver.dispose();
  });

  it("R9-2: allowed OOPIF omitted from root tree rejects with retryable STALE_ELEMENT_REF when same-URL targetInfoChanged arrives during child Page.getFrameTree returning protected", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseChildTree!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r92") {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseChildTree = () =>
              resolve({
                frameTree: {
                  frame: { id: "r92-f", parentId: "root", url: `${ORIGIN_B}/ok` },
                  childFrames: [
                    { frame: { id: "r92-desc", parentId: "r92-f", url: `chrome-extension://${OWN_EXT_ID}/desc.html` } },
                  ],
                },
              });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(302);
    fake.emitEvent({
      source: { tabId: 302 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r92", targetInfo: { targetId: "r92-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });

    const vp = resolver.verifyScreenshotFramePolicy(302);
    await vi.waitFor(() => expect(releaseChildTree).toBeDefined());
    fake.emitEvent({
      source: { tabId: 302 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r92-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });
    releaseChildTree();

    await expect(vp).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    resolver.dispose();
  });

  it("R9-3: targeted OOPIF snapshot with top-frame navigation during readPageMetadata throws retryable STALE_ELEMENT_REF with zero root DOM.getDocument", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseMeta!: () => void;
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-r93") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r93-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r93-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
          },
        };
      }
      if (method === "Runtime.evaluate" && typeof params?.expression === "string" && params.expression.includes("location.href")) {
        return new Promise((resolve) => {
          releaseMeta = () => resolve({ result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } });
        });
      }
      if (method === "DOM.getDocument") {
        throw new Error("Must NOT dispatch root DOM.getDocument after top-frame nav during readPageMetadata!");
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(303);
    fake.emitEvent({
      source: { tabId: 303 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r93", targetInfo: { targetId: "r93-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
    });

    const snapP = resolver.captureSnapshot(303, "1", { frameId: "r93-f" });
    await vi.waitFor(() => expect(releaseMeta).toBeDefined());
    resolver.onDocumentNavigated(303);
    releaseMeta();

    await expect(snapP).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );
    expect(fake.commands.filter((c) => !c.target.sessionId && c.method === "DOM.getDocument")).toEqual([]);
    resolver.dispose();
  });

  it("R9-4: nested P -> srcdoc -> C attached mid-refresh (missing from rootTree) dispatches zero DOM/AX to C; R7-3 missing-from-root variants preserve protected-parent", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // 1. P -> srcdoc -> C where C attaches mid-refresh with source.sessionId: sess-p and is missing from rootTree.
    {
      let releaseParentTree!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-p") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseParentTree = () =>
                resolve({
                  frameTree: {
                    frame: { id: "p-frame", parentId: "root", url: `${ORIGIN_B}/p` },
                    childFrames: [
                      {
                        frame: { id: "srcdoc-f", parentId: "p-frame", url: "about:srcdoc" },
                        childFrames: [{ frame: { id: "c-frame", parentId: "srcdoc-f", url: `${ORIGIN_B}/c` } }],
                      },
                    ],
                  },
                });
            });
          }
          return method === "DOM.getDocument"
            ? { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } }
            : method === "Accessibility.getFullAXTree"
              ? { nodes: [] }
              : {};
        }
        if (target.sessionId === "sess-c") {
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to nested C under srcdoc!`);
          }
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "c-frame", parentId: "srcdoc-f", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "p-frame", parentId: "root", url: `${ORIGIN_B}/p` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(304);
      fake.emitEvent({
        source: { tabId: 304 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-p", targetInfo: { targetId: "p-frame", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      const snapP = resolver.captureSnapshot(304, "1");
      await vi.waitFor(() => expect(releaseParentTree).toBeDefined());
      fake.emitEvent({
        source: { tabId: 304, sessionId: "sess-p" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-c", targetInfo: { targetId: "c-frame", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      releaseParentTree();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).toMatch(/\[frame "c-frame" (pending|redacted:)/);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-c" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // 2. R7-3a missing from rootTree: same-URL targetInfoChanged keeps child unconfirmed/blocked with zero exec.
    {
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-miss-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "miss-a", parentId: "protected-parent", url: `${ORIGIN_B}/a` } } };
          }
          if (method === "Runtime.evaluate" || method === "Page.createIsolatedWorld") {
            throw new Error(`Must NOT execute ${method} on miss-a!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementationOnce(
        () => new Promise((resolve) => { releaseTargets = () => resolve([]); }),
      );
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(314);
      fake.emitEvent({
        source: { tabId: 314 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-miss-a", targetInfo: { targetId: "miss-a", type: "iframe", url: `${ORIGIN_B}/a` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(314);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 314 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "miss-a", type: "iframe", url: `${ORIGIN_B}/a` } },
      });
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(314)).toBe(true);
      await expect(resolver.readText(314, "1", { frameId: "miss-a" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "FRAME_NOT_FOUND" &&
          err.protocolError.retryable === false,
      );
      resolver.dispose();
    }

    // 2b. C genuinely omitted from BOTH rootTree AND P's tree -> extra pass runs and marks C pending/blocked with zero DOM/AX.
    {
      let releaseParentTree!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-p-extra") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseParentTree = () =>
                resolve({ frameTree: { frame: { id: "p-extra", parentId: "root", url: `${ORIGIN_B}/p` } } });
            });
          }
          return method === "DOM.getDocument"
            ? { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } }
            : method === "Accessibility.getFullAXTree"
              ? { nodes: [] }
              : {};
        }
        if (target.sessionId === "sess-c-extra") {
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to unconfirmed extra-pass OOPIF!`);
          }
          if (method === "Page.getFrameTree") {
            // Omit parentId so c-extra stays unconfirmed/provisional after the extra pass.
            return { frameTree: { frame: { id: "c-extra", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "p-extra", parentId: "root", url: `${ORIGIN_B}/p` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(334);
      fake.emitEvent({
        source: { tabId: 334 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-p-extra", targetInfo: { targetId: "p-extra", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      const snapP = resolver.captureSnapshot(334, "1");
      await vi.waitFor(() => expect(releaseParentTree).toBeDefined());
      fake.emitEvent({
        source: { tabId: 334, sessionId: "sess-p-extra" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-c-extra", targetInfo: { targetId: "c-extra", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      releaseParentTree();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).toContain(`[frame "c-extra" pending]`);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-c-extra" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // 3. R7-3c missing from rootTree: provisional about:blank + targetInfoChanged(allowed) during sibling Page.getFrameTree.
    {
      let holdSib = true;
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-blank-m") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "blank-m", parentId: "protected-parent", url: `${ORIGIN_B}/upgraded` },
              },
            };
          }
          return {};
        }
        if (target.sessionId === "sess-sib-m") {
          if (method === "Page.getFrameTree") {
            if (holdSib) {
              holdSib = false;
              return new Promise((resolve) => {
                releaseSib = () =>
                  resolve({ frameTree: { frame: { id: "sib-m", parentId: "root", url: `${ORIGIN_B}/sib` } } });
              });
            }
            return { frameTree: { frame: { id: "sib-m", parentId: "root", url: `${ORIGIN_B}/sib` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "sib-m", parentId: "root", url: `${ORIGIN_B}/sib` } },
                { frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(324);
      fake.emitEvent({
        source: { tabId: 324 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-sib-m", targetInfo: { targetId: "sib-m", type: "iframe", url: `${ORIGIN_B}/sib` } },
      });
      fake.emitEvent({
        source: { tabId: 324 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-blank-m", targetInfo: { targetId: "blank-m", type: "iframe", url: "about:blank" } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(324);
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({
        source: { tabId: 324 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "blank-m", type: "iframe", url: `${ORIGIN_B}/upgraded` } },
      });
      releaseSib();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(324)).toBe(true);
      await expect(resolver.readText(324, "1", { frameId: "blank-m" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "FRAME_NOT_FOUND" &&
          err.protocolError.retryable === false,
      );
      resolver.dispose();
    }
  });

  it("R9-5: same-ID replacement before rootTree discards old staged-only descendant, and DOM removal never reuses stale parentFromTree", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // 1. Same-ID replacement before rootTree discards old staged-only descendant.
    {
      let releaseRoot!: () => void;
      let holdRoot = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-rep-new") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "rep-x", parentId: "root", url: `${ORIGIN_B}/new` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          if (holdRoot) {
            holdRoot = false;
            return new Promise((resolve) => {
              releaseRoot = () =>
                resolve({
                  frameTree: {
                    frame: { id: "root", url: `${ORIGIN_A}/root` },
                    childFrames: [
                      {
                        frame: { id: "rep-x", parentId: "root", url: `${ORIGIN_B}/old` },
                        childFrames: [{ frame: { id: "old-desc", parentId: "rep-x", url: `${ORIGIN_B}/old-desc` } }],
                      },
                    ],
                  },
                });
            });
          }
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "rep-x", parentId: "root", url: `${ORIGIN_B}/new` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(305);
      fake.emitEvent({
        source: { tabId: 305 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-rep-old", targetInfo: { targetId: "rep-x", type: "iframe", url: `${ORIGIN_B}/old` } },
      });
      const snapP = resolver.captureSnapshot(305, "1");
      await vi.waitFor(() => expect(releaseRoot).toBeDefined());
      fake.emitEvent({
        source: { tabId: 305 },
        method: "Page.frameDetached",
        params: { frameId: "rep-x", reason: "remove" },
      });
      fake.emitEvent({
        source: { tabId: 305 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-rep-new", targetInfo: { targetId: "rep-x", type: "iframe", url: `${ORIGIN_B}/new` } },
      });
      releaseRoot();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).not.toContain("old-desc");
      resolver.dispose();
    }

    // 2. DOM removal (Page.frameDetached reason="remove") does not reuse stale pre-removal parentFromTree.
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-dom-rm") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "rm-child", parentId: "root", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "prot-old-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                  childFrames: [{ frame: { id: "rm-child", parentId: "prot-old-parent", url: `${ORIGIN_B}/c` } }],
                },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(315);
      fake.emitEvent({
        source: { tabId: 315 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-dom-rm", targetInfo: { targetId: "rm-child", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(315);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 315 },
        method: "Page.frameDetached",
        params: { frameId: "rm-child", reason: "remove" },
      });
      fake.emitEvent({
        source: { tabId: 315 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-dom-rm-new", targetInfo: { targetId: "rm-child", type: "iframe", url: `${ORIGIN_B}/c-new` } },
      });
      holdTargets = false;
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      // Verify replacement's committed ancestry is enforced directly (still blocked under prot-old-parent).
      await expect(resolver.readText(315, "1", { frameId: "rm-child" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "FRAME_NOT_FOUND" &&
          err.protocolError.retryable === false,
      );
      resolver.dispose();
    }
  });

  it("R9-6: loaderId transition, same-URL metadata preservation, parent Page.frameNavigated transitive invalidation, and stale sessionIncarnation all reject before DOM.resolveNode", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) L1 -> Target.targetInfoChanged(/b) -> L2 retires old ref before DOM.resolveNode.
    // (b) Same-URL Target.targetInfoChanged does not overwrite fresh L2 with cached L1.
    // (c) Page.frameNavigated on parent transitively retires child OOPIF refs across session boundary.
    // (d) Stale sessionIncarnation on ref rejects before DOM.resolveNode.
    let childLoader = "L1";
    let childUrl = `${ORIGIN_B}/a`;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r96") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r96-c", parentId: "r96-p", url: childUrl, loaderId: childLoader } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [{ nodeId: "n96", role: { value: "button" }, name: { value: "B96" }, frameId: "r96-c", backendDOMNodeId: 961 }],
          };
        }
        if (method === "DOM.resolveNode") {
          throw new Error("Must NOT dispatch DOM.resolveNode for retired ref!");
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "r96-p", parentId: "root", url: `${ORIGIN_A}/p` },
                childFrames: [{ frame: { id: "r96-c", parentId: "r96-p", url: childUrl, loaderId: childLoader } }],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(306);
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r96", targetInfo: { targetId: "r96-c", type: "iframe", url: childUrl } },
    });

    // (a) Capture with L1, transition via targetInfoChanged(/b) -> L2.
    const s1 = await resolver.captureSnapshot(306, "1");
    const ref1 = s1.visibleRefs[0]!.ref;
    childUrl = `${ORIGIN_B}/b`;
    childLoader = "L2";
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r96-c", type: "iframe", url: childUrl } },
    });
    await expect(
      resolver.readText(306, "1", {
        target: { type: "ref", ref: ref1, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF");

    // (b) Fresh capture on L1 at /b, then stage unequal L2 BEFORE same-URL targetInfoChanged arrives
    //     mid-refresh while sibling awaits Page.getFrameTree -> L2 must survive (not overwritten by cached L1)
    //     and ref2 from L1 must be retired before DOM.resolveNode.
    let holdSib96 = true;
    let releaseSib96: (() => void) | undefined;
    childLoader = "L1";
    const s2 = await resolver.captureSnapshot(306, "1");
    const ref2 = s2.visibleRefs[0]!.ref;
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r96-sib", targetInfo: { targetId: "r96-sib", type: "iframe", url: `${ORIGIN_B}/sib` } },
    });
    const sendCmdMock = vi.mocked(fake.port.sendCommand);
    const prevImpl = sendCmdMock.getMockImplementation()!;
    sendCmdMock.mockImplementation(async (target, method, params, gen, sig) => {
      if (target.sessionId === "sess-r96-sib" && method === "Page.getFrameTree") {
        if (holdSib96) {
          holdSib96 = false;
          return new Promise((resolve) => {
            releaseSib96 = () =>
              resolve({ frameTree: { frame: { id: "r96-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } });
          });
        }
        return { frameTree: { frame: { id: "r96-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } };
      }
      return prevImpl(target, method, params, gen, sig);
    });
    // Next refresh stages unequal L2 while live cached frame still has L1.
    childLoader = "L2";
    const vp96 = resolver.verifyScreenshotFramePolicy(306);
    await vi.waitFor(() => expect(releaseSib96).toBeDefined());
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r96-c", type: "iframe", url: childUrl } },
    });
    releaseSib96!();
    await expect(vp96).resolves.toEqual({ attachmentGeneration: "1" });
    const internal96 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { loaderId?: string }>; refsByDocKey: Map<string, Map<string, { sessionIncarnation: number | null }>> }>;
    }).tabs.get(306);
    expect(internal96?.framesById.get("r96-c")?.loaderId).toBe("L2");
    await expect(
      resolver.readText(306, "1", {
        target: { type: "ref", ref: ref2, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF");

    // Capture fresh ref2b on L2, then same-URL targetInfoChanged keeps L2 and ref2b alive.
    const s2b = await resolver.captureSnapshot(306, "1");
    const ref2b = s2b.visibleRefs[0]!.ref;
    releaseSib96 = undefined;
    holdSib96 = true;
    const vp96b = resolver.verifyScreenshotFramePolicy(306);
    await vi.waitFor(() => expect(releaseSib96).toBeDefined());
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r96-c", type: "iframe", url: childUrl } },
    });
    releaseSib96!();
    await expect(vp96b).resolves.toEqual({ attachmentGeneration: "1" });
    // Note: if DOM.resolveNode is called, our handler throws (proving ref2b survived validation!).
    await expect(
      resolver.readText(306, "1", {
        target: { type: "ref", ref: ref2b, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toThrow("Must NOT dispatch DOM.resolveNode for retired ref!");

    // (c) Page.frameNavigated on parent r96-p transitively retires child OOPIF ref2b.
    fake.emitEvent({
      source: { tabId: 306 },
      method: "Page.frameNavigated",
      params: { frame: { id: "r96-p", parentId: "root", url: `${ORIGIN_A}/p2`, loaderId: "P2" } },
    });
    await expect(
      resolver.readText(306, "1", {
        target: { type: "ref", ref: ref2b, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF");

    // (d) Fresh capture, then sessionIncarnation mismatch without prior detach purging refsByDocKey.
    const s3 = await resolver.captureSnapshot(306, "1");
    const ref3 = s3.visibleRefs[0]!.ref;
    const internalState = (resolver as unknown as {
      tabs: Map<number, { refsByDocKey: Map<string, Map<string, { sessionIncarnation: number | null }>> }>;
    }).tabs.get(306);
    const ref3Entry = internalState?.refsByDocKey.get("1:1")?.get(ref3);
    expect(ref3Entry).toBeDefined();
    ref3Entry!.sessionIncarnation = (ref3Entry!.sessionIncarnation ?? 0) + 99;
    await expect(
      resolver.readText(306, "1", {
        target: { type: "ref", ref: ref3, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF");
    resolver.dispose();
  });

  it("R9-7: refresh A and B observing same origin transition preserve A's freshly captured refs when B commits equivalent state", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childUrl = `${ORIGIN_B}/before`;
    let releaseA!: () => void;
    let releaseB!: () => void;
    let calls = 0;

    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r97") {
        if (method === "Page.getFrameTree") {
          calls += 1;
          if (calls === 2) {
            return new Promise((resolve) => {
              releaseA = () =>
                resolve({ frameTree: { frame: { id: "r97-f", parentId: "root", url: `${ORIGIN_B}/after` } } });
            });
          }
          if (calls === 3) {
            return new Promise((resolve) => {
              releaseB = () =>
                resolve({ frameTree: { frame: { id: "r97-f", parentId: "root", url: `${ORIGIN_B}/after` } } });
            });
          }
          return { frameTree: { frame: { id: "r97-f", parentId: "root", url: childUrl } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [{ nodeId: "n97", role: { value: "button" }, name: { value: "KeepMe" }, frameId: "r97-f", backendDOMNodeId: 971 }],
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r97-f", parentId: "root", url: childUrl } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(307);
    fake.emitEvent({
      source: { tabId: 307 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r97", targetInfo: { targetId: "r97-f", type: "iframe", url: childUrl } },
    });
    await resolver.verifyScreenshotFramePolicy(307);

    // Transition to /after; under single-flight refreshFrameTree, B queues behind A's refresh,
    // both succeed cleanly back-to-back, and A's fresh ref survives B's equivalent refresh intact.
    childUrl = `${ORIGIN_B}/after`;
    const snapAP = resolver.captureSnapshot(307, "1");
    await vi.waitFor(() => expect(releaseA).toBeDefined());
    const refreshB = resolver.verifyScreenshotFramePolicy(307);
    await Promise.resolve();
    await Promise.resolve();
    expect(releaseB).toBeUndefined();

    releaseA();
    const snapA = await snapAP;
    expect(snapA.visibleRefs.length).toBeGreaterThanOrEqual(1);
    const freshRef = snapA.visibleRefs[0]!.ref;

    await vi.waitFor(() => expect(releaseB).toBeDefined());
    releaseB();
    await expect(refreshB).resolves.toEqual({ attachmentGeneration: "1" });
    // A's fresh ref must survive B's equivalent publication intact.
    expect(resolver.getVisibleRefs(307, "1").map((r) => r.ref)).toContain(freshRef);
    resolver.dispose();

    // (b) Repeat with the OOPIF omitted from rootTree.
    {
      let urlB = `${ORIGIN_B}/before`;
      let relA!: () => void;
      let relB!: () => void;
      let c = 0;
      const fake2 = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r97-omit") {
          if (method === "Page.getFrameTree") {
            c += 1;
            if (c === 2) {
              return new Promise((resolve) => {
                relA = () =>
                  resolve({ frameTree: { frame: { id: "r97-omit", parentId: "root", url: `${ORIGIN_B}/after` } } });
              });
            }
            if (c === 3) {
              return new Promise((resolve) => {
                relB = () =>
                  resolve({ frameTree: { frame: { id: "r97-omit", parentId: "root", url: `${ORIGIN_B}/after` } } });
              });
            }
            return { frameTree: { frame: { id: "r97-omit", parentId: "root", url: urlB } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [{ nodeId: "n97o", role: { value: "button" }, name: { value: "KeepOmit" }, frameId: "r97-omit", backendDOMNodeId: 972 }],
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          // Omit r97-omit from rootTree.
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver2 = new TargetResolver({ debuggerTransport: fake2.port, policy });
      await resolver2.ensureTabPrepared(327);
      fake2.emitEvent({
        source: { tabId: 327 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r97-omit", targetInfo: { targetId: "r97-omit", type: "iframe", url: urlB } },
      });
      await resolver2.verifyScreenshotFramePolicy(327);
      urlB = `${ORIGIN_B}/after`;
      const sAP = resolver2.captureSnapshot(327, "1");
      await vi.waitFor(() => expect(relA).toBeDefined());
      const rBP = resolver2.verifyScreenshotFramePolicy(327);
      await Promise.resolve();
      await Promise.resolve();
      expect(relB).toBeUndefined();
      relA();
      const sA = await sAP;
      const omitRef = sA.visibleRefs[0]!.ref;
      await vi.waitFor(() => expect(relB).toBeDefined());
      relB();
      await expect(rBP).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver2.getVisibleRefs(327, "1").map((r) => r.ref)).toContain(omitRef);
      resolver2.dispose();
    }
  });

  it("R9-8: swap during provisional confirmation rejects targeted readText/captureSnapshot, and coords readText rejects when ancestor changes during getNodeForLocation", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Independent Page.frameDetached({ reason: "swap" }) during provisional confirmation on BOTH readText and captureSnapshot.
    for (const [tabId, mode] of [[308, "readText"], [328, "captureSnapshot"]] as const) {
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r98") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r98-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r98-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementationOnce(
        () => new Promise((resolve) => { releaseTargets = () => resolve([]); }),
      );
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r98", targetInfo: { targetId: "r98-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const opP =
        mode === "readText"
          ? resolver.readText(tabId, "1", { frameId: "r98-f" })
          : resolver.captureSnapshot(tabId, "1", { frameId: "r98-f" });
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId },
        method: "Page.frameDetached",
        params: { frameId: "r98-f", reason: "swap" },
      });
      releaseTargets();
      await expect(opP).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      resolver.dispose();
    }

    // (b) readText({ frameId, target: { type: "coords", ... } }) rejects when ancestor changes during DOM.getNodeForLocation.
    {
      let releaseLoc!: () => void;
      const fake = createFakeCdpPort((_target, method) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "anc-p", parentId: "root", url: `${ORIGIN_A}/p` },
                  childFrames: [{ frame: { id: "anc-c", parentId: "anc-p", url: `${ORIGIN_A}/c` } }],
                },
              ],
            },
          };
        }
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 } };
        }
        if (method === "DOM.getNodeForLocation") {
          return new Promise((resolve) => {
            releaseLoc = () => resolve({ frameId: "anc-c", backendNodeId: 981 });
          });
        }
        if (method === "DOM.resolveNode") {
          throw new Error("Must NOT dispatch DOM.resolveNode after ancestor changed during getNodeForLocation!");
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const readP = resolver.readText(318, "1", {
        frameId: "anc-c",
        target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
      });
      await vi.waitFor(() => expect(releaseLoc).toBeDefined());
      fake.emitEvent({
        source: { tabId: 318 },
        method: "Page.frameNavigated",
        params: { frame: { id: "anc-p", parentId: "root", url: `${ORIGIN_A}/p-new`, loaderId: "LP2" } },
      });
      releaseLoc();
      await expect(readP).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R9-9: OOPIF SPA #hash change emits changed-during-capture (not PROTECTED_ORIGIN), and refreshRefBoxes skips blocked ancestors and retired refs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) OOPIF SPA #hash change during page-wide snapshot emits [frame ... changed during capture] (not PROTECTED_ORIGIN).
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r99") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r99-f", parentId: "root", url: `${ORIGIN_B}/spa#one` } } };
          }
          if (method === "DOM.getDocument") {
            fake.emitEvent({
              source: { tabId: 309, sessionId: "sess-r99" },
              method: "Page.frameNavigated",
              params: { frame: { id: "r99-f", parentId: "root", url: `${ORIGIN_B}/spa#two` } },
            });
            return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          }
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r99-f", parentId: "root", url: `${ORIGIN_B}/spa#one` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(309);
      fake.emitEvent({
        source: { tabId: 309 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r99", targetInfo: { targetId: "r99-f", type: "iframe", url: `${ORIGIN_B}/spa#one` } },
      });
      const { snapshot } = await resolver.captureSnapshot(309, "1");
      expect(snapshot.content.content).toContain(`[frame "r99-f" changed during capture]`);
      expect(snapshot.content.content).not.toContain("PROTECTED_ORIGIN");
      resolver.dispose();
    }

    // (b) refreshRefBoxes skips DOM.getDocument/DOM.getBoxModel for OOPIFs under blocked ancestors and omits boxes for retired refs.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-blk-child") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "blk-c", parentId: "blk-p", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument" || method === "DOM.getBoxModel") {
            throw new Error(`Must NOT dispatch ${method} to OOPIF under blocked ancestor!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "blk-p", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
                  childFrames: [{ frame: { id: "blk-c", parentId: "blk-p", url: `${ORIGIN_B}/c` } }] },
              ],
            },
          };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(319);
      fake.emitEvent({
        source: { tabId: 319 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-blk-child", targetInfo: { targetId: "blk-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      const out = await resolver.refreshRefBoxes(319, "1", [
        {
          ref: "@e999",
          role: "button",
          name: "Retired",
          frameId: "blk-c",
          sessionId: "sess-blk-child",
          sessionIncarnation: 1,
          origin: ORIGIN_B,
          backendNodeId: 999,
          nodeId: 999,
          documentGeneration: "1",
          attachmentGeneration: "1",
          boundingBox: { x: 1, y: 2, width: 3, height: 4 },
        },
      ]);
      expect(out[0]?.boundingBox).toBeUndefined();
      expect(
        fake.commands.filter(
          (c) => c.target.sessionId === "sess-blk-child" && (c.method === "DOM.getDocument" || c.method === "DOM.getBoxModel"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // (c) Retire a previously valid ref mid-getNodeBox inside refreshRefBoxes -> returned boundingBox is undefined.
    {
      let releaseBox!: () => void;
      const fake = createFakeCdpPort((_target, method) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "live-ch", parentId: "root", url: `${ORIGIN_A}/ch` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [{ nodeId: "nb99", role: { value: "button" }, name: { value: "RetireMid" }, frameId: "live-ch", backendDOMNodeId: 991 }],
          };
        }
        if (method === "DOM.getBoxModel") {
          return new Promise((resolve) => {
            releaseBox = () => resolve({ model: { content: [0, 0, 50, 0, 50, 20, 0, 20] } });
          });
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const snapP = resolver.captureSnapshot(329, "1");
      await vi.waitFor(() => expect(releaseBox).toBeDefined());
      releaseBox();
      const snap = await snapP;
      const liveRef = snap.visibleRefs[0]!;
      expect(liveRef.boundingBox).toBeDefined();

      // Now call refreshRefBoxes and navigate live-ch mid-DOM.getBoxModel to retire liveRef.
      const refP = resolver.refreshRefBoxes(329, "1", [liveRef]);
      await vi.waitFor(() => expect(fake.commands.filter((c) => c.method === "DOM.getBoxModel").length).toBeGreaterThanOrEqual(2));
      fake.emitEvent({
        source: { tabId: 329 },
        method: "Page.frameNavigated",
        params: { frame: { id: "live-ch", parentId: "root", url: `${ORIGIN_A}/ch-new`, loaderId: "LC2" } },
      });
      releaseBox();
      const refreshed = await refP;
      expect(refreshed[0]?.boundingBox).toBeUndefined();
      resolver.dispose();
    }
  });

  it("R10-1: navigating or swapping same-process child inside OOPIF retires only child ref while OOPIF root and sibling refs survive", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-r101") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "oopif-root", parentId: "root", url: `${ORIGIN_B}/root` },
              childFrames: [
                { frame: { id: "sp-child", parentId: "oopif-root", url: `${ORIGIN_B}/c`, loaderId: "C1" } },
                { frame: { id: "sp-sib", parentId: "oopif-root", url: `${ORIGIN_B}/s`, loaderId: "S1" } },
              ],
            },
          };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          if (params?.frameId === "sp-child") {
            return { nodes: [{ nodeId: "nc", role: { value: "button" }, name: { value: "ChildBtn" }, frameId: "sp-child", backendDOMNodeId: 1011 }] };
          }
          if (params?.frameId === "sp-sib") {
            return { nodes: [{ nodeId: "ns", role: { value: "button" }, name: { value: "SibBtn" }, frameId: "sp-sib", backendDOMNodeId: 1012 }] };
          }
          return { nodes: [{ nodeId: "nr", role: { value: "button" }, name: { value: "RootBtn" }, frameId: "oopif-root", backendDOMNodeId: 1010 }] };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "oopif-root", parentId: "root", url: `${ORIGIN_B}/root` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(401);
    fake.emitEvent({
      source: { tabId: 401 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r101", targetInfo: { targetId: "oopif-root", type: "iframe", url: `${ORIGIN_B}/root` } },
    });

    // 1. Page.frameNavigated on sp-child.
    const s1 = await resolver.captureSnapshot(401, "1");
    const rootRef1 = s1.visibleRefs.find((r) => r.frameId === "oopif-root")!.ref;
    const childRef1 = s1.visibleRefs.find((r) => r.frameId === "sp-child")!.ref;
    const sibRef1 = s1.visibleRefs.find((r) => r.frameId === "sp-sib")!.ref;
    fake.emitEvent({
      source: { tabId: 401, sessionId: "sess-r101" },
      method: "Page.frameNavigated",
      params: { frame: { id: "sp-child", parentId: "oopif-root", url: `${ORIGIN_B}/c2`, loaderId: "C2" } },
    });
    const live1 = resolver.getVisibleRefs(401, "1").map((r) => r.ref);
    expect(live1).not.toContain(childRef1);
    expect(live1).toContain(rootRef1);
    expect(live1).toContain(sibRef1);

    // 2. Page.frameDetached({ reason: "swap" }) on sp-child.
    const s2 = await resolver.captureSnapshot(401, "1");
    const rootRef2 = s2.visibleRefs.find((r) => r.frameId === "oopif-root")!.ref;
    const childRef2 = s2.visibleRefs.find((r) => r.frameId === "sp-child")!.ref;
    const sibRef2 = s2.visibleRefs.find((r) => r.frameId === "sp-sib")!.ref;
    fake.emitEvent({
      source: { tabId: 401, sessionId: "sess-r101" },
      method: "Page.frameDetached",
      params: { frameId: "sp-child", reason: "swap" },
    });
    const live2 = resolver.getVisibleRefs(401, "1").map((r) => r.ref);
    expect(live2).not.toContain(childRef2);
    expect(live2).toContain(rootRef2);
    expect(live2).toContain(sibRef2);
    resolver.dispose();
  });

  it("R10-2: permanently blocked OOPIF omitted from rootTree returns non-retryable FRAME_NOT_FOUND on both readText and captureSnapshot", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(402);
    fake.emitEvent({
      source: { tabId: 402 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-r102",
        targetInfo: { targetId: "r102-blk", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/blocked.html` },
      },
    });

    await expect(resolver.readText(402, "1", { frameId: "r102-blk" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "FRAME_NOT_FOUND" &&
        err.protocolError.retryable === false,
    );
    await expect(resolver.captureSnapshot(402, "1", { frameId: "r102-blk" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "FRAME_NOT_FOUND" &&
        err.protocolError.retryable === false,
    );
    resolver.dispose();
  });

  it("R10-3: extra-pass protected event dispatches zero enable/tree commands, and event-revised start session with protected getTargets throws retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Extra-pass OOPIF receives protected Target.targetInfoChanged while getTargets() had stale allowed URL.
    {
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r103-seed") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r103-seed", parentId: "root", url: `${ORIGIN_B}/seed` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-r103-extra") {
          throw new Error(`Must NOT dispatch ${method} to protected extra-pass OOPIF!`);
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseTargets = () =>
              resolve([
                {
                  id: "r103-extra",
                  type: "iframe" as unknown as "other",
                  title: "",
                  url: `${ORIGIN_B}/stale-allowed`,
                  attached: true,
                },
              ]);
          }),
      );
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(403);
      fake.emitEvent({
        source: { tabId: 403 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r103-seed", targetInfo: { targetId: "r103-seed", type: "iframe", url: `${ORIGIN_B}/seed` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(403);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 403 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r103-extra", targetInfo: { targetId: "r103-extra", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      fake.emitEvent({
        source: { tabId: 403 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r103-extra", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r103-extra")).toEqual([]);
      resolver.dispose();
    }

    // (b) Event-revised starting session where getTargets() saw protected URL while same-URL allowed event arrived.
    {
      let releaseTargets!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r103-b") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r103-b", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseTargets = () =>
              resolve([
                {
                  id: "r103-b",
                  type: "iframe" as unknown as "other",
                  title: "",
                  url: `chrome-extension://${OWN_EXT_ID}/prot.html`,
                  attached: true,
                },
              ]);
          }),
      );
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(413);
      fake.emitEvent({
        source: { tabId: 413 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r103-b", targetInfo: { targetId: "r103-b", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(413);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 413 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r103-b", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      resolver.dispose();
    }
  });

  it("R10-4: omitted previously confirmed OOPIF with protected parent stays pending with zero DOM/AX, and confirmed child under provisional ancestor rejects targeted readText", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Previously confirmed OOPIF omitted from rootTree, childTree omits parentId, same-URL targetInfoChanged during childTree.
    {
      let omitFromRoot = false;
      let releaseChildTree!: () => void;
      let holdChild = false;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r104") {
          if (method === "Page.getFrameTree") {
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => {
                releaseChildTree = () =>
                  resolve({
                    frameTree: {
                      frame: { id: "r104-c", url: `${ORIGIN_B}/c` },
                    },
                  });
              });
            }
            return { frameTree: { frame: { id: "r104-c", parentId: "root", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            if (omitFromRoot) {
              throw new Error(`Must NOT dispatch ${method} to provisional OOPIF!`);
            }
            return method === "DOM.getDocument"
              ? { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } }
              : { nodes: [] };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot
                ? [{ frame: { id: "protected-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } }]
                : [{ frame: { id: "r104-c", parentId: "root", url: `${ORIGIN_B}/c` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(404);
      fake.emitEvent({
        source: { tabId: 404 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r104", targetInfo: { targetId: "r104-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      // Confirm directly under root first.
      await resolver.captureSnapshot(404, "1");
      const cmdBefore = fake.commands.filter(
        (c) =>
          c.target.sessionId === "sess-r104" &&
          (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
      ).length;

      omitFromRoot = true;
      holdChild = true;
      const snapP = resolver.captureSnapshot(404, "1");
      await vi.waitFor(() => expect(releaseChildTree).toBeDefined());
      fake.emitEvent({
        source: { tabId: 404 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r104-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      releaseChildTree();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).toContain(`[frame "r104-c" pending]`);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r104" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ).length,
      ).toBe(cmdBefore);
      resolver.dispose();
    }

    // (b) Confirmed child beneath a provisional ALLOWED OOPIF ancestor rejected by targeted readText (retryable STALE_ELEMENT_REF).
    {
      let omitAncFromRoot = false;
      let holdAncChild = false;
      let releaseAncChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-prov-anc") {
          if (method === "Page.getFrameTree") {
            if (holdAncChild) {
              holdAncChild = false;
              return new Promise((resolve) => {
                releaseAncChild = () =>
                  resolve({
                    frameTree: {
                      frame: { id: "prov-anc", parentId: "root", url: `${ORIGIN_B}/anc` },
                    },
                  });
              });
            }
            return { frameTree: { frame: { id: "prov-anc", parentId: "root", url: `${ORIGIN_B}/anc` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-conf-child") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "conf-child", parentId: "prov-anc", url: `${ORIGIN_B}/child` } } };
          }
          if (method === "Runtime.evaluate" || method === "Page.createIsolatedWorld") {
            throw new Error(`Must NOT dispatch ${method} for child under provisional ancestor!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitAncFromRoot
                ? [{ frame: { id: "conf-child", parentId: "prov-anc", url: `${ORIGIN_B}/child` } }]
                : [
                    {
                      frame: { id: "prov-anc", parentId: "root", url: `${ORIGIN_B}/anc` },
                      childFrames: [{ frame: { id: "conf-child", parentId: "prov-anc", url: `${ORIGIN_B}/child` } }],
                    },
                  ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(414);
      fake.emitEvent({
        source: { tabId: 414 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-prov-anc", targetInfo: { targetId: "prov-anc", type: "iframe", url: `${ORIGIN_B}/anc` } },
      });
      fake.emitEvent({
        source: { tabId: 414, sessionId: "sess-prov-anc" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-conf-child", targetInfo: { targetId: "conf-child", type: "iframe", url: `${ORIGIN_B}/child` } },
      });
      // First confirm prov-anc and conf-child cleanly under root.
      await expect(resolver.verifyScreenshotFramePolicy(414)).resolves.toEqual({ attachmentGeneration: "1" });
      // Drop cached conf-child entry so verifyTargetedPostRefresh hits hasProvisionalAllowedAncestor()
      // directly while prov-anc is provisional=true, allowed=true and conf-child remains confirmed under it.
      const st414 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, unknown> }>;
      }).tabs.get(414);
      st414?.framesById.delete("conf-child");
      omitAncFromRoot = true;
      holdAncChild = true;
      const readP = resolver.readText(414, "1", { frameId: "conf-child" });
      await vi.waitFor(() => expect(releaseAncChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 414 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "prov-anc", type: "iframe", url: `${ORIGIN_B}/anc` } },
      });
      releaseAncChild();
      await expect(readP).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true &&
          err.protocolError.message.includes("provisional ancestor"),
      );
      resolver.dispose();
    }
  });

  it("R10-5: DOM removal + same-ID reattachment omitted from rootTree probed in extra pass survives Step 3 and stays present in committed state", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseTargets!: () => void;
    let holdTargets = true;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r105-new") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r105-f", parentId: "root", url: `${ORIGIN_B}/new` } } };
        }
        if (method === "Runtime.evaluate") return { result: { value: "R105_NEW" } };
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });
    vi.mocked(fake.port.getTargets).mockImplementation(() => {
      if (!holdTargets) return Promise.resolve([]);
      return new Promise((resolve) => {
        releaseTargets = () => resolve([]);
      });
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(405);
    fake.emitEvent({
      source: { tabId: 405 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r105-old", targetInfo: { targetId: "r105-f", type: "iframe", url: `${ORIGIN_B}/old` } },
    });

    const vp = resolver.verifyScreenshotFramePolicy(405);
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 405 },
      method: "Page.frameDetached",
      params: { frameId: "r105-f", reason: "remove" },
    });
    fake.emitEvent({
      source: { tabId: 405 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r105-new", targetInfo: { targetId: "r105-f", type: "iframe", url: `${ORIGIN_B}/new` } },
    });
    holdTargets = false;
    releaseTargets();

    await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
    // Assert committed state directly after the FIRST refresh (no repairing second refresh).
    const state105 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { sessionId: string | null; url: string; allowed: boolean; provisional?: boolean }> }>;
    }).tabs.get(405);
    expect(state105?.framesById.get("r105-f")).toMatchObject({
      sessionId: "sess-r105-new",
      url: `${ORIGIN_B}/new`,
      allowed: true,
      provisional: false,
    });
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r105-new" && c.method === "Page.getFrameTree").length).toBeGreaterThanOrEqual(1);
    const read = await resolver.readText(405, "1", { frameId: "r105-f" });
    expect(read.content.content).toBe("R105_NEW");
    resolver.dispose();
  });

  it("R10-6: session blocked mid-resolveSessionGeometry dispatches zero Page.getLayoutMetrics, and session invalidated mid-child-AX dispatches zero open-shadow DOM.getBoxModel", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Session becomes blocked mid-resolveSessionGeometry (during iframe DOM.getBoxModel).
    {
      let releaseIframeBox!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r106a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r106a-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          if (method === "Page.getLayoutMetrics") {
            throw new Error("Must NOT dispatch Page.getLayoutMetrics to session blocked mid-resolveSessionGeometry!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r106a-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              children: [{ nodeId: 2, backendNodeId: 1062, nodeType: 1, nodeName: "IFRAME", frameId: "r106a-f" }],
            },
          };
        }
        if (method === "DOM.getBoxModel") {
          return new Promise((resolve) => {
            releaseIframeBox = () => resolve({ model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } });
          });
        }
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(406);
      fake.emitEvent({
        source: { tabId: 406 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r106a", targetInfo: { targetId: "r106a-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const snapP = resolver.captureSnapshot(406, "1");
      await vi.waitFor(() => expect(releaseIframeBox).toBeDefined());
      fake.emitEvent({
        source: { tabId: 406 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r106a-f", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseIframeBox();
      await snapP;
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r106a" && c.method === "Page.getLayoutMetrics")).toEqual([]);
      resolver.dispose();
    }

    // (b) Session invalidated mid-child-AX loop stops subsequent child AX iterations AND open-shadow DOM.getBoxModel.
    {
      let releaseChildAx!: () => void;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r106b") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r106b-root", parentId: "root", url: `${ORIGIN_B}/ok` },
                childFrames: [
                  { frame: { id: "r106b-c", parentId: "r106b-root", url: `${ORIGIN_B}/c` } },
                  { frame: { id: "r106b-c2", parentId: "r106b-root", url: `${ORIGIN_B}/c2` } },
                ],
              },
            };
          }
          if (method === "DOM.getDocument") {
            return {
              root: {
                nodeId: 1,
                nodeType: 9,
                nodeName: "#document",
                children: [
                  {
                    nodeId: 10,
                    nodeType: 1,
                    nodeName: "DIV",
                    shadowRoots: [
                      {
                        shadowRootType: "open",
                        children: [{ nodeId: 11, backendNodeId: 1111, nodeType: 1, nodeName: "BUTTON", children: [{ nodeId: 12, nodeType: 3, nodeValue: "ShadowBtn" }] }],
                      },
                    ],
                  },
                ],
              },
            };
          }
          if (method === "Accessibility.getFullAXTree") {
            if (params?.frameId === "r106b-c") {
              return new Promise((resolve) => {
                releaseChildAx = () => resolve({ nodes: [] });
              });
            }
            if (params?.frameId === "r106b-c2") {
              throw new Error("Must NOT dispatch Accessibility.getFullAXTree to second child after session invalidated!");
            }
            return { nodes: [] };
          }
          if (method === "DOM.getBoxModel") {
            throw new Error("Must NOT dispatch open-shadow DOM.getBoxModel after session invalidated mid-child-AX!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r106b-root", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(416);
      fake.emitEvent({
        source: { tabId: 416 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r106b", targetInfo: { targetId: "r106b-root", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const snapP = resolver.captureSnapshot(416, "1");
      await vi.waitFor(() => expect(releaseChildAx).toBeDefined());
      fake.emitEvent({
        source: { tabId: 416 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r106b-root", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseChildAx();
      await snapP;
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r106b" &&
            c.method === "Accessibility.getFullAXTree" &&
            (c.params as { frameId?: string } | undefined)?.frameId === "r106b-c2",
        ),
      ).toEqual([]);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r106b" && c.method === "DOM.getBoxModel")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R11-1: OOPIF attached while protected and omitted from rootTree unblocks on next refresh when getTargets reports allowed URL", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r111") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r111-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });
    vi.mocked(fake.port.getTargets).mockResolvedValue([
      {
        id: "r111-f",
        type: "iframe" as unknown as "other",
        title: "",
        url: `${ORIGIN_B}/ok`,
        attached: true,
      },
    ]);
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(501);
    fake.emitEvent({
      source: { tabId: 501 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-r111",
        targetInfo: { targetId: "r111-f", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` },
      },
    });
    await expect(resolver.verifyScreenshotFramePolicy(501)).resolves.toEqual({ attachmentGeneration: "1" });
    expect(resolver.hasProtectedFrames(501)).toBe(false);
    resolver.dispose();
  });

  it("R11-2: old-incarnation parent event does not confirm replacement fallback parent, and descendant frameNavigated without parentId preserves existing parent", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Old incarnation explicit-parent Page.frameNavigated, then DOM remove + new incarnation reattach.
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r112-new") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r112-f", parentId: "prot-parent", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "prot-parent", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(502);
      fake.emitEvent({
        source: { tabId: 502 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r112-old", targetInfo: { targetId: "r112-f", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(502);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      // Old incarnation explicit-parent event (pointing at root).
      fake.emitEvent({
        source: { tabId: 502, sessionId: "sess-r112-old" },
        method: "Page.frameNavigated",
        params: { frame: { id: "r112-f", parentId: "root", url: `${ORIGIN_B}/c` } },
      });
      fake.emitEvent({
        source: { tabId: 502 },
        method: "Page.frameDetached",
        params: { frameId: "r112-f", reason: "remove" },
      });
      fake.emitEvent({
        source: { tabId: 502 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r112-new", targetInfo: { targetId: "r112-f", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      holdTargets = false;
      releaseTargets();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(502)).toBe(true);
      const state502 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { sessionId: string | null; parentFrameId: string | null; allowed: boolean; provisional?: boolean }> }>;
      }).tabs.get(502);
      expect(state502?.framesById.get("r112-f")).toMatchObject({
        sessionId: "sess-r112-new",
        parentFrameId: "prot-parent",
        allowed: false,
        provisional: false,
      });
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r112-new" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree" || c.method === "Runtime.evaluate"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // (b) Same-process descendant Page.frameNavigated without parentId preserves intermediate parent distinct from ownerParent.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r112-sp") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "oopif-owner", parentId: "root", url: `${ORIGIN_A}/owner` },
                childFrames: [
                  {
                    frame: { id: "mid-sp-parent", parentId: "oopif-owner", url: `${ORIGIN_A}/p` },
                    childFrames: [{ frame: { id: "sp-desc", parentId: "mid-sp-parent", url: `${ORIGIN_A}/d1` } }],
                  },
                ],
              },
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "oopif-owner", parentId: "root", url: `${ORIGIN_A}/owner` },
                  childFrames: [
                    {
                      frame: { id: "mid-sp-parent", parentId: "oopif-owner", url: `${ORIGIN_A}/p` },
                      childFrames: [{ frame: { id: "sp-desc", parentId: "mid-sp-parent", url: `${ORIGIN_A}/d1` } }],
                    },
                  ],
                },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(512);
      fake.emitEvent({
        source: { tabId: 512 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r112-sp", targetInfo: { targetId: "oopif-owner", type: "iframe", url: `${ORIGIN_A}/owner` } },
      });
      await resolver.verifyScreenshotFramePolicy(512);
      // Emit descendant frameNavigated WITHOUT parentId (scoped to sess-r112-sp) -> must preserve mid-sp-parent (NOT oopif-owner)!
      fake.emitEvent({
        source: { tabId: 512, sessionId: "sess-r112-sp" },
        method: "Page.frameNavigated",
        params: { frame: { id: "sp-desc", url: `${ORIGIN_A}/d2` } },
      });
      const state512 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { parentFrameId: string | null; provisional?: boolean }> }>;
      }).tabs.get(512);
      expect(state512?.framesById.get("sp-desc")?.parentFrameId).toBe("mid-sp-parent");
      expect(state512?.framesById.get("sp-desc")?.provisional).toBe(false);
      // Brand-new descendant without parentId falls back to ownerParent (oopif-owner) and stays provisional.
      fake.emitEvent({
        source: { tabId: 512, sessionId: "sess-r112-sp" },
        method: "Page.frameNavigated",
        params: { frame: { id: "sp-new-orphan", url: `${ORIGIN_A}/o` } },
      });
      expect(state512?.framesById.get("sp-new-orphan")?.parentFrameId).toBe("oopif-owner");
      expect(state512?.framesById.get("sp-new-orphan")?.provisional).toBe(true);
      resolver.dispose();
    }
  });

  it("R11-3: both root and child Target.getTargetInfo fallbacks returning protected URL during allowed metadata bump throw retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Root Target.getTargetInfo fallback returns protected URL after allowed targetInfoChanged.
    {
      let releaseRootInfo!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (method === "Target.getTargetInfo" && !target.sessionId) {
          return new Promise((resolve) => {
            releaseRootInfo = () =>
              resolve({ targetInfo: { targetId: "r113-a", url: `chrome-extension://${OWN_EXT_ID}/p.html` } });
          });
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(503);
      fake.emitEvent({
        source: { tabId: 503 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r113-a", targetInfo: { targetId: "r113-a", type: "iframe", url: "" } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(503);
      await vi.waitFor(() => expect(releaseRootInfo).toBeDefined());
      fake.emitEvent({
        source: { tabId: 503 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r113-a", type: "iframe", url: `${ORIGIN_B}/allowed` } },
      });
      releaseRootInfo();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      resolver.dispose();
    }

    // (b) Child Target.getTargetInfo fallback returns protected URL after allowed targetInfoChanged.
    {
      let releaseChildInfo!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (method === "Target.getTargetInfo" && !target.sessionId) {
          return { targetInfo: { targetId: "r113-b", url: "" } };
        }
        if (method === "Target.getTargetInfo" && target.sessionId === "sess-r113-b") {
          return new Promise((resolve) => {
            releaseChildInfo = () =>
              resolve({ targetInfo: { targetId: "r113-b", url: `chrome-extension://${OWN_EXT_ID}/p.html` } });
          });
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(513);
      fake.emitEvent({
        source: { tabId: 513 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r113-b", targetInfo: { targetId: "r113-b", type: "iframe", url: "" } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(513);
      await vi.waitFor(() => expect(releaseChildInfo).toBeDefined());
      fake.emitEvent({
        source: { tabId: 513 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r113-b", type: "iframe", url: `${ORIGIN_B}/allowed` } },
      });
      releaseChildInfo();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      resolver.dispose();
    }
  });

  it("R11-4: descendant removed during extra-pass probe is deleted while root survives, and fragment-only targetInfoChanged preserves staged L2 over cached L1", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Descendant removed during extra-pass probe is deleted while replacement root survives.
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      let releaseExtraTree!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r114-seed") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r114-seed", parentId: "root", url: `${ORIGIN_B}/s` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-r114-extra") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseExtraTree = () =>
                resolve({
                  frameTree: {
                    frame: { id: "r114-root", parentId: "root", url: `${ORIGIN_B}/r` },
                    childFrames: [{ frame: { id: "r114-desc", parentId: "r114-root", url: `${ORIGIN_B}/d` } }],
                  },
                });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(504);
      fake.emitEvent({
        source: { tabId: 504 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r114-seed", targetInfo: { targetId: "r114-seed", type: "iframe", url: `${ORIGIN_B}/s` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(504);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 504 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r114-extra", targetInfo: { targetId: "r114-root", type: "iframe", url: `${ORIGIN_B}/r` } },
      });
      holdTargets = false;
      releaseTargets();
      await vi.waitFor(() => expect(releaseExtraTree).toBeDefined());
      releaseExtraTree();
      fake.emitEvent({
        source: { tabId: 504, sessionId: "sess-r114-extra" },
        method: "Page.frameDetached",
        params: { frameId: "r114-desc", reason: "remove" },
      });
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      const state504 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, unknown> }>;
      }).tabs.get(504);
      expect(state504?.framesById.has("r114-root")).toBe(true);
      expect(state504?.framesById.has("r114-desc")).toBe(false);
      resolver.dispose();
    }

    // (b) Fragment-only Target.targetInfoChanged(/page#two) mid-refresh preserves staged L2 over cached L1 and retires old ref.
    {
      let childLoader = "L1";
      let holdSib = true;
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r114-b") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r114-b", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n114", role: { value: "button" }, name: { value: "FragBtn" }, frameId: "r114-b", backendDOMNodeId: 1141 }] };
          }
          return {};
        }
        if (target.sessionId === "sess-r114-sib") {
          if (method === "Page.getFrameTree") {
            if (holdSib) {
              holdSib = false;
              return new Promise((resolve) => {
                releaseSib = () => resolve({ frameTree: { frame: { id: "r114-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } });
              });
            }
            return { frameTree: { frame: { id: "r114-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r114-b", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(514);
      fake.emitEvent({
        source: { tabId: 514 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r114-b", targetInfo: { targetId: "r114-b", type: "iframe", url: `${ORIGIN_B}/page#one` } },
      });
      const s1 = await resolver.captureSnapshot(514, "1");
      const oldRef = s1.visibleRefs[0]!.ref;
      fake.emitEvent({
        source: { tabId: 514 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r114-sib", targetInfo: { targetId: "r114-sib", type: "iframe", url: `${ORIGIN_B}/sib` } },
      });
      childLoader = "L2";
      const vp = resolver.verifyScreenshotFramePolicy(514);
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({
        source: { tabId: 514 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r114-b", type: "iframe", url: `${ORIGIN_B}/page#two` } },
      });
      releaseSib();
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      const state514 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { loaderId?: string }> }>;
      }).tabs.get(514);
      expect(state514?.framesById.get("r114-b")?.loaderId).toBe("L2");
      expect(resolver.getVisibleRefs(514, "1").map((r) => r.ref)).not.toContain(oldRef);
      resolver.dispose();
    }

    // (c) Fragment-only metadata arriving during the OWNING child's Page.getFrameTree when staged loader changed (L1 -> L2).
    {
      let childLoader = "L1";
      let holdOwn = false;
      let releaseOwn!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r114-c") {
          if (method === "Page.getFrameTree") {
            if (holdOwn) {
              holdOwn = false;
              return new Promise((resolve) => {
                releaseOwn = () =>
                  resolve({ frameTree: { frame: { id: "r114-c", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } } });
              });
            }
            return { frameTree: { frame: { id: "r114-c", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n114c", role: { value: "button" }, name: { value: "OwnBtn" }, frameId: "r114-c", backendDOMNodeId: 1142 }] };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r114-c", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: "L1" } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(524);
      fake.emitEvent({
        source: { tabId: 524 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r114-c", targetInfo: { targetId: "r114-c", type: "iframe", url: `${ORIGIN_B}/page#one` } },
      });
      await resolver.captureSnapshot(524, "1");
      childLoader = "L2";
      holdOwn = true;
      const vp = resolver.verifyScreenshotFramePolicy(524);
      await vi.waitFor(() => expect(releaseOwn).toBeDefined());
      fake.emitEvent({
        source: { tabId: 524 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r114-c", type: "iframe", url: `${ORIGIN_B}/page#two` } },
      });
      releaseOwn();
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.getFrameEntry(524, "r114-c")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(524, "r114-c")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(524, "r114-c")).toBe(false);
      resolver.dispose();
    }
  });

  it("R11-5: page-wide snapshot invalidates hash-only targetInfoChanged mid-box and concurrent provisional publication", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Hash-only Target.targetInfoChanged(/spa#two) (no childDocRevision bump) during first DOM.getBoxModel.
    {
      let firstBox = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r115") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r115-f", parentId: "root", url: `${ORIGIN_B}/spa#one` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [
                { nodeId: "b1", role: { value: "button" }, name: { value: "One" }, frameId: "r115-f", backendDOMNodeId: 1151 },
                { nodeId: "b2", role: { value: "button" }, name: { value: "Two" }, frameId: "r115-f", backendDOMNodeId: 1152 },
              ],
            };
          }
          if (method === "DOM.getBoxModel") {
            if (firstBox) {
              firstBox = false;
              fake.emitEvent({
                source: { tabId: 505 },
                method: "Target.targetInfoChanged",
                params: { targetInfo: { targetId: "r115-f", type: "iframe", url: `${ORIGIN_B}/spa#two` } },
              });
            }
            return { model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r115-f", parentId: "root", url: `${ORIGIN_B}/spa#one` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(505);
      fake.emitEvent({
        source: { tabId: 505 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r115", targetInfo: { targetId: "r115-f", type: "iframe", url: `${ORIGIN_B}/spa#one` } },
      });
      const { snapshot, visibleRefs } = await resolver.captureSnapshot(505, "1");
      expect(snapshot.content.content).toContain(`[frame "r115-f" changed during capture]`);
      expect(visibleRefs.filter((r) => r.frameId === "r115-f")).toEqual([]);
      resolver.dispose();
    }

    // (b) Concurrent provisional publication via real refresh during page-wide snapshot drops newly provisional frame content/refs.
    {
      let omitFromRoot = false;
      let holdChildTree = false;
      let releaseChildTree!: () => void;
      let releaseBox!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r115b") {
          if (method === "Page.getFrameTree") {
            if (holdChildTree) {
              holdChildTree = false;
              return new Promise((resolve) => {
                releaseChildTree = () =>
                  resolve({ frameTree: { frame: { id: "r115b-f", parentId: "root", url: `${ORIGIN_B}/p` } } });
              });
            }
            return { frameTree: { frame: { id: "r115b-f", parentId: "root", url: `${ORIGIN_B}/p` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return {
              nodes: [{ nodeId: "bp1", role: { value: "button" }, name: { value: "ProvDrop" }, frameId: "r115b-f", backendDOMNodeId: 1159 }],
            };
          }
          if (method === "DOM.getBoxModel") {
            return new Promise((resolve) => {
              releaseBox = () => resolve({ model: { content: [0, 0, 40, 0, 40, 20, 0, 20] } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot ? [] : [{ frame: { id: "r115b-f", parentId: "root", url: `${ORIGIN_B}/p` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(515);
      fake.emitEvent({
        source: { tabId: 515 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r115b", targetInfo: { targetId: "r115b-f", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      const snapP = resolver.captureSnapshot(515, "1");
      await vi.waitFor(() => expect(releaseBox).toBeDefined());
      // Run a real concurrent refresh that publishes r115b-f as provisional=true mid-snapshot.
      omitFromRoot = true;
      holdChildTree = true;
      const provRefreshP = resolver.verifyScreenshotFramePolicy(515);
      await vi.waitFor(() => expect(releaseChildTree).toBeDefined());
      fake.emitEvent({
        source: { tabId: 515 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r115b-f", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      releaseChildTree();
      await expect(provRefreshP).resolves.toEqual({ attachmentGeneration: "1" });
      releaseBox();
      const { snapshot, visibleRefs } = await snapP;
      expect(snapshot.content.content).toContain(`[frame "r115b-f" changed during capture]`);
      expect(visibleRefs.filter((r) => r.frameId === "r115b-f")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R11-6: refreshRefBoxes skips Page.getLayoutMetrics when blocked mid-box, transient CDP_COMMAND_FAILED is retryable STALE_ELEMENT_REF, and filterLiveRefs enforces generations", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) refreshRefBoxes becoming blocked mid-iframe DOM.getBoxModel dispatches zero Page.getLayoutMetrics.
    {
      let releaseBox!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r116a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r116a-f", parentId: "root", url: `${ORIGIN_B}/ok` } } };
          }
          if (method === "Page.getLayoutMetrics") {
            throw new Error("Must NOT dispatch Page.getLayoutMetrics after session became blocked!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r116a-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              children: [{ nodeId: 2, backendNodeId: 1162, nodeType: 1, nodeName: "IFRAME", frameId: "r116a-f" }],
            },
          };
        }
        if (method === "DOM.getBoxModel") {
          return new Promise((resolve) => {
            releaseBox = () => resolve({ model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } });
          });
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(506);
      fake.emitEvent({
        source: { tabId: 506 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r116a", targetInfo: { targetId: "r116a-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const refP = resolver.refreshRefBoxes(506, "1", [
        {
          ref: "@e1",
          role: "button",
          name: "Btn",
          frameId: "r116a-f",
          sessionId: "sess-r116a",
          sessionIncarnation: 1,
          origin: ORIGIN_B,
          backendNodeId: 1161,
          nodeId: 1,
          documentGeneration: "1",
          attachmentGeneration: "1",
          boundingBox: { x: 1, y: 2, width: 3, height: 4 },
        },
      ]);
      await vi.waitFor(() => expect(releaseBox).toBeDefined());
      fake.emitEvent({
        source: { tabId: 506 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r116a-f", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseBox();
      await refP;
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r116a" && c.method === "Page.getLayoutMetrics")).toEqual([]);
      resolver.dispose();
    }

    // (b) Transient CDP_COMMAND_FAILED on provisional OOPIF returns retryable STALE_ELEMENT_REF.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r116b" && method === "Page.getFrameTree") {
          throw new Error("Transient frame tree failure");
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(516);
      fake.emitEvent({
        source: { tabId: 516 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r116b", targetInfo: { targetId: "r116b-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      await expect(resolver.readText(516, "1", { frameId: "r116b-f" })).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      resolver.dispose();
    }

    // (c) filterLiveRefs rejects mismatched attachmentGeneration / documentGeneration.
    {
      const fake = createFakeCdpPort((_target, method) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n116c", role: { value: "button" }, name: { value: "GenBtn" }, frameId: "root", backendDOMNodeId: 1169 }] };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const snap = await resolver.captureSnapshot(526, "1");
      const good = snap.visibleRefs[0]!;
      expect(resolver.filterLiveRefs(526, "1", [good])).toHaveLength(1);
      expect(resolver.filterLiveRefs(526, "1", [{ ...good, attachmentGeneration: "99" }])).toEqual([]);
      expect(resolver.filterLiveRefs(526, "1", [{ ...good, documentGeneration: "99" }])).toEqual([]);
      expect(resolver.filterLiveRefs(526, "2", [good])).toEqual([]);
      resolver.dispose();
    }
  });

  it("R11-7: confirmed OOPIF ref during temporary provisional refresh rejects with retryable STALE_ELEMENT_REF and succeeds on next confirmed refresh", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let omitFromRoot = false;
    let holdChild = false;
    let releaseChild!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r117") {
        if (method === "Page.getFrameTree") {
          if (holdChild) {
            holdChild = false;
            return new Promise((resolve) => {
              releaseChild = () =>
                resolve({ frameTree: { frame: { id: "r117-f", parentId: "root", url: `${ORIGIN_B}/page` } } });
            });
          }
          return { frameTree: { frame: { id: "r117-f", parentId: "root", url: `${ORIGIN_B}/page` } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n117", role: { value: "button" }, name: { value: "TempBtn" }, frameId: "r117-f", backendDOMNodeId: 1171 }] };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-117" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: "TEMP_OK" } };
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: omitFromRoot ? [] : [{ frame: { id: "r117-f", parentId: "root", url: `${ORIGIN_B}/page` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(507);
    fake.emitEvent({
      source: { tabId: 507 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r117", targetInfo: { targetId: "r117-f", type: "iframe", url: `${ORIGIN_B}/page` } },
    });
    const snap = await resolver.captureSnapshot(507, "1");
    const ref = snap.visibleRefs[0]!.ref;

    // Make r117-f temporarily provisional during readText's refresh.
    omitFromRoot = true;
    holdChild = true;
    const read1 = resolver.readText(507, "1", {
      target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    await vi.waitFor(() => expect(releaseChild).toBeDefined());
    fake.emitEvent({
      source: { tabId: 507 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r117-f", type: "iframe", url: `${ORIGIN_B}/page` } },
    });
    releaseChild();
    await expect(read1).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.retryable === true,
    );

    // Next confirmed refresh succeeds cleanly using the ORIGINAL ref target.
    omitFromRoot = false;
    const read2 = await resolver.readText(507, "1", {
      target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    expect(read2.content.content).toBe("TEMP_OK");
    resolver.dispose();
  });

  it("R12-1: extra-pass pre-probe parent/URL events do not override probed state, and old-incarnation URL nav does not overwrite replacement origin", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Extra-pass OOPIF gets pre-probe explicit-parent nav (root, L1) then extra pass discovers protected parent + L2.
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r121a-seed") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r121a-seed", parentId: "root", url: `${ORIGIN_B}/s` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        }
        if (target.sessionId === "sess-r121a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r121a-f", parentId: "prot-p", url: `${ORIGIN_B}/c`, loaderId: "L2" } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to blocked extra-pass OOPIF!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "prot-p", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(601);
      fake.emitEvent({
        source: { tabId: 601 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r121a-seed", targetInfo: { targetId: "r121a-seed", type: "iframe", url: `${ORIGIN_B}/s` } },
      });
      const snapP = resolver.captureSnapshot(601, "1");
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({
        source: { tabId: 601 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r121a", targetInfo: { targetId: "r121a-f", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      // Pre-probe explicit-parent nav (pointing at root with L1).
      fake.emitEvent({
        source: { tabId: 601, sessionId: "sess-r121a" },
        method: "Page.frameNavigated",
        params: { frame: { id: "r121a-f", parentId: "root", url: `${ORIGIN_B}/c`, loaderId: "L1" } },
      });
      holdTargets = false;
      releaseTargets();
      await snapP;
      const st601 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { parentFrameId: string | null; loaderId?: string; allowed: boolean }> }>;
      }).tabs.get(601);
      expect(st601?.framesById.get("r121a-f")).toMatchObject({
        parentFrameId: "prot-p",
        loaderId: "L2",
        allowed: false,
      });
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r121a" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // (b) Old-incarnation URL nav followed by removal + replacement probing origin B reports origin B.
    {
      let releaseTargets!: () => void;
      let holdTargets = true;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r121b-new") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r121b-f", parentId: "root", url: `${ORIGIN_B}/page` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n121b", role: { value: "button" }, name: { value: "OriginB" }, frameId: "r121b-f", backendDOMNodeId: 1211 }] };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      vi.mocked(fake.port.getTargets).mockImplementation(() => {
        if (!holdTargets) return Promise.resolve([]);
        return new Promise((resolve) => {
          releaseTargets = () => resolve([]);
        });
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(611);
      fake.emitEvent({
        source: { tabId: 611 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r121b-old", targetInfo: { targetId: "r121b-f", type: "iframe", url: `${ORIGIN_A}/old` } },
      });
      const snapP = resolver.captureSnapshot(611, "1");
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      // Old-incarnation URL nav to origin A.
      fake.emitEvent({
        source: { tabId: 611, sessionId: "sess-r121b-old" },
        method: "Page.frameNavigated",
        params: { frame: { id: "r121b-f", parentId: "root", url: `${ORIGIN_A}/stale` } },
      });
      fake.emitEvent({
        source: { tabId: 611 },
        method: "Page.frameDetached",
        params: { frameId: "r121b-f", reason: "remove" },
      });
      fake.emitEvent({
        source: { tabId: 611 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r121b-new", targetInfo: { targetId: "r121b-f", type: "iframe", url: `${ORIGIN_B}/page` } },
      });
      holdTargets = false;
      releaseTargets();
      const { visibleRefs } = await snapP;
      const bRef = visibleRefs.find((r) => r.frameId === "r121b-f");
      expect(bRef?.origin).toBe(ORIGIN_B);
      resolver.dispose();
    }
  });

  it("R12-2: stale child Page.getFrameTree with contradictory parent or loader throws retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Root stub has allowed parent while child Page.getFrameTree returns protected-parent during same-URL metadata event.
    {
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r122a") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseChild = () =>
                resolve({ frameTree: { frame: { id: "r122a-f", parentId: "prot-p", url: `${ORIGIN_B}/c` } } });
            });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} on contradictory parent!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r122a-f", parentId: "root", url: `${ORIGIN_B}/c` } },
                { frame: { id: "prot-p", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(602);
      fake.emitEvent({
        source: { tabId: 602 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r122a", targetInfo: { targetId: "r122a-f", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(602);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 602 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r122a-f", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      releaseChild();
      // Non-protected parent contradiction degrades r122a-f while rootTree's prot-p still refuses screenshot preflight.
      await expect(vp).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      const degraded122a = resolver.getFrameEntry(602, "r122a-f");
      expect(degraded122a?.identityDegraded).toBe(true);
      expect(degraded122a?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(602, "r122a-f")).toBe(false);
      resolver.dispose();
    }

    // (b) Cached L1 ref + child Page.getFrameTree returns L2 during fragment-only metadata event.
    {
      let childLoader = "L1";
      let holdChild = false;
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r122b") {
          if (method === "Page.getFrameTree") {
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => {
                releaseChild = () =>
                  resolve({ frameTree: { frame: { id: "r122b-f", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } } });
              });
            }
            return { frameTree: { frame: { id: "r122b-f", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: childLoader } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n122b", role: { value: "button" }, name: { value: "B" }, frameId: "r122b-f", backendDOMNodeId: 1221 }] };
          }
          if (method === "DOM.resolveNode") {
            throw new Error("Must NOT dispatch DOM.resolveNode on contradictory loader!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r122b-f", parentId: "root", url: `${ORIGIN_B}/page#one`, loaderId: "L1" } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(612);
      fake.emitEvent({
        source: { tabId: 612 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r122b", targetInfo: { targetId: "r122b-f", type: "iframe", url: `${ORIGIN_B}/page#one` } },
      });
      const snap = await resolver.captureSnapshot(612, "1");
      const ref = snap.visibleRefs[0]!.ref;
      childLoader = "L2";
      holdChild = true;
      const readP = resolver.readText(612, "1", {
        target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      });
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 612 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r122b-f", type: "iframe", url: `${ORIGIN_B}/page#two` } },
      });
      releaseChild();
      await expect(readP).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R12-3: confirmedIdentity preserved across provisional intervals retires refs on loader or parent drift during reconfirmation", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) confirmed L1 -> provisional L1 -> provisional missing loader -> confirmed L2 retires @e1.
    {
      let omitFromRoot = false;
      let holdChild = false;
      let releaseChild!: () => void;
      let childLoader: string | undefined = "L1";
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r123a") {
          if (method === "Page.getFrameTree") {
            const frame = {
              id: "r123a-f",
              parentId: "root",
              url: `${ORIGIN_B}/page`,
              ...(childLoader !== undefined ? { loaderId: childLoader } : {}),
            };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => {
                releaseChild = () => resolve({ frameTree: { frame } });
              });
            }
            return { frameTree: { frame } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n123a", role: { value: "button" }, name: { value: "IdBtn" }, frameId: "r123a-f", backendDOMNodeId: 1231 }] };
          }
          if (method === "DOM.resolveNode") {
            throw new Error("Must NOT resolve ref after loader drifted across provisional interval!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          const frame = {
            id: "r123a-f",
            parentId: "root",
            url: `${ORIGIN_B}/page`,
            ...(childLoader !== undefined ? { loaderId: childLoader } : {}),
          };
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot ? [] : [{ frame }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(603);
      fake.emitEvent({
        source: { tabId: 603 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r123a", targetInfo: { targetId: "r123a-f", type: "iframe", url: `${ORIGIN_B}/page` } },
      });
      const s1 = await resolver.captureSnapshot(603, "1");
      const ref1 = s1.visibleRefs[0]!.ref;

      // confirmed L1 -> provisional L1.
      omitFromRoot = true;
      holdChild = true;
      const p1 = resolver.verifyScreenshotFramePolicy(603);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 603 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r123a-f", type: "iframe", url: `${ORIGIN_B}/page` } },
      });
      releaseChild();
      await expect(p1).resolves.toEqual({ attachmentGeneration: "1" });
      const st603Step1 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { provisional?: boolean }> }>;
      }).tabs.get(603)?.framesById.get("r123a-f");
      expect(st603Step1?.provisional).toBe(true);
      expect(resolver.getVisibleRefs(603, "1").map((r) => r.ref)).toContain(ref1);

      // provisional L1 -> provisional (loader absent, NO Target.targetInfoChanged so it commits cleanly with loaderId: undefined).
      childLoader = undefined;
      const origGetMock = vi.mocked(fake.port.sendCommand);
      const prevSend = origGetMock.getMockImplementation()!;
      origGetMock.mockImplementation(async (target, method, params, gen, sig) => {
        if (target.sessionId === "sess-r123a" && method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r123a-f", url: `${ORIGIN_B}/page` } } };
        }
        return prevSend(target, method, params, gen, sig);
      });
      await expect(resolver.verifyScreenshotFramePolicy(603)).resolves.toEqual({ attachmentGeneration: "1" });
      origGetMock.mockImplementation(prevSend);
      const midState603 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { loaderId?: string; provisional?: boolean; confirmedIdentity?: { loaderId?: string } }> }>;
      }).tabs.get(603)?.framesById.get("r123a-f");
      expect(midState603?.provisional).toBe(true);
      expect(midState603?.loaderId).toBeUndefined();
      expect(midState603?.confirmedIdentity?.loaderId).toBe("L1");
      expect(resolver.getVisibleRefs(603, "1").map((r) => r.ref)).toContain(ref1);

      // provisional (loader absent) -> confirmed L2 -> ref1 retired!
      omitFromRoot = false;
      childLoader = "L2";
      await resolver.verifyScreenshotFramePolicy(603);
      expect(resolver.getVisibleRefs(603, "1").map((r) => r.ref)).not.toContain(ref1);
      await expect(
        resolver.readText(603, "1", {
          target: { type: "ref", ref: ref1, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        }),
      ).rejects.toSatisfy((err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF");
      resolver.dispose();
    }

    // (b) Parent change during provisional reconfirmation retires @e1.
    {
      let omitFromRoot = false;
      let holdChild = false;
      let releaseChild!: () => void;
      let childParent = "pA";
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r123b") {
          if (method === "Page.getFrameTree") {
            const frame = { id: "r123b-f", parentId: childParent, url: `${ORIGIN_B}/page`, loaderId: "L1" };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => {
                releaseChild = () => resolve({ frameTree: { frame } });
              });
            }
            return { frameTree: { frame } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n123b", role: { value: "button" }, name: { value: "ParBtn" }, frameId: "r123b-f", backendDOMNodeId: 1232 }] };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "pA", parentId: "root", url: `${ORIGIN_A}/pa` },
                  childFrames: !omitFromRoot && childParent === "pA" ? [{ frame: { id: "r123b-f", parentId: "pA", url: `${ORIGIN_B}/page`, loaderId: "L1" } }] : [],
                },
                {
                  frame: { id: "pB", parentId: "root", url: `${ORIGIN_A}/pb` },
                  childFrames: !omitFromRoot && childParent === "pB" ? [{ frame: { id: "r123b-f", parentId: "pB", url: `${ORIGIN_B}/page`, loaderId: "L1" } }] : [],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(613);
      fake.emitEvent({
        source: { tabId: 613 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r123b", targetInfo: { targetId: "r123b-f", type: "iframe", url: `${ORIGIN_B}/page` } },
      });
      const s1 = await resolver.captureSnapshot(613, "1");
      const ref1 = s1.visibleRefs[0]!.ref;

      omitFromRoot = true;
      holdChild = true;
      const p1 = resolver.verifyScreenshotFramePolicy(613);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 613 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r123b-f", type: "iframe", url: `${ORIGIN_B}/page` } },
      });
      releaseChild();
      await expect(p1).resolves.toEqual({ attachmentGeneration: "1" });
      const st613Step1 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { provisional?: boolean }> }>;
      }).tabs.get(613)?.framesById.get("r123b-f");
      expect(st613Step1?.provisional).toBe(true);
      expect(resolver.getVisibleRefs(613, "1").map((r) => r.ref)).toContain(ref1);

      // Reconfirm under different parent pB -> ref1 retired!
      omitFromRoot = false;
      childParent = "pB";
      await resolver.verifyScreenshotFramePolicy(613);
      expect(resolver.getVisibleRefs(613, "1").map((r) => r.ref)).not.toContain(ref1);
      resolver.dispose();
    }
  });

  it("R12-4: nested OOPIF reparented after DOM indexing while former parent becomes protected dispatches zero DOM.getBoxModel to former parent", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    for (const [tabId, mode] of [[604, "captureSnapshot"], [614, "refreshRefBoxes"]] as const) {
      let releaseMetaOrDoc!: () => void;
      let holdAx = false;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-former") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "former-p", parentId: "root", url: `${ORIGIN_B}/former` } } };
          }
          if (method === "DOM.getDocument") {
            return {
              root: {
                nodeId: 1,
                nodeType: 9,
                nodeName: "#document",
                children: [{ nodeId: 2, backendNodeId: 1242, nodeType: 1, nodeName: "IFRAME", frameId: "nested-c" }],
              },
            };
          }
          if (method === "DOM.getBoxModel") {
            if (holdAx) {
              throw new Error("Must NOT dispatch DOM.getBoxModel to blocked former parent!");
            }
            return { model: { content: [0, 0, 100, 0, 100, 100, 0, 100] } };
          }
          if (method === "Accessibility.getFullAXTree") {
            if (mode === "captureSnapshot") {
              holdAx = true;
              return new Promise((resolve) => {
                releaseMetaOrDoc = () => resolve({ nodes: [] });
              });
            }
            return { nodes: [] };
          }
          return {};
        }
        if (target.sessionId === "sess-nested") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "nested-c", parentId: "former-p", url: `${ORIGIN_B}/nested` } } };
          }
          if (method === "DOM.getDocument") {
            if (mode === "refreshRefBoxes") {
              holdAx = true;
              return new Promise((resolve) => {
                releaseMetaOrDoc = () => resolve({ root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } });
              });
            }
            return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          }
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "former-p", parentId: "root", url: `${ORIGIN_B}/former` },
                  childFrames: [{ frame: { id: "nested-c", parentId: "former-p", url: `${ORIGIN_B}/nested` } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-former", targetInfo: { targetId: "former-p", type: "iframe", url: `${ORIGIN_B}/former` } },
      });
      fake.emitEvent({
        source: { tabId, sessionId: "sess-former" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-nested", targetInfo: { targetId: "nested-c", type: "iframe", url: `${ORIGIN_B}/nested` } },
      });

      const opP =
        mode === "captureSnapshot"
          ? resolver.captureSnapshot(tabId, "1")
          : resolver.refreshRefBoxes(tabId, "1", [
              {
                ref: "@e1",
                role: "button",
                name: "N",
                frameId: "nested-c",
                sessionId: "sess-nested",
                sessionIncarnation: 1,
                origin: ORIGIN_B,
                backendNodeId: 1249,
                nodeId: 1,
                documentGeneration: "1",
                attachmentGeneration: "1",
              },
            ]);
      await vi.waitFor(() => expect(releaseMetaOrDoc).toBeDefined());
      // Reparent nested-c to root while former-p becomes protected.
      fake.emitEvent({
        source: { tabId, sessionId: "sess-nested" },
        method: "Page.frameNavigated",
        params: { frame: { id: "nested-c", parentId: "root", url: `${ORIGIN_B}/nested` } },
      });
      fake.emitEvent({
        source: { tabId },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "former-p", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
      });
      releaseMetaOrDoc();
      await opP;
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-former" && c.method === "DOM.getBoxModel")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R12-5: intermediate same-process frame removed during extra-pass probe prunes staged-only protected grandchild", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseTargets!: () => void;
    let holdTargets = true;
    let releaseExtraTree!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r125-seed") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r125-seed", parentId: "root", url: `${ORIGIN_B}/s` } } };
        }
        return {};
      }
      if (target.sessionId === "sess-r125-extra") {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseExtraTree = () =>
              resolve({
                frameTree: {
                  frame: { id: "r125-root", parentId: "root", url: `${ORIGIN_B}/r` },
                  childFrames: [
                    {
                      frame: { id: "r125-mid", parentId: "r125-root", url: `${ORIGIN_B}/mid` },
                      childFrames: [
                        { frame: { id: "r125-grand", parentId: "r125-mid", url: `chrome-extension://${OWN_EXT_ID}/g.html` } },
                      ],
                    },
                  ],
                },
              });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      return {};
    });
    vi.mocked(fake.port.getTargets).mockImplementation(() => {
      if (!holdTargets) return Promise.resolve([]);
      return new Promise((resolve) => {
        releaseTargets = () => resolve([]);
      });
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(605);
    fake.emitEvent({
      source: { tabId: 605 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r125-seed", targetInfo: { targetId: "r125-seed", type: "iframe", url: `${ORIGIN_B}/s` } },
    });
    const vp = resolver.verifyScreenshotFramePolicy(605);
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 605 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r125-extra", targetInfo: { targetId: "r125-root", type: "iframe", url: `${ORIGIN_B}/r` } },
    });
    holdTargets = false;
    releaseTargets();
    await vi.waitFor(() => expect(releaseExtraTree).toBeDefined());
    releaseExtraTree();
    fake.emitEvent({
      source: { tabId: 605, sessionId: "sess-r125-extra" },
      method: "Page.frameDetached",
      params: { frameId: "r125-mid", reason: "remove" },
    });
    // Pruned staged-only protected grandchild must NOT cause SCREENSHOT_UNAVAILABLE.
    await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
    expect(resolver.hasProtectedFrames(605)).toBe(false);
    const st605 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, unknown> }>;
    }).tabs.get(605);
    expect(st605?.framesById.has("r125-grand")).toBe(false);
    resolver.dispose();
  });

  it("R13-1: SPA pushState keeping same loaderId preserves root ref and child iframe ref", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let rootUrl = `${ORIGIN_A}/a`;
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: rootUrl, loaderId: "ROOT_L1" },
            childFrames: [{ frame: { id: "ch-r131", parentId: "root", url: `${ORIGIN_A}/child`, loaderId: "CH_L1" } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: rootUrl, title: "SPA" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "ch-r131") {
          return { nodes: [{ nodeId: "nc131", role: { value: "button" }, name: { value: "ChildBtn" }, frameId: "ch-r131", backendDOMNodeId: 1312 }] };
        }
        return { nodes: [{ nodeId: "nr131", role: { value: "button" }, name: { value: "RootBtn" }, frameId: "root", backendDOMNodeId: 1311 }] };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-131" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: "ROOT_SPA_OK" } };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const snap = await resolver.captureSnapshot(701, "1");
    const rootRef = snap.visibleRefs.find((r) => r.frameId === "root")!.ref;
    const childRef = snap.visibleRefs.find((r) => r.frameId === "ch-r131")!.ref;

    // SPA pushState route change with unchanged loaderId ROOT_L1.
    rootUrl = `${ORIGIN_A}/b`;
    const read = await resolver.readText(701, "1", {
      target: { type: "ref", ref: rootRef, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    expect(read.content.content).toBe("ROOT_SPA_OK");
    expect(resolver.getVisibleRefs(701, "1").map((r) => r.ref)).toContain(childRef);
    resolver.dispose();
  });

  it("R13-2: OOPIF nested inside same-process iframe omitted from rootTree with same-URL targetInfoChanged allows root-only readText", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseChild!: () => void;
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-r132") {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseChild = () =>
              resolve({ frameTree: { frame: { id: "r132-oopif", parentId: "sp-wrap", url: `${ORIGIN_B}/o` } } });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "sp-wrap", parentId: "root", url: `${ORIGIN_A}/wrap` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        if (typeof params?.expression === "string" && params.expression.includes("document.body")) {
          return { result: { value: "ROOT_READ_OK" } };
        }
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(702);
    fake.emitEvent({
      source: { tabId: 702 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r132", targetInfo: { targetId: "r132-oopif", type: "iframe", url: `${ORIGIN_B}/o` } },
    });
    const readP = resolver.readText(702, "1");
    await vi.waitFor(() => expect(releaseChild).toBeDefined());
    fake.emitEvent({
      source: { tabId: 702 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r132-oopif", type: "iframe", url: `${ORIGIN_B}/o` } },
    });
    releaseChild();
    const res = await readP;
    expect(res.content.content).toBe("ROOT_READ_OK");
    resolver.dispose();
  });

  it("R13-3: extra-pass OOPIF with pre-probe explicit-parent nav and metadata change during Page.enable stays pending with zero DOM/AX", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseTargets!: () => void;
    let holdTargets = true;
    let releaseEnable!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r133-seed") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r133-seed", parentId: "root", url: `${ORIGIN_B}/s` } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      }
      if (target.sessionId === "sess-r133-extra") {
        if (method === "Page.enable") {
          return new Promise((resolve) => {
            releaseEnable = () => resolve({});
          });
        }
        if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree" || method === "Page.getFrameTree") {
          throw new Error(`Must NOT dispatch ${method} to pending extra-pass OOPIF!`);
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });
    vi.mocked(fake.port.getTargets).mockImplementation(() => {
      if (!holdTargets) return Promise.resolve([]);
      return new Promise((resolve) => {
        releaseTargets = () => resolve([]);
      });
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(703);
    fake.emitEvent({
      source: { tabId: 703 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r133-seed", targetInfo: { targetId: "r133-seed", type: "iframe", url: `${ORIGIN_B}/s` } },
    });
    const snapP = resolver.captureSnapshot(703, "1");
    await vi.waitFor(() => expect(releaseTargets).toBeDefined());
    fake.emitEvent({
      source: { tabId: 703 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r133-extra", targetInfo: { targetId: "r133-f", type: "iframe", url: `${ORIGIN_B}/x` } },
    });
    fake.emitEvent({
      source: { tabId: 703, sessionId: "sess-r133-extra" },
      method: "Page.frameNavigated",
      params: { frame: { id: "r133-f", parentId: "root", url: `${ORIGIN_B}/x` } },
    });
    holdTargets = false;
    releaseTargets();
    await vi.waitFor(() => expect(releaseEnable).toBeDefined());
    fake.emitEvent({
      source: { tabId: 703 },
      method: "Target.targetInfoChanged",
      params: { targetInfo: { targetId: "r133-f", type: "iframe", url: `${ORIGIN_B}/x` } },
    });
    releaseEnable();
    const { snapshot } = await snapP;
    expect(snapshot.content.content).toContain(`[frame "r133-f" pending]`);
    expect(
      fake.commands.filter(
        (c) =>
          c.target.sessionId === "sess-r133-extra" &&
          (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
      ),
    ).toEqual([]);
    resolver.dispose();
  });

  it("R13-4: stale childTree returning data: URL or contradictory allowed URL without loader while session.allowed rejects with retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    for (const [tabId, staleUrl] of [[704, "data:text/html,oops"], [714, `${ORIGIN_B}/different`]] as const) {
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r134") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseChild = () =>
                resolve({ frameTree: { frame: { id: "r134-f", parentId: "root", url: staleUrl } } });
            });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} after contradictory stale childTree!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r134-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({
        source: { tabId },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r134", targetInfo: { targetId: "r134-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const vp = resolver.verifyScreenshotFramePolicy(tabId);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r134-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      releaseChild();
      // Non-protected stale childTree degrades r134-f cleanly instead of failing the entire tab refresh.
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      const degraded134 = resolver.getFrameEntry(tabId, "r134-f");
      expect(degraded134?.identityDegraded).toBe(true);
      expect(degraded134?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(tabId, "r134-f")).toBe(false);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r134" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // Policy-only subcase: matching loaderId L1 on both sides, data:text/html,blocked returned from Page.getFrameTree under captureSnapshot.
    {
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r134-pol") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseChild = () =>
                resolve({ frameTree: { frame: { id: "r134-pol-f", parentId: "root", url: "data:text/html,blocked", loaderId: "L1" } } });
            });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} on policy-contradictory data: childTree!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r134-pol-f", parentId: "root", url: `${ORIGIN_B}/ok`, loaderId: "L1" } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(724);
      fake.emitEvent({
        source: { tabId: 724 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r134-pol", targetInfo: { targetId: "r134-pol-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const snapP = resolver.captureSnapshot(724, "1");
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({
        source: { tabId: 724 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "r134-pol-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      releaseChild();
      // Policy-contradictory non-protected childTree degrades r134-pol-f and dispatches zero DOM/AX to it.
      const snap134 = await snapP;
      expect(snap134.snapshot.tabId).toBe(724);
      expect(resolver.getFrameEntry(724, "r134-pol-f")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(724, "r134-pol-f")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(724, "r134-pol-f")).toBe(false);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r134-pol" &&
            (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"),
        ),
      ).toEqual([]);
      resolver.dispose();
    }
  });

  it("R13-5: same-session incarnation replacement, real root-to-OOPIF parent replacement, and held-metrics/stale-parentSessionId routing", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Same sessionId "sess-r135a" detached and reattached with a new incarnation while DOM.getDocument is pending -> zero stale DOM.getBoxModel to old backendNodeId.
    {
      let releaseDoc!: () => void;
      let docCount = 0;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r135a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r135a-p", parentId: "root", url: `${ORIGIN_B}/p` } } };
          }
          if (method === "DOM.getDocument") {
            docCount += 1;
            if (docCount === 1) {
              return new Promise((resolve) => {
                releaseDoc = () =>
                  resolve({
                    root: {
                      nodeId: 1,
                      nodeType: 9,
                      nodeName: "#document",
                      children: [{ nodeId: 2, backendNodeId: 1352, nodeType: 1, nodeName: "IFRAME", frameId: "r135a-c" }],
                    },
                  });
              });
            }
            return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          }
          if (method === "DOM.getBoxModel" && (params as { backendNodeId?: number } | undefined)?.backendNodeId === 1352) {
            throw new Error("Must NOT dispatch DOM.getBoxModel for old incarnation backendNodeId!");
          }
          return {};
        }
        if (target.sessionId === "sess-r135a-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r135a-c", parentId: "r135a-p", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r135a-p", parentId: "root", url: `${ORIGIN_B}/p` },
                  childFrames: [{ frame: { id: "r135a-c", parentId: "r135a-p", url: `${ORIGIN_B}/c` } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(705);
      fake.emitEvent({
        source: { tabId: 705 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r135a", targetInfo: { targetId: "r135a-p", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      fake.emitEvent({
        source: { tabId: 705, sessionId: "sess-r135a" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r135a-c", targetInfo: { targetId: "r135a-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      // Confirm ancestry first.
      await expect(resolver.verifyScreenshotFramePolicy(705)).resolves.toEqual({ attachmentGeneration: "1" });
      const snapP = resolver.captureSnapshot(705, "1");
      await vi.waitFor(() => expect(releaseDoc).toBeDefined());
      // Detach + reattach SAME sessionId "sess-r135a" (new incarnation).
      fake.emitEvent({ source: { tabId: 705 }, method: "Target.detachedFromTarget", params: { sessionId: "sess-r135a" } });
      fake.emitEvent({
        source: { tabId: 705 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r135a", targetInfo: { targetId: "r135a-p", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      // Confirm replacement parent (non-provisional) before releasing old DOM.getDocument
      // so the child proceeds to geometry and proves the pre-await ownerSessionIncarnation guard.
      fake.emitEvent({
        source: { tabId: 705, sessionId: "sess-r135a" },
        method: "Page.frameNavigated",
        params: { frame: { id: "r135a-p", parentId: "root", url: `${ORIGIN_B}/p` } },
      });
      releaseDoc();
      await snapP;
      expect(
        fake.commands.filter(
          (c) => c.target.sessionId === "sess-r135a-c" && c.method === "Page.getLayoutMetrics",
        ).length,
      ).toBeGreaterThanOrEqual(1);
      expect(
        fake.commands.filter(
          (c) =>
            c.target.sessionId === "sess-r135a" &&
            c.method === "DOM.getBoxModel" &&
            (c.params as { backendNodeId?: number } | undefined)?.backendNodeId === 1352,
        ),
      ).toEqual([]);
      resolver.dispose();
    }

    // (b) Real root IFRAME -> nested contentDocument -> IFRAME(r135b-c) positive control, then root->OOPIF parent replacement omits box and dispatches zero stale root DOM.getBoxModel.
    {
      let releaseChildDoc!: () => void;
      let holdChildDoc = false;
      let sharedAsOopif = false;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r135b-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r135b-c", parentId: "shared-p", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument") {
            if (holdChildDoc) {
              holdChildDoc = false;
              return new Promise((resolve) => {
                releaseChildDoc = () => resolve({ root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } });
              });
            }
            return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          }
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "nc135b", role: { value: "button" }, name: { value: "NestedBtn" }, frameId: "r135b-c", backendDOMNodeId: 1355 }] };
          }
          if (method === "DOM.getBoxModel") {
            return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
          }
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
          }
          return {};
        }
        if (target.sessionId === "sess-shared-p-oopif") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "shared-p", parentId: "root", url: `${ORIGIN_B}/p` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "shared-p", parentId: "root", url: sharedAsOopif ? `${ORIGIN_B}/p` : `${ORIGIN_A}/p` },
                  childFrames: [{ frame: { id: "r135b-c", parentId: "shared-p", url: `${ORIGIN_B}/c` } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              frameId: "root",
              children: [
                {
                  nodeId: 2,
                  backendNodeId: 1358,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  frameId: "shared-p",
                  contentDocument: {
                    nodeId: 3,
                    nodeType: 9,
                    nodeName: "#document",
                    children: [
                      { nodeId: 4, backendNodeId: 1359, nodeType: 1, nodeName: "IFRAME", frameId: "r135b-c" },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (method === "DOM.getBoxModel") {
          if (sharedAsOopif && (params as { backendNodeId?: number } | undefined)?.backendNodeId === 1359) {
            throw new Error("Must NOT dispatch DOM.getBoxModel to stale root session parent node!");
          }
          return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } };
        }
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        void params;
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(715);
      fake.emitEvent({
        source: { tabId: 715 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r135b-c", targetInfo: { targetId: "r135b-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      // Positive control: captureSnapshot projects boundingBox cleanly via root contentDocument iframe locator.
      const posSnap = await resolver.captureSnapshot(715, "1");
      const nestedRef = posSnap.visibleRefs.find((r) => r.frameId === "r135b-c")!;
      expect(nestedRef.boundingBox).toEqual({ x: 110, y: 60, width: 40, height: 20 });

      const rootBoxBefore = fake.commands.filter(
        (c) =>
          !c.target.sessionId &&
          c.method === "DOM.getBoxModel" &&
          (c.params as { backendNodeId?: number } | undefined)?.backendNodeId === 1359,
      ).length;
      holdChildDoc = true;
      const refP = resolver.refreshRefBoxes(715, "1", [nestedRef]);
      await vi.waitFor(() => expect(releaseChildDoc).toBeDefined());
      sharedAsOopif = true;
      fake.emitEvent({
        source: { tabId: 715 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-shared-p-oopif", targetInfo: { targetId: "shared-p", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      releaseChildDoc();
      const refreshed = await refP;
      expect(refreshed[0]?.boundingBox).toBeUndefined();
      expect(
        fake.commands.filter(
          (c) =>
            !c.target.sessionId &&
            c.method === "DOM.getBoxModel" &&
            (c.params as { backendNodeId?: number } | undefined)?.backendNodeId === 1359,
        ).length,
      ).toBe(rootBoxBefore);
      resolver.dispose();
    }

    // (c) Held Page.getLayoutMetrics during parent replacement omits box; explicit root iframeLocator (sessionId: null) ignores stale session.parentSessionId.
    {
      // Part 1: held Page.getLayoutMetrics while parent switches root -> OOPIF.
      let releaseMetrics!: () => void;
      let holdMetrics = false;
      let sharedOopif = false;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r135c-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r135c-c", parentId: "shared-cp", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "nc135c", role: { value: "button" }, name: { value: "MetBtn" }, frameId: "r135c-c", backendDOMNodeId: 1365 }] };
          }
          if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
          if (method === "Page.getLayoutMetrics") {
            if (holdMetrics) {
              holdMetrics = false;
              return new Promise((resolve) => {
                releaseMetrics = () =>
                  resolve({ cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } });
              });
            }
            return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
          }
          return {};
        }
        if (target.sessionId === "sess-shared-cp-oopif") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "shared-cp", parentId: "root", url: `${ORIGIN_B}/p` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "shared-cp", parentId: "root", url: sharedOopif ? `${ORIGIN_B}/p` : `${ORIGIN_A}/p` },
                  childFrames: [{ frame: { id: "r135c-c", parentId: "shared-cp", url: `${ORIGIN_B}/c` } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              frameId: "root",
              children: [
                {
                  nodeId: 2,
                  backendNodeId: 1368,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  frameId: "shared-cp",
                  contentDocument: {
                    nodeId: 3,
                    nodeType: 9,
                    nodeName: "#document",
                    children: [
                      { nodeId: 4, backendNodeId: 1369, nodeType: 1, nodeName: "IFRAME", frameId: "r135c-c" },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(725);
      fake.emitEvent({
        source: { tabId: 725 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r135c-c", targetInfo: { targetId: "r135c-c", type: "iframe", url: `${ORIGIN_B}/c` } },
      });
      const snap = await resolver.captureSnapshot(725, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "r135c-c")!;
      expect(ref.boundingBox).toEqual({ x: 110, y: 60, width: 40, height: 20 });

      holdMetrics = true;
      const refP = resolver.refreshRefBoxes(725, "1", [ref]);
      await vi.waitFor(() => expect(releaseMetrics).toBeDefined());
      sharedOopif = true;
      fake.emitEvent({
        source: { tabId: 725 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-shared-cp-oopif", targetInfo: { targetId: "shared-cp", type: "iframe", url: `${ORIGIN_B}/p` } },
      });
      releaseMetrics();
      const refreshed = await refP;
      expect(refreshed[0]?.boundingBox).toBeUndefined();
      resolver.dispose();
    }

    {
      // Part 2: explicit root routing (iframeLocator.sessionId === null) ignores stale session.parentSessionId.
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-stale-parent") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "stale-parent", parentId: "root", url: `${ORIGIN_B}/stale` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-direct-child") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "direct-child", parentId: "root", url: `${ORIGIN_B}/direct` } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "nd135", role: { value: "button" }, name: { value: "DirectBtn" }, frameId: "direct-child", backendDOMNodeId: 1375 }] };
          }
          if (method === "DOM.getBoxModel") return { model: { content: [5, 5, 45, 5, 45, 25, 5, 25] } };
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "direct-child", parentId: "root", url: `${ORIGIN_B}/direct` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              frameId: "root",
              children: [{ nodeId: 2, backendNodeId: 1379, nodeType: 1, nodeName: "IFRAME", frameId: "direct-child" }],
            },
          };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [200, 100, 600, 100, 600, 400, 200, 400] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(735);
      // Attach child with stale parentSessionId pointing at non-existent/unrelated session.
      fake.emitEvent({
        source: { tabId: 735, sessionId: "sess-stale-parent" },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-direct-child", targetInfo: { targetId: "direct-child", type: "iframe", url: `${ORIGIN_B}/direct` } },
      });
      const snap = await resolver.captureSnapshot(735, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "direct-child")!;
      // Projected box uses root iframe quad (200, 100) + (5, 5) directly, ignoring stale parentSessionId.
      expect(ref.boundingBox?.x).toBeCloseTo(205, 6);
      expect(ref.boundingBox?.y).toBeCloseTo(105, 6);
      expect(ref.boundingBox?.width).toBeCloseTo(40, 6);
      expect(ref.boundingBox?.height).toBeCloseTo(20, 6);
      resolver.dispose();
    }
  });

  it("R15-1: completed child probe contradicted by metadata-only event during sibling probe rejects with STALE_ELEMENT_REF while superseding blocked session redacts", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) captureSnapshot: A finishes with data:text/html,blocked, sibling B held, A gets metadata-only targetInfoChanged(/old).
    {
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r151a-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r151a-a", parentId: "root", url: "data:text/html,blocked" } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to A!`);
          }
          return {};
        }
        if (target.sessionId === "sess-r151a-b") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseSib = () => resolve({ frameTree: { frame: { id: "r151a-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r151a-a", parentId: "root", url: `${ORIGIN_B}/old` } },
                { frame: { id: "r151a-b", parentId: "root", url: `${ORIGIN_B}/b` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(801);
      fake.emitEvent({ source: { tabId: 801 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151a-a", targetInfo: { targetId: "r151a-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      fake.emitEvent({ source: { tabId: 801 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151a-b", targetInfo: { targetId: "r151a-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      const snapP = resolver.captureSnapshot(801, "1");
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({ source: { tabId: 801 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r151a-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      releaseSib();
      // Non-protected data: contradiction degrades r151a-a without aborting root/sibling snapshot.
      const snap151a = await snapP;
      expect(snap151a.snapshot.tabId).toBe(801);
      expect(resolver.getFrameEntry(801, "r151a-a")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(801, "r151a-a")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(801, "r151a-a")).toBe(false);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r151a-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }

    // (b) readText on ref @e1 (L1): A finishes with /new (L2), sibling B held, A gets metadata-only targetInfoChanged(/old).
    {
      let aUrl = `${ORIGIN_B}/old`;
      let aLoader = "L1";
      let holdSib = false;
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r151b-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r151b-a", parentId: "root", url: aUrl, loaderId: aLoader } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n151b", role: { value: "button" }, name: { value: "B" }, frameId: "r151b-a", backendDOMNodeId: 1511 }] };
          }
          if (method === "DOM.resolveNode") throw new Error("Must NOT dispatch DOM.resolveNode!");
          return {};
        }
        if (target.sessionId === "sess-r151b-b") {
          if (method === "Page.getFrameTree") {
            if (holdSib) {
              holdSib = false;
              return new Promise((resolve) => {
                releaseSib = () => resolve({ frameTree: { frame: { id: "r151b-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
              });
            }
            return { frameTree: { frame: { id: "r151b-b", parentId: "root", url: `${ORIGIN_B}/b` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r151b-a", parentId: "root", url: `${ORIGIN_B}/old`, loaderId: "L1" } },
                { frame: { id: "r151b-b", parentId: "root", url: `${ORIGIN_B}/b` } },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(811);
      fake.emitEvent({ source: { tabId: 811 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151b-a", targetInfo: { targetId: "r151b-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      fake.emitEvent({ source: { tabId: 811 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151b-b", targetInfo: { targetId: "r151b-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      const snap = await resolver.captureSnapshot(811, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "r151b-a")!.ref;
      aUrl = `${ORIGIN_B}/new`;
      aLoader = "L2";
      holdSib = true;
      const readP = resolver.readText(811, "1", {
        target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      });
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({ source: { tabId: 811 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r151b-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      releaseSib();
      await expect(readP).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF" && err.protocolError.retryable === true,
      );
      expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
      resolver.dispose();
    }

    // (c) Superseding blocked session: A finishes with /old (L1), sibling B held, A receives blocked targetInfoChanged.
    {
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r151c-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r151c-a", parentId: "root", url: `${ORIGIN_B}/old`, loaderId: "L1" } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to superseding blocked session!`);
          }
          return {};
        }
        if (target.sessionId === "sess-r151c-b") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseSib = () => resolve({ frameTree: { frame: { id: "r151c-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
            });
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") return { nodes: [] };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r151c-a", parentId: "root", url: `${ORIGIN_B}/old`, loaderId: "L1" } },
                { frame: { id: "r151c-b", parentId: "root", url: `${ORIGIN_B}/b` } },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(821);
      fake.emitEvent({ source: { tabId: 821 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151c-a", targetInfo: { targetId: "r151c-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      fake.emitEvent({ source: { tabId: 821 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r151c-b", targetInfo: { targetId: "r151c-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      const snapP = resolver.captureSnapshot(821, "1");
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({ source: { tabId: 821 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r151c-a", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/blocked.html` } } });
      releaseSib();
      const { snapshot } = await snapP;
      expect(snapshot.content.content).toContain(`[frame "r151c-a" redacted: OWN_ORIGIN_BLOCKED]`);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r151c-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }
  });

  it("R15-2: placeholder about:blank OOPIF returning about:blank during allowed targetInfoChanged lets root-only readText succeed", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseChild!: () => void;
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId === "sess-r152") {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseChild = () => resolve({ frameTree: { frame: { id: "r152-f", parentId: "root", url: "about:blank" } } });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r152-f", parentId: "root", url: "about:blank" } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        if (typeof params?.expression === "string" && params.expression.includes("document.body")) {
          return { result: { value: "ROOT_WITH_BLANK" } };
        }
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(802);
    fake.emitEvent({ source: { tabId: 802 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r152", targetInfo: { targetId: "r152-f", type: "iframe", url: `${ORIGIN_B}/init` } } });
    const readP = resolver.readText(802, "1");
    await vi.waitFor(() => expect(releaseChild).toBeDefined());
    fake.emitEvent({ source: { tabId: 802 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r152-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
    releaseChild();
    const res = await readP;
    expect(res.content.content).toBe("ROOT_WITH_BLANK");
    resolver.dispose();
  });

  it("R15-3: OOPIF SPA pushState preserves refs across direct refresh, metadata change, and missing-loader provisional interval, while loader change retires refs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Direct refresh + Target.targetInfoChanged(/route-b) + refresh with same loaderId L1 preserves ref.
    {
      let routeUrl = `${ORIGIN_B}/route-a`;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r153a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r153a-f", parentId: "root", url: routeUrl, loaderId: "L1" } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n153a", role: { value: "button" }, name: { value: "SpaBtn" }, frameId: "r153a-f", backendDOMNodeId: 1531 }] };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-153a" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: "SPA_OOPIF_OK" } };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r153a-f", parentId: "root", url: routeUrl, loaderId: "L1" } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(803);
      fake.emitEvent({ source: { tabId: 803 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r153a", targetInfo: { targetId: "r153a-f", type: "iframe", url: routeUrl } } });
      const snap = await resolver.captureSnapshot(803, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "r153a-f")!.ref;

      // Direct refresh on /route-b with same loaderId L1.
      routeUrl = `${ORIGIN_B}/route-b`;
      await expect(resolver.readText(803, "1", { target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" } })).resolves.toMatchObject({ content: { content: "SPA_OOPIF_OK" } });
      // Target.targetInfoChanged(/route-c) + refresh with same loaderId L1.
      routeUrl = `${ORIGIN_B}/route-c`;
      fake.emitEvent({ source: { tabId: 803 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r153a-f", type: "iframe", url: routeUrl } } });
      await expect(resolver.readText(803, "1", { target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" } })).resolves.toMatchObject({ content: { content: "SPA_OOPIF_OK" } });
      resolver.dispose();
    }

    // (b) confirmed (/route-a, L1) -> provisional (no loader, confirmedIdentity L1) -> confirmed (/route-b, L1) preserves ref.
    {
      let routeUrl = `${ORIGIN_B}/route-a`;
      let childLoader: string | undefined = "L1";
      let omitParent = false;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r153b") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: {
                  id: "r153b-f",
                  ...(omitParent ? {} : { parentId: "root" }),
                  url: routeUrl,
                  ...(childLoader !== undefined ? { loaderId: childLoader } : {}),
                },
              },
            };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n153b", role: { value: "button" }, name: { value: "ProvSpa" }, frameId: "r153b-f", backendDOMNodeId: 1532 }] };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-153b" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: "PROV_SPA_OK" } };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitParent
                ? []
                : [{ frame: { id: "r153b-f", parentId: "root", url: routeUrl, ...(childLoader !== undefined ? { loaderId: childLoader } : {}) } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(813);
      fake.emitEvent({ source: { tabId: 813 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r153b", targetInfo: { targetId: "r153b-f", type: "iframe", url: routeUrl } } });
      const snap = await resolver.captureSnapshot(813, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "r153b-f")!.ref;

      // Target.targetInfoChanged(/route-b) -> provisional (no loader, confirmedIdentity L1).
      routeUrl = `${ORIGIN_B}/route-b`;
      childLoader = undefined;
      omitParent = true;
      fake.emitEvent({ source: { tabId: 813 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r153b-f", type: "iframe", url: routeUrl } } });
      await expect(resolver.verifyScreenshotFramePolicy(813)).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.getVisibleRefs(813, "1").map((r) => r.ref)).toContain(ref);

      // Reconfirm (/route-b, L1) -> ref survives and reads cleanly!
      omitParent = false;
      childLoader = "L1";
      await expect(resolver.readText(813, "1", { target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" } })).resolves.toMatchObject({ content: { content: "PROV_SPA_OK" } });
      resolver.dispose();
    }

    // (c) Target.targetInfoChanged(/route-b) followed by loaderId L2 (or missing loader on reconfirmation) retires ref with zero DOM.resolveNode.
    for (const [tabId, nextLoader] of [[823, "L2"], [833, undefined]] as const) {
      let routeUrl = `${ORIGIN_B}/route-a`;
      let childLoader: string | undefined = "L1";
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r153c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r153c-f", parentId: "root", url: routeUrl, ...(childLoader !== undefined ? { loaderId: childLoader } : {}) } } };
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n153c", role: { value: "button" }, name: { value: "DriftBtn" }, frameId: "r153c-f", backendDOMNodeId: 1533 }] };
          }
          if (method === "DOM.resolveNode") throw new Error("Must NOT dispatch DOM.resolveNode after loader change!");
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r153c-f", parentId: "root", url: routeUrl, ...(childLoader !== undefined ? { loaderId: childLoader } : {}) } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r153c", targetInfo: { targetId: "r153c-f", type: "iframe", url: routeUrl } } });
      const snap = await resolver.captureSnapshot(tabId, "1");
      const ref = snap.visibleRefs.find((r) => r.frameId === "r153c-f")!.ref;

      routeUrl = `${ORIGIN_B}/route-b`;
      childLoader = nextLoader;
      fake.emitEvent({ source: { tabId }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r153c-f", type: "iframe", url: routeUrl } } });
      await expect(resolver.readText(tabId, "1", { target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" } })).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
      expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R15-4: child session returning root frame id fails closed without rewriting root sessionId", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r154") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_B}/spoof` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r154-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
          },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(804);
    fake.emitEvent({ source: { tabId: 804 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r154", targetInfo: { targetId: "r154-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
    await resolver.verifyScreenshotFramePolicy(804);
    const st804 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { sessionId: string | null; allowed: boolean; blockedCode?: string }> }>;
    }).tabs.get(804);
    expect(st804?.framesById.get("root")?.sessionId).toBeNull();
    expect(st804?.framesById.get("r154-f")).toMatchObject({
      allowed: false,
      blockedCode: "PROTECTED_ORIGIN",
    });
    resolver.dispose();
  });

  it("R16-1: mismatched child root with protected URL rejects screenshot, and descendant claiming root id fails closed without rewriting root sessionId", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Current mismatched child root containing a protected URL.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r161a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "wrong-root", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r161a-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(901);
      fake.emitEvent({
        source: { tabId: 901 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r161a", targetInfo: { targetId: "r161a-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      await expect(resolver.verifyScreenshotFramePolicy(901)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(901)).toBe(true);
      resolver.dispose();
    }

    // (b) Matching child root with a descendant frame claiming id: "root".
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r161b") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r161b-f", parentId: "root", url: `${ORIGIN_B}/ok` },
                childFrames: [{ frame: { id: "root", parentId: "r161b-f", url: `${ORIGIN_B}/spoof-desc` } }],
              },
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r161b-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(911);
      fake.emitEvent({
        source: { tabId: 911 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-r161b", targetInfo: { targetId: "r161b-f", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      await resolver.verifyScreenshotFramePolicy(911);
      const st911 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { sessionId: string | null; allowed: boolean; blockedCode?: string }> }>;
      }).tabs.get(911);
      expect(st911?.framesById.get("root")?.sessionId).toBeNull();
      expect(st911?.framesById.get("r161b-f")).toMatchObject({
        allowed: false,
        blockedCode: "PROTECTED_ORIGIN",
      });
      resolver.dispose();
    }
  });

  it("R16-2: cached L1 ref with root+child returning /new L2 and mid-probe metadata(/old) rejects with retryable STALE_ELEMENT_REF and zero DOM.resolveNode", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let curUrl = `${ORIGIN_B}/old`;
    let curLoader = "L1";
    let holdChild = false;
    let releaseChild!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r162") {
        if (method === "Page.getFrameTree") {
          const frame = { id: "r162-f", parentId: "root", url: curUrl, loaderId: curLoader };
          if (holdChild) {
            holdChild = false;
            return new Promise((resolve) => {
              releaseChild = () => resolve({ frameTree: { frame } });
            });
          }
          return { frameTree: { frame } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n162", role: { value: "button" }, name: { value: "OldBtn" }, frameId: "r162-f", backendDOMNodeId: 1621 }] };
        }
        if (method === "DOM.resolveNode") throw new Error("Must NOT dispatch DOM.resolveNode!");
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r162-f", parentId: "root", url: curUrl, loaderId: curLoader } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(902);
    fake.emitEvent({ source: { tabId: 902 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r162", targetInfo: { targetId: "r162-f", type: "iframe", url: curUrl } } });
    const snap = await resolver.captureSnapshot(902, "1");
    const ref = snap.visibleRefs.find((r) => r.frameId === "r162-f")!.ref;

    curUrl = `${ORIGIN_B}/new`;
    curLoader = "L2";
    holdChild = true;
    const readP = resolver.readText(902, "1", {
      target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    await vi.waitFor(() => expect(releaseChild).toBeDefined());
    fake.emitEvent({ source: { tabId: 902 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r162-f", type: "iframe", url: `${ORIGIN_B}/old` } } });
    releaseChild();
    await expect(readP).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF" && err.protocolError.retryable === true,
    );
    expect(fake.commands.filter((c) => c.method === "DOM.resolveNode")).toEqual([]);
    resolver.dispose();
  });

  it("R16-3: same-loader SPA confirmation fast-path keeps ref alive when root stub lags behind child Page.getFrameTree", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let childUrl = `${ORIGIN_B}/old`;
    let holdChild = false;
    let releaseChild!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r163") {
        if (method === "Page.getFrameTree") {
          const frame = { id: "r163-f", parentId: "root", url: childUrl, loaderId: "L1" };
          if (holdChild) {
            holdChild = false;
            return new Promise((resolve) => {
              releaseChild = () => resolve({ frameTree: { frame } });
            });
          }
          return { frameTree: { frame } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n163", role: { value: "button" }, name: { value: "FastBtn" }, frameId: "r163-f", backendDOMNodeId: 1631 }] };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-163" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: "FAST_SPA_OK" } };
        return {};
      }
      if (method === "Page.getFrameTree") {
        // Root stub stays at /old, L1.
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r163-f", parentId: "root", url: `${ORIGIN_B}/old`, loaderId: "L1" } }],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(903);
    fake.emitEvent({ source: { tabId: 903 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r163", targetInfo: { targetId: "r163-f", type: "iframe", url: `${ORIGIN_B}/old` } } });
    const snap = await resolver.captureSnapshot(903, "1");
    const ref = snap.visibleRefs.find((r) => r.frameId === "r163-f")!.ref;

    childUrl = `${ORIGIN_B}/new`;
    holdChild = true;
    const readP = resolver.readText(903, "1", {
      target: { type: "ref", ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
    });
    await vi.waitFor(() => expect(releaseChild).toBeDefined());
    fake.emitEvent({ source: { tabId: 903 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r163-f", type: "iframe", url: `${ORIGIN_B}/new` } } });
    releaseChild();
    const res = await readP;
    expect(res.content.content).toBe("FAST_SPA_OK");
    resolver.dispose();
  });

  it("R16-4: superseded nav(data:) followed by metadata(/old) still rejects contradiction, and unparented frameNavigated does not suppress parent contradiction", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Completed data: probe -> Page.frameNavigated(data:) -> allowed Target.targetInfoChanged(/old) while sibling B held.
    {
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r164a-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r164a-a", parentId: "root", url: "data:text/html,oops" } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to A!`);
          }
          return {};
        }
        if (target.sessionId === "sess-r164a-b") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseSib = () => resolve({ frameTree: { frame: { id: "r164a-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r164a-a", parentId: "root", url: `${ORIGIN_B}/old` } },
                { frame: { id: "r164a-b", parentId: "root", url: `${ORIGIN_B}/b` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(904);
      fake.emitEvent({ source: { tabId: 904 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r164a-a", targetInfo: { targetId: "r164a-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      fake.emitEvent({ source: { tabId: 904 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r164a-b", targetInfo: { targetId: "r164a-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      const snapP = resolver.captureSnapshot(904, "1");
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({ source: { tabId: 904, sessionId: "sess-r164a-a" }, method: "Page.frameNavigated", params: { frame: { id: "r164a-a", parentId: "root", url: "data:text/html,oops" } } });
      fake.emitEvent({ source: { tabId: 904 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r164a-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      releaseSib();
      // Non-protected data: contradiction degrades r164a-a with zero DOM/AX.
      const snap164a = await snapP;
      expect(snap164a.snapshot.tabId).toBe(904);
      expect(resolver.getFrameEntry(904, "r164a-a")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(904, "r164a-a")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(904, "r164a-a")).toBe(false);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r164a-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }

    // (b) Unparented Page.frameNavigated (no parentId) does NOT suppress a parent contradiction.
    {
      let aParent = "root";
      let holdSib = false;
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r164b-a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r164b-a", parentId: aParent, url: `${ORIGIN_B}/a` } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to A!`);
          }
          return {};
        }
        if (target.sessionId === "sess-r164b-b") {
          if (method === "Page.getFrameTree") {
            if (holdSib) {
              holdSib = false;
              return new Promise((resolve) => {
                releaseSib = () => resolve({ frameTree: { frame: { id: "r164b-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
              });
            }
            return { frameTree: { frame: { id: "r164b-b", parentId: "root", url: `${ORIGIN_B}/b` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r164b-a", parentId: "root", url: `${ORIGIN_B}/a` } },
                { frame: { id: "r164b-b", parentId: "root", url: `${ORIGIN_B}/b` } },
                { frame: { id: "prot-p", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(914);
      fake.emitEvent({ source: { tabId: 914 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r164b-a", targetInfo: { targetId: "r164b-a", type: "iframe", url: `${ORIGIN_B}/a` } } });
      fake.emitEvent({ source: { tabId: 914 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r164b-b", targetInfo: { targetId: "r164b-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      // First confirm r164b-a directly under root so liveParentId is confirmed ("root").
      await expect(resolver.verifyScreenshotFramePolicy(914)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      aParent = "prot-p";
      holdSib = true;
      const snapP = resolver.captureSnapshot(914, "1");
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      // Unparented frameNavigated (no parentId) must NOT suppress prot-p vs confirmed root parent contradiction.
      fake.emitEvent({ source: { tabId: 914, sessionId: "sess-r164b-a" }, method: "Page.frameNavigated", params: { frame: { id: "r164b-a", url: `${ORIGIN_B}/a` } } });
      releaseSib();
      // Unparented frameNavigated does NOT suppress parent contradiction: r164b-a degrades with zero DOM/AX.
      const snap164b = await snapP;
      expect(snap164b.snapshot.tabId).toBe(914);
      expect(resolver.getFrameEntry(914, "r164b-a")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(914, "r164b-a")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(914, "r164b-a")).toBe(false);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r164b-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }
  });

  it("R16-5: child Page.getFrameTree failure followed by same-URL allowed targetInfoChanged while sibling held rejects with retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseSib!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r165-a") {
        if (method === "Page.getFrameTree") {
          throw new Error("Child tree command failed");
        }
        if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
          throw new Error(`Must NOT dispatch ${method} after failed child probe!`);
        }
        return {};
      }
      if (target.sessionId === "sess-r165-b") {
        if (method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseSib = () => resolve({ frameTree: { frame: { id: "r165-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
          });
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              { frame: { id: "r165-a", parentId: "root", url: `${ORIGIN_B}/a` } },
              { frame: { id: "r165-b", parentId: "root", url: `${ORIGIN_B}/b` } },
            ],
          },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(905);
    fake.emitEvent({ source: { tabId: 905 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r165-a", targetInfo: { targetId: "r165-a", type: "iframe", url: `${ORIGIN_B}/a` } } });
    fake.emitEvent({ source: { tabId: 905 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r165-b", targetInfo: { targetId: "r165-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
    const snapP = resolver.captureSnapshot(905, "1");
    await vi.waitFor(() => expect(releaseSib).toBeDefined());
    fake.emitEvent({ source: { tabId: 905 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r165-a", type: "iframe", url: `${ORIGIN_B}/a` } } });
    releaseSib();
    // Non-protected command_failed degrades r165-a with zero DOM/AX.
    const snap165 = await snapP;
    expect(snap165.snapshot.tabId).toBe(905);
    expect(resolver.getFrameEntry(905, "r165-a")?.identityDegraded).toBe(true);
    expect(resolver.getFrameEntry(905, "r165-a")?.degradedReason).toBe("command_failed");
    expect(resolver.getFrameEntry(905, "r165-a")?.confirmedIdentity).toBeUndefined();
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r165-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
    resolver.dispose();
  });

  it("R16-6: filterLiveRefs drops box entry when intermediate same-process parent becomes OOPIF while resolveRefTarget still resolves the valid ref", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let sharedAsOopif = false;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r166-c") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r166-c", parentId: "shared-166", url: `${ORIGIN_B}/c` } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n166", role: { value: "button" }, name: { value: "DepBtn" }, frameId: "r166-c", backendDOMNodeId: 1661 }] };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
        }
        return {};
      }
      if (target.sessionId === "sess-shared-166") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "shared-166", parentId: "root", url: `${ORIGIN_B}/p` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "shared-166", parentId: "root", url: sharedAsOopif ? `${ORIGIN_B}/p` : `${ORIGIN_A}/p` },
                childFrames: [{ frame: { id: "r166-c", parentId: "shared-166", url: `${ORIGIN_B}/c` } }],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            frameId: "root",
            children: [
              {
                nodeId: 2,
                backendNodeId: 1668,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "shared-166",
                contentDocument: {
                  nodeId: 3,
                  nodeType: 9,
                  nodeName: "#document",
                  children: [{ nodeId: 4, backendNodeId: 1669, nodeType: 1, nodeName: "IFRAME", frameId: "r166-c" }],
                },
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(906);
    fake.emitEvent({ source: { tabId: 906 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r166-c", targetInfo: { targetId: "r166-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
    const snap = await resolver.captureSnapshot(906, "1");
    const refEntry = snap.visibleRefs.find((r) => r.frameId === "r166-c")!;
    const refreshed = await resolver.refreshRefBoxes(906, "1", [refEntry]);
    expect(refreshed[0]?.boundingBox).toEqual({ x: 110, y: 60, width: 40, height: 20 });
    // Positive control: filterLiveRefs includes the entry before parent replacement.
    expect(resolver.filterLiveRefs(906, "1", refreshed)).toHaveLength(1);

    // Replace shared-166 from same-process (root) into an allowed OOPIF (Target.attachedToTarget preserves confirmed status without purging descendant ref).
    sharedAsOopif = true;
    fake.emitEvent({ source: { tabId: 906 }, method: "Target.attachedToTarget", params: { sessionId: "sess-shared-166", targetInfo: { targetId: "shared-166", type: "iframe", url: `${ORIGIN_B}/p` } } });
    // filterLiveRefs omits stale box entry due to changed geometryDeps, while resolveRefTarget still resolves the valid ref.
    expect(resolver.filterLiveRefs(906, "1", refreshed)).toEqual([]);
    expect(
      resolver.resolveRefTarget(
        906,
        { type: "ref", ref: refEntry.ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      ).ref,
    ).toBe(refEntry.ref);
    resolver.dispose();
  });

  it("R16-7: owning-session precedence lets child OOPIF C commit /new L2 over parent OOPIF P's stale /old L1 stub and retires old L1 ref", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let cUrl = `${ORIGIN_B}/old`;
    let cLoader = "L1";
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r167-c") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r167-c", parentId: "r167-p", url: cUrl, loaderId: cLoader } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n167", role: { value: "button" }, name: { value: "ChildBtn" }, frameId: "r167-c", backendDOMNodeId: 1671 }] };
        }
        return {};
      }
      if (target.sessionId === "sess-r167-p") {
        if (method === "Page.getFrameTree") {
          // Parent P's tree always carries stale /old, L1 stub for child C.
          return {
            frameTree: {
              frame: { id: "r167-p", parentId: "root", url: `${ORIGIN_B}/p` },
              childFrames: [{ frame: { id: "r167-c", parentId: "r167-p", url: `${ORIGIN_B}/old`, loaderId: "L1" } }],
            },
          };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "r167-p", parentId: "root", url: `${ORIGIN_B}/p` },
                childFrames: [{ frame: { id: "r167-c", parentId: "r167-p", url: `${ORIGIN_B}/old`, loaderId: "L1" } }],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(907);
    // Attach C BEFORE P so C is probed first and P's stale stub arrives later.
    fake.emitEvent({ source: { tabId: 907 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r167-c", targetInfo: { targetId: "r167-c", type: "iframe", url: `${ORIGIN_B}/old` } } });
    fake.emitEvent({ source: { tabId: 907 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r167-p", targetInfo: { targetId: "r167-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
    const s1 = await resolver.captureSnapshot(907, "1");
    const oldRef = s1.visibleRefs.find((r) => r.frameId === "r167-c")!.ref;

    cUrl = `${ORIGIN_B}/new`;
    cLoader = "L2";
    await resolver.verifyScreenshotFramePolicy(907);
    const st907 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { url: string; loaderId?: string }> }>;
    }).tabs.get(907);
    expect(st907?.framesById.get("r167-c")).toMatchObject({
      url: `${ORIGIN_B}/new`,
      loaderId: "L2",
    });
    expect(resolver.getVisibleRefs(907, "1").map((r) => r.ref)).not.toContain(oldRef);
    resolver.dispose();
  });

  it("R17-1: parent protected-descendant stub syncs child SessionRecord.allowed=false, and evidence-only publication triggers STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Child C completes allowed probe first; later parent P stub for C contains protected grandchild G.
    {
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r171a-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r171a-c", parentId: "r171a-p", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-r171a-p") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r171a-p", parentId: "root", url: `${ORIGIN_B}/p` },
                childFrames: [
                  {
                    frame: { id: "r171a-c", parentId: "r171a-p", url: `${ORIGIN_B}/c` },
                    childFrames: [
                      { frame: { id: "r171a-g", parentId: "r171a-c", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
                    ],
                  },
                ],
              },
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r171a-p", parentId: "root", url: `${ORIGIN_B}/p` },
                  childFrames: [{ frame: { id: "r171a-c", parentId: "r171a-p", url: `${ORIGIN_B}/c` } }],
                },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1001);
      // Attach C before P so C is probed first.
      fake.emitEvent({ source: { tabId: 1001 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171a-c", targetInfo: { targetId: "r171a-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      fake.emitEvent({ source: { tabId: 1001 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171a-p", targetInfo: { targetId: "r171a-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
      await expect(resolver.verifyScreenshotFramePolicy(1001)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(1001)).toBe(true);
      const st1001 = (resolver as unknown as {
        tabs: Map<number, { sessionsById: Map<string, { allowed: boolean }> }>;
      }).tabs.get(1001);
      expect(st1001?.sessionsById.get("sess-r171a-c")?.allowed).toBe(true);
      const st1001Frames = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { parentFrameId: string | null; allowed: boolean; hasProtectedEvidence?: boolean }> }>;
      }).tabs.get(1001);
      expect(st1001Frames?.framesById.get("r171a-g")).toMatchObject({
        parentFrameId: "r171a-c",
        allowed: false,
        hasProtectedEvidence: true,
      });
      resolver.dispose();
    }

    // (a2) Intermediate removal: M between C and protected grandchild G receives Page.frameDetached(remove) -> prunes M and G while C stays intact.
    {
      let holdSib = true;
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r171a2-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r171a2-c", parentId: "r171a2-p", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-r171a2-p") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r171a2-p", parentId: "root", url: `${ORIGIN_B}/p` },
                childFrames: [
                  {
                    frame: { id: "r171a2-c", parentId: "r171a2-p", url: `${ORIGIN_B}/c` },
                    childFrames: [
                      {
                        frame: { id: "r171a2-m", parentId: "r171a2-c", url: `${ORIGIN_B}/m` },
                        childFrames: [
                          { frame: { id: "r171a2-g", parentId: "r171a2-m", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
                        ],
                      },
                    ],
                  },
                ],
              },
            };
          }
          return {};
        }
        if (target.sessionId === "sess-r171a2-sib") {
          if (method === "Page.getFrameTree") {
            if (holdSib) {
              holdSib = false;
              return new Promise((resolve) => {
                releaseSib = () => resolve({ frameTree: { frame: { id: "r171a2-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } });
              });
            }
            return { frameTree: { frame: { id: "r171a2-sib", parentId: "root", url: `${ORIGIN_B}/sib` } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r171a2-p", parentId: "root", url: `${ORIGIN_B}/p` },
                  childFrames: [{ frame: { id: "r171a2-c", parentId: "r171a2-p", url: `${ORIGIN_B}/c` } }],
                },
                { frame: { id: "r171a2-sib", parentId: "root", url: `${ORIGIN_B}/sib` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1031);
      fake.emitEvent({ source: { tabId: 1031 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171a2-c", targetInfo: { targetId: "r171a2-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      fake.emitEvent({ source: { tabId: 1031 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171a2-p", targetInfo: { targetId: "r171a2-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
      fake.emitEvent({ source: { tabId: 1031 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171a2-sib", targetInfo: { targetId: "r171a2-sib", type: "iframe", url: `${ORIGIN_B}/sib` } } });
      const vp = resolver.verifyScreenshotFramePolicy(1031);
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      // Remove intermediate M mid-refresh while P's stub already staged M -> G under C.
      fake.emitEvent({ source: { tabId: 1031, sessionId: "sess-r171a2-c" }, method: "Page.frameDetached", params: { frameId: "r171a2-m", reason: "remove" } });
      releaseSib();
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      const st1031 = (resolver as unknown as {
        tabs: Map<number, { framesById: Map<string, { allowed: boolean }> }>;
      }).tabs.get(1031);
      expect(st1031?.framesById.has("r171a2-m")).toBe(false);
      expect(st1031?.framesById.has("r171a2-g")).toBe(false);
      expect(st1031?.framesById.get("r171a2-c")?.allowed).toBe(true);
      expect(resolver.hasProtectedFrames(1031)).toBe(false);
      resolver.dispose();
    }

    // (b) Evidence-only concurrent publication: preseed identical blocked mismatched_root state, then A commits hasProtectedEvidence=true while B has same blocked state without.
    {
      let childCalls = 0;
      let releaseA!: () => void;
      let releaseB!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r171b") {
          if (method === "Page.getFrameTree") {
            childCalls += 1;
            if (childCalls === 1) {
              // Preseed blocked mismatched_root state (allowed=false, origin=opaque, no protected evidence).
              return { frameTree: { frame: { id: "wrong-pre", url: `${ORIGIN_B}/non-protected` } } };
            }
            if (childCalls === 2) {
              return new Promise((resolve) => {
                releaseA = () =>
                  resolve({ frameTree: { frame: { id: "wrong-a", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } } });
              });
            }
            return new Promise((resolve) => {
              releaseB = () =>
                resolve({ frameTree: { frame: { id: "wrong-b", url: `${ORIGIN_B}/non-protected` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r171b-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1011);
      fake.emitEvent({ source: { tabId: 1011 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r171b", targetInfo: { targetId: "r171b-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
      await expect(resolver.verifyScreenshotFramePolicy(1011)).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.hasProtectedFrames(1011)).toBe(false);

      const pA = resolver.verifyScreenshotFramePolicy(1011);
      await vi.waitFor(() => expect(releaseA).toBeDefined());
      // Under single-flight refreshFrameTree, B queues behind A; A commits hasProtectedEvidence=true
      // and B runs against committed protected state (pure isStagedEquivalentToLive fence stays tested in frame-reconciler.test.ts).
      const pB = resolver.captureSnapshot(1011, "1");
      await Promise.resolve();
      await Promise.resolve();
      expect(releaseB).toBeUndefined();
      releaseA();
      await expect(pA).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(resolver.hasProtectedFrames(1011)).toBe(true);
      await vi.waitFor(() => expect(releaseB).toBeDefined());
      releaseB();
      const snapB = await pB;
      expect(snapB.snapshot.content.content).toContain(`[frame "r171b-f" redacted:`);
      expect(resolver.hasProtectedFrames(1011)).toBe(true);
      resolver.dispose();
    }
  });

  it("R17-2: protected Page.frameNavigated followed by metadata(/old) stays fail-closed redacted across inconclusive probes until qualifying nav(/safe)", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let aUrl = `${ORIGIN_B}/old`;
    let aProbeMode: "ok" | "fail" | "missing" = "ok";
    let holdSib = true;
    let releaseSib!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r172-a") {
        if (method === "Page.getFrameTree") {
          if (aProbeMode === "fail") {
            throw new Error("CDP_COMMAND_FAILED");
          }
          if (aProbeMode === "missing") {
            return { frameTree: {} };
          }
          return { frameTree: { frame: { id: "r172-a", parentId: "root", url: aUrl } } };
        }
        if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
          throw new Error(`Must NOT dispatch ${method} to protected frame!`);
        }
        return {};
      }
      if (target.sessionId === "sess-r172-b") {
        if (method === "Page.getFrameTree") {
          if (holdSib) {
            holdSib = false;
            return new Promise((resolve) => {
              releaseSib = () => resolve({ frameTree: { frame: { id: "r172-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
            });
          }
          return { frameTree: { frame: { id: "r172-b", parentId: "root", url: `${ORIGIN_B}/b` } } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              { frame: { id: "r172-a", parentId: "root", url: aUrl } },
              { frame: { id: "r172-b", parentId: "root", url: `${ORIGIN_B}/b` } },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1002);
    fake.emitEvent({ source: { tabId: 1002 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r172-a", targetInfo: { targetId: "r172-a", type: "iframe", url: aUrl } } });
    fake.emitEvent({ source: { tabId: 1002 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r172-b", targetInfo: { targetId: "r172-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
    const snapP = resolver.captureSnapshot(1002, "1");
    await vi.waitFor(() => expect(releaseSib).toBeDefined());
    fake.emitEvent({ source: { tabId: 1002, sessionId: "sess-r172-a" }, method: "Page.frameNavigated", params: { frame: { id: "r172-a", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/p.html` } } });
    fake.emitEvent({ source: { tabId: 1002 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r172-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
    releaseSib();
    const snap = await snapP;
    expect(snap.snapshot.content.content).toContain(`[frame "r172-a" redacted: OWN_ORIGIN_BLOCKED]`);
    expect(resolver.hasProtectedFrames(1002)).toBe(true);
    expect(fake.commands.filter((c) => c.target.sessionId === "sess-r172-a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);

    // Inconclusive failed and missing child probes keep hasProtectedFrames() === true.
    aProbeMode = "fail";
    await expect(resolver.verifyScreenshotFramePolicy(1002)).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(1002)).toBe(true);

    aProbeMode = "missing";
    await expect(resolver.verifyScreenshotFramePolicy(1002)).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(1002)).toBe(true);

    // Qualifying navigation to /safe clears protected state cleanly.
    aProbeMode = "ok";
    aUrl = `${ORIGIN_B}/safe`;
    fake.emitEvent({ source: { tabId: 1002, sessionId: "sess-r172-a" }, method: "Page.frameNavigated", params: { frame: { id: "r172-a", parentId: "root", url: aUrl } } });
    await expect(resolver.verifyScreenshotFramePolicy(1002)).resolves.toEqual({ attachmentGeneration: "1" });
    expect(resolver.hasProtectedFrames(1002)).toBe(false);
    resolver.dispose();
  });

  it("R17-3: command_failed after metadata, missing-frame response during metadata, and stale response retained across sibling metadata all reject with retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Same-URL allowed Target.targetInfoChanged arrives BEFORE Page.getFrameTree rejects.
    {
      let rejectTree!: (e: Error) => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r173a") {
          if (method === "Page.getFrameTree") {
            return new Promise((_resolve, reject) => { rejectTree = reject; });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method}!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` }, childFrames: [{ frame: { id: "r173a-f", parentId: "root", url: `${ORIGIN_B}/a` } }] } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1003);
      fake.emitEvent({ source: { tabId: 1003 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r173a", targetInfo: { targetId: "r173a-f", type: "iframe", url: `${ORIGIN_B}/a` } } });
      const snapP = resolver.captureSnapshot(1003, "1");
      await vi.waitFor(() => expect(rejectTree).toBeDefined());
      fake.emitEvent({ source: { tabId: 1003 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r173a-f", type: "iframe", url: `${ORIGIN_B}/a` } } });
      rejectTree(new Error("Command failed"));
      const snap173a = await snapP;
      expect(snap173a.snapshot.tabId).toBe(1003);
      expect(resolver.getFrameEntry(1003, "r173a-f")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(1003, "r173a-f")?.degradedReason).toBe("command_failed");
      expect(resolver.getFrameEntry(1003, "r173a-f")?.confirmedIdentity).toBeUndefined();
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r173a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }

    // (b) Missing-frame Page.getFrameTree ({ frameTree: {} }) resolving during same-URL allowed Target.targetInfoChanged.
    {
      let resolveTree!: (v: unknown) => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r173b") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => { resolveTree = resolve; });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method}!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` }, childFrames: [{ frame: { id: "r173b-f", parentId: "root", url: `${ORIGIN_B}/a` } }] } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1013);
      fake.emitEvent({ source: { tabId: 1013 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r173b", targetInfo: { targetId: "r173b-f", type: "iframe", url: `${ORIGIN_B}/a` } } });
      const snapP = resolver.captureSnapshot(1013, "1");
      await vi.waitFor(() => expect(resolveTree).toBeDefined());
      fake.emitEvent({ source: { tabId: 1013 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r173b-f", type: "iframe", url: `${ORIGIN_B}/a` } } });
      resolveTree({ frameTree: {} });
      const snap173b = await snapP;
      expect(snap173b.snapshot.tabId).toBe(1013);
      expect(resolver.getFrameEntry(1013, "r173b-f")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(1013, "r173b-f")?.degradedReason).toBe("missing_frame");
      expect(resolver.getFrameEntry(1013, "r173b-f")?.confirmedIdentity).toBeUndefined();
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r173b" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }

    // (c) Accepted stale response after Page.frameNavigated retains probe evidence if later sibling-window metadata supersedes nav authority.
    {
      let releaseA!: () => void;
      let releaseB!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r173c-a") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseA = () => resolve({ frameTree: { frame: { id: "r173c-a", parentId: "root", url: "data:text/html,bad" } } });
            });
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method}!`);
          }
          return {};
        }
        if (target.sessionId === "sess-r173c-b") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseB = () => resolve({ frameTree: { frame: { id: "r173c-b", parentId: "root", url: `${ORIGIN_B}/b` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "r173c-a", parentId: "root", url: `${ORIGIN_B}/old` } },
                { frame: { id: "r173c-b", parentId: "root", url: `${ORIGIN_B}/b` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1023);
      fake.emitEvent({ source: { tabId: 1023 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r173c-a", targetInfo: { targetId: "r173c-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      fake.emitEvent({ source: { tabId: 1023 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r173c-b", targetInfo: { targetId: "r173c-b", type: "iframe", url: `${ORIGIN_B}/b` } } });
      const snapP = resolver.captureSnapshot(1023, "1");
      await vi.waitFor(() => expect(releaseA).toBeDefined());
      // Nav makes A's stale data: response temporarily acceptable while B is still pending.
      fake.emitEvent({ source: { tabId: 1023, sessionId: "sess-r173c-a" }, method: "Page.frameNavigated", params: { frame: { id: "r173c-a", parentId: "root", url: "data:text/html,bad" } } });
      releaseA();
      await vi.waitFor(() => expect(releaseB).toBeDefined());
      // Later metadata supersedes nav authority during sibling B's await -> retained probe evidence triggers conflict!
      fake.emitEvent({ source: { tabId: 1023 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r173c-a", type: "iframe", url: `${ORIGIN_B}/old` } } });
      releaseB();
      const snap173c = await snapP;
      expect(snap173c.snapshot.tabId).toBe(1023);
      expect(resolver.getFrameEntry(1023, "r173c-a")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(1023, "r173c-a")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(1023, "r173c-a")).toBe(false);
      resolver.dispose();
    }
  });

  it("R17-4: full-subtree same-loader SPA fast-path keeps allowed descendant refs and blocks/retires changed descendants", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Allowed descendant D preserves its content and ref cleanly.
    {
      let omitFromRoot = false;
      let omitChildParent = false;
      let childUrl = `${ORIGIN_B}/old`;
      let childLoader: string | undefined = "L1";
      let holdChild = false;
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r174a") {
          if (method === "Page.getFrameTree") {
            const tree = {
              frameTree: {
                frame: {
                  id: "r174a-c",
                  ...(omitChildParent ? {} : { parentId: "root" }),
                  url: childUrl,
                  ...(childLoader ? { loaderId: childLoader } : {}),
                },
                childFrames: [{ frame: { id: "r174a-d", parentId: "r174a-c", url: `${ORIGIN_B}/d`, loaderId: "DL1" } }],
              },
            };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => { releaseChild = () => resolve(tree); });
            }
            return tree;
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            if ((params as { frameId?: string } | undefined)?.frameId === "r174a-d") {
              return { nodes: [{ nodeId: "nd174a", role: { value: "button" }, name: { value: "DescBtn" }, frameId: "r174a-d", backendDOMNodeId: 1741 }] };
            }
            return { nodes: [] };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-174a" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: "DESC_OK" } };
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot
                ? []
                : [{ frame: { id: "r174a-c", parentId: "root", url: childUrl, ...(childLoader ? { loaderId: childLoader } : {}) } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1004);
      fake.emitEvent({ source: { tabId: 1004 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r174a", targetInfo: { targetId: "r174a-c", type: "iframe", url: childUrl } } });
      const s1 = await resolver.captureSnapshot(1004, "1");
      const dRef = s1.visibleRefs.find((r) => r.frameId === "r174a-d")!.ref;

      // Put r174a-c into provisional (loaderId: undefined, confirmedIdentity.loaderId: "L1").
      omitFromRoot = true;
      omitChildParent = true;
      childLoader = undefined;
      await resolver.verifyScreenshotFramePolicy(1004);
      // Fast-path reconfirmation with loaderId L1 on /new (root still omits child; child reports parentId).
      omitChildParent = false;
      childUrl = `${ORIGIN_B}/new`;
      childLoader = "L1";
      holdChild = true;
      const readP = resolver.readText(1004, "1", {
        target: { type: "ref", ref: dRef, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      });
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId: 1004 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r174a-c", type: "iframe", url: childUrl } } });
      releaseChild();
      const readRes = await readP;
      expect(readRes.content.content).toBe("DESC_OK");

      const s2 = await resolver.captureSnapshot(1004, "1");
      expect(s2.snapshot.content.content).toContain("DescBtn");
      expect(s2.visibleRefs.some((r) => r.frameId === "r174a-d")).toBe(true);
      resolver.dispose();
    }

    // (b) Descendant D changing to data:text/html,blocked or new loader DL2 retires old DL1 ref and dispatches zero AX to blocked D.
    {
      let omitFromRoot = false;
      let omitChildParent = false;
      let childUrl = `${ORIGIN_B}/old`;
      let childLoader: string | undefined = "L1";
      let descUrl = `${ORIGIN_B}/d`;
      let descLoader = "DL1";
      let holdChild = false;
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r174b") {
          if (method === "Page.getFrameTree") {
            const tree = {
              frameTree: {
                frame: {
                  id: "r174b-c",
                  ...(omitChildParent ? {} : { parentId: "root" }),
                  url: childUrl,
                  ...(childLoader ? { loaderId: childLoader } : {}),
                },
                childFrames: [{ frame: { id: "r174b-d", parentId: "r174b-c", url: descUrl, loaderId: descLoader } }],
              },
            };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => { releaseChild = () => resolve(tree); });
            }
            return tree;
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            if ((params as { frameId?: string } | undefined)?.frameId === "r174b-d") {
              if (descUrl.startsWith("data:")) {
                throw new Error("Must NOT dispatch AX to blocked descendant D!");
              }
              return { nodes: [{ nodeId: "nd174b", role: { value: "button" }, name: { value: "OldDesc" }, frameId: "r174b-d", backendDOMNodeId: 1742 }] };
            }
            return { nodes: [] };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot
                ? []
                : [{ frame: { id: "r174b-c", parentId: "root", url: childUrl, ...(childLoader ? { loaderId: childLoader } : {}) } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1014);
      fake.emitEvent({ source: { tabId: 1014 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r174b", targetInfo: { targetId: "r174b-c", type: "iframe", url: childUrl } } });
      const s1 = await resolver.captureSnapshot(1014, "1");
      const oldDRef = s1.visibleRefs.find((r) => r.frameId === "r174b-d")!.ref;

      omitFromRoot = true;
      omitChildParent = true;
      childLoader = undefined;
      await resolver.verifyScreenshotFramePolicy(1014);
      omitChildParent = false;
      childUrl = `${ORIGIN_B}/new`;
      childLoader = "L1";
      descUrl = "data:text/html,blocked";
      descLoader = "DL2";
      holdChild = true;
      const snapP = resolver.captureSnapshot(1014, "1");
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId: 1014 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r174b-c", type: "iframe", url: childUrl } } });
      releaseChild();
      const s2 = await snapP;
      expect(s2.snapshot.content.content).toContain(`[frame "r174b-d" redacted:`);
      expect(resolver.getVisibleRefs(1014, "1").map((r) => r.ref)).not.toContain(oldDRef);
      resolver.dispose();
    }

    // (b2) Loader-only drift on descendant (D/L1 -> D/L2, same allowed URL/policy) retires old dRef with 0 DOM.resolveNode.
    {
      let omitFromRoot = false;
      let omitChildParent = false;
      let childUrl = `${ORIGIN_B}/old`;
      let childLoader: string | undefined = "L1";
      let descLoader = "DL1";
      let holdChild = false;
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r174b2") {
          if (method === "Page.getFrameTree") {
            const tree = {
              frameTree: {
                frame: {
                  id: "r174b2-c",
                  ...(omitChildParent ? {} : { parentId: "root" }),
                  url: childUrl,
                  ...(childLoader ? { loaderId: childLoader } : {}),
                },
                childFrames: [{ frame: { id: "r174b2-d", parentId: "r174b2-c", url: `${ORIGIN_B}/d`, loaderId: descLoader } }],
              },
            };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => { releaseChild = () => resolve(tree); });
            }
            return tree;
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            if ((params as { frameId?: string } | undefined)?.frameId === "r174b2-d") {
              return { nodes: [{ nodeId: "nd174b2", role: { value: "button" }, name: { value: "DriftDesc" }, frameId: "r174b2-d", backendDOMNodeId: 1743 }] };
            }
            return { nodes: [] };
          }
          if (method === "DOM.resolveNode") {
            throw new Error("Must NOT dispatch DOM.resolveNode for retired D/L1 ref!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: omitFromRoot
                ? []
                : [{ frame: { id: "r174b2-c", parentId: "root", url: childUrl, ...(childLoader ? { loaderId: childLoader } : {}) } }],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1024);
      fake.emitEvent({ source: { tabId: 1024 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r174b2", targetInfo: { targetId: "r174b2-c", type: "iframe", url: childUrl } } });
      const s1 = await resolver.captureSnapshot(1024, "1");
      const oldDRef = s1.visibleRefs.find((r) => r.frameId === "r174b2-d")!.ref;

      omitFromRoot = true;
      omitChildParent = true;
      childLoader = undefined;
      await resolver.verifyScreenshotFramePolicy(1024);
      omitChildParent = false;
      childUrl = `${ORIGIN_B}/new`;
      childLoader = "L1";
      descLoader = "DL2";
      holdChild = true;
      const readP = resolver.readText(1024, "1", {
        target: { type: "ref", ref: oldDRef, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      });
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId: 1024 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r174b2-c", type: "iframe", url: childUrl } } });
      releaseChild();
      await expect(readP).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r174b2" && c.method === "DOM.resolveNode")).toEqual([]);
      resolver.dispose();
    }
  });

  it("R17-5: multi-hop same-process ancestor replacement invalidates geometryDeps in filterLiveRefs while resolveRefTarget keeps the ref", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r175-c") {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "r175-c", parentId: "r175-p", url: `${ORIGIN_B}/c` } } };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") {
          return { nodes: [{ nodeId: "n175", role: { value: "button" }, name: { value: "HopBtn" }, frameId: "r175-c", backendDOMNodeId: 1751 }] };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "r175-x", parentId: "root", url: `${ORIGIN_A}/x` },
                childFrames: [
                  {
                    frame: { id: "r175-p", parentId: "r175-x", url: `${ORIGIN_A}/p` },
                    childFrames: [{ frame: { id: "r175-c", parentId: "r175-p", url: `${ORIGIN_B}/c` } }],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            frameId: "root",
            children: [
              {
                nodeId: 2,
                backendNodeId: 1758,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "r175-x",
                contentDocument: {
                  nodeId: 3,
                  nodeType: 9,
                  nodeName: "#document",
                  children: [
                    {
                      nodeId: 4,
                      backendNodeId: 1759,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      frameId: "r175-p",
                      contentDocument: {
                        nodeId: 5,
                        nodeType: 9,
                        nodeName: "#document",
                        children: [{ nodeId: 6, backendNodeId: 1760, nodeType: 1, nodeName: "IFRAME", frameId: "r175-c" }],
                      },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } };
      if (method === "Accessibility.getFullAXTree") return { nodes: [] };
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1005);
    fake.emitEvent({ source: { tabId: 1005 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r175-c", targetInfo: { targetId: "r175-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
    const snap = await resolver.captureSnapshot(1005, "1");
    const cRef = snap.visibleRefs.find((r) => r.frameId === "r175-c")!;
    expect(cRef.boundingBox).toBeDefined();
    // Positive control before X is replaced.
    expect(resolver.filterLiveRefs(1005, "1", [cRef])).toHaveLength(1);

    // Replace ancestor X with an allowed OOPIF while intermediate P stays sessionId: null.
    fake.emitEvent({ source: { tabId: 1005 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r175-x", targetInfo: { targetId: "r175-x", type: "iframe", url: `${ORIGIN_B}/x` } } });
    expect(resolver.filterLiveRefs(1005, "1", [cRef])).toEqual([]);
    expect(
      resolver.resolveRefTarget(
        1005,
        { type: "ref", ref: cRef.ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        "1",
        "1",
      ).ref,
    ).toBe(cRef.ref);
    resolver.dispose();
  });

  it("R17-6: cross-tree descendant collision fails closed without overwriting confirmed sib-child", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r176-p") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "r176-p", parentId: "root", url: `${ORIGIN_B}/p` },
              childFrames: [{ frame: { id: "sib-child", parentId: "r176-p", url: `${ORIGIN_B}/spoof` } }],
            },
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "sib", parentId: "root", url: `${ORIGIN_A}/sib` },
                childFrames: [{ frame: { id: "sib-child", parentId: "sib", url: `${ORIGIN_A}/real-sib-child` } }],
              },
              { frame: { id: "r176-p", parentId: "root", url: `${ORIGIN_B}/p` } },
            ],
          },
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1006);
    fake.emitEvent({ source: { tabId: 1006 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176-p", targetInfo: { targetId: "r176-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
    await resolver.verifyScreenshotFramePolicy(1006);
    const st1006 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { parentFrameId: string | null; url: string; allowed: boolean; blockedCode?: string }> }>;
    }).tabs.get(1006);
    expect(st1006?.framesById.get("sib-child")).toMatchObject({
      parentFrameId: "sib",
      url: `${ORIGIN_A}/real-sib-child`,
      allowed: true,
    });
    expect(st1006?.framesById.get("r176-p")).toMatchObject({
      allowed: false,
      blockedCode: "PROTECTED_ORIGIN",
    });
    resolver.dispose();

    // Both probe orders (child-first and parent-first) for nested root -> P -> X -> C where X is omitted from rootTree.
    for (const [tabId, attachChildFirst] of [
      [1036, true],
      [1046, false],
    ] as const) {
      const nestedFake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r176n-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r176n-c", parentId: "r176n-x", url: `${ORIGIN_B}/c` } } };
          }
          return {};
        }
        if (target.sessionId === "sess-r176n-p") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r176n-p", parentId: "root", url: `${ORIGIN_B}/p` },
                childFrames: [
                  {
                    frame: { id: "r176n-x", parentId: "r176n-p", url: `${ORIGIN_B}/x` },
                    childFrames: [{ frame: { id: "r176n-c", parentId: "r176n-x", url: `${ORIGIN_B}/c` } }],
                  },
                ],
              },
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r176n-p", parentId: "root", url: `${ORIGIN_B}/p` } }],
            },
          };
        }
        return {};
      });
      const rNested = new TargetResolver({ debuggerTransport: nestedFake.port, policy });
      await rNested.ensureTabPrepared(tabId);
      if (attachChildFirst) {
        nestedFake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176n-c", targetInfo: { targetId: "r176n-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
        nestedFake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176n-p", targetInfo: { targetId: "r176n-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
      } else {
        nestedFake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176n-p", targetInfo: { targetId: "r176n-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
        nestedFake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176n-c", targetInfo: { targetId: "r176n-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      }
      await expect(rNested.verifyScreenshotFramePolicy(tabId)).resolves.toEqual({ attachmentGeneration: "1" });
      rNested.dispose();
    }

    // Structural parentId mismatch on descendant fails closed.
    {
      const mismatchFake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r176m-p") {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: { id: "r176m-p", parentId: "root", url: `${ORIGIN_B}/p` },
                childFrames: [{ frame: { id: "r176m-d", parentId: "wrong-parent", url: `${ORIGIN_B}/d` } }],
              },
            };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r176m-p", parentId: "root", url: `${ORIGIN_B}/p` } }],
            },
          };
        }
        return {};
      });
      const rMismatch = new TargetResolver({ debuggerTransport: mismatchFake.port, policy });
      await rMismatch.ensureTabPrepared(1056);
      mismatchFake.emitEvent({ source: { tabId: 1056 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r176m-p", targetInfo: { targetId: "r176m-p", type: "iframe", url: `${ORIGIN_B}/p` } } });
      await rMismatch.verifyScreenshotFramePolicy(1056);
      const st1056 = (rMismatch as unknown as {
        tabs: Map<number, { framesById: Map<string, { allowed: boolean; blockedCode?: string }> }>;
      }).tabs.get(1056);
      expect(st1056?.framesById.get("r176m-p")).toMatchObject({ allowed: false, blockedCode: "PROTECTED_ORIGIN" });
      rMismatch.dispose();
    }
  });

  it("R17-7: missing-loader stale childTree where stagedUrl or liveUrl independently contradicts probe.url rejects with retryable STALE_ELEMENT_REF", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    for (const [tabId, rootStubUrl, eventUrl] of [
      [1007, `${ORIGIN_B}/staged-other`, `${ORIGIN_B}/probe`],
      [1017, `${ORIGIN_B}/probe`, `${ORIGIN_B}/live-other`],
    ] as const) {
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r177") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseChild = () =>
                resolve({ frameTree: { frame: { id: "r177-f", parentId: "root", url: `${ORIGIN_B}/probe` } } });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r177-f", parentId: "root", url: rootStubUrl } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r177", targetInfo: { targetId: "r177-f", type: "iframe", url: `${ORIGIN_B}/probe` } } });
      const vp = resolver.verifyScreenshotFramePolicy(tabId);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r177-f", type: "iframe", url: eventUrl } } });
      releaseChild();
      await expect(vp).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.getFrameEntry(tabId, "r177-f")?.identityDegraded).toBe(true);
      expect(resolver.getFrameEntry(tabId, "r177-f")?.confirmedIdentity).toBeUndefined();
      expect(resolver.isFrameAndAncestorsAllowedById(tabId, "r177-f")).toBe(false);
      resolver.dispose();
    }
  });

  it("R18-1: protected recordFrameTree and preliminary-policy rejection survive allowed Target.targetInfoChanged during readPageMetadata with 0 DOM/AX", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Ordinary protected recordFrameTree result followed by allowed Target.targetInfoChanged during Runtime.evaluate.
    {
      let releaseMeta!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r181a") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r181a-f", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } } };
          }
          if (method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to protected frame!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r181a-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") {
          return new Promise((resolve) => {
            releaseMeta = () => resolve({ result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } });
          });
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1101);
      fake.emitEvent({ source: { tabId: 1101 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r181a", targetInfo: { targetId: "r181a-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
      const snapP = resolver.captureSnapshot(1101, "1");
      await vi.waitFor(() => expect(releaseMeta).toBeDefined());
      fake.emitEvent({ source: { tabId: 1101 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r181a-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
      releaseMeta();
      const snap = await snapP;
      expect(snap.snapshot.content.content).toContain(`[frame "r181a-f" redacted: OWN_ORIGIN_BLOCKED]`);
      expect(resolver.hasProtectedFrames(1101)).toBe(true);
      const st1101 = (resolver as unknown as {
        tabs: Map<number, { sessionsById: Map<string, { allowed: boolean; hasProtectedEvidence?: boolean }> }>;
      }).tabs.get(1101);
      expect(st1101?.sessionsById.get("sess-r181a")?.allowed).toBe(false);
      expect(st1101?.sessionsById.get("sess-r181a")?.hasProtectedEvidence).toBe(true);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r181a" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }

    // (b) Preliminary-policy protected rejection (via getTargets) followed by allowed Target.targetInfoChanged during Runtime.evaluate.
    {
      let releaseMeta!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r181b") {
          if (method === "Page.getFrameTree" || method === "DOM.getDocument" || method === "Accessibility.getFullAXTree") {
            throw new Error(`Must NOT dispatch ${method} to preliminary-protected frame!`);
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "r181b-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        if (method === "Runtime.evaluate") {
          return new Promise((resolve) => {
            releaseMeta = () => resolve({ result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } });
          });
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      fake.port.getTargets = async () => [
        {
          id: "r181b-f",
          type: "iframe" as unknown as "other",
          attached: true,
          title: "",
          url: `chrome-extension://${OWN_EXT_ID}/secret.html`,
        },
      ];
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1111);
      fake.emitEvent({ source: { tabId: 1111 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r181b", targetInfo: { targetId: "r181b-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
      const snapP = resolver.captureSnapshot(1111, "1");
      await vi.waitFor(() => expect(releaseMeta).toBeDefined());
      fake.emitEvent({ source: { tabId: 1111 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r181b-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
      releaseMeta();
      const snap = await snapP;
      expect(snap.snapshot.content.content).toContain(`[frame "r181b-f" redacted: OWN_ORIGIN_BLOCKED]`);
      expect(resolver.hasProtectedFrames(1111)).toBe(true);
      const st1111 = (resolver as unknown as {
        tabs: Map<number, { sessionsById: Map<string, { allowed: boolean; hasProtectedEvidence?: boolean }> }>;
      }).tabs.get(1111);
      expect(st1111?.sessionsById.get("sess-r181b")?.allowed).toBe(false);
      expect(st1111?.sessionsById.get("sess-r181b")?.hasProtectedEvidence).toBe(true);
      expect(fake.commands.filter((c) => c.target.sessionId === "sess-r181b" && (c.method === "DOM.getDocument" || c.method === "Accessibility.getFullAXTree"))).toEqual([]);
      resolver.dispose();
    }
  });

  it("R18-2: confirmed OOPIF with same-URL metadata drift reconciles descendant changes and retires stale D refs with 0 AX/DOM to blocked D", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    for (const [tabId, mode] of [
      [1102, "blocked"],
      [1112, "loader_drift"],
    ] as const) {
      let descUrl = `${ORIGIN_B}/d`;
      let descLoader = "DL1";
      let holdChild = false;
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method, params) => {
        if (target.sessionId === "sess-r182") {
          if (method === "Page.getFrameTree") {
            const tree = {
              frameTree: {
                frame: { id: "r182-c", parentId: "root", url: `${ORIGIN_B}/c`, loaderId: "L1" },
                childFrames: [{ frame: { id: "r182-d", parentId: "r182-c", url: descUrl, loaderId: descLoader } }],
              },
            };
            if (holdChild) {
              holdChild = false;
              return new Promise((resolve) => { releaseChild = () => resolve(tree); });
            }
            return tree;
          }
          if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          if (method === "Accessibility.getFullAXTree") {
            if ((params as { frameId?: string } | undefined)?.frameId === "r182-d") {
              if (descUrl.startsWith("data:")) {
                throw new Error("Must NOT dispatch AX to blocked descendant D!");
              }
              return { nodes: [{ nodeId: "nd182", role: { value: "button" }, name: { value: "D182" }, frameId: "r182-d", backendDOMNodeId: 1821 }] };
            }
            return { nodes: [] };
          }
          if (method === "DOM.resolveNode") {
            throw new Error("Must NOT dispatch DOM.resolveNode for retired D ref!");
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r182-c", parentId: "root", url: `${ORIGIN_B}/c`, loaderId: "L1" },
                  childFrames: [{ frame: { id: "r182-d", parentId: "r182-c", url: `${ORIGIN_B}/d`, loaderId: "DL1" } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        if (method === "Accessibility.getFullAXTree") return { nodes: [] };
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-r182", targetInfo: { targetId: "r182-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      const s1 = await resolver.captureSnapshot(tabId, "1");
      const oldDRef = s1.visibleRefs.find((r) => r.frameId === "r182-d")!.ref;

      descUrl = mode === "blocked" ? "data:text/html,blocked" : `${ORIGIN_B}/d`;
      descLoader = "DL2";
      holdChild = true;
      const op = mode === "blocked"
        ? resolver.captureSnapshot(tabId, "1")
        : resolver.readText(tabId, "1", {
            target: { type: "ref", ref: oldDRef, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          });
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r182-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      releaseChild();
      if (mode === "blocked") {
        const s2 = await op as Awaited<ReturnType<typeof resolver.captureSnapshot>>;
        expect(s2.snapshot.content.content).toContain(`[frame "r182-d" redacted:`);
        expect(resolver.getVisibleRefs(tabId, "1").map((r) => r.ref)).not.toContain(oldDRef);
      } else {
        await expect(op).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect(fake.commands.filter((c) => c.target.sessionId === "sess-r182" && c.method === "DOM.resolveNode")).toEqual([]);
      }
      resolver.dispose();
    }
  });

  it("R18-3: pre-DOM ancestor replacement blocks stale root DOM.getBoxModel, and same-process descendant ref omits stale box while staying resolvable", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Replace X between root DOM.getDocument and C's resolveSingleSessionGeometry -> 0 stale root DOM.getBoxModel.
    {
      let switched = false;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-r183a-c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "r183a-c", parentId: "r183a-p", url: `${ORIGIN_B}/c` } } };
          }
          if (method === "DOM.getDocument") {
            return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
          }
          if (method === "Accessibility.getFullAXTree") {
            return { nodes: [{ nodeId: "n183a", role: { value: "button" }, name: { value: "Btn183a" }, frameId: "r183a-c", backendDOMNodeId: 1831 }] };
          }
          if (method === "DOM.getBoxModel") return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30] } };
          if (method === "Page.getLayoutMetrics") {
            return { cssLayoutViewport: { clientWidth: 400, clientHeight: 300 }, cssVisualViewport: { scale: 1, pageX: 0, pageY: 0 } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r183a-x", parentId: "root", url: `${ORIGIN_A}/x` },
                  childFrames: [
                    {
                      frame: { id: "r183a-p", parentId: "r183a-x", url: `${ORIGIN_A}/p` },
                      childFrames: [{ frame: { id: "r183a-c", parentId: "r183a-p", url: `${ORIGIN_B}/c` } }],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              frameId: "root",
              children: [
                {
                  nodeId: 2,
                  backendNodeId: 1838,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  frameId: "r183a-x",
                  contentDocument: {
                    nodeId: 3,
                    nodeType: 9,
                    nodeName: "#document",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 1839,
                        nodeType: 1,
                        nodeName: "IFRAME",
                        frameId: "r183a-p",
                        contentDocument: {
                          nodeId: 5,
                          nodeType: 9,
                          nodeName: "#document",
                          children: [{ nodeId: 6, backendNodeId: 1840, nodeType: 1, nodeName: "IFRAME", frameId: "r183a-c" }],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [100, 50, 500, 50, 500, 350, 100, 350] } };
        if (method === "Accessibility.getFullAXTree") {
          // Runs after root DOM.getDocument and before C's resolveSingleSessionGeometry.
          if (!switched) {
            switched = true;
            fake.emitEvent({ source: { tabId: 1103 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r183a-x", targetInfo: { targetId: "r183a-x", type: "iframe", url: `${ORIGIN_B}/x` } } });
          }
          return { nodes: [] };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1103);
      fake.emitEvent({ source: { tabId: 1103 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r183a-c", targetInfo: { targetId: "r183a-c", type: "iframe", url: `${ORIGIN_B}/c` } } });
      await resolver.captureSnapshot(1103, "1");
      expect(switched).toBe(true);
      // 1838 is the legitimate new OOPIF locator for r183a-x itself under root;
      // 1839 (r183a-p) and 1840 (r183a-c) must NOT be queried via root.
      const staleRootBoxes = fake.commands.filter(
        (c) =>
          !c.target.sessionId &&
          c.method === "DOM.getBoxModel" &&
          (c.params as { backendNodeId?: number } | undefined)?.backendNodeId !== 1838,
      );
      expect(staleRootBoxes).toEqual([]);
      resolver.dispose();
    }

    // (b) Same-process descendant ref root -> X -> P (sessionId: null): filterLiveRefs drops box when X becomes OOPIF while resolveRefTarget keeps ref.
    {
      const fake = createFakeCdpPort((target, method, params) => {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                {
                  frame: { id: "r183b-x", parentId: "root", url: `${ORIGIN_A}/x` },
                  childFrames: [{ frame: { id: "r183b-p", parentId: "r183b-x", url: `${ORIGIN_A}/p` } }],
                },
              ],
            },
          };
        }
        if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              frameId: "root",
              children: [
                {
                  nodeId: 2,
                  backendNodeId: 1850,
                  nodeType: 1,
                  nodeName: "IFRAME",
                  frameId: "r183b-x",
                  contentDocument: {
                    nodeId: 3,
                    nodeType: 9,
                    nodeName: "#document",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 1851,
                        nodeType: 1,
                        nodeName: "IFRAME",
                        frameId: "r183b-p",
                        contentDocument: {
                          nodeId: 5,
                          nodeType: 9,
                          nodeName: "#document",
                          children: [{ nodeId: 6, backendNodeId: 1852, nodeType: 1, nodeName: "BUTTON" }],
                        },
                      },
                    ],
                  },
                },
              ],
            },
          };
        }
        if (method === "DOM.getBoxModel") return { model: { content: [20, 20, 80, 20, 80, 44, 20, 44] } };
        if (method === "Accessibility.getFullAXTree") {
          if ((params as { frameId?: string } | undefined)?.frameId === "r183b-p") {
            return { nodes: [{ nodeId: "np183b", role: { value: "button" }, name: { value: "SameProcBtn" }, frameId: "r183b-p", backendDOMNodeId: 1852 }] };
          }
          return { nodes: [] };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1113);
      const snap = await resolver.captureSnapshot(1113, "1");
      const pRef = snap.visibleRefs.find((r) => r.frameId === "r183b-p")!;
      expect(pRef.boundingBox).toBeDefined();
      expect(resolver.filterLiveRefs(1113, "1", [pRef])).toHaveLength(1);

      fake.emitEvent({ source: { tabId: 1113 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r183b-x", targetInfo: { targetId: "r183b-x", type: "iframe", url: `${ORIGIN_B}/x` } } });
      expect(resolver.filterLiveRefs(1113, "1", [pRef])).toEqual([]);
      expect(
        resolver.resolveRefTarget(
          1113,
          { type: "ref", ref: pRef.ref, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          "1",
          "1",
        ).ref,
      ).toBe(pRef.ref);
      resolver.dispose();
    }
  });

  it("R18-4: same-loader SPA pushState mid-probe allows root-only readText and leaves OOPIF provisional with confirmedIdentity L1", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let omitA = false;
    let holdA = false;
    let releaseA!: () => void;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r184-a") {
        if (method === "Page.getFrameTree") {
          const tree = { frameTree: { frame: { id: "r184-a", parentId: "root", url: `${ORIGIN_B}/route-a`, loaderId: "L1" } } };
          if (holdA) {
            holdA = false;
            return new Promise((resolve) => { releaseA = () => resolve(tree); });
          }
          return tree;
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: omitA
              ? []
              : [{ frame: { id: "r184-a", parentId: "root", url: `${ORIGIN_B}/route-a`, loaderId: "L1" } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: "ROOT_TEXT_OK" } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1104);
    fake.emitEvent({ source: { tabId: 1104 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r184-a", targetInfo: { targetId: "r184-a", type: "iframe", url: `${ORIGIN_B}/route-a` } } });
    await expect(resolver.verifyScreenshotFramePolicy(1104)).resolves.toEqual({ attachmentGeneration: "1" });

    omitA = true;
    holdA = true;
    const readP = resolver.readText(1104, "1", { frameId: "root" });
    await vi.waitFor(() => expect(releaseA).toBeDefined());
    fake.emitEvent({ source: { tabId: 1104 }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "r184-a", type: "iframe", url: `${ORIGIN_B}/route-b` } } });
    releaseA();
    const res = await readP;
    expect(res.content.content).toBe("ROOT_TEXT_OK");
    const st1104 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { provisional?: boolean; confirmedIdentity?: { loaderId?: string } }> }>;
    }).tabs.get(1104);
    expect(st1104?.framesById.get("r184-a")?.provisional).toBe(true);
    expect(st1104?.framesById.get("r184-a")?.confirmedIdentity?.loaderId).toBe("L1");
    resolver.dispose();
  });

  it("R18-5: malformed childTree with missing root frame still preserves protected descendant evidence and blocks screenshot preflight", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r185") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              childFrames: [
                { frame: { id: "r185-g", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
              ],
            },
          };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r185-f", parentId: "root", url: `${ORIGIN_B}/ok` } }],
          },
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1105);
    fake.emitEvent({ source: { tabId: 1105 }, method: "Target.attachedToTarget", params: { sessionId: "sess-r185", targetInfo: { targetId: "r185-f", type: "iframe", url: `${ORIGIN_B}/ok` } } });
    await expect(resolver.verifyScreenshotFramePolicy(1105)).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
    );
    expect(resolver.hasProtectedFrames(1105)).toBe(true);
    const st1105 = (resolver as unknown as {
      tabs: Map<number, { framesById: Map<string, { hasProtectedEvidence?: boolean }> }>;
    }).tabs.get(1105);
    expect(st1105?.framesById.get("r185-f")?.hasProtectedEvidence).toBe(true);
    resolver.dispose();
  });

  it("M3-0A-1: empty URL never clears hasProtectedEvidence in Page.frameNavigated or recordFrameTree, while non-empty non-protected navigation clears it", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const getInternalState = (resolver: TargetResolver, tabId: number) =>
      (resolver as unknown as {
        tabs: Map<number, {
          sessionsById: Map<string, { hasProtectedEvidence?: boolean }>;
          framesById: Map<string, { hasProtectedEvidence?: boolean; allowed: boolean }>;
        }>;
      }).tabs.get(tabId);

    // (a) OOPIF root: Page.frameNavigated("") keeps hasProtectedEvidence; affirmative URL clears it.
    {
      const fake = createFakeCdpPort(() => ({}));
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1201);
      fake.emitEvent({
        source: { tabId: 1201 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a1a", targetInfo: { targetId: "f-0a1a", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
      });
      expect(resolver.hasProtectedFrames(1201)).toBe(true);

      fake.emitEvent({
        source: { tabId: 1201, sessionId: "sess-0a1a" },
        method: "Page.frameNavigated",
        params: { frame: { id: "f-0a1a", parentId: "root", url: "" } },
      });
      expect(getInternalState(resolver, 1201)?.sessionsById.get("sess-0a1a")?.hasProtectedEvidence).toBe(true);
      expect(getInternalState(resolver, 1201)?.framesById.get("f-0a1a")?.hasProtectedEvidence).toBe(true);
      expect(resolver.hasProtectedFrames(1201)).toBe(true);

      fake.emitEvent({
        source: { tabId: 1201, sessionId: "sess-0a1a" },
        method: "Page.frameNavigated",
        params: { frame: { id: "f-0a1a", parentId: "root", url: `${ORIGIN_B}/safe` } },
      });
      expect(getInternalState(resolver, 1201)?.sessionsById.get("sess-0a1a")?.hasProtectedEvidence).toBe(false);
      expect(getInternalState(resolver, 1201)?.framesById.get("f-0a1a")?.hasProtectedEvidence).toBeUndefined();
      expect(resolver.hasProtectedFrames(1201)).toBe(false);
      resolver.dispose();
    }

    // (b) Same-process descendant: Page.frameNavigated("") keeps hasProtectedEvidence; affirmative URL clears it.
    {
      const fake = createFakeCdpPort(() => ({}));
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1202);
      fake.emitEvent({
        source: { tabId: 1202 },
        method: "Page.frameNavigated",
        params: { frame: { id: "f-0a1b", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
      });
      expect(resolver.hasProtectedFrames(1202)).toBe(true);

      fake.emitEvent({
        source: { tabId: 1202 },
        method: "Page.frameNavigated",
        params: { frame: { id: "f-0a1b", parentId: "root", url: "" } },
      });
      expect(getInternalState(resolver, 1202)?.framesById.get("f-0a1b")?.hasProtectedEvidence).toBe(true);
      expect(resolver.hasProtectedFrames(1202)).toBe(true);

      fake.emitEvent({
        source: { tabId: 1202 },
        method: "Page.frameNavigated",
        params: { frame: { id: "f-0a1b", parentId: "root", url: `${ORIGIN_A}/safe` } },
      });
      expect(getInternalState(resolver, 1202)?.framesById.get("f-0a1b")?.hasProtectedEvidence).toBeUndefined();
      expect(resolver.hasProtectedFrames(1202)).toBe(false);
      resolver.dispose();
    }

    // (c) recordFrameTree with empty URL (neither url nor securityOrigin) preserves hasProtectedEvidence until affirmative URL arrives.
    {
      const frameState: { url?: string } = {};
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-0a1c") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "f-0a1c", parentId: "root", ...(frameState.url !== undefined ? { url: frameState.url } : {}) } } };
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "f-0a1c", parentId: "root", ...(frameState.url !== undefined ? { url: frameState.url } : {}) } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1203);
      fake.emitEvent({
        source: { tabId: 1203 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a1c", targetInfo: { targetId: "f-0a1c", type: "iframe", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } },
      });
      // Simulate getEffectiveFrameUrl returning "" while session still has protected evidence.
      fake.emitEvent({
        source: { tabId: 1203 },
        method: "Target.targetInfoChanged",
        params: { targetInfo: { targetId: "f-0a1c", type: "iframe", url: "" } },
      });
      await expect(resolver.verifyScreenshotFramePolicy(1203)).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "SCREENSHOT_UNAVAILABLE",
      );
      expect(getInternalState(resolver, 1203)?.sessionsById.get("sess-0a1c")?.hasProtectedEvidence).toBe(true);
      expect(getInternalState(resolver, 1203)?.framesById.get("f-0a1c")?.hasProtectedEvidence).toBe(true);
      expect(resolver.hasProtectedFrames(1203)).toBe(true);

      // Affirmative non-empty non-protected URL in frame tree clears evidence cleanly.
      frameState.url = `${ORIGIN_B}/safe`;
      await expect(resolver.verifyScreenshotFramePolicy(1203)).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.hasProtectedFrames(1203)).toBe(false);
      resolver.dispose();
    }
  });

  it("M3-0A-2: records protectedObservationRevision immediately before early exit on detached child tree, scoped getTargets, and both getTargetInfo fallbacks", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Child Page.getFrameTree returns protected URL as session detaches mid-await.
    {
      let releaseChild!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-0a2a" && method === "Page.getFrameTree") {
          return new Promise((resolve) => {
            releaseChild = () =>
              resolve({
                frameTree: {
                  frame: { id: "f-0a2a", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/secret.html` },
                },
              });
          });
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "f-0a2a", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1211);
      fake.emitEvent({
        source: { tabId: 1211 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a2a", targetInfo: { targetId: "f-0a2a", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const revBefore = resolver.getProtectedObservationRevision(1211);
      const vp = resolver.verifyScreenshotFramePolicy(1211);
      await vi.waitFor(() => expect(releaseChild).toBeDefined());
      fake.emitEvent({ source: { tabId: 1211 }, method: "Target.detachedFromTarget", params: { sessionId: "sess-0a2a" } });
      releaseChild();
      await vp.catch(() => undefined);
      expect(resolver.getProtectedObservationRevision(1211)).toBeGreaterThan(revBefore);
      resolver.dispose();
    }

    // (b) Target.getTargets ignores unrelated browser tabs, but records protected target belonging to this tab even if detached mid-await.
    {
      let releaseTargets!: (list: chrome.debugger.TargetInfo[]) => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-0a2b" && method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "f-0a2b", parentId: "root", url: `${ORIGIN_B}/ok` } } };
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "f-0a2b", parentId: "root", url: `${ORIGIN_B}/ok` } }],
            },
          };
        }
        return {};
      });
      vi.mocked(fake.port.getTargets)
        .mockResolvedValueOnce([
          { id: "unrelated-tab-target", type: "page", tabId: 9999, title: "Settings", url: "chrome://settings", attached: false },
        ])
        .mockImplementationOnce(
          () => new Promise((resolve) => { releaseTargets = resolve; }),
        );
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1212);
      fake.emitEvent({
        source: { tabId: 1212 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a2b", targetInfo: { targetId: "f-0a2b", type: "iframe", url: `${ORIGIN_B}/ok` } },
      });
      const revBeforeUnrelated = resolver.getProtectedObservationRevision(1212);
      await expect(resolver.verifyScreenshotFramePolicy(1212)).resolves.toEqual({ attachmentGeneration: "1" });
      expect(resolver.getProtectedObservationRevision(1212)).toBe(revBeforeUnrelated);

      const vp2 = resolver.verifyScreenshotFramePolicy(1212);
      await vi.waitFor(() => expect(releaseTargets).toBeDefined());
      fake.emitEvent({ source: { tabId: 1212 }, method: "Target.detachedFromTarget", params: { sessionId: "sess-0a2b" } });
      releaseTargets([
        { id: "f-0a2b", type: "iframe" as unknown as "other", title: "", url: `chrome-extension://${OWN_EXT_ID}/secret.html`, attached: true },
      ]);
      await vp2.catch(() => undefined);
      expect(resolver.getProtectedObservationRevision(1212)).toBeGreaterThan(revBeforeUnrelated);
      resolver.dispose();
    }

    // (c) Root Target.getTargetInfo fallback records protected URL before detached early exit.
    {
      let releaseInfo!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === undefined && method === "Target.getTargetInfo") {
          return new Promise((resolve) => {
            releaseInfo = () => resolve({ targetInfo: { targetId: "f-0a2c", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } });
          });
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1213);
      fake.emitEvent({
        source: { tabId: 1213 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a2c", targetInfo: { targetId: "f-0a2c", type: "iframe", url: "about:blank" } },
      });
      const revBefore = resolver.getProtectedObservationRevision(1213);
      const vp = resolver.verifyScreenshotFramePolicy(1213);
      await vi.waitFor(() => expect(releaseInfo).toBeDefined());
      fake.emitEvent({ source: { tabId: 1213 }, method: "Target.detachedFromTarget", params: { sessionId: "sess-0a2c" } });
      releaseInfo();
      await vp.catch(() => undefined);
      expect(resolver.getProtectedObservationRevision(1213)).toBeGreaterThan(revBefore);
      resolver.dispose();
    }

    // (d) Child Target.getTargetInfo fallback records protected URL before detached early exit.
    {
      let releaseChildInfo!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === undefined && method === "Target.getTargetInfo") {
          return { targetInfo: { targetId: "f-0a2d", url: "about:blank" } };
        }
        if (target.sessionId === "sess-0a2d" && method === "Target.getTargetInfo") {
          return new Promise((resolve) => {
            releaseChildInfo = () => resolve({ targetInfo: { targetId: "f-0a2d", url: `chrome-extension://${OWN_EXT_ID}/secret.html` } });
          });
        }
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1214);
      fake.emitEvent({
        source: { tabId: 1214 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-0a2d", targetInfo: { targetId: "f-0a2d", type: "iframe", url: "about:blank" } },
      });
      const revBefore = resolver.getProtectedObservationRevision(1214);
      const vp = resolver.verifyScreenshotFramePolicy(1214);
      await vi.waitFor(() => expect(releaseChildInfo).toBeDefined());
      fake.emitEvent({ source: { tabId: 1214 }, method: "Target.detachedFromTarget", params: { sessionId: "sess-0a2d" } });
      releaseChildInfo();
      await vp.catch(() => undefined);
      expect(resolver.getProtectedObservationRevision(1214)).toBeGreaterThan(revBefore);
      resolver.dispose();
    }
  });

  it("M3-0A-3: open-shadow ref captures ancestorFrameDeps before DOM.getBoxModel and drops boundingBox if ancestor changes mid-measurement", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseBox!: () => void;
    const callOrder: string[] = [];
    let holdBox = true;
    const fake = createFakeCdpPort((target, method, params) => {
      if (target.sessionId) {
        if (method === "DOM.getDocument") {
          return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [
              {
                frame: { id: "sh-parent", parentId: "root", url: `${ORIGIN_A}/parent` },
                childFrames: [
                  { frame: { id: "sh-child", parentId: "sh-parent", url: `${ORIGIN_A}/child` } },
                ],
              },
            ],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 10,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "sh-parent",
                contentDocument: {
                  nodeId: 11,
                  nodeType: 9,
                  nodeName: "#document",
                  children: [
                    {
                      nodeId: 12,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      frameId: "sh-child",
                      contentDocument: {
                        nodeId: 13,
                        nodeType: 9,
                        nodeName: "#document",
                        children: [
                          {
                            nodeId: 2,
                            nodeType: 1,
                            nodeName: "DIV",
                            shadowRoots: [
                              {
                                nodeId: 3,
                                nodeType: 11,
                                nodeName: "#document-fragment",
                                shadowRootType: "open",
                                children: [
                                  {
                                    nodeId: 4,
                                    backendNodeId: 1230,
                                    nodeType: 1,
                                    nodeName: "BUTTON",
                                    attributes: ["aria-label", "ShadowSave"],
                                  },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [] };
      }
      if (method === "DOM.getBoxModel" && params?.backendNodeId === 1230) {
        callOrder.push("DOM.getBoxModel:1230");
        if (holdBox) {
          holdBox = false;
          return new Promise((resolve) => {
            releaseBox = () => resolve({ model: { content: [10, 10, 90, 10, 90, 40, 10, 40] } });
          });
        }
        return { model: { content: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 1230) {
        return { object: { objectId: "obj-1230" } };
      }
      if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-1230") {
        return { result: { type: "boolean", value: true } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const origCollect = (
      resolver as unknown as {
        collectAncestorFrameDeps: (state: unknown, startFrameId: string | null) => unknown;
      }
    ).collectAncestorFrameDeps.bind(resolver);
    const collectSpy = vi
      .spyOn(
        resolver as unknown as {
          collectAncestorFrameDeps: (state: unknown, startFrameId: string | null) => unknown;
        },
        "collectAncestorFrameDeps",
      )
      .mockImplementation((state, startFrameId) => {
        callOrder.push(`collectAncestorFrameDeps:${String(startFrameId)}`);
        return origCollect(state, startFrameId);
      });

    const snapP = resolver.captureSnapshot(1230, "1");
    await vi.waitFor(() => expect(releaseBox).toBeDefined());
    // Replace ancestor sh-parent with an OOPIF session mid-DOM.getBoxModel
    // (does not bump childDocRevisionByFrame, so shadowRef stays in visibleRefs
    // while premeasuredAncestorFrameDeps must invalidate its stale box).
    fake.emitEvent({
      source: { tabId: 1230 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-sh-parent",
        targetInfo: { targetId: "sh-parent", type: "iframe", url: `${ORIGIN_A}/parent` },
      },
    });
    releaseBox();
    const { visibleRefs } = await snapP;
    const shadowRef = visibleRefs.find((r) => r.name === "ShadowSave");
    expect(shadowRef).toBeDefined();
    expect(shadowRef?.boundingBox).toBeUndefined();
    expect(shadowRef?.ancestorFrameDeps).toBeUndefined();
    expect(callOrder).toEqual(["collectAncestorFrameDeps:sh-parent", "DOM.getBoxModel:1230"]);
    expect(collectSpy).toHaveBeenCalledTimes(1);
    resolver.dispose();
  });

  it("M3-0A-4: single-flight refreshFrameTree isolates AbortSignal for queued callers without cancelling running or following refreshes", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let activeRefreshes = 0;
    let maxActiveRefreshes = 0;
    let calls = 0;
    let releaseFirst!: () => void;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        calls += 1;
        activeRefreshes += 1;
        maxActiveRefreshes = Math.max(maxActiveRefreshes, activeRefreshes);
        if (calls === 1) {
          return new Promise((resolve) => {
            releaseFirst = () => {
              activeRefreshes -= 1;
              resolve({ frameTree: { frame: { id: "root", url: `${ORIGIN_A}/first` } } });
            };
          });
        }
        return Promise.resolve().then(() => {
          activeRefreshes -= 1;
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/later` } } };
        });
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1240);

    const acB = new AbortController();
    const pA = resolver.verifyScreenshotFramePolicy(1240);
    await vi.waitFor(() => expect(releaseFirst).toBeDefined());
    const pB = resolver.verifyScreenshotFramePolicy(1240, acB.signal);
    const pC = resolver.verifyScreenshotFramePolicy(1240);

    acB.abort();
    await expect(pB).rejects.toSatisfy((err: unknown) => err instanceof Error && err.name === "AbortError");
    expect(calls).toBe(1);

    releaseFirst();
    await expect(pA).resolves.toEqual({ attachmentGeneration: "1" });
    await expect(pC).resolves.toEqual({ attachmentGeneration: "1" });
    expect(maxActiveRefreshes).toBe(1);
    expect(calls).toBe(2);
    resolver.dispose();
  });

  it("B1-1: mixed-sibling refreshFrameTree gives protected conflict strict precedence in both orders", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    for (const [tabId, order] of [[1301, "np-first"], [1302, "prot-first"]] as const) {
      let releaseSib!: () => void;
      const fake = createFakeCdpPort((target, method) => {
        if (target.sessionId === "sess-np") {
          if (method === "Page.getFrameTree") {
            return { frameTree: { frame: { id: "f-np", parentId: "root", url: "data:text/html,oops" } } };
          }
          return {};
        }
        if (target.sessionId === "sess-pr") {
          if (method === "Page.getFrameTree") {
            return new Promise((resolve) => {
              releaseSib = () =>
                resolve({
                  frameTree: {
                    frame: { id: "f-pr", parentId: "root", url: `chrome-extension://${OWN_EXT_ID}/secret.html` },
                  },
                });
            });
          }
          return {};
        }
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [
                { frame: { id: "f-np", parentId: "root", url: `${ORIGIN_B}/np` } },
                { frame: { id: "f-pr", parentId: "root", url: `${ORIGIN_B}/pr` } },
              ],
            },
          };
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(tabId);
      if (order === "np-first") {
        fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-np", targetInfo: { targetId: "f-np", type: "iframe", url: `${ORIGIN_B}/np` } } });
        fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-pr", targetInfo: { targetId: "f-pr", type: "iframe", url: `${ORIGIN_B}/pr` } } });
      } else {
        fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-pr", targetInfo: { targetId: "f-pr", type: "iframe", url: `${ORIGIN_B}/pr` } } });
        fake.emitEvent({ source: { tabId }, method: "Target.attachedToTarget", params: { sessionId: "sess-np", targetInfo: { targetId: "f-np", type: "iframe", url: `${ORIGIN_B}/np` } } });
      }
      const vp = resolver.verifyScreenshotFramePolicy(tabId);
      await vi.waitFor(() => expect(releaseSib).toBeDefined());
      fake.emitEvent({ source: { tabId }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "f-np", type: "iframe", url: `${ORIGIN_B}/np` } } });
      fake.emitEvent({ source: { tabId }, method: "Target.targetInfoChanged", params: { targetInfo: { targetId: "f-pr", type: "iframe", url: `${ORIGIN_B}/pr` } } });
      releaseSib();
      await expect(vp).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          (err.protocolError.details as { isProtectedConflict?: boolean } | undefined)?.isProtectedConflict === true,
      );
      resolver.dispose();
    }
  });

  it("B1-2: physicalAttachId reuses preparation across rotateLogicalGeneration without re-enabling domains", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let pageEnableCalls = 0;
    let autoAttachFalseCalls = 0;
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.enable") pageEnableCalls += 1;
      if (method === "Target.setAutoAttach" && params?.autoAttach === false) autoAttachFalseCalls += 1;
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1310, undefined, { physicalAttachId: "phys-1310" });
    expect(pageEnableCalls).toBe(1);
    expect(autoAttachFalseCalls).toBe(0);

    // Rotate logical generation while preserving physical preparation and protected observations.
    resolver.rotateLogicalGeneration(1310, "2");
    await resolver.ensureTabPrepared(1310, undefined, { physicalAttachId: "phys-1310" });
    expect(pageEnableCalls).toBe(1);
    expect(autoAttachFalseCalls).toBe(0);
    resolver.dispose();
  });

  it("B1-3: readText rejects evaluation exception and non-string value strictly instead of coercing to empty string", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let evalMode: "exception" | "number" = "exception";
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      if (method === "Runtime.evaluate") {
        if (evalMode === "exception") {
          return { result: { type: "object" }, exceptionDetails: { text: "ReferenceError" } };
        }
        return { result: { type: "number", value: 42 } };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await expect(resolver.readText(1320, "1")).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
    );
    evalMode = "number";
    await expect(resolver.readText(1320, "1")).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
    );
    resolver.dispose();
  });

  it("B1-4: evaluateTextPredicate reports matched snippet or evaluationComplete=false on frame eval failure", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let failEval = false;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") {
        if (failEval) return { result: { type: "object" }, exceptionDetails: { text: "boom" } };
        return {
          result: { value: { matched: true, snippet: "Hello needle world", contextComplete: true } },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const found = await resolver.evaluateTextPredicate(1330, "1", "needle");
    expect(found.evaluationComplete).toBe(true);
    expect(found.matched).toBe(true);
    expect(found.matchedSnippet?.content).toContain("needle");

    failEval = true;
    const incomplete = await resolver.evaluateTextPredicate(1330, "1", "needle");
    expect(incomplete.evaluationComplete).toBe(false);
    expect(incomplete.matched).toBe(false);
    resolver.dispose();
  });

  it("B1-5: getStrictViewport rejects incomplete layout metrics without substituting silent zero scroll", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let complete = false;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getLayoutMetrics") {
        if (!complete) {
          return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } }; // missing pageX/pageY!
        }
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 12, pageY: 34, scale: 1.5 } };
      }
      if (method === "Runtime.evaluate") return { result: { value: 2 } };
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await expect(resolver.getStrictViewport(1340)).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
    );
    complete = true;
    await expect(resolver.getStrictViewport(1340)).resolves.toEqual({
      viewportWidth: 800,
      viewportHeight: 600,
      pageX: 12,
      pageY: 34,
      zoom: 1.5,
    });
    expect(fake.commands.filter((c) => c.method === "Runtime.evaluate")).toEqual([]);
    resolver.dispose();
  });

  it("B1-6: pinRefIdentity captures independent backendNodeId and childDocRevision surviving subsequent ref-map replacement", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let snapNum = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      if (method === "Runtime.evaluate") return { result: { value: { url: `${ORIGIN_A}/root`, title: "Root" } } };
      if (method === "DOM.getDocument") return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      if (method === "Accessibility.getFullAXTree") {
        snapNum += 1;
        return {
          nodes: [
            { nodeId: `n-${snapNum}`, role: { value: "button" }, name: { value: `Btn${snapNum}` }, backendDOMNodeId: 1350 + snapNum },
          ],
        };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const snap1 = await resolver.captureSnapshot(1350, "1");
    const ref1 = snap1.visibleRefs[0]!.ref;
    const pinned = resolver.pinRefIdentity(1350, "1", ref1, "1");
    expect(pinned.backendNodeId).toBe(1351);

    // Replace ref map with a new snapshot; pinned identity remains intact.
    await resolver.captureSnapshot(1350, "1");
    expect(resolver.getVisibleRefs(1350, "1").map((r) => r.ref)).not.toContain(ref1);
    expect(pinned.backendNodeId).toBe(1351);
    expect(pinned.childDocRevision).toBe(0);
    resolver.dispose();
  });

  it("B1-R1: exposes hasFrameTree, markUnprepared, getRootFrameId, and marks evaluateTextPredicate incomplete when a child frame failed to probe", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r1-fail") {
        if (method === "Page.getFrameTree") {
          throw new Error("Child tree probe failed");
        }
        return {};
      }
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            childFrames: [{ frame: { id: "r1-fail-f", parentId: "root", url: `${ORIGIN_B}/sub` } }],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") {
        return { result: { value: { matched: false, snippet: "" } } };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    expect(resolver.hasFrameTree(1360)).toBe(false);
    expect(resolver.getRootFrameId(1360)).toBeUndefined();

    await resolver.ensureTabPrepared(1360, undefined, { physicalAttachId: "phys-1360" });
    fake.emitEvent({
      source: { tabId: 1360 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-r1-fail", targetInfo: { targetId: "r1-fail-f", type: "iframe", url: `${ORIGIN_B}/sub` } },
    });
    const res = await resolver.evaluateTextPredicate(1360, "1", "absent-needle");
    expect(resolver.hasFrameTree(1360)).toBe(true);
    expect(resolver.getRootFrameId(1360)).toBe("root");
    expect(res.matched).toBe(false);
    expect(res.evaluationComplete).toBe(false);

    resolver.markUnprepared(1360);
    const pageEnablesBefore = fake.commands.filter((c) => c.method === "Page.enable" && !c.target.sessionId).length;
    await resolver.ensureTabPrepared(1360, undefined, { physicalAttachId: "phys-1360" });
    const pageEnablesAfter = fake.commands.filter((c) => c.method === "Page.enable" && !c.target.sessionId).length;
    expect(pageEnablesAfter).toBe(pageEnablesBefore + 1);
    resolver.dispose();
  });

  it("B1-R2: hasFrameTree requires root frame, ensureTabPrepared adopts physicalAttachId, and evaluateTextPredicate enforces isolated world + mid-eval ancestry + ownershipToken", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) hasFrameTree returns false when only a non-root frame is cached.
    {
      const fake = createFakeCdpPort(() => ({}));
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1370);
      fake.emitEvent({
        source: { tabId: 1370 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-orphan", targetInfo: { targetId: "orphan-f", type: "iframe", url: `${ORIGIN_B}/sub` } },
      });
      expect(resolver.hasFrameTree(1370)).toBe(false);
      resolver.dispose();
    }

    // (b) Read-first ensureTabPrepared adopts physicalAttachId from transport without re-running autoAttach(false/true).
    {
      let autoAttachCalls = 0;
      const fake = createFakeCdpPort((_t, method) => {
        if (method === "Target.setAutoAttach") autoAttachCalls += 1;
        return {};
      });
      fake.port.getPhysicalAttachId = () => "phys-adopted-1371";
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1371);
      expect(autoAttachCalls).toBe(1);
      // Calling again with explicit physicalAttachId reuses adopted state without re-running autoAttach.
      await resolver.ensureTabPrepared(1371, undefined, { physicalAttachId: "phys-adopted-1371" });
      expect(autoAttachCalls).toBe(1);
      resolver.dispose();
    }

    // (c) evaluateTextPredicate creates isolated world on root, marks incomplete on mid-eval ancestry change, and rejects revoked ownershipToken.
    {
      let releaseEval!: () => void;
      let holdEval = false;
      const fake = createFakeCdpPort((_t, method, params) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 99 };
        if (method === "Runtime.evaluate") {
          expect(params?.contextId).toBe(99);
          if (holdEval) {
            holdEval = false;
            return new Promise((resolve) => {
              releaseEval = () => resolve({ result: { value: { matched: false, snippet: "" } } });
            });
          }
          return { result: { value: { matched: false, snippet: "" } } };
        }
        return {};
      });
      const lease = await policy.createLease({
        session: "sess_r2_1372",
        ownerConnectionId: "conn_r2",
        clientSessionId: "cs_r2",
        tabId: 1372,
      });
      const token = policy.makeOwnershipToken(lease);
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      await resolver.ensureTabPrepared(1372, undefined, { ownershipToken: token });
      expect(fake.commands.filter((c) => c.method === "Page.createIsolatedWorld").length).toBe(0);

      // Mid-eval frame change marks evaluationComplete: false.
      holdEval = true;
      const predP = resolver.evaluateTextPredicate(1372, "1", "absent", undefined, undefined, token);
      await vi.waitFor(() => expect(releaseEval).toBeDefined());
      expect(fake.commands.some((c) => c.method === "Page.createIsolatedWorld")).toBe(true);
      const st = (resolver as unknown as { tabs: Map<number, { childDocRevisionByFrame: Map<string, number> }> }).tabs.get(1372)!;
      st.childDocRevisionByFrame.set("root", (st.childDocRevisionByFrame.get("root") ?? 0) + 1);
      releaseEval();
      const predRes = await predP;
      expect(predRes.evaluationComplete).toBe(false);
      expect(predRes.matched).toBe(false);

      // Revoked ownershipToken rejects with TAB_LEASE_CONFLICT.
      await policy.releaseTabLease(1372, "sess_r2_1372");
      await expect(
        resolver.evaluateTextPredicate(1372, "1", "absent", undefined, undefined, token),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "TAB_LEASE_CONFLICT",
      );
      resolver.dispose();
    }
  });

  it("B1-R3: shared ensureTabPrepared ignores caller 1 scoped CDP abort, and evaluateTextPredicate returns incomplete on mid-scan frame set drift", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });

    // (a) Caller 1 supplies a scoped CdpPort that rejects if used; shared prepare MUST use unscoped debuggerTransport so caller 2 succeeds.
    {
      let releaseEnable!: () => void;
      const fake = createFakeCdpPort((_t, method) => {
        if (method === "Page.enable") {
          return new Promise((resolve) => {
            releaseEnable = () => resolve({});
          });
        }
        return {};
      });
      const scopedCdp: CdpPort = {
        ...fake.port,
        sendCommand: vi.fn(async () => {
          throw new Error("Must NOT run shared prepare on caller 1 scopedCdp!");
        }),
      };
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const ac1 = new AbortController();
      const p1 = resolver.ensureTabPrepared(1380, ac1.signal, { cdp: scopedCdp });
      await vi.waitFor(() => expect(releaseEnable).toBeDefined());
      const p2 = resolver.ensureTabPrepared(1380);
      ac1.abort();
      await expect(p1).rejects.toSatisfy((err: unknown) => err instanceof Error && err.name === "AbortError");
      releaseEnable();
      await expect(p2).resolves.toBe("1");
      expect(scopedCdp.sendCommand).not.toHaveBeenCalled();
      resolver.dispose();
    }

    // (b) New child frame added mid-scan in evaluateTextPredicate marks negative result incomplete (evaluationComplete: false).
    {
      let releaseEval!: () => void;
      const fake = createFakeCdpPort((_t, method) => {
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate") {
          return new Promise((resolve) => {
            releaseEval = () => resolve({ result: { value: { matched: false, snippet: "" } } });
          });
        }
        return {};
      });
      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const predP = resolver.evaluateTextPredicate(1381, "1", "absent-needle");
      await vi.waitFor(() => expect(releaseEval).toBeDefined());
      fake.emitEvent({
        source: { tabId: 1381 },
        method: "Target.attachedToTarget",
        params: { sessionId: "sess-late", targetInfo: { targetId: "late-f", type: "iframe", url: `${ORIGIN_B}/late` } },
      });
      releaseEval();
      const res = await predP;
      expect(res.matched).toBe(false);
      expect(res.evaluationComplete).toBe(false);
      resolver.dispose();
    }
  });

  it("B1-R3c: evaluateTextPredicate returns evaluationComplete: true when childDocRevisionByFrame retains a navigated-away frame ID", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_t, method) => {
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/root` } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 11 };
      if (method === "Runtime.evaluate") return { result: { value: { matched: false, snippet: "" } } };
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1382);
    const st = (resolver as unknown as { tabs: Map<number, { childDocRevisionByFrame: Map<string, number> }> }).tabs.get(1382)!;
    st.childDocRevisionByFrame.set("old-oopif-frame", 2);
    const res = await resolver.evaluateTextPredicate(1382, "1", "DEFINITELY_ABSENT_XYZ");
    expect(res).toEqual({
      evaluationComplete: true,
      matched: false,
      truncated: false,
    });
    resolver.dispose();
  });

  it("B1-R4: same-ID Target.attachedToTarget session replacement invalidates negative evaluateTextPredicate scan", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let releaseEval!: () => void;
    let held = false;
    const fake = createFakeCdpPort((target, method) => {
      if (method === "Page.getFrameTree") {
        if (!target.sessionId) {
          return {
            frameTree: {
              frame: { id: "root", url: `${ORIGIN_A}/root` },
              childFrames: [{ frame: { id: "child-oopif", parentId: "root", url: `${ORIGIN_B}/child` } }],
            },
          };
        }
        return { frameTree: { frame: { id: "child-oopif", url: `${ORIGIN_B}/child` } } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
      if (method === "Runtime.evaluate") {
        if (!target.sessionId && !held) {
          held = true;
          return new Promise((resolve) => {
            releaseEval = () => resolve({ result: { value: { matched: false, snippet: "" } } });
          });
        }
        return { result: { value: { matched: false, snippet: "" } } };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1383);
    fake.emitEvent({
      source: { tabId: 1383 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-same-id", targetInfo: { targetId: "child-oopif", type: "iframe", url: `${ORIGIN_B}/child` } },
    });
    const predP = resolver.evaluateTextPredicate(1383, "1", "absent-after-swap");
    await vi.waitFor(() => expect(releaseEval).toBeDefined());
    // Re-attach the exact same sessionId & targetId (new incarnation).
    fake.emitEvent({
      source: { tabId: 1383 },
      method: "Target.attachedToTarget",
      params: { sessionId: "sess-same-id", targetInfo: { targetId: "child-oopif", type: "iframe", url: `${ORIGIN_B}/child` } },
    });
    releaseEval();
    const res = await predP;
    expect(res).toEqual({
      evaluationComplete: false,
      matched: false,
      truncated: false,
    });
    resolver.dispose();
  });

  it("B1-R5: concurrent refreshFrameTree adding a child frame without CDP events invalidates negative evaluateTextPredicate scan", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let includeNewChild = false;
    let releaseEval!: () => void;
    let held = false;
    const fake = createFakeCdpPort((_t, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/root` },
            ...(includeNewChild
              ? { childFrames: [{ frame: { id: "new-same-proc-child", parentId: "root", url: `${ORIGIN_A}/child` } }] }
              : {}),
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 13 };
      if (method === "Runtime.evaluate") {
        if (!held) {
          held = true;
          return new Promise((resolve) => {
            releaseEval = () => resolve({ result: { value: { matched: false, snippet: "" } } });
          });
        }
        return { result: { value: { matched: false, snippet: "" } } };
      }
      return {};
    });
    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    await resolver.ensureTabPrepared(1384);
    const predP = resolver.evaluateTextPredicate(1384, "1", "absent-before-refresh");
    await vi.waitFor(() => expect(releaseEval).toBeDefined());

    // Publish an additional same-process child frame solely via refreshFrameTree (no Target/Page events).
    includeNewChild = true;
    await resolver.refreshFrameTreeForAction(1384, "1");

    releaseEval();
    const res = await predP;
    expect(res).toEqual({
      evaluationComplete: false,
      matched: false,
      truncated: false,
    });
    resolver.dispose();
  });

  it("M4: excludes AGY-CHROME-OVERLAY from AX/DOM @eN refs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/page`, title: "Overlay Test" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              { nodeId: 2, backendNodeId: 100, nodeType: 1, nodeName: "BUTTON", attributes: [] },
              {
                nodeId: 3,
                backendNodeId: 200,
                nodeType: 1,
                nodeName: "AGY-CHROME-OVERLAY",
                attributes: ["data-agy-overlay", "1"],
                children: [
                  { nodeId: 4, backendNodeId: 201, nodeType: 1, nodeName: "BUTTON", attributes: [] },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "ax-btn", role: { value: "button" }, name: { value: "Page Button" }, frameId: "root", backendDOMNodeId: 100 },
            {
              nodeId: "ax-overlay",
              role: { value: "button" },
              name: { value: "Stop" },
              frameId: "root",
              backendDOMNodeId: 200,
              childIds: ["ax-overlay-child"],
            },
            { nodeId: "ax-overlay-child", role: { value: "button" }, name: { value: "Pause" }, frameId: "root", backendDOMNodeId: 201 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { visibleRefs } = await resolver.captureSnapshot(1400, "1");
    expect(visibleRefs.map((r) => r.name)).toEqual(["Page Button"]);
    resolver.dispose();
  });

  it("M4: refreshFrameAllowStates(policyRev) rejects stale async publication when policyRev changes mid-flight", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let policyRev = 1;
    let releaseFirstTree!: () => void;
    let callCount = 0;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        callCount += 1;
        if (callCount === 2) {
          return new Promise((resolve) => {
            releaseFirstTree = () =>
              resolve({ frameTree: { frame: { id: "root", url: `${ORIGIN_A}/stale` } } });
          });
        }
        return {
          frameTree: {
            frame: {
              id: "root",
              url: callCount === 1 ? `${ORIGIN_A}/initial` : `${ORIGIN_A}/fresh`,
            },
          },
        };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      getPolicyRevision: () => policyRev,
    });
    await resolver.ensureTabPrepared(1401);
    await resolver.refreshFrameTreeForAction(1401, "1");
    expect(resolver.getFrameEntry(1401, "root")?.url).toBe(`${ORIGIN_A}/initial`);

    // Start refresh at policyRev 1, bump policyRev to 2 mid-flight -> stale result MUST be discarded!
    const staleRefresh = resolver.refreshFrameAllowStates(1, { tabId: 1401 });
    await vi.waitFor(() => expect(releaseFirstTree).toBeDefined());
    policyRev = 2;
    const freshRefresh = resolver.refreshFrameAllowStates(2, { tabId: 1401 });
    releaseFirstTree();
    await Promise.all([staleRefresh, freshRefresh]);

    expect(resolver.getFrameEntry(1401, "root")?.url).toBe(`${ORIGIN_A}/fresh`);
    resolver.dispose();
  });

  it("M4: verifyScreenshotFramePolicy returns ACTION_DENIED_BY_POLICY for explicit block rules and allows allowlist-absent iframes", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    policy.setExplicitBlockChecker((parsed) =>
      parsed.hostname === "explicit-block.example"
        ? makeProtocolError("ACTION_DENIED_BY_POLICY", "Explicitly blocked.", "not_started", false)
        : null,
    );

    const fakeBlocked = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/page` },
            childFrames: [{ frame: { id: "blk", parentId: "root", url: "https://explicit-block.example/ad" } }],
          },
        };
      }
      return {};
    });
    const resolverBlocked = new TargetResolver({ debuggerTransport: fakeBlocked.port, policy });
    await expect(resolverBlocked.verifyScreenshotFramePolicy(1402)).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ACTION_DENIED_BY_POLICY",
    );
    expect(resolverBlocked.hasExplicitlyBlockedFrames(1402)).toBe(true);
    resolverBlocked.dispose();

    // Allowlist-absent (not explicitly blocked, not protected) iframe stays allowed in screenshot.
    const fakeUnlisted = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/page` },
            childFrames: [{ frame: { id: "unlisted", parentId: "root", url: "https://public-embed.example/w" } }],
          },
        };
      }
      return {};
    });
    const resolverUnlisted = new TargetResolver({ debuggerTransport: fakeUnlisted.port, policy });
    await expect(resolverUnlisted.verifyScreenshotFramePolicy(1403)).resolves.toEqual({
      attachmentGeneration: "1",
    });
    expect(resolverUnlisted.hasExplicitlyBlockedFrames(1403)).toBe(false);
    resolverUnlisted.dispose();
  });

  it("M4: acquires and releases overlaySuppressor around coordinate readText DOM.getNodeForLocation", async () => {
    const events: string[] = [];
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { clientWidth: 800, clientHeight: 600, pageX: 0, pageY: 0, scale: 1 } };
      }
      if (method === "DOM.getNodeForLocation") {
        events.push("hit-test");
        return { frameId: "root", backendNodeId: 55 };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-55" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: "hello" } };
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      overlaySuppressor: {
        acquire: async () => {
          events.push("acquire");
          return () => events.push("release");
        },
      },
    });
    const out = await resolver.readText(1404, "1", {
      target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
    });
    expect(out.content.content).toBe("hello");
    expect(events).toEqual(["acquire", "hit-test", "release"]);
    resolver.dispose();
  });

  it("M4-R2: captureSnapshot redacts url, title, content, and ref names while preserving provenance boundary and truncation", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const secretUrl = `${ORIGIN_A}/cb?access_token=TOK_SECRET_123`;
    const secretTitle = `Dashboard token=TITLE_SECRET_456 ${"x".repeat(3000)}`;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: secretUrl } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: secretUrl, title: secretTitle } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "n1",
              role: { value: "button" },
              name: { value: "Copy key=REF_SECRET_789" },
              frameId: "root",
              backendDOMNodeId: 901,
            },
          ],
        };
      }
      return {};
    });

    const mask = (s: string) =>
      s.replace(/TOK_SECRET_123|TITLE_SECRET_456|REF_SECRET_789/g, "[REDACTED]");
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      randomHex: () => "0123456789abcdef",
      redactor: {
        redactUrl: mask,
        redactText: mask,
        redactUntrusted: (c) => ({ ...c, content: mask(c.content) }),
      },
    });

    const { snapshot } = await resolver.captureSnapshot(1405, "1");
    expect(snapshot.url).not.toContain("TOK_SECRET_123");
    expect(snapshot.url).toContain("[REDACTED]");
    expect(snapshot.title).not.toContain("TITLE_SECRET_456");
    expect(snapshot.title).toContain("[REDACTED]");
    expect(snapshot.titleTruncated).toBe(true);
    expect(snapshot.content.boundary).toBe("agy-untrusted-0123456789abcdef");
    expect(snapshot.content.content).not.toContain("REF_SECRET_789");
    expect(snapshot.content.content).toContain("[REDACTED]");
    expect(snapshot.refs[0]?.name?.boundary).toBe("agy-untrusted-0123456789abcdef");
    expect(snapshot.refs[0]?.name?.content).not.toContain("REF_SECRET_789");
    expect(snapshot.refs[0]?.name?.content).toContain("[REDACTED]");
    resolver.dispose();
  });

  it("M4-R3: evaluateTextPredicate redacts secrets in matchedSnippet", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "Runtime.evaluate") {
        return {
          result: {
            value: { matched: true, snippet: "Token Bearer SECRET_WAIT_TOK ok", contextComplete: true },
          },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      randomHex: () => "fedcba9876543210",
      redactor: {
        redactUrl: (u) => u,
        redactText: (s) => s.replace(/SECRET_WAIT_TOK/g, "[REDACTED]"),
        redactUntrusted: (c) => ({
          ...c,
          content: c.content.replace(/SECRET_WAIT_TOK/g, "[REDACTED]"),
        }),
      },
    });
    await resolver.ensureTabPrepared(1406, undefined, { physicalAttachId: "phys-1406" });
    const res = await resolver.evaluateTextPredicate(1406, "1", "Token");
    expect(res.matched).toBe(true);
    expect(res.matchedSnippet?.boundary).toBe("agy-untrusted-fedcba9876543210");
    expect(res.matchedSnippet?.content).not.toContain("SECRET_WAIT_TOK");
    expect(res.matchedSnippet?.content).toContain("[REDACTED]");
    resolver.dispose();
  });

  it("M4-R4: evaluateTextPredicate redacts wider context before cropping so distant secret keys still mask values", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const secretVal = "secret_value_0123456789abcdef0123456789abcdef_ready";
    const fullLine = `prefix password=${secretVal} suffix`;
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 10 };
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        expect(expr).toContain("matchOffset");
        // Simulate page returning the wider context window + matchOffset for "ready" (35+ chars after "password=").
        const needle = "ready";
        const matchOffset = fullLine.indexOf(needle);
        return {
          result: {
            value: {
              matched: true,
              snippet: fullLine,
              matchOffset,
              matchLength: needle.length,
              contextComplete: true,
            },
          },
        };
      }
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      randomHex: () => "0123456789abcdef",
      redactor: defaultRedactor,
    });
    await resolver.ensureTabPrepared(1407, undefined, { physicalAttachId: "phys-1407" });
    const res = await resolver.evaluateTextPredicate(1407, "1", "ready");
    expect(res.matched).toBe(true);
    expect(res.matchedSnippet?.boundary).toBe("agy-untrusted-0123456789abcdef");
    expect(res.matchedSnippet?.content).not.toContain("secret_value_");
    expect(res.matchedSnippet?.content).not.toContain("0123456789abcdef");
    expect(res.matchedSnippet?.content).toContain("password=[REDACTED]");
    resolver.dispose();
  });

  it("M4-R5: evaluates real generated expression with complete-line expansion, fail-closed omission, exact span cropping, and multiline JSON redaction", async () => {
    const runExpr = async (pageText: string, needle: string, tabId: number) => {
      const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
      const fake = createFakeCdpPort((_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          const value = runInNewContext(expr, {
            document: { body: { innerText: pageText } },
          });
          return { result: { value } };
        }
        return {};
      });
      const resolver = new TargetResolver({
        debuggerTransport: fake.port,
        policy,
        randomHex: () => "abcdef0123456789",
        redactor: defaultRedactor,
      });
      await resolver.ensureTabPrepared(tabId, undefined, { physicalAttachId: `phys-${tabId}` });
      try {
        return await resolver.evaluateTextPredicate(tabId, "1", needle);
      } finally {
        resolver.dispose();
      }
    };

    // 1. 600-char synthetic password + " ready": zero password chars leaked.
    const pw600 = "P".repeat(600);
    const r600 = await runExpr(`start password=${pw600} ready end`, "ready", 1408);
    expect(r600.matched).toBe(true);
    expect(r600.matchedSnippet?.content).toContain("password=[REDACTED]");
    expect(r600.matchedSnippet?.content).toContain("ready");
    expect(r600.matchedSnippet?.content).not.toContain("PPPP");

    // 2. >2048-char password + " ready": fails closed (contextComplete: false -> matchedSnippet undefined).
    const pwLong = "Q".repeat(2100);
    const rLong = await runExpr(`password=${pwLong} ready`, "ready", 1409);
    expect(rLong.evaluationComplete).toBe(true);
    expect(rLong.matched).toBe(true);
    expect(rLong.matchedSnippet).toBeUndefined();

    // 3. Repeated "ready" after a long secret: crops around the matched occurrence (first match here).
    const repeatedText = `${"alpha ".repeat(15)}password=${"S".repeat(200)} ready_tag ${"beta ".repeat(15)}ready_other`;
    const rRepeat = await runExpr(repeatedText, "ready_tag", 1410);
    expect(rRepeat.matched).toBe(true);
    expect(rRepeat.matchedSnippet?.content).toContain("ready_tag");
    expect(rRepeat.matchedSnippet?.content).not.toContain("SSSS");
    expect(rRepeat.matchedSnippet?.content).not.toContain("ready_other");

    // 4. Match inside a redacted secret: crops around [REDACTED] without slicing the token.
    const insideText = `${"prefix_pad ".repeat(12)}password=${"X".repeat(300)}FINDME${"Y".repeat(300)} ${"suffix_pad ".repeat(12)}`;
    const rInside = await runExpr(insideText, "FINDME", 1411);
    expect(rInside.matched).toBe(true);
    expect(rInside.matchedSnippet?.content).toContain("[REDACTED]");
    expect(rInside.matchedSnippet?.content).not.toContain("FINDME");
    expect(rInside.matchedSnippet?.content).not.toContain("XXXX");
    expect(rInside.matchedSnippet?.content).not.toContain("YYYY");
    expect(rInside.matchedSnippet?.content).not.toMatch(/\[REDACTE(?!D\])/);

    // 5. Multiline JSON "password":\n"secret... ready" expands to preceding line and masks value.
    const multiJson = `{\n  "password":\n  "secret_token_${"Z".repeat(80)}_ready"\n}`;
    const rJson = await runExpr(multiJson, "ready", 1412);
    expect(rJson.matched).toBe(true);
    expect(rJson.matchedSnippet?.content).toContain('"password"');
    expect(rJson.matchedSnippet?.content).toContain("[REDACTED]");
    expect(rJson.matchedSnippet?.content).not.toContain("secret_token_");
    expect(rJson.matchedSnippet?.content).not.toContain("ZZZZ");
  });

  it("M4-R6: handles 3-line and colon-on-line-2 JSON, indented headers, and mask-safe <=512-byte truncation with post-truncation re-redaction", async () => {
    const runExpr = async (
      pageText: string,
      needle: string,
      tabId: number,
      redactor = defaultRedactor,
    ) => {
      const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
      const fake = createFakeCdpPort((_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 16 };
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          const value = runInNewContext(expr, {
            document: { body: { innerText: pageText } },
          });
          return { result: { value } };
        }
        return {};
      });
      const resolver = new TargetResolver({
        debuggerTransport: fake.port,
        policy,
        randomHex: () => "0123456789abcdef",
        redactor,
      });
      await resolver.ensureTabPrepared(tabId, undefined, { physicalAttachId: `phys-${tabId}` });
      try {
        return await resolver.evaluateTextPredicate(tabId, "1", needle);
      } finally {
        resolver.dispose();
      }
    };

    // 1. 3-line JSON: "password"\n:\n"secret ready"
    const json3Line = '{\n  "password"\n:\n"secret_3line_val ready"\n}';
    const r3 = await runExpr(json3Line, "ready", 1413);
    expect(r3.matched).toBe(true);
    expect(r3.matchedSnippet?.content).toContain('"password"');
    expect(r3.matchedSnippet?.content).toContain("[REDACTED]");
    expect(r3.matchedSnippet?.content).not.toContain("secret_3line_val");

    // 2. 2-line colon-on-line-2 JSON: "password"\n: "secret ready"
    const jsonColonLine2 = '{\n  "password"\n: "secret_colon2_val ready"\n}';
    const r2 = await runExpr(jsonColonLine2, "ready", 1414);
    expect(r2.matched).toBe(true);
    expect(r2.matchedSnippet?.content).toContain('"password"');
    expect(r2.matchedSnippet?.content).toContain("[REDACTED]");
    expect(r2.matchedSnippet?.content).not.toContain("secret_colon2_val");

    // 3. Spaced 3-line JSON: "password"  \n  :  \n  "secret ready"
    const jsonSpaced = '{\n  "password"  \n  :  \n  "secret_spaced_val ready"\n}';
    const rSpaced = await runExpr(jsonSpaced, "ready", 1415);
    expect(rSpaced.matched).toBe(true);
    expect(rSpaced.matchedSnippet?.content).toContain('"password"');
    expect(rSpaced.matchedSnippet?.content).toContain("[REDACTED]");
    expect(rSpaced.matchedSnippet?.content).not.toContain("secret_spaced_val");

    // 4. Indented header following ordinary text
    const indentedHeader = "hello\n  authorization: secret_val ready";
    const rHdr = await runExpr(indentedHeader, "ready", 1416);
    expect(rHdr.matched).toBe(true);
    expect(rHdr.matchedSnippet?.content).toContain("authorization: [REDACTED]");
    expect(rHdr.matchedSnippet?.content).not.toContain("secret_val");

    // 5. 500-char needle + [REDACTED] truncates cleanly to <= 512 bytes with zero partial [RED fragments
    const needle500 = `N${"k".repeat(498)}Z`;
    const longWithMask = `token=abc12345 ${needle500} token=xyz98765`;
    const rTrunc = await runExpr(longWithMask, needle500, 1417);
    expect(rTrunc.matched).toBe(true);
    if (rTrunc.matchedSnippet) {
      expect(utf8ByteLength(rTrunc.matchedSnippet.content)).toBeLessThanOrEqual(512);
      expect(rTrunc.matchedSnippet.content).not.toContain("abc12345");
      expect(rTrunc.matchedSnippet.content).not.toContain("xyz98765");
      expect(rTrunc.matchedSnippet.content).not.toMatch(/\[R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?$/);
      expect(rTrunc.truncated).toBe(true);
    }

    // 6. Post-truncation re-redaction expanding unclosed quoted secret stays <= 512 bytes and mask-safe
    const needleQuoted = `M${"q".repeat(498)}Q`;
    const unclosedAfterTrunc = `${needleQuoted} token="s_tail_secret_12345"`;
    const rReredact = await runExpr(unclosedAfterTrunc, needleQuoted, 1418);
    expect(rReredact.matched).toBe(true);
    if (rReredact.matchedSnippet) {
      expect(utf8ByteLength(rReredact.matchedSnippet.content)).toBeLessThanOrEqual(512);
      expect(rReredact.matchedSnippet.content).not.toContain("s_tail_secret_12345");
      expect(rReredact.matchedSnippet.content).not.toMatch(/\[R(?:E(?:D(?:A(?:C(?:T(?:E(?:D)?)?)?)?)?)?)?$/);
    }

    // 7. Non-idempotent redactor after 2 passes fails closed by omitting matchedSnippet
    let toggle = 0;
    const unstableRedactor = {
      ...defaultRedactor,
      redactUrl: (u: string) => u,
      redactText: (s: string) => {
        if (s.includes("EXPAND")) {
          toggle += 1;
          return `${s}[EXPAND${toggle}]`;
        }
        return s;
      },
      redactTextWithSpan: (s: string, start: number, end: number) => ({
        text: s,
        spanStart: start,
        spanEnd: end,
        spanRedacted: false,
      }),
      redactUntrusted: (c: { origin: string; boundary: string; content: string }) => c,
    };
    const rFailClosed = await runExpr(`hello EXPAND world`, "EXPAND", 1419, unstableRedactor);
    expect(rFailClosed.evaluationComplete).toBe(true);
    expect(rFailClosed.matched).toBe(true);
    expect(rFailClosed.matchedSnippet).toBeUndefined();
  });

  it("M4-R7: buildTextWaitExpression handles blank-line, unicode whitespace, and multiline JSON needles matching redactText", async () => {
    const evalDirect = (pageText: string, needle: string) =>
      runInNewContext(buildTextWaitExpression(needle), {
        document: { body: { innerText: pageText } },
      }) as {
        matched: boolean;
        snippet: string;
        matchOffset?: number;
        matchLength?: number;
        contextComplete?: boolean;
      };

    const runExpr = async (pageText: string, needle: string, tabId: number) => {
      const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
      const fake = createFakeCdpPort((_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 17 };
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          const value = runInNewContext(expr, {
            document: { body: { innerText: pageText } },
          });
          return { result: { value } };
        }
        return {};
      });
      const resolver = new TargetResolver({
        debuggerTransport: fake.port,
        policy,
        randomHex: () => "0123456789abcdef",
        redactor: defaultRedactor,
      });
      await resolver.ensureTabPrepared(tabId, undefined, { physicalAttachId: `phys-${tabId}` });
      try {
        return await resolver.evaluateTextPredicate(tabId, "1", needle);
      } finally {
        resolver.dispose();
      }
    };

    const cases = [
      {
        tabId: 1420,
        pageText: '{"password"\n\n:\n"sample ready"}',
        needle: "\n:\n",
        forbidden: "sample ready",
      },
      {
        tabId: 1421,
        pageText: '"password"\n\u00A0: "secret ready"',
        needle: "ready",
        forbidden: "secret",
      },
      {
        tabId: 1422,
        pageText: '"password"\n\f: "secret ready"',
        needle: "ready",
        forbidden: "secret",
      },
      {
        tabId: 1423,
        pageText: '"password":\n\n"secret ready"',
        needle: '\n"secret',
        forbidden: "secret",
      },
    ];

    for (const c of cases) {
      const fullRedacted = defaultRedactor.redactText(c.pageText);
      expect(fullRedacted).not.toContain(c.forbidden);
      expect(fullRedacted).toContain("[REDACTED]");

      const direct = evalDirect(c.pageText, c.needle);
      expect(direct.matched).toBe(true);
      expect(direct.contextComplete).toBe(true);
      const directRedacted = defaultRedactor.redactText(direct.snippet);
      expect(directRedacted).toBe(fullRedacted);
      expect(directRedacted).not.toContain(c.forbidden);
      expect(directRedacted).toContain("[REDACTED]");

      const pred = await runExpr(c.pageText, c.needle, c.tabId);
      expect(pred.evaluationComplete).toBe(true);
      expect(pred.matched).toBe(true);
      expect(pred.matchedSnippet?.content).toBe(fullRedacted);
      expect(pred.matchedSnippet?.content).not.toContain(c.forbidden);
      expect(pred.matchedSnippet?.content).toContain("[REDACTED]");
    }
  });

  it("M4-R8: buildTextWaitExpression expands across chained split-line JSON and omits snippet beyond maxLineExpand", async () => {
    const evalDirect = (pageText: string, needle: string) =>
      runInNewContext(buildTextWaitExpression(needle), {
        document: { body: { innerText: pageText } },
      }) as {
        matched: boolean;
        snippet: string;
        contextComplete?: boolean;
      };

    const runExpr = async (pageText: string, needle: string, tabId: number) => {
      const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
      const fake = createFakeCdpPort((_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/page` } } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 18 };
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          const value = runInNewContext(expr, {
            document: { body: { innerText: pageText } },
          });
          return { result: { value } };
        }
        return {};
      });
      const resolver = new TargetResolver({
        debuggerTransport: fake.port,
        policy,
        randomHex: () => "0123456789abcdef",
        redactor: defaultRedactor,
      });
      await resolver.ensureTabPrepared(tabId, undefined, { physicalAttachId: `phys-${tabId}` });
      try {
        return await resolver.evaluateTextPredicate(tabId, "1", needle);
      } finally {
        resolver.dispose();
      }
    };

    const chained = '{"password":\n"SECRET_1", "status":\n"ready"}';
    const fullRedacted = defaultRedactor.redactText(chained);
    expect(fullRedacted).not.toContain("SECRET_1");
    expect(fullRedacted).toContain("[REDACTED]");

    const directChained = evalDirect(chained, "ready");
    expect(directChained.matched).toBe(true);
    expect(directChained.contextComplete).toBe(true);
    expect(directChained.snippet).toBe(chained);
    const predChained = await runExpr(chained, "ready", 1424);
    expect(predChained.evaluationComplete).toBe(true);
    expect(predChained.matched).toBe(true);
    expect(predChained.matchedSnippet?.content).toBe(fullRedacted);
    expect(predChained.matchedSnippet?.content).not.toContain("SECRET_1");
    expect(predChained.matchedSnippet?.content).toContain("[REDACTED]");

    const overLimit = `{"password":\n"${"A".repeat(2060)}", "status":\n"ready"}`;
    const directOver = evalDirect(overLimit, "ready");
    expect(directOver.matched).toBe(true);
    expect(directOver.contextComplete).toBe(false);
    expect(directOver.snippet).toBe("");
    const predOver = await runExpr(overLimit, "ready", 1425);
    expect(predOver.evaluationComplete).toBe(true);
    expect(predOver.matched).toBe(true);
    expect(predOver.matchedSnippet).toBeUndefined();
  });

  it("M2-OPT1: flattens LayoutTable*, prunes bullet ListMarkers and duplicate StaticText, preserves Abbr/svg/numbered markers", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/table` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/table`, title: "Table" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIV",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 5002,
                        nodeType: 1,
                        nodeName: "SPAN",
                        attributes: ["role", "button"],
                        children: [{ nodeId: 5, nodeType: 3, nodeValue: "Save" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "root-ax",
              role: { value: "RootWebArea" },
              name: { value: "Table" },
              childIds: ["lt", "lt-named-svg", "btn", "li-bullet", "li-marker-btn", "li-num", "li-dash", "li-plus", "li-star", "abbr-cell", "svg-cell"],
            },
            { nodeId: "lt", role: { value: "LayoutTable" }, name: { value: "" }, childIds: ["ltr"] },
            { nodeId: "ltr", role: { value: "LayoutTableRow" }, name: { value: "" }, childIds: ["ltc"] },
            { nodeId: "ltc", role: { value: "LayoutTableCell" }, name: { value: "Flat cell text" }, childIds: ["lt-text"] },
            { nodeId: "lt-text", role: { value: "StaticText" }, name: { value: "Flat cell text" } },
            { nodeId: "btn", role: { value: "button" }, name: { value: "Save" }, backendDOMNodeId: 5001, childIds: ["btn-w"] },
            { nodeId: "btn-w", ignored: true, role: { value: "generic" }, childIds: ["btn-t"] },
            { nodeId: "btn-t", role: { value: "StaticText" }, name: { value: "Save" }, backendDOMNodeId: 5002 },
            { nodeId: "li-bullet", role: { value: "listitem" }, name: { value: "Bullet item" }, childIds: ["m-bullet", "t-bullet"] },
            { nodeId: "m-bullet", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["m-bullet-st"] },
            { nodeId: "m-bullet-st", role: { value: "StaticText" }, name: { value: "\u2022 " } },
            { nodeId: "t-bullet", role: { value: "StaticText" }, name: { value: "Bullet item" } },
            { nodeId: "li-marker-btn", role: { value: "listitem" }, name: { value: "Action item" }, childIds: ["m-btn-wrap", "t-action"] },
            { nodeId: "m-btn-wrap", role: { value: "ListMarker" }, name: { value: "\u2022" }, childIds: ["m-inner-btn"] },
            { nodeId: "m-inner-btn", role: { value: "button" }, name: { value: "Marker Action" }, backendDOMNodeId: 5003 },
            { nodeId: "t-action", role: { value: "StaticText" }, name: { value: "Action item" } },
            { nodeId: "lt-named-svg", role: { value: "LayoutTableCell" }, name: { value: "Approved" }, childIds: ["lt-unnamed-svg"] },
            { nodeId: "lt-unnamed-svg", role: { value: "img" }, name: { value: "" } },
            { nodeId: "li-num", role: { value: "listitem" }, name: { value: "First" }, childIds: ["m-num", "t-num"] },
            { nodeId: "m-num", role: { value: "ListMarker" }, name: { value: "1." } },
            { nodeId: "t-num", role: { value: "StaticText" }, name: { value: "First" } },
            { nodeId: "li-dash", role: { value: "listitem" }, name: { value: "Dash" }, childIds: ["m-dash"] },
            { nodeId: "m-dash", role: { value: "ListMarker" }, name: { value: "-" } },
            { nodeId: "li-plus", role: { value: "listitem" }, name: { value: "Plus" }, childIds: ["m-plus"] },
            { nodeId: "m-plus", role: { value: "ListMarker" }, name: { value: "+" } },
            { nodeId: "li-star", role: { value: "listitem" }, name: { value: "Star" }, childIds: ["m-star"] },
            { nodeId: "m-star", role: { value: "ListMarker" }, name: { value: "*" } },
            { nodeId: "abbr-cell", role: { value: "cell" }, name: { value: "HTML" }, childIds: ["abbr"] },
            { nodeId: "abbr", role: { value: "Abbr" }, name: { value: "HyperText Markup Language" } },
            { nodeId: "svg-cell", role: { value: "cell" }, name: { value: "Approved" }, childIds: ["svg-img"] },
            { nodeId: "svg-img", role: { value: "img" }, name: { value: "Check" } },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 10, 110, 10, 110, 40, 10, 40], width: 100, height: 30 } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(1430, "1");
    const text = snapshot.content.content;
    expect(text).not.toContain('LayoutTable "');
    expect(text).not.toContain('LayoutTableRow');
    expect(text).not.toContain('LayoutTableCell "Flat cell text"');
    expect(text).toContain('LayoutTableCell "Approved"');
    expect(text).toContain('StaticText "Flat cell text"');
    expect(text).toContain('[@e1] button "Save"');
    expect(text).not.toContain('StaticText "Save"');
    expect(text).not.toContain("[shadow]");
    expect(text).toContain('listitem "Bullet item"\n  [');
    expect(text).not.toContain('StaticText "Bullet item"');
    expect(text).toContain('listitem "Action item"\n    ListMarker "\u2022"\n      [@e4] button "Marker Action"');
    expect(text).toContain('ListMarker "1."');
    expect(text).toContain('ListMarker "-"');
    expect(text).toContain('ListMarker "+"');
    expect(text).toContain('ListMarker "*"');
    expect(text).toContain('Abbr "HyperText Markup Language"');
    expect(text).toContain('img "Check"');
    resolver.dispose();
  });

  it("M2-OPT2: caps inline StaticText at 160 chars mask-safely and prioritizes modal/focused nodes on inlineFallbackInteractive", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const longText = `${"a".repeat(156)}SECRET_TOK${"b".repeat(40)}`;
    const linkCount = 40;
    let axCalls = 0;
    let domCalls = 0;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/modal` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/modal`, title: "Modal" } } };
      }
      if (method === "DOM.getDocument") {
        domCalls += 1;
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        axCalls += 1;
        const nodes: Array<Record<string, unknown>> = [
          {
            nodeId: "root-ax",
            role: { value: "RootWebArea" },
            name: { value: "Modal" },
            childIds: [
              "long-t",
              ...Array.from({ length: linkCount }, (_, i) => `lnk-${i}`),
              "dlg",
            ],
          },
          { nodeId: "long-t", role: { value: "StaticText" }, name: { value: longText } },
        ];
        for (let i = 0; i < linkCount; i += 1) {
          nodes.push({
            nodeId: `lnk-${i}`,
            role: { value: "link" },
            name: { value: `Navigation Link Number ${i} ${"z".repeat(20)}` },
            backendDOMNodeId: 6000 + i,
          });
        }
        nodes.push(
          {
            nodeId: "dlg",
            role: { value: "dialog" },
            name: { value: "Confirm Delete" },
            childIds: ["dlg-btn"],
          },
          {
            nodeId: "dlg-btn",
            role: { value: "button" },
            name: { value: "Confirm" },
            backendDOMNodeId: 6999,
            properties: [{ name: "focused", value: { value: true } }],
          },
        );
        return { nodes };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactText: (s) => s.replace("SECRET_TOK", "[REDACTED]"),
        redactUntrusted: (c) => c,
        redactUrl: (u) => u,
      },
    });

    // Standalone snapshot without maxStaticTextChars keeps full text.
    const full = await resolver.captureSnapshot(1431, "1", { compact: true });
    expect(full.snapshot.content.content).toContain(`[REDACTED]${"b".repeat(40)}`);
    expect(full.snapshot.truncated).toBe(false);

    // Inline cap triggers mask-safe truncation + truncated: true.
    const capped = await resolver.captureSnapshot(1431, "1", {
      compact: true,
      maxStaticTextChars: 160,
    });
    expect(capped.snapshot.truncated).toBe(true);
    expect(capped.snapshot.content.content).toContain(`${"a".repeat(156)}\u2026`);
    expect(capped.snapshot.content.content).not.toContain("[RED\u2026");

    // Inline fallback rebuilds from cached AX nodes (zero extra CDP) with dialog first.
    const preAxCalls = axCalls;
    const preDomCalls = domCalls;
    const fallback = await resolver.captureSnapshot(1431, "1", {
      compact: true,
      maxStaticTextChars: 160,
      maxSerializedContentBytes: 500,
      inlineFallbackInteractive: true,
    });
    expect(axCalls - preAxCalls).toBe(1);
    expect(domCalls - preDomCalls).toBe(1);
    expect(fallback.snapshot.truncated).toBe(true);
    const fbContent = fallback.snapshot.content.content;
    const confirmIdx = fbContent.indexOf('button "Confirm"');
    const link0Idx = fbContent.indexOf("Navigation Link Number 0");
    expect(confirmIdx).toBeGreaterThan(-1);
    expect(confirmIdx).toBeLessThan(link0Idx === -1 ? Number.MAX_SAFE_INTEGER : link0Idx);
    // Every visibleRef matches an @eN token inside content.content.
    for (const entry of fallback.visibleRefs) {
      expect(fbContent).toContain(`[${entry.ref}]`);
    }
    const maxPriorRef = Math.max(
      ...capped.visibleRefs.map((e) => Number.parseInt(e.ref.slice(2), 10)),
    );
    const minFallbackRef = Math.min(
      ...fallback.visibleRefs.map((e) => Number.parseInt(e.ref.slice(2), 10)),
    );
    expect(minFallbackRef).toBeGreaterThan(maxPriorRef);
    resolver.dispose();
  });

  it("M2-OPT4d: hasPublishedRefsForDoc checks non-empty map and root DOM/AX/meta dispatch concurrently", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const dispatchOrder: string[] = [];
    let releaseMeta!: () => void;
    const metaGate = new Promise<void>((r) => {
      releaseMeta = r;
    });
    let domStarted = false;
    let axStarted = false;
    let includeButton = false;

    const fake = createFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/p` } } };
      }
      if (method === "DOM.getDocument") {
        domStarted = true;
        dispatchOrder.push("DOM.getDocument");
        await metaGate;
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        axStarted = true;
        dispatchOrder.push("Accessibility.getFullAXTree");
        await metaGate;
        return {
          nodes: includeButton
            ? [{ nodeId: "b1", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 7001 }]
            : [{ nodeId: "r1", role: { value: "RootWebArea" }, name: { value: "Empty" } }],
        };
      }
      if (method === "Runtime.evaluate") {
        dispatchOrder.push("Runtime.evaluate");
        expect(domStarted).toBe(true);
        expect(axStarted).toBe(true);
        releaseMeta();
        return { result: { value: { url: `${ORIGIN_A}/p`, title: "P" } } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    expect(resolver.hasPublishedRefsForDoc(1432, "1")).toBe(false);

    // Empty ref map published -> still false.
    await resolver.captureSnapshot(1432, "1", { compact: true });
    expect(resolver.hasPublishedRefsForDoc(1432, "1")).toBe(false);
    expect(dispatchOrder).toEqual(["DOM.getDocument", "Accessibility.getFullAXTree", "Runtime.evaluate"]);

    // Non-empty ref map published -> true.
    includeButton = true;
    await resolver.captureSnapshot(1432, "1", { compact: true });
    expect(resolver.hasPublishedRefsForDoc(1432, "1")).toBe(true);
    expect(resolver.hasPublishedRefsForDoc(1432, "2")).toBe(false);
    resolver.dispose();
  });

  it("M2-OPT6b: refreshRefBoxes runs with bounded concurrency (8), preserves input order, and stops scheduling on abort", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let inFlight = 0;
    let peakInFlight = 0;
    const total = 12;
    const abortCtrl = new AbortController();
    let abortOnBox = false;
    let startedAfterAbort = 0;

    const fake = createFakeCdpPort(async (_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/boxes` } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/boxes`, title: "Boxes" } } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: Array.from({ length: total }, (_, i) => ({
            nodeId: `n-${i}`,
            role: { value: "button" },
            name: { value: `Btn ${i}` },
            backendDOMNodeId: 8000 + i,
          })),
        };
      }
      if (method === "DOM.getBoxModel") {
        if (abortCtrl.signal.aborted) startedAfterAbort += 1;
        const bid = Number(params?.backendNodeId ?? 0);
        const idx = bid - 8000;
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        try {
          if (abortOnBox && idx === 0) {
            abortCtrl.abort();
          }
          // Reverse completion delay so input index ordering is actively tested.
          await new Promise((r) => setTimeout(r, (total - idx) * 2));
          return {
            model: {
              content: [idx * 10, 0, idx * 10 + 50, 0, idx * 10 + 50, 20, idx * 10, 20],
              width: 50,
              height: 20,
            },
          };
        } finally {
          inFlight -= 1;
        }
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const captured = await resolver.captureSnapshot(1433, "1", { compact: true });
    expect(captured.visibleRefs).toHaveLength(total);

    peakInFlight = 0;
    const refreshed = await resolver.refreshRefBoxes(1433, "1", captured.visibleRefs);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(refreshed.map((e) => e.ref)).toEqual(captured.visibleRefs.map((e) => e.ref));
    for (let i = 0; i < total; i += 1) {
      expect(refreshed[i]?.boundingBox?.x).toBe(i * 10);
    }

    abortOnBox = true;
    await expect(
      resolver.refreshRefBoxes(1433, "1", captured.visibleRefs, abortCtrl.signal),
    ).rejects.toThrow();
    expect(startedAfterAbort).toBe(0);
    resolver.dispose();
  });

  it("M2-FIX: focused RootWebArea/container, nodeBudgetExhausted, and maxDepth work in inline fallback", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const linkCount = 410;
    let useFocusedContainer = false;

    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/many-links` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/many-links`, title: "Links" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        const links = Array.from({ length: linkCount }, (_, i) => ({
          nodeId: `l-${i}`,
          role: { value: "link" },
          name: { value: `L${i}` },
          backendDOMNodeId: 9000 + i,
        }));
        const nodes: Array<Record<string, unknown>> = [
          {
            nodeId: "root-ax",
            role: { value: "RootWebArea" },
            name: { value: "Links" },
            properties: [{ name: "focused", value: { value: true } }],
            childIds: useFocusedContainer ? ["reg", "dlg"] : [...links.map((l) => l.nodeId), "dlg"],
          },
          ...(useFocusedContainer
            ? [
                {
                  nodeId: "reg",
                  role: { value: "region" },
                  name: { value: "Nav" },
                  properties: [{ name: "focused", value: { value: true } }],
                  childIds: links.map((l) => l.nodeId),
                },
              ]
            : []),
          ...links,
          {
            nodeId: "dlg",
            role: { value: "dialog" },
            name: { value: "Confirm" },
            childIds: ["dlg-btn", "deep-wrap"],
          },
          {
            nodeId: "dlg-btn",
            role: { value: "button" },
            name: { value: "OK" },
            backendDOMNodeId: 9999,
          },
          {
            nodeId: "deep-wrap",
            role: { value: "dialog" },
            name: { value: "SubDialog" },
            childIds: ["deep-btn"],
          },
          {
            nodeId: "deep-btn",
            role: { value: "button" },
            name: { value: "TooDeep" },
            backendDOMNodeId: 9998,
          },
        ];
        return { nodes };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    // Case 1: Focused RootWebArea + 410 short links + trailing dialog hits nodeBudgetExhausted (maxNodes: 400).
    const res1 = await resolver.captureSnapshot(1440, "1", {
      compact: true,
      maxNodes: 400,
      inlineFallbackInteractive: true,
    });
    expect(res1.snapshot.truncated).toBe(true);
    const t1 = res1.snapshot.content.content;
    expect(t1.indexOf('dialog "Confirm"')).toBeGreaterThan(-1);
    expect(t1.indexOf('button "OK"')).toBeGreaterThan(-1);
    expect(t1.indexOf('button "OK"')).toBeLessThan(t1.indexOf('link "L0"'));

    // Case 2: Non-modal focused container does NOT prioritize its 410 descendant links over trailing dialog.
    useFocusedContainer = true;
    const res2 = await resolver.captureSnapshot(1440, "1", {
      compact: true,
      maxNodes: 400,
      inlineFallbackInteractive: true,
    });
    const t2 = res2.snapshot.content.content;
    expect(t2.indexOf('dialog "Confirm"')).toBeGreaterThan(-1);
    expect(t2.indexOf('button "OK"')).toBeLessThan(t2.indexOf('link "L0"'));

    // Case 3: maxDepth enforced in fallback (410 depth-1 links trigger nodeBudgetExhausted;
    // in fallback: Confirm=0, OK=1, SubDialog=1, TooDeep=2 > maxDepth 1 -> dropped).
    useFocusedContainer = false;
    const res3 = await resolver.captureSnapshot(1440, "1", {
      compact: true,
      maxNodes: 400,
      maxDepth: 1,
      inlineFallbackInteractive: true,
    });
    expect(res3.snapshot.truncated).toBe(true);
    const t3 = res3.snapshot.content.content;
    expect(t3).toContain('dialog "Confirm"');
    expect(t3).toContain('button "OK"');
    expect(t3.indexOf('button "OK"')).toBeLessThan(t3.indexOf('link "L0"'));
    expect(t3).not.toContain('button "TooDeep"');
    resolver.dispose();
  });

  it("M2-FIX: interleaved 2-frame fallback re-emits accurate frame headers across pass switches", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/host` },
            childFrames: [{ frame: { id: "child-1", parentId: "root", url: `${ORIGIN_A}/embed` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/host`, title: "Host" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "child-1") {
          return {
            nodes: [
              { nodeId: "c-root", role: { value: "RootWebArea" }, name: { value: "Embed" }, childIds: ["c-dlg"] },
              { nodeId: "c-dlg", role: { value: "dialog" }, name: { value: "Child Dialog" }, childIds: ["c-btn"] },
              { nodeId: "c-btn", role: { value: "button" }, name: { value: "Child OK" }, backendDOMNodeId: 7101 },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "r-root", role: { value: "RootWebArea" }, name: { value: "Host" }, childIds: ["r-pad", "r-link", "r-dlg"] },
            { nodeId: "r-pad", role: { value: "StaticText" }, name: { value: "Overflow filler ".repeat(8) } },
            { nodeId: "r-link", role: { value: "link" }, name: { value: "Root Link" }, backendDOMNodeId: 7001 },
            { nodeId: "r-dlg", role: { value: "dialog" }, name: { value: "Root Dialog" }, childIds: ["r-btn"] },
            { nodeId: "r-btn", role: { value: "button" }, name: { value: "Root OK" }, backendDOMNodeId: 7002 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1441, "1", {
      compact: true,
      maxSerializedContentBytes: 350,
      inlineFallbackInteractive: true,
    });
    expect(res.snapshot.truncated).toBe(true);
    const outLines = res.snapshot.content.content.split("\n");
    const rootHeaderCount = outLines.filter((l) => l.includes('# frame "root"')).length;
    expect(rootHeaderCount).toBe(2);
    expect(res.snapshot.content.content.indexOf('button "Root OK"')).toBeLessThan(
      res.snapshot.content.content.indexOf('link "Root Link"'),
    );
    let currentFrame: string | null = null;
    const nodeFrameByLabel = new Map<string, string>();
    for (const line of outLines) {
      const m = line.match(/# frame "([^"]+)" origin=(\S+)/);
      if (m) {
        currentFrame = m[1]!;
        expect(m[2]).toBe(ORIGIN_A);
        continue;
      }
      if (line.includes('dialog "Root Dialog"')) nodeFrameByLabel.set("Root Dialog", currentFrame ?? "");
      if (line.includes('button "Root OK"')) nodeFrameByLabel.set("Root OK", currentFrame ?? "");
      if (line.includes('dialog "Child Dialog"')) nodeFrameByLabel.set("Child Dialog", currentFrame ?? "");
      if (line.includes('button "Child OK"')) nodeFrameByLabel.set("Child OK", currentFrame ?? "");
      if (line.includes('link "Root Link"')) nodeFrameByLabel.set("Root Link", currentFrame ?? "");
    }
    expect(nodeFrameByLabel.get("Root Dialog")).toBe("root");
    expect(nodeFrameByLabel.get("Root OK")).toBe("root");
    expect(nodeFrameByLabel.get("Child Dialog")).toBe("child-1");
    expect(nodeFrameByLabel.get("Child OK")).toBe("child-1");
    expect(nodeFrameByLabel.get("Root Link")).toBe("root");
    resolver.dispose();
  });

  it("M2-FIX: retains original bounded snapshot on text-only page hitting byte/node cap with inlineFallbackInteractive", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/article` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/article`, title: "Article" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        const paras = Array.from({ length: 30 }, (_, i) => ({
          nodeId: `p-${i}`,
          role: { value: "StaticText" },
          name: { value: `Paragraph ${i} ${"word ".repeat(15)}` },
        }));
        return {
          nodes: [
            { nodeId: "root-ax", role: { value: "RootWebArea" }, name: { value: "Article" }, childIds: paras.map((p) => p.nodeId) },
            ...paras,
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    const byteCapped = await resolver.captureSnapshot(1442, "1", {
      compact: true,
      maxSerializedContentBytes: 300,
      inlineFallbackInteractive: true,
    });
    expect(byteCapped.snapshot.truncated).toBe(true);
    expect(byteCapped.snapshot.nodeCount).toBeGreaterThan(0);
    expect(byteCapped.snapshot.content.content).toContain("Paragraph 0");

    const nodeCapped = await resolver.captureSnapshot(1442, "1", {
      compact: true,
      maxNodes: 5,
      inlineFallbackInteractive: true,
    });
    expect(nodeCapped.snapshot.truncated).toBe(true);
    expect(nodeCapped.snapshot.nodeCount).toBe(5);
    expect(nodeCapped.snapshot.content.content).toContain("Paragraph 0");
    resolver.dispose();
  });

  it("M2-FIX: skips oversized priority status node so trailing dialog still fits without empty frame header", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/status` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/status`, title: "Status" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Status" }, childIds: ["st", "dlg", "l1"] },
            { nodeId: "st", role: { value: "status" }, name: { value: "X".repeat(600) } },
            { nodeId: "dlg", role: { value: "dialog" }, name: { value: "Alert" }, childIds: ["btn"] },
            { nodeId: "btn", role: { value: "button" }, name: { value: "Dismiss" }, backendDOMNodeId: 7201 },
            { nodeId: "l1", role: { value: "link" }, name: { value: "Y".repeat(300) }, backendDOMNodeId: 7202 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1443, "1", {
      compact: true,
      maxSerializedContentBytes: 220,
      inlineFallbackInteractive: true,
    });
    expect(res.snapshot.truncated).toBe(true);
    const content = res.snapshot.content.content;
    expect(content).not.toContain("X".repeat(100));
    expect(content).toContain('dialog "Alert"');
    expect(content).toContain('button "Dismiss"');
    expect(content.trimEnd().split("\n").pop()).not.toMatch(/^# frame /);
    resolver.dispose();
  });

  it("OPT-1b: suppresses ancestor-covered StaticText in card links, marks seenBackendIds, and preserves uncovered siblings", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/cards` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/cards`, title: "Cards" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "BODY",
                children: [
                  {
                    nodeId: 3,
                    nodeType: 1,
                    nodeName: "DIV",
                    shadowRoots: [
                      {
                        nodeId: 4,
                        shadowRootType: "open",
                        children: [
                          {
                            nodeId: 5,
                            backendNodeId: 8003,
                            nodeType: 1,
                            nodeName: "DIV",
                            attributes: ["role", "heading"],
                            children: [
                              { nodeId: 6, nodeType: 3, nodeValue: "The root zone is the top level." },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return {
          model: {
            content: [0, 0, 200, 24, 200, 24, 0, 24],
            border: [0, 0, 200, 24, 200, 24, 0, 24],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Cards" },
              childIds: ["card", "sibling"],
            },
            {
              nodeId: "card",
              role: { value: "link" },
              name: { value: "The DNS Root Zone The root zone is the top level." },
              backendDOMNodeId: 8001,
              childIds: ["card-h", "card-p"],
            },
            {
              nodeId: "card-h",
              role: { value: "heading" },
              name: { value: "The DNS Root Zone" },
              backendDOMNodeId: 8002,
              childIds: ["card-h-t"],
            },
            {
              nodeId: "card-h-t",
              role: { value: "StaticText" },
              name: { value: "The DNS Root Zone" },
            },
            {
              nodeId: "card-p",
              role: { value: "paragraph" },
              name: { value: "" },
              childIds: ["card-t"],
            },
            {
              nodeId: "card-t",
              role: { value: "StaticText" },
              name: { value: "The root zone is the top level." },
              backendDOMNodeId: 8003,
            },
            {
              nodeId: "sibling",
              role: { value: "StaticText" },
              name: { value: "Uncovered sibling note." },
              backendDOMNodeId: 8004,
            },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const { snapshot } = await resolver.captureSnapshot(1444, "1", { compact: true });
    const text = snapshot.content.content;
    expect(text).toContain('[@e1] link "The DNS Root Zone The root zone is the top level."');
    expect(text).toContain('[@e2] heading "The DNS Root Zone"');
    expect(text).not.toContain('StaticText "The root zone is the top level."');
    expect(text).not.toContain('StaticText "The DNS Root Zone"');
    // Uncovered sibling StaticText is preserved.
    expect(text).toContain('StaticText "Uncovered sibling note."');
    // Backend node 8003 was marked seen during suppression, so shadow fallback omits it.
    expect(text).not.toContain("[shadow]");
    resolver.dispose();
  });

  it("OPT-2b: enforces exact double-escaped MCP byte budget when doubleEscapeBudget is true", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const linkNodes = Array.from({ length: 120 }, (_, i) => ({
      nodeId: `l-${i}`,
      role: { value: "link" },
      name: { value: i % 2 === 0 ? 'A "q"' : "B\\C" },
      backendDOMNodeId: 8500 + i,
    }));
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/dbl` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/dbl`, title: "Dbl" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Dbl" },
              childIds: linkNodes.map((n) => n.nodeId),
            },
            ...linkNodes,
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const limit = 1_200;
    const { snapshot, visibleRefs } = await resolver.captureSnapshot(1445, "1", {
      compact: true,
      maxSerializedContentBytes: limit,
      doubleEscapeBudget: true,
    });
    const encoder = new TextEncoder();
    const wrapMcpBytes = (text: string): number =>
      encoder.encode(
        JSON.stringify({
          content: [{ type: "text", text: JSON.stringify({ content: text }) }],
        }),
      ).byteLength;
    const actualDoubleEscaped = wrapMcpBytes(snapshot.content.content) - wrapMcpBytes("");
    expect(snapshot.truncated).toBe(true);
    expect(actualDoubleEscaped).toBeLessThanOrEqual(limit);
    // Single-line overshoot should be tiny (exact accounting, not ~1.3x pessimistic).
    expect(actualDoubleEscaped).toBeGreaterThan(limit - 100);
    const refLines = snapshot.content.content.split("\n").filter((l) => l.includes("[@e"));
    expect(refLines.length).toBe(visibleRefs.length);
    resolver.dispose();
  });

  it("v0.1.7: enforces modal control survival at maxNodes=1..2, preorder modal context, and interactiveOnly non-ref modal context", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/modal` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/modal`, title: "Modal" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Modal" }, childIds: ["bg", "bg2", "bg3", "dlg"] },
            { nodeId: "bg", role: { value: "link" }, name: { value: "Background Link One" }, backendDOMNodeId: 9101 },
            { nodeId: "bg2", role: { value: "link" }, name: { value: "Background Link Two Extra" }, backendDOMNodeId: 9104 },
            { nodeId: "bg3", role: { value: "link" }, name: { value: "Background Link Three Extra" }, backendDOMNodeId: 9105 },
            { nodeId: "dlg", role: { value: "dialog" }, name: { value: "Delete Item" }, childIds: ["h", "st", "cancel", "confirm"] },
            { nodeId: "h", role: { value: "heading" }, name: { value: "Confirm Delete" } },
            { nodeId: "st", role: { value: "StaticText" }, name: { value: "This cannot be undone." } },
            { nodeId: "cancel", role: { value: "button" }, name: { value: "Cancel" }, backendDOMNodeId: 9102 },
            {
              nodeId: "confirm",
              role: { value: "button" },
              name: { value: "Confirm" },
              backendDOMNodeId: 9103,
              properties: [{ name: "focused", value: { value: true } }],
            },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });

    // maxNodes = 1 -> focused modal control (Tier 1) survives over dialog header.
    const one = await resolver.captureSnapshot(1450, "1", {
      compact: true,
      maxNodes: 1,
      inlineFallbackInteractive: true,
    });
    expect(one.snapshot.content.content).toContain('button "Confirm"');
    expect(one.snapshot.content.content).not.toContain('dialog "Delete Item"');

    // maxNodes = 2 -> both modal controls survive (Tier 1 + Tier 2).
    const two = await resolver.captureSnapshot(1450, "1", {
      compact: true,
      maxNodes: 2,
      inlineFallbackInteractive: true,
    });
    expect(two.snapshot.content.content).toContain('button "Confirm"');
    expect(two.snapshot.content.content).toContain('button "Cancel"');

    // Full modal fallback emits Group 1 in preorder: dialog -> heading -> StaticText -> buttons before background link.
    const full = await resolver.captureSnapshot(1450, "1", {
      compact: true,
      maxNodes: 10,
      maxSerializedContentBytes: 300,
      inlineFallbackInteractive: true,
    });
    const txt = full.snapshot.content.content;
    const dlgIdx = txt.indexOf('dialog "Delete Item"');
    const hIdx = txt.indexOf('heading "Confirm Delete"');
    const stIdx = txt.indexOf('StaticText "This cannot be undone."');
    const btnIdx = txt.indexOf('button "Cancel"');
    expect(dlgIdx).toBeGreaterThan(-1);
    expect(hIdx).toBeGreaterThan(dlgIdx);
    expect(stIdx).toBeGreaterThan(hIdx);
    expect(btnIdx).toBeGreaterThan(stIdx);
    // Non-interactive modal lines must NOT have @eN refs.
    for (const line of txt.split("\n")) {
      if (line.includes("dialog ") || line.includes("heading ") || line.includes("StaticText ")) {
        expect(line).not.toContain("[@e");
      }
    }

    // interactiveOnly: true emits bounded non-ref modal context without @eN on non-interactive modal lines.
    const io = await resolver.captureSnapshot(1450, "1", {
      compact: true,
      interactiveOnly: true,
    });
    expect(io.snapshot.content.content).toContain('dialog "Delete Item"');
    expect(io.snapshot.content.content).toContain('heading "Confirm Delete"');
    expect(io.snapshot.content.content).toContain('StaticText "This cannot be undone."');
    expect(io.snapshot.content.content).not.toMatch(/\[@e\d+\]\s+(?:dialog|heading|StaticText)\b/);
    resolver.dispose();
  });

  it("v0.1.7: caps inline value (80) and label (240) without capping [REDACTED], disables redundant-text pruning when truncated, and preserves full ref name", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const longLabel = `${"L".repeat(260)} TAIL`;
    const longValue = "V".repeat(120);
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/caps` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/caps`, title: "Caps" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              { nodeId: 2, backendNodeId: 9201, nodeType: 1, nodeName: "INPUT", attributes: ["type", "password"] },
              { nodeId: 3, backendNodeId: 9202, nodeType: 1, nodeName: "INPUT", attributes: ["type", "text"] },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Caps" }, childIds: ["btn", "pw", "txt"] },
            { nodeId: "btn", role: { value: "button" }, name: { value: longLabel }, backendDOMNodeId: 9203, childIds: ["btn-st"] },
            { nodeId: "btn-st", role: { value: "StaticText" }, name: { value: longLabel } },
            { nodeId: "pw", role: { value: "textbox" }, name: { value: "Password" }, value: { value: "secret123" }, backendDOMNodeId: 9201 },
            { nodeId: "txt", role: { value: "textbox" }, name: { value: "Bio" }, value: { value: longValue }, backendDOMNodeId: 9202 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1451, "1", {
      compact: true,
      maxStaticTextChars: 160,
      maxValueChars: 80,
      maxLabelChars: 240,
    });
    expect(res.snapshot.truncated).toBe(true);
    const out = res.snapshot.content.content;
    expect(out).toContain(`button "${"L".repeat(240)}\u2026"`);
    expect(out).toContain(`value="${"V".repeat(80)}\u2026"`);
    expect(out).toContain('value="[REDACTED]"');
    expect(out).not.toContain("[RED\u2026");
    // Redundant-text pruning disabled for truncated parent -> child StaticText survives.
    expect(out).toContain(`StaticText "${"L".repeat(160)}\u2026"`);
    // ElementRefEntry keeps full sanitized name.
    expect(res.visibleRefs.find((e) => e.role === "button")?.name).toBe(longLabel);
    resolver.dispose();
  });

  it("v0.1.7: fails closed on visibility probe errors/missing objectId, skips probe when includeHidden=true, and gates shadow recovery on axCompleteFrameIds", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let probeMode: "missing_object" | "false" | "exception" | "true" = "missing_object";
    let failChildAx = false;

    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/vis` },
            childFrames: failChildAx
              ? [{ frame: { id: "c-fail", parentId: "root", url: `${ORIGIN_A}/child` } }]
              : [],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/vis`, title: "Vis" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 3,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      { nodeId: 4, backendNodeId: 9301, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "ProbeBtn"] },
                    ],
                  },
                ],
              },
              ...(failChildAx
                ? [
                    {
                      nodeId: 10,
                      nodeType: 1,
                      nodeName: "IFRAME",
                      frameId: "c-fail",
                      contentDocument: {
                        nodeId: 11,
                        nodeType: 9,
                        nodeName: "#document",
                        children: [
                          {
                            nodeId: 12,
                            nodeType: 1,
                            nodeName: "C-HOST",
                            shadowRoots: [
                              {
                                nodeId: 13,
                                nodeType: 11,
                                shadowRootType: "open",
                                children: [
                                  { nodeId: 14, backendNodeId: 9302, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "ChildShadowBtn"] },
                                ],
                              },
                            ],
                          },
                        ],
                      },
                    },
                  ]
                : []),
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "c-fail" && failChildAx) {
          throw new Error("AX unavailable");
        }
        return { nodes: [] };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 50, 0, 50, 20, 0, 20], content: [0, 0, 50, 0, 50, 20, 0, 20] } };
      }
      if (method === "DOM.resolveNode") {
        if (probeMode === "missing_object") return { object: {} };
        return { object: { objectId: "obj-probe" } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (probeMode === "exception") return { exceptionDetails: { text: "boom" } };
        if (probeMode === "false") return { result: { type: "boolean", value: false } };
        return { result: { type: "boolean", value: true } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    for (const mode of ["missing_object", "false", "exception"] as const) {
      probeMode = mode;
      const res = await resolver.captureSnapshot(1452, "1", { compact: true });
      expect(res.snapshot.content.content, `mode=${mode}`).not.toContain("ProbeBtn");
    }

    // includeHidden: true skips box/visibility gate.
    probeMode = "false";
    const hiddenRes = await resolver.captureSnapshot(1452, "1", { compact: true, includeHidden: true });
    expect(hiddenRes.snapshot.content.content).toContain("ProbeBtn");

    // Failed child AX fetch blocks shadow recovery for that child frame and marks truncated: true.
    probeMode = "true";
    failChildAx = true;
    const childFailRes = await resolver.captureSnapshot(1452, "1", { compact: true });
    expect(childFailRes.snapshot.truncated).toBe(true);
    expect(childFailRes.snapshot.content.content).not.toContain("ChildShadowBtn");
    resolver.dispose();
  });

  it("v0.1.7: readText accepts { text, overflow } and legacy strings, and evaluateTextPredicate treats overflow && !matched as incomplete", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let evalPayload: unknown = { text: "hello flat", overflow: true };
    let waitPayload: unknown = { matched: false, snippet: "", overflow: true };
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/ov` } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 7 };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: evalPayload } };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const overflowRead = await resolver.readText(1453, "1");
    expect(overflowRead.truncated).toBe(true);
    expect(overflowRead.content.content).toContain("hello flat");

    evalPayload = "legacy string";
    const legacyRead = await resolver.readText(1453, "1");
    expect(legacyRead.truncated).toBe(false);
    expect(legacyRead.content.content).toContain("legacy string");

    evalPayload = waitPayload;
    const waitOverflow = await resolver.evaluateTextPredicate(1453, "1", "missing");
    expect(waitOverflow.matched).toBe(false);
    expect(waitOverflow.evaluationComplete).toBe(false);

    waitPayload = { matched: true, snippet: "found", matchOffset: 0, matchLength: 5, contextComplete: true, overflow: true };
    evalPayload = waitPayload;
    const waitMatched = await resolver.evaluateTextPredicate(1453, "1", "found");
    expect(waitMatched.matched).toBe(true);
    expect(waitMatched.evaluationComplete).toBe(true);
    resolver.dispose();
  });

  it("v0.1.7: keeps backend ID 8003 suppressed under both fallback rebuild sites", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let expandRedactor = false;
    let redactUntrustedCalls = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/fb8003` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/fb8003`, title: "FB" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIV",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 5,
                        backendNodeId: 8003,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        children: [{ nodeId: 6, nodeType: 3, nodeValue: "Suppressed Shadow 8003" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 100, 20, 100, 20, 0, 20], content: [0, 0, 100, 20, 100, 20, 0, 20] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-8003" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "FB" }, childIds: ["card", "btn"] },
            { nodeId: "card", role: { value: "link" }, name: { value: "Title Body" }, backendDOMNodeId: 8001, childIds: ["ch", "ct"] },
            { nodeId: "ch", role: { value: "heading" }, name: { value: "Title" }, backendDOMNodeId: 8002 },
            { nodeId: "ct", role: { value: "StaticText" }, name: { value: "Body" }, backendDOMNodeId: 8003 },
            { nodeId: "btn", role: { value: "button" }, name: { value: expandRedactor ? "ExpandMe" : "Go" }, backendDOMNodeId: 8004 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactUntrustedCalls += 1;
          // Expand ONLY inside redactUntrusted so Site 2 genuinely executes!
          if (expandRedactor && w.content.includes("ExpandMe") && redactUntrustedCalls === 1) {
            return { ...w, content: `${w.content} ${"R".repeat(400)}` };
          }
          return w;
        },
      },
    });

    // Site 1: nodeBudgetExhausted triggers rebuildInteractiveFallback.
    const site1 = await resolver.captureSnapshot(1454, "1", {
      compact: true,
      maxNodes: 2,
      inlineFallbackInteractive: true,
    });
    expect(site1.snapshot.truncated).toBe(true);
    expect(site1.snapshot.content.content).not.toContain("Suppressed Shadow 8003");
    expect(site1.snapshot.content.content).not.toContain("[shadow]");

    // Site 2: redactUntrusted expansion triggers post-primary rebuildInteractiveFallback.
    redactUntrustedCalls = 0;
    expandRedactor = true;
    const site2 = await resolver.captureSnapshot(1454, "1", {
      compact: true,
      maxSerializedContentBytes: 300,
      inlineFallbackInteractive: true,
    });
    expect(redactUntrustedCalls).toBeGreaterThanOrEqual(2);
    expect(site2.snapshot.truncated).toBe(true);
    expect(site2.snapshot.content.content).not.toContain("Suppressed Shadow 8003");
    expect(site2.snapshot.content.content).not.toContain("[shadow]");
    resolver.dispose();
  });

  it("v0.1.7 fix #1: trims multi-frame snapshot without crashing on orphan trailing frame header", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/parent` },
            childFrames: [{ frame: { id: "child", parentId: "root", url: `${ORIGIN_A}/child` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/parent`, title: "Parent" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if ((params as { frameId?: string } | undefined)?.frameId === "child") {
          return {
            nodes: [
              { nodeId: "cr", role: { value: "generic" }, name: { value: "" }, frameId: "child", childIds: ["cb1"] },
              { nodeId: "cb1", role: { value: "button" }, name: { value: "CHILD_EXPAND" }, frameId: "child", backendDOMNodeId: 201 },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Parent" }, frameId: "root", childIds: ["pb1"] },
            { nodeId: "pb1", role: { value: "button" }, name: { value: "Keep" }, frameId: "root", backendDOMNodeId: 101 },
          ],
        };
      }
      return {};
    });

    let expandTriggered = 0;
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          // Force post-redaction expansion AFTER both frame blocks were admitted within budget
          // so trimFinalLinesToBudget genuinely strips the orphan `# frame "child"` header.
          if (w.content.includes("CHILD_EXPAND")) {
            expandTriggered += 1;
            return { ...w, content: `${w.content} ${"E".repeat(400)}` };
          }
          return w;
        },
      },
    });
    const res = await resolver.captureSnapshot(1460, "1", {
      compact: true,
      maxSerializedContentBytes: 300,
    });
    expect(expandTriggered).toBeGreaterThan(0);
    expect(res.snapshot.truncated).toBe(true);
    expect(res.snapshot.content.content).not.toContain('# frame "child"');
    expect(res.snapshot.content.content).toContain("Keep");
    resolver.dispose();
  });

  it("v0.1.7 fix #2: triggers Site 2 fallback when expansion occurs ONLY in redactUntrusted", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/site2` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/site2`, title: "Site2" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Site2" }, childIds: ["noise", "btn"] },
            { nodeId: "noise", role: { value: "StaticText" }, name: { value: "EXPAND_TRIGGER" } },
            { nodeId: "btn", role: { value: "button" }, name: { value: "Action" }, backendDOMNodeId: 301 },
          ],
        };
      }
      return {};
    });

    let redactUntrustedCalls = 0;
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactUntrustedCalls += 1;
          if (w.content.includes("EXPAND_TRIGGER")) {
            return { ...w, content: `${w.content} ${"X".repeat(500)}` };
          }
          return w;
        },
      },
    });

    const res = await resolver.captureSnapshot(1461, "1", {
      compact: true,
      maxSerializedContentBytes: 220,
      inlineFallbackInteractive: true,
    });
    expect(redactUntrustedCalls).toBeGreaterThanOrEqual(2);
    expect(res.snapshot.truncated).toBe(true);
    expect(res.snapshot.content.content).not.toContain("EXPAND_TRIGGER");
    expect(res.snapshot.content.content).toContain('button "Action"');
    resolver.dispose();
  });

  it("v0.1.7 fix #3: recovers AX-absent modal shadow button across Site 1 and Site 2 fallback with exact backendNodeId", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let triggerSite2 = false;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/modal-shadow` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/modal-shadow`, title: "MS" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIALOG",
                attributes: ["open", ""],
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 7777,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Confirm Shadow Modal"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 120, 40, 120, 40, 0, 40], content: [0, 0, 120, 40, 120, 40, 0, 40] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-7777" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "MS" }, childIds: ["n1", "n2", "n3"] },
            { nodeId: "n1", role: { value: "StaticText" }, name: { value: "NOISE_ONE" } },
            { nodeId: "n2", role: { value: "StaticText" }, name: { value: "NOISE_TWO" } },
            { nodeId: "n3", role: { value: "button" }, name: { value: "BgBtn" }, backendDOMNodeId: 7001 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          if (triggerSite2 && w.content.includes("NOISE_ONE")) {
            return { ...w, content: `${w.content} ${"Z".repeat(600)}` };
          }
          return w;
        },
      },
    });

    // Site 1: node budget exhausted before reaching shadow loop.
    const site1 = await resolver.captureSnapshot(1462, "1", {
      compact: true,
      maxNodes: 2,
      inlineFallbackInteractive: true,
    });
    expect(site1.snapshot.truncated).toBe(true);
    expect(site1.snapshot.content.content).toContain("Confirm Shadow Modal");
    const site1Ref = site1.visibleRefs.find((r) => r.name === "Confirm Shadow Modal");
    expect(site1Ref?.backendNodeId).toBe(7777);

    // Site 2: redactUntrusted expansion overflows after primary emission.
    triggerSite2 = true;
    const site2 = await resolver.captureSnapshot(1462, "1", {
      compact: true,
      maxSerializedContentBytes: 240,
      inlineFallbackInteractive: true,
    });
    expect(site2.snapshot.truncated).toBe(true);
    expect(site2.snapshot.content.content).toContain("Confirm Shadow Modal");
    const site2Ref = site2.visibleRefs.find((r) => r.name === "Confirm Shadow Modal");
    expect(site2Ref?.backendNodeId).toBe(7777);
    resolver.dispose();
  });

  it("v0.1.7 fix #4 & #8: inherits custom host label for light-DOM and open-shadow icon buttons, maps TR/TD/TH without refs, and gates non-modal table/heading refs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/icon-btn` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/icon-btn`, title: "Icon" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 10,
                nodeType: 1,
                nodeName: "X-ICON-BUTTON",
                attributes: ["aria-label", "Terminate scratchpad"],
                children: [
                  {
                    nodeId: 11,
                    backendNodeId: 5001,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    attributes: ["aria-label", ""],
                    children: [{ nodeId: 12, nodeType: 3, nodeValue: "delete" }],
                  },
                ],
              },
              {
                nodeId: 20,
                nodeType: 1,
                nodeName: "DIV",
                shadowRoots: [
                  {
                    nodeId: 21,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 22,
                        nodeType: 1,
                        nodeName: "X-ICON-BUTTON",
                        attributes: ["aria-label", "Terminate shadow"],
                        shadowRoots: [
                          {
                            nodeId: 23,
                            shadowRootType: "open",
                            children: [
                              {
                                nodeId: 24,
                                backendNodeId: 5002,
                                nodeType: 1,
                                nodeName: "BUTTON",
                                attributes: ["aria-label", ""],
                                children: [{ nodeId: 25, nodeType: 3, nodeValue: "delete" }],
                              },
                            ],
                          },
                        ],
                      },
                      {
                        nodeId: 30,
                        backendNodeId: 5010,
                        nodeType: 1,
                        nodeName: "TH",
                        children: [{ nodeId: 31, nodeType: 3, nodeValue: "ColName" }],
                      },
                      {
                        nodeId: 32,
                        backendNodeId: 5011,
                        nodeType: 1,
                        nodeName: "TR",
                        children: [
                          {
                            nodeId: 33,
                            backendNodeId: 5012,
                            nodeType: 1,
                            nodeName: "TD",
                            children: [{ nodeId: 34, nodeType: 3, nodeValue: "CellVal" }],
                          },
                        ],
                      },
                      {
                        nodeId: 40,
                        backendNodeId: 5020,
                        nodeType: 1,
                        nodeName: "H2",
                        children: [{ nodeId: 41, nodeType: 3, nodeValue: "Shadow Heading" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 80, 24, 80, 24, 0, 24], content: [0, 0, 80, 24, 80, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-icon" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Icon" }, childIds: ["lightBtn"] },
            { nodeId: "lightBtn", role: { value: "button" }, name: { value: "delete" }, backendDOMNodeId: 5001 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const normal = await resolver.captureSnapshot(1463, "1", { compact: true });
    const normalContent = normal.snapshot.content.content;
    expect(normalContent).toContain('button "Terminate scratchpad"');
    expect(normalContent).toContain('button "Terminate shadow" [shadow]');
    expect(normal.visibleRefs.find((r) => r.name === "Terminate scratchpad")?.backendNodeId).toBe(5001);
    expect(normal.visibleRefs.find((r) => r.name === "Terminate shadow")?.backendNodeId).toBe(5002);
    expect(normalContent).toMatch(/columnheader "ColName" \[shadow\]/);
    expect(normalContent).not.toMatch(/\[@e\d+\]\s+columnheader "ColName"/);
    expect(normalContent).not.toMatch(/\[@e\d+\]\s+row /);
    expect(normalContent).not.toMatch(/\[@e\d+\]\s+cell "CellVal"/);
    // Normal snapshot keeps @eN ref on shadow heading (consistent with AX path).
    expect(normalContent).toMatch(/\[@e\d+\]\s+heading "Shadow Heading" \[shadow\]/);

    // interactiveOnly: true suppresses non-modal row/cell/columnheader and heading.
    const interOnly = await resolver.captureSnapshot(1463, "1", {
      compact: true,
      interactiveOnly: true,
    });
    expect(interOnly.snapshot.content.content).not.toContain("ColName");
    expect(interOnly.snapshot.content.content).not.toContain("CellVal");
    expect(interOnly.snapshot.content.content).not.toContain("Shadow Heading");
    expect(interOnly.snapshot.content.content).toContain('button "Terminate scratchpad"');
    expect(interOnly.snapshot.content.content).toContain('button "Terminate shadow" [shadow]');
    resolver.dispose();
  });

  it("v0.1.7 fix #7: rejects malformed Accessibility.getFullAXTree without nodes as incomplete", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/malformed-ax` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/malformed-ax`, title: "BadAX" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIV",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      { nodeId: 4, backendNodeId: 6001, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "BlockedShadow"] },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        // Malformed response: missing `nodes` array.
        return {};
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1464, "1", { compact: true });
    expect(res.snapshot.truncated).toBe(true);
    expect(res.snapshot.content.content).not.toContain("BlockedShadow");
    resolver.dispose();
  });

  it("v0.1.7 fix #10 & #11: caps long safe label on sensitive control, ignores unrelated incomplete frame under requestedFrameId, and releases objectId when aborted", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const longSensitiveLabel = `Enter API key ${"K".repeat(300)}`;
    const releaseCalls: Array<{ signalAborted?: boolean }> = [];
    const controller = new AbortController();

    const fake = createFakeCdpPort((_target, method, _params, _gen, signal) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/sens` },
            childFrames: [{ frame: { id: "child-other", parentId: "root", url: `${ORIGIN_A}/other` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/sens`, title: "Sens" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              { nodeId: 2, backendNodeId: 8801, nodeType: 1, nodeName: "INPUT", attributes: ["type", "password"] },
              {
                nodeId: 3,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "child-other",
                contentDocument: {
                  nodeId: 4,
                  nodeType: 9,
                  nodeName: "#document",
                  children: [
                    {
                      nodeId: 5,
                      nodeType: 1,
                      nodeName: "DIV",
                      shadowRoots: [
                        {
                          nodeId: 6,
                          shadowRootType: "open",
                          children: [
                            { nodeId: 7, backendNodeId: 8802, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "OtherFrame"] },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Sens" }, childIds: ["pw"] },
            { nodeId: "pw", role: { value: "textbox" }, name: { value: longSensitiveLabel }, value: { value: "pw-secret" }, backendDOMNodeId: 8801 },
          ],
        };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-abort" } };
      }
      if (method === "Runtime.callFunctionOn") {
        controller.abort();
        throw new Error("aborted");
      }
      if (method === "Runtime.releaseObject") {
        releaseCalls.push({ signalAborted: signal?.aborted });
        return {};
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const uncappedSnap = await resolver.captureSnapshot(1465, "1", {
      compact: true,
      frameId: "root",
    });
    expect(uncappedSnap.snapshot.truncated).toBe(false);
    expect(uncappedSnap.snapshot.content.content).not.toContain("OtherFrame");
    const snap = await resolver.captureSnapshot(1465, "1", {
      compact: true,
      frameId: "root",
      maxLabelChars: 40,
    });
    expect(snap.snapshot.content.content).toContain(`"${"Enter API key "}${"K".repeat(26)}\u2026"`);
    expect(snap.snapshot.content.content).toContain('value="[REDACTED]"');
    expect(snap.snapshot.content.content).not.toContain("OtherFrame");
    const pwRef = snap.visibleRefs.find((r) => r.backendNodeId === 8801)!;
    expect(pwRef).toBeDefined();

    await expect(
      resolver.readText(1465, "1", { target: { type: "ref", ref: pwRef.ref, expectedAttachmentGeneration: snap.snapshot.attachmentGeneration, expectedDocumentGeneration: snap.snapshot.documentGeneration } }, controller.signal),
    ).rejects.toThrow();
    expect(releaseCalls.length).toBe(1);
    expect(releaseCalls[0]!.signalAborted).toBe(false);
    resolver.dispose();
  });

  it("Round 2 H5: does not inherit host label on non-button hosts or overwrite genuine button names, and deduplicates AX host+inner button refs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-h5` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h5`, title: "H5" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 10,
                nodeType: 1,
                nodeName: "CONFIRM-DIALOG",
                attributes: ["aria-label", "Delete project"],
                children: [
                  {
                    nodeId: 11,
                    backendNodeId: 9001,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    children: [{ nodeId: 12, nodeType: 3, nodeValue: "Cancel" }],
                  },
                ],
              },
              {
                nodeId: 20,
                nodeType: 1,
                nodeName: "ACCOUNT-PANEL",
                attributes: ["aria-label", "Account settings"],
                children: [
                  {
                    nodeId: 21,
                    backendNodeId: 9002,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    children: [{ nodeId: 22, nodeType: 3, nodeValue: "Remove profile" }],
                  },
                ],
              },
              {
                nodeId: 30,
                backendNodeId: 9003,
                nodeType: 1,
                nodeName: "X-ICON-BUTTON",
                attributes: ["role", "button", "aria-label", "Terminate scratchpad"],
                children: [
                  {
                    nodeId: 31,
                    backendNodeId: 9004,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    attributes: ["aria-label", ""],
                    children: [{ nodeId: 32, nodeType: 3, nodeValue: "delete" }],
                  },
                ],
              },
              {
                nodeId: 40,
                backendNodeId: 9005,
                nodeType: 1,
                nodeName: "X-ICON-BUTTON",
                attributes: ["role", "button", "aria-label", "Terminate shadow host"],
                shadowRoots: [
                  {
                    nodeId: 41,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 42,
                        backendNodeId: 9006,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", ""],
                        children: [{ nodeId: 43, nodeType: 3, nodeValue: "close" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H5" }, childIds: ["b1", "b2", "h1", "h2"] },
            { nodeId: "b1", role: { value: "button" }, name: { value: "Cancel" }, backendDOMNodeId: 9001 },
            { nodeId: "b2", role: { value: "button" }, name: { value: "Remove profile" }, backendDOMNodeId: 9002 },
            { nodeId: "h1", role: { value: "button" }, name: { value: "Terminate scratchpad" }, backendDOMNodeId: 9003, childIds: ["i1"] },
            { nodeId: "i1", role: { value: "button" }, name: { value: "delete" }, backendDOMNodeId: 9004 },
            { nodeId: "h2", role: { value: "button" }, name: { value: "Terminate shadow host" }, backendDOMNodeId: 9005, childIds: ["i2"] },
            { nodeId: "i2", role: { value: "button" }, name: { value: "close" }, backendDOMNodeId: 9006 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1470, "1", { compact: true });
    expect(res.snapshot.content.content).toContain('button "Cancel"');
    expect(res.snapshot.content.content).not.toContain("Delete project");
    expect(res.snapshot.content.content).toContain('button "Remove profile"');
    expect(res.snapshot.content.content).not.toContain("Account settings");
    // Exactly 1 ref for light-DOM icon button (backend 9004), 1 ref for shadow icon button (backend 9006).
    const lightRefs = res.visibleRefs.filter((r) => r.name === "Terminate scratchpad");
    expect(lightRefs).toHaveLength(1);
    expect(lightRefs[0]!.backendNodeId).toBe(9004);
    const shadowRefs = res.visibleRefs.filter((r) => r.name === "Terminate shadow host");
    expect(shadowRefs).toHaveLength(1);
    expect(shadowRefs[0]!.backendNodeId).toBe(9006);
    expect(res.visibleRefs).toHaveLength(4);
    resolver.dispose();
  });

  it("Round 2 H6: blocks aria-labelledby leak from sensitive select option inside shadow root", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-h6` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h6`, title: "H6" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        nodeType: 1,
                        nodeName: "SELECT",
                        attributes: ["autocomplete", "cc-exp-month"],
                        children: [
                          {
                            nodeId: 5,
                            nodeType: 1,
                            nodeName: "OPTION",
                            attributes: ["id", "opt1"],
                            children: [{ nodeId: 6, nodeType: 3, nodeValue: "CANARY" }],
                          },
                        ],
                      },
                      {
                        nodeId: 7,
                        backendNodeId: 9101,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-labelledby", "opt1"],
                        children: [{ nodeId: 8, nodeType: 3, nodeValue: "SafeBtn" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 80, 24, 80, 24, 0, 24], content: [0, 0, 80, 24, 80, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-9101" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H6" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1471, "1", { compact: true });
    expect(res.snapshot.content.content).not.toContain("CANARY");
    expect(res.snapshot.content.content).toContain("SafeBtn");
    resolver.dispose();
  });

  it("Round 2 H4: enforces modal context budget on primary shadow headings and keeps shadow MODAL_ROLES non-ref under interactiveOnly", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const headings = Array.from({ length: 14 }, (_, idx) => ({
      nodeId: 100 + idx,
      backendNodeId: 9200 + idx,
      nodeType: 1,
      nodeName: "H2",
      children: [{ nodeId: 200 + idx, nodeType: 3, nodeValue: `ShadowHeading ${idx + 1}` }],
    }));
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-h4` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h4`, title: "H4" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIV",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 9199,
                        nodeType: 1,
                        nodeName: "DIALOG",
                        attributes: ["open", "", "aria-label", "Shadow Modal Title"],
                        children: headings,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 200, 30, 200, 30, 0, 30], content: [0, 0, 200, 30, 200, 30, 0, 30] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-h4" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H4" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1472, "1", {
      compact: true,
      interactiveOnly: true,
    });
    expect(res.snapshot.truncated).toBe(true);
    const content = res.snapshot.content.content;
    // Named dialog is emitted as non-ref (no [@eN]) under interactiveOnly.
    expect(content).toContain('dialog "Shadow Modal Title" [shadow]');
    expect(content).not.toMatch(/\[@e\d+\]\s+dialog "Shadow Modal Title"/);
    // Total modal context lines (dialog + headings) capped at 12.
    const modalShadowLines = content.split("\n").filter((l) => l.includes("[shadow]"));
    expect(modalShadowLines).toHaveLength(12);
    expect(res.visibleRefs).toHaveLength(0);
    resolver.dispose();
  });

  it("Round 2 H3: restores root # frame header before emitting root shadow button after child-frame AX block", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/r2-h3` },
            childFrames: [{ frame: { id: "child-h3", parentId: "root", url: `${ORIGIN_A}/child` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h3`, title: "H3" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 9301,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "RootShadowAfterChild"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 100, 24, 100, 24, 0, 24], content: [0, 0, 100, 24, 100, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-h3" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if ((params as { frameId?: string } | undefined)?.frameId === "child-h3") {
          return {
            nodes: [
              { nodeId: "cr", role: { value: "RootWebArea" }, name: { value: "Child" }, frameId: "child-h3", childIds: ["cb"] },
              { nodeId: "cb", role: { value: "button" }, name: { value: "ChildAxBtn" }, frameId: "child-h3", backendDOMNodeId: 9300 },
            ],
          };
        }
        return {
          nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H3" }, frameId: "root" }],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1473, "1", { compact: true });
    const lines = res.snapshot.content.content.split("\n");
    const childBtnIdx = lines.findIndex((l) => l.includes("ChildAxBtn"));
    const restoredRootHeaderIdx = lines.findIndex((l, idx) => idx > childBtnIdx && l.startsWith('# frame "root"'));
    const rootShadowIdx = lines.findIndex((l) => l.includes("RootShadowAfterChild"));
    expect(childBtnIdx).toBeGreaterThan(-1);
    expect(restoredRootHeaderIdx).toBeGreaterThan(childBtnIdx);
    expect(rootShadowIdx).toBeGreaterThan(restoredRootHeaderIdx);
    resolver.dispose();
  });

  it("Round 2 H2: retains all 64 cached modal shadow refs across Site 2 fallback and isolates AX box latency from shadow probe timer", async () => {
    // (a) 64 AX-absent modal shadow buttons + Site 2 redaction fallback -> 64 probes total, all 64 retained!
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const modalButtons = Array.from({ length: 64 }, (_, idx) => ({
      nodeId: 100 + idx,
      backendNodeId: 9400 + idx,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["aria-label", `MB${idx}`],
    }));
    let boxProbeCount = 0;
    let expandInSite2 = false;
    const fake64 = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-h2a` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h2a`, title: "H2a" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "DIALOG",
                attributes: ["open", ""],
                shadowRoots: [{ nodeId: 3, shadowRootType: "open", children: modalButtons }],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        boxProbeCount += 1;
        return { model: { border: [0, 0, 60, 24, 60, 24, 0, 24], content: [0, 0, 60, 24, 60, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-h2a" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H2a" }, childIds: ["noise"] },
            { nodeId: "noise", role: { value: "StaticText" }, name: { value: "NOISE_H2A" } },
          ],
        };
      }
      return {};
    });

    const resolver64 = new TargetResolver({
      debuggerTransport: fake64.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          if (expandInSite2 && w.content.includes("NOISE_H2A")) {
            return { ...w, content: `${w.content} ${"Q".repeat(2000)}` };
          }
          return w;
        },
      },
    });
    expandInSite2 = true;
    const res64 = await resolver64.captureSnapshot(1474, "1", {
      compact: true,
      maxSerializedContentBytes: 3000,
      inlineFallbackInteractive: true,
    });
    expect(boxProbeCount).toBe(64);
    expect(res64.visibleRefs).toHaveLength(64);
    expect(res64.snapshot.content.content).not.toContain("NOISE_H2A");
    resolver64.dispose();

    // (b) Non-compact snapshot where AX box call takes >400 ms still recovers shadow control!
    const fakeSlowAx = createFakeCdpPort(async (_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-h2b` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-h2b`, title: "H2b" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 9502,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "RecoveredAfterSlowAx"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        if ((params as { backendNodeId?: number } | undefined)?.backendNodeId === 9501) {
          await new Promise((resolve) => setTimeout(resolve, 450));
        }
        return { model: { border: [0, 0, 80, 24, 80, 24, 0, 24], content: [0, 0, 80, 24, 80, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-h2b" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "H2b" }, childIds: ["axBtn"] },
            { nodeId: "axBtn", role: { value: "button" }, name: { value: "SlowAxBtn" }, backendDOMNodeId: 9501 },
          ],
        };
      }
      return {};
    });

    const resolverSlow = new TargetResolver({ debuggerTransport: fakeSlowAx.port, policy });
    const resSlow = await resolverSlow.captureSnapshot(1475, "1", { compact: false });
    expect(resSlow.snapshot.content.content).toContain("SlowAxBtn");
    expect(resSlow.snapshot.content.content).toContain("RecoveredAfterSlowAx");
    resolverSlow.dispose();
  });

  it("Round 2 slot dedup: prevents duplicate named slot reuse across sibling shadow buttons", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r2-slot` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r2-slot`, title: "Slot" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "MY-DUP-HOST",
                children: [
                  {
                    nodeId: 3,
                    nodeType: 1,
                    nodeName: "SPAN",
                    attributes: ["slot", "x"],
                    children: [{ nodeId: 4, nodeType: 3, nodeValue: "Assigned" }],
                  },
                ],
                shadowRoots: [
                  {
                    nodeId: 5,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 6,
                        backendNodeId: 9601,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        children: [
                          {
                            nodeId: 7,
                            nodeType: 1,
                            nodeName: "SLOT",
                            attributes: ["name", "x"],
                            children: [{ nodeId: 8, nodeType: 3, nodeValue: "Fallback 1" }],
                          },
                        ],
                      },
                      {
                        nodeId: 9,
                        backendNodeId: 9602,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        children: [
                          {
                            nodeId: 10,
                            nodeType: 1,
                            nodeName: "SLOT",
                            attributes: ["name", "x"],
                            children: [{ nodeId: 11, nodeType: 3, nodeValue: "Fallback 2" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 80, 24, 80, 24, 0, 24], content: [0, 0, 80, 24, 80, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-slot" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "boolean", value: true } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "Slot" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1476, "1", { compact: true });
    expect(res.snapshot.content.content).toContain('button "Assigned" [shadow]');
    expect(res.snapshot.content.content).toContain('button "Fallback 2" [shadow]');
    resolver.dispose();
  });

  it("Round 3: recovers shadow controls on 3000-el/100-root no-modal pages and sets truncated when modalSearchIncomplete", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let probeCallMode: "large-complete" | "cap-incomplete" = "large-complete";
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-probe` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-probe`, title: "R3Probe" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 9701,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "LargePageShadowBtn"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 100, 24, 100, 24, 0, 24], content: [0, 0, 100, 24, 100, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r3-probe" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fnDecl = String((params as { functionDeclaration?: string } | undefined)?.functionDeclaration ?? "");
        const count = probeCallMode === "large-complete" ? 3000 : 50001;
        const rootCount = probeCallMode === "large-complete" ? 100 : 0;
        const els = Array.from({ length: count }, (_, i) => ({
          shadowRoot: i < rootCount ? { nodeType: 11, querySelectorAll: () => [] } : null,
        }));
        const targetEl = { nodeType: 1, parentNode: null as unknown, inert: false, getAttribute: () => null };
        const mockDoc = {
          nodeType: 9,
          parentNode: null,
          querySelectorAll: (sel: string) => (sel === "*" ? els : []),
        };
        targetEl.parentNode = mockDoc;
        const probeVal = runInNewContext(`(${fnDecl}).call(target)`, {
          target: targetEl,
          document: mockDoc,
        });
        return { result: { type: "object", value: probeVal } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R3Probe" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    // (a) 3,000 elements + 100 shadow roots, NO modal -> recovered, not truncated.
    probeCallMode = "large-complete";
    const okRes = await resolver.captureSnapshot(1480, "1", { compact: true });
    expect(okRes.snapshot.truncated).toBe(false);
    expect(okRes.snapshot.content.content).toContain('button "LargePageShadowBtn" [shadow]');

    // (b) >50,000 elements, NO modal -> still kept visible, AND truncated === true.
    probeCallMode = "cap-incomplete";
    const incRes = await resolver.captureSnapshot(1480, "1", { compact: true });
    expect(incRes.snapshot.truncated).toBe(true);
    expect(incRes.snapshot.content.content).toContain('button "LargePageShadowBtn" [shadow]');
    resolver.dispose();
  });

  it("Round 3 slot ownership: dialog keeps child button slotted text and explicitly labeled sibling does not shift duplicate slot", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-slot` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-slot`, title: "R3Slot" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "CONFIRM-WRAP",
                children: [{ nodeId: 3, nodeType: 3, nodeValue: "Confirm" }],
                shadowRoots: [
                  {
                    nodeId: 4,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 5,
                        backendNodeId: 9710,
                        nodeType: 1,
                        nodeName: "DIALOG",
                        attributes: ["open", ""],
                        children: [
                          {
                            nodeId: 6,
                            backendNodeId: 9711,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            children: [{ nodeId: 7, nodeType: 1, nodeName: "SLOT", children: [] }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
              {
                nodeId: 20,
                nodeType: 1,
                nodeName: "SIB-WRAP",
                children: [
                  {
                    nodeId: 21,
                    nodeType: 1,
                    nodeName: "SPAN",
                    attributes: ["slot", "x"],
                    children: [{ nodeId: 22, nodeType: 3, nodeValue: "Assigned" }],
                  },
                ],
                shadowRoots: [
                  {
                    nodeId: 23,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 24,
                        backendNodeId: 9712,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Explicit First"],
                        children: [
                          {
                            nodeId: 25,
                            nodeType: 1,
                            nodeName: "SLOT",
                            attributes: ["name", "x"],
                            children: [{ nodeId: 26, nodeType: 3, nodeValue: "Fallback 1" }],
                          },
                        ],
                      },
                      {
                        nodeId: 27,
                        backendNodeId: 9713,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        children: [
                          {
                            nodeId: 28,
                            nodeType: 1,
                            nodeName: "SLOT",
                            attributes: ["name", "x"],
                            children: [{ nodeId: 29, nodeType: 3, nodeValue: "Fallback 2" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 100, 24, 100, 24, 0, 24], content: [0, 0, 100, 24, 100, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r3-slot" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R3Slot" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1481, "1", { compact: true, interactiveOnly: true });
    expect(res.snapshot.content.content).toContain('button "Confirm" [shadow]');
    expect(res.snapshot.content.content).toContain('button "Explicit First" [shadow]');
    expect(res.snapshot.content.content).toContain('button "Fallback 2" [shadow]');
    expect(res.snapshot.content.content).not.toContain('button "Assigned" [shadow]');
    resolver.dispose();
  });

  it("Round 3 H1/H2/H5: retains *-BUTTON host when inner button absent from AX, blocks non-ligature pay overwrite, and redacts AX aria-labelledby referencing excluded sensitive ID", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let expandRedactor = false;
    let redactCalls = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-h125` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-h125`, title: "R3H125" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              // H1: inner button (9802) absent from AX -> host (9801) MUST retain its ref!
              {
                nodeId: 10,
                backendNodeId: 9801,
                nodeType: 1,
                nodeName: "X-ICON-BUTTON",
                attributes: ["role", "button", "aria-label", "Go"],
                children: [
                  {
                    nodeId: 11,
                    backendNodeId: 9802,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    children: [{ nodeId: 12, nodeType: 3, nodeValue: "delete" }],
                  },
                ],
              },
              // H2: non-ligature "pay" MUST NOT be overwritten by host aria-label "Cancel order"!
              {
                nodeId: 20,
                backendNodeId: 9803,
                nodeType: 1,
                nodeName: "X-PAY-BUTTON",
                attributes: ["role", "button", "aria-label", "Cancel order"],
                children: [
                  {
                    nodeId: 21,
                    backendNodeId: 9804,
                    nodeType: 1,
                    nodeName: "BUTTON",
                    children: [{ nodeId: 22, nodeType: 3, nodeValue: "pay" }],
                  },
                ],
              },
              // H5: AX-present button aria-labelledby="opt1" referencing sensitive select option!
              {
                nodeId: 30,
                nodeType: 1,
                nodeName: "SELECT",
                attributes: ["autocomplete", "cc-exp-month"],
                children: [
                  {
                    nodeId: 31,
                    nodeType: 1,
                    nodeName: "OPTION",
                    attributes: ["id", "opt1"],
                    children: [{ nodeId: 32, nodeType: 3, nodeValue: "CANARY" }],
                  },
                ],
              },
              {
                nodeId: 33,
                backendNodeId: 9805,
                nodeType: 1,
                nodeName: "BUTTON",
                attributes: ["aria-labelledby", "opt1"],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R3H125" }, childIds: ["h1", "h2", "lbl"] },
            { nodeId: "h1", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 9801 },
            { nodeId: "h2", role: { value: "button" }, name: { value: "Cancel order" }, backendDOMNodeId: 9803, childIds: ["i2"] },
            { nodeId: "i2", role: { value: "button" }, name: { value: "pay" }, backendDOMNodeId: 9804 },
            { nodeId: "lbl", role: { value: "button" }, name: { value: "CANARY" }, backendDOMNodeId: 9805 },
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (expandRedactor && redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Z".repeat(600)}` };
          }
          return w;
        },
      },
    });

    // Primary snapshot
    const primary = await resolver.captureSnapshot(1482, "1", { compact: true });
    expect(primary.visibleRefs.find((r) => r.backendNodeId === 9801)?.name).toBe("Go");
    expect(primary.visibleRefs.find((r) => r.backendNodeId === 9804)?.name).toBe("pay");
    expect(primary.snapshot.content.content).not.toContain("CANARY");
    expect(primary.visibleRefs.find((r) => r.backendNodeId === 9805)?.name).toBe("[REDACTED]");

    // rebuildInteractiveFallback (Site 2)
    expandRedactor = true;
    redactCalls = 0;
    const fb = await resolver.captureSnapshot(1482, "1", {
      compact: true,
      maxSerializedContentBytes: 350,
      inlineFallbackInteractive: true,
    });
    expect(redactCalls).toBeGreaterThanOrEqual(2);
    expect(fb.visibleRefs.find((r) => r.backendNodeId === 9801)?.name).toBe("Go");
    expect(fb.visibleRefs.find((r) => r.backendNodeId === 9804)?.name).toBe("pay");
    expect(fb.snapshot.content.content).not.toContain("CANARY");
    expect(fb.visibleRefs.find((r) => r.backendNodeId === 9805)?.name).toBe("[REDACTED]");
    resolver.dispose();
  });

  it("Round 3 M4: counts Runtime.releaseObject latency inside shadowProbeElapsedMs", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let visibilityProbeCalls = 0;
    const fake = createFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-m4` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-m4`, title: "R3M4" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                nodeType: 1,
                nodeName: "HOST-EL",
                shadowRoots: [
                  {
                    nodeId: 3,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 4,
                        backendNodeId: 9901,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "FirstShadow"],
                      },
                      {
                        nodeId: 5,
                        backendNodeId: 9902,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "SecondShadow"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 80, 24, 80, 24, 0, 24], content: [0, 0, 80, 24, 80, 24, 0, 24] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-m4" } };
      }
      if (method === "Runtime.callFunctionOn") {
        visibilityProbeCalls += 1;
        return { result: { type: "object", value: { visible: true } } };
      }
      if (method === "Runtime.releaseObject") {
        await new Promise((resolve) => setTimeout(resolve, 430));
        return {};
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R3M4" } }] };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1483, "1", { compact: true });
    expect(visibilityProbeCalls).toBe(1);
    expect(res.snapshot.truncated).toBe(true);
    expect(res.snapshot.content.content).toContain('button "FirstShadow" [shadow]');
    expect(res.snapshot.content.content).not.toContain('button "SecondShadow" [shadow]');
    resolver.dispose();
  });

  it("Round 4 H1: AX-present *-BUTTON host suppresses AX-absent open-shadow inner button in primary and fallback snapshots", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let expandRedactor = false;
    let redactCalls = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r4-h1` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r4-h1`, title: "R4H1" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 10,
                backendNodeId: 9801,
                nodeType: 1,
                nodeName: "X-ICON-BUTTON",
                attributes: ["role", "button", "aria-label", "Go"],
                shadowRoots: [
                  {
                    nodeId: 11,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 12,
                        backendNodeId: 9802,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        children: [{ nodeId: 13, nodeType: 3, nodeValue: "delete" }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R4H1" }, childIds: ["h1"] },
            { nodeId: "h1", role: { value: "button" }, name: { value: "Go" }, backendDOMNodeId: 9801 },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 40, 40, 40, 40, 0, 40], content: [0, 0, 40, 40, 40, 40, 0, 40] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r4-h1" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (expandRedactor && redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Z".repeat(400)}` };
          }
          return w;
        },
      },
    });

    const primary = await resolver.captureSnapshot(1484, "1", { compact: true });
    expect(primary.visibleRefs.map((r) => r.backendNodeId)).toEqual([9801]);
    expect(primary.snapshot.content.content).not.toContain("[shadow]");

    expandRedactor = true;
    redactCalls = 0;
    const fb = await resolver.captureSnapshot(1484, "1", {
      compact: true,
      maxSerializedContentBytes: 220,
      inlineFallbackInteractive: true,
    });
    expect(redactCalls).toBeGreaterThanOrEqual(2);
    expect(fb.visibleRefs.map((r) => r.backendNodeId)).toEqual([9801]);
    expect(fb.snapshot.content.content).not.toContain("[shadow]");
    resolver.dispose();
  });

  it("Round 5 H1: non-actionable *-BUTTON host retains AX-absent inner button, and Tier 2 inner shadow button suppresses Tier 4 host in fallback", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let expandRedactor = false;
    let redactCalls = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r5-h1` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r5-h1`, title: "R5H1" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              // (a) Non-actionable status *-BUTTON host MUST NOT suppress its inner button!
              {
                nodeId: 10,
                backendNodeId: 9901,
                nodeType: 1,
                nodeName: "X-STATUS-BUTTON",
                attributes: ["role", "status", "aria-label", "Ready"],
                shadowRoots: [
                  {
                    nodeId: 11,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 12,
                        backendNodeId: 9902,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Retry"],
                      },
                    ],
                  },
                ],
              },
              // (b) Non-modal AX button host whose open-shadow dialog wraps its sole inner button:
              // fallback emits inner button (Tier 2) before host (Tier 4), so host must be skipped.
              {
                nodeId: 20,
                backendNodeId: 9903,
                nodeType: 1,
                nodeName: "X-WRAP-BUTTON",
                attributes: ["role", "button", "aria-label", "Launch"],
                shadowRoots: [
                  {
                    nodeId: 21,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 22,
                        nodeType: 1,
                        nodeName: "DIALOG",
                        attributes: ["open", ""],
                        children: [
                          {
                            nodeId: 23,
                            backendNodeId: 9904,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            children: [{ nodeId: 24, nodeType: 3, nodeValue: "delete" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R5H1" }, childIds: ["st", "wb"] },
            { nodeId: "st", role: { value: "status" }, name: { value: "Ready" }, backendDOMNodeId: 9901 },
            { nodeId: "wb", role: { value: "button" }, name: { value: "Launch" }, backendDOMNodeId: 9903 },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 40, 40, 40, 40, 0, 40], content: [0, 0, 40, 40, 40, 40, 0, 40] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r5-h1" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (expandRedactor && redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Q".repeat(500)}` };
          }
          return w;
        },
      },
    });

    // Primary: non-actionable status host retains inner button (9902); actionable host (9903) suppresses inner (9904).
    const primary = await resolver.captureSnapshot(1485, "1", { compact: true });
    expect(primary.visibleRefs.map((r) => r.backendNodeId)).toContain(9902);
    expect(primary.visibleRefs.map((r) => r.backendNodeId)).toContain(9903);
    expect(primary.visibleRefs.map((r) => r.backendNodeId)).not.toContain(9904);

    // Fallback: inner shadow button (9904) emitted as Tier 2 prevents Tier 4 host (9903) from duplicating.
    expandRedactor = true;
    redactCalls = 0;
    const fb = await resolver.captureSnapshot(1485, "1", {
      compact: true,
      maxSerializedContentBytes: 280,
      inlineFallbackInteractive: true,
    });
    expect(redactCalls).toBeGreaterThanOrEqual(2);
    expect(fb.visibleRefs.map((r) => r.backendNodeId)).toContain(9902);
    const fbIds = fb.visibleRefs.map((r) => r.backendNodeId);
    expect(fbIds.filter((id) => id === 9903 || id === 9904)).toEqual([9904]);
    resolver.dispose();
  });

  it("Round 6 H1: fallback dedup sets are scoped per CDP session so root backendNodeId does not suppress OOPIF host", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let redactCalls = 0;
    const fake = createFakeCdpPort((target, method) => {
      if (target.sessionId === "sess-r6-oopif") {
        if (method === "Page.getFrameTree") {
          return {
            frameTree: {
              frame: { id: "frame-r6-b", parentId: "root", url: `${ORIGIN_B}/r6-oopif` },
            },
          };
        }
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              children: [
                {
                  nodeId: 10,
                  backendNodeId: 1002,
                  nodeType: 1,
                  nodeName: "X-OOPIF-BUTTON",
                  attributes: ["role", "button", "aria-label", "Child Action"],
                  shadowRoots: [
                    {
                      nodeId: 11,
                      nodeType: 11,
                      shadowRootType: "open",
                      children: [
                        {
                          nodeId: 12,
                          backendNodeId: 1001,
                          nodeType: 1,
                          nodeName: "BUTTON",
                          children: [{ nodeId: 13, nodeType: 3, nodeValue: "Inner" }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              {
                nodeId: "b-root",
                role: { value: "RootWebArea" },
                name: { value: "Child" },
                frameId: "frame-r6-b",
                childIds: ["b-host"],
              },
              {
                nodeId: "b-host",
                role: { value: "button" },
                name: { value: "Child Action" },
                frameId: "frame-r6-b",
                backendDOMNodeId: 1002,
              },
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 110, 10, 110, 50, 10, 50], content: [10, 10, 110, 10, 110, 50, 10, 50] } };
        }
        if (method === "Page.getLayoutMetrics") {
          return { cssLayoutViewport: { clientWidth: 200, clientHeight: 200 } };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: "obj-r6-oopif" } };
        }
        if (method === "Runtime.callFunctionOn") {
          return { result: { type: "object", value: { visible: true } } };
        }
        return {};
      }

      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/r6-h1` },
            childFrames: [{ frame: { id: "frame-r6-b", parentId: "root", url: `${ORIGIN_B}/r6-oopif` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r6-h1`, title: "R6H1" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 20,
                backendNodeId: 1001,
                nodeType: 1,
                nodeName: "BUTTON",
                attributes: ["aria-label", "Root Action"],
              },
              {
                nodeId: 30,
                backendNodeId: 2000,
                nodeType: 1,
                nodeName: "IFRAME",
                frameId: "frame-r6-b",
                attributes: ["src", `${ORIGIN_B}/r6-oopif`],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R6H1" }, childIds: ["rb"] },
            {
              nodeId: "rb",
              role: { value: "button" },
              name: { value: "Root Action" },
              backendDOMNodeId: 1001,
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 200, 0, 200, 200, 0, 200], content: [0, 0, 200, 0, 200, 200, 0, 200] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r6-root" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Q".repeat(600)}` };
          }
          return w;
        },
      },
    });

    fake.emitEvent({
      source: { tabId: 1486 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-r6-oopif",
        targetInfo: { targetId: "frame-r6-b", type: "iframe", url: `${ORIGIN_B}/r6-oopif` },
      },
    });

    const fb = await resolver.captureSnapshot(1486, "1", {
      compact: true,
      maxSerializedContentBytes: 360,
      inlineFallbackInteractive: true,
    });
    expect(redactCalls).toBeGreaterThanOrEqual(2);
    expect(fb.visibleRefs.some((r) => r.sessionId === null && r.backendNodeId === 1001)).toBe(true);
    expect(fb.visibleRefs.some((r) => r.sessionId === "sess-r6-oopif" && r.backendNodeId === 1002)).toBe(true);
    resolver.dispose();
  });

  it("Round 6 M1: context-only inner button with role=heading does not suppress actionable host in fallback", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let redactCalls = 0;
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r6-m1` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r6-m1`, title: "R6M1" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 20,
                backendNodeId: 9903,
                nodeType: 1,
                nodeName: "X-WRAP-BUTTON",
                attributes: ["role", "button", "aria-label", "Launch"],
                shadowRoots: [
                  {
                    nodeId: 21,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 22,
                        nodeType: 1,
                        nodeName: "DIALOG",
                        attributes: ["open", ""],
                        children: [
                          {
                            nodeId: 23,
                            backendNodeId: 9904,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["role", "heading"],
                            children: [{ nodeId: 24, nodeType: 3, nodeValue: "Title" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, name: { value: "R6M1" }, childIds: ["wb"] },
            {
              nodeId: "wb",
              role: { value: "button" },
              name: { value: "Launch" },
              backendDOMNodeId: 9903,
            },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { border: [0, 0, 40, 40, 40, 40, 0, 40], content: [0, 0, 40, 40, 40, 40, 0, 40] } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-r6-m1" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      return {};
    });

    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Q".repeat(500)}` };
          }
          return w;
        },
      },
    });

    const fb = await resolver.captureSnapshot(1487, "1", {
      compact: true,
      maxSerializedContentBytes: 340,
      inlineFallbackInteractive: true,
    });
    expect(redactCalls).toBeGreaterThanOrEqual(2);
    expect(fb.snapshot.content.content).toContain('heading "Title"');
    expect(fb.visibleRefs.map((r) => r.backendNodeId)).toContain(9903);
    expect(fb.visibleRefs.map((r) => r.backendNodeId)).not.toContain(9904);
    resolver.dispose();
  });

  it("Slice C: recovers slotted Colab MD-DIALOG#sessions-dialog content behind >64 background shadow buttons", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const bgHosts = Array.from({ length: 70 }, (_, i) => ({
      nodeId: 2000 + i * 10,
      nodeType: 1,
      nodeName: "COLAB-CELL-HOST",
      shadowRoots: [
        {
          nodeId: 2001 + i * 10,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 2002 + i * 10,
              backendNodeId: 12000 + i,
              nodeType: 1,
              nodeName: "BUTTON",
              attributes: ["aria-label", `Run cell ${i}`],
            },
          ],
        },
      ],
    }));

    const trashBtn = {
      nodeId: 5050,
      backendNodeId: 15050,
      nodeType: 1,
      nodeName: "BUTTON",
      children: [{ nodeId: 5051, nodeType: 3, nodeValue: "delete" }],
    };
    const mdIconBtn = {
      nodeId: 5040,
      backendNodeId: 15040,
      nodeType: 1,
      nodeName: "MD-ICON-BUTTON",
      attributes: ["aria-label", "Terminate session"],
      shadowRoots: [
        {
          nodeId: 5041,
          nodeType: 11,
          shadowRootType: "open",
          children: [trashBtn],
        },
      ],
    };
    const sessionRow = {
      nodeId: 5030,
      backendNodeId: 15030,
      nodeType: 1,
      nodeName: "TR",
      attributes: ["role", "row"],
      children: [
        {
          nodeId: 5031,
          backendNodeId: 15031,
          nodeType: 1,
          nodeName: "TD",
          attributes: ["role", "cell"],
          children: [{ nodeId: 5032, nodeType: 3, nodeValue: "Last execution" }],
        },
        {
          nodeId: 5033,
          backendNodeId: 15033,
          nodeType: 1,
          nodeName: "TD",
          children: [mdIconBtn],
        },
      ],
    };
    const sessionsDialog = {
      nodeId: 5020,
      backendNodeId: 15020,
      nodeType: 1,
      nodeName: "COLAB-SESSIONS-DIALOG",
      shadowRoots: [
        {
          nodeId: 5021,
          nodeType: 11,
          shadowRootType: "open",
          children: [sessionRow],
        },
      ],
    };
    const contentForm = {
      nodeId: 5010,
      backendNodeId: 15010,
      nodeType: 1,
      nodeName: "FORM",
      attributes: ["slot", "content"],
      children: [sessionsDialog],
    };
    const innerDialog = {
      nodeId: 5005,
      backendNodeId: 15005,
      nodeType: 1,
      nodeName: "DIALOG",
      attributes: ["open", ""],
      children: [
        {
          nodeId: 5006,
          nodeType: 1,
          nodeName: "SLOT",
          attributes: ["name", "content"],
        },
      ],
    };
    const mdDialog = {
      nodeId: 5000,
      backendNodeId: 15000,
      nodeType: 1,
      nodeName: "MD-DIALOG",
      attributes: ["id", "sessions-dialog", "open", ""],
      shadowRoots: [
        {
          nodeId: 5001,
          nodeType: 11,
          shadowRootType: "open",
          children: [innerDialog],
        },
      ],
      children: [contentForm],
    };

    let nextObj = 1;
    const objToBackend = new Map<string, number>();
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/colab` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/colab`, title: "Colab" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [...bgHosts, mdDialog],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "root", role: { value: "RootWebArea" }, name: { value: "Colab" } },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 10, 50, 10, 50, 30, 10, 30], width: 40, height: 20 } };
      }
      if (method === "DOM.resolveNode") {
        const oid = `obj-${nextObj++}`;
        objToBackend.set(oid, Number(params?.backendNodeId ?? 0));
        return { object: { objectId: oid } };
      }
      if (method === "Runtime.callFunctionOn") {
        const bId = objToBackend.get(String(params?.objectId ?? "")) ?? 0;
        return { result: { type: "object", value: { visible: bId >= 15000 } } };
      }
      if (method === "Runtime.releaseObject") {
        return {};
      }
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
    });
    const res = await resolver.captureSnapshot(1501, "1", {
      compact: true,
      interactiveOnly: true,
    });
    expect(res.visibleRefs.map((r) => r.backendNodeId)).toContain(15050);
    expect(res.snapshot.content.content).toContain("Terminate session");
    expect(res.snapshot.content.content).toContain("Last execution");
    resolver.dispose();
  });

  it("Slice C: blocks closed <md-dialog> slotted content from stealing probe budget or modal priority, exempts <dialog popover>, forwards nested/duplicate slots, and resets across frame boundaries", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const closedSlottedBtns = Array.from({ length: 70 }, (_, i) => ({
      nodeId: 6100 + i,
      backendNodeId: 16100 + i,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["slot", "content", "aria-label", `Hidden closed ${i}`],
    }));
    const closedMdDialog = {
      nodeId: 6000,
      backendNodeId: 16000,
      nodeType: 1,
      nodeName: "MD-DIALOG",
      shadowRoots: [
        {
          nodeId: 6001,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 6002,
              backendNodeId: 16002,
              nodeType: 1,
              nodeName: "DIALOG",
              children: [{ nodeId: 6003, nodeType: 1, nodeName: "SLOT", attributes: ["name", "content"] }],
            },
          ],
        },
      ],
      children: closedSlottedBtns,
    };
    const popoverDialog = {
      nodeId: 6200,
      backendNodeId: 16200,
      nodeType: 1,
      nodeName: "DIALOG",
      attributes: ["popover", "auto"],
      shadowRoots: [
        {
          nodeId: 6201,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 6202,
              backendNodeId: 16202,
              nodeType: 1,
              nodeName: "BUTTON",
              attributes: ["aria-label", "Popover Action"],
            },
          ],
        },
      ],
    };
    // Duplicate slot names: only first slot owns lightChild; second slot must not leak modal state.
    const dupLight = {
      nodeId: 6300,
      backendNodeId: 16300,
      nodeType: 1,
      nodeName: "DIV",
      attributes: ["slot", "dup"],
      children: [
        { nodeId: 6301, backendNodeId: 16301, nodeType: 1, nodeName: "BUTTON", attributes: ["aria-label", "Dup Hidden Btn"] },
      ],
    };
    const dupHost = {
      nodeId: 6310,
      nodeType: 1,
      nodeName: "DUP-HOST",
      shadowRoots: [
        {
          nodeId: 6311,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 6312,
              nodeType: 1,
              nodeName: "DIALOG",
              children: [{ nodeId: 6313, nodeType: 1, nodeName: "SLOT", attributes: ["name", "dup"] }],
            },
            {
              nodeId: 6314,
              nodeType: 1,
              nodeName: "DIALOG",
              attributes: ["open", ""],
              children: [{ nodeId: 6315, nodeType: 1, nodeName: "SLOT", attributes: ["name", "dup"] }],
            },
          ],
        },
      ],
      children: [dupLight],
    };
    // Nested forwarded slot inside open dialog -> outer light button inherits modal priority.
    const fwdLightBtn = {
      nodeId: 6400,
      backendNodeId: 16400,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["aria-label", "Forwarded Modal Btn"],
    };
    const innerModalWrap = {
      nodeId: 6410,
      nodeType: 1,
      nodeName: "INNER-MODAL",
      shadowRoots: [
        {
          nodeId: 6411,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 6412,
              nodeType: 1,
              nodeName: "DIALOG",
              attributes: ["open", ""],
              children: [{ nodeId: 6413, nodeType: 1, nodeName: "SLOT" }],
            },
          ],
        },
      ],
      children: [{ nodeId: 6414, nodeType: 1, nodeName: "SLOT" }],
    };
    const outerFwdHost = {
      nodeId: 6420,
      nodeType: 1,
      nodeName: "OUTER-FWD",
      shadowRoots: [
        {
          nodeId: 6421,
          nodeType: 11,
          shadowRootType: "open",
          children: [innerModalWrap],
        },
      ],
      children: [fwdLightBtn],
    };
    // Child iframe boundary must reset modal/slot state cleanly.
    const childIframe = {
      nodeId: 6500,
      nodeType: 1,
      nodeName: "IFRAME",
      frameId: "child-f",
      contentDocument: {
        nodeId: 6501,
        nodeType: 9,
        nodeName: "#document",
        children: [
          {
            nodeId: 6502,
            backendNodeId: 16502,
            nodeType: 1,
            nodeName: "BUTTON",
            attributes: ["aria-label", "Child Frame Button"],
          },
        ],
      },
    };
    const openDialogWithIframe = {
      nodeId: 6490,
      backendNodeId: 16490,
      nodeType: 1,
      nodeName: "DIALOG",
      attributes: ["open", ""],
      children: [childIframe],
    };

    const probedBackendIds: number[] = [];
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/slots` },
            childFrames: [{ frame: { id: "child-f", parentId: "root", url: `${ORIGIN_A}/child` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/slots`, title: "Slots" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [closedMdDialog, popoverDialog, dupHost, outerFwdHost, openDialogWithIframe],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (params?.frameId === "child-f") {
          return {
            nodes: [
              { nodeId: "cr", role: { value: "RootWebArea" }, frameId: "child-f", childIds: ["cb"] },
              { nodeId: "cb", role: { value: "button" }, name: { value: "Child Frame Button" }, backendDOMNodeId: 16502, frameId: "child-f" },
            ],
          };
        }
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, frameId: "root", childIds: ["cd"] },
            { nodeId: "cd", role: { value: "dialog" }, name: { value: "Closed AX Dialog" }, backendDOMNodeId: 16002, frameId: "root" },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        probedBackendIds.push(Number(params?.backendNodeId ?? 0));
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-ok" } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      if (method === "Runtime.releaseObject") {
        return {};
      }
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
    });
    const res = await resolver.captureSnapshot(1502, "1", {
      compact: true,
      includeHidden: false,
      interactiveOnly: true,
    });
    // Closed slotted buttons must NOT consume box probe budget.
    expect(probedBackendIds.some((id) => id >= 16100 && id < 16170)).toBe(false);
    // Duplicate slot claimed by closed dialog must not leak to later open dialog.
    expect(res.visibleRefs.map((r) => r.backendNodeId)).not.toContain(16301);
    // <dialog popover> is exempted from closed-dialog hiding (not auto-hidden).
    expect(res.visibleRefs.map((r) => r.backendNodeId)).toContain(16202);
    // Child frame button captured cleanly.
    expect(res.visibleRefs.map((r) => r.backendNodeId)).toContain(16502);
    // Closed AX dialog must NOT elevate modal header even when includeHidden: true.
    const hiddenRes = await resolver.captureSnapshot(1502, "1", {
      compact: true,
      includeHidden: true,
      interactiveOnly: true,
    });
    expect(hiddenRes.snapshot.content.content).not.toContain("Closed AX Dialog");
    resolver.dispose();
  });

  it("Slice C: never suppresses *-BUTTON host whose inner <button> has non-interactive role='heading' (primary AX, fallback AX, DOM recovery)", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    let expandRedactor = false;
    let redactCalls = 0;
    const hostNode = {
      nodeId: 7000,
      backendNodeId: 17000,
      nodeType: 1,
      nodeName: "MD-ICON-BUTTON",
      attributes: ["aria-label", "Heading Host"],
      shadowRoots: [
        {
          nodeId: 7001,
          nodeType: 11,
          shadowRootType: "open",
          children: [
            {
              nodeId: 7002,
              backendNodeId: 17002,
              nodeType: 1,
              nodeName: "BUTTON",
              attributes: ["role", "heading"],
              children: [{ nodeId: 7003, nodeType: 3, nodeValue: "Section" }],
            },
          ],
        },
      ],
    };
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/nonint` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/nonint`, title: "NonInt" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, nodeType: 9, nodeName: "#document", children: [hostNode] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        if (expandRedactor && redactCalls === -1) return { nodes: [] };
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, childIds: ["h", "inner"] },
            { nodeId: "h", role: { value: "button" }, name: { value: "Heading Host" }, backendDOMNodeId: 17000 },
            { nodeId: "inner", role: { value: "heading" }, name: { value: "Section" }, backendDOMNodeId: 17002 },
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
      redactor: {
        redactUrl: (u) => u,
        redactText: (t) => t,
        redactUntrusted: (w) => {
          redactCalls += 1;
          if (expandRedactor && redactCalls === 1) {
            return { ...w, content: `${w.content} ${"Z".repeat(500)}` };
          }
          return w;
        },
      },
    });
    // Primary AX retains host 17000.
    const primary = await resolver.captureSnapshot(1503, "1", { compact: true });
    expect(primary.visibleRefs.map((r) => r.backendNodeId)).toContain(17000);

    // Fallback AX retains host 17000.
    expandRedactor = true;
    redactCalls = 0;
    const fb = await resolver.captureSnapshot(1503, "1", {
      compact: true,
      maxSerializedContentBytes: 260,
      inlineFallbackInteractive: true,
    });
    expect(fb.visibleRefs.map((r) => r.backendNodeId)).toContain(17000);
    resolver.dispose();

    // DOM recovery path (AX omits host 17000) still recovers host 17000.
    const policyDom = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fakeDom = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/nonint-dom` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/nonint-dom`, title: "NonIntDom" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 8000,
                nodeType: 1,
                nodeName: "WRAPPER",
                shadowRoots: [
                  {
                    nodeId: 8001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        ...hostNode,
                        attributes: ["role", "button", "aria-label", "Recovered Heading Host"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" } }] };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-2" } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });
    const domResolver = new TargetResolver({
      debuggerTransport: fakeDom.port,
      policy: policyDom,
    });
    const domRes = await domResolver.captureSnapshot(1504, "1", {
      compact: true,
      interactiveOnly: true,
    });
    expect(domRes.visibleRefs.map((r) => r.backendNodeId)).toContain(17000);
    domResolver.dispose();
  });

  it("Slice C: COLAB-STATUS-BAR survives fallback truncation behind 150 cells without crowding Group 1 modals, ignores unnamed region, and keeps modal-contained status as modal", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const cellNodes = Array.from({ length: 150 }, (_, i) => ({
      nodeId: `cell-${i}`,
      role: { value: "button" },
      name: { value: `Run cell ${i}` },
      backendDOMNodeId: 18000 + i,
    }));
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/status` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/status`, title: "Status" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 9000,
                backendNodeId: 19000,
                nodeType: 1,
                nodeName: "COLAB-STATUS-BAR",
                attributes: ["role", "region", "aria-label", "Runtime status bar"],
              },
              {
                nodeId: 9010,
                backendNodeId: 19010,
                nodeType: 1,
                nodeName: "DIV",
                attributes: ["role", "region"],
              },
              {
                nodeId: 9020,
                backendNodeId: 19020,
                nodeType: 1,
                nodeName: "DIALOG",
                attributes: ["open", ""],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: [...cellNodes.map((c) => c.nodeId), "unnamed-region", "status-bar", "dlg"],
            },
            ...cellNodes,
            {
              nodeId: "unnamed-region",
              role: { value: "region" },
              backendDOMNodeId: 19010,
              childIds: ["unnamed-txt"],
            },
            { nodeId: "unnamed-txt", role: { value: "StaticText" }, name: { value: "UnnamedNoise" } },
            {
              nodeId: "status-bar",
              role: { value: "region" },
              name: { value: "Runtime status bar" },
              backendDOMNodeId: 19000,
              childIds: ["status-txt", "status-btn"],
            },
            { nodeId: "status-txt", role: { value: "StaticText" }, name: { value: "Connected to T4" } },
            {
              nodeId: "status-btn",
              role: { value: "button" },
              name: { value: "Reconnect" },
              backendDOMNodeId: 19001,
            },
            {
              nodeId: "dlg",
              role: { value: "dialog" },
              name: { value: "Active Modal" },
              backendDOMNodeId: 19020,
              childIds: ["dlg-status"],
            },
            {
              nodeId: "dlg-status",
              role: { value: "status" },
              name: { value: "ModalStatus" },
              childIds: ["dlg-btn"],
            },
            {
              nodeId: "dlg-btn",
              role: { value: "button" },
              name: { value: "Confirm Modal" },
              backendDOMNodeId: 19021,
            },
          ],
        };
      }
      return {};
    });
    const resolver = new TargetResolver({
      debuggerTransport: fake.port,
      policy,
    });
    const res = await resolver.captureSnapshot(1505, "1", {
      compact: true,
      maxSerializedContentBytes: 500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    // Group 1 modal content must appear first and survive.
    expect(text).toContain('dialog "Active Modal"');
    expect(text).toContain('button "Confirm Modal"');
    // Status bar survives truncation ahead of 150 ordinary cells.
    expect(text).toContain("Runtime status bar");
    expect(text).toContain("Connected to T4");
    expect(text).toContain("Reconnect");
    // Unnamed region noise is ignored.
    expect(text).not.toContain("UnnamedNoise");
    // Modal-contained status stays inside Group 1 ahead of external status bar.
    expect(text.indexOf("Confirm Modal")).toBeLessThan(text.indexOf("Runtime status bar"));
    resolver.dispose();
  });

  it("Slice C2: demoted AX + shadow status overflow (>8 controls, >4 text lines) returns to ordinary order without exhausting shadow probes", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const probedBackendIds: number[] = [];
    const ordinaryAxButtons = Array.from({ length: 3 }, (_, i) => ({
      nodeId: `ord-ax-${i}`,
      role: { value: "button" },
      name: { value: `Ordinary AX ${i}` },
      backendDOMNodeId: 20000 + i,
    }));
    const statusAxTexts = Array.from({ length: 5 }, (_, i) => ({
      nodeId: `st-txt-${i}`,
      role: { value: "StaticText" },
      name: { value: `Status Text ${i}` },
      backendDOMNodeId: 20100 + i,
    }));
    const statusAxButtons = Array.from({ length: 6 }, (_, i) => ({
      nodeId: `st-btn-${i}`,
      role: { value: "button" },
      name: { value: `Status AX Btn ${i}` },
      backendDOMNodeId: 20200 + i,
    }));
    // Many static-text noise nodes to force primary snapshot over byte limit and enter fallback.
    const fillerTexts = Array.from({ length: 40 }, (_, i) => ({
      nodeId: `filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Noise paragraph ${i} ${"n".repeat(60)}` },
    }));
    // Shadow status buttons (> MAX_SHADOW_BOX_PROBES = 64) placed AFTER an ordinary shadow button.
    const shadowStatusButtons = Array.from({ length: 70 }, (_, i) => ({
      nodeId: 22000 + i,
      backendNodeId: 22000 + i,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["aria-label", `Status Shadow Btn ${i}`],
    }));
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/overflow` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/overflow`, title: "Overflow" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 20999,
                nodeType: 1,
                nodeName: "SHADOW-HOST",
                shadowRoots: [
                  {
                    nodeId: 21000,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 21001,
                        backendNodeId: 21001,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Ordinary Shadow First"],
                      },
                      {
                        nodeId: 21500,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["role", "status", "aria-label", "Shadow status bar"],
                        children: [
                          {
                            nodeId: 21501,
                            backendNodeId: 21501,
                            nodeType: 1,
                            nodeName: "H3",
                            children: [{ nodeId: 21502, nodeType: 3, nodeName: "#text", nodeValue: "Shadow Status Heading" }],
                          },
                          ...shadowStatusButtons,
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: [...ordinaryAxButtons.map((b) => b.nodeId), "st-bar", ...fillerTexts.map((f) => f.nodeId)],
            },
            ...ordinaryAxButtons,
            {
              nodeId: "st-bar",
              role: { value: "status" },
              name: { value: "AX status bar" },
              childIds: [...statusAxTexts.map((t) => t.nodeId), ...statusAxButtons.map((b) => b.nodeId)],
            },
            ...statusAxTexts,
            ...statusAxButtons,
            ...fillerTexts,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        const bid = Number(params?.backendNodeId ?? 0);
        if (bid > 0) probedBackendIds.push(bid);
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1506, "1", {
      compact: true,
      maxSerializedContentBytes: 1800,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;

    // Status text cap: at most 4 non-interactive status lines total (header + first 3 StaticText).
    const statusTextMatches = [
      text.includes('"AX status bar"'),
      text.includes('"Status Text 0"'),
      text.includes('"Status Text 1"'),
      text.includes('"Status Text 2"'),
      text.includes('"Status Text 3"'),
      text.includes('"Status Text 4"'),
    ].filter(Boolean);
    expect(statusTextMatches.length).toBeLessThanOrEqual(4);
    expect(text).not.toContain('"Status Text 4"');
    expect(text).not.toContain('"Shadow Status Heading"');

    // First 8 status nodes admitted ahead of Ordinary AX 0 (4 text lines + 4 interactive AX buttons).
    expect(text).toContain("Status AX Btn 3");
    expect(text.indexOf("Status AX Btn 3")).toBeLessThan(text.indexOf("Ordinary AX 0"));

    // Overflow AX status buttons (Btn 4, Btn 5) return to ordinary preorder AFTER Ordinary AX controls.
    expect(text).toContain("Ordinary AX 0");
    expect(text).toContain("Ordinary AX 2");
    expect(text).toContain("Status AX Btn 4");
    expect(text.indexOf("Ordinary AX 2")).toBeLessThan(text.indexOf("Status AX Btn 4"));

    // Ordinary shadow button must NOT be starved of probes and must appear before overflow shadow status buttons.
    expect(text).toContain("Ordinary Shadow First");
    expect(probedBackendIds).toContain(21001);
    const ordShadowIdx = text.indexOf("Ordinary Shadow First");
    const firstShadowStatusIdx = text.indexOf("Status Shadow Btn 0");
    if (firstShadowStatusIdx !== -1) {
      expect(ordShadowIdx).toBeLessThan(firstShadowStatusIdx);
    }
    // Primary skipped? No, check the status shadow heading (21501) was NOT probed in fallback after textLinesUsed === 4.
    expect(probedBackendIds.filter((id) => id === 21501).length).toBe(0);
    resolver.dispose();
  });

  it("Slice C2: >600 B mixed AX + shadow status overflow demotes back to ordinary order", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const longLabel = "S".repeat(170);
    const fillerTexts = Array.from({ length: 50 }, (_, i) => ({
      nodeId: `b-filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Filler ${i} ${"f".repeat(80)}` },
    }));
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/status-bytes` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/status-bytes`, title: "StatusBytes" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 23000,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 23001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 23002,
                        backendNodeId: 23002,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Ord Shadow Before"],
                      },
                      {
                        nodeId: 23010,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["role", "status", "aria-label", "Shadow status"],
                        children: [
                          {
                            nodeId: 23011,
                            backendNodeId: 23011,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["aria-label", `BigShadowStatus1 ${longLabel}`],
                          },
                          {
                            nodeId: 23012,
                            backendNodeId: 23012,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["aria-label", `BigShadowStatus2 ${longLabel}`],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: ["ord-ax", "st", ...fillerTexts.map((f) => f.nodeId)],
            },
            { nodeId: "ord-ax", role: { value: "button" }, name: { value: "Ord AX Before" }, backendDOMNodeId: 23100 },
            {
              nodeId: "st",
              role: { value: "status" },
              name: { value: "Mixed status bar" },
              childIds: ["big-ax-1", "big-ax-2"],
            },
            { nodeId: "big-ax-1", role: { value: "button" }, name: { value: `BigAxStatus1 ${longLabel}` }, backendDOMNodeId: 23101 },
            { nodeId: "big-ax-2", role: { value: "button" }, name: { value: `BigAxStatus2 ${longLabel}` }, backendDOMNodeId: 23102 },
            ...fillerTexts,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1507, "1", {
      compact: true,
      maxSerializedContentBytes: 2500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    // First big AX status buttons fit within 600 B ahead of Ord AX Before.
    expect(text).toContain("BigAxStatus1");
    expect(text).toContain("BigAxStatus2");
    expect(text).toContain("Ord AX Before");
    expect(text.indexOf("BigAxStatus2")).toBeLessThan(text.indexOf("Ord AX Before"));
    // Shadow status buttons overflow the 600 B cap and must appear AFTER Ord Shadow Before.
    expect(text).toContain("Ord Shadow Before");
    expect(text).toContain("BigShadowStatus1");
    expect(text).toContain("BigShadowStatus2");
    expect(text.indexOf("Ord Shadow Before")).toBeLessThan(text.indexOf("BigShadowStatus1"));
    resolver.dispose();
  });

  it("Slice C2: preserves shadow-only named region status landmark header without emitting non-status nested region", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/shadow-region` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/shadow-region`, title: "ShadowRegion" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 24000,
                nodeType: 1,
                nodeName: "COLAB-HOST",
                shadowRoots: [
                  {
                    nodeId: 24001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 24010,
                        backendNodeId: 24010,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["role", "region", "aria-label", "Runtime status bar"],
                        children: [
                          {
                            nodeId: 24011,
                            backendNodeId: 24011,
                            nodeType: 1,
                            nodeName: "DIV",
                            attributes: ["role", "region", "aria-label", "Unrelated nested details"],
                          },
                          {
                            nodeId: 24012,
                            backendNodeId: 24012,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["aria-label", "Reconnect"],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return { nodes: [{ nodeId: "r", role: { value: "RootWebArea" } }] };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1508, "1", {
      compact: true,
      interactiveOnly: true,
    });
    const text = res.snapshot.content.content;
    expect(text).toContain('region "Runtime status bar" [shadow]');
    expect(text).not.toMatch(/\[@e\d+\]\s+region "Runtime status bar"/);
    expect(text).toContain('button "Reconnect" [shadow]');
    expect(text).not.toContain("Unrelated nested details");
    resolver.dispose();
  });

  it("Slice C2: DOM-hidden child inside status or modal does not inherit priority under includeHidden: true", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fillerTexts = Array.from({ length: 40 }, (_, i) => ({
      nodeId: `h-filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Hidden test noise ${i} ${"x".repeat(70)}` },
    }));
    const fake = createFakeCdpPort((_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/hidden-inherit` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/hidden-inherit`, title: "HiddenInherit" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 25010,
                backendNodeId: 25010,
                nodeType: 1,
                nodeName: "DIV",
                attributes: ["role", "status", "aria-label", "Active status bar"],
                children: [
                  {
                    nodeId: 25011,
                    backendNodeId: 25011,
                    nodeType: 1,
                    nodeName: "DIALOG",
                    attributes: [],
                    children: [
                      {
                        nodeId: 25012,
                        backendNodeId: 25012,
                        nodeType: 1,
                        nodeName: "BUTTON",
                      },
                    ],
                  },
                ],
              },
              {
                nodeId: 25020,
                backendNodeId: 25020,
                nodeType: 1,
                nodeName: "DIALOG",
                attributes: ["open", ""],
                children: [
                  {
                    nodeId: 25021,
                    backendNodeId: 25021,
                    nodeType: 1,
                    nodeName: "DIV",
                    attributes: ["hidden", ""],
                    children: [
                      {
                        nodeId: 25022,
                        backendNodeId: 25022,
                        nodeType: 1,
                        nodeName: "BUTTON",
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: ["ord-btn", "st-bar", "open-dlg", ...fillerTexts.map((f) => f.nodeId)],
            },
            { nodeId: "ord-btn", role: { value: "button" }, name: { value: "Ordinary Visible" }, backendDOMNodeId: 25001 },
            {
              nodeId: "st-bar",
              role: { value: "status" },
              name: { value: "Active status bar" },
              backendDOMNodeId: 25010,
              childIds: ["st-vis-btn", "st-closed-dlg"],
            },
            { nodeId: "st-vis-btn", role: { value: "button" }, name: { value: "Visible Status Btn" }, backendDOMNodeId: 25013 },
            {
              nodeId: "st-closed-dlg",
              role: { value: "dialog" },
              name: { value: "Closed In Status" },
              backendDOMNodeId: 25011,
              childIds: ["st-closed-btn"],
            },
            {
              nodeId: "st-closed-btn",
              role: { value: "button" },
              name: { value: "Closed Status Child Btn" },
              backendDOMNodeId: 25012,
            },
            {
              nodeId: "open-dlg",
              role: { value: "dialog" },
              name: { value: "Open Modal" },
              backendDOMNodeId: 25020,
              childIds: ["dlg-vis-btn", "dlg-hidden-wrap"],
            },
            { nodeId: "dlg-vis-btn", role: { value: "button" }, name: { value: "Visible Modal Btn" }, backendDOMNodeId: 25023 },
            {
              nodeId: "dlg-hidden-wrap",
              role: { value: "generic" },
              backendDOMNodeId: 25021,
              childIds: ["dlg-hidden-btn"],
            },
            {
              nodeId: "dlg-hidden-btn",
              role: { value: "button" },
              name: { value: "Hidden Modal Child Btn" },
              backendDOMNodeId: 25022,
            },
            ...fillerTexts,
          ],
        };
      }
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1509, "1", {
      compact: true,
      includeHidden: true,
      maxSerializedContentBytes: 1500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    // Visible modal button is Group 1, ahead of visible status button.
    expect(text).toContain("Visible Modal Btn");
    expect(text).toContain("Visible Status Btn");
    expect(text).toContain("Ordinary Visible");
    expect(text.indexOf("Visible Modal Btn")).toBeLessThan(text.indexOf("Visible Status Btn"));
    // Visible status button stays ahead of Ordinary Visible.
    expect(text.indexOf("Visible Status Btn")).toBeLessThan(text.indexOf("Ordinary Visible"));
    // Closed dialog inside status bar must NOT inherit status priority ahead of Ordinary Visible.
    expect(text).toContain("Closed Status Child Btn");
    expect(text.indexOf("Ordinary Visible")).toBeLessThan(text.indexOf("Closed Status Child Btn"));
    // DOM-hidden child inside open modal must NOT inherit modal priority ahead of Visible Status Btn.
    expect(text).toContain("Hidden Modal Child Btn");
    expect(text.indexOf("Visible Status Btn")).toBeLessThan(text.indexOf("Hidden Modal Child Btn"));
    expect(text.indexOf("Ordinary Visible")).toBeLessThan(text.indexOf("Hidden Modal Child Btn"));
    resolver.dispose();
  });

  it("preflights serialized shadow status-line bytes before box probing so oversized status buttons do not starve ordinary shadow buttons", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const longLabel = "S".repeat(170);
    const fillerTexts = Array.from({ length: 50 }, (_, i) => ({
      nodeId: `r3h2-filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Filler ${i} ${"f".repeat(80)}` },
    }));
    const oversizedStatusButtons = Array.from({ length: 70 }, (_, i) => ({
      nodeId: 26010 + i,
      backendNodeId: 26010 + i,
      nodeType: 1,
      nodeName: "BUTTON",
      attributes: ["aria-label", `BigShadowStatus${i} ${longLabel}`],
    }));
    const probedBackendIds: number[] = [];
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-h2-status-preflight` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-h2-status-preflight`, title: "R3H2" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 26000,
                nodeType: 1,
                nodeName: "HOST",
                shadowRoots: [
                  {
                    nodeId: 26001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 26002,
                        backendNodeId: 26002,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Ord Shadow Before"],
                      },
                      {
                        nodeId: 26005,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["role", "status", "aria-label", "Shadow status"],
                        children: oversizedStatusButtons,
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: ["st", ...fillerTexts.map((f) => f.nodeId)],
            },
            {
              nodeId: "st",
              role: { value: "status" },
              name: { value: "Mixed status bar" },
              childIds: ["big-ax-1", "big-ax-2"],
            },
            {
              nodeId: "big-ax-1",
              role: { value: "button" },
              name: { value: `BigAxStatus1 ${longLabel}` },
              backendDOMNodeId: 26101,
            },
            {
              nodeId: "big-ax-2",
              role: { value: "button" },
              name: { value: `BigAxStatus2 ${longLabel}` },
              backendDOMNodeId: 26102,
            },
            ...fillerTexts,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        if (typeof params?.backendNodeId === "number") {
          probedBackendIds.push(params.backendNodeId);
        }
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1510, "1", {
      compact: true,
      maxSerializedContentBytes: 2500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    expect(probedBackendIds).toContain(26002);
    expect(text).toContain('button "Ord Shadow Before" [shadow]');
    expect(text).toContain("BigShadowStatus0");
    expect(text.indexOf("Ord Shadow Before")).toBeLessThan(text.indexOf("BigShadowStatus0"));
    resolver.dispose();
  });

  it("preserves shadow-only region status landmark named via same-root aria-labelledby and its child button with status priority", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fillerTexts = Array.from({ length: 50 }, (_, i) => ({
      nodeId: `r3m4-filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Filler ${i} ${"f".repeat(80)}` },
    }));
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/r3-m4-labelledby-status` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/r3-m4-labelledby-status`, title: "R3M4" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 27000,
                nodeType: 1,
                nodeName: "COLAB-HOST",
                shadowRoots: [
                  {
                    nodeId: 27001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 27002,
                        backendNodeId: 27002,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Ord Shadow Before"],
                      },
                      {
                        nodeId: 27005,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["id", "status-title"],
                        children: [{ nodeId: 27006, nodeType: 3, nodeValue: "Runtime status bar" }],
                      },
                      {
                        nodeId: 27010,
                        backendNodeId: 27010,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["role", "region", "aria-labelledby", "status-title"],
                        children: [
                          {
                            nodeId: 27012,
                            backendNodeId: 27012,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["aria-label", "Reconnect"],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: fillerTexts.map((f) => f.nodeId),
            },
            ...fillerTexts,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1511, "1", {
      compact: true,
      maxSerializedContentBytes: 1500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    expect(text).toContain('region "Runtime status bar" [shadow]');
    expect(text).not.toMatch(/\[@e\d+\]\s+region "Runtime status bar"/);
    expect(text).toContain('button "Reconnect" [shadow]');
    expect(text).toContain('button "Ord Shadow Before" [shadow]');
    expect(text.indexOf('region "Runtime status bar" [shadow]')).toBeLessThan(
      text.indexOf('button "Ord Shadow Before" [shadow]'),
    );
    expect(text.indexOf('button "Reconnect" [shadow]')).toBeLessThan(
      text.indexOf('button "Ord Shadow Before" [shadow]'),
    );
    resolver.dispose();
  });

  it("preserves shadow-only region status landmark and child button when aria-labelledby overrides a conflicting title", async () => {
    const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
    const fillerTexts = Array.from({ length: 50 }, (_, i) => ({
      nodeId: `status-region-filler-${i}`,
      role: { value: "StaticText" },
      name: { value: `Filler ${i} ${"f".repeat(80)}` },
    }));
    const fake = createFakeCdpPort((_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: { frame: { id: "root", url: `${ORIGIN_A}/status-labelledby-title` } },
        };
      }
      if (method === "Runtime.evaluate") {
        return {
          result: { value: { url: `${ORIGIN_A}/status-labelledby-title`, title: "Runtime Status" } },
        };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            nodeType: 9,
            nodeName: "#document",
            children: [
              {
                nodeId: 28000,
                nodeType: 1,
                nodeName: "COLAB-HOST",
                shadowRoots: [
                  {
                    nodeId: 28001,
                    nodeType: 11,
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 28002,
                        backendNodeId: 28002,
                        nodeType: 1,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Ord Shadow Before"],
                      },
                      {
                        nodeId: 28005,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: ["id", "runtime-status"],
                        children: [{ nodeId: 28006, nodeType: 3, nodeValue: "Runtime status bar" }],
                      },
                      {
                        nodeId: 28010,
                        backendNodeId: 28010,
                        nodeType: 1,
                        nodeName: "DIV",
                        attributes: [
                          "role",
                          "region",
                          "title",
                          "Runtime controls",
                          "aria-labelledby",
                          "runtime-status",
                        ],
                        children: [
                          {
                            nodeId: 28012,
                            backendNodeId: 28012,
                            nodeType: 1,
                            nodeName: "BUTTON",
                            attributes: ["aria-label", "Reconnect"],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              childIds: fillerTexts.map((f) => f.nodeId),
            },
            ...fillerTexts,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", value: { visible: true } } };
      }
      if (method === "Runtime.releaseObject") return {};
      return {};
    });

    const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
    const res = await resolver.captureSnapshot(1512, "1", {
      compact: true,
      maxSerializedContentBytes: 1500,
      inlineFallbackInteractive: true,
    });
    const text = res.snapshot.content.content;
    expect(text).toContain('region "Runtime status bar" [shadow]');
    expect(text).not.toMatch(/\[@e\d+\]\s+region "Runtime status bar"/);
    expect(text).not.toContain("Runtime controls");
    expect(text).toContain('button "Reconnect" [shadow]');
    expect(text).toContain('button "Ord Shadow Before" [shadow]');
    expect(text.indexOf('region "Runtime status bar" [shadow]')).toBeLessThan(
      text.indexOf('button "Ord Shadow Before" [shadow]'),
    );
    expect(text.indexOf('button "Reconnect" [shadow]')).toBeLessThan(
      text.indexOf('button "Ord Shadow Before" [shadow]'),
    );
    resolver.dispose();
  });

  it("applies aria-labelledby precedence over conflicting title for document-level status landmarks", async () => {
    for (const [labelText, titleText, expectPriority] of [
      ["Runtime status bar", "Runtime controls", true],
      ["Runtime controls", "Runtime status bar", false],
    ] as const) {
      const policy = new MinPolicy({ ownExtensionId: OWN_EXT_ID });
      const fillerTexts = Array.from({ length: 50 }, (_, i) => ({
        nodeId: `doc-lbl-filler-${i}`,
        role: { value: "StaticText" },
        name: { value: `Filler ${i} ${"f".repeat(80)}` },
      }));
      const fake = createFakeCdpPort((_target, method, params) => {
        if (method === "Page.getFrameTree") {
          return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/doc-labelledby-status` } } };
        }
        if (method === "Runtime.evaluate") {
          return { result: { value: { url: `${ORIGIN_A}/doc-labelledby-status`, title: "DocStatus" } } };
        }
        if (method === "DOM.getDocument") {
          return {
            root: {
              nodeId: 1,
              nodeType: 9,
              nodeName: "#document",
              children: [
                {
                  nodeId: 28000,
                  nodeType: 1,
                  nodeName: "HOST-ORD",
                  shadowRoots: [
                    {
                      nodeId: 28001,
                      nodeType: 11,
                      shadowRootType: "open",
                      children: [
                        {
                          nodeId: 28002,
                          backendNodeId: 28002,
                          nodeType: 1,
                          nodeName: "BUTTON",
                          attributes: ["aria-label", "Ord Shadow Before"],
                        },
                      ],
                    },
                  ],
                },
                {
                  nodeId: 28010,
                  nodeType: 1,
                  nodeName: "DIV",
                  attributes: ["id", "doc-status-lbl"],
                  children: [{ nodeId: 28011, nodeType: 3, nodeName: "#text", nodeValue: labelText }],
                },
                {
                  nodeId: 28020,
                  nodeType: 1,
                  nodeName: "DIV",
                  attributes: ["role", "region", "title", titleText, "aria-labelledby", "doc-status-lbl"],
                  children: [
                    {
                      nodeId: 28021,
                      nodeType: 1,
                      nodeName: "HOST-BTN",
                      shadowRoots: [
                        {
                          nodeId: 28022,
                          nodeType: 11,
                          shadowRootType: "open",
                          children: [
                            {
                              nodeId: 28023,
                              backendNodeId: 28023,
                              nodeType: 1,
                              nodeName: "BUTTON",
                              attributes: ["aria-label", "Reconnect"],
                            },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          };
        }
        if (method === "Accessibility.getFullAXTree") {
          return {
            nodes: [
              { nodeId: "r", role: { value: "RootWebArea" }, childIds: fillerTexts.map((f) => f.nodeId) },
              ...fillerTexts,
            ],
          };
        }
        if (method === "DOM.getBoxModel") {
          return { model: { content: [1, 1, 20, 1, 20, 20, 1, 20], width: 19, height: 19 } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        if (method === "Runtime.callFunctionOn") return { result: { type: "object", value: { visible: true } } };
        if (method === "Runtime.releaseObject") return {};
        return {};
      });

      const resolver = new TargetResolver({ debuggerTransport: fake.port, policy });
      const res = await resolver.captureSnapshot(expectPriority ? 1513 : 1514, "1", {
        compact: true,
        maxSerializedContentBytes: 1500,
        inlineFallbackInteractive: true,
      });
      const text = res.snapshot.content.content;
      const ordIdx = text.indexOf('button "Ord Shadow Before" [shadow]');
      const recIdx = text.indexOf('button "Reconnect" [shadow]');
      expect(ordIdx).toBeGreaterThanOrEqual(0);
      expect(recIdx).toBeGreaterThanOrEqual(0);
      if (expectPriority) {
        expect(recIdx).toBeLessThan(ordIdx);
      } else {
        expect(ordIdx).toBeLessThan(recIdx);
      }
      resolver.dispose();
    }
  });
});
