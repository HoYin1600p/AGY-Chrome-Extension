import { describe, expect, it, vi } from "vitest";
import type { BridgeEvent } from "../../shared/generated/protocol.js";
import type { CdpEventListener, StorageSessionLike } from "../debugger-transport.js";
import {
  ACTIVE_DIALOGS_STORAGE_KEY,
  DIALOG_GEN_STORAGE_KEY,
  MAX_DIALOG_TEXT_BYTES,
  MAX_DIALOG_URL_CHARS,
  createDialogCoordinator,
} from "../dialog-coordinator.js";
import { MinPolicy } from "../min-policy.js";

function createMemoryStorage(): StorageSessionLike & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async get(keys) {
      const out: Record<string, unknown> = {};
      if (typeof keys === "string") {
        if (data.has(keys)) out[keys] = structuredClone(data.get(keys));
      } else if (Array.isArray(keys)) {
        for (const k of keys) {
          if (data.has(k)) out[k] = structuredClone(data.get(k));
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data.set(k, structuredClone(v));
      }
    },
  };
}

function createDialogHarness(opts?: {
  storage?: StorageSessionLike & { data: Map<string, unknown> };
  ownExtensionId?: string;
}) {
  const storage = opts?.storage ?? createMemoryStorage();
  const eventListeners = new Set<CdpEventListener>();
  const emittedEvents: BridgeEvent[] = [];
  const staleCleared: Array<{ tabId: number; gen: string }> = [];
  const sendCommand = vi.fn(async () => ({}));
  const policy = new MinPolicy({
    storage,
    ownExtensionId: opts?.ownExtensionId ?? "ownext00000000000000000000000000",
    now: () => 1000,
  });

  const coordinator = createDialogCoordinator({
    cdp: {
      onEvent: (cb) => {
        eventListeners.add(cb);
        return () => eventListeners.delete(cb);
      },
      sendCommand: sendCommand as unknown as <T = unknown>(
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>,
        expectedAttachmentGeneration?: string,
        signal?: AbortSignal,
      ) => Promise<T>,
      getAttachmentGeneration: () => "10",
      getPhysicalAttachId: (tabId) => `phys-${tabId}`,
    },
    policy,
    storage,
    emitEvent: (ev) => emittedEvents.push(ev),
    onStaleDialogCleared: (tabId, gen) => staleCleared.push({ tabId, gen }),
    now: () => 1000,
  });

  return {
    storage,
    policy,
    coordinator,
    sendCommand,
    emittedEvents,
    staleCleared,
    emitOpening(tabId: number, params: Record<string, unknown>) {
      for (const cb of eventListeners) {
        cb({
          source: { tabId },
          method: "Page.javascriptDialogOpening",
          params,
        });
      }
    },
    emitClosed(tabId: number, params: Record<string, unknown>) {
      for (const cb of eventListeners) {
        cb({
          source: { tabId },
          method: "Page.javascriptDialogClosed",
          params,
        });
      }
    },
  };
}

describe("dialog-coordinator", () => {
  it("block-allocates monotonic u64 dialogGeneration synchronously and rejects u64::MAX exhaustion", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    h.coordinator.onPhysicalAttach(1, "phys-1");

    // Block [1, 1025) reserved; nextBlockStart persisted as "1025".
    expect(h.storage.data.get(DIALOG_GEN_STORAGE_KEY)).toEqual({ nextBlockStart: "1025" });

    const seenGens: string[] = [];
    h.coordinator.subscribeDialogOpening(1, (ev) => seenGens.push(ev.dialogGeneration));
    h.emitOpening(1, { type: "alert", message: "first", url: "https://example.com/a" });
    h.emitOpening(1, { type: "alert", message: "second", url: "https://example.com/b" });

    // Synchronous allocation immediately notifies lane listeners without awaiting storage.
    expect(seenGens).toEqual(["1", "2"]);
    h.coordinator.dispose();

    // Exhausted u64::MAX explicitly rejects on load().
    const exhaustedStorage = createMemoryStorage();
    exhaustedStorage.data.set(DIALOG_GEN_STORAGE_KEY, {
      nextBlockStart: "18446744073709551616",
    });
    const h2 = createDialogHarness({ storage: exhaustedStorage });
    await expect(h2.coordinator.load()).rejects.toThrow(/exhausted/i);
    h2.coordinator.dispose();
  });

  it("emits universally redacted dialog.opened events and discloses full payload only to active lease owner", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-owner",
      ownerConnectionId: "conn-owner",
      clientSessionId: "cs-owner",
      tabId: 5,
    });

    const hugeMessage = "é".repeat(MAX_DIALOG_TEXT_BYTES); // > 8 KiB UTF-8
    const hugeUrl = `https://example.com/secret?token=abc&pad=${"x".repeat(MAX_DIALOG_URL_CHARS + 100)}`;
    h.coordinator.onPhysicalAttach(5, "phys-5");
    h.emitOpening(5, {
      type: "prompt",
      message: hugeMessage,
      defaultPrompt: "super-secret-default",
      url: hugeUrl,
      hasBrowserHandler: false,
    });

    // Broker event MUST be universally redacted!
    const openedEvent = h.emittedEvents.find((e) => e.type === "dialog.opened");
    expect(openedEvent).toBeDefined();
    if (openedEvent?.type === "dialog.opened") {
      expect(openedEvent.dialog.message.content).toBe("[redacted]");
      expect(openedEvent.dialog.defaultPrompt?.content).toBe("[redacted]");
      expect(openedEvent.dialog.url).toBe("https://example.com");
      expect(Object.keys(openedEvent.dialog.message).sort()).toEqual([
        "boundary",
        "content",
        "origin",
      ]);
    }

    // Owner gets capped full payload with strict 3-field UntrustedPageContent.
    const ownerInfo = h.coordinator.getDialogInfoForRequester(5, {
      clientSessionId: "cs-owner",
      connectionId: "conn-owner",
      session: lease.session,
    });
    expect(ownerInfo).not.toBeNull();
    expect(Buffer.byteLength(ownerInfo!.message.content, "utf8")).toBeLessThanOrEqual(
      MAX_DIALOG_TEXT_BYTES,
    );
    expect(ownerInfo!.defaultPrompt?.content).toBe("super-secret-default");
    expect([...ownerInfo!.url].length).toBeLessThanOrEqual(MAX_DIALOG_URL_CHARS);
    expect(Object.keys(ownerInfo!.message).sort()).toEqual(["boundary", "content", "origin"]);

    // Foreign requester gets redacted payload.
    const foreignList = h.coordinator.listActiveDialogsForRequester({
      clientSessionId: "cs-other",
      connectionId: "conn-other",
    });
    expect(foreignList).toHaveLength(1);
    expect(foreignList[0]!.message.content).toBe("[redacted]");
    expect(foreignList[0]!.defaultPrompt?.content).toBe("[redacted]");
    expect(foreignList[0]!.url).toBe("https://example.com");

    // Frozen lease requester also gets redacted payload.
    await h.policy.freezeForDisconnect("cs-owner", "conn-owner", "disconnect");
    const frozenInfo = h.coordinator.getDialogInfoForRequester(5, {
      clientSessionId: "cs-owner",
      connectionId: "conn-owner",
    });
    expect(frozenInfo!.message.content).toBe("[redacted]");

    h.coordinator.dispose();
  });

  it("enforces PAUSED_BY_USER, originating-frame origin policy, and never copies CDP userInput", async () => {
    const h = createDialogHarness({ ownExtensionId: "ownext00000000000000000000000000" });
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-1",
      ownerConnectionId: "conn-1",
      clientSessionId: "cs-1",
      tabId: 8,
    });
    const req = {
      clientSessionId: "cs-1",
      connectionId: "conn-1",
      session: lease.session,
    };

    // PAUSED_BY_USER enforced before handling.
    h.coordinator.onPhysicalAttach(8, "phys-8");
    h.emitOpening(8, { type: "confirm", message: "ok?", url: "https://example.com" });
    const gen1 = h.coordinator.getActiveDialog(8)!.dialogGeneration;
    await h.policy.setPaused(true, "manual");
    await expect(
      h.coordinator.handleDialog(
        8,
        { tabId: 8, action: "accept", dialogGeneration: gen1 },
        lease,
        req,
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string; outcome: string; retryable: boolean } })
          .protocolError?.code === "PAUSED_BY_USER" &&
        (err as { protocolError?: { outcome: string } }).protocolError?.outcome === "not_started" &&
        (err as { protocolError?: { retryable: boolean } }).protocolError?.retryable === false,
    );
    await h.policy.setPaused(false);

    // Originating-frame own origin blocked with OWN_ORIGIN_BLOCKED.
    h.emitOpening(8, {
      type: "alert",
      message: "ext",
      url: "chrome-extension://ownext00000000000000000000000000/popup.html",
    });
    const genOwn = h.coordinator.getActiveDialog(8)!.dialogGeneration;
    await expect(
      h.coordinator.handleDialog(
        8,
        { tabId: 8, action: "dismiss", dialogGeneration: genOwn },
        lease,
        req,
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string } }).protocolError?.code === "OWN_ORIGIN_BLOCKED",
    );

    // CDP closed event maps `result` -> `accepted` and NEVER copies `userInput`.
    h.emitOpening(8, { type: "prompt", message: "pw", url: "https://example.com" });
    const genPrompt = h.coordinator.getActiveDialog(8)!.dialogGeneration;
    h.emitClosed(8, { result: true, userInput: "TOP_SECRET_PASSWORD" });
    const closedEvent = h.emittedEvents.find(
      (e) => e.type === "dialog.closed" && e.dialogGeneration === genPrompt,
    );
    expect(closedEvent).toEqual({
      type: "dialog.closed",
      tabId: 8,
      dialogGeneration: genPrompt,
      accepted: true,
    });
    expect(JSON.stringify(closedEvent)).not.toContain("TOP_SECRET_PASSWORD");

    h.coordinator.dispose();
  });

  it("clears stale dialog on 'No dialog is showing' without synthesizing dialog.closed and adopts handling as uncertain", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-s",
      ownerConnectionId: "conn-s",
      clientSessionId: "cs-s",
      tabId: 12,
    });
    const req = {
      clientSessionId: "cs-s",
      connectionId: "conn-s",
      session: lease.session,
    };

    h.coordinator.onPhysicalAttach(12, "phys-12");
    h.emitOpening(12, { type: "alert", message: "stale", url: "https://example.com" });
    const gen = h.coordinator.getActiveDialog(12)!.dialogGeneration;

    h.sendCommand.mockRejectedValueOnce(new Error("No dialog is showing"));
    await expect(
      h.coordinator.handleDialog(
        12,
        { tabId: 12, action: "accept", dialogGeneration: gen },
        lease,
        req,
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string } }).protocolError?.code === "DIALOG_NOT_ACTIVE",
    );

    expect(h.coordinator.hasActiveDialog(12)).toBe(false);
    expect(h.emittedEvents.filter((e) => e.type === "dialog.closed")).toHaveLength(0);
    expect(h.staleCleared).toEqual([{ tabId: 12, gen }]);
    h.coordinator.dispose();

    // Cold-start recovery: persisted "handling" record MUST adopt as "uncertain".
    const coldStorage = createMemoryStorage();
    coldStorage.data.set(DIALOG_GEN_STORAGE_KEY, { nextBlockStart: "50" });
    coldStorage.data.set(ACTIVE_DIALOGS_STORAGE_KEY, [
      {
        tabId: 15,
        physicalAttachId: "phys-old",
        logicalGeneration: "7",
        dialogGeneration: "42",
        state: "handling",
        info: {
          dialogGeneration: "42",
          dialogType: "confirm",
          hasBrowserHandler: false,
          message: { origin: "https://example.com", boundary: "agy-untrusted-0123456789abcdef", content: "confirm?" },
          url: "https://example.com",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 3,
      },
    ]);
    const hCold = createDialogHarness({ storage: coldStorage });
    await hCold.coordinator.load();
    const adopted = await hCold.coordinator.adoptPersistedDialog(15, "phys-15", "7");
    expect(adopted).toBeDefined();
    expect(adopted!.state).toBe("uncertain");
    expect(adopted!.physicalAttachId).toBe("phys-15");
    expect(adopted!.dialogGeneration).toBe("42");
    hCold.coordinator.dispose();
  });

  it("surfaces chained follow-up dialog opened during Page.handleJavaScriptDialog", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-chain",
      ownerConnectionId: "conn-chain",
      clientSessionId: "cs-chain",
      tabId: 18,
    });
    const req = {
      clientSessionId: "cs-chain",
      connectionId: "conn-chain",
      session: lease.session,
    };

    h.coordinator.onPhysicalAttach(18, "phys-18");
    h.emitOpening(18, { type: "confirm", message: "Step 1?", url: "https://example.com" });
    const gen1 = h.coordinator.getActiveDialog(18)!.dialogGeneration;

    h.sendCommand.mockImplementationOnce(async () => {
      h.emitClosed(18, { result: true });
      h.emitOpening(18, { type: "alert", message: "Step 2!", url: "https://example.com" });
      return {};
    });

    const result = await h.coordinator.handleDialog(
      18,
      { tabId: 18, action: "accept", dialogGeneration: gen1 },
      lease,
      req,
      new AbortController().signal,
    );
    expect(result.handled).toBe(true);
    expect(result.accepted).toBe(true);
    expect(result.followUpDialog).not.toBeNull();
    expect(result.followUpDialog!.dialogType).toBe("alert");
    expect(result.followUpDialog!.message.content).toBe("Step 2!");
    h.coordinator.dispose();
  });

  it("captures delayed chained follow-up dialog arriving shortly after Page.handleJavaScriptDialog resolves", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-chain-delayed",
      ownerConnectionId: "conn-chain-delayed",
      clientSessionId: "cs-chain-delayed",
      tabId: 19,
    });
    const req = {
      clientSessionId: "cs-chain-delayed",
      connectionId: "conn-chain-delayed",
      session: lease.session,
    };

    h.coordinator.onPhysicalAttach(19, "phys-19");
    h.emitOpening(19, { type: "confirm", message: "Step 1?", url: "https://example.com" });
    const gen1 = h.coordinator.getActiveDialog(19)!.dialogGeneration;

    h.sendCommand.mockImplementationOnce(async () => {
      h.emitClosed(19, { result: true });
      setTimeout(() => {
        h.emitOpening(19, { type: "alert", message: "Step 2 delayed!", url: "https://example.com" });
      }, 10);
      return {};
    });

    const result = await h.coordinator.handleDialog(
      19,
      { tabId: 19, action: "accept", dialogGeneration: gen1 },
      lease,
      req,
      new AbortController().signal,
    );
    expect(result.handled).toBe(true);
    expect(result.accepted).toBe(true);
    expect(result.followUpDialog).not.toBeNull();
    expect(result.followUpDialog!.dialogType).toBe("alert");
    expect(result.followUpDialog!.message.content).toBe("Step 2 delayed!");
    h.coordinator.dispose();
  });

  it("fails closed on empty/malformed URLs, honors isPaused latch, tracks rotated logicalGen, and avoids resurrecting closed persisted dialogs", async () => {
    let emergencyPaused = false;
    const storage = createMemoryStorage();
    const policy = new MinPolicy({ storage, ownExtensionId: "ownext00000000000000000000000000" });
    const eventListeners = new Set<CdpEventListener>();
    const sendCommand = vi.fn(async () => ({}));
    const coordinator = createDialogCoordinator({
      cdp: {
        onEvent: (cb) => {
          eventListeners.add(cb);
          return () => eventListeners.delete(cb);
        },
        sendCommand: sendCommand as unknown as <T = unknown>(
          target: chrome.debugger.DebuggerSession,
          method: string,
          params?: Record<string, unknown>,
          expectedAttachmentGeneration?: string,
          signal?: AbortSignal,
        ) => Promise<T>,
        getAttachmentGeneration: () => "10",
        getPhysicalAttachId: (tabId) => `phys-${tabId}`,
      },
      policy,
      storage,
      closedSettleMs: 10,
      followUpSettleMs: 10,
      isPaused: () => emergencyPaused,
    });
    await coordinator.load();
    const lease = await policy.createLease({
      session: "sess-r1",
      ownerConnectionId: "conn-r1",
      clientSessionId: "cs-r1",
      tabId: 25,
    });
    const req = { clientSessionId: "cs-r1", connectionId: "conn-r1", session: lease.session };

    // Empty/malformed dialog URL fails closed with PROTECTED_ORIGIN.
    coordinator.onPhysicalAttach(25, "phys-25");
    for (const cb of eventListeners) {
      cb({ source: { tabId: 25 }, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "opaque", url: "" } });
    }
    const emptyGen = coordinator.getActiveDialog(25)!.dialogGeneration;
    await expect(
      coordinator.handleDialog(25, { tabId: 25, action: "accept", dialogGeneration: emptyGen }, lease, req, new AbortController().signal),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string } }).protocolError?.code === "PROTECTED_ORIGIN",
    );

    // Synchronous isPaused latch blocks handleDialog even when policy.isPaused() is false.
    for (const cb of eventListeners) {
      cb({ source: { tabId: 25 }, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "ok", url: "https://example.com" } });
    }
    const genOk = coordinator.getActiveDialog(25)!.dialogGeneration;
    emergencyPaused = true;
    await expect(
      coordinator.handleDialog(25, { tabId: 25, action: "accept", dialogGeneration: genOk }, lease, req, new AbortController().signal),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string } }).protocolError?.code === "PAUSED_BY_USER",
    );
    emergencyPaused = false;

    // onLogicalGenerationRotated updates persisted logicalGeneration so adoptPersistedDialog succeeds.
    coordinator.onLogicalGenerationRotated!(25, "phys-25", "11");
    await new Promise<void>((r) => setTimeout(r, 0));
    const reloaded = createDialogHarness({ storage });
    await reloaded.coordinator.load();
    // Closed event arriving before adopt prevents resurrection.
    reloaded.emitClosed(25, { result: true });
    expect(await reloaded.coordinator.adoptPersistedDialog(25, "phys-25-new", "11")).toBeUndefined();

    // clearDialogForTab clears active dialog without knowing physicalAttachId.
    coordinator.clearDialogForTab!(25, "browser");
    expect(coordinator.hasActiveDialog(25)).toBe(false);

    reloaded.coordinator.dispose();
    coordinator.dispose();
  });

  it("returns not_started on concurrent handleDialog during handling and re-gates followUpDialog authorization", async () => {
    const h = createDialogHarness();
    await h.coordinator.load();
    const lease = await h.policy.createLease({
      session: "sess-conc",
      ownerConnectionId: "conn-conc",
      clientSessionId: "cs-conc",
      tabId: 26,
    });
    const req = { clientSessionId: "cs-conc", connectionId: "conn-conc", session: lease.session };

    h.coordinator.onPhysicalAttach(26, "phys-26");
    h.emitOpening(26, { type: "confirm", message: "race?", url: "https://example.com" });
    const gen = h.coordinator.getActiveDialog(26)!.dialogGeneration;

    let resolveHandle!: () => void;
    h.sendCommand.mockImplementationOnce(
      () => new Promise<Record<string, unknown>>((resolve) => { resolveHandle = () => resolve({}); }),
    );
    const first = h.coordinator.handleDialog(
      26,
      { tabId: 26, action: "accept", dialogGeneration: gen },
      lease,
      req,
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(resolveHandle).toBeDefined());

    // Competing call during `handling` returns not_started (not unknown).
    await expect(
      h.coordinator.handleDialog(
        26,
        { tabId: 26, action: "dismiss", dialogGeneration: gen },
        lease,
        req,
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string; outcome: string; retryable: boolean } })
          .protocolError?.code === "DIALOG_GENERATION_MISMATCH" &&
        (err as { protocolError?: { outcome: string } }).protocolError?.outcome === "not_started" &&
        (err as { protocolError?: { retryable: boolean } }).protocolError?.retryable === false,
    );

    // Chained follow-up dialog opens, then lease freezes before handleDialog returns -> redacted!
    h.emitClosed(26, { result: true });
    h.emitOpening(26, { type: "alert", message: "secret-followup", url: "https://example.com/private" });
    await h.policy.freezeForDisconnect("cs-conc", "conn-conc", "disconnect");
    resolveHandle();
    const res = await first;
    expect(res.followUpDialog?.message.content).toBe("[redacted]");
    expect(res.followUpDialog?.url).toBe("https://example.com");
    h.coordinator.dispose();
  });

  it("rebinds provisional placeholders (phys-provisional-31:10), preserves unadopted persisted records, rejects stale caller lease, and preserves open state on pre-dispatch cancel", async () => {
    const storage = createMemoryStorage();
    storage.data.set(DIALOG_GEN_STORAGE_KEY, { nextBlockStart: "100" });
    storage.data.set(ACTIVE_DIALOGS_STORAGE_KEY, [
      {
        tabId: 30,
        physicalAttachId: "phys-b",
        logicalGeneration: "3",
        dialogGeneration: "99",
        state: "open",
        info: {
          dialogGeneration: "99",
          dialogType: "alert",
          hasBrowserHandler: false,
          message: { origin: "https://example.com", boundary: "agy-untrusted-0123456789abcdef", content: "unadopted-B" },
          url: "https://example.com/b",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 1,
      },
    ]);

    const eventListeners = new Set<CdpEventListener>();
    const policy = new MinPolicy({ storage, ownExtensionId: "ownext00000000000000000000000000" });
    const coordinator = createDialogCoordinator({
      cdp: {
        onEvent: (cb) => {
          eventListeners.add(cb);
          return () => eventListeners.delete(cb);
        },
        sendCommand: vi.fn(async () => ({})) as unknown as <T = unknown>(
          target: chrome.debugger.DebuggerSession,
          method: string,
          params?: Record<string, unknown>,
          expectedAttachmentGeneration?: string,
          signal?: AbortSignal,
        ) => Promise<T>,
        getAttachmentGeneration: () => "10",
        getPhysicalAttachId: () => undefined,
      },
      policy,
      storage,
      closedSettleMs: 10,
      followUpSettleMs: 10,
    });
    await coordinator.load();

    // Open a dialog on tab 31 BEFORE onPhysicalAttach -> provisional placeholder phys-provisional-31:10.
    for (const cb of eventListeners) {
      cb({ source: { tabId: 31 }, method: "Page.javascriptDialogOpening", params: { type: "confirm", message: "before-attach", url: "https://example.com/a" } });
    }
    expect(coordinator.getActiveDialog(31)?.physicalAttachId).toBe("phys-provisional-31:10");

    // Rebind placeholder on onPhysicalAttach.
    coordinator.onPhysicalAttach(31, "phys-31-real");
    expect(coordinator.getActiveDialog(31)?.physicalAttachId).toBe("phys-31-real");
    await new Promise<void>((r) => setTimeout(r, 0));

    // Unadopted persisted dialog on tab 30 MUST still be present in storage snapshot!
    const saved = storage.data.get(ACTIVE_DIALOGS_STORAGE_KEY) as Array<{ tabId: number; dialogGeneration: string }>;
    expect(saved.some((r) => r.tabId === 30 && r.dialogGeneration === "99")).toBe(true);
    expect(saved.some((r) => r.tabId === 31)).toBe(true);

    // Caller passing a stale lease snapshot when policy has no active lease MUST fail.
    const staleLease = {
      session: "sess-gone",
      ownerConnectionId: "conn-gone",
      clientSessionId: "cs-gone",
      tabId: 31,
      leaseGeneration: "1",
      documentGeneration: "1",
      resumeCredential: "a".repeat(64),
    };
    const gen31 = coordinator.getActiveDialog(31)!.dialogGeneration;
    await expect(
      coordinator.handleDialog(
        31,
        { tabId: 31, action: "accept", dialogGeneration: gen31 },
        staleLease,
        { clientSessionId: "cs-gone", connectionId: "conn-gone", session: staleLease.session },
        new AbortController().signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string } }).protocolError?.code === "TAB_LEASE_CONFLICT",
    );

    // Pre-dispatch abort keeps dialog state "open" with outcome "not_started".
    const liveLease = await policy.createLease({
      session: "sess-31",
      ownerConnectionId: "conn-31",
      clientSessionId: "cs-31",
      tabId: 31,
    });
    const abortedAc = new AbortController();
    abortedAc.abort(new Error("cancelled before dispatch"));
    await expect(
      coordinator.handleDialog(
        31,
        { tabId: 31, action: "accept", dialogGeneration: gen31 },
        liveLease,
        { clientSessionId: "cs-31", connectionId: "conn-31", session: liveLease.session },
        abortedAc.signal,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        (err as { protocolError?: { code: string; outcome: string } }).protocolError?.code === "CANCELLED" &&
        (err as { protocolError?: { outcome: string } }).protocolError?.outcome === "not_started",
    );
    expect(coordinator.getActiveDialog(31)?.state).toBe("open");
    coordinator.dispose();
  });

  it("clears unadopted persisted dialog on detach while preserving other tabs and rejects detached adoption", async () => {
    const storage = createMemoryStorage();
    storage.data.set(DIALOG_GEN_STORAGE_KEY, { nextBlockStart: "200" });
    storage.data.set(ACTIVE_DIALOGS_STORAGE_KEY, [
      {
        tabId: 40,
        physicalAttachId: "phys-40",
        logicalGeneration: "1",
        dialogGeneration: "150",
        state: "open",
        info: {
          dialogGeneration: "150",
          dialogType: "alert",
          hasBrowserHandler: false,
          message: { origin: "https://example.com", boundary: "agy-untrusted-0123456789abcdef", content: "tab-40" },
          url: "https://example.com/40",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 1,
      },
      {
        tabId: 41,
        physicalAttachId: "phys-41",
        logicalGeneration: "1",
        dialogGeneration: "151",
        state: "open",
        info: {
          dialogGeneration: "151",
          dialogType: "alert",
          hasBrowserHandler: false,
          message: { origin: "https://example.com", boundary: "agy-untrusted-0123456789abcdef", content: "tab-41" },
          url: "https://example.com/41",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 2,
      },
    ]);

    let attached = false;
    const policy = new MinPolicy({ storage, ownExtensionId: "ownext00000000000000000000000000" });
    const coordinator = createDialogCoordinator({
      cdp: {
        onEvent: () => () => {},
        sendCommand: vi.fn(async () => ({})) as unknown as <T = unknown>(
          target: chrome.debugger.DebuggerSession,
          method: string,
          params?: Record<string, unknown>,
          expectedAttachmentGeneration?: string,
          signal?: AbortSignal,
        ) => Promise<T>,
        getAttachmentGeneration: () => (attached ? "2" : undefined),
        getPhysicalAttachId: () => (attached ? "phys-41-new" : undefined),
        isAttached: () => attached,
      },
      policy,
      storage,
    });
    await coordinator.load();

    // Detach tab 40 while its persisted dialog is unadopted -> clears 40, keeps 41.
    coordinator.onPhysicalDetach(40, "phys-40", "browser");
    await new Promise<void>((r) => setTimeout(r, 0));
    const afterDetach = storage.data.get(ACTIVE_DIALOGS_STORAGE_KEY) as Array<{ tabId: number }>;
    expect(afterDetach.some((r) => r.tabId === 40)).toBe(false);
    expect(afterDetach.some((r) => r.tabId === 41)).toBe(true);

    // adoptPersistedDialog rejects when tab is not attached.
    attached = false;
    expect(await coordinator.adoptPersistedDialog(41, "phys-41-new", "1")).toBeUndefined();
    expect(coordinator.hasActiveDialog(41)).toBe(false);

    // adoptPersistedDialog succeeds when attached with matching physicalAttachId.
    attached = true;
    const adopted = await coordinator.adoptPersistedDialog(41, "phys-41-new", "1");
    expect(adopted?.dialogGeneration).toBe("151");
    coordinator.dispose();
  });

  it("R5: double cold SW restart preserves persisted dialog across N -> N+1 -> N+2 via prepareColdAdoptionTransition", async () => {
    const storage = createMemoryStorage();
    storage.data.set(DIALOG_GEN_STORAGE_KEY, { nextBlockStart: "300" });
    storage.data.set(ACTIVE_DIALOGS_STORAGE_KEY, [
      {
        tabId: 50,
        physicalAttachId: "phys-50-0",
        logicalGeneration: "10",
        dialogGeneration: "250",
        state: "open",
        info: {
          dialogGeneration: "250",
          dialogType: "confirm",
          hasBrowserHandler: false,
          message: { origin: "https://example.com", boundary: "agy-untrusted-0123456789abcdef", content: "survive-double-restart" },
          url: "https://example.com/50",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 1,
      },
    ]);

    const makeStack = (gen: string, physId: string) => {
      const policy = new MinPolicy({ storage, ownExtensionId: "ownext00000000000000000000000000" });
      const coordinator = createDialogCoordinator({
        cdp: {
          onEvent: () => () => {},
          sendCommand: vi.fn(async () => ({})) as unknown as <T = unknown>(
            target: chrome.debugger.DebuggerSession,
            method: string,
            params?: Record<string, unknown>,
            expectedAttachmentGeneration?: string,
            signal?: AbortSignal,
          ) => Promise<T>,
          getAttachmentGeneration: () => gen,
          getPhysicalAttachId: () => physId,
          isAttached: () => true,
        },
        policy,
        storage,
      });
      return { policy, coordinator };
    };

    // Cold restart #1: prepare transition 10 -> 11, then crash before adoptPersistedDialog!
    const s1 = makeStack("11", "phys-50-1");
    await s1.coordinator.load();
    await s1.coordinator.prepareColdAdoptionTransition(50, "10", "11");
    s1.coordinator.dispose();

    // Cold restart #2: lease now holds 11; prepare 11 -> 12 and adopt MUST still succeed!
    const s2 = makeStack("12", "phys-50-2");
    await s2.coordinator.load();
    await s2.coordinator.prepareColdAdoptionTransition(50, "11", "12");
    const adopted = await s2.coordinator.adoptPersistedDialog(50, "phys-50-2", "11");
    expect(adopted).toBeDefined();
    expect(adopted?.dialogGeneration).toBe("250");
    expect(adopted?.physicalAttachId).toBe("phys-50-2");

    // Verify durable snapshot cleared pendingLogicalGeneration and updated logicalGeneration to "12".
    const persisted = storage.data.get(ACTIVE_DIALOGS_STORAGE_KEY) as Array<{
      tabId: number;
      logicalGeneration?: string;
      pendingLogicalGeneration?: string;
    }>;
    const entry = persisted.find((r) => r.tabId === 50);
    expect(entry?.logicalGeneration).toBe("12");
    expect(entry?.pendingLogicalGeneration).toBeUndefined();
    s2.coordinator.dispose();
  });

  it("R7: serializes overlapping same-tab prepareColdAdoptionTransition so Port A rollback completes before Port B persists", async () => {
    const storage = createMemoryStorage();
    storage.data.set(DIALOG_GEN_STORAGE_KEY, { nextBlockStart: "400" });
    storage.data.set(ACTIVE_DIALOGS_STORAGE_KEY, [
      {
        tabId: 55,
        physicalAttachId: "phys-55-0",
        logicalGeneration: "10",
        dialogGeneration: "350",
        state: "open",
        info: {
          dialogGeneration: "350",
          dialogType: "confirm",
          hasBrowserHandler: false,
          message: {
            origin: "https://example.com",
            boundary: "agy-untrusted-0123456789abcdef",
            content: "serialized-transition",
          },
          url: "https://example.com/55",
          defaultPrompt: null,
        },
        originatingOriginAllowed: true,
        openedSeq: 1,
      },
    ]);

    const origSet = storage.set.bind(storage);
    let releaseA!: () => void;
    let firstWrite = true;
    const observedWrites: Array<{ pending?: string; logical?: string }> = [];
    storage.set = async (items) => {
      const list = items[ACTIVE_DIALOGS_STORAGE_KEY] as
        | Array<{ tabId: number; logicalGeneration?: string; pendingLogicalGeneration?: string }>
        | undefined;
      if (list) {
        const item = list.find((r) => r.tabId === 55);
        observedWrites.push({
          logical: item?.logicalGeneration,
          pending: item?.pendingLogicalGeneration,
        });
        if (firstWrite) {
          firstWrite = false;
          await new Promise<void>((resolve) => {
            releaseA = resolve;
          });
          throw new Error("port A write failed");
        }
      }
      return origSet(items);
    };

    const policy = new MinPolicy({ storage, ownExtensionId: "ownext00000000000000000000000000" });
    const coordinator = createDialogCoordinator({
      cdp: {
        onEvent: () => () => {},
        sendCommand: vi.fn(async () => ({})) as unknown as <T = unknown>(
          target: chrome.debugger.DebuggerSession,
          method: string,
          params?: Record<string, unknown>,
          expectedAttachmentGeneration?: string,
          signal?: AbortSignal,
        ) => Promise<T>,
        getAttachmentGeneration: () => "10",
        getPhysicalAttachId: () => "phys-55-1",
        isAttached: () => true,
      },
      policy,
      storage,
    });
    await coordinator.load();

    // Launch Port A (10 -> 11) which blocks and then fails, AND queue Port B (10 -> 12).
    const portA = coordinator.prepareColdAdoptionTransition(55, "10", "11");
    await vi.waitFor(() => expect(releaseA).toBeDefined());
    const portB = coordinator.prepareColdAdoptionTransition(55, "10", "12");
    releaseA();

    await expect(portA).rejects.toThrow("port A write failed");
    await expect(portB).resolves.toBeUndefined();

    // Port B must see clean rolled-back logicalGeneration "10" and persist pendingLogicalGeneration "12".
    expect(observedWrites).toEqual([
      { logical: "10", pending: "11" },
      { logical: "10", pending: "12" },
    ]);
    const finalPersisted = storage.data.get(ACTIVE_DIALOGS_STORAGE_KEY) as Array<{
      tabId: number;
      logicalGeneration?: string;
      pendingLogicalGeneration?: string;
    }>;
    expect(finalPersisted.find((r) => r.tabId === 55)).toMatchObject({
      logicalGeneration: "10",
      pendingLogicalGeneration: "12",
    });
    coordinator.dispose();
  });
});
