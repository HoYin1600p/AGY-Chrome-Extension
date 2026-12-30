import type { CdpEventPayload } from "./debugger-transport.js";
import {
  type TabLifecycleState,
  failWaiters,
  finishPendingNavigation,
  settlePendingNavigation,
} from "./lifecycle-tracker-state.js";
import {
  recordBfcacheRestore,
  recordCommit,
  recordLifecycleEvent,
} from "./lifecycle-tracker-transitions.js";
import {
  type WebNavigationCommittedDetails,
  type WebNavigationErrorDetails,
  urlsMatch,
} from "./navigation-wait-types.js";

export interface LifecycleEventContext {
  readonly now: () => number;
  readonly getTab: (tabId: number) => TabLifecycleState | undefined;
  readonly getOrCreateTab: (tabId: number) => TabLifecycleState;
  readonly beginPendingNavigation: (
    tab: TabLifecycleState,
    reason?: string,
    targetUrl?: string,
    replacePendingUrl?: boolean,
  ) => number;
  readonly removeAndFailTab: (tabId: number) => void;
}

function isTopFrameCdpEvent(
  tab: TabLifecycleState,
  source: chrome.debugger.DebuggerSession,
  frameId: string | undefined,
): boolean {
  if (source.sessionId) return false;
  return tab.topFrameId === undefined || frameId === undefined || frameId === tab.topFrameId;
}

function readOptionalString(
  obj: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const val = obj?.[key];
  return typeof val === "string" ? val : undefined;
}

function handleFrameNavigated(
  ctx: LifecycleEventContext,
  tabId: number,
  params: Record<string, unknown> | undefined,
): void {
  const frame =
    params?.frame && typeof params.frame === "object"
      ? (params.frame as Record<string, unknown>)
      : undefined;
  if (!frame) return;
  const parentId = readOptionalString(frame, "parentId");
  if (parentId && parentId.length > 0) return;
  const tab = ctx.getOrCreateTab(tabId);
  const frameId = readOptionalString(frame, "id");
  if (frameId !== undefined) {
    tab.topFrameId = frameId;
  }
  const loaderId = readOptionalString(frame, "loaderId");
  if (params?.type === "BackForwardCacheRestore") {
    recordBfcacheRestore(tab, ctx.now(), loaderId);
  } else {
    recordCommit(tab, ctx.now(), loaderId);
  }
}

function handleCdpLifecycleEvent(
  ctx: LifecycleEventContext,
  event: CdpEventPayload,
  tabId: number,
  params: Record<string, unknown> | undefined,
): void {
  const name = readOptionalString(params, "name");
  if (!name) return;
  const tab = ctx.getOrCreateTab(tabId);
  // Do NOT latch topFrameId from an unverified Page.lifecycleEvent (dt=0
  // bursts may include same-process child iframes). Require explicit
  // setTopFrameId() or authoritative top-frame Page.frameNavigated.
  if (tab.topFrameId === undefined) return;
  const frameId = readOptionalString(params, "frameId");
  if (!isTopFrameCdpEvent(tab, event.source, frameId)) return;
  recordLifecycleEvent(tab, name, ctx.now(), readOptionalString(params, "loaderId"));
}

function handleFrameStartedLoading(
  ctx: LifecycleEventContext,
  event: CdpEventPayload,
  tabId: number,
  params: Record<string, unknown> | undefined,
): void {
  const tab = ctx.getOrCreateTab(tabId);
  if (tab.topFrameId === undefined) return;
  if (!isTopFrameCdpEvent(tab, event.source, readOptionalString(params, "frameId"))) return;
  // Preserve pendingEpoch & pendingUrl when confirming an already-open pre_commit nav.
  if (tab.pendingPhase === "pre_commit") return;
  // Preserve any pendingUrl already captured by webNavigation.onBeforeNavigate.
  ctx.beginPendingNavigation(tab, "frameStartedLoading", undefined, false);
}

function handleFrameStoppedLoading(
  ctx: LifecycleEventContext,
  event: CdpEventPayload,
  tabId: number,
  params: Record<string, unknown> | undefined,
): void {
  const tab = ctx.getTab(tabId);
  if (!tab || tab.topFrameId === undefined) return;
  if (!isTopFrameCdpEvent(tab, event.source, readOptionalString(params, "frameId"))) return;
  settlePendingNavigation(tab);
}

export function createLifecycleEventHandlers(ctx: LifecycleEventContext): {
  handleCdpEvent: (event: CdpEventPayload) => void;
  handleWebNavBeforeNavigate: (details: WebNavigationCommittedDetails) => void;
  handleWebNavCommitted: (details: WebNavigationCommittedDetails) => void;
  handleWebNavError: (details: WebNavigationErrorDetails) => void;
  handleTabRemoved: (tabId: number) => void;
} {
  const handleCdpEvent = (event: CdpEventPayload): void => {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number" || event.source.sessionId) return;
    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : undefined;
    switch (event.method) {
      case "Page.frameNavigated":
        handleFrameNavigated(ctx, tabId, params);
        break;
      case "Page.lifecycleEvent":
        handleCdpLifecycleEvent(ctx, event, tabId, params);
        break;
      case "Page.frameStartedLoading":
        handleFrameStartedLoading(ctx, event, tabId, params);
        break;
      case "Page.frameStoppedLoading":
        handleFrameStoppedLoading(ctx, event, tabId, params);
        break;
      default:
        break;
    }
  };

  const handleWebNavBeforeNavigate = (details: WebNavigationCommittedDetails): void => {
    if (details.frameId !== 0) return;
    ctx.getOrCreateTab(details.tabId).pendingUrl = details.url;
  };

  const handleWebNavCommitted = (details: WebNavigationCommittedDetails): void => {
    if (details.frameId !== 0) return;
    recordCommit(ctx.getOrCreateTab(details.tabId), ctx.now());
  };

  const handleWebNavError = (details: WebNavigationErrorDetails): void => {
    if (details.frameId !== 0) return;
    const tab = ctx.getTab(details.tabId);
    if (!tab) return;
    // Ignore superseded net::ERR_ABORTED after commit, or pre_commit for a different URL.
    if (details.error === "net::ERR_ABORTED") {
      if (tab.pendingPhase === "post_commit") return;
      if (
        tab.pendingPhase === "pre_commit" &&
        details.url !== undefined &&
        tab.pendingUrl !== undefined &&
        !urlsMatch(details.url, tab.pendingUrl)
      ) {
        return;
      }
    }
    if (tab.pendingPhase !== "none") {
      finishPendingNavigation(tab);
    }
    failWaiters(tab, tab.loaderId);
  };

  const handleTabRemoved = (tabId: number): void => {
    ctx.removeAndFailTab(tabId);
  };

  return {
    handleCdpEvent,
    handleWebNavBeforeNavigate,
    handleWebNavCommitted,
    handleWebNavError,
    handleTabRemoved,
  };
}
