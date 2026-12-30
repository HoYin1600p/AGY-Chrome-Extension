import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { type ActionDispatchDeps, HeldInputTracker, createInitialProgress } from "../action-dispatch.js";
import { executePressKey, executeType } from "../action-keyboard.js";
import { createActionTarget } from "../action-target.js";
import { ApprovalStore } from "../approval-store.js";
import { createM4Gate } from "../m4-gate.js";
import type { OperationContext, ValidatedRecipient } from "../m3-ports.js";
import { type LeaseRecord, PolicyError, type SessionStorageLike, makeProtocolError } from "../min-policy.js";
import { PolicyEngine } from "../policy-engine.js";
import { SettingsStore } from "../settings-store.js";

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 2,
  leaseGeneration: "1",
  attachmentGeneration: "3",
  documentGeneration: "5",
  resumeCredential: "b".repeat(64),
};

const RECIPIENT: ValidatedRecipient = {
  tabId: 2,
  attachmentGeneration: "3",
  documentGeneration: "5",
  frameId: "root",
  sessionId: null,
  sessionIncarnation: 1,
  origin: "https://example.com",
  backendNodeId: 42,
  childDocRevision: 0,
  ancestorFrameDeps: [],
  point: { x: 10, y: 20 },
  editable: true,
};

function makeHarness(overrides?: {
  selectionOwned?: boolean;
  isMac?: boolean;
  dialogActive?: () => boolean;
  onSend?: (method: string, params: Record<string, unknown>) => unknown;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const dialogListeners = new Set<() => void>();
  const emitDialog = (): void => {
    for (const l of dialogListeners) l();
  };

  const ctx: OperationContext = {
    tabId: 2,
    physicalAttachId: "phys-2",
    getAttachmentGeneration: () => "3",
    scopedCdp: {
      sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params: params ?? {} });
        return overrides?.onSend ? overrides.onSend(method, params ?? {}) : {};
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

  const registeredResources = new Map<string, unknown>();
  const scheduler = {
    ensureFocusEmulation: vi.fn().mockResolvedValue(undefined),
    registerResource: vi.fn((_t: number, _p: string, k: string, fn: unknown) => {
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
            dialogGeneration: "2",
            dialogType: "alert" as const,
            hasBrowserHandler: false,
            message: {
              origin: "https://example.com",
              boundary: "agy-untrusted-2222222222222222",
              content: "submitted",
            },
            url: "https://example.com",
          }
        : null,
    ),
  };

  const actionTarget = {
    resolvePointerTarget: vi.fn().mockResolvedValue(RECIPIENT),
    revalidatePointerTarget: vi.fn().mockResolvedValue(RECIPIENT),
    resolveFocusedRecipient: vi.fn().mockResolvedValue(RECIPIENT),
    verifyFullSelectionOwned: vi.fn().mockResolvedValue(overrides?.selectionOwned ?? true),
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
    attachmentCoordinator: { getAttachmentGeneration: () => "3" },
    dialogCoordinator,
    scheduler,
    isMac: overrides?.isMac ?? false,
  } as unknown as ActionDispatchDeps;

  return {
    ctx,
    deps,
    calls,
    actionTarget,
    registeredResources,
    heldInputs: new HeldInputTracker(deps.scheduler, deps.dialogCoordinator),
    emitDialog,
  };
}

describe("action-keyboard", () => {
  it("runs clearFirst with rawKeyDown KeyA selectAll (no text, no commands on keyUp) + verifyFullSelectionOwned before Backspace", async () => {
    const h = makeHarness({ selectionOwned: true, isMac: false });
    const res = await executeType(
      h.ctx,
      h.deps,
      { tabId: 2, text: "secret-pw", clearFirst: true, submit: true },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.value.charsTyped).toBe(9);
    // Secret text must NEVER appear in ActionDelta.summary!
    expect(res.delta.summary).not.toContain("secret-pw");
    expect(res.delta.summary).toContain("Typed 9 characters");

    expect(h.calls[0]).toEqual({
      method: "Input.dispatchKeyEvent",
      params: expect.objectContaining({
        type: "rawKeyDown",
        code: "KeyA",
        modifiers: 2,
        commands: ["selectAll"],
      }),
    });
    expect(h.calls[0]!.params.text).toBeUndefined();
    expect(h.calls[1]!.params.type).toBe("keyUp");
    expect(h.calls[1]!.params.commands).toBeUndefined();
    expect(h.calls[1]!.params.text).toBeUndefined();
    expect(h.actionTarget.verifyFullSelectionOwned).toHaveBeenCalledTimes(1);
    expect(h.calls[2]!.params.key).toBe("Backspace");
    expect(h.calls[4]).toEqual({ method: "Input.insertText", params: { text: "secret-pw" } });
    expect(h.calls[5]!.params.key).toBe("Enter");
  });

  it("refuses destructive Backspace when verifyFullSelectionOwned returns false", async () => {
    const h = makeHarness({ selectionOwned: false });
    await expect(
      executeType(
        h.ctx,
        h.deps,
        { tabId: 2, text: "abc", clearFirst: true },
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
      },
    });
    expect(h.calls.some((c) => c.params.key === "Backspace")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("types per code point with delayMs and revalidates focused recipient", async () => {
    const h = makeHarness();
    const res = await executeType(
      h.ctx,
      h.deps,
      { tabId: 2, text: "a😀b", delayMs: 1 },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(res.value.charsTyped).toBe(3);
    expect(h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text)).toEqual([
      "a",
      "😀",
      "b",
    ]);
    // 1 initial resolve + 2 revalidations before chars 2 and 3.
    expect(h.actionTarget.resolveFocusedRecipient).toHaveBeenCalledTimes(3);
  });

  it("tracks held non-modifier keys and modifiers on pressKey when main key opens a dialog", async () => {
    let dialogOpen = false;
    const holder: { emitDialog?: () => void } = {};
    const h = makeHarness({
      dialogActive: () => dialogOpen,
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.key === "Enter") {
          dialogOpen = true;
          holder.emitDialog?.();
        }
        return {};
      },
    });
    holder.emitDialog = h.emitDialog;

    const res = await executePressKey(
      h.ctx,
      h.deps,
      { tabId: 2, key: "Enter", modifiers: ["control"] },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );

    expect(res.delta.dialog?.dialogGeneration).toBe("2");
    expect(h.registeredResources.has("input:mod:ControlLeft")).toBe(true);
    expect(h.registeredResources.has("input:key:Enter")).toBe(true);
    expect(h.calls.map((c) => `${c.params.type}:${c.params.key}`)).toEqual([
      "keyDown:Control",
      "rawKeyDown:Enter",
    ]);
  });

  it("skips Backspace when clearFirst sees an empty control value", async () => {
    const h = makeHarness();
    (h.actionTarget as Record<string, unknown>).inspectFormControl = vi.fn().mockResolvedValue({
      tagName: "input",
      inputType: "email",
      disabled: false,
      multiple: false,
      value: "",
    });
    await executeType(
      h.ctx,
      h.deps,
      { tabId: 2, text: "a@b.com", clearFirst: true },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(h.calls.some((c) => c.params.key === "Backspace")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "a@b.com")).toBe(true);
    // Initial focus resolve + post-clearFirst revalidation.
    expect(h.actionTarget.resolveFocusedRecipient).toHaveBeenCalledTimes(2);
  });

  it("does not skip clearFirst on contentEditable elements even if inspectFormControl returns empty value", async () => {
    const h = makeHarness({ selectionOwned: true });
    (h.actionTarget as Record<string, unknown>).inspectFormControl = vi.fn().mockResolvedValue({
      tagName: "div",
      inputType: "",
      disabled: false,
      contentEditable: true,
      multiple: false,
      value: "",
    });
    await executeType(
      h.ctx,
      h.deps,
      { tabId: 2, text: "ce-new", clearFirst: true },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(h.actionTarget.verifyFullSelectionOwned).toHaveBeenCalledTimes(1);
    expect(h.calls.some((c) => c.params.key === "Backspace")).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "ce-new")).toBe(true);
  });

  it("passes expectedTarget for ref focus and allowAncestorMatch for coord focus", async () => {
    const hRef = makeHarness();
    await executePressKey(
      hRef.ctx,
      hRef.deps,
      { tabId: 2, key: "Enter", target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } },
      LEASE,
      {
        heldInputs: hRef.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(hRef.actionTarget.resolveFocusedRecipient).toHaveBeenCalledWith(
      2,
      "5",
      expect.objectContaining({
        expectedTarget: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" },
        expectedRecipient: null,
      }),
      hRef.ctx,
    );

    const hCoord = makeHarness();
    await executePressKey(
      hCoord.ctx,
      hCoord.deps,
      { tabId: 2, key: "Enter", target: { type: "coords", x: 10, y: 20, expectedDocumentGeneration: "5" } },
      LEASE,
      {
        heldInputs: hCoord.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    expect(hCoord.actionTarget.resolveFocusedRecipient).toHaveBeenCalledWith(
      2,
      "5",
      expect.objectContaining({
        expectedRecipient: RECIPIENT,
        allowAncestorMatch: true,
        expectedTarget: null,
      }),
      hCoord.ctx,
    );
  });

  it("revalidates focus after modifier press in pressKey and aborts main key as unknown on shift", async () => {
    let resolveCount = 0;
    const h = makeHarness();
    h.actionTarget.resolveFocusedRecipient = vi.fn(async () => {
      resolveCount += 1;
      if (resolveCount === 2) {
        const err = new Error("Focus moved after modifier");
        Object.assign(err, {
          protocolError: { code: "STALE_ELEMENT_REF", message: "focus moved", outcome: "unknown", retryable: false },
        });
        throw err;
      }
      return RECIPIENT;
    });

    await expect(
      executePressKey(
        h.ctx,
        h.deps,
        { tabId: 2, key: "k", modifiers: ["control"] },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(h.calls.map((c) => `${c.params.type}:${c.params.key}`)).toEqual(["keyDown:Control"]);
    expect(h.ctx.progress.mutatingDispatched).toBe(true);
  });

  it("does not run assertDocumentGeneration before post-main-key keyUp steps in executePressKey", async () => {
    const h = makeHarness();
    let assertCount = 0;
    let keyUpsSeen = 0;
    h.ctx.assertDocumentGeneration = vi.fn(() => {
      assertCount += 1;
      // If called during keyUp, throw to prove keyUp is never blocked by docGen shift!
      if (keyUpsSeen > 0) {
        throw new Error("assertDocumentGeneration must not run before keyUp!");
      }
    });
    const origSend = h.ctx.scopedCdp.sendCommand as unknown as (...args: unknown[]) => unknown;
    h.ctx.scopedCdp.sendCommand = vi.fn(async (target, method, params) => {
      if ((params as { type?: string })?.type === "keyUp") {
        keyUpsSeen += 1;
      }
      return origSend(target, method, params);
    }) as never;

    await executePressKey(
      h.ctx,
      h.deps,
      { tabId: 2, key: "k", modifiers: ["control"] },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
      },
    );
    // 1 before Control keyDown + 1 before k rawKeyDown = 2; 0 before keyUps.
    expect(assertCount).toBe(2);
    expect(keyUpsSeen).toBe(2);
  });

  it("pins docGen in executeType and asserts before insertText and submit enterDown (never enterUp)", async () => {
    let liveDocGen = "5";
    const h = makeHarness();
    (h.deps.policy as unknown as Record<string, unknown>).getDocumentGeneration = () => liveDocGen;
    const seenDocGens: string[] = [];
    const origResolve = h.actionTarget.resolveFocusedRecipient;
    h.actionTarget.resolveFocusedRecipient = vi.fn(async (t, docGen, opts, ctx) => {
      seenDocGens.push(docGen);
      if (seenDocGens.length === 1) {
        liveDocGen = "6"; // Simulate navigation mid-type
      }
      return origResolve(t, docGen, opts, ctx);
    });
    h.ctx.assertDocumentGeneration = vi.fn((expected) => {
      if (liveDocGen !== expected) {
        const err = new Error("Document generation changed");
        Object.assign(err, {
          protocolError: {
            code: "STALE_ELEMENT_REF",
            message: "doc replaced",
            outcome: "not_started",
            retryable: true,
          },
        });
        throw err;
      }
    });

    await expect(
      executeType(
        h.ctx,
        h.deps,
        { tabId: 2, text: "ab", delayMs: 1, submit: true },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
    expect(seenDocGens).toEqual(["5"]);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("refuses Backspace and insertText if docGen flips during verifyFullSelectionOwned in clearFirst", async () => {
    let liveDocGen = "5";
    const h = makeHarness({ selectionOwned: true });
    (h.deps.policy as unknown as Record<string, unknown>).getDocumentGeneration = () => liveDocGen;
    h.actionTarget.verifyFullSelectionOwned = vi.fn(async () => {
      liveDocGen = "6";
      return true;
    });
    h.ctx.assertDocumentGeneration = vi.fn((expected) => {
      if (liveDocGen !== expected) {
        const err = new Error("Document generation changed");
        Object.assign(err, {
          protocolError: {
            code: "STALE_ELEMENT_REF",
            message: "doc replaced",
            outcome: "unknown",
            retryable: false,
          },
        });
        throw err;
      }
    });

    await expect(
      executeType(
        h.ctx,
        h.deps,
        { tabId: 2, text: "new", clearFirst: true },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
    expect(h.calls.some((c) => c.params.key === "Backspace")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("blocks Backspace on childDocRevision drift or policy denial during verifyFullSelectionOwned", async () => {
    let childRev = 0;
    const hDrift = makeHarness({ selectionOwned: true });
    (hDrift.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );
    hDrift.actionTarget.verifyFullSelectionOwned = vi.fn(async () => {
      childRev = 1;
      return true;
    });

    await expect(
      executeType(
        hDrift.ctx,
        hDrift.deps,
        { tabId: 2, text: "new", clearFirst: true },
        LEASE,
        {
          heldInputs: hDrift.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(hDrift.calls.some((c) => c.params.key === "Backspace")).toBe(false);
    expect(hDrift.calls.some((c) => c.method === "Input.insertText")).toBe(false);

    let allowed = true;
    const hPolicy = makeHarness({ selectionOwned: true });
    (hPolicy.deps.targetResolver.isFrameAndAncestorsAllowedById as ReturnType<typeof vi.fn>).mockImplementation(
      () => allowed,
    );
    hPolicy.actionTarget.verifyFullSelectionOwned = vi.fn(async () => {
      allowed = false;
      return true;
    });

    await expect(
      executeType(
        hPolicy.ctx,
        hPolicy.deps,
        { tabId: 2, text: "new", clearFirst: true },
        LEASE,
        {
          heldInputs: hPolicy.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "PROTECTED_ORIGIN", outcome: "unknown", retryable: false },
    });
    expect(hPolicy.calls.some((c) => c.params.key === "Backspace")).toBe(false);
    expect(hPolicy.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("blocks executePressKey keyDown on childDocRevision drift before dispatching key", async () => {
    let childRev = 0;
    const h = makeHarness();
    (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );
    h.actionTarget.resolveFocusedRecipient = vi.fn(async () => {
      childRev = 1;
      return RECIPIENT;
    });

    await expect(
      executePressKey(
        h.ctx,
        h.deps,
        { tabId: 2, key: "Enter" },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: true },
    });
    expect(h.calls).toHaveLength(0);
  });

  it("keeps focusedRecipient immutable across Control modifier press so childDocRevision drift blocks main key", async () => {
    let childRev = 0;
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "Input.dispatchKeyEvent" && params.key === "Control") {
          childRev = 1;
        }
        return {};
      },
    });
    (h.deps.targetResolver.getChildDocRevision as ReturnType<typeof vi.fn>).mockImplementation(
      () => childRev,
    );
    // Simulate resolveFocusedRecipient returning same backendNodeId & sessionId with updated childDocRevision.
    h.actionTarget.resolveFocusedRecipient = vi.fn(async () => ({
      ...RECIPIENT,
      childDocRevision: childRev,
    }));

    await expect(
      executePressKey(
        h.ctx,
        h.deps,
        { tabId: 2, key: "a", modifiers: ["control"] },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(h.calls.map((c) => `${c.params.type}:${c.params.key}`)).toEqual(["keyDown:Control"]);
    expect(h.registeredResources.has("input:mod:ControlLeft")).toBe(true);
  });

  it("M4: browser_type inspects target BEFORE clicking, passes sensitive to m4Gate, and aborts unknown if post-focus shifts to sensitive", async () => {
    const order: string[] = [];
    const h = makeHarness();
    h.actionTarget.resolvePointerTarget = vi.fn(
      async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
        if (!opts.allowScroll) {
          throw new PolicyError(
            makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
          );
        }
        return { ...RECIPIENT, sensitive: true };
      },
    );
    const inspectTargetForApproval = vi.fn(async () => {
      order.push("inspect");
      return {
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 42,
        ancestorFrameDeps: [],
        sensitive: true,
        label: "Password",
        origin: "https://example.com",
      };
    });
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval =
      inspectTargetForApproval;
    const checkOrConsume = vi.fn(async (input: { sensitive?: boolean; humanDetails: { maskedFields?: Record<string, string> } }) => {
      order.push("gate");
      expect(input.sensitive).toBe(true);
      expect(input.humanDetails.maskedFields).toEqual({ text: "[REDACTED]" });
      return { ok: true as const };
    });

    await executeType(
      h.ctx,
      h.deps,
      {
        tabId: 2,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" },
        text: "top-secret",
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
    );

    expect(order).toEqual(["inspect", "gate"]);
    expect(checkOrConsume).toHaveBeenCalledTimes(1);

    // Targetless shift onto an unapproved sensitive field after focus emulation -> outcome: "unknown" (never APPROVAL_PENDING).
    const hShift = makeHarness();
    let focusCalls = 0;
    hShift.actionTarget.resolveFocusedRecipient = vi.fn(async () => {
      focusCalls += 1;
      return { ...RECIPIENT, sensitive: focusCalls >= 3 };
    });
    await expect(
      executeType(
        hShift.ctx,
        hShift.deps,
        { tabId: 2, text: "oops" },
        LEASE,
        {
          heldInputs: hShift.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Login" },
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
      protocolError: {
        code: "ACTION_DENIED_BY_POLICY",
        outcome: "unknown",
        retryable: false,
      },
    });
    expect(hShift.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4: browser_press_key passes textInsertingKey=false for Enter and true for 'a'", async () => {
    const h = makeHarness();
    const seen: Array<boolean | undefined> = [];
    const gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async (input: { textInsertingKey?: boolean }) => {
        seen.push(input.textInsertingKey);
        return { ok: true as const };
      }),
    };

    await executePressKey(h.ctx, h.deps, { tabId: 2, key: "Enter" }, LEASE, {
      heldInputs: h.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Login" },
      m4Gate: gate,
      authorityRevision: 1,
    });
    await executePressKey(h.ctx, h.deps, { tabId: 2, key: "a" }, LEASE, {
      heldInputs: h.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Login" },
      m4Gate: gate,
      authorityRevision: 1,
    });
    expect(seen).toEqual([false, true]);
  });

  it("M4-R2: targetless swap rejected post-focus and delayed typing stops with unknown when field becomes password mid-typing", async () => {
    const allowGate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };

    // (a) Targetless executeType rejects equal-sensitivity swapped recipient after focus emulation.
    const hSwap = makeHarness();
    let calls = 0;
    hSwap.actionTarget.resolveFocusedRecipient = vi.fn(async () => {
      calls += 1;
      return calls >= 3 ? { ...RECIPIENT, backendNodeId: 999 } : RECIPIENT;
    });
    await expect(
      executeType(hSwap.ctx, hSwap.deps, { tabId: 2, text: "hi" }, LEASE, {
        heldInputs: hSwap.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Form" },
        m4Gate: allowGate,
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(hSwap.calls.some((c) => c.method === "Input.insertText")).toBe(false);

    // (b) Delayed typing stops with outcome: "unknown" when field becomes password mid-typing.
    const hDelay = makeHarness();
    let delayFocusCalls = 0;
    hDelay.actionTarget.resolveFocusedRecipient = vi.fn(async () => {
      delayFocusCalls += 1;
      return delayFocusCalls >= 2 ? { ...RECIPIENT, sensitive: true } : RECIPIENT;
    });
    await expect(
      executeType(
        hDelay.ctx,
        hDelay.deps,
        { tabId: 2, text: "abc", delayMs: 5 },
        LEASE,
        {
          heldInputs: hDelay.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
        },
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
    });
    const inserted = hDelay.calls
      .filter((c) => c.method === "Input.insertText")
      .map((c) => String(c.params.text));
    expect(inserted).toEqual(["a"]);
  });

  it("M4-R3: coordinate typing into contenteditable child <p> succeeds with clearFirst, delayMs, and submit", async () => {
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "P", attributes: ["aria-label", "Rich editor"] } };
        }
        return {};
      },
    });
    const childLeaf = { ...RECIPIENT, backendNodeId: 10, tagName: "p", sensitive: false };
    const editorParent = { ...RECIPIENT, backendNodeId: 11, tagName: "div", editable: true, sensitive: false };
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 10,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Rich editor",
        origin: "https://example.com",
      }),
    );
    h.actionTarget.resolvePointerTarget = vi.fn(async () => childLeaf);
    h.actionTarget.revalidatePointerTarget = vi.fn(async (_t, rec) => rec);
    h.actionTarget.resolveFocusedRecipient = vi.fn(async () => editorParent);
    h.actionTarget.verifyFullSelectionOwned = vi.fn(async () => true);
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
      tagName: "div",
      inputType: "",
      disabled: false,
      readOnly: false,
      contentEditable: true,
      multiple: false,
      value: "old",
    }));

    const res = await executeType(
      h.ctx,
      h.deps,
      {
        tabId: 2,
        target: { type: "coords", x: 15, y: 15, expectedDocumentGeneration: "2" },
        text: "hi",
        clearFirst: true,
        delayMs: 1,
        submit: true,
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
    expect(res.value.charsTyped).toBe(2);
    expect(
      h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
    ).toBe(true);
  });

  it("M4-R3: targetless type and press_key populate readable approval label", async () => {
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { backendNodeId: 10, nodeName: "INPUT", attributes: ["aria-label", "Search box"] } };
        }
        return {};
      },
    });
    const labels: Array<string | undefined> = [];
    const descriptions: string[] = [];
    const gate = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(
        async (input: {
          resolvedTargets: ReadonlyArray<{ label?: string }>;
          humanDetails: { actionDescription: string };
        }) => {
          labels.push(input.resolvedTargets[0]?.label);
          descriptions.push(input.humanDetails.actionDescription);
          return { ok: true as const };
        },
      ),
    };
    await executeType(h.ctx, h.deps, { tabId: 2, text: "q" }, LEASE, {
      heldInputs: h.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Home" },
      m4Gate: gate,
      authorityRevision: 1,
    });
    await executePressKey(h.ctx, h.deps, { tabId: 2, key: "Enter" }, LEASE, {
      heldInputs: h.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Home" },
      m4Gate: gate,
      authorityRevision: 1,
    });
    expect(labels).toEqual(["Search box", "Search box"]);
    expect(descriptions[1]).toContain("Search box");
  });

  it("M4-R11: non-forced container targets succeed in autonomous, confirm_sensitive, and strict modes for type and press_key", async () => {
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
    const makeGate = (
      policyEngine: PolicyEngine,
      approvalStore: ApprovalStore,
      continuation?: { approvalId: string; operationId: string },
    ) =>
      createM4Gate({
        profileId: "prof_1",
        browserSessionId: "bsess_1",
        requester: { clientSessionId: "client-1" },
        ...(continuation ? { approvalContinuation: continuation } : {}),
        policyEngine,
        approvalStore,
      });

    const cases = [
      { name: "li-label", leafId: 101, tagName: "label", labelId: 101 },
      { name: "li-span", leafId: 104, tagName: "span", labelId: 101 },
      { name: "li-input", leafId: 102, tagName: "input", labelId: 101 },
      { name: "button-label", leafId: 111, tagName: "label", labelId: 111 },
      { name: "button-span", leafId: 114, tagName: "span", labelId: 111 },
      { name: "button-input", leafId: 102, tagName: "input", labelId: 111 },
    ] as const;

    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;

    for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
      for (const actionKind of ["type", "press_key"] as const) {
        for (const c of cases) {
          const { policyEngine, approvalStore } = await makeModeEnv(mode);
          const containerRecipient: ValidatedRecipient = {
            ...RECIPIENT,
            backendNodeId: c.leafId,
            pinnedBackendNodeId: 100,
            pinnedLabelBackendNodeId: c.labelId,
            associatedControlBackendNodeId: 102,
            tagName: c.tagName,
            sensitive: false,
            editable: true,
          };
          const focusedControl: ValidatedRecipient = {
            ...RECIPIENT,
            backendNodeId: 102,
            tagName: "input",
            sensitive: false,
            editable: true,
          };
          const makeCaseHarness = () => {
            const h = makeHarness();
            h.actionTarget.resolvePointerTarget = vi.fn(async () => containerRecipient);
            h.actionTarget.revalidatePointerTarget = vi.fn(async () => containerRecipient);
            h.actionTarget.resolveFocusedRecipient = vi.fn(
              async (
                _tabId: number,
                _docGen: string,
                opts: {
                  requireEditable?: boolean;
                  expectedTarget?: { type: string; ref?: string } | null;
                  expectedRecipient?: ValidatedRecipient | null;
                  allowAncestorMatch?: boolean;
                } = {},
              ) => {
                if (opts.requireEditable && !focusedControl.editable) {
                  throw new PolicyError(
                    makeProtocolError("INVALID_PARAMS", "Focused element is not editable.", "not_started", false),
                  );
                }
                if (opts.expectedRecipient) {
                  const exact =
                    focusedControl.backendNodeId === opts.expectedRecipient.backendNodeId &&
                    focusedControl.frameId === opts.expectedRecipient.frameId &&
                    focusedControl.sessionId === opts.expectedRecipient.sessionId &&
                    focusedControl.sessionIncarnation === opts.expectedRecipient.sessionIncarnation;
                  if (!exact) {
                    throw new PolicyError(
                      makeProtocolError("STALE_ELEMENT_REF", "Focused element mismatch.", "not_started", true),
                    );
                  }
                }
                if (opts.expectedTarget && opts.expectedTarget.type === "ref") {
                  // Ref @e1 pins to container node 100, not inner control 102.
                  const pinnedId = 100;
                  if (focusedControl.backendNodeId !== pinnedId) {
                    throw new PolicyError(
                      makeProtocolError("STALE_ELEMENT_REF", "Focused element does not match target ref.", "not_started", true),
                    );
                  }
                }
                return focusedControl;
              },
            );
            return h;
          };
          const runAction = (
            h: ReturnType<typeof makeHarness>,
            continuation?: { approvalId: string; operationId: string },
          ) => {
            const helpers = {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com", title: "Form" },
              attachmentGeneration: "3",
              m4Gate: makeGate(policyEngine, approvalStore, continuation),
              authorityRevision: 1,
            };
            return actionKind === "type"
              ? executeType(h.ctx, h.deps, { tabId: 2, target, text: "ok" }, LEASE, helpers)
              : executePressKey(h.ctx, h.deps, { tabId: 2, target, key: "Enter" }, LEASE, helpers);
          };

          if (mode === "strict") {
            const h1 = makeCaseHarness();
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
            const h2 = makeCaseHarness();
            await runAction(h2, pending);
            expect(
              h2.calls.some((call) =>
                actionKind === "type"
                  ? call.method === "Input.insertText"
                  : call.method === "Input.dispatchKeyEvent" && call.params.key === "Enter",
              ),
            ).toBe(true);
          } else {
            const h = makeCaseHarness();
            await runAction(h);
            expect(
              h.calls.some((call) =>
                actionKind === "type"
                  ? call.method === "Input.insertText"
                  : call.method === "Input.dispatchKeyEvent" && call.params.key === "Enter",
              ),
            ).toBe(true);
          }
        }
      }
    }
  });

  it("M4-R11: offscreen container refs do not scroll before gate and reject sensitive escalation or strict continuation", async () => {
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
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    const containerInspect = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label: "Row",
      origin: "https://example.com",
    };

    for (const actionKind of ["type", "press_key"] as const) {
      // Non-sensitive offscreen container succeeds in autonomous and confirm_sensitive without scrolling before gate.
      for (const mode of ["autonomous", "confirm_sensitive"] as const) {
        const { policyEngine, approvalStore } = await makeModeEnv(mode);
        const events: string[] = [];
        const scrolledRecipient: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 104,
          pinnedBackendNodeId: 100,
          pinnedLabelBackendNodeId: 101,
          associatedControlBackendNodeId: 102,
          tagName: "span",
          sensitive: false,
          editable: true,
        };
        const h = makeHarness();
        h.actionTarget.resolvePointerTarget = vi.fn(
          async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
            events.push(`resolve:scroll=${String(Boolean(opts.allowScroll))}`);
            if (!opts.allowScroll) {
              throw new PolicyError(
                makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
              );
            }
            return scrolledRecipient;
          },
        );
        h.actionTarget.revalidatePointerTarget = vi.fn(async () => scrolledRecipient);
        const focusedControl: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 102,
          sensitive: false,
          editable: true,
        };
        h.actionTarget.resolveFocusedRecipient = vi.fn(
          async (
            _tabId: number,
            _docGen: string,
            opts: {
              requireEditable?: boolean;
              expectedTarget?: { type: string; ref?: string } | null;
              expectedRecipient?: ValidatedRecipient | null;
            } = {},
          ) => {
            if (opts.expectedRecipient && focusedControl.backendNodeId !== opts.expectedRecipient.backendNodeId) {
              throw new PolicyError(
                makeProtocolError("STALE_ELEMENT_REF", "Focused element mismatch.", "not_started", true),
              );
            }
            if (opts.expectedTarget && opts.expectedTarget.type === "ref" && focusedControl.backendNodeId !== 100) {
              throw new PolicyError(
                makeProtocolError("STALE_ELEMENT_REF", "Focused element does not match target ref.", "not_started", true),
              );
            }
            return focusedControl;
          },
        );
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
          async () => {
            events.push("inspect");
            return containerInspect;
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
          cachedMeta: { url: "https://example.com", title: "Form" },
          attachmentGeneration: "3",
          m4Gate,
          authorityRevision: 1,
        };
        await (actionKind === "type"
          ? executeType(h.ctx, h.deps, { tabId: 2, target, text: "ok" }, LEASE, helpers)
          : executePressKey(h.ctx, h.deps, { tabId: 2, target, key: "Enter" }, LEASE, helpers));
        expect(events).toEqual(["resolve:scroll=false", "inspect", "gate", "resolve:scroll=true"]);
      }

      // Sensitive escalation after scroll rejects with ACTION_DENIED_BY_POLICY.
      {
        const { policyEngine, approvalStore } = await makeModeEnv("autonomous");
        const h = makeHarness();
        h.actionTarget.resolvePointerTarget = vi.fn(
          async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
            if (!opts.allowScroll) {
              throw new PolicyError(
                makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
              );
            }
            return {
              ...RECIPIENT,
              backendNodeId: 101,
              pinnedBackendNodeId: 100,
              pinnedLabelBackendNodeId: 101,
              associatedControlBackendNodeId: 200,
              sensitive: true,
            };
          },
        );
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
          async () => containerInspect,
        );
        const m4Gate = createM4Gate({
          profileId: "prof_1",
          browserSessionId: "bsess_1",
          requester: { clientSessionId: "client-1" },
          policyEngine,
          approvalStore,
        });
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          attachmentGeneration: "3",
          m4Gate,
          authorityRevision: 1,
        };
        await expect(
          actionKind === "type"
            ? executeType(h.ctx, h.deps, { tabId: 2, target, text: "secret" }, LEASE, helpers)
            : executePressKey(h.ctx, h.deps, { tabId: 2, target, key: "a" }, LEASE, helpers),
        ).rejects.toMatchObject({
          protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "not_started" },
        });
        expect(h.calls).toHaveLength(0);
      }

      // Strict continuation on offscreen container landing on label control rejects with STALE_ELEMENT_REF.
      {
        const { policyEngine, approvalStore } = await makeModeEnv("strict");
        const makeStrictHarness = () => {
          const h = makeHarness();
          h.actionTarget.resolvePointerTarget = vi.fn(
            async (_t: number, _d: string, _tgt: unknown, opts: { allowScroll?: boolean } = {}) => {
              if (!opts.allowScroll) {
                throw new PolicyError(
                  makeProtocolError("ELEMENT_NOT_VISIBLE", "Offscreen", "not_started", true),
                );
              }
              return {
                ...RECIPIENT,
                backendNodeId: 101,
                pinnedBackendNodeId: 100,
                pinnedLabelBackendNodeId: 101,
                associatedControlBackendNodeId: 102,
                sensitive: false,
              };
            },
          );
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
            async () => containerInspect,
          );
          return h;
        };
        const h1 = makeStrictHarness();
        let pending: { approvalId: string; operationId: string } | undefined;
        try {
          const helpers1 = {
            heldInputs: h1.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Form" },
            attachmentGeneration: "3",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              policyEngine,
              approvalStore,
            }),
            authorityRevision: 1,
          };
          await (actionKind === "type"
            ? executeType(h1.ctx, h1.deps, { tabId: 2, target, text: "ok" }, LEASE, helpers1)
            : executePressKey(h1.ctx, h1.deps, { tabId: 2, target, key: "Enter" }, LEASE, helpers1));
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
          cachedMeta: { url: "https://example.com", title: "Form" },
          attachmentGeneration: "3",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            approvalContinuation: pending!,
            policyEngine,
            approvalStore,
          }),
          authorityRevision: 1,
        };
        await expect(
          actionKind === "type"
            ? executeType(h2.ctx, h2.deps, { tabId: 2, target, text: "ok" }, LEASE, helpers2)
            : executePressKey(h2.ctx, h2.deps, { tabId: 2, target, key: "Enter" }, LEASE, helpers2),
        ).rejects.toMatchObject({
          protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
        });
        expect(h2.calls).toHaveLength(0);
      }
    }
  });

  it("M4-R12: rejects focus stuck on container when associated control was verified and supports nested contenteditable refs across clearFirst, delayMs, submit, and Control+Enter", async () => {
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
    const makeGate = async (mode: "autonomous" | "confirm_sensitive" | "strict") => {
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

    const refTarget = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    const coordTarget = { type: "coords", x: 50, y: 25, expectedDocumentGeneration: "2" } as const;

    // 1. Focus stuck on container 100 when associatedControlBackendNodeId === 102 fails closed for both ref and coords.
    for (const target of [refTarget, coordTarget] as const) {
      for (const actionKind of ["type", "press_key"] as const) {
        const { policyEngine, approvalStore } = await makeGate("autonomous");
        const h = makeHarness();
        const containerHit: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 104,
          pinnedBackendNodeId: target.type === "ref" ? 100 : undefined,
          pinnedLabelBackendNodeId: 101,
          associatedControlBackendNodeId: 102,
          tagName: "span",
          sensitive: false,
          editable: true,
        };
        const stuckContainerFocus: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 100,
          tagName: "li",
          sensitive: false,
          editable: true,
        };
        h.actionTarget.resolvePointerTarget = vi.fn(async () => containerHit);
        h.actionTarget.revalidatePointerTarget = vi.fn(async () => containerHit);
        (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(async () => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 102,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "Name",
          origin: "https://example.com",
        }));
        h.actionTarget.resolveFocusedRecipient = vi.fn(
          async (
            _tabId: number,
            _docGen: string,
            opts: {
              expectedRecipient?: ValidatedRecipient | null;
              allowAncestorMatch?: boolean;
            } = {},
          ) => {
            if (opts.expectedRecipient && stuckContainerFocus.backendNodeId !== opts.expectedRecipient.backendNodeId) {
              throw new PolicyError(
                makeProtocolError("STALE_ELEMENT_REF", "Focus stayed on container.", "not_started", true),
              );
            }
            return stuckContainerFocus;
          },
        );
        const helpers = {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Form" },
          attachmentGeneration: "3",
          m4Gate: createM4Gate({
            profileId: "prof_1",
            browserSessionId: "bsess_1",
            requester: { clientSessionId: "client-1" },
            policyEngine,
            approvalStore,
          }),
          authorityRevision: 1,
        };
        await expect(
          actionKind === "type"
            ? executeType(h.ctx, h.deps, { tabId: 2, target, text: "abc" }, LEASE, helpers)
            : executePressKey(h.ctx, h.deps, { tabId: 2, target, key: "Enter" }, LEASE, helpers),
        ).rejects.toMatchObject({
          protocolError: { code: "STALE_ELEMENT_REF" },
        });
        expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
        expect(
          h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
        ).toBe(false);
      }
    }

    // 2. Nested <div contenteditable="true" id=100><p id=104>Hi</p></div> binds 100 and succeeds
    // with clearFirst + delayMs + submit and Control+Enter across all 3 modes.
    for (const mode of ["autonomous", "confirm_sensitive", "strict"] as const) {
      for (const actionKind of ["type", "chord"] as const) {
        const { policyEngine, approvalStore } = await makeGate(mode);
        const childHit: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 104,
          pinnedBackendNodeId: 100,
          tagName: "p",
          sensitive: false,
          editable: true,
        };
        const editorFocus: ValidatedRecipient = {
          ...RECIPIENT,
          backendNodeId: 100,
          tagName: "div",
          sensitive: false,
          editable: true,
        };
        const makeEditorHarness = () => {
          const h = makeHarness();
          h.actionTarget.resolvePointerTarget = vi.fn(async () => childHit);
          h.actionTarget.revalidatePointerTarget = vi.fn(async () => childHit);
          h.actionTarget.resolveFocusedRecipient = vi.fn(
            async (
              _tabId: number,
              _docGen: string,
              opts: {
                expectedTarget?: { type: string; ref?: string } | null;
                expectedRecipient?: ValidatedRecipient | null;
              } = {},
            ) => {
              if (opts.expectedTarget && editorFocus.backendNodeId !== 100) {
                throw new PolicyError(
                  makeProtocolError("STALE_ELEMENT_REF", "Wrong focus.", "not_started", true),
                );
              }
              if (opts.expectedRecipient && editorFocus.backendNodeId !== opts.expectedRecipient.backendNodeId) {
                throw new PolicyError(
                  makeProtocolError("STALE_ELEMENT_REF", "Focus drifted.", "unknown", false),
                );
              }
              return editorFocus;
            },
          );
          return h;
        };
        const run = (h: ReturnType<typeof makeHarness>, continuation?: { approvalId: string; operationId: string }) => {
          const helpers = {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Editor" },
            attachmentGeneration: "3",
            m4Gate: createM4Gate({
              profileId: "prof_1",
              browserSessionId: "bsess_1",
              requester: { clientSessionId: "client-1" },
              ...(continuation ? { approvalContinuation: continuation } : {}),
              policyEngine,
              approvalStore,
            }),
            authorityRevision: 1,
          };
          return actionKind === "type"
            ? executeType(
                h.ctx,
                h.deps,
                { tabId: 2, target: refTarget, text: "hi", clearFirst: true, delayMs: 1, submit: true },
                LEASE,
                helpers,
              )
            : executePressKey(
                h.ctx,
                h.deps,
                { tabId: 2, target: refTarget, key: "Enter", modifiers: ["control"] },
                LEASE,
                helpers,
              );
        };
        if (mode === "strict") {
          const h1 = makeEditorHarness();
          let pending: { approvalId: string; operationId: string } | undefined;
          try {
            await run(h1);
          } catch (err) {
            expect(err).toBeInstanceOf(PolicyError);
            pending = (err as PolicyError).protocolError.details as { approvalId: string; operationId: string };
          }
          expect(pending).toBeDefined();
          await approvalStore.approve(pending!.approvalId);
          const h2 = makeEditorHarness();
          await run(h2, pending);
          if (actionKind === "type") {
            expect(h2.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text)).toEqual(["h", "i"]);
          }
          expect(h2.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter")).toBe(true);
        } else {
          const h = makeEditorHarness();
          await run(h);
          if (actionKind === "type") {
            expect(h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text)).toEqual(["h", "i"]);
          }
          expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter")).toBe(true);
        }
      }
    }
  });

  it("M4-R14: executeType and executePressKey thread actionableOwnerBackendNodeId as expected focused recipient and reject sibling theft", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    const ownerHit: ValidatedRecipient = {
      ...RECIPIENT,
      backendNodeId: 204,
      pinnedBackendNodeId: 100,
      actionableOwnerBackendNodeId: 200,
      tagName: "span",
      sensitive: false,
      editable: true,
    };
    const ownerFocus: ValidatedRecipient = {
      ...RECIPIENT,
      backendNodeId: 200,
      tagName: "button",
      sensitive: false,
      editable: true,
    };
    const siblingFocus: ValidatedRecipient = {
      ...RECIPIENT,
      backendNodeId: 299,
      tagName: "button",
      sensitive: false,
      editable: true,
    };

    for (const actionKind of ["type", "press_key"] as const) {
      // Valid: focus lands on actionableOwnerBackendNodeId (200) -> succeeds.
      const hOk = makeHarness();
      hOk.actionTarget.resolvePointerTarget = vi.fn(async () => ownerHit);
      hOk.actionTarget.revalidatePointerTarget = vi.fn(async () => ownerHit);
      hOk.actionTarget.resolveFocusedRecipient = vi.fn(
        async (_t: number, _d: string, opts: { expectedRecipient?: ValidatedRecipient | null; allowAncestorMatch?: boolean }) => {
          expect(opts.expectedRecipient?.backendNodeId).toBe(200);
          expect(opts.allowAncestorMatch).toBe(false);
          return ownerFocus;
        },
      );
      await (actionKind === "type"
        ? executeType(hOk.ctx, hOk.deps, { tabId: 2, target, text: "go" }, LEASE, {
            heldInputs: hOk.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
          })
        : executePressKey(hOk.ctx, hOk.deps, { tabId: 2, target, key: "Enter" }, LEASE, {
            heldInputs: hOk.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
          }));

      // Theft: focus lands on sibling (299) != expected (200) -> rejected.
      const hSteal = makeHarness();
      hSteal.actionTarget.resolvePointerTarget = vi.fn(async () => ownerHit);
      hSteal.actionTarget.revalidatePointerTarget = vi.fn(async () => ownerHit);
      hSteal.actionTarget.resolveFocusedRecipient = vi.fn(
        async (_t: number, _d: string, opts: { expectedRecipient?: ValidatedRecipient | null }) => {
          if (opts.expectedRecipient && siblingFocus.backendNodeId !== opts.expectedRecipient.backendNodeId) {
            throw new PolicyError(
              makeProtocolError("STALE_ELEMENT_REF", "Sibling stole focus.", "not_started", true),
            );
          }
          return siblingFocus;
        },
      );
      await expect(
        actionKind === "type"
          ? executeType(hSteal.ctx, hSteal.deps, { tabId: 2, target, text: "go" }, LEASE, {
              heldInputs: hSteal.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com", title: "Demo" },
            })
          : executePressKey(hSteal.ctx, hSteal.deps, { tabId: 2, target, key: "Enter" }, LEASE, {
              heldInputs: hSteal.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com", title: "Demo" },
            }),
      ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
      expect(hSteal.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    }
  });

  it("M4-R14: targetless type and press_key reject label drift during ensureFocusEmulation with STALE_ELEMENT_REF and zero key dispatch when approvalConsumed is true", async () => {
    for (const actionKind of ["type", "press_key"] as const) {
      let labelText = "Search box";
      const h = makeHarness({
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", labelText] } };
          }
          return {};
        },
      });
      (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        labelText = "Delete account";
      });
      await expect(
        actionKind === "type"
          ? executeType(h.ctx, h.deps, { tabId: 2, text: "hello" }, LEASE, {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com", title: "Demo" },
              m4Gate: {
                getApprovalContinuation: () => undefined,
                getRequester: () => ({ clientSessionId: "client-1" }),
                validateContinuationIfPresent: async () => ({ ok: true as const }),
                checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
              },
              authorityRevision: 1,
            })
          : executePressKey(h.ctx, h.deps, { tabId: 2, key: "Enter" }, LEASE, {
              heldInputs: h.heldInputs,
              requester: { clientSessionId: "client-1" },
              cachedMeta: { url: "https://example.com", title: "Demo" },
              m4Gate: {
                getApprovalContinuation: () => undefined,
                getRequester: () => ({ clientSessionId: "client-1" }),
                validateContinuationIfPresent: async () => ({ ok: true as const }),
                checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
              },
              authorityRevision: 1,
            }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
      });
      expect(h.calls.filter((c) => c.method.startsWith("Input."))).toEqual([]);
    }
  });

  it("M4-R15: targetless approved executePressKey with modifier rejects label drift before main key while unapproved allows focus drift", async () => {
    let labelText = "Send draft";
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", labelText] } };
        }
        if (method === "Input.dispatchKeyEvent" && params.key === "Control") {
          labelText = "Delete account";
        }
        return {};
      },
    });
    await expect(
      executePressKey(h.ctx, h.deps, { tabId: 2, key: "Enter", modifiers: ["control"] }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown" },
    });
    expect(h.calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => c.params.key)).toEqual([
      "Control",
    ]);

    // Unapproved (approvalConsumed: false) allows label drift during ensureFocusEmulation.
    let unapprovedLabel = "Search box";
    const hAllow = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", unapprovedLabel] } };
        }
        return {};
      },
    });
    (hAllow.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      unapprovedLabel = "Quick filter";
    });
    const res = await executeType(hAllow.ctx, hAllow.deps, { tabId: 2, text: "hi" }, LEASE, {
      heldInputs: hAllow.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Demo" },
      m4Gate: {
        getApprovalContinuation: () => undefined,
        getRequester: () => ({ clientSessionId: "client-1" }),
        validateContinuationIfPresent: async () => ({ ok: true as const }),
        checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: false })),
      },
      authorityRevision: 1,
    });
    expect(res.value.charsTyped).toBe(2);
  });

  it("M4-R25: approved executeType clearFirst rejects explicit aria-label drift during select-all with STALE_ELEMENT_REF and zero Backspace/insertText", async () => {
    let explicitAriaLabel = "Email";
    const h = makeHarness({
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
        }
        if (method === "Input.dispatchKeyEvent" && params.type === "keyUp" && params.code === "KeyA") {
          explicitAriaLabel = "Account number";
        }
        return {};
      },
    });
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
      tagName: "input",
      inputType: "text",
      disabled: false,
      readOnly: false,
      contentEditable: false,
      multiple: false,
      value: "old",
      sensitive: false,
      isFocused: true,
      explicitAriaLabel,
    }));
    let capturedOpts: Record<string, unknown> | undefined;
    h.actionTarget.verifyFullSelectionOwned = vi.fn(
      async (
        _tabId: number,
        _rec: ValidatedRecipient,
        _ctx: OperationContext,
        opts?: { expectedExplicitAriaLabel?: { initial?: string; approvedLabel?: string }; allowedSensitive?: boolean },
      ) => {
        capturedOpts = opts as Record<string, unknown>;
        if (
          opts?.expectedExplicitAriaLabel?.initial !== undefined &&
          explicitAriaLabel !== opts.expectedExplicitAriaLabel.initial
        ) {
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
      executeType(h.ctx, h.deps, { tabId: 2, text: "new@example.com", clearFirst: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    expect(capturedOpts).toEqual({
      allowedSensitive: false,
      expectedExplicitAriaLabel: { initial: "Email", approvedLabel: "Email" },
    });
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R25: approved executeType clearFirst rejects sensitivity escalation during select-all with ACTION_DENIED_BY_POLICY and zero Backspace/insertText", async () => {
    let becameSensitive = false;
    const h = makeHarness({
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
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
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
    }));
    let capturedOpts: Record<string, unknown> | undefined;
    h.actionTarget.verifyFullSelectionOwned = vi.fn(
      async (
        _tabId: number,
        _rec: ValidatedRecipient,
        _ctx: OperationContext,
        opts?: { expectedExplicitAriaLabel?: { initial?: string; approvedLabel?: string }; allowedSensitive?: boolean },
      ) => {
        capturedOpts = opts as Record<string, unknown>;
        if (opts?.allowedSensitive === false && becameSensitive) {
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
      executeType(h.ctx, h.deps, { tabId: 2, text: "secret", clearFirst: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
    });

    expect(capturedOpts).toEqual({
      allowedSensitive: false,
      expectedExplicitAriaLabel: { initial: "Email", approvedLabel: "Email" },
    });
    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R26: approved targeted executeType rejects explicit aria-label rename on focus for both clearFirst true and false before Backspace/insertText", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;

    for (const clearFirst of [true, false] as const) {
      let explicitAriaLabel = "Email";
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
            explicitAriaLabel = "Account number";
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
        tagName: "input",
        inputType: "text",
        disabled: false,
        readOnly: false,
        contentEditable: false,
        multiple: false,
        value: "old",
        sensitive: false,
        isFocused: true,
        explicitAriaLabel,
      }));

      await expect(
        executeType(h.ctx, h.deps, { tabId: 2, target, text: "new@example.com", clearFirst }, LEASE, {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: {
            getApprovalContinuation: () => undefined,
            getRequester: () => ({ clientSessionId: "client-1" }),
            validateContinuationIfPresent: async () => ({ ok: true as const }),
            checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
          },
          authorityRevision: 1,
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
      if (clearFirst) {
        expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.code === "KeyA")).toBe(false);
      }
    }
  });

  it("M4-R26: approved targeted executeType clearFirst rejects explicit aria-label rename after Backspace before insertText", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    let explicitAriaLabel = "Email";
    const h = makeHarness({
      selectionOwned: true,
      onSend: (method, params) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
        }
        if (method === "Input.dispatchKeyEvent" && params.type === "keyUp" && params.key === "Backspace") {
          explicitAriaLabel = "Account number";
        }
        return {};
      },
    });
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
      tagName: "input",
      inputType: "text",
      disabled: false,
      readOnly: false,
      contentEditable: false,
      multiple: false,
      value: "old",
      sensitive: false,
      isFocused: true,
      explicitAriaLabel,
    }));

    await expect(
      executeType(h.ctx, h.deps, { tabId: 2, target, text: "new@example.com", clearFirst: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R26: approved executeType clearFirst rejects sensitivity escalation before performClearFirst with not_started when targetless and unknown after click", async () => {
    for (const targeted of [false, true] as const) {
      let inspectCount = 0;
      const h = makeHarness({
        selectionOwned: true,
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => {
        inspectCount += 1;
        return {
          tagName: "input",
          inputType: inspectCount >= 2 ? "password" : "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "old",
          sensitive: inspectCount >= 2,
          isFocused: true,
          explicitAriaLabel: "Email",
        };
      });

      await expect(
        executeType(
          h.ctx,
          h.deps,
          {
            tabId: 2,
            ...(targeted
              ? { target: { type: "ref" as const, ref: "@e1" as const, expectedAttachmentGeneration: "3" } }
              : {}),
            text: "secret",
            clearFirst: true,
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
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
        protocolError: {
          code: "ACTION_DENIED_BY_POLICY",
          outcome: targeted ? "unknown" : "not_started",
          retryable: false,
        },
      });

      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.code === "KeyA")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    }
  });

  it("M4-R26: approved coord-targeted executeType clicking a child inside a contentEditable ancestor preserves ancestor rebinding and succeeds", async () => {
    const coordTarget = { type: "coords", x: 10, y: 20, expectedDocumentGeneration: "5" } as const;
    const childHit: ValidatedRecipient = {
      ...RECIPIENT,
      backendNodeId: 104,
      tagName: "p",
      sensitive: false,
      editable: true,
    };
    const editorAncestor: ValidatedRecipient = {
      ...RECIPIENT,
      backendNodeId: 100,
      tagName: "div",
      sensitive: false,
      editable: true,
    };
    const h = makeHarness({
      selectionOwned: true,
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "P", attributes: ["aria-label", "Draft paragraph"] } };
        }
        return {};
      },
    });
    h.actionTarget.resolvePointerTarget = vi.fn(async () => childHit);
    h.actionTarget.revalidatePointerTarget = vi.fn(async () => childHit);
    (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
      async () => ({
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 0,
        backendNodeId: 104,
        ancestorFrameDeps: [],
        sensitive: false,
        label: "Draft paragraph",
        origin: "https://example.com",
      }),
    );
    h.actionTarget.resolveFocusedRecipient = vi.fn(
      async (
        _tabId: number,
        _docGen: string,
        opts: { expectedRecipient?: ValidatedRecipient | null; allowAncestorMatch?: boolean } = {},
      ) => {
        if (opts.allowAncestorMatch) {
          expect(opts.expectedRecipient?.backendNodeId).toBe(104);
        }
        return editorAncestor;
      },
    );
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
      async (_tabId: number, rec: ValidatedRecipient) => ({
        tagName: rec.backendNodeId === 100 ? "div" : "p",
        inputType: "",
        disabled: false,
        readOnly: false,
        contentEditable: rec.backendNodeId === 100,
        multiple: false,
        value: "",
        sensitive: false,
        isFocused: rec.backendNodeId === 100,
        explicitAriaLabel: rec.backendNodeId === 100 ? "Rich editor" : "Draft paragraph",
      }),
    );

    const res = await executeType(
      h.ctx,
      h.deps,
      { tabId: 2, target: coordTarget, text: "hello", clearFirst: true },
      LEASE,
      {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Editor" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
        },
        authorityRevision: 1,
      },
    );

    expect(res.value.charsTyped).toBe(5);
    expect(h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "hello")).toBe(true);
  });

  const makeConsumedGate = () => ({
    getApprovalContinuation: () => undefined,
    getRequester: () => ({ clientSessionId: "client-1" }),
    validateContinuationIfPresent: async () => ({ ok: true as const }),
    checkOrConsume: vi.fn(async () => ({ ok: true as const, approvalConsumed: true })),
  });

  const makeRealTargetHelper = (
    el: Record<string, unknown>,
    doc: Record<string, unknown>,
    onCall?: (method: string, params: Record<string, unknown>) => void,
  ) => {
    const fakeResolver = {
      isFrameAndAncestorsAllowedById: () => true,
      getFrameEntry: (_t: number, frameId: string) => ({
        frameId,
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com",
        origin: "https://example.com",
        allowed: true,
        provisional: false,
        identityDegraded: false,
      }),
      getSessionIncarnation: () => 1,
      getChildDocRevision: () => 0,
      captureAncestorFrameDeps: () => [],
    };
    const realTarget = createActionTarget(fakeResolver as never);
    const makeEvalCtx = (base: OperationContext): OperationContext => ({
      ...base,
      scopedCdp: {
        sendCommand: vi.fn(
          async (
            _t: chrome.debugger.DebuggerSession,
            method: string,
            params?: Record<string, unknown>,
          ) => {
            onCall?.(method, params ?? {});
            if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
            if (method === "DOM.resolveNode") return { object: { objectId: "obj-real" } };
            if (method === "Runtime.releaseObject") return {};
            if (method === "Runtime.callFunctionOn") {
              const decl = String(params?.functionDeclaration ?? "");
              const args = (params?.arguments as Array<{ value?: unknown }> | undefined) ?? [];
              const argValues = args.map((a) => a.value);
              const val = runInNewContext(`(${decl}).apply(el, args)`, {
                el,
                document: doc,
                args: argValues,
              });
              return { result: { value: val } };
            }
            return {};
          },
        ),
        onEvent: vi.fn(() => () => {}),
      } as never,
    });
    return { realTarget, makeEvalCtx };
  };

  it("M4-R27: post-focus isFocused=false rejects with STALE_ELEMENT_REF for clearFirst true and false with zero key/text dispatch", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    for (const clearFirst of [true, false] as const) {
      let inspectCalls = 0;
      const h = makeHarness({
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => {
        inspectCalls += 1;
        return {
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "old",
          sensitive: false,
          isFocused: inspectCalls < 2,
          explicitAriaLabel: "Email",
        };
      });

      await expect(
        executeType(h.ctx, h.deps, { tabId: 2, target, text: "abc", clearFirst }, LEASE, {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });

      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.code === "KeyA")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    }
  });

  it("M4-R27: post-clear isFocused=false rejects with STALE_ELEMENT_REF outcome unknown and zero insertText", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    let inspectCalls = 0;
    const h = makeHarness({
      selectionOwned: true,
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
        }
        return {};
      },
    });
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => {
      inspectCalls += 1;
      return {
        tagName: "input",
        inputType: "text",
        disabled: false,
        readOnly: false,
        contentEditable: false,
        multiple: false,
        value: "old",
        sensitive: false,
        isFocused: inspectCalls < 3,
        explicitAriaLabel: "Email",
      };
    });

    await expect(
      executeType(h.ctx, h.deps, { tabId: 2, target, text: "abc", clearFirst: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: makeConsumedGate(),
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(true);
    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R27: non-PolicyError rejection from required inspectFormControl propagates fail-closed with zero key/text dispatch", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    for (const failOnCall of [1, 2] as const) {
      let inspectCalls = 0;
      const boom = new Error("CDP detached during inspectFormControl");
      const h = makeHarness({
        selectionOwned: true,
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Email"] } };
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => {
        inspectCalls += 1;
        if (inspectCalls === failOnCall) {
          throw boom;
        }
        return {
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
        };
      });

      await expect(
        executeType(h.ctx, h.deps, { tabId: 2, target, text: "abc", clearFirst: true }, LEASE, {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        }),
      ).rejects.toBe(boom);

      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.code === "KeyA")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
      expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    }
  });

  it("M4-R27: 180-char explicit aria-label on approved coord target and deferred offscreen ref uses real verifyFullSelectionOwned", async () => {
    const prefix = "A".repeat(140);
    const initialLabel = `${prefix}-safe-suffix-${"x".repeat(27)}`;
    const driftedLabel = `${prefix}-evil-suffix-${"y".repeat(27)}`;
    expect(initialLabel.length).toBeGreaterThanOrEqual(180);

    for (const targetKind of ["coord", "deferred-ref"] as const) {
      for (const driftDuringSelectAll of [false, true] as const) {
        let currentAria = initialLabel;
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
          isContentEditable: false,
          readOnly: false,
          disabled: false,
        };
        doc.activeElement = el;

        const { realTarget, makeEvalCtx } = makeRealTargetHelper(el, doc);
        const h = makeHarness({
          onSend: (method, params) => {
            if (method === "DOM.describeNode") {
              return { node: { nodeName: "INPUT", attributes: ["aria-label", currentAria] } };
            }
            if (
              driftDuringSelectAll &&
              method === "Input.dispatchKeyEvent" &&
              params.type === "keyUp" &&
              params.code === "KeyA"
            ) {
              currentAria = driftedLabel;
            }
            return {};
          },
        });

        const target =
          targetKind === "coord"
            ? ({ type: "coords", x: 10, y: 20, expectedDocumentGeneration: "5" } as const)
            : ({ type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const);

        if (targetKind === "coord") {
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
            async () => ({
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 42,
              ancestorFrameDeps: [],
              sensitive: false,
              label: initialLabel.slice(0, 128),
              origin: "https://example.com",
            }),
          );
        } else {
          // Force deferredOffscreen in prepareApprovalTarget by failing initial resolvePointerTarget with offscreen error.
          let resolveCalls = 0;
          h.actionTarget.resolvePointerTarget = vi.fn(async () => {
            resolveCalls += 1;
            if (resolveCalls === 1) {
              throw new PolicyError(
                makeProtocolError(
                  "ELEMENT_NOT_VISIBLE",
                  "Target is offscreen.",
                  "not_started",
                  true,
                ),
              );
            }
            return RECIPIENT;
          });
          (h.deps.actionTarget as unknown as Record<string, unknown>).inspectTargetForApproval = vi.fn(
            async () => ({
              frameId: "root",
              sessionId: null,
              sessionIncarnation: 1,
              childDocRevision: 0,
              backendNodeId: 42,
              ancestorFrameDeps: [],
              sensitive: false,
              label: initialLabel.slice(0, 128),
              origin: "https://example.com",
            }),
          );
        }

        const inspectSpy = vi.fn(
          async (
            tabId: number,
            rec: ValidatedRecipient,
            ctx: OperationContext,
            opts?: {
              deferRelease?: boolean;
              skipEditableValue?: boolean;
              skipValue?: boolean;
              skipLabelRedirect?: boolean;
            },
          ) => realTarget.inspectFormControl(tabId, rec, makeEvalCtx(ctx), opts),
        );
        const verifySpy = vi.fn(
          async (
            tabId: number,
            rec: ValidatedRecipient,
            ctx: OperationContext,
            opts?: {
              expectedExplicitAriaLabel?: { initial?: string; approvedLabel?: string };
              allowedSensitive?: boolean;
            },
          ) => realTarget.verifyFullSelectionOwned(tabId, rec, makeEvalCtx(ctx), opts),
        );
        (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = inspectSpy;
        h.actionTarget.verifyFullSelectionOwned = verifySpy;

        const runPromise = executeType(
          h.ctx,
          h.deps,
          { tabId: 2, target, text: "updated", clearFirst: true },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
            m4Gate:
              targetKind === "deferred-ref"
                ? {
                    ...makeConsumedGate(),
                    getApprovalContinuation: () => ({
                      approvalId: "apr-deferred-1",
                      operationId: "op-deferred-1",
                    }),
                  }
                : makeConsumedGate(),
            authorityRevision: 1,
          },
        );

        if (driftDuringSelectAll) {
          await expect(runPromise).rejects.toMatchObject({
            protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
          });
          expect(h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Backspace")).toBe(false);
          expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
        } else {
          const res = await runPromise;
          expect(res.value.charsTyped).toBe(7);
          expect(h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "updated")).toBe(true);
        }
        expect(verifySpy).toHaveBeenCalledTimes(1);
        expect(verifySpy.mock.calls[0]?.[3]).toEqual({
          allowedSensitive: false,
          expectedExplicitAriaLabel: {
            initial: initialLabel,
            approvedLabel: initialLabel.slice(0, 128),
          },
        });
      }
    }
  });

  it("M4-R27: targetless clearFirst=false rejects >128-char aria-label suffix drift during focus emulation before insertText", async () => {
    const prefix = "B".repeat(140);
    let currentAria = `${prefix}-original-${"1".repeat(20)}`;
    const driftedAria = `${prefix}-tampered-${"2".repeat(20)}`;
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", currentAria.slice(0, 128)] } };
        }
        return {};
      },
    });
    (h.deps.scheduler.ensureFocusEmulation as ReturnType<typeof vi.fn>).mockImplementation(
      async () => {
        currentAria = driftedAria;
      },
    );
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => ({
      tagName: "input",
      inputType: "text",
      disabled: false,
      readOnly: false,
      contentEditable: false,
      multiple: false,
      value: "",
      sensitive: false,
      isFocused: true,
      explicitAriaLabel: currentAria,
    }));

    await expect(
      executeType(h.ctx, h.deps, { tabId: 2, text: "payload", clearFirst: false }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: makeConsumedGate(),
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: false },
    });

    expect(h.calls.some((c) => c.method === "Input.insertText")).toBe(false);
  });

  it("M4-R27: empty-text submit=true rejects aria-label drift with zero Enter dispatch", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    let currentAria = "Comment box";
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", "Comment box"] } };
        }
        return {};
      },
    });
    let inspectCalls = 0;
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(async () => {
      inspectCalls += 1;
      if (inspectCalls >= 2) {
        currentAria = "Delete account";
      }
      return {
        tagName: "input",
        inputType: "text",
        disabled: false,
        readOnly: false,
        contentEditable: false,
        multiple: false,
        value: "",
        sensitive: false,
        isFocused: true,
        explicitAriaLabel: currentAria,
      };
    });

    await expect(
      executeType(h.ctx, h.deps, { tabId: 2, target, text: "", submit: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: makeConsumedGate(),
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });

    expect(
      h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
    ).toBe(false);
  });

  it("M5: delayed typing allows dynamic label updates from our own typing (including submit) while rejecting sensitivity escalation and focus loss", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;

    // 1. Dynamic label updates ("Quantity" -> "Quantity 12", "Search" -> "Search, 5 suggestions") succeed on delayed typing + submit.
    for (const tc of [
      { initial: "Quantity", updated: "Quantity 12", text: "12" },
      { initial: "Search", updated: "Search, 5 suggestions", text: "ab" },
    ]) {
      let currentAria = tc.initial;
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", tc.initial] } };
          }
          if (method === "Input.insertText" && params.text === tc.text[0]) {
            currentAria = tc.updated;
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async () => ({
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive: false,
          isFocused: true,
          explicitAriaLabel: currentAria,
        }),
      );

      const res = await executeType(
        h.ctx,
        h.deps,
        { tabId: 2, target, text: tc.text, delayMs: 1, submit: true },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        },
      );
      expect(res.value.charsTyped).toBe(tc.text.length);
      const inserted = h.calls
        .filter((c) => c.method === "Input.insertText")
        .map((c) => c.params.text);
      expect(inserted).toEqual(Array.from(tc.text));
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
      ).toBe(true);
    }

    // 2. Mid-typing sensitivity escalation (type="password") still rejects.
    {
      let sensitive = false;
      let inputType = "text";
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Message"] } };
          }
          if (method === "Input.insertText" && params.text === "a") {
            sensitive = true;
            inputType = "password";
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async () => ({
          tagName: "input",
          inputType,
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive,
          isFocused: true,
          explicitAriaLabel: "Message",
        }),
      );

      await expect(
        executeType(h.ctx, h.deps, { tabId: 2, target, text: "ab", delayMs: 1 }, LEASE, {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "ACTION_DENIED_BY_POLICY", outcome: "unknown", retryable: false },
      });
      expect(
        h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text),
      ).toEqual(["a"]);
    }

    // 3. Mid-typing focus loss (isFocused: false) still rejects.
    {
      let isFocused = true;
      const h = makeHarness({
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["aria-label", "Message"] } };
          }
          if (method === "Input.insertText" && params.text === "a") {
            isFocused = false;
          }
          return {};
        },
      });
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async () => ({
          tagName: "input",
          inputType: "text",
          disabled: false,
          readOnly: false,
          contentEditable: false,
          multiple: false,
          value: "",
          sensitive: false,
          isFocused,
          explicitAriaLabel: "Message",
        }),
      );

      await expect(
        executeType(h.ctx, h.deps, { tabId: 2, target, text: "ab", delayMs: 1 }, LEASE, {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });
      expect(
        h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text),
      ).toEqual(["a"]);
    }
  });

  it("M5: isolated Boundary E rejects label drift on empty-text submit=true after passing Boundary C", async () => {
    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;
    let currentAria = "Comment box";
    let inspectCalls = 0;
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "INPUT", attributes: ["aria-label", "Comment box"] } };
        }
        return {};
      },
    });
    const inspectSpy = vi.fn(
      async (
        _tabId: number,
        _rec: ValidatedRecipient,
        _ctx: OperationContext,
        _opts?: {
          deferRelease?: boolean;
          skipEditableValue?: boolean;
          skipValue?: boolean;
          skipLabelRedirect?: boolean;
        },
      ) => {
        inspectCalls += 1;
      // Call 1 = pre-click, Call 2 = Boundary C (must pass), Call 3 = Boundary E (drifts).
      if (inspectCalls >= 3) {
        currentAria = "Delete account";
      }
      return {
        tagName: "input",
        inputType: "text",
        disabled: false,
        readOnly: false,
        contentEditable: false,
        multiple: false,
        value: "",
        sensitive: false,
        isFocused: true,
        explicitAriaLabel: currentAria,
      };
    });
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = inspectSpy;

    await expect(
      executeType(h.ctx, h.deps, { tabId: 2, target, text: "", submit: true }, LEASE, {
        heldInputs: h.heldInputs,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://example.com", title: "Demo" },
        m4Gate: makeConsumedGate(),
        authorityRevision: 1,
      }),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
    });
    expect(inspectSpy).toHaveBeenCalledTimes(3);
    expect(inspectSpy.mock.calls[2]?.[3]).toEqual({
      deferRelease: true,
      skipValue: true,
      skipLabelRedirect: true,
    });
    expect(
      h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
    ).toBe(false);
  });

  it("M5: targetless typing into focused contentEditable inside checkbox <label> skips redirect and succeeds", async () => {
    const doc: Record<string, unknown> = {};
    const checkbox: Record<string, unknown> = {
      tagName: "INPUT",
      type: "checkbox",
      checked: false,
      ownerDocument: doc,
      getRootNode: () => doc,
      getAttribute: (name: string) => (name === "aria-label" ? "Toggle item" : null),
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
    const ce: Record<string, unknown> = {
      tagName: "DIV",
      nodeType: 1,
      parentNode: label,
      ownerDocument: doc,
      getRootNode: () => doc,
      getAttribute: (name: string) => {
        if (name === "contenteditable") return "true";
        if (name === "aria-label") return "Checkbox note";
        return null;
      },
      isContentEditable: true,
      readOnly: false,
      disabled: false,
      childNodes: [{ nodeType: 3, nodeValue: "hi" }],
    };
    doc.activeElement = ce;

    const { realTarget, makeEvalCtx } = makeRealTargetHelper(ce, doc);
    const h = makeHarness({
      onSend: (method) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "DIV", attributes: ["aria-label", "Checkbox note"] } };
        }
        return {};
      },
    });
    const inspectSpy = vi.fn(
      async (
        tabId: number,
        rec: ValidatedRecipient,
        ctx: OperationContext,
        opts?: {
          deferRelease?: boolean;
          skipEditableValue?: boolean;
          skipValue?: boolean;
          skipLabelRedirect?: boolean;
        },
      ) => realTarget.inspectFormControl(tabId, rec, makeEvalCtx(ctx), opts),
    );
    (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = inspectSpy;

    const res = await executeType(h.ctx, h.deps, { tabId: 2, text: "typed", clearFirst: false }, LEASE, {
      heldInputs: h.heldInputs,
      requester: { clientSessionId: "client-1" },
      cachedMeta: { url: "https://example.com", title: "Demo" },
      m4Gate: makeConsumedGate(),
      authorityRevision: 1,
    });
    expect(res.value.charsTyped).toBe(5);
    expect(inspectSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of inspectSpy.mock.calls) {
      expect(call[3]?.skipLabelRedirect).toBe(true);
    }
    expect(h.calls.some((c) => c.method === "Input.insertText" && c.params.text === "typed")).toBe(
      true,
    );
  });

  it("M5: approved sensitive field rejects isFocused=false with STALE_ELEMENT_REF at Boundaries B, C, and E", async () => {
    const sensitiveRecipient: ValidatedRecipient = {
      ...RECIPIENT,
      sensitive: true,
      inputType: "password",
    };

    const cases = [
      { name: "Boundary B (clearFirst post-clear)", clearFirst: true, text: "pw", submit: false, failAtCall: 2 },
      { name: "Boundary C (no clearFirst on focus)", clearFirst: false, text: "pw", submit: false, failAtCall: 1 },
      { name: "Boundary E (empty-text submit)", clearFirst: false, text: "", submit: true, failAtCall: 2 },
    ] as const;

    for (const tc of cases) {
      let inspectCalls = 0;
      const h = makeHarness({
        selectionOwned: true,
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
          }
          return {};
        },
      });
      h.actionTarget.resolvePointerTarget = vi.fn(async () => sensitiveRecipient);
      h.actionTarget.resolveFocusedRecipient = vi.fn(async () => sensitiveRecipient);
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async () => {
          inspectCalls += 1;
          return {
            tagName: "input",
            inputType: "password",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: tc.clearFirst ? "old" : "",
            sensitive: true,
            isFocused: inspectCalls < tc.failAtCall,
          };
        },
      );

      await expect(
        executeType(
          h.ctx,
          h.deps,
          {
            tabId: 2,
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" },
            text: tc.text,
            clearFirst: tc.clearFirst,
            submit: tc.submit,
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
            m4Gate: makeConsumedGate(),
            authorityRevision: 1,
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", retryable: false },
      });
      expect(inspectCalls, tc.name).toBe(tc.failAtCall);
      expect(h.calls.some((c) => c.method === "Input.insertText"), tc.name).toBe(false);
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
        tc.name,
      ).toBe(false);
    }
  });

  it("M5-R2: approved sensitive field rejects isFocused=false with STALE_ELEMENT_REF at Boundary D (delayMs > 0)", async () => {
    const sensitiveRecipient: ValidatedRecipient = {
      ...RECIPIENT,
      sensitive: true,
      inputType: "password",
    };

    const cases = [
      { name: "Boundary D (delayMs>0, no clearFirst)", clearFirst: false, failAtCall: 2 },
      { name: "Boundary D (delayMs>0, clearFirst)", clearFirst: true, failAtCall: 3 },
    ] as const;

    for (const tc of cases) {
      let inspectCalls = 0;
      const h = makeHarness({
        selectionOwned: true,
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
          }
          return {};
        },
      });
      h.actionTarget.resolvePointerTarget = vi.fn(async () => sensitiveRecipient);
      h.actionTarget.resolveFocusedRecipient = vi.fn(async () => sensitiveRecipient);
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async () => {
          inspectCalls += 1;
          return {
            tagName: "input",
            inputType: "password",
            disabled: false,
            readOnly: false,
            contentEditable: false,
            multiple: false,
            value: tc.clearFirst && inspectCalls === 1 ? "old" : "",
            sensitive: true,
            isFocused: inspectCalls < tc.failAtCall,
          };
        },
      );

      await expect(
        executeType(
          h.ctx,
          h.deps,
          {
            tabId: 2,
            target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" },
            text: "pw",
            clearFirst: tc.clearFirst,
            delayMs: 1,
            submit: false,
          },
          LEASE,
          {
            heldInputs: h.heldInputs,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://example.com", title: "Demo" },
            m4Gate: makeConsumedGate(),
            authorityRevision: 1,
          },
        ),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });
      expect(inspectCalls, tc.name).toBe(tc.failAtCall);
      expect(
        h.calls.filter((c) => c.method === "Input.insertText").map((c) => c.params.text),
        tc.name,
      ).toEqual(["p"]);
      expect(
        h.calls.some((c) => c.method === "Input.dispatchKeyEvent" && c.params.key === "Enter"),
        tc.name,
      ).toBe(false);
    }
  });

  it("M4-R27: 300-level contentEditable editor passes skipEditableValue=true and succeeds with/without clearFirst while rejecting renames", async () => {
    const makeDeepEditor = (aria: string) => {
      const doc: Record<string, unknown> = {};
      const root: Record<string, unknown> = {
        tagName: "DIV",
        nodeType: 1,
        ownerDocument: doc,
        getRootNode: () => doc,
        getAttribute: (name: string) => {
          if (name === "contenteditable") return "true";
          if (name === "aria-label") return aria;
          return null;
        },
        isContentEditable: true,
        readOnly: false,
        disabled: false,
        childNodes: [] as Array<Record<string, unknown>>,
      };
      let cur = root;
      for (let i = 0; i < 300; i += 1) {
        const child: Record<string, unknown> = {
          tagName: "DIV",
          nodeType: 1,
          childNodes: [] as Array<Record<string, unknown>>,
        };
        (cur.childNodes as Array<Record<string, unknown>>).push(child);
        cur = child;
      }
      (cur.childNodes as Array<Record<string, unknown>>).push({ nodeType: 3, nodeValue: "deep" });
      doc.activeElement = root;
      return { root, doc };
    };

    const target = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "3" } as const;

    for (const clearFirst of [false, true] as const) {
      const currentAria = "Deep editor";
      const { root, doc } = makeDeepEditor(currentAria);
      root.getAttribute = (name: string) => {
        if (name === "contenteditable") return "true";
        if (name === "aria-label") return currentAria;
        return null;
      };
      const { realTarget, makeEvalCtx } = makeRealTargetHelper(root, doc);
      const h = makeHarness({
        selectionOwned: true,
        onSend: (method) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "DIV", attributes: ["aria-label", "Deep editor"] } };
          }
          return {};
        },
      });
      const inspectSpy = vi.fn(
        async (
          tabId: number,
          rec: ValidatedRecipient,
          ctx: OperationContext,
          opts?: {
            deferRelease?: boolean;
            skipEditableValue?: boolean;
            skipValue?: boolean;
            skipLabelRedirect?: boolean;
          },
        ) => realTarget.inspectFormControl(tabId, rec, makeEvalCtx(ctx), opts),
      );
      (h.actionTarget as unknown as Record<string, unknown>).inspectFormControl = inspectSpy;

      const res = await executeType(
        h.ctx,
        h.deps,
        { tabId: 2, target, text: "ok", clearFirst },
        LEASE,
        {
          heldInputs: h.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        },
      );
      expect(res.value.charsTyped).toBe(2);
      expect(inspectSpy.mock.calls.length).toBeGreaterThan(0);
      for (const call of inspectSpy.mock.calls) {
        expect(call[3]?.skipLabelRedirect).toBe(true);
        expect(call[3]?.skipEditableValue === true || call[3]?.skipValue === true).toBe(true);
      }

      // Rename on the same 300-level editor is still rejected.
      let renamedAria = "Deep editor";
      const { root: r2, doc: d2 } = makeDeepEditor(renamedAria);
      r2.getAttribute = (name: string) => {
        if (name === "contenteditable") return "true";
        if (name === "aria-label") return renamedAria;
        return null;
      };
      const helper2 = makeRealTargetHelper(r2, d2);
      const hRename = makeHarness({
        selectionOwned: true,
        onSend: (method, params) => {
          if (method === "DOM.describeNode") {
            return { node: { nodeName: "DIV", attributes: ["aria-label", "Deep editor"] } };
          }
          if (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased") {
            renamedAria = "Renamed deep editor";
          }
          return {};
        },
      });
      (hRename.actionTarget as unknown as Record<string, unknown>).inspectFormControl = vi.fn(
        async (
          tabId: number,
          rec: ValidatedRecipient,
          ctx: OperationContext,
          opts?: { deferRelease?: boolean; skipEditableValue?: boolean },
        ) => helper2.realTarget.inspectFormControl(tabId, rec, helper2.makeEvalCtx(ctx), opts),
      );
      await expect(
        executeType(hRename.ctx, hRename.deps, { tabId: 2, target, text: "no", clearFirst }, LEASE, {
          heldInputs: hRename.heldInputs,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://example.com", title: "Demo" },
          m4Gate: makeConsumedGate(),
          authorityRevision: 1,
        }),
      ).rejects.toMatchObject({
        protocolError: { code: "STALE_ELEMENT_REF", outcome: "unknown", retryable: false },
      });
      expect(hRename.calls.some((c) => c.method === "Input.insertText")).toBe(false);
    }
  });
});
