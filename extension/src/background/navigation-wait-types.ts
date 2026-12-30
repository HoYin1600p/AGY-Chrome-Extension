import type { ErrorCode, LoadState, NavigateAction } from "../shared/generated/protocol.js";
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

export function urlsMatch(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

export function isTopFrameNavEvent(
  details: { tabId: number; frameId: number },
  tabId: number,
): boolean {
  return details.tabId === tabId && details.frameId === 0;
}

export function makeNavError(
  code: ErrorCode,
  message: string,
  stage: "not_started" | "unknown" = "unknown",
): PolicyError {
  return new PolicyError(makeProtocolError(code, message, stage, false));
}

export function hasAnyNavListener(events: NavigationWaitEvents): boolean {
  return Boolean(
    events.onUpdated ||
      events.onBeforeNavigate ||
      events.onCommitted ||
      events.onReferenceFragmentUpdated ||
      events.onHistoryStateUpdated ||
      events.onErrorOccurred,
  );
}

export function validateWaitUntil(waitUntil: LoadState | null | undefined): "commit" | "load" {
  if (waitUntil === undefined || waitUntil === null || waitUntil === "load") {
    return "load";
  }
  if (waitUntil === "commit") {
    return "commit";
  }
  throw makeNavError(
    "INVALID_PARAMS",
    `Unsupported waitUntil mode "${waitUntil}" (supported: "commit", "load").`,
    "not_started",
  );
}
