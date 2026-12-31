import { describe, expect, it, vi } from "vitest";
import type { ExecutionState, WaitOutput } from "../../shared/generated/protocol.js";
import type { CdpEventPayload } from "../debugger-transport.js";
import type {
  PinnedRefIdentity,
  RefStateInspection,
  RequestEnvelope,
  TextPredicateResult,
} from "../m3-ports.js";
import type { LeaseRecord } from "../min-policy.js";
import { createWaitHandlers } from "../wait-handlers.js";

const ENV: RequestEnvelope = {
  v: 1,
  kind: "request",
  id: "wait-1",
  clientSessionId: "client-1",
  deadlineMs: Date.now() + 30_000,
  command: {
    tool: "browser_wait",
    params: { tabId: 6, condition: { kind: "dialog", active: true } },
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

function makeWaitHarness(options?: {
  attGen?: () => string | undefined;
  dialogActive?: () => boolean;
  executionState?: () => ExecutionState;
  tabUrl?: string;
  evalText?: () => Promise<TextPredicateResult>;
  inspectRef?: () => Promise<RefStateInspection>;
  waitLoad?: () => Promise<{ satisfied: boolean; loaderId: string | null }>;
  waitDialog?: (active: boolean, signal: AbortSignal) => Promise<unknown>;
}) {
  const cdpListeners = new Set<(ev: CdpEventPayload) => void>();
  const dialogListeners = new Set<() => void>();
  const tabUpdatedListeners = new Set<
    (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
  >();
  const releaseToken = vi.fn();

  const attachmentCoordinator = {
    registerUser: vi.fn(() => ({
      id: "u1",
      tabId: 6,
      kind: "wait" as const,
      physicalAttachId: "phys-6",
      release: releaseToken,
    })),
    ensureDialogObservable: vi.fn().mockResolvedValue({
      physicalAttachId: "phys-6",
      attachmentGeneration: options?.attGen?.() ?? "7",
    }),
    ensureFullyPrepared: vi.fn().mockResolvedValue({
      physicalAttachId: "phys-6",
      attachmentGeneration: options?.attGen?.() ?? "7",
    }),
    getAttachmentGeneration: vi.fn(() => options?.attGen?.() ?? "7"),
  };

  const dialogCoordinator = {
    hasActiveDialog: vi.fn(() => options?.dialogActive?.() ?? false),
    subscribeDialogOpening: vi.fn((_t: number, cb: () => void) => {
      dialogListeners.add(cb);
      return () => dialogListeners.delete(cb);
    }),
    getDialogInfoForRequester: vi.fn(() =>
      options?.dialogActive?.()
        ? {
            dialogGeneration: "11",
            dialogType: "alert" as const,
            hasBrowserHandler: false,
            message: {
              origin: "https://example.com",
              boundary: "agy-untrusted-3333333333333333",
              content: "alert!",
            },
            url: "https://example.com",
          }
        : null,
    ),
    waitForDialogState: vi.fn(async (_t: number, active: boolean, signal: AbortSignal) => {
      if (options?.waitDialog) {
        return options.waitDialog(active, signal);
      }
      return active
        ? {
            dialogGeneration: "11",
            dialogType: "alert" as const,
            hasBrowserHandler: false,
            message: {
              origin: "https://example.com",
              boundary: "agy-untrusted-3333333333333333",
              content: "alert!",
            },
            url: "https://example.com",
          }
        : null;
    }),
  };

  const pinned: PinnedRefIdentity = {
    ref: "@e1",
    tabId: 6,
    attachmentGeneration: "7",
    documentGeneration: "3",
    frameId: "root",
    sessionId: null,
    sessionIncarnation: 1,
    origin: "https://example.com",
    backendNodeId: 99,
    childDocRevision: 0,
    ancestorFrameDeps: [],
  };

  const targetResolver = {
    evaluateTextPredicate: vi.fn(
      options?.evalText ??
        (async () => ({ evaluationComplete: true, matched: true, truncated: false })),
    ),
    pinRefIdentity: vi.fn(() => pinned),
    getRootFrameId: vi.fn(() => "root"),
  };

  const actionTarget = {
    inspectRefState: vi.fn(
      options?.inspectRef ??
        (async () => ({
          exists: true,
          attached: true,
          visible: true,
          enabled: true,
          reason: "ok" as const,
        })),
    ),
  };

  const lifecycleTracker = {
    waitForLoadState: vi.fn(
      options?.waitLoad ?? (async () => ({ satisfied: true, loaderId: "loader-1" })),
    ),
  };

  const scheduler = {
    getExecutionState: vi.fn(() => options?.executionState?.() ?? "idle"),
    getRuntimeStateSnapshot: vi.fn(() => ({
      execution: options?.executionState?.() ?? "idle",
      activeDialogGeneration: options?.dialogActive?.() ? "11" : null,
      state: {
        attachment: "attached" as const,
        execution: options?.executionState?.() ?? "idle",
        humanAuthority: "active" as const,
        activeDialogGeneration: options?.dialogActive?.() ? "11" : null,
      },
    })),
  };

  const cdp = {
    onEvent: vi.fn((l: (ev: CdpEventPayload) => void) => {
      cdpListeners.add(l);
      return () => cdpListeners.delete(l);
    }),
  };

  const tabsApi = {
    get: vi.fn().mockResolvedValue({ url: options?.tabUrl ?? "https://example.com/start", title: "Wait" }),
    onUpdated: {
      addListener: vi.fn((cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
        tabUpdatedListeners.add(cb);
      }),
      removeListener: vi.fn((cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
        tabUpdatedListeners.delete(cb);
      }),
    },
  };

  const waitHandlers = createWaitHandlers({
    policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
    cdp: cdp as never,
    tabsApi: tabsApi as never,
    targetResolver: targetResolver as never,
    actionTarget: actionTarget as never,
    attachmentCoordinator: attachmentCoordinator as never,
    dialogCoordinator: dialogCoordinator as never,
    lifecycleTracker: lifecycleTracker as never,
    scheduler: scheduler as never,
    pollIntervalMs: 10,
  });

  return {
    waitHandlers,
    attachmentCoordinator,
    dialogCoordinator,
    targetResolver,
    actionTarget,
    lifecycleTracker,
    releaseToken,
    emitDialog: () => {
      for (const l of dialogListeners) l();
    },
    emitTabUrl: (url: string) => {
      for (const l of tabUpdatedListeners) {
        l(6, { url }, { url } as chrome.tabs.Tab);
      }
    },
    emitCdpNav: (url: string, frameId = "root") => {
      for (const l of cdpListeners) {
        l({
          source: { tabId: 6 },
          method: "Page.navigatedWithinDocument",
          params: { frameId, url },
        });
      }
    },
  };
}

describe("wait-handlers", () => {
  it("handles approval wait on dedicated observer path BEFORE ownership/pause/attach/dialog checks with delta=null", async () => {
    const h = makeWaitHarness({ dialogActive: () => true });
    const approvalStore = {
      waitForStatus: vi.fn(async () => ({
        satisfied: true,
        status: "approved" as const,
      })),
    };
    const isPaused = vi.fn(() => true);
    const isLeaseCurrent = vi.fn(() => false);
    const wh = createWaitHandlers({
      policy: {
        makeOwnershipToken: () => ({ tabId: 0, session: "s", connectionId: "c", leaseGeneration: "1" }),
        isLeaseCurrent,
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: "11",
          state: {
            attachment: "attached" as const,
            execution: "idle" as const,
            humanAuthority: "waiting_for_human" as const,
            activeDialogGeneration: "11",
          },
        }),
      } as never,
      approvalStore: approvalStore as never,
      getIdentity: () => ({ profileId: "prof-1", browserSessionId: "bs-1" }),
      isPaused,
    });

    // Permits tabId: 0 (unbound tab_open) even while paused, dialog active, and lease stale
    const res = await wh.wait(
      { ...ENV, profileId: "prof-1" },
      { tabId: 0, condition: { kind: "approval", approvalId: "apr-1", targetStatus: "approved" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(res.delta).toBeNull();
    expect(res.tabId).toBe(0);
    expect(approvalStore.waitForStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: "apr-1",
        clientSessionId: "client-1",
        profileId: "prof-1",
        browserSessionId: "bs-1",
        tabId: 0,
        targetStatus: "approved",
      }),
    );
    expect(isPaused).not.toHaveBeenCalled();
    expect(isLeaseCurrent).not.toHaveBeenCalled();
    expect(h.attachmentCoordinator.registerUser).not.toHaveBeenCalled();
    expect(h.dialogCoordinator.subscribeDialogOpening).not.toHaveBeenCalled();
    expect(h.dialogCoordinator.hasActiveDialog).not.toHaveBeenCalled();

    // Explicit abort throws CANCELLED
    const ac = new AbortController();
    approvalStore.waitForStatus.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          ac.abort();
          reject(new DOMException("aborted", "AbortError"));
        }),
    );
    await expect(
      wh.wait(
        { ...ENV, profileId: "prof-1" },
        { tabId: 6, condition: { kind: "approval", approvalId: "apr-2" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        ac.signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "CANCELLED", outcome: "not_started" } });
  });

  it("handles download wait via DownloadTrackerPort with dialog interruption and delta", async () => {
    let dialogOpen = false;
    const h = makeWaitHarness({ dialogActive: () => dialogOpen });
    const downloadTracker = {
      waitForDownload: vi.fn<() => Promise<WaitOutput>>(async () => ({
        tabId: 6,
        satisfied: true,
        elapsedMs: 12,
        matchedValue: {
          origin: "https://example.com",
          boundary: "agy-untrusted-0123456789abcdef",
          content: "report.pdf",
        },
        delta: null,
      })),
    };
    const wh = createWaitHandlers({
      policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "T" }) } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: dialogOpen ? "11" : null,
          state: {
            attachment: "attached" as const,
            execution: "idle" as const,
            humanAuthority: "active" as const,
            activeDialogGeneration: dialogOpen ? "11" : null,
          },
        }),
      } as never,
      downloadTracker: downloadTracker as never,
    });

    const okRes = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "download", state: "complete", filenameContains: "report" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(okRes.satisfied).toBe(true);
    expect(okRes.matchedValue?.content).toBe("report.pdf");
    expect(okRes.delta).not.toBeNull();
    expect(downloadTracker.waitForDownload).toHaveBeenCalledWith(
      expect.objectContaining({
        tabId: 6,
        state: "complete",
        filenameContains: "report",
      }),
    );

    // Dialog interrupting download wait returns satisfied: false with delta.dialog
    downloadTracker.waitForDownload.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          dialogOpen = true;
          h.emitDialog();
          resolve({ tabId: 6, satisfied: false, elapsedMs: 5, matchedValue: null, delta: null });
        }),
    );
    const dlgRes = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "download", state: "complete" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(dlgRes.satisfied).toBe(false);
    expect(dlgRes.delta?.dialog?.dialogGeneration).toBe("11");
  });

  it("ensures dialog_observable before waiting on dialog (unless already active) and releases wait user token", async () => {
    const h = makeWaitHarness({ dialogActive: () => false });
    const res = await h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "dialog", active: true }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(h.attachmentCoordinator.ensureDialogObservable).toHaveBeenCalledTimes(1);
    expect(h.releaseToken).toHaveBeenCalledTimes(1);

    const h2 = makeWaitHarness({ dialogActive: () => true });
    const res2 = await h2.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "dialog", active: true }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res2.satisfied).toBe(true);
    expect(h2.attachmentCoordinator.ensureDialogObservable).not.toHaveBeenCalled();
    expect(res2.delta?.dialog?.dialogGeneration).toBe("11");
  });

  it("returns satisfied: false with delta.dialog promptly when dialog opens during non-dialog wait", async () => {
    let dialogOpen = false;
    const h = makeWaitHarness({ dialogActive: () => dialogOpen });

    const promise = h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/never" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );

    setTimeout(() => {
      dialogOpen = true;
      h.emitDialog();
    }, 15);

    const res = await promise;
    expect(res.satisfied).toBe(false);
    expect(res.delta?.dialog?.dialogGeneration).toBe("11");
    expect(h.releaseToken).toHaveBeenCalledTimes(1);
  });

  it("matches url via CDP navigatedWithinDocument and tabs.onUpdated", async () => {
    const h = makeWaitHarness({ tabUrl: "https://example.com/start" });
    const promise = h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/done" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );

    setTimeout(() => h.emitCdpNav("https://example.com/done"), 15);
    const res = await promise;
    expect(res.satisfied).toBe(true);
    expect(res.matchedValue?.content).toBe("https://example.com/done");
  });

  it("delegates load_state to ensureFullyPrepared + LifecycleTracker", async () => {
    const h = makeWaitHarness();
    const res = await h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "load_state", state: "network_idle" }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(h.attachmentCoordinator.ensureFullyPrepared).toHaveBeenCalledTimes(1);
    expect(h.lifecycleTracker.waitForLoadState).toHaveBeenCalledWith(
      6,
      "network_idle",
      expect.any(AbortSignal),
    );
  });

  it("never satisfies text present:false from truncated or incomplete evaluation and pauses while normal lane busy", async () => {
    let calls = 0;
    let laneState: ExecutionState = "executing";
    const h = makeWaitHarness({
      executionState: () => laneState,
      evalText: async () => {
        calls += 1;
        if (calls === 1) {
          return { evaluationComplete: true, matched: false, truncated: true };
        }
        if (calls === 2) {
          return { evaluationComplete: false, matched: false, truncated: false };
        }
        return { evaluationComplete: true, matched: false, truncated: false };
      },
    });

    setTimeout(() => {
      laneState = "idle";
    }, 25);

    const res = await h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "text", text: "Loading", present: false }, timeoutMs: 5000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(calls).toBe(3);
  });

  it("preserves STALE_ELEMENT_REF on expectedAttachmentGeneration mismatch and pins ref identity", async () => {
    const hMismatch = makeWaitHarness({ attGen: () => "8" });
    await expect(
      hMismatch.waitHandlers.wait(
        ENV,
        {
          tabId: 6,
          condition: {
            kind: "ref_state",
            ref: "@e1",
            state: "visible",
            expectedAttachmentGeneration: "7",
          },
          timeoutMs: 2000,
        },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      protocolError: { code: "STALE_ELEMENT_REF", outcome: "not_started", retryable: true },
    });

    const hOk = makeWaitHarness({ attGen: () => "7" });
    const res = await hOk.waitHandlers.wait(
      ENV,
      {
        tabId: 6,
        condition: {
          kind: "ref_state",
          ref: "@e1",
          state: "visible",
          expectedAttachmentGeneration: "7",
        },
        timeoutMs: 2000,
      },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(hOk.targetResolver.pinRefIdentity).toHaveBeenCalledWith(6, "3", "@e1", "7");
  });

  it("returns satisfied: false on dialog(active: false) timeout and throws CANCELLED on explicit abort", async () => {
    const hTimeout = makeWaitHarness({
      dialogActive: () => true,
      waitDialog: async () => null,
    });
    const resTimeout = await hTimeout.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "dialog", active: false }, timeoutMs: 25 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(resTimeout.satisfied).toBe(false);

    const controller = new AbortController();
    const hCancel = makeWaitHarness({
      dialogActive: () => true,
      waitDialog: async (_active, signal) =>
        new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(null), { once: true });
        }),
    });
    setTimeout(() => controller.abort(new DOMException("cancelled", "AbortError")), 10);
    await expect(
      hCancel.waitHandlers.wait(
        ENV,
        { tabId: 6, condition: { kind: "dialog", active: false }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        controller.signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "CANCELLED", outcome: "not_started" } });
  });

  it("throws CANCELLED on explicit abort during load_state wait", async () => {
    const controller = new AbortController();
    const h = makeWaitHarness({
      waitLoad: async () => {
        controller.abort(new DOMException("cancelled", "AbortError"));
        return { satisfied: false, loaderId: null };
      },
    });
    await expect(
      h.waitHandlers.wait(
        ENV,
        { tabId: 6, condition: { kind: "load_state", state: "load" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        controller.signal,
      ),
    ).rejects.toMatchObject({ protocolError: { code: "CANCELLED", outcome: "not_started" } });
  });

  it("ignores Page.navigatedWithinDocument from same-process non-root subframes during url wait", async () => {
    const h = makeWaitHarness({ tabUrl: "https://example.com/start" });
    const promise = h.waitHandlers.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/sub-hit" }, timeoutMs: 80 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );

    setTimeout(() => {
      h.emitCdpNav("https://example.com/sub-hit", "sub-frame-99");
    }, 10);
    const res = await promise;
    expect(res.satisfied).toBe(false);
  });

  it("reads live documentGeneration from policy on each text wait poll across navigation", async () => {
    let liveDocGen = "3";
    const seenDocGens: string[] = [];
    const h = makeWaitHarness({
      evalText: async () => ({ evaluationComplete: true, matched: false, truncated: false }),
    });
    const customTargetResolver = {
      ...h.targetResolver,
      evaluateTextPredicate: vi.fn(async (_t: number, docGen: string) => {
        seenDocGens.push(docGen);
        if (docGen === "3") {
          liveDocGen = "4";
          return { evaluationComplete: true, matched: false, truncated: false };
        }
        return { evaluationComplete: true, matched: true, truncated: false };
      }),
    };
    const wh = (await import("../wait-handlers.js")).createWaitHandlers({
      policy: {
        getDocumentGeneration: () => liveDocGen,
        checkUrlAllowed: () => ({ ok: true }),
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "T" }) } as never,
      targetResolver: customTargetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: { attachment: "attached", execution: "idle", humanAuthority: "active", activeDialogGeneration: null },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    const res = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "text", text: "Ready", present: true }, timeoutMs: 2000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(seenDocGens).toEqual(["3", "4"]);
    expect(res.delta?.documentGeneration).toBe("4");
  });

  it("stops text, url, and ref_state waits with TAB_LEASE_CONFLICT when lease is released and passes ownershipToken + live docGen", async () => {
    let leaseActive = false;
    const token = {
      tabId: 6,
      session: "sess-1",
      connectionId: "conn-1",
      leaseGeneration: "1",
    };
    const h = makeWaitHarness();
    const policy = {
      makeOwnershipToken: vi.fn(() => token),
      isLeaseCurrent: vi.fn(() => leaseActive),
      getDocumentGeneration: vi.fn(() => "9"),
      checkUrlAllowed: vi.fn(() => ({ ok: true })),
    };
    const wh = (await import("../wait-handlers.js")).createWaitHandlers({
      policy: policy as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com/ok", title: "T" }) } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: { attachment: "attached", execution: "idle", humanAuthority: "active", activeDialogGeneration: null },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    // Released before start: zero attach/eval calls across text, url, ref_state.
    for (const condition of [
      { kind: "text" as const, text: "hi", present: true },
      { kind: "url" as const, pattern: "/ok" },
      { kind: "ref_state" as const, ref: "@e1", state: "visible" as const, expectedAttachmentGeneration: "7" },
    ]) {
      await expect(
        wh.wait(ENV, { tabId: 6, condition, timeoutMs: 1000 }, LEASE, Date.now() + 30_000, new AbortController().signal),
      ).rejects.toMatchObject({
        protocolError: { code: "TAB_LEASE_CONFLICT", outcome: "not_started", retryable: false },
      });
    }
    expect(h.attachmentCoordinator.ensureFullyPrepared).not.toHaveBeenCalled();
    expect(h.targetResolver.evaluateTextPredicate).not.toHaveBeenCalled();

    // Active lease: passes ownershipToken to evaluateTextPredicate and live docGen to inspectRefState.
    leaseActive = true;
    await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "text", text: "hi", present: true }, timeoutMs: 1000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(h.targetResolver.evaluateTextPredicate).toHaveBeenCalledWith(
      6,
      "9",
      "hi",
      expect.anything(),
      expect.any(AbortSignal),
      token,
    );

    await wh.wait(
      ENV,
      {
        tabId: 6,
        condition: { kind: "ref_state", ref: "@e1", state: "visible", expectedAttachmentGeneration: "7" },
        timeoutMs: 1000,
      },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(h.actionTarget.inspectRefState).toHaveBeenCalledWith(
      6,
      "9",
      expect.anything(),
      expect.anything(),
      expect.any(AbortSignal),
    );
  });

  it("re-inspects ref_state if documentGeneration drifts mid-inspection instead of returning stale match", async () => {
    let liveDocGen = "3";
    let inspectCount = 0;
    const h = makeWaitHarness({
      inspectRef: async () => {
        inspectCount += 1;
        if (inspectCount === 1) {
          liveDocGen = "4";
          return { exists: true, attached: true, visible: true, enabled: true, reason: "ok" };
        }
        return { exists: true, attached: true, visible: true, enabled: true, reason: "ok" };
      },
    });
    const wh = (await import("../wait-handlers.js")).createWaitHandlers({
      policy: {
        makeOwnershipToken: () => ({ tabId: 6, session: "s", connectionId: "c", leaseGeneration: "1" }),
        isLeaseCurrent: () => true,
        getDocumentGeneration: () => liveDocGen,
        checkUrlAllowed: () => ({ ok: true }),
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: { get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "T" }) } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: { attachment: "attached", execution: "idle", humanAuthority: "active", activeDialogGeneration: null },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    const res = await wh.wait(
      ENV,
      {
        tabId: 6,
        condition: { kind: "ref_state", ref: "@e1", state: "visible", expectedAttachmentGeneration: "7" },
        timeoutMs: 1000,
      },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(inspectCount).toBe(2);
    expect(res.delta?.documentGeneration).toBe("4");
  });

  it("M4-R2: wires redactor into buildActionDelta and url wait matchedValue", async () => {
    const mask = (s: string) => s.replace(/SECRET_TOK/g, "[REDACTED]");
    const h = makeWaitHarness({ tabUrl: "https://example.com/ok?access_token=SECRET_TOK" });
    const wh = (await import("../wait-handlers.js")).createWaitHandlers({
      policy: {
        makeOwnershipToken: () => ({ tabId: 6, session: "s", connectionId: "c", leaseGeneration: "1" }),
        isLeaseCurrent: () => true,
        getDocumentGeneration: () => "3",
        checkUrlAllowed: () => ({ ok: true }),
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn().mockResolvedValue({
          url: "https://example.com/ok?access_token=SECRET_TOK",
          title: "Dash SECRET_TOK",
        }),
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: { attachment: "attached", execution: "idle", humanAuthority: "active", activeDialogGeneration: null },
        }),
      } as never,
      redactor: {
        redactUrl: mask,
        redactText: mask,
      },
      pollIntervalMs: 5,
    });

    const res = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/ok" }, timeoutMs: 1000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(res.delta?.url).not.toContain("SECRET_TOK");
    expect(res.delta?.url).toContain("[REDACTED]");
    expect(res.delta?.title).not.toContain("SECRET_TOK");
    expect(res.delta?.title).toContain("[REDACTED]");
    expect(res.matchedValue?.content).not.toContain("SECRET_TOK");
    expect(res.matchedValue?.content).toContain("[REDACTED]");
  });

  it("M4-R3: text wait defensively redacts matchedSnippet preserving provenance boundary", async () => {
    const mask = (s: string) => s.replace(/WAIT_SECRET_999/g, "[REDACTED]");
    const h = makeWaitHarness({
      evalText: async () => ({
        evaluationComplete: true,
        matched: true,
        truncated: false,
        matchedSnippet: {
          origin: "https://example.com",
          boundary: "agy-untrusted-1122334455667788",
          content: "api_key=WAIT_SECRET_999 ready",
        },
      }),
    });
    const wh = (await import("../wait-handlers.js")).createWaitHandlers({
      policy: {
        makeOwnershipToken: () => ({ tabId: 6, session: "s", connectionId: "c", leaseGeneration: "1" }),
        isLeaseCurrent: () => true,
        getDocumentGeneration: () => "3",
        checkUrlAllowed: () => ({ ok: true }),
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn().mockResolvedValue({ url: "https://example.com", title: "Page" }),
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: { attachment: "attached", execution: "idle", humanAuthority: "active", activeDialogGeneration: null },
        }),
      } as never,
      redactor: {
        redactUrl: mask,
        redactText: mask,
        redactUntrusted: (c) => ({ ...c, content: mask(c.content) }),
      },
      pollIntervalMs: 5,
    });

    const res = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "text", text: "ready", present: true }, timeoutMs: 1000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(true);
    expect(res.matchedValue?.boundary).toBe("agy-untrusted-1122334455667788");
    expect(res.matchedValue?.content).not.toContain("WAIT_SECRET_999");
    expect(res.matchedValue?.content).toContain("[REDACTED]");
  });

  it("M4-R17: preserves CANCELLED during delayed immediate expiry write and never returns satisfied=true on unpublished expiry write failure", async () => {
    const { ApprovalStore } = await import("../approval-store.js");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // (a) Explicit caller abort during delayed immediate expiry write (35ms timeout, 60ms write) returns CANCELLED.
      {
        const data = new Map<string, unknown>();
        let nowMs = Date.now();
        let delayExpiryWrite = false;
        let expiryWriteStartedResolve!: () => void;
        const expiryWriteStarted = new Promise<void>((resolve) => {
          expiryWriteStartedResolve = resolve;
        });

        const storage = {
          async get(keys: string | string[] | null) {
            const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (data.has(k)) out[k] = structuredClone(data.get(k));
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            if (delayExpiryWrite) {
              delayExpiryWrite = false;
              expiryWriteStartedResolve();
              await new Promise((resolve) => setTimeout(resolve, 60));
            }
            for (const [k, v] of Object.entries(items)) {
              data.set(k, structuredClone(v));
            }
          },
        };

        const approvalStore = new ApprovalStore({ storage, now: () => nowMs });
        const created = await approvalStore.createGrant({
          context: "normal_lane",
          binding: {
            profileId: "prof-1",
            browserSessionId: "bs-1",
            clientSessionId: "client-1",
            tabId: 6,
            leaseGeneration: "1",
            attachmentGeneration: "7",
            topDocumentGeneration: "3",
            targetFrameDocumentGeneration: "4",
            authorityRevision: 1,
            origins: ["https://example.com"],
            commandName: "browser_click",
            normalizedParamsHash: "a".repeat(64),
            resolvedTargets: [],
            policyRev: 1,
          },
          humanDetails: {
            commandName: "browser_click",
            context: "normal_lane",
            tabId: 6,
            origin: "https://example.com",
            targetOrigins: ["https://example.com"],
            summary: "Click button",
            actionDescription: "Click",
            sensitiveField: false,
            maskedFields: {},
          },
          redactedSummary: "Click button",
          ttlMs: 100,
        });

        const h = makeWaitHarness();
        const wh = createWaitHandlers({
          policy: {} as never,
          cdp: { onEvent: () => () => {} } as never,
          targetResolver: h.targetResolver as never,
          actionTarget: h.actionTarget as never,
          attachmentCoordinator: h.attachmentCoordinator as never,
          dialogCoordinator: h.dialogCoordinator as never,
          lifecycleTracker: h.lifecycleTracker as never,
          scheduler: {
            getExecutionState: () => "idle",
            getRuntimeStateSnapshot: () => ({
              execution: "idle",
              activeDialogGeneration: null,
              state: {
                attachment: "attached" as const,
                execution: "idle" as const,
                humanAuthority: "active" as const,
                activeDialogGeneration: null,
              },
            }),
          } as never,
          approvalStore: approvalStore as never,
          getIdentity: () => ({ profileId: "prof-1", browserSessionId: "bs-1" }),
        });

        // Advance past expiresAtMs so waitForStatus runs immediate pruneExpired() which blocks for 60ms.
        nowMs += 200;
        delayExpiryWrite = true;
        const callerAc = new AbortController();
        const waitPromise = wh.wait(
          { ...ENV, profileId: "prof-1" },
          {
            tabId: 6,
            condition: { kind: "approval", approvalId: created.approvalId, targetStatus: "approved" },
            timeoutMs: 35,
          },
          LEASE,
          Date.now() + 30_000,
          callerAc.signal,
        );

        await expiryWriteStarted;
        callerAc.abort();

        await expect(waitPromise).rejects.toMatchObject({
          protocolError: { code: "CANCELLED", outcome: "not_started" },
        });
        await new Promise((resolve) => setTimeout(resolve, 75));
      }

      // (b) Timer-driven expiry write failure on unpublished pending grant awaiting `pending` never returns satisfied=true.
      {
        const data = new Map<string, unknown>();
        let nowMs = Date.now();
        let failExpiryWrite = false;

        const storage = {
          async get(keys: string | string[] | null) {
            const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : [];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (data.has(k)) out[k] = structuredClone(data.get(k));
            }
            return out;
          },
          async set(items: Record<string, unknown>) {
            if (failExpiryWrite) {
              failExpiryWrite = false;
              throw new Error("unpublished expiry persist failure");
            }
            for (const [k, v] of Object.entries(items)) {
              data.set(k, structuredClone(v));
            }
          },
        };

        const approvalStore = new ApprovalStore({ storage, now: () => nowMs });
        const created = await approvalStore.createGrant({
          context: "normal_lane",
          binding: {
            profileId: "prof-1",
            browserSessionId: "bs-1",
            clientSessionId: "client-1",
            tabId: 6,
            leaseGeneration: "1",
            attachmentGeneration: "7",
            topDocumentGeneration: "3",
            targetFrameDocumentGeneration: "4",
            authorityRevision: 1,
            origins: ["https://example.com"],
            commandName: "browser_request_human",
            normalizedParamsHash: "b".repeat(64),
            resolvedTargets: [],
            policyRev: 1,
          },
          humanDetails: {
            commandName: "browser_request_human",
            context: "normal_lane",
            tabId: 6,
            origin: "https://example.com",
            targetOrigins: ["https://example.com"],
            summary: "Human request",
            actionDescription: "Assist",
            sensitiveField: false,
            maskedFields: {},
          },
          redactedSummary: "Human request",
          unpublished: true,
          ttlMs: 30,
        });

        const h = makeWaitHarness();
        const wh = createWaitHandlers({
          policy: {} as never,
          cdp: { onEvent: () => () => {} } as never,
          targetResolver: h.targetResolver as never,
          actionTarget: h.actionTarget as never,
          attachmentCoordinator: h.attachmentCoordinator as never,
          dialogCoordinator: h.dialogCoordinator as never,
          lifecycleTracker: h.lifecycleTracker as never,
          scheduler: {
            getExecutionState: () => "idle",
            getRuntimeStateSnapshot: () => ({
              execution: "idle",
              activeDialogGeneration: null,
              state: {
                attachment: "attached" as const,
                execution: "idle" as const,
                humanAuthority: "active" as const,
                activeDialogGeneration: null,
              },
            }),
          } as never,
          approvalStore: approvalStore as never,
          getIdentity: () => ({ profileId: "prof-1", browserSessionId: "bs-1" }),
        });

        const waitPromise = wh.wait(
          { ...ENV, profileId: "prof-1" },
          {
            tabId: 6,
            condition: { kind: "approval", approvalId: created.approvalId, targetStatus: "pending" },
            timeoutMs: 5_000,
          },
          LEASE,
          Date.now() + 30_000,
          new AbortController().signal,
        );

        await Promise.resolve();
        await Promise.resolve();
        nowMs += 50;
        failExpiryWrite = true;

        await expect(waitPromise).rejects.toThrow("unpublished expiry persist failure");
      }

      expect(unhandled).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("M4-R18: throws CANCELLED when slow mock waitForStatus resolves after caller abort and shorter timeoutMs", async () => {
    const h = makeWaitHarness();
    let resolveStore!: (outcome: { satisfied: boolean; status: "pending" }) => void;
    let storeSignal: AbortSignal | undefined;
    const approvalStore = {
      waitForStatus: vi.fn((input: { signal: AbortSignal }) => {
        storeSignal = input.signal;
        return new Promise<{ satisfied: boolean; status: "pending" }>((resolve) => {
          resolveStore = resolve;
        });
      }),
    };

    const wh = createWaitHandlers({
      policy: {} as never,
      cdp: { onEvent: () => () => {} } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached" as const,
            execution: "idle" as const,
            humanAuthority: "active" as const,
            activeDialogGeneration: null,
          },
        }),
      } as never,
      approvalStore: approvalStore as never,
      getIdentity: () => ({ profileId: "prof-1", browserSessionId: "bs-1" }),
    });

    const callerAc = new AbortController();
    const waitPromise = wh.wait(
      { ...ENV, profileId: "prof-1" },
      {
        tabId: 6,
        condition: { kind: "approval", approvalId: "apr-slow", targetStatus: "approved" },
        timeoutMs: 25,
      },
      LEASE,
      Date.now() + 30_000,
      callerAc.signal,
    );

    expect(approvalStore.waitForStatus).toHaveBeenCalledTimes(1);
    callerAc.abort();
    expect(storeSignal?.aborted).toBe(true);

    // Wait past timeoutMs so approvalTimer would have fired if not cleared/guarded.
    await new Promise((resolve) => setTimeout(resolve, 60));
    resolveStore({ satisfied: false, status: "pending" });

    await expect(waitPromise).rejects.toMatchObject({
      protocolError: { code: "CANCELLED", outcome: "not_started" },
    });
  });

  it("blocks leaked URL, title, focusedRef, and matchedValue on blocked redirects during URL and load_state waits", async () => {
    const blockedCheck = (url: string) =>
      url.startsWith("chrome://") || url.startsWith("https://blocked.example")
        ? {
            ok: false as const,
            error: {
              code: "PROTECTED_ORIGIN" as const,
              message: "Blocked",
              outcome: "not_started" as const,
              retryable: false,
            },
          }
        : { ok: true as const };

    // (a) Satisfied URL wait matching a blocked URL (chrome://settings/passwords)
    {
      let currentTab: chrome.tabs.Tab = {
        id: 6,
        url: "https://example.com/start",
        title: "Safe Start",
      } as chrome.tabs.Tab;
      const h = makeWaitHarness();
      const captureSnapshot = vi.fn();
      const wh = createWaitHandlers({
        policy: {
          checkUrlAllowed: blockedCheck,
          getDocumentGeneration: () => "3",
        } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(async () => currentTab),
          onUpdated: {
            addListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
              setTimeout(() => {
                currentTab = {
                  id: 6,
                  url: "chrome://settings/passwords",
                  title: "Passwords Secret",
                } as chrome.tabs.Tab;
                cb(6, { url: currentTab.url }, currentTab);
              }, 10);
            },
            removeListener: () => {},
          },
        } as never,
        targetResolver: { ...h.targetResolver, captureSnapshot } as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
          runNormalLane: vi.fn(),
        } as never,
        pollIntervalMs: 5,
      });

      const res = await wh.wait(
        ENV,
        {
          tabId: 6,
          condition: { kind: "url", pattern: "passwords" },
          timeoutMs: 1000,
          includeSnapshot: true,
        },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );
      expect(res.satisfied).toBe(true);
      expect(res.matchedValue).toBeNull();
      expect(res.delta?.url).toBe("https://example.com/start");
      expect(res.delta?.title).toBe("Safe Start");
      expect(res.delta && "focusedRef" in res.delta).toBe(false);
      expect(res.delta?.snapshot).toBeUndefined();
      expect(res.delta?.snapshotSkippedReason).toBe("blocked_origin");
      expect(captureSnapshot).not.toHaveBeenCalled();
      const serialized = JSON.stringify(res);
      expect(serialized).not.toContain("chrome://settings");
      expect(serialized).not.toContain("Passwords Secret");
    }

    // (b) Satisfied load_state wait where tab has a blocked pendingUrl redirect
    {
      let currentTab: chrome.tabs.Tab = {
        id: 6,
        url: "https://example.com/start",
        title: "Safe Start",
      } as chrome.tabs.Tab;
      const h = makeWaitHarness({
        waitLoad: async () => {
          currentTab = {
            id: 6,
            url: "https://example.com/ok",
            pendingUrl: "chrome://settings/private",
            title: "Private Settings",
          } as chrome.tabs.Tab;
          return { satisfied: true, loaderId: "loader-1" };
        },
      });
      const captureSnapshot = vi.fn();
      const wh = createWaitHandlers({
        policy: {
          checkUrlAllowed: blockedCheck,
          getDocumentGeneration: () => "3",
        } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(async () => currentTab),
        } as never,
        targetResolver: { ...h.targetResolver, captureSnapshot } as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
          runNormalLane: vi.fn(),
        } as never,
        pollIntervalMs: 5,
      });

      // Without includeSnapshot
      currentTab = {
        id: 6,
        url: "https://example.com/start",
        title: "Safe Start",
      } as chrome.tabs.Tab;
      const resNoSnap = await wh.wait(
        ENV,
        {
          tabId: 6,
          condition: { kind: "load_state", state: "load" },
          timeoutMs: 1000,
          includeSnapshot: false,
        },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );
      expect(resNoSnap.satisfied).toBe(true);
      expect(resNoSnap.delta?.url).toBe("https://example.com/start");
      expect(resNoSnap.delta?.title).toBe("Safe Start");
      expect(resNoSnap.delta && "focusedRef" in resNoSnap.delta).toBe(false);
      expect(JSON.stringify(resNoSnap)).not.toContain("chrome://settings");
      expect(JSON.stringify(resNoSnap)).not.toContain("Private Settings");

      // With includeSnapshot
      currentTab = {
        id: 6,
        url: "https://example.com/start",
        title: "Safe Start",
      } as chrome.tabs.Tab;
      const resSnap = await wh.wait(
        ENV,
        {
          tabId: 6,
          condition: { kind: "load_state", state: "load" },
          timeoutMs: 1000,
          includeSnapshot: true,
        },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );
      expect(resSnap.satisfied).toBe(true);
      expect(resSnap.delta?.url).toBe("https://example.com/start");
      expect(resSnap.delta?.title).toBe("Safe Start");
      expect(resSnap.delta && "focusedRef" in resSnap.delta).toBe(false);
      expect(resSnap.delta?.snapshot).toBeUndefined();
      expect(resSnap.delta?.snapshotSkippedReason).toBe("blocked_origin");
      expect(captureSnapshot).not.toHaveBeenCalled();
      expect(JSON.stringify(resSnap)).not.toContain("chrome://settings");
      expect(JSON.stringify(resSnap)).not.toContain("Private Settings");
    }
  });

  it("retains transient URL match observed while initial metadata tabs.get is still deferred", async () => {
    const tabResolvers: Array<(tab: chrome.tabs.Tab) => void> = [];
    const h = makeWaitHarness();
    const tabUpdatedListeners = new Set<
      (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
    >();
    const wh = createWaitHandlers({
      policy: {
        checkUrlAllowed: () => ({ ok: true }),
        getDocumentGeneration: () => "3",
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn(
          () =>
            new Promise<chrome.tabs.Tab>((resolve) => {
              tabResolvers.push(resolve);
            }),
        ),
        onUpdated: {
          addListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.add(cb);
          },
          removeListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.delete(cb);
          },
        },
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "idle",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    const waitPromise = wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/transient" }, timeoutMs: 2000 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );

    // Emit transient URL match and immediately navigate away BEFORE initial tabs.get resolves.
    for (const cb of tabUpdatedListeners) {
      cb(6, { url: "https://example.com/transient" }, { url: "https://example.com/transient" } as chrome.tabs.Tab);
      cb(6, { url: "https://example.com/away" }, { url: "https://example.com/away" } as chrome.tabs.Tab);
    }

    const res = await waitPromise;
    expect(res.satisfied).toBe(true);
    expect(res.matchedValue?.content).toBe("https://example.com/transient");
    expect(tabUpdatedListeners.size).toBe(0);
    // Settle both deferred reads independently after wait finished; must not throw or leak.
    for (const resolveTab of tabResolvers) {
      resolveTab({ id: 6, url: "https://example.com/start", title: "Start" } as chrome.tabs.Tab);
    }
  });

  it("cancels promptly when initial metadata request never resolves, releases token, and removes dialog listener", async () => {
    vi.useFakeTimers();
    try {
      const dialogListeners = new Set<() => void>();
      const releaseToken = vi.fn();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(() => new Promise<chrome.tabs.Tab>(() => {})),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: { getRootFrameId: () => "root" } as never,
        actionTarget: {} as never,
        attachmentCoordinator: {
          registerUser: vi.fn(() => ({
            id: "u1",
            tabId: 6,
            kind: "wait" as const,
            physicalAttachId: "phys-6",
            release: releaseToken,
          })),
          getAttachmentGeneration: () => "7",
        } as never,
        dialogCoordinator: {
          hasActiveDialog: () => false,
          subscribeDialogOpening: (_t: number, cb: () => void) => {
            dialogListeners.add(cb);
            return () => {
              dialogListeners.delete(cb);
            };
          },
          getDialogInfoForRequester: () => null,
        } as never,
        lifecycleTracker: {} as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
        now: () => Date.now(),
      });

      const ac = new AbortController();
      const waitPromise = wh.wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/never" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        ac.signal,
      );
      expect(dialogListeners.size).toBe(1);
      ac.abort(new DOMException("cancelled", "AbortError"));
      await expect(waitPromise).rejects.toMatchObject({
        protocolError: { code: "CANCELLED", outcome: "not_started" },
      });
      expect(releaseToken).toHaveBeenCalledTimes(1);
      expect(dialogListeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns satisfied:false without late success when initial metadata request outlives condition timeout", async () => {
    vi.useFakeTimers();
    try {
      const tabResolvers: Array<(tab: chrome.tabs.Tab) => void> = [];
      const h = makeWaitHarness();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(
            () =>
              new Promise<chrome.tabs.Tab>((resolve) => {
                tabResolvers.push(resolve);
              }),
          ),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
        now: () => Date.now(),
        perfNow: () => Date.now(),
      });

      let settled = false;
      const waitPromise = wh
        .wait(
          ENV,
          { tabId: 6, condition: { kind: "url", pattern: "/late-match" }, timeoutMs: 60 },
          LEASE,
          Date.now() + 30_000,
          new AbortController().signal,
        )
        .then((res) => {
          settled = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(60);
      expect(tabResolvers).toHaveLength(2);
      expect(settled).toBe(false);
      // Resolve initial sample (late matching URL) and timeout result metadata (different URL) independently.
      tabResolvers[0]!({
        id: 6,
        url: "https://example.com/late-match",
        title: "Late",
      } as chrome.tabs.Tab);
      await Promise.resolve();
      expect(settled).toBe(false);
      tabResolvers[1]!({
        id: 6,
        url: "https://example.com/timeout-state",
        title: "Timeout State",
      } as chrome.tabs.Tab);
      const res = await waitPromise;
      expect(settled).toBe(true);
      expect(res.satisfied).toBe(false);
      expect(res.matchedValue).toBeNull();
      expect(res.delta?.url).toBe("https://example.com/timeout-state");
      expect(res.delta?.title).toBe("Timeout State");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds hanging timeout metadata refresh at 500 ms and falls back to cached metadata", async () => {
    vi.useFakeTimers();
    try {
      let getCalls = 0;
      const h = makeWaitHarness();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(() => {
            getCalls += 1;
            if (getCalls === 1) {
              return Promise.resolve({
                id: 6,
                url: "https://example.com/cached",
                title: "Cached",
              } as chrome.tabs.Tab);
            }
            return new Promise<chrome.tabs.Tab>(() => {});
          }),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
        now: () => Date.now(),
        perfNow: () => Date.now(),
      });

      let settled = false;
      const waitPromise = wh
        .wait(
          ENV,
          { tabId: 6, condition: { kind: "url", pattern: "/never" }, timeoutMs: 100 },
          LEASE,
          Date.now() + 30_000,
          new AbortController().signal,
        )
        .then((res) => {
          settled = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(100);
      expect(getCalls).toBe(2);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      const res = await waitPromise;
      expect(settled).toBe(true);
      expect(res.satisfied).toBe(false);
      expect(res.delta?.url).toBe("https://example.com/cached");
      expect(res.delta?.title).toBe("Cached");
    } finally {
      vi.useRealTimers();
    }
  });

  it("interrupts promptly when a dialog opens during a hanging initial metadata read", async () => {
    vi.useFakeTimers();
    try {
      let dialogOpen = false;
      const dialogListeners = new Set<() => void>();
      const releaseToken = vi.fn();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(() => new Promise<chrome.tabs.Tab>(() => {})),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: { getRootFrameId: () => "root" } as never,
        actionTarget: {} as never,
        attachmentCoordinator: {
          registerUser: vi.fn(() => ({
            id: "u1",
            tabId: 6,
            kind: "wait" as const,
            physicalAttachId: "phys-6",
            release: releaseToken,
          })),
          getAttachmentGeneration: () => "7",
        } as never,
        dialogCoordinator: {
          hasActiveDialog: () => dialogOpen,
          subscribeDialogOpening: (_t: number, cb: () => void) => {
            dialogListeners.add(cb);
            return () => {
              dialogListeners.delete(cb);
            };
          },
          getDialogInfoForRequester: () =>
            dialogOpen
              ? {
                  dialogGeneration: "11",
                  dialogType: "alert" as const,
                  hasBrowserHandler: false,
                  message: {
                    origin: "https://example.com",
                    boundary: "agy-untrusted-3333333333333333",
                    content: "alert!",
                  },
                  url: "https://example.com",
                }
              : null,
        } as never,
        lifecycleTracker: {} as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: dialogOpen ? "11" : null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: dialogOpen ? "11" : null,
            },
          }),
        } as never,
        now: () => Date.now(),
      });

      const waitPromise = wh.wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/never" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );

      dialogOpen = true;
      for (const cb of dialogListeners) cb();
      // Must resolve immediately without advancing to the 500ms metadata cap.
      const res = await waitPromise;
      expect(res.satisfied).toBe(false);
      expect(res.delta?.dialog?.dialogGeneration).toBe("11");
      expect(releaseToken).toHaveBeenCalledTimes(1);
      expect(dialogListeners.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds hanging result metadata read after condition satisfaction and falls back to cachedMeta", async () => {
    vi.useFakeTimers();
    try {
      let getCount = 0;
      const h = makeWaitHarness();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(() => {
            getCount += 1;
            if (getCount === 1) {
              return Promise.resolve({
                id: 6,
                url: "https://example.com/start",
                title: "Safe Start",
              } as chrome.tabs.Tab);
            }
            return new Promise<chrome.tabs.Tab>(() => {});
          }),
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
        now: () => Date.now(),
        perfNow: () => Date.now(),
      });

      let settled = false;
      const waitPromise = wh
        .wait(
          ENV,
          { tabId: 6, condition: { kind: "load_state", state: "load" }, timeoutMs: 5000 },
          LEASE,
          Date.now() + 30_000,
          new AbortController().signal,
        )
        .then((res) => {
          settled = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(400);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      const res = await waitPromise;
      expect(settled).toBe(true);
      expect(res.satisfied).toBe(true);
      expect(res.delta?.url).toBe("https://example.com/start");
      expect(res.delta?.title).toBe("Safe Start");
    } finally {
      vi.useRealTimers();
    }
  });

  it("swallows detached metadata promise rejections after abort with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let rejectTab!: (err: Error) => void;
      const h = makeWaitHarness();
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(
            () =>
              new Promise<chrome.tabs.Tab>((_resolve, reject) => {
                rejectTab = reject;
              }),
          ),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
      });

      const ac = new AbortController();
      const waitPromise = wh.wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/never" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        ac.signal,
      );
      ac.abort(new DOMException("cancelled", "AbortError"));
      await expect(waitPromise).rejects.toMatchObject({
        protocolError: { code: "CANCELLED" },
      });

      // Reject the detached promise AFTER abort and flush microtasks/event loop.
      rejectTab(new Error("late detached tabs.get failure"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reports fresh validated URL/title after timeout redirect and falls back safely on blocked origin", async () => {
    let currentTab: chrome.tabs.Tab = {
      id: 6,
      url: "https://example.com/start",
      title: "Start",
    } as chrome.tabs.Tab;
    const h = makeWaitHarness();
    const wh = createWaitHandlers({
      policy: {
        checkUrlAllowed: (url: string) =>
          url.startsWith("chrome://")
            ? { ok: false, error: { code: "ORIGIN_BLOCKED" } }
            : { ok: true },
        getDocumentGeneration: () => "9",
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn(async () => currentTab),
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "idle",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    const pRedirect = wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/done" }, timeoutMs: 40 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    currentTab = { id: 6, url: "https://example.com/login", title: "Login" } as chrome.tabs.Tab;
    const rRedirect = await pRedirect;
    expect(rRedirect.satisfied).toBe(false);
    expect(rRedirect.delta?.url).toBe("https://example.com/login");
    expect(rRedirect.delta?.title).toBe("Login");

    currentTab = { id: 6, url: "https://example.com/start", title: "Start" } as chrome.tabs.Tab;
    const pBlocked = wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/done" }, timeoutMs: 40 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    currentTab = { id: 6, url: "chrome://settings/passwords", title: "Passwords" } as chrome.tabs.Tab;
    const rBlocked = await pBlocked;
    expect(rBlocked.satisfied).toBe(false);
    expect(rBlocked.delta?.url).toBe("https://example.com/start");
    expect(rBlocked.delta?.title).toBe("Start");
  });

  it("does not satisfy URL wait on uncommitted pendingUrl until navigation commits", async () => {
    const h = makeWaitHarness();
    const tabUpdatedListeners = new Set<
      (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
    >();
    let currentTab: chrome.tabs.Tab = {
      id: 6,
      url: "",
      pendingUrl: "https://example.com/target",
      title: "",
    } as chrome.tabs.Tab;
    const wh = createWaitHandlers({
      policy: {
        checkUrlAllowed: () => ({ ok: true }),
        getDocumentGeneration: () => "3",
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn(async () => currentTab),
        onUpdated: {
          addListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.add(cb);
          },
          removeListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.delete(cb);
          },
        },
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "idle",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
      } as never,
      pollIntervalMs: 5,
    });

    const res = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/target" }, timeoutMs: 40 },
      LEASE,
      Date.now() + 30_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(false);
    expect(tabUpdatedListeners.size).toBe(0);

    // Pending-to-committed transition: wait must remain pending on pendingUrl update
    // and satisfy only after the committed URL event arrives.
    let settled = false;
    const transitionPromise = wh
      .wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/target" }, timeoutMs: 250 },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      )
      .then((out) => {
        settled = true;
        return out;
      });
    for (const cb of tabUpdatedListeners) {
      cb(6, { status: "loading" }, currentTab);
    }
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    currentTab = {
      id: 6,
      url: "https://example.com/target",
      title: "Target",
    } as chrome.tabs.Tab;
    for (const cb of tabUpdatedListeners) {
      cb(6, { url: "https://example.com/target" }, currentTab);
    }
    const transitionRes = await transitionPromise;
    expect(settled).toBe(true);
    expect(transitionRes.satisfied).toBe(true);
    expect(transitionRes.matchedValue?.content).toBe("https://example.com/target");
    expect(transitionRes.delta?.url).toBe("https://example.com/target");
    expect(transitionRes.delta?.title).toBe("Target");
    expect(tabUpdatedListeners.size).toBe(0);
  });

  it("uses full wait budget (not 500 ms cap) for initial stationary URL condition read", async () => {
    vi.useFakeTimers();
    try {
      const h = makeWaitHarness();
      const wh = createWaitHandlers({
        policy: {
          checkUrlAllowed: () => ({ ok: true }),
          getDocumentGeneration: () => "3",
        } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: (() => {
            let calls = 0;
            return vi.fn(() => {
              calls += 1;
              if (calls === 1) {
                return new Promise<chrome.tabs.Tab>((resolve) => {
                  setTimeout(
                    () =>
                      resolve({
                        id: 6,
                        url: "https://example.com/already-here",
                        title: "Already",
                      } as chrome.tabs.Tab),
                    600,
                  );
                });
              }
              return Promise.resolve({
                id: 6,
                url: "https://example.com/already-here",
                title: "Already",
              } as chrome.tabs.Tab);
            });
          })(),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: null,
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: null,
            },
          }),
        } as never,
        pollIntervalMs: 5,
      });

      const p = wh.wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/already-here" }, timeoutMs: 900 },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );
      await vi.advanceTimersByTimeAsync(650);
      const res = await p;
      expect(res.satisfied).toBe(true);
      expect(res.matchedValue?.content).toBe("https://example.com/already-here");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects late URL event after monotonic deadline expires before timer callback fires", async () => {
    let perfMs = 1_000;
    const h = makeWaitHarness();
    const tabUpdatedListeners = new Set<
      (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
    >();
    const wh = createWaitHandlers({
      policy: {
        checkUrlAllowed: () => ({ ok: true }),
        getDocumentGeneration: () => "3",
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn(async () => ({ id: 6, url: "https://example.com/start", title: "Start" }) as chrome.tabs.Tab),
        onUpdated: {
          addListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.add(cb);
          },
          removeListener: (cb: (t: number, c: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) => {
            tabUpdatedListeners.delete(cb);
          },
        },
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "idle",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
      } as never,
      now: () => 50_000,
      perfNow: () => perfMs,
      pollIntervalMs: 5,
    });

    const p = wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "url", pattern: "/late" }, timeoutMs: 60 },
      LEASE,
      80_000,
      new AbortController().signal,
    );
    perfMs = 1_065; // past 60 ms monotonic deadline, before setTimeout callback runs
    for (const cb of tabUpdatedListeners) {
      cb(6, { url: "https://example.com/late" }, { url: "https://example.com/late" } as chrome.tabs.Tab);
    }
    const res = await p;
    expect(res.satisfied).toBe(false);
    expect(tabUpdatedListeners.size).toBe(0);
  });

  it("returns immediately on already-active dialog even when tabs.get hangs forever", async () => {
    vi.useFakeTimers();
    try {
      const h = makeWaitHarness();
      h.dialogCoordinator.hasActiveDialog.mockReturnValue(true);
      const wh = createWaitHandlers({
        policy: { checkUrlAllowed: () => ({ ok: true }) } as never,
        cdp: { onEvent: () => () => {} } as never,
        tabsApi: {
          get: vi.fn(() => new Promise<chrome.tabs.Tab>(() => {})),
          onUpdated: { addListener: () => {}, removeListener: () => {} },
        } as never,
        targetResolver: h.targetResolver as never,
        actionTarget: h.actionTarget as never,
        attachmentCoordinator: h.attachmentCoordinator as never,
        dialogCoordinator: h.dialogCoordinator as never,
        lifecycleTracker: h.lifecycleTracker as never,
        scheduler: {
          getExecutionState: () => "idle",
          getRuntimeStateSnapshot: () => ({
            execution: "idle",
            activeDialogGeneration: "1",
            state: {
              attachment: "attached",
              execution: "idle",
              humanAuthority: "active",
              activeDialogGeneration: "1",
            },
          }),
        } as never,
      });

      const res = await wh.wait(
        ENV,
        { tabId: 6, condition: { kind: "url", pattern: "/done" }, timeoutMs: 5000 },
        LEASE,
        Date.now() + 30_000,
        new AbortController().signal,
      );
      expect(res.satisfied).toBe(false);
      expect(res.delta?.summary).toContain("dialog");
    } finally {
      vi.useRealTimers();
    }
  });

  it("v0.1.7: never satisfies text present:false when flat-tree walk overflows (evaluationComplete=false)", async () => {
    const h = makeWaitHarness();
    h.targetResolver.evaluateTextPredicate = vi.fn(async () => ({
      evaluationComplete: false,
      matched: false,
      truncated: false,
    }));
    const wh = createWaitHandlers({
      policy: {
        checkUrlAllowed: () => ({ ok: true }),
        getDocumentGeneration: () => "1",
        isLeaseCurrent: () => true,
        makeOwnershipToken: () => ({ tabId: 6 }),
      } as never,
      cdp: { onEvent: () => () => {} } as never,
      tabsApi: {
        get: vi.fn(async () => ({ id: 6, url: "https://example.com/big", title: "Big" })),
        onUpdated: { addListener: () => {}, removeListener: () => {} },
      } as never,
      targetResolver: h.targetResolver as never,
      actionTarget: h.actionTarget as never,
      attachmentCoordinator: h.attachmentCoordinator as never,
      dialogCoordinator: h.dialogCoordinator as never,
      lifecycleTracker: h.lifecycleTracker as never,
      scheduler: {
        getExecutionState: () => "idle",
        getRuntimeStateSnapshot: () => ({
          execution: "idle",
          activeDialogGeneration: null,
          state: {
            attachment: "attached",
            execution: "idle",
            humanAuthority: "active",
            activeDialogGeneration: null,
          },
        }),
        runNormalLane: async (
          _tabId: number,
          _lease: unknown,
          _dl: number,
          _sig: AbortSignal,
          fn: (ctx: unknown) => Promise<unknown>,
        ) => fn({ scopedCdp: { sendCommand: vi.fn() }, signal: new AbortController().signal }),
      } as never,
    });

    const res = await wh.wait(
      ENV,
      { tabId: 6, condition: { kind: "text", text: "Absent", present: false }, timeoutMs: 80 },
      LEASE,
      Date.now() + 5_000,
      new AbortController().signal,
    );
    expect(res.satisfied).toBe(false);
    expect(h.targetResolver.evaluateTextPredicate).toHaveBeenCalled();
  });
});
