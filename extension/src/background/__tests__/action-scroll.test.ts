import { describe, expect, it, vi } from "vitest";
import { type ActionDispatchDeps, HeldInputTracker, createInitialProgress } from "../action-dispatch.js";
import { executeScroll } from "../action-scroll.js";
import type { OperationContext, ScrollTargetInspection } from "../m3-ports.js";
import type { LeaseRecord } from "../min-policy.js";

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 4,
  leaseGeneration: "1",
  attachmentGeneration: "1",
  documentGeneration: "1",
  resumeCredential: "d".repeat(64),
};

function makeTarget(scrollLeft: number, scrollTop: number, isScrollableElement: boolean): ScrollTargetInspection {
  return {
    isScrollableElement,
    scrollLeft,
    scrollTop,
    maxScrollLeft: 500,
    maxScrollTop: 1000,
    point: { x: 100, y: 200 },
    recipient: {
      tabId: 4,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://example.com",
      backendNodeId: 10,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    },
  };
}

function makeHarness(
  initial: ScrollTargetInspection,
  afterMetrics: { pageX: number; pageY: number },
  afterContainer?: ScrollTargetInspection,
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let wheelDispatched = false;

  const ctx: OperationContext = {
    tabId: 4,
    physicalAttachId: "phys-4",
    getAttachmentGeneration: () => "1",
    scopedCdp: {
      sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: params ?? {} });
        if (method === "Input.dispatchMouseEvent" && params?.type === "mouseWheel") {
          wheelDispatched = true;
        }
        return {};
      }),
      onEvent: vi.fn(() => () => {}),
    } as never,
    signal: new AbortController().signal,
    progress: createInitialProgress(),
    deadlineAtMs: Date.now() + 30_000,
    trackRawOperation: async (_l, fn) => fn(),
    isTerminated: () => false,
    assertActive: () => {},
    registerCleanup: vi.fn(),
    unregisterCleanup: vi.fn(),
  };

  const deps = {
    policy: { checkUrlAllowed: () => ({ ok: true }) },
    tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Scroll" }) },
    targetResolver: {
      getStrictViewport: vi.fn().mockResolvedValue({
        pageX: afterMetrics.pageX,
        pageY: afterMetrics.pageY,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        zoom: 1,
      }),
      getFrameEntry: vi.fn((_t: number, frameId: string) =>
        frameId === "root"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              allowed: true,
              provisional: false,
              identityDegraded: false,
              childDocRevision: 0,
            }
          : undefined,
      ),
      getSessionIncarnation: vi.fn(() => 1),
      getChildDocRevision: vi.fn(() => 0),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
    },
    actionTarget: {
      inspectScrollTarget: vi.fn(async () => (wheelDispatched ? (afterContainer ?? initial) : initial)),
      getFocusedRef: vi.fn().mockResolvedValue(null),
    },
    attachmentCoordinator: { getAttachmentGeneration: () => "1" },
    dialogCoordinator: {
      hasActiveDialog: vi.fn(() => false),
      subscribeDialogOpening: vi.fn(() => () => {}),
      getDialogInfoForRequester: vi.fn(() => null),
    },
    scheduler: {
      ensureFocusEmulation: vi.fn().mockResolvedValue(undefined),
      registerResource: vi.fn(),
      getRuntimeStateSnapshot: vi.fn(() => ({
        execution: "executing",
        activeDialogGeneration: null,
        state: {
          attachment: "attached",
          execution: "executing",
          humanAuthority: "active",
          activeDialogGeneration: null,
        },
      })),
    },
  } as unknown as ActionDispatchDeps;

  return {
    ctx,
    deps,
    calls,
    heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
  };
}

describe("action-scroll", () => {
  it("dispatches a single mouseWheel for auto/instant and reads back viewport layout metrics", async () => {
    const h = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 320 });
    const res = await executeScroll(
      h.ctx,
      h.deps,
      { tabId: 4, deltaX: 0, deltaY: 320, behavior: "instant" },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );

    const wheels = h.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(wheels).toHaveLength(1);
    expect(wheels[0]!.params).toMatchObject({ type: "mouseWheel", x: 100, y: 200, deltaX: 0, deltaY: 320 });
    expect(res.value).toEqual({ scrollX: 0, scrollY: 320 });
    expect(res.delta.summary).not.toContain("zero-delta");
  });

  it("dispatches bounded interpolated mouseWheel ticks for smooth scroll totaling exact delta", async () => {
    const h = makeHarness(makeTarget(0, 0, true), { pageX: 0, pageY: 0 }, makeTarget(50, 250, true));
    const res = await executeScroll(
      h.ctx,
      h.deps,
      {
        tabId: 4,
        deltaX: 50,
        deltaY: 250,
        behavior: "smooth",
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );

    const wheels = h.calls.filter((c) => c.method === "Input.dispatchMouseEvent");
    expect(wheels).toHaveLength(5);
    const sumX = wheels.reduce((acc, w) => acc + Number(w.params.deltaX), 0);
    const sumY = wheels.reduce((acc, w) => acc + Number(w.params.deltaY), 0);
    expect(sumX).toBeCloseTo(50);
    expect(sumY).toBeCloseTo(250);
    expect(res.value).toEqual({ scrollX: 50, scrollY: 250 });
  });

  it("notes zero-delta / unchanged scroll offset cleanly in summary without throwing", async () => {
    const h = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 0 });
    const res = await executeScroll(
      h.ctx,
      h.deps,
      { tabId: 4, deltaX: 0, deltaY: 0 },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );

    expect(res.value).toEqual({ scrollX: 0, scrollY: 0 });
    expect(res.delta.summary).toContain("zero-delta scroll: offset unchanged");
  });

  it("bounds two-frame readback inside page expression and reads pinned container scroll directly", async () => {
    const pinnedTarget: ScrollTargetInspection = {
      ...makeTarget(10, 20, true),
      containerBackendNodeId: 777,
    };
    const h = makeHarness(pinnedTarget, { pageX: 0, pageY: 0 });
    const readContainerScroll = vi.fn().mockResolvedValue({
      scrollLeft: 10,
      scrollTop: 180,
      maxScrollLeft: 500,
      maxScrollTop: 1000,
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).readContainerScroll = readContainerScroll;

    const res = await executeScroll(
      h.ctx,
      h.deps,
      {
        tabId: 4,
        deltaX: 0,
        deltaY: 160,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );

    const evalCall = h.calls.find((c) => c.method === "Runtime.evaluate");
    expect(evalCall).toBeDefined();
    expect(String(evalCall!.params.expression)).toContain("document.hidden");
    expect(String(evalCall!.params.expression)).toContain("setTimeout");
    expect(readContainerScroll).toHaveBeenCalledWith(4, pinnedTarget.recipient, 777, h.ctx);
    expect(res.value).toEqual({ scrollX: 10, scrollY: 180 });
  });

  it("asserts documentGeneration after ensureFocusEmulation and before each smooth mouseWheel step", async () => {
    const h = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 100 });
    h.ctx.assertDocumentGeneration = vi.fn();
    await executeScroll(
      h.ctx,
      h.deps,
      { tabId: 4, deltaX: 0, deltaY: 100, behavior: "smooth" },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );
    // 1 right after ensureFocusEmulation + 5 assertRecipientIdentityAndPolicy (ticks 1-5) + 5 before each smooth mouseWheel tick = 11
    expect(h.ctx.assertDocumentGeneration).toHaveBeenCalledTimes(11);
    expect(h.ctx.assertDocumentGeneration).toHaveBeenCalledWith("1");
  });

  it("M4-R4: rejects frame identity change during ensureFocusEmulation BEFORE tick 1 wheel dispatch", async () => {
    const h = makeHarness(makeTarget(0, 0, true), { pageX: 0, pageY: 0 });
    h.deps.scheduler.ensureFocusEmulation = vi.fn(async () => {
      // Simulate child doc revision drifting during focus emulation.
      (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockReturnValue(1);
    });
    await expect(
      executeScroll(
        h.ctx,
        h.deps,
        { tabId: 4, deltaX: 0, deltaY: 120, behavior: "smooth" },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Scroll" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
  });

  it("M4-R2: rejects swapped scroll recipient against approved binding and holds overlaySuppressor through wheel dispatch", async () => {
    const lifecycle: string[] = [];
    const h = makeHarness(makeTarget(0, 0, true), { pageX: 0, pageY: 0 });
    const origSend = h.ctx.scopedCdp.sendCommand;
    h.ctx.scopedCdp.sendCommand = vi.fn(async (target, method, params, gen, signal) => {
      if (method === "Input.dispatchMouseEvent") {
        lifecycle.push("wheel");
      }
      return origSend(target, method, params, gen, signal);
    }) as never;
    (h.deps as { overlaySuppressor?: unknown }).overlaySuppressor = {
      acquire: async () => {
        lifecycle.push("suppress");
        return () => lifecycle.push("restore");
      },
    };

    await executeScroll(
      h.ctx,
      h.deps,
      { tabId: 4, deltaX: 0, deltaY: 120 },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );
    expect(lifecycle[0]).toBe("suppress");
    expect(lifecycle.indexOf("wheel")).toBeGreaterThan(lifecycle.indexOf("suppress"));
    expect(lifecycle.indexOf("restore")).toBeGreaterThan(lifecycle.indexOf("wheel"));

    // Swapped scroll recipient rejected against Stage 1 approved binding.
    const hSwap = makeHarness(makeTarget(0, 0, true), { pageX: 0, pageY: 0 });
    (hSwap.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 999,
        ancestorFrameDeps: [],
        sensitive: false,
        origin: "https://example.com",
      }));
    await expect(
      executeScroll(
        hSwap.ctx,
        hSwap.deps,
        {
          tabId: 4,
          deltaX: 0,
          deltaY: 120,
          target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "1" },
        },
        LEASE,
        {
          heldInputs: hSwap.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Scroll" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
  });

  it("M4-R14: ref scroll accepts container center hitting link, button, label/input, password, or plain text while coord scroll stays strict", async () => {
    const childCases = [
      { name: "link", childId: 101, actionableOwnerBackendNodeId: 101 },
      { name: "button", childId: 102, actionableOwnerBackendNodeId: 102 },
      { name: "label-input", childId: 103, associatedControlBackendNodeId: 104 },
      { name: "password", childId: 105, sensitive: true },
      { name: "plain-text", childId: 106 },
    ];
    for (const tc of childCases) {
      const target: ScrollTargetInspection = {
        ...makeTarget(0, 0, true),
        recipient: {
          tabId: 4,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: tc.childId,
          pinnedBackendNodeId: 10,
          ...(tc.actionableOwnerBackendNodeId !== undefined
            ? { actionableOwnerBackendNodeId: tc.actionableOwnerBackendNodeId }
            : {}),
          ...(tc.associatedControlBackendNodeId !== undefined
            ? { associatedControlBackendNodeId: tc.associatedControlBackendNodeId }
            : {}),
          ...(tc.sensitive !== undefined ? { sensitive: tc.sensitive } : {}),
          childDocRevision: 0,
          ancestorFrameDeps: [],
        },
      };
      const h = makeHarness(target, { pageX: 0, pageY: 0 }, makeTarget(0, 120, true));
      (h.deps.targetResolver as unknown as Record<string, unknown>).pinRefIdentity = vi.fn(() => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        origin: "https://example.com",
      }));
      const res = await executeScroll(
        h.ctx,
        h.deps,
        {
          tabId: 4,
          deltaX: 0,
          deltaY: 120,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Scroll" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const })),
          },
          authorityRevision: 1,
        },
      );
      expect(res.value.scrollY, tc.name).toBe(120);
    }

    // Coords scroll hitting an unapproved password field stays strictly rejected.
    const pwCoord: ScrollTargetInspection = {
      ...makeTarget(0, 0, true),
      recipient: {
        tabId: 4,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 10,
        sensitive: true,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      },
    };
    const hCoord = makeHarness(pwCoord, { pageX: 0, pageY: 0 });
    (hCoord.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        origin: "https://example.com",
      }),
    );
    await expect(
      executeScroll(
        hCoord.ctx,
        hCoord.deps,
        {
          tabId: 4,
          deltaX: 0,
          deltaY: 120,
          target: { type: "coords", x: 100, y: 200, expectedDocumentGeneration: "1" },
        },
        LEASE,
        {
          heldInputs: hCoord.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Scroll" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "not_started" },
    });
  });

  it("M4-R15: rejects scroll target shift from box to other during ensureFocusEmulation with STALE_ELEMENT_REF and zero mouseWheel events", async () => {
    const box = makeTarget(0, 0, true);
    const other: ScrollTargetInspection = {
      ...makeTarget(0, 0, true),
      recipient: {
        ...makeTarget(0, 0, true).recipient,
        backendNodeId: 20,
      },
    };
    const h = makeHarness(box, { pageX: 0, pageY: 0 });
    let focused = false;
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      focused = true;
    });
    (h.deps.actionTarget.inspectScrollTarget as ReturnType<typeof vi.fn>).mockImplementation(async () =>
      focused ? other : box,
    );

    await expect(
      executeScroll(
        h.ctx,
        h.deps,
        {
          tabId: 4,
          deltaX: 0,
          deltaY: 120,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Scroll" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);
  });

  it("M4-R16: rejects container/viewport identity shift in both directions during ensureFocusEmulation with STALE_ELEMENT_REF and zero mouseWheel events", async () => {
    const base = makeTarget(0, 0, true);
    const withContainer: ScrollTargetInspection = {
      ...base,
      isScrollableElement: true,
      containerBackendNodeId: 100,
    };
    const viewportFallback: ScrollTargetInspection = {
      ...base,
      isScrollableElement: false,
      containerBackendNodeId: undefined,
    };

    const cases = [
      { name: "container->viewport", initial: withContainer, postFocus: viewportFallback },
      { name: "viewport->container", initial: viewportFallback, postFocus: withContainer },
    ];

    for (const tc of cases) {
      const h = makeHarness(tc.initial, { pageX: 0, pageY: 0 });
      let focused = false;
      (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        focused = true;
      });
      (h.deps.actionTarget.inspectScrollTarget as ReturnType<typeof vi.fn>).mockImplementation(async () =>
        focused ? tc.postFocus : tc.initial,
      );

      await expect(
        executeScroll(
          h.ctx,
          h.deps,
          {
            tabId: 4,
            deltaX: 0,
            deltaY: 120,
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Scroll" },
          },
        ),
        tc.name,
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(
        h.calls.filter((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseWheel"),
        tc.name,
      ).toEqual([]);
    }
  });

  it("retries bounded readback when a non-zero wheel scroll commits late on a background tab", async () => {
    const h = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 0 });
    (h.deps.targetResolver.getStrictViewport as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        pageX: 0,
        pageY: 0,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        zoom: 1,
      })
      .mockResolvedValueOnce({
        pageX: 0,
        pageY: 250,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        zoom: 1,
      });

    const res = await executeScroll(
      h.ctx,
      h.deps,
      { tabId: 4, deltaX: 0, deltaY: 250, behavior: "instant" },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );

    expect(h.deps.targetResolver.getStrictViewport).toHaveBeenCalledTimes(2);
    expect(res.value).toEqual({ scrollX: 0, scrollY: 250 });
    expect(res.delta.summary).not.toContain("zero-delta");
  });

  it("uses instant window.scrollBy fallback only when a hidden root viewport wheel stays unchanged with scrollable room", async () => {
    // Hidden tab: wheel never moves viewport, fallback scrolls it to y=250.
    const hHidden = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 0 });
    let fallbackCalled = false;
    hHidden.ctx.scopedCdp.sendCommand = vi.fn(
      async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        hHidden.calls.push({ method, params: params ?? {} });
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          if (expr.includes("document.hidden")) {
            return { result: { value: true } };
          }
          if (expr.includes("window.scrollBy")) {
            fallbackCalled = true;
            return { result: { value: undefined } };
          }
        }
        return {};
      },
    ) as never;
    (hHidden.deps.targetResolver.getStrictViewport as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({
        pageX: 0,
        pageY: fallbackCalled ? 250 : 0,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        zoom: 1,
      }),
    );

    const hiddenRes = await executeScroll(
      hHidden.ctx,
      hHidden.deps,
      { tabId: 4, deltaX: 0, deltaY: 250, behavior: "instant" },
      LEASE,
      {
        heldInputs: hHidden.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );
    expect(fallbackCalled).toBe(true);
    expect(hiddenRes.value).toEqual({ scrollX: 0, scrollY: 250 });
    expect(hiddenRes.delta.summary).not.toContain("zero-delta");

    // Visible tab: unchanged (0, 0) must NOT invoke window.scrollBy fallback.
    const hVisible = makeHarness(makeTarget(0, 0, false), { pageX: 0, pageY: 0 });
    let visibleFallbackCalled = false;
    hVisible.ctx.scopedCdp.sendCommand = vi.fn(
      async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        hVisible.calls.push({ method, params: params ?? {} });
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          if (expr.includes("document.hidden")) {
            return { result: { value: false } };
          }
          if (expr.includes("window.scrollBy")) {
            visibleFallbackCalled = true;
          }
        }
        return {};
      },
    ) as never;

    const visibleRes = await executeScroll(
      hVisible.ctx,
      hVisible.deps,
      { tabId: 4, deltaX: 0, deltaY: 250, behavior: "instant" },
      LEASE,
      {
        heldInputs: hVisible.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Scroll" },
      },
    );
    expect(visibleFallbackCalled).toBe(false);
    expect(visibleRes.value).toEqual({ scrollX: 0, scrollY: 0 });
    expect(visibleRes.delta.summary).toContain("zero-delta");
  });
});
