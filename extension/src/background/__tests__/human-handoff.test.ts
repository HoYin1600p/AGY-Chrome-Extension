import { afterEach, describe, expect, it, vi } from "vitest";
import type { Envelope } from "../../shared/generated/protocol.js";
import { mountOverlay, OVERLAY_HOST_TAG } from "../../content/overlay.js";
import {
  authenticateIncomingMessage,
  createHumanHandoffManager,
  createOverlaySyncController,
  isInjectableTabUrl,
  verifyOverlaySender,
  verifyPrivilegedUiSender,
  type MessageSenderLike,
  type RuntimeSenderApiLike,
} from "../human-handoff.js";
import { HANDOFF_STORAGE_KEY } from "../m4-constants.js";
import { type LeaseRecord, type SessionStorageLike } from "../min-policy.js";

const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const POPUP_URL = `chrome-extension://${EXT_ID}/popup.html`;
const SIDEPANEL_URL = `chrome-extension://${EXT_ID}/sidepanel.html`;

function createMockRuntime(
  contexts: Array<{
    contextType?: string;
    documentUrl?: string;
    documentId?: string;
    tabId?: number;
  }> = [],
  overrides: Partial<RuntimeSenderApiLike> = {},
): RuntimeSenderApiLike {
  return {
    id: EXT_ID,
    getURL: (p: string) => `chrome-extension://${EXT_ID}/${p}`,
    getContexts: vi.fn(async () => contexts),
    ...overrides,
  };
}

function createMemoryStorage(): SessionStorageLike & {
  data: Record<string, unknown>;
} {
  const data: Record<string, unknown> = {};
  return {
    data,
    async get(keys) {
      if (typeof keys === "string") {
        return keys in data ? { [keys]: structuredClone(data[keys]) } : {};
      }
      if (Array.isArray(keys)) {
        const out: Record<string, unknown> = {};
        for (const k of keys) {
          if (k in data) out[k] = structuredClone(data[k]);
        }
        return out;
      }
      return structuredClone(data);
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
  };
}

function makeEnv(clientSessionId = "client-a", tabId = 10): Extract<Envelope, { kind: "request" }> {
  return {
    kind: "request",
    protocolVersion: 1,
    requestId: `req-${Math.random().toString(16).slice(2, 8)}`,
    clientSessionId,
    connectionId: "conn-1",
    profileId: "profile-1",
    browserSessionId: "bs-1",
    deadlineAtMs: Date.now() + 60_000,
    command: {
      tool: "browser_request_human",
      params: {
        tabId,
        reason: "Solve CAPTCHA",
        prompt: "Please complete verification.",
      },
    },
  } as unknown as Extract<Envelope, { kind: "request" }>;
}

function makeLease(tabId = 10, clientSessionId = "client-a"): LeaseRecord {
  return {
    session: {
      profileId: "profile-1",
      browserSessionId: "bs-1",
      sessionId: "sess-1",
    } as unknown as LeaseRecord["session"],
    ownerConnectionId: "conn-1",
    clientSessionId,
    tabId,
    leaseGeneration: "1",
    documentGeneration: "1",
    resumeCredential: "a".repeat(64),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("verifyPrivilegedUiSender (Chrome 154 Spike A/A3)", () => {
  it("accepts real Chrome 154 POPUP sender with documentId === undefined", async () => {
    const runtime = createMockRuntime([
      { contextType: "POPUP", documentUrl: POPUP_URL, documentId: "doc-1", tabId: -1 },
    ]);
    const sender: MessageSenderLike = {
      id: EXT_ID,
      tab: undefined,
      frameId: undefined,
      documentId: undefined,
      origin: `chrome-extension://${EXT_ID}`,
      url: POPUP_URL,
    };

    const res = await verifyPrivilegedUiSender(sender, runtime);
    expect(res).toEqual({ ok: true, contextType: "POPUP", url: POPUP_URL });
  });

  it("accepts real Chrome 154 SIDE_PANEL sender with documentId === undefined", async () => {
    const runtime = createMockRuntime([
      { contextType: "SIDE_PANEL", documentUrl: SIDEPANEL_URL, documentId: "doc-2", tabId: -1 },
    ]);
    const sender: MessageSenderLike = {
      id: EXT_ID,
      origin: `chrome-extension://${EXT_ID}`,
      url: SIDEPANEL_URL,
      frameId: 0,
    };

    const res = await verifyPrivilegedUiSender(sender, runtime);
    expect(res).toEqual({ ok: true, contextType: "SIDE_PANEL", url: SIDEPANEL_URL });
  });

  it("accepts matching non-empty string documentId", async () => {
    const runtime = createMockRuntime([
      { contextType: "SIDE_PANEL", documentUrl: SIDEPANEL_URL, documentId: "doc-exact", tabId: -1 },
    ]);
    const sender: MessageSenderLike = {
      id: EXT_ID,
      origin: `chrome-extension://${EXT_ID}`,
      url: SIDEPANEL_URL,
      documentId: "doc-exact",
    };

    const res = await verifyPrivilegedUiSender(sender, runtime);
    expect(res).toEqual({
      ok: true,
      contextType: "SIDE_PANEL",
      url: SIDEPANEL_URL,
      documentId: "doc-exact",
    });
  });

  it("rejects explicit null or malformed or mismatched documentId", async () => {
    const runtime = createMockRuntime([
      { contextType: "POPUP", documentUrl: POPUP_URL, documentId: "doc-real", tabId: -1 },
    ]);

    const nullRes = await verifyPrivilegedUiSender(
      { id: EXT_ID, url: POPUP_URL, documentId: null },
      runtime,
    );
    expect(nullRes.ok).toBe(false);

    const emptyRes = await verifyPrivilegedUiSender(
      { id: EXT_ID, url: POPUP_URL, documentId: "" },
      runtime,
    );
    expect(emptyRes.ok).toBe(false);

    const mismatchRes = await verifyPrivilegedUiSender(
      { id: EXT_ID, url: POPUP_URL, documentId: "doc-spoofed" },
      runtime,
    );
    expect(mismatchRes.ok).toBe(false);
  });

  it("rejects contextType mismatch and non-negative tabId", async () => {
    const runtimeWrongType = createMockRuntime([
      { contextType: "SIDE_PANEL", documentUrl: POPUP_URL, documentId: "doc-1", tabId: -1 },
    ]);
    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL }, runtimeWrongType)).ok,
    ).toBe(false);

    const runtimeTabId = createMockRuntime([
      { contextType: "POPUP", documentUrl: POPUP_URL, documentId: "doc-1", tabId: 7 },
    ]);
    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL }, runtimeTabId)).ok,
    ).toBe(false);
  });

  it("rejects content-script senders, wrong origin, wrong frameId, and fails closed when getContexts throws/missing", async () => {
    const runtime = createMockRuntime([
      { contextType: "POPUP", documentUrl: POPUP_URL, tabId: -1 },
    ]);

    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL, tab: { id: 1 } }, runtime)).ok,
    ).toBe(false);
    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL, origin: "https://evil.example" }, runtime)).ok,
    ).toBe(false);
    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL, origin: null }, runtime)).ok,
    ).toBe(false);
    expect(
      (await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL, frameId: 2 }, runtime)).ok,
    ).toBe(false);
    expect(
      (await verifyPrivilegedUiSender({ id: "other-ext", url: POPUP_URL }, runtime)).ok,
    ).toBe(false);

    const runtimeNoCtx = createMockRuntime([], { getContexts: undefined });
    expect((await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL }, runtimeNoCtx)).ok).toBe(
      false,
    );

    const runtimeThrows = createMockRuntime([], {
      getContexts: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    expect((await verifyPrivilegedUiSender({ id: EXT_ID, url: POPUP_URL }, runtimeThrows)).ok).toBe(
      false,
    );
  });
});

describe("overlay sender authentication (downgrade-only)", () => {
  it("accepts overlay.pause and overlay.stop from same-extension content script", async () => {
    const runtime = createMockRuntime();
    const sender: MessageSenderLike = { id: EXT_ID, tab: { id: 42 } };

    expect(verifyOverlaySender(sender, runtime)).toEqual({ ok: true, tabId: 42 });
    expect(await authenticateIncomingMessage({ type: "overlay.pause" }, sender, runtime)).toEqual({
      kind: "overlay_downgrade",
      tabId: 42,
      type: "overlay.pause",
    });
    expect(await authenticateIncomingMessage({ type: "overlay.stop" }, sender, runtime)).toEqual({
      kind: "overlay_downgrade",
      tabId: 42,
      type: "overlay.stop",
    });
  });

  it("rejects and logs privileged ui.* messages and non-downgrade overlay messages from content scripts", async () => {
    const runtime = createMockRuntime([
      { contextType: "POPUP", documentUrl: POPUP_URL, tabId: -1 },
    ]);
    const contentSender: MessageSenderLike = {
      id: EXT_ID,
      tab: { id: 12 },
      url: "https://example.com/",
    };
    const logs: string[] = [];

    for (const msgType of ["ui.approve", "ui.resume", "ui.handoff_resolve", "ui.settings_update"]) {
      const res = await authenticateIncomingMessage(
        { type: msgType },
        contentSender,
        runtime,
        (m) => logs.push(m),
      );
      expect(res.kind).toBe("rejected");
    }

    const fakeApprove = await authenticateIncomingMessage(
      { type: "overlay.approve" },
      contentSender,
      runtime,
      (m) => logs.push(m),
    );
    expect(fakeApprove.kind).toBe("rejected");
    expect(logs.length).toBe(5);
  });
});

describe("HumanHandoffManager atomic per-tab state machine", () => {
  it("transitions synchronously to handoff_pending and bumps authorityRevision before drainTab runs", async () => {
    const storage = createMemoryStorage();
    const events: string[] = [];
    let releaseDrain!: () => void;

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-1",
      drainTab: async (tabId, ctx) => {
        events.push(`drain:${tabId}:${manager.getTabState(tabId)}:rev=${ctx.authorityRevision}`);
        await new Promise<void>((r) => {
          releaseDrain = r;
        });
      },
      onAuthorityBumped: (tabId, rev) => {
        events.push(`bump:${tabId}:rev=${rev}:state=${manager.getTabState(tabId)}`);
      },
    });
    await manager.ensureInit();

    const ac = new AbortController();
    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 10),
      params: { tabId: 10, reason: "2FA", prompt: "Enter code" },
      lease: makeLease(10, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });

    // Verify handoff_pending barrier & authorityRevision bump take effect immediately
    // BEFORE drainTab even starts executing.
    await vi.waitFor(() => expect(manager.getTabState(10)).toBe("handoff_pending"));
    expect(manager.getTabAuthorityRevision(10)).toBe(1);
    expect(manager.getTabAuthorityRevision(20)).toBe(0); // Per-tab isolation
    expect(manager.isAdmissionBlocked(10)).toBe(true);
    expect(manager.isAdmissionBlocked(20)).toBe(false);
    expect(manager.isOperationAllowedDuringHandoff(10, "browser_click")).toBe(false);
    expect(manager.isOperationAllowedDuringHandoff(10, "browser_snapshot")).toBe(false);
    expect(manager.isOperationAllowedDuringHandoff(10, "browser_wait", "text")).toBe(false);
    expect(manager.isOperationAllowedDuringHandoff(10, "browser_wait", "approval")).toBe(true);
    expect(manager.isOperationAllowedDuringHandoff(10, "browser_request_human")).toBe(true);

    await vi.waitFor(() => expect(typeof releaseDrain).toBe("function"));
    expect(manager.getTabState(10)).toBe("handoff_pending");
    releaseDrain();
    await vi.waitFor(() => expect(manager.getTabState(10)).toBe("waiting_for_human"));
    expect(events[0]).toBe("bump:10:rev=1:state=handoff_pending");
    expect(events[1]).toBe("drain:10:handoff_pending:rev=1");

    const resolved = await manager.resolveFromUi({
      tabId: 10,
      handoffId: "hf-1",
      status: "completed",
      note: "Done",
    });
    expect(resolved).toBe(true);
    expect(await reqPromise).toMatchObject({
      tabId: 10,
      status: "completed",
      note: "Done",
      approvalId: null,
    });
    expect(manager.getTabState(10)).toBe("active");
    expect(manager.getTabAuthorityRevision(10)).toBe(1);
  });

  it("retains handoff_pending barrier with drainUnresolved=true when drain hits timeout ceiling", async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    let resolveLateDrain!: () => void;

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-drain-timeout",
      drainCeilingMs: 500,
      drainTab: async () => {
        await new Promise<void>((r) => {
          resolveLateDrain = r;
        });
      },
    });
    await manager.ensureInit();

    const ac = new AbortController();
    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 11),
      params: { tabId: 11, reason: "Modal", prompt: "Handle modal" },
      lease: makeLease(11, "client-a"),
      deadlineAtMs: Date.now() + 60_000,
      signal: ac.signal,
    });

    await vi.advanceTimersByTimeAsync(500);

    expect(manager.getTabState(11)).toBe("handoff_pending");
    expect(manager.isAdmissionBlocked(11)).toBe(true);
    expect(manager.getOpenHandoff(11)?.drainUnresolved).toBe(true);

    // Must reject resolveFromUi while drain is unresolved (state !== "waiting_for_human").
    expect(
      await manager.resolveFromUi({
        tabId: 11,
        handoffId: "hf-drain-timeout",
        status: "completed",
      }),
    ).toBe(false);
    expect(manager.getTabState(11)).toBe("handoff_pending");

    // When drain finally completes later, state transitions cleanly to waiting_for_human.
    resolveLateDrain();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.getTabState(11)).toBe("waiting_for_human");
    expect(manager.getOpenHandoff(11)?.drainUnresolved).toBe(false);

    expect(
      await manager.resolveFromUi({
        tabId: 11,
        handoffId: "hf-drain-timeout",
        status: "completed",
      }),
    ).toBe(true);
    expect((await reqPromise).status).toBe("completed");
  });

  it("fails closed when requireApproval linker is missing, throws, or returns undefined, and keeps handoff open if linked approval resolution returns false", async () => {
    const storage = createMemoryStorage();

    // 1. Missing createLinkedApproval fails closed without exposing an open handoff.
    const noLinker = createHumanHandoffManager({
      storage,
      createId: () => "hf-no-linker",
    });
    await noLinker.ensureInit();
    await expect(
      noLinker.requestHuman({
        env: makeEnv("client-a", 31),
        params: { tabId: 31, reason: "Confirm", prompt: "Approve?", requireApproval: true },
        lease: makeLease(31, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(noLinker.getOpenHandoff(31)).toBeNull();
    expect(noLinker.listOpenHandoffs()).toHaveLength(0);

    // 2. Throwing createLinkedApproval clears the handoff entry and rejects waiters.
    const throwingLinker = createHumanHandoffManager({
      storage,
      createId: () => "hf-throw-linker",
      createLinkedApproval: async () => {
        throw new Error("approval store full");
      },
    });
    await throwingLinker.ensureInit();
    await expect(
      throwingLinker.requestHuman({
        env: makeEnv("client-a", 32),
        params: { tabId: 32, reason: "Confirm", prompt: "Approve?", requireApproval: true },
        lease: makeLease(32, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("approval store full");
    expect(throwingLinker.getOpenHandoff(32)).toBeNull();
    expect(throwingLinker.isAdmissionBlocked(32)).toBe(false);

    // 3. Returning undefined clears the handoff entry and rejects waiters.
    const undefinedLinker = createHumanHandoffManager({
      storage,
      createId: () => "hf-undef-linker",
      createLinkedApproval: async () => undefined,
    });
    await undefinedLinker.ensureInit();
    await expect(
      undefinedLinker.requestHuman({
        env: makeEnv("client-a", 33),
        params: { tabId: 33, reason: "Confirm", prompt: "Approve?", requireApproval: true },
        lease: makeLease(33, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow();
    expect(undefinedLinker.getOpenHandoff(33)).toBeNull();

    // 4. Blocks resolveFromUi before approvalId attaches and keeps handoff open if onLinkedApprovalResolved returns false.
    let releaseApprovalCreate!: (id: string) => void;
    let allowResolve = false;
    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-linked-guard",
      createLinkedApproval: () =>
        new Promise<string>((resolve) => {
          releaseApprovalCreate = resolve;
        }),
      onLinkedApprovalResolved: async () => allowResolve,
    });
    await manager.ensureInit();

    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 34),
      params: { tabId: 34, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(34, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });

    await vi.waitFor(() => expect(manager.getOpenHandoff(34)?.requireApproval).toBe(true));
    expect(manager.getOpenHandoff(34)?.approvalId).toBeUndefined();
    expect(
      await manager.resolveFromUi({
        tabId: 34,
        handoffId: "hf-linked-guard",
        status: "approved",
      }),
    ).toBe(false);

    releaseApprovalCreate("appr-34");
    await vi.waitFor(() => expect(manager.getOpenHandoff(34)?.approvalId).toBe("appr-34"));
    expect(manager.listOpenHandoffs().map((h) => h.handoffId)).toEqual(["hf-linked-guard"]);

    // Returning false keeps handoff open and waiters unresolved.
    let waiterSettled = false;
    void reqPromise.then(() => {
      waiterSettled = true;
    });
    expect(
      await manager.resolveFromUi({
        tabId: 34,
        handoffId: "hf-linked-guard",
        status: "approved",
      }),
    ).toBe(false);
    await Promise.resolve();
    expect(waiterSettled).toBe(false);
    expect(manager.getTabState(34)).toBe("waiting_for_human");

    // Once onLinkedApprovalResolved succeeds, handoff resolves cleanly.
    allowResolve = true;
    expect(
      await manager.resolveFromUi({
        tabId: 34,
        handoffId: "hf-linked-guard",
        status: "approved",
      }),
    ).toBe(true);
    expect((await reqPromise).status).toBe("approved");
  });

  it("propagates storage.get and storage.set failures fail-closed", async () => {
    let failGet = true;
    let failSet = false;
    const data: Record<string, unknown> = {};
    const flakyStorage: SessionStorageLike = {
      async get(keys) {
        if (failGet) throw new Error("storage get failure");
        const k = typeof keys === "string" ? keys : "";
        return k in data ? { [k]: structuredClone(data[k]) } : {};
      },
      async set(items) {
        if (failSet) throw new Error("storage set failure");
        for (const [k, v] of Object.entries(items)) {
          data[k] = structuredClone(v);
        }
      },
    };

    const manager = createHumanHandoffManager({
      storage: flakyStorage,
      createId: () => "hf-storage-fail",
    });

    await expect(manager.ensureInit()).rejects.toThrow("storage get failure");

    // Subsequent ensureInit retries instead of caching failed state.
    failGet = false;
    await manager.ensureInit();

    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 60),
      params: { tabId: 60, reason: "Auth", prompt: "Sign in" },
      lease: makeLease(60, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getTabState(60)).toBe("waiting_for_human"));

    // Persisting resolution failure must propagate and keep barrier closed.
    failSet = true;
    await expect(
      manager.resolveFromUi({
        tabId: 60,
        handoffId: "hf-storage-fail",
        status: "completed",
      }),
    ).rejects.toThrow("storage set failure");
    expect(manager.getTabState(60)).toBe("waiting_for_human");
    expect(manager.getOpenHandoff(60)?.handoffId).toBe("hf-storage-fail");

    failSet = false;
    expect(
      await manager.resolveFromUi({
        tabId: 60,
        handoffId: "hf-storage-fail",
        status: "completed",
      }),
    ).toBe(true);
    expect((await reqPromise).status).toBe("completed");
  });

  it("ignores stale handoffId resolution and does not clear newer handoff", async () => {
    const storage = createMemoryStorage();
    let idSeq = 0;
    const manager = createHumanHandoffManager({
      storage,
      createId: () => `hf-${++idSeq}`,
    });
    await manager.ensureInit();

    const ac = new AbortController();
    const first = manager.requestHuman({
      env: makeEnv("client-a", 15),
      params: { tabId: 15, reason: "First", prompt: "First prompt" },
      lease: makeLease(15, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(15)?.handoffId).toBe("hf-1"));
    await manager.resolveFromUi({ tabId: 15, handoffId: "hf-1", status: "completed" });
    await first;

    const second = manager.requestHuman({
      env: makeEnv("client-a", 15),
      params: { tabId: 15, reason: "Second", prompt: "Second prompt" },
      lease: makeLease(15, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(15)?.handoffId).toBe("hf-2"));

    // Delayed UI resolution for hf-1 must be ignored.
    expect(
      await manager.resolveFromUi({ tabId: 15, handoffId: "hf-1", status: "completed" }),
    ).toBe(false);
    expect(manager.getOpenHandoff(15)?.handoffId).toBe("hf-2");
    expect(manager.isAdmissionBlocked(15)).toBe(true);

    expect(
      await manager.resolveFromUi({ tabId: 15, handoffId: "hf-2", status: "completed" }),
    ).toBe(true);
    expect((await second).status).toBe("completed");
    expect(manager.getTabAuthorityRevision(15)).toBe(2);
  });

  it("re-attaches duplicate request from same client and rejects foreign client with TAB_LEASE_CONFLICT", async () => {
    const storage = createMemoryStorage();
    let createCalls = 0;
    const manager = createHumanHandoffManager({
      storage,
      createId: () => `hf-dup-${++createCalls}`,
    });
    await manager.ensureInit();

    const ac = new AbortController();
    const p1 = manager.requestHuman({
      env: makeEnv("client-a", 22),
      params: { tabId: 22, reason: "Captcha", prompt: "Solve" },
      lease: makeLease(22, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(22)).not.toBeNull());

    const p2 = manager.requestHuman({
      env: makeEnv("client-a", 22),
      params: { tabId: 22, reason: "Captcha retry", prompt: "Solve" },
      lease: makeLease(22, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });

    await expect(
      manager.requestHuman({
        env: makeEnv("client-b", 22),
        params: { tabId: 22, reason: "Steal", prompt: "No" },
        lease: makeLease(22, "client-b"),
        deadlineAtMs: Date.now() + 30_000,
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({
      name: "PolicyError",
      protocolError: expect.objectContaining({ code: "TAB_LEASE_CONFLICT" }),
    });

    expect(createCalls).toBe(1);
    await manager.resolveFromUi({
      tabId: 22,
      handoffId: "hf-dup-1",
      status: "completed",
      note: "Solved",
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe("completed");
    expect(r2.status).toBe("completed");
    expect(r1.note).toBe("Solved");
    expect(r2.note).toBe("Solved");
  });

  it("links ApprovalId after bumping authorityRevision and rejects mismatched completed status", async () => {
    const storage = createMemoryStorage();
    let seenRevDuringApprovalCreate = -1;
    const resolvedApprovals: Array<{ id: string; status: string; note?: string }> = [];

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-approval",
      createLinkedApproval: async ({ authorityRevision }) => {
        seenRevDuringApprovalCreate = authorityRevision;
        return "appr-99";
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        resolvedApprovals.push({ id: approvalId, status, note });
      },
    });
    await manager.ensureInit();

    const ac = new AbortController();
    const req = manager.requestHuman({
      env: makeEnv("client-a", 30),
      params: { tabId: 30, reason: "Confirm transfer", prompt: "Approve?", requireApproval: true },
      lease: makeLease(30, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: ac.signal,
    });

    await vi.waitFor(() => expect(manager.getOpenHandoff(30)?.approvalId).toBe("appr-99"));
    expect(seenRevDuringApprovalCreate).toBe(1);

    // Mismatched "completed" status is rejected for requireApproval handoffs.
    expect(
      await manager.resolveFromUi({ tabId: 30, handoffId: "hf-approval", status: "completed" }),
    ).toBe(false);
    expect(manager.getTabState(30)).toBe("waiting_for_human");

    expect(
      await manager.resolveFromUi({
        tabId: 30,
        handoffId: "hf-approval",
        status: "approved",
        note: "Looks good",
      }),
    ).toBe(true);
    const out = await req;
    expect(out).toMatchObject({
      tabId: 30,
      status: "approved",
      approvalId: "appr-99",
      note: "Looks good",
    });
    expect(typeof out.elapsedMs).toBe("number");
    expect(resolvedApprovals).toEqual([{ id: "appr-99", status: "approved", note: "Looks good" }]);
  });

  it("keeps tab blocked on timeout and caller cancel until resolved from UI", async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-keep-blocked",
    });
    await manager.ensureInit();

    // Timeout case
    const reqTimeout = manager.requestHuman({
      env: makeEnv("client-a", 40),
      params: { tabId: 40, reason: "Login", prompt: "Sign in", timeoutMs: 200 },
      lease: makeLease(40, "client-a"),
      deadlineAtMs: Date.now() + 10_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(200);
    expect((await reqTimeout).status).toBe("timed_out");
    expect(manager.getTabState(40)).toBe("waiting_for_human");
    expect(manager.isAdmissionBlocked(40)).toBe(true);

    // Caller cancel case (re-attaching)
    const ac = new AbortController();
    const reqCancel = manager.requestHuman({
      env: makeEnv("client-a", 40),
      params: { tabId: 40, reason: "Login", prompt: "Sign in" },
      lease: makeLease(40, "client-a"),
      deadlineAtMs: Date.now() + 10_000,
      signal: ac.signal,
    });
    await vi.advanceTimersByTimeAsync(0);
    ac.abort();
    expect((await reqCancel).status).toBe("cancelled");
    expect(manager.getTabState(40)).toBe("waiting_for_human");

    // Global pause/resume must not silently clear waiting_for_human.
    await manager.onGlobalPauseOrStop("manual pause");
    expect(manager.getTabState(40)).toBe("waiting_for_human");

    // Explicit UI resolve clears it.
    expect(
      await manager.resolveFromUi({ tabId: 40, handoffId: "hf-keep-blocked", status: "completed" }),
    ).toBe(true);
    expect(manager.getTabState(40)).toBe("active");
  });

  it("persists handoff state and monotonic authorityRevision across manager reload and clears on tab close", async () => {
    const storage = createMemoryStorage();
    const badgeCalls: string[] = [];
    const actionBadge = {
      setBadgeText: vi.fn(({ text }: { text: string }) => {
        badgeCalls.push(text);
      }),
      setBadgeBackgroundColor: vi.fn(),
    };
    const notifCreate = vi.fn();
    const notifClear = vi.fn();

    const first = createHumanHandoffManager({
      storage,
      createId: () => "hf-persist",
      actionBadge,
      notifications: { create: notifCreate, clear: notifClear },
    });
    await first.ensureInit();

    const req = first.requestHuman({
      env: makeEnv("client-a", 55),
      params: { tabId: 55, reason: "Check", prompt: "Confirm page" },
      lease: makeLease(55, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(first.getTabState(55)).toBe("waiting_for_human"));
    expect(storage.data[HANDOFF_STORAGE_KEY]).toBeTruthy();
    expect(badgeCalls.at(-1)).toBe("!");
    expect(notifCreate).toHaveBeenCalled();

    // Simulate SW restart by creating a brand-new manager over the same session storage.
    const reloaded = createHumanHandoffManager({
      storage,
      actionBadge,
      notifications: { create: notifCreate, clear: notifClear },
    });
    await reloaded.ensureInit();
    expect(reloaded.getTabState(55)).toBe("waiting_for_human");
    expect(reloaded.getTabAuthorityRevision(55)).toBe(1);
    expect(reloaded.getOpenHandoff(55)?.handoffId).toBe("hf-persist");

    await reloaded.onTabClosed(55);
    expect(reloaded.getTabState(55)).toBe("active");
    expect(reloaded.getOpenHandoff(55)).toBeNull();
    expect(notifClear).toHaveBeenCalledWith("agy_handoff_hf-persist");
    expect(badgeCalls.at(-1)).toBe("");

    await first.onTabClosed(55);
    expect((await req).status).toBe("cancelled");
  });

  it("keeps isAdmissionBlocked() true while storage.set is unresolved during resolveFromUi()", async () => {
    const backing: Record<string, unknown> = {};
    let holdNextSet = false;
    let releaseSet!: () => void;
    let setStartedResolve!: () => void;
    const setStarted = new Promise<void>((r) => {
      setStartedResolve = r;
    });

    const slowStorage: SessionStorageLike = {
      async get(keys) {
        const k = typeof keys === "string" ? keys : "";
        return k in backing ? { [k]: structuredClone(backing[k]) } : {};
      },
      async set(items) {
        if (holdNextSet) {
          holdNextSet = false;
          setStartedResolve();
          await new Promise<void>((r) => {
            releaseSet = r;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          backing[k] = structuredClone(v);
        }
      },
    };

    const manager = createHumanHandoffManager({
      storage: slowStorage,
      createId: () => "hf-persist-before-clear",
    });
    await manager.ensureInit();

    const req = manager.requestHuman({
      env: makeEnv("client-a", 71),
      params: { tabId: 71, reason: "MFA", prompt: "Enter code" },
      lease: makeLease(71, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getTabState(71)).toBe("waiting_for_human"));

    holdNextSet = true;
    const resolvePromise = manager.resolveFromUi({
      tabId: 71,
      handoffId: "hf-persist-before-clear",
      status: "completed",
    });
    await setStarted;

    // Admission MUST remain blocked until storage.set resolves.
    expect(manager.isAdmissionBlocked(71)).toBe(true);
    expect(manager.getTabState(71)).toBe("waiting_for_human");
    expect(manager.getOpenHandoff(71)?.handoffId).toBe("hf-persist-before-clear");

    releaseSet();
    expect(await resolvePromise).toBe(true);
    expect(manager.isAdmissionBlocked(71)).toBe(false);
    expect((await req).status).toBe("completed");
  });

  it("promotes persisted handoff_pending to waiting_for_human on hydration and persists the promotion", async () => {
    const storage = createMemoryStorage();
    storage.data[HANDOFF_STORAGE_KEY] = {
      byTab: {
        "72": {
          authorityRevision: 4,
          open: {
            handoffId: "hf-stuck-drain",
            tabId: 72,
            clientSessionId: "client-a",
            reason: "Drain interrupted",
            prompt: "Confirm",
            state: "handoff_pending",
            authorityRevision: 4,
            createdAtMs: Date.now() - 1_000,
            expiresAtMs: Date.now() + 30_000,
            drainUnresolved: true,
          },
        },
      },
    };

    const manager = createHumanHandoffManager({ storage });
    await manager.ensureInit();

    const open = manager.getOpenHandoff(72);
    expect(open?.state).toBe("waiting_for_human");
    expect(open?.drainUnresolved).toBe(false);
    expect(manager.getTabAuthorityRevision(72)).toBe(4);

    // Persisted copy must also be updated so subsequent restarts stay consistent.
    const persisted = storage.data[HANDOFF_STORAGE_KEY] as {
      byTab: Record<string, { open: { state: string; drainUnresolved?: boolean } | null }>;
    };
    expect(persisted.byTab["72"]?.open?.state).toBe("waiting_for_human");
    expect(persisted.byTab["72"]?.open?.drainUnresolved).toBe(false);

    expect(
      await manager.resolveFromUi({
        tabId: 72,
        handoffId: "hf-stuck-drain",
        status: "completed",
      }),
    ).toBe(true);
    expect(manager.isAdmissionBlocked(72)).toBe(false);
  });

  it("allows Reject (and still blocks Approve) when a requireApproval handoff lacks approvalId", async () => {
    const storage = createMemoryStorage();
    storage.data[HANDOFF_STORAGE_KEY] = {
      byTab: {
        "73": {
          authorityRevision: 2,
          open: {
            handoffId: "hf-unlinked",
            tabId: 73,
            clientSessionId: "client-a",
            reason: "Interrupted link",
            prompt: "Approve?",
            state: "waiting_for_human",
            authorityRevision: 2,
            createdAtMs: Date.now() - 1_000,
            expiresAtMs: Date.now() + 30_000,
            requireApproval: true,
            drainUnresolved: false,
          },
        },
      },
    };

    const manager = createHumanHandoffManager({ storage });
    await manager.ensureInit();

    expect(
      await manager.resolveFromUi({
        tabId: 73,
        handoffId: "hf-unlinked",
        status: "approved",
      }),
    ).toBe(false);
    expect(manager.isAdmissionBlocked(73)).toBe(true);

    expect(
      await manager.resolveFromUi({
        tabId: 73,
        handoffId: "hf-unlinked",
        status: "rejected",
        note: "Dismissed",
      }),
    ).toBe(true);
    expect(manager.isAdmissionBlocked(73)).toBe(false);
    expect(manager.getOpenHandoff(73)).toBeNull();
  });

  it("retires a late linked approval when Reject resolves the handoff while createLinkedApproval is still in flight", async () => {
    const storage = createMemoryStorage();
    let resolveApprovalCreate!: (id: string) => void;
    let markCreateStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      markCreateStarted = resolve;
    });
    const pendingApprovals = new Set<string>();
    const retiredCalls: Array<{ id: string; status: string; note?: string }> = [];

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-late-grant",
      createLinkedApproval: () => {
        markCreateStarted();
        return new Promise<string>((resolve) => {
          resolveApprovalCreate = (id) => {
            pendingApprovals.add(id);
            resolve(id);
          };
        });
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        retiredCalls.push({ id: approvalId, status, note });
        pendingApprovals.delete(approvalId);
        return true;
      },
    });
    await manager.ensureInit();

    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 74),
      params: { tabId: 74, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(74, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });

    await createStarted;
    await vi.waitFor(() => expect(manager.getTabState(74)).toBe("waiting_for_human"));
    expect(manager.getOpenHandoff(74)?.approvalId).toBeUndefined();

    // Operator rejects the interrupted/in-flight handoff before createLinkedApproval resolves.
    expect(
      await manager.resolveFromUi({
        tabId: 74,
        handoffId: "hf-late-grant",
        status: "rejected",
        note: "Dismissed early",
      }),
    ).toBe(true);
    expect(manager.getOpenHandoff(74)).toBeNull();
    expect(manager.isAdmissionBlocked(74)).toBe(false);

    // Now the late linked grant finishes creating; it must be retired immediately.
    resolveApprovalCreate("appr-late-74");
    const out = await reqPromise;
    expect(out.status).toBe("rejected");
    expect(retiredCalls).toEqual([
      { id: "appr-late-74", status: "rejected", note: "handoff_already_resolved" },
    ]);
    expect(pendingApprovals.size).toBe(0);
    expect(manager.getOpenHandoff(74)).toBeNull();
  });

  it("M4-R5: failed initial persistState rolls back entry.open, notifies listeners, rejects waiters, and does not wedge tab", async () => {
    let failSetCount = 0;
    const data: Record<string, unknown> = {};
    const flakyStorage: SessionStorageLike = {
      async get(keys) {
        const k = typeof keys === "string" ? keys : "";
        return k in data ? { [k]: structuredClone(data[k]) } : {};
      },
      async set(items) {
        if (failSetCount > 0) {
          failSetCount -= 1;
          throw new Error("initial persist boom");
        }
        for (const [k, v] of Object.entries(items)) {
          data[k] = structuredClone(v);
        }
      },
    };

    const manager = createHumanHandoffManager({
      storage: flakyStorage,
      createId: () => "hf-init-persist-fail",
    });
    await manager.ensureInit();

    const listenerStates: Array<string | null> = [];
    manager.subscribe((tabId, rec) => {
      if (tabId === 75) listenerStates.push(rec ? rec.state : null);
    });

    failSetCount = 1;
    await expect(
      manager.requestHuman({
        env: makeEnv("client-a", 75),
        params: { tabId: 75, reason: "MFA", prompt: "Enter code" },
        lease: makeLease(75, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("initial persist boom");

    expect(manager.getOpenHandoff(75)).toBeNull();
    expect(manager.getTabState(75)).toBe("active");
    expect(manager.isAdmissionBlocked(75)).toBe(false);
    expect(listenerStates).toEqual(["handoff_pending", null]);

    // Subsequent handoff on the same tab succeeds cleanly.
    const nextReq = manager.requestHuman({
      env: makeEnv("client-a", 75),
      params: { tabId: 75, reason: "Retry", prompt: "Try again" },
      lease: makeLease(75, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getTabState(75)).toBe("waiting_for_human"));
    const open = manager.getOpenHandoff(75)!;
    expect(
      await manager.resolveFromUi({ tabId: 75, handoffId: open.handoffId, status: "completed" }),
    ).toBe(true);
    expect((await nextReq).status).toBe("completed");
  });

  it("M4-R5: failed persistState during approvalId attachment clears entry.open, retires approval, and throws", async () => {
    let failNextSet = false;
    const data: Record<string, unknown> = {};
    const flakyStorage: SessionStorageLike = {
      async get(keys) {
        const k = typeof keys === "string" ? keys : "";
        return k in data ? { [k]: structuredClone(data[k]) } : {};
      },
      async set(items) {
        if (failNextSet) {
          failNextSet = false;
          throw new Error("attach persist boom");
        }
        for (const [k, v] of Object.entries(items)) {
          data[k] = structuredClone(v);
        }
      },
    };

    const retiredCalls: Array<{ id: string; status: string; note?: string }> = [];
    const manager = createHumanHandoffManager({
      storage: flakyStorage,
      createId: () => "hf-attach-fail",
      createLinkedApproval: async () => {
        // Trigger failure on the persistState() right after approvalId attaches.
        failNextSet = true;
        return "appr-attach-76";
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        retiredCalls.push({ id: approvalId, status, note });
        return true;
      },
    });
    await manager.ensureInit();

    await expect(
      manager.requestHuman({
        env: makeEnv("client-a", 76),
        params: { tabId: 76, reason: "Approve", prompt: "Confirm", requireApproval: true },
        lease: makeLease(76, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("attach persist boom");

    expect(manager.getOpenHandoff(76)).toBeNull();
    expect(manager.getTabState(76)).toBe("active");
    expect(manager.isAdmissionBlocked(76)).toBe(false);
    expect(retiredCalls).toEqual([
      { id: "appr-attach-76", status: "rejected", note: "handoff_attach_persist_failed" },
    ]);
  });

  it("M4-R5: late-grant retirement returning false or throwing invokes onLinkedApprovalRetirementFailed", async () => {
    const storage = createMemoryStorage();
    const failureHookCalls: Array<{
      approvalId: string;
      tabId: number;
      handoffId: string;
      reason: string;
    }> = [];
    let resolveCreate!: (id: string) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    let mode: "return_false" | "throw" = "return_false";
    let idSeq = 0;

    const manager = createHumanHandoffManager({
      storage,
      createId: () => `hf-retire-${++idSeq}`,
      createLinkedApproval: () => {
        markStarted();
        return new Promise<string>((resolve) => {
          resolveCreate = resolve;
        });
      },
      onLinkedApprovalResolved: async () => {
        if (mode === "throw") {
          throw new Error("retire threw");
        }
        return false;
      },
      onLinkedApprovalRetirementFailed: async (approvalId, tabId, handoffId, reason) => {
        failureHookCalls.push({ approvalId, tabId, handoffId, reason });
      },
    });
    await manager.ensureInit();

    // Case 1: onLinkedApprovalResolved returns false.
    const req1 = manager.requestHuman({
      env: makeEnv("client-a", 77),
      params: { tabId: 77, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(77, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await started;
    await vi.waitFor(() => expect(manager.getTabState(77)).toBe("waiting_for_human"));
    expect(
      await manager.resolveFromUi({
        tabId: 77,
        handoffId: "hf-retire-1",
        status: "rejected",
      }),
    ).toBe(true);
    resolveCreate("appr-retire-false");
    expect((await req1).status).toBe("rejected");

    // Case 2: onLinkedApprovalResolved throws.
    mode = "throw";
    let markStarted2!: () => void;
    const started2 = new Promise<void>((r) => {
      markStarted2 = r;
    });
    const origStarted = markStarted;
    markStarted = markStarted2;
    const req2 = manager.requestHuman({
      env: makeEnv("client-a", 78),
      params: { tabId: 78, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(78, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await started2;
    markStarted = origStarted;
    await vi.waitFor(() => expect(manager.getTabState(78)).toBe("waiting_for_human"));
    expect(
      await manager.resolveFromUi({
        tabId: 78,
        handoffId: "hf-retire-2",
        status: "rejected",
      }),
    ).toBe(true);
    resolveCreate("appr-retire-throw");
    expect((await req2).status).toBe("rejected");

    expect(failureHookCalls).toEqual([
      {
        approvalId: "appr-retire-false",
        tabId: 77,
        handoffId: "hf-retire-1",
        reason: "handoff_already_resolved",
      },
      {
        approvalId: "appr-retire-throw",
        tabId: 78,
        handoffId: "hf-retire-2",
        reason: "handoff_already_resolved",
      },
    ]);
  });

  it("M4-R6: Reject winning while createLinkedApproval is pending followed by linker throw resolves both original caller and reattached waiter to rejected", async () => {
    const storage = createMemoryStorage();
    let rejectCreate!: (err: Error) => void;
    let markStarted!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r6-race-throw",
      createLinkedApproval: () => {
        markStarted();
        return new Promise<string>((_resolve, reject) => {
          rejectCreate = reject;
        });
      },
    });
    await manager.ensureInit();

    const originalReq = manager.requestHuman({
      env: makeEnv("client-a", 81),
      params: { tabId: 81, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(81, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await createStarted;
    await vi.waitFor(() => expect(manager.getTabState(81)).toBe("waiting_for_human"));

    // Reattach a second waiter for the same client.
    const reattachedReq = manager.requestHuman({
      env: makeEnv("client-a", 81),
      params: { tabId: 81, reason: "Confirm retry", prompt: "Approve?", requireApproval: true },
      lease: makeLease(81, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });

    // Reject wins while createLinkedApproval is still in flight.
    expect(
      await manager.resolveFromUi({
        tabId: 81,
        handoffId: "hf-r6-race-throw",
        status: "rejected",
        note: "User rejected early",
      }),
    ).toBe(true);

    // Now the in-flight approval creation throws.
    rejectCreate(new Error("late linker failure"));

    const [r1, r2] = await Promise.all([originalReq, reattachedReq]);
    expect(r1.status).toBe("rejected");
    expect(r1.note).toBe("User rejected early");
    expect(r2.status).toBe("rejected");
    expect(r2.note).toBe("User rejected early");
    expect(manager.getOpenHandoff(81)).toBeNull();
  });

  it("M4-R6: onLinkedApprovalPublished failure rolls back entry.open, notifies null inside lock, rejects waiters, and retires approval", async () => {
    const storage = createMemoryStorage();
    const events: string[] = [];
    const retired: Array<{ approvalId: string; status: string; note?: string }> = [];

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r6-pub-fail",
      createLinkedApproval: async () => "appr-pub-fail",
      onLinkedApprovalPublished: async () => {
        events.push("publish_throw");
        throw new Error("publish failed");
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        retired.push({ approvalId, status, note });
        events.push(`retired:${note ?? ""}`);
        return true;
      },
    });
    await manager.ensureInit();

    manager.subscribe((tabId, rec) => {
      if (tabId === 82) {
        events.push(`notify:${rec === null ? "null" : rec.approvalId ? `linked:${rec.approvalId}` : rec.state}`);
      }
    });

    await expect(
      manager.requestHuman({
        env: makeEnv("client-a", 82),
        params: { tabId: 82, reason: "Confirm", prompt: "Approve?", requireApproval: true },
        lease: makeLease(82, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("publish failed");

    expect(manager.getOpenHandoff(82)).toBeNull();
    expect(manager.isAdmissionBlocked(82)).toBe(false);
    expect(retired).toEqual([
      {
        approvalId: "appr-pub-fail",
        status: "rejected",
        note: "handoff_attach_persist_failed",
      },
    ]);
    // Must NOT emit a premature linked notification before publish succeeds;
    // must emit notify:null strictly before retirement runs after rollback.
    expect(events).not.toContain("notify:linked:appr-pub-fail");
    const nullIdx = events.indexOf("notify:null");
    const retireIdx = events.indexOf("retired:handoff_attach_persist_failed");
    expect(nullIdx).toBeGreaterThan(-1);
    expect(retireIdx).toBeGreaterThan(nullIdx);
  });

  it("M4-R6: rollbackHandoffSetup fires notifyListeners(tabId, null) inside the tab resolve lock", async () => {
    const storage = createMemoryStorage();
    const events: string[] = [];

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r6-lock-order",
      createLinkedApproval: async () => {
        throw new Error("boom in linker");
      },
    });
    await manager.ensureInit();

    manager.subscribe((tabId, rec) => {
      if (tabId === 83 && rec === null) {
        events.push(`notify_null:open=${manager.getOpenHandoff(83) === null}`);
        // Also kick off a resolveFromUi that must wait for the lock held by rollbackHandoffSetup.
        void manager
          .resolveFromUi({
            tabId: 83,
            handoffId: "hf-r6-lock-order",
            status: "rejected",
          })
          .then((res) => {
            events.push(`resolve_after_lock:${res}`);
          });
      }
    });

    await expect(
      manager.requestHuman({
        env: makeEnv("client-a", 83),
        params: { tabId: 83, reason: "Confirm", prompt: "Approve?", requireApproval: true },
        lease: makeLease(83, "client-a"),
        deadlineAtMs: Date.now() + 30_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("boom in linker");

    await vi.waitFor(() => {
      expect(events).toContain("resolve_after_lock:false");
    });
    expect(events[0]).toBe("notify_null:open=true");
    expect(events.indexOf("notify_null:open=true")).toBeLessThan(
      events.indexOf("resolve_after_lock:false"),
    );
  });

  it("M4-R7: onTabClosed arriving during suspended publish serializes behind lock so listener order is strictly linked -> null", async () => {
    const storage = createMemoryStorage();
    const events: string[] = [];
    let releasePublish!: () => void;
    let publishEnteredResolve!: () => void;
    const publishEntered = new Promise<void>((resolve) => {
      publishEnteredResolve = resolve;
    });

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r7-close-order",
      createLinkedApproval: async () => "appr-r7-close-order",
      onLinkedApprovalPublished: async () => {
        publishEnteredResolve();
        await new Promise<void>((resolve) => {
          releasePublish = resolve;
        });
      },
    });
    await manager.ensureInit();

    manager.subscribe((tabId, rec) => {
      if (tabId !== 91) return;
      if (rec === null) {
        events.push("null");
      } else if (rec.approvalId) {
        events.push(`linked:${rec.approvalId}`);
      } else {
        events.push(rec.state);
      }
    });

    const originalReq = manager.requestHuman({
      env: makeEnv("client-a", 91),
      params: { tabId: 91, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(91, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await publishEntered;

    // Reattach a second waiter and close the tab while publish is suspended.
    const reattachedReq = manager.requestHuman({
      env: makeEnv("client-a", 91),
      params: { tabId: 91, reason: "Confirm retry", prompt: "Approve?", requireApproval: true },
      lease: makeLease(91, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    const closePromise = manager.onTabClosed(91);

    // Tab close must be serialized behind the attach/publish lock (no premature null).
    await Promise.resolve();
    await Promise.resolve();
    expect(events).not.toContain("null");

    releasePublish();
    await closePromise;

    const [r1, r2] = await Promise.all([originalReq, reattachedReq]);
    expect(r1.status).toBe("cancelled");
    expect(r2.status).toBe("cancelled");
    expect(manager.getOpenHandoff(91)).toBeNull();

    const linkedIdx = events.indexOf("linked:appr-r7-close-order");
    const nullIdx = events.indexOf("null");
    expect(linkedIdx).toBeGreaterThan(-1);
    expect(nullIdx).toBeGreaterThan(linkedIdx);
  });

  it("M4-R7: onTabClosed winning while createLinkedApproval is pending preserves cancelled for original and reattached waiters and invokes onLinkedApprovalRetired", async () => {
    const storage = createMemoryStorage();
    const retiredCalls: Array<{ approvalId: string; reason: string }> = [];
    const resolvedCalls: Array<{ approvalId: string; status: string; note?: string }> = [];
    let resolveCreate!: (id: string) => void;
    let createStartedResolve!: () => void;
    const createStarted = new Promise<void>((resolve) => {
      createStartedResolve = resolve;
    });

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r7-close-race",
      createLinkedApproval: () => {
        createStartedResolve();
        return new Promise<string>((resolve) => {
          resolveCreate = resolve;
        });
      },
      onLinkedApprovalRetired: async (approvalId, reason) => {
        retiredCalls.push({ approvalId, reason });
        return true;
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        resolvedCalls.push({ approvalId, status, note });
        return true;
      },
    });
    await manager.ensureInit();

    const originalReq = manager.requestHuman({
      env: makeEnv("client-a", 92),
      params: { tabId: 92, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(92, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await createStarted;
    await vi.waitFor(() => expect(manager.getTabState(92)).toBe("waiting_for_human"));

    const reattachedReq = manager.requestHuman({
      env: makeEnv("client-a", 92),
      params: { tabId: 92, reason: "Confirm retry", prompt: "Approve?", requireApproval: true },
      lease: makeLease(92, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });

    await manager.onTabClosed(92);
    resolveCreate("appr-r7-late-after-close");

    const [r1, r2] = await Promise.all([originalReq, reattachedReq]);
    expect(r1.status).toBe("cancelled");
    expect(r2.status).toBe("cancelled");
    expect(retiredCalls).toEqual([
      { approvalId: "appr-r7-late-after-close", reason: "handoff_already_resolved" },
    ]);
    expect(resolvedCalls).toEqual([]);
  });

  it("M4-R7: onLinkedApprovalRetired is separate from ordinary user Reject notes (including literal 'handoff_already_resolved')", async () => {
    const storage = createMemoryStorage();
    const retiredCalls: Array<{ approvalId: string; reason: string }> = [];
    const resolvedCalls: Array<{ approvalId: string; status: string; note?: string }> = [];

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r7-note-sep",
      createLinkedApproval: async () => "appr-r7-note-sep",
      onLinkedApprovalRetired: async (approvalId, reason) => {
        retiredCalls.push({ approvalId, reason });
        return true;
      },
      onLinkedApprovalResolved: async (approvalId, status, note) => {
        resolvedCalls.push({ approvalId, status, note });
        return true;
      },
    });
    await manager.ensureInit();

    const req = manager.requestHuman({
      env: makeEnv("client-a", 93),
      params: { tabId: 93, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(93, "client-a"),
      deadlineAtMs: Date.now() + 30_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(93)?.approvalId).toBe("appr-r7-note-sep"));

    expect(
      await manager.resolveFromUi({
        tabId: 93,
        handoffId: "hf-r7-note-sep",
        status: "rejected",
        note: "handoff_already_resolved",
      }),
    ).toBe(true);
    const out = await req;
    expect(out.status).toBe("rejected");
    expect(out.note).toBe("handoff_already_resolved");
    expect(retiredCalls).toEqual([]);
    expect(resolvedCalls).toEqual([
      {
        approvalId: "appr-r7-note-sep",
        status: "rejected",
        note: "handoff_already_resolved",
      },
    ]);
  });

  it("M4-R8: onLinkedApprovalPublished returning 'expired' preserves entry.open, lets waiter time out, and allows UI Reject recovery", async () => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const retiredCalls: Array<{ approvalId: string; reason: string }> = [];
    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r8-pub-expired",
      createLinkedApproval: async () => "appr-r8-pub-expired",
      onLinkedApprovalPublished: async () => "expired" as const,
      onLinkedApprovalRetired: async (approvalId, reason) => {
        retiredCalls.push({ approvalId, reason });
        return true;
      },
      onLinkedApprovalResolved: async () => true,
    });
    await manager.ensureInit();

    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 94),
      params: {
        tabId: 94,
        reason: "Confirm",
        prompt: "Approve?",
        requireApproval: true,
        timeoutMs: 250,
      },
      lease: makeLease(94, "client-a"),
      deadlineAtMs: Date.now() + 10_000,
      signal: new AbortController().signal,
    });

    await vi.waitFor(() => {
      expect(manager.getOpenHandoff(94)?.approvalId).toBe("appr-r8-pub-expired");
      expect(manager.getTabState(94)).toBe("waiting_for_human");
    });
    expect(retiredCalls).toEqual([]);

    await vi.advanceTimersByTimeAsync(250);
    const out = await reqPromise;
    expect(out.status).toBe("timed_out");
    expect(out.approvalId).toBe("appr-r8-pub-expired");
    expect(manager.getTabState(94)).toBe("waiting_for_human");
    expect(manager.isAdmissionBlocked(94)).toBe(true);

    expect(
      await manager.resolveFromUi({
        tabId: 94,
        handoffId: "hf-r8-pub-expired",
        status: "rejected",
        note: "Dismiss expired",
      }),
    ).toBe(true);
    expect(manager.getOpenHandoff(94)).toBeNull();
    expect(manager.isAdmissionBlocked(94)).toBe(false);
  });

  it("M4-R8: publishLinkedApprovalForOpenHandoff serializes with onTabClosed and returns 'not_open' with 0 publish calls when tab closes first", async () => {
    const backing: Record<string, unknown> = {};
    let holdCloseWrite = false;
    let closeWriteEnteredResolve!: () => void;
    const closeWriteEntered = new Promise<void>((resolve) => {
      closeWriteEnteredResolve = resolve;
    });
    let releaseCloseWrite!: () => void;
    const slowStorage: SessionStorageLike = {
      async get(keys) {
        const k = typeof keys === "string" ? keys : "";
        return k in backing ? { [k]: structuredClone(backing[k]) } : {};
      },
      async set(items) {
        if (holdCloseWrite && HANDOFF_STORAGE_KEY in items) {
          holdCloseWrite = false;
          closeWriteEnteredResolve();
          await new Promise<void>((resolve) => {
            releaseCloseWrite = resolve;
          });
        }
        for (const [k, v] of Object.entries(items)) {
          backing[k] = structuredClone(v);
        }
      },
    };

    backing[HANDOFF_STORAGE_KEY] = {
      byTab: {
        "95": {
          authorityRevision: 1,
          open: {
            handoffId: "hf-r8-close-race",
            tabId: 95,
            clientSessionId: "client-a",
            reason: "Confirm",
            prompt: "Approve?",
            state: "waiting_for_human",
            authorityRevision: 1,
            createdAtMs: Date.now() - 1_000,
            expiresAtMs: Date.now() + 60_000,
            requireApproval: true,
            approvalId: "appr-r8-close-race",
            drainUnresolved: false,
          },
        },
      },
    };

    const publishSpy = vi.fn<() => Promise<"published">>(async () => "published");
    const manager = createHumanHandoffManager({
      storage: slowStorage,
      onLinkedApprovalPublished: publishSpy,
    });
    await manager.ensureInit();

    holdCloseWrite = true;
    const closePromise = manager.onTabClosed(95);
    await closeWriteEntered;

    // Concurrent publishLinkedApprovalForOpenHandoff must queue behind onTabClosed's tab lock.
    const publishPromise = manager.publishLinkedApprovalForOpenHandoff(
      95,
      "hf-r8-close-race",
      "appr-r8-close-race",
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(publishSpy).not.toHaveBeenCalled();

    releaseCloseWrite();
    await closePromise;
    expect(await publishPromise).toBe("not_open");
    expect(publishSpy).not.toHaveBeenCalled();
  });

  it("M4-R9: onLinkedApprovalPublished returning 'unavailable' preserves waiting_for_human and propagates through publishLinkedApprovalForOpenHandoff", async () => {
    const storage = createMemoryStorage();
    const retiredCalls: Array<{ approvalId: string; reason: string }> = [];
    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r9-pub-unavail",
      createLinkedApproval: async () => "appr-r9-pub-unavail",
      onLinkedApprovalPublished: async () => "unavailable" as const,
      onLinkedApprovalRetired: async (approvalId, reason) => {
        retiredCalls.push({ approvalId, reason });
        return true;
      },
      onLinkedApprovalResolved: async () => true,
    });
    await manager.ensureInit();

    const reqPromise = manager.requestHuman({
      env: makeEnv("client-a", 96),
      params: {
        tabId: 96,
        reason: "Confirm",
        prompt: "Approve?",
        requireApproval: true,
        timeoutMs: 5_000,
      },
      lease: makeLease(96, "client-a"),
      deadlineAtMs: Date.now() + 10_000,
      signal: new AbortController().signal,
    });

    await vi.waitFor(() => {
      expect(manager.getOpenHandoff(96)?.approvalId).toBe("appr-r9-pub-unavail");
      expect(manager.getTabState(96)).toBe("waiting_for_human");
    });
    expect(retiredCalls).toEqual([]);
    expect(manager.isAdmissionBlocked(96)).toBe(true);

    // publishLinkedApprovalForOpenHandoff returns "unavailable" verbatim.
    expect(
      await manager.publishLinkedApprovalForOpenHandoff(
        96,
        "hf-r9-pub-unavail",
        "appr-r9-pub-unavail",
      ),
    ).toBe("unavailable");

    // Reject recovery still succeeds.
    expect(
      await manager.resolveFromUi({
        tabId: 96,
        handoffId: "hf-r9-pub-unavail",
        status: "rejected",
        note: "Dismiss unavailable",
      }),
    ).toBe(true);
    const out = await reqPromise;
    expect(out.status).toBe("rejected");
    expect(manager.getOpenHandoff(96)).toBeNull();
  });

  it("M4-R9: notifyPendingApproval rechecks expiry, isStillPending, and linked handoff identity after delayed badge refresh; clearApprovalNotification clears by id", async () => {
    let nowMs = 1_000;
    let holdBadge = false;
    const badgeReleases: Array<() => void> = [];
    let badgeEnteredResolve: (() => void) | null = null;
    const releaseAllBadges = () => {
      holdBadge = false;
      while (badgeReleases.length > 0) {
        badgeReleases.shift()!();
      }
    };
    const armBadgeGate = () => {
      holdBadge = true;
      return new Promise<void>((resolve) => {
        badgeEnteredResolve = resolve;
      });
    };
    const notifications = {
      create: vi.fn(async (_id: string, _options?: unknown) => "ok"),
      clear: vi.fn(async () => true),
    };
    const actionBadge = {
      setBadgeText: vi.fn(async () => {
        if (!holdBadge) return;
        const notifyEntered = badgeEnteredResolve;
        badgeEnteredResolve = null;
        notifyEntered?.();
        await new Promise<void>((resolve) => {
          badgeReleases.push(resolve);
        });
      }),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
    };
    const storage = createMemoryStorage();
    const manager = createHumanHandoffManager({
      storage,
      now: () => nowMs,
      actionBadge,
      notifications,
      createId: () => "hf-r9-notif",
      createLinkedApproval: async () => "appr-r9-linked",
      onLinkedApprovalPublished: async () => "published" as const,
      onLinkedApprovalResolved: async () => true,
    });
    await manager.ensureInit();

    // 1. Expires while badge refresh is pending -> suppressed.
    let entered = armBadgeGate();
    const expiredNotify = manager.notifyPendingApproval(
      {
        approvalId: "appr-r9-exp",
        operationId: "op-r9-exp",
        commandName: "browser_click",
        context: "normal_lane",
        tabId: 97,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Click button",
        actionDescription: "Click button",
        expiresAtMs: 2_000,
      },
      () => true,
    );
    await entered;
    nowMs = 2_000;
    releaseAllBadges();
    await expiredNotify;
    expect(notifications.create).not.toHaveBeenCalled();

    // 2. Becomes non-pending while badge refresh is pending -> suppressed.
    let stillPending = true;
    entered = armBadgeGate();
    const invalidatedNotify = manager.notifyPendingApproval(
      {
        approvalId: "appr-r9-inv",
        operationId: "op-r9-inv",
        commandName: "browser_click",
        context: "normal_lane",
        tabId: 97,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Click button",
        actionDescription: "Click button",
        expiresAtMs: 10_000,
      },
      () => stillPending,
    );
    await entered;
    stillPending = false;
    releaseAllBadges();
    await invalidatedNotify;
    expect(notifications.create).not.toHaveBeenCalled();

    // 3. browser_request_human whose linked handoff closes during badge refresh -> suppressed.
    const req = manager.requestHuman({
      env: makeEnv("client-a", 97),
      params: { tabId: 97, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(97, "client-a"),
      deadlineAtMs: nowMs + 10_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(97)?.approvalId).toBe("appr-r9-linked"));

    entered = armBadgeGate();
    const linkedNotify = manager.notifyPendingApproval(
      {
        approvalId: "appr-r9-linked",
        operationId: "op-r9-linked",
        commandName: "browser_request_human",
        context: "normal_lane",
        tabId: 97,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Confirm",
        actionDescription: "Approve?",
        expiresAtMs: 20_000,
      },
      () => true,
    );
    await entered;
    // Close handoff while badge refresh is still awaiting.
    await manager.resolveFromUi({
      tabId: 97,
      handoffId: "hf-r9-notif",
      status: "rejected",
      note: "Closed",
    });
    await req;
    releaseAllBadges();
    await linkedNotify;
    expect(
      notifications.create.mock.calls.filter((call) =>
        String(call[0]).startsWith("agy_approval_"),
      ),
    ).toEqual([]);

    // 4. clearApprovalNotification clears the exact notification id.
    await manager.clearApprovalNotification("appr-r9-inv");
    expect(notifications.clear).toHaveBeenCalledWith("agy_approval_appr-r9-inv");
  });

  it("M4-R10: notifyPendingApproval clears notification if approval becomes non-pending or handoff resolves while notifications.create is in flight", async () => {
    const nowMs = 1_000;
    const visible = new Set<string>();
    const deferredCreates: Array<{ id: string; resolve: () => void }> = [];
    let nextCreateEntered: (() => void) | null = null;
    const waitForCreateStart = () =>
      new Promise<void>((resolve) => {
        nextCreateEntered = resolve;
      });

    const notifications = {
      create: vi.fn(async (id: string) => {
        if (id.startsWith("agy_approval_")) {
          const onEntered = nextCreateEntered;
          nextCreateEntered = null;
          onEntered?.();
          await new Promise<void>((resolve) => {
            deferredCreates.push({ id, resolve });
          });
        }
        visible.add(id);
        return id;
      }),
      clear: vi.fn(async (id: string) => {
        return visible.delete(id);
      }),
    };

    const storage = createMemoryStorage();
    const manager = createHumanHandoffManager({
      storage,
      now: () => nowMs,
      notifications,
      createId: () => "hf-r10-notif",
      createLinkedApproval: async () => "appr-r10-linked",
      onLinkedApprovalPublished: async () => "published" as const,
      onLinkedApprovalResolved: async () => true,
    });
    await manager.ensureInit();

    // Case 1: non-pending flip while notifications.create is in flight.
    let stillPending = true;
    let entered = waitForCreateStart();
    const notifyPromise = manager.notifyPendingApproval(
      {
        approvalId: "appr-r10-nonpending",
        operationId: "op-r10-nonpending",
        commandName: "browser_click",
        context: "normal_lane",
        tabId: 98,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Click",
        actionDescription: "Click button",
        expiresAtMs: nowMs + 10_000,
      },
      () => stillPending,
    );
    await entered;
    stillPending = false;
    await manager.clearApprovalNotification("appr-r10-nonpending");
    expect(notifications.clear).toHaveBeenCalledTimes(1);
    deferredCreates.shift()!.resolve();
    await notifyPromise;
    expect(notifications.clear).toHaveBeenCalledTimes(2);
    expect(notifications.clear).toHaveBeenLastCalledWith("agy_approval_appr-r10-nonpending");
    expect(visible.size).toBe(0);

    // Case 2: browser_request_human handoff resolves while notifications.create is in flight.
    const req = manager.requestHuman({
      env: makeEnv("client-a", 98),
      params: { tabId: 98, reason: "Confirm", prompt: "Approve?", requireApproval: true },
      lease: makeLease(98, "client-a"),
      deadlineAtMs: nowMs + 10_000,
      signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(manager.getOpenHandoff(98)?.approvalId).toBe("appr-r10-linked"));

    entered = waitForCreateStart();
    const linkedNotifyPromise = manager.notifyPendingApproval(
      {
        approvalId: "appr-r10-linked",
        operationId: "op-r10-linked",
        commandName: "browser_request_human",
        context: "normal_lane",
        tabId: 98,
        origin: "https://example.com",
        targetOrigins: ["https://example.com"],
        summary: "Confirm",
        actionDescription: "Approve?",
        expiresAtMs: nowMs + 20_000,
      },
      () => true,
    );
    await entered;

    const approvalClears = () =>
      notifications.clear.mock.calls.filter(
        (call) => call[0] === "agy_approval_appr-r10-linked",
      ).length;
    const clearsBeforeResolve = approvalClears();
    await manager.resolveFromUi({
      tabId: 98,
      handoffId: "hf-r10-notif",
      status: "rejected",
      note: "Closed while creating notification",
    });
    await req;
    await manager.clearApprovalNotification("appr-r10-linked");
    expect(approvalClears()).toBe(clearsBeforeResolve + 1);

    deferredCreates.shift()!.resolve();
    await linkedNotifyPromise;
    expect(approvalClears()).toBe(clearsBeforeResolve + 2);
    expect(notifications.clear).toHaveBeenLastCalledWith("agy_approval_appr-r10-linked");
    expect(visible.size).toBe(0);
  });

  it("M4-R11: deferred notifyHandoff notifications.create racing resolveFromUi clears agy_handoff_<id> and leaves zero visible notifications", async () => {
    const storage = createMemoryStorage();
    const visible = new Set<string>();
    let releaseCreate!: () => void;
    let markCreateEntered!: () => void;
    const createEntered = new Promise<void>((resolve) => {
      markCreateEntered = resolve;
    });
    const notifications = {
      create: vi.fn(async (id: string) => {
        if (id === "agy_handoff_hf-r11-notif") {
          markCreateEntered();
          await new Promise<void>((resolve) => {
            releaseCreate = resolve;
          });
        }
        visible.add(id);
        return id;
      }),
      clear: vi.fn(async (id: string) => visible.delete(id)),
    };

    const manager = createHumanHandoffManager({
      storage,
      createId: () => "hf-r11-notif",
      notifications,
    });
    await manager.ensureInit();

    const req = manager.requestHuman({
      env: makeEnv("client-a", 99),
      params: { tabId: 99, reason: "Confirm", prompt: "Take over" },
      lease: makeLease(99, "client-a"),
      deadlineAtMs: Date.now() + 10_000,
      signal: new AbortController().signal,
    });

    await createEntered;
    await vi.waitFor(() => expect(manager.getTabState(99)).toBe("waiting_for_human"));

    expect(
      await manager.resolveFromUi({
        tabId: 99,
        handoffId: "hf-r11-notif",
        status: "completed",
      }),
    ).toBe(true);
    await req;
    expect(notifications.clear).toHaveBeenCalledWith("agy_handoff_hf-r11-notif");

    const clearsBeforeRelease = notifications.clear.mock.calls.filter(
      (call) => call[0] === "agy_handoff_hf-r11-notif",
    ).length;

    releaseCreate();
    await vi.waitFor(() => {
      expect(
        notifications.clear.mock.calls.filter(
          (call) => call[0] === "agy_handoff_hf-r11-notif",
        ).length,
      ).toBe(clearsBeforeRelease + 1);
    });
    expect(visible.size).toBe(0);
    expect(manager.getOpenHandoff(99)).toBeNull();
  });
});

describe("overlay sync controller and closed Shadow-DOM pill", () => {
  it("skips protected/uninjectable origins and dynamically injects when missing", async () => {
    expect(isInjectableTabUrl("https://example.com/page")).toBe(true);
    expect(isInjectableTabUrl("http://localhost:3000")).toBe(true);
    expect(isInjectableTabUrl("chrome://extensions")).toBe(false);
    expect(isInjectableTabUrl("chrome-extension://abc/popup.html")).toBe(false);
    expect(isInjectableTabUrl("file:///tmp/test.html")).toBe(false);
    expect(isInjectableTabUrl("about:blank")).toBe(false);
    expect(isInjectableTabUrl("https://chromewebstore.google.com/detail/foo")).toBe(false);

    const executeScript = vi.fn(async () => undefined);
    const sendMessage = vi
      .fn()
      .mockRejectedValueOnce(new Error("no receiver"))
      .mockResolvedValueOnce(undefined);

    const sync = createOverlaySyncController({
      scripting: { executeScript },
      tabs: {
        get: vi.fn(async () => ({ id: 1, url: "https://example.com" })),
        sendMessage,
      },
    });

    expect(
      await sync.syncTab(1, { paused: false, handoffState: "active" }, "chrome://settings"),
    ).toBe(false);
    expect(executeScript).not.toHaveBeenCalled();

    expect(await sync.syncTab(1, { paused: false, handoffState: "active" })).toBe(true);
    expect(executeScript).toHaveBeenCalledWith({
      target: { tabId: 1 },
      files: ["content/overlay.js"],
    });
    expect(sendMessage).toHaveBeenCalledTimes(2);

    // Dynamic isUrlAllowed skips reinjection on newly blocked domains.
    const executeScriptBlocked = vi.fn(async () => undefined);
    const sendMessageBlocked = vi.fn(async () => undefined);
    const gatedSync = createOverlaySyncController({
      scripting: { executeScript: executeScriptBlocked },
      tabs: {
        get: vi.fn(async () => ({ id: 2, url: "https://blocked.example/page" })),
        sendMessage: sendMessageBlocked,
      },
      isUrlAllowed: (url) => !url.includes("blocked.example"),
    });
    expect(await gatedSync.syncTab(2, { paused: false, handoffState: "active" })).toBe(false);
    expect(executeScriptBlocked).not.toHaveBeenCalled();
    expect(sendMessageBlocked).not.toHaveBeenCalled();
  });

  it("removes spoofed or stale overlay hosts when isolated-world guard is absent", () => {
    const removed: string[] = [];
    const appended: unknown[] = [];
    const spoofedNode = {
      remove: () => removed.push("spoofed"),
    };
    const fakeDoc = {
      documentElement: {
        appendChild: (el: unknown) => {
          appended.push(el);
          return el;
        },
      },
      querySelectorAll: (selector: string) =>
        selector === OVERLAY_HOST_TAG ? [spoofedNode] : [],
      createElement: (tag: string) => {
        const el: Record<string, unknown> = {
          tagName: tag,
          style: {},
          className: "",
          textContent: "",
          title: "",
          type: "",
          children: [] as unknown[],
          setAttribute: () => undefined,
          removeAttribute: () => undefined,
          appendChild: (child: unknown) => {
            (el.children as unknown[]).push(child);
            return child;
          },
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          attachShadow: () => ({
            mode: "closed",
            children: [] as unknown[],
            appendChild: (child: unknown) => child,
          }),
          remove: () => undefined,
        };
        return el;
      },
    };

    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        sendMessage: () => undefined,
        onMessage: { addListener: () => undefined, removeListener: () => undefined },
      },
    };

    try {
      const ctrl = mountOverlay();
      expect(ctrl).not.toBeNull();
      expect(removed).toEqual(["spoofed"]);
      expect(appended).toHaveLength(1);
      ctrl?.unmount();
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
      delete (globalThis as { __agyChromeOverlayMountedV1?: unknown }).__agyChromeOverlayMountedV1;
    }
  });

  it("mounts closed Shadow DOM with strictly Pause/Stop buttons and auto-expires suppression", () => {
    vi.useFakeTimers();

    const messageListeners: Array<(msg: unknown) => void> = [];
    const sentMessages: unknown[] = [];

    class FakeElement {
      tagName: string;
      attrs = new Map<string, string>();
      style: Record<string, string> = {};
      className = "";
      textContent = "";
      title = "";
      type = "";
      children: FakeElement[] = [];
      listeners = new Map<string, Array<(ev: unknown) => void>>();
      shadowRootCreated?: { mode: string; children: FakeElement[]; appendChild: (el: FakeElement) => FakeElement };

      constructor(tagName: string) {
        this.tagName = tagName;
      }
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      }
      removeAttribute(k: string) {
        this.attrs.delete(k);
      }
      appendChild(el: FakeElement) {
        this.children.push(el);
        return el;
      }
      addEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener(type: string, fn: (ev: unknown) => void) {
        const list = this.listeners.get(type) ?? [];
        this.listeners.set(
          type,
          list.filter((item) => item !== fn),
        );
      }
      attachShadow(opts: { mode: string }) {
        const root = {
          mode: opts.mode,
          children: [] as FakeElement[],
          appendChild(el: FakeElement) {
            this.children.push(el);
            return el;
          },
        };
        this.shadowRootCreated = root;
        return root;
      }
      remove() {
        this.children = [];
      }
    }

    const hosts: FakeElement[] = [];
    const fakeDoc = {
      documentElement: {
        appendChild: (el: FakeElement) => {
          hosts.push(el);
          return el;
        },
      },
      querySelector: (selector: string) =>
        selector.includes(OVERLAY_HOST_TAG) && hosts.length > 0 ? hosts[0] : null,
      createElement: (tag: string) => new FakeElement(tag),
    };

    const prevDoc = (globalThis as { document?: unknown }).document;
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { document?: unknown }).document = fakeDoc;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        sendMessage: (msg: unknown) => {
          sentMessages.push(msg);
        },
        onMessage: {
          addListener: (fn: (msg: unknown) => void) => messageListeners.push(fn),
          removeListener: (fn: (msg: unknown) => void) => {
            const idx = messageListeners.indexOf(fn);
            if (idx >= 0) messageListeners.splice(idx, 1);
          },
        },
      },
    };

    try {
      const ctrl1 = mountOverlay();
      const ctrl2 = mountOverlay(); // Idempotent mount guard
      expect(ctrl1).not.toBeNull();
      expect(ctrl2).toBe(ctrl1);
      expect(hosts.length).toBe(1);

      const host = hosts[0]!;
      expect(host.shadowRootCreated?.mode).toBe("closed");

      const pill = host.shadowRootCreated!.children[1]!;
      const label = pill.children[1]!;
      const actions = pill.children[2]!;
      expect(actions.children.map((b) => b.textContent)).toEqual(["Pause", "Stop"]);

      // Clicking Pause & Stop sends downgrade-only messages.
      actions.children[0]!.listeners.get("click")?.[0]?.({ stopPropagation: () => undefined });
      actions.children[1]!.listeners.get("click")?.[0]?.({ stopPropagation: () => undefined });
      expect(sentMessages).toEqual([{ type: "overlay.pause" }, { type: "overlay.stop" }]);

      // State updates switch label properly.
      messageListeners[0]!({ type: "overlay.state_update", paused: true });
      expect(label.textContent).toBe("AGY Paused");
      messageListeners[0]!({
        type: "overlay.state",
        paused: false,
        handoffState: "waiting_for_human",
      });
      expect(label.textContent).toBe("Action Needed");

      // Ref-counted suppression hides pixels + disables pointer-events, then auto-expires.
      messageListeners[0]!({ type: "overlay.suppress", token: "shot-1", maxMs: 500 });
      expect(host.style.pointerEvents).toBe("none");
      expect(host.style.visibility).toBe("hidden");

      messageListeners[0]!({
        type: "overlay.suppress",
        token: "click-1",
        maxMs: 1000,
        hidePixels: false,
      });
      messageListeners[0]!({ type: "overlay.restore", token: "shot-1" });
      expect(host.style.pointerEvents).toBe("none");
      expect(host.style.visibility).toBe("visible");

      vi.advanceTimersByTime(1000);
      expect(host.style.pointerEvents).toBe("auto");
      expect(host.style.visibility).toBe("visible");

      ctrl1?.unmount();
      expect(messageListeners.length).toBe(0);
    } finally {
      (globalThis as { document?: unknown }).document = prevDoc;
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
      delete (globalThis as { __agyChromeOverlayMountedV1?: unknown }).__agyChromeOverlayMountedV1;
    }
  });
});
