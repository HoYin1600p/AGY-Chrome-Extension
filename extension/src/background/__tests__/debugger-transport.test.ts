import { describe, expect, it, vi } from "vitest";
import {
  type ChromeDebuggerLike,
  DebuggerTransport,
  DebuggerTransportError,
  type StorageSessionLike,
  classifyAttachError,
} from "../debugger-transport.js";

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

function createFakeDebuggerApi() {
  const eventListeners = new Set<
    (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void
  >();
  const detachListeners = new Set<(source: chrome.debugger.Debuggee, reason: string) => void>();

  const api: ChromeDebuggerLike = {
    attach: vi.fn(async () => {}),
    detach: vi.fn(async () => {}),
    sendCommand: vi.fn(async () => ({ ok: true })),
    getTargets: vi.fn(async () => []),
    onEvent: {
      addListener(cb) {
        eventListeners.add(cb);
      },
      removeListener(cb) {
        eventListeners.delete(cb);
      },
    },
    onDetach: {
      addListener(cb) {
        detachListeners.add(cb);
      },
      removeListener(cb) {
        detachListeners.delete(cb);
      },
    },
  };

  return {
    api,
    emitEvent(source: chrome.debugger.DebuggerSession, method: string, params?: object) {
      for (const cb of eventListeners) cb(source, method, params);
    },
    emitDetach(source: chrome.debugger.Debuggee, reason: string) {
      for (const cb of detachListeners) cb(source, reason);
    },
  };
}

describe("DebuggerTransport", () => {
  it("increments and persists monotonic attachmentGeneration across reloads", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const t1 = new DebuggerTransport({ debuggerApi: fake.api, storage });

    expect(await t1.attach(10)).toBe("1");
    expect(fake.api.attach).toHaveBeenCalledWith({ tabId: 10 }, "1.3");
    expect(await t1.attach(11)).toBe("2");
    // Attaching already-attached tab returns existing generation.
    expect(await t1.attach(10)).toBe("1");
    t1.dispose();

    const t2 = new DebuggerTransport({ debuggerApi: fake.api, storage });
    await t2.load();
    expect(await t2.attach(12)).toBe("3");
    t2.dispose();
  });

  it("clears state on canceled_by_user and NEVER silently auto-reattaches", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    const detachEvents: Array<{ tabId?: number; reason: string; canceledByUser: boolean; attachmentGeneration?: string }> = [];
    transport.onDetach((e) => detachEvents.push(e));

    const gen = await transport.attach(7);
    expect(transport.isAttached(7)).toBe(true);
    expect(fake.api.attach).toHaveBeenCalledTimes(1);

    fake.emitDetach({ tabId: 7 }, "canceled_by_user");

    expect(transport.isAttached(7)).toBe(false);
    expect(transport.getAttachmentGeneration(7)).toBeUndefined();
    expect(detachEvents).toEqual([
      {
        tabId: 7,
        source: { tabId: 7 },
        reason: "canceled_by_user",
        detachOrigin: "browser",
        attachmentGeneration: gen,
        canceledByUser: true,
      },
    ]);
    // Must not call attach again!
    expect(fake.api.attach).toHaveBeenCalledTimes(1);
    expect(transport.isUserDetached(7)).toBe(true);

    // Wait for async storage persist, then verify userDetachedTabs survives SW reload.
    await new Promise<void>((r) => setTimeout(r, 0));
    const reloaded = new DebuggerTransport({ debuggerApi: fake.api, storage });
    await reloaded.load();
    expect(reloaded.isUserDetached(7)).toBe(true);
    reloaded.dispose();

    // Restoring a live attachment from reconciliation preserves monotonic generation.
    transport.restoreAttachment(20, "15");
    expect(transport.isAttached(20)).toBe(true);
    expect(transport.getAttachmentGeneration(20)).toBe("15");
    expect(await transport.attach(21)).toBe("16");
    transport.dispose();
  });

  it("classifies chrome-extension:// iframe errors and generic attach failures", async () => {
    expect(
      classifyAttachError(new Error("Cannot access a chrome-extension://xyz/frame.html iframe")),
    ).toEqual({
      code: "ATTACH_BLOCKED_BY_EXTENSION_FRAME",
      message: "Cannot access a chrome-extension://xyz/frame.html iframe",
    });

    expect(classifyAttachError(new Error("Another debugger is already attached"))).toEqual({
      code: "ATTACH_DENIED",
      message: "Another debugger is already attached",
    });

    const fake = createFakeDebuggerApi();
    vi.mocked(fake.api.attach).mockRejectedValueOnce(
      new Error("Cannot attach: chrome-extension://other/page.html"),
    );
    const transport = new DebuggerTransport({ debuggerApi: fake.api });
    try {
      await transport.attach(5);
      expect.unreachable("Should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(DebuggerTransportError);
      expect((err as DebuggerTransportError).protocolError.code).toBe(
        "ATTACH_BLOCKED_BY_EXTENSION_FRAME",
      );
    }
    transport.dispose();
  });

  it("preserves canceled_by_user events arriving while load() is pending and merges stored entries", async () => {
    let resolveGet!: (val: Record<string, unknown>) => void;
    const saved = new Map<string, unknown>();
    const storage: StorageSessionLike = {
      get: () =>
        new Promise<Record<string, unknown>>((resolve) => {
          resolveGet = resolve;
        }),
      async set(items) {
        for (const [k, v] of Object.entries(items)) saved.set(k, v);
      },
    };
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    const loadPromise = transport.load();
    // User detaches tab 99 while storage hydration is still in flight.
    fake.emitDetach({ tabId: 99 }, "canceled_by_user");
    expect(transport.isUserDetached(99)).toBe(true);

    // Storage returns prior detached tab 55.
    resolveGet({ agy_m1_user_detached_v1: [55] });
    await loadPromise;

    // Both 55 (stored) and 99 (live during load) must be preserved & persisted.
    expect(transport.isUserDetached(55)).toBe(true);
    expect(transport.isUserDetached(99)).toBe(true);
    expect(saved.get("agy_m1_user_detached_v1")).toEqual(expect.arrayContaining([55, 99]));
    transport.dispose();
  });

  it("supports DebuggerSession { tabId, sessionId } without casts on sendCommand and onEvent", async () => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });
    const received: chrome.debugger.DebuggerSession[] = [];
    transport.onEvent((e) => received.push(e.source));

    await transport.attach(12);
    await transport.sendCommand({ tabId: 12, sessionId: "sess-oopif-1" }, "DOM.enable");
    expect(fake.api.sendCommand).toHaveBeenCalledWith(
      { tabId: 12, sessionId: "sess-oopif-1" },
      "DOM.enable",
      undefined,
    );

    fake.emitEvent({ tabId: 12, sessionId: "sess-oopif-1" }, "Page.frameNavigated", {});
    expect(received).toEqual([{ tabId: 12, sessionId: "sess-oopif-1" }]);
    transport.dispose();
  });

  it.each([
    "Debugger is not attached to the tab with id: 42.",
    "Target closed",
    "Detached while handling command.",
  ])("clears local attachedByTab when sendCommand fails with %j", async (errMsg) => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });

    await transport.attach(42);
    expect(transport.isAttached(42)).toBe(true);

    vi.mocked(fake.api.sendCommand).mockRejectedValueOnce(new Error(errMsg));
    await expect(transport.sendCommand({ tabId: 42 }, "Page.enable")).rejects.toBeInstanceOf(
      DebuggerTransportError,
    );
    expect(transport.isAttached(42)).toBe(false);
    expect(transport.getAttachmentGeneration(42)).toBeUndefined();

    // Non-detach command failures must NOT clear attachment state.
    await transport.attach(42);
    vi.mocked(fake.api.sendCommand).mockRejectedValueOnce(new Error("Invalid parameters"));
    await expect(transport.sendCommand({ tabId: 42 }, "DOM.getBoxModel")).rejects.toBeInstanceOf(
      DebuggerTransportError,
    );
    expect(transport.isAttached(42)).toBe(true);
    transport.dispose();
  });

  it("never clears root tab attachment for child OOPIF errors or stale expectedAttachmentGeneration", async () => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });

    const gen = await transport.attach(50);
    // Child OOPIF session error must NOT wipe root tab attachment.
    vi.mocked(fake.api.sendCommand).mockRejectedValueOnce(new Error("Target closed"));
    await expect(
      transport.sendCommand({ tabId: 50, sessionId: "child-oopif-1" }, "DOM.getBoxModel"),
    ).rejects.toBeInstanceOf(DebuggerTransportError);
    expect(transport.isAttached(50)).toBe(true);
    expect(transport.getAttachmentGeneration(50)).toBe(gen);

    // Root error with stale expectedAttachmentGeneration must NOT clear live attachment.
    vi.mocked(fake.api.sendCommand).mockRejectedValueOnce(new Error("Debugger is not attached"));
    await expect(
      transport.sendCommand({ tabId: 50 }, "Page.enable", undefined, "999"),
    ).rejects.toBeInstanceOf(DebuggerTransportError);
    expect(transport.isAttached(50)).toBe(true);

    // Root error with matching expectedAttachmentGeneration DOES clear.
    vi.mocked(fake.api.sendCommand).mockRejectedValueOnce(new Error("Debugger is not attached"));
    await expect(
      transport.sendCommand({ tabId: 50 }, "Page.enable", undefined, gen),
    ).rejects.toBeInstanceOf(DebuggerTransportError);
    expect(transport.isAttached(50)).toBe(false);
    transport.dispose();
  });

  it("preserves userDetachedTabs across programmatic detach() until explicit clearUserDetached()", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    await transport.attach(77);
    fake.emitDetach({ tabId: 77 }, "canceled_by_user");
    expect(transport.isUserDetached(77)).toBe(true);

    // Programmatic detach (e.g. lease release / takeover) must NOT clear userDetachedTabs.
    await transport.detach(77);
    expect(transport.isUserDetached(77)).toBe(true);

    await new Promise<void>((r) => setTimeout(r, 0));
    const reloaded = new DebuggerTransport({ debuggerApi: fake.api, storage });
    await reloaded.load();
    expect(reloaded.isUserDetached(77)).toBe(true);

    // Explicit clearUserDetached (e.g. user action or tab close) clears it.
    reloaded.clearUserDetached(77);
    expect(reloaded.isUserDetached(77)).toBe(false);
    reloaded.dispose();
    transport.dispose();
  });

  it("fences sendCommand and detach by expectedAttachmentGeneration and aborts hung commands immediately", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    const gen1 = await transport.attach(60);
    // Mismatched expectedAttachmentGeneration rejects BEFORE calling api.sendCommand
    // and leaves the live attachment untouched.
    const callsBefore = vi.mocked(fake.api.sendCommand).mock.calls.length;
    await expect(
      transport.sendCommand({ tabId: 60 }, "Page.enable", undefined, "999"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "CDP_COMMAND_FAILED" &&
        err.message.includes("Attachment generation mismatch"),
    );
    expect(vi.mocked(fake.api.sendCommand).mock.calls.length).toBe(callsBefore);
    expect(transport.isAttached(60)).toBe(true);
    expect(transport.getAttachmentGeneration(60)).toBe(gen1);

    // Mismatched detach() is a no-op.
    await transport.detach(60, "999");
    expect(transport.isAttached(60)).toBe(true);
    expect(fake.api.detach).not.toHaveBeenCalled();

    // Hung CDP call settles immediately when signal aborts.
    vi.mocked(fake.api.sendCommand).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const ac = new AbortController();
    const p = transport.sendCommand({ tabId: 60 }, "Page.captureScreenshot", undefined, gen1, ac.signal);
    ac.abort(Object.assign(new Error("aborted-by-test"), { name: "AbortError" }));
    await expect(p).rejects.toThrow("aborted-by-test");

    // Pre-aborted signal never invokes api.sendCommand.
    const callsBeforePre = vi.mocked(fake.api.sendCommand).mock.calls.length;
    await expect(
      transport.sendCommand({ tabId: 60 }, "DOM.enable", undefined, gen1, ac.signal),
    ).rejects.toThrow("aborted-by-test");
    expect(vi.mocked(fake.api.sendCommand).mock.calls.length).toBe(callsBeforePre);

    // allocateRestoredAttachmentGeneration persists a fresh monotonic generation.
    const restoredGen = await transport.allocateRestoredAttachmentGeneration(61);
    expect(restoredGen).toBeDefined();
    expect(BigInt(restoredGen!)).toBeGreaterThan(BigInt(gen1));
    expect(transport.getAttachmentGeneration(61)).toBe(restoredGen);
    transport.dispose();
  });

  it("respects userDetachedTabs and detachEpoch in allocateRestoredAttachmentGeneration and detaches late attach()", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    // User-detached tab must return undefined without clearing userDetachedTabs.
    await transport.attach(80);
    const epochBefore = transport.getDetachEpoch(80);
    fake.emitDetach({ tabId: 80 }, "canceled_by_user");
    expect(transport.getDetachEpoch(80)).toBeGreaterThan(epochBefore);
    expect(transport.isUserDetached(80)).toBe(true);
    expect(await transport.allocateRestoredAttachmentGeneration(80)).toBeUndefined();
    expect(transport.isUserDetached(80)).toBe(true);
    expect(transport.isAttached(80)).toBe(false);

    // Mismatched expectedDetachEpoch returns undefined without touching attachedByTab.
    const currentEpoch = transport.getDetachEpoch(81);
    expect(await transport.allocateRestoredAttachmentGeneration(81, currentEpoch + 5)).toBeUndefined();
    expect(transport.isAttached(81)).toBe(false);

    // Late attach() completion after detach epoch bump detaches itself and refuses recording.
    let resolveAttach!: () => void;
    vi.mocked(fake.api.attach).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAttach = resolve; }),
    );
    const pendingAttach = transport.attach(82);
    await vi.waitFor(() => expect(resolveAttach).toBeDefined());
    await transport.detach(82);
    vi.mocked(fake.api.detach).mockClear();
    resolveAttach();
    await expect(pendingAttach).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "CDP_COMMAND_FAILED",
    );
    expect(fake.api.detach).toHaveBeenCalledWith({ tabId: 82 });
    expect(transport.isAttached(82)).toBe(false);

    // Late attach() completion after canceled_by_user throws DEBUGGER_DETACHED_BY_USER.
    let resolveAttach2!: () => void;
    vi.mocked(fake.api.attach).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAttach2 = resolve; }),
    );
    const pendingAttach2 = transport.attach(83);
    await vi.waitFor(() => expect(resolveAttach2).toBeDefined());
    fake.emitDetach({ tabId: 83 }, "canceled_by_user");
    vi.mocked(fake.api.detach).mockClear();
    resolveAttach2();
    await expect(pendingAttach2).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "DEBUGGER_DETACHED_BY_USER",
    );
    expect(fake.api.detach).toHaveBeenCalledWith({ tabId: 83 });
    expect(transport.isAttached(83)).toBe(false);
    expect(transport.isUserDetached(83)).toBe(true);
    transport.dispose();
  });

  it("detaches and refuses stale generation when canceled_by_user arrives during persistCounter()", async () => {
    let releaseSet!: () => void;
    let holdSet = false;
    const storage: StorageSessionLike = {
      async get() {
        return {};
      },
      set() {
        if (!holdSet) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releaseSet = resolve;
        });
      },
    };
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    // Case 1: attach() invalidated during persistCounter()
    holdSet = true;
    const attachPromise = transport.attach(90);
    await vi.waitFor(() => expect(releaseSet).toBeDefined());
    vi.mocked(fake.api.detach).mockClear();
    holdSet = false;
    fake.emitDetach({ tabId: 90 }, "canceled_by_user");
    releaseSet();
    await expect(attachPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "DEBUGGER_DETACHED_BY_USER",
    );
    expect(fake.api.detach).toHaveBeenCalledWith({ tabId: 90 });
    expect(transport.isAttached(90)).toBe(false);
    expect(transport.isUserDetached(90)).toBe(true);

    // Case 2: allocateRestoredAttachmentGeneration() invalidated during persistCounter()
    let releaseSet2!: () => void;
    storage.set = () =>
      new Promise<void>((resolve) => {
        releaseSet2 = resolve;
      });
    const allocPromise = transport.allocateRestoredAttachmentGeneration(91);
    await vi.waitFor(() => expect(releaseSet2).toBeDefined());
    fake.emitDetach({ tabId: 91 }, "canceled_by_user");
    releaseSet2();
    expect(await allocPromise).toBeUndefined();
    expect(transport.isAttached(91)).toBe(false);
    expect(transport.isUserDetached(91)).toBe(true);
    transport.dispose();
  });

  it("keeps provisional attach out of attachedByTab during persist, shares inFlightAttach, and avoids detaching restoreAttachment()", async () => {
    let releaseSet!: () => void;
    let holdSet = true;
    const storage: StorageSessionLike = {
      async get() {
        return {};
      },
      set() {
        if (!holdSet) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releaseSet = resolve;
        });
      },
    };
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    // Case 1: Concurrent attach() callers share inFlightAttach; tab is NOT in attachedByTab while persisting.
    const a1 = transport.attach(95);
    const a2 = transport.attach(95);
    await vi.waitFor(() => expect(releaseSet).toBeDefined());
    expect(transport.isAttached(95)).toBe(false);
    expect(transport.getAttachmentGeneration(95)).toBeUndefined();
    expect(fake.api.attach).toHaveBeenCalledTimes(1);

    holdSet = false;
    fake.emitDetach({ tabId: 95 }, "canceled_by_user");
    releaseSet();
    await expect(a1).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "DEBUGGER_DETACHED_BY_USER",
    );
    await expect(a2).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "DEBUGGER_DETACHED_BY_USER",
    );

    // Case 2: Replacement installed via restoreAttachment() during stale attach persistence
    // MUST NOT receive a stale api.detach().
    let releaseSet2!: () => void;
    storage.set = () =>
      new Promise<void>((resolve) => {
        releaseSet2 = resolve;
      });
    const staleAttach = transport.attach(96);
    await vi.waitFor(() => expect(releaseSet2).toBeDefined());
    vi.mocked(fake.api.detach).mockClear();
    fake.emitDetach({ tabId: 96 }, "target_closed");
    transport.restoreAttachment(96, "50");
    releaseSet2();
    await expect(staleAttach).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DebuggerTransportError &&
        err.protocolError.code === "CDP_COMMAND_FAILED",
    );
    expect(fake.api.detach).not.toHaveBeenCalled();
    expect(transport.getAttachmentGeneration(96)).toBe("50");
    transport.dispose();
  });

  it("detaches exclusive native attachment when persistCounter() rejects during attach() so retry succeeds", async () => {
    let failFirstPersist = true;
    let nativelyAttached = false;
    const storage: StorageSessionLike = {
      async get() {
        return {};
      },
      async set() {
        if (failFirstPersist) {
          failFirstPersist = false;
          throw new Error("storage quota exceeded");
        }
      },
    };
    const fake = createFakeDebuggerApi();
    vi.mocked(fake.api.attach).mockImplementation(async () => {
      if (nativelyAttached) {
        throw new Error("Another debugger is already attached");
      }
      nativelyAttached = true;
    });
    vi.mocked(fake.api.detach).mockImplementation(async () => {
      nativelyAttached = false;
    });

    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });
    await expect(transport.attach(97)).rejects.toThrow("storage quota exceeded");
    expect(fake.api.detach).toHaveBeenCalledWith({ tabId: 97 });
    expect(transport.isAttached(97)).toBe(false);
    expect(nativelyAttached).toBe(false);

    // Retry must succeed cleanly without hitting ATTACH_DENIED.
    const gen = await transport.attach(97);
    expect(gen).toBe("2");
    expect(transport.isAttached(97)).toBe(true);
    transport.dispose();
  });

  it("enforces verified detach state machine (detaching/detach_failed) rejecting every sendCommand and probing getTargets()", async () => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });

    const gen = await transport.attach(110);
    const physId = transport.getPhysicalAttachId(110);
    expect(physId).toBeTruthy();
    expect(transport.getDetachState(110)).toBe("attached");

    // Case 1: Hold detach pending -> state is "detaching", sendCommand rejected immediately
    // (root & child session, with or without expectedAttachmentGeneration).
    let resolveDetach!: () => void;
    vi.mocked(fake.api.detach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveDetach = resolve;
        }),
    );
    const detachPromise = transport.detach(110, gen);
    await vi.waitFor(() => expect(resolveDetach).toBeDefined());
    expect(transport.getDetachState(110)).toBe("detaching");
    expect(transport.isAttached(110)).toBe(false);
    // Local physical state retained until Chrome confirms detach.
    expect(transport.getPhysicalAttachId(110)).toBe(physId);

    const callsBefore = vi.mocked(fake.api.sendCommand).mock.calls.length;
    await expect(transport.sendCommand({ tabId: 110 }, "Page.enable")).rejects.toThrow(/detaching/);
    await expect(
      transport.sendCommand({ tabId: 110, sessionId: "child-1" }, "DOM.enable"),
    ).rejects.toThrow(/detaching/);
    expect(vi.mocked(fake.api.sendCommand).mock.calls.length).toBe(callsBefore);

    resolveDetach();
    await detachPromise;
    expect(transport.getDetachState(110)).toBe("detached");
    expect(transport.getPhysicalAttachId(110)).toBeUndefined();

    // Case 2: Unexpected detach error while getTargets() reports still attached -> detach_failed.
    await transport.attach(111);
    const physId111 = transport.getPhysicalAttachId(111);
    vi.mocked(fake.api.detach).mockRejectedValueOnce(new Error("Unexpected Chrome error"));
    vi.mocked(fake.api.getTargets).mockResolvedValueOnce([
      { id: "t111", tabId: 111, type: "page", attached: true, title: "", url: "", faviconUrl: "" },
    ]);
    await expect(transport.detach(111)).rejects.toThrow(/Detach failed/);
    expect(transport.getDetachState(111)).toBe("detach_failed");
    expect(transport.getPhysicalAttachId(111)).toBe(physId111);
    await expect(transport.sendCommand({ tabId: 111 }, "Runtime.evaluate")).rejects.toThrow(
      /detach_failed/,
    );

    // Retry detach succeeds and clears local state.
    vi.mocked(fake.api.detach).mockResolvedValueOnce(undefined);
    await transport.detach(111);
    expect(transport.getDetachState(111)).toBe("detached");
    expect(transport.getPhysicalAttachId(111)).toBeUndefined();

    // Case 3: Unexpected detach error when getTargets() shows target NOT attached -> confirmed detached.
    await transport.attach(112);
    vi.mocked(fake.api.detach).mockRejectedValueOnce(new Error("Unexpected Chrome error"));
    vi.mocked(fake.api.getTargets).mockResolvedValueOnce([
      { id: "t112", tabId: 112, type: "page", attached: false, title: "", url: "", faviconUrl: "" },
    ]);
    await transport.detach(112);
    expect(transport.getDetachState(112)).toBe("detached");

    // Case 4: "No tab with given id" confirms detached without probing getTargets().
    await transport.attach(113);
    vi.mocked(fake.api.getTargets).mockClear();
    vi.mocked(fake.api.detach).mockRejectedValueOnce(new Error("No tab with given id: 113."));
    await transport.detach(113);
    expect(transport.getDetachState(113)).toBe("detached");
    expect(fake.api.getTargets).not.toHaveBeenCalled();

    transport.dispose();
  });

  it("distinguishes detachOrigin programmatic vs browser while leaving source untouched", async () => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });
    const seen: Array<{ source: chrome.debugger.Debuggee; detachOrigin: string }> = [];
    transport.onDetach((e) => seen.push({ source: e.source, detachOrigin: e.detachOrigin }));

    await transport.attach(120);
    vi.mocked(fake.api.detach).mockImplementationOnce(async (target) => {
      // Simulate Chrome firing onDetach during programmatic detach.
      fake.emitDetach(target, "replaced_with_devtools");
    });
    await transport.detach(120);

    await transport.attach(121);
    fake.emitDetach({ tabId: 121 }, "target_closed");

    expect(seen).toEqual([
      { source: { tabId: 120 }, detachOrigin: "programmatic" },
      { source: { tabId: 121 }, detachOrigin: "browser" },
    ]);
    transport.dispose();
  });

  it("supports two-step logical generation rotation preserving original owner on abort", async () => {
    const storage = createMemoryStorage();
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    const gen1 = await transport.attach(130);
    const physId = transport.getPhysicalAttachId(130)!;

    // Reserve + abort leaves gen1 and physicalAttachId untouched.
    const res1 = await transport.reserveLogicalGeneration(130);
    expect(res1).toBeDefined();
    expect(res1!.physicalAttachId).toBe(physId);
    expect(res1!.previousGeneration).toBe(gen1);
    expect(BigInt(res1!.nextGeneration)).toBeGreaterThan(BigInt(gen1));
    expect(transport.getAttachmentGeneration(130)).toBe(gen1);
    transport.abortReservedGeneration(res1!);
    expect(transport.getAttachmentGeneration(130)).toBe(gen1);
    expect(transport.commitLogicalGeneration(res1!)).toBe(false);

    // Reserve + commit rotates logical gen while keeping physicalAttachId stable.
    const res2 = await transport.reserveLogicalGeneration(130);
    expect(res2).toBeDefined();
    expect(transport.commitLogicalGeneration(res2!)).toBe(true);
    expect(transport.getAttachmentGeneration(130)).toBe(res2!.nextGeneration);
    expect(transport.getPhysicalAttachId(130)).toBe(physId);
    transport.dispose();
  });

  it("buffers pre-hydration events losslessly for critical methods, re-stamps generation, and reports overflow", async () => {
    let releaseGet!: (val: Record<string, unknown>) => void;
    const storage: StorageSessionLike = {
      get: () =>
        new Promise<Record<string, unknown>>((resolve) => {
          releaseGet = resolve;
        }),
      async set() {},
    };
    const fake = createFakeDebuggerApi();
    const overflows: Array<number | undefined> = [];
    const transport = new DebuggerTransport({
      debuggerApi: fake.api,
      storage,
      maxBufferedEvents: 2,
      onBufferOverflow: (tabId) => overflows.push(tabId),
    });

    const receivedEvents: Array<{ method: string; attachmentGeneration?: string }> = [];
    const receivedDetaches: string[] = [];
    transport.onEvent((e) =>
      receivedEvents.push({ method: e.method, attachmentGeneration: e.attachmentGeneration }),
    );
    transport.onDetach((e) => receivedDetaches.push(e.reason));

    const loadP = transport.load();

    // Non-critical overflow (maxBufferedEvents = 2).
    // Use non-expendable non-critical events (e.g. DOM.attributeModified) since
    // expendable telemetry events are dropped cleanly during hydration in M4.
    fake.emitEvent({ tabId: 140 }, "DOM.attributeModified", { i: 1 });
    fake.emitEvent({ tabId: 140 }, "Page.javascriptDialogOpening", { message: "hi" });
    fake.emitEvent({ tabId: 140 }, "Target.attachedToTarget", {});
    fake.emitEvent({ tabId: 140 }, "Page.frameNavigated", {});
    fake.emitEvent({ tabId: 140 }, "DOM.attributeModified", { i: 2 });
    fake.emitEvent({ tabId: 140 }, "DOM.attributeModified", { i: 3 });
    fake.emitDetach({ tabId: 141 }, "target_closed");

    // Nothing delivered before storage hydration finishes.
    expect(receivedEvents).toHaveLength(0);
    expect(receivedDetaches).toHaveLength(0);
    expect(transport.hasBufferOverflow(140)).toBe(true);
    expect(overflows).toEqual([140]);

    // Restore live attachment generation before hydration completes to verify re-stamping.
    transport.restoreAttachment(140, "42");
    releaseGet({});
    await loadP;

    const methods = receivedEvents.map((e) => e.method);
    expect(methods).toContain("Page.javascriptDialogOpening");
    expect(methods).toContain("Target.attachedToTarget");
    expect(methods).toContain("Page.frameNavigated");
    expect(receivedEvents.every((e) => e.attachmentGeneration === "42")).toBe(true);
    expect(receivedEvents.filter((e) => e.method === "DOM.attributeModified")).toHaveLength(2);
    expect(receivedDetaches).toEqual(["target_closed"]);
    transport.dispose();
  });

  it("M4: drops expendable telemetry events during hydration with zero buffering and zero overflow", async () => {
    let releaseGet!: (val: Record<string, unknown>) => void;
    const storage: StorageSessionLike = {
      get: () =>
        new Promise((resolve) => {
          releaseGet = resolve;
        }),
      set: async () => {},
    };
    const fake = createFakeDebuggerApi();
    const overflows: Array<number | undefined> = [];
    const transport = new DebuggerTransport({
      debuggerApi: fake.api,
      storage,
      maxBufferedEvents: 1,
      onBufferOverflow: (tabId) => overflows.push(tabId),
    });
    const received: string[] = [];
    transport.onEvent((e) => received.push(e.method));

    const loadP = transport.load();
    fake.emitEvent({ tabId: 199 }, "Runtime.consoleAPICalled", { args: [] });
    fake.emitEvent({ tabId: 199 }, "Runtime.exceptionThrown", {});
    fake.emitEvent({ tabId: 199 }, "Log.entryAdded", {});
    fake.emitEvent({ tabId: 199 }, "Network.requestWillBeSent", {});
    fake.emitEvent({ tabId: 199 }, "Network.responseReceived", {});
    fake.emitEvent({ tabId: 199 }, "Runtime.executionContextCreated", {});
    fake.emitEvent({ tabId: 199 }, "Runtime.executionContextsCleared", {});
    // Critical event still buffered and replayed losslessly.
    fake.emitEvent({ tabId: 199 }, "Page.javascriptDialogOpening", { message: "keep" });

    expect(overflows).toEqual([]);
    expect(transport.hasBufferOverflow(199)).toBe(false);

    releaseGet({});
    await loadP;

    expect(received).toEqual(["Page.javascriptDialogOpening"]);
    expect(overflows).toEqual([]);
    transport.dispose();
  });

  it("keeps explicit beginHydrationBuffer() open after load() finishes and isolates throwing replay listeners", async () => {
    let releaseGet!: (val: Record<string, unknown>) => void;
    const storage: StorageSessionLike = {
      get: () =>
        new Promise<Record<string, unknown>>((resolve) => {
          releaseGet = resolve;
        }),
      async set() {},
    };
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });
    const received: string[] = [];

    // First listener throws during replay; second MUST still receive every event.
    transport.onEvent(() => {
      throw new Error("boom during replay");
    });
    transport.onEvent((e) => received.push(e.method));

    transport.beginHydrationBuffer();
    const loadP = transport.load();
    fake.emitEvent({ tabId: 150 }, "Page.javascriptDialogOpening", { message: "a" });
    releaseGet({});
    await loadP;

    // Must STILL be buffered until explicit finishHydrationBuffer()!
    expect(received).toHaveLength(0);
    fake.emitEvent({ tabId: 150 }, "Page.frameNavigated", {});
    expect(received).toHaveLength(0);

    transport.finishHydrationBuffer();
    expect(received).toEqual(["Page.javascriptDialogOpening", "Page.frameNavigated"]);

    // invalidatePendingAttaches bumps epoch so late attach() detaches itself.
    let resolveAttach!: () => void;
    vi.mocked(fake.api.attach).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveAttach = resolve;
        }),
    );
    const pending = transport.attach(151);
    await vi.waitFor(() => expect(resolveAttach).toBeDefined());
    expect(transport.invalidatePendingAttaches()).toEqual([151]);
    vi.mocked(fake.api.detach).mockClear();
    resolveAttach();
    await expect(pending).rejects.toThrow(/invalidated/i);
    expect(fake.api.detach).toHaveBeenCalledWith({ tabId: 151 });
    transport.dispose();
  });

  it("supports reserve/commit restored attachment generation and invalidates pendingRestorations during persistCounter()", async () => {
    let releaseSet!: () => void;
    const storage: StorageSessionLike = {
      async get() {
        return {};
      },
      set: () =>
        new Promise<void>((resolve) => {
          releaseSet = resolve;
        }),
    };
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api, storage });

    // Case 1: invalidatePendingAttaches() during reserveRestoredAttachmentGeneration blocks commit.
    const resP = transport.reserveRestoredAttachmentGeneration(160);
    await vi.waitFor(() => expect(releaseSet).toBeDefined());
    expect(transport.getInFlightAttachTabs()).toContain(160);
    expect(transport.invalidatePendingAttaches()).toContain(160);
    releaseSet();
    expect(await resP).toBeUndefined();
    expect(transport.isAttached(160)).toBe(false);

    // Case 2: Successful reserve does NOT mutate attachedByTab until commit.
    storage.set = async () => {};
    const res2 = await transport.reserveRestoredAttachmentGeneration(161, undefined, "phys-161");
    expect(res2).toBeDefined();
    expect(transport.isAttached(161)).toBe(false);
    expect(transport.getPhysicalAttachId(161)).toBeUndefined();
    expect(transport.commitRestoredAttachmentGeneration(res2!)).toBe(true);
    expect(transport.isAttached(161)).toBe(true);
    expect(transport.getPhysicalAttachId(161)).toBe("phys-161");
    transport.dispose();
  });

  it("R9: deduplicates concurrent detach() calls and fences late detach completion against replacement attachments", async () => {
    const fake = createFakeDebuggerApi();
    const transport = new DebuggerTransport({ debuggerApi: fake.api });

    // (a) Concurrent detach() calls for the same tab deduplicate onto one api.detach().
    const g1 = await transport.attach(170);
    let resolveDetach!: () => void;
    vi.mocked(fake.api.detach).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveDetach = resolve; }),
    );
    let d1Settled = false;
    const d1 = transport.detach(170, g1).finally(() => {
      d1Settled = true;
    });
    const d2 = transport.detach(170, g1);
    const dSuperseded = transport.detach(170, "999"); // mismatched gen returns immediately (does not join pending detach)
    await dSuperseded;
    expect(d1Settled).toBe(false);
    await vi.waitFor(() => expect(resolveDetach).toBeDefined());
    expect(fake.api.detach).toHaveBeenCalledTimes(1);
    resolveDetach();
    await Promise.all([d1, d2]);
    expect(transport.getDetachState(170)).toBe("detached");

    // (b) Late detach completion/probe after native detach + replacement attach MUST NOT wipe replacement,
    // G2's detach(tabId, G2) and unconditional detach(tabId) MUST actually detach G2 (not join G1),
    // and a native browser detach on G2 while G1's probe is suspended MUST emit detachOrigin: "browser".
    const seenDetaches: Array<{ tabId?: number; reason: string; detachOrigin: string }> = [];
    transport.onDetach((e) =>
      seenDetaches.push({ tabId: e.tabId, reason: e.reason, detachOrigin: e.detachOrigin }),
    );
    const g2 = await transport.attach(171);
    let rejectDetach!: (err: Error) => void;
    let resolveTargets!: (targets: chrome.debugger.TargetInfo[]) => void;
    vi.mocked(fake.api.detach).mockImplementationOnce(
      () => new Promise<void>((_, reject) => { rejectDetach = reject; }),
    );
    vi.mocked(fake.api.getTargets).mockImplementationOnce(
      () => new Promise<chrome.debugger.TargetInfo[]>((resolve) => { resolveTargets = resolve; }),
    );
    const lateDetach = transport.detach(171, g2);
    await vi.waitFor(() => expect(rejectDetach).toBeDefined());
    rejectDetach(new Error("unexpected detach failure"));
    await vi.waitFor(() => expect(resolveTargets).toBeDefined());

    // Native detach of G2 (during G1's programmatic detach) -> programmatic; then G3 attaches.
    fake.emitDetach({ tabId: 171 }, "target_closed");
    await transport.attach(171);
    const phys3 = transport.getPhysicalAttachId(171);
    // While G2's probe is STILL suspended (and G2 is still in inFlightDetach), unconditional detach(171) executes its own api.detach.
    const detachCallsBeforeUncond = vi.mocked(fake.api.detach).mock.calls.length;
    await transport.detach(171);
    expect(vi.mocked(fake.api.detach).mock.calls.length).toBe(detachCallsBeforeUncond + 1);
    expect(transport.isAttached(171)).toBe(false);

    // Attach G3b and verify native browser detach while G2's probe is STILL suspended emits "browser".
    await transport.attach(171);
    fake.emitDetach({ tabId: 171 }, "target_closed");
    expect(seenDetaches[seenDetaches.length - 1]).toEqual({
      tabId: 171,
      reason: "target_closed",
      detachOrigin: "browser",
    });

    // Attach G4 and verify detach(tabId, G4) executes its OWN api.detach (not swallowed by suspended G2 probe).
    const g4 = await transport.attach(171);
    const detachCallsBeforeG4 = vi.mocked(fake.api.detach).mock.calls.length;
    await transport.detach(171, g4);
    expect(vi.mocked(fake.api.detach).mock.calls.length).toBe(detachCallsBeforeG4 + 1);
    expect(transport.isAttached(171)).toBe(false);

    // Attach G6, then resolve G2's stale probe -> MUST NOT wipe G6.
    const g6 = await transport.attach(171);
    const phys6 = transport.getPhysicalAttachId(171);
    expect(phys3).not.toBe(phys6);
    resolveTargets([
      { id: "t171", tabId: 171, type: "page", attached: true, title: "", url: "", faviconUrl: "" },
    ]);
    await lateDetach;
    expect(transport.isAttached(171)).toBe(true);
    expect(transport.getAttachmentGeneration(171)).toBe(g6);
    expect(transport.getPhysicalAttachId(171)).toBe(phys6);
    expect(transport.getDetachState(171)).toBe("attached");

    // (c) Same-epoch replacement (clearLocalAttachment while G1 probe is suspended -> G2 attaches at same epoch)
    // MUST emit detachOrigin: "browser" on G2's native detach.
    const g7 = await transport.attach(172);
    let rejectDetach172!: (err: Error) => void;
    let resolveTargets172!: (targets: chrome.debugger.TargetInfo[]) => void;
    vi.mocked(fake.api.detach).mockImplementationOnce(
      () => new Promise<void>((_, reject) => { rejectDetach172 = reject; }),
    );
    vi.mocked(fake.api.getTargets).mockImplementationOnce(
      () => new Promise<chrome.debugger.TargetInfo[]>((resolve) => { resolveTargets172 = resolve; }),
    );
    const p172 = transport.detach(172, g7);
    await vi.waitFor(() => expect(rejectDetach172).toBeDefined());
    rejectDetach172(new Error("probe hang"));
    await vi.waitFor(() => expect(resolveTargets172).toBeDefined());
    transport.clearLocalAttachment(172); // does NOT bump epoch!
    await transport.attach(172);
    fake.emitDetach({ tabId: 172 }, "target_closed");
    expect(seenDetaches[seenDetaches.length - 1]).toEqual({
      tabId: 172,
      reason: "target_closed",
      detachOrigin: "browser",
    });
    resolveTargets172([]);
    await p172;

    // (d) Untracked programmatic detach emits detachOrigin: "programmatic".
    vi.mocked(fake.api.detach).mockImplementationOnce(async (target) => {
      fake.emitDetach(target, "replaced_with_devtools");
    });
    await transport.detach(173);
    expect(seenDetaches[seenDetaches.length - 1]).toEqual({
      tabId: 173,
      reason: "replaced_with_devtools",
      detachOrigin: "programmatic",
    });

    // (e) Same-epoch generation-only AND physical-only replacements via restoreAttachment
    // (without clearLocalAttachment!) while G1 detach probe is suspended MUST emit "browser".
    for (const kind of ["gen-only", "phys-only"] as const) {
      const tabId = kind === "gen-only" ? 174 : 175;
      const origGen = await transport.attach(tabId);
      const origPhys = transport.getPhysicalAttachId(tabId)!;
      let rejectP!: (err: Error) => void;
      let resolveT!: (targets: chrome.debugger.TargetInfo[]) => void;
      vi.mocked(fake.api.detach).mockImplementationOnce(
        () => new Promise<void>((_, reject) => { rejectP = reject; }),
      );
      vi.mocked(fake.api.getTargets).mockImplementationOnce(
        () => new Promise<chrome.debugger.TargetInfo[]>((resolve) => { resolveT = resolve; }),
      );
      const dp = transport.detach(tabId, origGen);
      await vi.waitFor(() => expect(rejectP).toBeDefined());
      rejectP(new Error("probe hang"));
      await vi.waitFor(() => expect(resolveT).toBeDefined());

      if (kind === "gen-only") {
        transport.restoreAttachment(tabId, "999", origPhys);
      } else {
        transport.restoreAttachment(tabId, origGen, "phys-replacement-same-epoch");
      }
      fake.emitDetach({ tabId }, "target_closed");
      expect(seenDetaches[seenDetaches.length - 1]).toEqual({
        tabId,
        reason: "target_closed",
        detachOrigin: "browser",
      });
      resolveT([]);
      await dp;
    }

    // (f) Suspended cleanupFailedPendingAttach probe invalidated by clearLocalAttachment MUST NOT
    // write "detach_failed" when getTargets resolves attached: true, and subsequent attach() succeeds.
    let resolveAttach176!: () => void;
    let rejectCleanupDetach176!: (err: Error) => void;
    let resolveCleanupTargets176!: (targets: chrome.debugger.TargetInfo[]) => void;
    vi.mocked(fake.api.attach).mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAttach176 = resolve; }),
    );
    vi.mocked(fake.api.detach).mockImplementationOnce(
      () => new Promise<void>((_, reject) => { rejectCleanupDetach176 = reject; }),
    );
    vi.mocked(fake.api.getTargets).mockImplementationOnce(
      () => new Promise<chrome.debugger.TargetInfo[]>((resolve) => { resolveCleanupTargets176 = resolve; }),
    );
    const pending176 = transport.attach(176);
    await vi.waitFor(() => expect(resolveAttach176).toBeDefined());
    transport.invalidatePendingAttaches();
    resolveAttach176();
    await vi.waitFor(() => expect(rejectCleanupDetach176).toBeDefined());
    rejectCleanupDetach176(new Error("cleanup detach failed"));
    await vi.waitFor(() => expect(resolveCleanupTargets176).toBeDefined());
    transport.clearLocalAttachment(176);
    resolveCleanupTargets176([
      { id: "t176", tabId: 176, type: "page", attached: true, title: "", url: "", faviconUrl: "" },
    ]);
    await expect(pending176).rejects.toThrow();
    expect(transport.getDetachState(176)).toBe("detached");
    await transport.attach(176);
    expect(transport.isAttached(176)).toBe(true);
    transport.dispose();
  });
});
