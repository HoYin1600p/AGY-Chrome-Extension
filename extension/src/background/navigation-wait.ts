import type { LoadState, NavigateAction } from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import { PolicyError, makeProtocolError } from "./min-policy.js";

export interface TabUpdatedEventLike {
  addListener(
    callback: (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void,
  ): void;
  removeListener(
    callback: (tabId: number, changeInfo: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void,
  ): void;
}

export interface TabRemovedEventLike {
  addListener(callback: (tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void): void;
  removeListener(callback: (tabId: number, removeInfo: chrome.tabs.OnRemovedInfo) => void): void;
}

export interface WebNavigationCommittedDetails {
  tabId: number;
  frameId: number;
  url: string;
}

export interface WebNavigationErrorDetails {
  tabId: number;
  frameId: number;
  error: string;
  url?: string;
}

export interface WebNavigationCommittedEventLike {
  addListener(callback: (details: WebNavigationCommittedDetails) => void): void;
  removeListener(callback: (details: WebNavigationCommittedDetails) => void): void;
}

export interface WebNavigationErrorEventLike {
  addListener(callback: (details: WebNavigationErrorDetails) => void): void;
  removeListener(callback: (details: WebNavigationErrorDetails) => void): void;
}

export interface NavigationWaitEvents {
  onUpdated?: TabUpdatedEventLike;
  onRemoved?: TabRemovedEventLike;
  onBeforeNavigate?: WebNavigationCommittedEventLike;
  onCommitted?: WebNavigationCommittedEventLike;
  onReferenceFragmentUpdated?: WebNavigationCommittedEventLike;
  onHistoryStateUpdated?: WebNavigationCommittedEventLike;
  onErrorOccurred?: WebNavigationErrorEventLike;
}

export const DEFAULT_NAV_DRAIN_TIMEOUT_MS = 10_000;

export interface NavigationWaitOptions {
  action?: NavigateAction;
  targetUrl?: string;
  initialUrl?: string;
  /** Bounded expiry for `settlementPromise` after caller timeout/cancellation. */
  drainTimeoutMs?: number;
}

export interface NavigationWaitHandle {
  /** Caller-facing promise (settles on nav completion, error, tab close, caller timeout, abort, or cancelCaller()). */
  promise: Promise<void>;
  /** Real navigation settlement promise: stays alive after caller timeout/abort/cancelCaller() until commit/load/error/tab-close or bounded drain expiry. */
  settlementPromise: Promise<void>;
  /** Settles the caller promise without prematurely dropping `settlementPromise` listeners. */
  cancelCaller: () => void;
  /** Fully cancels both caller and settlement listeners immediately. */
  cancel: () => void;
}

function urlsMatch(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

export function validateWaitUntil(waitUntil: LoadState | null | undefined): "commit" | "load" {
  if (waitUntil === undefined || waitUntil === null || waitUntil === "load") {
    return "load";
  }
  if (waitUntil === "commit") {
    return "commit";
  }
  throw new PolicyError(
    makeProtocolError(
      "INVALID_PARAMS",
      `Unsupported waitUntil mode "${waitUntil}" (supported: "commit", "load").`,
      "not_started",
      false,
    ),
  );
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
  const {
    onUpdated,
    onRemoved,
    onBeforeNavigate,
    onCommitted,
    onReferenceFragmentUpdated,
    onHistoryStateUpdated,
    onErrorOccurred,
  } = events;

  if (
    !onUpdated &&
    !onBeforeNavigate &&
    !onCommitted &&
    !onReferenceFragmentUpdated &&
    !onHistoryStateUpdated &&
    !onErrorOccurred
  ) {
    const resolved = Promise.resolve();
    return {
      promise: resolved,
      settlementPromise: resolved,
      cancelCaller: () => {},
      cancel: () => {},
    };
  }

  let callerSettled = false;
  let settlementSettled = false;
  let beforeNavigateSeen = false;
  let beforeNavigateUrl: string | null = null;
  let ignoredAbortSeen = false;
  let committed = !onCommitted;

  let resolveCaller!: () => void;
  let rejectCaller!: (err: Error) => void;
  let resolveSettlement!: () => void;
  let rejectSettlement!: (err: Error) => void;

  const promise = new Promise<void>((resolve, reject) => {
    resolveCaller = resolve;
    rejectCaller = reject;
  });

  const settlementPromise = new Promise<void>((resolve, reject) => {
    resolveSettlement = resolve;
    rejectSettlement = reject;
  });
  // Legacy callers only await `promise`; suppress unhandled rejections on
  // `settlementPromise` without altering rejections seen by explicit awaiters.
  void settlementPromise.catch(() => undefined);

  const drainTimeoutMs = Math.max(
    10,
    options.drainTimeoutMs ?? Math.max(timeoutMs, DEFAULT_NAV_DRAIN_TIMEOUT_MS),
  );

  let callerTimer: ReturnType<typeof setTimeout> | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  let cleanupCaller = (): void => {};
  let cleanupSettlement = (): void => {};

  const settleCaller = (err?: Error): void => {
    if (callerSettled) return;
    callerSettled = true;
    cleanupCaller();
    if (err) rejectCaller(err);
    else resolveCaller();
  };

  const settleSettlement = (err?: Error): void => {
    if (settlementSettled) return;
    settlementSettled = true;
    cleanupSettlement();
    if (err) rejectSettlement(err);
    else resolveSettlement();
  };

  const finish = (err?: Error): void => {
    settleCaller(err);
    settleSettlement(err);
  };

  const onAbort = (): void => {
    // Caller abort settles ONLY the caller promise; navigation settlement
    // listeners remain alive until commit/load/error/tab-close or drain expiry.
    settleCaller(
      signal.reason instanceof Error
        ? signal.reason
        : new PolicyError(
            makeProtocolError("CANCELLED", "Navigation cancelled.", "unknown", false),
          ),
    );
  };

  const onBeforeNavigateListener = (details: WebNavigationCommittedDetails): void => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (!beforeNavigateSeen) {
      beforeNavigateSeen = true;
      beforeNavigateUrl = details.url;
      return;
    }
    // Preserve the first top-frame beforeNavigateUrl; before commit, a second
    // top-frame onBeforeNavigate for a different URL supersedes this navigation.
    // After commit, ANY top-frame onBeforeNavigate (even same-URL reload) resets
    // commit/abort state so the new load must actually commit and complete.
    if (!committed && beforeNavigateUrl !== null && !urlsMatch(details.url, beforeNavigateUrl)) {
      const displayUrl = truncateMetadata(sanitizeOutgoingString(details.url), 256).value;
      finish(
        new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            `Navigation superseded by navigation to ${displayUrl}.`,
            "unknown",
            false,
          ),
        ),
      );
      return;
    }
    if (committed) {
      committed = !onCommitted;
      beforeNavigateUrl = details.url;
      ignoredAbortSeen = false;
    }
  };

  const onCommittedListener = (details: WebNavigationCommittedDetails): void => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (onBeforeNavigate && !beforeNavigateSeen) return;
    committed = true;
    if (waitUntil === "commit") {
      finish();
    }
  };

  const onSameDocListener = (details: WebNavigationCommittedDetails): void => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (options.action === "reload") return;
    // In "load" mode once a new document has committed, ignore same-doc
    // events (e.g. replaceState) and wait for status === "complete".
    if (onCommitted && committed && waitUntil === "load") return;

    if (options.action === "goto") {
      if (!options.targetUrl || !urlsMatch(options.targetUrl, details.url)) {
        return;
      }
      finish();
      return;
    }

    if (options.action === "back" || options.action === "forward") {
      if (!beforeNavigateSeen) {
        finish();
      }
      return;
    }

    finish();
  };

  const onErrorListener = (details: WebNavigationErrorDetails): void => {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (onBeforeNavigate && !beforeNavigateSeen) return;
    if (
      details.error === "net::ERR_ABORTED" &&
      details.url !== undefined &&
      beforeNavigateUrl !== null &&
      !urlsMatch(details.url, beforeNavigateUrl) &&
      (options.action !== "goto" ||
        !options.targetUrl ||
        !urlsMatch(details.url, options.targetUrl))
    ) {
      // Only arm the abort-then-complete failure when the aborted URL is not
      // merely the stale prior document unloading.
      if (!options.initialUrl || !urlsMatch(details.url, options.initialUrl)) {
        ignoredAbortSeen = true;
      }
      return;
    }
    finish(
      new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Navigation error: ${details.error}`,
          "unknown",
          false,
        ),
      ),
    );
  };

  const onUpdatedListener = (
    updatedTabId: number,
    changeInfo: chrome.tabs.OnUpdatedInfo,
  ): void => {
    if (updatedTabId !== tabId) return;
    if (!onCommitted && waitUntil === "commit" && (changeInfo.url || changeInfo.status === "loading")) {
      finish();
      return;
    }
    if (ignoredAbortSeen && !committed && changeInfo.status === "complete") {
      finish(
        new PolicyError(
          makeProtocolError(
            "CDP_COMMAND_FAILED",
            "Navigation aborted before committing a new document.",
            "unknown",
            false,
          ),
        ),
      );
      return;
    }
    if (committed && changeInfo.status === "complete") {
      finish();
    }
  };

  const onRemovedListener = (removedTabId: number): void => {
    if (removedTabId !== tabId) return;
    finish(
      new PolicyError(
        makeProtocolError(
          "TAB_NOT_FOUND",
          `Tab ${tabId} was closed during navigation.`,
          "unknown",
          false,
        ),
      ),
    );
  };

  callerTimer = setTimeout(() => {
    // Caller timeout settles ONLY the caller promise; navigation settlement
    // listeners stay alive until real settlement or bounded drain expiry.
    settleCaller(
      new PolicyError(
        makeProtocolError(
          "TIMEOUT",
          "Request deadline exceeded while waiting for navigation.",
          "unknown",
          false,
        ),
      ),
    );
  }, Math.max(10, timeoutMs));

  drainTimer = setTimeout(() => {
    settleSettlement(
      new PolicyError(
        makeProtocolError(
          "TIMEOUT",
          "Drain deadline exceeded while waiting for navigation settlement.",
          "unknown",
          false,
        ),
      ),
    );
  }, drainTimeoutMs);

  cleanupCaller = (): void => {
    if (callerTimer !== undefined) {
      clearTimeout(callerTimer);
      callerTimer = undefined;
    }
    signal.removeEventListener("abort", onAbort);
  };

  cleanupSettlement = (): void => {
    if (drainTimer !== undefined) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
    onBeforeNavigate?.removeListener(onBeforeNavigateListener);
    onCommitted?.removeListener(onCommittedListener);
    onReferenceFragmentUpdated?.removeListener(onSameDocListener);
    onHistoryStateUpdated?.removeListener(onSameDocListener);
    onErrorOccurred?.removeListener(onErrorListener);
    onUpdated?.removeListener(onUpdatedListener);
    onRemoved?.removeListener(onRemovedListener);
  };

  signal.addEventListener("abort", onAbort, { once: true });
  onBeforeNavigate?.addListener(onBeforeNavigateListener);
  onCommitted?.addListener(onCommittedListener);
  onReferenceFragmentUpdated?.addListener(onSameDocListener);
  onHistoryStateUpdated?.addListener(onSameDocListener);
  onErrorOccurred?.addListener(onErrorListener);
  onUpdated?.addListener(onUpdatedListener);
  onRemoved?.addListener(onRemovedListener);

  if (signal.aborted) {
    onAbort();
  }

  const cancelCaller = (): void => {
    if (callerSettled) return;
    void promise.catch(() => undefined);
    settleCaller(
      new PolicyError(
        makeProtocolError("CANCELLED", "Navigation cancelled by caller.", "unknown", false),
      ),
    );
  };

  const cancel = (): void => {
    if (callerSettled && settlementSettled) return;
    void promise.catch(() => undefined);
    void settlementPromise.catch(() => undefined);
    const err = new PolicyError(
      makeProtocolError("CANCELLED", "Navigation cancelled.", "unknown", false),
    );
    settleCaller(err);
    settleSettlement(err);
  };

  return { promise, settlementPromise, cancelCaller, cancel };
}
