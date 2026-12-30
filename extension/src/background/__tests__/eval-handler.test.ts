import { describe, expect, it, vi } from "vitest";
import type { NetworkEntry, UntrustedPageContent } from "../../shared/generated/protocol.js";
import { createCdpSessionTracker } from "../cdp-session-tracker.js";
import { createEvalHandler } from "../eval-handler.js";
import type { OperationContext, RequestEnvelope } from "../m3-ports.js";
import type { M4GatePort, RedactorPort } from "../m4-ports.js";
import type { LeaseRecord } from "../min-policy.js";
import { createTabScheduler } from "../tab-scheduler.js";

const ENV: RequestEnvelope = {
  v: 1,
  kind: "request",
  id: "eval-1",
  clientSessionId: "client-1",
  deadlineMs: Date.now() + 30_000,
  command: {
    tool: "browser_eval",
    params: { tabId: 4, expression: "1 + 1" },
  },
};

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 4,
  leaseGeneration: "1",
  attachmentGeneration: "7",
  documentGeneration: "3",
  resumeCredential: "f".repeat(64),
};

function makeRedactor(): RedactorPort {
  const mask = (s: string) => s.replace(/SECRET/g, "[REDACTED]");
  return {
    redactText: vi.fn(mask),
    redactUrl: vi.fn((u) => u),
    redactHeaders: vi.fn((h) => ({ ...h })),
    redactErrorText: vi.fn(mask),
    redactUntrusted: vi.fn((c: UntrustedPageContent) => ({ ...c, content: mask(c.content) })),
    redactNetworkEntry: vi.fn((e: NetworkEntry) => e),
  };
}

function makeEvalHarness(opts?: {
  frameAllowed?: boolean;
  frameExists?: boolean;
  evaluateImpl?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  docGen?: () => string;
}) {
  const sendCommand = vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
    if (opts?.evaluateImpl && method === "Runtime.evaluate") {
      return opts.evaluateImpl(method, params);
    }
    if (method === "Runtime.evaluate") {
      return { result: { type: "string", value: "ok SECRET" } };
    }
    return {};
  });

  const sessionTracker = createCdpSessionTracker({
    cdp: {
      sendCommand: sendCommand as never,
      getAttachmentGeneration: () => "7",
      getPhysicalAttachId: () => "phys-4",
    },
    getSessionIncarnation: () => 1,
    getDocRevision: () => 0,
  });
  sessionTracker.onTabPrepared(4, "phys-4");
  sessionTracker.onCdpEvent({
    source: { tabId: 4 },
    method: "Runtime.executionContextCreated",
    params: {
      context: {
        id: 11,
        uniqueId: "u-root",
        origin: "https://example.com",
        auxData: { isDefault: true, frameId: "root" },
      },
    },
  });
  sessionTracker.onCdpEvent({
    source: { tabId: 4 },
    method: "Runtime.executionContextCreated",
    params: {
      context: {
        id: 22,
        uniqueId: "u-child",
        origin: "https://example.com",
        auxData: { isDefault: true, frameId: "child-1" },
      },
    },
  });

  const frames = new Map([
    [
      "root",
      {
        frameId: "root",
        parentFrameId: null,
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/",
        origin: "https://example.com",
        allowed: true,
      },
    ],
    [
      "child-1",
      {
        frameId: "child-1",
        parentFrameId: "root",
        sessionId: null,
        sessionIncarnation: 1,
        url: "https://example.com/sub",
        origin: "https://example.com",
        allowed: opts?.frameAllowed ?? true,
        blockedCode: (opts?.frameAllowed ?? true) ? undefined : ("PROTECTED_ORIGIN" as const),
      },
    ],
  ]);

  const targetResolver = {
    getRootFrameId: vi.fn(() => "root"),
    getFrameEntry: vi.fn((_t: number, f: string) =>
      opts?.frameExists === false ? undefined : frames.get(f),
    ),
    isFrameAndAncestorsAllowedById: vi.fn((_t: number, f: string) =>
      f === "child-1" ? (opts?.frameAllowed ?? true) : true,
    ),
    getSessionIncarnation: vi.fn(() => 1),
    getChildDocRevision: vi.fn(() => 0),
  };

  const attachmentCoordinator = {
    ensureFullyPrepared: vi.fn(async () => ({
      physicalAttachId: "phys-4",
      attachmentGeneration: "7",
    })),
    getPhysicalAttachId: vi.fn(() => "phys-4"),
    getAttachmentGeneration: vi.fn(() => "7"),
  };

  const policy = {
    checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
    isLeaseCurrent: vi.fn(() => true),
    getDocumentGeneration: vi.fn(() => opts?.docGen?.() ?? "3"),
  };

  const scheduler = {
    runNormalLane: vi.fn(
      async (
        tabId: number,
        _lease: LeaseRecord,
        deadlineAtMs: number,
        signal: AbortSignal,
        op: (ctx: OperationContext) => Promise<unknown>,
      ) => {
        const ctx: OperationContext = {
          tabId,
          physicalAttachId: "phys-4",
          getAttachmentGeneration: () => "7",
          getLiveDocumentGeneration: () => opts?.docGen?.() ?? "3",
          assertDocumentGeneration: () => {},
          scopedCdp: { sendCommand } as never,
          signal,
          deadlineAtMs,
          progress: {
            phase: "preparing",
            mutatingDispatched: false,
            decisiveDispatched: false,
            confirmed: false,
            witnessKind: "decisive_dispatched_or_settled",
            stepsCompleted: 0,
          },
          trackRawOperation: async (_l, f) => f(),
          isTerminated: () => false,
          assertActive: () => {},
          registerCleanup: () => {},
          unregisterCleanup: () => {},
        };
        return op(ctx);
      },
    ),
  };

  const handler = createEvalHandler({
    policy: policy as never,
    redactor: makeRedactor(),
    sessionTracker,
    targetResolver: targetResolver as never,
    attachmentCoordinator: attachmentCoordinator as never,
    scheduler: scheduler as never,
  });

  return { handler, sendCommand, sessionTracker, frames };
}

describe("EvalHandler", () => {
  it("matches exact frameId main-world context and fails closed with FRAME_NOT_FOUND instead of falling back to top frame", async () => {
    const h = makeEvalHarness();

    const childOut = await h.handler.evaluate(
      ENV,
      { tabId: 4, frameId: "child-1", expression: "location.href" },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(childOut.result?.content).toBe("ok [REDACTED]");
    expect(h.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.evaluate",
      expect.objectContaining({ uniqueContextId: "u-child", timeout: expect.any(Number) }),
      "7",
    );
    expect(
      h.sendCommand.mock.calls.some((c) => c[1] === "Runtime.terminateExecution"),
    ).toBe(false);

    // Unknown frameId fails closed with FRAME_NOT_FOUND
    await expect(
      h.handler.evaluate(
        ENV,
        { tabId: 4, frameId: "no-such-frame", expression: "1" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "FRAME_NOT_FOUND", outcome: "not_started" },
    });
  });

  it("blocks disallowed frame/ancestors with PROTECTED_ORIGIN and propagates APPROVAL_PENDING from gate", async () => {
    const hBlocked = makeEvalHarness({ frameAllowed: false });
    await expect(
      hBlocked.handler.evaluate(
        ENV,
        { tabId: 4, frameId: "child-1", expression: "1" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "PROTECTED_ORIGIN", outcome: "not_started" },
    });

    const hGate = makeEvalHarness();
    const pendingGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "APPROVAL_PENDING" as const,
          message: "Needs approval",
          outcome: "not_started" as const,
          retryable: false,
          details: { approvalId: "apr-e", operationId: "op-e", expiresAtMs: Date.now() + 60_000 },
        },
      })),
    };
    await expect(
      hGate.handler.evaluate(
        ENV,
        { tabId: 4, expression: "document.title" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
        pendingGate,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "APPROVAL_PENDING", outcome: "not_started" },
    });
    expect(hGate.sendCommand).not.toHaveBeenCalled();
  });

  it("releases objectId when returnByValue is false and wraps exceptions via RedactorPort", async () => {
    const h = makeEvalHarness({
      evaluateImpl: async () => ({
        result: { type: "object", description: "SECRET obj", objectId: "obj-123" },
      }),
    });

    const out = await h.handler.evaluate(
      ENV,
      { tabId: 4, expression: "window", returnByValue: false },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(out.result?.content).toBe("[REDACTED] obj");
    expect(h.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-123" },
      "7",
    );

    const hEx = makeEvalHarness({
      evaluateImpl: async () => ({
        exceptionDetails: {
          text: "Uncaught",
          exception: { description: "Error: SECRET boom", objectId: "obj-ex" },
        },
      }),
    });
    const exOut = await hEx.handler.evaluate(
      ENV,
      { tabId: 4, expression: "throw new Error('SECRET boom')" },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(exOut.result).toBeNull();
    expect(exOut.exceptionMessage?.content).toBe("Uncaught: Error: [REDACTED] boom");
    expect(hEx.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-ex" },
      "7",
    );
  });

  it("returns outcome=unknown on pending-promise timeout and performs late Runtime.releaseObject cleanup", async () => {
    let resolveLate!: (v: unknown) => void;
    const h = makeEvalHarness({
      evaluateImpl: () =>
        new Promise((resolve) => {
          resolveLate = resolve;
        }),
    });

    await expect(
      h.handler.evaluate(
        ENV,
        { tabId: 4, expression: "new Promise(() => {})", awaitPromise: true, returnByValue: false },
        LEASE,
        Date.now() + 1530, // ~30ms after 1500ms reserve
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: {
        code: "TIMEOUT",
        outcome: "unknown",
        retryable: false,
      },
    });

    // Late resolution must release the remote objectId
    resolveLate({ result: { type: "object", objectId: "obj-late-99" } });
    await new Promise((r) => setTimeout(r, 15));
    expect(h.sendCommand).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-late-99" },
      "7",
    );
  });

  it("maps CDP 'Execution was terminated' to TIMEOUT with outcome=unknown without calling terminateExecution", async () => {
    const h = makeEvalHarness({
      evaluateImpl: async () => {
        throw new Error("Execution was terminated");
      },
    });

    await expect(
      h.handler.evaluate(
        ENV,
        { tabId: 4, expression: "while(true){}" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: {
        code: "TIMEOUT",
        outcome: "unknown",
        retryable: false,
      },
    });
    expect(
      h.sendCommand.mock.calls.some((c) => c[1] === "Runtime.terminateExecution"),
    ).toBe(false);
  });

  it("M4-R2: refreshes empty frame tree, rejects childDocRevision drift, prefers uniqueContextId, uses rawCdp after termination, falls back from opaque origin, and includes expression length", async () => {
    // (a) Empty frame tree triggers refreshFrameTreeForAction; uniqueContextId preferred over contextId.
    let treePopulated = false;
    const send1 = vi.fn(async (_t: unknown, method: string) => {
      if (method === "Runtime.evaluate") return { result: { type: "number", value: 42 } };
      return {};
    });
    const tracker1 = createCdpSessionTracker({
      cdp: {
        sendCommand: send1 as never,
        getAttachmentGeneration: () => "7",
        getPhysicalAttachId: () => "phys-4",
      },
      getSessionIncarnation: () => 1,
      getDocRevision: () => 2,
    });
    tracker1.onTabPrepared(4, "phys-4");
    tracker1.onCdpEvent({
      source: { tabId: 4 },
      method: "Runtime.executionContextCreated",
      params: {
        context: {
          id: 55,
          uniqueId: "uniq-child-55",
          origin: "https://example.com",
          auxData: { isDefault: true, frameId: "child-1" },
        },
      },
    });
    const childFrame = {
      frameId: "child-1",
      parentFrameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      url: "https://example.com/sub",
      origin: "opaque",
      allowed: true,
    };
    let childRev = 2;
    const resolver1 = {
      hasFrameTree: vi.fn(() => treePopulated),
      refreshFrameTreeForAction: vi.fn(async () => {
        treePopulated = true;
        return { frameId: "root" };
      }),
      getRootFrameId: vi.fn(() => (treePopulated ? "root" : null)),
      getFrameEntry: vi.fn((_t: number, f: string) =>
        treePopulated && f === "child-1" ? childFrame : undefined,
      ),
      isFrameAndAncestorsAllowedById: vi.fn(() => true),
      getSessionIncarnation: vi.fn(() => 1),
      getChildDocRevision: vi.fn(() => childRev),
      captureAncestorFrameDeps: vi.fn(() => []),
    };
    let seenGateInput: {
      origin: string;
      targetFrameDocumentGeneration: string | null;
      humanDetails: { expressionPreview?: string };
    } | null = null;
    const gate1: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async (input) => {
        seenGateInput = input;
        return { ok: true as const };
      }),
    };
    const makeScheduler = (isTerminated: () => boolean) => ({
      runNormalLane: vi.fn(
        async (
          tabId: number,
          _lease: LeaseRecord,
          deadlineAtMs: number,
          signal: AbortSignal,
          op: (ctx: OperationContext) => Promise<unknown>,
        ) => {
          const ctx: OperationContext = {
            tabId,
            physicalAttachId: "phys-4",
            getAttachmentGeneration: () => "7",
            getLiveDocumentGeneration: () => "3",
            assertDocumentGeneration: () => {},
            scopedCdp: { sendCommand: send1 } as never,
            signal,
            deadlineAtMs,
            progress: {
              phase: "preparing",
              mutatingDispatched: false,
              decisiveDispatched: false,
              confirmed: false,
              witnessKind: "decisive_dispatched_or_settled",
              stepsCompleted: 0,
            },
            trackRawOperation: async (_l, f) => f(),
            isTerminated,
            assertActive: () => {},
            registerCleanup: () => {},
            unregisterCleanup: () => {},
          };
          return op(ctx);
        },
      ),
    });

    const longExpr = `"${"a".repeat(4200)}"`;
    const handler1 = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      tabsApi: {
        get: vi.fn(async () => ({ url: "https://example.com/host", title: "Host" })),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: tracker1,
      targetResolver: resolver1 as never,
      attachmentCoordinator: {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
        getPhysicalAttachId: vi.fn(() => "phys-4"),
        getAttachmentGeneration: vi.fn(() => "7"),
      } as never,
      scheduler: makeScheduler(() => false) as never,
    });

    const out = await handler1.evaluate(
      ENV,
      { tabId: 4, frameId: "child-1", expression: longExpr },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      gate1,
    );
    expect(out.result?.content).toBe("42");
    expect(resolver1.refreshFrameTreeForAction).toHaveBeenCalledTimes(1);
    expect(seenGateInput!.origin).toBe("https://example.com/host");
    expect(seenGateInput!.targetFrameDocumentGeneration).toBe("2");
    expect(seenGateInput!.humanDetails.expressionPreview).toContain(
      `[truncated, total ${longExpr.length} chars]`,
    );
    const evalCall = send1.mock.calls.find((c) => c[1] === "Runtime.evaluate") as unknown[] | undefined;
    expect(evalCall?.[2]).toMatchObject({ uniqueContextId: "uniq-child-55" });
    expect((evalCall?.[2] as Record<string, unknown> | undefined)?.contextId).toBeUndefined();

    // (b) childDocRevision drift during gate rejects with STALE_ELEMENT_REF before Runtime.evaluate.
    send1.mockClear();
    const driftGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => {
        childRev = 3;
        return { ok: true as const };
      }),
    };
    await expect(
      handler1.evaluate(
        ENV,
        { tabId: 4, frameId: "child-1", expression: "1" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
        driftGate,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });
    expect(send1.mock.calls.some((c) => c[1] === "Runtime.evaluate")).toBe(false);

    // (c) Late Runtime.releaseObject runs on rawCdp after scoped CDP terminates.
    let resolveLate!: (v: unknown) => void;
    let terminated = false;
    const scopedSend = vi.fn(async (_t: unknown, method: string) => {
      if (method === "Runtime.evaluate") {
        return new Promise((r) => {
          resolveLate = r;
        });
      }
      if (method === "Runtime.releaseObject") {
        throw new Error("scoped CDP terminated");
      }
      return {};
    });
    const rawSend = vi.fn(async (_t: unknown, method: string) => {
      if (method === "Runtime.evaluate") {
        return new Promise((r) => {
          resolveLate = r;
        });
      }
      return {};
    });
    const hLate = makeEvalHarness();
    const handlerLate = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: hLate.sessionTracker,
      targetResolver: {
        getRootFrameId: vi.fn(() => "root"),
        getFrameEntry: vi.fn((_t: number, f: string) => hLate.frames.get(f)),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => []),
      } as never,
      attachmentCoordinator: {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
        getPhysicalAttachId: vi.fn(() => "phys-4"),
        getAttachmentGeneration: vi.fn(() => "7"),
      } as never,
      scheduler: {
        runNormalLane: vi.fn(
          async (
            tabId: number,
            _lease: LeaseRecord,
            deadlineAtMs: number,
            signal: AbortSignal,
            op: (ctx: OperationContext) => Promise<unknown>,
          ) => {
            const ctx: OperationContext = {
              tabId,
              physicalAttachId: "phys-4",
              getAttachmentGeneration: () => "7",
              getLiveDocumentGeneration: () => "3",
              assertDocumentGeneration: () => {},
              scopedCdp: { sendCommand: scopedSend } as never,
              signal,
              deadlineAtMs,
              progress: {
                phase: "preparing",
                mutatingDispatched: false,
                decisiveDispatched: false,
                confirmed: false,
                witnessKind: "decisive_dispatched_or_settled",
                stepsCompleted: 0,
              },
              trackRawOperation: async (_l, f) => f(),
              isTerminated: () => terminated,
              assertActive: () => {},
              registerCleanup: () => {},
              unregisterCleanup: () => {},
            };
            return op(ctx);
          },
        ),
      } as never,
      rawCdp: {
        sendCommand: rawSend as never,
        getAttachmentGeneration: () => "7",
      },
    });

    await expect(
      handlerLate.evaluate(
        ENV,
        { tabId: 4, expression: "new Promise(() => {})", awaitPromise: true, returnByValue: false },
        LEASE,
        Date.now() + 1530,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "TIMEOUT", outcome: "unknown" },
    });
    terminated = true;
    resolveLate({ result: { type: "object", objectId: "obj-raw-late" } });
    await new Promise((r) => setTimeout(r, 15));
    expect(rawSend).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-raw-late" },
      "7",
    );
  });

  it("M4-R3: populates expressionLength, rejects ancestorFrameDeps drift, and fires late releaseObject through real TabScheduler", async () => {
    // 1. expressionLength populated on humanDetails
    const hLen = makeEvalHarness();
    const longExpr = `'${"a".repeat(4200)}'`;
    let capturedLength: number | undefined;
    const handlerLen = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: hLen.sessionTracker,
      targetResolver: {
        getRootFrameId: vi.fn(() => "root"),
        getFrameEntry: vi.fn((_t: number, f: string) => hLen.frames.get(f)),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => []),
      } as never,
      attachmentCoordinator: {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
        getPhysicalAttachId: vi.fn(() => "phys-4"),
        getAttachmentGeneration: vi.fn(() => "7"),
      } as never,
      scheduler: {
        runNormalLane: vi.fn(
          async (
            tabId: number,
            _lease: LeaseRecord,
            deadlineAtMs: number,
            signal: AbortSignal,
            op: (ctx: OperationContext) => Promise<unknown>,
          ) =>
            op({
              tabId,
              physicalAttachId: "phys-4",
              getAttachmentGeneration: () => "7",
              getLiveDocumentGeneration: () => "3",
              assertDocumentGeneration: () => {},
              scopedCdp: { sendCommand: vi.fn(async () => ({ result: { type: "string", value: "ok" } })) } as never,
              signal,
              deadlineAtMs,
              progress: {
                phase: "preparing",
                mutatingDispatched: false,
                decisiveDispatched: false,
                confirmed: false,
                witnessKind: "decisive_dispatched_or_settled",
                stepsCompleted: 0,
              },
              trackRawOperation: async (_l, f) => f(),
              isTerminated: () => false,
              assertActive: () => {},
              registerCleanup: () => {},
              unregisterCleanup: () => {},
            }),
        ),
      } as never,
    });
    const gateLen: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true as const }),
      checkOrConsume: vi.fn(async (input: { humanDetails: { expressionLength?: number } }) => {
        capturedLength = input.humanDetails.expressionLength;
        return { ok: true as const };
      }),
    };
    await handlerLen.evaluate(
      ENV,
      { tabId: 4, expression: longExpr },
      LEASE,
      Date.now() + 5000,
      new AbortController().signal,
      gateLen,
    );
    expect(capturedLength).toBe(longExpr.length);

    // 2. ancestorFrameDeps drift rejected in assertEvalFrameStable
    const hDrift = makeEvalHarness();
    let ancCalls = 0;
    const handlerDrift = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: hDrift.sessionTracker,
      targetResolver: {
        getRootFrameId: vi.fn(() => "root"),
        getFrameEntry: vi.fn((_t: number, f: string) => hDrift.frames.get(f)),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => {
          ancCalls += 1;
          return [
            { frameId: "parent", sessionId: null, sessionIncarnation: 1, childDocRevision: ancCalls === 1 ? 0 : 1 },
          ];
        }),
      } as never,
      attachmentCoordinator: {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
        getPhysicalAttachId: vi.fn(() => "phys-4"),
        getAttachmentGeneration: vi.fn(() => "7"),
      } as never,
      scheduler: {
        runNormalLane: vi.fn(
          async (
            tabId: number,
            _lease: LeaseRecord,
            deadlineAtMs: number,
            signal: AbortSignal,
            op: (ctx: OperationContext) => Promise<unknown>,
          ) =>
            op({
              tabId,
              physicalAttachId: "phys-4",
              getAttachmentGeneration: () => "7",
              getLiveDocumentGeneration: () => "3",
              assertDocumentGeneration: () => {},
              scopedCdp: { sendCommand: vi.fn(async () => ({})) } as never,
              signal,
              deadlineAtMs,
              progress: {
                phase: "preparing",
                mutatingDispatched: false,
                decisiveDispatched: false,
                confirmed: false,
                witnessKind: "decisive_dispatched_or_settled",
                stepsCompleted: 0,
              },
              trackRawOperation: async (_l, f) => f(),
              isTerminated: () => false,
              assertActive: () => {},
              registerCleanup: () => {},
              unregisterCleanup: () => {},
            }),
        ),
      } as never,
    });
    await expect(
      handlerDrift.evaluate(ENV, { tabId: 4, expression: "1 + 1" }, LEASE, Date.now() + 5000, new AbortController().signal),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started" },
    });

    // 3. Late Runtime.releaseObject fires through a REAL TabScheduler after operation abort
    let resolveLateEval!: (v: unknown) => void;
    const rawSendReal = vi.fn(async (_t: unknown, method: string) => {
      if (method === "Runtime.evaluate") {
        return new Promise((r) => {
          resolveLateEval = r;
        });
      }
      return {};
    });
    const rawCdpReal = {
      sendCommand: rawSendReal,
      getAttachmentGeneration: () => "7",
      getPhysicalAttachId: () => "phys-4",
      isAttached: () => true,
      onEvent: () => () => {},
      onDetach: () => () => {},
    };
    const attachmentCoord = {
      ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
      getPhysicalAttachId: vi.fn(() => "phys-4"),
      getAttachmentGeneration: vi.fn(() => "7"),
      getReadiness: vi.fn(() => "fully_prepared"),
      waitForSettled: vi.fn(async () => {}),
      registerUser: vi.fn(() => ({ release: () => {} })),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      attachOnly: vi.fn(),
      ensureDialogObservable: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => {}),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };
    const dialogCoord = {
      hasActiveDialog: () => false,
      getActiveDialog: () => undefined,
      getActiveDialogGeneration: () => null,
      getDialogInfoForRequester: () => null,
      listActiveDialogsForRequester: () => [],
      getState: () => "none",
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: () => () => {},
      subscribeStateChange: () => () => {},
      onPhysicalAttach: vi.fn(),
      markUncertain: vi.fn(),
    };
    const realScheduler = createTabScheduler({
      cdp: rawCdpReal as never,
      attachmentCoordinator: attachmentCoord as never,
      dialogCoordinator: dialogCoord as never,
      isLeaseCurrent: () => true,
      getDocumentGeneration: () => "3",
    });
    const hReal = makeEvalHarness();
    const handlerReal = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: hReal.sessionTracker,
      targetResolver: {
        getRootFrameId: vi.fn(() => "root"),
        getFrameEntry: vi.fn((_t: number, f: string) => hReal.frames.get(f)),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => []),
      } as never,
      attachmentCoordinator: attachmentCoord as never,
      scheduler: realScheduler,
      rawCdp: rawCdpReal as never,
    });

    const ac = new AbortController();
    const evalP = handlerReal.evaluate(
      ENV,
      { tabId: 4, expression: "new Promise(() => {})", awaitPromise: true, returnByValue: false },
      LEASE,
      Date.now() + 5000,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await expect(evalP).rejects.toMatchObject({
      protocolError: { code: "CANCELLED", outcome: "unknown" },
    });
    resolveLateEval({ result: { type: "object", objectId: "obj-real-sched-late" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(rawSendReal).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-real-sched-late" },
      "7",
    );
  });

  it("M4-R4: keeps real TabScheduler draining until cancelled raw eval settles and rejects immediately on mid-eval dialog", async () => {
    const makeMocks = () => {
      const dialogListeners = new Set<(event: { dialogGeneration: string; physicalAttachId: string; info?: unknown }) => void>();
      let activeDialog: { dialogGeneration: string; physicalAttachId: string; state: string; info?: unknown } | undefined;
      let resolveRaw!: (v: unknown) => void;
      const rawSend = vi.fn(async (_t: unknown, method: string) => {
        if (method === "Runtime.evaluate") {
          return new Promise((r) => {
            resolveRaw = r;
          });
        }
        return {};
      });
      const rawCdp = {
        sendCommand: rawSend,
        getAttachmentGeneration: () => "7",
        getPhysicalAttachId: () => "phys-4",
        isAttached: () => true,
        onEvent: () => () => {},
        onDetach: () => () => {},
      };
      const attachmentCoord = {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
        getPhysicalAttachId: vi.fn(() => "phys-4"),
        getAttachmentGeneration: vi.fn(() => "7"),
        getReadiness: vi.fn(() => "fully_prepared"),
        waitForSettled: vi.fn(async () => {}),
        registerUser: vi.fn(() => ({ release: () => {} })),
        countOtherUsers: vi.fn(() => 0),
        isRecoveryEligible: vi.fn(() => true),
        attachOnly: vi.fn(),
        ensureDialogObservable: vi.fn(),
        reserveLogicalGeneration: vi.fn(),
        commitLogicalGeneration: vi.fn(() => true),
        abortReservedGeneration: vi.fn(),
        detachTab: vi.fn(async () => true),
        emergencyDetachAll: vi.fn(async () => {}),
        reconcileAttachment: vi.fn(),
        markUnprepared: vi.fn(),
        onPhysicalDetach: vi.fn(),
      };
      const dialogCoord = {
        hasActiveDialog: () => activeDialog !== undefined,
        getActiveDialog: () => activeDialog,
        getActiveDialogGeneration: () => activeDialog?.dialogGeneration ?? null,
        getDialogInfoForRequester: () => (activeDialog?.info as never) ?? null,
        listActiveDialogsForRequester: () => [],
        getState: () => (activeDialog ? "open" : "none"),
        handleDialog: vi.fn(),
        waitForDialogState: vi.fn(async () => null),
        subscribeDialogOpening: (_tabId: number, cb: (event: { dialogGeneration: string; physicalAttachId: string; info?: unknown }) => void) => {
          dialogListeners.add(cb);
          return () => dialogListeners.delete(cb);
        },
        subscribeStateChange: () => () => {},
        onPhysicalAttach: vi.fn(),
        markUncertain: vi.fn(),
      };
      const scheduler = createTabScheduler({
        cdp: rawCdp as never,
        attachmentCoordinator: attachmentCoord as never,
        dialogCoordinator: dialogCoord as never,
        isLeaseCurrent: () => true,
        getDocumentGeneration: () => "3",
      });
      const h = makeEvalHarness();
      const handler = createEvalHandler({
        policy: {
          checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
          isLeaseCurrent: vi.fn(() => true),
          getDocumentGeneration: vi.fn(() => "3"),
        } as never,
        redactor: makeRedactor(),
        sessionTracker: h.sessionTracker,
        targetResolver: {
          getRootFrameId: vi.fn(() => "root"),
          getFrameEntry: vi.fn((_t: number, f: string) => h.frames.get(f)),
          isFrameAndAncestorsAllowedById: vi.fn(() => true),
          getSessionIncarnation: vi.fn(() => 1),
          getChildDocRevision: vi.fn(() => 0),
          captureAncestorFrameDeps: vi.fn(() => []),
        } as never,
        attachmentCoordinator: attachmentCoord as never,
        scheduler,
        rawCdp: rawCdp as never,
        dialogCoordinator: dialogCoord as never,
      });
      return {
        handler,
        scheduler,
        rawSend,
        getResolveRaw: () => resolveRaw,
        setActiveDialog: (d: typeof activeDialog) => {
          activeDialog = d;
        },
        emitDialogOpening: (event: { dialogGeneration: string; physicalAttachId: string; info?: unknown }) => {
          activeDialog = {
            dialogGeneration: event.dialogGeneration,
            physicalAttachId: event.physicalAttachId,
            state: "open",
            info: event.info,
          };
          for (const cb of dialogListeners) cb(event);
        },
      };
    };

    // (1) Real TabScheduler stays draining until cancelled raw eval settles.
    const m1 = makeMocks();
    const ac = new AbortController();
    const evalP = m1.handler.evaluate(
      ENV,
      { tabId: 4, expression: "new Promise(() => {})", awaitPromise: true, returnByValue: false },
      LEASE,
      Date.now() + 5000,
      ac.signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    ac.abort();
    await expect(evalP).rejects.toMatchObject({
      protocolError: { code: "CANCELLED", outcome: "unknown" },
    });

    expect(m1.scheduler.getRuntimeStateSnapshot(4).state.execution).toBe("draining");
    let drained = false;
    const drainP = (
      m1.scheduler as unknown as { waitUntilHandoffDrained(tabId: number): Promise<void> }
    )
      .waitUntilHandoffDrained(4)
      .then(() => {
        drained = true;
      });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);

    m1.getResolveRaw()({ result: { type: "object", objectId: "obj-drain-late" } });
    await drainP;
    expect(drained).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(m1.rawSend).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-drain-late" },
      "7",
    );

    // (2) Dialog opening mid-eval rejects immediately with dialogGeneration (not deadline timeout).
    const m2 = makeMocks();
    const startedAt = Date.now();
    const dialogEvalP = m2.handler.evaluate(
      ENV,
      { tabId: 4, expression: "alert(1)" },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    m2.emitDialogOpening({
      dialogGeneration: "42",
      physicalAttachId: "phys-4",
      info: {
        dialogGeneration: "42",
        dialogType: "alert",
        message: "hi",
        url: "https://example.com/",
      },
    });
    await expect(dialogEvalP).rejects.toMatchObject({
      protocolError: {
        code: "CDP_COMMAND_FAILED",
        outcome: "unknown",
        details: { reason: "dialog_active", dialogGeneration: "42" },
      },
    });
    expect(Date.now() - startedAt).toBeLessThan(2000);
    m2.getResolveRaw()({ result: { type: "object", objectId: "obj-after-dialog" } });
    await new Promise((r) => setTimeout(r, 15));
    expect(m2.rawSend).toHaveBeenCalledWith(
      { tabId: 4 },
      "Runtime.releaseObject",
      { objectId: "obj-after-dialog" },
      "7",
    );

    // (3) Pre-existing active dialog rejects before dispatch with not_started.
    const m3 = makeMocks();
    m3.setActiveDialog({ dialogGeneration: "9", physicalAttachId: "phys-4", state: "open" });
    await expect(
      m3.handler.evaluate(ENV, { tabId: 4, expression: "1 + 1" }, LEASE, Date.now() + 5000, new AbortController().signal),
    ).rejects.toMatchObject({
      protocolError: {
        code: "CDP_COMMAND_FAILED",
        outcome: "not_started",
        retryable: true,
        details: { reason: "dialog_active", dialogGeneration: "9" },
      },
    });
    expect(m3.rawSend).not.toHaveBeenCalledWith(
      expect.anything(),
      "Runtime.evaluate",
      expect.anything(),
      expect.anything(),
    );

    // (4) Mismatched physicalAttachId dialog opening rejects with CANCELLED.
    const m4 = makeMocks();
    const mismatchEvalP = m4.handler.evaluate(
      ENV,
      { tabId: 4, expression: "slow()" },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    await new Promise((r) => setTimeout(r, 15));
    m4.emitDialogOpening({ dialogGeneration: "99", physicalAttachId: "phys-other" });
    await expect(mismatchEvalP).rejects.toMatchObject({
      protocolError: { code: "CANCELLED", outcome: "unknown" },
    });
    m4.getResolveRaw()({ result: { type: "undefined" } });
  });

  it("M4-R5: returns outcome=not_started and skips rawCdp Runtime.evaluate when deadline expires right before trackRawOperation", async () => {
    let fakeNow = 10_000;
    const deadlineAtMs = 15_000;
    const rawSend = vi.fn(async () => ({ result: { type: "number", value: 1 } }));
    const rawCdp = {
      sendCommand: rawSend,
      getAttachmentGeneration: () => "7",
      getPhysicalAttachId: () => "phys-4",
      isAttached: () => true,
      onEvent: () => () => {},
      onDetach: () => () => {},
    };
    const attachmentCoord = {
      ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-4", attachmentGeneration: "7" })),
      getPhysicalAttachId: vi.fn(() => "phys-4"),
      getAttachmentGeneration: vi.fn(() => "7"),
      getReadiness: vi.fn(() => "fully_prepared"),
      waitForSettled: vi.fn(async () => {}),
      registerUser: vi.fn(() => ({ release: () => {} })),
      countOtherUsers: vi.fn(() => 0),
      isRecoveryEligible: vi.fn(() => true),
      attachOnly: vi.fn(),
      ensureDialogObservable: vi.fn(),
      reserveLogicalGeneration: vi.fn(),
      commitLogicalGeneration: vi.fn(() => true),
      abortReservedGeneration: vi.fn(),
      detachTab: vi.fn(async () => true),
      emergencyDetachAll: vi.fn(async () => {}),
      reconcileAttachment: vi.fn(),
      markUnprepared: vi.fn(),
      onPhysicalDetach: vi.fn(),
    };
    const dialogCoord = {
      hasActiveDialog: () => false,
      getActiveDialog: vi.fn(() => {
        // Expire deadline immediately before ctx.trackRawOperation("cdp:Runtime.evaluate", ...)
        fakeNow = deadlineAtMs + 1;
        return undefined;
      }),
      getActiveDialogGeneration: () => null,
      getDialogInfoForRequester: () => null,
      listActiveDialogsForRequester: () => [],
      getState: () => "none",
      handleDialog: vi.fn(),
      waitForDialogState: vi.fn(async () => null),
      subscribeDialogOpening: () => () => {},
      subscribeStateChange: () => () => {},
      onPhysicalAttach: vi.fn(),
      markUncertain: vi.fn(),
    };
    const scheduler = createTabScheduler({
      cdp: rawCdp as never,
      attachmentCoordinator: attachmentCoord as never,
      dialogCoordinator: dialogCoord as never,
      isLeaseCurrent: () => true,
      getDocumentGeneration: () => "3",
      now: () => fakeNow,
    });
    const h = makeEvalHarness();
    const handler = createEvalHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      redactor: makeRedactor(),
      sessionTracker: h.sessionTracker,
      targetResolver: {
        getRootFrameId: vi.fn(() => "root"),
        getFrameEntry: vi.fn((_t: number, f: string) => h.frames.get(f)),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        captureAncestorFrameDeps: vi.fn(() => []),
      } as never,
      attachmentCoordinator: attachmentCoord as never,
      scheduler,
      rawCdp: rawCdp as never,
      dialogCoordinator: dialogCoord as never,
      now: () => fakeNow,
    });

    await expect(
      handler.evaluate(
        ENV,
        { tabId: 4, expression: "1 + 1" },
        LEASE,
        deadlineAtMs,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: {
        outcome: "not_started",
      },
    });
    expect(rawSend).not.toHaveBeenCalledWith(
      expect.anything(),
      "Runtime.evaluate",
      expect.anything(),
      expect.anything(),
    );
  });
});
