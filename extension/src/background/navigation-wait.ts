import { attachNavigationListeners } from "./navigation-wait-listeners.js";
import {
  DEFAULT_NAV_DRAIN_TIMEOUT_MS,
  type NavigationWaitEvents,
  type NavigationWaitHandle,
  type NavigationWaitOptions,
  hasAnyNavListener,
  makeNavError,
} from "./navigation-wait-types.js";

export {
  DEFAULT_NAV_DRAIN_TIMEOUT_MS,
  type NavigationWaitEvents,
  type NavigationWaitHandle,
  type NavigationWaitOptions,
  type TabRemovedEventLike,
  type TabUpdatedEventLike,
  type WebNavigationCommittedDetails,
  type WebNavigationCommittedEventLike,
  type WebNavigationErrorDetails,
  type WebNavigationErrorEventLike,
  validateWaitUntil,
} from "./navigation-wait-types.js";

interface DeferredSettlement {
  readonly promise: Promise<void>;
  readonly isSettled: () => boolean;
  readonly settle: (err?: Error) => void;
}

function createDeferredSettlement(onSettle: () => void): DeferredSettlement {
  let settled = false;
  let resolveFn!: () => void;
  let rejectFn!: (err: Error) => void;
  const promise = new Promise<void>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return {
    promise,
    isSettled: () => settled,
    settle: (err?: Error): void => {
      if (settled) return;
      settled = true;
      onSettle();
      if (err) rejectFn(err);
      else resolveFn();
    },
  };
}

/**
 * Registers `webNavigation` lifecycle listeners (when available),
 * `tabs.onUpdated`, and `tabs.onRemoved` before triggering navigation and
 * returns a cancellable handle.
 *
 * - Ignores `onErrorOccurred` until top-frame `onBeforeNavigate` fires (when
 *   `onBeforeNavigate` is wired) so superseded prior-load `net::ERR_ABORTED`
 *   events never fail a new navigation.
 * - Ignores stale `status === "complete"` events from the prior document until
 *   top-frame `onCommitted` fires.
 * - Attributes same-document `onReferenceFragmentUpdated` /
 *   `onHistoryStateUpdated` strictly by `action`, `targetUrl`, and commit phase.
 */
export function createNavigationWait(
  events: NavigationWaitEvents,
  tabId: number,
  waitUntil: "commit" | "load",
  signal: AbortSignal,
  timeoutMs: number,
  options: NavigationWaitOptions = {},
): NavigationWaitHandle {
  if (!hasAnyNavListener(events)) {
    const resolved = Promise.resolve();
    return {
      promise: resolved,
      settlementPromise: resolved,
      cancelCaller: () => {},
      cancel: () => {},
    };
  }

  let callerTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let removeListeners = (): void => {};

  const onAbort = (): void => {
    // Caller abort settles ONLY the caller promise; navigation settlement
    // listeners remain alive until commit/load/error/tab-close or drain expiry.
    caller.settle(
      signal.reason instanceof Error
        ? signal.reason
        : makeNavError("CANCELLED", "Navigation cancelled."),
    );
  };

  const caller = createDeferredSettlement(() => {
    if (callerTimer !== undefined) {
      clearTimeout(callerTimer);
      callerTimer = undefined;
    }
    signal.removeEventListener("abort", onAbort);
  });

  const settlement = createDeferredSettlement(() => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    removeListeners();
  });

  // Legacy callers only await `promise`; suppress unhandled rejections on
  // `settlementPromise` without altering rejections seen by explicit awaiters.
  void settlement.promise.catch(() => undefined);

  const finish = (err?: Error): void => {
    caller.settle(err);
    settlement.settle(err);
  };

  const drainTimeoutMs = Math.max(
    10,
    options.drainTimeoutMs ?? Math.max(timeoutMs, DEFAULT_NAV_DRAIN_TIMEOUT_MS),
  );

  callerTimer = setTimeout(() => {
    caller.settle(
      makeNavError("TIMEOUT", "Request deadline exceeded while waiting for navigation."),
    );
  }, Math.max(10, timeoutMs));

  drainTimer = setTimeout(() => {
    settlement.settle(
      makeNavError("TIMEOUT", "Drain deadline exceeded while waiting for navigation settlement."),
    );
  }, drainTimeoutMs);

  signal.addEventListener("abort", onAbort, { once: true });
  removeListeners = attachNavigationListeners({
    events,
    tabId,
    waitUntil,
    options,
    finish,
  });

  if (signal.aborted) {
    onAbort();
  }

  const cancelCaller = (): void => {
    if (caller.isSettled()) return;
    void caller.promise.catch(() => undefined);
    caller.settle(makeNavError("CANCELLED", "Navigation cancelled by caller."));
  };

  const cancel = (): void => {
    if (caller.isSettled() && settlement.isSettled()) return;
    void caller.promise.catch(() => undefined);
    void settlement.promise.catch(() => undefined);
    const err = makeNavError("CANCELLED", "Navigation cancelled.");
    caller.settle(err);
    settlement.settle(err);
  };

  return {
    promise: caller.promise,
    settlementPromise: settlement.promise,
    cancelCaller,
    cancel,
  };
}
