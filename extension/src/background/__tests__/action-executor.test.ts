import { describe, expect, it, vi } from "vitest";
import { createInitialProgress } from "../action-dispatch.js";
import { createActionExecutor } from "../action-executor.js";
import type { OperationContext, RequestEnvelope, ValidatedRecipient } from "../m3-ports.js";
import type { LeaseRecord } from "../min-policy.js";

const ENV: RequestEnvelope = {
  v: 1,
  kind: "request",
  id: "req-1",
  clientSessionId: "client-1",
  deadlineMs: Date.now() + 30_000,
  command: {
    tool: "browser_click",
    params: { tabId: 5, target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" } },
  },
};

const LEASE: LeaseRecord = {
  session: "sess-1",
  ownerConnectionId: "conn-1",
  clientSessionId: "client-1",
  tabId: 5,
  leaseGeneration: "1",
  attachmentGeneration: "1",
  documentGeneration: "1",
  resumeCredential: "e".repeat(64),
};

const RECIPIENT: ValidatedRecipient = {
  tabId: 5,
  attachmentGeneration: "1",
  documentGeneration: "1",
  frameId: "root",
  sessionId: null,
  sessionIncarnation: 1,
  origin: "https://example.com",
  backendNodeId: 1,
  childDocRevision: 0,
  ancestorFrameDeps: [],
  point: { x: 10, y: 10 },
  editable: true,
};

function makeExecutor(isPaused = false) {
  const runNormalLane = vi.fn(
    async (_t: number, _l: LeaseRecord, deadlineAtMs: number, signal: AbortSignal, op: (ctx: OperationContext) => Promise<unknown>) => {
      const ctx: OperationContext = {
        tabId: 5,
        physicalAttachId: "phys-5",
        getAttachmentGeneration: () => "1",
        scopedCdp: {
          sendCommand: vi.fn().mockResolvedValue({}),
          onEvent: vi.fn(() => () => {}),
        } as never,
        signal,
        progress: createInitialProgress(),
        deadlineAtMs,
        trackRawOperation: async (_l2, fn) => fn(),
        isTerminated: () => false,
        assertActive: () => {},
        registerCleanup: vi.fn(),
        unregisterCleanup: vi.fn(),
      };
      return op(ctx);
    },
  );

  const executor = createActionExecutor({
    policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
    tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Exec" }) } as never,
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
      getStrictViewport: vi.fn().mockResolvedValue({
        pageX: 0,
        pageY: 50,
        viewportWidth: 800,
        viewportHeight: 600,
        devicePixelRatio: 1,
        zoom: 1,
      }),
    } as never,
    actionTarget: {
      resolvePointerTarget: vi.fn().mockResolvedValue(RECIPIENT),
      revalidatePointerTarget: vi.fn().mockResolvedValue(RECIPIENT),
      resolveFocusedRecipient: vi.fn().mockResolvedValue(RECIPIENT),
      inspectFormControl: vi.fn().mockResolvedValue({
        tagName: "input",
        inputType: "text",
        disabled: false,
        multiple: false,
        value: "ok",
      }),
      inspectScrollTarget: vi.fn().mockResolvedValue({
        isScrollableElement: false,
        scrollLeft: 0,
        scrollTop: 0,
        maxScrollLeft: 0,
        maxScrollTop: 100,
        point: { x: 10, y: 10 },
        recipient: RECIPIENT,
      }),
      verifyFullSelectionOwned: vi.fn().mockResolvedValue(true),
      getFocusedRef: vi.fn().mockResolvedValue("@e1"),
    } as never,
    attachmentCoordinator: {
      ensureFullyPrepared: vi.fn().mockResolvedValue({ physicalAttachId: "phys-5", attachmentGeneration: "1" }),
      getAttachmentGeneration: () => "1",
    } as never,
    dialogCoordinator: {
      hasActiveDialog: vi.fn(() => false),
      subscribeDialogOpening: vi.fn(() => () => {}),
      getDialogInfoForRequester: vi.fn(() => null),
    } as never,
    scheduler: {
      runNormalLane,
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
    } as never,
    isPaused: () => isPaused,
  });

  return { executor, runNormalLane };
}

describe("action-executor", () => {
  it("rejects invalid params before entering normal lane", async () => {
    const { executor, runNormalLane } = makeExecutor();
    await expect(
      executor.click(
        ENV,
        {
          tabId: 5,
          target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
          clickCount: 9,
        },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "INVALID_PARAMS", outcome: "not_started" } });
    expect(runNormalLane).not.toHaveBeenCalled();
  });

  it("rejects paused automation with PAUSED_BY_USER", async () => {
    const { executor, runNormalLane } = makeExecutor(true);
    await expect(
      executor.pressKey(
        ENV,
        { tabId: 5, key: "Enter" },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "PAUSED_BY_USER", outcome: "not_started" } });
    expect(runNormalLane).not.toHaveBeenCalled();
  });

  it("dispatches all 6 action families cleanly through the facade", async () => {
    const { executor, runNormalLane } = makeExecutor();
    const signal = new AbortController().signal;
    const deadline = Date.now() + 30_000;
    const ref = { type: "ref" as const, ref: "@e1", expectedAttachmentGeneration: "1" };

    expect((await executor.click(ENV, { tabId: 5, target: ref }, LEASE, deadline, signal)).tabId).toBe(5);
    expect((await executor.type(ENV, { tabId: 5, text: "hi" }, LEASE, deadline, signal)).charsTyped).toBe(2);
    expect((await executor.pressKey(ENV, { tabId: 5, key: "Enter" }, LEASE, deadline, signal)).tabId).toBe(5);
    expect(
      (
        await executor.fillForm(
          ENV,
          { tabId: 5, fields: [{ target: ref, kind: "text", value: "ok" }] },
          LEASE,
          deadline,
          signal,
        )
      ).filledCount,
    ).toBe(1);
    expect(
      (await executor.pointer(ENV, { tabId: 5, action: "move", target: ref }, LEASE, deadline, signal))
        .startPoint,
    ).toEqual({ x: 10, y: 10 });
    expect((await executor.scroll(ENV, { tabId: 5, deltaX: 0, deltaY: 50 }, LEASE, deadline, signal)).scrollY).toBe(50);

    expect(runNormalLane).toHaveBeenCalledTimes(6);
  });
});
