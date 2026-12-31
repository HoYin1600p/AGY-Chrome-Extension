import { describe, expect, it, vi } from "vitest";
import type {
  DialogInfo,
  Envelope,
  SnapshotOutput,
  TabRuntimeState,
} from "../../shared/generated/protocol.js";
import { buildPostActionDelta } from "../action-dispatch-dialog.js";
import type { CdpEventListener, CdpPort, StorageSessionLike } from "../debugger-transport.js";
import { createLifecycleTracker } from "../lifecycle-tracker.js";
import { handleDialogCommand } from "../m1-handlers-dialog.js";
import { handleNavigateCommand } from "../m1-handlers-navigate.js";
import type { M1SharedDeps } from "../m1-handlers-shared.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  DialogOpeningEvent,
  OperationContext,
  RequestEnvelope,
} from "../m3-ports.js";
import { MinPolicy, PolicyError } from "../min-policy.js";
import {
  INLINE_SNAPSHOT_MAX_NODES,
  INLINE_SNAPSHOT_PLACEHOLDER_ID,
  INLINE_SPILL_CUTOFF_BYTES,
  capturePostActionSnapshot,
} from "../post-action-snapshot.js";
import { buildActionDelta } from "../action-delta.js";
import { waitForDomQuiet } from "../post-action-snapshot-settle.js";
import { handleSnapshot } from "../read-handlers.js";
import { prepareScreenshotAnnotations } from "../read-handlers-screenshot-prep.js";
import type { ReadHandlerDeps, ScreenshotGuardContext, ScreenshotLifecycle } from "../read-handlers-types.js";
import { defaultRedactor } from "../redactor.js";
import { createTabScheduler } from "../tab-scheduler.js";
import { TargetResolver } from "../target-resolver.js";
import { createWaitHandlers } from "../wait-handlers.js";

const ORIGIN_A = "http://127.0.0.1:41001";
const OWN_EXT_ID = "abcdefghijklmnopabcdefghijklmnop";

const IDLE_STATE: TabRuntimeState = {
  attachment: "attached",
  execution: "idle",
  humanAuthority: "active",
  activeDialogGeneration: null,
};

function createMemoryStorage(): StorageSessionLike {
  const map = new Map<string, unknown>();
  return {
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (map.has(keys)) out[keys] = map.get(keys);
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (map.has(k)) out[k] = map.get(k);
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, v);
      }
    },
  };
}

function makeFakeCdpPort(
  handler: (
    target: chrome.debugger.DebuggerSession,
    method: string,
    params?: Record<string, unknown>,
    expectedAttachmentGeneration?: string,
    signal?: AbortSignal,
  ) => Promise<unknown> | unknown,
) {
  let nextGen = 1;
  const attached = new Map<number, string>();
  const listeners = new Set<CdpEventListener>();
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];

  const port: CdpPort = {
    attach: vi.fn(async (tabId: number) => {
      if (!attached.has(tabId)) {
        attached.set(tabId, String(nextGen++));
      }
      return attached.get(tabId)!;
    }),
    detach: vi.fn(async (tabId: number) => {
      attached.delete(tabId);
    }),
    sendCommand: vi.fn(
      async (
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>,
        expectedAttachmentGeneration?: string,
        signal?: AbortSignal,
      ) => {
        calls.push({ method, params });
        return handler(target, method, params, expectedAttachmentGeneration, signal);
      },
    ) as unknown as CdpPort["sendCommand"],
    getTargets: vi.fn(async () => []),
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onDetach() {
      return () => {};
    },
    getAttachmentGeneration(tabId) {
      return attached.get(tabId);
    },
    isAttached(tabId) {
      return attached.has(tabId);
    },
    isUserDetached() {
      return false;
    },
    clearLocalAttachment(tabId) {
      attached.delete(tabId);
    },
  };

  return {
    port,
    calls,
    setAttached(tabId: number, gen: string) {
      attached.set(tabId, gen);
    },
    emitEvent(
      source: chrome.debugger.Debuggee,
      method: string,
      params?: Record<string, unknown>,
    ) {
      for (const listener of listeners) {
        listener({ source, method, params });
      }
    },
  };
}

async function makePolicyAndLease(tabId = 10) {
  const policy = new MinPolicy({
    storage: createMemoryStorage(),
    ownExtensionId: OWN_EXT_ID,
  });
  const lease = await policy.createLease({
    session: "sess-1",
    tabId,
    clientSessionId: "client-1",
    ownerConnectionId: "conn-1",
    attachmentGeneration: "1",
    documentGeneration: "1",
  });
  return { policy, lease };
}

function makeSnapshot(overrides: Partial<SnapshotOutput> = {}): SnapshotOutput {
  return {
    tabId: 10,
    attachmentGeneration: "1",
    documentGeneration: "1",
    url: `${ORIGIN_A}/page`,
    urlTruncated: false,
    title: "Page",
    titleTruncated: false,
    nodeCount: 1,
    truncated: false,
    content: {
      origin: ORIGIN_A,
      boundary: "agy-untrusted-0123456789abcdef",
      content: '[@e1] button "Save"',
    },
    refs: [],
    ...overrides,
  };
}

function makeDialogCoordinator() {
  let active: DialogInfo | null = null;
  const listeners = new Set<(event: DialogOpeningEvent) => void>();
  const coordinator = {
    hasActiveDialog: vi.fn(() => active !== null),
    getActiveDialog: vi.fn(() =>
      active
        ? {
            tabId: 10,
            physicalAttachId: "phys-1",
            logicalAttachGen: "1",
            dialogGeneration: active.dialogGeneration,
            state: "open" as const,
            info: active,
            originatingOriginAllowed: true,
            openedSeq: 1,
          }
        : undefined,
    ),
    getDialogInfoForRequester: vi.fn(() => active),
    listActiveDialogsForRequester: vi.fn(() => (active ? [active] : [])),
    handleDialog: vi.fn(async () => {
      const prev = active;
      active = null;
      return {
        tabId: 10,
        dialogGeneration: prev?.dialogGeneration ?? "1",
        handled: true as const,
        accepted: true,
        followUpDialog: null,
      };
    }),
    waitForDialogState: vi.fn(async (_tabId: number, wantActive: boolean) =>
      wantActive ? active : null,
    ),
    subscribeDialogOpening: vi.fn((_tabId: number, listener: (event: DialogOpeningEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    onPhysicalAttach: vi.fn(),
    onPhysicalDetach: vi.fn(),
    adoptPersistedDialog: vi.fn(async () => undefined),
  } as unknown as DialogCoordinatorPort;

  return {
    coordinator,
    setActive(info: DialogInfo | null) {
      active = info;
    },
    fireOpening(info: DialogInfo) {
      active = info;
      const evt: DialogOpeningEvent = {
        tabId: 10,
        physicalAttachId: "phys-1",
        dialogGeneration: info.dialogGeneration,
        info,
        openedSeq: 1,
      };
      for (const listener of listeners) {
        listener(evt);
      }
    },
  };
}

function makeAttachmentCoordinator(getGen = () => "1", getPhys = () => "phys-1"): AttachmentCoordinatorPort {
  return {
    attachOnly: vi.fn(async () => ({
      attachmentGeneration: getGen()!,
      physicalAttachId: getPhys()!,
    })),
    ensureDialogObservable: vi.fn(async () => ({
      attachmentGeneration: getGen()!,
      physicalAttachId: getPhys()!,
    })),
    ensureFullyPrepared: vi.fn(async () => ({
      attachmentGeneration: getGen()!,
      physicalAttachId: getPhys()!,
    })),
    reserveLogicalGeneration: vi.fn(async () => undefined),
    commitLogicalGeneration: vi.fn(() => true),
    abortReservedGeneration: vi.fn(),
    registerUser: vi.fn((tabId: number, kind) => ({
      id: `tok-${Math.random()}`,
      tabId,
      kind,
      physicalAttachId: getPhys(),
      release: vi.fn(),
    })),
    countOtherUsers: vi.fn(() => 0),
    isRecoveryEligible: vi.fn(() => true),
    getReadiness: vi.fn(() => "fully_prepared" as const),
    getAttachmentGeneration: vi.fn(() => getGen()),
    getPhysicalAttachId: vi.fn(() => getPhys()),
    detachTab: vi.fn(async () => true),
    emergencyDetachAll: vi.fn(async () => {}),
  } as unknown as AttachmentCoordinatorPort;
}

function makeOperationContext(tabId: number, cdp: CdpPort, deadlineAtMs: number): OperationContext {
  const controller = new AbortController();
  return {
    tabId,
    physicalAttachId: "phys-1",
    getAttachmentGeneration: () => "1",
    scopedCdp: cdp,
    signal: controller.signal,
    progress: {
      phase: "confirmed",
      mutatingDispatched: true,
      decisiveDispatched: true,
      confirmed: true,
      witnessKind: "decisive_dispatched_or_settled",
      stepsCompleted: 1,
    },
    deadlineAtMs,
    trackRawOperation: (_label, factory) => factory(),
    isTerminated: () => false,
    assertActive: () => {},
    registerCleanup: vi.fn(),
    unregisterCleanup: vi.fn(),
  };
}

describe("M2 Triple Review #2 regression tests", () => {
  it("blocks snapshot capture with authority_changed when handoff is pending or isHandoffBlocked is true", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const captureSpy = vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [], publish: () => true }));

    const pendingRes = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: captureSpy },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        scheduler: {
          getRuntimeStateSnapshot: vi.fn(() => ({
            state: { ...IDLE_STATE, humanAuthority: "waiting_for_human" as const },
            execution: "idle" as const,
            activeDialogGeneration: null,
          })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["scheduler"]>,
        now: () => 1_000,
        cdp: cdp.port,
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
    });
    expect(pendingRes).toEqual({ snapshotSkippedReason: "authority_changed" });
    expect(captureSpy).not.toHaveBeenCalled();

    const blockedNoScheduler = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: captureSpy },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        isHandoffBlocked: () => true,
        now: () => 1_000,
        cdp: cdp.port,
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
    });
    expect(blockedNoScheduler).toEqual({ snapshotSkippedReason: "authority_changed" });
    expect(captureSpy).not.toHaveBeenCalled();
  });

  it("forwards caller abort after lane entry for both dialog and wait without calling publish()", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    const scheduler = createTabScheduler({
      cdp: cdp.port,
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      isPaused: () => false,
      isLeaseCurrent: () => true,
      getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
    });

    const publishSpy = vi.fn(() => true);
    let captureEntered!: () => void;
    let resolveCapture!: () => void;
    const captureGate = () =>
      new Promise<{ snapshot: SnapshotOutput; visibleRefs: []; publish: () => boolean }>((resolve) => {
        captureEntered();
        resolveCapture = () => resolve({ snapshot: makeSnapshot(), visibleRefs: [], publish: publishSpy });
      });

    // Dialog case
    const dialogAbort = new AbortController();
    const enteredDialog = new Promise<void>((r) => {
      captureEntered = r;
    });
    dialogs.setActive({
      dialogGeneration: "1",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "hi" },
      url: ORIGIN_A,
    });
    const dialogDeps = {
      policy,
      debuggerTransport: cdp.port,
      targetResolver: {
        captureSnapshot: vi.fn((_t, _d, _o, sig?: AbortSignal) => {
          sig?.addEventListener("abort", () => resolveCapture(), { once: true });
          return captureGate();
        }),
        getTabNavRevision: vi.fn(() => 0),
        hasFrameTree: vi.fn(() => true),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      tabScheduler: scheduler,
      tabsApi: { get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "T" })) },
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const dialogEnv = {
      v: 1,
      kind: "request",
      id: "d-abort",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    const dialogPromise = handleDialogCommand(
      dialogDeps,
      dialogEnv,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      dialogAbort.signal,
      Date.now() + 5_000,
    );
    await enteredDialog;
    dialogAbort.abort(new DOMException("Caller cancelled", "AbortError"));
    const dialogRes = await dialogPromise;
    expect(dialogRes.handled).toBe(true);
    expect(publishSpy).not.toHaveBeenCalled();

    // Wait case
    const waitAbort = new AbortController();
    const enteredWait = new Promise<void>((r) => {
      captureEntered = r;
    });
    const waitHandlers = createWaitHandlers({
      policy,
      cdp: cdp.port,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/ready`, title: "R" })),
      } as unknown as NonNullable<Parameters<typeof createWaitHandlers>[0]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: vi.fn((_t, _d, _o, sig?: AbortSignal) => {
          sig?.addEventListener("abort", () => resolveCapture(), { once: true });
          return captureGate();
        }),
        getTabNavRevision: vi.fn(() => 0),
      } as unknown as ActionTargetResolverPort,
      actionTarget: {} as Parameters<typeof createWaitHandlers>[0]["actionTarget"],
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: vi.fn(() => false),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["lifecycleTracker"],
      scheduler,
      now: () => Date.now(),
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const waitEnv: RequestEnvelope = {
      v: 1,
      kind: "request",
      id: "w-abort",
      clientSessionId: "client-1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: { tabId: 10, condition: { kind: "url", pattern: "/ready" }, includeSnapshot: true },
      },
    };
    const waitPromise = waitHandlers.wait(
      waitEnv,
      { tabId: 10, condition: { kind: "url", pattern: "/ready" }, includeSnapshot: true },
      lease,
      Date.now() + 5_000,
      waitAbort.signal,
    );
    await enteredWait;
    waitAbort.abort(new DOMException("Caller cancelled", "AbortError"));
    const waitRes = await waitPromise;
    expect(waitRes.satisfied).toBe(true);
    expect(waitRes.delta?.snapshotSkippedReason).toBe("capture_failed");
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("allows deferred publish after refreshFrameTree purges stale child refs, and rejects when a child frame without prior refs navigates", async () => {
    const { policy } = await makePolicyAndLease(10);
    const docGen = policy.getDocumentGeneration(10);
    let childFrameUrl = `${ORIGIN_A}/child-v1`;
    const cdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root", url: `${ORIGIN_A}/` },
            childFrames: [{ frame: { id: "child-1", parentId: "root", url: childFrameUrl } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/`, title: "Parent" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, frameId: "root", childIds: ["b1", "cb1"] },
            { nodeId: "b1", backendDOMNodeId: 200, role: { value: "button" }, name: { value: "RootBtn" }, frameId: "root" },
            { nodeId: "cb1", backendDOMNodeId: 201, role: { value: "button" }, name: { value: "ChildBtn" }, frameId: "child-1" },
          ],
        };
      }
      return {};
    });
    cdp.setAttached(10, "1");
    await policy.updateAttachmentGeneration(10, "1");

    const resolver = new TargetResolver({
      debuggerTransport: cdp.port,
      policy,
      storage: createMemoryStorage(),
      redactor: defaultRedactor,
    });

    // Seed prior refs including child-1
    await resolver.captureSnapshot(10, docGen, { compact: true });
    // Now change child-1 URL so refreshFrameTree() purges stale prior child refs at start of next capture.
    childFrameUrl = `${ORIGIN_A}/child-v2`;
    const afterPurge = await resolver.captureSnapshot(10, docGen, {
      compact: true,
      deferPublish: true,
    });
    expect(afterPurge.publish!()).toBe(true);

    // Part (b): child frame with NO prior refs navigates after captureSnapshot returns (e.g. during post-capture tabs.get)
    const { policy: p2 } = await makePolicyAndLease(20);
    const docGen2 = p2.getDocumentGeneration(20);
    const cdp2 = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return {
          frameTree: {
            frame: { id: "root2", url: `${ORIGIN_A}/` },
            childFrames: [{ frame: { id: "child-empty", parentId: "root2", url: `${ORIGIN_A}/empty-v1` } }],
          },
        };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/`, title: "Parent2" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, frameId: "root2", childIds: ["b1"] },
            { nodeId: "b1", backendDOMNodeId: 200, role: { value: "button" }, name: { value: "RootBtn" }, frameId: "root2" },
          ],
        };
      }
      return {};
    });
    cdp2.setAttached(20, "1");
    await p2.updateAttachmentGeneration(20, "1");
    const resolver2 = new TargetResolver({
      debuggerTransport: cdp2.port,
      policy: p2,
      storage: createMemoryStorage(),
      redactor: defaultRedactor,
    });
    const deferred2 = await resolver2.captureSnapshot(20, docGen2, {
      compact: true,
      deferPublish: true,
    });
    cdp2.emitEvent({ tabId: 20 }, "Page.frameNavigated", {
      frame: { id: "child-empty", parentId: "root2", url: `${ORIGIN_A}/empty-v2`, loaderId: "L2" },
    });
    expect(deferred2.publish!()).toBe(false);
  });

  it("caps never-resolving quiet-DOM settle with host-side timer, guards non-finite values, and prefers isolated world", async () => {
    const hangingCdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 77 };
      }
      return new Promise(() => {});
    });
    const start = Date.now();
    const res = await waitForDomQuiet({
      tabId: 10,
      cdp: hangingCdp.port,
      attachmentGeneration: "1",
      frameId: "root",
      signal: new AbortController().signal,
      remainingMs: 300,
      config: { quietMs: Number.NaN, maxSettleMs: 50 },
    });
    const elapsed = Date.now() - start;
    expect(res).toEqual({ settled: false });
    expect(elapsed).toBeLessThan(1_000);

    const evalCall = hangingCdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(evalCall?.params?.contextId).toBe(77);
    expect(String(evalCall?.params?.expression)).not.toContain("NaN");
    expect(String(evalCall?.params?.expression)).not.toContain("Infinity");

    // Fallback cleanly when isolated world creation throws.
    const fallbackCdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.createIsolatedWorld") {
        throw new Error("unsupported");
      }
      return { result: { value: { settled: true } } };
    });
    const fbRes = await waitForDomQuiet({
      tabId: 10,
      cdp: fallbackCdp.port,
      attachmentGeneration: "1",
      frameId: "root",
      signal: new AbortController().signal,
      remainingMs: 500,
      config: { quietMs: Number.POSITIVE_INFINITY, maxSettleMs: 50 },
    });
    expect(fbRes).toEqual({ settled: true });
    const fbEval = fallbackCdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(fbEval?.params?.contextId).toBeUndefined();
    expect(String(fbEval?.params?.expression)).not.toContain("Infinity");
  });

  it("handles unsatisfied dialog wait timeout without dialog_active, and pre-existing dialog as dialog_active", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");

    const waitHandlers = createWaitHandlers({
      policy,
      cdp: cdp.port,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "T" })),
      } as unknown as NonNullable<Parameters<typeof createWaitHandlers>[0]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [], publish: () => true })),
        getTabNavRevision: vi.fn(() => 0),
      } as unknown as ActionTargetResolverPort,
      actionTarget: {} as Parameters<typeof createWaitHandlers>[0]["actionTarget"],
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: vi.fn(() => false),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["lifecycleTracker"],
      scheduler: {
        getExecutionState: vi.fn(() => "idle"),
        getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        runNormalLane: vi.fn(async (_t, _l, dl, _s, op) => op(makeOperationContext(10, cdp.port, dl))),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["scheduler"],
      now: () => Date.now(),
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    (dialogs.coordinator.waitForDialogState as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (_t, _a, sig: AbortSignal) =>
        new Promise((_resolve, reject) => {
          sig.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        }),
    );

    const env: RequestEnvelope = {
      v: 1,
      kind: "request",
      id: "w-dlg",
      clientSessionId: "client-1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: { tabId: 10, condition: { kind: "dialog", active: true }, includeSnapshot: true },
      },
    };
    const timeoutRes = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "dialog", active: true }, timeoutMs: 25, includeSnapshot: true },
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
    );
    expect(timeoutRes.satisfied).toBe(false);
    expect(timeoutRes.delta?.snapshotSkippedReason).toBeUndefined();

    // Already-active dialog pre-check on non-dialog wait reports dialog_active
    dialogs.setActive({
      dialogGeneration: "4",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "dlg" },
      url: ORIGIN_A,
    });
    const preCheckRes = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "url", pattern: "/x" }, includeSnapshot: true },
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
    );
    expect(preCheckRes.satisfied).toBe(false);
    expect(preCheckRes.delta?.snapshotSkippedReason).toBe("dialog_active");
  });

  it("counts wait matchedValue in response budget and continues capture on caller signal when waitController times out", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const publishSpy = vi.fn(() => true);

    const largeMatch = "x".repeat(40_960 - 500);
    const waitHandlers = createWaitHandlers({
      policy,
      cdp: cdp.port,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/${largeMatch}`, title: "T" })),
      } as unknown as NonNullable<Parameters<typeof createWaitHandlers>[0]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: vi.fn(async () => ({
          snapshot: makeSnapshot({
            content: { origin: ORIGIN_A, boundary: "b", content: "y".repeat(600) },
          }),
          visibleRefs: [],
          publish: publishSpy,
        })),
        getTabNavRevision: vi.fn(() => 0),
      } as unknown as ActionTargetResolverPort,
      actionTarget: {} as Parameters<typeof createWaitHandlers>[0]["actionTarget"],
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: vi.fn(() => false),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["lifecycleTracker"],
      scheduler: {
        getExecutionState: vi.fn(() => "idle"),
        getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        runNormalLane: vi.fn(async (_t, _l, dl, _s, op) => op(makeOperationContext(10, cdp.port, dl))),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["scheduler"],
      now: () => Date.now(),
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const env: RequestEnvelope = {
      v: 1,
      kind: "request",
      id: "w-budget",
      clientSessionId: "client-1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: { tabId: 10, condition: { kind: "url", pattern: "xxx" }, includeSnapshot: true },
      },
    };
    const res = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "url", pattern: "xxx" }, timeoutMs: 20, includeSnapshot: true },
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(res.delta?.snapshotSkippedReason).toBe("output_budget_exceeded");
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("succeeds on post-dialog capture when draining lane frees within DIALOG_LANE_WAIT_MS and re-reads delayed followUpDialog", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const scheduler = createTabScheduler({
      cdp: cdp.port,
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      isPaused: () => false,
      isLeaseCurrent: () => true,
      getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
    });

    const delayedFollowUp: DialogInfo = {
      dialogGeneration: "9",
      dialogType: "confirm",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "delayed" },
      url: ORIGIN_A,
    };

    const sharedDeps = {
      policy,
      debuggerTransport: cdp.port,
      targetResolver: {
        captureSnapshot: vi.fn(async () => {
          dialogs.fireOpening(delayedFollowUp);
          return { snapshot: makeSnapshot(), visibleRefs: [], publish: () => true };
        }),
        getTabNavRevision: vi.fn(() => 0),
        hasFrameTree: vi.fn(() => true),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      tabScheduler: scheduler,
      tabsApi: { get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "T" })) },
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const dialogEnv = {
      v: 1,
      kind: "request",
      id: "d-drain",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    let releaseLane!: () => void;
    let entered!: () => void;
    const laneReady = new Promise<void>((r) => {
      entered = r;
    });
    const holder = scheduler.runNormalLane(
      10,
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        entered();
        await new Promise<void>((r) => {
          releaseLane = r;
        });
      },
    );
    await laneReady;
    dialogs.setActive({
      dialogGeneration: "1",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "hi" },
      url: ORIGIN_A,
    });
    setTimeout(() => releaseLane(), 40);

    const delayedRes = await handleDialogCommand(
      sharedDeps,
      dialogEnv,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    await holder;
    expect(delayedRes.handled).toBe(true);
    expect(delayedRes.delta.snapshotSkippedReason).toBe("dialog_active");
    expect(delayedRes.delta.dialog?.dialogGeneration).toBe("9");
  });

  it("keeps unresolved raw CDP tracked in draining on real TabScheduler without failing confirmed action", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const scheduler = createTabScheduler({
      cdp: cdp.port,
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      isPaused: () => false,
      isLeaseCurrent: () => true,
      getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
    });

    let resolveRaw!: () => void;
    const runPromise = scheduler.runNormalLane(
      10,
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      async (ctx) => {
        ctx.progress.mutatingDispatched = true;
        ctx.progress.decisiveDispatched = true;
        ctx.progress.confirmed = true;
        ctx.progress.phase = "confirmed";
        // Fire an unresolved raw CDP operation inside the lane.
        void ctx.trackRawOperation("snapshot.hung", () => new Promise<void>((r) => {
          resolveRaw = r;
        }), { kind: "cdp" });
        return await buildPostActionDelta(
          {
            policy,
            targetResolver: {
              captureSnapshot: vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [], publish: () => true })),
              getTabNavRevision: vi.fn(() => 0),
            } as unknown as ActionTargetResolverPort,
            actionTarget: {
              getFocusedRef: vi.fn(async () => null),
            } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
            attachmentCoordinator: attach,
            dialogCoordinator: dialogs.coordinator,
            scheduler,
            snapshotSettleConfig: { maxSettleMs: 0 },
          },
          ctx,
          lease,
          { clientSessionId: "client-1" },
          { url: `${ORIGIN_A}/`, title: "T" },
          "Clicked",
          { includeSnapshot: true },
        );
      },
    );

    const delta = await runPromise;
    expect(delta.summary).toBe("Clicked");
    expect(scheduler.getExecutionState(10)).toBe("draining");
    resolveRaw();
    await vi.waitFor(() => {
      expect(scheduler.getExecutionState(10)).toBe("idle");
    });
  });

  it("skips publish with authority_changed when lease takeover invalidates isLeaseCurrent", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    let leaseValid = true;
    policy.isLeaseCurrent = vi.fn(() => leaseValid);
    const publishSpy = vi.fn(() => true);

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(async () => {
            leaseValid = false;
            return { snapshot: makeSnapshot(), visibleRefs: [], publish: publishSpy };
          }),
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => 1_000,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
    });
    expect(outcome).toEqual({ snapshotSkippedReason: "authority_changed" });
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("refreshes ref boxes when screenshot cache-hit returns compact refs without boundingBox", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const refreshSpy = vi.fn(async (_t, _d, refs) =>
      refs.map((r: Record<string, unknown>) => ({
        ...r,
        boundingBox: { x: 1, y: 2, width: 30, height: 20 },
      })),
    );
    const cdp = makeFakeCdpPort(async () => ({
      cssVisualViewport: { pageX: 0, pageY: 0, zoom: 1 },
      cssContentSize: { width: 800, height: 600 },
    }));
    cdp.setAttached(10, "1");
    const guards: ScreenshotGuardContext = {
      deps: {
        policy,
        debuggerTransport: cdp.port,
        targetResolver: {
          getVisibleRefs: vi.fn(() => []),
          captureSnapshot: vi.fn(async () => ({
            snapshot: makeSnapshot(),
            visibleRefs: [
              {
                ref: "@e1",
                role: "button",
                name: "Save",
                frameId: "root",
                sessionId: null,
                sessionIncarnation: 1,
                origin: ORIGIN_A,
                backendNodeId: 1,
                nodeId: 1,
                documentGeneration: "1",
                attachmentGeneration: "1",
              },
            ],
          })),
          refreshRefBoxes: refreshSpy,
          getProtectedObservationRevision: vi.fn(() => 0),
          getTabNavRevision: vi.fn(() => 0),
          hasExplicitlyBlockedFrames: vi.fn(() => false),
          hasProtectedFrames: vi.fn(() => false),
        },
        isEffectivelyPaused: () => false,
        assertMutationAllowed: vi.fn(),
        now: () => 1_000,
      } as unknown as ReadHandlerDeps,
      tabId: 10,
      token: policy.makeOwnershipToken(lease),
      startDocGen: "1",
      startNavRev: 0,
      startProtectedObsRev: 0,
      isExplicitlyBlocked: () => false,
    };
    const lifecycle = {
      cdpPendingOnTab: false,
      ownedAttachmentGen: "1",
    } as unknown as ScreenshotLifecycle;

    const prepared = await prepareScreenshotAnnotations(
      guards,
      lifecycle,
      "1",
      new AbortController().signal,
      cdp.port,
    );
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(prepared.annotations).toHaveLength(1);
    expect(prepared.annotations[0]?.width).toBe(30);
  });

  it("rejects non-boolean compact in handleSnapshot and reports capture_failed when navigate lacks coordinators", async () => {
    await expect(
      handleSnapshot(
        {} as ReadHandlerDeps,
        {
          v: 1,
          kind: "request",
          id: "s-1",
          clientSessionId: "c1",
          deadlineMs: 5_000,
          command: { tool: "browser_snapshot", params: { tabId: 10, compact: true } },
        },
        { tabId: 10, compact: "yes" as unknown as boolean },
        new AbortController().signal,
      ),
    ).rejects.toThrow(PolicyError);

    const { policy, lease } = await makePolicyAndLease(10);
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const updatedListeners = new Set<(tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void>();
    const navDeps = {
      policy,
      debuggerTransport: cdp.port,
      targetResolver: {
        onDocumentNavigated: vi.fn(),
        hasFrameTree: vi.fn(() => true),
      },
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/next`, title: "Next" })),
        update: vi.fn(async () => {
          const tab = { id: 10, url: `${ORIGIN_A}/next`, title: "Next", status: "complete" } as chrome.tabs.Tab;
          queueMicrotask(() => {
            for (const listener of updatedListeners) {
              listener(10, { url: `${ORIGIN_A}/next`, status: "complete" }, tab);
            }
          });
          return tab;
        }),
        onUpdated: {
          addListener: vi.fn((fn) => updatedListeners.add(fn)),
          removeListener: vi.fn((fn) => updatedListeners.delete(fn)),
        },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      navigatingTabs: new Set<number>(),
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const navEnv = {
      v: 1,
      kind: "request",
      id: "nav-1",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_navigate",
        params: { tabId: 10, action: "goto", url: `${ORIGIN_A}/next`, includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    const navRes = await handleNavigateCommand(
      navDeps,
      navEnv,
      { tabId: 10, action: "goto", url: `${ORIGIN_A}/next`, waitUntil: "commit", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    expect(navRes.delta.snapshotSkippedReason).toBe("capture_failed");
  });

  it("rechecks escaped UTF-8 serialized byte budget after changedFrames and redaction and keeps refs consistent", async () => {
    const { policy } = await makePolicyAndLease(10);
    const docGen = policy.getDocumentGeneration(10);
    const secretVal = "sk-proj-1234567890abcdef1234567890abcdef";
    const nodes = Array.from({ length: 12 }, (_, i) => ({
      nodeId: `n-${i}`,
      backendDOMNodeId: 400 + i,
      role: { value: "button" },
      name: { value: `Item ${i} ${secretVal}` },
      frameId: "root",
    }));
    const cdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/`, title: "T" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            { nodeId: "r", role: { value: "RootWebArea" }, frameId: "root", childIds: nodes.map((n) => n.nodeId) },
            ...nodes,
          ],
        };
      }
      return {};
    });
    cdp.setAttached(10, "1");
    await policy.updateAttachmentGeneration(10, "1");

    const expandingRedactor = {
      ...defaultRedactor,
      redactText: (t: string) => t.replaceAll(secretVal, "[REDACTED_BY_POLICY_EXPANSION_TEST_TOKEN_1234567890]"),
      redactUntrusted: (c: SnapshotOutput["content"]) => ({
        ...c,
        content: c.content.replaceAll(secretVal, "[REDACTED_BY_POLICY_EXPANSION_TEST_TOKEN_1234567890]"),
      }),
    };
    const resolver = new TargetResolver({
      debuggerTransport: cdp.port,
      policy,
      storage: createMemoryStorage(),
      redactor: expandingRedactor,
    });

    const maxBytes = 400;
    const res = await resolver.captureSnapshot(10, docGen, {
      compact: true,
      maxNodes: INLINE_SNAPSHOT_MAX_NODES,
      maxSerializedContentBytes: maxBytes,
    });
    const innerBytes = Buffer.byteLength(
      JSON.stringify(res.snapshot.content.content).slice(1, -1),
      "utf8",
    );
    expect(res.snapshot.truncated).toBe(true);
    expect(innerBytes).toBeLessThanOrEqual(maxBytes);
    const refLines = res.snapshot.content.content
      .split("\n")
      .filter((line) => line.includes("[@e"));
    expect(refLines.length).toBe(res.visibleRefs.length);
  });

  it("returns promptly without publishing when tabsApi.get hangs at the read-authority fence", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const captureSpy = vi.fn(async () => ({
      snapshot: makeSnapshot(),
      visibleRefs: [],
      publish: () => true,
    }));

    const nowMs = Date.now();
    const start = Date.now();
    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(() => new Promise<chrome.tabs.Tab>(() => {})),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: { captureSnapshot: captureSpy },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => Date.now(),
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      // 760 ms >= MIN_INLINE_SNAPSHOT_DEADLINE_MS (750), leaving ~260 ms after DEADLINE_RESERVE_MS (500).
      deadlineAtMs: nowMs + 760,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
    });
    const elapsed = Date.now() - start;
    expect(outcome).toEqual({ snapshotSkippedReason: "deadline_insufficient" });
    expect(captureSpy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1_000);
  });

  it("looks up missing root frameId via Page.getFrameTree before Page.createIsolatedWorld and falls back cleanly on error", async () => {
    const lookupCdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root-from-tree" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 101 };
      }
      return { result: { value: { settled: true } } };
    });

    const okRes = await waitForDomQuiet({
      tabId: 10,
      cdp: lookupCdp.port,
      attachmentGeneration: "1",
      frameId: undefined,
      signal: new AbortController().signal,
      remainingMs: 500,
      config: { quietMs: 20, maxSettleMs: 100 },
    });
    expect(okRes).toEqual({ settled: true });
    expect(lookupCdp.calls.map((c) => c.method)).toEqual([
      "Page.getFrameTree",
      "Page.createIsolatedWorld",
      "Runtime.evaluate",
    ]);
    expect(lookupCdp.calls[1]?.params?.frameId).toBe("root-from-tree");
    expect(lookupCdp.calls[2]?.params?.contextId).toBe(101);

    const failLookupCdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        throw new Error("frame tree unavailable");
      }
      return { result: { value: { settled: true } } };
    });

    const fbRes = await waitForDomQuiet({
      tabId: 10,
      cdp: failLookupCdp.port,
      attachmentGeneration: "1",
      frameId: undefined,
      signal: new AbortController().signal,
      remainingMs: 500,
      config: { quietMs: 20, maxSettleMs: 100 },
    });
    expect(fbRes).toEqual({ settled: true });
    expect(failLookupCdp.calls.map((c) => c.method)).toEqual([
      "Page.getFrameTree",
      "Runtime.evaluate",
    ]);
    expect(failLookupCdp.calls[1]?.params?.contextId).toBeUndefined();
  });

  it("rebuilds browser_dialog summary with 'follow-up dialog opened' when a delayed follow-up dialog appears", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const scheduler = createTabScheduler({
      cdp: cdp.port,
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      isPaused: () => false,
      isLeaseCurrent: () => true,
      getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
    });

    const followUp: DialogInfo = {
      dialogGeneration: "12",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "follow-up" },
      url: ORIGIN_A,
    };
    dialogs.setActive({
      dialogGeneration: "1",
      dialogType: "confirm",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "initial" },
      url: ORIGIN_A,
    });

    const sharedDeps = {
      policy,
      debuggerTransport: cdp.port,
      targetResolver: {
        captureSnapshot: vi.fn(async () => {
          dialogs.fireOpening(followUp);
          return { snapshot: makeSnapshot(), visibleRefs: [], publish: () => true };
        }),
        getTabNavRevision: vi.fn(() => 0),
        hasFrameTree: vi.fn(() => true),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      tabScheduler: scheduler,
      tabsApi: { get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "T" })) },
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const dialogEnv = {
      v: 1,
      kind: "request",
      id: "d-summary",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    const res = await handleDialogCommand(
      sharedDeps,
      dialogEnv,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    expect(res.delta.dialog?.dialogGeneration).toBe("12");
    expect(res.delta.summary).toContain("follow-up dialog opened");
    expect(res.delta.snapshotSkippedReason).toBe("dialog_active");
  });

  it("does not call tabsApi.get again after capturePostActionSnapshot publishes on browser_wait with includeSnapshot", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");

    const tabsGet = vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/ready`, title: "Ready" }));
    let callsAtPublish = -1;
    const publishSpy = vi.fn(() => {
      callsAtPublish = tabsGet.mock.calls.length;
      return true;
    });

    const waitHandlers = createWaitHandlers({
      policy,
      cdp: cdp.port,
      tabsApi: {
        get: tabsGet,
      } as unknown as NonNullable<Parameters<typeof createWaitHandlers>[0]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: vi.fn(async () => ({
          snapshot: makeSnapshot({ url: `${ORIGIN_A}/ready`, title: "Ready" }),
          visibleRefs: [],
          publish: publishSpy,
        })),
        getTabNavRevision: vi.fn(() => 0),
      } as unknown as ActionTargetResolverPort,
      actionTarget: {} as Parameters<typeof createWaitHandlers>[0]["actionTarget"],
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: vi.fn(() => false),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["lifecycleTracker"],
      scheduler: {
        getExecutionState: vi.fn(() => "idle"),
        getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        runNormalLane: vi.fn(async (_t, _l, dl, _s, op) => op(makeOperationContext(10, cdp.port, dl))),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["scheduler"],
      now: () => Date.now(),
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const env: RequestEnvelope = {
      v: 1,
      kind: "request",
      id: "w-no-second-get",
      clientSessionId: "client-1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: { tabId: 10, condition: { kind: "url", pattern: "/ready" }, includeSnapshot: true },
      },
    };
    const res = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "url", pattern: "/ready" }, includeSnapshot: true },
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(callsAtPublish).toBeGreaterThan(0);
    expect(tabsGet.mock.calls.length).toBe(callsAtPublish);
  });
});

describe("OPT-3 safe navigation auto-follow", () => {
  it("follows a fresh top-frame navigation in 1 call and preserves urlTruncated/titleTruncated on ActionDelta", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    let navPending = true;
    let loaderId = "loader-1";
    let navRev = 1;
    const preDocGen = policy.getDocumentGeneration(10);

    const publishSpy = vi.fn(() => true);
    const captureSpy = vi.fn(async (_tabId: number, docGen: string) => ({
      snapshot: makeSnapshot({
        documentGeneration: docGen,
        url: `${ORIGIN_A}/next`,
        urlTruncated: true,
        title: "Next Page",
        titleTruncated: true,
      }),
      visibleRefs: [],
      publish: publishSpy,
    }));

    const lifecycleTracker = {
      hasUnresolvedNavigation: vi.fn(() => navPending),
      getCurrentLoaderId: vi.fn(() => loaderId),
      waitForLoadState: vi.fn(async () => {
        await policy.bumpDocumentGeneration(10);
        loaderId = "loader-2";
        navRev = 2;
        navPending = false;
        return { satisfied: true, loaderId: "loader-2" };
      }),
    };

    const delta = await buildPostActionDelta(
      {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/next`, title: "Next Page" })),
        } as unknown as NonNullable<Parameters<typeof buildPostActionDelta>[0]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: captureSpy,
          getTabNavRevision: vi.fn(() => navRev),
        } as unknown as ActionTargetResolverPort,
        actionTarget: {
          getFocusedRef: vi.fn(async () => "@e1"),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: lifecycleTracker as unknown as Parameters<typeof buildPostActionDelta>[0]["lifecycleTracker"],
        scheduler: {
          getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["scheduler"],
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      makeOperationContext(10, cdp.port, Date.now() + 5_000),
      lease,
      { clientSessionId: "client-1" },
      { url: `${ORIGIN_A}/start`, title: "Start" },
      "Clicked (left)",
      {
        includeSnapshot: true,
        allowNavigationFollow: true,
        preActionNavState: {
          loaderId: "loader-1",
          docGen: preDocGen,
          navRev: 1,
          dispatchTs: Date.now(),
        },
      },
    );

    expect(lifecycleTracker.waitForLoadState).toHaveBeenCalledTimes(1);
    expect(delta.snapshot?.url).toBe(`${ORIGIN_A}/next`);
    expect(delta.url).toBe(`${ORIGIN_A}/next`);
    expect(delta.urlTruncated).toBe(true);
    expect(delta.title).toBe("Next Page");
    expect(delta.titleTruncated).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects stale pre-dispatch load milestones and slow >1.8s loads as navigation_pending", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");
    const preDocGen = policy.getDocumentGeneration(10);
    const captureSpy = vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [], publish: () => true }));

    // Stale load milestone (same loaderId, docGen, navRev) -> navigation_pending
    const staleRes = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: captureSpy, getTabNavRevision: () => 1 },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => true,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn(async () => ({ satisfied: true, loaderId: "loader-1" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/start`,
      title: "Start",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });
    expect(staleRes).toEqual({ snapshotSkippedReason: "navigation_pending" });
    expect(captureSpy).not.toHaveBeenCalled();

    // Slow >1.8s load -> aborts around 1,800ms with navigation_pending
    const start = Date.now();
    const slowRes = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: captureSpy, getTabNavRevision: () => 1 },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => true,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn(
            (_tabId: number, _state: string, signal: AbortSignal) =>
              new Promise((resolve) => {
                signal.addEventListener("abort", () => resolve({ satisfied: false, loaderId: "loader-1" }), { once: true });
              }),
          ),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/start`,
      title: "Start",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });
    expect(slowRes).toEqual({ snapshotSkippedReason: "navigation_pending" });
    expect(Date.now() - start).toBeLessThan(2_600);
  });

  it("falls back to capturing the idle page on download/204 aborted navigation", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");
    const preDocGen = policy.getDocumentGeneration(10);
    let navPending = true;
    const publishSpy = vi.fn(() => true);

    const res = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(async () => ({
            snapshot: makeSnapshot({ documentGeneration: preDocGen }),
            visibleRefs: [],
            publish: publishSpy,
          })),
          getTabNavRevision: () => 1,
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => navPending,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn(async () => {
            navPending = false;
            return { satisfied: false, loaderId: "loader-1" };
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/page`,
      title: "Page",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });

    expect("snapshot" in res).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("returns idle_fallback and recaptures when fresh load satisfies with no unresolved nav and unchanged docGen", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");
    const preDocGen = policy.getDocumentGeneration(10);
    let navPending = true;
    const publishSpy = vi.fn(() => true);
    const captureSpy = vi.fn(async () => ({
      snapshot: makeSnapshot({ documentGeneration: preDocGen }),
      visibleRefs: [],
      publish: publishSpy,
    }));

    const res = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: {
          captureSnapshot: captureSpy,
          getTabNavRevision: () => 1,
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => navPending,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn(async () => {
            navPending = false;
            return { satisfied: true, loaderId: "loader-1" };
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/page`,
      title: "Page",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });

    expect("snapshot" in res).toBe(true);
    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("exits immediately on handoff/pause and onload dialog during follow", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const preDocGen = policy.getDocumentGeneration(10);

    // Pause during follow
    let paused = false;
    const t0 = Date.now();
    const pauseRes = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: vi.fn(), getTabNavRevision: () => 1 },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        isPaused: () => paused,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => true,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn((_t, _s, signal: AbortSignal) => {
            setTimeout(() => {
              paused = true;
            }, 15);
            return new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve({ satisfied: false, loaderId: "loader-1" }), { once: true });
            });
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });
    expect(pauseRes).toEqual({ snapshotSkippedReason: "authority_changed" });
    expect(Date.now() - t0).toBeLessThan(800);
    paused = false;

    // onload dialog during follow
    const t1 = Date.now();
    const dlgRes = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: { captureSnapshot: vi.fn(), getTabNavRevision: () => 1 },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => true,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn((_t, _s, signal: AbortSignal) => {
            setTimeout(() => {
              dialogs.fireOpening({
                dialogGeneration: "9",
                dialogType: "alert",
                hasBrowserHandler: false,
                message: { origin: ORIGIN_A, boundary: "b", content: "onload" },
                url: ORIGIN_A,
              });
            }, 15);
            return new Promise((resolve) => {
              signal.addEventListener("abort", () => resolve({ satisfied: false, loaderId: "loader-1" }), { once: true });
            });
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/`,
      title: "T",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });
    expect(dlgRes).toEqual({ snapshotSkippedReason: "dialog_active" });
    expect(Date.now() - t1).toBeLessThan(800);
  });

  it("never leaks blocked destination url/title on blocked_origin and skips getFocusedRef", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const getFocusedRef = vi.fn(async () => "@e1");
    const tabsGet = vi.fn(async () => ({
      id: 10,
      url: "chrome://settings/passwords",
      title: "Secret Chrome Settings",
    }));

    const delta = await buildPostActionDelta(
      {
        policy,
        tabsApi: { get: tabsGet } as unknown as NonNullable<Parameters<typeof buildPostActionDelta>[0]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(),
          getTabNavRevision: vi.fn(() => 0),
        } as unknown as ActionTargetResolverPort,
        actionTarget: { getFocusedRef } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        scheduler: {
          getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["scheduler"],
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      makeOperationContext(10, cdp.port, Date.now() + 5_000),
      lease,
      { clientSessionId: "client-1" },
      { url: `${ORIGIN_A}/allowed`, title: "Allowed Start" },
      "Clicked (left)",
      { includeSnapshot: true, allowNavigationFollow: true },
    );

    expect(delta.snapshotSkippedReason).toBe("blocked_origin");
    expect(delta.url).toBe(`${ORIGIN_A}/allowed`);
    expect(delta.title).toBe("Allowed Start");
    expect(getFocusedRef).not.toHaveBeenCalled();
  });

  it("auto-follows navigation triggered by browser_dialog accept", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");
    const scheduler = createTabScheduler({
      cdp: cdp.port,
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      isPaused: () => false,
      isLeaseCurrent: () => true,
      getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
    });

    dialogs.setActive({
      dialogGeneration: "1",
      dialogType: "confirm",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "Leave page?" },
      url: `${ORIGIN_A}/form`,
    });
    let navPending = false;
    let loaderId = "loader-1";
    let navRev = 1;
    (dialogs.coordinator.handleDialog as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      dialogs.setActive(null);
      navPending = true;
      return { tabId: 10, dialogGeneration: "1", handled: true, accepted: true, followUpDialog: null };
    });

    const dialogDeps = {
      policy,
      debuggerTransport: cdp.port,
      targetResolver: {
        captureSnapshot: vi.fn(async (_t: number, docGen: string) => ({
          snapshot: makeSnapshot({
            documentGeneration: docGen,
            url: `${ORIGIN_A}/after-accept`,
            urlTruncated: true,
            title: "After Accept",
            titleTruncated: true,
          }),
          visibleRefs: [],
          publish: () => true,
        })),
        getTabNavRevision: vi.fn(() => navRev),
        hasFrameTree: vi.fn(() => true),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: () => navPending,
        getCurrentLoaderId: () => loaderId,
        waitForLoadState: vi.fn(async () => {
          await policy.bumpDocumentGeneration(10);
          loaderId = "loader-2";
          navRev = 2;
          navPending = false;
          return { satisfied: true, loaderId: "loader-2" };
        }),
      },
      tabScheduler: scheduler,
      tabsApi: { get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/after-accept`, title: "After Accept" })) },
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const env = {
      v: 1,
      kind: "request",
      id: "d-follow",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    const res = await handleDialogCommand(
      dialogDeps,
      env,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    expect(res.delta.snapshot?.url).toBe(`${ORIGIN_A}/after-accept`);
    expect(res.delta.urlTruncated).toBe(true);
    expect(res.delta.titleTruncated).toBe(true);
  });

  it("real createLifecycleTracker: Page.frameStoppedLoading-only 204/download falls back fast to idle", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    let clock = 1_000;
    const tracker = createLifecycleTracker({ cdp: cdp.port, now: () => clock });
    tracker.setTopFrameId(10, "top-1");
    // Prior committed & loaded document at t=1_000
    cdp.emitEvent({ tabId: 10 }, "Page.frameNavigated", {
      frame: { id: "top-1", loaderId: "loader-1" },
    });
    cdp.emitEvent({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "top-1",
      loaderId: "loader-1",
      name: "load",
    });

    clock = 1_500;
    const preDocGen = policy.getDocumentGeneration(10);
    // Download / 204 nav starts at t=1_500, then Chrome sends ONLY Page.frameStoppedLoading (no onErrorOccurred)
    cdp.emitEvent({ tabId: 10 }, "Page.frameStartedLoading", { frameId: "top-1" });
    setTimeout(() => {
      clock = 1_520;
      cdp.emitEvent({ tabId: 10 }, "Page.frameStoppedLoading", { frameId: "top-1" });
    }, 20);

    const publishSpy = vi.fn(() => true);
    const t0 = Date.now();
    const res = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(async () => ({
            snapshot: makeSnapshot({ documentGeneration: preDocGen }),
            visibleRefs: [],
            publish: publishSpy,
          })),
          getTabNavRevision: () => 1,
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: tracker,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/page`,
      title: "Page",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: 1_500 },
    });
    tracker.dispose();

    expect("snapshot" in res).toBe(true);
    expect(publishSpy).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(800);
  });

  it("real createLifecycleTracker: ignores mismatched ERR_ABORTED and follows commit-before-delta", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    let beforeNavListener: ((d: { tabId: number; frameId: number; url: string }) => void) | undefined;
    let errorListener: ((d: { tabId: number; frameId: number; url?: string; error: string }) => void) | undefined;
    const tracker = createLifecycleTracker({
      cdp: cdp.port,
      webNavigation: {
        onBeforeNavigate: {
          addListener: (fn) => {
            beforeNavListener = fn;
          },
          removeListener: () => {},
        },
        onErrorOccurred: {
          addListener: (fn) => {
            errorListener = fn;
          },
          removeListener: () => {},
        },
      },
    });
    tracker.setTopFrameId(10, "top-1");
    cdp.emitEvent({ tabId: 10 }, "Page.frameNavigated", {
      frame: { id: "top-1", loaderId: "loader-1" },
    });
    cdp.emitEvent({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "top-1",
      loaderId: "loader-1",
      name: "load",
    });

    const preDocGen = policy.getDocumentGeneration(10);
    const dispatchTs = Date.now();
    // Simulate navigation committing BEFORE capturePostActionSnapshot starts (commit-before-delta)
    beforeNavListener?.({ tabId: 10, frameId: 0, url: `${ORIGIN_A}/next` });
    cdp.emitEvent({ tabId: 10 }, "Page.frameStartedLoading", { frameId: "top-1" });
    // Mismatched ERR_ABORTED for a different URL must NOT cancel the pending navigation
    errorListener?.({
      tabId: 10,
      frameId: 0,
      url: `${ORIGIN_A}/unrelated-prefetch`,
      error: "net::ERR_ABORTED",
    });
    expect(tracker.hasUnresolvedNavigation(10)).toBe(true);

    let navRev = 1;
    // Commit loader-2 before load arrives
    await policy.bumpDocumentGeneration(10);
    navRev = 2;
    cdp.emitEvent({ tabId: 10 }, "Page.frameNavigated", {
      frame: { id: "top-1", loaderId: "loader-2" },
    });
    setTimeout(() => {
      cdp.emitEvent({ tabId: 10 }, "Page.lifecycleEvent", {
        frameId: "top-1",
        loaderId: "loader-2",
        name: "load",
      });
    }, 25);

    const nextDocGen = policy.getDocumentGeneration(10);
    const publishSpy = vi.fn(() => true);
    const res = await capturePostActionSnapshot({
      deps: {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(async (_t, docGen) => ({
            snapshot: makeSnapshot({ documentGeneration: docGen, url: `${ORIGIN_A}/next`, title: "Next" }),
            visibleRefs: [],
            publish: publishSpy,
          })),
          getTabNavRevision: () => navRev,
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: tracker,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/page`,
      title: "Page",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs },
    });
    tracker.dispose();

    expect("snapshot" in res).toBe(true);
    if ("snapshot" in res) {
      expect(res.snapshot.documentGeneration).toBe(nextDocGen);
      expect(res.snapshot.url).toBe(`${ORIGIN_A}/next`);
    }
    expect(publishSpy).toHaveBeenCalledTimes(1);
  });

  it("aborts hanging post-follow tabs.get within deadline with no publication", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");
    const preDocGen = policy.getDocumentGeneration(10);
    let navPending = true;
    let tabsCalls = 0;
    const publishSpy = vi.fn(() => true);

    const t0 = Date.now();
    const res = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(() => {
            tabsCalls += 1;
            if (tabsCalls === 1) {
              return Promise.resolve({ id: 10, url: `${ORIGIN_A}/start`, title: "Start" });
            }
            // Post-follow tabs.get hangs forever
            return new Promise(() => {});
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(async () => ({
            snapshot: makeSnapshot(),
            visibleRefs: [],
            publish: publishSpy,
          })),
          getTabNavRevision: () => 1,
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        lifecycleTracker: {
          hasUnresolvedNavigation: () => navPending,
          getCurrentLoaderId: () => "loader-1",
          waitForLoadState: vi.fn(async () => {
            navPending = false;
            return { satisfied: false, loaderId: "loader-1" };
          }),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: Date.now() + 900,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/start`,
      title: "Start",
      runtimeState: IDLE_STATE,
      allowNavigationFollow: true,
      preActionNavState: { loaderId: "loader-1", docGen: preDocGen, navRev: 1, dispatchTs: Date.now() },
    });

    expect(res).toEqual({ snapshotSkippedReason: "deadline_insufficient" });
    expect(Date.now() - t0).toBeLessThan(1_200);
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("never leaks blocked redirect metadata or calls getFocusedRef across ALL skip reasons", async () => {
    const cases: Array<{
      name: string;
      expectedReason: string;
      setup: (opts: {
        policy: MinPolicy;
        dialogs: ReturnType<typeof makeDialogCoordinator>;
        setPaused: (v: boolean) => void;
        setNavPending: (v: boolean) => void;
        setDeadlineDelta: (ms: number) => void;
      }) => void;
    }> = [
      {
        name: "navigation_pending",
        expectedReason: "navigation_pending",
        setup: ({ setNavPending }) => setNavPending(true),
      },
      {
        name: "deadline_insufficient",
        expectedReason: "deadline_insufficient",
        setup: ({ setDeadlineDelta }) => setDeadlineDelta(100),
      },
      {
        name: "dialog_active",
        expectedReason: "dialog_active",
        setup: ({ dialogs }) =>
          dialogs.setActive({
            dialogGeneration: "5",
            dialogType: "alert",
            hasBrowserHandler: false,
            message: { origin: ORIGIN_A, boundary: "b", content: "dlg" },
            url: ORIGIN_A,
          }),
      },
      {
        name: "authority_changed",
        expectedReason: "authority_changed",
        setup: ({ setPaused }) => setPaused(true),
      },
    ];

    for (const tc of cases) {
      const { policy, lease } = await makePolicyAndLease(10);
      const dialogs = makeDialogCoordinator();
      const attach = makeAttachmentCoordinator();
      const cdp = makeFakeCdpPort(async () => ({}));
      cdp.setAttached(10, "1");
      let paused = false;
      let navPending = false;
      let deadlineDelta = 5_000;
      tc.setup({
        policy,
        dialogs,
        setPaused: (v) => {
          paused = v;
        },
        setNavPending: (v) => {
          navPending = v;
        },
        setDeadlineDelta: (ms) => {
          deadlineDelta = ms;
        },
      });
      const getFocusedRef = vi.fn(async () => "@e1");
      let tabsGetCalls = 0;
      const tabsGet = vi.fn(async () => {
        tabsGetCalls += 1;
        // For navigation_pending, simulate the redirect to a blocked pendingUrl
        // happening right as the skip-path metadata refresh runs (after pre-check).
        if (tc.name === "navigation_pending" && tabsGetCalls === 1) {
          return {
            id: 10,
            url: `${ORIGIN_A}/allowed`,
            title: "Allowed Start",
          };
        }
        return {
          id: 10,
          url: "",
          pendingUrl: "chrome://settings/passwords",
          title: "Blocked Chrome Settings",
        };
      });

      const delta = await buildPostActionDelta(
        {
          policy,
          tabsApi: { get: tabsGet } as unknown as NonNullable<Parameters<typeof buildPostActionDelta>[0]["tabsApi"]>,
          targetResolver: {
            captureSnapshot: vi.fn(),
            getTabNavRevision: vi.fn(() => 0),
          } as unknown as ActionTargetResolverPort,
          actionTarget: { getFocusedRef } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
          attachmentCoordinator: attach,
          dialogCoordinator: dialogs.coordinator,
          lifecycleTracker: {
            hasUnresolvedNavigation: () => navPending,
            getCurrentLoaderId: () => "loader-1",
            waitForLoadState: vi.fn(async () => ({ satisfied: false, loaderId: "loader-1" })),
          } as unknown as NonNullable<Parameters<typeof buildPostActionDelta>[0]["lifecycleTracker"]>,
          scheduler: {
            getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
          } as unknown as Parameters<typeof buildPostActionDelta>[0]["scheduler"],
          isPaused: () => paused,
          snapshotSettleConfig: { maxSettleMs: 0 },
        },
        makeOperationContext(10, cdp.port, Date.now() + deadlineDelta),
        lease,
        { clientSessionId: "client-1" },
        { url: `${ORIGIN_A}/allowed`, title: "Allowed Start" },
        "Clicked (left)",
        { includeSnapshot: true },
      );

      expect(delta.snapshotSkippedReason, tc.name).toBe(tc.expectedReason);
      expect(delta.url, tc.name).toBe(`${ORIGIN_A}/allowed`);
      expect(delta.title, tc.name).toBe("Allowed Start");
      expect(getFocusedRef, tc.name).not.toHaveBeenCalled();
    }
  });

  it("bounds hanging tabs.get inside handleDialogCommand to min(500ms, remainingReserve) and falls back cleanly", async () => {
    vi.useFakeTimers();
    try {
      const { policy, lease } = await makePolicyAndLease(10);
      const dialogs = makeDialogCoordinator();
      const attach = makeAttachmentCoordinator();
      const cdp = makeFakeCdpPort(async () => ({}));
      cdp.setAttached(10, "1");
      const scheduler = createTabScheduler({
        cdp: cdp.port,
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        isPaused: () => false,
        isLeaseCurrent: () => true,
        getDocumentGeneration: (id) => policy.getDocumentGeneration(id),
      });

      const sharedDeps = {
        policy,
        debuggerTransport: cdp.port,
        targetResolver: {
          captureSnapshot: vi.fn(),
          getTabNavRevision: vi.fn(() => 0),
          hasFrameTree: vi.fn(() => true),
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        tabScheduler: scheduler,
        tabsApi: { get: vi.fn(() => new Promise<chrome.tabs.Tab>(() => {})) },
        isEffectivelyPaused: () => false,
        navigationTimeoutMs: 5_000,
        snapshotSettleConfig: { maxSettleMs: 0 },
        now: () => Date.now(),
      } as unknown as M1SharedDeps;

      const makeDialogEnv = (id: string) =>
        ({
          v: 1,
          kind: "request",
          id,
          clientSessionId: "client-1",
          connectionId: "conn-1",
          session: lease.session,
          deadlineMs: 5_000,
          command: {
            tool: "browser_dialog",
            params: { tabId: 10, dialogGeneration: "1", action: "dismiss", includeSnapshot: false },
          },
        }) as Extract<Envelope, { kind: "request" }>;

      // Case 1: Plenty of deadline -> capped at 500ms.
      dialogs.setActive({
        dialogGeneration: "1",
        dialogType: "alert",
        hasBrowserHandler: false,
        message: { origin: ORIGIN_A, boundary: "b", content: "dlg1" },
        url: ORIGIN_A,
      });
      let done1 = false;
      const p1 = handleDialogCommand(
        sharedDeps,
        makeDialogEnv("d-hang-500"),
        { tabId: 10, dialogGeneration: "1", action: "dismiss", includeSnapshot: false },
        new AbortController().signal,
        Date.now() + 5_000,
      ).then((r) => {
        done1 = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(400);
      expect(done1).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      const res1 = await p1;
      expect(done1).toBe(true);
      expect(res1.handled).toBe(true);
      expect(res1.delta.url).toBe("about:blank");
      expect(res1.delta.title).toBe("");

      // Case 2: Tight deadline (120ms) -> capped at 120ms.
      dialogs.setActive({
        dialogGeneration: "2",
        dialogType: "alert",
        hasBrowserHandler: false,
        message: { origin: ORIGIN_A, boundary: "b", content: "dlg2" },
        url: ORIGIN_A,
      });
      let done2 = false;
      const p2 = handleDialogCommand(
        sharedDeps,
        makeDialogEnv("d-hang-120"),
        { tabId: 10, dialogGeneration: "2", action: "dismiss", includeSnapshot: false },
        new AbortController().signal,
        Date.now() + 120,
      ).then((r) => {
        done2 = true;
        return r;
      });
      await vi.advanceTimersByTimeAsync(119);
      expect(done2).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const res2 = await p2;
      expect(done2).toBe(true);
      expect(res2.handled).toBe(true);
      expect(res2.delta.url).toBe("about:blank");
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts exact 10,240 B and retries/skips at 10,241 B at the estimator's MCP-wrapper cutoff (including 256 B margin)", async () => {
    const encoder = new TextEncoder();
    const focusedRefMarginBytes = 256;
    const measureMcpWrappedWithMargin = (contentText: string): number => {
      const snap = makeSnapshot({
        content: {
          origin: ORIGIN_A,
          boundary: "agy-untrusted-0123456789abcdef",
          content: contentText,
        },
      });
      const candidateDelta = buildActionDelta({
        attachmentGeneration: "1",
        documentGeneration: "1",
        url: snap.url,
        urlTruncated: snap.urlTruncated,
        title: snap.title,
        titleTruncated: snap.titleTruncated,
        focusedRef: null,
        runtimeState: IDLE_STATE,
        dialog: null,
        summary: "Clicked (left)",
        snapshot: snap,
        snapshotSettled: false,
      });
      const envelope = {
        v: 1,
        kind: "response",
        id: INLINE_SNAPSHOT_PLACEHOLDER_ID,
        body: {
          status: "ok",
          result: { tool: "browser_action", data: { tabId: 10, delta: candidateDelta } },
        },
      };
      const innerJson = JSON.stringify(envelope);
      const mcpRawBytes = encoder.encode(
        JSON.stringify({
          content: [{ type: "text", text: innerJson }],
          isError: false,
        }),
      ).byteLength;
      return mcpRawBytes + focusedRefMarginBytes;
    };

    const emptyBytes = measureMcpWrappedWithMargin("");
    const exactLen = INLINE_SPILL_CUTOFF_BYTES - emptyBytes;
    expect(exactLen).toBeGreaterThan(0);
    const exactContent = "a".repeat(exactLen);
    const overContent = "a".repeat(exactLen + 1);
    expect(measureMcpWrappedWithMargin(exactContent)).toBe(10_240);
    expect(measureMcpWrappedWithMargin(overContent)).toBe(10_241);

    const runScenario = async (returnedContents: string[]) => {
      const { policy, lease } = await makePolicyAndLease(10);
      const dialogs = makeDialogCoordinator();
      const attach = makeAttachmentCoordinator();
      const cdp = makeFakeCdpPort(async () => ({}));
      cdp.setAttached(10, "1");
      let callIdx = 0;
      const publish = vi.fn(() => true);
      const captureSnapshot = vi.fn(async () => {
        const text = returnedContents[Math.min(callIdx, returnedContents.length - 1)]!;
        callIdx += 1;
        return {
          snapshot: makeSnapshot({
            content: {
              origin: ORIGIN_A,
              boundary: "agy-untrusted-0123456789abcdef",
              content: text,
            },
          }),
          visibleRefs: [],
          publish,
        };
      });
      const outcome = await capturePostActionSnapshot({
        deps: {
          policy,
          tabsApi: {
            get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/page`, title: "Page" })),
          } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
          targetResolver: { captureSnapshot, getTabNavRevision: vi.fn(() => 0) } as unknown as ActionTargetResolverPort,
          attachmentCoordinator: attach,
          dialogCoordinator: dialogs.coordinator,
          scheduler: {
            getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
          } as unknown as Parameters<typeof capturePostActionSnapshot>[0]["deps"]["scheduler"],
          now: () => Date.now(),
        },
        tabId: 10,
        lease,
        deadlineAtMs: Date.now() + 5_000,
        signal: new AbortController().signal,
        summary: "Clicked (left)",
        url: `${ORIGIN_A}/page`,
        title: "Page",
        runtimeState: IDLE_STATE,
        skipSnapshotSettle: true,
        ctx: makeOperationContext(10, cdp.port, Date.now() + 5_000),
      });
      return { outcome, captureSnapshot, publish };
    };

    const accepted = await runScenario([exactContent]);
    expect("snapshot" in accepted.outcome).toBe(true);
    expect(accepted.captureSnapshot).toHaveBeenCalledTimes(1);
    expect(accepted.publish).toHaveBeenCalledTimes(1);

    const skipped = await runScenario([overContent, overContent]);
    expect(skipped.captureSnapshot).toHaveBeenCalledTimes(2);
    expect("snapshotSkippedReason" in skipped.outcome && skipped.outcome.snapshotSkippedReason).toBe(
      "output_budget_exceeded",
    );
    expect(skipped.publish).not.toHaveBeenCalled();

    const retriedOk = await runScenario([overContent, exactContent]);
    expect(retriedOk.captureSnapshot).toHaveBeenCalledTimes(2);
    expect("snapshot" in retriedOk.outcome).toBe(true);
    expect(retriedOk.publish).toHaveBeenCalledTimes(1);
  });

  it("returns capture_failed (not deadline_insufficient) on caller parentSignal abort during recapture, preserving dialog_active priority", async () => {
    const runAbortDuringRecapture = async (triggerDialog: boolean) => {
      const { policy, lease } = await makePolicyAndLease(10);
      const dialogs = makeDialogCoordinator();
      const attach = makeAttachmentCoordinator();
      const cdp = makeFakeCdpPort(async () => ({}));
      cdp.setAttached(10, "1");
      const parentController = new AbortController();
      const oversized = "x".repeat(12_000);
      let callCount = 0;
      const publish = vi.fn(() => true);
      const captureSnapshot = vi.fn(async () => {
        callCount += 1;
        if (callCount === 2) {
          if (triggerDialog) {
            dialogs.fireOpening({
              dialogGeneration: "9",
              dialogType: "alert",
              hasBrowserHandler: false,
              message: { origin: ORIGIN_A, boundary: "b", content: "hi" },
              url: ORIGIN_A,
            });
          }
          parentController.abort(new DOMException("Caller cancelled", "AbortError"));
        }
        return {
          snapshot: makeSnapshot({
            content: {
              origin: ORIGIN_A,
              boundary: "agy-untrusted-0123456789abcdef",
              content: callCount === 1 ? oversized : '[@e1] button "Ok"',
            },
          }),
          visibleRefs: [],
          publish,
        };
      });
      const outcome = await capturePostActionSnapshot({
        deps: {
          policy,
          tabsApi: {
            get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/page`, title: "Page" })),
          } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
          targetResolver: { captureSnapshot, getTabNavRevision: vi.fn(() => 0) } as unknown as ActionTargetResolverPort,
          attachmentCoordinator: attach,
          dialogCoordinator: dialogs.coordinator,
          scheduler: {
            getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
          } as unknown as Parameters<typeof capturePostActionSnapshot>[0]["deps"]["scheduler"],
          now: () => 1_000,
        },
        tabId: 10,
        lease,
        deadlineAtMs: 10_000,
        signal: parentController.signal,
        summary: "Clicked (left)",
        url: `${ORIGIN_A}/page`,
        title: "Page",
        runtimeState: IDLE_STATE,
        skipSnapshotSettle: true,
        ctx: makeOperationContext(10, cdp.port, 10_000),
      });
      return { outcome, callCount, publish };
    };

    const callerAbort = await runAbortDuringRecapture(false);
    expect(callerAbort.callCount).toBe(2);
    expect("snapshotSkippedReason" in callerAbort.outcome && callerAbort.outcome.snapshotSkippedReason).toBe(
      "capture_failed",
    );
    expect(callerAbort.publish).not.toHaveBeenCalled();

    const dialogWins = await runAbortDuringRecapture(true);
    expect(dialogWins.callCount).toBe(2);
    expect("snapshotSkippedReason" in dialogWins.outcome && dialogWins.outcome.snapshotSkippedReason).toBe(
      "dialog_active",
    );
    expect(dialogWins.publish).not.toHaveBeenCalled();
  });
});
