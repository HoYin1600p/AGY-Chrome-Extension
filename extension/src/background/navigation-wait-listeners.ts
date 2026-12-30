import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import {
  type NavigationWaitEvents,
  type NavigationWaitOptions,
  type WebNavigationCommittedDetails,
  type WebNavigationErrorDetails,
  isTopFrameNavEvent,
  makeNavError,
  urlsMatch,
} from "./navigation-wait-types.js";

export interface NavigationListenerContext {
  readonly events: NavigationWaitEvents;
  readonly tabId: number;
  readonly waitUntil: "commit" | "load";
  readonly options: NavigationWaitOptions;
  readonly finish: (err?: Error) => void;
}

interface NavigationListenerState {
  beforeNavigateSeen: boolean;
  beforeNavigateUrl: string | null;
  ignoredAbortSeen: boolean;
  committed: boolean;
}

function isIgnorableAbortedError(
  details: WebNavigationErrorDetails,
  state: NavigationListenerState,
  options: NavigationWaitOptions,
): boolean {
  if (details.error !== "net::ERR_ABORTED") return false;
  if (details.url === undefined || state.beforeNavigateUrl === null) return false;
  if (urlsMatch(details.url, state.beforeNavigateUrl)) return false;
  if (options.action === "goto" && options.targetUrl && urlsMatch(details.url, options.targetUrl)) {
    return false;
  }
  return true;
}

export function attachNavigationListeners(ctx: NavigationListenerContext): () => void {
  const { events, tabId, waitUntil, options, finish } = ctx;
  const {
    onUpdated,
    onRemoved,
    onBeforeNavigate,
    onCommitted,
    onReferenceFragmentUpdated,
    onHistoryStateUpdated,
    onErrorOccurred,
  } = events;

  const state: NavigationListenerState = {
    beforeNavigateSeen: false,
    beforeNavigateUrl: null,
    ignoredAbortSeen: false,
    committed: !onCommitted,
  };

  const onBeforeNavigateListener = (details: WebNavigationCommittedDetails): void => {
    if (!isTopFrameNavEvent(details, tabId)) return;
    if (!state.beforeNavigateSeen) {
      state.beforeNavigateSeen = true;
      state.beforeNavigateUrl = details.url;
      return;
    }
    // Before commit, a second top-frame onBeforeNavigate for a different URL
    // supersedes this navigation. After commit, any top-frame onBeforeNavigate
    // resets commit/abort state so the new load must commit and complete.
    if (
      !state.committed &&
      state.beforeNavigateUrl !== null &&
      !urlsMatch(details.url, state.beforeNavigateUrl)
    ) {
      const displayUrl = truncateMetadata(sanitizeOutgoingString(details.url), 256).value;
      finish(
        makeNavError("CDP_COMMAND_FAILED", `Navigation superseded by navigation to ${displayUrl}.`),
      );
      return;
    }
    if (state.committed) {
      state.committed = !onCommitted;
      state.beforeNavigateUrl = details.url;
      state.ignoredAbortSeen = false;
    }
  };

  const onCommittedListener = (details: WebNavigationCommittedDetails): void => {
    if (!isTopFrameNavEvent(details, tabId)) return;
    if (onBeforeNavigate && !state.beforeNavigateSeen) return;
    state.committed = true;
    if (waitUntil === "commit") {
      finish();
    }
  };

  const onSameDocListener = (details: WebNavigationCommittedDetails): void => {
    if (!isTopFrameNavEvent(details, tabId)) return;
    if (options.action === "reload") return;
    // In "load" mode once a new document has committed, ignore same-doc
    // events (e.g. replaceState) and wait for status === "complete".
    if (onCommitted && state.committed && waitUntil === "load") return;

    if (options.action === "goto") {
      if (options.targetUrl && urlsMatch(options.targetUrl, details.url)) {
        finish();
      }
      return;
    }
    if (options.action === "back" || options.action === "forward") {
      if (!state.beforeNavigateSeen) {
        finish();
      }
      return;
    }
    finish();
  };

  const onErrorListener = (details: WebNavigationErrorDetails): void => {
    if (!isTopFrameNavEvent(details, tabId)) return;
    if (onBeforeNavigate && !state.beforeNavigateSeen) return;
    if (isIgnorableAbortedError(details, state, options)) {
      // Only arm abort-then-complete failure when the aborted URL is not
      // merely the stale prior document unloading.
      if (!options.initialUrl || !urlsMatch(details.url!, options.initialUrl)) {
        state.ignoredAbortSeen = true;
      }
      return;
    }
    finish(makeNavError("CDP_COMMAND_FAILED", `Navigation error: ${details.error}`));
  };

  const onUpdatedListener = (
    updatedTabId: number,
    changeInfo: chrome.tabs.OnUpdatedInfo,
  ): void => {
    if (updatedTabId !== tabId) return;
    if (
      !onCommitted &&
      waitUntil === "commit" &&
      (changeInfo.url || changeInfo.status === "loading")
    ) {
      finish();
      return;
    }
    if (state.ignoredAbortSeen && !state.committed && changeInfo.status === "complete") {
      finish(
        makeNavError("CDP_COMMAND_FAILED", "Navigation aborted before committing a new document."),
      );
      return;
    }
    if (state.committed && changeInfo.status === "complete") {
      finish();
    }
  };

  const onRemovedListener = (removedTabId: number): void => {
    if (removedTabId !== tabId) return;
    finish(makeNavError("TAB_NOT_FOUND", `Tab ${tabId} was closed during navigation.`));
  };

  onBeforeNavigate?.addListener(onBeforeNavigateListener);
  onCommitted?.addListener(onCommittedListener);
  onReferenceFragmentUpdated?.addListener(onSameDocListener);
  onHistoryStateUpdated?.addListener(onSameDocListener);
  onErrorOccurred?.addListener(onErrorListener);
  onUpdated?.addListener(onUpdatedListener);
  onRemoved?.addListener(onRemovedListener);

  return (): void => {
    onBeforeNavigate?.removeListener(onBeforeNavigateListener);
    onCommitted?.removeListener(onCommittedListener);
    onReferenceFragmentUpdated?.removeListener(onSameDocListener);
    onHistoryStateUpdated?.removeListener(onSameDocListener);
    onErrorOccurred?.removeListener(onErrorListener);
    onUpdated?.removeListener(onUpdatedListener);
    onRemoved?.removeListener(onRemovedListener);
  };
}
