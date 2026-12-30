import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  type ActionDispatchDeps,
  HeldInputTracker,
  createInitialProgress,
  mapActionError,
} from "../action-dispatch.js";
import { executeFillForm } from "../action-form.js";
import type { FormControlInspection, OperationContext, ValidatedRecipient } from "../m3-ports.js";
import type { LeaseRecord } from "../min-policy.js";

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 3,
  leaseGeneration: "1",
  attachmentGeneration: "2",
  documentGeneration: "1",
  resumeCredential: "c".repeat(64),
};

function makeRecipient(backendNodeId: number): ValidatedRecipient {
  return {
    tabId: 3,
    attachmentGeneration: "2",
    documentGeneration: "1",
    frameId: "root",
    sessionId: null,
    sessionIncarnation: 1,
    origin: "https://example.com",
    backendNodeId,
    childDocRevision: 0,
    ancestorFrameDeps: [],
    point: { x: 20, y: 30 },
    editable: true,
  };
}

function makeHarness(
  controlsByNode: Map<number, FormControlInspection>,
  options?: {
    isMac?: boolean;
    onSend?: (method: string, params: Record<string, unknown>) => unknown;
    dialogActive?: () => boolean;
  },
) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const dialogListeners = new Set<() => void>();
  const emitDialog = (): void => {
    for (const l of dialogListeners) l();
  };

  const ctx: OperationContext = {
    tabId: 3,
    physicalAttachId: "phys-3",
    getAttachmentGeneration: () => "2",
    scopedCdp: {
      sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: params ?? {} });
        if (options?.onSend) {
          return options.onSend(method, params ?? {});
        }
        if (method === "Page.createIsolatedWorld") return { executionContextId: 99 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
        return {};
      }),
      onEvent: vi.fn(() => () => {}),
    } as never,
    signal: new AbortController().signal,
    progress: createInitialProgress("verified"),
    deadlineAtMs: Date.now() + 30_000,
    trackRawOperation: async (_l, fn) => fn(),
    isTerminated: () => false,
    assertActive: () => {},
    registerCleanup: vi.fn(),
    unregisterCleanup: vi.fn(),
  };

  const scheduler = {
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
  };

  const dialogCoordinator = {
    hasActiveDialog: vi.fn(() => options?.dialogActive?.() ?? false),
    subscribeDialogOpening: vi.fn((_t: number, cb: () => void) => {
      dialogListeners.add(cb);
      return () => dialogListeners.delete(cb);
    }),
    getDialogInfoForRequester: vi.fn(() => null),
  };

  const actionTarget = {
    resolvePointerTarget: vi.fn(async (_t: number, _d: string, target: { type: string; ref?: string }) => {
      const id = Number((target.ref ?? "@e1").slice(2));
      return makeRecipient(id);
    }),
    revalidatePointerTarget: vi.fn(async (_t: number, r: ValidatedRecipient) => r),
    resolveFocusedRecipient: vi.fn(async (_t: number, _d: string, opts: { expectedRecipient?: ValidatedRecipient | null }) =>
      opts.expectedRecipient ?? makeRecipient(1),
    ),
    inspectFormControl: vi.fn(async (_t: number, r: ValidatedRecipient) => controlsByNode.get(r.backendNodeId)!),
    verifyFullSelectionOwned: vi.fn().mockResolvedValue(true),
    getFocusedRef: vi.fn().mockResolvedValue("@e1"),
  };

  const targetResolver = {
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
  };

  const deps = {
    policy: { checkUrlAllowed: () => ({ ok: true }) },
    tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Form" }) },
    targetResolver,
    actionTarget,
    attachmentCoordinator: { getAttachmentGeneration: () => "2" },
    dialogCoordinator,
    scheduler,
    isMac: options?.isMac ?? false,
  } as unknown as ActionDispatchDeps;

  return {
    ctx,
    deps,
    calls,
    controlsByNode,
    heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
    emitDialog,
  };
}

describe("action-form", () => {
  it("inspects ALL fields upfront and rejects before mutating field 1 if field 2 is disabled or invalid", async () => {
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "" }],
      [
        2,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: true,
          value: "",
          options: [{ index: 0, value: "a", text: "A", disabled: false, groupDisabled: false }],
        },
      ],
    ]);
    const h = makeHarness(controls);

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "hello" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "select", value: "a" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "INVALID_PARAMS", outcome: "not_started" },
    });

    expect(h.calls).toHaveLength(0);
    expect(h.ctx.progress.mutatingDispatched).toBe(false);
  });

  it("uses ONE trusted ArrowDown for 1-step non-macOS single select and never falls back after dispatch", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method, params) => {
        // Simulate browser failing to move selection after ArrowDown.
        void method;
        void params;
        return {};
      },
    });

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "ArrowDown")).toBe(true);
    // Must NEVER fall back to scripted isolated world after trusted key dispatch!
    expect(h.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(false);
  });

  it("uses isolated-world selectedIndex + single input/change for multi-step or macOS select and tags summary", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
            { index: 2, value: "c", text: "Gamma", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);

    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 77 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-77" } };
        if (method === "Runtime.callFunctionOn") {
          controls.set(1, { ...controls.get(1)!, value: "c", selectedIndex: 2 });
          return { result: { value: { ok: true, changed: true, selectedIndex: 2 } } };
        }
        return {};
      },
    });

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "c" },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.value.filledCount).toBe(1);
    expect(res.delta.summary).toContain("scripted select fallback");
    expect(res.delta.summary).not.toContain("Gamma");
    const callFn = h.calls.find((c) => c.method === "Runtime.callFunctionOn");
    expect(callFn).toBeDefined();
    expect(callFn!.params.objectId).toBe("obj-77");
    expect(callFn!.params.executionContextId).toBeUndefined();
  });

  it("fills text, checkbox, and radio sequentially with secret-free summary and verifies values", async () => {
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "old" }],
      [2, { tagName: "input", inputType: "checkbox", disabled: false, multiple: false, value: "on", checked: false }],
      [3, { tagName: "input", inputType: "radio", disabled: false, multiple: false, value: "r1", checked: true }],
    ]);

    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        } else if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          // Click on checkbox @e2 happens after text field @e1 focus click.
          if (h.ctx.progress.fieldsCompleted === 1) {
            controls.set(2, { ...controls.get(2)!, checked: true });
          }
        }
        return {};
      },
    });

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "top-secret-value" },
          { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "checkbox", value: "true" },
          { target: { type: "ref", ref: "@e3", expectedAttachmentGeneration: "2" }, kind: "radio", value: "true" },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.value.filledCount).toBe(3);
    expect(res.delta.summary).toContain("Filled 3 fields");
    expect(res.delta.summary).not.toContain("top-secret-value");
  });

  it("rejects readOnly or non-editable text controls upfront before any mutation", async () => {
    const readOnlyControls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: true, multiple: false, value: "ro" }],
    ]);
    const hRo = makeHarness(readOnlyControls);
    await expect(
      executeFillForm(
        hRo.ctx,
        hRo.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "x" }],
        },
        LEASE,
        {
          heldInputs: hRo.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "not_started" } });
    expect(hRo.calls).toHaveLength(0);

    const divControls = new Map<number, FormControlInspection>([
      [1, { tagName: "div", inputType: "", disabled: false, contentEditable: false, multiple: false, value: "" }],
    ]);
    const hDiv = makeHarness(divControls);
    await expect(
      executeFillForm(
        hDiv.ctx,
        hDiv.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "x" }],
        },
        LEASE,
        {
          heldInputs: hDiv.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "not_started" } });
    expect(hDiv.calls).toHaveLength(0);
  });

  it("fails with unknown when a non-final multi-step select opens a dialog", async () => {
    let dialogNow = false;
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "A", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "B", disabled: false, groupDisabled: false },
            { index: 2, value: "c", text: "C", disabled: false, groupDisabled: false },
          ],
        },
      ],
      [2, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      dialogActive: () => dialogNow,
      onSend: (method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 5 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-5" } };
        if (method === "Runtime.callFunctionOn") {
          dialogNow = true;
          return { result: { value: { ok: true, changed: true, selectedIndex: 2 } } };
        }
        return {};
      },
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "c" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "text", value: "after" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });
  });

  it("throws unknown with verified prior count when final field opens a dialog before verification", async () => {
    let dialogNow = false;
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "" }],
      [2, { tagName: "input", inputType: "checkbox", disabled: false, multiple: false, value: "on", checked: false }],
    ]);
    const h = makeHarness(controls, {
      dialogActive: () => dialogNow,
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        } else if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          if (h.ctx.progress.fieldsCompleted === 1) {
            dialogNow = true;
            h.emitDialog();
          }
        }
        return {};
      },
    });
    (h.deps.dialogCoordinator.getDialogInfoForRequester as ReturnType<typeof vi.fn>).mockImplementation(() =>
      dialogNow
        ? {
            dialogGeneration: "42",
            dialogType: "alert",
            hasBrowserHandler: false,
            message: { origin: "https://example.com", boundary: "agy-untrusted-4444444444444444", content: "hi" },
            url: "https://example.com",
          }
        : null,
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "ok" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "checkbox", value: "true" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: {
        code: "CDP_COMMAND_FAILED",
        outcome: "unknown",
        retryable: false,
        details: expect.objectContaining({
          reason: "dialog_active",
          fieldsCompleted: 1,
          dialogGeneration: "42",
        }),
      },
    });
    expect(h.ctx.progress.confirmed).toBe(false);
  });

  it("verifies contentEditable text fields against the focused leaf recipient and asserts pinned fieldDocGen", async () => {
    const focusedChild = makeRecipient(999);
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "div", inputType: "", disabled: false, contentEditable: true, multiple: false, value: "old" }],
      [999, { tagName: "div", inputType: "", disabled: false, contentEditable: true, multiple: false, value: "old" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(999, { ...controls.get(999)!, value: String(params.text) });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockResolvedValue(focusedChild);
    h.ctx.assertDocumentGeneration = vi.fn();

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new-ce" },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(res.value.filledCount).toBe(1);
    expect(h.ctx.assertDocumentGeneration).toHaveBeenCalledWith("1");
    expect(h.deps.actionTarget.inspectFormControl).toHaveBeenLastCalledWith(3, focusedChild, h.ctx);
  });

  it("allows submitTarget click opening a dialog to return OK once all fields were verified", async () => {
    let dialogNow = false;
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      dialogActive: () => dialogNow,
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        } else if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          if (h.ctx.progress.fieldsCompleted === 1) {
            dialogNow = true;
            h.emitDialog();
          }
        }
        return {};
      },
    });
    (h.deps.dialogCoordinator.getDialogInfoForRequester as ReturnType<typeof vi.fn>).mockImplementation(() =>
      dialogNow
        ? {
            dialogGeneration: "55",
            dialogType: "confirm",
            hasBrowserHandler: false,
            message: { origin: "https://example.com", boundary: "agy-untrusted-5555555555555555", content: "submit?" },
            url: "https://example.com",
          }
        : null,
    );

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "ok" },
        ],
        submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(res.value.filledCount).toBe(1);
    expect(res.delta.dialog?.dialogGeneration).toBe("55");
  });

  it("fences applyScriptedSelect with assertDocumentGeneration before Runtime.callFunctionOn", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "A", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "B", disabled: false, groupDisabled: false },
            { index: 2, value: "c", text: "C", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-12" } };
        return {};
      },
    });
    h.ctx.assertDocumentGeneration = vi.fn(() => {
      const err = new Error("doc changed");
      Object.assign(err, {
        protocolError: {
          code: "STALE_ELEMENT_REF",
          message: "doc replaced",
          outcome: "not_started",
          retryable: true,
        },
      });
      throw err;
    });

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "c" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
    expect(h.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
  });

  it("matches strict CRLF-to-LF line endings only and rejects mismatched blank/trailing newlines", async () => {
    const okControls = new Map<number, FormControlInspection>([
      [1, { tagName: "div", inputType: "", disabled: false, contentEditable: true, multiple: false, value: "" }],
    ]);
    const hOk = makeHarness(okControls, {
      onSend: (method) => {
        if (method === "Input.insertText") {
          okControls.set(1, { ...okControls.get(1)!, value: "line1\r\n\r\nline2" });
        }
        return {};
      },
    });
    const res = await executeFillForm(
      hOk.ctx,
      hOk.deps,
      {
        tabId: 3,
        fields: [
          {
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
            kind: "text",
            value: "line1\n\nline2",
          },
        ],
      },
      LEASE,
      {
        heldInputs: hOk.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(res.value.filledCount).toBe(1);

    for (const [actual, expected] of [
      ["a\n\nb", "a\nb"],
      ["a\nb", "a\n\nb"],
      ["a\n", "a"],
      ["a", "a\n"],
      ["\n", ""],
      ["", "\n"],
    ] as const) {
      const controls = new Map<number, FormControlInspection>([
        [1, { tagName: "div", inputType: "", disabled: false, contentEditable: true, multiple: false, value: "seed" }],
        [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
      ]);
      const h = makeHarness(controls, {
        onSend: (method) => {
          if (method === "Input.insertText") {
            controls.set(1, { ...controls.get(1)!, value: actual });
          } else if (method === "Input.dispatchKeyEvent") {
            controls.set(1, { ...controls.get(1)!, value: actual });
          }
          return {};
        },
      });
      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: "text",
                value: expected,
              },
            ],
            submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
      });
      expect(h.ctx.progress.fieldsCompleted).toBe(0);
      const resolveSpy = h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>;
      expect(
        resolveSpy.mock.calls.some(
          (call) => (call[2] as { ref?: string } | undefined)?.ref === "@e2",
        ),
      ).toBe(false);
      // Exactly 1 mousePressed (focus click on @e1 only; no submit click on @e2).
      expect(
        h.calls.filter(
          (c) => c.method === "Input.dispatchMouseEvent" && c.params.type === "mousePressed",
        ),
      ).toHaveLength(1);
    }
  });

  it("blocks applyScriptedSelect on childDocRevision drift right before Runtime.callFunctionOn", async () => {
    let childRev = 0;
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "A", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "B", disabled: false, groupDisabled: false },
            { index: 2, value: "c", text: "C", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 12 };
        if (method === "DOM.resolveNode") {
          childRev = 1;
          return { object: { objectId: "obj-12" } };
        }
        return {};
      },
    });
    (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "c" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" } });
    expect(h.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
  });

  it("blocks trusted-select DOM.focus and ArrowDown on childDocRevision drift before DOM.focus", async () => {
    let childRev = 0;
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, { isMac: false });
    (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );
    let inspectCalls = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        inspectCalls += 1;
        // Phase 1 passes (call 1); bump revision during Phase 2 inspection (call 2) right before DOM.focus.
        if (inspectCalls === 2) {
          childRev = 1;
        }
        return controls.get(r.backendNodeId)!;
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" } });
    expect(h.calls.some((c) => c.method === "DOM.focus")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("M4: Phase 1 inspects ALL fields + submitTarget side-effect-free and calls m4Gate ONCE before scrolling/mutating", async () => {
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "", sensitive: false }],
      [2, { tagName: "input", inputType: "password", disabled: false, multiple: false, value: "", sensitive: true }],
      [3, { tagName: "button", inputType: "", disabled: false, multiple: false, value: "", sensitive: false }],
    ]);
    const h = makeHarness(controls);
    const events: string[] = [];
    const inspectTargetForApproval = vi.fn(async (_t: number, target: { ref?: string }) => {
      const id = Number((target.ref ?? "@e1").slice(2));
      events.push(`inspect:${id}`);
      return {
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: id,
        ancestorFrameDeps: [],
        sensitive: id === 2,
        label: id === 2 ? "Password" : `field_${id}`,
        origin: "https://example.com",
      };
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      inspectTargetForApproval;
    const origResolve = h.deps.actionTarget.resolvePointerTarget as unknown as (
      ...args: unknown[]
    ) => Promise<ValidatedRecipient>;
    (h.deps.actionTarget as unknown as Record<string, unknown>).resolvePointerTarget = vi.fn(
      async (...args: unknown[]) => {
        events.push("resolvePointerTarget");
        return origResolve(...args);
      },
    );

    const checkOrConsume = vi.fn(async (input: { resolvedTargets: ReadonlyArray<{ backendNodeId: number }>; sensitive?: boolean }) => {
      events.push("gate");
      expect(input.resolvedTargets.map((t) => t.backendNodeId)).toEqual([1, 2, 3]);
      expect(input.sensitive).toBe(true);
      return { ok: true as const };
    });

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "alice" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "text", value: "pw" },
          ],
          submitTarget: { type: "ref", ref: "@e3", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Login" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume,
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toThrow(); // mock value verification fails after gate, which is fine

    expect(checkOrConsume).toHaveBeenCalledTimes(1);
    expect(events.slice(0, 4)).toEqual(["inspect:1", "inspect:2", "inspect:3", "gate"]);
    expect(events.indexOf("resolvePointerTarget")).toBeGreaterThan(events.indexOf("gate"));
  });

  it("M4-R2: disambiguates duplicate maskedFields labels and aborts with unknown if focus mutates after clearFirst", async () => {
    const hDup = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
        [2, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      ]),
    );
    let capturedMasked: Record<string, string> | undefined;
    (hDup.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      vi.fn(async (_t: number, target: { ref?: string }) => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: target.ref === "@e1" ? 1 : 2,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Name",
        origin: "https://example.com",
      }));
    const checkOrConsume = vi.fn(
      async (input: { humanDetails: { maskedFields?: Record<string, string> } }) => {
        capturedMasked = input.humanDetails.maskedFields;
        return { ok: true as const };
      },
    );

    await expect(
      executeFillForm(
        hDup.ctx,
        hDup.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "Alice" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "text", value: "Bob" },
          ],
        },
        LEASE,
        {
          heldInputs: hDup.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume,
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toThrow();

    expect(capturedMasked).toEqual({
      Name: "[5 chars]",
      "Name (#2)": "[3 chars]",
    });

    // Post-clearFirst focus mutation returns outcome: "unknown" before insertText.
    const hClear = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "old" }],
      ]),
    );
    (hClear.deps.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
      tagName: "input",
      inputType: "text",
      disabled: false,
      readOnly: false,
      contentEditable: false,
      multiple: false,
      value: "old",
    }));
    let clearFocusCalls = 0;
    (hClear.deps.actionTarget as unknown as Record<string, unknown>).resolveFocusedRecipient = vi.fn(async () => {
      clearFocusCalls += 1;
      return clearFocusCalls >= 2
        ? makeRecipient(999)
        : makeRecipient(1);
    });
    await expect(
      executeFillForm(
        hClear.ctx,
        hClear.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new" },
          ],
        },
        LEASE,
        {
          heldInputs: hClear.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hClear.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R3: empty text field turning password on focus aborts before clear/insert", async () => {
    const h = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      ]),
      {
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Username"] } };
          }
          return {};
        },
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Username",
        origin: "https://example.com",
      }),
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).resolveFocusedRecipient = vi.fn(
      async () => ({ ...makeRecipient(1), sensitive: true }),
    );
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "secret123" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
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
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
    });
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("M4-R3: disambiguates colliding literal 'Name (#2)' maskedFields keys cleanly", async () => {
    const h = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
        [2, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
        [3, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      ]),
    );
    const labelByRef: Record<string, string> = {
      "@e1": "Name",
      "@e2": "Name (#2)",
      "@e3": "Name",
    };
    const idByRef: Record<string, number> = { "@e1": 1, "@e2": 2, "@e3": 3 };
    let capturedMasked: Record<string, string> | undefined;
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref: string }) => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: idByRef[target.ref] ?? 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: labelByRef[target.ref] ?? "Field",
        origin: "https://example.com",
      }),
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "a" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "text", value: "bb" },
            { target: { type: "ref", ref: "@e3", expectedAttachmentGeneration: "2" }, kind: "text", value: "ccc" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(
              async (input: { humanDetails: { maskedFields?: Record<string, string> } }) => {
                capturedMasked = input.humanDetails.maskedFields;
                return { ok: true as const };
              },
            ),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toThrow();

    expect(capturedMasked).toEqual({
      Name: "[1 chars]",
      "Name (#2)": "[2 chars]",
      "Name (#3)": "[3 chars]",
    });
  });

  it("M4-R3: coordinate fill into contenteditable child <p> succeeds with approval binding", async () => {
    const h = makeHarness(
      new Map<number, FormControlInspection>([
        [10, { tagName: "p", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "old" }],
        [11, { tagName: "div", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "updated" }],
      ]),
      {
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "P", attributes: ["aria-label", "Editor"] } };
          }
          return {};
        },
      },
    );
    const childLeaf = { ...makeRecipient(10), tagName: "p", sensitive: false };
    const editorParent = { ...makeRecipient(11), tagName: "div", editable: true, sensitive: false };
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Editor",
        origin: "https://example.com",
      }),
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).resolvePointerTarget = vi.fn(
      async () => childLeaf,
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).revalidatePointerTarget = vi.fn(
      async (_t, rec) => rec,
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).resolveFocusedRecipient = vi.fn(
      async () => editorParent,
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).verifyFullSelectionOwned = vi.fn(
      async () => true,
    );
    let inspectCalls = 0;
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
      async (_t: number, rec: { backendNodeId: number }) => {
        inspectCalls += 1;
        return {
          tagName: rec.backendNodeId === 11 ? "div" : "p",
          inputType: "",
          disabled: false,
          readOnly: false,
          contentEditable: true,
          multiple: false,
          value: inspectCalls >= 4 ? "updated" : "old",
        };
      },
    );

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          {
            target: { type: "coords", x: 10, y: 10, expectedDocumentGeneration: "2" },
            kind: "text",
            value: "updated",
          },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Editor" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const })),
        },
        authorityRevision: 1,
      },
    );
    expect(res.value.filledCount).toBe(1);
  });

  it("M4-R14: rejects field approval label drift right before mutating value with STALE_ELEMENT_REF and zero input events when approvalConsumed is true", async () => {
    let fieldLabel = "Email";
    const h = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      ]),
      {
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", fieldLabel] } };
          }
          return {};
        },
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Email",
        origin: "https://example.com",
      }),
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      fieldLabel = "Bank account";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "alice@example.com" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(h.calls.filter((c) => c.method.startsWith("Input."))).toEqual([]);
  });

  it("M4-R15: approved fill_form allows dynamic submit button text ('Pay $0' -> 'Pay $50') after filling fields", async () => {
    let submitLabel = "Pay $0";
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
          submitLabel = `Pay $${String(params.text)}`;
        }
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "INPUT", attributes: ["aria-label", "Amount"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Pay $0",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Amount",
              origin: "https://example.com",
            },
    );
    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "50" }],
        submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      },
    );
    expect(res.value.filledCount).toBe(1);
    expect(submitLabel).toBe("Pay $50");
    const submitMouseEvents = h.calls
      .filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      )
      .map((c) => c.params.type);
    expect(submitMouseEvents).toContain("mousePressed");
    expect(submitMouseEvents).toContain("mouseReleased");
  });

  it("M4-R16: rejects confirmed submitTarget label drift when no preceding field mutated with STALE_ELEMENT_REF and zero mouse events", async () => {
    let submitLabel = "Review details";
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "checkbox", disabled: false, readOnly: false, contentEditable: false, multiple: false, checked: true, value: "on" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "INPUT", attributes: ["type", "checkbox", "aria-label", "Agree"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Agree",
              origin: "https://example.com",
            },
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      submitLabel = "Publish now";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "checkbox", value: "true" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          (c.params.type === "mouseMoved" || c.params.type === "mousePressed"),
      ),
    ).toEqual([]);
  });

  it("M4-R17: rejects confirmed submitTarget label drift after empty text focus-only click with STALE_ELEMENT_REF and zero submit mouse events", async () => {
    let submitLabel = "Review details";
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "INPUT", attributes: ["aria-label", "Note"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Note",
              origin: "https://example.com",
            },
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      submitLabel = "Publish now";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });
    expect(h.calls.filter((c) => c.method === "Input.insertText" || c.method === "Input.dispatchKeyEvent")).toEqual([]);
    const fieldMouseEvents = h.calls
      .filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === fieldPoint.x &&
          c.params.y === fieldPoint.y,
      )
      .map((c) => c.params.type);
    expect(fieldMouseEvents).toContain("mousePressed");
    expect(fieldMouseEvents).toContain("mouseReleased");
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y &&
          (c.params.type === "mouseMoved" ||
            c.params.type === "mousePressed" ||
            c.params.type === "mouseReleased"),
      ),
    ).toEqual([]);
  });

  it("M4-R18: rejects confirmed submitTarget label drift after empty contenteditable clear no-op with STALE_ELEMENT_REF and zero submit mouse events", async () => {
    let submitLabel = "Review details";
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "div", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "DIV", attributes: ["contenteditable", "true", "aria-label", "Note"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Note",
              origin: "https://example.com",
            },
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      submitLabel = "Publish now";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });
    expect(
      h.calls.some(
        (c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace",
      ),
    ).toBe(true);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y &&
          (c.params.type === "mouseMoved" ||
            c.params.type === "mousePressed" ||
            c.params.type === "mouseReleased"),
      ),
    ).toEqual([]);
  });

  it("M4-R18: rejects confirmed submitTarget label drift after coords click in child leaf of unchanged contenteditable ancestor", async () => {
    let submitLabel = "Review details";
    let sawIntermediateEmptyBeforeInsert = false;
    const leafPoint = { x: 24, y: 34 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      // Child leaf reports empty value while focused contenteditable ancestor already holds "keep".
      [10, { tagName: "span", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "" }],
      [1, { tagName: "div", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "keep" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          controls.set(1, { ...controls.get(1)!, value: "" });
        }
        if (method === "Input.insertText") {
          if (controls.get(1)?.value === "") {
            sawIntermediateEmptyBeforeInsert = true;
          }
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        }
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : id === 1
              ? { node: { nodeName: "DIV", attributes: ["contenteditable", "true", "aria-label", "Note"] } }
              : { node: { nodeName: "SPAN", attributes: ["aria-label", "Note"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        if (target.type === "coords") {
          return { ...makeRecipient(10), point: leafPoint };
        }
        const id = Number((target.ref ?? "@e2").slice(2));
        return { ...makeRecipient(id), point: submitPoint };
      },
    );
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(1), point: leafPoint }),
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { type: string; ref?: string }) =>
        target.type === "ref" && target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 10,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Note",
              origin: "https://example.com",
            },
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      submitLabel = "Publish now";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "coords", x: leafPoint.x, y: leafPoint.y, expectedDocumentGeneration: "1" },
              kind: "text",
              value: "keep",
            },
          ],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });
    expect(sawIntermediateEmptyBeforeInsert).toBe(true);
    expect(
      h.calls.some(
        (c) => c.method === "Input.insertText" && c.params.text === "keep",
      ),
    ).toBe(true);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y &&
          (c.params.type === "mouseMoved" ||
            c.params.type === "mousePressed" ||
            c.params.type === "mouseReleased"),
      ),
    ).toEqual([]);
  });

  it("M4-R18: rejects confirmed submitTarget label drift after populated text input receives identical value with STALE_ELEMENT_REF and zero submit mouse events", async () => {
    let submitLabel = "Review details";
    let sawIntermediateEmptyBeforeInsert = false;
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "keep" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          controls.set(1, { ...controls.get(1)!, value: "" });
        }
        if (method === "Input.insertText") {
          if (controls.get(1)?.value === "") {
            sawIntermediateEmptyBeforeInsert = true;
          }
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        }
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "INPUT", attributes: ["aria-label", "Note"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Note",
              origin: "https://example.com",
            },
    );
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      submitLabel = "Publish now";
    });
    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "keep" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });
    expect(sawIntermediateEmptyBeforeInsert).toBe(true);
    expect(
      h.calls.some(
        (c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace",
      ),
    ).toBe(true);
    expect(
      h.calls.some(
        (c) => c.method === "Input.insertText" && c.params.text === "keep",
      ),
    ).toBe(true);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y &&
          (c.params.type === "mouseMoved" ||
            c.params.type === "mousePressed" ||
            c.params.type === "mouseReleased"),
      ),
    ).toEqual([]);
  });

  it("M4-R19: rejects reordered select options leaving wrong option at target index on trusted-arrow path with CDP_COMMAND_FAILED and zero submit mouse events", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "A",
          selectedIndex: 0,
          options: [
            { index: 0, value: "A", text: "Option A", disabled: false, groupDisabled: false },
            { index: 1, value: "B", text: "Option B", disabled: false, groupDisabled: false },
          ],
        },
      ],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.key === "ArrowDown") {
          controls.set(1, {
            ...controls.get(1)!,
            value: "A",
            selectedIndex: 1,
            options: [
              { index: 0, value: "B", text: "Option B", disabled: false, groupDisabled: false },
              { index: 1, value: "A", text: "Option A", disabled: false, groupDisabled: false },
            ],
          });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "B" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(0);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "ArrowDown")).toBe(true);
    expect(h.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(false);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R19: rejects reordered select options leaving wrong option at target index on scripted-select path with CDP_COMMAND_FAILED and zero submit mouse events", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "A",
          selectedIndex: 0,
          options: [
            { index: 0, value: "A", text: "Option A", disabled: false, groupDisabled: false },
            { index: 1, value: "B", text: "Option B", disabled: false, groupDisabled: false },
          ],
        },
      ],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      isMac: true,
      onSend: (method) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 88 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-88" } };
        if (method === "Runtime.callFunctionOn") {
          controls.set(1, {
            ...controls.get(1)!,
            value: "A",
            selectedIndex: 1,
            options: [
              { index: 0, value: "B", text: "Option B", disabled: false, groupDisabled: false },
              { index: 1, value: "A", text: "Option A", disabled: false, groupDisabled: false },
            ],
          });
          return { result: { value: { ok: true, changed: true, selectedIndex: 1 } } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "B" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(0);
    expect(h.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(true);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R19: rejects checked checkbox requesting 'false' that morphs into text input with absent checked during click", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "checkbox", disabled: false, multiple: false, value: "on", checked: true }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          controls.set(1, { tagName: "input", inputType: "text", disabled: false, multiple: false, value: "on" });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "checkbox", value: "false" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(0);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R19: rejects radio morphing into checked checkbox during click with CDP_COMMAND_FAILED and zero submit mouse events", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "radio", disabled: false, multiple: false, value: "r1", checked: false }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          controls.set(1, { tagName: "input", inputType: "checkbox", disabled: false, multiple: false, value: "r1", checked: true });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "radio", value: "true" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(0);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R19: rejects text input morphing into button with matching value during edit with CDP_COMMAND_FAILED and zero submit mouse events", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          controls.set(1, { tagName: "button", inputType: "button", disabled: false, contentEditable: false, multiple: false, value: String(params.text) });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "matched" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(0);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it.each(["ref", "coords"] as const)(
    "M4-R19: uses post-focus baseline uniformly for %s target when focus changes value ('old' -> 'keep') and rejects submit caption drift with zero submit mouse events",
    async (mode) => {
      let submitLabel = "Review details";
      let sawIntermediateEmptyBeforeInsert = false;
      const fieldPoint = { x: 20, y: 30 };
      const submitPoint = { x: 140, y: 260 };
      const controls = new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "old" }],
        [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
      ]);
      const h = makeHarness(controls, {
        onSend: (method, params) => {
          if (
            method === "Input.dispatchMouseEvent" &&
            params.type === "mouseReleased" &&
            params.x === fieldPoint.x &&
            params.y === fieldPoint.y
          ) {
            controls.set(1, { ...controls.get(1)!, value: "keep" });
          }
          if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
            controls.set(1, { ...controls.get(1)!, value: "" });
          }
          if (method === "Input.insertText") {
            if (controls.get(1)?.value === "") {
              sawIntermediateEmptyBeforeInsert = true;
            }
            controls.set(1, { ...controls.get(1)!, value: String(params.text) });
          }
          if (method === "DOM.describeNode") {
            const id = Number(params.backendNodeId);
            return id === 2
              ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
              : { node: { nodeName: "INPUT", attributes: ["aria-label", "Note"] } };
          }
          return {};
        },
      });
      (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
        async (_t: number, _d: string, target: { type: string; ref?: string }) => {
          if (target.type === "coords") {
            return { ...makeRecipient(1), point: fieldPoint };
          }
          const id = Number((target.ref ?? "@e1").slice(2));
          return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
        },
      );
      (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
        async () => ({ ...makeRecipient(1), point: fieldPoint }),
      );
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async (_t: number, target: { type: string; ref?: string }) =>
          target.type === "ref" && target.ref === "@e2"
            ? {
                frameId: "root",
                sessionId: null,
                sessionIncarnation: 1,
                childDocRevision: 0,
                backendNodeId: 2,
                ancestorFrameDeps: [],
                sensitive: false,
                label: "Review details",
                origin: "https://example.com",
              }
            : {
                frameId: "root",
                sessionId: null,
                sessionIncarnation: 1,
                childDocRevision: 0,
                backendNodeId: 1,
                ancestorFrameDeps: [],
                sensitive: false,
                label: "Note",
                origin: "https://example.com",
              },
      );
      (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        submitLabel = "Publish now";
      });

      const fieldTarget =
        mode === "ref"
          ? ({ type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" } as const)
          : ({ type: "coords", x: fieldPoint.x, y: fieldPoint.y, expectedDocumentGeneration: "1" } as const);

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [{ target: fieldTarget, kind: "text", value: "keep" }],
            submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            m4Gate: {
              getApprovalContinuation: () => undefined,
              getRequester: () => ({ clientSessionId: "client-1" }),
              validateContinuationIfPresent: async () => ({ ok: true as const }),
              checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
            },
            authorityRevision: 1,
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF" },
      });

      expect(sawIntermediateEmptyBeforeInsert).toBe(true);
      expect(
        h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "keep"),
      ).toBe(true);
      expect(
        h.calls.filter(
          (c) =>
            c.method === "Input.dispatchMouseEvent" &&
            c.params.x === submitPoint.x &&
            c.params.y === submitPoint.y &&
            (c.params.type === "mouseMoved" ||
              c.params.type === "mousePressed" ||
              c.params.type === "mouseReleased"),
        ),
      ).toEqual([]);
    },
  );

  it.each(["trusted-arrow", "scripted"] as const)(
    "M4-R20: rejects duplicate-caption <select> leaving second matching option selected on %s path with CDP_COMMAND_FAILED and zero submit mouse events",
    async (mode) => {
      const fieldPoint = { x: 20, y: 30 };
      const submitPoint = { x: 140, y: 260 };
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "select",
            inputType: "",
            disabled: false,
            multiple: false,
            value: "B",
            selectedIndex: 1,
            options: [
              { index: 0, value: "A", text: "Standard", disabled: false, groupDisabled: false },
              { index: 1, value: "B", text: "Standard", disabled: false, groupDisabled: false },
            ],
          },
        ],
        [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
      ]);
      const h = makeHarness(controls, {
        isMac: mode === "scripted",
        onSend: (method) => {
          if (method === "Page.createIsolatedWorld") return { executionContextId: 90 };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-90" } };
          if (method === "Runtime.callFunctionOn") {
            // Simulate selection remaining unchanged at B (index 1).
            return { result: { value: { ok: true, changed: false, selectedIndex: 1 } } };
          }
          return {};
        },
      });
      (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
        async (_t: number, _d: string, target: { type: string; ref?: string }) => {
          const id = Number((target.ref ?? "@e1").slice(2));
          return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
        },
      );

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: "select",
                value: "Standard",
              },
            ],
            submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
      });

      expect(h.ctx.progress.fieldsCompleted).toBe(0);
      if (mode === "trusted-arrow") {
        expect(
          h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "ArrowUp"),
        ).toBe(true);
        expect(h.calls.some((c) => c.method === "Page.createIsolatedWorld")).toBe(false);
      } else {
        expect(h.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(true);
      }
      expect(
        h.calls.filter(
          (c) =>
            c.method === "Input.dispatchMouseEvent" &&
            c.params.x === submitPoint.x &&
            c.params.y === submitPoint.y,
        ),
      ).toEqual([]);
    },
  );

  it("M4-R20: rejects postFocusControl returning sensitive: true after non-sensitive focused recipient with ACTION_DENIED_BY_POLICY before clear or insert", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "seed", sensitive: false }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: "Submit" }] } }
            : { node: { nodeName: "INPUT", attributes: ["aria-label", "Code"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint, sensitive: false };
      },
    );
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(1), point: fieldPoint, sensitive: false }),
    );
    let inspectCount = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        if (r.backendNodeId === 1) {
          inspectCount += 1;
          // Phase 1 and Phase 2 pre-focus see non-sensitive text; post-focus sees empty password control.
          if (inspectCount >= 3) {
            return {
              tagName: "input",
              inputType: "password",
              disabled: false,
              readOnly: false,
              contentEditable: false,
              multiple: false,
              value: "",
              sensitive: true,
            };
          }
        }
        return controls.get(r.backendNodeId)!;
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: target.ref === "@e2" ? 2 : 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: target.ref === "@e2" ? "Submit" : "Code",
        origin: "https://example.com",
      }),
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "secret" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
    });

    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R20: skips trusted arrow when DOM.focus moves <select> to target option, keeps anyFieldChanged false, and rejects submit caption drift with STALE_ELEMENT_REF", async () => {
    let submitLabel = "Review details";
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "DOM.focus") {
          controls.set(1, { ...controls.get(1)!, value: "b", selectedIndex: 1 });
          submitLabel = "Publish now";
        }
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 2
            ? { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: submitLabel }] } }
            : { node: { nodeName: "SELECT", attributes: ["aria-label", "Tier"] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_t: number, target: { ref?: string }) =>
        target.ref === "@e2"
          ? {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 2,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Review details",
              origin: "https://example.com",
            }
          : {
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 1,
              ancestorFrameDeps: [],
              sensitive: false,
              label: "Tier",
              origin: "https://example.com",
            },
    );

    let caught: unknown;
    try {
      await executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });
    expect(h.ctx.progress.mutatingDispatched).toBe(true);
    expect(mapActionError(caught, h.ctx.progress).protocolError).toMatchObject({
      code: "STALE_ELEMENT_REF",
      outcome: "unknown",
      retryable: false,
    });

    expect(h.calls.some((c) => c.method === "DOM.focus")).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    expect(
      h.calls.some(
        (c) => c.method === "Page.createIsolatedWorld" && c.params.worldName === "agy-form-select",
      ),
    ).toBe(false);
    expect(
      h.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R20: rejects <input type='button' contenteditable='true'> in both pre-edit validation and post-mutation verification with zero submit mouse events", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };

    // Pre-edit validation rejects upfront before any mutation.
    const preControls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "button", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "matched" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const hPre = makeHarness(preControls);
    await expect(
      executeFillForm(
        hPre.ctx,
        hPre.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "matched" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: hPre.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "INVALID_PARAMS", outcome: "not_started" },
    });
    expect(hPre.calls).toEqual([]);

    // Post-mutation verifyPostMutationControl rejects even if value matches.
    const postControls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const hPost = makeHarness(postControls, {
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          postControls.set(1, {
            tagName: "input",
            inputType: "button",
            disabled: false,
            readOnly: false,
            contentEditable: true,
            multiple: false,
            value: String(params.text),
          });
        }
        return {};
      },
    });
    (hPost.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );
    await expect(
      executeFillForm(
        hPost.ctx,
        hPost.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "matched" }],
          submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
        },
        LEASE,
        {
          heldInputs: hPost.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });
    expect(hPost.ctx.progress.fieldsCompleted).toBe(0);
    expect(
      hPost.calls.filter(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toEqual([]);
  });

  it("M4-R21: accepts <select> that disables itself in its change handler and submits cleanly", async () => {
    const fieldPoint = { x: 20, y: 30 };
    const submitPoint = { x: 140, y: 260 };
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
      [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.key === "ArrowDown" && params.type === "rawKeyDown") {
          controls.set(1, { ...controls.get(1)!, disabled: true, value: "b", selectedIndex: 1 });
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, _d: string, target: { type: string; ref?: string }) => {
        const id = Number((target.ref ?? "@e1").slice(2));
        return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
      },
    );

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
        submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.value.filledCount).toBe(1);
    expect(
      h.calls.some(
        (c) =>
          c.method === "Input.dispatchMouseEvent" &&
          c.params.type === "mousePressed" &&
          c.params.x === submitPoint.x &&
          c.params.y === submitPoint.y,
      ),
    ).toBe(true);
  });

  it.each([
    ["trusted-arrow", "focusedSelect"],
    ["trusted-arrow", "postFocusSelect"],
    ["scripted", "focusedSelect"],
    ["scripted", "postFocusSelect"],
  ] as const)(
    "M4-R21: rejects post-DOM.focus <select> gaining autocomplete='cc-exp-month' (%s, %s) with ACTION_DENIED_BY_POLICY and zero arrow/scripted mutations",
    async (mode, flipAt) => {
      const options =
        mode === "scripted"
          ? [
              { index: 0, value: "a", text: "Jan", disabled: false, groupDisabled: false },
              { index: 1, value: "b", text: "Feb", disabled: false, groupDisabled: false },
              { index: 2, value: "c", text: "Mar", disabled: false, groupDisabled: false },
            ]
          : [
              { index: 0, value: "a", text: "Jan", disabled: false, groupDisabled: false },
              { index: 1, value: "b", text: "Feb", disabled: false, groupDisabled: false },
            ];
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "select",
            inputType: "",
            disabled: false,
            multiple: false,
            value: "a",
            selectedIndex: 0,
            sensitive: false,
            options,
          },
        ],
      ]);
      const h = makeHarness(controls, {
        isMac: false,
        onSend: (method, params) => {
          if (method === "DOM.focus") {
            if (mode === "scripted") {
              // Shift options after focus so trusted-arrow falls through to scripted path.
              controls.set(1, {
                ...controls.get(1)!,
                selectedIndex: 2,
                value: "c",
                sensitive: flipAt === "postFocusSelect",
              });
            } else if (flipAt === "postFocusSelect") {
              controls.set(1, { ...controls.get(1)!, sensitive: true });
            }
          }
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "SELECT", attributes: ["aria-label", "Month"] } };
          }
          void params;
          return {};
        },
      });
      (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
        async () => ({ ...makeRecipient(1), sensitive: false }),
      );
      (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
        async () => ({ ...makeRecipient(1), sensitive: flipAt === "focusedSelect" }),
      );
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 1,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "Month",
          origin: "https://example.com",
        }),
      );

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: "select",
                value: "b",
              },
            ],
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            m4Gate: {
              getApprovalContinuation: () => undefined,
              getRequester: () => ({ clientSessionId: "client-1" }),
              validateContinuationIfPresent: async () => ({ ok: true as const }),
              checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
            },
            authorityRevision: 1,
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
      });

      expect(h.ctx.progress.mutatingDispatched).toBe(true);
      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
      expect(h.calls.some((c) => c.method === "Runtime.callFunctionOn")).toBe(false);
    },
  );

  it("M4-R21: rejects focus check failing after DOM.focus before dispatching arrow keys", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, { isMac: false });
    let focusCalls = 0;
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        focusCalls += 1;
        throw {
          protocolError: {
            code: "STALE_ELEMENT_REF",
            message: "Focus moved after DOM.focus.",
            outcome: "unknown",
            retryable: false,
          },
        };
      },
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF" },
    });

    expect(focusCalls).toBe(1);
    expect(h.ctx.progress.mutatingDispatched).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("M4-R21: executes actual applyScriptedSelect functionDeclaration via node:vm for reorder, no-op, missing/disabled/sensitive/ineligible cases", async () => {
    interface FakeOption {
      value: string;
      text?: string;
      textContent?: string;
      disabled: boolean;
      index: number;
      parentElement?: { tagName: string; disabled: boolean };
    }
    interface FakeSelect {
      isConnected: boolean;
      tagName: string;
      multiple: boolean;
      disabled: boolean;
      selectedIndex: number;
      options: FakeOption[];
      getAttribute: (name: string) => string | null;
      matches: (selector: string) => boolean;
      dispatchEvent: (ev: { type: string; bubbles?: boolean }) => boolean;
    }

    const runInVm = (
      fnDecl: string,
      el: FakeSelect,
      requestedValue: string,
      allowSensitive: boolean,
    ) => {
      const context = vm.createContext({
        Event: class FakeEvent {
          public type: string;
          public bubbles: boolean;
          constructor(type: string, init?: { bubbles?: boolean }) {
            this.type = type;
            this.bubbles = Boolean(init?.bubbles);
          }
        },
      });
      const fn = vm.runInContext(`(${fnDecl})`, context) as (
        val: string,
        allow: boolean,
      ) => { ok: boolean; changed?: boolean; selectedIndex?: number; code?: string; reason?: string };
      return fn.call(el, requestedValue, allowSensitive);
    };

    const makeFakeSelect = (
      opts: Array<{ value: string; text?: string; textContent?: string; disabled?: boolean; groupDisabled?: boolean }>,
      overrides?: Partial<{
        isConnected: boolean;
        selectedIndex: number;
        multiple: boolean;
        disabled: boolean;
        ariaDisabled: string | null;
        matchesDisabled: boolean;
        autocomplete: string | null;
        tagName: string;
      }>,
    ) => {
      const events: string[] = [];
      const el: FakeSelect = {
        isConnected: overrides?.isConnected ?? true,
        tagName: overrides?.tagName ?? "SELECT",
        multiple: overrides?.multiple ?? false,
        disabled: overrides?.disabled ?? false,
        selectedIndex: overrides?.selectedIndex ?? 0,
        options: opts.map((o, i) => ({
          value: o.value,
          ...(o.text !== undefined ? { text: o.text } : {}),
          ...(o.textContent !== undefined ? { textContent: o.textContent } : {}),
          disabled: Boolean(o.disabled),
          index: i,
          ...(o.groupDisabled ? { parentElement: { tagName: "OPTGROUP", disabled: true } } : {}),
        })),
        getAttribute: (name: string) => {
          const lower = name.toLowerCase();
          if (lower === "autocomplete") return overrides?.autocomplete ?? null;
          if (lower === "aria-disabled") return overrides?.ariaDisabled ?? null;
          return null;
        },
        matches: (selector: string) => selector === ":disabled" && Boolean(overrides?.matchesDisabled),
        dispatchEvent: (ev) => {
          events.push(ev.type);
          return true;
        },
      };
      return { el, events };
    };

    // 1. Reorder A,B,C -> A,C,B during DOM.resolveNode selects B (index 2), NOT C (index 1).
    const reordered = makeFakeSelect([
      { value: "A", text: "Alpha" },
      { value: "C", text: "Gamma" },
      { value: "B", text: "Beta" },
    ]);
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "A",
          selectedIndex: 0,
          options: [
            { index: 0, value: "A", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "B", text: "Beta", disabled: false, groupDisabled: false },
            { index: 2, value: "C", text: "Gamma", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    let capturedFnDecl = "";
    const h = makeHarness(controls, {
      isMac: true,
      onSend: (method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 33 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-33" } };
        if (method === "Runtime.callFunctionOn") {
          capturedFnDecl = String(params.functionDeclaration);
          const args = params.arguments as Array<{ value: unknown }>;
          const result = runInVm(
            capturedFnDecl,
            reordered.el,
            String(args[0]!.value),
            Boolean(args[1]!.value),
          );
          if (result.ok) {
            controls.set(1, {
              tagName: "select",
              inputType: "",
              disabled: false,
              multiple: false,
              value: reordered.el.options[reordered.el.selectedIndex]!.value,
              selectedIndex: reordered.el.selectedIndex,
              options: reordered.el.options.map((o) => ({
                index: o.index,
                value: o.value,
                text: String(o.text ?? o.textContent ?? ""),
                disabled: o.disabled,
                groupDisabled: false,
              })),
            });
          }
          return { result: { value: result } };
        }
        return {};
      },
    });

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "B" }],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.value.filledCount).toBe(1);
    expect(reordered.el.selectedIndex).toBe(2);
    expect(reordered.el.options[reordered.el.selectedIndex]!.value).toBe("B");
    expect(reordered.events).toEqual(["input", "change"]);

    // 2. Already on B -> ok: true, changed: false, ZERO events.
    const alreadyB = makeFakeSelect(
      [
        { value: "A", text: "Alpha" },
        { value: "B", text: "Beta" },
      ],
      { selectedIndex: 1 },
    );
    expect(runInVm(capturedFnDecl, alreadyB.el, "B", false)).toEqual({
      ok: true,
      changed: false,
      selectedIndex: 1,
    });
    expect(alreadyB.events).toEqual([]);

    // 3. Missing option -> rejected, ZERO events.
    const missing = makeFakeSelect([{ value: "A", text: "Alpha" }], { selectedIndex: 0 });
    expect(runInVm(capturedFnDecl, missing.el, "Z", false)).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "option_not_found",
    });
    expect(missing.el.selectedIndex).toBe(0);
    expect(missing.events).toEqual([]);

    // 4. Disabled option & disabled optgroup -> rejected, ZERO events.
    const disabledOpt = makeFakeSelect(
      [
        { value: "A", text: "Alpha" },
        { value: "B", text: "Beta", disabled: true },
      ],
      { selectedIndex: 0 },
    );
    expect(runInVm(capturedFnDecl, disabledOpt.el, "B", false)).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "option_disabled",
    });
    expect(disabledOpt.el.selectedIndex).toBe(0);
    expect(disabledOpt.events).toEqual([]);

    const disabledGroup = makeFakeSelect(
      [
        { value: "A", text: "Alpha" },
        { value: "B", text: "Beta", groupDisabled: true },
      ],
      { selectedIndex: 0 },
    );
    expect(runInVm(capturedFnDecl, disabledGroup.el, "B", false)).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "option_disabled",
    });
    expect(disabledGroup.el.selectedIndex).toBe(0);
    expect(disabledGroup.events).toEqual([]);

    // 5. Sensitive select (autocomplete="cc-exp-month") -> rejected with ACTION_DENIED_BY_POLICY, ZERO events.
    const sensitive = makeFakeSelect(
      [
        { value: "01", text: "Jan" },
        { value: "02", text: "Feb" },
      ],
      { selectedIndex: 0, autocomplete: "shipping cc-exp-month" },
    );
    expect(runInVm(capturedFnDecl, sensitive.el, "02", false)).toEqual({
      ok: false,
      code: "ACTION_DENIED_BY_POLICY",
      reason: "sensitive_select",
    });
    expect(sensitive.el.selectedIndex).toBe(0);
    expect(sensitive.events).toEqual([]);

    // Allowed sensitive select succeeds when allowSensitive is true.
    expect(runInVm(capturedFnDecl, sensitive.el, "02", true)).toEqual({
      ok: true,
      changed: true,
      selectedIndex: 1,
    });
    expect(sensitive.events).toEqual(["input", "change"]);

    // 6. Direct scripted call propagates ACTION_DENIED_BY_POLICY from VM result.
    const sensitiveControls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "01",
          selectedIndex: 0,
          sensitive: false,
          options: [
            { index: 0, value: "01", text: "Jan", disabled: false, groupDisabled: false },
            { index: 1, value: "02", text: "Feb", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const sensitiveLive = makeFakeSelect(
      [
        { value: "01", text: "Jan" },
        { value: "02", text: "Feb" },
      ],
      { selectedIndex: 0, autocomplete: "cc-exp-month" },
    );
    const hSens = makeHarness(sensitiveControls, {
      isMac: true,
      onSend: (method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 34 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-34" } };
        if (method === "Runtime.callFunctionOn") {
          const args = params.arguments as Array<{ value: unknown }>;
          return {
            result: {
              value: runInVm(
                String(params.functionDeclaration),
                sensitiveLive.el,
                String(args[0]!.value),
                Boolean(args[1]!.value),
              ),
            },
          };
        }
        return {};
      },
    });
    await expect(
      executeFillForm(
        hSens.ctx,
        hSens.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "02" }],
        },
        LEASE,
        {
          heldInputs: hSens.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
    });
    expect(sensitiveLive.el.selectedIndex).toBe(0);
    expect(sensitiveLive.events).toEqual([]);

    // 7. Ineligible select (disabled / multiple / wrong tag) -> rejected, ZERO events.
    const disabledSel = makeFakeSelect(
      [
        { value: "A", text: "Alpha" },
        { value: "B", text: "Beta" },
      ],
      { disabled: true },
    );
    expect(runInVm(capturedFnDecl, disabledSel.el, "B", false)).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "ineligible_select",
    });
    expect(disabledSel.events).toEqual([]);
  });

  it("M4-R22: coordinate-targeted contentEditable editor succeeds in confirmed mode when child leaf text differs from host aria-label", async () => {
    const leafPoint = { x: 24, y: 34 };
    const controls = new Map<number, FormControlInspection>([
      [10, { tagName: "p", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "hello" }],
      [11, { tagName: "div", inputType: "", disabled: false, readOnly: false, contentEditable: true, multiple: false, value: "hello" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          controls.set(11, { ...controls.get(11)!, value: "" });
        }
        if (method === "Input.insertText") {
          controls.set(11, { ...controls.get(11)!, value: String(params.text) });
        }
        if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 11
            ? { node: { nodeName: "DIV", attributes: ["contenteditable", "true", "aria-label", "Message body"] } }
            : { node: { nodeName: "P", attributes: [], children: [{ nodeType: 3, nodeValue: "hello" }] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(10), point: leafPoint, sensitive: false }),
    );
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(11), point: leafPoint, sensitive: false }),
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "hello",
        origin: "https://example.com",
      }),
    );

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          {
            target: { type: "coords", x: leafPoint.x, y: leafPoint.y, expectedDocumentGeneration: "1" },
            kind: "text",
            value: "updated message",
          },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Compose" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      },
    );

    expect(res.value.filledCount).toBe(1);
    expect(controls.get(11)!.value).toBe("updated message");
  });

  it("M4-R22: input whose placeholder is removed on focus succeeds in confirmed mode", async () => {
    let placeholderRemoved = false;
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          placeholderRemoved = true;
        }
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        }
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "INPUT",
              attributes: placeholderRemoved ? ["type", "text"] : ["type", "text", "placeholder", "Enter email"],
            },
          };
        }
        return {};
      },
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Enter email",
        origin: "https://example.com",
      }),
    );

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "alice@example.com" },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      },
    );

    expect(placeholderRemoved).toBe(true);
    expect(res.value.filledCount).toBe(1);
    expect(controls.get(1)!.value).toBe("alice@example.com");
  });

  it("M4-R22: interrupted DOM.focus throwing dialog_active marks mutatingDispatched true (outcome unknown, retryable false)", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method) => {
        if (method === "DOM.focus") {
          controls.set(1, { ...controls.get(1)!, value: "b", selectedIndex: 1 });
          throw {
            protocolError: {
              code: "CDP_COMMAND_FAILED",
              message: "Dialog opened during focus.",
              outcome: "not_started",
              retryable: true,
              details: { reason: "dialog_active" },
            },
          };
        }
        return {};
      },
    });

    let caught: unknown;
    try {
      await executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(h.ctx.progress.mutatingDispatched).toBe(true);
    expect(mapActionError(caught, h.ctx.progress).protocolError).toMatchObject({
      code: "CDP_COMMAND_FAILED",
      outcome: "unknown",
      retryable: false,
    });
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
  });

  it("M4-R22: postFocusControl, postClearControl, and postFocusSelect with isFocused === false reject with STALE_ELEMENT_REF before editing/insertion/ArrowDown", async () => {
    // 1. postFocusControl.isFocused === false before performClearFirst / Input.insertText
    const hPreClear = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "old", isFocused: true }],
      ]),
    );
    let preClearInspects = 0;
    (hPreClear.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        preClearInspects += 1;
        return {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "old",
          isFocused: preClearInspects < 3,
        };
      },
    );
    await expect(
      executeFillForm(
        hPreClear.ctx,
        hPreClear.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new" }],
        },
        LEASE,
        {
          heldInputs: hPreClear.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hPreClear.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    expect(hPreClear.calls.some((c) => c.method === "Input.insertText")).toBe(false);

    // 2. postClearControl.isFocused === false before Input.insertText
    const hPostClear = makeHarness(
      new Map<number, FormControlInspection>([
        [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "old", isFocused: true }],
      ]),
      {
        onSend: (method, params) => {
          if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
            hPostClear.controlsByNode.set(1, { ...hPostClear.controlsByNode.get(1)!, value: "", isFocused: false });
          }
          return {};
        },
      },
    );
    await expect(
      executeFillForm(
        hPostClear.ctx,
        hPostClear.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new" }],
        },
        LEASE,
        {
          heldInputs: hPostClear.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hPostClear.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(true);
    expect(hPostClear.calls.some((c) => c.method === "Input.insertText")).toBe(false);

    // 3. postFocusSelect.isFocused === false before ArrowDown
    const hSelect = makeHarness(
      new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "select",
            inputType: "",
            disabled: false,
            multiple: false,
            value: "a",
            selectedIndex: 0,
            isFocused: true,
            options: [
              { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
              { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
            ],
          },
        ],
      ]),
      {
        isMac: false,
        onSend: (method) => {
          if (method === "DOM.focus") {
            hSelect.controlsByNode.set(1, { ...hSelect.controlsByNode.get(1)!, isFocused: false });
          }
          return {};
        },
      },
    );
    await expect(
      executeFillForm(
        hSelect.ctx,
        hSelect.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
        },
        LEASE,
        {
          heldInputs: hSelect.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hSelect.calls.some((c) => c.method === "Input.dispatchKeyEvent")).toBe(false);
    expect(hSelect.deps.actionTarget.resolveFocusedRecipient).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["exceptionDetails", { result: { value: { ok: true, changed: true } }, exceptionDetails: { text: "boom" } }],
    ["missing result", {}],
    ["null value", { result: { value: null } }],
    ["numeric value", { result: { value: 1 } }],
    ["malformed ok without boolean changed", { result: { value: { ok: true } } }],
  ] as const)(
    "M4-R22: applyScriptedSelect rejects %s with CDP_COMMAND_FAILED and zero submit mouse events",
    async (_label, response) => {
      const fieldPoint = { x: 20, y: 30 };
      const submitPoint = { x: 140, y: 260 };
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "select",
            inputType: "",
            disabled: false,
            multiple: false,
            value: "a",
            selectedIndex: 0,
            options: [
              { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
              { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
            ],
          },
        ],
        [2, { tagName: "button", inputType: "submit", disabled: false, multiple: false, value: "" }],
      ]);
      const h = makeHarness(controls, {
        isMac: true,
        onSend: (method) => {
          if (method === "Page.createIsolatedWorld") return { executionContextId: 44 };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-44" } };
          if (method === "Runtime.callFunctionOn") return response;
          return {};
        },
      });
      (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
        async (_t: number, _d: string, target: { type: string; ref?: string }) => {
          const id = Number((target.ref ?? "@e1").slice(2));
          return { ...makeRecipient(id), point: id === 2 ? submitPoint : fieldPoint };
        },
      );

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
            submitTarget: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
      });

      expect(
        h.calls.filter(
          (c) =>
            c.method === "Input.dispatchMouseEvent" &&
            c.params.x === submitPoint.x &&
            c.params.y === submitPoint.y,
        ),
      ).toEqual([]);
    },
  );

  it("M4-R22: SCRIPTED_SELECT_DECLARATION rejects disconnected, aria-disabled, fieldset-disabled selects and matches unified opt.text", async () => {
    let capturedFnDecl = "";
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      isMac: true,
      onSend: (method, params) => {
        if (method === "Page.createIsolatedWorld") return { executionContextId: 55 };
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-55" } };
        if (method === "Runtime.callFunctionOn") {
          capturedFnDecl = String(params.functionDeclaration);
          controls.set(1, { ...controls.get(1)!, value: "b", selectedIndex: 1 });
          return { result: { value: { ok: true, changed: true, selectedIndex: 1 } } };
        }
        return {};
      },
    });
    await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" }],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(capturedFnDecl).not.toBe("");

    const runVm = (el: Record<string, unknown>, requestedValue: string) => {
      const context = vm.createContext({
        Event: class FakeEvent {
          public type: string;
          public bubbles: boolean;
          constructor(type: string, init?: { bubbles?: boolean }) {
            this.type = type;
            this.bubbles = Boolean(init?.bubbles);
          }
        },
      });
      const fn = vm.runInContext(`(${capturedFnDecl})`, context) as (
        val: string,
        allow: boolean,
      ) => { ok: boolean; changed?: boolean; selectedIndex?: number; code?: string; reason?: string };
      return fn.call(el, requestedValue, false);
    };

    const baseSelect = (overrides?: Record<string, unknown>) => {
      const events: string[] = [];
      return {
        events,
        el: {
          isConnected: true,
          tagName: "SELECT",
          multiple: false,
          disabled: false,
          selectedIndex: 0,
          options: [
            { value: "a", text: "Alpha", textContent: "  Alpha  ", disabled: false, index: 0 },
            { value: "b", text: "Beta", textContent: "  Beta  ", disabled: false, index: 1 },
          ],
          getAttribute: () => null,
          matches: () => false,
          dispatchEvent: (ev: { type: string }) => {
            events.push(ev.type);
            return true;
          },
          ...overrides,
        },
      };
    };

    // 1. Disconnected select rejected with zero events.
    const disconnected = baseSelect({ isConnected: false });
    expect(runVm(disconnected.el, "b")).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "ineligible_select",
    });
    expect(disconnected.events).toEqual([]);

    // 2. aria-disabled="true" select rejected with zero events.
    const ariaDisabled = baseSelect({
      getAttribute: (name: string) => (name === "aria-disabled" ? "true" : null),
    });
    expect(runVm(ariaDisabled.el, "b")).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "ineligible_select",
    });
    expect(ariaDisabled.events).toEqual([]);

    // 3. Inherited <fieldset disabled> (matches(':disabled') === true) rejected with zero events.
    const fieldsetDisabled = baseSelect({
      matches: (sel: string) => sel === ":disabled",
    });
    expect(runVm(fieldsetDisabled.el, "b")).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "ineligible_select",
    });
    expect(fieldsetDisabled.events).toEqual([]);

    // 4. Unified opt.text matching: "Beta" matches option with textContent "  Beta  " and opt.text "Beta".
    const unified = baseSelect();
    expect(runVm(unified.el, "Beta")).toEqual({
      ok: true,
      changed: true,
      selectedIndex: 1,
    });
    expect(unified.el.selectedIndex).toBe(1);
    expect(unified.events).toEqual(["input", "change"]);

    // And raw padded textContent "  Beta  " does NOT match when opt.text is "Beta".
    const padded = baseSelect();
    expect(runVm(padded.el, "  Beta  ")).toEqual({
      ok: false,
      code: "CDP_COMMAND_FAILED",
      reason: "option_not_found",
    });
    expect(padded.el.selectedIndex).toBe(0);
    expect(padded.events).toEqual([]);

    // Falls back to textContent when opt.text is undefined (minimal fake DOM).
    const fallback = baseSelect({
      options: [
        { value: "a", textContent: "Alpha", disabled: false, index: 0 },
        { value: "b", textContent: "Beta", disabled: false, index: 1 },
      ],
    });
    expect(runVm(fallback.el, "Beta")).toEqual({
      ok: true,
      changed: true,
      selectedIndex: 1,
    });
    expect(fallback.events).toEqual(["input", "change"]);
  });

  it("M4-R21: rejects text field that becomes readOnly after performClearFirst before Input.insertText", async () => {
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, contentEditable: false, multiple: false, value: "old" }],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          controls.set(1, { ...controls.get(1)!, value: "", readOnly: true });
        }
        return {};
      },
    });

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new" }],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "CDP_COMMAND_FAILED", outcome: "unknown", retryable: false },
    });

    expect(
      h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace"),
    ).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R23: open Shadow DOM text fill and adjacent select succeed when isFocused is true and reject with STALE_ELEMENT_REF when false", async () => {
    const makeShadowControls = (textFocused: boolean, selectFocused: boolean) =>
      new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "input",
            inputType: "text",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: "",
            isFocused: textFocused,
          },
        ],
        [
          2,
          {
            tagName: "select",
            inputType: "",
            disabled: false,
            multiple: false,
            value: "a",
            selectedIndex: 0,
            isFocused: selectFocused,
            options: [
              { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
              { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
            ],
          },
        ],
      ]);

    const okControls = makeShadowControls(true, true);
    const hOk = makeHarness(okControls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          okControls.set(1, { ...okControls.get(1)!, value: String(params.text) });
        } else if (method === "Input.dispatchKeyEvent" && params.key === "ArrowDown" && params.type === "rawKeyDown") {
          okControls.set(2, { ...okControls.get(2)!, value: "b", selectedIndex: 1 });
        }
        return {};
      },
    });
    const okRes = await executeFillForm(
      hOk.ctx,
      hOk.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "shadow-ok" },
          { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" },
        ],
      },
      LEASE,
      {
        heldInputs: hOk.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Shadow" },
      },
    );
    expect(okRes.value.filledCount).toBe(2);
    expect(okControls.get(1)!.value).toBe("shadow-ok");
    expect(okControls.get(2)!.value).toBe("b");

    // Text isFocused: false rejects with STALE_ELEMENT_REF
    const badTextControls = makeShadowControls(false, true);
    const hBadText = makeHarness(badTextControls, { isMac: false });
    await expect(
      executeFillForm(
        hBadText.ctx,
        hBadText.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "shadow-fail" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" },
          ],
        },
        LEASE,
        {
          heldInputs: hBadText.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Shadow" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hBadText.calls.some((c) => c.method === "Input.insertText")).toBe(false);

    // Adjacent select isFocused: false rejects with STALE_ELEMENT_REF
    const badSelectControls = makeShadowControls(true, false);
    const hBadSelect = makeHarness(badSelectControls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "Input.insertText") {
          badSelectControls.set(1, { ...badSelectControls.get(1)!, value: String(params.text) });
        }
        return {};
      },
    });
    await expect(
      executeFillForm(
        hBadSelect.ctx,
        hBadSelect.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "shadow-ok" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" },
          ],
        },
        LEASE,
        {
          heldInputs: hBadSelect.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Shadow" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hBadSelect.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "ArrowDown")).toBe(false);
  });

  it("M4-R23: passes { deferRelease: true } only on postFocusControl, postClearControl, and postFocusSelect", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "old",
          isFocused: true,
        },
      ],
      [
        2,
        {
          tagName: "select",
          inputType: "",
          disabled: false,
          multiple: false,
          value: "a",
          selectedIndex: 0,
          isFocused: true,
          options: [
            { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
            { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
          ],
        },
      ],
    ]);
    const h = makeHarness(controls, {
      isMac: false,
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.key === "Backspace" && params.type === "rawKeyDown") {
          controls.set(1, { ...controls.get(1)!, value: "" });
        } else if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        } else if (method === "Input.dispatchKeyEvent" && params.key === "ArrowDown" && params.type === "rawKeyDown") {
          controls.set(2, { ...controls.get(2)!, value: "b", selectedIndex: 1 });
        }
        return {};
      },
    });

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "new" },
          { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "select", value: "b" },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(res.value.filledCount).toBe(2);

    const inspectSpy = h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>;
    const observed = inspectSpy.mock.calls.map((call) => ({
      nodeId: (call[1] as ValidatedRecipient).backendNodeId,
      options: call[3] as { deferRelease?: boolean } | undefined,
    }));
    // Expected order:
    // Phase 1: node 1 (eager), node 2 (eager)
    // Phase 2 node 1: initial (eager), postFocusControl (deferred), postClearControl (deferred), after (eager)
    // Phase 2 node 2: initial (eager), postFocusSelect (deferred), after (eager)
    expect(observed).toEqual([
      { nodeId: 1, options: undefined },
      { nodeId: 2, options: undefined },
      { nodeId: 1, options: undefined },
      { nodeId: 1, options: { deferRelease: true } },
      { nodeId: 1, options: { deferRelease: true } },
      { nodeId: 1, options: undefined },
      { nodeId: 2, options: undefined },
      { nodeId: 2, options: { deferRelease: true } },
      { nodeId: 2, options: undefined },
    ]);
  });

  it("M4-R23: rejects approved same-control explicit aria-label drift with STALE_ELEMENT_REF and zero extra CDP calls", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });

    const cases: Array<{
      label: string;
      kind: "text" | "select";
      initialValue: string;
      targetValue: string;
      initialAria: string | undefined;
      boundLabel: string;
      driftPhase: "postFocus" | "postClear";
      driftedAria: string;
    }> = [
      {
        label: "text postFocusControl changed aria-label",
        kind: "text",
        initialValue: "",
        targetValue: "secret",
        initialAria: "Email",
        boundLabel: "Email",
        driftPhase: "postFocus",
        driftedAria: "Account Number",
      },
      {
        label: "text postFocusControl added mismatched aria-label",
        kind: "text",
        initialValue: "",
        targetValue: "secret",
        initialAria: undefined,
        boundLabel: "Email",
        driftPhase: "postFocus",
        driftedAria: "Account Number",
      },
      {
        label: "text postClearControl changed aria-label",
        kind: "text",
        initialValue: "old",
        targetValue: "secret",
        initialAria: "Email",
        boundLabel: "Email",
        driftPhase: "postClear",
        driftedAria: "Account Number",
      },
      {
        label: "text postClearControl added mismatched aria-label",
        kind: "text",
        initialValue: "old",
        targetValue: "secret",
        initialAria: undefined,
        boundLabel: "Email",
        driftPhase: "postClear",
        driftedAria: "Account Number",
      },
      {
        label: "select postFocusSelect changed aria-label",
        kind: "select",
        initialValue: "a",
        targetValue: "b",
        initialAria: "Email",
        boundLabel: "Email",
        driftPhase: "postFocus",
        driftedAria: "Account Number",
      },
      {
        label: "select postFocusSelect added mismatched aria-label",
        kind: "select",
        initialValue: "a",
        targetValue: "b",
        initialAria: undefined,
        boundLabel: "Email",
        driftPhase: "postFocus",
        driftedAria: "Account Number",
      },
    ];

    for (const tc of cases) {
      const baseControl: FormControlInspection =
        tc.kind === "text"
          ? {
              tagName: "input",
              inputType: "text",
              disabled: false,
              readOnly: false,
              contentEditable: false,
              multiple: false,
              value: tc.initialValue,
              isFocused: true,
              explicitAriaLabel: tc.initialAria,
            }
          : {
              tagName: "select",
              inputType: "",
              disabled: false,
              multiple: false,
              value: "a",
              selectedIndex: 0,
              isFocused: true,
              explicitAriaLabel: tc.initialAria,
              options: [
                { index: 0, value: "a", text: "Alpha", disabled: false, groupDisabled: false },
                { index: 1, value: "b", text: "Beta", disabled: false, groupDisabled: false },
              ],
            };
      const controls = new Map<number, FormControlInspection>([[1, baseControl]]);
      const h = makeHarness(controls, {
        isMac: false,
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return {
              node: {
                nodeName: tc.kind === "text" ? "INPUT" : "SELECT",
                attributes: tc.initialAria ? ["aria-label", tc.initialAria] : ["placeholder", tc.boundLabel],
              },
            };
          }
          if (tc.driftPhase === "postFocus") {
            if (
              (tc.kind === "text" && method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") ||
              (tc.kind === "select" && method === "DOM.focus")
            ) {
              controls.set(1, { ...controls.get(1)!, explicitAriaLabel: tc.driftedAria });
            }
          } else if (
            method === "Input.dispatchKeyEvent" &&
            params.type === "rawKeyDown" &&
            params.key === "Backspace"
          ) {
            controls.set(1, { ...controls.get(1)!, value: "", explicitAriaLabel: tc.driftedAria });
          }
          return {};
        },
      });
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 1,
          ancestorFrameDeps: [],
          sensitive: false,
          label: tc.boundLabel,
          origin: "https://example.com",
        }),
      );

      let callsAtDrift = -1;
      const origInspect = h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>;
      origInspect.mockImplementation(async (_t: number, r: ValidatedRecipient) => {
        const snap = controls.get(r.backendNodeId)!;
        if (snap.explicitAriaLabel === tc.driftedAria && callsAtDrift === -1) {
          callsAtDrift = h.calls.length;
        }
        return snap;
      });

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: tc.kind,
                value: tc.targetValue,
              },
            ],
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            m4Gate: makeM4Gate(),
            authorityRevision: 1,
          },
        ),
        tc.label,
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      expect(callsAtDrift, `${tc.label}: drift snapshot should have been observed`).toBeGreaterThanOrEqual(0);
      expect(h.calls.length, `${tc.label}: zero extra CDP calls after drift`).toBe(callsAtDrift);
      expect(h.calls.some((c) => c.method === "Input.insertText"), `${tc.label}: no insertText`).toBe(false);
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "ArrowDown"),
        `${tc.label}: no ArrowDown`,
      ).toBe(false);
    }
  });

  it("M4-R23: preserves placeholder removal (explicitAriaLabel undefined) and coord contentEditable leaf-to-ancestor rebind under approved drift check", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });

    // 1. Placeholder removal: explicitAriaLabel stays undefined on initial, postFocus, and postClear
    let placeholderRemoved = false;
    const phControls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "old",
          isFocused: true,
          explicitAriaLabel: undefined,
        },
      ],
    ]);
    const hPh = makeHarness(phControls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
          placeholderRemoved = true;
        } else if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          phControls.set(1, { ...phControls.get(1)!, value: "", explicitAriaLabel: undefined });
        } else if (method === "Input.insertText") {
          phControls.set(1, { ...phControls.get(1)!, value: String(params.text) });
        } else if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "INPUT",
              attributes: placeholderRemoved ? ["type", "text"] : ["type", "text", "placeholder", "Enter email"],
            },
          };
        }
        return {};
      },
    });
    (hPh.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Enter email",
        origin: "https://example.com",
      }),
    );
    const phRes = await executeFillForm(
      hPh.ctx,
      hPh.deps,
      {
        tabId: 3,
        fields: [{ target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "a@b.co" }],
      },
      LEASE,
      {
        heldInputs: hPh.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
        m4Gate: makeM4Gate(),
        authorityRevision: 1,
      },
    );
    expect(phRes.value.filledCount).toBe(1);
    expect(phControls.get(1)!.value).toBe("a@b.co");

    // 2. Coord contentEditable leaf-to-ancestor rebind even when ancestor has explicitAriaLabel !== leaf label
    const leafPoint = { x: 40, y: 50 };
    const ceControls = new Map<number, FormControlInspection>([
      [
        10,
        {
          tagName: "p",
          inputType: "",
          disabled: false,
          contentEditable: true,
          multiple: false,
          value: "hello",
          isFocused: true,
          explicitAriaLabel: undefined,
        },
      ],
      [
        11,
        {
          tagName: "div",
          inputType: "",
          disabled: false,
          contentEditable: true,
          multiple: false,
          value: "hello",
          isFocused: true,
          explicitAriaLabel: "Message body",
        },
      ],
    ]);
    const hCe = makeHarness(ceControls, {
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.type === "rawKeyDown" && params.key === "Backspace") {
          ceControls.set(11, { ...ceControls.get(11)!, value: "" });
        } else if (method === "Input.insertText") {
          ceControls.set(11, { ...ceControls.get(11)!, value: String(params.text) });
        } else if (method === "DOM.describeNode") {
          const id = Number(params.backendNodeId);
          return id === 11
            ? { node: { nodeName: "DIV", attributes: ["contenteditable", "true", "aria-label", "Message body"] } }
            : { node: { nodeName: "P", attributes: [], children: [{ nodeType: 3, nodeValue: "hello" }] } };
        }
        return {};
      },
    });
    (hCe.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(10), point: leafPoint, sensitive: false }),
    );
    (hCe.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockImplementation(
      async () => ({ ...makeRecipient(11), point: leafPoint, sensitive: false }),
    );
    (hCe.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "hello",
        origin: "https://example.com",
      }),
    );
    const ceRes = await executeFillForm(
      hCe.ctx,
      hCe.deps,
      {
        tabId: 3,
        fields: [
          {
            target: { type: "coords", x: leafPoint.x, y: leafPoint.y, expectedDocumentGeneration: "1" },
            kind: "text",
            value: "updated",
          },
        ],
      },
      LEASE,
      {
        heldInputs: hCe.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Compose" },
        m4Gate: makeM4Gate(),
        authorityRevision: 1,
      },
    );
    expect(ceRes.value.filledCount).toBe(1);
    expect(ceControls.get(11)!.value).toBe("updated");
  });

  it("M4-R23: rejects two-field form upfront in Phase 1 when field 2 is disabled (inherited fieldset disabled) with zero mutations to field 1", async () => {
    const controls = new Map<number, FormControlInspection>([
      [1, { tagName: "input", inputType: "text", disabled: false, readOnly: false, multiple: false, value: "initial" }],
      [2, { tagName: "input", inputType: "text", disabled: true, readOnly: false, multiple: false, value: "" }],
    ]);
    const h = makeHarness(controls);

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            { target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" }, kind: "text", value: "mutated" },
            { target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" }, kind: "text", value: "blocked" },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Fieldset Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "INVALID_PARAMS", outcome: "not_started", retryable: false },
    });

    expect(h.calls).toHaveLength(0);
    expect(h.ctx.progress.mutatingDispatched).toBe(false);
    expect(h.ctx.progress.fieldsCompleted).toBeUndefined();
    expect(controls.get(1)!.value).toBe("initial");
  });

  it("M4-R24: normalizes approved label whitespace for newly added aria-label and rejects >128-char newly added labels fail-closed", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });
    const runTextFill = async (opts: {
      boundLabel: string;
      initialAria: string | undefined;
      postFocusAria: string | undefined;
      initialValue?: string;
      targetValue?: string;
    }) => {
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "input",
            inputType: "text",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: opts.initialValue ?? "",
            isFocused: true,
            explicitAriaLabel: opts.initialAria,
          },
        ],
      ]);
      const h = makeHarness(controls, {
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return {
              node: {
                nodeName: "INPUT",
                attributes: opts.initialAria
                  ? ["aria-label", opts.initialAria]
                  : ["placeholder", opts.boundLabel],
              },
            };
          }
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
            controls.set(1, { ...controls.get(1)!, explicitAriaLabel: opts.postFocusAria });
          } else if (method === "Input.insertText") {
            controls.set(1, { ...controls.get(1)!, value: String(params.text) });
          }
          return {};
        },
      });
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 1,
          ancestorFrameDeps: [],
          sensitive: false,
          label: opts.boundLabel,
          origin: "https://example.com",
        }),
      );
      return executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: opts.targetValue ?? "user@example.com",
            },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: makeM4Gate(),
          authorityRevision: 1,
        },
      );
    };

    // 1. Approved label with repeated whitespace matches normalized newly added aria-label.
    const wsOk = await runTextFill({
      boundLabel: "Email  address",
      initialAria: undefined,
      postFocusAria: "Email address",
    });
    expect(wsOk.value.filledCount).toBe(1);

    // 2. Newly added aria-label >128 chars sharing the 128-char prefix rejects fail-closed.
    const prefix128 = "x".repeat(128);
    await expect(
      runTextFill({
        boundLabel: prefix128,
        initialAria: undefined,
        postFocusAria: `${prefix128}-extra`,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    // 3. Pre-existing >128-char aria-label unchanged on focus passes; suffix change rejects.
    const longInitial = `${prefix128}-orig`;
    const longOk = await runTextFill({
      boundLabel: prefix128,
      initialAria: longInitial,
      postFocusAria: longInitial,
    });
    expect(longOk.value.filledCount).toBe(1);

    await expect(
      runTextFill({
        boundLabel: prefix128,
        initialAria: longInitial,
        postFocusAria: `${prefix128}-swap`,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
  });

  it("M4-R24: rejects select-all aria-label drift inside verifyFullSelectionOwned before Backspace for both non-empty and empty replacements", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });

    for (const targetValue of ["replacement", ""]) {
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "input",
            inputType: "text",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: "old",
            isFocused: true,
            explicitAriaLabel: "Email",
          },
        ],
      ]);
      const h = makeHarness(controls, {
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          // Select-all mutates explicit aria-label while preserving full selection.
          if (method === "Input.dispatchKeyEvent" && params.type === "keyUp" && params.code === "KeyA") {
            controls.set(1, { ...controls.get(1)!, explicitAriaLabel: "Account Number" });
          }
          return {};
        },
      });
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 1,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "Email",
          origin: "https://example.com",
        }),
      );
      let capturedExpected: unknown;
      (h.deps.actionTarget.verifyFullSelectionOwned as ReturnType<typeof vi.fn>).mockImplementation(
        async (
          _tabId: number,
          r: ValidatedRecipient,
          _ctx: OperationContext,
          opts?: { expectedExplicitAriaLabel?: { initial?: string; approvedLabel?: string } },
        ) => {
          capturedExpected = opts?.expectedExplicitAriaLabel;
          const curAria = controls.get(r.backendNodeId)?.explicitAriaLabel;
          if (
            opts?.expectedExplicitAriaLabel?.initial !== undefined &&
            curAria !== opts.expectedExplicitAriaLabel.initial
          ) {
            const { PolicyError, makeProtocolError } = await import("../min-policy.js");
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                "Target explicit aria-label changed before clearing selection.",
                "unknown",
                false,
              ),
            );
          }
          return true;
        },
      );

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: "text",
                value: targetValue,
              },
            ],
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            m4Gate: makeM4Gate(),
            authorityRevision: 1,
          },
        ),
        `targetValue=${JSON.stringify(targetValue)}`,
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      expect(capturedExpected).toEqual({ initial: "Email", approvedLabel: "Email" });
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace"),
        `zero Backspace events for targetValue=${JSON.stringify(targetValue)}`,
      ).toBe(false);
    }
  });

  it("M4-R25: rejects select-all sensitivity escalation before Backspace for both non-empty and empty replacements", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });

    for (const targetValue of ["hello", ""]) {
      let becameSensitive = false;
      const controls = new Map<number, FormControlInspection>([
        [
          1,
          {
            tagName: "input",
            inputType: "text",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: "old",
            sensitive: false,
            isFocused: true,
            explicitAriaLabel: "Email",
          },
        ],
      ]);
      const h = makeHarness(controls, {
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          if (method === "Input.dispatchKeyEvent" && params.type === "keyUp" && params.code === "KeyA") {
            becameSensitive = true;
          }
          return {};
        },
      });
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 1,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "Email",
          origin: "https://example.com",
        }),
      );
      let capturedAllowedSensitive: unknown;
      (h.deps.actionTarget.verifyFullSelectionOwned as ReturnType<typeof vi.fn>).mockImplementation(
        async (
          _tabId: number,
          _r: ValidatedRecipient,
          _ctx: OperationContext,
          opts?: { allowedSensitive?: boolean },
        ) => {
          capturedAllowedSensitive = opts?.allowedSensitive;
          if (opts?.allowedSensitive === false && becameSensitive) {
            const { PolicyError, makeProtocolError } = await import("../min-policy.js");
            throw new PolicyError(
              makeProtocolError(
                "ACTION_DENIED_BY_POLICY",
                "Target became an unapproved sensitive control before clearing selection.",
                "unknown",
                false,
              ),
            );
          }
          return true;
        },
      );

      await expect(
        executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [
              {
                target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
                kind: "text",
                value: targetValue,
              },
            ],
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            m4Gate: makeM4Gate(),
            authorityRevision: 1,
          },
        ),
        `targetValue=${JSON.stringify(targetValue)}`,
      ).rejects.toMatchObject({
        protocolError: {
          code: "ACTION_DENIED_BY_POLICY",
          outcome: "unknown",
          retryable: false,
        },
      });

      expect(capturedAllowedSensitive).toBe(false);
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace"),
        `zero Backspace for targetValue=${JSON.stringify(targetValue)}`,
      ).toBe(false);
      expect(
        h.calls.some((c) => c.method === "Input.insertText"),
        `zero Input.insertText for targetValue=${JSON.stringify(targetValue)}`,
      ).toBe(false);
    }
  });

  it("M4-R25: rejects long >128-char aria-label suffix drift between Phase 1 and Phase 2 with not_started on field 0", async () => {
    const prefix128 = "x".repeat(128);
    const initialAria = `${prefix128}-orig`;
    const driftedAria = `${prefix128}-swap`;
    let inspectCount = 0;

    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          isFocused: true,
          explicitAriaLabel: initialAria,
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", driftedAria] } };
        }
        return {};
      },
    });
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_tabId: number, r: ValidatedRecipient) => {
        inspectCount += 1;
        if (inspectCount === 2) {
          controls.set(1, { ...controls.get(1)!, explicitAriaLabel: driftedAria });
        }
        return controls.get(r.backendNodeId)!;
      },
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: prefix128,
        origin: "https://example.com",
      }),
    );

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: "user@example.com",
            },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: false },
    });

    expect(h.ctx.progress.mutatingDispatched).toBe(false);
    expect(h.calls.some((c) => c.method.startsWith("Input."))).toBe(false);
  });

  it("M4-R25: guards ref-targeted contentEditable host aria-label on focus, select-all, and post-clear while allowing steady ref and coord targets", async () => {
    const makeM4Gate = () => ({
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    });

    const runCase = async (opts: {
      targetType: "ref" | "coords";
      driftAt: "none" | "focus" | "selectAll" | "postClear";
    }) => {
      const controls = new Map<number, FormControlInspection>([
        [
          10,
          {
            tagName: "div",
            inputType: "",
            disabled: false,
            readOnly: false,
            contentEditable: true,
            multiple: false,
            value: "draft",
            sensitive: false,
            isFocused: true,
            explicitAriaLabel: "Compose body",
          },
        ],
        [
          11,
          {
            tagName: "span",
            inputType: "",
            disabled: false,
            readOnly: false,
            contentEditable: true,
            multiple: false,
            value: "draft",
            sensitive: false,
            isFocused: false,
          },
        ],
      ]);
      const h = makeHarness(controls, {
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "DIV", attributes: ["aria-label", "Compose body"] } };
          }
          if (
            opts.driftAt === "focus" &&
            method === "Input.dispatchMouseEvent" &&
            params.type === "mouseReleased"
          ) {
            controls.set(10, { ...controls.get(10)!, explicitAriaLabel: "Delete account" });
          } else if (
            opts.driftAt === "selectAll" &&
            method === "Input.dispatchKeyEvent" &&
            params.type === "keyUp" &&
            params.code === "KeyA"
          ) {
            controls.set(10, { ...controls.get(10)!, explicitAriaLabel: "Delete account" });
          } else if (
            opts.driftAt === "postClear" &&
            method === "Input.dispatchKeyEvent" &&
            params.type === "keyUp" &&
            params.key === "Backspace"
          ) {
            controls.set(10, { ...controls.get(10)!, explicitAriaLabel: "Delete account" });
          } else if (method === "Input.insertText") {
            controls.set(10, { ...controls.get(10)!, value: String(params.text) });
          }
          return {};
        },
      });
      const childRec: ValidatedRecipient = {
        ...makeRecipient(11),
        pinnedBackendNodeId: 10,
        tagName: "span",
        sensitive: false,
      };
      const hostRec: ValidatedRecipient = {
        ...makeRecipient(10),
        tagName: "div",
        sensitive: false,
      };
      (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
        childRec,
      );
      (h.deps.actionTarget.revalidatePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
        childRec,
      );
      (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockResolvedValue(
        hostRec,
      );
      (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
        async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: opts.targetType === "ref" ? 10 : 11,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "Compose body",
          origin: "https://example.com",
        }),
      );
      (h.deps.actionTarget.verifyFullSelectionOwned as ReturnType<typeof vi.fn>).mockImplementation(
        async (
          _tabId: number,
          r: ValidatedRecipient,
          _ctx: OperationContext,
          verifyOpts?: { expectedExplicitAriaLabel?: { initial?: string; approvedLabel?: string } },
        ) => {
          const curAria = controls.get(r.backendNodeId)?.explicitAriaLabel;
          if (
            verifyOpts?.expectedExplicitAriaLabel?.initial !== undefined &&
            curAria !== verifyOpts.expectedExplicitAriaLabel.initial
          ) {
            const { PolicyError, makeProtocolError } = await import("../min-policy.js");
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                "Target explicit aria-label changed before clearing selection.",
                "unknown",
                false,
              ),
            );
          }
          return true;
        },
      );

      const target =
        opts.targetType === "ref"
          ? ({ type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" } as const)
          : ({ type: "coords", x: 20, y: 30, expectedDocumentGeneration: "1" } as const);

      return {
        h,
        controls,
        promise: executeFillForm(
          h.ctx,
          h.deps,
          {
            tabId: 3,
            fields: [{ target, kind: "text", value: "updated" }],
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Compose" },
            m4Gate: makeM4Gate(),
            authorityRevision: 1,
          },
        ),
      };
    };

    for (const driftAt of ["focus", "selectAll", "postClear"] as const) {
      const c = await runCase({ targetType: "ref", driftAt });
      await expect(c.promise, `ref driftAt=${driftAt}`).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });
      expect(
        c.h.calls.some((call) => call.method === "Input.insertText"),
        `zero insertText for ref driftAt=${driftAt}`,
      ).toBe(false);
    }

    // Steady ref-targeted contentEditable editor succeeds.
    const steadyRef = await runCase({ targetType: "ref", driftAt: "none" });
    expect((await steadyRef.promise).value.filledCount).toBe(1);
    expect(steadyRef.controls.get(10)!.value).toBe("updated");

    // Coord-targeted contentEditable editor continues to pass even if host label changes on focus.
    const coord = await runCase({ targetType: "coords", driftAt: "focus" });
    expect((await coord.promise).value.filledCount).toBe(1);
    expect(coord.controls.get(10)!.value).toBe("updated");
  });

  it("M4-R26: rejects ref-targeted contentEditable host >128-char explicit aria-label suffix drift between Phase 1 and Phase 2 before mutation", async () => {
    const prefix = "Compose ".padEnd(130, "a");
    const initialHostLabel = `${prefix}-1`;
    const driftedHostLabel = `${prefix}-2`;
    const controls = new Map<number, FormControlInspection>([
      [
        10,
        {
          tagName: "div",
          inputType: "",
          disabled: false,
          readOnly: false,
          contentEditable: true,
          multiple: false,
          value: "draft",
          sensitive: false,
          isFocused: true,
          explicitAriaLabel: initialHostLabel,
        },
      ],
      [
        11,
        {
          tagName: "span",
          inputType: "",
          disabled: false,
          readOnly: false,
          contentEditable: true,
          multiple: false,
          value: "draft",
          sensitive: false,
          isFocused: false,
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "DIV",
              attributes: ["aria-label", prefix.slice(0, 128)],
            },
          };
        }
        return {};
      },
    });
    const childRec: ValidatedRecipient = {
      ...makeRecipient(11),
      pinnedBackendNodeId: 10,
      tagName: "span",
      sensitive: false,
    };
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
      childRec,
    );
    (h.deps.actionTarget.revalidatePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
      childRec,
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: prefix.slice(0, 128),
        origin: "https://example.com",
      }),
    );
    let hostInspections = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        if (r.backendNodeId === 10) {
          hostInspections += 1;
          if (hostInspections === 2) {
            controls.set(10, { ...controls.get(10)!, explicitAriaLabel: driftedHostLabel });
          }
        }
        return controls.get(r.backendNodeId)!;
      },
    );

    const m4Gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    };

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: "updated",
            },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Compose" },
          m4Gate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: false },
    });

    expect(hostInspections).toBe(2);
    expect(h.ctx.progress.mutatingDispatched).toBe(false);
    expect(h.calls.some((c) => c.method.startsWith("Input."))).toBe(false);
  });

  it("M4-R26: allows ref-targeted contentEditable fill when child span changes its own aria-label while approved host aria-label is unchanged", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        10,
        {
          tagName: "div",
          inputType: "",
          disabled: false,
          readOnly: false,
          contentEditable: true,
          multiple: false,
          value: "draft",
          sensitive: false,
          isFocused: true,
          explicitAriaLabel: "Compose body",
        },
      ],
      [
        11,
        {
          tagName: "span",
          inputType: "",
          disabled: false,
          readOnly: false,
          contentEditable: true,
          multiple: false,
          value: "draft",
          sensitive: false,
          isFocused: false,
          explicitAriaLabel: "Child line 1",
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "DIV", attributes: ["aria-label", "Compose body"] } };
        }
        if (method === "Input.insertText") {
          controls.set(10, { ...controls.get(10)!, value: String(params.text) });
        }
        return {};
      },
    });
    const childRec: ValidatedRecipient = {
      ...makeRecipient(11),
      pinnedBackendNodeId: 10,
      tagName: "span",
      sensitive: false,
    };
    const hostRec: ValidatedRecipient = {
      ...makeRecipient(10),
      tagName: "div",
      sensitive: false,
    };
    (h.deps.actionTarget.resolvePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
      childRec,
    );
    (h.deps.actionTarget.revalidatePointerTarget as ReturnType<typeof vi.fn>).mockResolvedValue(
      childRec,
    );
    (h.deps.actionTarget.resolveFocusedRecipient as ReturnType<typeof vi.fn>).mockResolvedValue(
      hostRec,
    );
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Compose body",
        origin: "https://example.com",
      }),
    );
    let childInspections = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        if (r.backendNodeId === 11) {
          childInspections += 1;
          if (childInspections === 2) {
            controls.set(11, {
              ...controls.get(11)!,
              explicitAriaLabel: "Child line 2",
            });
          }
        }
        return controls.get(r.backendNodeId)!;
      },
    );

    const m4Gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    };

    const res = await executeFillForm(
      h.ctx,
      h.deps,
      {
        tabId: 3,
        fields: [
          {
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
            kind: "text",
            value: "updated",
          },
        ],
      },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Compose" },
        m4Gate,
        authorityRevision: 1,
      },
    );

    expect(res.value.filledCount).toBe(1);
    expect(controls.get(10)!.value).toBe("updated");
  });

  it("M4-R26: rejects initially absent explicit aria-label becoming a >128-char label sharing placeholder prefix between Phase 1 and Phase 2", async () => {
    const placeholder = "Enter note";
    const driftedAriaLabel = `${placeholder}${"z".repeat(125)}`;
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive: false,
          isFocused: true,
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return {
            node: {
              nodeName: "INPUT",
              attributes: ["placeholder", placeholder],
            },
          };
        }
        return {};
      },
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 1,
        ancestorFrameDeps: [],
        sensitive: false,
        label: placeholder,
        origin: "https://example.com",
      }),
    );
    let inspections = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        inspections += 1;
        if (inspections === 2) {
          controls.set(1, { ...controls.get(1)!, explicitAriaLabel: driftedAriaLabel });
        }
        return controls.get(r.backendNodeId)!;
      },
    );

    const m4Gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    };

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: "secret",
            },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Note" },
          m4Gate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: false },
    });

    expect(inspections).toBe(2);
    expect(h.ctx.progress.mutatingDispatched).toBe(false);
    expect(h.calls.some((c) => c.method.startsWith("Input."))).toBe(false);
  });

  it("M4-R26: rejects with unknown and fieldsCompleted=1 when field 2 explicit aria-label drifts between Phase 1 and Phase 2 after field 1 succeeds", async () => {
    const controls = new Map<number, FormControlInspection>([
      [
        1,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive: false,
          isFocused: true,
          explicitAriaLabel: "First name",
        },
      ],
      [
        2,
        {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive: false,
          isFocused: false,
          explicitAriaLabel: "Email address",
        },
      ],
    ]);
    const h = makeHarness(controls, {
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          const nodeId = Number(params.backendNodeId);
          return {
            node: {
              nodeName: "INPUT",
              attributes: [
                "aria-label",
                nodeId === 1 ? "First name" : "Email address",
              ],
            },
          };
        }
        if (method === "Input.insertText") {
          controls.set(1, { ...controls.get(1)!, value: String(params.text) });
        }
        return {};
      },
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async (_ctx: OperationContext, target: { ref?: string }) => {
        const isFirst = target.ref === "@e1";
        return {
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: isFirst ? 1 : 2,
          ancestorFrameDeps: [],
          sensitive: false,
          label: isFirst ? "First name" : "Email address",
          origin: "https://example.com",
        };
      },
    );
    let field2Inspections = 0;
    (h.deps.actionTarget.inspectFormControl as ReturnType<typeof vi.fn>).mockImplementation(
      async (_t: number, r: ValidatedRecipient) => {
        if (r.backendNodeId === 2) {
          field2Inspections += 1;
          if (field2Inspections === 2) {
            controls.set(2, {
              ...controls.get(2)!,
              explicitAriaLabel: "Delete account",
            });
          }
        }
        return controls.get(r.backendNodeId)!;
      },
    );

    const m4Gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
    };

    await expect(
      executeFillForm(
        h.ctx,
        h.deps,
        {
          tabId: 3,
          fields: [
            {
              target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: "Alice",
            },
            {
              target: { type: "ref", ref: "@e2", expectedAttachmentGeneration: "2" },
              kind: "text",
              value: "a@example.com",
            },
          ],
        },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          m4Gate,
          authorityRevision: 1,
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    expect(h.ctx.progress.fieldsCompleted).toBe(1);
    expect(controls.get(1)!.value).toBe("Alice");
    expect(h.calls.filter((c) => c.method === "Input.insertText")).toHaveLength(1);
  });
});
