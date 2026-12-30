// Top-frame telemetry allowlist tracking and CDP/tab/navigation/download event wiring.

import { sanitizeOutgoingString } from "../shared/metadata.js";
import type { ApprovalStore } from "./approval-store.js";
import type { AttachmentCoordinator } from "./attachment-coordinator.js";
import type { CdpSessionTracker } from "./cdp-session-tracker.js";
import type { ConsoleBuffer } from "./console-buffer.js";
import type { DebuggerTransport } from "./debugger-transport.js";
import type { DownloadTracker } from "./download-tracker.js";
import type { IdleDetachController } from "./idle-detach-controller.js";
import type { M1Handlers } from "./m1-handlers.js";
import type { MinPolicy } from "./min-policy.js";
import type { NativeBridge } from "./native-bridge.js";
import type { NetworkBuffer } from "./network-buffer.js";
import type { SettingsStore } from "./settings-store.js";
import type { TargetResolver } from "./target-resolver.js";
import {
  type HumanHandoffManager,
  broadcastUiStateChanged,
  reportSendFailure,
} from "./sw-types.js";

export interface TopFrameTracker {
  updateTopFrameCommitState: (tabId: number, url: string, frameId?: string) => void;
  recomputeDeniedTopFrameTabs: () => void;
  isTelemetryFrameAllowed: (tabId: number, frameId: string) => boolean;
  getTelemetryRootFrameId: (tabId: number) => string | undefined;
  clearTab: (tabId: number) => void;
}

/**
 * Tracks the latest committed top-level frame ID and URL per tab so load-time
 * console/network events emitted immediately after `targetResolver.onDocumentNavigated`
 * (before the next snapshot refreshes `framesById`) remain policy-checked dynamically
 * instead of being dropped. Unknown/child frames and missing entries ALWAYS fail closed.
 */
export function createTopFrameTracker(
  policy: MinPolicy,
  getTargetResolver: () => TargetResolver,
): TopFrameTracker {
  const lastKnownTopFrameByTab = new Map<number, { frameId?: string; url: string }>();
  // Tab-wide denial flag independent of cached CDP frameId; set whenever a top-level
  // navigation commits a blocked/empty URL and cleared when an allowed URL commits
  // or settings unblock the known top-level URL.
  const deniedTopFrameTabs = new Set<number>();

  function updateTopFrameCommitState(tabId: number, url: string, frameId?: string): void {
    const allowed = url !== "" && policy.checkUrlAllowed(url).ok;
    if (allowed) {
      deniedTopFrameTabs.delete(tabId);
    } else {
      deniedTopFrameTabs.add(tabId);
    }
    if (frameId !== undefined) {
      lastKnownTopFrameByTab.set(tabId, { frameId, url });
    } else {
      const existingTop = lastKnownTopFrameByTab.get(tabId);
      lastKnownTopFrameByTab.set(tabId, { frameId: existingTop?.frameId, url });
    }
  }

  function recomputeDeniedTopFrameTabs(): void {
    const tabIds = new Set<number>([
      ...lastKnownTopFrameByTab.keys(),
      ...deniedTopFrameTabs,
    ]);
    for (const tabId of tabIds) {
      const top = lastKnownTopFrameByTab.get(tabId);
      if (!top) {
        deniedTopFrameTabs.add(tabId);
        continue;
      }
      const allowed = top.url !== "" && policy.checkUrlAllowed(top.url).ok;
      if (allowed) {
        deniedTopFrameTabs.delete(tabId);
      } else {
        deniedTopFrameTabs.add(tabId);
      }
    }
  }

  function isTelemetryFrameAllowed(tabId: number, frameId: string): boolean {
    if (deniedTopFrameTabs.has(tabId)) {
      return false;
    }
    const top = lastKnownTopFrameByTab.get(tabId);
    if (top && (top.url === "" || !policy.checkUrlAllowed(top.url).ok)) {
      return false;
    }
    const targetResolver = getTargetResolver();
    if (targetResolver.hasFrameTree(tabId)) {
      return targetResolver.isFrameAndAncestorsAllowedById(tabId, frameId);
    }
    if (!top || !top.frameId || top.frameId !== frameId || top.url === "") {
      return false;
    }
    return policy.checkUrlAllowed(top.url).ok;
  }

  function getTelemetryRootFrameId(tabId: number): string | undefined {
    return getTargetResolver().getRootFrameId?.(tabId) ?? lastKnownTopFrameByTab.get(tabId)?.frameId;
  }

  function clearTab(tabId: number): void {
    deniedTopFrameTabs.delete(tabId);
    lastKnownTopFrameByTab.delete(tabId);
  }

  return {
    updateTopFrameCommitState,
    recomputeDeniedTopFrameTabs,
    isTelemetryFrameAllowed,
    getTelemetryRootFrameId,
    clearTab,
  };
}

export interface TabEventWiringDeps {
  policy: MinPolicy;
  approvalStore: ApprovalStore;
  debuggerTransport: DebuggerTransport;
  targetResolver: TargetResolver;
  attachmentCoordinator: AttachmentCoordinator;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  downloadTracker: DownloadTracker;
  humanHandoff: HumanHandoffManager;
  topFrameTracker: TopFrameTracker;
  bridge: NativeBridge;
  handlers: M1Handlers;
  ensureInit: () => Promise<void>;
  idleDetach?: Pick<IdleDetachController, "clear">;
}

function extractTopFrameNavigated(
  event: Parameters<Parameters<DebuggerTransport["onEvent"]>[0]>[0],
): { tabId: number; url: string; frameId?: string } | null {
  if (
    event.method !== "Page.frameNavigated" ||
    event.source.sessionId ||
    typeof event.source.tabId !== "number"
  ) {
    return null;
  }
  const params = event.params as
    | { frame?: { id?: string; parentId?: string; url?: string } }
    | undefined;
  if (!params?.frame || params.frame.parentId) {
    return null;
  }
  const url = typeof params.frame.url === "string" ? params.frame.url : "";
  const frameId =
    typeof params.frame.id === "string" && params.frame.id !== ""
      ? params.frame.id
      : undefined;
  return { tabId: event.source.tabId, url, frameId };
}

export function bindLifecycleAndSettingsListeners(deps: {
  policy: MinPolicy;
  settingsStore: SettingsStore;
  approvalStore: ApprovalStore;
  debuggerTransport: DebuggerTransport;
  targetResolver: TargetResolver;
  attachmentCoordinator: AttachmentCoordinator;
  cdpSessionTracker: CdpSessionTracker;
  consoleBuffer: ConsoleBuffer;
  networkBuffer: NetworkBuffer;
  humanHandoff: HumanHandoffManager;
  topFrameTracker: TopFrameTracker;
  emitProfileUpdated: (settings?: ReturnType<SettingsStore["get"]>) => string | null;
  onSettingsChanged?: (settings: ReturnType<SettingsStore["get"]>) => void;
}): void {
  deps.attachmentCoordinator.subscribePhysicalLifecycle?.({
    onDetach: (tabId) => {
      deps.targetResolver.onTabDetached(tabId);
      deps.cdpSessionTracker.onTabDetached(tabId);
      deps.consoleBuffer.onTabDetached(tabId);
      deps.networkBuffer.onTabDetached(tabId);
      void deps.approvalStore.invalidateForDetach(tabId, "debugger_detached").catch(() => undefined);
    },
  });

  deps.debuggerTransport.onBufferOverflow?.((tabId) => {
    if (tabId !== undefined) {
      deps.attachmentCoordinator.markUnprepared(tabId);
      return;
    }
    const seen = new Set<number>();
    for (const lease of deps.policy.listLeases()) {
      seen.add(lease.tabId);
    }
    for (const id of seen) {
      deps.attachmentCoordinator.markUnprepared(id);
    }
  });

  // React to settings updates: recompute denied tabs, invalidate stale approvals,
  // refresh frames, toggle body capture, notify host, and sync overlays.
  deps.settingsStore.subscribe((nextSettings) => {
    const rev = deps.settingsStore.getPolicyRev();
    deps.topFrameTracker.recomputeDeniedTopFrameTabs();
    void deps.approvalStore.invalidateForPolicyRev(rev, "settings_changed").catch(() => undefined);
    void deps.targetResolver.refreshFrameAllowStates(rev).catch(() => undefined);
    deps.networkBuffer.setBodiesEnabled(nextSettings.captureResponseBodies);
    deps.cdpSessionTracker.onBodyCaptureToggled();
    deps.emitProfileUpdated(nextSettings);
    deps.onSettingsChanged?.(nextSettings);
    for (const lease of deps.policy.listLeases()) {
      void deps.humanHandoff.syncOverlayForTab(lease.tabId).catch(() => undefined);
    }
    broadcastUiStateChanged();
  });
}

export function createTabEventListeners(deps: TabEventWiringDeps): {
  onTabRemoved: (tabId: number) => void;
  onWebNavigationCommitted: (
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ) => void;
  onDownloadCreated: (item: chrome.downloads.DownloadItem) => void;
  onDownloadChanged: (delta: chrome.downloads.DownloadDelta) => void;
} {
  deps.debuggerTransport.onDetach((event) => {
    if (event.tabId === undefined) return;
    const tabId = event.tabId;
    deps.idleDetach?.clear(tabId);
    deps.topFrameTracker.clearTab(tabId);
    deps.targetResolver.onTabDetached(tabId, event.attachmentGeneration);
    deps.cdpSessionTracker.onTabDetached(tabId);
    deps.consoleBuffer.onTabDetached(tabId);
    deps.networkBuffer.onTabDetached(tabId);
    void deps.ensureInit()
      .then(() => deps.approvalStore.invalidateForDetach(tabId, "debugger_detached"))
      .catch(() => undefined);

    const attachmentGeneration = event.attachmentGeneration;
    if (attachmentGeneration !== undefined) {
      void deps.ensureInit()
        .then(() =>
          deps.attachmentCoordinator.clearPersistedGeneration(tabId, attachmentGeneration),
        )
        .catch(() => undefined);
    }

    // Emit tab.detached ONLY for browser-initiated detaches (never programmatic ones).
    if (event.detachOrigin === "browser") {
      const state = deps.bridge.getState();
      if (state === "READY" || state === "RECONCILING") {
        const sent = deps.bridge.emitEvent({
          type: "tab.detached",
          tabId,
          reason: sanitizeOutgoingString(event.reason),
          attachmentGeneration: attachmentGeneration ?? null,
        });
        if (!sent) {
          reportSendFailure("tab.detached");
        }
      }
    }
  });

  deps.debuggerTransport.onEvent((event) => {
    const topNav = extractTopFrameNavigated(event);
    if (topNav) {
      deps.topFrameTracker.updateTopFrameCommitState(topNav.tabId, topNav.url, topNav.frameId);
    }

    // Forward telemetry/context/download CDP events to shared tracker & buffers.
    deps.cdpSessionTracker.onCdpEvent(event);
    deps.consoleBuffer.onCdpEvent(event);
    deps.networkBuffer.onCdpEvent(event);
    deps.downloadTracker.onCdpEvent(event);

    if (!topNav) return;
    void deps.ensureInit()
      .then(async () => {
        await deps.handlers.handleTopFrameCommitted(topNav.tabId, topNav.url, "cdp");
        if (deps.policy.getLeaseForTab(topNav.tabId)) {
          await deps.humanHandoff.syncOverlayForTab(topNav.tabId, topNav.url);
        }
      })
      .catch(() => undefined);
  });

  function onTabRemoved(tabId: number): void {
    deps.idleDetach?.clear(tabId);
    deps.topFrameTracker.clearTab(tabId);
    deps.targetResolver.onTabDetached(tabId);
    deps.debuggerTransport.clearUserDetached?.(tabId);
    deps.cdpSessionTracker.onTabClosed(tabId);
    deps.consoleBuffer.onTabClosed(tabId);
    deps.networkBuffer.onTabClosed(tabId);
    deps.downloadTracker.onTabClosed(tabId);
    void deps.ensureInit()
      .then(async () => {
        await deps.humanHandoff.onTabClosed(tabId);
        await deps.approvalStore.invalidateForTabClose(tabId, "tab_closed");
        await deps.handlers.handleTabRemoved(tabId);
      })
      .catch(() => undefined);
  }

  function onWebNavigationCommitted(
    details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
  ): void {
    if (details.frameId === 0) {
      const url = typeof details.url === "string" ? details.url : "";
      deps.topFrameTracker.updateTopFrameCommitState(details.tabId, url);
      void deps.ensureInit()
        .then(async () => {
          await deps.handlers.handleTopFrameCommitted(details.tabId, details.url, "webnav");
          if (deps.policy.getLeaseForTab(details.tabId)) {
            await deps.humanHandoff.syncOverlayForTab(details.tabId, details.url);
          }
        })
        .catch(() => undefined);
    }
  }

  function onDownloadCreated(item: chrome.downloads.DownloadItem): void {
    deps.downloadTracker.handleDownloadCreated(item);
  }

  function onDownloadChanged(delta: chrome.downloads.DownloadDelta): void {
    deps.downloadTracker.handleDownloadChanged(delta);
  }

  return {
    onTabRemoved,
    onWebNavigationCommitted,
    onDownloadCreated,
    onDownloadChanged,
  };
}
