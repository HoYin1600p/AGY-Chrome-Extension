import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { HeldInputTracker, createInitialProgress } from "../action-dispatch.js";
import { executeFillForm } from "../action-form.js";
import { executePressKey, executeType } from "../action-keyboard.js";
import { executeClick, executePointer } from "../action-pointer.js";
import { executeScroll } from "../action-scroll.js";
import type { ActionDispatchDeps } from "../action-dispatch.js";
import { createActionTarget } from "../action-target.js";
import { ApprovalStore } from "../approval-store.js";
import type { CdpEventPayload } from "../debugger-transport.js";
import { createM4Gate } from "../m4-gate.js";
import type { OperationContext, ValidatedRecipient } from "../m3-ports.js";
import { type LeaseRecord, PolicyError, type SessionStorageLike, makeProtocolError } from "../min-policy.js";
import { PolicyEngine } from "../policy-engine.js";
import { SettingsStore } from "../settings-store.js";

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 1,
  leaseGeneration: "1",
  attachmentGeneration: "4",
  documentGeneration: "2",
  resumeCredential: "a".repeat(64),
};

function makeRecipient(x: number, y: number, backendNodeId = 100): ValidatedRecipient {
  return {
    tabId: 1,
    attachmentGeneration: "4",
    documentGeneration: "2",
    frameId: "root",
    sessionId: null,
    sessionIncarnation: 1,
    origin: "https://example.com",
    backendNodeId,
    childDocRevision: 0,
    ancestorFrameDeps: [],
    point: { x, y },
  };
}

function makeHarness(overrides?: {
  onSend?: (method: string, params: Record<string, unknown>, emit: (ev: CdpEventPayload) => void) => unknown;
  revalidate?: ReturnType<typeof vi.fn>;
  dialogActive?: () => boolean;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown>; target: chrome.debugger.DebuggerSession }> = [];
  const listeners = new Set<(ev: CdpEventPayload) => void>();
  const dialogListeners = new Set<() => void>();
  const emit = (ev: CdpEventPayload): void => {
    for (const l of listeners) l(ev);
  };
  const emitDialog = (): void => {
    for (const l of dialogListeners) l();
  };

  const ctx: OperationContext = {
    tabId: 1,
    physicalAttachId: "phys-1",
    getAttachmentGeneration: () => "4",
    scopedCdp: {
      sendCommand: vi.fn(async (target: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        calls.push({ target, method, params: params ?? {} });
        if (overrides?.onSend) {
          return overrides.onSend(method, params ?? {}, emit);
        }
        return {};
      }),
      onEvent: vi.fn((l: (ev: CdpEventPayload) => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      }),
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

  const registeredResources = new Map<string, (c: unknown) => Promise<void>>();
  const scheduler = {
    ensureFocusEmulation: vi.fn().mockResolvedValue(undefined),
    registerResource: vi.fn((_t: number, _p: string, k: string, fn: (c: unknown) => Promise<void>) => {
      registeredResources.set(k, fn);
    }),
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
  };

  const dialogCoordinator = {
    hasActiveDialog: vi.fn(() => overrides?.dialogActive?.() ?? false),
    subscribeDialogOpening: vi.fn((_t: number, cb: () => void) => {
      dialogListeners.add(cb);
      return () => dialogListeners.delete(cb);
    }),
    getDialogInfoForRequester: vi.fn(() =>
      overrides?.dialogActive?.()
        ? {
            dialogGeneration: "10",
            dialogType: "alert" as const,
            hasBrowserHandler: false,
            message: {
              origin: "https://example.com",
              boundary: "agy-untrusted-1111111111111111",
              content: "boom",
            },
            url: "https://example.com",
          }
        : null,
    ),
  };

  const actionTarget = {
    resolvePointerTarget: vi.fn(async (_t: number, _d: string, target: { type: string; ref?: string }) =>
      target.ref === "@e2" ? makeRecipient(200, 300, 200) : makeRecipient(50, 60, 100),
    ),
    revalidatePointerTarget:
      overrides?.revalidate ?? vi.fn(async (_t: number, recipient: ValidatedRecipient) => recipient),
    getFocusedRef: vi.fn().mockResolvedValue("@e1"),
  };

  const deps = {
    policy: { checkUrlAllowed: () => ({ ok: true }) },
    tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Demo" }) },
    targetResolver: {
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      getFrameEntry: vi.fn((_t: number, frameId: string) => ({
        frameId,
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com",
        origin: "https://example.com",
        allowed: true,
        provisional: false,
        identityDegraded: false,
      })),
      getSessionIncarnation: vi.fn(() => 1),
      getChildDocRevision: vi.fn(() => 0),
    },
    actionTarget,
    attachmentCoordinator: { getAttachmentGeneration: () => "4" },
    dialogCoordinator,
    scheduler,
  } as unknown as ActionDispatchDeps;

  return {
    ctx,
    deps,
    calls,
    registeredResources,
    heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
    emitDialog,
    actionTarget,
  };
}

describe("action-pointer", () => {
  it("clicks with mouseMoved -> re-hit-test -> mousePressed -> mouseReleased on root session", async () => {
    const h = makeHarness();
    const res = await executeClick(
      h.ctx,
      h.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        button: "left",
        clickCount: 2,
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    expect(res.value.hitPoint).toEqual({ x: 50, y: 60 });
    // 1 re-hit-test after focus emulation + 1 re-hit-test after initial mouseMoved + 1 re-hit-test between click 1 and click 2.
    expect(h.actionTarget.revalidatePointerTarget).toHaveBeenCalledTimes(3);
    expect(h.calls.every((c) => c.target.sessionId === undefined)).toBe(true);
    expect(h.calls.map((c) => c.params.type)).toEqual([
      "mouseMoved",
      "mousePressed",
      "mouseReleased",
      "mousePressed",
      "mouseReleased",
    ]);
    expect(h.ctx.progress.confirmed).toBe(true);
  });

  it("aborts click cleanly as not_started if re-hit-test after mouseMoved reports ELEMENT_OCCLUDED", async () => {
    let revalCalls = 0;
    const h = makeHarness({
      revalidate: vi.fn(async (_t: number, r: ValidatedRecipient) => {
        revalCalls += 1;
        // 1 = post-focus-emulation (passes), 2 = post-mouseMoved (occluded).
        if (revalCalls === 2) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_OCCLUDED", "tooltip covered target", "not_started", false),
          );
        }
        return r;
      }),
    });

    await expect(
      executeClick(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ELEMENT_OCCLUDED", outcome: "not_started" },
    });
    expect(h.ctx.progress.mutatingDispatched).toBe(false);
    expect(h.calls.map((c) => c.params.type)).toEqual(["mouseMoved"]);
  });

  it("returns OK with delta.dialog when decisive mouseReleased opens a dialog", async () => {
    let dialogNow = false;
    const holder: { emitDialog?: () => void } = {};
    const h = makeHarness({
      dialogActive: () => dialogNow,
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          dialogNow = true;
          holder.emitDialog?.();
        }
        return {};
      },
    });
    holder.emitDialog = h.emitDialog;

    const res = await executeClick(
      h.ctx,
      h.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    expect(res.delta.dialog?.dialogGeneration).toBe("10");
    expect(res.delta.summary).toContain("dialog opened");
    expect(h.ctx.progress.confirmed).toBe(true);
  });

  it("handles hover and HTML5 intercepted drag sequence cleanly", async () => {
    const hoverH = makeHarness();
    const hoverRes = await executePointer(
      hoverH.ctx,
      hoverH.deps,
      {
        tabId: 1,
        action: "hover",
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
      },
      LEASE,
      {
        heldInputs: hoverH.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );
    expect(hoverRes.value.startPoint).toEqual({ x: 50, y: 60 });
    expect(hoverRes.value.endPoint).toBeNull();
    expect(hoverH.calls.map((c) => c.params.type)).toEqual(["mouseMoved"]);

    const dragH = makeHarness({
      onSend: (method, params, emit) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
          emit({
            source: { tabId: 1 },
            method: "Input.dragIntercepted",
            params: { data: { items: [{ mimeType: "text/plain", data: "item" }] } },
          });
        }
        return {};
      },
    });
    const dragRes = await executePointer(
      dragH.ctx,
      dragH.deps,
      {
        tabId: 1,
        action: "drag",
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
        steps: 4,
      },
      LEASE,
      {
        heldInputs: dragH.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    expect(dragRes.value.startPoint).toEqual({ x: 50, y: 60 });
    expect(dragRes.value.endPoint).toEqual({ x: 200, y: 300 });
    // Revalidate start after dual resolve, revalidate start & end after drag interception, revalidate start after mouseMoved, revalidate end before dragEnter, and revalidate end before drop.
    expect(dragH.actionTarget.revalidatePointerTarget).toHaveBeenCalledTimes(6);
    expect(dragH.calls.map((c) => `${c.method}:${String(c.params.type ?? c.params.enabled)}`)).toEqual([
      "Input.setInterceptDrags:true",
      "Input.dispatchMouseEvent:mouseMoved",
      "Input.dispatchMouseEvent:mousePressed",
      "Input.dispatchMouseEvent:mouseMoved",
      "Input.dispatchDragEvent:dragEnter",
      "Input.dispatchDragEvent:dragOver",
      "Input.dispatchDragEvent:drop",
      "Input.dispatchMouseEvent:mouseReleased",
      "Input.setInterceptDrags:false",
    ]);
    // Final end-point revalidation passes allowDifferentNode: true (supports moving drag sources / slider thumbs).
    expect(dragH.actionTarget.revalidatePointerTarget).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({ backendNodeId: 200 }),
      expect.objectContaining({ allowDifferentNode: true }),
      dragH.ctx,
    );
  });

  it("revalidates drag start after pressing modifiers and revalidates end before HTML5 drop", async () => {
    const dragH = makeHarness({
      onSend: (method, params, emit) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
          emit({
            source: { tabId: 1 },
            method: "Input.dragIntercepted",
            params: { data: { items: [{ mimeType: "text/plain", data: "item" }] } },
          });
        }
        return {};
      },
    });
    dragH.ctx.assertDocumentGeneration = vi.fn();

    await executePointer(
      dragH.ctx,
      dragH.deps,
      {
        tabId: 1,
        action: "drag",
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
        modifiers: ["shift"],
        steps: 3,
      },
      LEASE,
      {
        heldInputs: dragH.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    // 1 start after dual resolve + 1 start & 1 end after drag interception + 1 start after mouseMoved + 1 start after Shift modifier + 1 end before dragEnter + 1 end immediately before drop = 7
    expect(dragH.actionTarget.revalidatePointerTarget).toHaveBeenCalledTimes(7);
    expect(dragH.ctx.assertDocumentGeneration).toHaveBeenCalled();
  });

  it("revalidates pointer target after pressing modifiers and prevents mousePressed on failure", async () => {
    let revalCalls = 0;
    const h = makeHarness({
      revalidate: vi.fn(async (_t: number, r: ValidatedRecipient) => {
        revalCalls += 1;
        // 1 = post-focus-emulation, 2 = post-mouseMoved, 3 = post-Shift modifier.
        if (revalCalls === 3) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_OCCLUDED", "covered after Shift", "unknown", false),
          );
        }
        return r;
      }),
    });

    await expect(
      executeClick(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
          modifiers: ["shift"],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ELEMENT_OCCLUDED", outcome: "unknown" },
    });
    expect(h.ctx.progress.mutatingDispatched).toBe(true);
    expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Shift")).toBe(true);
  });

  it("rejects drag drop as unknown when final end frame becomes disallowed", async () => {
    const h = makeHarness({
      revalidate: vi.fn(async (_t: number, r: ValidatedRecipient) =>
        r.backendNodeId === 200 ? { ...r, backendNodeId: 999, frameId: "blocked-frame" } : r,
      ),
    });
    (h.deps.targetResolver.isFrameAndAncestorsAllowedById as ReturnType<typeof vi.fn>).mockImplementation(
      (_tabId: number, frameId: string) => frameId !== "blocked-frame",
    );

    await expect(
      executePointer(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          action: "drag",
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
          endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
          steps: 2,
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "PROTECTED_ORIGIN", outcome: "unknown", retryable: false },
    });
    expect(h.calls.some((c) => c.params.type === "drop")).toBe(false);
  });

  it("fences HTML5 dragOver and drop with assertDocumentGeneration", async () => {
    let dragEntered = false;
    const h = makeHarness({
      onSend: (method, params, emit) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
          emit({
            source: { tabId: 1 },
            method: "Input.dragIntercepted",
            params: { data: { items: [{ mimeType: "text/plain", data: "item" }] } },
          });
        } else if (method === "Input.dispatchDragEvent" && params.type === "dragEnter") {
          dragEntered = true;
        }
        return {};
      },
    });
    h.ctx.assertDocumentGeneration = vi.fn(() => {
      if (dragEntered) {
        throw new PolicyError(
          makeProtocolError("STALE_ELEMENT_REF", "navigated before dragOver", "unknown", false),
        );
      }
    });

    await expect(
      executePointer(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          action: "drag",
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
          endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
          steps: 2,
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown" } });
    expect(h.calls.some((c) => c.params.type === "dragEnter")).toBe(true);
    expect(h.calls.some((c) => c.params.type === "dragOver")).toBe(false);
    expect(h.calls.some((c) => c.params.type === "drop")).toBe(false);
  });

  it("blocks HTML5 dragOver and drop on childDocRevision drift or policy denial between dragEnter and dragOver", async () => {
    for (const mode of ["drift", "policy"] as const) {
      let childRev = 0;
      let allowed = true;
      const h = makeHarness({
        onSend: (method, params, emit) => {
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved" && params.buttons === 1) {
            emit({
              source: { tabId: 1 },
              method: "Input.dragIntercepted",
              params: { data: { items: [{ mimeType: "text/plain", data: "item" }] } },
            });
          } else if (method === "Input.dispatchDragEvent" && params.type === "dragEnter") {
            if (mode === "drift") childRev = 1;
            else allowed = false;
          }
          return {};
        },
      });
      (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
        () => childRev,
      );
      (h.deps.targetResolver.isFrameAndAncestorsAllowedById as ReturnType<typeof vi.fn>).mockImplementation(
        () => allowed,
      );

      await expect(
        executePointer(
          h.ctx,
          h.deps,
          {
            tabId: 1,
            action: "drag",
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
            endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
            steps: 2,
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
          },
        ),
      ).rejects.toMatchObject({
        protocolError: {
          code: mode === "drift" ? "STALE_ELEMENT_REF" : "PROTECTED_ORIGIN",
          outcome: "unknown",
          retryable: false,
        },
      });
      expect(h.calls.some((c) => c.params.type === "dragEnter")).toBe(true);
      expect(h.calls.some((c) => c.params.type === "dragOver")).toBe(false);
      expect(h.calls.some((c) => c.params.type === "drop")).toBe(false);
      // Cleanup registrations for held mouse button and drag intercept remain registered.
      expect(h.registeredResources.has("input:mouse:left")).toBe(true);
      expect(h.registeredResources.has("input:drag_intercept")).toBe(true);
    }
  });

  it("blocks performVerifiedClick mousePressed on childDocRevision drift after revalidatePointerTarget", async () => {
    let childRev = 0;
    const h = makeHarness({
      revalidate: vi.fn(async (_t: number, r: ValidatedRecipient) => {
        childRev = 1;
        return r;
      }),
    });
    (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );

    await expect(
      executeClick(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: true },
    });
    expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
  });

  it("M4: holds overlaySuppressor token from first hit-test through mouseReleased on click and through full drag", async () => {
    const lifecycle: string[] = [];
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent") {
          lifecycle.push(String(params.type));
        }
        return {};
      },
    });
    (h.deps as { overlaySuppressor?: unknown }).overlaySuppressor = {
      acquire: vi.fn(async () => {
        lifecycle.push("suppress");
        return () => lifecycle.push("restore");
      }),
    };

    await executeClick(
      h.ctx,
      h.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    expect(lifecycle[0]).toBe("suppress");
    expect(lifecycle.lastIndexOf("restore")).toBe(lifecycle.length - 1);
    expect(lifecycle.indexOf("mouseReleased")).toBeLessThan(lifecycle.indexOf("restore"));
    expect(h.ctx.registerCleanup).toHaveBeenCalled();

    // Drag holds suppression across entire drag path until after mouseReleased.
    const dragLifecycle: string[] = [];
    const dragH = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent") {
          dragLifecycle.push(String(params.type));
        }
        return {};
      },
    });
    (dragH.deps as { overlaySuppressor?: unknown }).overlaySuppressor = {
      acquire: vi.fn(async () => {
        dragLifecycle.push("suppress");
        return () => dragLifecycle.push("restore");
      }),
    };

    await executePointer(
      dragH.ctx,
      dragH.deps,
      {
        tabId: 1,
        action: "drag",
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
        steps: 2,
      },
      LEASE,
      {
        heldInputs: dragH.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
      },
    );

    expect(dragLifecycle[0]).toBe("suppress");
    expect(dragLifecycle.lastIndexOf("restore")).toBe(dragLifecycle.length - 1);
    expect(dragLifecycle.indexOf("mouseReleased")).toBeLessThan(dragLifecycle.lastIndexOf("restore"));
  });

  it("M4-R2: Stage 3 rejects swapped click, drag-start, and drag-end recipients against approved binding", async () => {
    const allowGate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };

    const makeBinding = (backendNodeId: number) => ({
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://example.com",
    });

    // (a) Click swapped recipient on resolvePointerTarget.
    const hClick = makeHarness();
    (hClick.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async () => makeBinding(10));
    hClick.actionTarget.resolvePointerTarget = vi.fn(async () => ({
      ...makeRecipient(10, 10, 99),
      sessionIncarnation: 1,
      childDocRevision: 0,
    }));
    await expect(
      executeClick(
        hClick.ctx,
        hClick.deps,
        { tabId: 3, target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "2" } },
        LEASE,
        {
          heldInputs: hClick.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: allowGate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });

    // (b) Drag start swapped recipient.
    const hDragStart = makeHarness();
    (hDragStart.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async (_t: number, target: { x?: number }) =>
        makeBinding(target.x === 10 ? 10 : 20),
      );
    hDragStart.actionTarget.resolvePointerTarget = vi.fn(async (_t, _d, target) => ({
      ...makeRecipient(10, 10, target.type === "coords" && (target as { x?: number }).x === 10 ? 999 : 20),
      sessionIncarnation: 1,
      childDocRevision: 0,
    }));
    await expect(
      executePointer(
        hDragStart.ctx,
        hDragStart.deps,
        {
          tabId: 3,
          action: "drag",
          target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "2" },
          endTarget: { type: "coords", x: 20, y: 20, expectedDocumentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: hDragStart.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: allowGate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });

    // (c) Drag end swapped recipient during finalEnd revalidation (disallows allowDifferentNode).
    const hDragEnd = makeHarness();
    (hDragEnd.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async (_t: number, target: { x?: number }) =>
        makeBinding(target.x === 10 ? 10 : 20),
      );
    hDragEnd.actionTarget.resolvePointerTarget = vi.fn(async (_t, _d, target) => {
      const id = target.type === "coords" && (target as { x?: number }).x === 10 ? 10 : 20;
      return {
        ...makeRecipient(id, id, id),
        sessionIncarnation: 1,
        childDocRevision: 0,
      };
    });
    let endRevalCount = 0;
    hDragEnd.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec, opts) => {
      if (rec.backendNodeId === 20) {
        endRevalCount += 1;
        if (endRevalCount >= 2) {
          expect(opts.allowDifferentNode).toBe(false);
          return { ...rec, backendNodeId: 777 };
        }
      }
      return rec;
    });
    await expect(
      executePointer(
        hDragEnd.ctx,
        hDragEnd.deps,
        {
          tabId: 3,
          action: "drag",
          target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "2" },
          endTarget: { type: "coords", x: 20, y: 20, expectedDocumentGeneration: "2" },
          steps: 1,
        },
        LEASE,
        {
          heldInputs: hDragEnd.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: allowGate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown" },
    });
  });

  it("M4-R2: force:true ref click binds the actual topmost occluder recipient before gating", async () => {
    const h = makeHarness();
    const seenBindings: number[] = [];
    const occluder = {
      ...makeRecipient(40, 50, 999),
      sessionIncarnation: 1,
      childDocRevision: 0,
      sensitive: false,
    };
    const inspectMock = vi.fn(async () => ({
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://example.com",
    }));
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = inspectMock;
    h.actionTarget.resolvePointerTarget = vi.fn(async () => occluder);
    h.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec) => rec);
    const gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async (input: { resolvedTargets: ReadonlyArray<{ backendNodeId: number }> }) => {
        seenBindings.push(...input.resolvedTargets.map((t) => t.backendNodeId));
        return { ok: true as const };
      }),
    };

    const res = await executeClick(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
        force: true,
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: gate,
        authorityRevision: 1,
      },
    );
    expect(inspectMock).not.toHaveBeenCalled();
    expect(seenBindings).toEqual([999]);
    expect(res.value.hitPoint).toEqual({ x: 40, y: 50 });
  });

  it("M4-R3: real createActionTarget + executeClick coordinate click on <label for='cb'> succeeds and force:true ref passes allowScroll:false with label", async () => {
    // (a) Real createActionTarget + executeClick coordinate click on <label for="cb">
    const rootFrame = {
      frameId: "root",
      parentId: null,
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://example.com",
      url: "https://example.com/",
      allowed: true,
      provisional: false,
      identityDegraded: false,
      childDocRevision: 0,
    };
    const fakeResolver = {
      ensureTabPrepared: vi.fn(async () => "4"),
      refreshFrameTreeForAction: vi.fn(async () => rootFrame),
      getFrameEntry: vi.fn((_t: number, id: string) => (id === "root" ? rootFrame : undefined)),
      getRootFrameId: vi.fn(() => "root"),
      getSessionIncarnation: vi.fn(() => 1),
      getChildDocRevision: vi.fn(() => 0),
      captureAncestorFrameDeps: vi.fn(() => []),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      getStrictViewport: vi.fn(async () => ({
        viewportWidth: 800,
        viewportHeight: 600,
        pageX: 0,
        pageY: 0,
        devicePixelRatio: 1,
      })),
      pinRefIdentity: vi.fn(),
    };
    const realActionTarget = createActionTarget(fakeResolver as never);
    const hLabel = makeHarness({
      onSend: (method, params) => {
        if (method === "DOM.getNodeForLocation") return { backendNodeId: 600, frameId: "root" };
        if (method === "DOM.describeNode") {
          if (params.objectId === "obj-cb" || params.backendNodeId === 601) {
            return {
              node: {
                backendNodeId: 601,
                nodeName: "INPUT",
                attributes: ["id", "cb", "type", "checkbox", "aria-label", "Accept terms"],
              },
            };
          }
          return { node: { backendNodeId: 600, nodeName: "LABEL", attributes: ["for", "cb"] } };
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-lbl" } };
        if (method === "Runtime.callFunctionOn") return { result: { objectId: "obj-cb" } };
        return {};
      },
    });
    (hLabel.deps as unknown as { actionTarget: unknown }).actionTarget = realActionTarget;
    (hLabel.deps as unknown as { targetResolver: unknown }).targetResolver = fakeResolver;
    (hLabel.ctx.scopedCdp as unknown as { getAttachmentGeneration: (t: number) => string }).getAttachmentGeneration =
      () => "4";

    const gateBindings: Array<{ backendNodeId: number; label?: string }> = [];
    const resLabel = await executeClick(
      hLabel.ctx,
      hLabel.deps,
      { tabId: 1, target: { type: "coords", x: 25, y: 25, expectedDocumentGeneration: "2" } },
      LEASE,
      {
        heldInputs: hLabel.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async (input: { resolvedTargets: ReadonlyArray<{ backendNodeId: number; label?: string }> }) => {
            gateBindings.push(...input.resolvedTargets.map((t) => ({ backendNodeId: t.backendNodeId, label: t.label })));
            return { ok: true as const };
          }),
        },
        authorityRevision: 1,
      },
    );
    expect(gateBindings).toEqual([{ backendNodeId: 601, label: "Accept terms" }]);
    expect(resLabel.value.hitPoint).toEqual({ x: 25, y: 25 });

    // (b) force:true ref click passes allowScroll:false pre-approval and populates readable label
    const hForce = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 777, nodeName: "BUTTON", attributes: ["aria-label", "Overlay Close"] } };
        }
        return {};
      },
    });
    const scrollFlags: boolean[] = [];
    (hForce.actionTarget as unknown as { resolvePointerTarget: unknown }).resolvePointerTarget = vi.fn(
      async (
        _t: number,
        _d: string,
        _tgt: unknown,
        opts: { allowScroll?: boolean } = {},
      ) => {
        scrollFlags.push(Boolean(opts.allowScroll));
        return {
          ...makeRecipient(30, 30, 777),
          tagName: "button",
          sensitive: false,
        };
      },
    );
    hForce.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec) => rec);
    let capturedLabel: string | undefined;
    await executeClick(
      hForce.ctx,
      hForce.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        force: true,
      },
      LEASE,
      {
        heldInputs: hForce.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async (input: {
            resolvedTargets: ReadonlyArray<{ label?: string }>;
            resolveLazyHumanLabel?: () => Promise<string | undefined>;
          }) => {
            capturedLabel =
              input.resolvedTargets[0]?.label ?? (await input.resolveLazyHumanLabel?.());
            return { ok: true as const };
          }),
        },
        authorityRevision: 1,
      },
    );
    expect(scrollFlags[0]).toBe(false);
    expect(capturedLabel).toBe("Overlay Close");
  });

  it("M4-R4: handles offscreen force:true ref clicks safely and rejects retargeted forced <label> controls", async () => {
    // (a) Offscreen force:true ref click succeeds when no approval continuation is required,
    //     scrolling ONLY after the gate runs.
    const hOk = makeHarness();
    const events: string[] = [];
    const inspectMock = vi.fn(async () => {
      events.push("inspect");
      return {
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 100,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Submit",
        origin: "https://example.com",
      };
    });
    (hOk.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = inspectMock;
    (hOk.actionTarget as unknown as { resolvePointerTarget: unknown }).resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        events.push(`resolve:scroll=${Boolean(opts.allowScroll)}`);
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...makeRecipient(40, 50, 999), sensitive: false };
      },
    );
    hOk.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec) => rec);
    const gateOk = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => {
        events.push("gate");
        return { ok: true as const };
      }),
    };
    const resOk = await executeClick(
      hOk.ctx,
      hOk.deps,
      { tabId: 3, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, force: true },
      LEASE,
      {
        heldInputs: hOk.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: gateOk,
        authorityRevision: 1,
      },
    );
    expect(events).toEqual(["resolve:scroll=false", "inspect", "gate", "resolve:scroll=true"]);
    expect(resOk.value.hitPoint).toEqual({ x: 40, y: 50 });

    // (b) Offscreen force:true ref click fails closed when scrolled occluder is sensitive.
    const hSens = makeHarness();
    (hSens.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = inspectMock;
    (hSens.actionTarget as unknown as { resolvePointerTarget: unknown }).resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...makeRecipient(40, 50, 999), sensitive: true };
      },
    );
    await expect(
      executeClick(
        hSens.ctx,
        hSens.deps,
        { tabId: 3, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, force: true },
        LEASE,
        {
          heldInputs: hSens.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: { ...gateOk, checkOrConsume: vi.fn(async () => ({ ok: true as const })) },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "not_started" },
    });
    expect(hSens.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);

    // (c) Offscreen force:true ref click aborts when occluder differs under required approval.
    const hReq = makeHarness();
    (hReq.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = inspectMock;
    (hReq.actionTarget as unknown as { resolvePointerTarget: unknown }).resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...makeRecipient(40, 50, 999), sensitive: false };
      },
    );
    await expect(
      executeClick(
        hReq.ctx,
        hReq.deps,
        { tabId: 3, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, force: true },
        LEASE,
        {
          heldInputs: hReq.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: {
            getApprovalContinuation: () => ({ approvalId: "appr-1", operationId: "op-1" }),
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
            checkOrConsume: vi.fn(async () => ({ ok: true as const })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(hReq.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);

    // (d) Forced <label> click pins associatedControlBackendNodeId, so retargeting the
    //     <label>'s associated control between approval and continuation is rejected.
    const hLbl = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 601, nodeName: "INPUT", attributes: ["aria-label", "Accept"] } };
        }
        return {};
      },
    });
    const capturedBindings: number[] = [];
    hLbl.actionTarget.resolvePointerTarget = vi.fn(async () => ({
      ...makeRecipient(20, 20, 600),
      tagName: "label",
      associatedControlBackendNodeId: 601,
      sensitive: false,
    }));
    // Simulate <label for="..."> retargeted to control 602 during continuation revalidation.
    hLbl.actionTarget.revalidatePointerTarget = vi.fn(async () => ({
      ...makeRecipient(20, 20, 600),
      tagName: "label",
      associatedControlBackendNodeId: 602,
      sensitive: false,
    }));
    await expect(
      executeClick(
        hLbl.ctx,
        hLbl.deps,
        { tabId: 3, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, force: true },
        LEASE,
        {
          heldInputs: hLbl.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: {
            getApprovalContinuation: () => ({ approvalId: "appr-2", operationId: "op-2" }),
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
            checkOrConsume: vi.fn(async (input: { resolvedTargets: ReadonlyArray<{ backendNodeId: number }> }) => {
              capturedBindings.push(...input.resolvedTargets.map((t) => t.backendNodeId));
              return { ok: true as const };
            }),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(capturedBindings).toEqual([601]);
  });

  it("M4-R5: strict offscreen force click accepts matching child <span>, rejects unrelated occluder, and rejects swapped sensitive target even without continuation", async () => {
    const inspectButton = vi.fn(async () => ({
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label: "Save",
      origin: "https://example.com",
    }));

    // (a) Real createActionTarget + strict offscreen force click on <button><span>Save</span></button>
    //     hitting child <span> (backendNodeId=101) succeeds because correspondence pins 100.
    const hChild = makeHarness({
      onSend: (method, params) => {
        if (method === "DOM.getBoxModel") {
          return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
        }
        if (method === "DOM.getNodeForLocation") {
          return { backendNodeId: 101, frameId: "root" };
        }
        if (method === "DOM.describeNode") {
          if (params?.backendNodeId === 100) {
            return { node: { backendNodeId: 100, nodeName: "BUTTON", attributes: ["aria-label", "Save"] } };
          }
          return { node: { backendNodeId: 101, nodeName: "SPAN", attributes: [] } };
        }
        if (method === "Page.createIsolatedWorld") {
          return { executionContextId: 7 };
        }
        if (method === "DOM.resolveNode") {
          return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
        }
        if (method === "Runtime.callFunctionOn") {
          const fn = String(params?.functionDeclaration ?? "");
          if (fn.includes("__exhausted")) {
            return { result: { type: "object", value: null } };
          }
          return { result: { value: { matched: true, targetIsLabel: false } } };
        }
        return {};
      },
    });
    const fakeResolver = {
      refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
      getFrameEntry: vi.fn(() => ({
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        allowed: true,
      })),
      getStrictViewport: vi.fn(async () => ({
        viewportWidth: 800,
        viewportHeight: 600,
        pageX: 0,
        pageY: 0,
        devicePixelRatio: 1,
        zoom: 1,
      })),
      pinRefIdentity: vi.fn(() => ({
        ref: "@e1",
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      })),
      getChildDocRevision: vi.fn(() => 0),
      getSessionIncarnation: vi.fn(() => 1),
      captureAncestorFrameDeps: vi.fn(() => []),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
    };
    const realTarget = createActionTarget(fakeResolver as never);
    let scrollCalls = 0;
    const origResolve = realTarget.resolvePointerTarget;
    realTarget.resolvePointerTarget = vi.fn(async (tabId, docGen, target, opts, ctx) => {
      if (!opts.allowScroll) {
        throw new PolicyError(
          makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
        );
      }
      scrollCalls += 1;
      return origResolve(tabId, docGen, target, opts, ctx);
    });
    realTarget.inspectTargetForApproval = inspectButton;
    (hChild.deps as unknown as Record<string, unknown>).actionTarget = realTarget;
    (hChild.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
    const strictGate = {
      getApprovalContinuation: () => ({ approvalId: "appr-strict", operationId: "op-strict" }),
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };
    const childRes = await executeClick(
      hChild.ctx,
      hChild.deps,
      { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" }, force: true },
      LEASE,
      {
        heldInputs: hChild.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: strictGate,
        authorityRevision: 1,
      },
    );
    expect(scrollCalls).toBe(1);
    expect(childRes.value.hitPoint).toEqual({ x: 50, y: 25 });

    // (b) Unrelated occluder (backendNodeId=999, no correspondence) under strict mode rejects with STALE_ELEMENT_REF.
    const hOcc = makeHarness();
    (hOcc.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = inspectButton;
    hOcc.actionTarget.resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...makeRecipient(40, 50, 999), sensitive: false };
      },
    );
    await expect(
      executeClick(
        hOcc.ctx,
        hOcc.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" }, force: true },
        LEASE,
        {
          heldInputs: hOcc.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: strictGate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(hOcc.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);

    // (c) Non-continuation offscreen force click where inspected ref is sensitive (100)
    //     and post-scroll hit is a DIFFERENT sensitive element (200) rejects with STALE_ELEMENT_REF
    //     (not_started) before any mouseMoved/mousePressed.
    const hSwapSens = makeHarness();
    (hSwapSens.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 100,
        ancestorFrameDeps: [],
        sensitive: true,
        label: "Password",
        origin: "https://example.com",
      }));
    hSwapSens.actionTarget.resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...makeRecipient(40, 50, 200), sensitive: true };
      },
    );
    await expect(
      executeClick(
        hSwapSens.ctx,
        hSwapSens.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" }, force: true },
        LEASE,
        {
          heldInputs: hSwapSens.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
            checkOrConsume: vi.fn(async () => ({ ok: true as const })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(hSwapSens.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
  });

  it("M4-R6: strict force click on <label for='pwd'><span>Show</span></label> succeeds when unchanged and fails STALE_ELEMENT_REF on control or correspondence drift", async () => {
    const runCase = async (mode: "unchanged" | "control_changed" | "control_gone" | "correspondence_lost") => {
      let currentCtrlId: number | null = 201;
      let spanMatchesLabel = true;
      let targetIsLabel = true;
      let mouseMovedCount = 0;

      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
            mouseMovedCount += 1;
            if (mode === "control_changed") currentCtrlId = 299;
            if (mode === "control_gone") currentCtrlId = null;
            if (mode === "correspondence_lost") {
              spanMatchesLabel = false;
              targetIsLabel = false;
            }
          }
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") {
            return { backendNodeId: 202, frameId: "root" };
          }
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-lbl-200") {
              return {
                node: {
                  backendNodeId: 200,
                  nodeName: "LABEL",
                  attributes: ["for", "pwd"],
                },
              };
            }
            if (params?.objectId === "obj-ctrl") {
              return {
                node: {
                  backendNodeId: currentCtrlId ?? 201,
                  nodeName: "INPUT",
                  attributes: ["id", "pwd", "type", "password"],
                },
              };
            }
            return { node: { backendNodeId: 202, nodeName: "SPAN", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") {
            return { executionContextId: 14 };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("__exhausted")) {
              if (!spanMatchesLabel) {
                return { result: { type: "object", value: null } };
              }
              return { result: { objectId: "obj-lbl-200" } };
            }
            if (fn.includes("lbl.control")) {
              if (currentCtrlId === null) return { result: { type: "object", value: null } };
              return { result: { objectId: "obj-ctrl" } };
            }
            return { result: { value: { matched: spanMatchesLabel, targetIsLabel } } };
          }
          return {};
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        pinRefIdentity: vi.fn(() => ({
          ref: "@e1",
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: "2",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: 200,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      const realTarget = createActionTarget(fakeResolver as never);
      realTarget.inspectTargetForApproval = vi.fn(async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 200,
        ancestorFrameDeps: [],
        sensitive: true,
        label: "Show",
        origin: "https://example.com",
      }));
      (h.deps as unknown as Record<string, unknown>).actionTarget = realTarget;
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
      const strictGate = {
        getApprovalContinuation: () => ({ approvalId: "appr-lbl", operationId: "op-lbl" }),
        getRequester: () => ({ clientSessionId: "client-1" }),
        validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
        checkOrConsume: vi.fn(async () => ({ ok: true as const })),
      };
      const promise = executeClick(
        h.ctx,
        h.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" }, force: true },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: strictGate,
          authorityRevision: 1,
        },
      );
      return { h, promise, getMouseMovedCount: () => mouseMovedCount };
    };

    const ok = await runCase("unchanged");
    const okRes = await ok.promise;
    expect(okRes.value.hitPoint).toEqual({ x: 50, y: 25 });
    expect(ok.getMouseMovedCount()).toBe(1);
    expect(ok.h.calls.some((c) => c.params.type === "mousePressed")).toBe(true);

    for (const badMode of ["control_changed", "control_gone", "correspondence_lost"] as const) {
      const bad = await runCase(badMode);
      await expect(bad.promise).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(bad.h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }
  });

  it("M4-R7: rejects undefined->201 sensitive label association drift on force and ordinary clicks while allowing undefined->undefined", async () => {
    const runCase = async (force: boolean, associateBeforeRevalidate: boolean) => {
      let currentCtrlId: number | null = null;
      const h = makeHarness({
        onSend: (method, params) => {
          if (
            method === "Input.dispatchMouseEvent" &&
            params.type === "mouseMoved" &&
            associateBeforeRevalidate
          ) {
            currentCtrlId = 201;
          }
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") {
            return { backendNodeId: 202, frameId: "root" };
          }
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-lbl-200") {
              return {
                node: {
                  backendNodeId: 200,
                  nodeName: "LABEL",
                  attributes: [],
                },
              };
            }
            if (params?.objectId === "obj-ctrl") {
              return {
                node: {
                  backendNodeId: currentCtrlId ?? 201,
                  nodeName: "INPUT",
                  attributes: ["id", "pwd", "type", "password"],
                },
              };
            }
            return { node: { backendNodeId: 202, nodeName: "SPAN", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") {
            return { executionContextId: 21 };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("__exhausted")) {
              return { result: { objectId: "obj-lbl-200" } };
            }
            if (fn.includes("lbl.control")) {
              if (currentCtrlId === null) return { result: { type: "object", value: null } };
              return { result: { objectId: "obj-ctrl" } };
            }
            return { result: { value: { matched: true, targetIsLabel: true } } };
          }
          return {};
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        pinRefIdentity: vi.fn(() => ({
          ref: "@e1",
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: "2",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: 200,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      const realTarget = createActionTarget(fakeResolver as never);
      (h.deps as unknown as Record<string, unknown>).actionTarget = realTarget;
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;

      const promise = executeClick(
        h.ctx,
        h.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" }, force },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      );
      return { h, promise };
    };

    for (const force of [false, true]) {
      const drift = await runCase(force, true);
      await expect(drift.promise).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(drift.h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);

      const plain = await runCase(force, false);
      const res = await plain.promise;
      expect(res.value.hitPoint).toEqual({ x: 50, y: 25 });
      expect(plain.h.calls.some((c) => c.params.type === "mousePressed")).toBe(true);
    }
  });

  it("M4-R8: performVerifiedClick rejects covering-label span control mutation after mouseMoved before mousePressed", async () => {
    let currentCtrlId = 100;
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
          currentCtrlId = 105;
        }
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
        if (method === "Page.createIsolatedWorld") return { executionContextId: 31 };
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
      },
    });
    const fakeResolver = {
      refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
      getFrameEntry: vi.fn(() => ({
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        allowed: true,
      })),
      getStrictViewport: vi.fn(async () => ({
        viewportWidth: 800,
        viewportHeight: 600,
        pageX: 0,
        pageY: 0,
        devicePixelRatio: 1,
        zoom: 1,
      })),
      pinRefIdentity: vi.fn(() => ({
        ref: "@e1",
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      })),
      getChildDocRevision: vi.fn(() => 0),
      getSessionIncarnation: vi.fn(() => 1),
      captureAncestorFrameDeps: vi.fn(() => []),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
    };
    (h.deps as unknown as Record<string, unknown>).actionTarget = createActionTarget(fakeResolver as never);
    (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;

    await expect(
      executeClick(
        h.ctx,
        h.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.some((c) => c.params.type === "mouseMoved")).toBe(true);
    expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
  });

  it("M4-R8: performVerifiedClick rejects initial covering-label mismatch and failed lookup before mousePressed", async () => {
    for (const mode of ["mismatch", "error"] as const) {
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 101, frameId: "root" };
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl") {
              return {
                node: { backendNodeId: 105, nodeName: "INPUT", attributes: ["id", "other", "type", "checkbox"] },
              };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "other"] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 32 };
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("lbl.control")) {
              if (mode === "error") return {};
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
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        pinRefIdentity: vi.fn(() => ({
          ref: "@e1",
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: "2",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      (h.deps as unknown as Record<string, unknown>).actionTarget = createActionTarget(fakeResolver as never);
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;

      await expect(
        executeClick(
          h.ctx,
          h.deps,
          { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }
  });

  it("M4-R9: strict-mode approval replay rejects undefined -> 105 label control drift and lookup error", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };

    const makeStrictEnv = async () => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: "strict" });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };

    const makeLabelResolver = () => ({
      refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
      getFrameEntry: vi.fn(() => ({
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        allowed: true,
      })),
      getStrictViewport: vi.fn(async () => ({
        viewportWidth: 800,
        viewportHeight: 600,
        pageX: 0,
        pageY: 0,
        devicePixelRatio: 1,
        zoom: 1,
      })),
      pinRefIdentity: vi.fn(() => ({
        ref: "@e1",
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 101,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      })),
      getChildDocRevision: vi.fn(() => 0),
      getSessionIncarnation: vi.fn(() => 1),
      captureAncestorFrameDeps: vi.fn(() => []),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
    });

    const makeGateDeps = (
      h: ReturnType<typeof makeHarness>,
      policyEngine: PolicyEngine,
      approvalStore: ApprovalStore,
      continuation?: { approvalId: string; operationId: string },
    ) => {
      const m4Gate = createM4Gate({
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        requester: { clientSessionId: "client-1" },
        ...(continuation ? { approvalContinuation: continuation } : {}),
        policyEngine,
        approvalStore,
      });
      return {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com/", title: "Demo" },
        attachmentGeneration: "4",
        m4Gate,
      };
    };

    const runScenario = async (
      targetKind: "ref" | "coords",
      scenario: "post_consume_drift" | "pre_consume_drift" | "inspect_error" | "clean_replay",
    ) => {
      const { policyEngine, approvalStore } = await makeStrictEnv();
      let ctrlMode: "none" | "found_105" | "error" = "none";
      let isReplay = false;
      const target =
        targetKind === "ref"
          ? ({ type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const)
          : ({ type: "coords", x: 50, y: 25, expectedDocumentGeneration: "2" } as const);

      const makeLabelHarness = () => {
        const h = makeHarness({
          onSend: (method, params) => {
            if (method === "DOM.scrollIntoViewIfNeeded") return {};
            if (method === "DOM.getBoxModel") {
              return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
            }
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
            if (method === "Page.createIsolatedWorld") return { executionContextId: 51 };
            if (method === "DOM.resolveNode") {
              return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
            }
            if (method === "Runtime.callFunctionOn") {
              const fn = String(params?.functionDeclaration ?? "");
              if (fn.includes("lbl.control")) {
                if (ctrlMode === "error") return {};
                if (ctrlMode === "none") return { result: { type: "object", value: null } };
                return { result: { objectId: "obj-ctrl" } };
              }
              return { result: { value: { matched: true, targetIsLabel: true } } };
            }
            return {};
          },
        });
        const fakeResolver = makeLabelResolver();
        (h.ctx.scopedCdp as unknown as Record<string, unknown>).getAttachmentGeneration = () => "4";
        const actionTarget = createActionTarget(fakeResolver as never, {
          getDocumentGeneration: () => "2",
        });
        if (scenario === "post_consume_drift") {
          if (targetKind === "ref") {
            const origRevalidate = actionTarget.revalidatePointerTarget.bind(actionTarget);
            actionTarget.revalidatePointerTarget = async (...args) => {
              // Execute drift strictly after the grant transitions to "consumed".
              if (isReplay) {
                expect(approvalStore.getStatus(pendingDetails!.approvalId)).toBe("consumed");
                ctrlMode = "found_105";
              }
              return origRevalidate(...args);
            };
          } else {
            const origResolve = actionTarget.resolvePointerTarget.bind(actionTarget);
            actionTarget.resolvePointerTarget = async (...args) => {
              // Execute drift strictly after the grant transitions to "consumed".
              if (isReplay) {
                expect(approvalStore.getStatus(pendingDetails!.approvalId)).toBe("consumed");
                ctrlMode = "found_105";
              }
              return origResolve(...args);
            };
          }
        }
        (h.deps as unknown as Record<string, unknown>).actionTarget = actionTarget;
        (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
        return h;
      };

      // Stage 1: initial request creates APPROVAL_PENDING for unassociated <label> 101.
      const h1 = makeLabelHarness();
      let pendingDetails: { approvalId: string; operationId: string } | undefined;
      try {
        await executeClick(
          h1.ctx,
          h1.deps,
          { tabId: 1, target },
          LEASE,
          makeGateDeps(h1, policyEngine, approvalStore),
        );
      } catch (err) {
        expect(err).toBeInstanceOf(PolicyError);
        const pe = err as PolicyError;
        expect(pe.protocolError.code).toBe("APPROVAL_PENDING");
        pendingDetails = pe.protocolError.details as { approvalId: string; operationId: string };
      }
      expect(pendingDetails).toBeDefined();
      await approvalStore.approve(pendingDetails!.approvalId);

      // Stage 2: replay under the approved continuation.
      isReplay = true;
      if (scenario === "inspect_error") {
        ctrlMode = "error";
      } else if (scenario === "pre_consume_drift") {
        ctrlMode = "found_105";
      }
      const h2 = makeLabelHarness();
      if (scenario === "clean_replay") {
        await executeClick(
          h2.ctx,
          h2.deps,
          { tabId: 1, target },
          LEASE,
          makeGateDeps(h2, policyEngine, approvalStore, pendingDetails),
        );
        expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(true);
      } else if (scenario === "pre_consume_drift") {
        await expect(
          executeClick(
            h2.ctx,
            h2.deps,
            { tabId: 1, target },
            LEASE,
            makeGateDeps(h2, policyEngine, approvalStore, pendingDetails),
          ),
        ).rejects.toMatchObject({
          protocolError: { code: "APPROVAL_INVALIDATED", outcome: "not_started" },
        });
        expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
        expect(approvalStore.getSummaryForClient(pendingDetails!.approvalId, "client-1")?.status).toBe("invalidated");
      } else {
        await expect(
          executeClick(
            h2.ctx,
            h2.deps,
            { tabId: 1, target },
            LEASE,
            makeGateDeps(h2, policyEngine, approvalStore, pendingDetails),
          ),
        ).rejects.toMatchObject({
          protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
        });
        expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
        if (scenario === "inspect_error") {
          expect(approvalStore.getSummaryForClient(pendingDetails!.approvalId, "client-1")?.status).toBe("approved");
        }
      }
    };

    for (const targetKind of ["ref", "coords"] as const) {
      await runScenario(targetKind, "pre_consume_drift");
      await runScenario(targetKind, "post_consume_drift");
      await runScenario(targetKind, "inspect_error");
      await runScenario(targetKind, "clean_replay");
    }
  });

  it("M4-R10: strict-mode executeClick replay enforces container descendant <label> and nested <span> control bindings", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };

    const makeStrictEnv = async () => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: "strict" });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };

    const makeContainerResolver = () => ({
      refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
      getFrameEntry: vi.fn(() => ({
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        allowed: true,
      })),
      getStrictViewport: vi.fn(async () => ({
        viewportWidth: 800,
        viewportHeight: 600,
        pageX: 0,
        pageY: 0,
        devicePixelRatio: 1,
        zoom: 1,
      })),
      pinRefIdentity: vi.fn(() => ({
        ref: "@e1",
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
      })),
      getChildDocRevision: vi.fn(() => 0),
      getSessionIncarnation: vi.fn(() => 1),
      captureAncestorFrameDeps: vi.fn(() => []),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
    });

    const makeGateDeps = (
      h: ReturnType<typeof makeHarness>,
      policyEngine: PolicyEngine,
      approvalStore: ApprovalStore,
      continuation?: { approvalId: string; operationId: string },
    ) => {
      const m4Gate = createM4Gate({
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        requester: { clientSessionId: "client-1" },
        ...(continuation ? { approvalContinuation: continuation } : {}),
        policyEngine,
        approvalStore,
      });
      return {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com/", title: "Demo" },
        attachmentGeneration: "4",
        m4Gate,
      };
    };

    type CtrlState =
      | { kind: "none" }
      | { kind: "found"; backendNodeId: number; inputType: "checkbox" | "password" };

    const makeContainerHarness = (
      leafNodeId: 101 | 104,
      getCtrl: () => CtrlState,
      hooks?: {
        onBeforeResolve?: () => void;
        onBeforeRevalidate?: () => void;
      },
    ) => {
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") return { backendNodeId: leafNodeId, frameId: "root" };
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl") {
              const ctrl = getCtrl();
              if (ctrl.kind === "found") {
                return {
                  node: {
                    backendNodeId: ctrl.backendNodeId,
                    nodeName: "INPUT",
                    attributes: [
                      "id",
                      ctrl.inputType === "password" ? "pw" : "cb",
                      "type",
                      ctrl.inputType,
                    ],
                  },
                };
              }
              return {};
            }
            if (params?.objectId === "obj-lbl-101") {
              return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
            }
            if (params?.backendNodeId === 100) {
              return { node: { backendNodeId: 100, nodeName: "LI", attributes: ["role", "button"] } };
            }
            if (params?.backendNodeId === 104) {
              return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 71 };
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("lbl.control")) {
              const ctrl = getCtrl();
              return ctrl.kind === "found"
                ? { result: { objectId: "obj-ctrl" } }
                : { result: { type: "object", value: null } };
            }
            if (params?.returnByValue === false) {
              return { result: { objectId: "obj-lbl-101" } };
            }
            if (params?.objectId === "obj-101") {
              // revalidatePointerTarget checks pinnedLabel (101) -> leaf (104)
              return { result: { value: { matched: true, targetIsLabel: true } } };
            }
            return {
              result: {
                value: {
                  matched: true,
                  targetIsLabel: false,
                  hasEnclosingLabel: true,
                  enclosingLabelIsLeaf: leafNodeId === 101,
                },
              },
            };
          }
          return {};
        },
      });
      const fakeResolver = makeContainerResolver();
      (h.ctx.scopedCdp as unknown as Record<string, unknown>).getAttachmentGeneration = () => "4";
      const actionTarget = createActionTarget(fakeResolver as never, {
        getDocumentGeneration: () => "2",
      });
      if (hooks?.onBeforeResolve) {
        const origResolve = actionTarget.resolvePointerTarget.bind(actionTarget);
        actionTarget.resolvePointerTarget = async (...args) => {
          hooks.onBeforeResolve!();
          return origResolve(...args);
        };
      }
      if (hooks?.onBeforeRevalidate) {
        const origRevalidate = actionTarget.revalidatePointerTarget.bind(actionTarget);
        actionTarget.revalidatePointerTarget = async (...args) => {
          hooks.onBeforeRevalidate!();
          return origRevalidate(...args);
        };
      }
      (h.deps as unknown as Record<string, unknown>).actionTarget = actionTarget;
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
      return h;
    };

    const runApproveAndReplay = async (
      leafNodeId: 101 | 104,
      initialCtrl: CtrlState,
      replayDriftCtrl: CtrlState | undefined,
      force: boolean,
      driftTiming: "before_resolve" | "before_revalidate" = "before_revalidate",
    ) => {
      const { policyEngine, approvalStore } = await makeStrictEnv();
      const createSpy = vi.spyOn(approvalStore, "createGrant");
      let currentCtrl: CtrlState = initialCtrl;
      const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const;

      const h1 = makeContainerHarness(leafNodeId, () => currentCtrl);
      let pendingDetails: { approvalId: string; operationId: string } | undefined;
      try {
        await executeClick(
          h1.ctx,
          h1.deps,
          { tabId: 1, target, force },
          LEASE,
          makeGateDeps(h1, policyEngine, approvalStore),
        );
      } catch (err) {
        expect(err).toBeInstanceOf(PolicyError);
        const pe = err as PolicyError;
        expect(pe.protocolError.code).toBe("APPROVAL_PENDING");
        pendingDetails = pe.protocolError.details as { approvalId: string; operationId: string };
      }
      expect(pendingDetails).toBeDefined();
      const pendingHumanDetails = approvalStore.getHumanDetails(pendingDetails!.approvalId);
      const pendingBindingTargets = createSpy.mock.calls[0]?.[0]?.binding.resolvedTargets ?? [];
      await approvalStore.approve(pendingDetails!.approvalId);

      const applyDrift = () => {
        if (replayDriftCtrl) {
          expect(approvalStore.getStatus(pendingDetails!.approvalId)).toBe("consumed");
          currentCtrl = replayDriftCtrl;
        }
      };

      const h2 = makeContainerHarness(leafNodeId, () => currentCtrl, {
        ...(driftTiming === "before_resolve" ? { onBeforeResolve: applyDrift } : {}),
        ...(driftTiming === "before_revalidate" ? { onBeforeRevalidate: applyDrift } : {}),
      });
      return {
        pendingHumanDetails,
        pendingBindingTargets,
        h2,
        replay: () =>
          executeClick(
            h2.ctx,
            h2.deps,
            { tabId: 1, target, force },
            LEASE,
            makeGateDeps(h2, policyEngine, approvalStore, pendingDetails),
          ),
      };
    };

    // 1. Container 100, descendant <label> 101, checkbox 102 -> 103 -> STALE_ELEMENT_REF, zero mousePressed.
    {
      const r = await runApproveAndReplay(
        101,
        { kind: "found", backendNodeId: 102, inputType: "checkbox" },
        { kind: "found", backendNodeId: 103, inputType: "checkbox" },
        true,
        "before_revalidate",
      );
      await expect(r.replay()).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }

    // 2. Container 100, descendant <label> 101, absent -> 103 after consumption -> STALE_ELEMENT_REF, zero mousePressed.
    {
      const r = await runApproveAndReplay(
        101,
        { kind: "none" },
        { kind: "found", backendNodeId: 103, inputType: "checkbox" },
        false,
        "before_revalidate",
      );
      await expect(r.replay()).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }

    // 3. Container 100, descendant <label> 101 wrapping <span> 104, checkbox 102 -> 103 -> STALE_ELEMENT_REF, zero mousePressed.
    {
      const r = await runApproveAndReplay(
        104,
        { kind: "found", backendNodeId: 102, inputType: "checkbox" },
        { kind: "found", backendNodeId: 103, inputType: "checkbox" },
        true,
        "before_revalidate",
      );
      await expect(r.replay()).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }

    // 4. Container 100, descendant unassociated <label> 101 (no control) -> clean replay dispatches mousePressed.
    {
      const r = await runApproveAndReplay(101, { kind: "none" }, undefined, false);
      await r.replay();
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(true);
    }

    // 5a. Container 100, descendant <label for="pw"> 101 (password 200) -> non-forced binds sensitive 200 and succeeds after approval, while drift still rejects.
    {
      const r = await runApproveAndReplay(
        101,
        { kind: "found", backendNodeId: 200, inputType: "password" },
        undefined,
        false,
      );
      expect(r.pendingHumanDetails?.sensitiveField).toBe(true);
      expect(r.pendingBindingTargets[0]).toMatchObject({ backendNodeId: 200, sensitive: true });
      await r.replay();
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(true);

      const drifted = await runApproveAndReplay(
        101,
        { kind: "found", backendNodeId: 200, inputType: "password" },
        { kind: "found", backendNodeId: 201, inputType: "password" },
        false,
        "before_revalidate",
      );
      expect(drifted.pendingHumanDetails?.sensitiveField).toBe(true);
      expect(drifted.pendingBindingTargets[0]).toMatchObject({ backendNodeId: 200, sensitive: true });
      await expect(drifted.replay()).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(drifted.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }

    // 5b. Container 100, descendant <label for="pw"> 101 (password 200) -> on-screen force: true binds sensitive 200 and succeeds after approval.
    {
      const r = await runApproveAndReplay(
        101,
        { kind: "found", backendNodeId: 200, inputType: "password" },
        undefined,
        true,
      );
      expect(r.pendingHumanDetails?.sensitiveField).toBe(true);
      expect(r.pendingBindingTargets[0]).toMatchObject({ backendNodeId: 200, sensitive: true });
      await r.replay();
      expect(r.h2.calls.some((c) => c.params.type === "mousePressed")).toBe(true);
    }
  });

  it("M4-R11: non-forced container targets succeed in autonomous, confirm_sensitive, and strict modes for click, hover, and drag", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };

    const makeModeEnv = async (mode: "autonomous" | "confirm_sensitive" | "strict") => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: mode });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };

    const makeContainerHarness = (cfg: {
      containerTag: "LI" | "BUTTON";
      leafId: 101 | 104 | 102;
    }) => {
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.scrollIntoViewIfNeeded") return {};
          if (method === "DOM.getBoxModel") {
            const bid = Number(params?.backendNodeId ?? 100);
            if (bid === 200) {
              return { model: { border: [200, 10, 280, 10, 280, 40, 200, 40] } };
            }
            return { model: { border: [10, 10, 90, 10, 90, 40, 10, 40] } };
          }
          if (method === "DOM.getNodeForLocation") {
            const x = Number(params?.x ?? 50);
            return x >= 200
              ? { backendNodeId: 200, frameId: "root" }
              : { backendNodeId: cfg.leafId, frameId: "root" };
          }
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl") {
              return {
                node: { backendNodeId: 102, nodeName: "INPUT", attributes: ["id", "opt", "type", "checkbox"] },
              };
            }
            if (params?.objectId === "obj-lbl-101") {
              return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "opt"] } };
            }
            if (params?.backendNodeId === 100) {
              return {
                node: {
                  backendNodeId: 100,
                  nodeName: cfg.containerTag,
                  attributes: cfg.containerTag === "LI" ? ["role", "option"] : [],
                },
              };
            }
            if (params?.backendNodeId === 200) {
              return { node: { backendNodeId: 200, nodeName: "DIV", attributes: ["aria-label", "Drop zone"] } };
            }
            if (params?.backendNodeId === 104) {
              return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
            }
            if (params?.backendNodeId === 102) {
              return {
                node: { backendNodeId: 102, nodeName: "INPUT", attributes: ["id", "opt", "type", "checkbox"] },
              };
            }
            return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: ["for", "opt"] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 81 };
          if (method === "DOM.resolveNode") {
            return { object: { objectId: `obj-${String(params?.backendNodeId)}` } };
          }
          if (method === "Runtime.callFunctionOn") {
            const fn = String(params?.functionDeclaration ?? "");
            if (fn.includes("lbl.control")) {
              return { result: { objectId: "obj-ctrl" } };
            }
            if (params?.returnByValue === false) {
              return cfg.leafId !== 102
                ? { result: { objectId: "obj-lbl-101" } }
                : { result: { type: "object", value: null } };
            }
            if (params?.objectId === "obj-101") {
              return { result: { value: { matched: true, targetIsLabel: true } } };
            }
            if (params?.objectId === "obj-200") {
              return { result: { value: { matched: true, targetIsLabel: false } } };
            }
            return {
              result: {
                value: {
                  matched: true,
                  targetIsLabel: false,
                  hasEnclosingLabel: cfg.leafId !== 102,
                  enclosingLabelIsLeaf: cfg.leafId === 101,
                },
              },
            };
          }
          return {};
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        pinRefIdentity: vi.fn((_t: number, _docGen: string, ref: string, _attGen: string) => ({
          ref,
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: "2",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: ref === "@e2" ? 200 : 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      (h.ctx.scopedCdp as unknown as Record<string, unknown>).getAttachmentGeneration = () => "4";
      (h.deps as unknown as Record<string, unknown>).actionTarget = createActionTarget(
        fakeResolver as never,
        { getDocumentGeneration: () => "2" },
      );
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
      return h;
    };

    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const;
    const endTarget = { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" } as const;
    const containers = [
      { containerTag: "LI" as const, leafId: 101 as const },
      { containerTag: "LI" as const, leafId: 104 as const },
      { containerTag: "LI" as const, leafId: 102 as const },
      { containerTag: "BUTTON" as const, leafId: 101 as const },
      { containerTag: "BUTTON" as const, leafId: 104 as const },
      { containerTag: "BUTTON" as const, leafId: 102 as const },
    ];

    for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
      for (const actionKind of ["click", "hover", "drag"] as const) {
        for (const cfg of containers) {
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const runAction = (
            h: ReturnType<typeof makeContainerHarness>,
            continuation?: { approvalId: string; operationId: string },
          ) => {
            const helpers = {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({
                profileId: "prof_1",
                browserSessionId: "bsess_1",
                requester: { clientSessionId: "client-1" },
                ...(continuation ? { approvalContinuation: continuation } : {}),
                policyEngine,
                approvalStore,
              }),
            };
            if (actionKind === "click") {
              return executeClick(h.ctx, h.deps, { tabId: 1, target }, LEASE, helpers);
            }
            if (actionKind === "hover") {
              return executePointer(
                h.ctx,
                h.deps,
                { tabId: 1, action: "hover", target },
                LEASE,
                helpers,
              );
            }
            return executePointer(
              h.ctx,
              h.deps,
              { tabId: 1, action: "drag", target, endTarget, steps: 2 },
              LEASE,
              helpers,
            );
          };

          const expectedEvent = actionKind === "hover" ? "mouseMoved" : "mousePressed";
          if (mode === "strict") {
            const h1 = makeContainerHarness(cfg);
            let pending: { approvalId: string; operationId: string } | undefined;
            try {
              await runAction(h1);
            } catch (err) {
              expect(err).toBeInstanceOf(PolicyError);
              const pe = err as PolicyError;
              expect(pe.protocolError.code).toBe("APPROVAL_PENDING");
              pending = pe.protocolError.details as { approvalId: string; operationId: string };
            }
            expect(pending).toBeDefined();
            await approvalStore.approve(pending!.approvalId);
            const h2 = makeContainerHarness(cfg);
            await runAction(h2, pending);
            expect(h2.calls.some((c) => c.params.type === expectedEvent)).toBe(true);
          } else {
            const h = makeContainerHarness(cfg);
            await runAction(h);
            expect(h.calls.some((c) => c.params.type === expectedEvent)).toBe(true);
          }
        }
      }
    }
  });

  it("M4-R11: offscreen container refs do not scroll before gate and reject sensitive escalation or strict continuation across click, hover, and drag", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };
    const makeModeEnv = async (mode: "autonomous" | "confirm_sensitive" | "strict") => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: mode });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const;
    const endTarget = { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" } as const;
    const startInspect = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label: "Option row",
      origin: "https://example.com",
    };
    const endInspect = {
      ...startInspect,
      backendNodeId: 200,
      label: "Drop zone",
    };
    const scrolledNonSens: ValidatedRecipient = {
      ...makeRecipient(50, 25, 104),
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      associatedControlBackendNodeId: 102,
      tagName: "span",
      sensitive: false,
    };
    const scrolledSens: ValidatedRecipient = {
      ...makeRecipient(50, 25, 101),
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      associatedControlBackendNodeId: 200,
      tagName: "label",
      sensitive: true,
    };
    const endRecipient: ValidatedRecipient = { ...makeRecipient(240, 25, 200), sensitive: false };

    for (const actionKind of ["click", "hover", "drag"] as const) {
      // Non-sensitive offscreen container succeeds in autonomous and confirm_sensitive without scrolling before gate.
      for (const mode of ["autonomous", "confirm_sensitive"] as const) {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const events: string[] = [];
        let scrolled = false;
        const h = makeHarness();
        h.actionTarget.resolvePointerTarget = vi.fn(
          async (_t: number, _d: string, tgt: { ref?: string }, opts: { allowScroll?: boolean } = {}) => {
            if (tgt.ref === "@e2") {
              return { ...makeRecipient(240, scrolled ? 100 : 300, 200), sensitive: false };
            }
            events.push(`resolve:scroll=${String(Boolean(opts.allowScroll))}`);
            if (!opts.allowScroll) {
              throw new PolicyError(
                makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
              );
            }
            scrolled = true;
            return scrolledNonSens;
          },
        );
        h.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec) => {
          if (rec.backendNodeId === 200) {
            const expectedY = scrolled ? 100 : 300;
            if (rec.point?.y !== expectedY) {
              throw new PolicyError(
                makeProtocolError("STALE_ELEMENT_REF", "Destination shifted after scroll", "unknown", true),
              );
            }
          }
          return rec;
        });
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
          async (_t: number, tgt: { ref?: string }) => {
            if (tgt.ref === "@e1") events.push("inspect");
            return tgt.ref === "@e2" ? endInspect : startInspect;
          },
        );
        const m4Gate = createM4Gate({
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          requester: { clientSessionId: "client-1" },
          policyEngine,
          approvalStore,
        });
        const origCheck = m4Gate.checkOrConsume.bind(m4Gate);
        m4Gate.checkOrConsume = async (input) => {
          events.push("gate");
          return origCheck(input);
        };
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate,
        };
        await (actionKind === "click"
          ? executeClick(h.ctx, h.deps, { tabId: 1, target }, LEASE, helpers)
          : actionKind === "hover"
            ? executePointer(h.ctx, h.deps, { tabId: 1, action: "hover", target }, LEASE, helpers)
            : executePointer(h.ctx, h.deps, { tabId: 1, action: "drag", target, endTarget, steps: 2 }, LEASE, helpers));
        expect(events).toEqual(["resolve:scroll=false", "inspect", "gate", "resolve:scroll=true"]);
        if (actionKind === "drag") {
          const release = h.calls.find((c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mouseReleased");
          expect(release?.params.y).toBe(100);
        }
      }

      // Sensitive escalation rejects with ACTION_DENIED_BY_POLICY and zero mouse events.
      {
        const { policyEngine, approvalStore } = await makeModeEnv("autonomous");
        const h = makeHarness();
        h.actionTarget.resolvePointerTarget = vi.fn(
          async (_t: number, _d: string, tgt: { ref?: string }, opts: { allowScroll?: boolean } = {}) => {
            if (tgt.ref === "@e2") return endRecipient;
            if (!opts.allowScroll) {
              throw new PolicyError(
                makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
              );
            }
            return scrolledSens;
          },
        );
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
          async (_t: number, tgt: { ref?: string }) => (tgt.ref === "@e2" ? endInspect : startInspect),
        );
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            policyEngine,
            approvalStore,
          }),
        };
        await expect(
          actionKind === "click"
            ? executeClick(h.ctx, h.deps, { tabId: 1, target }, LEASE, helpers)
            : actionKind === "hover"
              ? executePointer(h.ctx, h.deps, { tabId: 1, action: "hover", target }, LEASE, helpers)
              : executePointer(h.ctx, h.deps, { tabId: 1, action: "drag", target, endTarget, steps: 2 }, LEASE, helpers),
        ).rejects.toMatchObject({
          protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "not_started" },
        });
        expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
      }

      // Strict continuation rejects container -> label control mismatch with STALE_ELEMENT_REF and zero mouse events.
      {
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        const makeStrictHarness = () => {
          const h = makeHarness();
          h.actionTarget.resolvePointerTarget = vi.fn(
            async (_t: number, _d: string, tgt: { ref?: string }, opts: { allowScroll?: boolean } = {}) => {
              if (tgt.ref === "@e2") return endRecipient;
              if (!opts.allowScroll) {
                throw new PolicyError(
                  makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
                );
              }
              return scrolledNonSens;
            },
          );
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
            async (_t: number, tgt: { ref?: string }) => (tgt.ref === "@e2" ? endInspect : startInspect),
          );
          return h;
        };
        const h1 = makeStrictHarness();
        let pending: { approvalId: string; operationId: string } | undefined;
        try {
          const helpers1 = {
            heldInputs: h1.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              policyEngine,
              approvalStore,
            }),
          };
          await (actionKind === "click"
            ? executeClick(h1.ctx, h1.deps, { tabId: 1, target }, LEASE, helpers1)
            : actionKind === "hover"
              ? executePointer(h1.ctx, h1.deps, { tabId: 1, action: "hover", target }, LEASE, helpers1)
              : executePointer(h1.ctx, h1.deps, { tabId: 1, action: "drag", target, endTarget, steps: 2 }, LEASE, helpers1));
        } catch (err) {
          expect(err).toBeInstanceOf(PolicyError);
          pending = (err as PolicyError).protocolError.details as {
            approvalId: string;
            operationId: string;
          };
        }
        expect(pending).toBeDefined();
        await approvalStore.approve(pending!.approvalId);
        const h2 = makeStrictHarness();
        const helpers2 = {
          heldInputs: h2.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            approvalContinuation: pending!,
            policyEngine,
            approvalStore,
          }),
        };
        await expect(
          actionKind === "click"
            ? executeClick(h2.ctx, h2.deps, { tabId: 1, target }, LEASE, helpers2)
            : actionKind === "hover"
              ? executePointer(h2.ctx, h2.deps, { tabId: 1, action: "hover", target }, LEASE, helpers2)
              : executePointer(h2.ctx, h2.deps, { tabId: 1, action: "drag", target, endTarget, steps: 2 }, LEASE, helpers2),
        ).rejects.toMatchObject({
          protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
        });
        expect(h2.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
      }
    }
  });

  it("M4-R11: strict coordinate click on <span> inside <label> rejects control drift", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };
    const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
    await settingsStore.ensureInit();
    await settingsStore.update({ autonomyMode: "strict" });
    const policyEngine = new PolicyEngine({
      settingsStore,
      ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
    });
    const approvalStore = new ApprovalStore({
      storage: createMemoryStorage(),
      now: () => 2_000_000,
    });
    await approvalStore.ensureInit();

    let currentCtrlId = 102;
    const target = { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "2" } as const;
    const makeCoordHarness = () => {
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.getNodeForLocation") return { backendNodeId: 104, frameId: "root" };
          if (method === "DOM.describeNode") {
            if (params?.objectId === "obj-ctrl") {
              return {
                node: {
                  backendNodeId: currentCtrlId,
                  nodeName: "INPUT",
                  attributes: ["id", "opt", "type", "checkbox"],
                },
              };
            }
            if (params?.objectId === "obj-lbl-101") {
              return { node: { backendNodeId: 101, nodeName: "LABEL", attributes: [] } };
            }
            return { node: { backendNodeId: 104, nodeName: "SPAN", attributes: [] } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 91 };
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
            return {
              result: {
                value: { matched: true, targetIsLabel: false, hasEnclosingLabel: true, enclosingLabelIsLeaf: false },
              },
            };
          }
          return {};
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      (h.ctx.scopedCdp as unknown as Record<string, unknown>).getAttachmentGeneration = () => "4";
      (h.deps as unknown as Record<string, unknown>).actionTarget = createActionTarget(
        fakeResolver as never,
        { getDocumentGeneration: () => "2" },
      );
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
      return h;
    };

    const h1 = makeCoordHarness();
    let pending: { approvalId: string; operationId: string } | undefined;
    try {
      await executeClick(h1.ctx, h1.deps, { tabId: 1, target }, LEASE, {
        heldInputs: h1.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com/", title: "Demo" },
        attachmentGeneration: "4",
        m4Gate: createM4Gate({
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          requester: { clientSessionId: "client-1" },
          policyEngine,
          approvalStore,
        }),
      });
    } catch (err) {
      expect(err).toBeInstanceOf(PolicyError);
      pending = (err as PolicyError).protocolError.details as {
        approvalId: string;
        operationId: string;
      };
    }
    expect(pending).toBeDefined();
    await approvalStore.approve(pending!.approvalId);

    // Retarget enclosing label's control from 102 -> 103 before replay.
    currentCtrlId = 103;
    const h2 = makeCoordHarness();
    await expect(
      executeClick(h2.ctx, h2.deps, { tabId: 1, target }, LEASE, {
        heldInputs: h2.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com/", title: "Demo" },
        attachmentGeneration: "4",
        m4Gate: createM4Gate({
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          requester: { clientSessionId: "client-1" },
          approvalContinuation: pending!,
          policyEngine,
          approvalStore,
        }),
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "APPROVAL_INVALIDATED", outcome: "not_started" },
    });
    expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
  });

  it("M4-R12: pre-input fresh verification blocks cached click drift, hover-with-modifiers drift, and drag destination scroll/drift with zero premature input", async () => {
    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };
    const makeGate = async () => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: "autonomous" });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return createM4Gate({
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        requester: { clientSessionId: "client-1" },
        policyEngine,
        approvalStore,
      });
    };
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const;
    const endTarget = { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" } as const;

    // 1. Cached click drift during gate emits 0 mouseMoved and 0 keyDown (outcome: not_started).
    {
      const h = makeHarness();
      h.actionTarget.resolvePointerTarget = vi.fn(async () => makeRecipient(50, 25, 100));
      h.actionTarget.revalidatePointerTarget = vi.fn(async () => makeRecipient(50, 25, 999));
      await expect(
        executeClick(
          h.ctx,
          h.deps,
          { tabId: 1, target, modifiers: ["control"] },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: await makeGate(),
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
      expect(h.calls.filter((c) => c.method === "Input.dispatchKeyEvent")).toHaveLength(0);
    }

    // 2. Hover with modifiers drifting during gate emits 0 keyDown and 0 mouseMoved (outcome: not_started).
    {
      const h = makeHarness();
      h.actionTarget.resolvePointerTarget = vi.fn(async () => makeRecipient(50, 25, 100));
      h.actionTarget.revalidatePointerTarget = vi.fn(async () => makeRecipient(50, 25, 999));
      await expect(
        executePointer(
          h.ctx,
          h.deps,
          { tabId: 1, action: "hover", target, modifiers: ["control"] },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: await makeGate(),
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.filter((c) => c.method === "Input.dispatchKeyEvent")).toHaveLength(0);
      expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);
    }

    // 3. Offscreen-start drag whose destination scrolls offscreen fails pre-dispatch (not_started, 0 mousePressed).
    {
      let scrolled = false;
      const h = makeHarness();
      h.actionTarget.resolvePointerTarget = vi.fn(
        async (_t: number, _d: string, tgt: { ref?: string }, opts: { allowScroll?: boolean } = {}) => {
          if (tgt.ref === "@e2") {
            if (scrolled) {
              throw new PolicyError(
                makeProtocolError("ELEMENT_NOT_VISIBLE", "Scrolled out of view", "not_started", true),
              );
            }
            return makeRecipient(240, 300, 200);
          }
          if (!opts.allowScroll) {
            throw new PolicyError(
              makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen start", "not_started", true),
            );
          }
          scrolled = true;
          return makeRecipient(50, 25, 100);
        },
      );
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 100,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Start",
        origin: "https://example.com",
      }));
      await expect(
        executePointer(
          h.ctx,
          h.deps,
          { tabId: 1, action: "drag", target, endTarget, steps: 2 },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: await makeGate(),
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "ELEMENT_NOT_VISIBLE", outcome: "not_started" },
      });
      expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }

    // 4. On-screen-start drag with end-target drift during gate fails pre-dispatch (not_started, 0 mousePressed).
    {
      const h = makeHarness();
      h.actionTarget.resolvePointerTarget = vi.fn(async (_t: number, _d: string, tgt: { ref?: string }) =>
        tgt.ref === "@e2" ? makeRecipient(240, 200, 200) : makeRecipient(50, 25, 100),
      );
      h.actionTarget.revalidatePointerTarget = vi.fn(async (_t: number, rec: ValidatedRecipient) =>
        rec.backendNodeId === 200 ? makeRecipient(240, 200, 999) : rec,
      );
      await expect(
        executePointer(
          h.ctx,
          h.deps,
          { tabId: 1, action: "drag", target, endTarget, steps: 2 },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: await makeGate(),
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
    }
  });

  it("M4-R12: table-driven fake-DOM matrix with real createActionTarget, real page JS via vm, real M4 gate, and real action executors", async () => {
    interface FakeNode {
      backendNodeId: number;
      nodeType: number;
      tagName?: string;
      nodeName: string;
      nodeValue?: string;
      attrs: Record<string, string>;
      parentNode: FakeNode | null;
      children: FakeNode[];
      childNodes: FakeNode[];
      rect: { x: number; y: number; width: number; height: number };
      value?: string;
      checked?: boolean;
      disabled?: boolean;
      readOnly?: boolean;
      contentEditableAttr?: string;
      get id(): string;
      get type(): string;
      get htmlFor(): string;
      get control(): FakeNode | null;
      get isContentEditable(): boolean;
      get contentEditable(): string;
      get textContent(): string;
      get innerText(): string;
      getAttribute(name: string): string | null;
      hasAttribute(name: string): boolean;
      getRootNode(): { getElementById(id: string): FakeNode | null };
      contains(other: FakeNode | null): boolean;
      getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number; x: number; y: number };
      scrollIntoView(): void;
      focus(): void;
    }

    const LABELABLE = new Set(["BUTTON", "INPUT", "METER", "OUTPUT", "PROGRESS", "SELECT", "TEXTAREA"]);

    function createFakeDom() {
      const byId = new Map<number, FakeNode>();
      const getElementById = (id: string): FakeNode | null => {
        for (const n of byId.values()) {
          if (n.nodeType === 1 && n.attrs.id === id) return n;
        }
        return null;
      };
      const docRoot = {
        activeElement: null as FakeNode | null,
        getElementById,
        createRange: () => ({ setStart() {}, setEnd() {}, toString: () => "" }),
        body: null as unknown as FakeNode,
        documentElement: null as unknown as FakeNode,
        scrollingElement: null as unknown as FakeNode,
      };

      const makeNode = (
        backendNodeId: number,
        tagName: string,
        opts: {
          attrs?: Record<string, string>;
          rect?: { x: number; y: number; width: number; height: number };
          children?: FakeNode[];
          text?: string;
        } = {},
      ): FakeNode => {
        const upper = tagName.toUpperCase();
        const node: FakeNode = {
          backendNodeId,
          nodeType: 1,
          tagName: upper,
          nodeName: upper,
          attrs: { ...(opts.attrs ?? {}) },
          parentNode: null,
          children: [],
          get childNodes() {
            return node.children;
          },
          rect: opts.rect ?? { x: 10, y: 10, width: 120, height: 32 },
          value: opts.attrs?.value ?? "",
          checked: false,
          disabled: "disabled" in (opts.attrs ?? {}),
          readOnly: "readonly" in (opts.attrs ?? {}),
          contentEditableAttr: opts.attrs?.contenteditable,
          get id() {
            return node.attrs.id ?? "";
          },
          get type() {
            return (node.attrs.type ?? "").toLowerCase();
          },
          get htmlFor() {
            return node.attrs.for ?? "";
          },
          get control(): FakeNode | null {
            if (node.tagName !== "LABEL") return null;
            if (node.htmlFor) {
              const target = docRoot.getElementById(node.htmlFor);
              if (target && LABELABLE.has(target.tagName ?? "") && target.type !== "hidden") {
                return target;
              }
              return null;
            }
            const findDescendant = (cur: FakeNode): FakeNode | null => {
              for (const ch of cur.children) {
                if (ch.nodeType === 1 && LABELABLE.has(ch.tagName ?? "") && ch.type !== "hidden") {
                  return ch;
                }
                const nested = findDescendant(ch);
                if (nested) return nested;
              }
              return null;
            };
            return findDescendant(node);
          },
          get isContentEditable() {
            let cur: FakeNode | null = node;
            while (cur) {
              if (cur.contentEditableAttr === "true" || cur.contentEditableAttr === "") return true;
              if (cur.contentEditableAttr === "false") return false;
              cur = cur.parentNode;
            }
            return false;
          },
          get contentEditable() {
            return node.contentEditableAttr ?? "inherit";
          },
          get textContent() {
            return node.children
              .map((ch) => (ch.nodeType === 3 ? ch.nodeValue ?? "" : ch.textContent))
              .join("");
          },
          get innerText() {
            return node.textContent;
          },
          getAttribute(name: string) {
            const key = name.toLowerCase();
            return key in node.attrs ? node.attrs[key]! : null;
          },
          hasAttribute(name: string) {
            return name.toLowerCase() in node.attrs;
          },
          getRootNode() {
            return docRoot;
          },
          contains(other: FakeNode | null) {
            let cur = other;
            while (cur) {
              if (cur === node) return true;
              cur = cur.parentNode;
            }
            return false;
          },
          getBoundingClientRect() {
            const r = node.rect;
            return {
              x: r.x,
              y: r.y,
              left: r.x,
              top: r.y,
              right: r.x + r.width,
              bottom: r.y + r.height,
              width: r.width,
              height: r.height,
            };
          },
          scrollIntoView() {},
          focus() {
            let cur: FakeNode | null = node;
            while (cur) {
              if (cur.tagName === "LABEL" && cur.control) {
                docRoot.activeElement = cur.control;
                return;
              }
              const focusable =
                cur.tagName === "INPUT" ||
                cur.tagName === "TEXTAREA" ||
                cur.tagName === "SELECT" ||
                cur.tagName === "BUTTON" ||
                cur.hasAttribute("tabindex") ||
                cur.contentEditableAttr === "true";
              if (focusable) {
                docRoot.activeElement = cur;
                return;
              }
              cur = cur.parentNode;
            }
          },
        };
        byId.set(backendNodeId, node);
        for (const ch of opts.children ?? []) {
          ch.parentNode = node;
          node.children.push(ch);
        }
        if (opts.text) {
          const textNode: FakeNode = {
            ...node,
            backendNodeId: -(backendNodeId * 100 + node.children.length + 1),
            nodeType: 3,
            tagName: undefined,
            nodeName: "#text",
            nodeValue: opts.text,
            attrs: {},
            parentNode: node,
            children: [],
          get childNodes() {
            return node.children;
          },
          };
          node.children.push(textNode);
        }
        return node;
      };

      const html = makeNode(1, "HTML", { rect: { x: 0, y: 0, width: 800, height: 600 } });
      const body = makeNode(2, "BODY", { rect: { x: 0, y: 0, width: 800, height: 600 } });
      body.parentNode = html;
      html.children.push(body);

      docRoot.activeElement = body;
      docRoot.body = body;
      docRoot.documentElement = html;
      docRoot.scrollingElement = html;

      const mount = (node: FakeNode) => {
        node.parentNode = body;
        body.children.push(node);
        return node;
      };

      return {
        byId,
        docRoot,
        makeNode,
        mount,
        describe(node: FakeNode, depth = 0) {
          const attributes: string[] = [];
          for (const [k, v] of Object.entries(node.attrs)) attributes.push(k, v);
          const out: Record<string, unknown> = {
            backendNodeId: node.backendNodeId,
            nodeType: node.nodeType,
            nodeName: node.nodeName,
            attributes,
          };
          if (depth > 0) {
            out.children = node.children.map((ch) =>
              ch.nodeType === 3
                ? { nodeType: 3, nodeValue: ch.nodeValue ?? "" }
                : { backendNodeId: ch.backendNodeId, nodeType: 1, nodeName: ch.nodeName, attributes: Object.entries(ch.attrs).flat() },
            );
          }
          return { node: out };
        },
        quadFor(node: FakeNode) {
          const r = node.rect;
          return [r.x, r.y, r.x + r.width, r.y, r.x + r.width, r.y + r.height, r.x, r.y + r.height];
        },
        evalInVm(thisNode: FakeNode, fnDecl: string, args: unknown[] = []) {
          const fakeRange = {
            startContainer: thisNode,
            endContainer: thisNode,
            commonAncestorContainer: thisNode,
            collapsed: false,
            startOffset: 0,
            endOffset: thisNode.children.length,
          };
          const fakeSel = {
            rangeCount: 1,
            isCollapsed: false,
            anchorNode: thisNode,
            focusNode: thisNode,
            getRangeAt: () => fakeRange,
            containsNode: (n: FakeNode) => thisNode.contains(n),
            toString: () => thisNode.textContent,
          };
          const sandbox = {
            document: docRoot,
            window: {
              getComputedStyle: () => ({ visibility: "visible", display: "block", pointerEvents: "auto" }),
              getSelection: () => fakeSel,
            },
            Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_FRAGMENT_NODE: 11 },
            getComputedStyle: () => ({ visibility: "visible", display: "block", pointerEvents: "auto" }),
            getSelection: () => fakeSel,
            __fn: undefined as ((...a: unknown[]) => unknown) | undefined,
            __this: thisNode,
            __args: args,
          };
          vm.createContext(sandbox);
          return vm.runInContext(`(${fnDecl}).apply(__this, __args)`, sandbox);
        },
      };
    }

    const createMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
          const out: Record<string, unknown> = {};
          for (const k of list) {
            if (data.has(k)) out[k] = structuredClone(data.get(k));
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) {
            data.set(k, structuredClone(v));
          }
        },
      };
    };

    const makeModeEnv = async (mode: "autonomous" | "confirm_sensitive" | "strict") => {
      const settingsStore = new SettingsStore({ storage: createMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: mode });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage: createMemoryStorage(),
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };

    const makeRealHarness = (
      dom: ReturnType<typeof createFakeDom>,
      refs: Record<string, number>,
      hitAtPoint: (x: number, y: number) => FakeNode,
      opts: { onFocusAfterClick?: (clicked: FakeNode) => void } = {},
    ) => {
      const objMap = new Map<string, FakeNode>();
      let nextObjId = 1;
      const toObjId = (n: FakeNode) => {
        const id = `vm-obj-${nextObjId++}`;
        objMap.set(id, n);
        return id;
      };
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.getBoxModel") {
            const node = dom.byId.get(Number(params.backendNodeId));
            if (!node) return {};
            const q = dom.quadFor(node);
            return { model: { content: q, padding: q, border: q, margin: q, width: node.rect.width, height: node.rect.height } };
          }
          if (method === "DOM.getNodeForLocation") {
            const node = hitAtPoint(Number(params.x), Number(params.y));
            return { backendNodeId: node.backendNodeId, frameId: "root" };
          }
          if (method === "DOM.describeNode") {
            const node = params.objectId
              ? objMap.get(String(params.objectId))
              : dom.byId.get(Number(params.backendNodeId));
            if (!node) return {};
            return dom.describe(node, Number(params.depth ?? 0));
          }
          if (method === "DOM.resolveNode") {
            const node = dom.byId.get(Number(params.backendNodeId));
            if (!node) return {};
            return { object: { objectId: toObjId(node) } };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
          if (method === "Runtime.releaseObject") {
            objMap.delete(String(params.objectId));
            return {};
          }
          if (method === "Runtime.evaluate") {
            const expr = String(params.expression ?? "");
            if (expr.includes("activeElement")) {
              const active = dom.docRoot.activeElement ?? dom.docRoot.body;
              return { result: { objectId: toObjId(active) } };
            }
            return { result: { value: undefined } };
          }
          if (method === "Runtime.callFunctionOn") {
            const thisNode = objMap.get(String(params.objectId));
            if (!thisNode) return { result: { type: "object", value: null } };
            const args = ((params.arguments as Array<{ objectId?: string; value?: unknown }> | undefined) ?? []).map((a) =>
              a.objectId ? objMap.get(a.objectId) : a.value,
            );
            const raw = dom.evalInVm(thisNode, String(params.functionDeclaration ?? ""), args);
            if (params.returnByValue === false) {
              if (raw && typeof raw === "object" && "backendNodeId" in (raw as FakeNode)) {
                return { result: { objectId: toObjId(raw as FakeNode) } };
              }
              if (raw === null || raw === undefined) {
                return { result: { type: "object", subtype: "null", value: null } };
              }
              return { result: { type: typeof raw, value: raw } };
            }
            return { result: { value: raw } };
          }
          if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
            const hit = hitAtPoint(Number(params.x), Number(params.y));
            if (opts.onFocusAfterClick) {
              opts.onFocusAfterClick(hit);
            } else {
              hit.focus();
            }
          }
          return {};
        },
      });
      const fakeResolver = {
        refreshFrameTreeForAction: vi.fn(async () => ({ frameId: "root" })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: "https://example.com/",
          origin: "https://example.com",
          allowed: true,
        })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        pinRefIdentity: vi.fn((_t: number, _docGen: string, ref: string, _attGen: string) => ({
          ref,
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: "2",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://example.com",
          backendNodeId: refs[ref] ?? 100,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        getChildDocRevision: vi.fn(() => 0),
        getSessionIncarnation: vi.fn(() => 1),
        captureAncestorFrameDeps: vi.fn(() => []),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        projectBoxToRoot: vi.fn(async (_t: number, _f: string, box: unknown) => box),
      };
      (h.ctx.scopedCdp as unknown as Record<string, unknown>).getAttachmentGeneration = () => "4";
      (h.deps as unknown as Record<string, unknown>).actionTarget = createActionTarget(
        fakeResolver as never,
        { getDocumentGeneration: () => "2" },
      );
      (h.deps as unknown as Record<string, unknown>).targetResolver = fakeResolver;
      return h;
    };

    const refTarget = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } as const;
    const endTarget = { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" } as const;

    const runWithStrictPrompt = async (
      approvalStore: ApprovalStore,
      run: (continuation?: { approvalId: string; operationId: string }) => Promise<unknown>,
    ): Promise<string> => {
      let pending: { approvalId: string; operationId: string } | undefined;
      try {
        await run();
      } catch (err) {
        expect(err).toBeInstanceOf(PolicyError);
        expect((err as PolicyError).protocolError.code).toBe("APPROVAL_PENDING");
        pending = (err as PolicyError).protocolError.details as { approvalId: string; operationId: string };
      }
      expect(pending).toBeDefined();
      const record = approvalStore.listPendingForUi().find((g) => g.approvalId === pending!.approvalId);
      const description = record?.actionDescription ?? "";
      await approvalStore.approve(pending!.approvalId);
      await run(pending);
      return description;
    };

    // Case 1: <button aria-label="Delete account"><svg/></button>
    // Strict prompt contains "Delete account" (NOT "svg"), icon re-render still matches, Control+Enter works.
    {
      const dom = createFakeDom();
      let iconNode = dom.makeNode(104, "SVG", { rect: { x: 20, y: 20, width: 20, height: 20 } });
      const btn = dom.mount(
        dom.makeNode(100, "BUTTON", {
          attrs: { "aria-label": "Delete account" },
          rect: { x: 10, y: 10, width: 80, height: 40 },
          children: [iconNode],
        }),
      );
      const hitBtn = () => iconNode;
      {
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        let pending: { approvalId: string; operationId: string } | undefined;
        const h1 = makeRealHarness(dom, { "@e1": 100 }, hitBtn);
        try {
          await executeClick(h1.ctx, h1.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h1.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
          });
        } catch (err) {
          pending = (err as PolicyError).protocolError.details as { approvalId: string; operationId: string };
        }
        expect(pending).toBeDefined();
        const prompt = approvalStore.listPendingForUi().find((g) => g.approvalId === pending!.approvalId)?.actionDescription ?? "";
        expect(prompt).toContain("Delete account");
        expect(prompt.toLowerCase()).not.toContain("svg");
        await approvalStore.approve(pending!.approvalId);

        // Re-render icon child (104 -> 105) before replay.
        const newIcon = dom.makeNode(105, "SVG", { rect: { x: 20, y: 20, width: 20, height: 20 } });
        newIcon.parentNode = btn;
        btn.children = [newIcon];
        iconNode = newIcon;

        const h2 = makeRealHarness(dom, { "@e1": 100 }, hitBtn);
        await executeClick(h2.ctx, h2.deps, { tabId: 1, target: refTarget }, LEASE, {
          heldInputs: h2.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, approvalContinuation: pending, policyEngine, approvalStore }),
        });
        expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(true);
      }
      // Control+Enter on icon button works across all 3 modes.
      for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const run = (cont?: { approvalId: string; operationId: string }) => {
          const h = makeRealHarness(dom, { "@e1": 100 }, hitBtn);
          return executePressKey(h.ctx, h.deps, { tabId: 1, target: refTarget, key: "Enter", modifiers: ["control"] }, LEASE, {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
          });
        };
        if (mode === "strict") {
          const prompt = await runWithStrictPrompt(approvalStore, run);
          expect(prompt).toContain("Delete account");
        } else {
          await run();
        }
      }
    }

    // Case 2: <label><input type="checkbox" aria-label="newsletter"><button>Delete account</button></label>
    // Clicking button prompts "Delete account" (NOT "newsletter"); coord swap from label text to button rejected.
    {
      const dom = createFakeDom();
      const cb = dom.makeNode(102, "INPUT", { attrs: { type: "checkbox", "aria-label": "newsletter" }, rect: { x: 12, y: 12, width: 16, height: 16 } });
      const delBtn = dom.makeNode(103, "BUTTON", { rect: { x: 40, y: 10, width: 100, height: 32 }, text: "Delete account" });
      const lbl = dom.mount(dom.makeNode(101, "LABEL", { rect: { x: 10, y: 10, width: 150, height: 32 }, children: [cb, delBtn] }));
      {
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        const prompt = await runWithStrictPrompt(approvalStore, (cont) => {
          const h = makeRealHarness(dom, { "@e1": 103 }, () => delBtn);
          return executeClick(h.ctx, h.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
          });
        });
        expect(prompt).toContain("Delete account");
        expect(prompt.toLowerCase()).not.toContain("newsletter");
      }
      // Coord swap from label text (binds checkbox 102) to button (103) is rejected.
      {
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        const coordTarget = { type: "coords", x: 30, y: 20, expectedDocumentGeneration: "2" } as const;
        let pending: { approvalId: string; operationId: string } | undefined;
        const h1 = makeRealHarness(dom, {}, () => lbl);
        try {
          await executeClick(h1.ctx, h1.deps, { tabId: 1, target: coordTarget }, LEASE, {
            heldInputs: h1.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
          });
        } catch (err) {
          pending = (err as PolicyError).protocolError.details as { approvalId: string; operationId: string };
        }
        expect(pending).toBeDefined();
        await approvalStore.approve(pending!.approvalId);
        const h2 = makeRealHarness(dom, {}, () => delBtn);
        await expect(
          executeClick(h2.ctx, h2.deps, { tabId: 1, target: coordTarget }, LEASE, {
            heldInputs: h2.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, approvalContinuation: pending, policyEngine, approvalStore }),
          }),
        ).rejects.toMatchObject({ protocolError: { outcome: "not_started" } });
        expect(h2.calls.some((c) => c.params.type === "mousePressed")).toBe(false);
      }
    }

    // Case 3: <label><input type="radio"><input type="text"></label>
    // type with submit succeeds in autonomous, confirm_sensitive, and strict modes.
    {
      const dom = createFakeDom();
      const radio = dom.makeNode(102, "INPUT", { attrs: { type: "radio" }, rect: { x: 12, y: 12, width: 16, height: 16 } });
      const textInput = dom.makeNode(103, "INPUT", { attrs: { type: "text", "aria-label": "Other" }, rect: { x: 36, y: 10, width: 100, height: 28 } });
      dom.mount(dom.makeNode(101, "LABEL", { rect: { x: 10, y: 10, width: 140, height: 32 }, children: [radio, textInput] }));
      for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const run = (cont?: { approvalId: string; operationId: string }) => {
          const h = makeRealHarness(dom, { "@e1": 103 }, () => textInput);
          return executeType(h.ctx, h.deps, { tabId: 1, target: refTarget, text: "hi", submit: true }, LEASE, {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
          });
        };
        if (mode === "strict") {
          const prompt = await runWithStrictPrompt(approvalStore, run);
          expect(prompt).toContain("Other");
        } else {
          await run();
        }
      }
    }

    // Case 4: <li role="option"><label><input type="checkbox"><span>Opt</span></label></li>
    // and <li role="option"><label><input type="text"><span>Name</span></label></li>
    // click/hover/drag/type/press_key across all 3 modes; focus stuck on container rejected; control drift rejected.
    {
      const setupCheckboxOption = () => {
        const dom = createFakeDom();
        const cb = dom.makeNode(102, "INPUT", { attrs: { type: "checkbox", "aria-label": "Opt" }, rect: { x: 12, y: 12, width: 16, height: 16 } });
        const sp = dom.makeNode(104, "SPAN", { rect: { x: 34, y: 12, width: 50, height: 20 }, text: "Opt" });
        const lbl = dom.makeNode(101, "LABEL", { rect: { x: 10, y: 10, width: 90, height: 28 }, children: [cb, sp] });
        const li = dom.mount(dom.makeNode(100, "LI", { attrs: { role: "option" }, rect: { x: 10, y: 10, width: 100, height: 32 }, children: [lbl] }));
        const drop = dom.mount(dom.makeNode(200, "DIV", { rect: { x: 220, y: 10, width: 80, height: 32 }, text: "Drop" }));
        return { dom, cb, sp, lbl, li, drop };
      };
      for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
        for (const actionKind of ["click", "hover", "drag"] as const) {
          const { dom, sp, drop } = setupCheckboxOption();
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const hit = (x: number) => (x >= 200 ? drop : sp);
          const run = (cont?: { approvalId: string; operationId: string }) => {
            const h = makeRealHarness(dom, { "@e1": 100, "@e2": 200 }, hit);
            const helpers = {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
            };
            if (actionKind === "click") return executeClick(h.ctx, h.deps, { tabId: 1, target: refTarget }, LEASE, helpers);
            if (actionKind === "hover") return executePointer(h.ctx, h.deps, { tabId: 1, action: "hover", target: refTarget }, LEASE, helpers);
            return executePointer(h.ctx, h.deps, { tabId: 1, action: "drag", target: refTarget, endTarget, steps: 2 }, LEASE, helpers);
          };
          if (mode === "strict") {
            await runWithStrictPrompt(approvalStore, run);
          } else {
            await run();
          }
        }
      }
      // Control drift before strict replay rejected.
      {
        const { dom, cb, sp, lbl } = setupCheckboxOption();
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        let pending: { approvalId: string; operationId: string } | undefined;
        const h1 = makeRealHarness(dom, { "@e1": 100 }, () => sp);
        try {
          await executeClick(h1.ctx, h1.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h1.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
          });
        } catch (err) {
          pending = (err as PolicyError).protocolError.details as { approvalId: string; operationId: string };
        }
        expect(pending).toBeDefined();
        await approvalStore.approve(pending!.approvalId);
        // Replace label's associated control (102 -> 109).
        const newCb = dom.makeNode(109, "INPUT", { attrs: { type: "checkbox", "aria-label": "Other" }, rect: { x: 12, y: 12, width: 16, height: 16 } });
        newCb.parentNode = lbl;
        lbl.children = [newCb, sp];
        expect(lbl.control?.backendNodeId).toBe(109);
        expect(cb.backendNodeId).toBe(102);

        const h2 = makeRealHarness(dom, { "@e1": 100 }, () => sp);
        await expect(
          executeClick(h2.ctx, h2.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h2.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, approvalContinuation: pending, policyEngine, approvalStore }),
          }),
        ).rejects.toMatchObject({ protocolError: { outcome: "not_started" } });
      }
      // Text input inside <li role="option"><label>: type & press_key succeed in all 3 modes; stuck focus fails.
      const setupTextOption = () => {
        const dom = createFakeDom();
        const input = dom.makeNode(102, "INPUT", { attrs: { type: "text", "aria-label": "Name" }, rect: { x: 12, y: 12, width: 60, height: 24 } });
        const sp = dom.makeNode(104, "SPAN", { rect: { x: 76, y: 12, width: 40, height: 20 }, text: "Name" });
        const lbl = dom.makeNode(101, "LABEL", { rect: { x: 10, y: 10, width: 110, height: 28 }, children: [input, sp] });
        const li = dom.mount(dom.makeNode(100, "LI", { attrs: { role: "option", tabindex: "0" }, rect: { x: 10, y: 10, width: 120, height: 32 }, children: [lbl] }));
        return { dom, input, sp, lbl, li };
      };
      for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
        for (const actionKind of ["type", "press_key"] as const) {
          const { dom, sp } = setupTextOption();
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const run = (cont?: { approvalId: string; operationId: string }) => {
            const h = makeRealHarness(dom, { "@e1": 100 }, () => sp);
            const helpers = {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
            };
            return actionKind === "type"
              ? executeType(h.ctx, h.deps, { tabId: 1, target: refTarget, text: "hi" }, LEASE, helpers)
              : executePressKey(h.ctx, h.deps, { tabId: 1, target: refTarget, key: "Enter" }, LEASE, helpers);
          };
          if (mode === "strict") {
            await runWithStrictPrompt(approvalStore, run);
          } else {
            await run();
          }
        }
      }
      // Focus stuck on non-editable container <li> rejects for both type (INVALID_PARAMS) and press_key (STALE_ELEMENT_REF).
      for (const actionKind of ["type", "press_key"] as const) {
        const { dom, sp, li } = setupTextOption();
        const { policyEngine, approvalStore } = await makeModeEnv("autonomous");
        const h = makeRealHarness(dom, { "@e1": 100 }, () => sp, {
          onFocusAfterClick: () => {
            dom.docRoot.activeElement = li;
          },
        });
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
        };
        await expect(
          actionKind === "type"
            ? executeType(h.ctx, h.deps, { tabId: 1, target: refTarget, text: "hi" }, LEASE, helpers)
            : executePressKey(h.ctx, h.deps, { tabId: 1, target: refTarget, key: "Enter" }, LEASE, helpers),
        ).rejects.toMatchObject({
          protocolError: { code: actionKind === "type" ? "INVALID_PARAMS" : "STALE_ELEMENT_REF" },
        });
      }
      // Focus stuck on an editable container rejects with STALE_ELEMENT_REF for both type and press_key.
      for (const actionKind of ["type", "press_key"] as const) {
        const { dom, sp, li } = setupTextOption();
        li.contentEditableAttr = "true";
        li.attrs.contenteditable = "true";
        const { policyEngine, approvalStore } = await makeModeEnv("autonomous");
        const h = makeRealHarness(dom, { "@e1": 100 }, () => sp, {
          onFocusAfterClick: () => {
            dom.docRoot.activeElement = li;
          },
        });
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
        };
        await expect(
          actionKind === "type"
            ? executeType(h.ctx, h.deps, { tabId: 1, target: refTarget, text: "hi" }, LEASE, helpers)
            : executePressKey(h.ctx, h.deps, { tabId: 1, target: refTarget, key: "Enter" }, LEASE, helpers),
        ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
      }
    }

    // Case 5: <div contenteditable="true"><p>Hi</p></div>
    // type with delayMs + clearFirst + submit and Control+Enter succeed in all 3 modes.
    {
      const dom = createFakeDom();
      const para = dom.makeNode(104, "P", { rect: { x: 12, y: 12, width: 80, height: 20 }, text: "Hi" });
      dom.mount(dom.makeNode(100, "DIV", { attrs: { contenteditable: "true", "aria-label": "Editor" }, rect: { x: 10, y: 10, width: 120, height: 40 }, children: [para] }));
      for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
        for (const actionKind of ["type", "chord"] as const) {
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const run = (cont?: { approvalId: string; operationId: string }) => {
            const h = makeRealHarness(dom, { "@e1": 100 }, () => para);
            const helpers = {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
            };
            return actionKind === "type"
              ? executeType(h.ctx, h.deps, { tabId: 1, target: refTarget, text: "ok", clearFirst: true, delayMs: 1, submit: true }, LEASE, helpers)
              : executePressKey(h.ctx, h.deps, { tabId: 1, target: refTarget, key: "Enter", modifiers: ["control"] }, LEASE, helpers);
          };
          if (mode === "strict") {
            const prompt = await runWithStrictPrompt(approvalStore, run);
            expect(prompt).toContain("Editor");
          } else {
            await run();
          }
        }
      }
    }

    // Case 6 (M4-R14): browser_scroll by ref on a scrollable container whose center hits
    // link, button, <label><input>, password input, or plain text -> ALL succeed across all 3 modes;
    // browser_fill_form keeps strict control/sensitivity binding for those same center cases.
    {
      const centerKinds = ["link", "button", "label-input", "password", "plain-text"] as const;
      for (const kind of centerKinds) {
        const dom = createFakeDom();
        let centerNode: FakeNode;
        if (kind === "link") {
          centerNode = dom.makeNode(104, "A", { attrs: { href: "/next" }, rect: { x: 10, y: 10, width: 180, height: 80 }, text: "Item link" });
        } else if (kind === "button") {
          centerNode = dom.makeNode(104, "BUTTON", { rect: { x: 10, y: 10, width: 180, height: 80 }, text: "Row action" });
        } else if (kind === "label-input") {
          const cb = dom.makeNode(105, "INPUT", { attrs: { type: "checkbox", "aria-label": "Accept" }, rect: { x: 12, y: 12, width: 16, height: 16 } });
          const sp = dom.makeNode(104, "SPAN", { rect: { x: 32, y: 12, width: 120, height: 24 }, text: "Accept" });
          centerNode = dom.makeNode(103, "LABEL", { rect: { x: 10, y: 10, width: 180, height: 80 }, children: [cb, sp] });
        } else if (kind === "password") {
          centerNode = dom.makeNode(104, "INPUT", { attrs: { type: "password", "aria-label": "Secret" }, rect: { x: 10, y: 10, width: 180, height: 80 } });
        } else {
          centerNode = dom.makeNode(104, "P", { rect: { x: 10, y: 10, width: 180, height: 80 }, text: "Plain row text" });
        }
        dom.mount(
          dom.makeNode(100, "DIV", {
            attrs: { role: "region", "aria-label": "Scroll list" },
            rect: { x: 10, y: 10, width: 200, height: 100 },
            children: [centerNode],
          }),
        );
        const hitTarget = kind === "label-input" ? centerNode.children[1]! : centerNode;
        for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const runScroll = (cont?: { approvalId: string; operationId: string }) => {
            const h = makeRealHarness(dom, { "@e1": 100 }, () => hitTarget);
            const origTarget = h.deps.actionTarget;
            (origTarget as unknown as Record<string, unknown>).inspectScrollTarget = vi.fn(
              async (_t: number, docGen: string, tgt: Parameters<typeof origTarget.resolvePointerTarget>[2], c: OperationContext) => {
                const recipient = await origTarget.resolvePointerTarget(_t, docGen, tgt, { allowScroll: false }, c);
                return {
                  isScrollableElement: true,
                  scrollLeft: 0,
                  scrollTop: 0,
                  maxScrollLeft: 0,
                  maxScrollTop: 500,
                  point: recipient.point ?? { x: 110, y: 60 },
                  recipient,
                  containerBackendNodeId: 100,
                };
              },
            );
            (origTarget as unknown as Record<string, unknown>).readContainerScroll = vi.fn(async () => ({
              scrollLeft: 0,
              scrollTop: 120,
              maxScrollLeft: 0,
              maxScrollTop: 500,
            }));
            return executeScroll(
              h.ctx,
              h.deps,
              { tabId: 1, target: refTarget, deltaX: 0, deltaY: 120 },
              LEASE,
              {
                heldInputs: h.heldInputs,
                requester: { clientSessionId: "client-1" },
                cachedMeta: { url: "https://example.com/", title: "Demo" },
                attachmentGeneration: "4",
                m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, ...(cont ? { approvalContinuation: cont } : {}), policyEngine, approvalStore }),
              },
            );
          };
          if (mode === "strict") {
            await runWithStrictPrompt(approvalStore, runScroll);
          } else {
            const res = await runScroll();
            expect(res.value.scrollY, `${kind}/${mode}`).toBe(120);
          }
        }

        // browser_fill_form on the same container center rejects invalid/non-editable/mismatched control targets.
        const { policyEngine, approvalStore } = await makeModeEnv("autonomous");
        const hFill = makeRealHarness(dom, { "@e1": 100 }, () => hitTarget);
        const origFillTarget = hFill.deps.actionTarget;
        (origFillTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
          tagName: kind === "password" ? "input" : kind === "link" ? "a" : kind === "button" ? "button" : kind === "label-input" ? "label" : "p",
          inputType: kind === "password" ? "password" : "",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          sensitive: kind === "password",
          value: "",
        }));
        await expect(
          executeFillForm(
            hFill.ctx,
            hFill.deps,
            { tabId: 1, fields: [{ target: refTarget, kind: "text", value: "abc" }] },
            LEASE,
            {
              heldInputs: hFill.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
            },
          ),
        ).rejects.toMatchObject({
          protocolError: {
            code: kind === "plain-text" ? "INVALID_PARAMS" : "STALE_ELEMENT_REF",
            outcome: "not_started",
          },
        });
      }
    }
  });

  it("M4-R13: drift during ensureFocusEmulation emits zero mouse/keyboard events for hover, move, click, and hover with Control", async () => {
    const cases: Array<{ name: string; run: (h: ReturnType<typeof makeHarness>) => Promise<unknown> }> = [
      {
        name: "hover",
        run: (h) =>
          executePointer(
            h.ctx,
            h.deps,
            { tabId: 1, action: "hover", target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
            LEASE,
            { heldInputs: h.heldInputs, requester: { clientSessionId: "client-1" }, cachedMeta: { url: "https://example.com", title: "Demo" } },
          ),
      },
      {
        name: "move",
        run: (h) =>
          executePointer(
            h.ctx,
            h.deps,
            { tabId: 1, action: "move", target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
            LEASE,
            { heldInputs: h.heldInputs, requester: { clientSessionId: "client-1" }, cachedMeta: { url: "https://example.com", title: "Demo" } },
          ),
      },
      {
        name: "hover with Control",
        run: (h) =>
          executePointer(
            h.ctx,
            h.deps,
            {
              tabId: 1,
              action: "hover",
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
              modifiers: ["control"],
            },
            LEASE,
            { heldInputs: h.heldInputs, requester: { clientSessionId: "client-1" }, cachedMeta: { url: "https://example.com", title: "Demo" } },
          ),
      },
      {
        name: "click",
        run: (h) =>
          executeClick(
            h.ctx,
            h.deps,
            { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
            LEASE,
            { heldInputs: h.heldInputs, requester: { clientSessionId: "client-1" }, cachedMeta: { url: "https://example.com", title: "Demo" } },
          ),
      },
    ];

    for (const tc of cases) {
      let drifted = false;
      const h = makeHarness({
        revalidate: vi.fn(async (_t: number, rec: ValidatedRecipient) => {
          if (drifted) {
            throw new PolicyError(
              makeProtocolError("STALE_ELEMENT_REF", `drifted during focus emulation (${tc.name})`, "not_started", true),
            );
          }
          return rec;
        }),
      });
      (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        drifted = true;
      });

      await expect(tc.run(h)).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.filter((c) => c.method.startsWith("Input.dispatch"))).toEqual([]);
    }
  });

  it("M4-R13: drift during Input.setInterceptDrags emits zero mouse/keyboard events for drag", async () => {
    let interceptEnabled = false;
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.setInterceptDrags" && params.enabled === true) {
          interceptEnabled = true;
        }
        return {};
      },
      revalidate: vi.fn(async (_t: number, rec: ValidatedRecipient) => {
        if (interceptEnabled) {
          throw new PolicyError(
            makeProtocolError("STALE_ELEMENT_REF", "drag start drifted during setInterceptDrags", "not_started", true),
          );
        }
        return rec;
      }),
    });

    await expect(
      executePointer(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          action: "drag",
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
          endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
          steps: 2,
        },
        LEASE,
        { heldInputs: h.heldInputs, requester: { clientSessionId: "client-1" }, cachedMeta: { url: "https://example.com", title: "Demo" } },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method.startsWith("Input.dispatch"))).toEqual([]);
  });

  it("M4-R13: nested-text button/link prompts show real label on-screen and offscreen, and text change returns APPROVAL_INVALIDATED", async () => {
    const makeStrictEnv = async () => {
      const store = new Map<string, unknown>();
      const storage: SessionStorageLike = {
        get: async (keys) => {
          if (keys === null || keys === undefined) return Object.fromEntries(store.entries());
          const out: Record<string, unknown> = {};
          if (typeof keys === "string") {
            if (store.has(keys)) out[keys] = store.get(keys);
          } else if (Array.isArray(keys)) {
            for (const k of keys) if (store.has(k)) out[k] = store.get(k);
          } else {
            for (const [k, def] of Object.entries(keys)) out[k] = store.has(k) ? store.get(k) : def;
          }
          return out;
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) store.set(k, v);
        },
      };
      const settingsStore = new SettingsStore({ storage });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: "strict" });
      const policyEngine = new PolicyEngine({
        settingsStore,
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const approvalStore = new ApprovalStore({
        storage,
        now: () => 2_000_000,
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };

    const makeNestedHarness = (tagName: string, getText: () => string, offscreen: boolean) => {
      const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
      const ctx: OperationContext = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "4",
        scopedCdp: {
          sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
            calls.push({ method, params: params ?? {} });
            if (method === "DOM.describeNode") {
              return { node: { nodeName: tagName.toUpperCase(), attributes: [], children: [] } };
            }
            if (method === "Page.createIsolatedWorld") return { executionContextId: 19 };
            if (method === "DOM.resolveNode") return { object: { objectId: "obj-nested" } };
            if (method === "Runtime.callFunctionOn") return { result: { value: getText() } };
            if (method === "Runtime.releaseObject") return {};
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
      const recipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: 104,
        pinnedBackendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "span",
        point: { x: 20, y: 20 },
      };
      const actionTarget = {
        resolvePointerTarget: vi.fn(async () => {
          if (offscreen) {
            throw new PolicyError(makeProtocolError("ELEMENT_NOT_VISIBLE", "offscreen", "not_started", false));
          }
          return recipient;
        }),
        revalidatePointerTarget: vi.fn(async (_t: number, rec: ValidatedRecipient) => rec),
        inspectTargetForApproval: vi.fn(async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 100,
          ancestorFrameDeps: [],
          sensitive: false,
          label: getText(),
          origin: "https://example.com",
        })),
        getFocusedRef: vi.fn().mockResolvedValue("@e1"),
      };
      const deps = {
        policy: { checkUrlAllowed: () => ({ ok: true }), getDocumentGeneration: () => "2" },
        tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com/", title: "Demo" }) },
        targetResolver: {
          isFrameAndAncestorsAllowedById: vi.fn(() => true),
          getFrameEntry: vi.fn(() => ({ frameId: "root", parentFrameId: null, sessionId: null, sessionIncarnation: 1, url: "https://example.com/", origin: "https://example.com", allowed: true, provisional: false, identityDegraded: false })),
          getSessionIncarnation: vi.fn(() => 1),
          getChildDocRevision: vi.fn(() => 0),
        },
        actionTarget,
        attachmentCoordinator: { getAttachmentGeneration: () => "4" },
        dialogCoordinator: { hasActiveDialog: () => false, subscribeDialogOpening: () => () => {}, getDialogInfoForRequester: () => null },
        scheduler: {
          ensureFocusEmulation: vi.fn().mockResolvedValue(undefined),
          registerResource: vi.fn(),
          getRuntimeStateSnapshot: vi.fn(() => ({ execution: "executing", activeDialogGeneration: null, state: { attachment: "attached", execution: "executing", humanAuthority: "active", activeDialogGeneration: null } })),
        },
        overlaySuppressor: { acquire: vi.fn(async () => vi.fn()) },
      } as unknown as ActionDispatchDeps;
      return {
        ctx,
        deps,
        calls,
        heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
      };
    };

    for (const [tagName, label] of [
      ["button", "Delete account"],
      ["a", "Pricing"],
    ] as const) {
      for (const offscreen of [false, true] as const) {
        const { policyEngine, approvalStore } = await makeStrictEnv();
        const h = makeNestedHarness(tagName, () => label, offscreen);
        let caught: unknown;
        try {
          await executeClick(
            h.ctx,
            h.deps,
            { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
            LEASE,
            {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({ profileId: "prof_1", browserSessionId: "bsess_1", requester: { clientSessionId: "client-1" }, policyEngine, approvalStore }),
            },
          );
        } catch (err) {
          caught = err;
        }
        const details = (caught as PolicyError).protocolError.details as Record<string, unknown> | undefined;
        const approvalId = details?.approvalId as string;
        const record = approvalStore.listPendingForUi().find((g) => g.approvalId === approvalId);
        expect(record?.actionDescription).toContain(label);
        expect(record?.actionDescription).not.toMatch(new RegExp(` on ${tagName}$`));
      }
    }

    // Changing <button><span>Save draft</span></button> -> "Publish now" invalidates strict replay.
    let currentLabel = "Save draft";
    const { policyEngine, approvalStore } = await makeStrictEnv();
    const runClick = (cont?: { approvalId: string; operationId: string }) => {
      const h = makeNestedHarness("button", () => currentLabel, false);
      return executeClick(
        h.ctx,
        h.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            ...(cont ? { approvalContinuation: cont } : {}),
            policyEngine,
            approvalStore,
          }),
        },
      ).then(() => h.calls);
    };
    let pendingErr: unknown;
    try {
      await runClick();
    } catch (err) {
      pendingErr = err;
    }
    const details = (pendingErr as PolicyError).protocolError.details as Record<string, unknown> | undefined;
    const approvalId = details?.approvalId as string;
    const operationId = details?.operationId as string;
    expect(
      approvalStore.listPendingForUi().find((g) => g.approvalId === approvalId)?.actionDescription,
    ).toContain("Save draft");
    await approvalStore.approve(approvalId);
    currentLabel = "Publish now";
    await expect(runClick({ approvalId, operationId })).rejects.toMatchObject({
      protocolError: { code: "APPROVAL_INVALIDATED" },
    });
  });

  it("M4-R13: actionable owner button label is prompted and swapped button returns APPROVAL_INVALIDATED with zero mouse events", async () => {
    const store = new Map<string, unknown>();
    const storage: SessionStorageLike = {
      get: async (keys) => {
        if (keys === null || keys === undefined) return Object.fromEntries(store.entries());
        const out: Record<string, unknown> = {};
        if (typeof keys === "string") {
          if (store.has(keys)) out[keys] = store.get(keys);
        } else if (Array.isArray(keys)) {
          for (const k of keys) if (store.has(k)) out[k] = store.get(k);
        } else {
          for (const [k, def] of Object.entries(keys)) out[k] = store.has(k) ? store.get(k) : def;
        }
        return out;
      },
      set: async (items) => {
        for (const [k, v] of Object.entries(items)) store.set(k, v);
      },
    };
    const settingsStore = new SettingsStore({ storage });
    await settingsStore.ensureInit();
    await settingsStore.update({ autonomyMode: "strict" });
    const policyEngine = new PolicyEngine({
      settingsStore,
      ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
    });
    const approvalStore = new ApprovalStore({
      storage,
      now: () => 2_000_000,
    });
    await approvalStore.ensureInit();

    let ownerId = 200;
    let ownerText = "View details";
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const run = (cont?: { approvalId: string; operationId: string }) => {
      const ctx: OperationContext = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "4",
        scopedCdp: {
          sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
            calls.push({ method, params: params ?? {} });
            if (method === "DOM.describeNode") {
              if (params?.backendNodeId === ownerId) {
                return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: ownerText }] } };
              }
              return { node: { nodeName: "DIV", attributes: ["role", "region", "aria-label", "Account"] } };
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
      const rec: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "4",
        documentGeneration: "2",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://example.com",
        backendNodeId: ownerId,
        pinnedBackendNodeId: 100,
        actionableOwnerBackendNodeId: ownerId,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "button",
        point: { x: 20, y: 20 },
      };
      const deps = {
        policy: { checkUrlAllowed: () => ({ ok: true }), getDocumentGeneration: () => "2" },
        tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com/", title: "Demo" }) },
        targetResolver: {
          isFrameAndAncestorsAllowedById: vi.fn(() => true),
          getFrameEntry: vi.fn(() => ({ frameId: "root", parentFrameId: null, sessionId: null, sessionIncarnation: 1, url: "https://example.com/", origin: "https://example.com", allowed: true, provisional: false, identityDegraded: false })),
          getSessionIncarnation: vi.fn(() => 1),
          getChildDocRevision: vi.fn(() => 0),
        },
        actionTarget: {
          resolvePointerTarget: vi.fn(async () => rec),
          revalidatePointerTarget: vi.fn(async (_t: number, r: ValidatedRecipient) => r),
          getFocusedRef: vi.fn().mockResolvedValue("@e1"),
        },
        attachmentCoordinator: { getAttachmentGeneration: () => "4" },
        dialogCoordinator: { hasActiveDialog: () => false, subscribeDialogOpening: () => () => {}, getDialogInfoForRequester: () => null },
        scheduler: {
          ensureFocusEmulation: vi.fn().mockResolvedValue(undefined),
          registerResource: vi.fn(),
          getRuntimeStateSnapshot: vi.fn(() => ({ execution: "executing", activeDialogGeneration: null, state: { attachment: "attached", execution: "executing", humanAuthority: "active", activeDialogGeneration: null } })),
        },
        overlaySuppressor: { acquire: vi.fn(async () => vi.fn()) },
      } as unknown as ActionDispatchDeps;

      return executeClick(
        ctx,
        deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
        LEASE,
        {
          heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          attachmentGeneration: "4",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            ...(cont ? { approvalContinuation: cont } : {}),
            policyEngine,
            approvalStore,
          }),
        },
      );
    };

    let pendingErr: unknown;
    try {
      await run();
    } catch (err) {
      pendingErr = err;
    }
    const details = (pendingErr as PolicyError).protocolError.details as Record<string, unknown> | undefined;
    const approvalId = details?.approvalId as string;
    const operationId = details?.operationId as string;
    expect(
      approvalStore.listPendingForUi().find((g) => g.approvalId === approvalId)?.actionDescription,
    ).toContain("View details");
    await approvalStore.approve(approvalId);

    ownerId = 201;
    ownerText = "Delete account";
    await expect(run({ approvalId, operationId })).rejects.toMatchObject({
      protocolError: { code: "APPROVAL_INVALIDATED" },
    });
    expect(calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);
  });

  it("M4-R14: label drift ('View details' -> 'Publish now') during ensureFocusEmulation rejects with STALE_ELEMENT_REF and zero mouse events when approvalConsumed is true", async () => {
    let labelText = "View details";
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: labelText }] } };
        }
        return {};
      },
    });
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      labelText = "Publish now";
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 100,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "View details",
        origin: "https://example.com",
      }),
    );

    await expect(
      executeClick(
        h.ctx,
        h.deps,
        { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com/", title: "Demo" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async (input: {
              resolveLazyHumanLabel?: () => Promise<string | undefined>;
            }) => ({
              ok: true as const,
              approvalConsumed: true,
              resolvedLazyLabel: await input.resolveLazyHumanLabel?.(),
            })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toEqual([]);

    // Same drift succeeds when approvalConsumed is false (autonomous / allow decision).
    let unapprovedLabel = "View details";
    const hUnapproved = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: unapprovedLabel }] } };
        }
        return {};
      },
    });
    (hUnapproved.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      unapprovedLabel = "Publish now";
    });
    (hUnapproved.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 100,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "View details",
        origin: "https://example.com",
      }),
    );
    const okRes = await executeClick(
      hUnapproved.ctx,
      hUnapproved.deps,
      { tabId: 1, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" } },
      LEASE,
      {
        heldInputs: hUnapproved.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com/", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: false })),
        },
        authorityRevision: 1,
      },
    );
    expect(okRes.value.hitPoint).toEqual({ x: 50, y: 60 });
  });

  it("M4-R15: hover label changes ('Following'->'Unfollow', icon title removal) reject with STALE_ELEMENT_REF in strict mode while fill_form submit text change ('Pay $0'->'Pay $50') and scrollable <label for> ref succeed", async () => {
    const makeMemoryStorage = (): SessionStorageLike => {
      const data = new Map<string, unknown>();
      return {
        get: async (key: string) => ({ [key]: data.get(key) }),
        set: async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) data.set(k, v);
        },
      };
    };
    const makeModeEnv = async (mode: "autonomous" | "confirm_sensitive" | "strict") => {
      const settingsStore = new SettingsStore({ storage: makeMemoryStorage() });
      await settingsStore.ensureInit();
      await settingsStore.update({ autonomyMode: mode });
      const policyEngine = new PolicyEngine({ settingsStore, ownExtensionId: "own-ext-id" });
      const approvalStore = new ApprovalStore({
        storage: makeMemoryStorage(),
      });
      await approvalStore.ensureInit();
      return { policyEngine, approvalStore };
    };
    const runStrict = async (
      approvalStore: ApprovalStore,
      run: (cont?: { approvalId: string; operationId: string }) => Promise<unknown>,
    ) => {
      let pending: { approvalId: string; operationId: string } | undefined;
      try {
        await run();
        throw new Error("Expected APPROVAL_PENDING");
      } catch (err) {
        expect((err as PolicyError).protocolError.code).toBe("APPROVAL_PENDING");
        const details = (err as PolicyError).protocolError.details as {
          approvalId: string;
          operationId: string;
        };
        pending = { approvalId: details.approvalId, operationId: details.operationId };
      }
      await approvalStore.approve(pending.approvalId);
      return run(pending);
    };

    const refTarget = { type: "ref" as const, ref: "@e1", expectedAttachmentGeneration: "4" };
    const submitRef = { type: "ref" as const, ref: "@e2", expectedAttachmentGeneration: "4" };

    for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
      // 1. Button text changes "Following" -> "Unfollow" on mouseMoved hover.
      {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const run = async (cont?: { approvalId: string; operationId: string }) => {
          let label = "Following";
          const h = makeHarness({
            onSend: (method, params) => {
              if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
                label = "Unfollow";
              }
              if (method === "DOM.describeNode") {
                return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: label }] } };
              }
              return {};
            },
          });
          return executeClick(h.ctx, h.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              ...(cont ? { approvalContinuation: cont } : {}),
              policyEngine,
              approvalStore,
            }),
          });
        };
        if (mode === "strict") {
          await expect(runStrict(approvalStore, run)).rejects.toMatchObject({
            protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
          });
        } else {
          await run();
        }
      }

      // 2. Icon button removes title attribute on mouseMoved hover.
      {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const run = async (cont?: { approvalId: string; operationId: string }) => {
          let hasTitle = true;
          const h = makeHarness({
            onSend: (method, params) => {
              if (method === "Input.dispatchMouseEvent" && params.type === "mouseMoved") {
                hasTitle = false;
              }
              if (method === "DOM.describeNode") {
                return {
                  node: {
                    nodeName: "BUTTON",
                    attributes: hasTitle ? ["title", "Bookmark"] : [],
                  },
                };
              }
              return {};
            },
          });
          return executeClick(h.ctx, h.deps, { tabId: 1, target: refTarget }, LEASE, {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              ...(cont ? { approvalContinuation: cont } : {}),
              policyEngine,
              approvalStore,
            }),
          });
        };
        if (mode === "strict") {
          await expect(runStrict(approvalStore, run)).rejects.toMatchObject({
            protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
          });
        } else {
          await run();
        }
      }

      // 3. fill_form updates submit button text "Pay $0" -> "Pay $50" after filling field.
      {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const run = async (cont?: { approvalId: string; operationId: string }) => {
          let amountVal = "";
          let submitLabel = "Pay $0";
          const h = makeHarness({
            onSend: (method, params) => {
              if (method === "Input.insertText") {
                amountVal = String(params.text);
                submitLabel = `Pay $${amountVal}`;
              }
              if (method === "DOM.describeNode") {
                const id = Number(params.backendNodeId);
                if (id === 200) {
                  return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } };
                }
                return { node: { nodeName: "INPUT", attributes: ["type", "text", "aria-label", "Amount"] } };
              }
              return {};
            },
          });
          (h.deps.actionTarget as unknown as Record<string, unknown>).resolveFocusedRecipient = vi.fn(
            async () => makeRecipient(50, 60, 100),
          );
          (h.deps.actionTarget as unknown as Record<string, unknown>).verifyFullSelectionOwned = vi.fn(
            async () => true,
          );
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
            async (_t: number, rec: ValidatedRecipient) =>
              rec.backendNodeId === 200
                ? { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }
                : { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: amountVal },
          );
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
            async (_t: number, target: { ref?: string }) =>
              target.ref === "@e2"
                ? {
                    frameId: "root",
                    sessionId: null,
                    sessionIncarnation: 1,
                    childDocRevision: 0,
                    backendNodeId: 200,
                    ancestorFrameDeps: [],
                    sensitive: false,
                    label: submitLabel,
                    origin: "https://example.com",
                  }
                : {
                    frameId: "root",
                    sessionId: null,
                    sessionIncarnation: 1,
                    childDocRevision: 0,
                    backendNodeId: 100,
                    ancestorFrameDeps: [],
                    sensitive: false,
                    label: "Amount",
                    origin: "https://example.com",
                  },
          );
          return executeFillForm(
            h.ctx,
            h.deps,
            {
              tabId: 1,
              fields: [{ target: refTarget, kind: "text", value: "50" }],
              submitTarget: submitRef,
            },
            LEASE,
            {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com/", title: "Demo" },
              attachmentGeneration: "4",
              m4Gate: createM4Gate({
                profileId: "prof_1",
                browserSessionId: "bsess_1",
                requester: { clientSessionId: "client-1" },
                ...(cont ? { approvalContinuation: cont } : {}),
                policyEngine,
                approvalStore,
              }),
            },
          );
        };
        if (mode === "strict") await runStrict(approvalStore, run);
        else await run();
      }
    }

    // 4. executeScroll by ref on a scrollable <label for="i"><span><span>Link</span></span></label> succeeds in strict mode.
    {
      const { policyEngine, approvalStore } = await makeModeEnv("strict");
      const run = async (cont?: { approvalId: string; operationId: string }) => {
        const h = makeHarness({
          onSend: (method) => {
            if (method === "DOM.describeNode") {
              return { node: { nodeName: "LABEL", attributes: ["for", "i"], children: [{ nodeType: 3, nodeValue: "Link" }] } };
            }
            return {};
          },
        });
        (h.deps.targetResolver as unknown as Record<string, unknown>).pinRefIdentity = vi.fn(() => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 100,
          ancestorFrameDeps: [],
          origin: "https://example.com",
        }));
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectScrollTarget = vi.fn(async () => ({
          isScrollableElement: true,
          scrollLeft: 0,
          scrollTop: 0,
          maxScrollLeft: 0,
          maxScrollTop: 400,
          point: { x: 50, y: 60 },
          recipient: {
            ...makeRecipient(50, 60, 100),
            pinnedBackendNodeId: 100,
            associatedControlBackendNodeId: 999,
          },
          containerBackendNodeId: 100,
        }));
        (h.deps.actionTarget as unknown as Record<string, unknown>).readContainerScroll = vi.fn(async () => ({
          scrollLeft: 0,
          scrollTop: 100,
          maxScrollLeft: 0,
          maxScrollTop: 400,
        }));
        return executeScroll(
          h.ctx,
          h.deps,
          { tabId: 1, target: refTarget, deltaX: 0, deltaY: 100 },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com/", title: "Demo" },
            attachmentGeneration: "4",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              ...(cont ? { approvalContinuation: cont } : {}),
              policyEngine,
              approvalStore,
            }),
          },
        );
      };
      const res = (await runStrict(approvalStore, run)) as { value: { scrollY: number } };
      expect(res.value.scrollY).toBe(100);
    }
  });

  it("M4-R14: drag destination-only drift during Input.setInterceptDrags rejects with STALE_ELEMENT_REF (not_started) and zero mouse events", async () => {
    let interceptEnabled = false;
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.setInterceptDrags" && params.enabled === true) {
          interceptEnabled = true;
        }
        return {};
      },
      revalidate: vi.fn(async (_t: number, rec: ValidatedRecipient) => {
        if (interceptEnabled && rec.backendNodeId === 200) {
          throw new PolicyError(
            makeProtocolError("STALE_ELEMENT_REF", "drag end drifted during setInterceptDrags", "not_started", true),
          );
        }
        return rec;
      }),
    });

    await expect(
      executePointer(
        h.ctx,
        h.deps,
        {
          tabId: 1,
          action: "drag",
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
          endTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "4" },
          steps: 2,
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method.startsWith("Input.dispatch"))).toEqual([]);
  });

  it("M2-FIX: rejects label drift during mouseMoved, modifier keydown, and between double-click presses when approvalConsumed is true", async () => {
    const makeBinding = (label: string) => ({
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label,
      origin: "https://example.com",
    });

    const cases = [
      {
        name: "mouseMoved",
        driftAtDescribeCall: 2,
        modifiers: [] as Array<"shift">,
        clickCount: 1,
        expectedOutcome: "not_started" as const,
        expectPressedBeforeError: false,
      },
      {
        name: "modifier keydown",
        driftAtDescribeCall: 3,
        modifiers: ["shift"] as Array<"shift">,
        clickCount: 1,
        expectedOutcome: "unknown" as const,
        expectPressedBeforeError: false,
      },
      {
        name: "double-click",
        driftAtDescribeCall: 3,
        modifiers: [] as Array<"shift">,
        clickCount: 2,
        expectedOutcome: "unknown" as const,
        expectPressedBeforeError: true,
      },
    ];

    for (const tc of cases) {
      let describeCalls = 0;
      const h = makeHarness({
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            describeCalls += 1;
            const value = describeCalls >= tc.driftAtDescribeCall ? "Delete all" : "Save";
            return {
              node: {
                nodeName: "BUTTON",
                attributes: [],
                childNodeCount: 1,
                children: [{ nodeType: 3, nodeValue: value }],
              },
            };
          }
          return {};
        },
      });
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
        vi.fn(async () => makeBinding("Save"));
      h.actionTarget.resolvePointerTarget = vi.fn(async () => ({
        ...makeRecipient(50, 60, 100),
        sessionIncarnation: 1,
        childDocRevision: 0,
      }));
      const consumingGate = {
        getApprovalContinuation: () => ({ approvalId: "appr_1", operationId: "op_1" }),
        getRequester: () => ({ clientSessionId: "client-1" }),
        validateContinuationIfPresent: async () => ({ ok: true as const }),
        checkOrConsume: vi.fn(async () => ({
          ok: true as const,
          approvalConsumed: true,
          resolvedLazyLabel: "Save",
        })),
      };

      await expect(
        executeClick(
          h.ctx,
          h.deps,
          {
            tabId: 1,
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
            modifiers: tc.modifiers,
            clickCount: tc.clickCount,
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
            m4Gate: consumingGate,
            authorityRevision: 1,
          },
        ),
        tc.name,
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: tc.expectedOutcome },
      });
      const pressCount = h.calls.filter((c) => c.params.type === "mousePressed").length;
      expect(pressCount, tc.name).toBe(tc.expectPressedBeforeError ? 1 : 0);
    }

    // Autonomous fast path skips label re-reads after focus, mouseMoved, modifiers, and click 1.
    const autoH = makeHarness();
    (autoH.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async () => makeBinding("Save"));
    autoH.actionTarget.resolvePointerTarget = vi.fn(async () => ({
      ...makeRecipient(50, 60, 100),
      sessionIncarnation: 1,
      childDocRevision: 0,
    }));
    const allowGate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: false })),
    };
    await executeClick(
      autoH.ctx,
      autoH.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        modifiers: ["shift"],
        clickCount: 2,
      },
      LEASE,
      {
        heldInputs: autoH.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: allowGate,
        authorityRevision: 1,
      },
    );
    expect(autoH.calls.some((c) => c.method === "DOM.describeNode")).toBe(false);
  });

  it("executeClick captures preActionNavState and authorityRevision before performVerifiedClick and auto-follows nav committing during dispatch", async () => {
    let clock = 1_000;
    let loaderId = "loader-1";
    let navRev = 1;
    let docGen = "2";
    let navPending = false;
    let authorityRev = 7;
    const capturedWaitOpts: Array<{ requireFreshAfter?: number }> = [];
    const publishSpy = vi.fn(() => true);

    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mousePressed") {
          // Simulate fast navigation committing mid-click BEFORE mouseReleased completes!
          clock = 1_020;
          loaderId = "loader-2";
          navRev = 2;
          docGen = "3";
          navPending = true;
        }
        return {};
      },
    });
    const depsRecord = h.deps as unknown as Record<string, unknown>;
    depsRecord.now = () => clock;
    depsRecord.policy = {
      checkUrlAllowed: () => ({ ok: true as const }),
      getDocumentGeneration: () => docGen,
    };
    depsRecord.attachmentCoordinator = {
      getAttachmentGeneration: () => "4",
      getPhysicalAttachId: () => "phys-1",
    };
    depsRecord.getTabAuthorityRevision = () => authorityRev;
    depsRecord.tabsApi = {
      get: vi.fn(async () => ({
        id: 1,
        url: navPending || docGen === "3" ? "https://example.com/dest" : "https://example.com",
        title: docGen === "3" ? "Dest" : "Demo",
      })),
    };
    depsRecord.snapshotSettleConfig = { maxSettleMs: 0 };
    (h.deps.targetResolver as unknown as Record<string, unknown>).getTabNavRevision = () => navRev;
    (h.deps.targetResolver as unknown as Record<string, unknown>).captureSnapshot = vi.fn(
      async (_t: number, dGen: string) => ({
        snapshot: {
          tabId: 1,
          attachmentGeneration: "4",
          documentGeneration: dGen,
          url: "https://example.com/dest",
          urlTruncated: false,
          title: "Dest",
          titleTruncated: false,
          nodeCount: 1,
          truncated: false,
          content: { origin: "https://example.com", boundary: "b", content: '[@e1] link "Home"' },
          refs: [],
        },
        visibleRefs: [],
        publish: publishSpy,
      }),
    );
    depsRecord.lifecycleTracker = {
      hasUnresolvedNavigation: () => navPending,
      getCurrentLoaderId: () => loaderId,
      waitForLoadState: vi.fn(async (_t: number, _s: string, _sig: AbortSignal, opts?: { requireFreshAfter?: number }) => {
        capturedWaitOpts.push(opts ?? {});
        navPending = false;
        return { satisfied: true, loaderId: "loader-2" };
      }),
    };

    const res = await executeClick(
      h.ctx,
      h.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        includeSnapshot: true,
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        authorityRevision: authorityRev,
      },
    );

    // Must use pre-click injected clock (1_000), NOT mid/post-dispatch clock (1_020)!
    expect(capturedWaitOpts).toEqual([{ requireFreshAfter: 1_000 }]);
    expect(res.delta.snapshot?.documentGeneration).toBe("3");
    expect(res.delta.url).toBe("https://example.com/dest");
    expect(publishSpy).toHaveBeenCalledTimes(1);

    // Also verify authorityRevision drift aborts follow with authority_changed!
    clock = 2_000;
    loaderId = "loader-3";
    navRev = 3;
    docGen = "4";
    navPending = false;
    authorityRev = 7;
    const hAuth = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          authorityRev = 8;
        }
        return {};
      },
    });
    const authDeps = hAuth.deps as unknown as Record<string, unknown>;
    authDeps.now = () => clock;
    authDeps.policy = {
      checkUrlAllowed: () => ({ ok: true as const }),
      getDocumentGeneration: () => docGen,
    };
    authDeps.attachmentCoordinator = {
      getAttachmentGeneration: () => "4",
      getPhysicalAttachId: () => "phys-1",
    };
    authDeps.getTabAuthorityRevision = () => authorityRev;
    authDeps.snapshotSettleConfig = { maxSettleMs: 0 };
    (hAuth.deps.targetResolver as unknown as Record<string, unknown>).getTabNavRevision = () => navRev;
    (hAuth.deps.targetResolver as unknown as Record<string, unknown>).captureSnapshot = vi.fn();

    const authRes = await executeClick(
      hAuth.ctx,
      hAuth.deps,
      {
        tabId: 1,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "4" },
        includeSnapshot: true,
      },
      { ...LEASE, documentGeneration: "4" },
      {
        heldInputs: hAuth.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        authorityRevision: 7,
      },
    );
    expect(authRes.delta.snapshotSkippedReason).toBe("authority_changed");
  });
});
