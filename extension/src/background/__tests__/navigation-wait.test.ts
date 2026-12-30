import { afterEach, describe, expect, it, vi } from "vitest";
import { createNavigationWait, validateWaitUntil } from "../navigation-wait.js";

function createFakeNavEvents() {
  const makeBus = <T extends (...args: never[]) => void>() => {
    const set = new Set<T>();
    return {
      api: {
        addListener: vi.fn((cb: T) => set.add(cb)),
        removeListener: vi.fn((cb: T) => set.delete(cb)),
      },
      emit(...args: Parameters<T>) {
        for (const cb of Array.from(set)) {
          (cb as (...a: Parameters<T>) => void)(...args);
        }
      },
      count: () => set.size,
    };
  };

  const onUpdated = makeBus<
    (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void
  >();
  const onRemoved = makeBus<(tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void>();
  const onBeforeNavigate = makeBus<
    (details: { tabId: number; frameId: number; url: string }) => void
  >();
  const onCommitted = makeBus<
    (details: { tabId: number; frameId: number; url: string }) => void
  >();
  const onErrorOccurred = makeBus<
    (details: { tabId: number; frameId: number; error: string; url?: string }) => void
  >();

  return {
    events: {
      onUpdated: onUpdated.api,
      onRemoved: onRemoved.api,
      onBeforeNavigate: onBeforeNavigate.api,
      onCommitted: onCommitted.api,
      onErrorOccurred: onErrorOccurred.api,
    },
    onUpdated,
    onRemoved,
    onBeforeNavigate,
    onCommitted,
    onErrorOccurred,
    totalListeners: () =>
      onUpdated.count() +
      onRemoved.count() +
      onBeforeNavigate.count() +
      onCommitted.count() +
      onErrorOccurred.count(),
  };
}

describe("navigation-wait", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("separates cancelCaller() from settlementPromise so listeners survive until real load", async () => {
    const fake = createFakeNavEvents();
    const ac = new AbortController();
    const handle = createNavigationWait(fake.events, 10, "load", ac.signal, 5_000, {
      action: "goto",
      targetUrl: "https://example.com/next",
      drainTimeoutMs: 5_000,
    });

    handle.cancelCaller();
    await expect(handle.promise).rejects.toThrow(/cancelled/i);
    // Listeners remain attached until real settlement.
    expect(fake.totalListeners()).toBeGreaterThan(0);

    fake.onBeforeNavigate.emit({ tabId: 10, frameId: 0, url: "https://example.com/next" });
    fake.onCommitted.emit({ tabId: 10, frameId: 0, url: "https://example.com/next" });
    fake.onUpdated.emit(10, { status: "complete" }, { id: 10 } as chrome.tabs.Tab);

    await expect(handle.settlementPromise).resolves.toBeUndefined();
    expect(fake.totalListeners()).toBe(0);
  });

  it("keeps settlementPromise alive after caller timeout until bounded drain expiry", async () => {
    vi.useFakeTimers();
    const fake = createFakeNavEvents();
    const ac = new AbortController();
    const handle = createNavigationWait(fake.events, 20, "load", ac.signal, 50, {
      action: "goto",
      targetUrl: "https://example.com/slow",
      drainTimeoutMs: 250,
    });

    const callerAssertion = expect(handle.promise).rejects.toThrow(/deadline exceeded/i);
    const settlementAssertion = expect(handle.settlementPromise).rejects.toThrow(
      /Drain deadline exceeded/i,
    );

    await vi.advanceTimersByTimeAsync(60);
    await callerAssertion;
    expect(fake.totalListeners()).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(200);
    await settlementAssertion;
    expect(fake.totalListeners()).toBe(0);
  });

  it("keeps settlementPromise alive after caller AbortSignal until tab close", async () => {
    const fake = createFakeNavEvents();
    const ac = new AbortController();
    const handle = createNavigationWait(fake.events, 30, "commit", ac.signal, 5_000, {
      drainTimeoutMs: 5_000,
    });

    ac.abort(Object.assign(new Error("caller aborted"), { name: "AbortError" }));
    await expect(handle.promise).rejects.toThrow("caller aborted");
    expect(fake.totalListeners()).toBeGreaterThan(0);

    fake.onRemoved.emit(30, { windowId: 1, isWindowClosing: false });
    await expect(handle.settlementPromise).rejects.toThrow(/closed during navigation/i);
    expect(fake.totalListeners()).toBe(0);
  });

  it("fully detaches listeners and settles BOTH promises immediately on cancel(), and supports validateWaitUntil()", async () => {
    const fake = createFakeNavEvents();
    const ac = new AbortController();
    const handle = createNavigationWait(fake.events, 40, "load", ac.signal, 5_000);
    expect(fake.totalListeners()).toBeGreaterThan(0);
    handle.cancel();
    expect(fake.totalListeners()).toBe(0);
    await expect(handle.promise).rejects.toThrow(/cancelled/i);
    await expect(handle.settlementPromise).rejects.toThrow(/cancelled/i);

    expect(validateWaitUntil(undefined)).toBe("load");
    expect(validateWaitUntil("commit")).toBe("commit");
    expect(() => validateWaitUntil("network_idle")).toThrow(/Unsupported waitUntil/i);
  });
});
