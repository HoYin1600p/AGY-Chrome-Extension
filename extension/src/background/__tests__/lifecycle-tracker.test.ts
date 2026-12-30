import { afterEach, describe, expect, it, vi } from "vitest";
import type { CdpDetachListener, CdpEventListener } from "../debugger-transport.js";
import { createLifecycleTracker } from "../lifecycle-tracker.js";
import { createNavigationWait } from "../navigation-wait.js";

function createHarness() {
  let clock = 1000;
  const eventListeners = new Set<CdpEventListener>();
  const detachListeners = new Set<CdpDetachListener>();
  const committedListeners = new Set<(d: { tabId: number; frameId: number; url: string }) => void>();
  const beforeNavListeners = new Set<(d: { tabId: number; frameId: number; url: string }) => void>();
  const errorListeners = new Set<
    (d: { tabId: number; frameId: number; error: string; url?: string }) => void
  >();
  const removedListeners = new Set<(tabId: number) => void>();

  const tracker = createLifecycleTracker({
    cdp: {
      onEvent: (cb) => {
        eventListeners.add(cb);
        return () => eventListeners.delete(cb);
      },
      onDetach: (cb) => {
        detachListeners.add(cb);
        return () => detachListeners.delete(cb);
      },
    },
    webNavigation: {
      onBeforeNavigate: {
        addListener: (cb) => beforeNavListeners.add(cb),
        removeListener: (cb) => beforeNavListeners.delete(cb),
      },
      onCommitted: {
        addListener: (cb) => committedListeners.add(cb),
        removeListener: (cb) => committedListeners.delete(cb),
      },
      onErrorOccurred: {
        addListener: (cb) => errorListeners.add(cb),
        removeListener: (cb) => errorListeners.delete(cb),
      },
    },
    tabs: {
      onRemoved: {
        addListener: (cb) => removedListeners.add((tabId) => cb(tabId, { windowId: 1, isWindowClosing: false })),
        removeListener: () => removedListeners.clear(),
      },
    },
    now: () => clock,
  });

  return {
    tracker,
    advance(ms: number) {
      clock += ms;
    },
    emitCdp(
      source: chrome.debugger.DebuggerSession,
      method: string,
      params?: object,
    ) {
      for (const cb of eventListeners) cb({ source, method, params });
    },
    emitDetach(tabId: number) {
      for (const cb of detachListeners) {
        cb({
          tabId,
          source: { tabId },
          reason: "target_closed",
          detachOrigin: "browser",
          canceledByUser: false,
        });
      }
    },
    emitBeforeNavigate(tabId: number, frameId: number, url: string) {
      for (const cb of beforeNavListeners) cb({ tabId, frameId, url });
    },
    emitCommitted(tabId: number, frameId: number, url: string) {
      for (const cb of committedListeners) cb({ tabId, frameId, url });
    },
    emitError(tabId: number, frameId: number, error: string, url?: string) {
      for (const cb of errorListeners) cb({ tabId, frameId, error, url });
    },
    emitRemoved(tabId: number) {
      for (const cb of removedListeners) cb(tabId);
    },
  };
}

describe("lifecycle-tracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("maps live commit to Page.frameNavigated or webNavigation.onCommitted without lifecycleEvent(commit)", async () => {
    const h = createHarness();
    h.tracker.onTabPrepared(1, "phys-1");
    h.tracker.markPendingNavigation(1, "goto");

    const ac = new AbortController();
    const waitCommit = h.tracker.waitForLoadState(1, "commit", ac.signal);

    // Subframe navigation must be ignored.
    h.emitCdp({ tabId: 1 }, "Page.frameNavigated", {
      frame: { id: "sub", parentId: "root", loaderId: "sub-loader" },
    });
    expect(h.tracker.getCurrentLoaderId(1)).toBeNull();

    // Authoritative top-frame Page.frameNavigated satisfies commit.
    h.advance(10);
    h.emitCdp({ tabId: 1 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-1" },
    });
    await expect(waitCommit).resolves.toEqual({ satisfied: true, loaderId: "loader-1" });

    // Fresh commit via webNavigation.onCommitted on tab 2.
    h.tracker.markPendingNavigation(2, "goto");
    const waitCommit2 = h.tracker.waitForLoadState(2, "commit", ac.signal);
    h.emitCommitted(2, 1, "https://example.com/sub"); // subframe ignored
    h.advance(10);
    h.emitCommitted(2, 0, "https://example.com/");
    await expect(waitCommit2).resolves.toEqual({ satisfied: true, loaderId: null });

    h.tracker.dispose();
  });

  it("maintains unresolved-navigation fence across logical updates and clears on frameStoppedLoading/onErrorOccurred/tab close", async () => {
    const h = createHarness();
    h.tracker.setTopFrameId(3, "root");
    h.tracker.onTabPrepared(3, "phys-3");
    h.tracker.markPendingNavigation(3, "goto");
    expect(h.tracker.hasUnresolvedNavigation(3)).toBe(true);

    // Calling onTabPrepared with the same physicalAttachId preserves fence.
    h.tracker.onTabPrepared(3, "phys-3");
    expect(h.tracker.hasUnresolvedNavigation(3)).toBe(true);

    h.emitCdp({ tabId: 3 }, "Page.frameStoppedLoading", { frameId: "root" });
    expect(h.tracker.hasUnresolvedNavigation(3)).toBe(false);

    // Error clears pending navigation and resolves waiter as unsatisfied.
    h.tracker.markPendingNavigation(3, "goto");
    const ac = new AbortController();
    const waitLoad = h.tracker.waitForLoadState(3, "load", ac.signal);
    h.emitError(3, 0, "net::ERR_CONNECTION_REFUSED");
    expect(h.tracker.hasUnresolvedNavigation(3)).toBe(false);
    await expect(waitLoad).resolves.toEqual({ satisfied: false, loaderId: null });

    // Tab removal clears pending navigation and resolves waiter as unsatisfied.
    h.tracker.markPendingNavigation(3, "reload");
    const waitIdle = h.tracker.waitForLoadState(3, "network_idle", ac.signal);
    h.emitRemoved(3);
    expect(h.tracker.hasUnresolvedNavigation(3)).toBe(false);
    await expect(waitIdle).resolves.toEqual({ satisfied: false, loaderId: null });

    h.tracker.dispose();
  });

  it("never satisfies load_state from a fallback timer and tracks lifecycleEvent milestones", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.tracker.onTabPrepared(4, "phys-4");

    const ac = new AbortController();
    let settled = false;
    const waitLoad = h.tracker.waitForLoadState(4, "load", ac.signal).then((r) => {
      settled = true;
      return r;
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);

    // Child OOPIF lifecycle event must be ignored.
    h.emitCdp({ tabId: 4, sessionId: "oopif-1" }, "Page.lifecycleEvent", {
      frameId: "child",
      loaderId: "l-child",
      name: "load",
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // Top-frame identity set explicitly ignores child iframe dt=0 lifecycleEvent bursts.
    h.tracker.setTopFrameId(4, "root");
    h.emitCdp({ tabId: 4 }, "Page.lifecycleEvent", {
      frameId: "sub-same-process",
      loaderId: "l-sub",
      name: "load",
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    // Top-frame load satisfies immediately.
    h.emitCdp({ tabId: 4 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-4",
      name: "load",
    });
    await expect(waitLoad).resolves.toEqual({ satisfied: true, loaderId: "loader-4" });

    h.tracker.dispose();
  });

  it("stashes/restores prior milestones on aborted pending nav, allows post-commit DCL, and rejects retired loaders", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(5, "root");

    // Seed initial document loaded at t=1000.
    h.emitCdp({ tabId: 5 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-A" },
    });
    h.emitCdp({ tabId: 5 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-A",
      name: "load",
    });
    expect(h.tracker.getCurrentLoaderId(5)).toBe("loader-A");

    // Pending nav that aborts without a new loader restores prior milestones.
    h.advance(10);
    h.tracker.markPendingNavigation(5, "hash_goto");
    h.tracker.clearPendingNavigation(5);
    await expect(h.tracker.waitForLoadState(5, "load", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "loader-A",
    });

    // Post-commit DOMContentLoaded satisfies immediately without waiting for load.
    h.advance(10);
    h.tracker.markPendingNavigation(5, "goto");
    const waitDcl = h.tracker.waitForLoadState(5, "dom_content_loaded", ac.signal);
    h.emitCdp({ tabId: 5 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-B" },
    });
    h.advance(5);
    h.emitCdp({ tabId: 5 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-B",
      name: "DOMContentLoaded",
    });
    await expect(waitDcl).resolves.toEqual({ satisfied: true, loaderId: "loader-B" });
    expect(h.tracker.hasUnresolvedNavigation(5)).toBe(true);

    // Retired loader-A event must NOT overwrite loader-B or clear pending nav.
    h.emitCdp({ tabId: 5 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-A",
      name: "load",
    });
    expect(h.tracker.getCurrentLoaderId(5)).toBe("loader-B");
    expect(h.tracker.hasUnresolvedNavigation(5)).toBe(true);

    // Superseded net::ERR_ABORTED post-commit is ignored.
    h.emitError(5, 0, "net::ERR_ABORTED");
    expect(h.tracker.hasUnresolvedNavigation(5)).toBe(true);

    // Unverified lifecycleEvent before setTopFrameId/frameNavigated does NOT latch topFrameId.
    h.emitCdp({ tabId: 6 }, "Page.lifecycleEvent", {
      frameId: "sub-poison",
      loaderId: "sub-l",
      name: "load",
    });
    expect(h.tracker.getCurrentLoaderId(6)).toBeNull();

    h.tracker.dispose();
  });

  it("quarantines stashed-loader events during pre_commit, ignores superseded pre_commit ERR_ABORTED, and allows bfcache frameNavigated loader reuse", async () => {
    const h = createHarness();
    const ac = new AbortController();

    // frameStartedLoading / frameStoppedLoading ignored while topFrameId is unknown.
    h.emitCdp({ tabId: 7 }, "Page.frameStartedLoading", { frameId: "unknown" });
    expect(h.tracker.hasUnresolvedNavigation(7)).toBe(false);

    h.tracker.setTopFrameId(7, "root");
    h.emitCdp({ tabId: 7 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-1" },
    });
    h.emitCdp({ tabId: 7 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-1",
      name: "load",
    });

    // Start new navigation to /next (pre_commit).
    h.advance(10);
    h.tracker.markPendingNavigation(7, "goto", "https://example.com/next");
    let loadResolved = false;
    const waitNewLoad = h.tracker.waitForLoadState(7, "load", ac.signal).then((r) => {
      loadResolved = true;
      return r;
    });

    // Late load from stashed loader-1 is quarantined and MUST NOT satisfy new nav.
    h.emitCdp({ tabId: 7 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-1",
      name: "load",
    });
    await Promise.resolve();
    expect(loadResolved).toBe(false);
    expect(h.tracker.hasUnresolvedNavigation(7)).toBe(true);

    // Commit loader-2, then restore loader-1 via authoritative bfcache Page.frameNavigated.
    h.emitCdp({ tabId: 7 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-2" },
    });
    h.emitCdp({ tabId: 7 }, "Page.frameNavigated", {
      frame: { id: "root", loaderId: "loader-1" },
    });
    expect(h.tracker.getCurrentLoaderId(7)).toBe("loader-1");
    h.emitCdp({ tabId: 7 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-1",
      name: "load",
    });
    await expect(waitNewLoad).resolves.toEqual({ satisfied: true, loaderId: "loader-1" });

    // Superseded pre_commit ERR_ABORTED for a different URL is ignored.
    h.tracker.markPendingNavigation(7, "goto", "https://example.com/target");
    h.emitError(7, 0, "net::ERR_ABORTED", "https://example.com/previous");
    expect(h.tracker.hasUnresolvedNavigation(7)).toBe(true);
    // Genuine pre_commit ERR_ABORTED for the target URL clears pending state.
    h.emitError(7, 0, "net::ERR_ABORTED", "https://example.com/target");
    expect(h.tracker.hasUnresolvedNavigation(7)).toBe(false);

    h.tracker.dispose();
  });

  it("satisfies load, dom_content_loaded, and network_idle on BackForwardCacheRestore without lifecycleEvent replays", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(8, "root");

    // Document A loads completely.
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "loader-A" },
    });
    h.emitCdp({ tabId: 8 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-A",
      name: "load",
    });

    // Navigate forward to document B, which loads completely.
    h.advance(50);
    h.emitCdp({ tabId: 8 }, "Page.frameStartedLoading", { frameId: "root" });
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "loader-B" },
    });
    h.emitCdp({ tabId: 8 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-B",
      name: "load",
    });
    h.emitCdp({ tabId: 8 }, "Page.frameStoppedLoading", { frameId: "root" });

    // Back navigation triggers exact CfT 154 sequence:
    // frameStartedLoading -> frameStoppedLoading -> frameNavigated(BackForwardCacheRestore, loader-A)
    // with ZERO subsequent Page.lifecycleEvent emissions.
    // Register pre-existing waiter BEFORE restore to confirm it wakes properly.
    h.advance(100);
    h.emitCdp({ tabId: 8 }, "Page.frameStartedLoading", { frameId: "root" });
    const preWaitLoad = h.tracker.waitForLoadState(8, "load", ac.signal);
    const preWaitDcl = h.tracker.waitForLoadState(8, "dom_content_loaded", ac.signal);
    h.emitCommitted(8, 0, "https://example.com/a");
    h.emitCdp({ tabId: 8 }, "Page.frameStoppedLoading", { frameId: "root" });
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "BackForwardCacheRestore",
      frame: { id: "root", loaderId: "loader-A" },
    });

    expect(h.tracker.hasUnresolvedNavigation(8)).toBe(false);
    await expect(preWaitLoad).resolves.toEqual({ satisfied: true, loaderId: "loader-A" });
    await expect(preWaitDcl).resolves.toEqual({ satisfied: true, loaderId: "loader-A" });

    // Because loader-A NEVER previously observed networkIdle, BFCache restore MUST NOT manufacture it!
    let manufacturedIdle = false;
    const idleCheckAc = new AbortController();
    const idleCheck = h.tracker.waitForLoadState(8, "network_idle", idleCheckAc.signal).then(() => {
      manufacturedIdle = true;
    });
    await Promise.resolve();
    expect(manufacturedIdle).toBe(false);
    idleCheckAc.abort();
    await idleCheck;

    // Now observe real networkIdle on loader-A at t=1150, navigate to D, then BFCache restore loader-A:
    // prior networkIdle IS restored, and requireFreshAfter respects its original timestamp (1150)!
    h.emitCdp({ tabId: 8 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-A",
      name: "networkIdle",
    });
    h.advance(200); // t=1350
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "loader-D" },
    });
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "BackForwardCacheRestore",
      frame: { id: "root", loaderId: "loader-A" },
    });
    await expect(h.tracker.waitForLoadState(8, "network_idle", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "loader-A",
    });
    let staleFreshSatisfied = false;
    const freshAc = new AbortController();
    const freshCheck = h.tracker
      .waitForLoadState(8, "network_idle", freshAc.signal, { requireFreshAfter: 1200 })
      .then((r) => {
        if (r.satisfied) staleFreshSatisfied = true;
      });
    await Promise.resolve();
    expect(staleFreshSatisfied).toBe(false);
    freshAc.abort();
    await freshCheck;

    // Subsequent standard Navigation clears milestones cleanly and waits for real load.
    h.advance(100);
    h.tracker.markPendingNavigation(8, "goto", "https://example.com/c");
    let settledC = false;
    const waitC = h.tracker.waitForLoadState(8, "load", ac.signal).then((r) => {
      settledC = true;
      return r;
    });
    h.emitCdp({ tabId: 8 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "loader-C" },
    });
    await Promise.resolve();
    expect(settledC).toBe(false);
    h.emitCdp({ tabId: 8 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "loader-C",
      name: "load",
    });
    await expect(waitC).resolves.toEqual({ satisfied: true, loaderId: "loader-C" });

    h.tracker.dispose();
  });

  it("quarantines overlapping A->B->C loads, keeps quarantine across onCommitted, honors expectedEpoch, and updates pendingUrl unconditionally", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(9, "root");

    h.emitCdp({ tabId: 9 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "A" },
    });
    h.emitCdp({ tabId: 9 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });

    // Overlapping A -> B (post_commit) -> C (pre_commit) -> late B load quarantined!
    const epochB = h.tracker.markPendingNavigation(9, "goto", "https://example.com/b");
    h.emitCdp({ tabId: 9 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "B" },
    });
    const epochC = h.tracker.markPendingNavigation(9, "goto", "https://example.com/c");
    expect(epochC).toBeGreaterThan(epochB);

    // clearPendingNavigation with stale epochB is ignored.
    h.tracker.clearPendingNavigation(9, epochB);
    expect(h.tracker.hasUnresolvedNavigation(9)).toBe(true);

    // Late B load MUST be quarantined!
    let loadWaiterResolved = false;
    const loadWaiter = h.tracker.waitForLoadState(9, "load", ac.signal).then((r) => {
      loadWaiterResolved = true;
      return r;
    });
    h.emitCdp({ tabId: 9 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    await Promise.resolve();
    expect(loadWaiterResolved).toBe(false);
    expect(h.tracker.hasUnresolvedNavigation(9)).toBe(true);

    // webNavigation.onCommitted (without CDP loaderId) advances to post_commit
    // while keeping B quarantined until a new CDP loaderId arrives.
    h.emitCommitted(9, 0, "https://example.com/c");
    h.emitCdp({ tabId: 9 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    await Promise.resolve();
    expect(loadWaiterResolved).toBe(false);
    expect(h.tracker.hasUnresolvedNavigation(9)).toBe(true);

    // New loader C clears quarantine and completes!
    h.emitCdp({ tabId: 9 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "C" },
    });
    h.emitCdp({ tabId: 9 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "C",
      name: "load",
    });
    await expect(loadWaiter).resolves.toEqual({ satisfied: true, loaderId: "C" });
    expect(h.tracker.hasUnresolvedNavigation(9)).toBe(false);
    expect(h.tracker.getCurrentLoaderId(9)).toBe("C");

    // onBeforeNavigate updates pendingUrl unconditionally so a genuine ERR_ABORTED clears.
    h.emitBeforeNavigate(9, 0, "https://example.com/url1");
    h.emitBeforeNavigate(9, 0, "https://example.com/url2");
    h.tracker.markPendingNavigation(9, "goto");
    h.emitBeforeNavigate(9, 0, "https://example.com/url2");
    h.emitError(9, 0, "net::ERR_ABORTED", "https://example.com/url2");
    expect(h.tracker.hasUnresolvedNavigation(9)).toBe(false);
    await expect(h.tracker.waitForLoadState(9, "load", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "C",
    });

    h.tracker.dispose();
  });

  it("rolls back to B (not retired A) when C aborts, preserves pendingUrl/pendingEpoch on frameStartedLoading, keeps quarantine across frameStoppedLoading, and uses tracker-wide epochs", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(10, "root");

    // 1. A loads -> B commits (without load) -> C starts -> C aborts => rolls back to B (not A!).
    h.emitCdp({ tabId: 10 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "A" },
    });
    h.emitCdp({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });
    h.tracker.markPendingNavigation(10, "goto", "https://example.com/b");
    h.emitCdp({ tabId: 10 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "B" },
    });
    // C starts before B's load fires, then C aborts via clearPendingNavigation.
    h.tracker.markPendingNavigation(10, "goto", "https://example.com/c");
    h.tracker.clearPendingNavigation(10);
    expect(h.tracker.getCurrentLoaderId(10)).toBe("B");

    // Also test after B's load fires -> C starts -> C aborts => B's load stays restored.
    h.emitCdp({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    h.tracker.markPendingNavigation(10, "goto", "https://example.com/c2");
    h.tracker.clearPendingNavigation(10);
    expect(h.tracker.getCurrentLoaderId(10)).toBe("B");
    await expect(h.tracker.waitForLoadState(10, "load", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "B",
    });

    // 2. frameStartedLoading preserves pendingUrl & pendingEpoch on an already-open pre_commit nav.
    const epoch1 = h.tracker.markPendingNavigation(10, "goto", "https://example.com/target");
    h.emitCdp({ tabId: 10 }, "Page.frameStartedLoading", { frameId: "root" });
    // Superseded ERR_ABORTED for a different URL must STILL be ignored!
    h.emitError(10, 0, "net::ERR_ABORTED", "https://example.com/other");
    expect(h.tracker.hasUnresolvedNavigation(10)).toBe(true);
    // Original epoch1 still clears pending nav cleanly!
    h.tracker.clearPendingNavigation(10, epoch1);
    expect(h.tracker.hasUnresolvedNavigation(10)).toBe(false);

    // 3. Late prior-loader load between onCommitted -> frameStoppedLoading -> Page.frameNavigated stays quarantined.
    h.tracker.markPendingNavigation(10, "goto", "https://example.com/d");
    h.emitCommitted(10, 0, "https://example.com/d");
    h.emitCdp({ tabId: 10 }, "Page.frameStoppedLoading", { frameId: "root" });
    // Prior loader B's late load MUST be dropped (waiter stays unresolved before D arrives!).
    let dResolved = false;
    const waitD = h.tracker.waitForLoadState(10, "load", ac.signal).then((r) => {
      dResolved = true;
      return r;
    });
    h.emitCdp({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    await Promise.resolve();
    expect(dResolved).toBe(false);
    // Now real loader D commits and loads cleanly.
    h.emitCdp({ tabId: 10 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "D" },
    });
    h.emitCdp({ tabId: 10 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "D",
      name: "load",
    });
    await expect(waitD).resolves.toEqual({ satisfied: true, loaderId: "D" });
    expect(h.tracker.getCurrentLoaderId(10)).toBe("D");

    // 4. Tracker-wide monotonic epochs never reuse after physical detach + reattach.
    const preDetachEpoch = h.tracker.markPendingNavigation(10, "goto", "https://example.com/e");
    h.emitDetach(10);
    h.tracker.setTopFrameId(10, "root");
    const postReattachEpoch = h.tracker.markPendingNavigation(10, "goto", "https://example.com/f");
    expect(postReattachEpoch).toBeGreaterThan(preDetachEpoch);
    h.tracker.clearPendingNavigation(10, preDetachEpoch);
    expect(h.tracker.hasUnresolvedNavigation(10)).toBe(true);

    h.tracker.dispose();
  });

  it("R5: keeps prior-loader load quarantined across createNavigationWait(commit) + abort until replacement CDP loader arrives", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(11, "root");

    // Initial document A loads cleanly.
    h.emitCdp({ tabId: 11 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "A" },
    });
    h.emitCdp({ tabId: 11 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });

    // Real createNavigationWait(waitUntil: "commit") settling on webNavigation.onCommitted.
    const committedSet = new Set<(d: { tabId: number; frameId: number; url: string }) => void>();
    const waitHandle = createNavigationWait(
      {
        onCommitted: {
          addListener: (cb) => committedSet.add(cb),
          removeListener: (cb) => committedSet.delete(cb),
        },
      },
      11,
      "commit",
      ac.signal,
      5_000,
    );
    const epochB = h.tracker.markPendingNavigation(11, "goto", "https://example.com/b");
    for (const cb of committedSet) {
      cb({ tabId: 11, frameId: 0, url: "https://example.com/b" });
    }
    h.emitCommitted(11, 0, "https://example.com/b");
    await waitHandle.promise;
    h.tracker.clearPendingNavigation(11, epochB);

    // Late prior-loader A load BEFORE Page.frameNavigated(B) must NOT satisfy load waiter!
    let bResolved = false;
    const waitB = h.tracker.waitForLoadState(11, "load", ac.signal).then((r) => {
      bResolved = true;
      return r;
    });
    h.emitCdp({ tabId: 11 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });
    await Promise.resolve();
    expect(bResolved).toBe(false);

    // Now C starts, late A load arrives during C, C aborts, late A load arrives again -> STILL blocked!
    const epochC = h.tracker.markPendingNavigation(11, "goto", "https://example.com/c");
    h.emitCdp({ tabId: 11 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });
    h.tracker.clearPendingNavigation(11, epochC);
    h.emitCdp({ tabId: 11 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "A",
      name: "load",
    });
    await Promise.resolve();
    expect(bResolved).toBe(false);

    // Only when replacement CDP loader B commits and loads does waitForLoadState("load") resolve!
    h.emitCdp({ tabId: 11 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "B" },
    });
    h.emitCdp({ tabId: 11 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    await expect(waitB).resolves.toEqual({ satisfied: true, loaderId: "B" });

    h.tracker.dispose();
  });

  it("R6: preserves B load and networkIdle arriving while C is pending when C aborts", async () => {
    const h = createHarness();
    const ac = new AbortController();
    h.tracker.setTopFrameId(12, "root");

    h.emitCdp({ tabId: 12 }, "Page.frameNavigated", {
      type: "Navigation",
      frame: { id: "root", loaderId: "B" },
    });
    // Start C BEFORE B finishes loading or reaches networkIdle.
    const epochC = h.tracker.markPendingNavigation(12, "goto", "https://example.com/c");
    // B's load AND networkIdle arrive while C is pending -> updated in stashed B snapshot!
    h.emitCdp({ tabId: 12 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "load",
    });
    h.emitCdp({ tabId: 12 }, "Page.lifecycleEvent", {
      frameId: "root",
      loaderId: "B",
      name: "networkIdle",
    });
    // C aborts -> rollback restores B WITH both load and networkIdle!
    h.tracker.clearPendingNavigation(12, epochC);
    await expect(h.tracker.waitForLoadState(12, "load", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "B",
    });
    await expect(h.tracker.waitForLoadState(12, "network_idle", ac.signal)).resolves.toEqual({
      satisfied: true,
      loaderId: "B",
    });

    h.tracker.dispose();
  });
});
