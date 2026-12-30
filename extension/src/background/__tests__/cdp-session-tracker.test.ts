import { describe, expect, it, vi } from "vitest";
import { createCdpSessionTracker } from "../cdp-session-tracker.js";
import type { CdpPort } from "../debugger-transport.js";

function makeMockCdp() {
  const sendCommand = vi.fn(
    async (
      _target: chrome.debugger.DebuggerSession,
      _method: string,
      _params?: Record<string, unknown>,
      _attGen?: string,
      _signal?: AbortSignal,
    ): Promise<unknown> => ({}),
  );
  let physId = "phys-1";
  let attGen = "1";
  return {
    sendCommand: sendCommand as unknown as CdpPort["sendCommand"],
    sendCommandMock: sendCommand,
    getAttachmentGeneration: vi.fn(() => attGen),
    getPhysicalAttachId: vi.fn(() => physId),
    setAttachment: (nextPhys: string, nextGen: string) => {
      physId = nextPhys;
      attGen = nextGen;
    },
  };
}

function emitContextCreated(
  tracker: ReturnType<typeof createCdpSessionTracker>,
  opts: {
    tabId: number;
    sessionId?: string;
    id: number;
    uniqueId: string;
    frameId: string;
    origin?: string;
    isDefault?: boolean;
    type?: string;
  },
) {
  tracker.onCdpEvent({
    source: opts.sessionId ? { tabId: opts.tabId, sessionId: opts.sessionId } : { tabId: opts.tabId },
    method: "Runtime.executionContextCreated",
    params: {
      context: {
        id: opts.id,
        uniqueId: opts.uniqueId,
        origin: opts.origin ?? "https://example.com",
        auxData: {
          isDefault: opts.isDefault ?? true,
          frameId: opts.frameId,
          ...(opts.type !== undefined ? { type: opts.type } : {}),
        },
      },
    },
  });
}

describe("CdpSessionTracker", () => {
  it("tracks default main-world contexts with exact frameId matching (no origin/top-frame fallback)", () => {
    const cdp = makeMockCdp();
    const tracker = createCdpSessionTracker({
      cdp,
      getSessionIncarnation: () => 1,
      getDocRevision: (_t, f) => (f === "child-1" ? 2 : 0),
    });
    tracker.onTabPrepared(10, "phys-1");

    // Root frame default context
    emitContextCreated(tracker, {
      tabId: 10,
      id: 1,
      uniqueId: "u-root",
      frameId: "root",
      origin: "https://example.com",
    });
    // Same-origin child iframe default context
    emitContextCreated(tracker, {
      tabId: 10,
      id: 2,
      uniqueId: "u-child",
      frameId: "child-1",
      origin: "https://example.com",
    });
    // Isolated world (must be ignored!)
    emitContextCreated(tracker, {
      tabId: 10,
      id: 3,
      uniqueId: "u-iso",
      frameId: "child-1",
      origin: "https://example.com",
      isDefault: false,
      type: "isolated",
    });

    const rootCtx = tracker.resolveDefaultContext({
      tabId: 10,
      physicalAttachId: "phys-1",
      sessionId: null,
      sessionIncarnation: 1,
      frameId: "root",
      docRevision: 0,
    });
    expect(rootCtx?.contextId).toBe(1);
    expect(rootCtx?.uniqueContextId).toBe("u-root");

    const childCtx = tracker.resolveDefaultContext({
      tabId: 10,
      physicalAttachId: "phys-1",
      sessionId: null,
      sessionIncarnation: 1,
      frameId: "child-1",
      docRevision: 2,
    });
    expect(childCtx?.contextId).toBe(2);
    expect(childCtx?.uniqueContextId).toBe("u-child");

    // Missing frame MUST NOT fall back to root frame
    expect(
      tracker.resolveDefaultContext({
        tabId: 10,
        physicalAttachId: "phys-1",
        sessionId: null,
        sessionIncarnation: 1,
        frameId: "missing-frame",
        docRevision: 0,
      }),
    ).toBeNull();

    // Wrong docRevision MUST NOT match
    expect(
      tracker.resolveDefaultContext({
        tabId: 10,
        physicalAttachId: "phys-1",
        sessionId: null,
        sessionIncarnation: 1,
        frameId: "child-1",
        docRevision: 99,
      }),
    ).toBeNull();

    // Wrong physicalAttachId MUST NOT match
    expect(
      tracker.resolveDefaultContext({
        tabId: 10,
        physicalAttachId: "phys-other",
        sessionId: null,
        sessionIncarnation: 1,
        frameId: "root",
        docRevision: 0,
      }),
    ).toBeNull();

    // Isolated world ID is never tracked
    expect(tracker.getContextByExecutionContextId(10, null, 3)).toBeNull();
  });

  it("clears contexts on executionContextDestroyed, executionContextsCleared, and Page.frameNavigated", () => {
    const cdp = makeMockCdp();
    const tracker = createCdpSessionTracker({ cdp });
    tracker.onTabPrepared(1, "phys-1");
    emitContextCreated(tracker, { tabId: 1, id: 10, uniqueId: "u10", frameId: "f1" });
    emitContextCreated(tracker, { tabId: 1, id: 11, uniqueId: "u11", frameId: "f2" });

    tracker.onCdpEvent({
      source: { tabId: 1 },
      method: "Runtime.executionContextDestroyed",
      params: { executionContextId: 10 },
    });
    expect(tracker.getContextByExecutionContextId(1, null, 10)).toBeNull();
    expect(tracker.getContextByExecutionContextId(1, null, 11)?.uniqueContextId).toBe("u11");

    tracker.onCdpEvent({
      source: { tabId: 1 },
      method: "Page.frameNavigated",
      params: { frame: { id: "f2" } },
    });
    expect(tracker.getContextByExecutionContextId(1, null, 11)).toBeNull();

    emitContextCreated(tracker, { tabId: 1, id: 12, uniqueId: "u12", frameId: "f2" });
    tracker.onCdpEvent({
      source: { tabId: 1 },
      method: "Runtime.executionContextsCleared",
    });
    expect(tracker.getContextByExecutionContextId(1, null, 12)).toBeNull();
  });

  it("runs Runtime.disable -> Runtime.enable cold-start replay across root and OOPIF child sessions", async () => {
    const cdp = makeMockCdp();
    const tracker = createCdpSessionTracker({ cdp });
    tracker.onTabPrepared(5, "phys-1");
    emitContextCreated(tracker, { tabId: 5, id: 1, uniqueId: "old-root", frameId: "root" });

    await tracker.replayRuntime(5, null);
    await tracker.replayRuntime(5, "oopif-1");

    expect(cdp.sendCommand).toHaveBeenNthCalledWith(1, { tabId: 5 }, "Runtime.disable", {}, "1", undefined);
    expect(cdp.sendCommand).toHaveBeenNthCalledWith(2, { tabId: 5 }, "Runtime.enable", {}, "1", undefined);
    expect(cdp.sendCommand).toHaveBeenNthCalledWith(
      3,
      { tabId: 5, sessionId: "oopif-1" },
      "Runtime.disable",
      {},
      "1",
      undefined,
    );
    expect(cdp.sendCommand).toHaveBeenNthCalledWith(
      4,
      { tabId: 5, sessionId: "oopif-1" },
      "Runtime.enable",
      {},
      "1",
      undefined,
    );
    expect(tracker.getContextByExecutionContextId(5, null, 1)).toBeNull();
    expect(tracker.isDomainEnabled(5, "runtime", null)).toBe(true);
    expect(tracker.isDomainEnabled(5, "runtime", "oopif-1")).toBe(true);
  });

  it("deduplicates replayed console events per session and skips messages from waiting_for_human windows", () => {
    let clockMs = 1_700_000_000_000;
    const tracker = createCdpSessionTracker({ now: () => clockMs });
    tracker.onTabPrepared(7, "phys-1");
    emitContextCreated(tracker, { tabId: 7, id: 1, uniqueId: "u-root", frameId: "root" });

    const ev = {
      source: { tabId: 7 },
      method: "Runtime.consoleAPICalled",
      params: {
        type: "log",
        executionContextId: 1,
        timestamp: 1_700_000_000_100,
        args: [{ type: "string", value: "hello" }],
      },
    };
    expect(tracker.recordAndCheckConsoleEvent(ev)).toBe(true);
    // Replayed duplicate in same session
    expect(tracker.recordAndCheckConsoleEvent(ev)).toBe(false);
    // Same content in different session is independent
    expect(
      tracker.recordAndCheckConsoleEvent({
        ...ev,
        source: { tabId: 7, sessionId: "child-s1" },
      }),
    ).toBe(true);

    // Human-control window suppresses both live and later-replayed timestamped events
    clockMs = 1_700_000_001_000;
    tracker.setHumanControlActive(7, true);
    expect(
      tracker.recordAndCheckConsoleEvent({
        source: { tabId: 7 },
        method: "Runtime.consoleAPICalled",
        params: {
          type: "log",
          executionContextId: 1,
          timestamp: 1_700_000_001_500,
          args: [{ type: "string", value: "secret-during-human" }],
        },
      }),
    ).toBe(false);

    clockMs = 1_700_000_002_000;
    tracker.setHumanControlActive(7, false);
    // Replayed message whose timestamp fell inside the human window is skipped
    expect(
      tracker.recordAndCheckConsoleEvent({
        source: { tabId: 7 },
        method: "Runtime.consoleAPICalled",
        params: {
          type: "log",
          executionContextId: 1,
          timestamp: 1_700_000_001_500,
          args: [{ type: "string", value: "secret-during-human" }],
        },
      }),
    ).toBe(false);

    // Message after human window is accepted
    expect(
      tracker.recordAndCheckConsoleEvent({
        source: { tabId: 7 },
        method: "Runtime.consoleAPICalled",
        params: {
          type: "log",
          executionContextId: 1,
          timestamp: 1_700_000_002_500,
          args: [{ type: "string", value: "after-human" }],
        },
      }),
    ).toBe(true);
  });

  it("restores human-control windows from an explicit startedAtMs and widens active windows backward", () => {
    const clockMs = 1_700_000_010_000;
    const tracker = createCdpSessionTracker({ now: () => clockMs });
    tracker.onTabPrepared(8, "phys-1");
    emitContextCreated(tracker, { tabId: 8, id: 1, uniqueId: "u-root", frameId: "root" });

    // Rehydrate active handoff that started 5s before SW restart
    const pastTs = 1_700_000_005_000;
    tracker.setHumanControlActive(8, true, pastTs);

    // Widen an already-active window even further back
    const earlierTs = 1_700_000_003_000;
    tracker.setHumanControlActive(8, true, earlierTs);

    tracker.setHumanControlActive(8, false);

    // Replayed message strictly before the window is accepted
    expect(
      tracker.recordAndCheckConsoleEvent({
        source: { tabId: 8 },
        method: "Runtime.consoleAPICalled",
        params: {
          type: "log",
          executionContextId: 1,
          timestamp: earlierTs - 1,
          args: [{ type: "string", value: "before-handoff" }],
        },
      }),
    ).toBe(true);

    // Replayed messages inside [earlierTs, now] are excluded
    for (const ts of [earlierTs, pastTs, clockMs]) {
      expect(
        tracker.recordAndCheckConsoleEvent({
          source: { tabId: 8 },
          method: "Runtime.consoleAPICalled",
          params: {
            type: "log",
            executionContextId: 1,
            timestamp: ts,
            args: [{ type: "string", value: "during-handoff" }],
          },
        }),
      ).toBe(false);
    }

    // Message after window end is accepted
    expect(
      tracker.recordAndCheckConsoleEvent({
        source: { tabId: 8 },
        method: "Runtime.consoleAPICalled",
        params: {
          type: "log",
          executionContextId: 1,
          timestamp: clockMs + 1,
          args: [{ type: "string", value: "after-handoff" }],
        },
      }),
    ).toBe(true);
  });

  it("preserves sub-millisecond fractional timestamps in console deduplication fingerprints", () => {
    const tracker = createCdpSessionTracker({ now: () => 1_700_000_000_000 });
    tracker.onTabPrepared(11, "phys-1");
    emitContextCreated(tracker, { tabId: 11, id: 1, uniqueId: "u-root", frameId: "root" });

    const first = {
      source: { tabId: 11 },
      method: "Runtime.consoleAPICalled",
      params: {
        type: "log",
        executionContextId: 1,
        timestamp: 1_700_000_000_100.12,
        args: [{ type: "string", value: "tick" }],
      },
    };
    const second = {
      source: { tabId: 11 },
      method: "Runtime.consoleAPICalled",
      params: {
        type: "log",
        executionContextId: 1,
        timestamp: 1_700_000_000_100.78,
        args: [{ type: "string", value: "tick" }],
      },
    };

    expect(tracker.recordAndCheckConsoleEvent(first)).toBe(true);
    expect(tracker.recordAndCheckConsoleEvent(second)).toBe(true);
    // Exact replay is still suppressed
    expect(tracker.recordAndCheckConsoleEvent(first)).toBe(false);
  });

  it("lazily enables Log/Network per root & child session and re-enables after reattach", async () => {
    const cdp = makeMockCdp();
    const tracker = createCdpSessionTracker({ cdp });
    tracker.onTabPrepared(9, "phys-1");

    await Promise.all([
      tracker.ensureLogEnabled(9, null),
      tracker.ensureLogEnabled(9, null),
    ]);
    await tracker.ensureNetworkEnabled(9, "child-1");

    expect(
      cdp.sendCommandMock.mock.calls.filter((c) => c[1] === "Log.enable"),
    ).toHaveLength(1);
    expect(
      cdp.sendCommandMock.mock.calls.filter((c) => c[1] === "Network.enable"),
    ).toHaveLength(1);

    // Detach and reattach with a new physicalAttachId -> desired domains re-enabled
    cdp.setAttachment("phys-2", "2");
    tracker.onTabDetached(9);
    expect(tracker.isDomainEnabled(9, "log", null)).toBe(false);

    tracker.onTabPrepared(9, "phys-2");
    await new Promise((r) => setTimeout(r, 10));

    const logCallsAfter = cdp.sendCommandMock.mock.calls.filter(
      (c) => c[1] === "Log.enable" && c[3] === "2",
    );
    const netCallsAfter = cdp.sendCommandMock.mock.calls.filter(
      (c) => c[1] === "Network.enable" && c[3] === "2",
    );
    expect(logCallsAfter).toHaveLength(1);
    expect(netCallsAfter).toHaveLength(1);
  });

  it("bumps captureRevision independently on pause, resume, body toggle, clear, lease change, and handoff", () => {
    const tracker = createCdpSessionTracker();
    tracker.onTabPrepared(1, "phys-1");
    tracker.onTabPrepared(2, "phys-2");

    const r0 = tracker.getCaptureRevision(1);
    const rPause = tracker.onPauseChanged(true);
    expect(rPause).toBeGreaterThan(r0);
    const rResume = tracker.onPauseChanged(false);
    expect(rResume).toBeGreaterThan(rPause);
    const rBody = tracker.onBodyCaptureToggled();
    expect(rBody).toBeGreaterThan(rResume);

    const t2Before = tracker.getCaptureRevision(2);
    const rClear = tracker.onBufferCleared(1);
    expect(rClear).toBeGreaterThan(rBody);
    expect(tracker.getCaptureRevision(2)).toBe(t2Before);

    const rLease = tracker.onLeaseChanged(1);
    expect(rLease).toBeGreaterThan(rClear);
    const rHandoff = tracker.onHandoffChanged(1);
    expect(rHandoff).toBeGreaterThan(rLease);
    expect(tracker.getCaptureRevision(2)).toBe(t2Before);
  });
});
