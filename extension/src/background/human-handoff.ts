/**
 * Atomic per-tab human-handoff barrier, Chrome 154 privileged UI sender
 * verification, downgrade-only overlay sender verification, badge/notification
 * alerts, and dynamic overlay lifecycle controller.
 *
 * Strict DAG invariant: NEVER imports action-executor, tab-scheduler,
 * target-resolver, or debugger-transport (CdpPort).
 */

import {
  DEFAULT_HANDOFF_DRAIN_CEILING_MS,
  DEFAULT_HANDOFF_TIMEOUT_MS,
  HANDOFF_STORAGE_KEY,
} from "./m4-constants.js";
import type { SessionStorageLike } from "./min-policy.js";
import {
  DEFAULT_NOTIFICATION_ICON,
  clearApprovalNotification,
  notifyPendingApproval,
  refreshAttentionBadge,
  syncAllOpenOverlays,
  syncOverlayForTab,
} from "./human-handoff-alerts.js";
import { publishLinkedApprovalForOpenHandoffOp } from "./human-handoff-approval.js";
import { markDrainSettledOp } from "./human-handoff-drain.js";
import {
  onGlobalPauseOrStopOp,
  onTabClosedOp,
  requestHumanOp,
  resolveFromUiOp,
} from "./human-handoff-request.js";
import {
  ensureStoreInit,
  getOpenHandoff,
  getTabAuthorityRevision,
  getTabState,
  isAdmissionBlocked,
  isOperationAllowedDuringHandoff,
  listOpenHandoffs,
} from "./human-handoff-state.js";
import {
  defaultCreateId,
  type ActionBadgeApiLike,
  type HandoffManagerContext,
  type HumanHandoffManager,
  type HumanHandoffManagerOptions,
  type NotificationsApiLike,
} from "./human-handoff-types.js";

export type {
  ActionBadgeApiLike,
  AuthenticatedMessageResult,
  ExtendedUiMessage,
  HandoffDrainContext,
  HumanHandoffManager,
  HumanHandoffManagerOptions,
  MessageSenderLike,
  NotificationsApiLike,
  OverlayStatePayload,
  OverlaySyncController,
  OverlaySyncControllerOptions,
  PrivilegedUiContextType,
  RuntimeContextLike,
  RuntimeSenderApiLike,
  ScriptingApiLike,
  TabsMessagingApiLike,
  UiControlledTabSnapshot,
  UiStateSnapshot,
  VerifyOverlaySenderResult,
  VerifyPrivilegedUiSenderResult,
} from "./human-handoff-types.js";

export {
  DOWNGRADE_OVERLAY_MESSAGE_TYPES,
  PRIVILEGED_UI_MESSAGE_TYPES,
  authenticateIncomingMessage,
  verifyOverlaySender,
  verifyPrivilegedUiSender,
} from "./human-handoff-auth.js";

export {
  createOverlaySyncController,
  isInjectableTabUrl,
} from "./human-handoff-overlay.js";

function createHandoffContext(options: HumanHandoffManagerOptions): HandoffManagerContext {
  const chromeGlobals = (
    globalThis as {
      chrome?: {
        storage?: { session?: SessionStorageLike };
        action?: ActionBadgeApiLike;
        notifications?: NotificationsApiLike;
      };
    }
  ).chrome;

  return {
    options,
    storage: options.storage ?? chromeGlobals?.storage?.session,
    storageKey: options.storageKey ?? HANDOFF_STORAGE_KEY,
    now: options.now ?? (() => Date.now()),
    createId: options.createId ?? defaultCreateId,
    drainCeilingMs: options.drainCeilingMs ?? DEFAULT_HANDOFF_DRAIN_CEILING_MS,
    defaultTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS,
    isGloballyPaused: options.isGloballyPaused ?? (() => false),
    getPendingApprovalCount: options.getPendingApprovalCount ?? (() => 0),
    actionBadge: options.actionBadge ?? chromeGlobals?.action,
    notifications: options.notifications ?? chromeGlobals?.notifications,
    notificationIconUrl: options.notificationIconUrl ?? DEFAULT_NOTIFICATION_ICON,
    overlaySync: options.overlaySync,
    entriesByTab: new Map(),
    waitersByHandoffId: new Map(),
    listeners: new Set(),
    initPromise: null,
    initialized: false,
    persistChain: Promise.resolve(),
    pendingClears: new Map(),
    resolveChainByTab: new Map(),
    preHydrationTouchedTabs: new Set(),
  };
}

export function createHumanHandoffManager(
  options: HumanHandoffManagerOptions = {},
): HumanHandoffManager {
  const ctx = createHandoffContext(options);

  return {
    ensureInit: () => ensureStoreInit(ctx),
    getTabState: (tabId) => getTabState(ctx, tabId),
    getTabAuthorityRevision: (tabId) => getTabAuthorityRevision(ctx, tabId),
    getOpenHandoff: (tabId) => getOpenHandoff(ctx, tabId),
    listOpenHandoffs: () => listOpenHandoffs(ctx),
    isAdmissionBlocked: (tabId) => isAdmissionBlocked(ctx, tabId),
    isOperationAllowedDuringHandoff: (tabId, commandName, waitKind) =>
      isOperationAllowedDuringHandoff(ctx, tabId, commandName, waitKind),
    requestHuman: (input) => requestHumanOp(ctx, input),
    resolveFromUi: (input) => resolveFromUiOp(ctx, input),
    onTabClosed: (tabId) => onTabClosedOp(ctx, tabId),
    onGlobalPauseOrStop: (reason) => onGlobalPauseOrStopOp(ctx, reason),
    subscribe: (listener) => {
      ctx.listeners.add(listener);
      return () => {
        ctx.listeners.delete(listener);
      };
    },
    refreshAttentionBadge: () => refreshAttentionBadge(ctx),
    notifyPendingApproval: (details, isStillPending) =>
      notifyPendingApproval(ctx, details, isStillPending),
    clearApprovalNotification: (approvalId) => clearApprovalNotification(ctx, approvalId),
    markDrainSettled: (tabId, handoffId) => markDrainSettledOp(ctx, tabId, handoffId),
    publishLinkedApprovalForOpenHandoff: (tabId, handoffId, approvalId) =>
      publishLinkedApprovalForOpenHandoffOp(ctx, tabId, handoffId, approvalId),
    syncOverlayForTab: (tabId, knownUrl) => syncOverlayForTab(ctx, tabId, knownUrl),
    syncAllOpenOverlays: () => syncAllOpenOverlays(ctx),
  };
}
