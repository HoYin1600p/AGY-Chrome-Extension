import { describe, expect, it, vi } from "vitest";
import type { OperationContext, RequestEnvelope } from "../m3-ports.js";
import type { M4GatePort, UploadDispatchRequest } from "../m4-ports.js";
import type { LeaseRecord } from "../min-policy.js";
import { createUploadHandler, isPathStrictlyInsideStagingRoot } from "../upload-handler.js";

const ENV: RequestEnvelope = {
  v: 1,
  kind: "request",
  id: "up-1",
  clientSessionId: "client-1",
  deadlineMs: Date.now() + 30_000,
  command: {
    tool: "browser_upload_files",
    params: {
      tabId: 6,
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "7" },
      stagingIds: ["stg-1"],
    },
  },
};

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 6,
  leaseGeneration: "1",
  attachmentGeneration: "7",
  documentGeneration: "3",
  resumeCredential: "f".repeat(64),
};

function makeUploadHarness(opts?: {
  stagingRoot?: string | null;
  fileSchemeAllowed?: boolean;
  nodeName?: string;
  attributes?: string[];
  setFileError?: Error;
  gate?: M4GatePort;
  attGen?: () => string;
  docGen?: () => string;
}) {
  const sendCommand = vi.fn(async (_target: unknown, method: string) => {
    if (method === "DOM.describeNode") {
      return {
        node: {
          nodeName: opts?.nodeName ?? "INPUT",
          attributes: opts?.attributes ?? ["type", "file", "multiple", ""],
        },
      };
    }
    if (method === "DOM.setFileInputFiles") {
      if (opts?.setFileError) throw opts.setFileError;
      return {};
    }
    if (method === "DOM.resolveNode") {
      return { object: { objectId: "obj-file" } };
    }
    if (method === "Runtime.callFunctionOn" || method === "Runtime.releaseObject") {
      return {};
    }
    return {};
  });

  const frame = {
    frameId: "root",
    parentFrameId: null,
    sessionId: null,
    sessionIncarnation: 1,
    url: "https://example.com/",
    origin: "https://example.com",
    allowed: true,
  };

  const targetResolver = {
    pinRefIdentity: vi.fn(() => ({
      ref: "@e1",
      tabId: 6,
      attachmentGeneration: "7",
      documentGeneration: "3",
      frameId: "root",
      sessionId: null,
      sessionIncarnation: 1,
      origin: "https://example.com",
      backendNodeId: 42,
      childDocRevision: 0,
      ancestorFrameDeps: [],
    })),
    getFrameEntry: vi.fn(() => frame),
    getSessionIncarnation: vi.fn(() => 1),
    getChildDocRevision: vi.fn(() => 0),
    isFrameAndAncestorsAllowedById: vi.fn(() => true),
  };

  const actionTarget = {
    getFocusedRef: vi.fn(async () => null),
  };

  const attachmentCoordinator = {
    ensureFullyPrepared: vi.fn(async () => ({
      physicalAttachId: "phys-6",
      attachmentGeneration: opts?.attGen?.() ?? "7",
    })),
    getAttachmentGeneration: vi.fn(() => opts?.attGen?.() ?? "7"),
  };

  const dialogCoordinator = {
    hasActiveDialog: vi.fn(() => false),
    getDialogInfoForRequester: vi.fn(() => null),
  };

  const policy = {
    checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
    isLeaseCurrent: vi.fn(() => true),
    getDocumentGeneration: vi.fn(() => opts?.docGen?.() ?? "3"),
  };

  const scheduler = {
    getRuntimeStateSnapshot: vi.fn(() => ({
      execution: "executing",
      activeDialogGeneration: null,
      state: {
        attachment: "attached" as const,
        execution: "executing" as const,
        humanAuthority: "active" as const,
        activeDialogGeneration: null,
      },
    })),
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
          physicalAttachId: "phys-6",
          getAttachmentGeneration: () => opts?.attGen?.() ?? "7",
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

  const checkFileScheme = vi.fn(async () => opts?.fileSchemeAllowed ?? true);
  const handler = createUploadHandler({
    policy: policy as never,
    targetResolver: targetResolver as never,
    actionTarget: actionTarget as never,
    attachmentCoordinator: attachmentCoordinator as never,
    dialogCoordinator: dialogCoordinator as never,
    scheduler: scheduler as never,
    getStagingRoot: () => (opts?.stagingRoot === undefined ? "C:\\staging\\run1" : opts.stagingRoot),
    isAllowedFileSchemeAccess: checkFileScheme,
  });

  return { handler, sendCommand, checkFileScheme, scheduler, targetResolver };
}

function makeRequest(overrides?: Partial<UploadDispatchRequest>): UploadDispatchRequest {
  return {
    env: ENV,
    tabId: 6,
    target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "7" },
    stagingIds: ["stg-1"],
    resolvedFiles: [
      {
        stagingId: "stg-1",
        fileName: "report.pdf",
        byteSize: 123,
        stagedPath: "c:\\STAGING\\run1\\stg-1\\report.pdf",
      },
    ],
    ...overrides,
  };
}

describe("UploadHandler", () => {
  it("validates strict cross-platform containment inside stagingRoot", () => {
    expect(isPathStrictlyInsideStagingRoot("C:\\staging\\run1", "c:\\STAGING\\run1\\id1\\a.txt")).toBe(true);
    expect(isPathStrictlyInsideStagingRoot("C:\\staging\\run1", "C:\\staging\\run1")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("C:\\staging\\run1", "C:\\staging\\run10\\id1\\a.txt")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("C:\\staging\\run1", "C:\\staging\\run1\\..\\other\\a.txt")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("C:\\staging\\run1", "C:\\staging\\run1\\a\0.txt")).toBe(false);

    expect(isPathStrictlyInsideStagingRoot("/tmp/stage", "/tmp/stage/id1/a.txt")).toBe(true);
    expect(isPathStrictlyInsideStagingRoot("/tmp/stage", "/tmp/STAGE/id1/a.txt")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("/tmp/stage", "/tmp/stage2/id1/a.txt")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("/tmp/stage", "/tmp/stage/../etc/passwd")).toBe(false);
    expect(isPathStrictlyInsideStagingRoot("/tmp/stage", "relative/a.txt")).toBe(false);
  });

  it("runs unconditional isAllowedFileSchemeAccess preflight BEFORE requesting approval", async () => {
    const gate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };
    const h = makeUploadHarness({ fileSchemeAllowed: false, gate });

    await expect(
      h.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal, gate),
    ).rejects.toMatchObject({
      protocolError: {
        code: "FILE_SCHEME_ACCESS_REQUIRED",
        outcome: "not_started",
        retryable: false,
      },
    });
    expect(h.checkFileScheme).toHaveBeenCalledTimes(1);
    expect(gate.checkOrConsume).not.toHaveBeenCalled();
    expect(h.scheduler.runNormalLane).not.toHaveBeenCalled();
  });

  it("maps CDP 'Not allowed' error to FILE_SCHEME_ACCESS_REQUIRED", async () => {
    const h = makeUploadHarness({ setFileError: new Error("Not allowed") });
    await expect(
      h.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal),
    ).rejects.toMatchObject({
      protocolError: {
        code: "FILE_SCHEME_ACCESS_REQUIRED",
        outcome: "not_started",
        retryable: false,
      },
    });
  });

  it("rejects mismatched/duplicate/escaped staging payloads and non-file inputs", async () => {
    const h = makeUploadHarness();
    await expect(
      h.handler.uploadFiles(
        makeRequest({
          stagingIds: ["stg-1", "stg-2"],
          resolvedFiles: [
            { stagingId: "stg-2", fileName: "b.txt", byteSize: 1, stagedPath: "C:\\staging\\run1\\stg-2\\b.txt" },
            { stagingId: "stg-1", fileName: "a.txt", byteSize: 1, stagedPath: "C:\\staging\\run1\\stg-1\\a.txt" },
          ],
        }),
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "not_started" } });

    await expect(
      h.handler.uploadFiles(
        makeRequest({
          resolvedFiles: [
            { stagingId: "stg-1", fileName: "evil.txt", byteSize: 1, stagedPath: "C:\\staging\\run1\\..\\evil.txt" },
          ],
        }),
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "FILE_ACCESS_DENIED", outcome: "not_started" } });

    const hText = makeUploadHarness({ nodeName: "INPUT", attributes: ["type", "text"] });
    await expect(
      hText.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "not_started" } });
  });

  it("binds target + ordered stagingIds in gate, propagates APPROVAL_PENDING, and dispatches events only when dispatchEvents===true", async () => {
    const pendingGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({
        ok: false as const,
        error: {
          code: "APPROVAL_PENDING" as const,
          message: "Approval required",
          outcome: "not_started" as const,
          retryable: false,
          details: { approvalId: "apr-1", operationId: "op-1", expiresAtMs: Date.now() + 60_000 },
        },
      })),
    };
    const hPending = makeUploadHarness();
    await expect(
      hPending.handler.uploadFiles(
        makeRequest(),
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
        pendingGate,
      ),
    ).rejects.toMatchObject({
      protocolError: {
        code: "APPROVAL_PENDING",
        outcome: "not_started",
        details: { approvalId: "apr-1", operationId: "op-1" },
      },
    });
    expect(
      hPending.sendCommand.mock.calls.filter((c) => c[1] === "DOM.setFileInputFiles"),
    ).toHaveLength(0);

    // dispatchEvents omitted -> NO Runtime.callFunctionOn
    const allowGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };
    const hNoEvents = makeUploadHarness();
    const out1 = await hNoEvents.handler.uploadFiles(
      makeRequest({ dispatchEvents: false }),
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      allowGate,
    );
    expect(out1.fileCount).toBe(1);
    expect(hNoEvents.sendCommand.mock.calls.filter((c) => c[1] === "DOM.setFileInputFiles")).toHaveLength(1);
    expect(hNoEvents.sendCommand.mock.calls.filter((c) => c[1] === "Runtime.callFunctionOn")).toHaveLength(0);

    // dispatchEvents: true -> dispatches synthetic input/change & releases object
    const hEvents = makeUploadHarness();
    await hEvents.handler.uploadFiles(
      makeRequest({ dispatchEvents: true }),
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      allowGate,
    );
    expect(hEvents.sendCommand.mock.calls.filter((c) => c[1] === "Runtime.callFunctionOn")).toHaveLength(1);
    expect(hEvents.sendCommand.mock.calls.filter((c) => c[1] === "Runtime.releaseObject")).toHaveLength(1);
  });

  it("M4-R2: wires redactor into upload delta and falls back from opaque origin to tab URL for gate check", async () => {
    const mask = (s: string) => s.replace(/UP_SECRET/g, "[REDACTED]");
    const seenOrigins: string[] = [];
    const gate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async (input) => {
        seenOrigins.push(input.origin);
        return { ok: true as const };
      }),
    };

    const h = makeUploadHarness();
    const handler = createUploadHandler({
      policy: {
        checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
        isLeaseCurrent: vi.fn(() => true),
        getDocumentGeneration: vi.fn(() => "3"),
      } as never,
      tabsApi: {
        get: vi.fn(async () => ({
          url: "https://example.com/upload?token=UP_SECRET",
          title: "Upload UP_SECRET",
        })),
      } as never,
      targetResolver: {
        ...h.targetResolver,
        pinRefIdentity: vi.fn(() => ({
          ref: "@e1",
          tabId: 6,
          attachmentGeneration: "7",
          documentGeneration: "3",
          frameId: "srcdoc-1",
          sessionId: null,
          sessionIncarnation: 1,
          origin: "opaque",
          backendNodeId: 42,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
      } as never,
      actionTarget: { getFocusedRef: vi.fn(async () => null) } as never,
      attachmentCoordinator: {
        ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-6", attachmentGeneration: "7" })),
        getAttachmentGeneration: vi.fn(() => "7"),
      } as never,
      dialogCoordinator: {
        hasActiveDialog: vi.fn(() => false),
        getDialogInfoForRequester: vi.fn(() => null),
      } as never,
      scheduler: h.scheduler as never,
      getStagingRoot: () => "C:\\staging\\run1",
      isAllowedFileSchemeAccess: async () => true,
      redactor: { redactUrl: mask, redactText: mask },
    });

    const out = await handler.uploadFiles(
      makeRequest(),
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      gate,
    );
    expect(seenOrigins).toEqual(["https://example.com/upload?token=UP_SECRET"]);
    expect(out.delta.url).not.toContain("UP_SECRET");
    expect(out.delta.url).toContain("[REDACTED]");
    expect(out.delta.title).not.toContain("UP_SECRET");
    expect(out.delta.title).toContain("[REDACTED]");
  });
});
