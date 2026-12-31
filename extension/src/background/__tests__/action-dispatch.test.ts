import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  HeldInputTracker,
  assertRecipientIdentityAndPolicy,
  createInitialProgress,
  dispatchWithDialogWitness,
  mapActionError,
  validateClickInput,
  validateDialogGeneration,
  validateFillFormInput,
  validatePointerInput,
  validatePressKeyInput,
  validateScrollInput,
  validateTypeInput,
  validateWaitInput,
} from "../action-dispatch.js";
import type { CdpEventPayload, CdpPort } from "../debugger-transport.js";
import type {
  ActionTargetResolverPort,
  CleanupDispatchContext,
  DialogCoordinatorPort,
  OperationCleanupFn,
  OperationContext,
  TabSchedulerPort,
  ValidatedRecipient,
} from "../m3-ports.js";
import { MinPolicy, PolicyError, makeProtocolError } from "../min-policy.js";
import { TargetResolver } from "../target-resolver.js";

const REF_TARGET = {
  type: "ref" as const,
  ref: "@e1",
  expectedAttachmentGeneration: "1",
};

function expectInvalidParams(fn: () => void): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(PolicyError);
  expect((caught as PolicyError).protocolError).toMatchObject({
    code: "INVALID_PARAMS",
    outcome: "not_started",
    retryable: false,
  });
}

describe("action-dispatch validation", () => {
  it("validates clickCount 1..=3 and button", () => {
    expect(() => validateClickInput({ tabId: 1, target: REF_TARGET, clickCount: 1 })).not.toThrow();
    expect(() => validateClickInput({ tabId: 1, target: REF_TARGET, clickCount: 3 })).not.toThrow();
    expectInvalidParams(() => validateClickInput({ tabId: 1, target: REF_TARGET, clickCount: 0 }));
    expectInvalidParams(() => validateClickInput({ tabId: 1, target: REF_TARGET, clickCount: 4 }));
    expectInvalidParams(() => validateClickInput({ tabId: 1, target: REF_TARGET, clickCount: 1.5 }));
    expectInvalidParams(() =>
      validateClickInput({ tabId: 1, target: REF_TARGET, button: "back" as never }),
    );
  });

  it("validates type delayMs 0..=2000 and remaining budget minus 1500ms reserve", () => {
    expect(() =>
      validateTypeInput({ tabId: 1, text: "abc", delayMs: 100 }, 2000),
    ).not.toThrow();
    // 3 chars * 100ms = 300ms <= 500ms (2000 - 1500) -> ok
    expectInvalidParams(() =>
      validateTypeInput({ tabId: 1, text: "abcdef", delayMs: 100 }, 2000),
    );
    expectInvalidParams(() => validateTypeInput({ tabId: 1, text: "a", delayMs: -1 }));
    expectInvalidParams(() => validateTypeInput({ tabId: 1, text: "a", delayMs: 2001 }));
  });

  it("validates pressKey including rejecting unknown multi-char keys", () => {
    expect(() => validatePressKeyInput({ tabId: 1, key: "Enter" })).not.toThrow();
    expect(() => validatePressKeyInput({ tabId: 1, key: " " })).not.toThrow();
    expectInvalidParams(() => validatePressKeyInput({ tabId: 1, key: "" }));
    expectInvalidParams(() => validatePressKeyInput({ tabId: 1, key: "BadKeyName" }));
  });

  it("validates fillForm fields 1..=64 and rejects radio false", () => {
    expect(() =>
      validateFillFormInput({
        tabId: 1,
        fields: [{ target: REF_TARGET, kind: "radio", value: "true" }],
      }),
    ).not.toThrow();
    expectInvalidParams(() => validateFillFormInput({ tabId: 1, fields: [] }));
    expectInvalidParams(() =>
      validateFillFormInput({
        tabId: 1,
        fields: Array.from({ length: 65 }, () => ({
          target: REF_TARGET,
          kind: "text" as const,
          value: "x",
        })),
      }),
    );
    expectInvalidParams(() =>
      validateFillFormInput({
        tabId: 1,
        fields: [{ target: REF_TARGET, kind: "radio", value: "false" }],
      }),
    );
    expectInvalidParams(() =>
      validateFillFormInput({
        tabId: 1,
        fields: [{ target: REF_TARGET, kind: "checkbox", value: "maybe" }],
      }),
    );
  });

  it("validates pointer drag endTarget requirement and steps 1..=50", () => {
    expect(() =>
      validatePointerInput({
        tabId: 1,
        action: "drag",
        target: REF_TARGET,
        endTarget: REF_TARGET,
        steps: 10,
      }),
    ).not.toThrow();
    expectInvalidParams(() =>
      validatePointerInput({ tabId: 1, action: "drag", target: REF_TARGET }),
    );
    expectInvalidParams(() =>
      validatePointerInput({
        tabId: 1,
        action: "hover",
        target: REF_TARGET,
        endTarget: REF_TARGET,
      }),
    );
    expectInvalidParams(() =>
      validatePointerInput({
        tabId: 1,
        action: "move",
        target: REF_TARGET,
        endTarget: REF_TARGET,
      }),
    );
    expectInvalidParams(() =>
      validatePointerInput({
        tabId: 1,
        action: "drag",
        target: REF_TARGET,
        endTarget: REF_TARGET,
        steps: 0,
      }),
    );
    expectInvalidParams(() =>
      validatePointerInput({
        tabId: 1,
        action: "drag",
        target: REF_TARGET,
        endTarget: REF_TARGET,
        steps: 51,
      }),
    );
  });

  it("validates scroll finite deltas, canonical u64 dialogGeneration, and wait bounds", () => {
    expect(() => validateScrollInput({ tabId: 1, deltaX: 0, deltaY: 120 })).not.toThrow();
    expectInvalidParams(() => validateScrollInput({ tabId: 1, deltaX: Number.NaN, deltaY: 0 }));
    expectInvalidParams(() =>
      validateScrollInput({ tabId: 1, deltaX: 0, deltaY: Number.POSITIVE_INFINITY }),
    );

    expect(validateDialogGeneration("0")).toBe("0");
    expect(validateDialogGeneration("18446744073709551615")).toBe("18446744073709551615");
    expectInvalidParams(() => validateDialogGeneration("01"));
    expectInvalidParams(() => validateDialogGeneration("18446744073709551616"));
    expectInvalidParams(() => validateDialogGeneration("-1"));

    expect(
      validateWaitInput({ tabId: 1, condition: { kind: "dialog", active: true }, timeoutMs: 1 }),
    ).toBe(1);
    expect(
      validateWaitInput({
        tabId: 1,
        condition: { kind: "dialog", active: true },
        timeoutMs: 300_000,
      }),
    ).toBe(300_000);
    expectInvalidParams(() =>
      validateWaitInput({ tabId: 1, condition: { kind: "dialog", active: true }, timeoutMs: 0 }),
    );
    expectInvalidParams(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "dialog", active: true },
        timeoutMs: 300_001,
      }),
    );
    expect(
      validateWaitInput({
        tabId: 1,
        condition: { kind: "download", state: "complete" },
      }),
    ).toBe(30_000);
    expect(
      validateWaitInput({
        tabId: 1,
        condition: { kind: "download", state: "in_progress", filenameContains: "report.pdf" },
        timeoutMs: 5_000,
      }),
    ).toBe(5_000);
    expectInvalidParams(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "download", state: "unknown" as never },
      }),
    );
    expectInvalidParams(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "download", state: "complete", filenameContains: 123 as never },
      }),
    );
    expect(
      validateWaitInput({
        tabId: 1,
        condition: { kind: "approval", approvalId: "apr-1" },
      }),
    ).toBe(30_000);
    expect(
      validateWaitInput({
        tabId: 1,
        condition: { kind: "approval", approvalId: "appr_123", targetStatus: "approved" },
        timeoutMs: 2_000,
      }),
    ).toBe(2_000);
    expectInvalidParams(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "approval", approvalId: "" },
      }),
    );
    expectInvalidParams(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "approval", approvalId: "apr-1", targetStatus: "bogus" as never },
      }),
    );
  });
});

describe("action-dispatch outcome mapping", () => {
  it("maps pre-dispatch failure (ELEMENT_OCCLUDED) to not_started preserving code", () => {
    const progress = createInitialProgress();
    const mapped = mapActionError(
      new PolicyError(makeProtocolError("ELEMENT_OCCLUDED", "covered", "not_started", false)),
      progress,
    );
    expect(mapped.protocolError).toMatchObject({
      code: "ELEMENT_OCCLUDED",
      outcome: "not_started",
      retryable: false,
    });
  });

  it("maps mutating/decisive pre-confirmation failure to non-retryable unknown with progress", () => {
    const progress = createInitialProgress();
    progress.mutatingDispatched = true;
    progress.decisiveDispatched = true;
    progress.phase = "dispatched";
    progress.stepsCompleted = 2;
    progress.charsTyped = 5;

    const mapped = mapActionError(
      new PolicyError(makeProtocolError("STALE_ELEMENT_REF", "gone", "not_started", true)),
      progress,
    );
    expect(mapped.protocolError).toMatchObject({
      code: "STALE_ELEMENT_REF",
      outcome: "unknown",
      retryable: false,
      details: expect.objectContaining({
        phase: "dispatched",
        mutatingDispatched: true,
        decisiveDispatched: true,
        stepsCompleted: 2,
        charsTyped: 5,
      }),
    });
  });

  it("maps post-confirmation failure to completed and non-retryable", () => {
    const progress = createInitialProgress();
    progress.mutatingDispatched = true;
    progress.decisiveDispatched = true;
    progress.confirmed = true;
    progress.phase = "confirmed";

    const mapped = mapActionError(new Error("readback failed"), progress);
    expect(mapped.protocolError).toMatchObject({
      code: "CDP_COMMAND_FAILED",
      outcome: "completed",
      retryable: false,
    });
  });

  it("preserves valid APPROVAL_PENDING PolicyError verbatim with exact 3-key details", () => {
    const progress = createInitialProgress();
    const pendingError = new PolicyError(
      makeProtocolError("APPROVAL_PENDING", "Approval required.", "not_started", false, {
        approvalId: "appr_1",
        operationId: "op_1",
        expiresAtMs: 1_700_000_000_000,
      }),
    );

    const mapped = mapActionError(pendingError, progress);
    expect(mapped).toBe(pendingError);
    expect(Object.keys(mapped.protocolError.details as Record<string, unknown>).sort()).toEqual([
      "approvalId",
      "expiresAtMs",
      "operationId",
    ]);
    expect(mapped.protocolError).toEqual({
      code: "APPROVAL_PENDING",
      message: "Approval required.",
      outcome: "not_started",
      retryable: false,
      details: {
        approvalId: "appr_1",
        operationId: "op_1",
        expiresAtMs: 1_700_000_000_000,
      },
    });
    expect(progress.lastErrorCode).toBe("APPROVAL_PENDING");
  });

  it("refuses to emit APPROVAL_PENDING after mutating dispatch or with malformed details", () => {
    const dispatched = createInitialProgress();
    dispatched.mutatingDispatched = true;
    dispatched.phase = "dispatched";
    const pendingError = new PolicyError(
      makeProtocolError("APPROVAL_PENDING", "Approval required.", "not_started", false, {
        approvalId: "appr_1",
        operationId: "op_1",
        expiresAtMs: 1_700_000_000_000,
      }),
    );
    expect(mapActionError(pendingError, dispatched).protocolError).toMatchObject({
      code: "INTERNAL_ERROR",
      outcome: "unknown",
      retryable: false,
    });

    const preDispatch = createInitialProgress();
    const extraKeyError = new PolicyError(
      makeProtocolError("APPROVAL_PENDING", "Approval required.", "not_started", false, {
        approvalId: "appr_1",
        operationId: "op_1",
        expiresAtMs: 1_700_000_000_000,
        phase: "preparing",
      }),
    );
    expect(mapActionError(extraKeyError, preDispatch).protocolError).toMatchObject({
      code: "INTERNAL_ERROR",
      outcome: "not_started",
      retryable: false,
    });
  });
});

describe("HeldInputTracker & dialog witness", () => {
  it("registers held non-modifier keys and drag cleanup, defers while dialog open, and uses live gen", async () => {
    const registered = new Map<string, OperationCleanupFn>();
    let dialogOpen = true;
    let liveGen: string | undefined = "9";

    const scheduler = {
      registerResource: vi.fn((_tabId: number, _phys: string, key: string, fn: OperationCleanupFn) => {
        registered.set(key, fn);
      }),
    } as unknown as TabSchedulerPort;

    const dialogCoordinator = {
      hasActiveDialog: vi.fn(() => dialogOpen),
    } as unknown as DialogCoordinatorPort;

    const tracker = new HeldInputTracker(scheduler, dialogCoordinator);
    const sendCommand = vi.fn().mockResolvedValue({});
    const cleanupCtx: CleanupDispatchContext = {
      tabId: 10,
      physicalAttachId: "phys-1",
      getCurrentAttachmentGeneration: () => liveGen,
      cdp: { sendCommand } as unknown as CdpPort,
    };

    const opCtx = {
      tabId: 10,
      physicalAttachId: "phys-1",
      unregisterCleanup: vi.fn((k: string) => registered.delete(k)),
    } as unknown as OperationContext;

    tracker.trackKeyDown(
      opCtx,
      {
        type: "keyDown",
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        modifiers: 0,
      },
      false,
    );
    tracker.trackDragIntercept(opCtx, () => ({ x: 50, y: 60, data: { items: [] } }));

    // While dialog open: cleanup defers without issuing CDP.
    const keyCleanup = registered.get("input:key:Enter")!;
    await keyCleanup(cleanupCtx);
    expect(sendCommand).not.toHaveBeenCalled();

    // After dialog clears: cleanup uses live logical generation "9".
    dialogOpen = false;
    await registered.get("input:key:Enter")!(cleanupCtx);
    await registered.get("input:drag_intercept")!(cleanupCtx);

    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Input.dispatchKeyEvent",
      expect.objectContaining({ type: "keyUp", code: "Enter" }),
      "9",
    );
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Input.dispatchDragEvent",
      expect.objectContaining({ type: "dragCancel", x: 50, y: 60 }),
      "9",
    );
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 10 }, "Input.cancelDragging", {}, "9");
    expect(sendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Input.setInterceptDrags",
      { enabled: false },
      "9",
    );

    // If detached (undefined live gen): no CDP calls.
    sendCommand.mockClear();
    liveGen = undefined;
    await registered.get("input:key:Enter")!(cleanupCtx);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("treats dialog opened after decisive dispatch as confirmed completion witness", async () => {
    let listener: (() => void) | undefined;
    const dialogInfo = {
      dialogGeneration: "3",
      dialogType: "alert" as const,
      hasBrowserHandler: false,
      message: { origin: "https://example.com", boundary: "agy-untrusted-0000000000000001", content: "hi" },
      url: "https://example.com",
    };

    const dialogCoordinator = {
      hasActiveDialog: vi.fn(() => false),
      subscribeDialogOpening: vi.fn((_tabId: number, cb: () => void) => {
        listener = cb;
        return () => {
          listener = undefined;
        };
      }),
      getDialogInfoForRequester: vi.fn(() => dialogInfo),
    } as unknown as DialogCoordinatorPort;

    const progress = createInitialProgress();
    const ctx = { tabId: 7, progress } as unknown as OperationContext;

    const res = await dispatchWithDialogWitness(
      ctx,
      dialogCoordinator,
      { clientSessionId: "c1" },
      async () => {
        listener?.();
        throw new PolicyError(
          makeProtocolError("CDP_COMMAND_FAILED", "dialog opened", "not_started", true, {
            reason: "dialog_active",
            dialogGeneration: "3",
          }),
        );
      },
    );

    expect(res.dialogOpened).toBe(true);
    expect(res.dialog).toEqual(dialogInfo);
    expect(progress.confirmed).toBe(true);
    expect(progress.phase).toBe("confirmed");
  });

  it("maps AbortError with deadline/timeout message to TIMEOUT instead of CANCELLED", () => {
    const progress = createInitialProgress();
    const abortErr = new Error("Request deadline exceeded.");
    abortErr.name = "AbortError";

    const mapped = mapActionError(abortErr, progress);
    expect(mapped.protocolError).toMatchObject({
      code: "TIMEOUT",
      outcome: "not_started",
      retryable: false,
    });
  });

  it("does not mark progress.confirmed inside dispatchWithDialogWitness when witnessKind is verified", async () => {
    const dialogCoordinator = {
      hasActiveDialog: vi.fn(() => false),
      subscribeDialogOpening: vi.fn(() => () => {}),
      getDialogInfoForRequester: vi.fn(() => null),
    } as unknown as DialogCoordinatorPort;

    const progress = createInitialProgress("verified");
    const ctx = { tabId: 8, progress } as unknown as OperationContext;

    await dispatchWithDialogWitness(
      ctx,
      dialogCoordinator,
      { clientSessionId: "c1" },
      async () => "ok",
      { markDecisive: true },
    );

    expect(progress.confirmed).toBe(false);
    expect(progress.phase).toBe("dispatched");
  });

  it("assertRecipientIdentityAndPolicy enforces policy, provisional/degraded, session, and ancestor drift", () => {
    const recipient: ValidatedRecipient = {
      tabId: 10,
      attachmentGeneration: "4",
      documentGeneration: "2",
      frameId: "child",
      sessionId: "sess-c",
      sessionIncarnation: 7,
      origin: "https://child.example",
      backendNodeId: 50,
      childDocRevision: 3,
      ancestorFrameDeps: [
        { frameId: "root", sessionId: null, sessionIncarnation: 1, childDocRevision: 0 },
      ],
    };

    const makeResolver = (overrides?: Partial<ActionTargetResolverPort>) =>
      ({
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getFrameEntry: vi.fn((_t: number, f: string) =>
          f === "child"
            ? {
                frameId: "child",
                parentFrameId: "root",
                sessionId: "sess-c",
                sessionIncarnation: 7,
                url: "https://child.example",
                origin: "https://child.example",
                allowed: true,
                provisional: false,
                identityDegraded: false,
              }
            : {
                frameId: "root",
                parentFrameId: null,
                sessionId: null,
                sessionIncarnation: 1,
                url: "https://example.com",
                origin: "https://example.com",
                allowed: true,
                provisional: false,
                identityDegraded: false,
              },
        ),
        getSessionIncarnation: vi.fn(() => 7),
        getChildDocRevision: vi.fn((_t: number, f: string) => (f === "child" ? 3 : 0)),
        ...overrides,
      }) as unknown as ActionTargetResolverPort;

    const makeCtx = (mutatingDispatched: boolean) =>
      ({
        tabId: 10,
        getAttachmentGeneration: () => "4",
        assertActive: () => {},
        assertDocumentGeneration: () => {},
        progress: { ...createInitialProgress(), mutatingDispatched },
      }) as unknown as OperationContext;

    // Happy path
    expect(() => assertRecipientIdentityAndPolicy(makeResolver(), makeCtx(false), recipient)).not.toThrow();

    // Policy blocked -> PROTECTED_ORIGIN (retryable: false)
    expect(() =>
      assertRecipientIdentityAndPolicy(
        makeResolver({ isFrameAndAncestorsAllowedById: vi.fn(() => false) }),
        makeCtx(true),
        recipient,
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "PROTECTED_ORIGIN",
          outcome: "unknown",
          retryable: false,
        }),
      }),
    );

    // Child doc revision drift pre-dispatch -> STALE_ELEMENT_REF (not_started, retryable: true)
    expect(() =>
      assertRecipientIdentityAndPolicy(
        makeResolver({ getChildDocRevision: vi.fn(() => 4) }),
        makeCtx(false),
        recipient,
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );

    // Ancestor frame disallowed -> PROTECTED_ORIGIN
    expect(() =>
      assertRecipientIdentityAndPolicy(
        makeResolver({
          getFrameEntry: vi.fn((_t: number, f: string) => ({
            frameId: f,
            parentFrameId: f === "child" ? "root" : null,
            sessionId: f === "child" ? "sess-c" : null,
            sessionIncarnation: f === "child" ? 7 : 1,
            url: "https://example.com",
            origin: "https://example.com",
            allowed: f === "child",
            provisional: false,
            identityDegraded: false,
          })),
        }),
        makeCtx(true),
        recipient,
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "PROTECTED_ORIGIN",
          outcome: "unknown",
          retryable: false,
        }),
      }),
    );

    // Provisional/degraded child frame -> STALE_ELEMENT_REF (unknown, non-retryable after dispatch)
    expect(() =>
      assertRecipientIdentityAndPolicy(
        makeResolver({
          getFrameEntry: vi.fn((_t: number, f: string) => ({
            frameId: f,
            parentFrameId: f === "child" ? "root" : null,
            sessionId: f === "child" ? "sess-c" : null,
            sessionIncarnation: f === "child" ? 7 : 1,
            url: "https://example.com",
            origin: "https://example.com",
            allowed: true,
            provisional: false,
            identityDegraded: f === "child",
          })),
        }),
        makeCtx(true),
        recipient,
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          outcome: "unknown",
          retryable: false,
        }),
      }),
    );
  });

  it("classifies removed, provisional/degraded, and protected child frames accurately against a real TargetResolver", async () => {
    const setupRealResolver = async () => {
      const eventListeners = new Set<(ev: CdpEventPayload) => void>();
      const detachListeners = new Set<(ev: unknown) => void>();
      const emit = (ev: CdpEventPayload): void => {
        for (const l of eventListeners) l(ev);
      };
      const cdp: CdpPort = {
        attach: vi.fn().mockResolvedValue("1"),
        detach: vi.fn().mockResolvedValue(undefined),
        sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string) => {
          if (method === "Page.getFrameTree") {
            return {
              frameTree: {
                frame: {
                  id: "root",
                  url: "https://example.com/",
                  securityOrigin: "https://example.com",
                  loaderId: "L1",
                },
                childFrames: [
                  {
                    frame: {
                      id: "child",
                      parentId: "root",
                      url: "https://child.example/",
                      securityOrigin: "https://child.example",
                      loaderId: "L2",
                    },
                  },
                ],
              },
            };
          }
          return {};
        }) as CdpPort["sendCommand"],
        getTargets: vi.fn().mockResolvedValue([]),
        onEvent: vi.fn((l: (ev: CdpEventPayload) => void) => {
          eventListeners.add(l);
          return () => eventListeners.delete(l);
        }),
        onDetach: vi.fn((l: (ev: unknown) => void) => {
          detachListeners.add(l);
          return () => detachListeners.delete(l);
        }),
        getAttachmentGeneration: () => "1",
        isAttached: () => true,
      };
      const policy = new MinPolicy({ ownExtensionId: "own-ext-id" });
      const resolver = new TargetResolver({ debuggerTransport: cdp, policy });
      await resolver.ensureTabPrepared(21);
      await resolver.refreshFrameTreeForAction(21, "1", cdp);
      const childFrame = resolver.getFrameEntry(21, "child")!;
      const recipient: ValidatedRecipient = {
        tabId: 21,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "child",
        sessionId: childFrame.sessionId,
        sessionIncarnation: childFrame.sessionIncarnation,
        origin: childFrame.origin,
        backendNodeId: 77,
        childDocRevision: resolver.getChildDocRevision(21, "child"),
        ancestorFrameDeps: resolver.captureAncestorFrameDeps(21, "child"),
      };
      const ctx = {
        tabId: 21,
        getAttachmentGeneration: () => "1",
        assertActive: () => {},
        assertDocumentGeneration: () => {},
        progress: createInitialProgress(),
      } as unknown as OperationContext;
      return { resolver, emit, recipient, ctx };
    };

    // Baseline passes cleanly.
    const base = await setupRealResolver();
    expect(() =>
      assertRecipientIdentityAndPolicy(base.resolver, base.ctx, base.recipient),
    ).not.toThrow();

    // (a) Removed child iframe (Page.frameDetached) -> retryable STALE_ELEMENT_REF.
    const removed = await setupRealResolver();
    removed.emit({
      source: { tabId: 21 },
      method: "Page.frameDetached",
      params: { frameId: "child", reason: "remove" },
    });
    expect(() =>
      assertRecipientIdentityAndPolicy(removed.resolver, removed.ctx, removed.recipient),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );

    // (b) Real blank-URL OOPIF Target.attachedToTarget (provisional: true, allowed: false,
    // blockedCode: "PROTECTED_ORIGIN", no hasProtectedEvidence) -> retryable STALE_ELEMENT_REF.
    const prov = await setupRealResolver();
    prov.emit({
      source: { tabId: 21 },
      method: "Target.attachedToTarget",
      params: {
        sessionId: "sess-blank",
        waitingForDebugger: false,
        targetInfo: {
          targetId: "blank-oopif",
          type: "iframe",
          url: "",
        },
      },
    });
    const blankFrame = prov.resolver.getFrameEntry(21, "blank-oopif")!;
    expect(blankFrame.provisional).toBe(true);
    expect(blankFrame.allowed).toBe(false);
    expect(blankFrame.hasProtectedEvidence).toBeFalsy();
    const blankRecipient: ValidatedRecipient = {
      ...prov.recipient,
      frameId: "blank-oopif",
      sessionId: blankFrame.sessionId,
      sessionIncarnation: blankFrame.sessionIncarnation,
      childDocRevision: prov.resolver.getChildDocRevision(21, "blank-oopif"),
      ancestorFrameDeps: prov.resolver.captureAncestorFrameDeps(21, "blank-oopif"),
    };
    expect(() =>
      assertRecipientIdentityAndPolicy(prov.resolver, prov.ctx, blankRecipient),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );

    // (b2) Real child iframe navigation -> retryable STALE_ELEMENT_REF.
    const childNav = await setupRealResolver();
    childNav.emit({
      source: { tabId: 21 },
      method: "Page.frameNavigated",
      params: {
        frame: {
          id: "child",
          parentId: "root",
          url: "https://child.example/reloaded",
          securityOrigin: "https://child.example",
          loaderId: "L2b",
        },
      },
    });
    expect(() =>
      assertRecipientIdentityAndPolicy(childNav.resolver, childNav.ctx, childNav.recipient),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );

    // (c) Child iframe navigated to protected origin (chrome://settings) -> non-retryable PROTECTED_ORIGIN.
    const prot = await setupRealResolver();
    prot.emit({
      source: { tabId: 21 },
      method: "Page.frameNavigated",
      params: {
        frame: {
          id: "child",
          parentId: "root",
          url: "chrome://settings",
          securityOrigin: "chrome://settings",
          loaderId: "L3",
        },
      },
    });
    expect(() =>
      assertRecipientIdentityAndPolicy(prot.resolver, prot.ctx, prot.recipient),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "PROTECTED_ORIGIN",
          outcome: "not_started",
          retryable: false,
        }),
      }),
    );
  });

  it("M4: assertTabUrlAllowed preserves ACTION_DENIED_BY_POLICY verbatim (never rewrites to PROTECTED_ORIGIN)", async () => {
    const { assertTabUrlAllowed } = await import("../action-dispatch.js");
    const mockPolicy = {
      checkUrlAllowed: vi.fn(() => ({
        ok: false as const,
        error: makeProtocolError("ACTION_DENIED_BY_POLICY", "Denied by domain rule.", "not_started", false),
      })),
    };
    expect(() => assertTabUrlAllowed(mockPolicy as never, "https://blocked.example/")).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "ACTION_DENIED_BY_POLICY",
          outcome: "not_started",
          retryable: false,
        }),
      }),
    );
  });

  it("M4: assertRecipientMatchesApprovalBinding accepts pinned/associatedControl IDs for refs and rejects coords/swapped controls", async () => {
    const { assertRecipientMatchesApprovalBinding } = await import("../action-dispatch.js");
    const baseRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 101,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
    };
    const baseBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };

    // Label-covered checkbox ref: leaf=101, pinnedBackendNodeId=100 matches binding=100.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, pinnedBackendNodeId: 100 },
        baseBinding,
        "not_started",
        "fields[2]",
      ),
    ).not.toThrow();

    // <label for="pw"> ref: associatedControlBackendNodeId=201 matches binding=201 when sensitive agrees.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, backendNodeId: 200, pinnedBackendNodeId: 200, associatedControlBackendNodeId: 201, sensitive: true },
        { ...baseBinding, backendNodeId: 201, sensitive: true },
        "not_started",
        "fields[0]",
      ),
    ).not.toThrow();

    // Swapped <label for="other"> (202 != 201) fails closed.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, backendNodeId: 200, pinnedBackendNodeId: 200, associatedControlBackendNodeId: 202, sensitive: true },
        { ...baseBinding, backendNodeId: 201, sensitive: false },
        "not_started",
        "fields[0]",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );

    // Coords target (no pinned/associatedControl IDs) still requires exact leaf backendNodeId match.
    expect(() =>
      assertRecipientMatchesApprovalBinding(baseRecipient, baseBinding, "not_started", "coords target"),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );

    // childDocRevision mismatch fails closed.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, backendNodeId: 100, childDocRevision: 2 },
        { ...baseBinding, childDocRevision: 1 },
        "not_started",
        "child rev",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );

    // ancestorFrameDeps mismatch fails closed.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        {
          ...baseRecipient,
          backendNodeId: 100,
          ancestorFrameDeps: [
            { frameId: "root", sessionId: null, sessionIncarnation: 1, childDocRevision: 1 },
          ],
        },
        {
          ...baseBinding,
          ancestorFrameDeps: [
            { frameId: "root", sessionId: null, sessionIncarnation: 1, childDocRevision: 0 },
          ],
        },
        "not_started",
        "ancestor dep",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );
  });

  it("M4-R10: rejects mismatched associatedControlBackendNodeId even when pinnedBackendNodeId matches and marks pinnedLabelBackendNodeId absent", async () => {
    const { assertRecipientMatchesApprovalBinding, recipientToApprovalBinding } = await import(
      "../action-dispatch.js"
    );
    const baseRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "span",
    };
    const containerBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };

    // Container pinnedBackendNodeId === 100 alone must NOT approve associated control 102.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, associatedControlBackendNodeId: 102 },
        containerBinding,
        "not_started",
        "container label control",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );

    // Same check with sensitive escalation keeps STALE_ELEMENT_REF before ACTION_DENIED_BY_POLICY.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...baseRecipient, associatedControlBackendNodeId: 200, sensitive: true },
        containerBinding,
        "not_started",
        "container password label",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF" }),
      }),
    );

    // recipientToApprovalBinding marks associatedControlAbsent when pinnedLabelBackendNodeId is set without a control,
    // and binds pinnedBackendNodeId before falling back to the hit child node.
    const absentBinding = recipientToApprovalBinding(baseRecipient);
    expect(absentBinding.associatedControlAbsent).toBe(true);
    expect(absentBinding.backendNodeId).toBe(100);

    // Without pinnedBackendNodeId (e.g. forced unrelated occluder), fall back to backendNodeId.
    const occluderBinding = recipientToApprovalBinding({
      ...baseRecipient,
      pinnedBackendNodeId: undefined,
      pinnedLabelBackendNodeId: undefined,
    });
    expect(occluderBinding.associatedControlAbsent).toBeUndefined();
    expect(occluderBinding.backendNodeId).toBe(104);

    // When an associated control is present, bind that control and omit associatedControlAbsent.
    const boundBinding = recipientToApprovalBinding({
      ...baseRecipient,
      associatedControlBackendNodeId: 102,
    });
    expect(boundBinding.associatedControlAbsent).toBeUndefined();
    expect(boundBinding.backendNodeId).toBe(102);
  });

  it("M4-R11: prepareApprovalTarget pre-resolves on-screen refs, falls back on offscreen/occluded, and rethrows other errors", async () => {
    const { prepareApprovalTarget } = await import("../action-dispatch.js");
    const makeLease = () => ({
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "client-1",
      tabId: 1,
      leaseGeneration: "1",
      attachmentGeneration: "1",
      documentGeneration: "1",
      resumeCredential: "a".repeat(64),
    });
    const makeCtx = (onSend?: () => unknown) => {
      const cleanups = new Map<string, OperationCleanupFn>();
      return {
        cleanups,
        ctx: {
          tabId: 1,
          physicalAttachId: "phys-1",
          getAttachmentGeneration: () => "1",
          scopedCdp: {
            sendCommand: vi.fn(async () => (onSend ? onSend() : {})),
            onEvent: vi.fn(() => () => {}),
          } as never,
          signal: new AbortController().signal,
          progress: createInitialProgress(),
          deadlineAtMs: Date.now() + 30_000,
          trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
          isTerminated: () => false,
          assertActive: () => {},
          registerCleanup: vi.fn((k: string, fn: OperationCleanupFn) => cleanups.set(k, fn)),
          unregisterCleanup: vi.fn((k: string) => cleanups.delete(k)),
        } as unknown as OperationContext,
      };
    };
    const makeOverlay = () => {
      const release = vi.fn();
      const acquire = vi.fn(async () => release);
      return { suppressor: { acquire }, acquire, release };
    };
    const baseRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      associatedControlBackendNodeId: 102,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: true,
      tagName: "span",
      point: { x: 10, y: 20 },
    };
    const inspectedBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label: "Option item",
      origin: "https://a.example",
    };

    // 1. On-screen non-forced ref pre-resolves without scrolling and binds associated control + sensitivity.
    {
      const { ctx } = makeCtx(() => ({
        node: { nodeName: "INPUT", attributes: ["aria-label", "Password", "type", "password"] },
      }));
      const overlay = makeOverlay();
      const resolvePointerTarget = vi.fn(async () => baseRecipient);
      const inspectTargetForApproval = vi.fn(async () => inspectedBinding);
      const prepared = await prepareApprovalTarget(
        ctx,
        {
          policy: { getDocumentGeneration: () => "1" },
          actionTarget: { resolvePointerTarget, inspectTargetForApproval },
          overlaySuppressor: overlay.suppressor,
        } as never,
        makeLease(),
        REF_TARGET,
        {
          heldInputs: {} as HeldInputTracker,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://a.example", title: "Demo" },
        },
        { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
      );
      expect(resolvePointerTarget).toHaveBeenCalledWith(
        1,
        "1",
        REF_TARGET,
        { force: false, allowScroll: false, allowVisibilityRetry: false, allowLabelHit: true },
        ctx,
      );
      expect(inspectTargetForApproval).not.toHaveBeenCalled();
      expect(overlay.acquire).toHaveBeenCalledTimes(1);
      expect(overlay.release).toHaveBeenCalledTimes(1);
      expect(prepared.deferredOffscreen).toBe(false);
      expect(prepared.strictOffscreenBinding).toBe(false);
      expect(prepared.preResolvedRecipient).toBe(baseRecipient);
      expect(prepared.approvedBinding).toMatchObject({
        backendNodeId: 102,
        sensitive: true,
        label: "Password",
      });
    }

    // 2. ELEMENT_NOT_VISIBLE and ELEMENT_OCCLUDED fall back to inspectTargetForApproval and flag strictOffscreenBinding.
    for (const code of ["ELEMENT_NOT_VISIBLE", "ELEMENT_OCCLUDED"] as const) {
      for (const hasContinuation of [false, true]) {
        const { ctx } = makeCtx();
        const overlay = makeOverlay();
        const resolvePointerTarget = vi.fn(async () => {
          throw new PolicyError(makeProtocolError(code, code, "not_started", true));
        });
        const inspectTargetForApproval = vi.fn(async () => inspectedBinding);
        const prepared = await prepareApprovalTarget(
          ctx,
          {
            policy: { getDocumentGeneration: () => "1" },
            actionTarget: { resolvePointerTarget, inspectTargetForApproval },
            overlaySuppressor: overlay.suppressor,
          } as never,
          makeLease(),
          REF_TARGET,
          {
            heldInputs: {} as HeldInputTracker,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://a.example", title: "Demo" },
            m4Gate: {
              getApprovalContinuation: () =>
                hasContinuation ? { approvalId: "a1", operationId: "o1" } : undefined,
            } as never,
          },
          { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
        );
        expect(inspectTargetForApproval).toHaveBeenCalledTimes(1);
        expect(overlay.release).toHaveBeenCalledTimes(1);
        expect(prepared.deferredOffscreen).toBe(true);
        expect(prepared.preResolvedRecipient).toBeUndefined();
        expect(prepared.strictOffscreenBinding).toBe(hasContinuation);
        expect(prepared.approvedBinding).toBe(inspectedBinding);
      }
    }

    // 3. Other errors rethrow directly without calling inspectTargetForApproval.
    {
      const { ctx } = makeCtx();
      const overlay = makeOverlay();
      const resolvePointerTarget = vi.fn(async () => {
        throw new PolicyError(makeProtocolError("STALE_ELEMENT_REF", "gone", "not_started", true));
      });
      const inspectTargetForApproval = vi.fn(async () => inspectedBinding);
      await expect(
        prepareApprovalTarget(
          ctx,
          {
            policy: { getDocumentGeneration: () => "1" },
            actionTarget: { resolvePointerTarget, inspectTargetForApproval },
            overlaySuppressor: overlay.suppressor,
          } as never,
          makeLease(),
          REF_TARGET,
          {
            heldInputs: {} as HeldInputTracker,
            requester: { clientSessionId: "client-1" },
            cachedMeta: { url: "https://a.example", title: "Demo" },
          },
          { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
        ),
      ).rejects.toMatchObject({ protocolError: { code: "STALE_ELEMENT_REF" } });
      expect(inspectTargetForApproval).not.toHaveBeenCalled();
      expect(overlay.release).toHaveBeenCalledTimes(1);
    }

    // 4. Coordinates bypass resolvePointerTarget and call inspectTargetForApproval directly.
    {
      const { ctx } = makeCtx();
      const overlay = makeOverlay();
      const resolvePointerTarget = vi.fn(async () => baseRecipient);
      const inspectTargetForApproval = vi.fn(async () => inspectedBinding);
      const prepared = await prepareApprovalTarget(
        ctx,
        {
          policy: { getDocumentGeneration: () => "1" },
          actionTarget: { resolvePointerTarget, inspectTargetForApproval },
          overlaySuppressor: overlay.suppressor,
        } as never,
        makeLease(),
        { type: "coords", x: 10, y: 20, expectedDocumentGeneration: "1" },
        {
          heldInputs: {} as HeldInputTracker,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://a.example", title: "Demo" },
        },
        { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
      );
      expect(resolvePointerTarget).not.toHaveBeenCalled();
      expect(inspectTargetForApproval).toHaveBeenCalledTimes(1);
      expect(overlay.acquire).not.toHaveBeenCalled();
      expect(prepared.deferredOffscreen).toBe(false);
      expect(prepared.preResolvedRecipient).toBeUndefined();
      expect(prepared.approvedBinding).toBe(inspectedBinding);
    }

    // 5. Hidden approval target with real createActionTarget performs zero scroll and zero visibility retry/probe calls.
    {
      const { createActionTarget } = await import("../action-target.js");
      const calls: string[] = [];
      const trackRawOperation = vi.fn((_label: string, factory: () => Promise<unknown>) => factory());
      const { ctx } = makeCtx();
      (ctx.scopedCdp as unknown as { sendCommand: unknown }).sendCommand = vi.fn(
        async (_target: unknown, method: string) => {
          calls.push(method);
          if (method === "DOM.getBoxModel") {
            throw new Error("Could not compute box model.");
          }
          return {};
        },
      );
      (ctx as unknown as { trackRawOperation: typeof trackRawOperation }).trackRawOperation =
        trackRawOperation;
      const rootFrame = {
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: null,
        url: "https://a.example/page",
        origin: "https://a.example",
        allowed: true,
      };
      const realActionTarget = createActionTarget({
        ensureTabPrepared: vi.fn(async () => "1"),
        rotateLogicalGeneration: vi.fn(),
        refreshFrameTreeForAction: vi.fn(async () => rootFrame),
        captureSnapshot: vi.fn(),
        readText: vi.fn(),
        refreshRefBoxes: vi.fn(async (_t, _d, refs) => refs),
        verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
        getLayoutMetrics: vi.fn(async () => ({ devicePixelRatio: 1, viewportWidth: 800, viewportHeight: 600 })),
        getStrictViewport: vi.fn(async () => ({
          viewportWidth: 800,
          viewportHeight: 600,
          pageX: 0,
          pageY: 0,
          devicePixelRatio: 1,
          zoom: 1,
        })),
        evaluateTextPredicate: vi.fn(async () => ({ evaluationComplete: true, matched: false, truncated: false })),
        pinRefIdentity: vi.fn((_t, docGen, ref, attGen) => ({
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
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getFrameEntry: vi.fn(() => rootFrame),
        getSessionIncarnation: vi.fn(() => null),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => []),
        findActiveRefByBackendNode: vi.fn(() => undefined),
        projectBoxToRoot: vi.fn(async (_t, _f, box) => box),
      } as never);
      const inspectTargetForApproval = vi.fn(async () => inspectedBinding);
      const overlay = makeOverlay();
      const prepared = await prepareApprovalTarget(
        ctx,
        {
          policy: { getDocumentGeneration: () => "1" },
          actionTarget: {
            resolvePointerTarget: realActionTarget.resolvePointerTarget,
            inspectTargetForApproval,
          },
          overlaySuppressor: overlay.suppressor,
        } as never,
        makeLease(),
        REF_TARGET,
        {
          heldInputs: {} as HeldInputTracker,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://a.example", title: "Demo" },
        },
        { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
      );
      expect(prepared.deferredOffscreen).toBe(true);
      expect(inspectTargetForApproval).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(["DOM.getBoxModel"]);
      expect(trackRawOperation).not.toHaveBeenCalledWith("visibility_retry", expect.any(Function));
    }
  });

  it("M4-R11: verifyPostGateRecipient enforces non-deferred, offscreen auto-allowed, strict, and sensitive-escalation rules", async () => {
    const { verifyPostGateRecipient } = await import("../action-dispatch.js");
    const containerBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };
    const scrolledLabelRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      associatedControlBackendNodeId: 102,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "span",
    };

    // Non-deferred enforces exact binding match.
    expect(() =>
      verifyPostGateRecipient(
        scrolledLabelRecipient,
        {
          approvedBinding: containerBinding,
          preResolvedRecipient: scrolledLabelRecipient,
          deferredOffscreen: false,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(expect.objectContaining({ protocolError: { code: "STALE_ELEMENT_REF", message: expect.any(String), outcome: "not_started", retryable: true } }));

    // Deferred sensitive escalation always fails closed with ACTION_DENIED_BY_POLICY.
    expect(() =>
      verifyPostGateRecipient(
        { ...scrolledLabelRecipient, sensitive: true, associatedControlBackendNodeId: 200 },
        {
          approvedBinding: containerBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "ACTION_DENIED_BY_POLICY",
          outcome: "not_started",
          retryable: false,
        }),
      }),
    );

    // Deferred strict continuation rejects container -> control mismatch.
    expect(() =>
      verifyPostGateRecipient(
        scrolledLabelRecipient,
        {
          approvedBinding: containerBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: true,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
      }),
    );

    // Deferred auto-allowed non-sensitive non-forced accepts matching pinned container and returns control-bound effectiveBinding.
    const effective = verifyPostGateRecipient(
      scrolledLabelRecipient,
      {
        approvedBinding: containerBinding,
        preResolvedRecipient: undefined,
        deferredOffscreen: true,
        strictOffscreenBinding: false,
      },
      { force: false, outcome: "not_started", label: "click target" },
    );
    expect(effective.backendNodeId).toBe(102);

    // Deferred auto-allowed non-forced rejects unrelated node or drifted childDocRevision/ancestorFrameDeps.
    for (const bad of [
      { ...scrolledLabelRecipient, backendNodeId: 999, pinnedBackendNodeId: 998, associatedControlBackendNodeId: undefined },
      { ...scrolledLabelRecipient, childDocRevision: 1 },
      { ...scrolledLabelRecipient, frameId: "child" },
      { ...scrolledLabelRecipient, sessionId: "sess-2" },
      { ...scrolledLabelRecipient, sessionIncarnation: 2 },
      {
        ...scrolledLabelRecipient,
        ancestorFrameDeps: [{ frameId: "root", sessionId: null, sessionIncarnation: 1, childDocRevision: 9 }],
      },
    ]) {
      expect(() =>
        verifyPostGateRecipient(
          bad,
          {
            approvedBinding: containerBinding,
            preResolvedRecipient: undefined,
            deferredOffscreen: true,
            strictOffscreenBinding: false,
          },
          { force: false, outcome: "not_started", label: "click target" },
        ),
      ).toThrowError(
        expect.objectContaining({
          protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
        }),
      );
    }

    // Deferred auto-allowed forced click accepts unrelated non-sensitive occluder and rebinds to it.
    const forcedEffective = verifyPostGateRecipient(
      { ...scrolledLabelRecipient, backendNodeId: 999, pinnedBackendNodeId: undefined, associatedControlBackendNodeId: undefined },
      {
        approvedBinding: containerBinding,
        preResolvedRecipient: undefined,
        deferredOffscreen: true,
        strictOffscreenBinding: false,
      },
      { force: true, outcome: "not_started", label: "click target" },
    );
    expect(forcedEffective.backendNodeId).toBe(999);
  });

  it("M4-R12: prepareApprovalTarget reads prompt label from bound pinned node and occluder fallback", async () => {
    const { prepareApprovalTarget } = await import("../action-dispatch.js");
    const makeLease = () => ({
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "client-1",
      tabId: 1,
      leaseGeneration: "1",
      attachmentGeneration: "1",
      documentGeneration: "1",
      resumeCredential: "a".repeat(64),
    });
    const makeCtx = () => {
      const describedIds: number[] = [];
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: {
          sendCommand: vi.fn(async (_target: unknown, method: string, params: { backendNodeId?: number }) => {
            if (method === "DOM.describeNode" && typeof params?.backendNodeId === "number") {
              describedIds.push(params.backendNodeId);
              if (params.backendNodeId === 100) {
                return { node: { nodeName: "BUTTON", attributes: ["aria-label", "Delete account"] } };
              }
              return { node: { nodeName: "SVG", attributes: [] } };
            }
            return {};
          }),
          onEvent: vi.fn(() => () => {}),
        } as never,
        signal: new AbortController().signal,
        progress: createInitialProgress(),
        deadlineAtMs: Date.now() + 30_000,
        trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      return { ctx, describedIds };
    };
    const makeOverlay = () => ({ suppressor: { acquire: vi.fn(async () => vi.fn()) } });

    // Ref button wrapping <svg/>: label comes from pinnedBackendNodeId (100), not hit child (104).
    {
      const { ctx, describedIds } = makeCtx();
      const iconButtonRecipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://a.example",
        backendNodeId: 104,
        pinnedBackendNodeId: 100,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "svg",
        point: { x: 10, y: 20 },
      };
      const prepared = await prepareApprovalTarget(
        ctx,
        {
          policy: { getDocumentGeneration: () => "1" },
          actionTarget: { resolvePointerTarget: vi.fn(async () => iconButtonRecipient) },
          overlaySuppressor: makeOverlay().suppressor,
        } as never,
        makeLease(),
        REF_TARGET,
        {
          heldInputs: {} as HeldInputTracker,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://a.example", title: "Demo" },
        },
        { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
      );
      expect(describedIds).toEqual([100]);
      expect(prepared.approvedBinding.backendNodeId).toBe(100);
      expect(prepared.approvedBinding.label).toBe("Delete account");
    }

    // Forced unrelated occluder (pinnedBackendNodeId undefined): reads occluder node (999).
    {
      const { ctx, describedIds } = makeCtx();
      const occluderRecipient: ValidatedRecipient = {
        tabId: 1,
        attachmentGeneration: "1",
        documentGeneration: "1",
        frameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        origin: "https://a.example",
        backendNodeId: 999,
        childDocRevision: 0,
        ancestorFrameDeps: [],
        sensitive: false,
        tagName: "div",
        point: { x: 10, y: 20 },
      };
      const prepared = await prepareApprovalTarget(
        ctx,
        {
          policy: { getDocumentGeneration: () => "1" },
          actionTarget: { resolvePointerTarget: vi.fn(async () => occluderRecipient) },
          overlaySuppressor: makeOverlay().suppressor,
        } as never,
        makeLease(),
        REF_TARGET,
        {
          heldInputs: {} as HeldInputTracker,
          requester: { clientSessionId: "client-1" },
          cachedMeta: { url: "https://a.example", title: "Demo" },
        },
        { force: true, allowLabelHit: true, overlayTag: "overlay:test" },
      );
      expect(describedIds).toEqual([999]);
      expect(prepared.approvedBinding.backendNodeId).toBe(999);
      expect(prepared.approvedBinding.label).toBe("svg");
    }
  });

  it("M4-R12: verifyPostGateRecipient rejects offscreen label acquiring a control when associatedControlAbsent and clarifies strict retry message", async () => {
    const { verifyPostGateRecipient } = await import("../action-dispatch.js");
    const containerBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };
    const scrolledControlRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      pinnedBackendNodeId: 100,
      pinnedLabelBackendNodeId: 101,
      associatedControlBackendNodeId: 102,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "span",
    };

    // Strict offscreen container discovering an associated control emits actionable retry message.
    expect(() =>
      verifyPostGateRecipient(
        scrolledControlRecipient,
        {
          approvedBinding: containerBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: true,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          message:
            "Target scrolled into view and resolved to an associated form control; retry to approve the visible control.",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );

    // Offscreen label with explicit associatedControlAbsent: true rejects newly attached ordinary control.
    const absentLabelBinding = {
      ...containerBinding,
      backendNodeId: 101,
      associatedControlAbsent: true,
    };
    expect(() =>
      verifyPostGateRecipient(
        {
          ...scrolledControlRecipient,
          backendNodeId: 101,
          pinnedBackendNodeId: 101,
          associatedControlBackendNodeId: 102,
        },
        {
          approvedBinding: absentLabelBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
      }),
    );

    // When pinnedBackendNodeId is defined and differs from binding.backendNodeId, reject even if leaf backendNodeId matches.
    expect(() =>
      verifyPostGateRecipient(
        {
          ...scrolledControlRecipient,
          backendNodeId: 101,
          pinnedBackendNodeId: 999,
          associatedControlBackendNodeId: 103,
        },
        {
          approvedBinding: { ...containerBinding, backendNodeId: 101 },
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
      }),
    );

    // When pinnedBackendNodeId is undefined, exact backendNodeId match passes; matching associatedControlBackendNodeId also passes.
    expect(
      verifyPostGateRecipient(
        {
          ...scrolledControlRecipient,
          backendNodeId: 100,
          pinnedBackendNodeId: undefined,
          associatedControlBackendNodeId: undefined,
        },
        {
          approvedBinding: containerBinding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ).backendNodeId,
    ).toBe(100);
    expect(
      verifyPostGateRecipient(
        {
          ...scrolledControlRecipient,
          backendNodeId: 104,
          pinnedBackendNodeId: 101,
          associatedControlBackendNodeId: 102,
        },
        {
          approvedBinding: { ...containerBinding, backendNodeId: 102 },
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: false,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ).backendNodeId,
    ).toBe(102);
  });

  it("M4-R13: inspectApprovalTarget passes ctx as cleanupHost 6th argument", async () => {
    const { inspectApprovalTarget } = await import("../action-dispatch.js");
    const inspectMock = vi.fn(async () => ({
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      label: "Delete account",
      origin: "https://a.example",
    }));
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;

    await inspectApprovalTarget(
      ctx,
      { actionTarget: { inspectTargetForApproval: inspectMock } } as never,
      REF_TARGET,
    );
    expect(inspectMock).toHaveBeenCalledWith(1, REF_TARGET, null, ctx.scopedCdp, ctx.signal, ctx);
  });

  it("M4-R13: readRecipientApprovalLabel resolves nested button/link text, skips sensitive inputs, and defers release on abort", async () => {
    const { readRecipientApprovalLabel } = await import("../action-dispatch.js");
    const makeRecipient = (overrides?: Partial<ValidatedRecipient>): ValidatedRecipient => ({
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 100,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "button",
      ...overrides,
    });

    // Nested text inside <button><span>Delete account</span></button> and <a><span>Pricing</span></a>.
    for (const [tagName, nestedText] of [
      ["BUTTON", "Delete account"],
      ["A", "Pricing"],
    ] as const) {
      const methods: string[] = [];
      const releasedIds: string[] = [];
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: {
          sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
            methods.push(method);
            if (method === "DOM.describeNode") {
              return { node: { nodeName: tagName, attributes: [], children: [] } };
            }
            if (method === "Page.createIsolatedWorld") {
              return { executionContextId: 42 };
            }
            if (method === "DOM.resolveNode") {
              expect(params?.backendNodeId).toBe(100);
              expect(params?.executionContextId).toBe(42);
              return { object: { objectId: "obj-nested" } };
            }
            if (method === "Runtime.callFunctionOn") {
              return { result: { value: nestedText } };
            }
            if (method === "Runtime.releaseObject") {
              releasedIds.push(String(params?.objectId));
              return {};
            }
            return {};
          }),
          onEvent: vi.fn(() => () => {}),
        } as never,
        signal: new AbortController().signal,
        progress: createInitialProgress(),
        deadlineAtMs: Date.now() + 30_000,
        trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;

      const label = await readRecipientApprovalLabel(ctx, makeRecipient({ tagName: tagName.toLowerCase() }));
      expect(label).toBe(nestedText);
      expect(releasedIds).toEqual(["obj-nested"]);
      expect(methods).toContain("Page.createIsolatedWorld");
      expect(methods).toContain("DOM.resolveNode");
      expect(methods).toContain("Runtime.callFunctionOn");
    }

    // Password input skips DOM.resolveNode and Runtime.callFunctionOn.
    {
      const methods: string[] = [];
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: {
          sendCommand: vi.fn(async (_t: unknown, method: string) => {
            methods.push(method);
            if (method === "DOM.describeNode") {
              return { node: { nodeName: "INPUT", attributes: ["type", "password"] } };
            }
            return {};
          }),
          onEvent: vi.fn(() => () => {}),
        } as never,
        signal: new AbortController().signal,
        progress: createInitialProgress(),
        deadlineAtMs: Date.now() + 30_000,
        trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;

      const label = await readRecipientApprovalLabel(ctx, makeRecipient({ tagName: "input", inputType: "password" }));
      expect(label).toBe("input");
      expect(methods).not.toContain("DOM.resolveNode");
      expect(methods).not.toContain("Runtime.callFunctionOn");
    }

    // Abort during Runtime.callFunctionOn registers deferred cleanup for objectId release.
    {
      const controller = new AbortController();
      const registerCleanup = vi.fn();
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: {
          sendCommand: vi.fn(async (_t: unknown, method: string) => {
            if (method === "DOM.describeNode") {
              return { node: { nodeName: "BUTTON", attributes: [], children: [] } };
            }
            if (method === "Page.createIsolatedWorld") return { executionContextId: 42 };
            if (method === "DOM.resolveNode") return { object: { objectId: "obj-abort" } };
            if (method === "Runtime.callFunctionOn") {
              controller.abort();
              const err = new Error("Aborted");
              err.name = "AbortError";
              throw err;
            }
            return {};
          }),
          onEvent: vi.fn(() => () => {}),
        } as never,
        signal: controller.signal,
        progress: createInitialProgress(),
        deadlineAtMs: Date.now() + 30_000,
        trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup,
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;

      await expect(readRecipientApprovalLabel(ctx, makeRecipient())).rejects.toThrow("Aborted");
      expect(registerCleanup).toHaveBeenCalledWith(
        "release:1:root:obj-abort",
        expect.any(Function),
      );
    }
  });

  it("M4-R13: actionableOwnerBackendNodeId binds approval identity, reads owner label, and rejects swapped owner", async () => {
    const {
      assertRecipientMatchesApprovalBinding,
      prepareApprovalTarget,
      recipientToApprovalBinding,
    } = await import("../action-dispatch.js");
    const makeLease = () => ({
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "client-1",
      tabId: 1,
      leaseGeneration: "1",
      attachmentGeneration: "1",
      documentGeneration: "1",
      resumeCredential: "a".repeat(64),
    });

    const describedIds: number[] = [];
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: {
        sendCommand: vi.fn(async (_t: unknown, method: string, params?: Record<string, unknown>) => {
          if (method === "DOM.describeNode" && typeof params?.backendNodeId === "number") {
            describedIds.push(params.backendNodeId);
            if (params.backendNodeId === 200) {
              return { node: { nodeName: "BUTTON", attributes: [], children: [{ nodeType: 3, nodeValue: "View details" }] } };
            }
            if (params.backendNodeId === 100) {
              return { node: { nodeName: "DIV", attributes: ["role", "region", "aria-label", "Account"] } };
            }
          }
          return {};
        }),
        onEvent: vi.fn(() => () => {}),
      } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;

    const ownerRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 204,
      pinnedBackendNodeId: 100,
      actionableOwnerBackendNodeId: 200,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "span",
      point: { x: 10, y: 20 },
    };

    expect(recipientToApprovalBinding(ownerRecipient, "View details").backendNodeId).toBe(200);

    const prepared = await prepareApprovalTarget(
      ctx,
      {
        policy: { getDocumentGeneration: () => "1" },
        actionTarget: { resolvePointerTarget: vi.fn(async () => ownerRecipient) },
        overlaySuppressor: { acquire: vi.fn(async () => vi.fn()) },
      } as never,
      makeLease(),
      REF_TARGET,
      {
        heldInputs: {} as HeldInputTracker,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://a.example", title: "Demo" },
      },
      { force: false, allowLabelHit: true, overlayTag: "overlay:test" },
    );

    expect(describedIds).toEqual([200]);
    expect(prepared.approvedBinding.backendNodeId).toBe(200);
    expect(prepared.approvedBinding.label).toBe("View details");

    // Swapping actionableOwnerBackendNodeId (200 -> 201) fails even when pinnedBackendNodeId still matches 100.
    expect(() =>
      assertRecipientMatchesApprovalBinding(
        { ...ownerRecipient, actionableOwnerBackendNodeId: 201 },
        prepared.approvedBinding,
        "not_started",
        "click target",
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
      }),
    );
  });

  it("M4-R13: verifyPostGateRecipient rejects forced offscreen label acquiring a control when associatedControlAbsent is true", async () => {
    const { verifyPostGateRecipient } = await import("../action-dispatch.js");
    const absentLabelBinding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 101,
      ancestorFrameDeps: [],
      sensitive: false,
      associatedControlAbsent: true,
      origin: "https://a.example",
    };
    const baseRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      associatedControlBackendNodeId: 102,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "span",
    };

    for (const matchOverride of [
      { backendNodeId: 101 },
      { pinnedBackendNodeId: 101 },
      { pinnedLabelBackendNodeId: 101 },
    ] as const) {
      expect(() =>
        verifyPostGateRecipient(
          { ...baseRecipient, ...matchOverride },
          {
            approvedBinding: absentLabelBinding,
            preResolvedRecipient: undefined,
            deferredOffscreen: true,
            strictOffscreenBinding: false,
          },
          { force: true, outcome: "not_started", label: "click target" },
        ),
      ).toThrowError(
        expect.objectContaining({
          protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
        }),
      );
    }

    // Unrelated forced occluder remains allowed.
    const unrelated = verifyPostGateRecipient(
      {
        ...baseRecipient,
        backendNodeId: 999,
        pinnedBackendNodeId: undefined,
        pinnedLabelBackendNodeId: undefined,
      },
      {
        approvedBinding: absentLabelBinding,
        preResolvedRecipient: undefined,
        deferredOffscreen: true,
        strictOffscreenBinding: false,
      },
      { force: true, outcome: "not_started", label: "click target" },
    );
    expect(unrelated.backendNodeId).toBe(102);
  });

  it("M4-R14: readRecipientApprovalLabel prefers isolated-world mixed direct+nested text and falls back to child text cleanly", async () => {
    const { readRecipientApprovalLabel } = await import("../action-dispatch.js");
    const makeCtx = (overrides: { isolatedText?: string; isolatedFail?: boolean; descNode?: Record<string, unknown> }) => ({
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: {
        sendCommand: vi.fn(async (_t: unknown, method: string) => {
          if (method === "DOM.describeNode") {
            return {
              node: overrides.descNode ?? {
                nodeName: "BUTTON",
                attributes: [],
                children: [{ nodeType: 3, nodeValue: "Delete " }],
              },
            };
          }
          if (method === "Page.createIsolatedWorld") {
            if (overrides.isolatedFail) throw new Error("isolated world unavailable");
            return { executionContextId: 55 };
          }
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-mixed" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: overrides.isolatedText ?? "" } };
          if (method === "Runtime.releaseObject") return {};
          return {};
        }),
        onEvent: vi.fn(() => () => {}),
      } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext);

    const btnRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 200,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: false,
      tagName: "button",
    };

    // Mixed direct+nested text: <button>Delete <b>all files</b></button> -> "Delete all files" (not truncated "Delete").
    const mixedLabel = await readRecipientApprovalLabel(
      makeCtx({ isolatedText: "Delete all files" }),
      btnRecipient,
    );
    expect(mixedLabel).toBe("Delete all files");

    // Falls back to direct child text when isolated-world is unavailable or returns empty.
    expect(
      await readRecipientApprovalLabel(makeCtx({ isolatedFail: true }), btnRecipient),
    ).toBe("Delete");
    expect(
      await readRecipientApprovalLabel(makeCtx({ isolatedText: "" }), btnRecipient),
    ).toBe("Delete");

    // Redirected leaf <span> -> actionableOwnerBackendNodeId does NOT leak leaf tagName/inputType if describeNode returns empty.
    const redirected = await readRecipientApprovalLabel(
      makeCtx({ descNode: { nodeName: "", attributes: [], children: [] }, isolatedFail: true }),
      {
        ...btnRecipient,
        backendNodeId: 204,
        actionableOwnerBackendNodeId: 200,
        tagName: "span",
        inputType: "text",
      },
    );
    expect(redirected).toBeUndefined();
  });

  it("M2-FIX: runActionM4Gate forwards resolveLazyHumanLabel directly on multi-target inputs", async () => {
    const { runActionM4Gate } = await import("../action-dispatch-approval.js");
    const checkOrConsume = vi.fn(async (input: { resolveLazyHumanLabel?: () => Promise<string | undefined> }) => {
      expect(input.resolveLazyHumanLabel).toBeTypeOf("function");
      return {
        ok: false as const,
        error: makeProtocolError(
          "INTERNAL_ERROR",
          "resolveLazyHumanLabel requires exactly one resolved target.",
          "not_started",
          false,
        ),
      };
    });
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;
    const deps = {
      policy: { getDocumentGeneration: () => "2" },
      attachmentCoordinator: { getAttachmentGeneration: () => "1" },
    } as never;
    const lease = {
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "client-1",
      tabId: 1,
      leaseGeneration: "1",
      attachmentGeneration: "1",
      documentGeneration: "2",
      resumeCredential: "a".repeat(64),
    };
    const target = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 10,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };

    await expect(
      runActionM4Gate(ctx, deps, lease, {
        heldInputs: {} as never,
        requester: { clientSessionId: "client-1" },
        cachedMeta: { url: "https://a.example", title: "Demo" },
        m4Gate: {
          getApprovalContinuation: () => undefined,
          getRequester: () => ({ clientSessionId: "client-1" }),
          validateContinuationIfPresent: async () => ({ ok: true as const }),
          checkOrConsume,
        },
      }, {
        commandName: "browser_pointer",
        params: {},
        resolvedTargets: [target, { ...target, backendNodeId: 11 }],
        summary: "Drag",
        actionDescription: "Drag",
        resolveLazyHumanLabel: async () => "Nope",
      }),
    ).rejects.toMatchObject({ protocolError: { code: "INTERNAL_ERROR" } });
    expect(checkOrConsume).toHaveBeenCalledTimes(1);
  });

  it("M4-R14: buildPostActionDelta passes ctx as 5th cleanupHost argument to getFocusedRef", async () => {
    const { buildPostActionDelta } = await import("../action-dispatch.js");
    const getFocusedRef = vi.fn().mockResolvedValue("@e1");
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;
    const deps = {
      policy: { getDocumentGeneration: () => "2", checkUrlAllowed: () => ({ ok: true }) },
      tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://a.example", title: "Demo" }) },
      actionTarget: { getFocusedRef },
      attachmentCoordinator: { getAttachmentGeneration: () => "1" },
      dialogCoordinator: {
        hasActiveDialog: () => false,
        getActiveDialog: () => undefined,
        getDialogInfoForRequester: () => null,
      },
      scheduler: {
        getRuntimeStateSnapshot: () => ({
          execution: "executing",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "executing",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
      },
    } as never;
    const lease = {
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "client-1",
      tabId: 1,
      leaseGeneration: "1",
      attachmentGeneration: "1",
      documentGeneration: "2",
      resumeCredential: "a".repeat(64),
    };
    await buildPostActionDelta(
      deps,
      ctx,
      lease,
      { clientSessionId: "client-1" },
      { url: "https://a.example", title: "Demo" },
      "ok",
    );
    expect(getFocusedRef).toHaveBeenCalledWith(1, "2", ctx.scopedCdp, ctx.signal, ctx);
  });

  it("M4-R14: verifyPostGateRecipient emits clearer retry message for strict offscreen actionableOwnerBackendNodeId", async () => {
    const { verifyPostGateRecipient } = await import("../action-dispatch.js");
    const binding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };
    expect(() =>
      verifyPostGateRecipient(
        {
          tabId: 1,
          attachmentGeneration: "1",
          documentGeneration: "1",
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "https://a.example",
          backendNodeId: 104,
          pinnedBackendNodeId: 100,
          actionableOwnerBackendNodeId: 103,
          childDocRevision: 0,
          ancestorFrameDeps: [],
          sensitive: false,
          tagName: "span",
        },
        {
          approvedBinding: binding,
          preResolvedRecipient: undefined,
          deferredOffscreen: true,
          strictOffscreenBinding: true,
        },
        { force: false, outcome: "not_started", label: "click target" },
      ),
    ).toThrowError(
      expect.objectContaining({
        protocolError: expect.objectContaining({
          code: "STALE_ELEMENT_REF",
          message:
            "Target scrolled into view and resolved to a nested interactive control; retry to approve the visible control.",
          outcome: "not_started",
          retryable: true,
        }),
      }),
    );
  });

  it("M4-R14: assertScrollContainerMatchesApprovalBinding verifies container identity while ignoring child control and sensitivity", async () => {
    const { assertScrollContainerMatchesApprovalBinding } = await import("../action-dispatch.js");
    const binding = {
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      childDocRevision: 0,
      backendNodeId: 100,
      ancestorFrameDeps: [],
      sensitive: false,
      origin: "https://a.example",
    };
    const baseRecipient: ValidatedRecipient = {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://a.example",
      backendNodeId: 104,
      pinnedBackendNodeId: 100,
      associatedControlBackendNodeId: 102,
      actionableOwnerBackendNodeId: 103,
      childDocRevision: 0,
      ancestorFrameDeps: [],
      sensitive: true,
    };

    expect(() =>
      assertScrollContainerMatchesApprovalBinding(baseRecipient, binding, "not_started", "scroll target"),
    ).not.toThrow();

    for (const bad of [
      { ...baseRecipient, backendNodeId: 999, pinnedBackendNodeId: 998 },
      { ...baseRecipient, frameId: "other" },
      { ...baseRecipient, sessionId: "sess-x" },
      { ...baseRecipient, sessionIncarnation: 2 },
      { ...baseRecipient, childDocRevision: 1 },
      {
        ...baseRecipient,
        ancestorFrameDeps: [{ frameId: "root", sessionId: null, sessionIncarnation: 1, childDocRevision: 1 }],
      },
    ]) {
      expect(() =>
        assertScrollContainerMatchesApprovalBinding(bad, binding, "not_started", "scroll target"),
      ).toThrowError(
        expect.objectContaining({
          protocolError: expect.objectContaining({ code: "STALE_ELEMENT_REF", outcome: "not_started" }),
        }),
      );
    }
  });

  it("M4-R15: readRecipientApprovalLabel guards input/textarea/select inside callFunctionOn when describeNode fails", async () => {
    const { readRecipientApprovalLabel } = await import("../action-dispatch.js");
    const callFnCalls: Array<{ functionDeclaration?: string }> = [];
    let capturedFnDecl = "";
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: {
        sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
          if (method === "DOM.describeNode") {
            throw new Error("Transient describeNode failure");
          }
          if (method === "Page.createIsolatedWorld") {
            return { executionContextId: 7 };
          }
          if (method === "DOM.resolveNode") {
            return { object: { objectId: "obj-7" } };
          }
          if (method === "Runtime.callFunctionOn") {
            capturedFnDecl = String(params?.functionDeclaration ?? "");
            callFnCalls.push({ functionDeclaration: capturedFnDecl });
            return { result: { value: "" } };
          }
          return {};
        }),
        onEvent: vi.fn(() => () => {}),
      } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;

    const label = await readRecipientApprovalLabel(ctx, {
      tabId: 1,
      attachmentGeneration: "1",
      documentGeneration: "1",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://example.com",
      backendNodeId: 55,
      associatedControlBackendNodeId: 56,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    });
    expect(callFnCalls).toHaveLength(1);
    expect(label).toBeUndefined();
    // Execute the captured snippet outside the mocked CDP callback so assertions cannot be swallowed.
    const runSnippet = vm.runInNewContext(`(${capturedFnDecl})`) as () => string;
    expect(runSnippet.call({ tagName: "INPUT", innerText: "secret-val", textContent: "secret-val" })).toBe("");
    expect(runSnippet.call({ tagName: "TEXTAREA", innerText: "secret-note", textContent: "secret-note" })).toBe("");
    expect(runSnippet.call({ tagName: "SELECT", innerText: "Option A", textContent: "Option A" })).toBe("");
    expect(runSnippet.call({ tagName: "BUTTON", innerText: "Save", textContent: "Save" })).toBe("Save");
  });

  it("M4-R15: inspectScrollRefApprovalBinding binds <label for> container without redirecting to <input>", async () => {
    const { inspectScrollRefApprovalBinding } = await import("../action-dispatch.js");
    const describedIds: number[] = [];
    const ctx = {
      tabId: 1,
      physicalAttachId: "phys-1",
      getAttachmentGeneration: () => "1",
      scopedCdp: {
        sendCommand: vi.fn(async (_t: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>) => {
          if (method === "DOM.describeNode") {
            const id = Number(params?.backendNodeId);
            describedIds.push(id);
            return {
              node: {
                nodeName: "LABEL",
                attributes: ["for", "pw-input"],
                children: [{ nodeType: 3, nodeValue: "Link" }],
              },
            };
          }
          if (method === "Page.createIsolatedWorld") return { executionContextId: 9 };
          if (method === "DOM.resolveNode") return { object: { objectId: "obj-9" } };
          if (method === "Runtime.callFunctionOn") return { result: { value: "Link" } };
          return {};
        }),
        onEvent: vi.fn(() => () => {}),
      } as never,
      signal: new AbortController().signal,
      progress: createInitialProgress(),
      deadlineAtMs: Date.now() + 30_000,
      trackRawOperation: async (_l: string, fn: () => Promise<unknown>) => fn(),
      isTerminated: () => false,
      assertActive: () => {},
      registerCleanup: vi.fn(),
      unregisterCleanup: vi.fn(),
    } as unknown as OperationContext;

    const deps = {
      targetResolver: {
        pinRefIdentity: vi.fn(() => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 0,
          backendNodeId: 200,
          ancestorFrameDeps: [],
          origin: "https://example.com",
        })),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          allowed: true,
          provisional: false,
          identityDegraded: false,
          childDocRevision: 0,
        })),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
      },
    } as unknown as import("../action-dispatch.js").ActionDispatchDeps;

    const binding = await inspectScrollRefApprovalBinding(
      ctx,
      deps,
      { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      "1",
    );
    expect(binding.backendNodeId).toBe(200);
    expect(binding.sensitive).toBe(false);
    expect(binding.label).toBe("Link");
    expect(binding.associatedControlAbsent).toBeUndefined();
    expect(describedIds.every((id) => id === 200)).toBe(true);
  });

  it("bounds hanging tabs.get on post-action skip path and falls back to cachedMeta without lane tracking", async () => {
    vi.useFakeTimers();
    try {
      const { buildPostActionDelta } = await import("../action-dispatch.js");
      const { MinPolicy } = await import("../min-policy.js");
      const policy = new MinPolicy({
        storage: { get: async () => ({}), set: async () => {} },
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const lease = await policy.createLease({
        session: "sess-1",
        tabId: 1,
        clientSessionId: "client-1",
        ownerConnectionId: "conn-1",
        attachmentGeneration: "1",
        documentGeneration: "1",
      });
      const trackRawOperation = vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn());
      const getFocusedRef = vi.fn().mockResolvedValue("@e1");
      const tabsGet = vi.fn(() => new Promise<chrome.tabs.Tab>(() => {}));
      const controller = new AbortController();
      const now = Date.now();
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
        signal: controller.signal,
        progress: {
          ...createInitialProgress(),
          phase: "confirmed" as const,
          mutatingDispatched: true,
          decisiveDispatched: true,
          confirmed: true,
        },
        deadlineAtMs: now + 5_000,
        trackRawOperation,
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      const deps = {
        policy,
        tabsApi: { get: tabsGet },
        targetResolver: {
          captureSnapshot: vi.fn(),
          getTabNavRevision: vi.fn(() => 0),
        },
        actionTarget: { getFocusedRef },
        attachmentCoordinator: {
          getAttachmentGeneration: () => "1",
          getPhysicalAttachId: () => "phys-1",
        },
        dialogCoordinator: {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => {},
        },
        scheduler: {
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        },
        isPaused: () => true,
        now: () => Date.now(),
        snapshotSettleConfig: { maxSettleMs: 0 },
      } as never;

      let settled = false;
      const deltaPromise = buildPostActionDelta(
        deps,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        { url: "https://safe.example/start", title: "Safe Start" },
        "Clicked (left)",
        { includeSnapshot: true },
      ).then((d) => {
        settled = true;
        return d;
      });

      await vi.advanceTimersByTimeAsync(400);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      const delta = await deltaPromise;

      expect(settled).toBe(true);
      expect(delta.snapshotSkippedReason).toBe("authority_changed");
      expect(delta.url).toBe("https://safe.example/start");
      expect(delta.title).toBe("Safe Start");
      expect(trackRawOperation).not.toHaveBeenCalled();
      expect(getFocusedRef).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps skip-path tabs.get to remaining deadline reserve when less than 500ms and aborts promptly", async () => {
    vi.useFakeTimers();
    try {
      const { buildPostActionDelta } = await import("../action-dispatch.js");
      const { MinPolicy } = await import("../min-policy.js");
      const policy = new MinPolicy({
        storage: { get: async () => ({}), set: async () => {} },
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const lease = await policy.createLease({
        session: "sess-1",
        tabId: 1,
        clientSessionId: "client-1",
        ownerConnectionId: "conn-1",
        attachmentGeneration: "1",
        documentGeneration: "1",
      });
      const tabsGet = vi.fn(() => new Promise<chrome.tabs.Tab>(() => {}));
      const baseNow = Date.now();
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
        signal: new AbortController().signal,
        progress: {
          ...createInitialProgress(),
          phase: "confirmed" as const,
          mutatingDispatched: true,
          decisiveDispatched: true,
          confirmed: true,
        },
        deadlineAtMs: baseNow + 150,
        trackRawOperation: vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn()),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      const deps = {
        policy,
        tabsApi: { get: tabsGet },
        targetResolver: {
          captureSnapshot: vi.fn(),
          getTabNavRevision: vi.fn(() => 0),
        },
        actionTarget: { getFocusedRef: vi.fn().mockResolvedValue(null) },
        attachmentCoordinator: {
          getAttachmentGeneration: () => "1",
          getPhysicalAttachId: () => "phys-1",
        },
        dialogCoordinator: {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => {},
        },
        scheduler: {
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        },
        now: () => Date.now(),
        snapshotSettleConfig: { maxSettleMs: 0 },
      } as never;

      let settled = false;
      const deltaPromise = buildPostActionDelta(
        deps,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        { url: "https://safe.example/tight", title: "Tight" },
        "Clicked (left)",
        { includeSnapshot: true },
      ).then((d) => {
        settled = true;
        return d;
      });

      await vi.advanceTimersByTimeAsync(150);
      const delta = await deltaPromise;
      expect(settled).toBe(true);
      expect(delta.snapshotSkippedReason).toBe("deadline_insufficient");
      expect(delta.url).toBe("https://safe.example/tight");
      expect(delta.title).toBe("Tight");
    } finally {
      vi.useRealTimers();
    }
  });

  it("suppresses getFocusedRef when skip-path metadata verification times out even with published refs and remaining deadline", async () => {
    vi.useFakeTimers();
    try {
      const { buildPostActionDelta } = await import("../action-dispatch.js");
      const { MinPolicy } = await import("../min-policy.js");
      const policy = new MinPolicy({
        storage: { get: async () => ({}), set: async () => {} },
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const lease = await policy.createLease({
        session: "sess-1",
        tabId: 1,
        clientSessionId: "client-1",
        ownerConnectionId: "conn-1",
        attachmentGeneration: "1",
        documentGeneration: "1",
      });
      const getFocusedRef = vi.fn().mockResolvedValue("@e1");
      const baseNow = Date.now();
      let getCalls = 0;
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
        signal: new AbortController().signal,
        progress: {
          ...createInitialProgress(),
          phase: "confirmed" as const,
          mutatingDispatched: true,
          decisiveDispatched: true,
          confirmed: true,
        },
        deadlineAtMs: baseNow + 10_000,
        trackRawOperation: vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn()),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      const deps = {
        policy,
        // Succeed for the capture authority-fence read(s), then hang on the skip-path metadata read.
        tabsApi: {
          get: vi.fn(() => {
            getCalls += 1;
            if (getCalls <= 2) {
              return Promise.resolve({
                id: 1,
                url: "https://safe.example/page",
                title: "Page",
              } as chrome.tabs.Tab);
            }
            return new Promise<chrome.tabs.Tab>(() => {});
          }),
        },
        targetResolver: {
          captureSnapshot: vi.fn(async () => ({
            snapshot: {
              tabId: 1,
              attachmentGeneration: "1",
              documentGeneration: "1",
              url: "https://safe.example/page",
              urlTruncated: false,
              title: "Page",
              titleTruncated: false,
              nodeCount: 1,
              truncated: false,
              content: {
                origin: "https://safe.example",
                boundary: "agy-untrusted-0123456789abcdef",
                content: "x".repeat(12_000),
              },
              refs: [{ ref: "@e1", role: "button", name: "Ok" }],
            },
            visibleRefs: ["@e1"],
            publish: () => true,
          })),
          getTabNavRevision: vi.fn(() => 0),
        },
        actionTarget: { getFocusedRef },
        attachmentCoordinator: {
          getAttachmentGeneration: () => "1",
          getPhysicalAttachId: () => "phys-1",
        },
        dialogCoordinator: {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => {},
        },
        scheduler: {
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        },
        now: () => Date.now(),
        snapshotSettleConfig: { maxSettleMs: 0 },
      } as never;

      let settled = false;
      const deltaPromise = buildPostActionDelta(
        deps,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        { url: "https://safe.example/start", title: "Safe Start" },
        "Clicked (left)",
        { includeSnapshot: true },
      ).then((d) => {
        settled = true;
        return d;
      });

      await vi.advanceTimersByTimeAsync(400);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      const delta = await deltaPromise;

      expect(settled).toBe(true);
      expect(delta.snapshotSkippedReason).toBe("output_budget_exceeded");
      expect(delta.url).toBe("https://safe.example/start");
      expect(delta.title).toBe("Safe Start");
      expect(getFocusedRef).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retains approved cachedMeta and suppresses getFocusedRef on blocked committed or pending URL when includeSnapshot is omitted or false", async () => {
    const { buildPostActionDelta } = await import("../action-dispatch.js");
    const { MinPolicy } = await import("../min-policy.js");
    const policy = new MinPolicy({
      storage: { get: async () => ({}), set: async () => {} },
      ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
    });
    const lease = await policy.createLease({
      session: "sess-1",
      tabId: 1,
      clientSessionId: "client-1",
      ownerConnectionId: "conn-1",
      attachmentGeneration: "1",
      documentGeneration: "1",
    });

    const cases: Array<{
      label: string;
      options: Record<string, unknown> | undefined;
      tab: chrome.tabs.Tab;
    }> = [
      {
        label: "committed blocked url, includeSnapshot omitted",
        options: undefined,
        tab: { id: 1, url: "chrome://settings/passwords", title: "Passwords" } as chrome.tabs.Tab,
      },
      {
        label: "committed blocked url, includeSnapshot false",
        options: { includeSnapshot: false },
        tab: { id: 1, url: "chrome://settings/passwords", title: "Passwords" } as chrome.tabs.Tab,
      },
      {
        label: "blocked pendingUrl, includeSnapshot omitted",
        options: {},
        tab: {
          id: 1,
          url: "https://safe.example/start",
          pendingUrl: "chrome://settings/passwords",
          title: "Redirecting",
        } as chrome.tabs.Tab,
      },
      {
        label: "blocked pendingUrl, includeSnapshot false",
        options: { includeSnapshot: false },
        tab: {
          id: 1,
          url: "https://safe.example/start",
          pendingUrl: "chrome://settings/passwords",
          title: "Redirecting",
        } as chrome.tabs.Tab,
      },
    ];

    for (const tc of cases) {
      const trackRawOperation = vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn());
      const getFocusedRef = vi.fn().mockResolvedValue("@e1");
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
        signal: new AbortController().signal,
        progress: {
          ...createInitialProgress(),
          phase: "confirmed" as const,
          mutatingDispatched: true,
          decisiveDispatched: true,
          confirmed: true,
        },
        deadlineAtMs: Date.now() + 5_000,
        trackRawOperation,
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      const deps = {
        policy,
        tabsApi: { get: vi.fn().mockResolvedValue(tc.tab) },
        targetResolver: {
          captureSnapshot: vi.fn(),
          getTabNavRevision: vi.fn(() => 0),
        },
        actionTarget: { getFocusedRef },
        attachmentCoordinator: {
          getAttachmentGeneration: () => "1",
          getPhysicalAttachId: () => "phys-1",
        },
        dialogCoordinator: {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => {},
        },
        scheduler: {
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        },
        now: () => Date.now(),
      } as never;

      const delta = await buildPostActionDelta(
        deps,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        { url: "https://safe.example/approved", title: "Approved" },
        "Clicked (left)",
        tc.options,
      );

      expect(delta.url, tc.label).toBe("https://safe.example/approved");
      expect(delta.title, tc.label).toBe("Approved");
      expect(trackRawOperation, tc.label).not.toHaveBeenCalled();
      expect(getFocusedRef, tc.label).not.toHaveBeenCalled();
    }
  });

  it("bounds hanging tabs.get at 500 ms with cachedMeta and suppresses trackRawOperation and getFocusedRef when includeSnapshot is omitted or false", async () => {
    vi.useFakeTimers();
    try {
      const { buildPostActionDelta } = await import("../action-dispatch.js");
      const { MinPolicy } = await import("../min-policy.js");
      const policy = new MinPolicy({
        storage: { get: async () => ({}), set: async () => {} },
        ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
      });
      const lease = await policy.createLease({
        session: "sess-1",
        tabId: 1,
        clientSessionId: "client-1",
        ownerConnectionId: "conn-1",
        attachmentGeneration: "1",
        documentGeneration: "1",
      });

      for (const options of [undefined, { includeSnapshot: false }] as const) {
        const trackRawOperation = vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn());
        const getFocusedRef = vi.fn().mockResolvedValue("@e1");
        const tabsGet = vi.fn(() => new Promise<chrome.tabs.Tab>(() => {}));
        const ctx = {
          tabId: 1,
          physicalAttachId: "phys-1",
          getAttachmentGeneration: () => "1",
          scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
          signal: new AbortController().signal,
          progress: {
            ...createInitialProgress(),
            phase: "confirmed" as const,
            mutatingDispatched: true,
            decisiveDispatched: true,
            confirmed: true,
          },
          deadlineAtMs: Date.now() + 5_000,
          trackRawOperation,
          isTerminated: () => false,
          assertActive: () => {},
          registerCleanup: vi.fn(),
          unregisterCleanup: vi.fn(),
        } as unknown as OperationContext;
        const deps = {
          policy,
          tabsApi: { get: tabsGet },
          targetResolver: {
            captureSnapshot: vi.fn(),
            getTabNavRevision: vi.fn(() => 0),
          },
          actionTarget: { getFocusedRef },
          attachmentCoordinator: {
            getAttachmentGeneration: () => "1",
            getPhysicalAttachId: () => "phys-1",
          },
          dialogCoordinator: {
            hasActiveDialog: () => false,
            getActiveDialog: () => undefined,
            getDialogInfoForRequester: () => null,
            subscribeDialogOpening: () => () => {},
          },
          scheduler: {
            getRuntimeStateSnapshot: () => ({
              state: {
                attachment: "attached",
                execution: "idle",
                humanAuthority: "active",
                activeDialogGeneration: null,
              },
            }),
          },
          now: () => Date.now(),
        } as never;

        let settled = false;
        const deltaPromise = buildPostActionDelta(
          deps,
          ctx,
          lease,
          { clientSessionId: "client-1" },
          { url: "https://safe.example/cached", title: "Cached" },
          "Clicked (left)",
          options,
        ).then((d) => {
          settled = true;
          return d;
        });

        await vi.advanceTimersByTimeAsync(400);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(100);
        const delta = await deltaPromise;

        expect(settled).toBe(true);
        expect(delta.url).toBe("https://safe.example/cached");
        expect(delta.title).toBe("Cached");
        expect(trackRawOperation).not.toHaveBeenCalled();
        expect(getFocusedRef).not.toHaveBeenCalled();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores cachedMeta and suppresses getFocusedRef when post-action meta read finishes after deadline, before abort, fails, or lacks tabsApi", async () => {
    const { buildPostActionDelta } = await import("../action-dispatch.js");
    const { MinPolicy } = await import("../min-policy.js");
    const policy = new MinPolicy({
      storage: { get: async () => ({}), set: async () => {} },
      ownExtensionId: "abcdefghijklmnopabcdefghijklmnop",
    });
    const lease = await policy.createLease({
      session: "sess-1",
      tabId: 1,
      clientSessionId: "client-1",
      ownerConnectionId: "conn-1",
      attachmentGeneration: "1",
      documentGeneration: "1",
    });

    const makeBase = (signal: AbortSignal, deadlineAtMs: number, nowFn: () => number) => {
      const getFocusedRef = vi.fn().mockResolvedValue("@e1");
      const ctx = {
        tabId: 1,
        physicalAttachId: "phys-1",
        getAttachmentGeneration: () => "1",
        scopedCdp: { sendCommand: vi.fn(), onEvent: vi.fn(() => () => {}) } as never,
        signal,
        progress: {
          ...createInitialProgress(),
          phase: "confirmed" as const,
          mutatingDispatched: true,
          decisiveDispatched: true,
          confirmed: true,
        },
        deadlineAtMs,
        trackRawOperation: vi.fn(async (_l: string, fn: () => Promise<unknown>) => fn()),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      } as unknown as OperationContext;
      const baseDeps = {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn().mockRejectedValue(new Error("boom")),
          getTabNavRevision: vi.fn(() => 0),
        },
        actionTarget: { getFocusedRef },
        attachmentCoordinator: {
          getAttachmentGeneration: () => "1",
          getPhysicalAttachId: () => "phys-1",
        },
        dialogCoordinator: {
          hasActiveDialog: () => false,
          getActiveDialog: () => undefined,
          getDialogInfoForRequester: () => null,
          subscribeDialogOpening: () => () => {},
        },
        scheduler: {
          getRuntimeStateSnapshot: () => ({
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        },
        now: nowFn,
      };
      return { ctx, baseDeps, getFocusedRef };
    };

    const cached = { url: "https://safe.example/cached", title: "Cached" };

    // (a) Read completing after deadline restores cachedMeta and suppresses getFocusedRef.
    {
      let nowMs = 1_000;
      const controller = new AbortController();
      const { ctx, baseDeps, getFocusedRef } = makeBase(controller.signal, 1_500, () => nowMs);
      const delta = await buildPostActionDelta(
        {
          ...baseDeps,
          tabsApi: {
            get: vi.fn(async () => {
              nowMs = 1_500;
              return { id: 1, url: "https://live.example/after-deadline", title: "Late" } as chrome.tabs.Tab;
            }),
          },
        } as never,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        cached,
        "Clicked (left)",
        { includeSnapshot: false },
      );
      expect(delta.url).toBe(cached.url);
      expect(delta.title).toBe(cached.title);
      expect(getFocusedRef).not.toHaveBeenCalled();
    }

    // (b) Read resolving immediately before abort restores cachedMeta and suppresses getFocusedRef.
    {
      const controller = new AbortController();
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      vi.spyOn(controller.signal, "removeEventListener").mockImplementation(
        (...args: Parameters<AbortSignal["removeEventListener"]>) => {
          origRemove(...args);
          controller.abort();
        },
      );
      const { ctx, baseDeps, getFocusedRef } = makeBase(controller.signal, 10_000, () => 1_000);
      const delta = await buildPostActionDelta(
        {
          ...baseDeps,
          tabsApi: {
            get: vi.fn(async () => ({
              id: 1,
              url: "https://live.example/pre-abort",
              title: "PreAbort",
            }) as chrome.tabs.Tab),
          },
        } as never,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        cached,
        "Clicked (left)",
        { includeSnapshot: false },
      );
      expect(delta.url).toBe(cached.url);
      expect(delta.title).toBe(cached.title);
      expect(getFocusedRef).not.toHaveBeenCalled();
    }

    // (c) Missing tabsApi on includeSnapshot: true skip path fails closed and suppresses getFocusedRef.
    {
      const controller = new AbortController();
      const { ctx, baseDeps, getFocusedRef } = makeBase(controller.signal, 10_000, () => 1_000);
      const delta = await buildPostActionDelta(
        { ...baseDeps, tabsApi: undefined } as never,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        cached,
        "Clicked (left)",
        { includeSnapshot: true, skipSnapshotSettle: true },
      );
      expect(delta.snapshot).toBeUndefined();
      expect(delta.snapshotSkippedReason).toBe("capture_failed");
      expect(delta.url).toBe(cached.url);
      expect(delta.title).toBe(cached.title);
      expect(getFocusedRef).not.toHaveBeenCalled();
    }

    // (d) Rejected tabs.get on includeSnapshot: false restores cachedMeta and suppresses getFocusedRef.
    {
      const controller = new AbortController();
      const { ctx, baseDeps, getFocusedRef } = makeBase(controller.signal, 10_000, () => 1_000);
      const delta = await buildPostActionDelta(
        {
          ...baseDeps,
          tabsApi: { get: vi.fn().mockRejectedValue(new Error("tab vanished")) },
        } as never,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        cached,
        "Clicked (left)",
        { includeSnapshot: false },
      );
      expect(delta.url).toBe(cached.url);
      expect(delta.title).toBe(cached.title);
      expect(getFocusedRef).not.toHaveBeenCalled();
    }

    // (e) Delayed timer: read resolves past the 500 ms cap (1501 ms vs 1000 ms start) before timer fires.
    {
      let clockMs = 1_000;
      const controller = new AbortController();
      const { ctx, baseDeps, getFocusedRef } = makeBase(controller.signal, 10_000, () => clockMs);
      const delta = await buildPostActionDelta(
        {
          ...baseDeps,
          tabsApi: {
            get: vi.fn(async () => {
              clockMs = 1_501;
              return { id: 42, url: "https://example.com/late", title: "Late" };
            }),
          },
        } as never,
        ctx,
        lease,
        { clientSessionId: "client-1" },
        cached,
        "Clicked (left)",
        { includeSnapshot: false },
      );
      expect(delta.url).toBe(cached.url);
      expect(delta.title).toBe(cached.title);
      expect(getFocusedRef).not.toHaveBeenCalled();
    }
  });
});
