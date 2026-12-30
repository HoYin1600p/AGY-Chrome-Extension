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

  it("uploads via unique descendant <input type=\"file\"> inside a button/dropzone", async () => {
    const allowGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };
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
          details: { approvalId: "apr-desc", operationId: "op-desc", expiresAtMs: Date.now() + 60_000 },
        },
      })),
    };

    const makeDescendantHarness = () => {
      const sendCommand = vi.fn(
        async (_target: unknown, method: string, params?: Record<string, unknown>) => {
          if (method === "DOM.describeNode") {
            if (params?.backendNodeId === 99) {
              return { node: { nodeName: "INPUT", attributes: ["type", "file", "multiple", ""] } };
            }
            if (params?.depth === -1) {
              return {
                node: {
                  nodeName: "BUTTON",
                  backendNodeId: 42,
                  attributes: ["type", "button"],
                  children: [
                    {
                      nodeName: "INPUT",
                      backendNodeId: 99,
                      attributes: ["type", "file", "multiple", ""],
                    },
                  ],
                },
              };
            }
            return { node: { nodeName: "BUTTON", attributes: ["type", "button"] } };
          }
          return {};
        },
      );
      const base = makeUploadHarness();
      const handler = createUploadHandler({
        policy: {
          checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
          isLeaseCurrent: vi.fn(() => true),
          getDocumentGeneration: vi.fn(() => "3"),
        } as never,
        targetResolver: base.targetResolver as never,
        actionTarget: { getFocusedRef: vi.fn(async () => null) } as never,
        attachmentCoordinator: {
          ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-6", attachmentGeneration: "7" })),
          getAttachmentGeneration: vi.fn(() => "7"),
        } as never,
        dialogCoordinator: {
          hasActiveDialog: vi.fn(() => false),
          getDialogInfoForRequester: vi.fn(() => null),
        } as never,
        scheduler: {
          ...base.scheduler,
          runNormalLane: vi.fn(
            async (tabId: number, _lease: LeaseRecord, deadlineAtMs: number, signal: AbortSignal, op: (ctx: OperationContext) => Promise<unknown>) =>
              op({
                tabId,
                physicalAttachId: "phys-6",
                getAttachmentGeneration: () => "7",
                getLiveDocumentGeneration: () => "3",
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
              }),
          ),
        } as never,
        getStagingRoot: () => "C:\\staging\\run1",
        isAllowedFileSchemeAccess: async () => true,
      });
      return { handler, sendCommand };
    };

    const hPending = makeDescendantHarness();
    await expect(
      hPending.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal, pendingGate),
    ).rejects.toMatchObject({ protocolError: { code: "APPROVAL_PENDING", outcome: "not_started" } });
    expect(hPending.sendCommand.mock.calls.filter((c) => c[1] === "DOM.setFileInputFiles")).toHaveLength(0);

    const hAllow = makeDescendantHarness();
    const out = await hAllow.handler.uploadFiles(
      makeRequest(),
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      allowGate,
    );
    expect(out.fileCount).toBe(1);
    const setCalls = hAllow.sendCommand.mock.calls.filter((c) => c[1] === "DOM.setFileInputFiles");
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]?.[2]).toMatchObject({ backendNodeId: 99 });
  });

  it("intercepts Page.fileChooserOpened for dropzone buttons with zero side effects before approval", async () => {
    function makeChooserHarness(opts?: {
      chooserEvent?: { frameId?: string; mode?: string; backendNodeId?: number } | "timeout";
      blockedFrameId?: string;
      files?: UploadDispatchRequest["resolvedFiles"];
      stagingIds?: string[];
    }) {
      const listeners = new Set<(ev: { source: { tabId: number; sessionId?: string }; method: string; params?: object }) => void>();
      const rawCdp = {
        onEvent: (fn: (ev: { source: { tabId: number; sessionId?: string }; method: string; params?: object }) => void) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
      };
      const sendCommand = vi.fn(async (_target: unknown, method: string, _params?: Record<string, unknown>) => {
        if (method === "DOM.describeNode") {
          return { node: { nodeName: "BUTTON", backendNodeId: 42, attributes: ["type", "button"], children: [] } };
        }
        if (method === "Input.dispatchMouseEvent") {
          if (opts?.chooserEvent !== "timeout") {
            const p = _target as { tabId: number };
            const evParams = opts?.chooserEvent ?? { frameId: "root", mode: "selectSingle", backendNodeId: 777 };
            if ((sendCommand.mock.calls.filter((c) => c[1] === "Input.dispatchMouseEvent").length) === 3) {
              queueMicrotask(() => {
                for (const fn of listeners) {
                  fn({ source: { tabId: p.tabId }, method: "Page.fileChooserOpened", params: evParams });
                }
              });
            }
          }
          return {};
        }
        if (method === "DOM.resolveNode") return { object: { objectId: "obj-fc" } };
        return {};
      });
      const recipient = {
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
        point: { x: 100, y: 100 },
        tagName: "button",
        inputType: "button",
        sensitive: false,
      };
      const base = makeUploadHarness();
      const handler = createUploadHandler({
        policy: {
          checkUrlAllowed: vi.fn(() => ({ ok: true, url: new URL("https://example.com/") })),
          isLeaseCurrent: vi.fn(() => true),
          getDocumentGeneration: vi.fn(() => "3"),
        } as never,
        targetResolver: {
          ...base.targetResolver,
          isFrameAndAncestorsAllowedById: vi.fn((_tabId: number, frameId: string) =>
            opts?.blockedFrameId ? frameId !== opts.blockedFrameId : true,
          ),
        } as never,
        actionTarget: {
          getFocusedRef: vi.fn(async () => null),
          resolvePointerTarget: vi.fn(async () => recipient),
          revalidatePointerTarget: vi.fn(async () => recipient),
        } as never,
        attachmentCoordinator: {
          ensureFullyPrepared: vi.fn(async () => ({ physicalAttachId: "phys-6", attachmentGeneration: "7" })),
          getAttachmentGeneration: vi.fn(() => "7"),
        } as never,
        dialogCoordinator: {
          hasActiveDialog: vi.fn(() => false),
          getDialogInfoForRequester: vi.fn(() => null),
        } as never,
        scheduler: {
          ...base.scheduler,
          ensureFocusEmulation: vi.fn(async () => {}),
          runNormalLane: vi.fn(
            async (tabId: number, _lease: LeaseRecord, deadlineAtMs: number, signal: AbortSignal, op: (ctx: OperationContext) => Promise<unknown>) =>
              op({
                tabId,
                physicalAttachId: "phys-6",
                getAttachmentGeneration: () => "7",
                getLiveDocumentGeneration: () => "3",
                assertDocumentGeneration: () => {},
                scopedCdp: { sendCommand, onEvent: rawCdp.onEvent } as never,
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
        getStagingRoot: () => "C:\\staging\\run1",
        isAllowedFileSchemeAccess: async () => true,
        rawCdp: { ...rawCdp, sendCommand } as never,
      });
      return { handler, sendCommand };
    }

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
          details: { approvalId: "apr-fc", operationId: "op-fc", expiresAtMs: Date.now() + 60_000 },
        },
      })),
    };
    const allowGate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({}),
      validateContinuationIfPresent: vi.fn(async () => ({ ok: true as const })),
      checkOrConsume: vi.fn(async () => ({ ok: true as const })),
    };

    // Stage 1: zero interception or click before approval
    const hPending = makeChooserHarness();
    await expect(
      hPending.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal, pendingGate),
    ).rejects.toMatchObject({ protocolError: { code: "APPROVAL_PENDING", outcome: "not_started" } });
    expect(hPending.sendCommand.mock.calls.filter((c) => c[1] === "Page.setInterceptFileChooserDialog")).toHaveLength(0);
    expect(hPending.sendCommand.mock.calls.filter((c) => c[1] === "Input.dispatchMouseEvent")).toHaveLength(0);

    // Stage 3 happy path: intercept on -> click -> setFileInputFiles(777) -> intercept off
    const hOk = makeChooserHarness();
    const out = await hOk.handler.uploadFiles(
      makeRequest({ dispatchEvents: true }),
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
      allowGate,
    );
    expect(out.fileCount).toBe(1);
    const interceptCalls = hOk.sendCommand.mock.calls.filter((c) => c[1] === "Page.setInterceptFileChooserDialog");
    expect(interceptCalls.map((c) => c[2])).toEqual([{ enabled: true }, { enabled: false }]);
    const setCalls = hOk.sendCommand.mock.calls.filter((c) => c[1] === "DOM.setFileInputFiles");
    expect(setCalls[0]?.[2]).toMatchObject({ backendNodeId: 777 });
    expect(hOk.sendCommand.mock.calls.filter((c) => c[1] === "Runtime.callFunctionOn")).toHaveLength(1);

    // Security: blocked frameId rejected & intercept disabled in finally
    const hBlocked = makeChooserHarness({
      blockedFrameId: "blocked-child",
      chooserEvent: { frameId: "blocked-child", mode: "selectSingle", backendNodeId: 777 },
    });
    await expect(
      hBlocked.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 30_000, new AbortController().signal, allowGate),
    ).rejects.toMatchObject({ protocolError: { code: "PROTECTED_ORIGIN", outcome: "unknown" } });
    expect(
      hBlocked.sendCommand.mock.calls.filter((c) => c[1] === "Page.setInterceptFileChooserDialog").map((c) => c[2]),
    ).toEqual([{ enabled: true }, { enabled: false }]);

    // Security: selectSingle with 2 files rejected & intercept disabled in finally
    const hMulti = makeChooserHarness({
      chooserEvent: { frameId: "root", mode: "selectSingle", backendNodeId: 777 },
    });
    await expect(
      hMulti.handler.uploadFiles(
        makeRequest({
          stagingIds: ["stg-1", "stg-2"],
          resolvedFiles: [
            { stagingId: "stg-1", fileName: "a.png", byteSize: 1, stagedPath: "C:\\staging\\run1\\stg-1\\a.png" },
            { stagingId: "stg-2", fileName: "b.png", byteSize: 2, stagedPath: "C:\\staging\\run1\\stg-2\\b.png" },
          ],
        }),
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
        allowGate,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "unknown" } });
    expect(
      hMulti.sendCommand.mock.calls.filter((c) => c[1] === "Page.setInterceptFileChooserDialog").map((c) => c[2]),
    ).toEqual([{ enabled: true }, { enabled: false }]);

    // Timeout without chooser -> INVALID_PARAMS (unknown) & intercept disabled in finally
    const hTimeout = makeChooserHarness({ chooserEvent: "timeout" });
    await expect(
      hTimeout.handler.uploadFiles(makeRequest(), LEASE, Date.now() + 550, new AbortController().signal, allowGate),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "unknown" } });
    expect(
      hTimeout.sendCommand.mock.calls.filter((c) => c[1] === "Page.setInterceptFileChooserDialog").map((c) => c[2]),
    ).toEqual([{ enabled: true }, { enabled: false }]);
  });
});
