import vm from "node:vm";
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

describe("waitForDomQuiet v0.1.7 shadow-root observer expression", () => {
  interface FakeNode {
    nodeType: number;
    tagName?: string;
    parentNode: FakeNode | null;
    host?: FakeElement;
    children: FakeElement[];
    childNodes: FakeNode[];
    shadowRoot: FakeShadowRoot | null;
    getAttribute(name: string): string | null;
    hasAttribute(name: string): boolean;
    setAttribute(name: string, value: string): void;
    matches(selector: string): boolean;
    appendChild<T extends FakeNode>(child: T): T;
    attachShadow(): FakeShadowRoot;
  }

  type FakeElement = FakeNode & { nodeType: 1; tagName: string };
  type FakeShadowRoot = FakeNode & { nodeType: 11; host: FakeElement };

  function makeFakeElement(tag: string, attrs: Record<string, string> = {}): FakeElement {
    const attrMap = new Map<string, string>(
      Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), v]),
    );
    const el: FakeElement = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentNode: null,
      children: [],
      childNodes: [],
      shadowRoot: null,
      getAttribute(name: string) {
        return attrMap.get(name.toLowerCase()) ?? null;
      },
      hasAttribute(name: string) {
        return attrMap.has(name.toLowerCase());
      },
      setAttribute(name: string, value: string) {
        attrMap.set(name.toLowerCase(), value);
      },
      matches(_selector: string) {
        if (el.tagName === "DIALOG" && el.hasAttribute("open")) return true;
        const role = el.getAttribute("role");
        if (role === "dialog" || role === "alertdialog") return true;
        if (el.getAttribute("aria-modal") === "true") return true;
        return false;
      },
      appendChild<T extends FakeNode>(child: T): T {
        child.parentNode = el;
        el.childNodes.push(child);
        if (child.nodeType === 1) {
          el.children.push(child as FakeElement);
        }
        return child;
      },
      attachShadow(): FakeShadowRoot {
        const sr: FakeShadowRoot = {
          nodeType: 11,
          parentNode: null,
          host: el,
          children: [],
          childNodes: [],
          shadowRoot: null,
          getAttribute: () => null,
          hasAttribute: () => false,
          setAttribute: () => {},
          matches: () => false,
          appendChild<T extends FakeNode>(child: T): T {
            child.parentNode = sr;
            sr.childNodes.push(child);
            if (child.nodeType === 1) {
              sr.children.push(child as FakeElement);
            }
            return child;
          },
          attachShadow() {
            throw new Error("cannot attachShadow on shadowRoot");
          },
        };
        el.shadowRoot = sr;
        return sr;
      },
    };
    return el;
  }

  function createFakeDom() {
    const documentElement = makeFakeElement("html");
    const body = makeFakeElement("body");
    documentElement.appendChild(body);
    const collectMatches = (root: FakeElement, out: FakeElement[]) => {
      for (const child of root.children) {
        if (child.matches("")) out.push(child);
        collectMatches(child, out);
      }
    };
    const doc = {
      documentElement,
      body,
      querySelectorAll(_selector: string): FakeElement[] {
        const out: FakeElement[] = [];
        collectMatches(body, out);
        return out;
      },
    };
    return { document: doc, documentElement, body };
  }

  async function extractSettleExpression(quietMs: number, maxSettleMs: number): Promise<string> {
    const cdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.createIsolatedWorld") {
        return { executionContextId: 1 };
      }
      return { result: { value: { settled: true } } };
    });
    await waitForDomQuiet({
      tabId: 10,
      cdp: cdp.port,
      attachmentGeneration: "1",
      frameId: "root",
      signal: new AbortController().signal,
      remainingMs: maxSettleMs + 100,
      config: { quietMs, maxSettleMs },
    });
    const evalCall = cdp.calls.find((c) => c.method === "Runtime.evaluate");
    expect(evalCall?.params?.expression).toBeTypeOf("string");
    return String(evalCall?.params?.expression);
  }

  function runSettleExpression(
    expression: string,
    dom: ReturnType<typeof createFakeDom>,
    opts: { onObserveShadow?: () => void } = {},
  ) {
    let now = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void; delay: number }>();
    const scheduledLog: Array<{ id: number; delay: number; atShadowObservedCount: number }> = [];
    const observers: Array<{
      callback: (records?: Array<Record<string, unknown>>) => void;
      observedTargets: FakeNode[];
      disconnected: boolean;
      disconnectCount: number;
    }> = [];
    let shadowObservedCount = 0;

    class FakeMutationObserver {
      callback: (records?: Array<Record<string, unknown>>) => void;
      record: {
        callback: (records?: Array<Record<string, unknown>>) => void;
        observedTargets: FakeNode[];
        disconnected: boolean;
        disconnectCount: number;
      };
      constructor(cb: (records?: Array<Record<string, unknown>>) => void) {
        this.callback = cb;
        this.record = {
          callback: cb,
          observedTargets: [],
          disconnected: false,
          disconnectCount: 0,
        };
        observers.push(this.record);
      }
      observe(target: FakeNode) {
        this.record.observedTargets.push(target);
        if (target.nodeType === 11) {
          shadowObservedCount += 1;
          opts.onObserveShadow?.();
        }
      }
      disconnect() {
        this.record.disconnected = true;
        this.record.disconnectCount += 1;
      }
    }

    const context = vm.createContext({
      document: dom.document,
      MutationObserver: FakeMutationObserver,
      WeakSet,
      setTimeout(fn: () => void, delay: number) {
        const id = nextTimerId++;
        const ms = Number.isFinite(delay) ? Math.max(0, delay) : 0;
        timers.set(id, { fireAt: now + ms, fn, delay: ms });
        scheduledLog.push({ id, delay: ms, atShadowObservedCount: shadowObservedCount });
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    });

    const promise = vm.runInContext(expression, context) as Promise<{ settled: boolean }>;

    async function advanceBy(ms: number) {
      const targetTime = now + ms;
      while (true) {
        let earliestId: number | null = null;
        let earliestFire = Infinity;
        for (const [id, entry] of timers) {
          if (entry.fireAt <= targetTime && entry.fireAt < earliestFire) {
            earliestFire = entry.fireAt;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        now = entry.fireAt;
        entry.fn();
        await Promise.resolve();
      }
      now = targetTime;
      await Promise.resolve();
    }

    function emitOn(target: FakeNode, records: Array<Record<string, unknown>>) {
      for (const obs of observers) {
        if (!obs.disconnected && obs.observedTargets.includes(target)) {
          obs.callback(records);
        }
      }
    }

    function emitAny(records: Array<Record<string, unknown>>) {
      for (const obs of observers) {
        if (!obs.disconnected) {
          obs.callback(records);
        }
      }
    }

    return {
      promise,
      observers,
      scheduledLog,
      activeTimerCount: () => timers.size,
      advanceBy,
      emitOn,
      emitAny,
    };
  }

  it("installs maxTimer before shadow discovery and avoids forbidden bundle patterns", async () => {
    const expr = await extractSettleExpression(100, 400);
    expect(expr).not.toMatch(/(?<![A-Za-z0-9_$.])import\s*\(/);
    expect(expr).not.toMatch(/(?<![A-Za-z0-9_$.])eval\s*\(/);
    expect(expr).not.toMatch(/\bnew\s+Function\s*\(/);
    expect(expr).toContain("MAX_SHADOW_ROOTS = 1024");
    expect(expr).toContain("MAX_SCAN_NODES = 50000");
    expect(expr).toContain("MAX_DISCOVERY_MS = 20");
    expect(expr).toContain("MAX_BATCH_SCAN_NODES = 256");
    expect(expr).toContain("MAX_SHADOW_DEPTH = 12");
    expect(expr).toContain("MAX_MODAL_CANDIDATES = 32");

    const dom = createFakeDom();
    const host = makeFakeElement("div");
    host.attachShadow();
    dom.body.appendChild(host);

    const h = runSettleExpression(expr, dom);
    expect(h.scheduledLog[0]).toMatchObject({ delay: 400, atShadowObservedCount: 0 });
    expect(h.observers).toHaveLength(1);
    expect(h.observers[0]!.observedTargets).toContain(host.shadowRoot);

    await h.advanceBy(100);
    expect(await h.promise).toEqual({ settled: true });
    expect(h.observers[0]!.disconnectCount).toBe(1);
    expect(h.activeTimerCount()).toBe(0);
  });

  it("resets quiet timer on mutations inside an existing open shadow root and settles when quiet", async () => {
    const expr = await extractSettleExpression(100, 500);
    const dom = createFakeDom();
    const host = makeFakeElement("custom-panel");
    const sr = host.attachShadow();
    const inner = makeFakeElement("span");
    sr.appendChild(inner);
    dom.body.appendChild(host);

    const h = runSettleExpression(expr, dom);
    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });

    await h.advanceBy(80);
    expect(resolved).toBeUndefined();
    h.emitOn(sr, [{ type: "attributes", target: inner }]);
    await h.advanceBy(80);
    expect(resolved).toBeUndefined();
    await h.advanceBy(20);
    expect(resolved).toEqual({ settled: true });
    expect(h.observers).toHaveLength(1);
    expect(h.observers[0]!.disconnectCount).toBe(1);
    expect(h.activeTimerCount()).toBe(0);
  });

  it("discovers open modal candidates first and body direct children in reverse order", async () => {
    const expr = await extractSettleExpression(50, 300);
    const dom = createFakeDom();

    const firstChild = makeFakeElement("div");
    const firstSr = firstChild.attachShadow();
    const modal = makeFakeElement("dialog", { open: "" });
    const modalSr = modal.attachShadow();
    const lastChild = makeFakeElement("div");
    const lastSr = lastChild.attachShadow();

    dom.body.appendChild(firstChild);
    dom.body.appendChild(modal);
    dom.body.appendChild(lastChild);

    const h = runSettleExpression(expr, dom);
    const targets = h.observers[0]!.observedTargets;
    expect(targets[0]).toBe(dom.documentElement);
    expect(targets[1]).toBe(modalSr);
    expect(targets[2]).toBe(lastSr);
    expect(targets[3]).toBe(firstSr);
    expect(targets).toHaveLength(4);

    await h.advanceBy(50);
    expect(await h.promise).toEqual({ settled: true });
    expect(h.observers[0]!.disconnectCount).toBe(1);
  });

  it("filters [open] shadow modal hosts before MAX_MODAL_CANDIDATES so <details open> never sets modalTruncated", async () => {
    const expr = await extractSettleExpression(50, 300);
    const dom = createFakeDom();
    const openDetails: FakeElement[] = [];
    for (let i = 0; i < 40; i++) {
      const det = makeFakeElement("details", { open: "" });
      dom.body.appendChild(det);
      openDetails.push(det);
    }
    const modalHost = makeFakeElement("md-dialog", { open: "" });
    const modalSr = modalHost.attachShadow() as FakeShadowRoot & {
      querySelector?: (sel: string) => FakeElement | null;
    };
    const innerDialog = makeFakeElement("dialog", { open: "" });
    modalSr.appendChild(innerDialog);
    modalSr.querySelector = (sel: string) => (sel.includes("dialog[open]") ? innerDialog : null);
    dom.body.appendChild(modalHost);

    const origQsa = dom.document.querySelectorAll.bind(dom.document);
    dom.document.querySelectorAll = (selector: string) =>
      selector === "[open]" ? [...openDetails, modalHost] : origQsa(selector);

    const h = runSettleExpression(expr, dom);
    expect(h.observers[0]!.observedTargets).toContain(modalSr);
    await h.advanceBy(50);
    expect(await h.promise).toEqual({ settled: true });
    expect(h.observers[0]!.disconnectCount).toBe(1);
  });

  it("attaches dynamically mounted open shadow roots from addedNodes", async () => {
    const expr = await extractSettleExpression(100, 500);
    const dom = createFakeDom();
    const h = runSettleExpression(expr, dom);
    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });

    const dynHost = makeFakeElement("dyn-widget");
    const dynSr = dynHost.attachShadow();
    const dynLeaf = makeFakeElement("button");
    dynSr.appendChild(dynLeaf);
    dom.body.appendChild(dynHost);

    h.emitOn(dom.documentElement, [{ type: "childList", target: dom.body, addedNodes: [dynHost], removedNodes: [] }]);
    expect(h.observers[0]!.observedTargets).toContain(dynSr);

    await h.advanceBy(80);
    expect(resolved).toBeUndefined();
    h.emitOn(dynSr, [{ type: "characterData", target: dynLeaf }]);
    await h.advanceBy(80);
    expect(resolved).toBeUndefined();
    await h.advanceBy(20);
    expect(resolved).toEqual({ settled: true });
    expect(h.observers).toHaveLength(1);
    expect(h.observers[0]!.disconnectCount).toBe(1);
  });

  it("discovers late attachShadow() on single quiet rescan and re-arms quiet timer once", async () => {
    const expr = await extractSettleExpression(100, 500);
    const dom = createFakeDom();
    const host1 = makeFakeElement("late-one");
    const host2 = makeFakeElement("late-two");
    dom.body.appendChild(host1);
    dom.body.appendChild(host2);

    const h = runSettleExpression(expr, dom);
    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });

    // Attach shadow root without emitting any light-DOM mutation.
    const lateSr1 = host1.attachShadow();
    await h.advanceBy(100);
    // Rescan found lateSr1 -> attached and re-armed quietTimer once.
    expect(resolved).toBeUndefined();
    expect(h.observers[0]!.observedTargets).toContain(lateSr1);

    // A second late attachShadow() after the single rescan must NOT re-arm a second time.
    const lateSr2 = host2.attachShadow();
    await h.advanceBy(100);
    expect(resolved).toEqual({ settled: true });
    expect(h.observers[0]!.observedTargets).not.toContain(lateSr2);
    expect(h.observers).toHaveLength(1);
    expect(h.observers[0]!.disconnectCount).toBe(1);
    expect(h.activeTimerCount()).toBe(0);
  });

  it("ignores overlay-only mutations (tag, data attribute, shadow ancestor <=8 steps) and resets on mixed batches", async () => {
    const expr = await extractSettleExpression(100, 500);
    const dom = createFakeDom();
    const overlayTag = makeFakeElement("agy-chrome-overlay");
    const overlaySr = overlayTag.attachShadow();
    let chain: FakeElement = makeFakeElement("div");
    overlaySr.appendChild(chain);
    for (let i = 0; i < 6; i++) {
      const next = makeFakeElement("span");
      chain.appendChild(next);
      chain = next;
    }
    const overlayAttr = makeFakeElement("div", { "data-agy-overlay": "1" });
    const overlayAttrChild = makeFakeElement("span");
    overlayAttr.appendChild(overlayAttrChild);
    dom.body.appendChild(overlayTag);
    dom.body.appendChild(overlayAttr);

    const h = runSettleExpression(expr, dom);
    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });

    await h.advanceBy(60);
    h.emitAny([
      { type: "attributes", target: chain },
      { type: "attributes", target: overlayAttrChild },
      { type: "childList", target: dom.body, addedNodes: [overlayAttr], removedNodes: [] },
    ]);
    await h.advanceBy(40);
    expect(resolved).toEqual({ settled: true });

    // Mixed batch (overlay + real mutation) MUST reset the quiet timer.
    const dom2 = createFakeDom();
    const realEl = makeFakeElement("main");
    const ovEl = makeFakeElement("agy-chrome-overlay");
    dom2.body.appendChild(realEl);
    dom2.body.appendChild(ovEl);
    const h2 = runSettleExpression(expr, dom2);
    let resolved2: { settled: boolean } | undefined;
    void h2.promise.then((v) => {
      resolved2 = v;
    });
    await h2.advanceBy(60);
    h2.emitAny([
      { type: "attributes", target: ovEl },
      { type: "attributes", target: realEl },
    ]);
    await h2.advanceBy(50);
    expect(resolved2).toBeUndefined();
    await h2.advanceBy(50);
    expect(resolved2).toEqual({ settled: true });
  });

  it("reports settled: true for >64 quiet open shadow roots (70) and exact capacity 1024", async () => {
    const expr = await extractSettleExpression(50, 300);

    for (const count of [70, 1024]) {
      const dom = createFakeDom();
      for (let i = 0; i < count; i++) {
        const host = makeFakeElement("div");
        host.attachShadow();
        dom.body.appendChild(host);
      }
      const h = runSettleExpression(expr, dom);
      const shadowObs = h.observers[0]!.observedTargets.filter((t) => t.nodeType === 11);
      expect(shadowObs).toHaveLength(count);

      // Re-adding an already observed host at exact 1024 must NOT trigger rootOverflow.
      if (count === 1024) {
        h.emitOn(dom.documentElement, [
          { type: "childList", target: dom.body, addedNodes: [dom.body.children[0]!], removedNodes: [] },
        ]);
      }

      await h.advanceBy(50);
      expect(await h.promise).toEqual({ settled: true });
      expect(h.observers).toHaveLength(1);
      expect(h.observers[0]!.disconnectCount).toBe(1);
      expect(h.activeTimerCount()).toBe(0);
    }
  });

  it("reports settled: false on 1025th distinct shadow root, >32 modal candidates, modal node overflow, and depth >12", async () => {
    const expr = await extractSettleExpression(50, 300);

    // 1025 distinct shadow roots -> rootOverflow.
    const dom1025 = createFakeDom();
    for (let i = 0; i < 1025; i++) {
      const host = makeFakeElement("div");
      host.attachShadow();
      dom1025.body.appendChild(host);
    }
    const h1025 = runSettleExpression(expr, dom1025);
    const shadowObs1025 = h1025.observers[0]!.observedTargets.filter((t) => t.nodeType === 11);
    expect(shadowObs1025).toHaveLength(1024);
    await h1025.advanceBy(50);
    expect(await h1025.promise).toEqual({ settled: false });
    expect(h1025.observers[0]!.disconnectCount).toBe(1);

    // 33 modal candidates -> modalTruncated.
    const domModals = createFakeDom();
    for (let i = 0; i < 33; i++) {
      domModals.body.appendChild(makeFakeElement("div", { role: "dialog" }));
    }
    const hModals = runSettleExpression(expr, domModals);
    await hModals.advanceBy(50);
    expect(await hModals.promise).toEqual({ settled: false });
    expect(hModals.observers[0]!.disconnectCount).toBe(1);

    // Modal scan exceeding MAX_SCAN_NODES (50000) -> nodeOverflow.
    const domModalNodes = createFakeDom();
    const bigModal = makeFakeElement("div", { "aria-modal": "true" });
    for (let i = 0; i < 50005; i++) {
      bigModal.appendChild(makeFakeElement("span"));
    }
    domModalNodes.body.appendChild(bigModal);
    const hModalNodes = runSettleExpression(expr, domModalNodes);
    await hModalNodes.advanceBy(50);
    expect(await hModalNodes.promise).toEqual({ settled: false });
    expect(hModalNodes.observers[0]!.disconnectCount).toBe(1);

    // Body exceeding MAX_SCAN_NODES (50000) cannot confirm no shadow-hosted modal lies unscanned -> settled: false.
    const domBgNodes = createFakeDom();
    const bgContainer = makeFakeElement("div");
    for (let i = 0; i < 50005; i++) {
      bgContainer.appendChild(makeFakeElement("p"));
    }
    const smallModal = makeFakeElement("dialog", { open: "" });
    smallModal.attachShadow();
    domBgNodes.body.appendChild(bgContainer);
    domBgNodes.body.appendChild(smallModal);
    const hBgNodes = runSettleExpression(expr, domBgNodes);
    await hBgNodes.advanceBy(50);
    expect(await hBgNodes.promise).toEqual({ settled: false });
    expect(hBgNodes.observers[0]!.disconnectCount).toBe(1);

    // Shadow-modal host positioned before 50,005 background elements -> discovery stops early -> settled: false.
    const domHiddenShadowModal = createFakeDom();
    const shadowModalHost = makeFakeElement("my-modal-host");
    const shadowModalSr = shadowModalHost.attachShadow();
    shadowModalSr.appendChild(makeFakeElement("dialog", { open: "" }));
    const heavyBg = makeFakeElement("div");
    for (let i = 0; i < 50005; i++) {
      heavyBg.appendChild(makeFakeElement("p"));
    }
    domHiddenShadowModal.body.appendChild(shadowModalHost);
    domHiddenShadowModal.body.appendChild(heavyBg);
    const hHiddenShadowModal = runSettleExpression(expr, domHiddenShadowModal);
    expect(hHiddenShadowModal.observers[0]!.observedTargets).not.toContain(shadowModalSr);
    await hHiddenShadowModal.advanceBy(50);
    expect(await hHiddenShadowModal.promise).toEqual({ settled: false });
    expect(hHiddenShadowModal.observers[0]!.disconnectCount).toBe(1);

    // Body fitting cleanly within MAX_SCAN_NODES (50000) still settles true (including 3,000-element quiet page).
    for (const count of [200, 3000, 10000]) {
      const domWithinCap = createFakeDom();
      const okBg = makeFakeElement("div");
      for (let i = 0; i < count; i++) {
        okBg.appendChild(makeFakeElement("p"));
      }
      domWithinCap.body.appendChild(okBg);
      const hWithinCap = runSettleExpression(expr, domWithinCap);
      await hWithinCap.advanceBy(50);
      expect(await hWithinCap.promise).toEqual({ settled: true });
      expect(hWithinCap.observers[0]!.disconnectCount).toBe(1);
    }

    // Depth 12 succeeds; depth 13 reports settled: false.
    const makeNested = (depth: number) => {
      const dom = createFakeDom();
      let cur = makeFakeElement("div");
      dom.body.appendChild(cur);
      for (let i = 0; i < depth; i++) {
        const sr = cur.attachShadow();
        const next = makeFakeElement("div");
        sr.appendChild(next);
        cur = next;
      }
      return dom;
    };
    const hDepth12 = runSettleExpression(expr, makeNested(12));
    await hDepth12.advanceBy(50);
    expect(await hDepth12.promise).toEqual({ settled: true });
    const hDepth13 = runSettleExpression(expr, makeNested(13));
    await hDepth13.advanceBy(50);
    expect(await hDepth13.promise).toEqual({ settled: false });
    expect(hDepth13.observers[0]!.disconnectCount).toBe(1);
  });

  it("does not mistake HTMLAnchorElement.host string for a ShadowRoot in depth, overlay, or modal checks", async () => {
    const expr = await extractSettleExpression(50, 300);
    const makeAnchor = (): FakeElement => {
      const a = makeFakeElement("a", { href: "https://example.com" });
      Object.defineProperty(a, "host", { value: "example.com", enumerable: true, configurable: true });
      return a;
    };

    // (a) Dynamically inserted <a> with truthy string .host inside 12 nested shadow roots carrying its own shadow root (depth 13) -> depthOverflow -> settled: false.
    const domDyn = createFakeDom();
    let dynCur = makeFakeElement("div");
    domDyn.body.appendChild(dynCur);
    for (let i = 0; i < 12; i++) {
      const sr = dynCur.attachShadow();
      const next = makeFakeElement("div");
      sr.appendChild(next);
      dynCur = next;
    }
    const hDyn = runSettleExpression(expr, domDyn);
    const dynAnchor = makeAnchor();
    const dynAnchorSr = dynAnchor.attachShadow();
    dynCur.appendChild(dynAnchor);
    hDyn.emitOn(dynCur.parentNode!, [
      { type: "childList", target: dynCur, addedNodes: [dynAnchor], removedNodes: [] },
    ]);
    expect(hDyn.observers[0]!.observedTargets).not.toContain(dynAnchorSr);
    await hDyn.advanceBy(50);
    expect(await hDyn.promise).toEqual({ settled: false });
    expect(hDyn.observers[0]!.disconnectCount).toBe(1);

    // (b) Light-DOM <a> with truthy string .host nested inside an overlay element still ignores overlay mutations and settles cleanly.
    const domLight = createFakeDom();
    const overlay = makeFakeElement("agy-chrome-overlay");
    const lightAnchor = makeAnchor();
    overlay.appendChild(lightAnchor);
    domLight.body.appendChild(overlay);
    const hLight = runSettleExpression(expr, domLight);
    let lightResolved: { settled: boolean } | undefined;
    void hLight.promise.then((v) => {
      lightResolved = v;
    });
    await hLight.advanceBy(30);
    hLight.emitOn(domLight.documentElement, [{ type: "attributes", target: lightAnchor }]);
    await hLight.advanceBy(20);
    expect(lightResolved).toEqual({ settled: true });
    expect(hLight.observers[0]!.disconnectCount).toBe(1);

    // (c) Detached <a> with truthy string .host in addedNodes does not dereference string as ancestor.
    const domDetached = createFakeDom();
    const detachedAnchor = makeAnchor();
    const hDetached = runSettleExpression(expr, domDetached);
    hDetached.emitOn(domDetached.documentElement, [
      { type: "childList", target: domDetached.body, addedNodes: [detachedAnchor], removedNodes: [] },
    ]);
    await hDetached.advanceBy(50);
    expect(await hDetached.promise).toEqual({ settled: true });
    expect(hDetached.observers[0]!.disconnectCount).toBe(1);
  });

  it("scans document.body.shadowRoot children for nested open shadow roots", async () => {
    const expr = await extractSettleExpression(100, 500);
    const dom = createFakeDom();
    const bodySr = dom.body.attachShadow();
    const nestedHost = makeFakeElement("nested-panel");
    const nestedSr = nestedHost.attachShadow();
    const nestedLeaf = makeFakeElement("span");
    nestedSr.appendChild(nestedLeaf);
    bodySr.appendChild(nestedHost);

    const h = runSettleExpression(expr, dom);
    expect(h.observers[0]!.observedTargets).toContain(bodySr);
    expect(h.observers[0]!.observedTargets).toContain(nestedSr);

    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });
    await h.advanceBy(70);
    expect(resolved).toBeUndefined();
    h.emitOn(nestedSr, [{ type: "attributes", target: nestedLeaf }]);
    await h.advanceBy(70);
    expect(resolved).toBeUndefined();
    await h.advanceBy(30);
    expect(resolved).toEqual({ settled: true });
    expect(h.observers[0]!.disconnectCount).toBe(1);
  });

  it("times out under maxTimer and disconnects single observer with zero leaked timers", async () => {
    const expr = await extractSettleExpression(100, 250);
    const dom = createFakeDom();
    const content = makeFakeElement("div");
    dom.body.appendChild(content);

    const h = runSettleExpression(expr, dom);
    let resolved: { settled: boolean } | undefined;
    void h.promise.then((v) => {
      resolved = v;
    });

    await h.advanceBy(80);
    h.emitOn(dom.documentElement, [{ type: "attributes", target: content }]);
    await h.advanceBy(80);
    h.emitOn(dom.documentElement, [{ type: "attributes", target: content }]);
    await h.advanceBy(80);
    h.emitOn(dom.documentElement, [{ type: "attributes", target: content }]);
    expect(resolved).toBeUndefined();
    await h.advanceBy(10);
    expect(resolved).toEqual({ settled: false });
    expect(h.observers).toHaveLength(1);
    expect(h.observers[0]!.disconnectCount).toBe(1);
    expect(h.activeTimerCount()).toBe(0);
  });

  it("clears batchOverflow after a clean full quiet rescan (257 elements with shadow host last, 300 plain elements, and late wave)", async () => {
    const expr = await extractSettleExpression(50, 300);

    // Exact 256 ordinary elements fit in the batch budget -> settled: true.
    const dom256 = createFakeDom();
    const h256 = runSettleExpression(expr, dom256);
    const batch256: FakeElement[] = [];
    for (let i = 0; i < 256; i++) {
      const el = makeFakeElement("div");
      dom256.body.appendChild(el);
      batch256.push(el);
    }
    h256.emitOn(dom256.documentElement, [
      { type: "childList", target: dom256.body, addedNodes: batch256, removedNodes: [] },
    ]);
    await h256.advanceBy(50);
    expect(await h256.promise).toEqual({ settled: true });
    expect(h256.observers[0]!.disconnectCount).toBe(1);

    // 257 ordinary elements with a shadow host at index 256 -> batchOverflow initially skips it,
    // then the full quiet rescan discovers lastSr, clears batchOverflow, re-arms quietTimer once, and settles true.
    const dom257 = createFakeDom();
    const h257 = runSettleExpression(expr, dom257);
    const batch257: FakeElement[] = [];
    for (let i = 0; i < 256; i++) {
      const el = makeFakeElement("div");
      dom257.body.appendChild(el);
      batch257.push(el);
    }
    const lastHost = makeFakeElement("late-shadow-host");
    const lastSr = lastHost.attachShadow();
    dom257.body.appendChild(lastHost);
    batch257.push(lastHost);

    h257.emitOn(dom257.documentElement, [
      { type: "childList", target: dom257.body, addedNodes: batch257, removedNodes: [] },
    ]);
    expect(h257.observers[0]!.observedTargets).not.toContain(lastSr);
    let resolved257: { settled: boolean } | undefined;
    void h257.promise.then((v) => {
      resolved257 = v;
    });
    await h257.advanceBy(50);
    expect(h257.observers[0]!.observedTargets).toContain(lastSr);
    expect(resolved257).toBeUndefined();
    await h257.advanceBy(50);
    expect(await h257.promise).toEqual({ settled: true });
    expect(h257.observers[0]!.disconnectCount).toBe(1);
    expect(h257.activeTimerCount()).toBe(0);

    // 300 plain elements inserted in a single batch -> clean full quiet rescan clears batchOverflow and settles true immediately.
    const dom300 = createFakeDom();
    const h300 = runSettleExpression(expr, dom300);
    const batch300: FakeElement[] = [];
    for (let i = 0; i < 300; i++) {
      const el = makeFakeElement("div");
      dom300.body.appendChild(el);
      batch300.push(el);
    }
    h300.emitOn(dom300.documentElement, [
      { type: "childList", target: dom300.body, addedNodes: batch300, removedNodes: [] },
    ]);
    await h300.advanceBy(50);
    expect(await h300.promise).toEqual({ settled: true });
    expect(h300.observers[0]!.disconnectCount).toBe(1);
    expect(h300.activeTimerCount()).toBe(0);

    // Overflow wave arriving AFTER the initial quiet rescan already ran still triggers one full rescan for that wave.
    const domLate = createFakeDom();
    const hLate = runSettleExpression(expr, domLate);
    const firstHost = makeFakeElement("first-shadow-host");
    const firstSr = firstHost.attachShadow();
    domLate.body.appendChild(firstHost);
    hLate.emitOn(domLate.documentElement, [
      { type: "childList", target: domLate.body, addedNodes: [firstHost], removedNodes: [] },
    ]);
    expect(hLate.observers[0]!.observedTargets).toContain(firstSr);
    // Add an unobserved shadow host via direct mutation right before initial quiet expiry to force didQuietRescan + re-arm.
    const secondHost = makeFakeElement("second-shadow-host");
    const secondSr = secondHost.attachShadow();
    domLate.body.appendChild(secondHost);
    await hLate.advanceBy(50);
    expect(hLate.observers[0]!.observedTargets).toContain(secondSr);
    // Now initial quiet rescan has already run; emit a 257-element overflow batch with a shadow host last.
    const lateBatch: FakeElement[] = [];
    for (let i = 0; i < 256; i++) {
      const el = makeFakeElement("div");
      domLate.body.appendChild(el);
      lateBatch.push(el);
    }
    const thirdHost = makeFakeElement("third-shadow-host");
    const thirdSr = thirdHost.attachShadow();
    domLate.body.appendChild(thirdHost);
    lateBatch.push(thirdHost);
    hLate.emitOn(domLate.documentElement, [
      { type: "childList", target: domLate.body, addedNodes: lateBatch, removedNodes: [] },
    ]);
    expect(hLate.observers[0]!.observedTargets).not.toContain(thirdSr);
    await hLate.advanceBy(50);
    expect(hLate.observers[0]!.observedTargets).toContain(thirdSr);
    await hLate.advanceBy(50);
    expect(await hLate.promise).toEqual({ settled: true });
    expect(hLate.observers[0]!.disconnectCount).toBe(1);
    expect(hLate.activeTimerCount()).toBe(0);

    // 300-element open-dialog modal batch overflow must ALSO clear and settle after full rescan.
    const domModal = createFakeDom();
    const dlg = makeFakeElement("dialog", { open: "" });
    domModal.body.appendChild(dlg);
    const hModal = runSettleExpression(expr, domModal);
    const modalBatch: FakeElement[] = [];
    for (let i = 0; i < 299; i++) {
      const row = makeFakeElement("div");
      dlg.appendChild(row);
      modalBatch.push(row);
    }
    const lastModalHost = makeFakeElement("modal-shadow-row");
    const lastModalSr = lastModalHost.attachShadow();
    dlg.appendChild(lastModalHost);
    modalBatch.push(lastModalHost);
    hModal.emitOn(domModal.documentElement, [
      { type: "childList", target: dlg, addedNodes: modalBatch, removedNodes: [] },
    ]);
    await hModal.advanceBy(50);
    expect(hModal.observers[0]!.observedTargets).toContain(lastModalSr);
    await hModal.advanceBy(50);
    expect(await hModal.promise).toEqual({ settled: true });
    expect(hModal.observers[0]!.disconnectCount).toBe(1);
    expect(hModal.activeTimerCount()).toBe(0);
  });

  it("reports settled: false when initial shadow discovery exceeds MAX_DISCOVERY_MS (20ms)", async () => {
    const expr = await extractSettleExpression(50, 300);
    const dom = createFakeDom();
    const container = makeFakeElement("div");
    for (let i = 0; i < 200; i++) {
      container.appendChild(makeFakeElement("span"));
    }
    dom.body.appendChild(container);

    const startClock = 1000;
    let fakeClock = startClock;
    let calls = 0;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const observers: Array<{ disconnectCount: number }> = [];

    class FakeMutationObserver {
      rec = { disconnectCount: 0 };
      constructor(_cb: unknown) {
        observers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnectCount += 1;
      }
    }

    const context = vm.createContext({
      document: dom.document,
      MutationObserver: FakeMutationObserver,
      WeakSet,
      Date: {
        now() {
          calls += 1;
          // Jump past the 20ms discovery deadline on the second check (after 64 nodes scanned).
          if (calls >= 2) fakeClock += 25;
          return fakeClock;
        },
      },
      setTimeout(fn: () => void, delay: number) {
        const id = nextTimerId++;
        timers.set(id, { fireAt: fakeClock + delay, fn });
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    });

    const promise = vm.runInContext(expr, context) as Promise<{ settled: boolean }>;
    let resolved: { settled: boolean } | undefined;
    let resolvedAt: number | undefined;
    void promise.then((value) => {
      resolved = value;
      resolvedAt = fakeClock;
    });
    while (timers.size > 0) {
      const sorted = Array.from(timers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      const [id, entry] = sorted[0]!;
      timers.delete(id);
      if (entry.fireAt > fakeClock) {
        fakeClock = entry.fireAt;
      }
      entry.fn();
      await Promise.resolve();
      if (resolved !== undefined) break;
    }
    expect(await promise).toEqual({ settled: false });
    expect(resolvedAt).toBeDefined();
    expect(resolvedAt!).toBeLessThan(startClock + 300);
    expect(observers[0]!.disconnectCount).toBe(1);
    expect(timers.size).toBe(0);
  });

  it("stops [open] enumeration at MAX_SCAN_NODES and deduplicates shadow modal hosts across [open] and body.children", async () => {
    const expr = await extractSettleExpression(50, 300);

    // 1. 60,000 non-modal [open] elements stop immediately at 50,000 node budget without calling shadowRoot past cap.
    const domCap = createFakeDom();
    let probeCount = 0;
    const manyOpen: FakeElement[] = new Array(60_000);
    for (let i = 0; i < manyOpen.length; i++) {
      const det = makeFakeElement("details", { open: "" });
      Object.defineProperty(det, "shadowRoot", {
        get() {
          probeCount += 1;
          return null;
        },
        configurable: true,
      });
      manyOpen[i] = det;
    }
    const origQsaCap = domCap.document.querySelectorAll.bind(domCap.document);
    domCap.document.querySelectorAll = (selector: string) =>
      selector === "[open]" ? manyOpen : origQsaCap(selector);

    let capTimerId = 1;
    const capTimers = new Map<number, { fireAt: number; fn: () => void }>();
    const capObservers: Array<{ disconnectCount: number }> = [];
    class CapMutationObserver {
      rec = { disconnectCount: 0 };
      constructor(_cb: unknown) {
        capObservers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnectCount += 1;
      }
    }
    let capNow = 1000;
    const capContext = vm.createContext({
      document: domCap.document,
      MutationObserver: CapMutationObserver,
      WeakSet,
      Set,
      // Constant clock isolates the exact 50,000 node budget from wall-clock jitter.
      Date: { now: () => capNow },
      setTimeout(fn: () => void, delay: number) {
        const id = capTimerId++;
        capTimers.set(id, { fireAt: capNow + delay, fn });
        return id;
      },
      clearTimeout(id: number) {
        capTimers.delete(id);
      },
    });
    const capPromise = vm.runInContext(expr, capContext) as Promise<{ settled: boolean }>;
    expect(probeCount).toBe(50_000);
    while (capTimers.size > 0) {
      const sorted = Array.from(capTimers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      const [id, entry] = sorted[0]!;
      capTimers.delete(id);
      if (entry.fireAt > capNow) capNow = entry.fireAt;
      entry.fn();
      await Promise.resolve();
    }
    expect(await capPromise).toEqual({ settled: false });
    expect(capObservers[0]!.disconnectCount).toBe(1);

    // 2. Discovery deadline inside [open] enumeration stops immediately before probing remaining elements.
    const domDeadline = createFakeDom();
    let deadlineProbes = 0;
    const openBatch: FakeElement[] = [];
    for (let i = 0; i < 20; i++) {
      const det = makeFakeElement("details", { open: "" });
      Object.defineProperty(det, "shadowRoot", {
        get() {
          deadlineProbes += 1;
          return null;
        },
        configurable: true,
      });
      openBatch.push(det);
    }
    const origQsaDl = domDeadline.document.querySelectorAll.bind(domDeadline.document);
    domDeadline.document.querySelectorAll = (selector: string) =>
      selector === "[open]" ? openBatch : origQsaDl(selector);

    let fakeNow = 1000;
    let dateCalls = 0;
    let dlTimerId = 1;
    const dlTimers = new Map<number, { fireAt: number; fn: () => void }>();
    const dlObservers: Array<{ disconnectCount: number }> = [];
    class DlMutationObserver {
      rec = { disconnectCount: 0 };
      constructor(_cb: unknown) {
        dlObservers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnectCount += 1;
      }
    }
    const dlContext = vm.createContext({
      document: domDeadline.document,
      MutationObserver: DlMutationObserver,
      WeakSet,
      Set,
      Date: {
        now() {
          dateCalls += 1;
          if (dateCalls >= 5) fakeNow += 25;
          return fakeNow;
        },
      },
      setTimeout(fn: () => void, delay: number) {
        const id = dlTimerId++;
        dlTimers.set(id, { fireAt: fakeNow + delay, fn });
        return id;
      },
      clearTimeout(id: number) {
        dlTimers.delete(id);
      },
    });
    const dlPromise = vm.runInContext(expr, dlContext) as Promise<{ settled: boolean }>;
    expect(deadlineProbes).toBe(2);
    while (dlTimers.size > 0) {
      const sorted = Array.from(dlTimers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      const [id, entry] = sorted[0]!;
      dlTimers.delete(id);
      if (entry.fireAt > fakeNow) fakeNow = entry.fireAt;
      entry.fn();
      await Promise.resolve();
    }
    expect(await dlPromise).toEqual({ settled: false });
    expect(dlObservers[0]!.disconnectCount).toBe(1);

    // 3. 32 distinct shadow modal hosts appearing in BOTH [open] and body.children are deduplicated
    //    so modalTruncated stays false and settle returns true.
    const domDedup = createFakeDom();
    const modalHosts: FakeElement[] = [];
    const srProbeCounts = new Map<FakeElement, number>();
    for (let i = 0; i < 32; i++) {
      const host = makeFakeElement("md-dialog", { open: "" });
      const sr = host.attachShadow() as FakeShadowRoot & {
        querySelector?: (sel: string) => FakeElement | null;
      };
      const dlg = makeFakeElement("dialog", { open: "" });
      sr.appendChild(dlg);
      sr.querySelector = (sel: string) => {
        if (sel.includes("dialog[open]")) {
          srProbeCounts.set(host, (srProbeCounts.get(host) ?? 0) + 1);
          return dlg;
        }
        return null;
      };
      domDedup.body.appendChild(host);
      modalHosts.push(host);
    }
    const origQsaDedup = domDedup.document.querySelectorAll.bind(domDedup.document);
    domDedup.document.querySelectorAll = (selector: string) =>
      selector === "[open]" ? [...modalHosts, ...modalHosts] : origQsaDedup(selector);

    const hDedup = runSettleExpression(expr, domDedup);
    for (const host of modalHosts) {
      expect(srProbeCounts.get(host)).toBe(1);
    }
    await hDedup.advanceBy(50);
    expect(await hDedup.promise).toEqual({ settled: true });
    expect(hDedup.observers[0]!.disconnectCount).toBe(1);
  });

  it("deduplicates negative shadowRoot probes and charges unified budget once across 26k overlapping [open] body children", async () => {
    const expr = await extractSettleExpression(50, 300);
    const dom = createFakeDom();
    const count = 26_000;
    let totalShadowRootReads = 0;
    let maxReadsPerElement = 0;
    const openChildren: FakeElement[] = new Array(count);

    for (let i = 0; i < count; i++) {
      const det = makeFakeElement("details", { open: "" });
      let reads = 0;
      Object.defineProperty(det, "shadowRoot", {
        get() {
          reads += 1;
          totalShadowRootReads += 1;
          if (reads > maxReadsPerElement) maxReadsPerElement = reads;
          return null;
        },
        configurable: true,
      });
      dom.body.appendChild(det);
      openChildren[i] = det;
    }

    const origQsa = dom.document.querySelectorAll.bind(dom.document);
    dom.document.querySelectorAll = (selector: string) =>
      selector === "[open]" ? openChildren : origQsa(selector);

    let nowMs = 1000;
    let nextTimerId = 1;
    const timers = new Map<number, { fireAt: number; fn: () => void }>();
    const observers: Array<{ disconnectCount: number }> = [];
    class CountingMutationObserver {
      rec = { disconnectCount: 0 };
      constructor(_cb: unknown) {
        observers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnectCount += 1;
      }
    }

    const context = vm.createContext({
      document: dom.document,
      MutationObserver: CountingMutationObserver,
      WeakSet,
      Set,
      Date: { now: () => nowMs },
      setTimeout(fn: () => void, delay: number) {
        const id = nextTimerId++;
        timers.set(id, { fireAt: nowMs + delay, fn });
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    });

    const promise = vm.runInContext(expr, context) as Promise<{ settled: boolean }>;
    expect(totalShadowRootReads).toBe(count);
    expect(maxReadsPerElement).toBe(1);

    while (timers.size > 0) {
      const sorted = Array.from(timers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      const [id, entry] = sorted[0]!;
      timers.delete(id);
      if (entry.fireAt > nowMs) nowMs = entry.fireAt;
      entry.fn();
      await Promise.resolve();
    }

    expect(await promise).toEqual({ settled: true });
    // One quiet rescan runs once after the initial pass, each pass probing each element once.
    expect(totalShadowRootReads).toBe(count * 2);
    expect(maxReadsPerElement).toBe(2);
    expect(observers[0]!.disconnectCount).toBe(1);
  });

  it("samples discovery deadline clock on already-probed [open] body children for 129 and 26,001 elements", async () => {
    const expr = await extractSettleExpression(50, 300);

    for (const count of [129, 26_001]) {
      const dom = createFakeDom();
      let nowMs = 1000;
      let dateCalls = 0;
      let dateCallsAfterOpen = -1;
      let shadowReads = 0;
      const openChildren: FakeElement[] = new Array(count);

      for (let i = 0; i < count; i++) {
        const det = makeFakeElement("details", { open: "" });
        Object.defineProperty(det, "shadowRoot", {
          get() {
            shadowReads += 1;
            if (shadowReads === count) {
              // Advance past the 20ms discovery deadline right as pre-probing finishes
              // so the already-probed body.children scan must still sample the clock via visitCount.
              nowMs = 1025;
              dateCallsAfterOpen = dateCalls;
            }
            return null;
          },
          configurable: true,
        });
        dom.body.appendChild(det);
        openChildren[i] = det;
      }

      const origQsa = dom.document.querySelectorAll.bind(dom.document);
      dom.document.querySelectorAll = (selector: string) =>
        selector === "[open]" ? openChildren : origQsa(selector);

      let nextTimerId = 1;
      const timers = new Map<number, { fireAt: number; fn: () => void }>();
      const observers: Array<{ disconnectCount: number }> = [];
      class CountingMutationObserver {
        rec = { disconnectCount: 0 };
        constructor(_cb: unknown) {
          observers.push(this.rec);
        }
        observe() {}
        disconnect() {
          this.rec.disconnectCount += 1;
        }
      }

      const context = vm.createContext({
        document: dom.document,
        MutationObserver: CountingMutationObserver,
        WeakSet,
        Set,
        Date: {
          now() {
            dateCalls += 1;
            return nowMs;
          },
        },
        setTimeout(fn: () => void, delay: number) {
          const id = nextTimerId++;
          timers.set(id, { fireAt: nowMs + delay, fn });
          return id;
        },
        clearTimeout(id: number) {
          timers.delete(id);
        },
      });

      const promise = vm.runInContext(expr, context) as Promise<{ settled: boolean }>;
      expect(shadowReads).toBe(count);
      expect(dateCallsAfterOpen).toBeGreaterThan(0);
      expect(dateCalls).toBe(dateCallsAfterOpen + 1);

      while (timers.size > 0) {
        const sorted = Array.from(timers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
        const [id, entry] = sorted[0]!;
        timers.delete(id);
        if (entry.fireAt > nowMs) nowMs = entry.fireAt;
        entry.fn();
        await Promise.resolve();
      }

      expect(await promise).toEqual({ settled: false });
      expect(observers[0]!.disconnectCount).toBe(1);
      expect(timers.size).toBe(0);
    }
  });

  it("returns settled: false when quiet rescan finishes after settleDeadlineMs before maxTimer fires", async () => {
    const expr = await extractSettleExpression(190, 200);
    const dom = createFakeDom();
    const child = makeFakeElement("div");
    let nowMs = 1000;
    let dateCalls = 0;
    let childReadCount = 0;
    let nextTimerId = 1;
    let maxTimerFired = false;
    const timers = new Map<number, { fireAt: number; delay: number; fn: () => void }>();
    const observers: Array<{ disconnectCount: number }> = [];
    Object.defineProperty(child, "shadowRoot", {
      get() {
        childReadCount += 1;
        // On the quiet rescan pass, advance past settleDeadlineMs (1200) before maxTimer fires.
        if (childReadCount >= 2) nowMs = 1205;
        return null;
      },
      configurable: true,
    });
    dom.body.appendChild(child);

    class CountingMutationObserver {
      rec = { disconnectCount: 0 };
      constructor(_cb: unknown) {
        observers.push(this.rec);
      }
      observe() {}
      disconnect() {
        this.rec.disconnectCount += 1;
      }
    }

    const context = vm.createContext({
      document: dom.document,
      MutationObserver: CountingMutationObserver,
      WeakSet,
      Set,
      Date: {
        now() {
          dateCalls += 1;
          return nowMs;
        },
      },
      setTimeout(fn: () => void, delay: number) {
        const id = nextTimerId++;
        timers.set(id, {
          fireAt: nowMs + delay,
          delay,
          fn: () => {
            if (delay === 200) maxTimerFired = true;
            fn();
          },
        });
        return id;
      },
      clearTimeout(id: number) {
        timers.delete(id);
      },
    });

    const promise = vm.runInContext(expr, context) as Promise<{ settled: boolean }>;
    while (timers.size > 0) {
      const sorted = Array.from(timers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
      const [id, entry] = sorted[0]!;
      timers.delete(id);
      if (entry.fireAt > nowMs) nowMs = entry.fireAt;
      entry.fn();
      await Promise.resolve();
    }

    expect(maxTimerFired).toBe(false);
    expect(dateCalls).toBeGreaterThanOrEqual(4);
    expect(await promise).toEqual({ settled: false });
    expect(observers[0]!.disconnectCount).toBe(1);
    expect(timers.size).toBe(0);
  });

  it("enforces final discovery deadline check on short 1- and 31-element [open] scans", async () => {
    const expr = await extractSettleExpression(50, 300);

    for (const count of [1, 31]) {
      const dom = createFakeDom();
      let nowMs = 1000;
      let shadowReads = 0;
      const openChildren: FakeElement[] = new Array(count);

      for (let i = 0; i < count; i++) {
        const det = makeFakeElement("details", { open: "" });
        Object.defineProperty(det, "shadowRoot", {
          get() {
            shadowReads += 1;
            if (shadowReads === count) {
              nowMs = 1025;
            }
            return null;
          },
          configurable: true,
        });
        dom.body.appendChild(det);
        openChildren[i] = det;
      }

      const origQsa = dom.document.querySelectorAll.bind(dom.document);
      dom.document.querySelectorAll = (selector: string) =>
        selector === "[open]" ? openChildren : origQsa(selector);

      let nextTimerId = 1;
      const timers = new Map<number, { fireAt: number; fn: () => void }>();
      class CountingMutationObserver {
        observe() {}
        disconnect() {}
      }

      const context = vm.createContext({
        document: dom.document,
        MutationObserver: CountingMutationObserver,
        WeakSet,
        Set,
        Date: { now: () => nowMs },
        setTimeout(fn: () => void, delay: number) {
          const id = nextTimerId++;
          timers.set(id, { fireAt: nowMs + delay, fn });
          return id;
        },
        clearTimeout(id: number) {
          timers.delete(id);
        },
      });

      const promise = vm.runInContext(expr, context) as Promise<{ settled: boolean }>;
      while (timers.size > 0) {
        const sorted = Array.from(timers.entries()).sort((a, b) => a[1].fireAt - b[1].fireAt);
        const [id, entry] = sorted[0]!;
        timers.delete(id);
        if (entry.fireAt > nowMs) nowMs = entry.fireAt;
        entry.fn();
        await Promise.resolve();
      }
      expect(await promise).toEqual({ settled: false });
    }
  });
});
