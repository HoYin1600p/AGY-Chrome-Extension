import { describe, expect, it, vi } from "vitest";

import type {
  ApprovalId,
  CommandRequest,
  Envelope,
  OperationId,
  RefTarget,
  Settings,
} from "../../shared/generated/protocol.js";
import { isApprovalPendingError } from "../../shared/metadata.js";
import { createActionTarget } from "../action-target.js";
import { createApprovalStore } from "../approval-store.js";
import { CdpSessionTracker } from "../cdp-session-tracker.js";
import { DownloadTracker } from "../download-tracker.js";
import { createEvalHandler } from "../eval-handler.js";
import { createHumanHandoffManager } from "../human-handoff.js";
import { M1Handlers } from "../m1-handlers.js";
import { UNBOUND_TAB_ID } from "../m4-constants.js";
import { createM4Gate } from "../m4-gate.js";
import type { UploadHandlerPort } from "../m4-ports.js";
import { MinPolicy, PolicyError, makeProtocolError } from "../min-policy.js";
import { NativeBridge, PROFILE_SYNC_PING_PREFIX, type NativePortLike } from "../native-bridge.js";
import { createPolicyEngine } from "../policy-engine.js";
import { ScreenshotConcurrencyGate, handleScreenshot } from "../read-handlers.js";
import { defaultRedactor } from "../redactor.js";
import { createSettingsStore } from "../settings-store.js";
import { TabScheduler } from "../tab-scheduler.js";
import { createUploadHandler } from "../upload-handler.js";
import { createWaitHandlers } from "../wait-handlers.js";

function createMemoryStorage() {
  const data = new Map<string, unknown>();
  return {
    raw: data,
    async get(keys?: string | string[] | Record<string, unknown> | null) {
      if (keys === undefined || keys === null) {
        return Object.fromEntries(data.entries());
      }
      if (typeof keys === "string") {
        return data.has(keys) ? { [keys]: data.get(keys) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (data.has(k)) out[k] = data.get(k);
        }
        return out;
      }
      const out: Record<string, unknown> = {};
      for (const [k, def] of Object.entries(keys)) {
        out[k] = data.has(k) ? data.get(k) : def;
      }
      return out;
    },
    async set(items: Record<string, unknown>) {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    },
  };
}

function makeFakeCdp() {
  const eventListeners = new Set<(event: { source: { tabId?: number; sessionId?: string }; method: string; params?: unknown }) => void>();
  const detachListeners = new Set<(event: { tabId?: number; reason: string; attachmentGeneration?: string; detachOrigin?: "browser" | "programmatic" }) => void>();
  const attachedTabs = new Map<number, string>();
  let nextAtt = 1;

  return {
    sendCommand: vi.fn(
      async (
        _target: unknown,
        _method: string,
        _params?: unknown,
      ): Promise<Record<string, unknown>> => ({}),
    ),
    attach: vi.fn(async (tabId: number) => {
      const gen = String(nextAtt++);
      attachedTabs.set(tabId, gen);
      return gen;
    }),
    detach: vi.fn(async (tabId: number) => {
      attachedTabs.delete(tabId);
    }),
    isAttached: vi.fn((tabId: number) => attachedTabs.has(tabId)),
    getAttachmentGeneration: vi.fn((tabId: number) => attachedTabs.get(tabId)),
    getPhysicalAttachId: vi.fn((tabId: number) =>
      attachedTabs.has(tabId) ? `phys_${attachedTabs.get(tabId)}` : undefined,
    ),
    getTargets: vi.fn(async () => []),
    onEvent: vi.fn((cb: (event: { source: { tabId?: number; sessionId?: string }; method: string; params?: unknown }) => void) => {
      eventListeners.add(cb);
      return () => eventListeners.delete(cb);
    }),
    onDetach: vi.fn((cb: (event: { tabId?: number; reason: string; attachmentGeneration?: string; detachOrigin?: "browser" | "programmatic" }) => void) => {
      detachListeners.add(cb);
      return () => detachListeners.delete(cb);
    }),
    emitEvent(event: { source: { tabId?: number; sessionId?: string }; method: string; params?: unknown }) {
      for (const cb of eventListeners) cb(event);
    },
    setAttached(tabId: number, gen: string) {
      attachedTabs.set(tabId, gen);
    },
  };
}

function makeFakeTabs(initialTabs: chrome.tabs.Tab[] = []) {
  const byId = new Map<number, chrome.tabs.Tab>();
  let nextId = 100;
  for (const t of initialTabs) {
    if (typeof t.id === "number") {
      byId.set(t.id, { ...t });
      nextId = Math.max(nextId, t.id + 1);
    }
  }
  return {
    byId,
    get: vi.fn(async (tabId: number) => {
      const t = byId.get(tabId);
      if (!t) throw new Error(`Tab ${tabId} not found`);
      return { ...t };
    }),
    query: vi.fn(async () => [...byId.values()].map((t) => ({ ...t }))),
    create: vi.fn(async (props: chrome.tabs.CreateProperties) => {
      const id = nextId++;
      const tab: chrome.tabs.Tab = {
        id,
        index: 0,
        windowId: props.windowId ?? 1,
        active: props.active ?? false,
        pinned: false,
        highlighted: false,
        incognito: false,
        selected: false,
        discarded: false,
        autoDiscardable: true,
        groupId: -1,
        url: props.url ?? "about:blank",
        title: "Created",
        frozen: false,
        lastAccessed: Date.now(),
      };
      byId.set(id, tab);
      return { ...tab };
    }),
    update: vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
      const t = byId.get(tabId);
      if (!t) throw new Error("not found");
      const next = { ...t, ...(props.url ? { url: props.url } : {}) };
      byId.set(tabId, next);
      return { ...next };
    }),
    remove: vi.fn(async (tabIds: number | number[]) => {
      const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
      for (const id of ids) byId.delete(id);
    }),
    reload: vi.fn(async () => undefined),
    goBack: vi.fn(async () => undefined),
    goForward: vi.fn(async () => undefined),
  };
}

function makeRequest(
  id: string,
  clientSessionId: string,
  command: CommandRequest,
  extra: Partial<Extract<Envelope, { kind: "request" }>> = {},
): Extract<Envelope, { kind: "request" }> {
  return {
    v: 1,
    kind: "request",
    id,
    clientSessionId,
    connectionId: "conn_1",
    session: "sess_1",
    deadlineMs: 5_000,
    command,
    ...extra,
  };
}

function makeFakeNativePort() {
  const msgListeners = new Set<(msg: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const posted: unknown[] = [];
  const port: NativePortLike = {
    postMessage(msg: unknown) {
      posted.push(msg);
    },
    disconnect() {
      for (const cb of disconnectListeners) cb();
    },
    onMessage: {
      addListener: (cb) => msgListeners.add(cb),
      removeListener: (cb) => msgListeners.delete(cb),
    },
    onDisconnect: {
      addListener: (cb) => disconnectListeners.add(cb),
      removeListener: (cb) => disconnectListeners.delete(cb),
    },
  };
  return {
    port,
    posted,
    emitMessage(msg: unknown) {
      for (const cb of msgListeners) cb(msg);
    },
    emitDisconnect() {
      for (const cb of disconnectListeners) cb();
    },
  };
}

async function setupStack(options: {
  autonomyMode?: Settings["autonomyMode"];
  uploadAllowedRoots?: string[];
  initialTabs?: chrome.tabs.Tab[];
  uploadHandler?: UploadHandlerPort;
} = {}) {
  const localStorage = createMemoryStorage();
  const sessionStorage = createMemoryStorage();
  const policy = new MinPolicy({ storage: sessionStorage });
  const settingsStore = createSettingsStore({ storage: localStorage });
  await settingsStore.ensureInit();
  if (options.autonomyMode || options.uploadAllowedRoots) {
    await settingsStore.update({
      ...(options.autonomyMode ? { autonomyMode: options.autonomyMode } : {}),
      ...(options.uploadAllowedRoots ? { uploadAllowedRoots: options.uploadAllowedRoots } : {}),
    });
  }
  policy.setDomainRuleChecker((u) => settingsStore.evaluateDomainRules(u));
  policy.setExplicitBlockChecker((u) =>
    settingsStore.isDomainExplicitlyBlocked(u)
      ? makeProtocolError("ACTION_DENIED_BY_POLICY", "Blocked", "not_started", false)
      : null,
  );
  const approvalStore = createApprovalStore({ storage: sessionStorage, redactor: defaultRedactor });
  await approvalStore.ensureInit();
  const policyEngine = createPolicyEngine({ settingsStore });
  const cdp = makeFakeCdp();
  const tabsApi = makeFakeTabs(options.initialTabs);
  const downloadTracker = new DownloadTracker({ redactor: defaultRedactor });
  await downloadTracker.ensureInit();
  const humanHandoff = createHumanHandoffManager({
    storage: sessionStorage,
    drainCeilingMs: 100,
    isGloballyPaused: () => policyEngine.isPaused() || policy.isPaused(),
    getPendingApprovalCount: () => approvalStore.listPendingForUi().length,
  });
  await humanHandoff.ensureInit();

  const mockDialogCoordinator = {
    hasActiveDialog: vi.fn(() => false),
    getActiveDialog: vi.fn(() => null),
    getDialogInfoForRequester: vi.fn(() => null),
    listActiveDialogsForRequester: vi.fn(() => []),
    subscribeDialogOpening: vi.fn(() => () => undefined),
    waitForDialogState: vi.fn(async () => null),
    handleDialog: vi.fn(async (_tabId: number, params: { dialogGeneration: string; action: string }) => ({
      dialogGeneration: params.dialogGeneration,
      accepted: params.action === "accept",
      handled: true,
    })),
    onPhysicalDetach: vi.fn(),
  };

  const mockAttachmentCoordinator = {
    getReadiness: vi.fn(() => "fully_prepared" as const),
    getAttachmentGeneration: vi.fn((tabId: number) => cdp.getAttachmentGeneration(tabId)),
    getPhysicalAttachId: vi.fn((tabId: number) => cdp.getPhysicalAttachId(tabId)),
    isRecoveryEligible: vi.fn(() => true),
    countOtherUsers: vi.fn(() => 0),
    attachOnly: vi.fn(async (tabId: number) => ({
      attachmentGeneration: await cdp.attach(tabId),
      physicalAttachId: cdp.getPhysicalAttachId(tabId)!,
    })),
    ensureDialogObservable: vi.fn(async (tabId: number) => ({
      attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      physicalAttachId: cdp.getPhysicalAttachId(tabId) ?? "phys_1",
    })),
    ensureFullyPrepared: vi.fn(async (tabId: number) => ({
      attachmentGeneration: cdp.getAttachmentGeneration(tabId) ?? "1",
      physicalAttachId: cdp.getPhysicalAttachId(tabId) ?? "phys_1",
    })),
    detachTab: vi.fn(async (tabId: number) => {
      await cdp.detach(tabId);
    }),
    registerUser: vi.fn(() => ({ id: "u1", release: vi.fn() })),
    reserveLogicalGeneration: vi.fn(async (tabId: number) => ({
      tabId,
      nextGeneration: String(Number(cdp.getAttachmentGeneration(tabId) ?? "0") + 1),
    })),
    commitLogicalGeneration: vi.fn(() => true),
    abortReservedGeneration: vi.fn(),
    reconcileAttachment: vi.fn(async () => ({ mode: "none" as const })),
    markUnprepared: vi.fn(),
    clearPersistedGeneration: vi.fn(async () => undefined),
    emergencyDetachAll: vi.fn(async () => undefined),
    hasDialog: vi.fn(() => false),
  };

  const scheduler = new TabScheduler({
    cdp: cdp as never,
    attachmentCoordinator: mockAttachmentCoordinator as never,
    dialogCoordinator: mockDialogCoordinator as never,
    isPaused: () => policyEngine.isPaused() || policy.isPaused(),
    isLeaseCurrent: (lease) => policy.isLeaseCurrent(policy.makeOwnershipToken(lease)),
    getDocumentGeneration: (tabId) => policy.getDocumentGeneration(tabId),
    isTabBlocked: (tabId) => humanHandoff.getTabState(tabId) === "waiting_for_human",
    isAdmissionBlocked: (tabId) => humanHandoff.isAdmissionBlocked(tabId),
    getTabAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
    getTabHumanAuthority: (tabId) =>
      policyEngine.isPaused() || policy.isPaused()
        ? "paused"
        : humanHandoff.isAdmissionBlocked(tabId)
          ? "waiting_for_human"
          : "active",
  });

  const waitHandlers = createWaitHandlers({
    policy,
    cdp: cdp as never,
    tabsApi: tabsApi as never,
    targetResolver: {
      hasFrameTree: () => true,
      hasProtectedFrames: () => false,
      getProtectedObservationRevision: () => 0,
      getTabNavRevision: () => 0,
      onTabDetached: () => undefined,
      onDocumentNavigated: () => undefined,
    } as never,
    actionTarget: {} as never,
    attachmentCoordinator: mockAttachmentCoordinator as never,
    dialogCoordinator: mockDialogCoordinator as never,
    lifecycleTracker: {
      onPhysicalDetach: () => undefined,
      markPendingNavigation: () => 0,
      clearPendingNavigation: () => undefined,
    } as never,
    scheduler,
    approvalStore,
    downloadTracker,
    getIdentity: () => ({
      profileId: "prof_test",
      browserSessionId: "bs_test",
    }),
    isPaused: () => policyEngine.isPaused() || policy.isPaused(),
  });

  const handlers = new M1Handlers({
    policy,
    debuggerTransport: cdp as never,
    attachmentCoordinator: mockAttachmentCoordinator as never,
    dialogCoordinator: mockDialogCoordinator as never,
    tabScheduler: scheduler,
    waitHandlers,
    policyEngine,
    approvalStore,
    humanHandoff,
    downloadTracker,
    uploadHandler: options.uploadHandler,
    redactor: defaultRedactor,
    tabsApi: tabsApi as never,
    getIdentity: () => ({
      profileId: "prof_test",
      browserSessionId: "bs_test",
      instanceId: "inst_test",
      extensionVersion: "0.1.0",
    }),
    isConnected: () => true,
    isPaused: () => policyEngine.isPaused() || policy.isPaused(),
    getAutonomyMode: () => settingsStore.get().autonomyMode,
    useTabGroup: false,
  });

  return {
    localStorage,
    sessionStorage,
    policy,
    settingsStore,
    approvalStore,
    policyEngine,
    cdp,
    tabsApi,
    downloadTracker,
    humanHandoff,
    mockDialogCoordinator,
    mockAttachmentCoordinator,
    scheduler,
    handlers,
  };
}

describe("M4 Phase B2 integration", () => {
  it("handles strict-mode unbound tab_open (tabId: 0), approval observer wait, foreign-requester isolation, and retry", async () => {
    const { handlers, approvalStore, tabsApi } = await setupStack({ autonomyMode: "strict" });

    // First attempt emits wire-exact APPROVAL_PENDING without creating a tab.
    const openEnv = makeRequest("req_open_1", "client_a", {
      tool: "browser_tab_open",
      params: { url: "https://example.com/", active: false, claim: true },
    });
    const res1 = await handlers.handleEnvelope(openEnv);
    expect(res1?.kind).toBe("response");
    if (res1?.kind !== "response" || res1.body.status !== "error") throw new Error("expected APPROVAL_PENDING");
    expect(isApprovalPendingError(res1.body.error)).toBe(true);
    expect(tabsApi.create).not.toHaveBeenCalled();

    const details = res1.body.error.details as {
      approvalId: ApprovalId;
      operationId: OperationId;
      expiresAtMs: number;
    };
    expect(Object.keys(details).sort()).toEqual(["approvalId", "expiresAtMs", "operationId"]);

    // Foreign client cannot see pending approval in browser_status.
    const foreignStatus = await handlers.handleEnvelope(
      makeRequest("req_stat_b", "client_b", { tool: "browser_status", params: {} }),
    );
    expect(foreignStatus?.kind === "response" && foreignStatus.body.status === "ok").toBe(true);
    if (foreignStatus?.kind === "response" && foreignStatus.body.status === "ok" && foreignStatus.body.result.tool === "browser_status") {
      expect(foreignStatus.body.result.data.pendingApprovals).toHaveLength(0);
    }

    // Owning client sees it and waits on tabId: 0 BEFORE assertOwnership().
    const ownerStatus = await handlers.handleEnvelope(
      makeRequest("req_stat_a", "client_a", { tool: "browser_status", params: {} }),
    );
    if (ownerStatus?.kind === "response" && ownerStatus.body.status === "ok" && ownerStatus.body.result.tool === "browser_status") {
      expect(ownerStatus.body.result.data.pendingApprovals).toHaveLength(1);
    }

    const waitPromise = handlers.handleEnvelope(
      makeRequest("req_wait_a", "client_a", {
        tool: "browser_wait",
        params: {
          tabId: UNBOUND_TAB_ID,
          timeoutMs: 2_000,
          condition: { kind: "approval", approvalId: details.approvalId },
        },
      }),
    );

    // Foreign client cannot satisfy the approval wait.
    const foreignWait = await handlers.handleEnvelope(
      makeRequest("req_wait_b", "client_b", {
        tool: "browser_wait",
        params: {
          tabId: UNBOUND_TAB_ID,
          timeoutMs: 500,
          condition: { kind: "approval", approvalId: details.approvalId },
        },
      }),
    );
    expect(foreignWait?.kind === "response" && foreignWait.body.status === "ok").toBe(true);
    if (foreignWait?.kind === "response" && foreignWait.body.status === "ok" && foreignWait.body.result.tool === "browser_wait") {
      expect(foreignWait.body.result.data.satisfied).toBe(false);
      expect(foreignWait.body.result.data.delta).toBeNull();
    }

    // Approve and watch observer resolve with delta: null.
    await approvalStore.approve(details.approvalId);
    const waitRes = await waitPromise;
    expect(waitRes?.kind === "response" && waitRes.body.status === "ok").toBe(true);
    if (waitRes?.kind === "response" && waitRes.body.status === "ok" && waitRes.body.result.tool === "browser_wait") {
      expect(waitRes.body.result.data.satisfied).toBe(true);
      expect(waitRes.body.result.data.delta).toBeNull();
    }

    // Retry with approvalContinuation creates the tab.
    const retryRes = await handlers.handleEnvelope(
      makeRequest(
        "req_open_2",
        "client_a",
        { tool: "browser_tab_open", params: { url: "https://example.com/", active: false, claim: true } },
        { approvalContinuation: { approvalId: details.approvalId, operationId: details.operationId } },
      ),
    );
    expect(retryRes?.kind === "response" && retryRes.body.status === "ok").toBe(true);
    expect(tabsApi.create).toHaveBeenCalledTimes(1);

    // Single-use grant cannot be replayed.
    const replayRes = await handlers.handleEnvelope(
      makeRequest(
        "req_open_3",
        "client_a",
        { tool: "browser_tab_open", params: { url: "https://example.com/", active: false, claim: true } },
        { approvalContinuation: { approvalId: details.approvalId, operationId: details.operationId } },
      ),
    );
    expect(replayRes?.kind === "response" && replayRes.body.status === "error").toBe(true);
  });

  it("gates strict-mode browser_dialog on the control lane while dialog is active", async () => {
    const { handlers, policy, approvalStore, mockDialogCoordinator, cdp } = await setupStack({
      autonomyMode: "strict",
      initialTabs: [{ id: 10, windowId: 1, index: 0, active: true, pinned: false, highlighted: false, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, url: "https://example.com/dialog", frozen: false, lastAccessed: 0 }],
    });
    cdp.setAttached(10, "1");
    await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 10,
      attachmentGeneration: "1",
    });
    mockDialogCoordinator.hasActiveDialog.mockReturnValue(true);
    mockDialogCoordinator.getDialogInfoForRequester.mockReturnValue({
      dialogGeneration: "7",
      dialogType: "confirm",
      message: {
        boundary: "untrusted_dlg_1",
        content: "Proceed?",
        origin: "https://example.com",
      },
      url: "https://example.com/dialog",
      hasBrowserHandler: false,
    } as never);

    const req = makeRequest("req_dlg_1", "client_a", {
      tool: "browser_dialog",
      params: { tabId: 10, dialogGeneration: "7", action: "accept" },
    });
    const r1 = await handlers.handleEnvelope(req);
    expect(r1?.kind === "response" && r1.body.status === "error").toBe(true);
    if (r1?.kind !== "response" || r1.body.status !== "error") return;
    expect(isApprovalPendingError(r1.body.error)).toBe(true);
    expect(mockDialogCoordinator.handleDialog).not.toHaveBeenCalled();

    const det = r1.body.error.details as { approvalId: ApprovalId; operationId: OperationId };
    await approvalStore.approve(det.approvalId);

    const r2 = await handlers.handleEnvelope(
      makeRequest(
        "req_dlg_2",
        "client_a",
        { tool: "browser_dialog", params: { tabId: 10, dialogGeneration: "7", action: "accept" } },
        { approvalContinuation: { approvalId: det.approvalId, operationId: det.operationId } },
      ),
    );
    expect(r2?.kind === "response" && r2.body.status === "ok" ? "ok" : JSON.stringify(r2)).toBe("ok");
    expect(mockDialogCoordinator.handleDialog).toHaveBeenCalledTimes(1);
  });

  it("handles browser_wait(kind: 'download') through real M1Handlers.handleEnvelope", async () => {
    const { handlers, policy, downloadTracker } = await setupStack({
      initialTabs: [{ id: 12, windowId: 1, index: 0, active: true, pinned: false, highlighted: false, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, url: "https://example.com/", frozen: false, lastAccessed: 0 }],
    });
    await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 12,
    });

    const waitPromise = handlers.handleEnvelope(
      makeRequest("req_dl_wait", "client_a", {
        tool: "browser_wait",
        params: {
          tabId: 12,
          timeoutMs: 2_000,
          condition: { kind: "download", state: "complete", filenameContains: "report.pdf" },
        },
      }),
    );

    setTimeout(() => {
      downloadTracker.onCdpEvent({
        source: { tabId: 12 },
        method: "Page.downloadWillBegin",
        params: {
          guid: "guid_42",
          url: "https://example.com/report.pdf",
          suggestedFilename: "report.pdf",
        },
      });
      downloadTracker.handleDownloadCreated({
        id: 42,
        url: "https://example.com/report.pdf",
        finalUrl: "https://example.com/report.pdf",
        referrer: "https://example.com/",
        filename: "/tmp/downloads/report.pdf",
        incognito: false,
        danger: "safe",
        mime: "application/pdf",
        startTime: new Date().toISOString(),
        state: "in_progress",
        paused: false,
        canResume: false,
        exists: true,
        bytesReceived: 10,
        totalBytes: 100,
        fileSize: 100,
      });
      downloadTracker.handleDownloadChanged({
        id: 42,
        state: { previous: "in_progress", current: "complete" },
        endTime: { current: new Date().toISOString() },
      });
    }, 10);

    const res = await waitPromise;
    expect(res?.kind === "response" && res.body.status === "ok").toBe(true);
    if (res?.kind === "response" && res.body.status === "ok" && res.body.result.tool === "browser_wait") {
      expect(res.body.result.data.satisfied).toBe(true);
    }
  });

  it("rejects generic browser_upload_files requests and routes upload_dispatch with Cancel & deadlineMs", async () => {
    let seenSignal: AbortSignal | undefined;
    const uploadHandler: UploadHandlerPort = {
      uploadFiles: vi.fn(async (_req, _lease, _deadline, signal) => {
        seenSignal = signal;
        return await new Promise<never>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
        });
      }),
    };
    const { handlers, policy } = await setupStack({ uploadHandler });
    await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 15,
    });

    const target: RefTarget = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" };

    // Generic request tool must be rejected.
    const directRes = await handlers.handleEnvelope(
      makeRequest("req_up_direct", "client_a", {
        tool: "browser_upload_files",
        params: { tabId: 15, target, stagingIds: ["stg_1"] },
      }),
    );
    expect(directRes?.kind === "response" && directRes.body.status === "error").toBe(true);
    if (directRes?.kind === "response" && directRes.body.status === "error") {
      expect(directRes.body.error.code).toBe("INVALID_PARAMS");
    }

    // Cancel aborts in-flight upload_dispatch.
    const uploadEnv: Extract<Envelope, { kind: "upload_dispatch" }> = {
      v: 1,
      kind: "upload_dispatch",
      id: "up_1",
      clientSessionId: "client_a",
      connectionId: "conn_1",
      session: "sess_1",
      tabId: 15,
      target,
      stagingIds: ["stg_1"],
      resolvedFiles: [{ stagingId: "stg_1", fileName: "a.txt", stagedPath: "/stage/stg_1/a.txt", byteSize: 5 }],
      deadlineMs: 5_000,
    };
    const pCancel = handlers.handleEnvelope(uploadEnv, { portGeneration: 2 });
    await new Promise((r) => setTimeout(r, 10));
    await handlers.handleEnvelope(
      { v: 1, kind: "cancel", requestId: "up_1", clientSessionId: "client_a", reason: "user_cancel" },
      { portGeneration: 2 },
    );
    const rCancel = await pCancel;
    expect(seenSignal?.aborted).toBe(true);
    expect(rCancel?.kind === "response" && rCancel.body.status === "error").toBe(true);
    if (rCancel?.kind === "response" && rCancel.body.status === "error") {
      expect(rCancel.body.error.code).toBe("CANCELLED");
    }

    // deadlineMs aborts with TIMEOUT.
    const rTimeout = await handlers.handleEnvelope(
      { ...uploadEnv, id: "up_2", deadlineMs: 30 },
      { portGeneration: 2 },
    );
    expect(rTimeout?.kind === "response" && rTimeout.body.status === "error").toBe(true);
    if (rTimeout?.kind === "response" && rTimeout.body.status === "error") {
      expect(rTimeout.body.error.code).toBe("TIMEOUT");
    }
  });

  it("enforces waiting_for_human barrier across reads/closeTab/takeover/SW-restart while keeping approval wait & global resume isolated", async () => {
    const { handlers, policy, policyEngine, humanHandoff, approvalStore, sessionStorage, tabsApi } = await setupStack({
      initialTabs: [{ id: 20, windowId: 1, index: 0, active: true, pinned: false, highlighted: false, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, url: "https://example.com/", frozen: false, lastAccessed: 0 }],
    });
    await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 20,
    });

    const handoffPromise = handlers.handleEnvelope(
      makeRequest("req_handoff", "client_a", {
        tool: "browser_request_human",
        params: { tabId: 20, reason: "MFA", prompt: "Enter code", timeoutMs: 2_000 },
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(humanHandoff.isAdmissionBlocked(20)).toBe(true);

    // Concurrent read, closeTab, and takeover are blocked with PAUSED_BY_USER.
    const snapRes = await handlers.handleEnvelope(
      makeRequest("req_snap", "client_a", { tool: "browser_snapshot", params: { tabId: 20 } }),
    );
    expect(snapRes?.kind === "response" && snapRes.body.status === "error" && snapRes.body.error.code).toBe("PAUSED_BY_USER");

    const closeRes = await handlers.handleEnvelope(
      makeRequest("req_close", "client_a", { tool: "browser_tab_release", params: { tabId: 20, closeTab: true } }),
    );
    expect(closeRes?.kind === "response" && closeRes.body.status === "error" && closeRes.body.error.code).toBe("PAUSED_BY_USER");
    expect(tabsApi.remove).not.toHaveBeenCalled();

    const takeoverRes = await handlers.handleEnvelope(
      makeRequest("req_takeover", "client_b", { tool: "browser_tab_claim", params: { tabId: 20, takeover: true } }, { connectionId: "conn_2", session: "sess_2" }),
    );
    expect(takeoverRes?.kind === "response" && takeoverRes.body.status === "error" && takeoverRes.body.error.code).toBe("PAUSED_BY_USER");

    // Foreign client browser_request_human fails with TAB_LEASE_CONFLICT.
    const foreignHandoff = await handlers.handleEnvelope(
      makeRequest("req_handoff_b", "client_b", {
        tool: "browser_request_human",
        params: { tabId: 20, reason: "Hijack", prompt: "No" },
      }, { connectionId: "conn_2", session: "sess_2" }),
    );
    expect(foreignHandoff?.kind === "response" && foreignHandoff.body.status === "error" && foreignHandoff.body.error.code).toBe("TAB_LEASE_CONFLICT");

    // Approval wait STILL succeeds during waiting_for_human.
    const grant = await approvalStore.createGrant({
      context: "unbound_tab_open",
      binding: {
        profileId: "prof_test",
        browserSessionId: "bs_test",
        clientSessionId: "client_a",
        tabId: UNBOUND_TAB_ID,
        leaseGeneration: null,
        attachmentGeneration: null,
        topDocumentGeneration: null,
        targetFrameDocumentGeneration: null,
        authorityRevision: 0,
        origins: ["https://example.com"],
        commandName: "browser_tab_open",
        normalizedParamsHash: "h",
        resolvedTargets: [],
        policyRev: 1,
      },
      humanDetails: {
        commandName: "browser_tab_open",
        context: "unbound_tab_open",
        tabId: UNBOUND_TAB_ID,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Open tab",
        actionDescription: "Open tab",
      },
      redactedSummary: "Open tab",
    });
    await approvalStore.approve(grant.approvalId);
    const waitRes = await handlers.handleEnvelope(
      makeRequest("req_appr_wait", "client_a", {
        tool: "browser_wait",
        params: { tabId: UNBOUND_TAB_ID, timeoutMs: 500, condition: { kind: "approval", approvalId: grant.approvalId } },
      }),
    );
    expect(waitRes?.kind === "response" && waitRes.body.status === "ok" && waitRes.body.result.tool === "browser_wait" && waitRes.body.result.data.satisfied).toBe(true);

    // Global pause -> emergency stop -> global resume does NOT clear per-tab waiting_for_human.
    policyEngine.setPaused(true, "pause");
    policyEngine.triggerEmergencyStop("stop");
    expect(policyEngine.isEmergencyStopLatched()).toBe(true);
    policyEngine.resumeGlobal();
    expect(policyEngine.isEmergencyStopLatched()).toBe(false);
    expect(policyEngine.isPaused()).toBe(false);
    expect(humanHandoff.isAdmissionBlocked(20)).toBe(true);

    // SW restart reload preserves waiting_for_human under tabId.
    const reloadedHandoff = createHumanHandoffManager({ storage: sessionStorage });
    await reloadedHandoff.ensureInit();
    expect(reloadedHandoff.isAdmissionBlocked(20)).toBe(true);

    // Resolve handoff cleanly.
    const open = humanHandoff.getOpenHandoff(20)!;
    await humanHandoff.resolveFromUi({ tabId: 20, handoffId: open.handoffId, status: "completed", note: "Done" });
    const handoffRes = await handoffPromise;
    expect(handoffRes?.kind === "response" && handoffRes.body.status === "ok" && handoffRes.body.result.tool === "browser_request_human" && handoffRes.body.result.data.status).toBe("completed");
  });

  it("exposes generation-bound stagingRoot and runs ordered ProfileUpdated + ping/pong barrier before READY", async () => {
    const fakePort = makeFakeNativePort();
    const order: string[] = [];
    const bridge = new NativeBridge({
      runtime: {
        connectNative: () => fakePort.port,
        getManifest: () => ({ version: "0.1.0" }),
      },
      localStorage: createMemoryStorage(),
      sessionStorage: createMemoryStorage(),
      onReconcile: async (_ack, ctx) => {
        order.push("freeze");
        order.push("profile_updated");
        const profileSeq = bridge.emitEventDetailed({
          type: "profile.updated",
          profileId: "prof_test",
          profileLabel: "Work",
          settings: {
            profileLabel: "Work",
            autonomyMode: "confirm_sensitive",
            onboardingCompleted: true,
            domainRules: { allow: [], block: [] },
            showTakeoverHud: true,
            showCursorFeedback: true,
            screenshotDefaultFormat: "jpeg",
            screenshotMaxDimension: 1280,
            uploadAllowedRoots: [],
            captureResponseBodies: false,
          },
        });
        expect(profileSeq).not.toBeNull();
        await ctx.pingBarrier(500, profileSeq!);
        order.push("pong_received");
      },
      onStateChange: (next) => {
        if (next === "READY") order.push("READY");
      },
    });

    await bridge.connect();
    expect(bridge.getStagingRoot()).toBeNull();

    fakePort.emitMessage({
      v: 1,
      kind: "hello_ack",
      negotiatedVersion: 1,
      connectionId: "conn_h",
      hostGeneration: "42",
      instanceId: "inst_h",
      profileId: "prof_test",
      browserSessionId: "bs_test",
      capabilities: ["broker.v1"],
      resumedSessions: [],
      stagingRoot: "C:\\stage\\prof_test",
    });

    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.getState()).toBe("RECONCILING");
    expect(bridge.getStagingRoot()).toBe("C:\\stage\\prof_test");

    const pingFrame = fakePort.posted.find(
      (f) => typeof f === "object" && f !== null && (f as { kind?: string }).kind === "ping",
    ) as { id: string } | undefined;
    expect(pingFrame).toBeDefined();
    expect(pingFrame!.id.startsWith(`${PROFILE_SYNC_PING_PREFIX}1_`)).toBe(true);

    // Reply with matching pong -> transitions to READY.
    fakePort.emitMessage({ v: 1, kind: "pong", id: pingFrame!.id, timestampMs: Date.now() });
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.getState()).toBe("READY");
    expect(order).toEqual(["freeze", "profile_updated", "pong_received", "READY"]);

    // Disconnect clears stale stagingRoot.
    fakePort.emitDisconnect();
    expect(bridge.getStagingRoot()).toBeNull();
  });

  it("applies screenshot defaults, detects transient explicitly-blocked iframe, and restores overlaySuppressor in finally", async () => {
    const cdp = makeFakeCdp();
    const policy = new MinPolicy({ storage: createMemoryStorage() });
    const settingsStore = createSettingsStore({ storage: createMemoryStorage() });
    await settingsStore.ensureInit();
    await settingsStore.update({
      domainRules: { allow: [], block: ["blocked.example"] },
      screenshotDefaultFormat: "webp",
      screenshotMaxDimension: 640,
    });
    policy.setDomainRuleChecker((u) => settingsStore.evaluateDomainRules(u));
    policy.setExplicitBlockChecker((u) =>
      settingsStore.isDomainExplicitlyBlocked(u)
        ? makeProtocolError("ACTION_DENIED_BY_POLICY", "Explicitly blocked", "not_started", false)
        : null,
    );

    const lease = await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 30,
      attachmentGeneration: "1",
    });
    cdp.setAttached(30, "1");

    let restoredCount = 0;
    const overlaySuppressor = {
      acquire: vi.fn(async (_tabId: number, opts?: { hidePixels?: boolean }) => {
        expect(opts?.hidePixels).toBe(true);
        return () => {
          restoredCount += 1;
        };
      }),
    };

    const tabsApi = makeFakeTabs([
      { id: 30, windowId: 1, index: 0, active: true, pinned: false, highlighted: false, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, url: "https://example.com/", frozen: false, lastAccessed: 0 },
    ]);

    const cdpParamsSeen: Record<string, unknown>[] = [];
    cdp.sendCommand.mockImplementation(async (_target, method, params) => {
      if (method === "Page.captureScreenshot") {
        cdpParamsSeen.push(params as Record<string, unknown>);
        // Emit transient explicitly-blocked iframe mid-capture.
        cdp.emitEvent({
          source: { tabId: 30 },
          method: "Page.frameNavigated",
          params: { frame: { url: "https://blocked.example/secret" } },
        });
        throw new Error("Simulated capture failure");
      }
      return { devicePixelRatio: 1 };
    });

    const req = makeRequest("req_ss", "client_a", {
      tool: "browser_screenshot",
      params: { tabId: 30 },
    });

    await expect(
      handleScreenshot(
        {
          policy,
          debuggerTransport: cdp as never,
          tabsApi: tabsApi as never,
          targetResolver: {
            captureSnapshot: vi.fn(),
            readText: vi.fn(),
            getVisibleRefs: () => [],
            verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
            hasProtectedFrames: () => false,
            hasExplicitlyBlockedFrames: () => false,
            getProtectedObservationRevision: () => 0,
            getTabNavRevision: () => 0,
            getLayoutMetrics: vi.fn(async () => ({ devicePixelRatio: 1, viewportWidth: 800, viewportHeight: 600 })),
            onTabDetached: vi.fn(),
            onDocumentNavigated: vi.fn(),
          },
          isEffectivelyPaused: () => false,
          assertNotPaused: () => undefined,
          assertMutationAllowed: () => undefined,
          assertOwnership: () => lease,
          activeScreenshotsByTab: new Map(),
          inFlightCaptureTabs: new Set(),
          screenshotGate: new ScreenshotConcurrencyGate(),
          screenshotTimeoutMs: 5_000,
          getScreenshotDefaults: () => ({
            format: settingsStore.get().screenshotDefaultFormat,
            maxDimension: settingsStore.get().screenshotMaxDimension,
          }),
          overlaySuppressor,
          now: () => Date.now(),
        },
        req,
        { tabId: 30 },
        new AbortController().signal,
        Date.now() + 5_000,
      ),
    ).rejects.toThrow();

    // Effective format from settingsStore applied to CDP captureScreenshot call, and overlay restored in finally.
    expect(cdpParamsSeen[0]?.format).toBe("webp");
    expect(restoredCount).toBe(1);

    // Next capture that returns bytes after observing transient blocked iframe throws ACTION_DENIED_BY_POLICY.
    cdp.sendCommand.mockImplementation(async (_target, method) => {
      if (method === "Page.captureScreenshot") {
        cdp.emitEvent({
          source: { tabId: 30 },
          method: "Page.frameNavigated",
          params: { frame: { url: "https://blocked.example/transient" } },
        });
        return { data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=" };
      }
      return { devicePixelRatio: 1 };
    });

    await expect(
      handleScreenshot(
        {
          policy,
          debuggerTransport: cdp as never,
          tabsApi: tabsApi as never,
          targetResolver: {
            captureSnapshot: vi.fn(),
            readText: vi.fn(),
            getVisibleRefs: () => [],
            verifyScreenshotFramePolicy: vi.fn(async () => ({ attachmentGeneration: "1" })),
            hasProtectedFrames: () => false,
            hasExplicitlyBlockedFrames: () => false,
            getProtectedObservationRevision: () => 0,
            getTabNavRevision: () => 0,
            getLayoutMetrics: vi.fn(async () => ({ devicePixelRatio: 1, viewportWidth: 800, viewportHeight: 600 })),
            onTabDetached: vi.fn(),
            onDocumentNavigated: vi.fn(),
          },
          isEffectivelyPaused: () => false,
          assertNotPaused: () => undefined,
          assertMutationAllowed: () => undefined,
          assertOwnership: () => lease,
          activeScreenshotsByTab: new Map(),
          inFlightCaptureTabs: new Set(),
          screenshotGate: new ScreenshotConcurrencyGate(),
          screenshotTimeoutMs: 5_000,
          getScreenshotDefaults: () => ({
            format: settingsStore.get().screenshotDefaultFormat,
            maxDimension: settingsStore.get().screenshotMaxDimension,
          }),
          overlaySuppressor,
          now: () => Date.now(),
        },
        req,
        { tabId: 30 },
        new AbortController().signal,
        Date.now() + 5_000,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "ACTION_DENIED_BY_POLICY" } });
    expect(restoredCount).toBe(2);
  });

  it("aligns m4-gate hash between grant creation and continuation replay for eval-handler and upload-handler", async () => {
    const { policy, policyEngine, approvalStore, scheduler, mockAttachmentCoordinator, mockDialogCoordinator, cdp, tabsApi } =
      await setupStack({
        autonomyMode: "confirm_sensitive",
        uploadAllowedRoots: ["/stage"],
        initialTabs: [{ id: 40, windowId: 1, index: 0, active: true, pinned: false, highlighted: false, incognito: false, selected: false, discarded: false, autoDiscardable: true, groupId: -1, url: "https://example.com/", frozen: false, lastAccessed: 0 }],
      });
    cdp.setAttached(40, "1");
    const lease = await policy.createLease({
      session: "sess_1",
      ownerConnectionId: "conn_1",
      clientSessionId: "client_a",
      tabId: 40,
      attachmentGeneration: "1",
    });

    const sessionTracker = new CdpSessionTracker({
      cdp: cdp as never,
      getSessionIncarnation: () => 1,
      getDocRevision: () => 1,
    });
    sessionTracker.onTabPrepared(40, "phys_1");
    sessionTracker.onCdpEvent({
      source: { tabId: 40 },
      method: "Runtime.executionContextCreated",
      params: {
        context: { id: 9, uniqueId: "u9", origin: "https://example.com", auxData: { isDefault: true, frameId: "F1" } },
      },
    });

    cdp.sendCommand.mockImplementation(async (_target, method) => {
      if (method === "Runtime.evaluate") {
        return { result: { type: "number", value: 42 } };
      }
      if (method === "DOM.describeNode") {
        return { node: { nodeName: "INPUT", attributes: ["type", "file", "name", "doc"] } };
      }
      if (method === "DOM.setFileInputFiles") {
        return {};
      }
      return {};
    });

    const resolver = {
      getFrameEntry: () => ({
        frameId: "F1",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 1,
        origin: "https://example.com",
        allowed: true,
        degraded: false,
      }),
      getRootFrameId: () => "F1",
      isFrameAndAncestorsAllowedById: () => true,
      getSessionIncarnation: () => 1,
      getChildDocRevision: () => 1,
      pinRefIdentity: () => ({
        frameId: "F1",
        sessionId: null,
        sessionIncarnation: 1,
        childDocRevision: 1,
        backendNodeId: 77,
        ancestorFrameDeps: [],
        origin: "https://example.com",
      }),
      isPinnedIdentityLive: () => true,
      revalidatePinnedIdentity: () => ({ ok: true as const }),
    };

    const evalHandler = createEvalHandler({
      policy,
      redactor: defaultRedactor,
      sessionTracker,
      targetResolver: resolver as never,
      attachmentCoordinator: mockAttachmentCoordinator as never,
      scheduler,
      tabsApi: tabsApi as never,
    });

    const evalReq = makeRequest("req_eval_1", "client_a", {
      tool: "browser_eval",
      params: { tabId: 40, expression: "21 * 2" },
    });
    const gate1 = createM4Gate({
      profileId: "prof_test",
      browserSessionId: "bs_test",
      requester: { clientSessionId: "client_a", connectionId: "conn_1", session: "sess_1" },
      policyEngine,
      approvalStore,
    });
    let evalErr: PolicyError | undefined;
    try {
      await evalHandler.evaluate(evalReq, { tabId: 40, expression: "21 * 2" }, lease, Date.now() + 5_000, new AbortController().signal, gate1);
    } catch (err) {
      evalErr = err as PolicyError;
    }
    expect(evalErr).toBeInstanceOf(PolicyError);
    expect(isApprovalPendingError(evalErr!.protocolError)).toBe(true);
    const evalDet = evalErr!.protocolError.details as { approvalId: ApprovalId; operationId: OperationId };
    await approvalStore.approve(evalDet.approvalId);

    const gate2 = createM4Gate({
      profileId: "prof_test",
      browserSessionId: "bs_test",
      requester: { clientSessionId: "client_a", connectionId: "conn_1", session: "sess_1" },
      approvalContinuation: { approvalId: evalDet.approvalId, operationId: evalDet.operationId },
      policyEngine,
      approvalStore,
    });
    const evalOut = await evalHandler.evaluate(
      evalReq,
      { tabId: 40, expression: "21 * 2" },
      lease,
      Date.now() + 5_000,
      new AbortController().signal,
      gate2,
    );
    expect(evalOut.result?.content).toContain("42");

    // Upload handler hash alignment + stagingRoot containment.
    const uploadTarget: RefTarget = { type: "ref", ref: "@e1", expectedAttachmentGeneration: "1" };
    const actionTarget = createActionTarget(resolver as never);
    const uploadHandler = createUploadHandler({
      policy,
      tabsApi: tabsApi as never,
      targetResolver: resolver as never,
      actionTarget: {
        ...actionTarget,
        inspectTargetForApproval: async () => ({
          frameId: "F1",
          sessionId: null,
          sessionIncarnation: 1,
          childDocRevision: 1,
          backendNodeId: 77,
          ancestorFrameDeps: [],
          sensitive: false,
          label: "doc",
          origin: "https://example.com",
        }),
      },
      attachmentCoordinator: mockAttachmentCoordinator as never,
      dialogCoordinator: mockDialogCoordinator as never,
      scheduler,
      getStagingRoot: () => "/stage",
      isAllowedFileSchemeAccess: async () => true,
    });

    const uploadReq = {
      env: makeRequest("req_up_1", "client_a", {
        tool: "browser_upload_files",
        params: { tabId: 40, target: uploadTarget, stagingIds: ["stg_1"] },
      }),
      tabId: 40,
      target: uploadTarget,
      stagingIds: ["stg_1"],
      resolvedFiles: [{ stagingId: "stg_1", fileName: "a.txt", stagedPath: "/stage/stg_1/a.txt", byteSize: 3 }],
    };

    // Escaped stagedPath rejected before approval.
    await expect(
      uploadHandler.uploadFiles(
        {
          ...uploadReq,
          resolvedFiles: [{ stagingId: "stg_1", fileName: "a.txt", stagedPath: "/stage2/stg_1/a.txt", byteSize: 3 }],
        },
        lease,
        Date.now() + 5_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "FILE_ACCESS_DENIED" } });

    const upGate1 = createM4Gate({
      profileId: "prof_test",
      browserSessionId: "bs_test",
      requester: { clientSessionId: "client_a", connectionId: "conn_1", session: "sess_1" },
      policyEngine,
      approvalStore,
    });
    let upErr: PolicyError | undefined;
    try {
      await uploadHandler.uploadFiles(uploadReq, lease, Date.now() + 5_000, new AbortController().signal, upGate1);
    } catch (err) {
      upErr = err as PolicyError;
    }
    expect(upErr).toBeInstanceOf(PolicyError);
    expect(isApprovalPendingError(upErr!.protocolError)).toBe(true);
    const upDet = upErr!.protocolError.details as { approvalId: ApprovalId; operationId: OperationId };
    await approvalStore.approve(upDet.approvalId);

    const upGate2 = createM4Gate({
      profileId: "prof_test",
      browserSessionId: "bs_test",
      requester: { clientSessionId: "client_a", connectionId: "conn_1", session: "sess_1" },
      approvalContinuation: { approvalId: upDet.approvalId, operationId: upDet.operationId },
      policyEngine,
      approvalStore,
    });
    const upOut = await uploadHandler.uploadFiles(uploadReq, lease, Date.now() + 5_000, new AbortController().signal, upGate2);
    expect(upOut.fileCount).toBe(1);
  });
});
