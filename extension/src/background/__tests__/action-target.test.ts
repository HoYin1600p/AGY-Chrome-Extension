import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { createActionTarget } from "../action-target.js";
import type { CdpPort } from "../debugger-transport.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  OperationContext,
  PinnedRefIdentity,
  StrictViewportMetrics,
  ValidatedRecipient,
} from "../m3-ports.js";
import {
  GEOMETRY_SETTLE_MAX_ITERATIONS,
  TRANSIENT_VISIBILITY_MAX_RETRIES,
  TRANSIENT_VISIBILITY_POLL_MS,
  TRANSIENT_VISIBILITY_RETRY_BUDGET_MS,
} from "../action-target-types.js";
import { JS_IS_NODE_CONNECTED } from "../action-target-dom-scripts.js";
import { probeNodeConnectedness } from "../action-target-frame-cdp.js";
import { PolicyError, makeProtocolError } from "../min-policy.js";
import type { FrameEntry } from "../frame-reconciler.js";
import { createTabScheduler } from "../tab-scheduler.js";

function makeFakeCdp(
  handler: (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
  ) => unknown | Promise<unknown>,
): { port: CdpPort; calls: Array<{ sessionId?: string; method: string; params?: Record<string, unknown> }> } {
  const calls: Array<{ sessionId?: string; method: string; params?: Record<string, unknown> }> = [];
  const port: CdpPort = {
    attach: vi.fn(async () => "1"),
    detach: vi.fn(async () => undefined),
    getAttachmentGeneration: vi.fn(() => "1"),
    isAttached: vi.fn(() => true),
    sendCommand: vi.fn(async (target, method, params) => {
      calls.push({ sessionId: target.sessionId, method, params });
      if (method === "Page.createIsolatedWorld") {
        const res = (await handler(target, method, params)) as { executionContextId?: number } | undefined;
        return (typeof res?.executionContextId === "number" ? res : { executionContextId: 7 }) as never;
      }
      return (await handler(target, method, params)) as never;
    }),
    getTargets: vi.fn(async () => []),
    onEvent: vi.fn(() => () => undefined),
    onDetach: vi.fn(() => () => undefined),
  };
  return { port, calls };
}

function makeFakeResolver(
  frames: Record<string, FrameEntry>,
  viewport: StrictViewportMetrics = {
    viewportWidth: 800,
    viewportHeight: 600,
    pageX: 0,
    pageY: 0,
    devicePixelRatio: 1,
    zoom: 1,
  },
  overrides: Partial<ActionTargetResolverPort> = {},
): ActionTargetResolverPort {
  const isAllowedChain = (frameId: string): boolean => {
    const visited = new Set<string>();
    let cur: string | null = frameId;
    while (cur !== null) {
      if (visited.has(cur)) return false;
      visited.add(cur);
      const entry: FrameEntry | undefined = frames[cur];
      if (!entry || !entry.allowed || entry.provisional === true || entry.identityDegraded === true) {
        return false;
      }
      if (cur === "root") return true;
      cur = entry.parentFrameId;
    }
    return false;
  };
  return {
    ensureTabPrepared: vi.fn(async () => "1"),
    rotateLogicalGeneration: vi.fn(),
    refreshFrameTreeForAction: vi.fn(async () => frames.root!),
    captureSnapshot: vi.fn(),
    readText: vi.fn(),
    refreshRefBoxes: vi.fn(async (_t, _d, refs) => refs),
    verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
    getLayoutMetrics: vi.fn(async () => ({ devicePixelRatio: 1, viewportWidth: 800, viewportHeight: 600 })),
    getStrictViewport: vi.fn(async () => viewport),
    evaluateTextPredicate: vi.fn(async () => ({ evaluationComplete: true, matched: false, truncated: false })),
    pinRefIdentity: vi.fn((_tabId, docGen, ref, attGen): PinnedRefIdentity => ({
      ref,
      tabId: 1,
      attachmentGeneration: attGen,
      documentGeneration: docGen,
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    })),
    isFrameAndAncestorsAllowedById: vi.fn((_t, fId) => isAllowedChain(fId)),
    getFrameEntry: vi.fn((_t, fId) => frames[fId]),
    getSessionIncarnation: vi.fn((_t, sId) => (sId ? 1 : null)),
    getChildDocRevision: vi.fn(() => 0),
    captureAncestorFrameDeps: vi.fn(() => []),
    findActiveRefByBackendNode: vi.fn(() => undefined),
    projectBoxToRoot: vi.fn(async (_t, _f, box) => box),
    ...overrides,
  };
}

function makeCtx(cdp: CdpPort, signal = new AbortController().signal): OperationContext {
  return {
    tabId: 1,
    physicalAttachId: "phys-1",
    getAttachmentGeneration: () => "1",
    scopedCdp: cdp,
    signal,
    progress: {
      phase: "preparing",
      mutatingDispatched: false,
      decisiveDispatched: false,
      confirmed: false,
      witnessKind: "decisive_dispatched_or_settled",
      stepsCompleted: 0,
    },
    deadlineAtMs: Date.now() + 10_000,
    trackRawOperation: (_label, factory) => factory(),
    isTerminated: () => false,
    assertActive: () => undefined,
    registerCleanup: () => undefined,
    unregisterCleanup: () => undefined,
  };
}

const ROOT_FRAME: FrameEntry = {
  frameId: "root",
  parentFrameId: null,
  sessionId: null,
  sessionIncarnation: null,
  url: "https://a.example/page",
  origin: "https://a.example",
  allowed: true,
};

describe("action-target", () => {
  it("resolvePointerTarget never scrolls coordinate targets and rejects missing hit-test frameId fail-closed", async () => {
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 42 }; // missing frameId!
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    await expect(
      target.resolvePointerTarget(
        1,
        "1",
        { type: "coords", x: 50, y: 60, expectedDocumentGeneration: "1" },
        {},
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN",
    );
    expect(fake.calls.some((c) => c.method === "DOM.scrollIntoViewIfNeeded")).toBe(false);
  });

  it("resolvePointerTarget enforces child frame policy BEFORE touching OOPIF session even with force: true", async () => {
    const blockedChild: FrameEntry = {
      frameId: "blocked-oopif",
      parentFrameId: "root",
      sessionId: "sess-blocked",
      sessionIncarnation: 1,
      url: "chrome-extension://own/secret.html",
      origin: "opaque",
      allowed: false,
      blockedCode: "OWN_ORIGIN_BLOCKED",
    };
    const fake = makeFakeCdp((target, method) => {
      if (target.sessionId === "sess-blocked") {
        throw new Error(`Must NOT dispatch ${method} to blocked OOPIF!`);
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 77, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 77, nodeName: "IFRAME", frameId: "blocked-oopif" } };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 10, 210, 10, 210, 110, 10, 110] } };
      }
      return {};
    });
    const target = createActionTarget(
      makeFakeResolver({ root: ROOT_FRAME, "blocked-oopif": blockedChild }),
    );
    await expect(
      target.resolvePointerTarget(
        1,
        "1",
        { type: "coords", x: 50, y: 50, expectedDocumentGeneration: "1" },
        { force: true },
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "OWN_ORIGIN_BLOCKED",
    );
    expect(fake.calls.filter((c) => c.sessionId === "sess-blocked")).toEqual([]);
  });

  it("resolvePointerTarget treats iframe border hit as the iframe itself without descending", async () => {
    const child: FrameEntry = {
      frameId: "child-ok",
      parentFrameId: "root",
      sessionId: "sess-child",
      sessionIncarnation: 1,
      url: "https://b.example/embed",
      origin: "https://b.example",
      allowed: true,
    };
    const fake = makeFakeCdp((target, method) => {
      if (target.sessionId === "sess-child") {
        throw new Error(`Must NOT descend into child on border hit (${method})!`);
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 88, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 88, nodeName: "IFRAME", frameId: "child-ok" } };
      }
      if (method === "DOM.getBoxModel") {
        // Click at (10, 10) hits outer border [8..212], NOT content [20..200].
        return {
          model: {
            border: [8, 8, 212, 8, 212, 112, 8, 112],
            content: [20, 20, 200, 20, 200, 100, 20, 100],
          },
        };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", subtype: "null", value: null } };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME, "child-ok": child }));
    const recipient = await target.resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
      {},
      makeCtx(fake.port),
    );
    expect(recipient.frameId).toBe("root");
    expect(recipient.backendNodeId).toBe(88);
    expect(recipient.tagName).toBe("iframe");
  });

  it("resolvePointerTarget descends into OOPIF adding child scroll offset and runs mandatory hit-test even with force: true", async () => {
    const child: FrameEntry = {
      frameId: "child-oopif",
      parentFrameId: "root",
      sessionId: "sess-oopif",
      sessionIncarnation: 1,
      url: "https://b.example/form",
      origin: "https://b.example",
      allowed: true,
    };
    const fake = makeFakeCdp((target, method, params) => {
      if (target.sessionId === "sess-oopif") {
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { pageX: 15, pageY: 30, clientWidth: 400, clientHeight: 300, scale: 1 } };
        }
        if (method === "DOM.getNodeForLocation") {
          // Root click (100, 80) - iframe content origin (20, 20) + child scroll (15, 30) = (95, 90)
          expect(params).toEqual({ x: 95, y: 90, includeUserAgentShadowDOM: false });
          return { backendNodeId: 555, frameId: "child-oopif" };
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 555, nodeName: "INPUT", attributes: ["type", "text"] } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-555" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return {};
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 99, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 99, nodeName: "IFRAME", frameId: "child-oopif" } };
      }
      if (method === "DOM.getBoxModel") {
        return { model: { content: [20, 20, 420, 20, 420, 320, 20, 320] } };
      }
      return {};
    });
    const target = createActionTarget(
      makeFakeResolver({ root: ROOT_FRAME, "child-oopif": child }),
    );
    const recipient = await target.resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 100, y: 80, expectedDocumentGeneration: "1" },
      { force: true },
      makeCtx(fake.port),
    );
    expect(recipient.frameId).toBe("child-oopif");
    expect(recipient.sessionId).toBe("sess-oopif");
    expect(recipient.backendNodeId).toBe(555);
    expect(recipient.editable).toBe(true);
  });

  it("resolvePointerTarget ref path performs 2 matching geometry checks and allows associated label hit", async () => {
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 110, 10, 110, 50, 10, 50] } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: 101, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-ctrl") {
          return {
            node: { backendNodeId: 100, nodeName: "INPUT", attributes: ["type", "checkbox"] },
          };
        }
        return { node: { backendNodeId: 101, nodeName: "LABEL" } };
      }
      if (method === "DOM.resolveNode") {
        return { object: { objectId: "obj-1" } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("lbl.control")) {
          return { result: { objectId: "obj-ctrl" } };
        }
        return {
          result: {
            value: {
              matched: true,
              targetIsLabel: false,
              matchedViaCoveringLabel: true,
              coveringLabelIsLeaf: true,
            },
          },
        };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const recipient = await target.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(recipient.backendNodeId).toBe(101);
    expect(recipient.pinnedLabelBackendNodeId).toBe(101);
    expect(recipient.associatedControlBackendNodeId).toBe(100);
    expect(fake.calls.filter((c) => c.method === "DOM.getBoxModel").length).toBeGreaterThanOrEqual(2);
  });

  it("resolveFocusedRecipient descends into OOPIF without clicking and enforces blocked frame policy", async () => {
    const blocked: FrameEntry = {
      frameId: "blocked-f",
      parentFrameId: "root",
      sessionId: "sess-b",
      sessionIncarnation: 1,
      url: "chrome-extension://own/secret.html",
      origin: "opaque",
      allowed: false,
      blockedCode: "OWN_ORIGIN_BLOCKED",
    };
    const fake = makeFakeCdp((target, method) => {
      if (target.sessionId === "sess-b") {
        throw new Error(`Must NOT dispatch ${method} to blocked focused iframe!`);
      }
      if (method === "Runtime.evaluate") {
        return { result: { objectId: "obj-root" } };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 50, nodeName: "IFRAME", frameId: "blocked-f" } };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME, "blocked-f": blocked }));
    await expect(
      target.resolveFocusedRecipient(1, "1", { requireEditable: true }, makeCtx(fake.port)),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "OWN_ORIGIN_BLOCKED",
    );
    expect(fake.calls.some((c) => c.method.startsWith("Input."))).toBe(false);
  });

  it("inspectRefState uses PinnedRefIdentity independently of ref map and reports doc_replaced on childDocRevision drift", async () => {
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-ref" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: { attached: true, visible: true, enabled: true, reason: "ok" } } };
      }
      return {};
    });
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    const target = createActionTarget(resolver);
    const pinned: PinnedRefIdentity = {
      ref: "@e99",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 99,
      childDocRevision: 2,
      ancestorFrameDeps: [],
    };
    vi.mocked(resolver.getChildDocRevision).mockReturnValue(2);
    expect(await target.inspectRefState(1, "1", pinned, fake.port, new AbortController().signal)).toMatchObject({
      exists: true,
      attached: true,
      visible: true,
      enabled: true,
      reason: "ok",
    });
    vi.mocked(resolver.getChildDocRevision).mockReturnValue(3);
    expect(await target.inspectRefState(1, "1", pinned, fake.port, new AbortController().signal)).toMatchObject({
      exists: false,
      attached: false,
      reason: "doc_replaced",
    });
  });

  it("inspectFormControl, inspectScrollTarget, and verifyFullSelectionOwned return typed results", async () => {
    const recipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 200,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-ctl" } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 10, frameId: "root" };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 10, nodeName: "DIV" } };
      if (method === "Runtime.evaluate") {
        return { result: { value: { scrollLeft: 0, scrollTop: 50, maxScrollLeft: 0, maxScrollTop: 500 } } };
      }
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: {
              tagName: "select",
              inputType: "",
              disabled: false,
              multiple: false,
              value: "b",
              selectedIndex: 1,
              options: [{ index: 0, value: "a", text: "A", disabled: false, groupDisabled: false }],
            },
          },
        };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const ctx = makeCtx(fake.port);
    const form = await target.inspectFormControl(1, recipient, ctx);
    expect(form.tagName).toBe("select");
    expect(form.selectedIndex).toBe(1);

    const scroll = await target.inspectScrollTarget(1, "1", null, ctx);
    expect(scroll.scrollTop).toBe(50);
    expect(scroll.maxScrollTop).toBe(500);

    vi.mocked(fake.port.sendCommand).mockImplementationOnce(async () => ({ executionContextId: 7 }) as never);
    vi.mocked(fake.port.sendCommand).mockImplementationOnce(async () => ({ object: { objectId: "obj-sel" } }) as never);
    vi.mocked(fake.port.sendCommand).mockImplementationOnce(async () => ({ result: { value: true } }) as never);
    expect(await target.verifyFullSelectionOwned(1, recipient, ctx)).toBe(true);
  });

  it("inspectFormControl unwraps enclosing label to its associated checkbox/radio control", async () => {
    let capturedFn = "";
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-label" } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.callFunctionOn") {
        capturedFn = String(params?.functionDeclaration ?? "");
        return {
          result: {
            value: {
              tagName: "input",
              inputType: "checkbox",
              disabled: false,
              multiple: false,
              checked: true,
              value: "on",
            },
          },
        };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const labelRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 205,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      tagName: "label",
    };
    const info = await target.inspectFormControl(1, labelRecipient, makeCtx(fake.port));
    expect(info.tagName).toBe("input");
    expect(info.inputType).toBe("checkbox");
    expect(info.checked).toBe(true);
    expect(capturedFn).toContain("node.control || byFor");
    expect(capturedFn).toContain("ctlType === 'checkbox' || ctlType === 'radio'");
    expect(capturedFn).toContain("selfTag !== 'input' && selfTag !== 'textarea' && selfTag !== 'select'");
  });

  it("inspectScrollTarget walks ancestors from hit-tested child to find enclosing scrollable container", async () => {
    const capturedFns: string[] = [];
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 301, frameId: "root" };
      if (method === "DOM.describeNode" && params?.objectId === "obj-scroll-container") {
        return { node: { backendNodeId: 400, nodeName: "DIV" } };
      }
      if (method === "DOM.describeNode") return { node: { backendNodeId: 301, nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-scroll-child" } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("__exhausted")) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        capturedFns.push(fn);
        if (params?.returnByValue === false) {
          return { result: { objectId: "obj-scroll-container" } };
        }
        return {
          result: {
            value: {
              scrollLeft: 0,
              scrollTop: 120,
              maxScrollLeft: 480,
              maxScrollTop: 720,
            },
          },
        };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const res = await target.inspectScrollTarget(
      1,
      "1",
      { type: "coords", x: 100, y: 100, expectedDocumentGeneration: "1" },
      makeCtx(fake.port),
    );
    expect(res.isScrollableElement).toBe(true);
    expect(res.containerBackendNodeId).toBe(400);
    expect(res.scrollTop).toBe(120);
    expect(res.maxScrollTop).toBe(720);
    expect(capturedFns[0]).toContain("node.parentNode || (node.nodeType === 11 ? node.host : null)");
    expect(capturedFns[0]).toContain("node === docRoot || node === document.documentElement || node === document.body");

    const direct = await target.readContainerScroll!(1, res.recipient, 400, makeCtx(fake.port));
    expect(direct.scrollTop).toBe(120);
  });

  it("R1: uses isolated world for root focus inspection and treats bare contenteditable as editable", async () => {
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
      if (method === "Runtime.evaluate") {
        expect(params?.contextId).toBe(42);
        return { result: { objectId: "obj-ce" } };
      }
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 77, nodeName: "DIV", attributes: ["contenteditable", ""] } };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const recipient = await target.resolveFocusedRecipient(
      1,
      "1",
      { requireEditable: true },
      makeCtx(fake.port),
    );
    expect(recipient.editable).toBe(true);
    expect(recipient.backendNodeId).toBe(77);
    expect(fake.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(true);
  });

  it("R1: maps 'Could not compute box model' to retryable ELEMENT_NOT_VISIBLE", async () => {
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        throw new Error("Could not compute box model.");
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    await expect(
      target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        {},
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
        err.protocolError.outcome === "not_started" &&
        err.protocolError.retryable === true,
    );
  });

  it("R1: inspectRefState returns session_inaccessible on transport errors and not_found on missing node errors", async () => {
    const pinned: PinnedRefIdentity = {
      ref: "@e5",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 5,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    const fakeTransportErr = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") throw new Error("Execution context was destroyed.");
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    expect(
      await target.inspectRefState(1, "1", pinned, fakeTransportErr.port, new AbortController().signal),
    ).toMatchObject({ exists: false, reason: "session_inaccessible" });

    const fakeMissingErr = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") throw new Error("No node with given id found");
      return {};
    });
    expect(
      await target.inspectRefState(1, "1", pinned, fakeMissingErr.port, new AbortController().signal),
    ).toMatchObject({ exists: false, reason: "not_found" });
  });

  it("R1: untargeted inspectScrollTarget enforces frame origin policy at viewport center", async () => {
    const blockedChild: FrameEntry = {
      frameId: "blocked-center",
      parentFrameId: "root",
      sessionId: "sess-bc",
      sessionIncarnation: 1,
      url: "chrome-extension://own/secret.html",
      origin: "opaque",
      allowed: false,
      blockedCode: "OWN_ORIGIN_BLOCKED",
    };
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 91, frameId: "root" };
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 91, nodeName: "IFRAME", frameId: "blocked-center" } };
      }
      return {};
    });
    const target = createActionTarget(
      makeFakeResolver({ root: ROOT_FRAME, "blocked-center": blockedChild }),
    );
    await expect(
      target.inspectScrollTarget(1, "1", null, makeCtx(fake.port)),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "OWN_ORIGIN_BLOCKED",
    );
  });

  it("R1: iframe hit-test maps normalized quad coords into parent contentBox with child scroll offset", async () => {
    const child: FrameEntry = {
      frameId: "scaled-oopif",
      parentFrameId: "root",
      sessionId: "sess-scaled",
      sessionIncarnation: 1,
      url: "https://b.example/scaled",
      origin: "https://b.example",
      allowed: true,
    };
    const fake = makeFakeCdp((t, method, params) => {
      if (t.sessionId === "sess-scaled") {
        if (method === "Page.getLayoutMetrics") {
          return { cssVisualViewport: { pageX: 10, pageY: 20, clientWidth: 1280, clientHeight: 720, scale: 1 } };
        }
        if (method === "DOM.getNodeForLocation") {
          // Root click (100, 50) is center (u=0.5, v=0.5) of content [0..200, 0..100] -> (100+10, 50+20) = (110, 70).
          expect(params).toEqual({ x: 110, y: 70, includeUserAgentShadowDOM: false });
          return { backendNodeId: 777, frameId: "scaled-oopif" };
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 777, nodeName: "BUTTON" } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-777" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return {};
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 88, frameId: "root" };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 88, nodeName: "IFRAME", frameId: "scaled-oopif" } };
      if (method === "DOM.getBoxModel") return { model: { content: [0, 0, 200, 0, 200, 100, 0, 100] } };
      return {};
    });
    const target = createActionTarget(
      makeFakeResolver({ root: ROOT_FRAME, "scaled-oopif": child }),
    );
    const rec = await target.resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 100, y: 50, expectedDocumentGeneration: "1" },
      { force: true },
      makeCtx(fake.port),
    );
    expect(rec.backendNodeId).toBe(777);
  });

  it("R1: verifyFullSelectionOwned handles Shadow DOM focus and non-selectionStart inputs", async () => {
    let capturedFn = "";
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-email" } };
      if (method === "Runtime.callFunctionOn") {
        capturedFn = String(params?.functionDeclaration ?? "");
        return { result: { value: true } };
      }
      return {};
    });
    const rec: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 333,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    expect(await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port))).toBe(true);
    expect(capturedFn).toContain("root.nodeType === 11 && root.host");
    expect(capturedFn).toContain("typeof el.selectionStart === 'number'");
  });

  it("R1-A/C: iframe hit-test ignores mismatched OOPIF cssVisualViewport size, and inspectFormControl reads textContent for contenteditable", async () => {
    const child: FrameEntry = {
      frameId: "layout-oopif",
      parentFrameId: "root",
      sessionId: "sess-layout",
      sessionIncarnation: 1,
      url: "https://b.example/layout",
      origin: "https://b.example",
      allowed: true,
    };
    const fake = makeFakeCdp((t, method, params) => {
      if (t.sessionId === "sess-layout") {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 400, clientHeight: 200 },
            cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 1280, clientHeight: 720, scale: 1 },
          };
        }
        if (method === "DOM.getNodeForLocation") {
          // u=0.5, v=0.5 of content [0..200, 0..100] maps to (100, 50) in child local box coords.
          expect(params).toEqual({ x: 100, y: 50, includeUserAgentShadowDOM: false });
          return { backendNodeId: 888, frameId: "layout-oopif" };
        }
        if (method === "DOM.describeNode") return { node: { backendNodeId: 888, nodeName: "BUTTON" } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-888" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return {};
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 88, frameId: "root" };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 88, nodeName: "IFRAME", frameId: "layout-oopif" } };
      if (method === "DOM.getBoxModel") return { model: { content: [0, 0, 200, 0, 200, 100, 0, 100] } };
      return {};
    });
    const target = createActionTarget(
      makeFakeResolver({ root: ROOT_FRAME, "layout-oopif": child }),
    );
    const rec = await target.resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 100, y: 50, expectedDocumentGeneration: "1" },
      { force: true },
      makeCtx(fake.port),
    );
    expect(rec.backendNodeId).toBe(888);

    let inspectFn = "";
    const ceFake = makeFakeCdp((_t, method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-ce" } };
      if (method === "Runtime.callFunctionOn") {
        inspectFn = String(params?.functionDeclaration ?? "");
        return {
          result: {
            value: {
              tagName: "div",
              inputType: "",
              disabled: false,
              readOnly: false,
              contentEditable: true,
              multiple: false,
              value: "old-editable",
            },
          },
        };
      }
      return {};
    });
    const ceRec: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 444,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      tagName: "div",
      editable: true,
    };
    const info = await target.inspectFormControl(1, ceRec, makeCtx(ceFake.port));
    expect(info.contentEditable).toBe(true);
    expect(info.value).toBe("old-editable");
    expect(inspectFn).toContain("readEditableDom(el)");
  });

  it("R2: rejects 'Detached while handling command' and missing objectId as session_inaccessible, and checks doc_replaced first in inspectRefState", async () => {
    const pinned: PinnedRefIdentity = {
      ref: "@e5",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 5,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));

    // documentGeneration mismatch returns doc_replaced immediately without CDP calls.
    const untouched = makeFakeCdp(() => ({}));
    expect(
      await target.inspectRefState(1, "2", pinned, untouched.port, new AbortController().signal),
    ).toMatchObject({ exists: false, reason: "doc_replaced" });
    expect(untouched.calls).toEqual([]);

    // Generic detach error ("Detached while handling command") must NOT report not_found.
    const detachErrFake = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") throw new Error("Detached while handling command.");
      return {};
    });
    expect(
      await target.inspectRefState(1, "1", pinned, detachErrFake.port, new AbortController().signal),
    ).toMatchObject({ exists: false, reason: "session_inaccessible" });

    // Missing/empty objectId must report session_inaccessible.
    const emptyObjFake = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: {} };
      return {};
    });
    expect(
      await target.inspectRefState(1, "1", pinned, emptyObjFake.port, new AbortController().signal),
    ).toMatchObject({ exists: false, reason: "session_inaccessible" });
  });

  it("R2: revalidatePointerTarget supports allowDifferentNode and uses outcome:'unknown' after mutatingDispatched", async () => {
    const recipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      point: { x: 50, y: 50 },
    };
    const fake = makeFakeCdp((_t, method) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 202, frameId: "root" };
      if (method === "DOM.describeNode") return { node: { backendNodeId: 202, nodeName: "DIV" } };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-202" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { type: "object", subtype: "null", value: null } };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const fresh = await target.revalidatePointerTarget(
      1,
      recipient,
      { allowDifferentNode: true },
      makeCtx(fake.port),
    );
    expect(fresh.backendNodeId).toBe(202);

    // Mutating already dispatched + leaf mismatch -> outcome: "unknown", retryable: false.
    const ctxMutated = makeCtx(fake.port);
    ctxMutated.progress.mutatingDispatched = true;
    await expect(
      target.revalidatePointerTarget(1, recipient, {}, ctxMutated),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.outcome === "unknown" &&
        err.protocolError.retryable === false,
    );

    // Live docGen mismatch enforced via assertDocumentGeneration.
    const ctxDocMismatch = makeCtx(fake.port);
    ctxDocMismatch.progress.mutatingDispatched = true;
    ctxDocMismatch.assertDocumentGeneration = () => {
      throw new PolicyError(
        { code: "STALE_ELEMENT_REF", message: "doc changed", outcome: "unknown", retryable: false },
      );
    };
    await expect(
      target.revalidatePointerTarget(1, recipient, { allowDifferentNode: true }, ctxDocMismatch),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.outcome === "unknown",
    );
  });

  it("R2: resolveFocusedRecipient allowAncestorMatch accepts composed ancestor and verifyFullSelectionOwned uses Range boundaries", async () => {
    const fake = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "Runtime.evaluate") return { result: { objectId: "obj-host" } };
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 10, nodeName: "DIV", attributes: ["contenteditable", "true"] } };
      }
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-node" } };
      if (method === "Runtime.callFunctionOn") return { result: { value: true } };
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const expectedRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 20, // inner descendant inside open shadow root
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    const focused = await target.resolveFocusedRecipient(
      1,
      "1",
      { requireEditable: true, expectedRecipient, allowAncestorMatch: true },
      makeCtx(fake.port),
    );
    expect(focused.backendNodeId).toBe(10);

    // Verify contenteditable full-selection check uses Range boundaries (beforeRange/afterRange).
    let capturedFn = "";
    const selFake = makeFakeCdp((_t, method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-ce" } };
      if (method === "Runtime.callFunctionOn") {
        capturedFn = String(params?.functionDeclaration ?? "");
        return { result: { value: true } };
      }
      return {};
    });
    expect(await target.verifyFullSelectionOwned(1, expectedRecipient, makeCtx(selFake.port))).toBe(true);
    expect(capturedFn).toContain("beforeRange.setEnd(range.startContainer, range.startOffset)");
    expect(capturedFn).toContain("afterRange.setStart(range.endContainer, range.endOffset)");
    expect(capturedFn).toContain("beforeRange.toString().trim().length === 0");
  });

  it("R3: allowAncestorMatch rejects non-editable body/html, allowDifferentNode rejects cross-frame swap, inspectRefState rechecks post-await, and verifyFullSelectionOwned checks whiteSpace", async () => {
    // (a) allowAncestorMatch rejects non-editable <body>.
    {
      const fake = makeFakeCdp((_t, method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate") return { result: { objectId: "obj-body" } };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 1, nodeName: "BODY" } };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-node" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: true } };
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const exp: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 20,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };
      await expect(
        target.resolveFocusedRecipient(1, "1", { expectedRecipient: exp, allowAncestorMatch: true }, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }

    // (b) revalidatePointerTarget({ allowDifferentNode: true }) rejects cross-frame replacement while accepting same-frame moving thumb.
    {
      const otherChild: FrameEntry = {
        frameId: "other-f",
        parentFrameId: "root",
        sessionId: "sess-o",
        sessionIncarnation: 1,
        url: "https://b.example/other",
        origin: "https://b.example",
        allowed: true,
      };
      const fakeCross = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 99, frameId: "other-f" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 99, nodeName: "DIV" } };
        return {};
      });
      const recipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        point: { x: 50, y: 50 },
      };
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME, "other-f": otherChild }));
      await expect(
        target.revalidatePointerTarget(1, recipient, { allowDifferentNode: true }, makeCtx(fakeCross.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }

    // (c) inspectRefState returns doc_replaced when childDocRevision changes during Runtime.callFunctionOn.
    {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      let rev = 1;
      vi.mocked(resolver.getChildDocRevision).mockImplementation(() => rev);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r" } };
        if (method === "Runtime.callFunctionOn") {
          rev = 2;
          return { result: { value: { attached: true, visible: true, enabled: true, reason: "ok" } } };
        }
        return {};
      });
      const target = createActionTarget(resolver);
      const pinned: PinnedRefIdentity = {
        ref: "@e7",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 7,
        childDocRevision: 1,
        ancestorFrameDeps: [],
      };
      expect(
        await target.inspectRefState(1, "1", pinned, fake.port, new AbortController().signal),
      ).toMatchObject({ exists: false, reason: "doc_replaced" });
    }

    // (d) verifyFullSelectionOwned checks computed whiteSpace for pre/pre-wrap/break-spaces without .trim().
    {
      let capturedFn = "";
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-pre" } };
        if (method === "Runtime.callFunctionOn") {
          capturedFn = String(params?.functionDeclaration ?? "");
          return { result: { value: false } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 12,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };
      expect(await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port))).toBe(false);
      // Execute the captured browser function against a minimal DOM/Range harness.
      const runVerify = (whiteSpace: string, text: string, selStart: number, selEnd: number): boolean => {
        const textNode = { nodeType: 3, textContent: text };
        const makeRange = (startContainer: unknown, startOffset: number, endContainer: unknown, endOffset: number) => ({
          startContainer,
          startOffset,
          endContainer,
          endOffset,
          collapsed: startContainer === endContainer && startOffset === endOffset,
          setStart(c: unknown, o: number) {
            this.startContainer = c;
            this.startOffset = o;
          },
          setEnd(c: unknown, o: number) {
            this.endContainer = c;
            this.endOffset = o;
          },
          toString() {
            const s = this.startContainer === textNode ? this.startOffset : this.startOffset === 0 ? 0 : text.length;
            const e = this.endContainer === textNode ? this.endOffset : this.endOffset === 0 ? 0 : text.length;
            return text.slice(Math.min(s, e), Math.max(s, e));
          },
        });
        const selRange = makeRange(textNode, selStart, textNode, selEnd);
        const el = {
          tagName: "DIV",
          isContentEditable: true,
          textContent: text,
          childNodes: [textNode],
          getRootNode: () => doc,
          getAttribute: () => "true",
          contains: (n: unknown) => n === el || n === textNode,
        };
        const doc = {
          activeElement: el,
          createRange: () => makeRange(el, 0, el, el.childNodes.length),
        };
        const win = {
          getSelection: () => ({
            rangeCount: 1,
            isCollapsed: selRange.collapsed,
            getRangeAt: () => selRange,
          }),
          getComputedStyle: () => ({ whiteSpace }),
        };
        return Boolean(runInNewContext(`(${capturedFn}).call(el)`, { el, document: doc, window: win }));
      };
      // Under pre-wrap, omitting leading whitespace MUST return false; full range returns true.
      expect(runVerify("pre-wrap", "  hello", 2, 7)).toBe(false);
      expect(runVerify("pre-wrap", "  hello", 0, 7)).toBe(true);
      // Under normal whitespace, trimmed leading whitespace still counts as full selection.
      expect(runVerify("normal", "  hello", 2, 7)).toBe(true);
    }
  });

  it("R4: inspectRefState rechecks after Runtime.releaseObject, and revalidatePointerTarget compares fresh vs recipient ancestorFrameDeps", async () => {
    // (a) Child revision drift during Runtime.releaseObject invalidates inspectRefState.
    {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      let rev = 1;
      vi.mocked(resolver.getChildDocRevision).mockImplementation(() => rev);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-rel" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { value: { attached: true, visible: true, enabled: true, reason: "ok" } } };
        }
        if (method === "Runtime.releaseObject") {
          rev = 2;
          return {};
        }
        return {};
      });
      const target = createActionTarget(resolver);
      const pinned: PinnedRefIdentity = {
        ref: "@e8",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 8,
        childDocRevision: 1,
        ancestorFrameDeps: [],
      };
      expect(
        await target.inspectRefState(1, "1", pinned, fake.port, new AbortController().signal),
      ).toMatchObject({ exists: false, reason: "doc_replaced" });
    }

    // (b) revalidatePointerTarget({ allowDifferentNode: true }) rejects mismatched fresh.ancestorFrameDeps.
    {
      const childFrame: FrameEntry = {
        frameId: "child-f",
        parentFrameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        url: "https://a.example/child",
        origin: "https://a.example",
        allowed: true,
      };
      const resolver = makeFakeResolver({ root: ROOT_FRAME, "child-f": childFrame });
      const initialDeps = [{ frameId: "root", sessionId: null, sessionIncarnation: null, childDocRevision: 0 }];
      const shiftedDeps = [
        { frameId: "root", sessionId: null, sessionIncarnation: null, childDocRevision: 0 },
        { frameId: "child-f", sessionId: null, sessionIncarnation: null, childDocRevision: 0 },
      ];
      vi.mocked(resolver.captureAncestorFrameDeps).mockReturnValue(shiftedDeps);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 50, frameId: "child-f" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 50, nodeName: "DIV" } };
        return {};
      });
      const recipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "child-f",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 49,
        childDocRevision: 0,
        ancestorFrameDeps: initialDeps,
        point: { x: 50, y: 50 },
      };
      const target = createActionTarget(resolver);
      await expect(
        target.revalidatePointerTarget(1, recipient, { allowDifferentNode: true }, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }
  });

  it("R5: inspectFormControl extracts canonical contentEditable text via readEditableDom", async () => {
    let capturedFn = "";
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-ce-r5" } };
      if (method === "Runtime.callFunctionOn") {
        capturedFn = String(params?.functionDeclaration ?? "");
        return {
          result: {
            value: {
              tagName: "div",
              inputType: "",
              disabled: false,
              readOnly: false,
              contentEditable: true,
              multiple: false,
              value: "",
            },
          },
        };
      }
      return {};
    });
    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    const rec: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 15,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    };
    await target.inspectFormControl(1, rec, makeCtx(fake.port));

    interface MockDomNode {
      nodeType: number;
      tagName?: string;
      nodeValue?: string;
      childNodes?: MockDomNode[];
      textContent: string;
      innerText?: string;
    }
    const txt = (v: string): MockDomNode => ({ nodeType: 3, nodeValue: v, textContent: v });
    const el = (tag: string, children: MockDomNode[] = [], extra?: Partial<MockDomNode>): MockDomNode => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: children,
      textContent: children.map((c) => c.textContent).join(""),
      ...extra,
    });
    const runInspect = (node: MockDomNode): string => {
      const host = {
        ...node,
        tagName: "DIV",
        isContentEditable: true,
        getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
        parentNode: null,
      };
      const out = runInNewContext(`(${capturedFn}).call(el)`, {
        el: host,
        document: { getElementById: () => null },
      }) as { value: string };
      return out.value;
    };

    // 1. <p>line1</p><p><br></p><p>line2</p> -> "line1\n\nline2"
    expect(
      runInspect(el("div", [el("p", [txt("line1")]), el("p", [el("br")]), el("p", [txt("line2")])], { innerText: "line1\n\n\n\n\nline2" })),
    ).toBe("line1\n\nline2");
    // 2. <p>a</p><p>b</p> -> "a\nb"
    expect(runInspect(el("div", [el("p", [txt("a")]), el("p", [txt("b")])]))).toBe("a\nb");
    // 3. <p>a</p><p><br></p> -> "a\n" and <p>a</p> -> "a"
    expect(runInspect(el("div", [el("p", [txt("a")]), el("p", [el("br")])]))).toBe("a\n");
    expect(runInspect(el("div", [el("p", [txt("a")])]))).toBe("a");
    // 4. <p><br></p><p><br></p> -> "\n" and <p><br></p> -> ""
    expect(runInspect(el("div", [el("p", [el("br")]), el("p", [el("br")])]))).toBe("\n");
    expect(runInspect(el("div", [el("p", [el("br")])]))).toBe("");
    // 5. line1<div><br></div><div>line2</div> -> "line1\n\nline2"
    expect(runInspect(el("div", [txt("line1"), el("div", [el("br")]), el("div", [txt("line2")])]))).toBe("line1\n\nline2");
    // 6. <div contenteditable><br></div> -> ""
    expect(runInspect(el("div", [el("br")]))).toBe("");
    // 7. <div contenteditable>  line one\nline two  </div> -> "  line one\nline two  "
    expect(runInspect(el("div", [txt("  line one\nline two  ")]))).toBe("  line one\nline two  ");
    // 8. Fallback mock without childNodes -> innerText
    expect(runInspect({ nodeType: 1, tagName: "DIV", innerText: "line1\n\nline2", textContent: "line1line2" })).toBe("line1\n\nline2");
    // 9. Trailing <br> cases (R6 iterative single-pass semantics)
    expect(runInspect(el("div", [txt("x"), el("br")]))).toBe("x");
    expect(runInspect(el("div", [el("p", [txt("x"), el("br")])]))).toBe("x");
    expect(runInspect(el("div", [txt("x"), el("br"), el("br")]))).toBe("x\n");
    expect(runInspect(el("div", [el("br"), el("br")]))).toBe("\n");
    expect(runInspect(el("div", [txt("x"), el("br"), txt("y")]))).toBe("x\ny");
    // 10. 150-level nested chain completes iteratively without stack overflow.
    let nested: MockDomNode = el("div", [txt("leaf")]);
    for (let i = 0; i < 150; i += 1) {
      nested = el("div", [nested]);
    }
    expect(runInspect(nested)).toBe("leaf");
    // 11. Mixed inline/block trailing <br> cases (R7).
    expect(runInspect(el("div", [el("p", [txt("a")]), txt("x"), el("br")]))).toBe("a\nx");
    expect(runInspect(el("div", [txt("x"), el("br"), el("div", [txt("y")])]))).toBe("x\ny");
    expect(runInspect(el("div", [txt("x"), el("br"), el("br"), el("div", [txt("y")])]))).toBe("x\n\ny");

    // 12. Overflow (> MAX_DEPTH and > MAX_NODES) sets editableOverflow and inspectFormControl rejects CDP_COMMAND_FAILED.
    const runInspectRaw = (node: MockDomNode): { value: string; editableOverflow?: boolean } => {
      const host = {
        ...node,
        tagName: "DIV",
        isContentEditable: true,
        getAttribute: (name: string) => (name === "contenteditable" ? "true" : null),
        parentNode: null,
      };
      return runInNewContext(`(${capturedFn}).call(el)`, {
        el: host,
        document: { getElementById: () => null },
      }) as { value: string; editableOverflow?: boolean };
    };
    let tooDeep: MockDomNode = el("div", [txt("deep")]);
    for (let i = 0; i < 260; i += 1) {
      tooDeep = el("div", [tooDeep]);
    }
    expect(runInspectRaw(tooDeep).editableOverflow).toBe(true);
    const wideChildren = Array.from({ length: 100002 }, () => ({ nodeType: 3, nodeValue: "", textContent: "" }));
    expect(
      runInspectRaw({ nodeType: 1, tagName: "DIV", childNodes: wideChildren, textContent: "" }).editableOverflow,
    ).toBe(true);

    const overflowFake = makeFakeCdp((_t, method) => {
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-overflow" } };
      if (method === "Runtime.callFunctionOn") {
        return {
          result: {
            value: {
              tagName: "div",
              inputType: "",
              disabled: false,
              readOnly: false,
              contentEditable: true,
              multiple: false,
              value: "",
              editableOverflow: true,
            },
          },
        };
      }
      return {};
    });
    const overflowTarget = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
    await expect(
      overflowTarget.inspectFormControl(1, rec, makeCtx(overflowFake.port)),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "CDP_COMMAND_FAILED" &&
        err.protocolError.retryable === false,
    );
  });

  it("R6: resolveFocusedRecipient and hitTestRecursive reject childDocRevision drift during inspection", async () => {
    // (a) resolveFocusedRecipient rejects when childDocRevision bumps during Runtime.releaseObject.
    {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      let rev = 1;
      vi.mocked(resolver.getChildDocRevision).mockImplementation(() => rev);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "Runtime.evaluate") return { result: { objectId: "obj-focus-r6" } };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 21, nodeName: "INPUT" } };
        if (method === "Runtime.releaseObject") {
          rev = 2;
          return {};
        }
        return {};
      });
      const target = createActionTarget(resolver);
      await expect(
        target.resolveFocusedRecipient(1, "1", {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }

    // (b) resolvePointerTarget (hitTestRecursive) rejects when childDocRevision bumps during DOM.describeNode.
    {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      let rev = 1;
      vi.mocked(resolver.getChildDocRevision).mockImplementation(() => rev);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 33, frameId: "root" };
        if (method === "DOM.describeNode") {
          rev = 2;
          return { node: { backendNodeId: 33, nodeName: "BUTTON" } };
        }
        return {};
      });
      const target = createActionTarget(resolver);
      await expect(
        target.resolvePointerTarget(
          1,
          "1",
          { type: "coords", x: 20, y: 20, expectedDocumentGeneration: "1" },
          {},
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }
  });

  it("R7: hitTestRecursive re-checks child frame across DOM.getBoxModel and readChildViewportMetrics, and provisional frames return retryable STALE_ELEMENT_REF", async () => {
    // (a) Child navigates to protected origin during DOM.getBoxModel.
    {
      const childFrame: FrameEntry = {
        frameId: "child-oopif",
        parentFrameId: "root",
        sessionId: "sess-c",
        sessionIncarnation: 1,
        url: "https://b.example/child",
        origin: "https://b.example",
        allowed: true,
      };
      const frames: Record<string, FrameEntry> = { root: ROOT_FRAME, "child-oopif": childFrame };
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 10, frameId: "root" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 10, nodeName: "IFRAME", frameId: "child-oopif" } };
        if (method === "DOM.getBoxModel") {
          frames["child-oopif"] = {
            ...childFrame,
            url: "chrome://settings",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
            hasProtectedEvidence: true,
          };
          return { model: { content: [0, 0, 200, 0, 200, 200, 0, 200], border: [0, 0, 200, 0, 200, 200, 0, 200] } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver(frames));
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 50, y: 50, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN" && err.protocolError.retryable === false,
      );
      expect(fake.calls.some((c) => c.method === "Page.getLayoutMetrics")).toBe(false);
    }

    // (b) Child navigates to protected origin during readChildViewportMetrics (Page.getLayoutMetrics).
    {
      const childFrame: FrameEntry = {
        frameId: "child-oopif",
        parentFrameId: "root",
        sessionId: "sess-c",
        sessionIncarnation: 1,
        url: "https://b.example/child",
        origin: "https://b.example",
        allowed: true,
      };
      const frames: Record<string, FrameEntry> = { root: ROOT_FRAME, "child-oopif": childFrame };
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 10, frameId: "root" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 10, nodeName: "IFRAME", frameId: "child-oopif" } };
        if (method === "DOM.getBoxModel") {
          return { model: { content: [0, 0, 200, 0, 200, 200, 0, 200], border: [0, 0, 200, 0, 200, 200, 0, 200] } };
        }
        if (method === "Page.getLayoutMetrics") {
          frames["child-oopif"] = {
            ...childFrame,
            url: "chrome://settings",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
            hasProtectedEvidence: true,
          };
          return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 200, clientHeight: 200 } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver(frames));
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 50, y: 50, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "PROTECTED_ORIGIN" && err.protocolError.retryable === false,
      );
    }

    // (c) Provisional blank-URL frame (allowed: false, provisional: true, blockedCode: PROTECTED_ORIGIN, no hasProtectedEvidence) -> retryable STALE_ELEMENT_REF.
    {
      const childFrame: FrameEntry = {
        frameId: "child-blank",
        parentFrameId: "root",
        sessionId: "sess-b",
        sessionIncarnation: 1,
        url: "https://b.example/child",
        origin: "https://b.example",
        allowed: true,
      };
      const frames: Record<string, FrameEntry> = { root: ROOT_FRAME, "child-blank": childFrame };
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 40, frameId: "child-blank" };
        if (method === "DOM.describeNode") {
          frames["child-blank"] = {
            ...childFrame,
            url: "",
            origin: "opaque",
            allowed: false,
            provisional: true,
            blockedCode: "PROTECTED_ORIGIN",
          };
          return { node: { backendNodeId: 40, nodeName: "BUTTON" } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver(frames));
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 20, y: 20, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF" && err.protocolError.retryable === true,
      );
    }
  });

  it("R8: initial capture classifies provisional blank-URL frames as retryable STALE_ELEMENT_REF, and readChildViewportMetrics re-checks after Page.createIsolatedWorld", async () => {
    // (a) Initial capture (resolvePointerTarget / captureFrameState) on already-provisional blank-URL child.
    {
      const provisionalChild: FrameEntry = {
        frameId: "child-prov",
        parentFrameId: "root",
        sessionId: "sess-prov",
        sessionIncarnation: 1,
        url: "",
        origin: "opaque",
        allowed: false,
        provisional: true,
        blockedCode: "PROTECTED_ORIGIN",
      };
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 50, frameId: "child-prov" };
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME, "child-prov": provisionalChild }));
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      expect(fake.calls.some((c) => c.method === "DOM.describeNode")).toBe(false);
    }

    // (b) Same-process child drifts to protected origin during Page.createIsolatedWorld in readChildViewportMetrics -> Runtime.evaluate never dispatched.
    {
      const childFrame: FrameEntry = {
        frameId: "child-sp",
        parentFrameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        url: "https://a.example/child",
        origin: "https://a.example",
        allowed: true,
      };
      const frames: Record<string, FrameEntry> = { root: ROOT_FRAME, "child-sp": childFrame };
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 12, frameId: "root" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 12, nodeName: "IFRAME", frameId: "child-sp" } };
        if (method === "DOM.getBoxModel") {
          return { model: { content: [0, 0, 200, 0, 200, 200, 0, 200], border: [0, 0, 200, 0, 200, 200, 0, 200] } };
        }
        if (method === "Page.createIsolatedWorld") {
          frames["child-sp"] = {
            ...childFrame,
            url: "chrome://settings",
            origin: "opaque",
            allowed: false,
            blockedCode: "PROTECTED_ORIGIN",
            hasProtectedEvidence: true,
          };
          return { executionContextId: 17 };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver(frames));
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 50, y: 50, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "PROTECTED_ORIGIN" &&
          err.protocolError.retryable === false,
      );
      expect(fake.calls.some((c) => c.method === "Runtime.evaluate")).toBe(false);
    }

    // (c) Same-process child doc revision bumps during Page.createIsolatedWorld -> Runtime.evaluate never dispatched, throws STALE_ELEMENT_REF.
    {
      const childFrame: FrameEntry = {
        frameId: "child-sp-rev",
        parentFrameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        url: "https://a.example/child",
        origin: "https://a.example",
        allowed: true,
      };
      const resolver = makeFakeResolver({ root: ROOT_FRAME, "child-sp-rev": childFrame });
      let rev = 1;
      vi.mocked(resolver.getChildDocRevision).mockImplementation((_t, fId) => (fId === "child-sp-rev" ? rev : 0));
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 13, frameId: "root" };
        if (method === "DOM.describeNode") return { node: { backendNodeId: 13, nodeName: "IFRAME", frameId: "child-sp-rev" } };
        if (method === "DOM.getBoxModel") {
          return { model: { content: [0, 0, 200, 0, 200, 200, 0, 200], border: [0, 0, 200, 0, 200, 200, 0, 200] } };
        }
        if (method === "Page.createIsolatedWorld") {
          rev = 2;
          return { executionContextId: 18 };
        }
        return {};
      });
      const target = createActionTarget(resolver);
      await expect(
        target.resolvePointerTarget(1, "1", { type: "coords", x: 50, y: 50, expectedDocumentGeneration: "1" }, {}, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.retryable === true,
      );
      expect(fake.calls.some((c) => c.method === "Runtime.evaluate")).toBe(false);
    }
  });

  it("M4: inspectTargetForApproval is side-effect-free for offscreen @eN refs and follows <label> to associated password input", async () => {
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.describeNode") {
        if (params?.backendNodeId === 50) {
          return { node: { backendNodeId: 50, nodeName: "LABEL", attributes: ["for", "pw"] } };
        }
        return {
          node: {
            backendNodeId: 51,
            nodeName: "INPUT",
            attributes: ["id", "pw", "type", "password", "aria-label", "Account Password"],
          },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-label" } };
      if (method === "Runtime.callFunctionOn") return { result: { objectId: "obj-pw" } };
      return {};
    });

    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e5",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 50,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });

    const target = createActionTarget(resolver);
    const binding = await target.inspectTargetForApproval!(
      1,
      { type: "ref", ref: "@e5", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      "root",
      fake.port,
      new AbortController().signal,
    );

    expect(binding.backendNodeId).toBe(51);
    expect(binding.sensitive).toBe(true);
    expect(binding.label).toBe("Account Password");
    expect(binding.origin).toBe("https://a.example");

    // ZERO scroll, ZERO box model, ZERO focus, ZERO click!
    const methods = fake.calls.map((c) => c.method);
    expect(methods).not.toContain("DOM.scrollIntoViewIfNeeded");
    expect(methods).not.toContain("DOM.getBoxModel");
    expect(methods).not.toContain("DOM.focus");
    expect(methods).not.toContain("Input.dispatchMouseEvent");
  });

  it("M4: populates sensitive on ValidatedRecipient and FormControlInspection and suppresses overlay around hit-test", async () => {
    const events: string[] = [];
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getNodeForLocation") {
        events.push("hit-test");
        return { backendNodeId: 77, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        return {
          node: { backendNodeId: 77, nodeName: "INPUT", attributes: ["type", "password"] },
        };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 5 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("__exhausted")) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return {
          result: {
            value: {
              tagName: "input",
              inputType: "text",
              autocomplete: "one-time-code",
              disabled: false,
              readOnly: false,
              contentEditable: false,
              multiple: false,
              value: "",
            },
          },
        };
      }
      return {};
    });

    const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }), {
      overlaySuppressor: {
        acquire: async () => {
          events.push("acquire");
          return () => events.push("release");
        },
      },
    });
    const recipient = await target.resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
      {},
      makeCtx(fake.port),
    );
    expect(recipient.sensitive).toBe(true);
    expect(events).toEqual(["acquire", "hit-test", "release"]);

    const formCtrl = await target.inspectFormControl(1, recipient, makeCtx(fake.port));
    expect(formCtrl.sensitive).toBe(true);
  });

  it("M4: resolvePointerTarget records pinnedBackendNodeId for label-covered checkbox and associatedControlBackendNodeId for <label> ref (skipped on force: true)", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });

    // (a) @eN checkbox (backendNodeId=100) covered by <label> (leaf backendNodeId=101).
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e10",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fakeCheckbox = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 30, 10, 30, 30, 10, 30] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 101, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-cb-ctrl") {
          return {
            node: { backendNodeId: 100, nodeName: "INPUT", attributes: ["id", "cb", "type", "checkbox"] },
          };
        }
        return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "cb"] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 5 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-cb" } };
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("lbl.control")) {
          return { result: { objectId: "obj-cb-ctrl" } };
        }
        return {
          result: {
            value: {
              matched: true,
              targetIsLabel: false,
              matchedViaCoveringLabel: true,
              coveringLabelIsLeaf: true,
            },
          },
        };
      }
      return {};
    });
    const targetCb = createActionTarget(resolver);
    const cbRecipient = await targetCb.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e10", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowLabelHit: true },
      makeCtx(fakeCheckbox.port),
    );
    expect(cbRecipient.backendNodeId).toBe(101);
    expect(cbRecipient.pinnedBackendNodeId).toBe(100);
    expect(cbRecipient.pinnedLabelBackendNodeId).toBe(101);
    expect(cbRecipient.associatedControlBackendNodeId).toBe(100);

    const revalCb = await targetCb.revalidatePointerTarget(
      1,
      cbRecipient,
      { allowLabelHit: true },
      makeCtx(fakeCheckbox.port),
    );
    expect(revalCb.backendNodeId).toBe(101);
    expect(revalCb.pinnedLabelBackendNodeId).toBe(101);
    expect(revalCb.associatedControlBackendNodeId).toBe(100);

    // M4-R5: force: true still runs correspondence check when same frame/session/incarnation,
    // so label-covered checkbox attaches pinnedBackendNodeId without rejecting unrelated occluders.
    const forcedRecipient = await targetCb.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e10", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowLabelHit: true },
      makeCtx(fakeCheckbox.port),
    );
    expect(forcedRecipient.pinnedBackendNodeId).toBe(100);
    expect(forcedRecipient.pinnedLabelBackendNodeId).toBe(101);
    expect(forcedRecipient.associatedControlBackendNodeId).toBe(100);

    // (b) @eN <label for="pw"> (backendNodeId=200) -> associated password <input> (backendNodeId=201).
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e11",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 200,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fakeLabel = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 80, 10, 80, 30, 10, 30] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 200, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-pw") {
          return {
            node: { backendNodeId: 201, nodeName: "INPUT", attributes: ["id", "pw", "type", "password"] },
          };
        }
        return { node: { backendNodeId: 200, nodeName: "LABEL", attributes: ["for", "pw"] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 6 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-label" } };
      if (method === "Runtime.callFunctionOn") return { result: { objectId: "obj-pw" } };
      return {};
    });
    const labelRecipient = await createActionTarget(resolver).resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e11", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowLabelHit: true },
      makeCtx(fakeLabel.port),
    );
    expect(labelRecipient.backendNodeId).toBe(200);
    expect(labelRecipient.pinnedBackendNodeId).toBe(200);
    expect(labelRecipient.associatedControlBackendNodeId).toBe(201);
    expect(labelRecipient.sensitive).toBe(true);
  });

  it("M4-R2: inspectTargetForApproval resolves coords <label for='pw'> to password control and reads plain <button> text label", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });

    // (a) coords targeting <label for="pw"> (backendNodeId=300) -> associated password input (backendNodeId=301).
    const fakeCoordsLabel = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 300, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-pw-ctrl") {
          return {
            node: {
              backendNodeId: 301,
              nodeName: "INPUT",
              attributes: ["id", "pw", "type", "password", "aria-label", "Password"],
            },
          };
        }
        return { node: { backendNodeId: 300, nodeName: "LABEL", attributes: ["for", "pw"] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-lbl" } };
      if (method === "Runtime.callFunctionOn") return { result: { objectId: "obj-pw-ctrl" } };
      return {};
    });

    const coordsBinding = await createActionTarget(resolver).inspectTargetForApproval!(
      1,
      { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
      "root",
      fakeCoordsLabel.port,
      new AbortController().signal,
    );
    expect(coordsBinding.backendNodeId).toBe(301);
    expect(coordsBinding.sensitive).toBe(true);
    expect(coordsBinding.label).toBe("Password");

    // (b) plain <button>Delete account</button> with no aria-label/name/title/placeholder -> "Delete account".
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e12",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 400,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fakeBtn = makeFakeCdp((_t, method) => {
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 400, nodeName: "BUTTON", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 8 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-btn" } };
      if (method === "Runtime.callFunctionOn") {
        return { result: { value: "Delete account" } };
      }
      return {};
    });

    const btnBinding = await createActionTarget(resolver).inspectTargetForApproval!(
      1,
      { type: "ref", ref: "@e12", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      "root",
      fakeBtn.port,
      new AbortController().signal,
    );
    expect(btnBinding.backendNodeId).toBe(400);
    expect(btnBinding.sensitive).toBe(false);
    expect(btnBinding.label).toBe("Delete account");
  });

  it("M4-R3: resolvePointerTarget enriches <label> associatedControlBackendNodeId and sensitivity for both coords and force:true ref", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 500, frameId: "root" };
      if (method === "DOM.getBoxModel") {
        return { model: { content: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-pw-ctrl") {
          return {
            node: {
              backendNodeId: 501,
              nodeName: "INPUT",
              attributes: ["id", "pw", "type", "password"],
            },
          };
        }
        return { node: { backendNodeId: 500, nodeName: "LABEL", attributes: ["for", "pw"] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 11 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-lbl" } };
      if (method === "Runtime.callFunctionOn") {
        if (String(params?.functionDeclaration ?? "").startsWith("function(leaf)")) {
          return { result: { value: { matched: false, targetIsLabel: false } } };
        }
        return { result: { objectId: "obj-pw-ctrl" } };
      }
      return {};
    });

    const coordsRec = await createActionTarget(resolver).resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 20, y: 20, expectedDocumentGeneration: "1" },
      { allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(coordsRec.backendNodeId).toBe(500);
    expect(coordsRec.associatedControlBackendNodeId).toBe(501);
    expect(coordsRec.sensitive).toBe(true);

    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e55",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 499,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const forceRec = await createActionTarget(resolver).resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e55", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowScroll: false, allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(forceRec.backendNodeId).toBe(500);
    expect(forceRec.associatedControlBackendNodeId).toBe(501);
    expect(forceRec.sensitive).toBe(true);
  });

  it("M4-R6: strict force-click on <label for='pwd'><span>Show</span></label> revalidates pinned label correspondence and associated control", async () => {
    const makeScenario = (opts: {
      spanMatchesLabel: boolean;
      controlNodeId: number | null;
      controlType?: string;
    }) => {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e200",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 200,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      let controlId = 201;
      let spanMatched = true;
      let targetIsLabel = true;
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 202, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          if (params?.objectId === "obj-lbl-200") {
            return { node: { backendNodeId: 200, nodeName: "LABEL", attributes: ["for", "pwd"] } };
          }
          if (params?.objectId === "obj-ctrl") {
            return {
              node: {
                backendNodeId: controlId,
                nodeName: "INPUT",
                attributes: ["id", "pwd", "type", opts.controlType ?? "password"],
              },
            };
          }
          return { node: { backendNodeId: 202, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params?.functionDeclaration ?? "");
          if (fn.includes("__exhausted")) {
            return { result: { objectId: "obj-lbl-200" } };
          }
          if (fn.includes("lbl.control")) {
            if (controlId === -1) return { result: { type: "object", value: null } };
            return { result: { objectId: "obj-ctrl" } };
          }
          return { result: { value: { matched: spanMatched, targetIsLabel } } };
        }
        return {};
      });
      return {
        actionTarget: createActionTarget(resolver),
        fake,
        mutateBeforeRevalidate() {
          spanMatched = opts.spanMatchesLabel;
          targetIsLabel = opts.spanMatchesLabel;
          controlId = opts.controlNodeId === null ? -1 : opts.controlNodeId;
        },
      };
    };

    // (a) Unchanged: succeeds with associatedControlBackendNodeId=201 and sensitive=true
    const ok = makeScenario({ spanMatchesLabel: true, controlNodeId: 201 });
    const resolved = await ok.actionTarget.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e200", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowScroll: false, allowLabelHit: true },
      makeCtx(ok.fake.port),
    );
    expect(resolved.backendNodeId).toBe(202);
    expect(resolved.pinnedBackendNodeId).toBe(200);
    expect(resolved.associatedControlBackendNodeId).toBe(201);
    expect(resolved.sensitive).toBe(true);

    const revalOk = await ok.actionTarget.revalidatePointerTarget(
      1,
      resolved,
      { force: true, allowLabelHit: true },
      makeCtx(ok.fake.port),
    );
    expect(revalOk.backendNodeId).toBe(202);
    expect(revalOk.pinnedBackendNodeId).toBe(200);
    expect(revalOk.associatedControlBackendNodeId).toBe(201);
    expect(revalOk.sensitive).toBe(true);

    // (b) Associated control changed (201 -> 209) -> STALE_ELEMENT_REF
    const changed = makeScenario({ spanMatchesLabel: true, controlNodeId: 209 });
    const resChanged = await changed.actionTarget.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e200", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowScroll: false, allowLabelHit: true },
      makeCtx(changed.fake.port),
    );
    changed.mutateBeforeRevalidate();
    await expect(
      changed.actionTarget.revalidatePointerTarget(
        1,
        resChanged,
        { force: true, allowLabelHit: true },
        makeCtx(changed.fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    // (c) Associated control disappeared -> STALE_ELEMENT_REF
    const gone = makeScenario({ spanMatchesLabel: true, controlNodeId: null });
    const resGone = await gone.actionTarget.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e200", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowScroll: false, allowLabelHit: true },
      makeCtx(gone.fake.port),
    );
    gone.mutateBeforeRevalidate();
    await expect(
      gone.actionTarget.revalidatePointerTarget(
        1,
        resGone,
        { force: true, allowLabelHit: true },
        makeCtx(gone.fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );

    // (d) <span> ceases to correspond to pinned <label> -> STALE_ELEMENT_REF
    const detached = makeScenario({ spanMatchesLabel: false, controlNodeId: 201 });
    const resDetached = await detached.actionTarget.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e200", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { force: true, allowScroll: false, allowLabelHit: true },
      makeCtx(detached.fake.port),
    );
    detached.mutateBeforeRevalidate();
    await expect(
      detached.actionTarget.revalidatePointerTarget(
        1,
        resDetached,
        { force: true, allowLabelHit: true },
        makeCtx(detached.fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R7: rejects undefined->201 sensitive label association drift on both force and ordinary clicks while allowing undefined->undefined", async () => {
    const makeScenario = (opts: { associateBeforeRevalidate: boolean }) => {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e300",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 300,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      let controlId: number | null = null;
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 302, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          if (params?.objectId === "obj-lbl-300") {
            return { node: { backendNodeId: 300, nodeName: "LABEL", attributes: [] } };
          }
          if (params?.objectId === "obj-ctrl") {
            return {
              node: {
                backendNodeId: controlId ?? 201,
                nodeName: "INPUT",
                attributes: ["id", "pwd", "type", "password"],
              },
            };
          }
          return { node: { backendNodeId: 302, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 19 };
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params?.functionDeclaration ?? "");
          if (fn.includes("__exhausted")) {
            return { result: { objectId: "obj-lbl-300" } };
          }
          if (fn.includes("lbl.control")) {
            if (controlId === null) return { result: { type: "object", value: null } };
            return { result: { objectId: "obj-ctrl" } };
          }
          return { result: { value: { matched: true, targetIsLabel: true } } };
        }
        return {};
      });
      return {
        actionTarget: createActionTarget(resolver),
        fake,
        mutateBeforeRevalidate() {
          if (opts.associateBeforeRevalidate) {
            controlId = 201;
          }
        },
      };
    };

    for (const force of [false, true]) {
      // undefined -> 201 (sensitive password input): must throw STALE_ELEMENT_REF (not_started)
      const drift = makeScenario({ associateBeforeRevalidate: true });
      const resolvedDrift = await drift.actionTarget.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e300", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force, allowScroll: false, allowLabelHit: true },
        makeCtx(drift.fake.port),
      );
      expect(resolvedDrift.pinnedLabelBackendNodeId).toBe(300);
      expect(resolvedDrift.associatedControlBackendNodeId).toBeUndefined();
      expect(resolvedDrift.sensitive).toBe(false);

      drift.mutateBeforeRevalidate();
      await expect(
        drift.actionTarget.revalidatePointerTarget(
          1,
          resolvedDrift,
          { force, allowLabelHit: true },
          makeCtx(drift.fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.outcome === "not_started",
      );

      // undefined -> undefined (stays unassociated): must pass cleanly
      const plain = makeScenario({ associateBeforeRevalidate: false });
      const resolvedPlain = await plain.actionTarget.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e300", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force, allowScroll: false, allowLabelHit: true },
        makeCtx(plain.fake.port),
      );
      expect(resolvedPlain.pinnedLabelBackendNodeId).toBe(300);
      expect(resolvedPlain.associatedControlBackendNodeId).toBeUndefined();
      expect(resolvedPlain.sensitive).toBe(false);

      const revalPlain = await plain.actionTarget.revalidatePointerTarget(
        1,
        resolvedPlain,
        { force, allowLabelHit: true },
        makeCtx(plain.fake.port),
      );
      expect(revalPlain.pinnedLabelBackendNodeId).toBe(300);
      expect(revalPlain.associatedControlBackendNodeId).toBeUndefined();
      expect(revalPlain.sensitive).toBe(false);
    }
  });

  it("M4-R8: covering-label descendant preserves label identity and rejects control drift", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e400",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    let currentCtrlId = 100;
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 102, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-lbl-101") {
          return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "cb"] } };
        }
        if (params?.objectId === "obj-ctrl") {
          return {
            node: { backendNodeId: currentCtrlId, nodeName: "INPUT", attributes: ["id", "cb", "type", "checkbox"] },
          };
        }
        return { node: { backendNodeId: 102, nodeName: "SPAN", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 25 };
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("lbl.control")) {
          return { result: { objectId: "obj-ctrl" } };
        }
        if (params?.returnByValue === false) {
          return { result: { objectId: "obj-lbl-101" } };
        }
        if (params?.objectId === "obj-101") {
          return { result: { value: { matched: true, targetIsLabel: true } } };
        }
        return {
          result: {
            value: {
              matched: true,
              targetIsLabel: false,
              matchedViaCoveringLabel: true,
              coveringLabelIsLeaf: false,
            },
          },
        };
      }
      return {};
    });

    const target = createActionTarget(resolver);
    const resolved = await target.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e400", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowScroll: false, allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(resolved.backendNodeId).toBe(102);
    expect(resolved.pinnedBackendNodeId).toBe(100);
    expect(resolved.pinnedLabelBackendNodeId).toBe(101);
    expect(resolved.associatedControlBackendNodeId).toBe(100);

    const revalOk = await target.revalidatePointerTarget(
      1,
      resolved,
      { allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(revalOk.pinnedLabelBackendNodeId).toBe(101);
    expect(revalOk.associatedControlBackendNodeId).toBe(100);

    currentCtrlId = 105;
    await expect(
      target.revalidatePointerTarget(1, resolved, { allowLabelHit: true }, makeCtx(fake.port)),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R8: fails closed with STALE_ELEMENT_REF when label control lookup errors in resolve and revalidate", async () => {
    for (const mode of ["throw", "empty"] as const) {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e401",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 200,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      let failLookup = true;
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 200, frameId: "root" };
        if (method === "DOM.describeNode") {
          if (params?.objectId === "obj-ctrl") {
            return {
              node: { backendNodeId: 201, nodeName: "INPUT", attributes: ["id", "pw", "type", "password"] },
            };
          }
          return { node: { backendNodeId: 200, nodeName: "LABEL", attributes: ["for", "pw"] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 26 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-lbl" } };
        if (method === "Runtime.callFunctionOn") {
          if (failLookup) {
            if (mode === "throw") throw new Error("context destroyed");
            return {};
          }
          return { result: { objectId: "obj-ctrl" } };
        }
        return {};
      });

      const target = createActionTarget(resolver);
      await expect(
        target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e401", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );

      failLookup = false;
      const resolved = await target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e401", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        makeCtx(fake.port),
      );
      expect(resolved.associatedControlBackendNodeId).toBe(201);

      failLookup = true;
      await expect(
        target.revalidatePointerTarget(1, resolved, { allowLabelHit: true }, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    }
  });

  it("M4-R8: confirmed null subtype allows unassociated label when unchanged and rejects undefined->201", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e402",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 300,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    let controlId: number | null = null;
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 300, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-ctrl") {
          return {
            node: { backendNodeId: controlId ?? 201, nodeName: "INPUT", attributes: ["type", "password"] },
          };
        }
        return { node: { backendNodeId: 300, nodeName: "LABEL", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 27 };
      if (method === "DOM.resolveNode") return { object: { objectId: "obj-lbl" } };
      if (method === "Runtime.callFunctionOn") {
        if (controlId === null) {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return { result: { objectId: "obj-ctrl" } };
      }
      return {};
    });

    const target = createActionTarget(resolver);
    const resolved = await target.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e402", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowScroll: false, allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(resolved.pinnedLabelBackendNodeId).toBe(300);
    expect(resolved.associatedControlBackendNodeId).toBeUndefined();

    const revalOk = await target.revalidatePointerTarget(
      1,
      resolved,
      { allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(revalOk.associatedControlBackendNodeId).toBeUndefined();

    controlId = 201;
    await expect(
      target.revalidatePointerTarget(1, resolved, { allowLabelHit: true }, makeCtx(fake.port)),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R8: rejects initial covering-label association mismatch in resolvePointerTarget", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e403",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 101, frameId: "root" };
      if (method === "DOM.describeNode") {
        if (params?.objectId === "obj-ctrl") {
          return {
            node: { backendNodeId: 101, nodeName: "INPUT", attributes: ["type", "checkbox"] },
          };
        }
        return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "other"] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 28 };
      if (method === "DOM.resolveNode") return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("lbl.control")) {
          return { result: { objectId: "obj-ctrl" } };
        }
        return {
          result: {
            value: {
              matched: true,
              targetIsLabel: false,
              matchedViaCoveringLabel: true,
              coveringLabelIsLeaf: true,
            },
          },
        };
      }
      return {};
    });

    await expect(
      createActionTarget(resolver).resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e403", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R9: container refs hitting descendant <label> succeed for both force: false and force: true", async () => {
    const cases: ReadonlyArray<{
      tag: string;
      associatedControlId?: number;
      controlAttrs?: string[];
      expectedSensitive?: boolean;
    }> = [
      { tag: "BUTTON" },
      { tag: "LI" },
      {
        tag: "DIV",
        associatedControlId: 102,
        controlAttrs: ["id", "opt", "type", "checkbox"],
        expectedSensitive: false,
      },
      {
        tag: "DIV",
        associatedControlId: 103,
        controlAttrs: ["id", "pw", "type", "password"],
        expectedSensitive: true,
      },
    ];

    for (const c of cases) {
      for (const force of [false, true] as const) {
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        vi.mocked(resolver.pinRefIdentity).mockReturnValue({
          ref: "@e500",
          tabId: 1,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        });
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 101, frameId: "root" };
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl" && c.associatedControlId !== undefined) {
              return {
                node: {
                  backendNodeId: c.associatedControlId,
                  nodeName: "INPUT",
                  attributes: c.controlAttrs ?? ["id", "opt", "type", "checkbox"],
                },
              };
            }
            if (params?.backendNodeId === 100) {
              return { node: { backendNodeId: 100, nodeName: c.tag, attributes: ["role", "button"] } };
            }
            return {
              node: {
                backendNodeId: 101,
                nodeName: "LABEL",
                attributes: c.expectedSensitive
                  ? ["for", "pw"]
                  : c.associatedControlId !== undefined
                    ? ["for", "opt"]
                    : [],
              },
            };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 41 };
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("lbl.control")) {
              if (c.associatedControlId !== undefined) {
                return { result: { objectId: "obj-ctrl" } };
              }
              return { result: { type: "object", value: null } };
            }
            // Ordinary DOM containment match: matchedViaCoveringLabel is absent.
            return { result: { value: { matched: true, targetIsLabel: false } } };
          }
          return {};
        });

        const resolved = await createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e500", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true, force },
          makeCtx(fake.port),
        );
        expect(resolved.backendNodeId).toBe(101);
        expect(resolved.pinnedBackendNodeId).toBe(100);
        expect(resolved.pinnedLabelBackendNodeId).toBe(101);
        expect(resolved.associatedControlBackendNodeId).toBe(c.associatedControlId);
        if (c.expectedSensitive) {
          expect(resolved.sensitive).toBe(true);
        } else {
          expect(resolved.sensitive).toBe(false);
        }
      }
    }
  });

  it("M4-R9: force: true throws STALE_ELEMENT_REF when enclosing covering label identity cannot be recovered", async () => {
    for (const failureMode of ["missing_object", "missing_backend_id", "describe_throws"] as const) {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e501",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 102, frameId: "root" };
        if (method === "DOM.describeNode") {
          if (params?.objectId === "obj-lbl-101") {
            if (failureMode === "describe_throws") {
              throw new Error("DOM.describeNode failed");
            }
            if (failureMode === "missing_backend_id") {
              return { node: { nodeName: "LABEL" } };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL" } };
          }
          return { node: { backendNodeId: 102, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          if (params?.returnByValue === false) {
            if (failureMode === "missing_object") {
              return { result: { type: "object", value: null } };
            }
            return { result: { objectId: "obj-lbl-101" } };
          }
          return {
            result: {
              value: {
                matched: true,
                targetIsLabel: false,
                matchedViaCoveringLabel: true,
                coveringLabelIsLeaf: false,
              },
            },
          };
        }
        return {};
      });

      await expect(
        createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e501", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true, force: true },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.outcome === "not_started",
      );
    }
  });

  it("M4-R9: inspectTargetForApproval fails closed on ctrl error and marks associatedControlAbsent on ctrl none in coord and ref branches", async () => {
    for (const branch of ["coords", "ref"] as const) {
      for (const mode of ["error", "throw", "none", "found"] as const) {
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        vi.mocked(resolver.pinRefIdentity).mockReturnValue({
          ref: "@e502",
          tabId: 1,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: 101,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        });
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 101, frameId: "root" };
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl") {
              return {
                node: {
                  backendNodeId: 105,
                  nodeName: "INPUT",
                  attributes: ["id", "opt", "type", "checkbox"],
                },
              };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 43 };
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("lbl.control")) {
              if (mode === "error") return {};
              if (mode === "throw") throw new Error("CDP control lookup failure");
              if (mode === "none") return { result: { type: "object", value: null } };
              return { result: { objectId: "obj-ctrl" } };
            }
            return { result: { value: "Label text" } };
          }
          return {};
        });

        const targetInput =
          branch === "coords"
            ? ({
                type: "coords",
                x: 20,
                y: 20,
                expectedDocumentGeneration: "1",
              } as const)
            : ({
                type: "ref",
                ref: "@e502",
                expectedAttachmentGeneration: "1",
                expectedDocumentGeneration: "1",
              } as const);

        const actionTarget = createActionTarget(resolver);
        const inspect = actionTarget.inspectTargetForApproval!;
        if (mode === "error" || mode === "throw") {
          await expect(inspect(1, targetInput, null, fake.port)).rejects.toSatisfy(
            (err: unknown) =>
              err instanceof PolicyError &&
              err.protocolError.code === "STALE_ELEMENT_REF" &&
              err.protocolError.outcome === "not_started",
          );
        } else if (mode === "none") {
          const binding = await inspect(1, targetInput, null, fake.port);
          expect(binding.backendNodeId).toBe(101);
          expect(binding.associatedControlAbsent).toBe(true);
        } else {
          const binding = await inspect(1, targetInput, null, fake.port);
          expect(binding.backendNodeId).toBe(105);
          expect(binding.associatedControlAbsent).toBeUndefined();
        }
      }
    }
  });

  it("M4-R10: nested leaf inside <label> under container resolves enclosing label and associated control", async () => {
    interface FakeDomNode {
      backendNodeId: number;
      tagName: string;
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: FakeDomNode | null;
      parentNode: FakeDomNode | null;
      nodeType: number;
    }

    const cases: ReadonlyArray<{
      containerTag: string;
      controlId: number;
      controlDomId: string;
      controlType: string;
      expectedSensitive: boolean;
    }> = [
      {
        containerTag: "LI",
        controlId: 102,
        controlDomId: "cb",
        controlType: "checkbox",
        expectedSensitive: false,
      },
      {
        containerTag: "DIV",
        controlId: 200,
        controlDomId: "pw",
        controlType: "password",
        expectedSensitive: true,
      },
    ];

    for (const c of cases) {
      const container: FakeDomNode = {
        backendNodeId: 100,
        tagName: c.containerTag,
        parentNode: null,
        nodeType: 1,
      };
      const control: FakeDomNode = {
        backendNodeId: c.controlId,
        tagName: "INPUT",
        id: c.controlDomId,
        type: c.controlType,
        parentNode: container,
        nodeType: 1,
      };
      const label: FakeDomNode = {
        backendNodeId: 101,
        tagName: "LABEL",
        htmlFor: c.controlDomId,
        control,
        parentNode: container,
        nodeType: 1,
      };
      const span: FakeDomNode = {
        backendNodeId: 104,
        tagName: "SPAN",
        parentNode: label,
        nodeType: 1,
      };
      const nodesByBackendId = new Map<number, FakeDomNode>([
        [100, container],
        [101, label],
        [104, span],
        [c.controlId, control],
      ]);
      const objMap = new Map<string, FakeDomNode>();
      let seq = 0;
      const allocObj = (node: FakeDomNode): string => {
        const id = `obj-${node.backendNodeId}-${++seq}`;
        objMap.set(id, node);
        return id;
      };

      for (const force of [false, true] as const) {
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        vi.mocked(resolver.pinRefIdentity).mockReturnValue({
          ref: "@e600",
          tabId: 1,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        });
        const acquired = new Set<string>();
        const released = new Set<string>();
        const trackAlloc = (node: FakeDomNode): string => {
          const id = allocObj(node);
          acquired.add(id);
          return id;
        };
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
          if (method === "DOM.describeNode") {
            const node =
              typeof params?.objectId === "string"
                ? objMap.get(params.objectId)
                : nodesByBackendId.get(Number(params?.backendNodeId));
            if (!node) return {};
            const attrs: string[] = [];
            if (node.id) attrs.push("id", node.id);
            if (node.type) attrs.push("type", node.type);
            if (node.htmlFor) attrs.push("for", node.htmlFor);
            if (node.backendNodeId === 100 && c.containerTag === "DIV") attrs.push("role", "button");
            return { node: { backendNodeId: node.backendNodeId, nodeName: node.tagName, attributes: attrs } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 61 };
          if (method === "DOM.resolveNode") {
            const node = nodesByBackendId.get(Number(params?.backendNodeId));
            return node ? { object: { objectId: trackAlloc(node) } } : { object: {} };
          }
          if (method === "Runtime.releaseObject") {
            if (typeof params?.objectId === "string") released.add(params.objectId);
            return {};
          }
          if (method === "Runtime.callFunctionOn") {
            const thisObj = objMap.get(String(params?.objectId));
            const argsArr = Array.isArray(params?.arguments) ? params.arguments : [];
            const argObjs = argsArr.map((a: { objectId?: string }) =>
              a?.objectId ? objMap.get(a.objectId) : undefined,
            );
            const fnSrc = String(params?.functionDeclaration ?? "");
            const val = runInNewContext(`(${fnSrc}).apply(thisObj, argObjs)`, { thisObj, argObjs });
            if (params?.returnByValue === false) {
              if (val && typeof val === "object" && "backendNodeId" in val) {
                return { result: { objectId: trackAlloc(val as FakeDomNode) } };
              }
              return { result: { type: "object", value: null } };
            }
            return { result: { value: val } };
          }
          return {};
        });

        const resolved = await createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e600", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true, force },
          makeCtx(fake.port),
        );
        expect(resolved.backendNodeId).toBe(104);
        expect(resolved.pinnedBackendNodeId).toBe(100);
        expect(resolved.pinnedLabelBackendNodeId).toBe(101);
        expect(resolved.associatedControlBackendNodeId).toBe(c.controlId);
        expect(resolved.sensitive).toBe(c.expectedSensitive);
        expect(acquired.size).toBeGreaterThanOrEqual(4);
        expect([...released].sort()).toEqual([...acquired].sort());
      }
    }
  });

  it("M4-R10: force: true fails closed when enclosing label identity recovery fails", async () => {
    for (const failureMode of ["missing_object", "missing_backend_id", "describe_throws"] as const) {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e601",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      const released: string[] = [];
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
        if (method === "DOM.describeNode") {
          if (params?.objectId === "obj-lbl-101") {
            if (failureMode === "describe_throws") {
              throw new Error("DOM.describeNode failed");
            }
            if (failureMode === "missing_backend_id") {
              return { node: { nodeName: "LABEL" } };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL" } };
          }
          return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 62 };
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.push(params.objectId);
          return {};
        }
        if (method === "Runtime.callFunctionOn") {
          if (params?.returnByValue === false) {
            if (failureMode === "missing_object") {
              return { result: { type: "object", value: null } };
            }
            return { result: { objectId: "obj-lbl-101" } };
          }
          return {
            result: {
              value: {
                matched: true,
                targetIsLabel: false,
                hasEnclosingLabel: true,
                enclosingLabelIsLeaf: false,
              },
            },
          };
        }
        return {};
      });

      await expect(
        createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e601", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true, force: true },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "STALE_ELEMENT_REF" &&
          err.protocolError.outcome === "not_started" &&
          err.protocolError.message.includes("Enclosing label"),
      );
      if (failureMode !== "missing_object") {
        expect(released).toContain("obj-lbl-101");
      }
    }
  });

  it("M4-R10: force: true fails closed on indeterminate correspondence failures while preserving confirmed occluder", async () => {
    const indeterminateModes = [
      "isolated_world_throws",
      "resolve_returns_null",
      "call_throws",
      "exception_details",
      "unexpected_value",
    ] as const;

    for (const mode of [...indeterminateModes, "confirmed_mismatch"] as const) {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e602",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 999, frameId: "root" };
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 999, nodeName: "DIV", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") {
          if (mode === "isolated_world_throws") {
            throw new Error("isolated world unavailable");
          }
          return { executionContextId: 63 };
        }
        if (method === "DOM.resolveNode") {
          if (mode === "resolve_returns_null") {
            return { object: {} };
          }
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params?.functionDeclaration ?? "");
          if (fn.includes("__exhausted")) {
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (mode === "call_throws") {
            throw new Error("callFunctionOn failed");
          }
          if (mode === "exception_details") {
            return { result: { type: "object" }, exceptionDetails: { text: "boom" } };
          }
          if (mode === "unexpected_value") {
            return { result: { type: "string", value: "unexpected" } };
          }
          return { result: { value: { matched: false, targetIsLabel: false } } };
        }
        return {};
      });

      const call = createActionTarget(resolver).resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e602", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true, force: true },
        makeCtx(fake.port),
      );
      if (mode === "confirmed_mismatch") {
        const resolved = await call;
        expect(resolved.backendNodeId).toBe(999);
        expect(resolved.pinnedBackendNodeId).toBeUndefined();
      } else {
        await expect(call).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "STALE_ELEMENT_REF" &&
            err.protocolError.outcome === "not_started",
        );
      }
    }
  });

  it("M4-R10: resolveLabelAssociatedControl treats unexpected undefined as error (STALE_ELEMENT_REF), not none", async () => {
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e603",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 101,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 64 };
      if (method === "DOM.resolveNode") {
        return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
      }
      if (method === "Runtime.callFunctionOn") {
        const fn = String(params?.functionDeclaration ?? "");
        if (fn.includes("lbl.control")) {
          return { result: { type: "undefined" } };
        }
        return { result: { value: "Label text" } };
      }
      return {};
    });

    await expect(
      createActionTarget(resolver).inspectTargetForApproval!(
        1,
        { type: "ref", ref: "@e603", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        null,
        fake.port,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.outcome === "not_started",
    );
  });

  it("M4-R11: releases exact CDP objectId set across cancellation during leaf resolution and exceptionDetails + result.objectId", async () => {
    // (a) Abort during leafObjectId DOM.resolveNode must still release targetObjectId with a non-aborted signal.
    const abortController = new AbortController();
    const acquiredCancel = new Set<string>();
    const releasedCancel = new Set<string>();
    const releaseSignalsAborted: boolean[] = [];
    const resolverCancel = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolverCancel.pinRefIdentity).mockReturnValue({
      ref: "@e701",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const cancelPort: CdpPort = {
      attach: vi.fn(async () => "1"),
      detach: vi.fn(async () => undefined),
      getAttachmentGeneration: vi.fn(() => "1"),
      isAttached: vi.fn(() => true),
      sendCommand: vi.fn(async (_t, method, params, _gen, signal) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {} as never;
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } } as never;
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" } as never;
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } } as never;
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 71 } as never;
        if (method === "DOM.resolveNode") {
          if (params?.backendNodeId === 100) {
            acquiredCancel.add("obj-target-100");
            return { object: { objectId: "obj-target-100" } } as never;
          }
          abortController.abort();
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") {
            releasedCancel.add(params.objectId);
            releaseSignalsAborted.push(Boolean(signal?.aborted));
          }
          return {} as never;
        }
        return {} as never;
      }),
      getTargets: vi.fn(async () => []),
      onEvent: vi.fn(() => () => undefined),
      onDetach: vi.fn(() => () => undefined),
    };
    const pendingCleanups = new Map<
      string,
      Parameters<OperationContext["registerCleanup"]>[1]
    >();
    const cancelCtx: OperationContext = {
      ...makeCtx(cancelPort),
      signal: abortController.signal,
      registerCleanup: (key, fn) => {
        pendingCleanups.set(key, fn);
      },
      unregisterCleanup: (key) => {
        pendingCleanups.delete(key);
      },
    };
    await expect(
      createActionTarget(resolverCancel).resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e701", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        cancelCtx,
      ),
    ).rejects.toThrow();
    for (const fn of pendingCleanups.values()) {
      await fn({
        tabId: 1,
        physicalAttachId: "phys-1",
        getCurrentAttachmentGeneration: () => "1",
        cdp: cancelPort,
      });
    }
    expect([...releasedCancel].sort()).toEqual([...acquiredCancel].sort());
    expect(releaseSignalsAborted).toEqual([false]);

    // (b) exceptionDetails + result.objectId in resolveLabelAssociatedControl must release the exception handle.
    const acquiredCtrlEx = new Set<string>();
    const releasedCtrlEx = new Set<string>();
    const resolverCtrlEx = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolverCtrlEx.pinRefIdentity).mockReturnValue({
      ref: "@e702",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 101,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fakeCtrlEx = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 72 };
      if (method === "DOM.resolveNode") {
        const id = `obj-lbl-${String(params?.backendNodeId)}`;
        acquiredCtrlEx.add(id);
        return { object: { objectId: id } };
      }
      if (method === "Runtime.callFunctionOn") {
        acquiredCtrlEx.add("obj-ctrl-exception");
        return {
          result: { type: "object", subtype: "error", objectId: "obj-ctrl-exception" },
          exceptionDetails: { text: "TypeError" },
        };
      }
      if (method === "Runtime.releaseObject") {
        if (typeof params?.objectId === "string") releasedCtrlEx.add(params.objectId);
        return {};
      }
      return {};
    });
    await expect(
      createActionTarget(resolverCtrlEx).inspectTargetForApproval!(
        1,
        { type: "ref", ref: "@e702", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        null,
        fakeCtrlEx.port,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
    expect(acquiredCtrlEx.has("obj-ctrl-exception")).toBe(true);
    expect([...releasedCtrlEx].sort()).toEqual([...acquiredCtrlEx].sort());

    // (c) exceptionDetails + result.objectId in recoverLabelBackendNodeId must release the exception handle.
    const acquiredRecEx = new Set<string>();
    const releasedRecEx = new Set<string>();
    const resolverRecEx = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolverRecEx.pinRefIdentity).mockReturnValue({
      ref: "@e703",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fakeRecEx = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
      if (method === "DOM.describeNode") {
        return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 73 };
      if (method === "DOM.resolveNode") {
        const id = `obj-${String(params?.backendNodeId)}`;
        acquiredRecEx.add(id);
        return { object: { objectId: id } };
      }
      if (method === "Runtime.callFunctionOn") {
        if (params?.returnByValue === false) {
          acquiredRecEx.add("obj-rec-exception");
          return {
            result: { type: "object", subtype: "error", objectId: "obj-rec-exception" },
            exceptionDetails: { text: "boom" },
          };
        }
        return {
          result: {
            value: {
              matched: true,
              targetIsLabel: false,
              hasEnclosingLabel: true,
              enclosingLabelIsLeaf: false,
            },
          },
        };
      }
      if (method === "Runtime.releaseObject") {
        if (typeof params?.objectId === "string") releasedRecEx.add(params.objectId);
        return {};
      }
      return {};
    });
    await expect(
      createActionTarget(resolverRecEx).resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e703", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true, force: true },
        makeCtx(fakeRecEx.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
    expect(acquiredRecEx.has("obj-rec-exception")).toBe(true);
    expect([...releasedRecEx].sort()).toEqual([...acquiredRecEx].sort());
  });

  it("M4-R11: 128-step containment exhaustion and 64-step covering-label exhaustion throw STALE_ELEMENT_REF for force: false and force: true", async () => {
    type ChainNode = {
      backendNodeId: number;
      tagName: string;
      type?: string;
      id?: string;
      htmlFor?: string;
      control?: ChainNode | null;
      nodeType: number;
      parentNode: ChainNode | null;
    };

    const buildDeepChain = (depth: number, targetNode: ChainNode, attachTargetAtTop: boolean): { leaf: ChainNode; nodes: Map<number, ChainNode> } => {
      const nodes = new Map<number, ChainNode>();
      nodes.set(targetNode.backendNodeId, targetNode);
      const top: ChainNode = {
        backendNodeId: 2000,
        tagName: "DIV",
        nodeType: 1,
        parentNode: attachTargetAtTop ? targetNode : null,
      };
      nodes.set(top.backendNodeId, top);
      let cur = top;
      for (let i = 1; i <= depth; i += 1) {
        const next: ChainNode = {
          backendNodeId: 2000 + i,
          tagName: i === depth ? "SPAN" : "DIV",
          nodeType: 1,
          parentNode: cur,
        };
        nodes.set(next.backendNodeId, next);
        cur = next;
      }
      return { leaf: cur, nodes };
    };

    const cases = [
      {
        name: "128-step containment exhaustion",
        targetNode: { backendNodeId: 100, tagName: "DIV", nodeType: 1, parentNode: null } as ChainNode,
        depth: 132,
        attachTargetAtTop: true,
      },
      {
        name: "64-step covering-label exhaustion",
        targetNode: { backendNodeId: 100, tagName: "INPUT", type: "checkbox", id: "cb", nodeType: 1, parentNode: null } as ChainNode,
        depth: 70,
        attachTargetAtTop: false,
      },
    ];

    for (const c of cases) {
      const { leaf, nodes } = buildDeepChain(c.depth, c.targetNode, c.attachTargetAtTop);
      const objMap = new Map<string, ChainNode>();
      let seq = 0;
      const allocObj = (node: ChainNode): string => {
        const id = `obj-${node.backendNodeId}-${++seq}`;
        objMap.set(id, node);
        return id;
      };
      for (const force of [false, true] as const) {
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        vi.mocked(resolver.pinRefIdentity).mockReturnValue({
          ref: "@e704",
          tabId: 1,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: c.targetNode.backendNodeId,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        });
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: leaf.backendNodeId, frameId: "root" };
          if (method === "DOM.describeNode") {
            const node = nodes.get(Number(params?.backendNodeId));
            return { node: { backendNodeId: node?.backendNodeId, nodeName: node?.tagName ?? "SPAN", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 74 };
          if (method === "DOM.resolveNode") {
            const node = nodes.get(Number(params?.backendNodeId));
            return node ? { object: { objectId: allocObj(node) } } : { object: {} };
          }
          if (method === "Runtime.callFunctionOn") {
            const thisObj = objMap.get(String(params?.objectId));
            const argsArr = Array.isArray(params?.arguments) ? params.arguments : [];
            const argObjs = argsArr.map((a: { objectId?: string }) =>
              a?.objectId ? objMap.get(a.objectId) : undefined,
            );
            const fnSrc = String(params?.functionDeclaration ?? "");
            const val = runInNewContext(`(${fnSrc}).apply(thisObj, argObjs)`, { thisObj, argObjs });
            return { result: { value: val } };
          }
          return {};
        });
        await expect(
          createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e704", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true, force },
            makeCtx(fake.port),
          ),
          `${c.name} force=${String(force)}`,
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "STALE_ELEMENT_REF" &&
            err.protocolError.outcome === "not_started",
        );
      }
    }
  });

  it("M4-R11: treats native lbl.control === null as authoritative and restricts htmlFor fallback to labelable elements", async () => {
    type MockEl = {
      backendNodeId: number;
      tagName: string;
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: MockEl | null;
      getRootNode?: () => { getElementById: (id: string) => MockEl | null };
    };

    const scenarios: Array<{
      name: string;
      label: MockEl;
      byId: Record<string, MockEl>;
      expectedControlId: number | undefined;
      expectedAbsent: boolean;
    }> = [
      {
        name: "native control: null with htmlFor -> DIV",
        label: { backendNodeId: 101, tagName: "LABEL", htmlFor: "target-div", control: null },
        byId: { "target-div": { backendNodeId: 201, tagName: "DIV", id: "target-div" } },
        expectedControlId: undefined,
        expectedAbsent: true,
      },
      {
        name: "native control: null with htmlFor -> INPUT",
        label: { backendNodeId: 101, tagName: "LABEL", htmlFor: "target-cb", control: null },
        byId: { "target-cb": { backendNodeId: 202, tagName: "INPUT", id: "target-cb", type: "checkbox" } },
        expectedControlId: undefined,
        expectedAbsent: true,
      },
      {
        name: "no control property with htmlFor -> DIV",
        label: { backendNodeId: 101, tagName: "LABEL", htmlFor: "target-div" },
        byId: { "target-div": { backendNodeId: 203, tagName: "DIV", id: "target-div" } },
        expectedControlId: undefined,
        expectedAbsent: true,
      },
      {
        name: "no control property with htmlFor -> hidden INPUT",
        label: { backendNodeId: 101, tagName: "LABEL", htmlFor: "target-hidden" },
        byId: { "target-hidden": { backendNodeId: 204, tagName: "INPUT", id: "target-hidden", type: "hidden" } },
        expectedControlId: undefined,
        expectedAbsent: true,
      },
      {
        name: "no control property with htmlFor -> checkbox INPUT",
        label: { backendNodeId: 101, tagName: "LABEL", htmlFor: "target-cb" },
        byId: { "target-cb": { backendNodeId: 205, tagName: "INPUT", id: "target-cb", type: "checkbox" } },
        expectedControlId: 205,
        expectedAbsent: false,
      },
    ];

    for (const sc of scenarios) {
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e705",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 101,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      const objMap = new Map<string, MockEl>();
      let seq = 0;
      const allocObj = (el: MockEl): string => {
        const id = `obj-${el.backendNodeId}-${++seq}`;
        objMap.set(id, el);
        return id;
      };
      const fakeDocument = {
        getElementById: (id: string) => sc.byId[id] ?? null,
      };
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.describeNode") {
          const el =
            typeof params?.objectId === "string"
              ? objMap.get(params.objectId)
              : sc.label;
          if (!el) return {};
          const attrs: string[] = [];
          if (el.id) attrs.push("id", el.id);
          if (el.type) attrs.push("type", el.type);
          if (el.htmlFor) attrs.push("for", el.htmlFor);
          return { node: { backendNodeId: el.backendNodeId, nodeName: el.tagName, attributes: attrs } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 75 };
        if (method === "DOM.resolveNode") return { object: { objectId: allocObj(sc.label) } };
        if (method === "Runtime.callFunctionOn") {
          const fnSrc = String(params?.functionDeclaration ?? "");
          if (fnSrc.includes("lbl.control")) {
            const thisObj = objMap.get(String(params?.objectId));
            const val = runInNewContext(`(${fnSrc}).apply(thisObj, [])`, {
              thisObj,
              document: fakeDocument,
            });
            if (val && typeof val === "object" && "backendNodeId" in val) {
              return { result: { objectId: allocObj(val as MockEl) } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          return { result: { value: "Label text" } };
        }
        return {};
      });

      const binding = await createActionTarget(resolver).inspectTargetForApproval!(
        1,
        { type: "ref", ref: "@e705", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        null,
        fake.port,
      );
      if (sc.expectedControlId !== undefined) {
        expect(binding.backendNodeId, sc.name).toBe(sc.expectedControlId);
        expect(binding.associatedControlAbsent, sc.name).toBeUndefined();
      } else {
        expect(binding.backendNodeId, sc.name).toBe(101);
        expect(binding.associatedControlAbsent, sc.name).toBe(sc.expectedAbsent);
      }
    }
  });

  it("M4-R11: coordinate nested <span> inside <label> resolves enclosing label and associated control in both resolvePointerTarget and inspectTargetForApproval", async () => {
    type DomNode = {
      backendNodeId: number;
      tagName: string;
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: DomNode | null;
      nodeType: number;
      parentNode: DomNode | null;
    };
    const rootDiv: DomNode = { backendNodeId: 100, tagName: "DIV", nodeType: 1, parentNode: null };
    const pwInput: DomNode = {
      backendNodeId: 102,
      tagName: "INPUT",
      id: "pw",
      type: "password",
      nodeType: 1,
      parentNode: rootDiv,
    };
    const label: DomNode = {
      backendNodeId: 101,
      tagName: "LABEL",
      htmlFor: "pw",
      control: pwInput,
      nodeType: 1,
      parentNode: rootDiv,
    };
    const span: DomNode = { backendNodeId: 104, tagName: "SPAN", nodeType: 1, parentNode: label };
    const nodes = new Map<number, DomNode>([
      [100, rootDiv],
      [101, label],
      [102, pwInput],
      [104, span],
    ]);

    const objMap = new Map<string, DomNode>();
    let seq = 0;
    const allocObj = (n: DomNode): string => {
      const id = `obj-${n.backendNodeId}-${++seq}`;
      objMap.set(id, n);
      return id;
    };
    const makeHandler = (exhaustEnclosing: boolean) => (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
      if (method === "DOM.describeNode") {
        const n =
          typeof params?.objectId === "string"
            ? objMap.get(params.objectId)
            : nodes.get(Number(params?.backendNodeId));
        if (!n) return {};
        const attrs: string[] = [];
        if (n.id) attrs.push("id", n.id);
        if (n.type) attrs.push("type", n.type);
        if (n.htmlFor) attrs.push("for", n.htmlFor);
        return { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: attrs } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 76 };
      if (method === "DOM.resolveNode") {
        const n = nodes.get(Number(params?.backendNodeId));
        return n ? { object: { objectId: allocObj(n) } } : { object: {} };
      }
      if (method === "Runtime.callFunctionOn") {
        const fnSrc = String(params?.functionDeclaration ?? "");
        if (exhaustEnclosing && fnSrc.includes("__exhausted")) {
          return { result: { type: "string", value: "__exhausted" } };
        }
        const thisObj = objMap.get(String(params?.objectId));
        const val = runInNewContext(`(${fnSrc}).apply(thisObj, [])`, { thisObj });
        if (params?.returnByValue === false) {
          if (val && typeof val === "object" && "backendNodeId" in val) {
            return { result: { objectId: allocObj(val as DomNode) } };
          }
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return { result: { value: val } };
      }
      return {};
    };

    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    const fakeAssociated = makeFakeCdp(makeHandler(false));
    const resolved = await createActionTarget(resolver).resolvePointerTarget(
      1,
      "1",
      { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
      {},
      makeCtx(fakeAssociated.port),
    );
    expect(resolved.backendNodeId).toBe(104);
    expect(resolved.pinnedLabelBackendNodeId).toBe(101);
    expect(resolved.associatedControlBackendNodeId).toBe(102);
    expect(resolved.sensitive).toBe(true);

    const binding = await createActionTarget(resolver).inspectTargetForApproval!(
      1,
      { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
      null,
      fakeAssociated.port,
    );
    expect(binding.backendNodeId).toBe(102);
    expect(binding.sensitive).toBe(true);
    expect(binding.associatedControlAbsent).toBeUndefined();

    // Unassociated enclosing label sets associatedControlAbsent: true
    label.control = null;
    const unassocBinding = await createActionTarget(resolver).inspectTargetForApproval!(
      1,
      { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
      null,
      fakeAssociated.port,
    );
    expect(unassocBinding.backendNodeId).toBe(104);
    expect(unassocBinding.associatedControlAbsent).toBe(true);

    // Exhausted enclosing label walk fails closed with STALE_ELEMENT_REF in both paths
    const fakeExhausted = makeFakeCdp(makeHandler(true));
    await expect(
      createActionTarget(resolver).resolvePointerTarget(
        1,
        "1",
        { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
        {},
        makeCtx(fakeExhausted.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
    await expect(
      createActionTarget(resolver).inspectTargetForApproval!(
        1,
        { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "1" },
        null,
        fakeExhausted.port,
      ),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R11: revalidatePointerTarget rejects unchanged <span> 104 newly wrapped in <label for='cb'> during hover", async () => {
    type DomNode = {
      backendNodeId: number;
      tagName: string;
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: DomNode | null;
      nodeType: number;
      parentNode: DomNode | null;
    };
    const container: DomNode = { backendNodeId: 100, tagName: "DIV", nodeType: 1, parentNode: null };
    const checkbox: DomNode = {
      backendNodeId: 102,
      tagName: "INPUT",
      id: "cb",
      type: "checkbox",
      nodeType: 1,
      parentNode: container,
    };
    const label: DomNode = {
      backendNodeId: 101,
      tagName: "LABEL",
      htmlFor: "cb",
      control: checkbox,
      nodeType: 1,
      parentNode: container,
    };
    const span: DomNode = { backendNodeId: 104, tagName: "SPAN", nodeType: 1, parentNode: container };
    const nodes = new Map<number, DomNode>([
      [100, container],
      [101, label],
      [102, checkbox],
      [104, span],
    ]);

    const objMap = new Map<string, DomNode>();
    let seq = 0;
    const allocObj = (n: DomNode): string => {
      const id = `obj-${n.backendNodeId}-${++seq}`;
      objMap.set(id, n);
      return id;
    };
    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e706",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
      if (method === "DOM.describeNode") {
        const n =
          typeof params?.objectId === "string"
            ? objMap.get(params.objectId)
            : nodes.get(Number(params?.backendNodeId));
        if (!n) return {};
        return { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: [] } };
      }
      if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
      if (method === "DOM.resolveNode") {
        const n = nodes.get(Number(params?.backendNodeId));
        return n ? { object: { objectId: allocObj(n) } } : { object: {} };
      }
      if (method === "Runtime.callFunctionOn") {
        const thisObj = objMap.get(String(params?.objectId));
        const argsArr = Array.isArray(params?.arguments) ? params.arguments : [];
        const argObjs = argsArr.map((a: { objectId?: string }) =>
          a?.objectId ? objMap.get(a.objectId) : undefined,
        );
        const fnSrc = String(params?.functionDeclaration ?? "");
        const val = runInNewContext(`(${fnSrc}).apply(thisObj, argObjs)`, { thisObj, argObjs });
        if (params?.returnByValue === false) {
          if (val && typeof val === "object" && "backendNodeId" in val) {
            return { result: { objectId: allocObj(val as DomNode) } };
          }
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return { result: { value: val } };
      }
      return {};
    });

    const target = createActionTarget(resolver);
    const resolved = await target.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e706", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowScroll: false, allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(resolved.backendNodeId).toBe(104);
    expect(resolved.pinnedLabelBackendNodeId).toBeUndefined();

    // Reparent unchanged span 104 inside <label for="cb"> 101 during hover.
    span.parentNode = label;

    await expect(
      target.revalidatePointerTarget(
        1,
        resolved,
        { allowLabelHit: true },
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError &&
        err.protocolError.code === "STALE_ELEMENT_REF" &&
        err.protocolError.outcome === "not_started" &&
        err.protocolError.message.includes("enclosing label changed"),
    );
  });

  it("M4-R11: resolvePointerTarget and revalidatePointerTarget preserve enclosing <label> parity on exact-match wrapped checkbox and container inside outer <label for='pw'>", async () => {
    type DomNode = {
      backendNodeId: number;
      tagName: string;
      nodeType: number;
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: DomNode | null;
      parentNode: DomNode | null;
      attrs: string[];
    };

    const makeScenario = (kind: "wrapped_checkbox" | "container_in_pw_label") => {
      const nodes = new Map<number, DomNode>();
      let leafId: number;
      let targetId: number;
      let labelId: number;
      let controlId: number;

      if (kind === "wrapped_checkbox") {
        const label: DomNode = {
          backendNodeId: 801,
          tagName: "LABEL",
          nodeType: 1,
          parentNode: null,
          control: null,
          attrs: [],
        };
        const cb: DomNode = {
          backendNodeId: 802,
          tagName: "INPUT",
          nodeType: 1,
          type: "checkbox",
          parentNode: label,
          attrs: ["type", "checkbox"],
        };
        label.control = cb;
        nodes.set(label.backendNodeId, label);
        nodes.set(cb.backendNodeId, cb);
        targetId = cb.backendNodeId;
        leafId = cb.backendNodeId;
        labelId = label.backendNodeId;
        controlId = cb.backendNodeId;
      } else {
        const pw: DomNode = {
          backendNodeId: 810,
          tagName: "INPUT",
          nodeType: 1,
          id: "pw",
          type: "password",
          parentNode: null,
          attrs: ["id", "pw", "type", "password"],
        };
        const label: DomNode = {
          backendNodeId: 811,
          tagName: "LABEL",
          nodeType: 1,
          htmlFor: "pw",
          control: pw,
          parentNode: null,
          attrs: ["for", "pw"],
        };
        const box: DomNode = {
          backendNodeId: 812,
          tagName: "DIV",
          nodeType: 1,
          parentNode: label,
          attrs: [],
        };
        const span: DomNode = {
          backendNodeId: 813,
          tagName: "SPAN",
          nodeType: 1,
          parentNode: box,
          attrs: [],
        };
        nodes.set(pw.backendNodeId, pw);
        nodes.set(label.backendNodeId, label);
        nodes.set(box.backendNodeId, box);
        nodes.set(span.backendNodeId, span);
        targetId = box.backendNodeId;
        leafId = span.backendNodeId;
        labelId = label.backendNodeId;
        controlId = pw.backendNodeId;
      }

      const objToNode = new Map<string, DomNode>();
      let seq = 1;
      const mint = (n: DomNode): string => {
        const oid = `oid-${seq++}`;
        objToNode.set(oid, n);
        return oid;
      };

      const resolver = makeFakeResolver(
        { root: ROOT_FRAME },
        { viewportWidth: 800, viewportHeight: 600, pageX: 0, pageY: 0, devicePixelRatio: 1, zoom: 1 },
        {
          pinRefIdentity: vi.fn((_t, docGen, ref, attGen) => ({
            ref,
            tabId: 1,
            attachmentGeneration: attGen,
            documentGeneration: docGen,
            frameId: "root",
            sessionId: null,
            sessionIncarnation: null,
            origin: "https://a.example",
            backendNodeId: targetId,
            childDocRevision: 0,
            ancestorFrameDeps: [],
          })),
        },
      );

      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 50, 10, 50] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: leafId, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          const n =
            typeof params?.objectId === "string"
              ? objToNode.get(params.objectId)
              : nodes.get(Number(params?.backendNodeId));
          if (!n) return {};
          return { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: n.attrs } };
        }
        if (method === "DOM.resolveNode") {
          const n = nodes.get(Number(params?.backendNodeId));
          return n ? { object: { objectId: mint(n) } } : {};
        }
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") {
          const selfNode = objToNode.get(String(params?.objectId));
          const args = Array.isArray(params?.arguments)
            ? (params.arguments as Array<{ objectId?: string }>).map((a) =>
                a.objectId ? objToNode.get(a.objectId) : undefined,
              )
            : [];
          const fnDecl = String(params?.functionDeclaration ?? "");
          const val = runInNewContext(`(${fnDecl}).apply(selfNode, args)`, {
            selfNode,
            args,
            document: { getElementById: () => null },
          });
          if (params?.returnByValue === false) {
            if (val && typeof val === "object" && "backendNodeId" in val) {
              return { result: { type: "object", objectId: mint(val as DomNode) } };
            }
            if (val === null) {
              return { result: { type: "object", subtype: "null", value: null } };
            }
            return { result: { type: typeof val, value: val } };
          }
          return { result: { value: val } };
        }
        return {};
      });

      return { target: createActionTarget(resolver), fake, labelId, controlId };
    };

    for (const force of [false, true]) {
      const cb = makeScenario("wrapped_checkbox");
      const resolvedCb = await cb.target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e802", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force, allowScroll: false, allowLabelHit: true },
        makeCtx(cb.fake.port),
      );
      expect(resolvedCb.pinnedLabelBackendNodeId).toBe(cb.labelId);
      expect(resolvedCb.associatedControlBackendNodeId).toBe(cb.controlId);
      expect(resolvedCb.sensitive).toBe(false);
      const revalCb = await cb.target.revalidatePointerTarget(
        1,
        resolvedCb,
        { force, allowLabelHit: true },
        makeCtx(cb.fake.port),
      );
      expect(revalCb.pinnedLabelBackendNodeId).toBe(cb.labelId);
      expect(revalCb.associatedControlBackendNodeId).toBe(cb.controlId);

      const pw = makeScenario("container_in_pw_label");
      const resolvedPw = await pw.target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e812", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force, allowScroll: false, allowLabelHit: true },
        makeCtx(pw.fake.port),
      );
      expect(resolvedPw.pinnedLabelBackendNodeId).toBe(pw.labelId);
      expect(resolvedPw.associatedControlBackendNodeId).toBe(pw.controlId);
      expect(resolvedPw.sensitive).toBe(true);
      const revalPw = await pw.target.revalidatePointerTarget(
        1,
        resolvedPw,
        { force, allowLabelHit: true },
        makeCtx(pw.fake.port),
      );
      expect(revalPw.pinnedLabelBackendNodeId).toBe(pw.labelId);
      expect(revalPw.associatedControlBackendNodeId).toBe(pw.controlId);
      expect(revalPw.sensitive).toBe(true);
    }
  });

  it("M4-R12: applies shared HTML interactive-content stop rule across all label walks", async () => {
    type DomNode = {
      backendNodeId: number;
      tagName: string;
      nodeType: number;
      parentNode: DomNode | null;
      attrs: string[];
      id?: string;
      type?: string;
      href?: string;
      htmlFor?: string;
      control?: DomNode | null;
      hasAttribute?: (name: string) => boolean;
      getAttribute?: (name: string) => string | null;
    };

    const makeElement = (
      backendNodeId: number,
      tagName: string,
      parentNode: DomNode | null,
      extra: Partial<DomNode> = {},
    ): DomNode => {
      const attrs = extra.attrs ?? [];
      return {
        backendNodeId,
        tagName,
        nodeType: 1,
        parentNode,
        attrs,
        hasAttribute: (name: string) => {
          for (let i = 0; i < attrs.length; i += 2) {
            if (attrs[i]?.toLowerCase() === name.toLowerCase()) return true;
          }
          return false;
        },
        getAttribute: (name: string) => {
          for (let i = 0; i < attrs.length; i += 2) {
            if (attrs[i]?.toLowerCase() === name.toLowerCase()) return attrs[i + 1] ?? "";
          }
          return null;
        },
        ...extra,
      };
    };

    const runDomScenario = (
      nodes: Map<number, DomNode>,
      targetId: number,
      leafId: number,
      point: { x: number; y: number } = { x: 50, y: 25 },
    ) => {
      const objToNode = new Map<string, DomNode>();
      let seq = 1;
      const mint = (n: DomNode): string => {
        const oid = `r12-oid-${seq++}`;
        objToNode.set(oid, n);
        return oid;
      };
      const resolver = makeFakeResolver(
        { root: ROOT_FRAME },
        { viewportWidth: 800, viewportHeight: 600, pageX: 0, pageY: 0, devicePixelRatio: 1, zoom: 1 },
        {
          pinRefIdentity: vi.fn((_t, docGen, ref, attGen) => ({
            ref,
            tabId: 1,
            attachmentGeneration: attGen,
            documentGeneration: docGen,
            frameId: "root",
            sessionId: null,
            sessionIncarnation: null,
            origin: "https://a.example",
            backendNodeId: targetId,
            childDocRevision: 0,
            ancestorFrameDeps: [],
          })),
        },
      );
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: leafId, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          const n =
            typeof params?.objectId === "string"
              ? objToNode.get(params.objectId)
              : nodes.get(Number(params?.backendNodeId));
          if (!n) return {};
          return { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: n.attrs } };
        }
        if (method === "DOM.resolveNode") {
          const n = nodes.get(Number(params?.backendNodeId));
          return n ? { object: { objectId: mint(n) } } : {};
        }
        if (method === "Runtime.releaseObject") return {};
        if (method === "Runtime.callFunctionOn") {
          const selfNode = objToNode.get(String(params?.objectId));
          const args = Array.isArray(params?.arguments)
            ? (params.arguments as Array<{ objectId?: string }>).map((a) =>
                a.objectId ? objToNode.get(a.objectId) : undefined,
              )
            : [];
          const fnDecl = String(params?.functionDeclaration ?? "");
          const val = runInNewContext(`(${fnDecl}).apply(selfNode, args)`, {
            selfNode,
            args,
            document: {
              getElementById: (id: string) => {
                for (const n of nodes.values()) {
                  if (n.id === id) return n;
                }
                return null;
              },
            },
          });
          if (params?.returnByValue === false) {
            if (val && typeof val === "object" && "backendNodeId" in val) {
              return { result: { type: "object", objectId: mint(val as DomNode) } };
            }
            if (val === null) {
              return { result: { type: "object", subtype: "null", value: null } };
            }
            return { result: { type: typeof val, value: val } };
          }
          return { result: { value: val } };
        }
        return {};
      });
      return { target: createActionTarget(resolver), fake, point };
    };

    const buildLabelFixture = (
      mode: "button" | "second_input" | "anchor" | "own_checkbox" | "for_span" | "nested_label_button",
    ) => {
      const nodes = new Map<number, DomNode>();
      const li = makeElement(100, "LI", null);
      const outerLabel = makeElement(101, "LABEL", li);
      const checkbox = makeElement(102, "INPUT", outerLabel, {
        id: "cb",
        type: "checkbox",
        attrs: ["type", "checkbox", "id", "cb"],
      });
      outerLabel.control = checkbox;
      outerLabel.htmlFor = "cb";
      nodes.set(li.backendNodeId, li);
      nodes.set(outerLabel.backendNodeId, outerLabel);
      nodes.set(checkbox.backendNodeId, checkbox);

      if (mode === "button") {
        const btn = makeElement(103, "BUTTON", outerLabel, { attrs: ["aria-label", "Delete account"] });
        nodes.set(btn.backendNodeId, btn);
        return { nodes, liId: 100, labelId: 101, checkboxId: 102, leafId: 103 };
      }
      if (mode === "second_input") {
        const other = makeElement(104, "INPUT", outerLabel, {
          id: "other",
          type: "text",
          attrs: ["type", "text", "id", "other"],
        });
        nodes.set(other.backendNodeId, other);
        return { nodes, liId: 100, labelId: 101, checkboxId: 102, leafId: 104 };
      }
      if (mode === "anchor") {
        const link = makeElement(105, "A", outerLabel, {
          href: "https://a.example/terms",
          attrs: ["href", "https://a.example/terms"],
        });
        nodes.set(link.backendNodeId, link);
        return { nodes, liId: 100, labelId: 101, checkboxId: 102, leafId: 105 };
      }
      if (mode === "own_checkbox") {
        return { nodes, liId: 100, labelId: 101, checkboxId: 102, leafId: 102 };
      }
      if (mode === "for_span") {
        const span = makeElement(106, "SPAN", outerLabel);
        const detachedCb = makeElement(107, "INPUT", li, {
          id: "cb2",
          type: "checkbox",
          attrs: ["type", "checkbox", "id", "cb2"],
        });
        outerLabel.htmlFor = "cb2";
        outerLabel.control = detachedCb;
        nodes.set(span.backendNodeId, span);
        nodes.set(detachedCb.backendNodeId, detachedCb);
        return { nodes, liId: 100, labelId: 101, checkboxId: 107, leafId: 106 };
      }
      // nested_label_button: inner label has no control matching the button.
      const innerLabel = makeElement(108, "LABEL", outerLabel, { control: null });
      const btn = makeElement(109, "BUTTON", innerLabel);
      nodes.set(innerLabel.backendNodeId, innerLabel);
      nodes.set(btn.backendNodeId, btn);
      return { nodes, liId: 100, labelId: 101, checkboxId: 102, leafId: 109 };
    };

    for (const mode of ["button", "second_input", "anchor", "nested_label_button"] as const) {
      const fx = buildLabelFixture(mode);

      // Enclosing-label lookup via coordinate inspectTargetForApproval binds the leaf, not checkbox.
      const inspectS = runDomScenario(fx.nodes, fx.checkboxId, fx.leafId);
      const inspected = await inspectS.target.inspectTargetForApproval!(
        1,
        { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "1" },
        null,
        inspectS.fake.port,
      );
      expect(inspected.backendNodeId).toBe(fx.leafId);

      // Containment walk from leaf -> container <li> does not falsely attach the enclosing label.
      const containerS = runDomScenario(fx.nodes, fx.liId, fx.leafId);
      const resolvedContainer = await containerS.target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e901", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        makeCtx(containerS.fake.port),
      );
      expect(resolvedContainer.pinnedLabelBackendNodeId).toBeUndefined();
      expect(resolvedContainer.associatedControlBackendNodeId).toBeUndefined();

      // Covering-label match targeting the checkbox ref must reject interactive child leaves.
      const coverS = runDomScenario(fx.nodes, fx.checkboxId, fx.leafId);
      await expect(
        coverS.target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e902", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(coverS.fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
      );
    }

    for (const mode of ["own_checkbox", "for_span"] as const) {
      const fx = buildLabelFixture(mode);
      const inspectS = runDomScenario(fx.nodes, fx.checkboxId, fx.leafId);
      const inspected = await inspectS.target.inspectTargetForApproval!(
        1,
        { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "1" },
        null,
        inspectS.fake.port,
      );
      expect(inspected.backendNodeId).toBe(fx.checkboxId);

      const containerS = runDomScenario(fx.nodes, fx.liId, fx.leafId);
      const resolvedContainer = await containerS.target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e903", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        makeCtx(containerS.fake.port),
      );
      expect(resolvedContainer.pinnedLabelBackendNodeId).toBe(fx.labelId);
      expect(resolvedContainer.associatedControlBackendNodeId).toBe(fx.checkboxId);

      if (mode === "for_span") {
        const coverS = runDomScenario(fx.nodes, fx.checkboxId, fx.leafId);
        const resolvedCover = await coverS.target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e904", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(coverS.fake.port),
        );
        expect(resolvedCover.pinnedLabelBackendNodeId).toBe(fx.labelId);
        expect(resolvedCover.associatedControlBackendNodeId).toBe(fx.checkboxId);
      }
    }
  });

  it("M4-R12: treats 128-step containment exhaustion as indeterminate even when covering label matches immediately", async () => {
    type ChainNode = {
      backendNodeId: number;
      tagName: string;
      nodeType: number;
      parentNode: ChainNode | null;
      attrs: string[];
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: ChainNode | null;
    };
    const nodes = new Map<number, ChainNode>();
    let cur: ChainNode | null = null;
    for (let i = 0; i < 140; i++) {
      const n: ChainNode = {
        backendNodeId: 2000 + i,
        tagName: "DIV",
        nodeType: 1,
        parentNode: cur,
        attrs: [],
      };
      nodes.set(n.backendNodeId, n);
      cur = n;
    }
    const checkbox: ChainNode = {
      backendNodeId: 3001,
      tagName: "INPUT",
      nodeType: 1,
      parentNode: cur,
      attrs: ["type", "checkbox", "id", "deep-cb"],
      id: "deep-cb",
      type: "checkbox",
    };
    const label: ChainNode = {
      backendNodeId: 3002,
      tagName: "LABEL",
      nodeType: 1,
      parentNode: cur,
      attrs: ["for", "deep-cb"],
      htmlFor: "deep-cb",
      control: checkbox,
    };
    const span: ChainNode = {
      backendNodeId: 3003,
      tagName: "SPAN",
      nodeType: 1,
      parentNode: label,
      attrs: [],
    };
    nodes.set(checkbox.backendNodeId, checkbox);
    nodes.set(label.backendNodeId, label);
    nodes.set(span.backendNodeId, span);

    const objToNode = new Map<string, ChainNode>();
    let seq = 1;
    const mint = (n: ChainNode): string => {
      const oid = `deep-oid-${seq++}`;
      objToNode.set(oid, n);
      return oid;
    };
    const resolver = makeFakeResolver(
      { root: ROOT_FRAME },
      undefined,
      {
        pinRefIdentity: vi.fn((_t, docGen, ref, attGen) => ({
          ref,
          tabId: 1,
          attachmentGeneration: attGen,
          documentGeneration: docGen,
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: checkbox.backendNodeId,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
      },
    );
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: span.backendNodeId, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        const n =
          typeof params?.objectId === "string"
            ? objToNode.get(params.objectId)
            : nodes.get(Number(params?.backendNodeId));
        return n
          ? { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: n.attrs } }
          : {};
      }
      if (method === "DOM.resolveNode") {
        const n = nodes.get(Number(params?.backendNodeId));
        return n ? { object: { objectId: mint(n) } } : {};
      }
      if (method === "Runtime.releaseObject") return {};
      if (method === "Runtime.callFunctionOn") {
        const selfNode = objToNode.get(String(params?.objectId));
        const args = Array.isArray(params?.arguments)
          ? (params.arguments as Array<{ objectId?: string }>).map((a) =>
              a.objectId ? objToNode.get(a.objectId) : undefined,
            )
          : [];
        const fnDecl = String(params?.functionDeclaration ?? "");
        const val = runInNewContext(`(${fnDecl}).apply(selfNode, args)`, {
          selfNode,
          args,
          document: { getElementById: () => null },
        });
        return { result: { value: val } };
      }
      return {};
    });

    await expect(
      createActionTarget(resolver).resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e910", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { allowScroll: false, allowLabelHit: true },
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R12: rejects subtree reparenting outside original container ref in revalidatePointerTarget", async () => {
    type DomNode = {
      backendNodeId: number;
      tagName: string;
      nodeType: number;
      parentNode: DomNode | null;
      attrs: string[];
      id?: string;
      type?: string;
      htmlFor?: string;
      control?: DomNode | null;
    };
    const body: DomNode = {
      backendNodeId: 4000,
      tagName: "BODY",
      nodeType: 1,
      parentNode: null,
      attrs: [],
    };
    const li: DomNode = {
      backendNodeId: 4001,
      tagName: "LI",
      nodeType: 1,
      parentNode: body,
      attrs: [],
    };
    const checkbox: DomNode = {
      backendNodeId: 4002,
      tagName: "INPUT",
      nodeType: 1,
      parentNode: li,
      attrs: ["type", "checkbox", "id", "opt"],
      id: "opt",
      type: "checkbox",
    };
    const label: DomNode = {
      backendNodeId: 4003,
      tagName: "LABEL",
      nodeType: 1,
      parentNode: li,
      attrs: ["for", "opt"],
      htmlFor: "opt",
      control: checkbox,
    };
    const span: DomNode = {
      backendNodeId: 4004,
      tagName: "SPAN",
      nodeType: 1,
      parentNode: label,
      attrs: [],
    };
    const nodes = new Map<number, DomNode>([
      [4000, body],
      [4001, li],
      [4002, checkbox],
      [4003, label],
      [4004, span],
    ]);
    const objToNode = new Map<string, DomNode>();
    let seq = 1;
    const mint = (n: DomNode): string => {
      const oid = `reparent-oid-${seq++}`;
      objToNode.set(oid, n);
      return oid;
    };
    const resolver = makeFakeResolver(
      { root: ROOT_FRAME },
      undefined,
      {
        pinRefIdentity: vi.fn((_t, docGen, ref, attGen) => ({
          ref,
          tabId: 1,
          attachmentGeneration: attGen,
          documentGeneration: docGen,
          frameId: "root",
          sessionId: null,
          sessionIncarnation: null,
          origin: "https://a.example",
          backendNodeId: li.backendNodeId,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
      },
    );
    const fake = makeFakeCdp((_t, method, params) => {
      if (method === "DOM.scrollIntoViewIfNeeded") return {};
      if (method === "DOM.getBoxModel") {
        return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
      }
      if (method === "DOM.getNodeForLocation") {
        return { backendNodeId: span.backendNodeId, frameId: "root" };
      }
      if (method === "DOM.describeNode") {
        const n =
          typeof params?.objectId === "string"
            ? objToNode.get(params.objectId)
            : nodes.get(Number(params?.backendNodeId));
        return n
          ? { node: { backendNodeId: n.backendNodeId, nodeName: n.tagName, attributes: n.attrs } }
          : {};
      }
      if (method === "DOM.resolveNode") {
        const n = nodes.get(Number(params?.backendNodeId));
        return n ? { object: { objectId: mint(n) } } : {};
      }
      if (method === "Runtime.releaseObject") return {};
      if (method === "Runtime.callFunctionOn") {
        const selfNode = objToNode.get(String(params?.objectId));
        const args = Array.isArray(params?.arguments)
          ? (params.arguments as Array<{ objectId?: string }>).map((a) =>
              a.objectId ? objToNode.get(a.objectId) : undefined,
            )
          : [];
        const fnDecl = String(params?.functionDeclaration ?? "");
        const val = runInNewContext(`(${fnDecl}).apply(selfNode, args)`, {
          selfNode,
          args,
          document: { getElementById: () => null },
        });
        if (params?.returnByValue === false) {
          if (val && typeof val === "object" && "backendNodeId" in val) {
            return { result: { type: "object", objectId: mint(val as DomNode) } };
          }
          if (val === null) {
            return { result: { type: "object", subtype: "null", value: null } };
          }
          return { result: { type: typeof val, value: val } };
        }
        return { result: { value: val } };
      }
      return {};
    });

    const target = createActionTarget(resolver);
    const resolved = await target.resolvePointerTarget(
      1,
      "1",
      { type: "ref", ref: "@e920", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
      { allowScroll: false, allowLabelHit: true },
      makeCtx(fake.port),
    );
    expect(resolved.pinnedBackendNodeId).toBe(li.backendNodeId);
    expect(resolved.pinnedLabelBackendNodeId).toBe(label.backendNodeId);

    // Reparent the entire <label><span> subtree outside the original <li> container.
    label.parentNode = body;

    await expect(
      target.revalidatePointerTarget(
        1,
        resolved,
        { allowLabelHit: true },
        makeCtx(fake.port),
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
    );
  });

  it("M4-R12: releases exact CDP objectId set on cancellation via real TabScheduler.runNormalLane", async () => {
    const acquired = new Set<string>();
    const released = new Set<string>();
    const releaseSignalsAborted: boolean[] = [];
    const abortController = new AbortController();
    const detachListeners = new Set<(event: unknown) => void>();

    const cdp: CdpPort = {
      attach: vi.fn(async () => "1"),
      detach: vi.fn(async () => undefined),
      getAttachmentGeneration: vi.fn(() => "1"),
      isAttached: vi.fn(() => true),
      sendCommand: vi.fn(async (_t, method, params, _gen, signal) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {} as never;
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } } as never;
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 104, frameId: "root" } as never;
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } } as never;
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 71 } as never;
        }
        if (method === "DOM.resolveNode") {
          if (params?.backendNodeId === 100) {
            acquired.add("sched-target-100");
            return { object: { objectId: "sched-target-100" } } as never;
          }
          abortController.abort();
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") {
            released.add(params.objectId);
            releaseSignalsAborted.push(Boolean(signal?.aborted));
          }
          return {} as never;
        }
        return {} as never;
      }),
      getTargets: vi.fn(async () => []),
      onEvent: vi.fn(() => () => undefined),
      onDetach: vi.fn((listener) => {
        detachListeners.add(listener);
        return () => detachListeners.delete(listener);
      }),
    };

    const attachmentCoordinator: AttachmentCoordinatorPort = {
      getReadiness: () => "fully_prepared",
      getPhysicalAttachId: () => "phys_1",
      getAttachmentGeneration: () => "1",
      attachOnly: vi.fn(),
      ensureDialogObservable: vi.fn(),
      ensureFullyPrepared: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => undefined),
      registerUser: vi.fn(),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };

    const dialogCoordinator: DialogCoordinatorPort = {
      getActiveDialog: () => undefined,
      getDialogInfoForRequester: () => null,
      listActiveDialogsForRequester: () => [],
      hasActiveDialog: () => false,
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: vi.fn(() => () => undefined),
      onPhysicalAttach: vi.fn(),
      onPhysicalDetach: vi.fn(),
      adoptPersistedDialog: vi.fn(async () => undefined),
    };

    const scheduler = createTabScheduler({
      cdp,
      attachmentCoordinator,
      dialogCoordinator,
    });

    const resolver = makeFakeResolver({ root: ROOT_FRAME });
    vi.mocked(resolver.pinRefIdentity).mockReturnValue({
      ref: "@e930",
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: null,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });

    const lease = {
      tabId: 1,
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "cs_1",
      leaseGeneration: "1",
      documentGeneration: "1",
      resumeCredential: "a".repeat(64),
    };
    await expect(
      scheduler.runNormalLane(
        1,
        lease,
        Date.now() + 10_000,
        abortController.signal,
        async (ctx) => {
          return createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e930", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            ctx,
          );
        },
      ),
    ).rejects.toThrow();

    // Flush deferred cleanup microtasks executed by TabScheduler after drain.
    await new Promise((r) => setTimeout(r, 20));
    expect(acquired.size).toBe(1);
    expect([...released].sort()).toEqual([...acquired].sort());
    expect(releaseSignalsAborted).toEqual([false]);
  });

  it("M4-R12: releases exception objectId handles in checkTargetCorrespondence, descendActiveElement, and inspectScrollTarget", async () => {
    // (a) checkTargetCorrespondence main Runtime.callFunctionOn exceptionDetails + result.objectId
    {
      const acquired = new Set<string>();
      const released = new Set<string>();
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e940",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "DOM.resolveNode") {
          const id = `corr-node-${String(params?.backendNodeId)}`;
          acquired.add(id);
          return { object: { objectId: id } };
        }
        if (method === "Runtime.callFunctionOn") {
          acquired.add("corr-exc-obj");
          return {
            result: { type: "object", subtype: "error", objectId: "corr-exc-obj" },
            exceptionDetails: { text: "TypeError" },
          };
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.add(params.objectId);
          return {};
        }
        return {};
      });
      await expect(
        createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e940", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
      expect(acquired.has("corr-exc-obj")).toBe(true);
      expect([...released].sort()).toEqual([...acquired].sort());
    }

    // (b) descendActiveElement Runtime.evaluate exceptionDetails + result.objectId
    {
      const acquired = new Set<string>();
      const released = new Set<string>();
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      const fake = makeFakeCdp((_t, method) => {
        if (method === "Runtime.evaluate") {
          acquired.add("focus-exc-obj");
          return {
            result: { type: "object", subtype: "error", objectId: "focus-exc-obj" },
            exceptionDetails: { text: "ReferenceError" },
          };
        }
        return {};
      });
      const prevSend = fake.port.sendCommand;
      fake.port.sendCommand = vi.fn(async (target, method, params, gen, sig) => {
        if (method === "Runtime.releaseObject" && typeof params?.objectId === "string") {
          released.add(params.objectId);
          return {} as never;
        }
        return prevSend(target, method, params, gen, sig);
      }) as CdpPort["sendCommand"];
      await expect(
        createActionTarget(resolver).resolveFocusedRecipient(
          1,
          "1",
          { requireEditable: false },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
      );
      expect(acquired.has("focus-exc-obj")).toBe(true);
      expect([...released].sort()).toEqual([...acquired].sort());
    }

    // (c) inspectScrollTarget Runtime.callFunctionOn exceptionDetails + result.objectId
    {
      const acquired = new Set<string>();
      const released = new Set<string>();
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: "@e942",
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 200,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
        let callFnCount = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 200, frameId: "root" };
          if (method === "DOM.describeNode") {
            return { node: { backendNodeId: 200, nodeName: "DIV", attributes: [] } };
          }
          if (method === "DOM.resolveNode") {
            const id = `scroll-node-${String(params?.backendNodeId)}-${acquired.size}`;
            acquired.add(id);
            return { object: { objectId: id } };
          }
          if (method === "Runtime.callFunctionOn") {
            callFnCount += 1;
            if (callFnCount === 1) {
              // findNearestEnclosingLabel returns null (no enclosing label).
              return { result: { type: "object", subtype: "null", value: null } };
            }
            acquired.add("scroll-exc-obj");
            return {
              result: { type: "object", subtype: "error", objectId: "scroll-exc-obj" },
              exceptionDetails: { text: "TypeError" },
            };
          }
          if (method === "Runtime.releaseObject") {
            if (typeof params?.objectId === "string") released.add(params.objectId);
            return {};
          }
          return {};
        });
      await expect(
        createActionTarget(resolver).inspectScrollTarget(
          1,
          "1",
          { type: "ref", ref: "@e942", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          makeCtx(fake.port),
        ),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError && err.protocolError.code === "CDP_COMMAND_FAILED",
      );
      expect(acquired.has("scroll-exc-obj")).toBe(true);
      expect([...released].sort()).toEqual([...acquired].sort());
    }
  });

  describe("M4-R13: interactive stops, nearest label boundary, actionableOwnerBackendNodeId, force revalidation, and cancellation cleanup", () => {
    interface MiniNode {
      backendNodeId: number;
      nodeType: number;
      tagName: string;
      nodeName: string;
      attrs: Record<string, string>;
      parentNode: MiniNode | null;
      children: MiniNode[];
      get id(): string;
      get type(): string;
      get htmlFor(): string;
      get controls(): boolean;
      get useMap(): string;
      get isContentEditable(): boolean;
      get control(): MiniNode | null;
      hasAttribute(name: string): boolean;
      getAttribute(name: string): string | null;
      getRootNode(): { getElementById(id: string): MiniNode | null };
    }

    const LABELABLE = new Set(["BUTTON", "INPUT", "METER", "OUTPUT", "PROGRESS", "SELECT", "TEXTAREA"]);

    function createMiniDom() {
      const byId = new Map<number, MiniNode>();
      const getElementById = (id: string): MiniNode | null => {
        for (const n of byId.values()) {
          if (n.attrs.id === id) return n;
        }
        return null;
      };
      const makeNode = (
        backendNodeId: number,
        tagName: string,
        attrs: Record<string, string> = {},
        children: MiniNode[] = [],
      ): MiniNode => {
        const upper = tagName.toUpperCase();
        const node: MiniNode = {
          backendNodeId,
          nodeType: 1,
          tagName: upper,
          nodeName: upper,
          attrs: { ...attrs },
          parentNode: null,
          children: [],
          get id() {
            return node.attrs.id ?? "";
          },
          get type() {
            return (node.attrs.type ?? "").toLowerCase();
          },
          get htmlFor() {
            return node.attrs.for ?? "";
          },
          get controls() {
            return "controls" in node.attrs;
          },
          get useMap() {
            return node.attrs.usemap ?? "";
          },
          get isContentEditable(): boolean {
            let cur: MiniNode | null = node;
            while (cur) {
              if (Object.prototype.hasOwnProperty.call(cur.attrs, "contenteditable")) {
                const raw = (cur.attrs.contenteditable ?? "").toLowerCase();
                if (raw === "false") return false;
                return raw === "" || raw === "true" || raw === "plaintext-only";
              }
              cur = cur.parentNode;
            }
            return false;
          },
          get control(): MiniNode | null {
            if (node.tagName !== "LABEL") return null;
            if (node.htmlFor) {
              const target = getElementById(node.htmlFor);
              if (target && LABELABLE.has(target.tagName) && target.type !== "hidden") {
                return target;
              }
              return null;
            }
            const findFirst = (cur: MiniNode): MiniNode | null => {
              for (const ch of cur.children) {
                if (LABELABLE.has(ch.tagName) && ch.type !== "hidden") return ch;
                const nested = findFirst(ch);
                if (nested) return nested;
              }
              return null;
            };
            return findFirst(node);
          },
          hasAttribute(name: string): boolean {
            return Object.prototype.hasOwnProperty.call(node.attrs, name);
          },
          getAttribute(name: string): string | null {
            return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name]! : null;
          },
          getRootNode() {
            return { getElementById };
          },
        };
        for (const ch of children) {
          ch.parentNode = node;
          node.children.push(ch);
        }
        byId.set(backendNodeId, node);
        return node;
      };
      return { byId, makeNode };
    }

    function createMiniDomCdp(
      byId: Map<number, MiniNode>,
      getHitBackendNodeId: () => number,
    ) {
      let nextObjId = 1;
      const objToNode = new Map<string, MiniNode>();
      const released = new Set<string>();
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: getHitBackendNodeId(), frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          const id =
            typeof params?.objectId === "string"
              ? objToNode.get(params.objectId)?.backendNodeId
              : typeof params?.backendNodeId === "number"
                ? params.backendNodeId
                : undefined;
          const node = id !== undefined ? byId.get(id) : undefined;
          if (!node) throw new Error(`No node for describeNode: ${String(id)}`);
          const attributes: string[] = [];
          for (const [k, v] of Object.entries(node.attrs)) {
            attributes.push(k, v);
          }
          return { node: { backendNodeId: node.backendNodeId, nodeName: node.nodeName, attributes } };
        }
        if (method === "DOM.resolveNode") {
          const node = byId.get(params?.backendNodeId as number);
          if (!node) throw new Error("No node with given id found");
          const oid = `mini-obj-${nextObjId++}`;
          objToNode.set(oid, node);
          return { object: { objectId: oid } };
        }
        if (method === "Runtime.callFunctionOn") {
          const targetNode = objToNode.get(String(params?.objectId));
          const args = Array.isArray(params?.arguments)
            ? (params.arguments as Array<{ objectId?: string }>).map((a) =>
                a.objectId ? objToNode.get(a.objectId) : undefined,
              )
            : [];
          const fnDecl = String(params?.functionDeclaration ?? "");
          const val = runInNewContext(`(${fnDecl}).apply(__this, __args)`, {
            __this: targetNode,
            __args: args,
          });
          if (params?.returnByValue === false && val && typeof val === "object" && "backendNodeId" in val) {
            const oid = `mini-ret-${nextObjId++}`;
            objToNode.set(oid, val as MiniNode);
            return { result: { type: "object", objectId: oid } };
          }
          return {
            result: {
              type: val === null ? "object" : typeof val,
              ...(val === null ? { subtype: "null" } : {}),
              value: val,
            },
          };
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.add(params.objectId);
          return {};
        }
        return {};
      });
      return { fake, objToNode, released };
    }

    function pinRef(resolver: ActionTargetResolverPort, ref: string, backendNodeId: number) {
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: ref as PinnedRefIdentity["ref"],
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
    }

    function makeSchedulerHarness(sendCommand: CdpPort["sendCommand"]) {
      const cdp: CdpPort = {
        attach: vi.fn(async () => "1"),
        detach: vi.fn(async () => undefined),
        getAttachmentGeneration: vi.fn(() => "1"),
        isAttached: vi.fn(() => true),
        sendCommand,
        getTargets: vi.fn(async () => []),
        onEvent: vi.fn(() => () => undefined),
        onDetach: vi.fn(() => () => undefined),
      };
      const attachmentCoordinator: AttachmentCoordinatorPort = {
        getReadiness: () => "fully_prepared",
        getPhysicalAttachId: () => "phys_1",
        getAttachmentGeneration: () => "1",
        attachOnly: vi.fn(),
        ensureDialogObservable: vi.fn(),
        ensureFullyPrepared: vi.fn(),
        reserveLogicalGeneration: vi.fn(),
        commitLogicalGeneration: vi.fn(() => true),
        abortReservedGeneration: vi.fn(),
        detachTab: vi.fn(async () => true),
        emergencyDetachAll: vi.fn(async () => undefined),
        registerUser: vi.fn(),
        countOtherUsers: vi.fn(() => 0),
        isRecoveryEligible: vi.fn(() => true),
        reconcileAttachment: vi.fn(),
        markUnprepared: vi.fn(),
        onPhysicalDetach: vi.fn(),
      };
      const dialogCoordinator: DialogCoordinatorPort = {
        getActiveDialog: () => undefined,
        getDialogInfoForRequester: () => null,
        listActiveDialogsForRequester: () => [],
        hasActiveDialog: () => false,
        handleDialog: vi.fn(),
        waitForDialogState: vi.fn(async () => null),
        subscribeDialogOpening: vi.fn(() => () => undefined),
        onPhysicalAttach: vi.fn(),
        onPhysicalDetach: vi.fn(),
        adoptPersistedDialog: vi.fn(async () => undefined),
      };
      const lease = {
        tabId: 1,
        session: "sess_1",
        ownerConnectionId: "conn_1",
        clientSessionId: "cs_1",
        leaseGeneration: "1",
        documentGeneration: "1",
        resumeCredential: "a".repeat(64),
      };
      return { scheduler: createTabScheduler({ cdp, attachmentCoordinator, dialogCoordinator }), lease };
    }

    it("enforces HTML-spec interactive stops for audio/video[controls] and img[usemap]", async () => {
      const cases: Array<{ name: string; tag: string; attrs: Record<string, string>; expectBoundLabel: boolean }> = [
        { name: "video without controls follows label", tag: "video", attrs: {}, expectBoundLabel: true },
        { name: "video with controls stops label", tag: "video", attrs: { controls: "" }, expectBoundLabel: false },
        { name: "audio without controls follows label", tag: "audio", attrs: {}, expectBoundLabel: true },
        { name: "audio with controls stops label", tag: "audio", attrs: { controls: "" }, expectBoundLabel: false },
        { name: "img without usemap follows label", tag: "img", attrs: {}, expectBoundLabel: true },
        { name: "img with usemap stops label", tag: "img", attrs: { usemap: "#m1" }, expectBoundLabel: false },
      ];
      for (const tc of cases) {
        const dom = createMiniDom();
        const cb = dom.makeNode(101, "input", { id: "cb", type: "checkbox" });
        const leaf = dom.makeNode(102, tc.tag, tc.attrs);
        const label = dom.makeNode(100, "label", { for: "cb" }, [cb, leaf]);
        dom.makeNode(1, "div", {}, [label]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e1", 101);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 102);
        const target = createActionTarget(resolver);

        if (tc.expectBoundLabel) {
          const rec = await target.resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            makeCtx(fake.port),
          );
          expect(rec.pinnedLabelBackendNodeId, tc.name).toBe(100);
          expect(rec.associatedControlBackendNodeId, tc.name).toBe(101);
        } else {
          await expect(
            target.resolvePointerTarget(
              1,
              "1",
              { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
              { allowScroll: false, allowLabelHit: true },
              makeCtx(fake.port),
            ),
            tc.name,
          ).rejects.toSatisfy(
            (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
          );
        }
        expect([...released].sort(), tc.name).toEqual([...objToNode.keys()].sort());
      }
    });

    it("enforces nearest <label> hard boundary in covering-label and label-target walks", async () => {
      // (a) Covering-label walk must NOT skip an unrelated inner <label> to reach an outer <label>.
      {
        const dom = createMiniDom();
        dom.makeNode(201, "input", { id: "outer-cb", type: "checkbox" });
        dom.makeNode(202, "input", { id: "inner-cb", type: "checkbox" });
        const span = dom.makeNode(205, "span");
        const innerLabel = dom.makeNode(204, "label", { for: "inner-cb" }, [span]);
        dom.makeNode(203, "label", { for: "outer-cb" }, [innerLabel]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e2", 201);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 205);
        await expect(
          createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e2", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            makeCtx(fake.port),
          ),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (b) Clicking an unrelated interactive child inside a <label> ref sets labelActivationBlocked
      // and must NOT bind the label's associated control.
      {
        const dom = createMiniDom();
        const cb = dom.makeNode(301, "input", { id: "pw", type: "password" });
        const helpSpan = dom.makeNode(304, "span");
        const helpBtn = dom.makeNode(303, "button", {}, [helpSpan]);
        const label = dom.makeNode(300, "label", { for: "pw" }, [helpBtn]);
        dom.makeNode(1, "div", {}, [cb, label]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e3", 300);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 304);
        const rec = await createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e3", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(fake.port),
        );
        expect(rec.pinnedBackendNodeId).toBe(300);
        expect(rec.pinnedLabelBackendNodeId).toBeUndefined();
        expect(rec.associatedControlBackendNodeId).toBeUndefined();
        expect(rec.actionableOwnerBackendNodeId).toBe(303);
        expect(rec.sensitive).toBe(false);
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }
    });

    it("rejects reparented <svg> leaf on revalidatePointerTarget even with force: true", async () => {
      const dom = createMiniDom();
      const svg = dom.makeNode(402, "svg");
      const deleteBtn = dom.makeNode(400, "button", { id: "delete" }, [svg]);
      const transferBtn = dom.makeNode(401, "button", { id: "transfer" });
      dom.makeNode(1, "div", {}, [deleteBtn, transferBtn]);

      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      pinRef(resolver, "@e4", 400);
      const { fake } = createMiniDomCdp(dom.byId, () => 402);
      const target = createActionTarget(resolver);

      const resolved = await target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e4", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force: true, allowScroll: false },
        makeCtx(fake.port),
      );
      expect(resolved.pinnedBackendNodeId).toBe(400);
      expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

      // Reparent the exact same <svg> leaf under transferBtn (401).
      svg.parentNode = transferBtn;
      deleteBtn.children = [];
      transferBtn.children = [svg];

      await expect(
        target.revalidatePointerTarget(1, resolved, { force: true, allowScroll: false }, makeCtx(fake.port)),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );

      // Unrelated forced occluder has pinnedBackendNodeId === undefined and remains unaffected.
      const occluder = dom.makeNode(499, "div");
      const { fake: occFake } = createMiniDomCdp(dom.byId, () => 499);
      const occResolved = await target.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e4", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        { force: true, allowScroll: false },
        makeCtx(occFake.port),
      );
      expect(occResolved.pinnedBackendNodeId).toBeUndefined();
      const occReval = await target.revalidatePointerTarget(
        1,
        occResolved,
        { force: true, allowScroll: false },
        makeCtx(occFake.port),
      );
      expect(occReval.backendNodeId).toBe(occluder.backendNodeId);
    });

    it("tracks actionableOwnerBackendNodeId on independent interactive descendants and leaves it unset on decorative children", async () => {
      // (a) <div role="region"><button><span>View details</span></button></div>
      {
        const dom = createMiniDom();
        const span = dom.makeNode(502, "span");
        const viewBtn = dom.makeNode(501, "button", {}, [span]);
        const region = dom.makeNode(500, "div", { role: "region" }, [viewBtn]);
        const otherBtn = dom.makeNode(503, "button");
        dom.makeNode(1, "div", {}, [region, otherBtn]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e5", 500);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 502);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e5", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedBackendNodeId).toBe(500);
        expect(resolved.actionableOwnerBackendNodeId).toBe(501);

        const revalOk = await target.revalidatePointerTarget(
          1,
          resolved,
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(revalOk.actionableOwnerBackendNodeId).toBe(501);

        // Moving span into a different button inside the same region must fail revalidation.
        span.parentNode = otherBtn;
        viewBtn.children = [];
        otherBtn.children = [span];
        otherBtn.parentNode = region;
        region.children = [viewBtn, otherBtn];

        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (b) <button><svg/></button> -> actionableOwnerBackendNodeId stays undefined.
      {
        const dom = createMiniDom();
        const svg = dom.makeNode(511, "svg");
        dom.makeNode(510, "button", {}, [svg]);
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e6", 510);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 511);
        const resolved = await createActionTarget(resolver).resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e6", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedBackendNodeId).toBe(510);
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }
    });

    it("releases both handles when DOM.resolveNode returns a late objectId after abort", async () => {
      const acquired = new Set<string>();
      const released = new Set<string>();
      const abortController = new AbortController();

      const { scheduler, lease } = makeSchedulerHarness(async (_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {} as never;
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } } as never;
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 604, frameId: "root" } as never;
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 604, nodeName: "SPAN", attributes: [] } } as never;
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 91 } as never;
        }
        if (method === "DOM.resolveNode") {
          if (params?.backendNodeId === 600) {
            acquired.add("late-target-600");
            return { object: { objectId: "late-target-600" } } as never;
          }
          // Abort before returning a late successful handle.
          abortController.abort();
          acquired.add("late-leaf-604");
          return { object: { objectId: "late-leaf-604" } } as never;
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") {
            released.add(params.objectId);
          }
          return {} as never;
        }
        return {} as never;
      });

      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      pinRef(resolver, "@e7", 600);

      await expect(
        scheduler.runNormalLane(1, lease, Date.now() + 10_000, abortController.signal, async (ctx) => {
          return createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e7", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            ctx,
          );
        }),
      ).rejects.toThrow();

      await new Promise((r) => setTimeout(r, 20));
      expect([...acquired].sort()).toEqual(["late-leaf-604", "late-target-600"]);
      expect([...released].sort()).toEqual(["late-leaf-604", "late-target-600"]);
    });

    it("releases coordinate inspectTargetForApproval handle via cleanupHost when cancelled", async () => {
      const acquired = new Set<string>();
      const released = new Set<string>();
      const cleanups = new Map<string, (ctx: {
        tabId: number;
        physicalAttachId: string;
        getCurrentAttachmentGeneration(): string | undefined;
        cdp: CdpPort;
      }) => Promise<void>>();
      const abortController = new AbortController();

      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 704, frameId: "root" };
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 704, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "DOM.resolveNode") {
          acquired.add("coord-obj-704");
          return { object: { objectId: "coord-obj-704" } };
        }
        if (method === "Runtime.callFunctionOn") {
          abortController.abort();
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.add(params.objectId);
          return {};
        }
        return {};
      });

      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      const cleanupHost = {
        registerCleanup: (
          key: string,
          fn: (ctx: {
            tabId: number;
            physicalAttachId: string;
            getCurrentAttachmentGeneration(): string | undefined;
            cdp: CdpPort;
          }) => Promise<void>,
        ) => {
          cleanups.set(key, fn);
        },
        unregisterCleanup: (key: string) => {
          cleanups.delete(key);
        },
      };

      await expect(
        createActionTarget(resolver).inspectTargetForApproval!(
          1,
          { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "1" },
          null,
          fake.port,
          abortController.signal,
          cleanupHost,
        ),
      ).rejects.toThrow();

      expect(acquired.has("coord-obj-704")).toBe(true);
      expect(released.size).toBe(0);
      expect(cleanups.size).toBe(1);

      for (const fn of cleanups.values()) {
        await fn({
          tabId: 1,
          physicalAttachId: "phys_1",
          getCurrentAttachmentGeneration: () => "1",
          cdp: fake.port,
        });
      }
      expect([...released]).toEqual(["coord-obj-704"]);
    });

    it("settles blocked deferred Runtime.releaseObject caller within bounded timeout while keeping lane draining until native settle", async () => {
      const abortController = new AbortController();
      let sawReleaseSignal = false;
      let resolveNativeRelease!: () => void;
      const cleanupEvents: string[] = [];

      const { scheduler, lease } = makeSchedulerHarness(async (_t, method, params, _gen, signal) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {} as never;
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } } as never;
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 804, frameId: "root" } as never;
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 804, nodeName: "SPAN", attributes: [] } } as never;
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 99 } as never;
        }
        if (method === "DOM.resolveNode") {
          if (params?.backendNodeId === 800) {
            return { object: { objectId: "hung-target-800" } } as never;
          }
          abortController.abort();
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (method === "Runtime.releaseObject") {
          sawReleaseSignal = signal !== undefined;
          return new Promise<never>((resolve) => {
            resolveNativeRelease = () => resolve({} as never);
          });
        }
        return {} as never;
      });

      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      pinRef(resolver, "@e8", 800);

      const startedAt = Date.now();
      await expect(
        scheduler.runNormalLane(1, lease, Date.now() + 10_000, abortController.signal, async (ctx) => {
          ctx.registerCleanup("zz-after-release", async () => {
            cleanupEvents.push("after-release");
          });
          return createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e8", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            ctx,
          );
        }),
      ).rejects.toThrow();

      // Wait for the caller-side 500ms timeout to unblock subsequent cleanups.
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 2_000;
        const poll = () => {
          if (cleanupEvents.includes("after-release")) {
            resolve();
            return;
          }
          if (Date.now() >= deadline) {
            resolve();
            return;
          }
          setTimeout(poll, 25);
        };
        poll();
      });
      const elapsedMs = Date.now() - startedAt;
      expect(sawReleaseSignal).toBe(false);
      expect(cleanupEvents).toContain("after-release");
      expect(elapsedMs).toBeLessThan(2_000);
      expect(scheduler.getExecutionState(1)).toBe("draining");

      // Once the underlying native release settles, the lane drains to idle.
      resolveNativeRelease();
      await new Promise<void>((resolve) => {
        const deadline = Date.now() + 1_000;
        const poll = () => {
          if (scheduler.getExecutionState(1) === "idle" || Date.now() >= deadline) {
            resolve();
            return;
          }
          setTimeout(poll, 10);
        };
        poll();
      });
      expect(scheduler.getExecutionState(1)).toBe("idle");
    });
  });

  describe("M4-R14: contenteditable links, actionableOwner symmetry, and getFocusedRef cleanupHost", () => {
    interface R14MiniNode {
      backendNodeId: number;
      nodeType: number;
      tagName: string;
      nodeName: string;
      attrs: Record<string, string>;
      parentNode: R14MiniNode | null;
      children: R14MiniNode[];
      get id(): string;
      get type(): string;
      get htmlFor(): string;
      get controls(): boolean;
      get useMap(): string;
      get isContentEditable(): boolean;
      get control(): R14MiniNode | null;
      hasAttribute(name: string): boolean;
      getAttribute(name: string): string | null;
      getRootNode(): { getElementById(id: string): R14MiniNode | null };
    }

    const LABELABLE = new Set(["BUTTON", "INPUT", "METER", "OUTPUT", "PROGRESS", "SELECT", "TEXTAREA"]);

    function createMiniDom() {
      const byId = new Map<number, R14MiniNode>();
      const getElementById = (id: string): R14MiniNode | null => {
        for (const n of byId.values()) {
          if (n.attrs.id === id) return n;
        }
        return null;
      };
      const makeNode = (
        backendNodeId: number,
        tagName: string,
        attrs: Record<string, string> = {},
        children: R14MiniNode[] = [],
      ): R14MiniNode => {
        const upper = tagName.toUpperCase();
        const node: R14MiniNode = {
          backendNodeId,
          nodeType: 1,
          tagName: upper,
          nodeName: upper,
          attrs: { ...attrs },
          parentNode: null,
          children: [],
          get id() {
            return node.attrs.id ?? "";
          },
          get type() {
            return (node.attrs.type ?? "").toLowerCase();
          },
          get htmlFor() {
            return node.attrs.for ?? "";
          },
          get controls() {
            return "controls" in node.attrs;
          },
          get useMap() {
            return node.attrs.usemap ?? "";
          },
          get isContentEditable(): boolean {
            let cur: R14MiniNode | null = node;
            while (cur) {
              if (Object.prototype.hasOwnProperty.call(cur.attrs, "contenteditable")) {
                const raw = (cur.attrs.contenteditable ?? "").toLowerCase();
                if (raw === "false") return false;
                return raw === "" || raw === "true" || raw === "plaintext-only";
              }
              cur = cur.parentNode;
            }
            return false;
          },
          get control(): R14MiniNode | null {
            if (node.tagName !== "LABEL") return null;
            if (node.htmlFor) {
              const target = getElementById(node.htmlFor);
              if (target && LABELABLE.has(target.tagName) && target.type !== "hidden") {
                return target;
              }
              return null;
            }
            const findFirst = (cur: R14MiniNode): R14MiniNode | null => {
              for (const ch of cur.children) {
                if (LABELABLE.has(ch.tagName) && ch.type !== "hidden") return ch;
                const nested = findFirst(ch);
                if (nested) return nested;
              }
              return null;
            };
            return findFirst(node);
          },
          hasAttribute(name: string): boolean {
            return Object.prototype.hasOwnProperty.call(node.attrs, name);
          },
          getAttribute(name: string): string | null {
            return Object.prototype.hasOwnProperty.call(node.attrs, name) ? node.attrs[name]! : null;
          },
          getRootNode() {
            return { getElementById };
          },
        };
        for (const ch of children) {
          ch.parentNode = node;
          node.children.push(ch);
        }
        byId.set(backendNodeId, node);
        return node;
      };
      return { byId, makeNode };
    }

    function createMiniDomCdp(byId: Map<number, R14MiniNode>, getHitBackendNodeId: () => number) {
      let nextObjId = 1;
      const objToNode = new Map<string, R14MiniNode>();
      const released = new Set<string>();
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: getHitBackendNodeId(), frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          const bId =
            typeof params?.backendNodeId === "number"
              ? params.backendNodeId
              : typeof params?.objectId === "string"
                ? objToNode.get(params.objectId)?.backendNodeId
                : undefined;
          const node = bId !== undefined ? byId.get(bId) : undefined;
          if (!node) throw new Error(`Missing node ${String(bId)}`);
          const attributes: string[] = [];
          for (const [k, v] of Object.entries(node.attrs)) attributes.push(k, v);
          return { node: { backendNodeId: node.backendNodeId, nodeName: node.nodeName, attributes } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
        if (method === "DOM.resolveNode") {
          const node = byId.get(params?.backendNodeId as number);
          if (!node) throw new Error(`Missing resolveNode ${String(params?.backendNodeId)}`);
          const objectId = `obj-${nextObjId++}`;
          objToNode.set(objectId, node);
          return { object: { objectId } };
        }
        if (method === "Runtime.callFunctionOn") {
          const thisObj = objToNode.get(params?.objectId as string);
          if (!thisObj) throw new Error(`Missing thisObj ${String(params?.objectId)}`);
          const args = ((params?.arguments as Array<{ objectId?: string }> | undefined) ?? []).map((a) =>
            a.objectId ? objToNode.get(a.objectId) : undefined,
          );
          const fnSrc = String(params?.functionDeclaration ?? "");
          // eslint-disable-next-line no-new-func
          const fn = new Function(`return (${fnSrc});`)() as (...a: unknown[]) => unknown;
          const out = fn.apply(thisObj, args);
          if (params?.returnByValue === false) {
            if (!out) return { result: { type: "object", subtype: "null", value: null } };
            const objectId = `obj-${nextObjId++}`;
            objToNode.set(objectId, out as R14MiniNode);
            return { result: { type: "object", objectId } };
          }
          return { result: { value: out } };
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.add(params.objectId);
          return {};
        }
        return {};
      });
      return { fake, objToNode, released };
    }

    function pinRef(resolver: ActionTargetResolverPort, ref: string, backendNodeId: number) {
      vi.mocked(resolver.pinRefIdentity).mockReturnValue({
        ref: ref as PinnedRefIdentity["ref"],
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://example.com",
        backendNodeId,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      });
    }

    it("does not treat <a> inside contenteditable as an interactive stop in resolve and revalidate", async () => {
      // Editable <a> does NOT stop covering-label association.
      {
        const dom = createMiniDom();
        const cb = dom.makeNode(1101, "input", { id: "cb-edit", type: "checkbox" });
        const span = dom.makeNode(1104, "span");
        const link = dom.makeNode(1103, "a", { href: "https://example.com" }, [span]);
        const editable = dom.makeNode(1102, "div", { contenteditable: "true" }, [link]);
        const label = dom.makeNode(1100, "label", { for: "cb-edit" }, [editable]);
        dom.makeNode(1, "div", {}, [cb, label]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e11", 1101);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1104);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e11", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false, allowLabelHit: true },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedLabelBackendNodeId).toBe(1100);
        expect(resolved.associatedControlBackendNodeId).toBe(1101);
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

        const reval = await target.revalidatePointerTarget(
          1,
          resolved,
          { allowScroll: false, allowLabelHit: true },
          makeCtx(fake.port),
        );
        expect(reval.pinnedLabelBackendNodeId).toBe(1100);
        expect(reval.associatedControlBackendNodeId).toBe(1101);
        expect(reval.actionableOwnerBackendNodeId).toBeUndefined();
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // Non-editable <a> (contenteditable="false") still stops label association.
      {
        const dom = createMiniDom();
        const cb = dom.makeNode(1111, "input", { id: "cb-ro", type: "checkbox" });
        const span = dom.makeNode(1114, "span");
        const link = dom.makeNode(1113, "a", { href: "https://example.com" }, [span]);
        const nonEditable = dom.makeNode(1112, "div", { contenteditable: "false" }, [link]);
        dom.makeNode(1110, "label", { for: "cb-ro" }, [nonEditable]);
        dom.makeNode(1, "div", {}, [cb]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e12", 1111);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1114);
        await expect(
          createActionTarget(resolver).resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: "@e12", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            makeCtx(fake.port),
          ),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }
    });

    it("M4-R15: treats <details>, <summary>, and <img usemap> inside contenteditable like <a>", async () => {
      const cases: Array<{
        name: string;
        buildStop: (dom: ReturnType<typeof createMiniDom>, id: number, leaf: ReturnType<ReturnType<typeof createMiniDom>["makeNode"]>) => ReturnType<ReturnType<typeof createMiniDom>["makeNode"]>;
      }> = [
        {
          name: "details",
          buildStop: (dom, id, leaf) => dom.makeNode(id, "details", {}, [leaf]),
        },
        {
          name: "summary",
          buildStop: (dom, id, leaf) => dom.makeNode(id, "summary", {}, [leaf]),
        },
        {
          name: "img[usemap]",
          buildStop: (dom, id, leaf) => dom.makeNode(id, "img", { usemap: "#m" }, [leaf]),
        },
      ];

      for (let i = 0; i < cases.length; i++) {
        const entry = cases[i]!;
        const base = 1400 + i * 20;

        // Inside contenteditable="true" -> NOT an interactive stop.
        {
          const dom = createMiniDom();
          const cb = dom.makeNode(base + 1, "input", { id: `cb-ce-${i}`, type: "checkbox" });
          const span = dom.makeNode(base + 4, "span");
          const stop = entry.buildStop(dom, base + 3, span);
          const editable = dom.makeNode(base + 2, "div", { contenteditable: "true" }, [stop]);
          const label = dom.makeNode(base, "label", { for: `cb-ce-${i}` }, [editable]);
          dom.makeNode(1, "div", {}, [cb, label]);

          const resolver = makeFakeResolver({ root: ROOT_FRAME });
          pinRef(resolver, `@e-ce-${i}`, base + 1);
          const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => base + 4);
          const target = createActionTarget(resolver);

          const resolved = await target.resolvePointerTarget(
            1,
            "1",
            { type: "ref", ref: `@e-ce-${i}`, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
            { allowScroll: false, allowLabelHit: true },
            makeCtx(fake.port),
          );
          expect(resolved.pinnedLabelBackendNodeId, entry.name).toBe(base);
          expect(resolved.associatedControlBackendNodeId, entry.name).toBe(base + 1);

          const reval = await target.revalidatePointerTarget(
            1,
            resolved,
            { allowScroll: false, allowLabelHit: true },
            makeCtx(fake.port),
          );
          expect(reval.pinnedLabelBackendNodeId, entry.name).toBe(base);
          expect(reval.associatedControlBackendNodeId, entry.name).toBe(base + 1);
          expect([...released].sort()).toEqual([...objToNode.keys()].sort());
        }

        // Inside contenteditable="false" -> remains an interactive stop.
        {
          const dom = createMiniDom();
          const cb = dom.makeNode(base + 11, "input", { id: `cb-ro-${i}`, type: "checkbox" });
          const span = dom.makeNode(base + 14, "span");
          const stop = entry.buildStop(dom, base + 13, span);
          const nonEditable = dom.makeNode(base + 12, "div", { contenteditable: "false" }, [stop]);
          dom.makeNode(base + 10, "label", { for: `cb-ro-${i}` }, [nonEditable]);
          dom.makeNode(1, "div", {}, [cb]);

          const resolver = makeFakeResolver({ root: ROOT_FRAME });
          pinRef(resolver, `@e-ro-${i}`, base + 11);
          const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => base + 14);
          await expect(
            createActionTarget(resolver).resolvePointerTarget(
              1,
              "1",
              { type: "ref", ref: `@e-ro-${i}`, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
              { allowScroll: false, allowLabelHit: true },
              makeCtx(fake.port),
            ),
            entry.name,
          ).rejects.toSatisfy(
            (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
          );
          expect([...released].sort()).toEqual([...objToNode.keys()].sort());
        }

        // Outside contenteditable -> remains an interactive stop.
        {
          const dom = createMiniDom();
          const cb = dom.makeNode(base + 21, "input", { id: `cb-out-${i}`, type: "checkbox" });
          const span = dom.makeNode(base + 24, "span");
          const stop = entry.buildStop(dom, base + 23, span);
          dom.makeNode(base + 20, "label", { for: `cb-out-${i}` }, [stop]);
          dom.makeNode(1, "div", {}, [cb]);

          const resolver = makeFakeResolver({ root: ROOT_FRAME });
          pinRef(resolver, `@e-out-${i}`, base + 21);
          const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => base + 24);
          await expect(
            createActionTarget(resolver).resolvePointerTarget(
              1,
              "1",
              { type: "ref", ref: `@e-out-${i}`, expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
              { allowScroll: false, allowLabelHit: true },
              makeCtx(fake.port),
            ),
            entry.name,
          ).rejects.toSatisfy(
            (err: unknown) => err instanceof PolicyError && err.protocolError.code === "ELEMENT_OCCLUDED",
          );
          expect([...released].sort()).toEqual([...objToNode.keys()].sort());
        }
      }
    });

    it("M4-R15: allows static <label><wrapper ref><control></wrapper></label> while rejecting label/control/link mutations", async () => {
      // (a) <label><div ref="@e21"><input type="checkbox"></div></label>
      {
        const dom = createMiniDom();
        const cb = dom.makeNode(1502, "input", { type: "checkbox" });
        const wrapper = dom.makeNode(1501, "div", {}, [cb]);
        const label = dom.makeNode(1500, "label", {}, [wrapper]);
        dom.makeNode(1, "div", {}, [label]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e21", 1501);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1502);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e21", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedLabelBackendNodeId).toBe(1500);
        expect(resolved.associatedControlBackendNodeId).toBe(1502);
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

        const reval = await target.revalidatePointerTarget(
          1,
          resolved,
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(reval.pinnedLabelBackendNodeId).toBe(1500);
        expect(reval.associatedControlBackendNodeId).toBe(1502);
        expect(reval.actionableOwnerBackendNodeId).toBeUndefined();

        // Reparenting the wrapper inside a different <label> -> STALE_ELEMENT_REF.
        const otherLabel = dom.makeNode(1503, "label", {}, [wrapper]);
        dom.makeNode(1, "div", {}, [label, otherLabel]);
        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );

        // Restoring and changing the label's associated control -> STALE_ELEMENT_REF.
        const otherCb = dom.makeNode(1504, "input", { id: "other-cb", type: "checkbox" });
        label.children = [wrapper];
        wrapper.parentNode = label;
        label.attrs.for = "other-cb";
        dom.makeNode(1, "div", {}, [label, otherCb]);
        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (b) <label><div ref="@e22"><button><span>Submit</span></button></div></label>
      {
        const dom = createMiniDom();
        const span = dom.makeNode(1513, "span");
        const button = dom.makeNode(1512, "button", {}, [span]);
        const wrapper = dom.makeNode(1511, "div", {}, [button]);
        const label = dom.makeNode(1510, "label", {}, [wrapper]);
        dom.makeNode(1, "div", {}, [label]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e22", 1511);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1513);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e22", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedLabelBackendNodeId).toBe(1510);
        expect(resolved.associatedControlBackendNodeId).toBe(1512);
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

        const reval = await target.revalidatePointerTarget(
          1,
          resolved,
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(reval.pinnedLabelBackendNodeId).toBe(1510);
        expect(reval.associatedControlBackendNodeId).toBe(1512);
        expect(reval.actionableOwnerBackendNodeId).toBeUndefined();

        // Wrapping the hit leaf <span> inside <a href> inside <button> -> STALE_ELEMENT_REF.
        const link = dom.makeNode(1514, "a", { href: "https://example.com" }, [span]);
        button.children = [link];
        link.parentNode = button;
        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );

        // Restoring and changing the label's associated control -> STALE_ELEMENT_REF.
        const otherBtn = dom.makeNode(1515, "button", { id: "other-btn" });
        button.children = [span];
        span.parentNode = button;
        label.attrs.for = "other-btn";
        dom.makeNode(1, "div", {}, [label, otherBtn]);
        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }
    });

    it("enforces actionableOwnerBackendNodeId symmetry across acquisition, disappearance, nearer-owner insertion, and forced occluders", async () => {
      // (a) Acquisition: undefined -> owner on pinned container ref.
      {
        const dom = createMiniDom();
        const span = dom.makeNode(1202, "span");
        const region = dom.makeNode(1200, "div", { role: "region" }, [span]);
        const btn = dom.makeNode(1201, "button");
        dom.makeNode(1, "div", {}, [region]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e13", 1200);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1202);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e13", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

        // Wrap span in <button> inside region.
        region.children = [btn];
        btn.parentNode = region;
        btn.children = [span];
        span.parentNode = btn;

        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (b) Disappearance: owner -> undefined on pinned container ref.
      {
        const dom = createMiniDom();
        const span = dom.makeNode(1212, "span");
        const btn = dom.makeNode(1211, "button", {}, [span]);
        const region = dom.makeNode(1210, "div", { role: "region" }, [btn]);
        dom.makeNode(1, "div", {}, [region]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e14", 1210);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1212);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e14", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.actionableOwnerBackendNodeId).toBe(1211);

        // Unwrap <button> so span is a direct child of region.
        region.children = [span];
        span.parentNode = region;
        btn.parentNode = null;
        btn.children = [];

        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (c) Nearer-owner insertion: outerOwner -> innerOwner on pinned container ref.
      {
        const dom = createMiniDom();
        const span = dom.makeNode(1223, "span");
        const outerBtn = dom.makeNode(1221, "button", {}, [span]);
        const innerBtn = dom.makeNode(1222, "button");
        const region = dom.makeNode(1220, "div", { role: "region" }, [outerBtn]);
        dom.makeNode(1, "div", {}, [region]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e15", 1220);
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1223);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e15", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.actionableOwnerBackendNodeId).toBe(1221);

        // Insert innerBtn between outerBtn and span.
        outerBtn.children = [innerBtn];
        innerBtn.parentNode = outerBtn;
        innerBtn.children = [span];
        span.parentNode = innerBtn;

        await expect(
          target.revalidatePointerTarget(1, resolved, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (d) Nearer-owner insertion when pinnedBackendNodeId === undefined (actionableOwnerBackendNodeId set).
      {
        const dom = createMiniDom();
        const span = dom.makeNode(1233, "span");
        const outerBtn = dom.makeNode(1231, "button", {}, [span]);
        const innerBtn = dom.makeNode(1232, "button");
        dom.makeNode(1, "div", {}, [outerBtn]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        const { fake, objToNode, released } = createMiniDomCdp(dom.byId, () => 1233);
        const target = createActionTarget(resolver);

        const unpinnedWithOwner: ValidatedRecipient = {
          ...(await target.resolvePointerTarget(
            1,
            "1",
            { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "1" },
            { allowScroll: false },
            makeCtx(fake.port),
          )),
          actionableOwnerBackendNodeId: 1231,
        };
        expect(unpinnedWithOwner.pinnedBackendNodeId).toBeUndefined();

        // Still valid while outerBtn is the direct actionable owner.
        const revalOk = await target.revalidatePointerTarget(
          1,
          unpinnedWithOwner,
          { allowScroll: false },
          makeCtx(fake.port),
        );
        expect(revalOk.actionableOwnerBackendNodeId).toBe(1231);

        // Insert innerBtn between outerBtn and span -> rejected.
        outerBtn.children = [innerBtn];
        innerBtn.parentNode = outerBtn;
        innerBtn.children = [span];
        span.parentNode = innerBtn;

        await expect(
          target.revalidatePointerTarget(1, unpinnedWithOwner, { allowScroll: false }, makeCtx(fake.port)),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect([...released].sort()).toEqual([...objToNode.keys()].sort());
      }

      // (e) Unrelated forced occluder (pinnedBackendNodeId === undefined && actionableOwnerBackendNodeId === undefined) preserved.
      {
        const dom = createMiniDom();
        dom.makeNode(1240, "button");
        const occluder = dom.makeNode(1249, "div");
        dom.makeNode(1, "div", {}, [occluder]);

        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        pinRef(resolver, "@e16", 1240);
        const { fake } = createMiniDomCdp(dom.byId, () => 1249);
        const target = createActionTarget(resolver);

        const resolved = await target.resolvePointerTarget(
          1,
          "1",
          { type: "ref", ref: "@e16", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
          { force: true, allowScroll: false },
          makeCtx(fake.port),
        );
        expect(resolved.pinnedBackendNodeId).toBeUndefined();
        expect(resolved.actionableOwnerBackendNodeId).toBeUndefined();

        const reval = await target.revalidatePointerTarget(
          1,
          resolved,
          { force: true, allowScroll: false },
          makeCtx(fake.port),
        );
        expect(reval.backendNodeId).toBe(1249);
        expect(reval.actionableOwnerBackendNodeId).toBeUndefined();
      }
    });

    it("threads cleanupHost from getFocusedRef into descendActiveElement object release", async () => {
      const released: string[] = [];
      const cleanups = new Map<string, (ctx: {
        tabId: number;
        physicalAttachId: string;
        getCurrentAttachmentGeneration(): string | undefined;
        cdp: CdpPort;
      }) => Promise<void>>();
      const abortController = new AbortController();

      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 55 };
        if (method === "Runtime.evaluate") return { result: { objectId: "focus-obj-1" } };
        if (method === "DOM.describeNode") {
          abortController.abort();
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        if (method === "Runtime.releaseObject") {
          if (typeof params?.objectId === "string") released.push(params.objectId);
          return {};
        }
        return {};
      });

      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      const cleanupHost = {
        registerCleanup: (
          key: string,
          fn: (ctx: {
            tabId: number;
            physicalAttachId: string;
            getCurrentAttachmentGeneration(): string | undefined;
            cdp: CdpPort;
          }) => Promise<void>,
        ) => {
          cleanups.set(key, fn);
        },
        unregisterCleanup: (key: string) => {
          cleanups.delete(key);
        },
      };

      await expect(
        createActionTarget(resolver).getFocusedRef(
          1,
          "1",
          fake.port,
          abortController.signal,
          cleanupHost,
        ),
      ).rejects.toThrow();

      expect(released).toEqual([]);
      expect(cleanups.size).toBe(1);
      for (const fn of cleanups.values()) {
        await fn({
          tabId: 1,
          physicalAttachId: "phys_1",
          getCurrentAttachmentGeneration: () => "1",
          cdp: fake.port,
        });
      }
      expect(released).toEqual(["focus-obj-1"]);
    });

    it("M4-R22: inspectFormControl returns atomic isFocused and prefers opt.text with textContent fallback", async () => {
      let capturedFn = "";
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-select-r22" } };
        if (method === "Runtime.callFunctionOn") {
          capturedFn = String(params?.functionDeclaration ?? "");
          return {
            result: {
              value: {
                tagName: "select",
                inputType: "",
                disabled: false,
                readOnly: false,
                contentEditable: false,
                multiple: false,
                value: "v1",
                isFocused: true,
                selectedIndex: 0,
                options: [],
              },
            },
          };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 22,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };
      const inspected = await target.inspectFormControl(1, rec, makeCtx(fake.port));
      expect(inspected.isFocused).toBe(true);
      expect(capturedFn.length).toBeGreaterThan(0);

      const makeSelectEl = (active: boolean, includeOwnerDocument = true) => {
        const selectEl: Record<string, unknown> = {
          tagName: "SELECT",
          disabled: false,
          readOnly: false,
          multiple: false,
          isContentEditable: false,
          value: "v1",
          selectedIndex: 0,
          options: [
            { value: "v1", text: "Normalized Label", textContent: "  Raw  Label  ", disabled: false },
            { value: "v2", textContent: "Fallback Content", disabled: false },
          ],
          getAttribute: () => null,
        };
        if (includeOwnerDocument) {
          selectEl.ownerDocument = {
            activeElement: active ? selectEl : {},
          };
        }
        return selectEl;
      };

      const runInspect = (active: boolean, includeOwnerDocument = true) =>
        runInNewContext(`(${capturedFn}).call(el)`, {
          el: makeSelectEl(active, includeOwnerDocument),
          document: { getElementById: () => null },
        }) as {
          isFocused: boolean;
          options: Array<{ index: number; value: string; text: string; disabled: boolean; groupDisabled: boolean }>;
        };

      const focused = runInspect(true);
      expect(focused.isFocused).toBe(true);
      expect(focused.options).toEqual([
        { index: 0, value: "v1", text: "Normalized Label", disabled: false, groupDisabled: false },
        { index: 1, value: "v2", text: "Fallback Content", disabled: false, groupDisabled: false },
      ]);

      expect(runInspect(false).isFocused).toBe(false);
      expect(runInspect(true, false).isFocused).toBe(false);
    });

    it("M4-R23: inspectFormControl walks open Shadow DOM focus, checks :disabled, and normalizes explicitAriaLabel", async () => {
      let capturedFn = "";
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r23" } };
        if (method === "Runtime.callFunctionOn") {
          capturedFn = String(params?.functionDeclaration ?? "");
          return {
            result: {
              value: {
                tagName: "input",
                inputType: "text",
                disabled: false,
                readOnly: false,
                contentEditable: false,
                multiple: false,
                value: "",
                isFocused: false,
                explicitAriaLabel: "Email address",
              },
            },
          };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 23,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };
      const inspected = await target.inspectFormControl(1, rec, makeCtx(fake.port));
      expect(inspected.explicitAriaLabel).toBe("Email address");

      const runInspectFn = (el: Record<string, unknown>, doc: Record<string, unknown>) =>
        runInNewContext(`(${capturedFn}).call(el)`, { el, document: doc }) as {
          disabled: boolean;
          isFocused: boolean;
          explicitAriaLabel?: string;
        };

      // Light DOM focused / unfocused.
      {
        const doc: Record<string, unknown> = { getElementById: () => null };
        const el: Record<string, unknown> = {
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "hi",
          ownerDocument: doc,
          getRootNode: () => doc,
          getAttribute: () => null,
        };
        doc.activeElement = el;
        expect(runInspectFn(el, doc).isFocused).toBe(true);
        doc.activeElement = {};
        expect(runInspectFn(el, doc).isFocused).toBe(false);
      }

      // Single open Shadow DOM: focused only when doc.activeElement === host AND shadowRoot.activeElement === inner.
      {
        const doc: Record<string, unknown> = { getElementById: () => null };
        const host: Record<string, unknown> = {
          tagName: "X-HOST",
          ownerDocument: doc,
          getRootNode: () => doc,
        };
        const shadowRoot: Record<string, unknown> = { nodeType: 11, host };
        const inner: Record<string, unknown> = {
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "hi",
          ownerDocument: doc,
          getRootNode: () => shadowRoot,
          getAttribute: () => null,
        };
        doc.activeElement = host;
        shadowRoot.activeElement = inner;
        expect(runInspectFn(inner, doc).isFocused).toBe(true);

        doc.activeElement = {};
        expect(runInspectFn(inner, doc).isFocused).toBe(false);

        doc.activeElement = host;
        shadowRoot.activeElement = {};
        expect(runInspectFn(inner, doc).isFocused).toBe(false);
      }

      // Nested 2-level open Shadow DOM focused / unfocused.
      {
        const doc: Record<string, unknown> = { getElementById: () => null };
        const outerHost: Record<string, unknown> = {
          tagName: "OUTER-HOST",
          ownerDocument: doc,
          getRootNode: () => doc,
        };
        const outerShadow: Record<string, unknown> = { nodeType: 11, host: outerHost };
        const innerHost: Record<string, unknown> = {
          tagName: "INNER-HOST",
          ownerDocument: doc,
          getRootNode: () => outerShadow,
        };
        const innerShadow: Record<string, unknown> = { nodeType: 11, host: innerHost };
        const leaf: Record<string, unknown> = {
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "hi",
          ownerDocument: doc,
          getRootNode: () => innerShadow,
          getAttribute: () => null,
        };
        doc.activeElement = outerHost;
        outerShadow.activeElement = innerHost;
        innerShadow.activeElement = leaf;
        expect(runInspectFn(leaf, doc).isFocused).toBe(true);

        outerShadow.activeElement = {};
        expect(runInspectFn(leaf, doc).isFocused).toBe(false);
      }

      // Inherited <fieldset disabled>: matches(':disabled') === true with el.disabled === false.
      {
        const doc: Record<string, unknown> = { getElementById: () => null, activeElement: null };
        const el: Record<string, unknown> = {
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "",
          ownerDocument: doc,
          getRootNode: () => doc,
          matches: (sel: string) => sel === ":disabled",
          getAttribute: () => null,
        };
        expect(runInspectFn(el, doc).disabled).toBe(true);
      }

      // explicitAriaLabel normalization and omission when empty/whitespace/absent.
      {
        const doc: Record<string, unknown> = { getElementById: () => null, activeElement: null };
        const makeAriaEl = (label: string | null) => ({
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "",
          ownerDocument: doc,
          getRootNode: () => doc,
          getAttribute: (name: string) => (name === "aria-label" ? label : null),
        });
        expect(runInspectFn(makeAriaEl("  Save\n\tchanges  "), doc).explicitAriaLabel).toBe(
          "Save changes",
        );
        const emptyOut = runInspectFn(makeAriaEl("   \t  "), doc);
        expect("explicitAriaLabel" in emptyOut).toBe(false);
        const absentOut = runInspectFn(makeAriaEl(null), doc);
        expect("explicitAriaLabel" in absentOut).toBe(false);
      }
    });

    it("M4-R23: inspectFormControl deferRelease and verifyFullSelectionOwned register cleanup instead of releasing inline", async () => {
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 24,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };

      // (a) inspectFormControl with { deferRelease: true }.
      {
        const releasedInline: string[] = [];
        const releasedDeferred: string[] = [];
        let phase: "inline" | "deferred" = "inline";
        const cleanups = new Map<
          string,
          (c: {
            tabId: number;
            physicalAttachId: string;
            getCurrentAttachmentGeneration(): string | undefined;
            cdp: CdpPort;
          }) => Promise<void>
        >();
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-defer-form" } };
          if (method === "Runtime.callFunctionOn") {
            return {
              result: {
                value: {
                  tagName: "input",
                  inputType: "text",
                  disabled: false,
                  readOnly: false,
                  contentEditable: false,
                  multiple: false,
                  value: "abc",
                  isFocused: true,
                },
              },
            };
          }
          if (method === "Runtime.releaseObject" && typeof params?.objectId === "string") {
            (phase === "inline" ? releasedInline : releasedDeferred).push(params.objectId);
            return {};
          }
          return {};
        });
        const ctx: OperationContext = {
          ...makeCtx(fake.port),
          registerCleanup: (key, fn) => {
            cleanups.set(key, fn);
          },
          unregisterCleanup: (key) => {
            cleanups.delete(key);
          },
        };
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const info = await target.inspectFormControl(1, rec, ctx, { deferRelease: true });
        expect(info.value).toBe("abc");
        expect(releasedInline).toEqual([]);
        expect(cleanups.size).toBe(1);

        phase = "deferred";
        for (const fn of cleanups.values()) {
          await fn({
            tabId: 1,
            physicalAttachId: "phys-1",
            getCurrentAttachmentGeneration: () => "1",
            cdp: fake.port,
          });
        }
        expect(releasedDeferred).toEqual(["obj-defer-form"]);
      }

      // (b) verifyFullSelectionOwned always defers Runtime.releaseObject.
      {
        const releasedInline: string[] = [];
        const releasedDeferred: string[] = [];
        let phase: "inline" | "deferred" = "inline";
        const cleanups = new Map<
          string,
          (c: {
            tabId: number;
            physicalAttachId: string;
            getCurrentAttachmentGeneration(): string | undefined;
            cdp: CdpPort;
          }) => Promise<void>
        >();
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-defer-sel" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject" && typeof params?.objectId === "string") {
            (phase === "inline" ? releasedInline : releasedDeferred).push(params.objectId);
            return {};
          }
          return {};
        });
        const ctx: OperationContext = {
          ...makeCtx(fake.port),
          registerCleanup: (key, fn) => {
            cleanups.set(key, fn);
          },
          unregisterCleanup: (key) => {
            cleanups.delete(key);
          },
        };
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        expect(await target.verifyFullSelectionOwned(1, rec, ctx)).toBe(true);
        expect(releasedInline).toEqual([]);
        expect(cleanups.size).toBe(1);

        phase = "deferred";
        for (const fn of cleanups.values()) {
          await fn({
            tabId: 1,
            physicalAttachId: "phys-1",
            getCurrentAttachmentGeneration: () => "1",
            cdp: fake.port,
          });
        }
        expect(releasedDeferred).toEqual(["obj-defer-sel"]);
      }
    });

    it("M4-R24: inspectFormControl and verifyFullSelectionOwned enforce 64-boundary Shadow DOM limit and ownerDocument fallback", async () => {
      let inspectFn = "";
      let verifyFn = "";
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r24-depth" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params?.functionDeclaration ?? "");
          if (decl.includes("explicitAriaLabel")) {
            inspectFn = decl;
            return {
              result: {
                value: {
                  tagName: "input",
                  inputType: "text",
                  disabled: false,
                  readOnly: false,
                  contentEditable: false,
                  multiple: false,
                  value: "abc",
                  isFocused: true,
                },
              },
            };
          }
          verifyFn = decl;
          return { result: { value: true } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 240,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };
      await target.inspectFormControl(1, rec, makeCtx(fake.port));
      await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port));
      expect(inspectFn).toContain("i <= 64");
      expect(verifyFn).toContain("i <= 64");

      const makeChain = (depth: number, includeOwnerDoc: boolean) => {
        const doc: Record<string, unknown> = { getElementById: () => null };
        let parentRoot: Record<string, unknown> = doc;
        for (let i = 0; i < depth; i++) {
          const rootForHost = parentRoot;
          const host: Record<string, unknown> = {
            tagName: `HOST-${i}`,
            getRootNode: () => rootForHost,
          };
          if (includeOwnerDoc) host.ownerDocument = doc;
          rootForHost.activeElement = host;
          const shadow: Record<string, unknown> = { nodeType: 11, host };
          parentRoot = shadow;
        }
        const leafRoot = parentRoot;
        const leaf: Record<string, unknown> = {
          tagName: "INPUT",
          type: "text",
          disabled: false,
          readOnly: false,
          value: "abc",
          selectionStart: 0,
          selectionEnd: 3,
          getRootNode: () => leafRoot,
          getAttribute: () => null,
        };
        if (includeOwnerDoc) leaf.ownerDocument = doc;
        leafRoot.activeElement = leaf;
        return { el: leaf, doc };
      };

      const runInspect = (el: Record<string, unknown>, doc: Record<string, unknown>) =>
        runInNewContext(`(${inspectFn}).call(el)`, { el, document: doc }) as {
          isFocused: boolean;
        };
      const runVerify = (el: Record<string, unknown>, doc: Record<string, unknown>) =>
        runInNewContext(`(${verifyFn}).call(el, null)`, { el, document: doc });

      for (const depth of [63, 64, 65]) {
        const expected = depth <= 64;
        const withOwner = makeChain(depth, true);
        expect(runInspect(withOwner.el, withOwner.doc).isFocused, `inspect depth ${depth}`).toBe(expected);
        expect(runVerify(withOwner.el, withOwner.doc), `verify depth ${depth}`).toBe(expected);
      }

      // Absent ownerDocument falls back cleanly to global document.
      const noOwner = makeChain(1, false);
      expect(runInspect(noOwner.el, noOwner.doc).isFocused).toBe(true);
      expect(runVerify(noOwner.el, noOwner.doc)).toBe(true);
    });

    it("M4-R24: verifyFullSelectionOwned validates expectedExplicitAriaLabel inside the same control check", async () => {
      let currentAria: string | null = "Email";
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r24-aria" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params?.functionDeclaration ?? "");
          const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
          const expectedLabel = args[0]?.value ?? null;
          const doc: Record<string, unknown> = {};
          const el: Record<string, unknown> = {
            tagName: "INPUT",
            type: "text",
            value: "old",
            selectionStart: 0,
            selectionEnd: 3,
            ownerDocument: doc,
            getRootNode: () => doc,
            getAttribute: (name: string) => (name === "aria-label" ? currentAria : null),
          };
          doc.activeElement = el;
          const val = runInNewContext(`(${decl}).call(el, expectedLabel)`, {
            el,
            document: doc,
            expectedLabel,
          });
          return { result: { value: val } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 241,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };

      // Matching initial label returns true.
      currentAria = "  Email  ";
      expect(
        await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          expectedExplicitAriaLabel: { initial: "Email", approvedLabel: "Email" },
        }),
      ).toBe(true);

      // Matching newly added approved label returns true.
      currentAria = "Email address";
      expect(
        await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          expectedExplicitAriaLabel: { approvedLabel: "Email address" },
        }),
      ).toBe(true);

      // Changed initial label throws STALE_ELEMENT_REF (unknown, non-retryable).
      currentAria = "Account number";
      await expect(
        target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          expectedExplicitAriaLabel: { initial: "Email", approvedLabel: "Email" },
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      // Newly added mismatched label throws STALE_ELEMENT_REF.
      currentAria = "Card number";
      await expect(
        target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          expectedExplicitAriaLabel: { approvedLabel: "Email" },
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      // Newly added >128-char label throws STALE_ELEMENT_REF even when matching approvedLabel.
      const over128 = "a".repeat(129);
      currentAria = over128;
      await expect(
        target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          expectedExplicitAriaLabel: { approvedLabel: over128 },
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });
    });

    it("M4-R25: verifyFullSelectionOwned denies sensitivity escalation inside the same control check when allowedSensitive is false", async () => {
      let currentTag = "INPUT";
      let currentType = "text";
      let currentAutocomplete: string | null = null;
      const recordedDenyFlags: unknown[] = [];

      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r25-sens" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params?.functionDeclaration ?? "");
          const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
          const expectedLabel = args[0]?.value ?? null;
          const denySensitive = args[1]?.value;
          recordedDenyFlags.push(denySensitive);
          const doc: Record<string, unknown> = {};
          const el: Record<string, unknown> = {
            tagName: currentTag,
            type: currentType,
            value: "old",
            selectionStart: 0,
            selectionEnd: 3,
            ownerDocument: doc,
            getRootNode: () => doc,
            getAttribute: (name: string) =>
              name === "autocomplete" ? currentAutocomplete : null,
          };
          doc.activeElement = el;
          const val = runInNewContext(
            `(${decl}).call(el, expectedLabel, denySensitive)`,
            {
              el,
              document: doc,
              expectedLabel,
              denySensitive,
            },
          );
          return { result: { value: val } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 250,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };

      const cases: Array<{ tag: string; type: string; ac: string | null; label: string }> = [
        { tag: "INPUT", type: "text", ac: "one-time-code", label: "input one-time-code" },
        { tag: "INPUT", type: "text", ac: "cc-number", label: "input cc-number" },
        { tag: "INPUT", type: "password", ac: null, label: "input password" },
        { tag: "TEXTAREA", type: "textarea", ac: "section-login one-time-code", label: "textarea one-time-code" },
      ];

      for (const c of cases) {
        currentTag = c.tag;
        currentType = c.type;
        currentAutocomplete = c.ac;

        await expect(
          target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
            allowedSensitive: false,
          }),
          `${c.label} (allowedSensitive: false)`,
        ).rejects.toMatchObject({
          protocolError: {
            code: "ACTION_DENIED_BY_POLICY",
            outcome: "unknown",
            retryable: false,
          },
        });
        expect(recordedDenyFlags.at(-1)).toBe(true);

        expect(
          await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
            allowedSensitive: true,
          }),
          `${c.label} (allowedSensitive: true)`,
        ).toBe(true);
        expect(recordedDenyFlags.at(-1)).toBe(false);
      }

      // Non-sensitive input still passes with allowedSensitive: false.
      currentTag = "INPUT";
      currentType = "text";
      currentAutocomplete = "email";
      expect(
        await target.verifyFullSelectionOwned(1, rec, makeCtx(fake.port), {
          allowedSensitive: false,
        }),
      ).toBe(true);
    });

    it("M4-R27: inspectFormControl skips readEditableDom when skipEditableValue is true on a 300-level contentEditable node", async () => {
      const recordedSkipFlags: unknown[] = [];
      const makeDeepEditable = (depth: number) => {
        const doc: Record<string, unknown> = {};
        const root: Record<string, unknown> = {
          tagName: "DIV",
          nodeType: 1,
          ownerDocument: doc,
          getRootNode: () => doc,
          getAttribute: (name: string) => {
            if (name === "contenteditable") return "true";
            if (name === "aria-label") return "Deep editor";
            if (name === "autocomplete") return "off";
            return null;
          },
          isContentEditable: true,
          readOnly: false,
          disabled: false,
          childNodes: [] as Array<Record<string, unknown>>,
        };
        let cur = root;
        for (let i = 0; i < depth; i += 1) {
          const child: Record<string, unknown> = {
            tagName: "DIV",
            nodeType: 1,
            childNodes: [] as Array<Record<string, unknown>>,
          };
          (cur.childNodes as Array<Record<string, unknown>>).push(child);
          cur = child;
        }
        (cur.childNodes as Array<Record<string, unknown>>).push({ nodeType: 3, nodeValue: "leaf" });
        doc.activeElement = root;
        return { root, doc };
      };

      const { root, doc } = makeDeepEditable(300);
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-r27-deep" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params?.functionDeclaration ?? "");
          const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
          const opts = args[0]?.value as
            | { skipEditableValue?: boolean; skipValue?: boolean; skipLabelRedirect?: boolean }
            | undefined;
          recordedSkipFlags.push(opts?.skipEditableValue);
          const val = runInNewContext(`(${decl}).call(el, opts)`, {
            el: root,
            document: doc,
            opts,
          });
          return { result: { value: val } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 270,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };

      // skipEditableValue: true succeeds without traversing deep DOM.
      const info = await target.inspectFormControl(1, rec, makeCtx(fake.port), {
        skipEditableValue: true,
      });
      expect(recordedSkipFlags.at(-1)).toBe(true);
      expect(info).toMatchObject({
        tagName: "div",
        contentEditable: true,
        value: "",
        isFocused: true,
        explicitAriaLabel: "Deep editor",
        sensitive: false,
      });

      // skipEditableValue: false still enforces traversal limits.
      await expect(
        target.inspectFormControl(1, rec, makeCtx(fake.port), { skipEditableValue: false }),
      ).rejects.toMatchObject({
        protocolError: {
          code: "CDP_COMMAND_FAILED",
          message: "Editable DOM exceeded inspection traversal limits.",
        },
      });
      expect(recordedSkipFlags.at(-1)).toBe(false);

      // Omitted options still enforces traversal limits.
      await expect(target.inspectFormControl(1, rec, makeCtx(fake.port))).rejects.toMatchObject({
        protocolError: {
          code: "CDP_COMMAND_FAILED",
          message: "Editable DOM exceeded inspection traversal limits.",
        },
      });
      expect(recordedSkipFlags.at(-1)).toBe(false);
    });

    it("M5: inspectFormControl honors skipLabelRedirect and skipValue metadata-only mode", async () => {
      const doc: Record<string, unknown> = {};
      const checkbox: Record<string, unknown> = {
        tagName: "INPUT",
        type: "checkbox",
        checked: false,
        ownerDocument: doc,
        getRootNode: () => doc,
        getAttribute: (name: string) => (name === "aria-label" ? "Toggle wrap" : null),
        isContentEditable: false,
        readOnly: false,
        disabled: false,
      };
      const label: Record<string, unknown> = {
        tagName: "LABEL",
        control: checkbox,
        ownerDocument: doc,
        getRootNode: () => doc,
        parentNode: null,
      };
      const deepCe: Record<string, unknown> = {
        tagName: "DIV",
        nodeType: 1,
        parentNode: label,
        ownerDocument: doc,
        getRootNode: () => doc,
        getAttribute: (name: string) => {
          if (name === "contenteditable") return "true";
          if (name === "aria-label") return "Inline note";
          if (name === "autocomplete") return "off";
          return null;
        },
        isContentEditable: true,
        readOnly: false,
        disabled: false,
        childNodes: [] as Array<Record<string, unknown>>,
      };
      let cur = deepCe;
      for (let i = 0; i < 300; i += 1) {
        const child: Record<string, unknown> = {
          tagName: "DIV",
          nodeType: 1,
          childNodes: [] as Array<Record<string, unknown>>,
        };
        (cur.childNodes as Array<Record<string, unknown>>).push(child);
        cur = child;
      }
      (cur.childNodes as Array<Record<string, unknown>>).push({ nodeType: 3, nodeValue: "leaf" });
      doc.activeElement = deepCe;

      let optionsAccessed = false;
      const selectEl: Record<string, unknown> = {
        tagName: "SELECT",
        value: "secret-val",
        selectedIndex: 1,
        multiple: false,
        ownerDocument: doc,
        getRootNode: () => doc,
        getAttribute: (name: string) => (name === "aria-label" ? "Role picker" : null),
        isContentEditable: false,
        readOnly: false,
        disabled: false,
      };
      Object.defineProperty(selectEl, "options", {
        get() {
          optionsAccessed = true;
          return [{ value: "a", text: "Alpha", disabled: false }];
        },
      });

      let currentEl: Record<string, unknown> = deepCe;
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-m5-meta" } };
        if (method === "Runtime.callFunctionOn") {
          const decl = String(params?.functionDeclaration ?? "");
          const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
          const val = runInNewContext(`(${decl}).call(el, opts)`, {
            el: currentEl,
            document: doc,
            opts: args[0]?.value,
          });
          return { result: { value: val } };
        }
        return {};
      });
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 500,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      };

      // 1. skipLabelRedirect: true keeps inspection on contentEditable inside checkbox <label>.
      const ceRedirectSkipped = await target.inspectFormControl(1, rec, makeCtx(fake.port), {
        skipValue: true,
        skipLabelRedirect: true,
      });
      expect(ceRedirectSkipped).toMatchObject({
        tagName: "div",
        contentEditable: true,
        value: "",
        isFocused: true,
        explicitAriaLabel: "Inline note",
        sensitive: false,
      });

      // 2. skipEditableValue: true on contentEditable also avoids checkbox <label> redirect.
      const ceEditableSkipped = await target.inspectFormControl(1, rec, makeCtx(fake.port), {
        skipEditableValue: true,
      });
      expect(ceEditableSkipped).toMatchObject({
        tagName: "div",
        contentEditable: true,
        value: "",
        isFocused: true,
        explicitAriaLabel: "Inline note",
        sensitive: false,
      });

      // 3. skipValue: true omits value and skips el.options traversal on <select>.
      doc.activeElement = selectEl;
      currentEl = selectEl;
      const selectMeta = await target.inspectFormControl(1, rec, makeCtx(fake.port), {
        skipValue: true,
        skipLabelRedirect: true,
      });
      expect(optionsAccessed).toBe(false);
      expect(selectMeta).toMatchObject({
        tagName: "select",
        inputType: "",
        disabled: false,
        readOnly: false,
        contentEditable: false,
        multiple: false,
        value: "",
        isFocused: true,
        explicitAriaLabel: "Role picker",
        sensitive: false,
      });
      expect(selectMeta.options).toBeUndefined();
    });
  });

  describe("M2B CDP & lazy approval label optimizations", () => {
    it("ref-path resolvePointerTarget calls getStrictViewport once (not twice) while coords calls it once", async () => {
      const refFake = makeFakeCdp((_t, method) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 110, 10, 110, 50, 10, 50] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 100, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        if (method === "Runtime.callFunctionOn") {
          return { result: { type: "object", subtype: "null", value: null } };
        }
        return {};
      });
      const refResolver = makeFakeResolver({ root: ROOT_FRAME });
      const refTarget = createActionTarget(refResolver);
      await refTarget.resolvePointerTarget(
        1,
        "1",
        { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1", expectedDocumentGeneration: "1" },
        {},
        makeCtx(refFake.port),
      );
      expect(refResolver.getStrictViewport).toHaveBeenCalledTimes(1);
      expect(refFake.calls.filter((c) => c.method === "DOM.getBoxModel").length).toBeGreaterThanOrEqual(2);

      const coordResolver = makeFakeResolver({ root: ROOT_FRAME });
      const coordTarget = createActionTarget(coordResolver);
      await coordTarget.resolvePointerTarget(
        1,
        "1",
        { type: "coords", x: 50, y: 30, expectedDocumentGeneration: "1" },
        {},
        makeCtx(refFake.port),
      );
      expect(coordResolver.getStrictViewport).toHaveBeenCalledTimes(1);
    });

    it("getFocusedRef returns null with 0 CDP calls when hasPublishedRefsForDoc returns false", async () => {
      const fake = makeFakeCdp(() => {
        throw new Error("Must not dispatch any CDP command when no refs are published");
      });
      const hasPublishedRefsForDoc = vi.fn(() => false);
      const resolver = makeFakeResolver({ root: ROOT_FRAME }, undefined, { hasPublishedRefsForDoc });
      const target = createActionTarget(resolver);
      const ref = await target.getFocusedRef(1, "1", fake.port, new AbortController().signal);
      expect(ref).toBeNull();
      expect(hasPublishedRefsForDoc).toHaveBeenCalledWith(1, "1");
      expect(resolver.ensureTabPrepared).not.toHaveBeenCalled();
      expect(resolver.refreshFrameTreeForAction).not.toHaveBeenCalled();
      expect(fake.calls).toHaveLength(0);
    });

    it("readRecipientApprovalLabel takes describeNode text-only shortcut when zero element children and falls back when element child exists", async () => {
      const { readRecipientApprovalLabel } = await import("../action-dispatch.js");
      const btn: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 200,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "button",
      };

      // Text-only node with complete childNodeCount: 1 CDP call total (no isolated world).
      const textOnly = makeFakeCdp((_t, method) => {
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "BUTTON",
              attributes: [],
              childNodeCount: 1,
              children: [{ nodeType: 3, nodeValue: "  Confirm order  " }],
            },
          };
        }
        throw new Error(`Unexpected isolated-world CDP call: ${method}`);
      });
      expect(await readRecipientApprovalLabel(makeCtx(textOnly.port), btn)).toBe("Confirm order");
      expect(textOnly.calls.map((c) => c.method)).toEqual(["DOM.describeNode"]);

      // Element child present: falls back to isolated-world innerText inspection.
      const withChild = makeFakeCdp((_t, method) => {
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "BUTTON",
              attributes: [],
              childNodeCount: 2,
              children: [
                { nodeType: 3, nodeValue: "Delete " },
                { nodeType: 1, nodeName: "B" },
              ],
            },
          };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-btn" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: "Delete item" } };
        if (method === "Runtime.releaseObject") return {};
        return {};
      });
      expect(await readRecipientApprovalLabel(makeCtx(withChild.port), btn)).toBe("Delete item");
      expect(withChild.calls.map((c) => c.method)).toEqual([
        "DOM.describeNode",
        "Page.createIsolatedWorld",
        "DOM.resolveNode",
        "Runtime.callFunctionOn",
        "Runtime.releaseObject",
      ]);

      // Truncated child array (childNodeCount > children.length): falls back safely to isolated world.
      const truncated = makeFakeCdp((_t, method) => {
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "BUTTON",
              attributes: [],
              childNodeCount: 3,
              children: [{ nodeType: 3, nodeValue: "Open " }],
            },
          };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 10 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-trunc" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: "Open settings menu" } };
        if (method === "Runtime.releaseObject") return {};
        return {};
      });
      expect(await readRecipientApprovalLabel(makeCtx(truncated.port), btn)).toBe("Open settings menu");
      expect(truncated.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(true);
    });

    it("executeClick skips lazy label CDP on allow, passes real label via buildHumanDetails on pending, enforces assertApprovalLabelUnchanged on consume, and drops redundant revalidation #1", async () => {
      const { executeClick } = await import("../action-pointer.js");
      const { HeldInputTracker } = await import("../action-dispatch.js");
      const { createM4Gate } = await import("../m4-gate.js");
      const { ApprovalStore } = await import("../approval-store.js");
      const { PolicyEngine } = await import("../policy-engine.js");
      const { SettingsStore } = await import("../settings-store.js");

      const makeMemStorage = () => {
        const data = new Map<string, unknown>();
        return {
          async get(keys?: string | string[] | Record<string, unknown> | null) {
            const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (data.has(k)) out[k] = structuredClone(data.get(k));
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            for (const [k, v] of Object.entries(items)) {
              data.set(k, structuredClone(v));
            }
          },
        };
      };

      const refTarget = {
        type: "ref" as const,
        ref: "@e1",
        expectedAttachmentGeneration: "1",
        expectedDocumentGeneration: "1",
      };
      const recipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: null,
        origin: "https://a.example",
        backendNodeId: 100,
        pinnedBackendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "button",
        point: { x: 50, y: 30 },
      };
      const lease = {
        session: "s1",
        ownerConnectionId: "c1",
        clientSessionId: "cs1",
        tabId: 1,
        leaseGeneration: "1",
        attachmentGeneration: "1",
        documentGeneration: "1",
        resumeCredential: "a".repeat(64),
      };

      const makeHarness = async (autonomyMode: "autonomous" | "strict", labelText: string) => {
        const currentLabel = labelText;
        const describeCalls: string[] = [];
        const mouseEvents: string[] = [];
        const fakeCdp = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.describeNode") {
            describeCalls.push(currentLabel);
            return {
              node: {
                nodeName: "BUTTON",
                attributes: [],
                childNodeCount: 1,
                children: [{ nodeType: 3, nodeValue: currentLabel }],
              },
            };
          }
          if (method === "Input.dispatchMouseEvent") {
            mouseEvents.push(String(params?.type));
          }
          return {};
        });
        const revalidatePointerTarget = vi.fn(async () => recipient);
        const resolvePointerTarget = vi.fn(async () => recipient);
        const scheduler = {
          ensureFocusEmulation: vi.fn(async () => undefined),
          registerResource: vi.fn(),
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached" as const,
              execution: "running" as const,
              humanAuthority: "active" as const,
              activeDialogGeneration: null,
            },
          }),
        };
        const dialogCoordinator = {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => undefined,
          registerActionWaiter: () => ({
            wait: Promise.resolve(null),
            cancel: () => undefined,
          }),
          clearActionWaiter: () => undefined,
        } as unknown as DialogCoordinatorPort;
        const settingsStore = new SettingsStore({ storage: makeMemStorage() });
        await settingsStore.ensureInit();
        await settingsStore.update({ autonomyMode });
        const policyEngine = new PolicyEngine({
          settingsStore,
          ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
        });
        const approvalStore = new ApprovalStore({
          storage: makeMemStorage(),
          now: () => 1_700_000_000_000,
        });
        await approvalStore.ensureInit();
        const deps = {
          policy: {
            getDocumentGeneration: () => "1",
            checkUrlAllowed: () => ({ ok: true, origin: "https://a.example" }),
          },
          targetResolver: {
            isFrameAndAncestorsAllowedById: () => true,
            getFrameEntry: () => ROOT_FRAME,
            getChildDocRevision: () => 0,
            captureAncestorFrameDeps: () => [],
          },
          actionTarget: {
            resolvePointerTarget,
            revalidatePointerTarget,
            getFocusedRef: vi.fn(async () => null),
          },
          attachmentCoordinator: {
            getAttachmentGeneration: () => "1",
          },
          dialogCoordinator,
          scheduler,
        };
        return {
          fakeCdp,
          describeCalls,
          mouseEvents,
          revalidatePointerTarget,
          policyEngine,
          approvalStore,
          deps,
          makeHelpers: (continuation?: { approvalId: string; operationId: string }) => ({
            heldInputs: new HeldInputTracker(scheduler as never, dialogCoordinator),
            requester: { clientSessionId: "cs1", connectionId: "c1", session: "s1" },
            cachedMeta: { url: "https://a.example/page", title: "Demo" },
            attachmentGeneration: "1",
            authorityRevision: 0,
            m4Gate: createM4Gate({
              profileId: "prof-1",
              browserSessionId: "bs-1",
              requester: { clientSessionId: "cs1", connectionId: "c1", session: "s1" },
              approvalContinuation: continuation ?? null,
              policyEngine,
              approvalStore,
            }),
          }),
        };
      };

      // 1. Allow path: 0 label describeNode calls, and only 2 revalidations (before + after mouseMoved).
      {
        const h = await makeHarness("autonomous", "Delete account");
        const res = await executeClick(
          makeCtx(h.fakeCdp.port),
          h.deps as never,
          { tabId: 1, target: refTarget },
          lease,
          h.makeHelpers() as never,
        );
        expect(res.value.hitPoint).toEqual({ x: 50, y: 30 });
        expect(h.describeCalls).toHaveLength(0);
        expect(h.revalidatePointerTarget).toHaveBeenCalledTimes(2);
        expect(h.mouseEvents).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
      }

      // 2. Grant creation + consume path: real label shown in UI details, drift caught on consume.
      {
        const h = await makeHarness("strict", "Transfer funds");
        let pendingId = "";
        let pendingOpId = "";
        await expect(
          executeClick(
            makeCtx(h.fakeCdp.port),
            h.deps as never,
            { tabId: 1, target: refTarget },
            lease,
            h.makeHelpers() as never,
          ),
        ).rejects.toSatisfy((err: unknown) => {
          if (!(err instanceof PolicyError) || err.protocolError.code !== "APPROVAL_PENDING") return false;
          const details = err.protocolError.details as { approvalId: string; operationId: string };
          pendingId = details.approvalId;
          pendingOpId = details.operationId;
          return true;
        });
        expect(h.describeCalls).toEqual(["Transfer funds"]);
        const uiDetails = h.approvalStore.getHumanDetails(pendingId);
        expect(uiDetails?.actionDescription).toBe("Click (left) on Transfer funds");

        await h.approvalStore.approve(pendingId);
        // Drift label between grant creation and pre-dispatch re-check -> STALE_ELEMENT_REF.
        let calls = 0;
        h.fakeCdp.port.sendCommand = vi.fn(async (_t, method, params) => {
          if (method === "DOM.describeNode") {
            calls += 1;
            const value = calls === 1 ? "Transfer funds" : "Close account";
            h.describeCalls.push(value);
            return {
              node: {
                nodeName: "BUTTON",
                attributes: [],
                childNodeCount: 1,
                children: [{ nodeType: 3, nodeValue: value }],
              },
            } as never;
          }
          if (method === "Input.dispatchMouseEvent") {
            h.mouseEvents.push(String(params?.type));
          }
          return {} as never;
        });
        await expect(
          executeClick(
            makeCtx(h.fakeCdp.port),
            h.deps as never,
            { tabId: 1, target: refTarget },
            lease,
            h.makeHelpers({ approvalId: pendingId, operationId: pendingOpId }) as never,
          ),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect(h.mouseEvents).toEqual([]);
      }
    });

    it("M2-FIX: readRecipientApprovalLabel rejects shadowRoots, mismatched childNodeCount, and multi-fragment text", async () => {
      const { readRecipientApprovalLabel } = await import("../action-dispatch-labels.js");
      const recipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://a.example",
        backendNodeId: 222,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "button",
      };

      const runCase = async (descNode: Record<string, unknown>, isolatedText: string) => {
        let isolatedCalled = false;
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.describeNode") return { node: descNode };
          if (method === "Page.createIsolatedWorld") {
            isolatedCalled = true;
            return { executionContextId: 77 };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-222" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: isolatedText } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const label = await readRecipientApprovalLabel(makeCtx(fake.port), recipient);
        return { label, isolatedCalled };
      };

      // Reject shadowRoots even with single text child and matching count.
      expect(
        await runCase(
          {
            nodeName: "CUSTOM-BTN",
            attributes: [],
            shadowRoots: [{ nodeId: 9, shadowRootType: "open" }],
            childNodeCount: 1,
            children: [{ nodeType: 3, nodeValue: "Light" }],
          },
          "Shadow Label",
        ),
      ).toEqual({ label: "Shadow Label", isolatedCalled: true });

      // Reject undersized childNodeCount (0 !== 1) and oversized childNodeCount (2 !== 1).
      expect(
        await runCase(
          {
            nodeName: "BUTTON",
            attributes: [],
            childNodeCount: 0,
            children: [{ nodeType: 3, nodeValue: "Short" }],
          },
          "Full Label",
        ),
      ).toEqual({ label: "Full Label", isolatedCalled: true });
      expect(
        await runCase(
          {
            nodeName: "BUTTON",
            attributes: [],
            childNodeCount: 2,
            children: [{ nodeType: 3, nodeValue: "Short" }],
          },
          "Full Label",
        ),
      ).toEqual({ label: "Full Label", isolatedCalled: true });

      // Reject missing childNodeCount.
      expect(
        await runCase(
          {
            nodeName: "BUTTON",
            attributes: [],
            children: [{ nodeType: 3, nodeValue: "Short" }],
          },
          "Full Label",
        ),
      ).toEqual({ label: "Full Label", isolatedCalled: true });

      // Reject multi-fragment comment-split text ($1<!-- -->000).
      expect(
        await runCase(
          {
            nodeName: "BUTTON",
            attributes: [],
            childNodeCount: 3,
            children: [
              { nodeType: 3, nodeValue: "$1" },
              { nodeType: 8, nodeValue: " " },
              { nodeType: 3, nodeValue: "000" },
            ],
          },
          "$1000",
        ),
      ).toEqual({ label: "$1000", isolatedCalled: true });

      // Shortcut accepted on single text child with exact childNodeCount === 1 and no shadowRoots.
      expect(
        await runCase(
          {
            nodeName: "BUTTON",
            attributes: [],
            childNodeCount: 1,
            children: [{ nodeType: 3, nodeValue: "Confirm" }],
          },
          "Should not run",
        ),
      ).toEqual({ label: "Confirm", isolatedCalled: false });
    });
  });

  describe("v0.1.7 transient visibility retry & connectedness probe", () => {
    const REF_TARGET = {
      type: "ref" as const,
      ref: "@e1" as const,
      expectedAttachmentGeneration: "1",
      expectedDocumentGeneration: "1",
    };

    const makeBox = (x: number, y: number, w = 40, h = 20) => ({
      model: { border: [x, y, x + w, y, x + w, y + h, x, y + h] },
    });

    const makeTrackedCtx = (
      cdp: CdpPort,
      options: {
        signal?: AbortSignal;
        now?: () => number;
        sleep?: (label: string, ms?: number) => Promise<void>;
        assertDocumentGeneration?: (docGen: string) => void;
        registerCleanup?: (key: string, fn: (c: unknown) => Promise<void>) => void;
      } = {},
    ) => {
      const sleeps: string[] = [];
      const cleanups = new Map<string, (c: unknown) => Promise<void>>();
      const ctx: OperationContext = {
        ...makeCtx(cdp, options.signal),
        deadlineAtMs: (options.now?.() ?? Date.now()) + 10_000,
        ...(options.assertDocumentGeneration
          ? { assertDocumentGeneration: options.assertDocumentGeneration }
          : {}),
        trackRawOperation: async (label, factory) => {
          sleeps.push(label);
          if (options.sleep) {
            await options.sleep(label);
            if (options.signal?.aborted) {
              throw Object.assign(new Error("Operation aborted."), { name: "AbortError" });
            }
            return undefined as never;
          }
          return factory();
        },
        registerCleanup: (key, fn) => {
          cleanups.set(key, fn as (c: unknown) => Promise<void>);
          options.registerCleanup?.(key, fn as (c: unknown) => Promise<void>);
        },
      };
      return { ctx, sleeps, cleanups };
    };

    it("recovers from delayed visibility beyond 150ms, settles cleanly, and runs hit-test after recovery", async () => {
      let now = 1000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        let boxCalls = 0;
        let hitTestCalls = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            // Hidden until ~180ms elapsed (beyond 150ms geometry settle budget).
            if (now < 1180) {
              throw new Error("Could not compute box model.");
            }
            return makeBox(100, 100);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-vis-1" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") {
            hitTestCalls += 1;
            return { backendNodeId: 100, frameId: "root" };
          }
          if (method === "DOM.describeNode") {
            return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          }
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            now += label === "visibility_retry" ? TRANSIENT_VISIBILITY_POLL_MS : 16;
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(recipient.backendNodeId).toBe(100);
        expect(recipient.point).toEqual({ x: 120, y: 110 });
        expect(boxCalls).toBeGreaterThanOrEqual(7);
        expect(hitTestCalls).toBe(1);
        expect(sleeps.filter((s) => s === "visibility_retry").length).toBeGreaterThanOrEqual(5);
        expect(fake.calls.filter((c) => c.method === "Runtime.releaseObject").length).toBeGreaterThanOrEqual(5);
        expect(fake.calls.some((c) => c.method === "DOM.scrollIntoViewIfNeeded")).toBe(true);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("resets prevBox and settleDeadline when a valid box alternates with 0x0", async () => {
      let now = 2000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const boxSequence = [
          makeBox(10, 10), // valid #1 (starts settleDeadline = 2150)
          makeBox(10, 10, 0, 0), // collapses to 0x0 -> resets prevBox & settleDeadline
          makeBox(10, 10), // valid #2 (would falsely match stale prevBox if not reset!)
          makeBox(50, 50), // moved -> confirms settleDeadline was reset so we did NOT return early
          makeBox(50, 50), // stable -> returns (70, 60)
        ];
        let idx = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return boxSequence[Math.min(idx++, boxSequence.length - 1)];
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-alt" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            now += label === "visibility_retry" ? TRANSIENT_VISIBILITY_POLL_MS : 16;
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(idx).toBe(5);
        expect(recipient.point).toEqual({ x: 70, y: 60 });
        expect(sleeps).toEqual([
          "geometry_settle",
          "visibility_retry",
          "geometry_settle",
          "geometry_settle",
        ]);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("stops permanently hidden connected node at retry cap with retryable ELEMENT_NOT_VISIBLE", async () => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(5000);
      try {
        let boxCalls = 0;
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            throw new Error("Could not compute box model.");
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-perm-hidden" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => 5000,
          sleep: async () => undefined,
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
            err.protocolError.outcome === "not_started" &&
            err.protocolError.retryable === true,
        );
        expect(sleeps.filter((s) => s === "visibility_retry")).toHaveLength(
          TRANSIENT_VISIBILITY_MAX_RETRIES,
        );
        expect(boxCalls).toBe(TRANSIENT_VISIBILITY_MAX_RETRIES + 1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("caps forever-moving visible box at GEOMETRY_SETTLE_MAX_ITERATIONS on a frozen clock", async () => {
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(5000);
      try {
        let boxCalls = 0;
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            return makeBox(10 + boxCalls * 10, 10);
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-cap" } };
          if (method === "Runtime.callFunctionOn") {
            return { result: { type: "object", subtype: "null", value: null } };
          }
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => 5000,
          sleep: async () => undefined,
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(boxCalls).toBe(GEOMETRY_SETTLE_MAX_ITERATIONS);
        expect(sleeps.filter((s) => s === "geometry_settle")).toHaveLength(
          GEOMETRY_SETTLE_MAX_ITERATIONS - 1,
        );
        expect(recipient.point).toEqual({ x: 10 + boxCalls * 10 + 20, y: 20 });
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("fails fast with zero retry sleeps when node is disconnected (isConnected === false)", async () => {
      const fake = makeFakeCdp((_t, method, params) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-disc" } };
        if (method === "Runtime.callFunctionOn") {
          expect(params?.functionDeclaration).toBe(JS_IS_NODE_CONNECTED);
          return { result: { value: false } };
        }
        if (method === "Runtime.releaseObject") return {};
        return {};
      });
      const { ctx, sleeps } = makeTrackedCtx(fake.port);
      const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
      await expect(
        target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof PolicyError &&
          err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
          err.protocolError.outcome === "not_started" &&
          err.protocolError.retryable === true,
      );
      expect(sleeps).toEqual([]);
      expect(fake.calls.some((c) => c.method === "Runtime.releaseObject")).toBe(true);
    });

    it("maps missing node from both DOM.getBoxModel and DOM.resolveNode to STALE_ELEMENT_REF", async () => {
      // (a) Missing node directly from DOM.getBoxModel.
      {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("No node with given id found");
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect(sleeps).toEqual([]);
        expect(fake.calls.some((c) => c.method === "DOM.resolveNode")).toBe(false);
      }

      // (b) Missing node from DOM.resolveNode during connectedness probe.
      {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") throw new Error("Could not find node with given id");
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
        expect(sleeps).toEqual([]);
      }
    });

    it("handles abort during probe (releasing objectId via cleanup) and abort during retry sleep", async () => {
      // (a) Abort right after DOM.resolveNode returns objectId -> deferred cleanup registered & AbortError rethrown.
      {
        const controller = new AbortController();
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") {
            controller.abort();
            return { object: { objectId: "obj-abort-probe" } };
          }
          return {};
        });
        const { ctx, cleanups } = makeTrackedCtx(fake.port, { signal: controller.signal });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy((err: unknown) => err instanceof Error && err.name === "AbortError");
        expect(Array.from(cleanups.keys()).some((k) => k.includes("obj-abort-probe"))).toBe(true);
        expect(fake.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
      }

      // (b) Abort during real visibility_retry sleep cancels timer immediately.
      {
        const controller = new AbortController();
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-abort-sleep" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, { signal: controller.signal });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const promise = target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        setTimeout(() => controller.abort(), 5);
        await expect(promise).rejects.toSatisfy(
          (err: unknown) => err instanceof Error && err.name === "AbortError",
        );
        expect(fake.calls.some((c) => c.method === "Runtime.releaseObject")).toBe(true);
      }
    });

    it("preserves PolicyError and unexpected CDP transport errors in probeNodeConnectedness and scroll catch", async () => {
      const dialogPolicyError = new PolicyError(
        makeProtocolError("ACTION_DENIED_BY_POLICY", "Policy interrupted command.", "not_started", false),
      );
      const makeScope = (cdp: CdpPort) => ({
        cdp,
        tabId: 1,
        sessionId: null,
        frameId: "root",
        attachmentGeneration: "1",
        signal: new AbortController().signal,
      });

      // (a) PolicyError from DOM.resolveNode is rethrown.
      {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.resolveNode") throw dialogPolicyError;
          return {};
        });
        await expect(probeNodeConnectedness(makeScope(fake.port), 100)).rejects.toBe(
          dialogPolicyError,
        );
      }

      // (b) Unexpected transport error from DOM.resolveNode is rethrown (not collapsed to "indeterminate").
      {
        const transportErr = new Error("Debugger session detached unexpectedly.");
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.resolveNode") throw transportErr;
          return {};
        });
        await expect(probeNodeConnectedness(makeScope(fake.port), 100)).rejects.toBe(transportErr);
      }

      // (c) Benign empty {} from DOM.resolveNode returns "indeterminate".
      {
        const fake = makeFakeCdp(() => ({}));
        await expect(probeNodeConnectedness(makeScope(fake.port), 100)).resolves.toBe("indeterminate");
      }

      // (d) PolicyError from DOM.scrollIntoViewIfNeeded is rethrown (not swallowed).
      {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") throw dialogPolicyError;
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toBe(dialogPolicyError);
      }

      // (e) Unexpected transport error from DOM.scrollIntoViewIfNeeded is rethrown (not swallowed).
      {
        const transportErr = new Error("Debugger session detached unexpectedly.");
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") throw transportErr;
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toBe(transportErr);
      }

      // (f) Benign box-model unavailable / scroll-unavailable errors are ignored so settleRefBoundingBox classifies them.
      for (const scrollMsg of [
        "Could not compute box model.",
        "Node does not have a layout object",
        "Node is not an Element",
      ]) {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            throw new Error(scrollMsg);
          }
          if (method === "DOM.getBoxModel") {
            throw new Error("Could not compute box model.");
          }
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(
            1,
            "1",
            REF_TARGET,
            { allowVisibilityRetry: false },
            ctx,
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError && err.protocolError.code === "ELEMENT_NOT_VISIBLE",
        );
      }
    });

    it("recovers via transient visibility retry when BOTH initial and retry scroll throw 'Node does not have a layout object'", async () => {
      let now = 3000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        let scrollCalls = 0;
        let boxCalls = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            scrollCalls += 1;
            throw new Error("Node does not have a layout object");
          }
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            if (boxCalls <= 2) {
              throw new Error("Could not compute box model.");
            }
            return makeBox(80, 90);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-scroll-retry" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            now += label === "visibility_retry" ? TRANSIENT_VISIBILITY_POLL_MS : 16;
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(recipient.backendNodeId).toBe(100);
        expect(recipient.point).toEqual({ x: 100, y: 100 });
        expect(scrollCalls).toBe(3); // 1 initial + 2 retries
        expect(sleeps.filter((s) => s === "visibility_retry")).toHaveLength(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("skips re-scroll and extra DOM.getBoxModel when clock advances past visibilityDeadline during retry sleep", async () => {
      let now = 10_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-deadline" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            if (label === "visibility_retry") {
              // Advance past the 500ms TRANSIENT_VISIBILITY_RETRY_BUDGET_MS deadline during sleep.
              now += TRANSIENT_VISIBILITY_RETRY_BUDGET_MS + 120;
            }
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
            err.protocolError.retryable === true,
        );
        expect(sleeps).toEqual(["visibility_retry"]);
        // Only the initial pre-loop scrollIntoViewIfNeeded and initial DOM.getBoxModel should have been called — zero post-deadline calls.
        expect(fake.calls.filter((c) => c.method === "DOM.scrollIntoViewIfNeeded")).toHaveLength(1);
        expect(fake.calls.filter((c) => c.method === "DOM.getBoxModel")).toHaveLength(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("skips extra DOM.getBoxModel when clock advances past visibilityDeadline during retry scroll", async () => {
      let now = 20_000;
      let scrollCalls = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            scrollCalls += 1;
            // Advance past the 500ms TRANSIENT_VISIBILITY_RETRY_BUDGET_MS deadline during the retry scroll.
            if (scrollCalls === 2) {
              now += TRANSIENT_VISIBILITY_RETRY_BUDGET_MS + 120;
            }
            return {};
          }
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-scroll-deadline" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            if (label === "visibility_retry") {
              now += TRANSIENT_VISIBILITY_POLL_MS;
            }
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
            err.protocolError.outcome === "not_started" &&
            err.protocolError.retryable === true,
        );
        expect(sleeps).toEqual(["visibility_retry"]);
        expect(scrollCalls).toBe(2); // 1 initial pre-loop + 1 retry scroll
        expect(fake.calls.filter((c) => c.method === "DOM.getBoxModel")).toHaveLength(1);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("throws STALE_ELEMENT_REF on mid-retry documentGeneration, childDocRevision, or sessionIncarnation drift", async () => {
      // (a) documentGeneration drift during retry sleep.
      {
        let docGen = "1";
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-drift-doc" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, {
          assertDocumentGeneration: (expected) => {
            if (docGen !== expected) {
              throw new PolicyError(
                makeProtocolError("STALE_ELEMENT_REF", "doc rotated", "not_started", true),
              );
            }
          },
          sleep: async () => {
            docGen = "2";
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
      }

      // (b) childDocRevision drift during connectedness probe.
      {
        let rev = 0;
        const resolver = makeFakeResolver({ root: ROOT_FRAME });
        vi.mocked(resolver.getChildDocRevision).mockImplementation(() => rev);
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-drift-rev" } };
          if (method === "Runtime.callFunctionOn") {
            rev = 1;
            return { result: { value: true } };
          }
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, { sleep: async () => undefined });
        const target = createActionTarget(resolver);
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
      }

      // (c) sessionIncarnation drift on pinned frame during retry sleep.
      {
        const frames: Record<string, FrameEntry> = {
          root: { ...ROOT_FRAME, sessionIncarnation: 1 },
        };
        const resolver = makeFakeResolver(frames);
        vi.mocked(resolver.pinRefIdentity).mockImplementation((_t, docGen, ref, attGen) => ({
          ref,
          tabId: 1,
          attachmentGeneration: attGen,
          documentGeneration: docGen,
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://a.example",
          backendNodeId: 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        }));
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-drift-inc" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: true } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, {
          sleep: async () => {
            frames.root = { ...ROOT_FRAME, sessionIncarnation: 2 };
          },
        });
        const target = createActionTarget(resolver);
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
        );
      }
    });

    it("never scrolls when allowScroll: false and skips visibility retry/probe when allowVisibilityRetry: false", async () => {
      // (a) allowScroll: false never calls DOM.scrollIntoViewIfNeeded even on connected visibility recovery.
      {
        let boxCalls = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            if (boxCalls === 1) throw new Error("Could not compute box model.");
            return makeBox(20, 20);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-noscroll" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, { sleep: async () => undefined });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(
          1,
          "1",
          REF_TARGET,
          { allowScroll: false },
          ctx,
        );
        expect(recipient.backendNodeId).toBe(100);
        expect(fake.calls.some((c) => c.method === "DOM.scrollIntoViewIfNeeded")).toBe(false);
      }

      // (b) allowScroll: false, allowVisibilityRetry: false never scrolls, probes, or sleeps.
      {
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.getBoxModel") throw new Error("Could not compute box model.");
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port);
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(
            1,
            "1",
            REF_TARGET,
            { allowScroll: false, allowVisibilityRetry: false },
            ctx,
          ),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
            err.protocolError.retryable === true,
        );
        expect(sleeps).toEqual([]);
        expect(fake.calls.map((c) => c.method)).toEqual(["DOM.getBoxModel"]);
      }
    });

    it("preserves projection failure as STALE_ELEMENT_REF after visibility recovery", async () => {
      let boxCalls = 0;
      const resolver = makeFakeResolver({ root: ROOT_FRAME });
      vi.mocked(resolver.projectBoxToRoot).mockResolvedValue(null);
      const fake = makeFakeCdp((_t, method) => {
        if (method === "DOM.scrollIntoViewIfNeeded") return {};
        if (method === "DOM.getBoxModel") {
          boxCalls += 1;
          if (boxCalls === 1) throw new Error("Could not compute box model.");
          return makeBox(20, 20);
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-proj-fail" } };
        if (method === "Runtime.callFunctionOn") return { result: { value: true } };
        if (method === "Runtime.releaseObject") return {};
        return {};
      });
      const { ctx } = makeTrackedCtx(fake.port, { sleep: async () => undefined });
      const target = createActionTarget(resolver);
      await expect(
        target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
      ).rejects.toSatisfy(
        (err: unknown) => err instanceof PolicyError && err.protocolError.code === "STALE_ELEMENT_REF",
      );
    });

    it("recovers after a 360ms layout reflow within the 500ms visibility retry budget", async () => {
      let now = 50_000;
      const startMs = now;
      let boxCalls = 0;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            if (now - startMs < 360) {
              throw new Error("Could not compute box model.");
            }
            return makeBox(100, 120);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-reflow" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            now += label === "visibility_retry" ? TRANSIENT_VISIBILITY_POLL_MS : 16;
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(recipient.backendNodeId).toBe(100);
        expect(recipient.point).toEqual({ x: 120, y: 130 });
        expect(now - startMs).toBeGreaterThanOrEqual(360);
        expect(sleeps.filter((s) => s === "visibility_retry").length).toBeGreaterThanOrEqual(11);
        expect(boxCalls).toBeGreaterThanOrEqual(12);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("treats 'Node does not have a layout object' and 'Could not compute content quads' from DOM.getBoxModel as transient visibility failures", async () => {
      let now = 60_000;
      const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
      try {
        let boxCalls = 0;
        const fake = makeFakeCdp((_t, method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            boxCalls += 1;
            if (boxCalls === 1) throw new Error("Node does not have a layout object");
            if (boxCalls === 2) throw new Error("Could not compute content quads.");
            return makeBox(40, 60);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-no-layout" } };
          if (method === "Runtime.callFunctionOn") {
            if (params?.functionDeclaration === JS_IS_NODE_CONNECTED) {
              return { result: { value: true } };
            }
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx, sleeps } = makeTrackedCtx(fake.port, {
          now: () => now,
          sleep: async (label) => {
            now += label === "visibility_retry" ? TRANSIENT_VISIBILITY_POLL_MS : 16;
          },
        });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(recipient.backendNodeId).toBe(100);
        expect(recipient.point).toEqual({ x: 60, y: 70 });
        expect(sleeps.filter((s) => s === "visibility_retry")).toHaveLength(2);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it("scrolls and re-measures once when settled box lands outside the viewport after layout", async () => {
      // (a) Post-layout scroll brings target into viewport -> succeeds via hit-test.
      {
        let scrollCalls = 0;
        const fake = makeFakeCdp((_t, method, _params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            scrollCalls += 1;
            return {};
          }
          if (method === "DOM.getBoxModel") {
            // Offscreen (y=1200) until the post-layout scroll (#2).
            return scrollCalls < 2 ? makeBox(100, 1200) : makeBox(100, 120);
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-post-scroll" } };
          if (method === "Runtime.callFunctionOn") {
            return { result: { type: "object", subtype: "null", value: null } };
          }
          if (method === "Runtime.releaseObject") return {};
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 100, frameId: "root" };
          if (method === "DOM.describeNode") return { node: { backendNodeId: 100, nodeName: "BUTTON" } };
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, { sleep: async () => undefined });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        const recipient = await target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx);
        expect(scrollCalls).toBe(2); // 1 initial + 1 post-layout scroll
        expect(recipient.backendNodeId).toBe(100);
        expect(recipient.point).toEqual({ x: 120, y: 130 });
      }

      // (b) Still outside viewport after single post-layout scroll -> retryable ELEMENT_NOT_VISIBLE without looping.
      {
        let scrollCalls = 0;
        const fake = makeFakeCdp((_t, method) => {
          if (method === "DOM.scrollIntoViewIfNeeded") {
            scrollCalls += 1;
            return {};
          }
          if (method === "DOM.getBoxModel") return makeBox(100, 1200);
          return {};
        });
        const { ctx } = makeTrackedCtx(fake.port, { sleep: async () => undefined });
        const target = createActionTarget(makeFakeResolver({ root: ROOT_FRAME }));
        await expect(
          target.resolvePointerTarget(1, "1", REF_TARGET, {}, ctx),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof PolicyError &&
            err.protocolError.code === "ELEMENT_NOT_VISIBLE" &&
            err.protocolError.retryable === true,
        );
        expect(scrollCalls).toBe(2);
      }
    });
  });
});
