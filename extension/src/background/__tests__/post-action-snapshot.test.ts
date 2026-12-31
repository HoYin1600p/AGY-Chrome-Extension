import { describe, expect, it, vi } from "vitest";
import type {
  CommandResponse,
  DialogInfo,
  Envelope,
  SnapshotOutput,
  TabRuntimeState,
} from "../../shared/generated/protocol.js";
import { buildPostActionDelta } from "../action-dispatch-dialog.js";
import { validateClickInput, validateScrollInput } from "../action-dispatch-validate.js";
import { validateWaitInput } from "../action-dispatch-validate-wait.js";
import type { CdpEventListener, CdpPort, StorageSessionLike } from "../debugger-transport.js";
import { handleDialogCommand } from "../m1-handlers-dialog.js";
import type { M1SharedDeps } from "../m1-handlers-shared.js";
import { handleUploadDispatchEnvelope } from "../m1-handlers-upload.js";
import type {
  ActionTargetResolverPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  DialogOpeningEvent,
  OperationContext,
  RequestEnvelope,
} from "../m3-ports.js";
import type { M4GatePort } from "../m4-ports.js";
import { MinPolicy, PolicyError, makeProtocolError } from "../min-policy.js";
import { computeNormalizedParamsHash } from "../policy-engine.js";
import {
  INLINE_SNAPSHOT_MAX_NODES,
  INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS,
  INLINE_SPILL_CUTOFF_BYTES,
  INLINE_TARGET_RESPONSE_BYTES,
  capturePostActionSnapshot,
} from "../post-action-snapshot.js";
import {
  INLINE_SNAPSHOT_MAX_SETTLE_MS,
  INLINE_SNAPSHOT_QUIET_MS,
  waitForDomQuiet,
} from "../post-action-snapshot-settle.js";
import {
  normalizeIncludeSnapshot,
  validateOptionalBoolean,
} from "../post-action-snapshot-validate.js";
import { defaultRedactor } from "../redactor.js";
import { createTabScheduler } from "../tab-scheduler.js";
import { TargetResolver } from "../target-resolver.js";
import { createUploadHandler } from "../upload-handler.js";
import { createWaitHandlers } from "../wait-handlers.js";

const ORIGIN_A = "http://127.0.0.1:41001";
const ORIGIN_BLOCKED = "chrome://settings";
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
  const userDetached = new Set<number>();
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
    isUserDetached(tabId) {
      return userDetached.has(tabId);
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
    markUserDetached(tabId: number, detached: boolean) {
      if (detached) userDetached.add(tabId);
      else userDetached.delete(tabId);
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
      id: "tok-1",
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

describe("post-action-snapshot validation", () => {
  it("accepts undefined/null/boolean and rejects other values", () => {
    expect(() => validateOptionalBoolean(undefined, "includeSnapshot")).not.toThrow();
    expect(() => validateOptionalBoolean(null, "includeSnapshot")).not.toThrow();
    expect(() => validateOptionalBoolean(true, "includeSnapshot")).not.toThrow();
    expect(() => validateOptionalBoolean(false, "includeSnapshot")).not.toThrow();
    expect(() => validateOptionalBoolean("true", "includeSnapshot")).toThrow(PolicyError);
    expect(() => validateOptionalBoolean(1, "includeSnapshot")).toThrow(PolicyError);
    expect(normalizeIncludeSnapshot(true)).toBe(true);
    expect(normalizeIncludeSnapshot(false)).toBe(false);
    expect(normalizeIncludeSnapshot(null)).toBe(false);
    expect(normalizeIncludeSnapshot(undefined)).toBe(false);

    expect(() =>
      validateClickInput({
        tabId: 1,
        target: { type: "coords", x: 1, y: 1, expectedDocumentGeneration: "1" },
        includeSnapshot: "yes" as unknown as boolean,
      }),
    ).toThrow(PolicyError);
    expect(() =>
      validateScrollInput({
        tabId: 1,
        deltaX: 0,
        deltaY: 10,
        includeSnapshot: 1 as unknown as boolean,
      }),
    ).toThrow(PolicyError);
    expect(() =>
      validateWaitInput({
        tabId: 1,
        condition: { kind: "dialog", active: true },
        includeSnapshot: {} as unknown as boolean,
      }),
    ).toThrow(PolicyError);
  });
});

describe("TargetResolver compact mode & prepare-and-publish", () => {
  it("skips getNodeBox in compact mode, emits refs: [], preserves refreshRefBoxes and open-shadow fallback", async () => {
    const { policy } = await makePolicyAndLease(10);
    const docGen = policy.getDocumentGeneration(10);
    const nodes = Array.from({ length: 24 }, (_, idx) => ({
      nodeId: `n-${idx + 1}`,
      backendDOMNodeId: 100 + idx,
      role: { value: "button" },
      name: { value: `Action Button With Descriptive Label ${idx + 1}` },
      frameId: "root",
      childIds: [],
    }));
    const cdp = makeFakeCdpPort(async (_target, method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/index.html` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/index.html`, title: "Demo" } } };
      }
      if (method === "DOM.getDocument") {
        return {
          root: {
            nodeId: 1,
            backendNodeId: 1,
            nodeName: "#document",
            children: [
              {
                nodeId: 2,
                backendNodeId: 2,
                nodeName: "DIV",
                attributes: [],
                shadowRoots: [
                  {
                    nodeId: 50,
                    backendNodeId: 50,
                    nodeName: "#document-fragment",
                    shadowRootType: "open",
                    children: [
                      {
                        nodeId: 51,
                        backendNodeId: 501,
                        nodeName: "BUTTON",
                        attributes: ["aria-label", "Shadow Trigger"],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Demo" },
              frameId: "root",
              childIds: nodes.map((n) => n.nodeId),
            },
            ...nodes,
          ],
        };
      }
      if (method === "DOM.getBoxModel") {
        const id = Number(params?.backendNodeId ?? 0);
        return { model: { content: [id, 10, id + 40, 10, id + 40, 40, id, 40] } };
      }
      if (method === "DOM.resolveNode" && params?.backendNodeId === 501) {
        return { object: { objectId: "obj-501" } };
      }
      if (method === "Runtime.callFunctionOn" && params?.objectId === "obj-501") {
        return { result: { type: "boolean", value: true } };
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

    const full = await resolver.captureSnapshot(10, docGen, { compact: false });
    const fullBoxCalls = cdp.calls.filter((c) => c.method === "DOM.getBoxModel").length;
    expect(fullBoxCalls).toBeGreaterThanOrEqual(24);
    expect(full.snapshot.refs.length).toBe(25); // 24 AX buttons + 1 open shadow button

    cdp.calls.length = 0;
    const compact = await resolver.captureSnapshot(10, docGen, { compact: true });
    const compactBoxCalls = cdp.calls.filter((c) => c.method === "DOM.getBoxModel");
    // Open-shadow fallback element (backendNodeId 501) is cached per session or probed once.
    expect(compactBoxCalls.map((c) => c.params?.backendNodeId)).toEqual([501]);
    expect(compact.snapshot.refs).toEqual([]);
    expect(compact.visibleRefs.length).toBe(25);
    expect(compact.snapshot.content.content).toContain("Shadow Trigger");

    const fullBytes = Buffer.byteLength(JSON.stringify(full.snapshot), "utf8");
    const compactBytes = Buffer.byteLength(JSON.stringify(compact.snapshot), "utf8");
    expect(compactBytes).toBeLessThan(fullBytes * 0.25);

    // Cached fast path also honors compact: true -> refs: []
    const cachedCompact = await resolver.captureSnapshot(10, docGen, {
      compact: true,
      reuseCachedIfPresent: true,
    });
    expect(cachedCompact.snapshot.refs).toEqual([]);
    expect(cachedCompact.visibleRefs.length).toBe(25);

    // Annotated screenshot after compact snapshot still refreshes bounding boxes.
    cdp.calls.length = 0;
    const refreshed = await resolver.refreshRefBoxes(10, docGen, compact.visibleRefs);
    expect(refreshed.every((r) => r.boundingBox !== undefined)).toBe(true);
    expect(cdp.calls.filter((c) => c.method === "DOM.getBoxModel").length).toBeGreaterThanOrEqual(24);
  });

  it("enforces deferPublish and keeps prior refs intact when publish is not called or superseded", async () => {
    const { policy } = await makePolicyAndLease(10);
    const docGen = policy.getDocumentGeneration(10);
    let label = "Initial Button";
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
            { nodeId: "r", role: { value: "RootWebArea" }, frameId: "root", childIds: ["b1"] },
            { nodeId: "b1", backendDOMNodeId: 200, role: { value: "button" }, name: { value: label }, frameId: "root" },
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

    const first = await resolver.captureSnapshot(10, docGen, { compact: true });
    const oldRef = first.visibleRefs[0]!.ref;
    expect(resolver.resolveRefTarget(10, { type: "ref", ref: oldRef, expectedAttachmentGeneration: "1" }, "1", docGen).name).toBe("Initial Button");

    label = "Unpublished Button";
    const deferred = await resolver.captureSnapshot(10, docGen, {
      compact: true,
      deferPublish: true,
    });
    expect(typeof deferred.publish).toBe("function");
    // Before publish(), old ref remains live and unpublished ref is absent.
    expect(resolver.resolveRefTarget(10, { type: "ref", ref: oldRef, expectedAttachmentGeneration: "1" }, "1", docGen).name).toBe("Initial Button");
    expect(() =>
      resolver.resolveRefTarget(10, { type: "ref", ref: deferred.visibleRefs[0]!.ref, expectedAttachmentGeneration: "1" }, "1", docGen),
    ).toThrow(PolicyError);

    // A competing publish supersedes the deferred publish().
    label = "Winning Button";
    const winner = await resolver.captureSnapshot(10, docGen, { compact: true });
    expect(deferred.publish!()).toBe(false);
    expect(
      resolver.resolveRefTarget(10, { type: "ref", ref: winner.visibleRefs[0]!.ref, expectedAttachmentGeneration: "1" }, "1", docGen).name,
    ).toBe("Winning Button");
  });

  it("stops cleanly at escaped JSON UTF-8 line boundaries for quote/backslash/multibyte content", async () => {
    const { policy } = await makePolicyAndLease(10);
    const docGen = policy.getDocumentGeneration(10);
    const trickyName = `${"\"\\".repeat(80)}${"é".repeat(40)}`;
    const nodes = Array.from({ length: 40 }, (_, i) => ({
      nodeId: `t-${i}`,
      backendDOMNodeId: 300 + i,
      role: { value: "button" },
      name: { value: `${i}:${trickyName}` },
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
    const resolver = new TargetResolver({
      debuggerTransport: cdp.port,
      policy,
      storage: createMemoryStorage(),
      redactor: defaultRedactor,
    });

    const res = await resolver.captureSnapshot(10, docGen, {
      compact: true,
      maxNodes: INLINE_SNAPSHOT_MAX_NODES,
      maxSerializedContentBytes: 1200,
    });
    expect(res.snapshot.truncated).toBe(true);
    const serializedInnerBytes = Buffer.byteLength(
      JSON.stringify(res.snapshot.content.content).slice(1, -1),
      "utf8",
    );
    expect(serializedInnerBytes).toBeLessThanOrEqual(1200);
    // Every retained ref line is complete and matches the number of allocated refs.
    const refLines = res.snapshot.content.content
      .split("\n")
      .filter((l) => l.includes("[@e"));
    expect(refLines.length).toBe(res.visibleRefs.length);
  });
});

describe("quiet-DOM settle & capturePostActionSnapshot fences", () => {
  it("supports settle config override and returns false when DOM stays busy or eval fails", async () => {
    expect(INLINE_SNAPSHOT_QUIET_MS).toBe(100);
    expect(INLINE_SNAPSHOT_MAX_SETTLE_MS).toBe(450);

    const cdp = makeFakeCdpPort(async (_target, _method, params) => {
      expect(params?.awaitPromise).toBe(true);
      expect(params?.returnByValue).toBe(true);
      expect(String(params?.expression)).toContain("MutationObserver");
      return { result: { value: { settled: true } } };
    });
    const ok = await waitForDomQuiet({
      tabId: 10,
      cdp: cdp.port,
      attachmentGeneration: "1",
      signal: new AbortController().signal,
      remainingMs: 500,
    });
    expect(ok).toEqual({ settled: true });

    const skipped = await waitForDomQuiet({
      tabId: 10,
      cdp: cdp.port,
      attachmentGeneration: "1",
      signal: new AbortController().signal,
      remainingMs: 500,
      config: { maxSettleMs: 0 },
    });
    expect(skipped).toEqual({ settled: false });

    const failingCdp = makeFakeCdpPort(async () => {
      throw new Error("eval failed");
    });
    const failed = await waitForDomQuiet({
      tabId: 10,
      cdp: failingCdp.port,
      attachmentGeneration: "1",
      signal: new AbortController().signal,
      remainingMs: 500,
    });
    expect(failed).toEqual({ settled: false });
  });

  it("enforces full read-authority fences and never publishes when post-checks fail", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    const published = vi.fn(() => true);
    let currentTab: chrome.tabs.Tab = { id: 10, url: `${ORIGIN_A}/ok`, title: "OK" } as chrome.tabs.Tab;
    let paused = false;
    let authorityRev = 1;
    let navPending = false;
    let captureBehavior: () => Promise<{ snapshot: SnapshotOutput; visibleRefs: []; publish: () => boolean }> = async () => ({
      snapshot: makeSnapshot(),
      visibleRefs: [],
      publish: published,
    });

    const baseDeps = {
      policy,
      tabsApi: {
        get: vi.fn(async () => currentTab),
        query: vi.fn(async () => [currentTab]),
        update: vi.fn(),
        reload: vi.fn(),
        goBack: vi.fn(),
        goForward: vi.fn(),
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: vi.fn(async () => captureBehavior()),
        getTabNavRevision: vi.fn(() => 1),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      lifecycleTracker: {
        hasUnresolvedNavigation: vi.fn(() => navPending),
      } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["lifecycleTracker"]>,
      isPaused: () => paused,
      getTabAuthorityRevision: () => authorityRev,
      now: () => 1_000,
      redactor: defaultRedactor,
      cdp: cdp.port,
      snapshotSettleConfig: { maxSettleMs: 0 },
    };

    const run = (deadlineAtMs = 5_000) =>
      capturePostActionSnapshot({
        deps: baseDeps,
        tabId: 10,
        lease,
        deadlineAtMs,
        signal: new AbortController().signal,
        summary: "Clicked",
        url: `${ORIGIN_A}/ok`,
        title: "OK",
        runtimeState: IDLE_STATE,
      });

    // Deadline insufficient
    expect(await run(1_500)).toEqual({ snapshotSkippedReason: "deadline_insufficient" });

    // Allowed url + blocked pendingUrl
    currentTab = { id: 10, url: `${ORIGIN_A}/ok`, pendingUrl: ORIGIN_BLOCKED } as chrome.tabs.Tab;
    expect(await run()).toEqual({ snapshotSkippedReason: "blocked_origin" });
    currentTab = { id: 10, url: `${ORIGIN_A}/ok`, title: "OK" } as chrome.tabs.Tab;

    // Paused
    paused = true;
    expect(await run()).toEqual({ snapshotSkippedReason: "authority_changed" });
    paused = false;

    // Unresolved navigation
    navPending = true;
    expect(await run()).toEqual({ snapshotSkippedReason: "navigation_pending" });
    navPending = false;

    // User detached
    cdp.markUserDetached(10, true);
    expect(await run()).toEqual({ snapshotSkippedReason: "capture_failed" });
    expect(cdp.port.attach).not.toHaveBeenCalled();
    cdp.markUserDetached(10, false);

    // Authority revision changes during capture -> publish() NOT called
    captureBehavior = async () => {
      authorityRev += 1;
      return { snapshot: makeSnapshot(), visibleRefs: [], publish: published };
    };
    expect(await run()).toEqual({ snapshotSkippedReason: "authority_changed" });
    expect(published).not.toHaveBeenCalled();

    // Late dialog during capture -> publish() NOT called
    captureBehavior = async () => {
      dialogs.fireOpening({
        dialogGeneration: "2",
        dialogType: "alert",
        hasBrowserHandler: false,
        message: { origin: ORIGIN_A, boundary: "b", content: "hi" },
        url: ORIGIN_A,
      });
      return { snapshot: makeSnapshot(), visibleRefs: [], publish: published };
    };
    expect(await run()).toEqual({ snapshotSkippedReason: "dialog_active" });
    expect(published).not.toHaveBeenCalled();
    dialogs.setActive(null);

    // Output budget exceeded (> 40,960 B) -> publish() NOT called
    captureBehavior = async () => ({
      snapshot: makeSnapshot({
        content: {
          origin: ORIGIN_A,
          boundary: "b",
          content: "\\".repeat(40_960 / 2 + 100),
        },
      }),
      visibleRefs: [],
      publish: published,
    });
    expect(await run()).toEqual({ snapshotSkippedReason: "output_budget_exceeded" });
    expect(published).not.toHaveBeenCalled();

    // Happy path commits publish() with exact double-escape budget
    (baseDeps.targetResolver.captureSnapshot as ReturnType<typeof vi.fn>).mockClear();
    captureBehavior = async () => ({
      snapshot: makeSnapshot(),
      visibleRefs: [],
      publish: published,
    });
    const ok = await run();
    expect("snapshot" in ok).toBe(true);
    expect(published).toHaveBeenCalledTimes(1);
    expect(INLINE_TARGET_RESPONSE_BYTES).toBe(9_472);
    expect(INLINE_SNAPSHOT_MAX_STATIC_TEXT_CHARS).toBe(160);
    expect(baseDeps.targetResolver.captureSnapshot).toHaveBeenCalledWith(
      10,
      lease.documentGeneration,
      {
        compact: true,
        maxNodes: INLINE_SNAPSHOT_MAX_NODES,
        maxSerializedContentBytes: expect.any(Number),
        doubleEscapeBudget: true,
        maxStaticTextChars: 160,
        maxValueChars: 80,
        maxLabelChars: 240,
        inlineFallbackInteractive: true,
        deferPublish: true,
      },
      expect.any(AbortSignal),
      cdp.port,
    );
    const happyOpts = (baseDeps.targetResolver.captureSnapshot as ReturnType<typeof vi.fn>).mock
      .calls[0]?.[2] as { maxSerializedContentBytes: number; doubleEscapeBudget: boolean };
    expect(happyOpts.doubleEscapeBudget).toBe(true);
    expect(happyOpts.maxSerializedContentBytes).toBeGreaterThan(7_500);
    expect(happyOpts.maxSerializedContentBytes).toBeLessThan(INLINE_TARGET_RESPONSE_BYTES);
  });

  it("shrinks adaptive inner budget for 2,048-char title/URL and deduplicates back-to-back tabs.get when !acquireNormalLane", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({ result: { value: { settled: true } } }));
    cdp.setAttached(10, "1");

    const longUrl = `${ORIGIN_A}/${"u".repeat(2_048)}`;
    const longTitle = "T".repeat(2_048);
    let tabsGetCallsBeforeCapture = -1;
    const tabsGet = vi.fn(
      async () => ({ id: 10, url: longUrl, title: longTitle }) as chrome.tabs.Tab,
    );
    const captureSnapshot = vi.fn(async () => {
      tabsGetCallsBeforeCapture = tabsGet.mock.calls.length;
      return {
        snapshot: makeSnapshot({
          url: longUrl.slice(0, 2_048),
          urlTruncated: true,
          title: longTitle.slice(0, 2_048),
          titleTruncated: true,
        }),
        visibleRefs: [],
        publish: () => true,
      };
    });

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: tabsGet,
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot,
          getTabNavRevision: vi.fn(() => 0),
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => 1_000,
        redactor: defaultRedactor,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: longUrl,
      title: longTitle,
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });

    expect("snapshot" in outcome).toBe(true);
    // Deduped: initial pre-check + post-settle check = 2 calls (NOT 3 back-to-back calls!).
    expect(tabsGetCallsBeforeCapture).toBe(2);
    const opts = (captureSnapshot.mock.calls[0] as unknown[])[2] as {
      maxSerializedContentBytes: number;
      maxStaticTextChars: number;
      maxValueChars: number;
      maxLabelChars: number;
      inlineFallbackInteractive: boolean;
    };
    expect(opts.maxStaticTextChars).toBe(160);
    expect(opts.maxValueChars).toBe(80);
    expect(opts.maxLabelChars).toBe(240);
    expect(opts.inlineFallbackInteractive).toBe(true);
    expect(opts.maxSerializedContentBytes).toBeGreaterThan(0);
    expect(opts.maxSerializedContentBytes).toBeLessThan(2_048);
  });

  it("truncates long data: URL in placeholder estimate and enforces 10,240 B spill cutoff on recapture", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");

    const veryLongUrl = `${ORIGIN_A}/${"a".repeat(20_000)}`;
    const captureBudgets: number[] = [];
    const dataOutcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: veryLongUrl, title: "Long Page" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(async (_t, _d, opts) => {
            captureBudgets.push((opts as { maxSerializedContentBytes: number }).maxSerializedContentBytes);
            return {
              snapshot: makeSnapshot({
                url: veryLongUrl.slice(0, 2_048),
                urlTruncated: true,
                title: "Long Page",
                titleTruncated: false,
                content: { origin: ORIGIN_A, boundary: "b", content: "ok" },
              }),
              visibleRefs: [],
              publish: () => true,
            };
          }),
          getTabNavRevision: vi.fn(() => 0),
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
      url: `${ORIGIN_A}/old`,
      title: "Old",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });
    expect("snapshot" in dataOutcome).toBe(true);
    expect(captureBudgets[0]).toBeGreaterThan(2_000);

    // Post-action URL/title growth + heavily escaped content triggers recapture once;
    // when recapture fits within 10,240 B it publishes, and when it still exceeds 10,240 B it skips.
    const measureMcp = (snap: SnapshotOutput, url: string, title: string): number => {
      const inner = JSON.stringify({
        v: 1,
        kind: "response",
        id: "00000000-0000-4000-8000-000000000000",
        body: {
          status: "ok",
          result: {
            tool: "browser_action",
            data: {
              tabId: 10,
              delta: {
                documentGeneration: "1",
                runtimeState: IDLE_STATE,
                summary: "Clicked",
                title,
                titleTruncated: snap.titleTruncated,
                url,
                urlTruncated: snap.urlTruncated,
                attachmentGeneration: "1",
                snapshot: snap,
                snapshotSettled: false,
              },
            },
          },
        },
      });
      return new TextEncoder().encode(
        JSON.stringify({ content: [{ type: "text", text: inner }], isError: false }),
      ).byteLength;
    };

    const grownUrl = `${ORIGIN_A}/${"u".repeat(1_200)}`;
    const grownTitle = "🚀你".repeat(250);
    const publishRecap = vi.fn(() => true);
    let callCount = 0;
    const recapOutcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/short`, title: "Short" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(async () => {
            callCount += 1;
            const text = callCount === 1 ? '\\"'.repeat(1_200) : "small";
            return {
              snapshot: makeSnapshot({
                url: grownUrl,
                urlTruncated: false,
                title: grownTitle,
                titleTruncated: false,
                content: { origin: ORIGIN_A, boundary: "b", content: text },
              }),
              visibleRefs: [],
              publish: publishRecap,
            };
          }),
          getTabNavRevision: vi.fn(() => 0),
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
      url: `${ORIGIN_A}/short`,
      title: "Short",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });
    expect(callCount).toBe(2);
    expect("snapshot" in recapOutcome).toBe(true);
    if ("snapshot" in recapOutcome) {
      expect(measureMcp(recapOutcome.snapshot, grownUrl, grownTitle)).toBeLessThanOrEqual(
        INLINE_SPILL_CUTOFF_BYTES,
      );
    }
    expect(publishRecap).toHaveBeenCalledTimes(1);

    // Heavily escaped metadata leaving zero space skips BEFORE calling captureSnapshot.
    const escapedUrl = `${ORIGIN_A}/${'"'.repeat(2_048)}`;
    const escapedTitle = "\\".repeat(2_048);
    const neverCapture = vi.fn();
    const skipOutcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: escapedUrl, title: escapedTitle })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: neverCapture,
          getTabNavRevision: vi.fn(() => 0),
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
      url: escapedUrl,
      title: escapedTitle,
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });
    expect(skipOutcome).toEqual({ snapshotSkippedReason: "output_budget_exceeded" });
    expect(neverCapture).not.toHaveBeenCalled();

    // Recapture that still exceeds 10,240 B (even if < 40,960 B!) drops with output_budget_exceeded.
    const publishOverflow = vi.fn(() => true);
    let overflowCalls = 0;
    const overflowOutcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/ok`, title: "OK" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(async () => {
            overflowCalls += 1;
            return {
              snapshot: makeSnapshot({
                content: { origin: ORIGIN_A, boundary: "b", content: '\\"'.repeat(1_800) },
              }),
              visibleRefs: [],
              publish: publishOverflow,
            };
          }),
          getTabNavRevision: vi.fn(() => 0),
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
      url: `${ORIGIN_A}/ok`,
      title: "OK",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });
    expect(overflowCalls).toBe(2);
    expect(overflowOutcome).toEqual({ snapshotSkippedReason: "output_budget_exceeded" });
    expect(publishOverflow).not.toHaveBeenCalled();
  });

  it("captures a large ordinary page of short links in a single real TargetResolver pass within 10,240 B", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const nodes = Array.from({ length: 400 }, (_, i) => ({
      nodeId: `lnk-${i + 1}`,
      backendDOMNodeId: 1_000 + i,
      role: { value: "link" },
      name: { value: i % 3 === 0 ? "" : i % 3 === 1 ? "A" : "Go" },
      frameId: "root",
      childIds: [],
    }));
    const cdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/links` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/links`, title: "Links" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Links" },
              frameId: "root",
              childIds: nodes.map((n) => n.nodeId),
            },
            ...nodes,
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
    const captureSpy = vi.spyOn(resolver, "captureSnapshot");

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/links`, title: "Links" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: resolver,
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => 1_000,
        redactor: defaultRedactor,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/links`,
      title: "Links",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });

    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect("snapshot" in outcome).toBe(true);
    if ("snapshot" in outcome) {
      expect(outcome.snapshot.truncated).toBe(true);
      expect(outcome.snapshot.content.content.length).toBeGreaterThan(0);
      const inner = JSON.stringify({
        v: 1,
        kind: "response",
        id: "00000000-0000-4000-8000-000000000000",
        body: {
          status: "ok",
          result: {
            tool: "browser_action",
            data: {
              tabId: 10,
              delta: {
                documentGeneration: "1",
                runtimeState: IDLE_STATE,
                summary: "Clicked",
                title: outcome.snapshot.title,
                titleTruncated: outcome.snapshot.titleTruncated,
                url: outcome.snapshot.url,
                urlTruncated: outcome.snapshot.urlTruncated,
                attachmentGeneration: "1",
                snapshot: outcome.snapshot,
                snapshotSettled: outcome.snapshotSettled,
              },
            },
          },
        },
      });
      const mcpBytes = new TextEncoder().encode(
        JSON.stringify({ content: [{ type: "text", text: inner }], isError: false }),
      ).byteLength;
      expect(mcpBytes).toBeLessThanOrEqual(INLINE_SPILL_CUTOFF_BYTES);
    }
  });

  it("fits > 7,500 B of plain prose inline in a single real TargetResolver pass within 10,240 B", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const proseNodes = Array.from({ length: 120 }, (_, i) => ({
      nodeId: `p-${i + 1}`,
      backendDOMNodeId: 2_000 + i,
      role: { value: "StaticText" },
      name: { value: `Paragraph ${i + 1} explains DNS routing and caching clearly with plain words.` },
      frameId: "root",
      childIds: [],
    }));
    const cdp = makeFakeCdpPort(async (_target, method) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "root", url: `${ORIGIN_A}/prose` } } };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: { url: `${ORIGIN_A}/prose`, title: "Prose" } } };
      }
      if (method === "DOM.getDocument") {
        return { root: { nodeId: 1, backendNodeId: 1, nodeName: "#document", children: [] } };
      }
      if (method === "Accessibility.getFullAXTree") {
        return {
          nodes: [
            {
              nodeId: "r",
              role: { value: "RootWebArea" },
              name: { value: "Prose" },
              frameId: "root",
              childIds: proseNodes.map((n) => n.nodeId),
            },
            ...proseNodes,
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
    const captureSpy = vi.spyOn(resolver, "captureSnapshot");

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/prose`, title: "Prose" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: resolver,
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => 1_000,
        redactor: defaultRedactor,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/prose`,
      title: "Prose",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });

    expect(captureSpy).toHaveBeenCalledTimes(1);
    expect("snapshot" in outcome).toBe(true);
    if ("snapshot" in outcome) {
      const contentBytes = new TextEncoder().encode(outcome.snapshot.content.content).byteLength;
      expect(contentBytes).toBeGreaterThan(7_500);
      const inner = JSON.stringify({
        v: 1,
        kind: "response",
        id: "00000000-0000-4000-8000-000000000000",
        body: {
          status: "ok",
          result: {
            tool: "browser_action",
            data: {
              tabId: 10,
              delta: {
                documentGeneration: "1",
                runtimeState: IDLE_STATE,
                summary: "Clicked",
                title: outcome.snapshot.title,
                titleTruncated: outcome.snapshot.titleTruncated,
                url: outcome.snapshot.url,
                urlTruncated: outcome.snapshot.urlTruncated,
                attachmentGeneration: "1",
                snapshot: outcome.snapshot,
                snapshotSettled: outcome.snapshotSettled,
              },
            },
          },
        },
      });
      const mcpBytes = new TextEncoder().encode(
        JSON.stringify({ content: [{ type: "text", text: inner }], isError: false }),
      ).byteLength;
      expect(mcpBytes).toBeLessThanOrEqual(INLINE_SPILL_CUTOFF_BYTES);
    }
  });

  it("skips or aborts recapture cleanly when captureDeadlineAtMs expires between first and second capture", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");

    // Case 1: deadline expires during first oversized capture -> second capture is skipped.
    let clock = 1_000;
    const publishFirst = vi.fn(() => true);
    const captureBeforeRetry = vi.fn(async () => {
      clock = 1_600; // >= captureDeadlineAtMs (2_000 - 500 = 1_500)
      return {
        snapshot: makeSnapshot({
          content: { origin: ORIGIN_A, boundary: "b", content: '\\"'.repeat(1_800) },
        }),
        visibleRefs: [],
        publish: publishFirst,
      };
    });
    const skippedRes = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/ok`, title: "OK" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: captureBeforeRetry,
          getTabNavRevision: vi.fn(() => 0),
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        now: () => clock,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 2_000,
      signal: new AbortController().signal,
      summary: "Clicked",
      url: `${ORIGIN_A}/ok`,
      title: "OK",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });
    expect(captureBeforeRetry).toHaveBeenCalledTimes(1);
    expect(skippedRes).toEqual({ snapshotSkippedReason: "deadline_insufficient" });
    expect(publishFirst).not.toHaveBeenCalled();

    // Case 2: deadline expires while second capture is running (resolve and throw).
    for (const mode of ["resolve", "throw"] as const) {
      clock = 1_000;
      const publishSecond = vi.fn(() => true);
      let calls = 0;
      const res = await capturePostActionSnapshot({
        deps: {
          policy,
          tabsApi: {
            get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/ok`, title: "OK" })),
          } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
          targetResolver: {
            captureSnapshot: vi.fn(async () => {
              calls += 1;
              if (calls === 1) {
                return {
                  snapshot: makeSnapshot({
                    content: { origin: ORIGIN_A, boundary: "b", content: '\\"'.repeat(1_800) },
                  }),
                  visibleRefs: [],
                  publish: publishSecond,
                };
              }
              clock = 1_600;
              if (mode === "throw") {
                throw new DOMException("Timed out", "AbortError");
              }
              return {
                snapshot: makeSnapshot({ content: { origin: ORIGIN_A, boundary: "b", content: "small" } }),
                visibleRefs: [],
                publish: publishSecond,
              };
            }),
            getTabNavRevision: vi.fn(() => 0),
          },
          attachmentCoordinator: attach,
          dialogCoordinator: dialogs.coordinator,
          now: () => clock,
          cdp: cdp.port,
          snapshotSettleConfig: { maxSettleMs: 0 },
        },
        tabId: 10,
        lease,
        deadlineAtMs: 2_000,
        signal: new AbortController().signal,
        summary: "Clicked",
        url: `${ORIGIN_A}/ok`,
        title: "OK",
        runtimeState: IDLE_STATE,
        skipSnapshotSettle: true,
      });
      expect(calls, mode).toBe(2);
      expect(res, mode).toEqual({ snapshotSkippedReason: "deadline_insufficient" });
      expect(publishSecond, mode).not.toHaveBeenCalled();
    }
  });
});

describe("buildPostActionDelta, dialog, wait, and upload integration", () => {
  it("runs inline snapshot BEFORE getFocusedRef so focusedRef uses freshly published refs", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    const order: string[] = [];

    const delta = await buildPostActionDelta(
      {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(async () => {
            order.push("snapshot");
            return { snapshot: makeSnapshot(), visibleRefs: [], publish: () => true };
          }),
          getTabNavRevision: vi.fn(() => 0),
        } as unknown as ActionTargetResolverPort,
        actionTarget: {
          getFocusedRef: vi.fn(async () => {
            order.push("focusedRef");
            return "@e1";
          }),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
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
      { url: `${ORIGIN_A}/page`, title: "Page" },
      "Clicked (left)",
      { includeSnapshot: true },
    );

    expect(order).toEqual(["snapshot", "focusedRef"]);
    expect(delta.focusedRef).toBe("@e1");
    expect(delta.snapshot?.refs).toEqual([]);
    expect(delta.snapshotSettled).toBe(false);
    expect("snapshotSkippedReason" in delta).toBe(false);
  });

  it("handles post-dialog chained dialog_active and busy-lane tab_busy cleanly", async () => {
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
        captureSnapshot: vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [] })),
        getTabNavRevision: vi.fn(() => 0),
        hasFrameTree: vi.fn(() => true),
      },
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      tabScheduler: scheduler,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "T" })),
      },
      isEffectivelyPaused: () => false,
      navigationTimeoutMs: 5_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
      now: () => Date.now(),
    } as unknown as M1SharedDeps;

    const dialogEnv = {
      v: 1,
      kind: "request",
      id: "d-1",
      clientSessionId: "client-1",
      connectionId: "conn-1",
      session: lease.session,
      deadlineMs: 5_000,
      command: {
        tool: "browser_dialog",
        params: { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      },
    } as Extract<Envelope, { kind: "request" }>;

    // Hold the normal lane longer than DIALOG_LANE_WAIT_MS before dialog is handled -> tab_busy
    let releaseLane!: () => void;
    let enteredBlocker!: () => void;
    const blockerReady = new Promise<void>((r) => {
      enteredBlocker = r;
    });
    const laneBlocker = scheduler.runNormalLane(
      10,
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      async () => {
        enteredBlocker();
        await new Promise<void>((r) => {
          releaseLane = r;
        });
      },
    );
    await blockerReady;
    dialogs.setActive({
      dialogGeneration: "1",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "hi" },
      url: ORIGIN_A,
    });
    const busyRes = await handleDialogCommand(
      sharedDeps,
      dialogEnv,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    releaseLane();
    await laneBlocker;
    expect(busyRes.handled).toBe(true);
    expect(busyRes.delta.snapshotSkippedReason).toBe("tab_busy");
    expect("snapshot" in busyRes.delta).toBe(false);

    // Chained follow-up dialog -> dialog_active without captureSnapshot
    (sharedDeps.targetResolver.captureSnapshot as ReturnType<typeof vi.fn>).mockClear();
    const followUp: DialogInfo = {
      dialogGeneration: "2",
      dialogType: "confirm",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "next" },
      url: ORIGIN_A,
    };
    (dialogs.coordinator.handleDialog as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      dialogs.setActive(followUp);
      return {
        tabId: 10,
        dialogGeneration: "1",
        handled: true,
        accepted: true,
        followUpDialog: followUp,
      };
    });
    const chainedRes = await handleDialogCommand(
      sharedDeps,
      dialogEnv,
      { tabId: 10, dialogGeneration: "1", action: "accept", includeSnapshot: true },
      new AbortController().signal,
      Date.now() + 5_000,
    );
    expect(chainedRes.delta.snapshotSkippedReason).toBe("dialog_active");
    expect(sharedDeps.targetResolver.captureSnapshot).not.toHaveBeenCalled();
  });

  it("handles wait approval (zero capture), dialog active: true (dialog_active), and preserves elapsedMs on satisfied wait", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    let mono = 100;
    const captureSpy = vi.fn(async () => {
      mono += 500; // Simulate snapshot taking 500ms after condition satisfied.
      return { snapshot: makeSnapshot(), visibleRefs: [], publish: () => true };
    });

    const waitHandlers = createWaitHandlers({
      policy,
      cdp: cdp.port,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/done`, title: "Done" })),
      } as unknown as NonNullable<Parameters<typeof createWaitHandlers>[0]["tabsApi"]>,
      targetResolver: {
        captureSnapshot: captureSpy,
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
      approvalStore: {
        waitForStatus: vi.fn(async () => ({ satisfied: true, status: "approved" })),
      } as unknown as Parameters<typeof createWaitHandlers>[0]["approvalStore"],
      getIdentity: () => ({ profileId: "p1", browserSessionId: "bs1" }),
      now: () => 1_000,
      perfNow: () => mono,
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const env: RequestEnvelope = {
      v: 1,
      kind: "request",
      id: "w-1",
      clientSessionId: "client-1",
      deadlineMs: 5_000,
      command: {
        tool: "browser_wait",
        params: {
          tabId: 10,
          condition: { kind: "approval", approvalId: "apr-1" },
          includeSnapshot: true,
        },
      },
    };

    const approvalRes = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "approval", approvalId: "apr-1" }, includeSnapshot: true },
      lease,
      6_000,
      new AbortController().signal,
    );
    expect(approvalRes.delta).toBeNull();
    expect(captureSpy).not.toHaveBeenCalled();

    dialogs.setActive({
      dialogGeneration: "3",
      dialogType: "alert",
      hasBrowserHandler: false,
      message: { origin: ORIGIN_A, boundary: "b", content: "dlg" },
      url: ORIGIN_A,
    });
    const dlgRes = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "dialog", active: true }, includeSnapshot: true },
      lease,
      6_000,
      new AbortController().signal,
    );
    expect(dlgRes.satisfied).toBe(true);
    expect(dlgRes.delta?.snapshotSkippedReason).toBe("dialog_active");
    expect(captureSpy).not.toHaveBeenCalled();

    dialogs.setActive(null);
    const urlRes = await waitHandlers.wait(
      env,
      { tabId: 10, condition: { kind: "url", pattern: "/done" }, includeSnapshot: true },
      lease,
      6_000,
      new AbortController().signal,
    );
    expect(urlRes.satisfied).toBe(true);
    expect(urlRes.elapsedMs).toBe(0); // Recorded BEFORE the 500ms snapshot capture!
    expect(urlRes.delta?.snapshot?.refs).toEqual([]);
  });

  it("preserves includeSnapshot through m1-handlers-upload and binds hash only when true", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async (_t, method) => {
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "INPUT", attributes: ["type", "file"] } };
      }
      return {};
    });
    cdp.setAttached(10, "1");

    const seenHashes: string[] = [];
    const gate: M4GatePort = {
      getApprovalContinuation: () => undefined,
      getRequester: () => ({ clientSessionId: "client-1" }),
      validateContinuationIfPresent: async () => ({ ok: true }),
      checkOrConsume: vi.fn(async (input) => {
        seenHashes.push(input.normalizedParamsHash);
        return { ok: true as const };
      }),
    };

    const captureSpy = vi.fn(async () => ({ snapshot: makeSnapshot(), visibleRefs: [], publish: () => true }));
    const uploadHandler = createUploadHandler({
      policy,
      tabsApi: {
        get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/`, title: "U" })),
      } as unknown as NonNullable<Parameters<typeof createUploadHandler>[0]["tabsApi"]>,
      targetResolver: {
        pinRefIdentity: vi.fn(() => ({
          ref: "@e1",
          tabId: 10,
          attachmentGeneration: "1",
          documentGeneration: lease.documentGeneration,
          frameId: "root",
          sessionId: null,
          sessionIncarnation: 1,
          origin: ORIGIN_A,
          backendNodeId: 77,
          childDocRevision: 0,
          ancestorFrameDeps: [],
        })),
        verifyPinnedRecipient: vi.fn(),
        getFrameEntry: vi.fn(() => ({
          frameId: "root",
          parentFrameId: null,
          sessionId: null,
          sessionIncarnation: 1,
          url: `${ORIGIN_A}/`,
          origin: ORIGIN_A,
          allowed: true,
        })),
        getSessionIncarnation: vi.fn(() => 1),
        getChildDocRevision: vi.fn(() => 0),
        isFrameAndAncestorsAllowedById: vi.fn(() => true),
        captureSnapshot: captureSpy,
        getTabNavRevision: vi.fn(() => 0),
      } as unknown as ActionTargetResolverPort,
      actionTarget: {
        getFocusedRef: vi.fn(async () => null),
      } as unknown as Parameters<typeof createUploadHandler>[0]["actionTarget"],
      attachmentCoordinator: attach,
      dialogCoordinator: dialogs.coordinator,
      scheduler: {
        getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        runNormalLane: vi.fn(async (_t, _l, dl, _s, op) => op(makeOperationContext(10, cdp.port, dl))),
      } as unknown as Parameters<typeof createUploadHandler>[0]["scheduler"],
      getStagingRoot: () => "C:\\staging",
      isAllowedFileSchemeAccess: async () => true,
      now: () => 1_000,
      snapshotSettleConfig: { maxSettleMs: 0 },
    });

    const m1Deps = {
      policy,
      uploadHandler,
      inFlight: new Map(),
      navigationTimeoutMs: 5_000,
      now: () => 1_000,
      getIdentity: () => ({ profileId: "p1", browserSessionId: "bs1", instanceId: "i1" }),
      isEffectivelyPaused: () => false,
      externalGetM4GateForEnv: () => gate,
    } as unknown as M1SharedDeps;

    const sendUpload = async (includeSnapshot?: boolean | null) => {
      const env: Extract<Envelope, { kind: "upload_dispatch" }> = {
        v: 1,
        kind: "upload_dispatch",
        id: `up-${String(includeSnapshot)}`,
        clientSessionId: "client-1",
        connectionId: "conn-1",
        profileId: "p1",
        session: lease.session,
        deadlineMs: 5_000,
        tabId: 10,
        target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
        stagingIds: ["stg-1"],
        resolvedFiles: [
          {
            stagingId: "stg-1",
            fileName: "a.txt",
            stagedPath: "C:\\staging\\a.txt",
            byteSize: 4,
          },
        ],
        includeSnapshot,
      };
      return handleUploadDispatchEnvelope(m1Deps, env, {});
    };

    const rOmitted = await sendUpload(undefined);
    const rFalse = await sendUpload(false);
    const rNull = await sendUpload(null);
    const rTrue = await sendUpload(true);

    expect(seenHashes).toHaveLength(4);
    expect(seenHashes[1]).toBe(seenHashes[0]);
    expect(seenHashes[2]).toBe(seenHashes[0]);
    expect(seenHashes[3]).not.toBe(seenHashes[0]);
    const okBody = (rTrue as Extract<Envelope, { kind: "response" }>).body;
    expect(okBody.status, JSON.stringify(okBody)).toBe("ok");
    expect(captureSpy).toHaveBeenCalledTimes(1);
    if (okBody.status === "ok") {
      const res = okBody.result as Extract<CommandResponse, { tool: "browser_upload_files" }>;
      expect(res.data.delta.snapshot?.refs).toEqual([]);
    }
    expect((rOmitted as Extract<Envelope, { kind: "response" }>).body.status).toBe("ok");
    expect((rFalse as Extract<Envelope, { kind: "response" }>).body.status).toBe("ok");
    expect((rNull as Extract<Envelope, { kind: "response" }>).body.status).toBe("ok");

    const expectedTrueHash = await computeNormalizedParamsHash("browser_upload_files", {
      tabId: 10,
      target: { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" },
      stagingIds: ["stg-1"],
      dispatchEvents: false,
      includeSnapshot: true,
    });
    expect(seenHashes[3]).toBe(expectedTrueHash);
  });

  it("never fails a confirmed action when optional snapshot times out with pending raw CDP", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => new Promise(() => {}));
    cdp.setAttached(10, "1");

    const delta = await buildPostActionDelta(
      {
        policy,
        targetResolver: {
          captureSnapshot: vi.fn(
            (_t, _d, _o, signal) =>
              new Promise((_resolve, reject) => {
                signal?.addEventListener(
                  "abort",
                  () => reject(new PolicyError(makeProtocolError("TIMEOUT", "timed out", "not_started", false))),
                  { once: true },
                );
              }),
          ),
          getTabNavRevision: vi.fn(() => 0),
        } as unknown as ActionTargetResolverPort,
        actionTarget: {
          getFocusedRef: vi.fn(async () => null),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["actionTarget"],
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        scheduler: {
          getRuntimeStateSnapshot: vi.fn(() => ({ state: IDLE_STATE })),
        } as unknown as Parameters<typeof buildPostActionDelta>[0]["scheduler"],
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      makeOperationContext(10, cdp.port, Date.now() + 800),
      lease,
      { clientSessionId: "client-1" },
      { url: `${ORIGIN_A}/page`, title: "Page" },
      "Clicked (left)",
      { includeSnapshot: true },
    );

    expect(delta.summary).toBe("Clicked (left)");
    expect(delta.snapshotSkippedReason).toBe("deadline_insufficient");
    expect("snapshot" in delta).toBe(false);
  });

  it("re-truncates inline snapshot url and title after re-redaction so masks cannot exceed 2,048 chars", async () => {
    const { policy, lease } = await makePolicyAndLease(10);
    const dialogs = makeDialogCoordinator();
    const attach = makeAttachmentCoordinator();
    const cdp = makeFakeCdpPort(async () => ({}));
    cdp.setAttached(10, "1");
    await policy.updateAttachmentGeneration(10, "1");

    const urlBase = `${ORIGIN_A}/${"a".repeat(2048 - ORIGIN_A.length - 1 - 8)}`;
    const rawUrl = `${urlBase}?token=x`;
    const rawTitle = `${"t".repeat(2048 - 8)} token=x`;
    expect(rawUrl.length).toBe(2048);
    expect(rawTitle.length).toBe(2048);

    const outcome = await capturePostActionSnapshot({
      deps: {
        policy,
        tabsApi: {
          get: vi.fn(async () => ({ id: 10, url: `${ORIGIN_A}/page`, title: "Page" })),
        } as unknown as NonNullable<Parameters<typeof capturePostActionSnapshot>[0]["deps"]["tabsApi"]>,
        targetResolver: {
          captureSnapshot: vi.fn(async () => ({
            snapshot: makeSnapshot({
              url: rawUrl,
              urlTruncated: false,
              title: rawTitle,
              titleTruncated: false,
              content: { origin: ORIGIN_A, boundary: "b", content: "ok" },
            }),
            visibleRefs: [],
            publish: vi.fn(() => true),
          })),
          getTabNavRevision: vi.fn(() => 0),
        },
        attachmentCoordinator: attach,
        dialogCoordinator: dialogs.coordinator,
        redactor: defaultRedactor,
        now: () => 1_000,
        cdp: cdp.port,
        snapshotSettleConfig: { maxSettleMs: 0 },
      },
      tabId: 10,
      lease,
      deadlineAtMs: 5_000,
      signal: new AbortController().signal,
      summary: "Navigated",
      url: `${ORIGIN_A}/page`,
      title: "Page",
      runtimeState: IDLE_STATE,
      skipSnapshotSettle: true,
    });

    expect("snapshot" in outcome).toBe(true);
    if ("snapshot" in outcome) {
      expect(outcome.snapshot.url.length).toBeLessThanOrEqual(2048);
      expect(outcome.snapshot.title.length).toBeLessThanOrEqual(2048);
      expect(outcome.snapshot.urlTruncated).toBe(true);
      expect(outcome.snapshot.titleTruncated).toBe(true);
    }
  });
});
