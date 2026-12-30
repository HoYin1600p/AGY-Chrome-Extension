// MV3 Service Worker entry point.
// All event listeners must be registered synchronously at top level.

import type {
  BridgeEvent,
  Settings,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import { createActionExecutor } from "./action-executor.js";
import { createActionTarget } from "./action-target.js";
import { createApprovalStore } from "./approval-store.js";
import { createAttachmentCoordinator } from "./attachment-coordinator.js";
import { CdpSessionTracker } from "./cdp-session-tracker.js";
import { ConsoleBuffer } from "./console-buffer.js";
import { DebuggerTransport } from "./debugger-transport.js";
import { createDialogCoordinator, redactDialogInfo } from "./dialog-coordinator.js";
import { DownloadTracker } from "./download-tracker.js";
import { createEvalHandler } from "./eval-handler.js";
import {
  type ExtendedUiMessage,
  type UiControlledTabSnapshot,
  type UiStateSnapshot,
  authenticateIncomingMessage,
  createHumanHandoffManager,
  createOverlaySyncController,
} from "./human-handoff.js";
import { createLifecycleTracker } from "./lifecycle-tracker.js";
import { M1Handlers } from "./m1-handlers.js";
import { APPROVAL_EXPIRY_ALARM_NAME, DEFAULT_HANDOFF_DRAIN_CEILING_MS } from "./m4-constants.js";
import { createM4Gate } from "./m4-gate.js";
import { MinPolicy, makeProtocolError } from "./min-policy.js";
import { NativeBridge } from "./native-bridge.js";
import { NetworkBuffer } from "./network-buffer.js";
import { createPolicyEngine } from "./policy-engine.js";
import { defaultRedactor } from "./redactor.js";
import { createSettingsStore } from "./settings-store.js";
import { TabScheduler } from "./tab-scheduler.js";
import { type OverlaySuppressor, TargetResolver } from "./target-resolver.js";
import { getDisplayTabUrl } from "./tab-handlers.js";
import { createUploadHandler } from "./upload-handler.js";
import { createWaitHandlers } from "./wait-handlers.js";

const EMERGENCY_STOP_COMMAND = "emergency-stop";
const LEASE_EXPIRY_ALARM_NAME = "agy_m1_lease_expiry";

// ---------------------------------------------------------------------------
// Core Policy, Settings, Approvals & Redaction Singletons
// ---------------------------------------------------------------------------

const redactor = defaultRedactor;
const policy = new MinPolicy();
const settingsStore = createSettingsStore({ storage: chrome.storage?.local });

policy.setDomainRuleChecker((parsedUrl) => settingsStore.evaluateDomainRules(parsedUrl));
policy.setExplicitBlockChecker((parsedUrl) =>
  settingsStore.isDomainExplicitlyBlocked(parsedUrl)
    ? makeProtocolError(
        "ACTION_DENIED_BY_POLICY",
        `URL origin "${parsedUrl.origin}" is blocked by domain policy.`,
        "not_started",
        false,
      )
    : null,
);

const approvalStore = createApprovalStore({
  storage: chrome.storage?.session,
  alarmsApi: chrome.alarms,
  redactor,
  getCurrentAuthorityEpoch: () => policyEngine.getGlobalAuthorityEpoch(),
});

// Single authoritative global pause/stop state owned strictly by policyEngine.
// Keep the caught sequencing tail separate from the rejecting per-transition
// promise so callers surface storage persistence failures without stalling future writes.
let pausePersistQueue: Promise<void> = Promise.resolve();
let lastAuthorityPersistTransitionSeq = -1;
let lastAuthorityPersistPromise: Promise<void> = Promise.resolve();
let suppressNextResumePersist = false;

function scheduleAuthorityPersist(
  transitionSeq: number,
  effectivePaused: boolean,
  reason: string | undefined,
): Promise<void> {
  const persist = pausePersistQueue
    .then(() => ensureAuthorityHydrated())
    .then(() => {
      if (policyEngine.getAuthorityTransitionSeq() === transitionSeq) {
        return policy.setPaused(
          effectivePaused,
          effectivePaused ? reason : undefined,
          policyEngine.getGlobalAuthorityEpoch(),
        );
      }
      return undefined;
    });
  pausePersistQueue = persist.catch(() => undefined);
  lastAuthorityPersistTransitionSeq = transitionSeq;
  lastAuthorityPersistPromise = persist;
  // Attach a catch observer so fire-and-forget emergency stop commands do not
  // emit unhandled rejections while awaited callers still observe the failure.
  void persist.catch(() => undefined);
  return persist;
}

function getAuthorityPersistPromise(transitionSeq: number): Promise<void> {
  return lastAuthorityPersistTransitionSeq === transitionSeq
    ? lastAuthorityPersistPromise
    : Promise.resolve();
}

function isEffectivelyPaused(): boolean {
  return policyEngine.isPaused() || policy.isPaused();
}

let bridgeRef: NativeBridge | null = null;
let handlersRef: M1Handlers | null = null;
let cdpSessionTrackerRef: CdpSessionTracker | null = null;
let humanHandoffRef: ReturnType<typeof createHumanHandoffManager> | null = null;

function reportSendFailure(context: string): void {
  console.warn(`[agy-chrome] failed to deliver ${context} over native bridge`);
}

function broadcastUiStateChanged(): void {
  try {
    const res = chrome.runtime?.sendMessage?.({ type: "ui.state_changed" });
    if (res && typeof (res as Promise<unknown>).catch === "function") {
      void (res as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // No Popup or Side Panel currently open.
  }
}

function emitBrokerEvent(event: BridgeEvent): void {
  // Never forward approval.updated over NMH (approvalId + operationId must not fan out to IPC).
  if (event.type === "approval.updated") {
    return;
  }
  const bridge = bridgeRef;
  if (!bridge) return;
  const state = bridge.getState();
  if (state !== "READY" && state !== "RECONCILING") return;

  // Enforce universal redaction for dialog.opened events before crossing IPC.
  const outgoing: BridgeEvent =
    event.type === "dialog.opened"
      ? {
          ...event,
          dialog: redactDialogInfo(event.dialog),
        }
      : event;

  if (!bridge.emitEvent(outgoing)) {
    reportSendFailure(outgoing.type);
  }
}

function emitProfileUpdated(settings: Settings = settingsStore.get()): string | null {
  const bridge = bridgeRef;
  if (!bridge) return null;
  const state = bridge.getState();
  if (state !== "READY" && state !== "RECONCILING") return null;
  const id = bridge.getIdentity();
  if (!id) return null;
  const seq = bridge.emitEventDetailed({
    type: "profile.updated",
    profileId: id.profileId,
    profileLabel: settings.profileLabel ?? null,
    settings,
  });
  if (seq === null) {
    reportSendFailure("profile.updated");
  }
  return seq;
}

const policyEngine = createPolicyEngine({
  settingsStore,
  onAuthorityChange: (_epoch, paused, emergencyStop, reason) => {
    const effectivePaused = paused || emergencyStop;
    cdpSessionTrackerRef?.onPauseChanged(effectivePaused);
    if (effectivePaused || !suppressNextResumePersist) {
      scheduleAuthorityPersist(
        policyEngine.getAuthorityTransitionSeq(),
        effectivePaused,
        effectivePaused
          ? (reason ?? (emergencyStop ? "emergency_stop" : "user_pause"))
          : undefined,
      );
    }
    if (effectivePaused) {
      void approvalStore.invalidateAll(reason ?? "paused_or_stopped").catch(() => undefined);
      void humanHandoffRef?.onGlobalPauseOrStop(reason).catch(() => undefined);
    } else {
      void humanHandoffRef?.syncAllOpenOverlays().catch(() => undefined);
    }
    broadcastUiStateChanged();
  },
});

function scheduleLeaseExpiryAlarm(whenMs: number): void {
  try {
    void chrome.alarms?.create?.(LEASE_EXPIRY_ALARM_NAME, {
      when: Math.max(Date.now() + 100, whenMs),
    });
  } catch {
    // Non-fatal in environments without alarms API.
  }
}

// ---------------------------------------------------------------------------
// CDP, Overlay, Target Resolution, Coordinators & Telemetry Singletons
// ---------------------------------------------------------------------------

const debuggerTransport = new DebuggerTransport();

const overlaySync = createOverlaySyncController({
  scripting: chrome.scripting,
  tabs: chrome.tabs,
  isHudEnabled: () => settingsStore.get().showTakeoverHud,
  isUrlAllowed: (url) => policy.checkUrlAllowed(url).ok,
});

let overlaySuppressSeq = 1;
const overlaySuppressor: OverlaySuppressor = {
  async acquire(tabId: number, options?: { hidePixels?: boolean; maxMs?: number }) {
    const token = `sup_${tabId}_${overlaySuppressSeq++}`;
    const hidePixels = options?.hidePixels !== false;
    const maxMs = options?.maxMs ?? 5_000;
    await overlaySync.suppress(tabId, token, maxMs, hidePixels);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      void overlaySync.restore(tabId, token).catch(() => undefined);
    };
  },
};

const targetResolver = new TargetResolver({
  policy,
  debuggerTransport,
  externalTopFrameNavigation: true,
  getPolicyRevision: () => settingsStore.getPolicyRev(),
  overlaySuppressor,
  redactor,
});

const actionTarget = createActionTarget(targetResolver, {
  overlaySuppressor,
  getDocumentGeneration: (tabId) => policy.getDocumentGeneration(tabId),
  cdp: debuggerTransport,
});

const dialogCoordinator = createDialogCoordinator({
  cdp: debuggerTransport,
  policy: {
    checkUrlAllowed: (rawUrl) => policy.checkUrlAllowed(rawUrl),
    isPaused: isEffectivelyPaused,
    getLeaseForTab: (tabId) => policy.getLeaseForTab(tabId),
  },
  storage: chrome.storage?.session,
  emitEvent: emitBrokerEvent,
  isFrameAllowed: (tabId, frameId) => {
    const rootId = targetResolver.getRootFrameId?.(tabId);
    const hasRoot = Boolean(rootId && targetResolver.getFrameEntry(tabId, rootId));
    if (!hasRoot) {
      return !targetResolver.hasProtectedFrames(tabId);
    }
    return targetResolver.isFrameAndAncestorsAllowedById(tabId, frameId);
  },
});

const lifecycleTracker = createLifecycleTracker({
  cdp: debuggerTransport,
  webNavigation: chrome.webNavigation,
  tabs: chrome.tabs,
  managedDetach: true,
});

const attachmentCoordinator = createAttachmentCoordinator({
  cdp: debuggerTransport,
  policy,
  targetResolver,
  dialogCoordinator,
  lifecycleTracker,
  isPaused: isEffectivelyPaused,
});

const cdpSessionTracker = new CdpSessionTracker({
  cdp: debuggerTransport,
  getSessionIncarnation: (tabId, sessionId) =>
    targetResolver.getSessionIncarnation(tabId, sessionId),
  getDocRevision: (tabId, frameId) => targetResolver.getChildDocRevision(tabId, frameId),
  isHumanControlActive: (tabId) => humanHandoffRef?.isAdmissionBlocked(tabId) ?? false,
});
cdpSessionTrackerRef = cdpSessionTracker;

// Tracks the latest committed top-level frame ID and URL per tab so
// load-time console/network events emitted immediately after
// `targetResolver.onDocumentNavigated` (before the next snapshot refreshes
// `framesById`) remain policy-checked dynamically instead of being dropped.
// Unknown / child frames and missing entries ALWAYS fail closed.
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
  if (targetResolver.hasFrameTree(tabId)) {
    return targetResolver.isFrameAndAncestorsAllowedById(tabId, frameId);
  }
  if (!top || !top.frameId || top.frameId !== frameId || top.url === "") {
    return false;
  }
  return policy.checkUrlAllowed(top.url).ok;
}

function getTelemetryRootFrameId(tabId: number): string | undefined {
  return targetResolver.getRootFrameId?.(tabId) ?? lastKnownTopFrameByTab.get(tabId)?.frameId;
}

const consoleBuffer = new ConsoleBuffer({
  redactor,
  storage: chrome.storage?.session,
  sessionTracker: cdpSessionTracker,
  isFrameAndAncestorsAllowedById: isTelemetryFrameAllowed,
  getRootFrameId: getTelemetryRootFrameId,
  isPaused: isEffectivelyPaused,
});

const networkBuffer = new NetworkBuffer({
  redactor,
  cdp: debuggerTransport,
  storage: chrome.storage?.session,
  sessionTracker: cdpSessionTracker,
  isFrameAndAncestorsAllowedById: isTelemetryFrameAllowed,
  getRootFrameId: getTelemetryRootFrameId,
  isPaused: isEffectivelyPaused,
  initialBodiesEnabled: false,
});

// Top-level MV3 listeners registered synchronously at bottom of index.ts forward into DownloadTracker.
const downloadTracker = new DownloadTracker({
  redactor,
  autoRegisterListeners: false,
});

let tabSchedulerRef: TabScheduler | null = null;

const humanHandoff = createHumanHandoffManager({
  storage: chrome.storage?.session,
  drainCeilingMs: DEFAULT_HANDOFF_DRAIN_CEILING_MS,
  isGloballyPaused: isEffectivelyPaused,
  getGlobalAuthorityEpoch: () => policyEngine.getGlobalAuthorityEpoch(),
  getPendingApprovalCount: () => approvalStore.listPendingForUi().length,
  overlaySync,
  onAuthorityBumped: async (tabId, authorityRevision) => {
    cdpSessionTracker.onHandoffChanged(tabId);
    consoleBuffer.setHumanControlActive(tabId, true);
    networkBuffer.setHumanControlActive(tabId, true);
    handlersRef?.abortForHandoff(tabId, "Tab paused for human handoff.");
    await approvalStore.invalidateForTab(tabId, authorityRevision, "handoff_authority_bumped");
  },
  drainTab: async (tabId) => {
    if (tabSchedulerRef) {
      await tabSchedulerRef.waitUntilHandoffDrained(tabId);
    }
  },
  createLinkedApproval: async ({
    tabId,
    clientSessionId,
    authorityRevision,
    reason,
    prompt,
    expiresAtMs,
    initialGlobalEpoch,
  }) => {
    const id = bridgeRef?.getIdentity();
    if (!id) return undefined;
    const createdAuthorityEpoch = initialGlobalEpoch ?? policyEngine.getGlobalAuthorityEpoch();
    const lease = policy.getLeaseForTab(tabId);
    let url: string;
    try {
      const tab = await chrome.tabs.get(tabId);
      url = getDisplayTabUrl(tab, "about:blank");
    } catch {
      url = "about:blank";
    }
    let origin: string;
    try {
      const parsed = new URL(url);
      origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : url;
    } catch {
      origin = url;
    }
    const grant = await approvalStore.createGrant({
      context: "normal_lane",
      binding: {
        profileId: id.profileId,
        browserSessionId: id.browserSessionId,
        clientSessionId,
        tabId,
        leaseGeneration: lease?.leaseGeneration ?? null,
        attachmentGeneration: debuggerTransport.getAttachmentGeneration(tabId) ?? null,
        topDocumentGeneration: policy.getDocumentGeneration(tabId),
        targetFrameDocumentGeneration: policy.getDocumentGeneration(tabId),
        authorityRevision,
        origins: [origin],
        commandName: "browser_request_human",
        normalizedParamsHash: `handoff:${tabId}:${authorityRevision}`,
        resolvedTargets: [],
        policyRev: settingsStore.getPolicyRev(),
      },
      humanDetails: {
        commandName: "browser_request_human",
        context: "normal_lane",
        tabId,
        origin: redactor.redactUrl(origin),
        targetOrigins: [redactor.redactUrl(origin)],
        summary: reason,
        actionDescription: prompt,
        handoffReason: reason,
        handoffPrompt: prompt,
      },
      redactedSummary: reason,
      ttlMs: Math.max(1_000, expiresAtMs - Date.now()),
      exemptFromTopFrameNavigation: true,
      unpublished: true,
      createdAuthorityEpoch,
    });
    return grant.approvalId;
  },
  onLinkedApprovalPublished: async (approvalId, _tabId, _handoffId, publishCtx) => {
    const shouldPublish = (): boolean => {
      if (policyEngine.isEmergencyStopLatched()) return false;
      if (publishCtx?.fromStartupReconcile) {
        const currentEpoch = policyEngine.getGlobalAuthorityEpoch();
        if (
          publishCtx.initialGlobalEpoch !== undefined &&
          currentEpoch !== publishCtx.initialGlobalEpoch
        ) {
          return false;
        }
        if (
          approvalStore.isGrantPublished(approvalId) &&
          approvalStore.getCreatedAuthorityEpoch(approvalId) === currentEpoch
        ) {
          return true;
        }
        if (isEffectivelyPaused()) return false;
        return true;
      }
      if (publishCtx?.initialGlobalEpoch !== undefined) {
        return policyEngine.getGlobalAuthorityEpoch() === publishCtx.initialGlobalEpoch;
      }
      return !isEffectivelyPaused();
    };
    return await approvalStore.publishGrant(approvalId, shouldPublish, () => {
      pendingSupersededInvalidationIds.add(approvalId);
    });
  },
  onLinkedApprovalRetired: async (approvalId, reason) =>
    approvalStore.invalidateGrant(approvalId, reason),
  onLinkedApprovalResolved: async (approvalId, status, note) => {
    try {
      await approvalStore.ensureInit();
      const currentStatus = await approvalStore.reconcileIfExpired(approvalId);
      if (status === "approved") {
        if (currentStatus === "approved") return true;
        if (currentStatus === "pending") {
          return (await approvalStore.approve(approvalId)) !== null;
        }
        return false;
      }
      if (currentStatus === "pending") {
        const rejected = await approvalStore.reject(approvalId, note);
        if (rejected !== null) return true;
        if (approvalStore.getStatus(approvalId) === "pending") {
          return await approvalStore.invalidateGrant(approvalId, "rejected_by_user");
        }
        return approvalStore.getStatus(approvalId) !== "approved";
      }
      return currentStatus !== "approved";
    } catch {
      return false;
    }
  },
  onLinkedApprovalRetirementFailed: async (approvalId, _tabId, _handoffId, reason) => {
    await approvalStore.invalidateGrant(approvalId, reason);
  },
});
humanHandoffRef = humanHandoff;

humanHandoff.subscribe((tabId, record) => {
  const active = record !== null;
  cdpSessionTracker.setHumanControlActive(tabId, active, record?.createdAtMs);
  cdpSessionTracker.onHandoffChanged(tabId);
  consoleBuffer.setHumanControlActive(tabId, active);
  networkBuffer.setHumanControlActive(tabId, active);
  broadcastUiStateChanged();
});

const MAX_NOTIFIED_APPROVAL_IDS = 1_000;
const notifiedApprovalIds = new Set<string>();

approvalStore.subscribe((summary) => {
  if (summary.status === "pending" && !notifiedApprovalIds.has(summary.approvalId)) {
    if (notifiedApprovalIds.size >= MAX_NOTIFIED_APPROVAL_IDS) {
      const oldest = notifiedApprovalIds.values().next().value;
      if (oldest !== undefined) {
        notifiedApprovalIds.delete(oldest);
      }
    }
    notifiedApprovalIds.add(summary.approvalId);
    const details = approvalStore.getHumanDetails(summary.approvalId);
    if (details) {
      void humanHandoff
        .notifyPendingApproval(
          details,
          () => approvalStore.getStatus(summary.approvalId) === "pending",
        )
        .catch(() => undefined);
    } else {
      void humanHandoff.refreshAttentionBadge().catch(() => undefined);
    }
  } else {
    if (summary.status !== "pending") {
      notifiedApprovalIds.delete(summary.approvalId);
      void humanHandoff.clearApprovalNotification(summary.approvalId).catch(() => undefined);
    }
    void humanHandoff.refreshAttentionBadge().catch(() => undefined);
  }
  broadcastUiStateChanged();
});

attachmentCoordinator.subscribePhysicalLifecycle?.({
  onDetach: (tabId) => {
    targetResolver.onTabDetached(tabId);
    cdpSessionTracker.onTabDetached(tabId);
    consoleBuffer.onTabDetached(tabId);
    networkBuffer.onTabDetached(tabId);
    void approvalStore.invalidateForDetach(tabId, "debugger_detached").catch(() => undefined);
  },
});

debuggerTransport.onBufferOverflow?.((tabId) => {
  if (tabId !== undefined) {
    attachmentCoordinator.markUnprepared(tabId);
    return;
  }
  const seen = new Set<number>();
  for (const lease of policy.listLeases()) {
    seen.add(lease.tabId);
  }
  for (const id of seen) {
    attachmentCoordinator.markUnprepared(id);
  }
});

const tabScheduler = new TabScheduler({
  cdp: debuggerTransport,
  attachmentCoordinator,
  dialogCoordinator,
  lifecycleTracker,
  isPaused: isEffectivelyPaused,
  isLeaseCurrent: (lease) => policy.isLeaseCurrent(policy.makeOwnershipToken(lease)),
  getDocumentGeneration: (tabId) => policy.getDocumentGeneration(tabId),
  isTabBlocked: (tabId) => humanHandoff.getTabState(tabId) === "waiting_for_human",
  isAdmissionBlocked: (tabId) => humanHandoff.isAdmissionBlocked(tabId),
  getTabAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
  getTabHumanAuthority: (tabId) => {
    if (isEffectivelyPaused()) return "paused";
    return humanHandoff.isAdmissionBlocked(tabId) ? "waiting_for_human" : "active";
  },
});
tabSchedulerRef = tabScheduler;

const actionExecutor = createActionExecutor({
  policy,
  tabsApi: chrome.tabs,
  targetResolver,
  actionTarget,
  attachmentCoordinator,
  dialogCoordinator,
  lifecycleTracker,
  scheduler: tabScheduler,
  isPaused: isEffectivelyPaused,
  getM4GateForEnv: (env) => {
    const id = bridgeRef?.getIdentity();
    if (!id) return undefined;
    return createM4Gate({
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      requester: {
        clientSessionId: env.clientSessionId,
        connectionId: env.connectionId ?? undefined,
        session: env.session ?? undefined,
      },
      approvalContinuation: env.approvalContinuation,
      policyEngine,
      approvalStore,
    });
  },
  getTabAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
  redactor,
  overlaySuppressor,
});

const uploadHandler = createUploadHandler({
  policy,
  tabsApi: chrome.tabs,
  targetResolver,
  actionTarget,
  attachmentCoordinator,
  dialogCoordinator,
  scheduler: tabScheduler,
  getStagingRoot: () => bridgeRef?.getStagingRoot() ?? null,
  getAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
  isPaused: isEffectivelyPaused,
  redactor,
});

const evalHandler = createEvalHandler({
  policy,
  redactor,
  sessionTracker: cdpSessionTracker,
  targetResolver,
  attachmentCoordinator,
  dialogCoordinator,
  scheduler: tabScheduler,
  rawCdp: debuggerTransport,
  tabsApi: chrome.tabs,
  getAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
  isPaused: isEffectivelyPaused,
});

const waitHandlers = createWaitHandlers({
  policy,
  cdp: debuggerTransport,
  tabsApi: chrome.tabs,
  webNavigationApi: chrome.webNavigation,
  targetResolver,
  actionTarget,
  attachmentCoordinator,
  dialogCoordinator,
  lifecycleTracker,
  scheduler: tabScheduler,
  approvalStore,
  downloadTracker,
  getIdentity: () => {
    const id = bridgeRef?.getIdentity();
    return {
      profileId: id?.profileId ?? "prof_pending",
      browserSessionId: id?.browserSessionId ?? "bs_pending",
    };
  },
  isPaused: isEffectivelyPaused,
  redactor,
});

// React to settings updates: recompute denied tabs, invalidate stale approvals,
// refresh frames, toggle body capture, notify host, and sync overlays.
settingsStore.subscribe((nextSettings) => {
  const rev = settingsStore.getPolicyRev();
  recomputeDeniedTopFrameTabs();
  void approvalStore.invalidateForPolicyRev(rev, "settings_changed").catch(() => undefined);
  void targetResolver.refreshFrameAllowStates(rev).catch(() => undefined);
  networkBuffer.setBodiesEnabled(nextSettings.captureResponseBodies);
  cdpSessionTracker.onBodyCaptureToggled();
  emitProfileUpdated(nextSettings);
  for (const lease of policy.listLeases()) {
    void humanHandoff.syncOverlayForTab(lease.tabId).catch(() => undefined);
  }
  broadcastUiStateChanged();
});

// ---------------------------------------------------------------------------
// Storage Isolation & Recoverable Startup Hydration
// ---------------------------------------------------------------------------

debuggerTransport.beginHydrationBuffer?.();

const pendingStartupPublishEntries = new Map<string, { tabId: number; handoffId: string }>();
const pendingStartupOrphanIds = new Set<string>();
const pendingSupersededInvalidationIds = new Set<string>();
let startupReconcileInFlight: Promise<void> | null = null;

function reconcileStartupHandoffGrants(): Promise<void> {
  if (startupReconcileInFlight) {
    return startupReconcileInFlight;
  }
  if (
    pendingStartupPublishEntries.size === 0 &&
    pendingStartupOrphanIds.size === 0 &&
    pendingSupersededInvalidationIds.size === 0
  ) {
    return Promise.resolve();
  }
  const run = (async () => {
    for (const [approvalId, entry] of Array.from(pendingStartupPublishEntries.entries())) {
      try {
        const outcome = await humanHandoff.publishLinkedApprovalForOpenHandoff(
          entry.tabId,
          entry.handoffId,
          approvalId,
        );
        if (
          outcome === "published" ||
          outcome === "expired" ||
          outcome === "unavailable" ||
          outcome === "not_open"
        ) {
          pendingStartupPublishEntries.delete(approvalId);
        }
      } catch (err) {
        console.warn(
          "[agy-chrome] startup linked handoff grant publish failed; will retry",
          err,
        );
      }
    }
    for (const approvalId of Array.from(pendingSupersededInvalidationIds)) {
      try {
        await approvalStore.invalidateGrant(approvalId, "superseded");
        pendingSupersededInvalidationIds.delete(approvalId);
      } catch (err) {
        console.warn(
          "[agy-chrome] superseded handoff grant invalidation failed; will retry",
          err,
        );
      }
    }
    if (pendingStartupOrphanIds.size > 0) {
      try {
        const currentLinkedIds = new Set<string>();
        for (const record of humanHandoff.listOpenHandoffs()) {
          if (record.approvalId) {
            currentLinkedIds.add(record.approvalId);
          }
        }
        await approvalStore.invalidateOrphanedCommandGrants(
          "browser_request_human",
          currentLinkedIds,
          "orphaned_handoff_grant",
          pendingStartupOrphanIds,
        );
        pendingStartupOrphanIds.clear();
      } catch (err) {
        console.warn(
          "[agy-chrome] orphaned handoff grant reconciliation failed; will retry",
          err,
        );
      }
    }
  })().finally(() => {
    if (startupReconcileInFlight === run) {
      startupReconcileInFlight = null;
    }
  });
  startupReconcileInFlight = run;
  return run;
}

let authorityHydratedPromise: Promise<void> | null = null;
function ensureAuthorityHydrated(): Promise<void> {
  if (!authorityHydratedPromise) {
    const attempt = (async () => {
      // Storage access isolation MUST run FIRST (fail closed if rejected).
      if (typeof chrome.storage?.local?.setAccessLevel === "function") {
        await chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      }
      if (typeof chrome.storage?.session?.setAccessLevel === "function") {
        await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
      }

      await policy.load();

      // Restore persisted pause state and monotonic authority epoch into the
      // single authoritative policyEngine without clearing a latched emergency stop
      // or overriding already-latched in-memory restrictive transitions.
      policyEngine.hydratePaused?.(
        policy.isPaused(),
        policy.isPaused() ? "persisted_pause" : undefined,
        policy.getPersistedAuthorityEpoch(),
      );
    })().catch((err: unknown) => {
      if (authorityHydratedPromise === attempt) {
        authorityHydratedPromise = null;
      }
      throw err;
    });
    authorityHydratedPromise = attempt;
  }
  return authorityHydratedPromise;
}

let initPromise: Promise<void> | null = null;
function ensureInit(): Promise<void> {
  if (!initPromise) {
    const attempt = (async () => {
      await ensureAuthorityHydrated();

      await Promise.all([
        settingsStore.ensureInit(),
        approvalStore.ensureInit(),
        humanHandoff.ensureInit(),
        consoleBuffer.ensureInit(),
        networkBuffer.ensureInit(),
        downloadTracker.ensureInit(),
        debuggerTransport.load(),
        targetResolver.load(),
        dialogCoordinator.load(),
      ]);

      // Invalidate any pending grant superseded by the restored authority epoch
      // before exposing approvals or reconciling startup handoff grants.
      await approvalStore.invalidateSupersededByAuthorityEpoch(
        policyEngine.getGlobalAuthorityEpoch(),
        "superseded_authority_epoch",
      );

      // Reconcile startup unpublished linked grants and orphaned browser_request_human grants.
      const hydratedLinkedIds = new Set<string>();
      for (const record of humanHandoff.listOpenHandoffs()) {
        if (record.approvalId) {
          hydratedLinkedIds.add(record.approvalId);
          pendingStartupPublishEntries.set(record.approvalId, {
            tabId: record.tabId,
            handoffId: record.handoffId,
          });
        }
      }
      for (const approvalId of approvalStore.listPendingIdsForCommand("browser_request_human")) {
        if (!hydratedLinkedIds.has(approvalId)) {
          pendingStartupOrphanIds.add(approvalId);
        }
      }
      await reconcileStartupHandoffGrants();

      // Restore human-control suppression windows for any open handoffs before
      // replaying buffered CDP events.
      for (const record of humanHandoff.listOpenHandoffs()) {
        cdpSessionTracker.setHumanControlActive(record.tabId, true, record.createdAtMs);
        consoleBuffer.setHumanControlActive(record.tabId, true);
        networkBuffer.setHumanControlActive(record.tabId, true);
      }

      networkBuffer.setBodiesEnabled(settingsStore.get().captureResponseBodies);
      debuggerTransport.finishHydrationBuffer?.();
    })().catch((err: unknown) => {
      if (initPromise === attempt) {
        initPromise = null;
      }
      throw err;
    });
    initPromise = attempt;
  }
  return initPromise;
}

void ensureInit().catch(() => undefined);

// ---------------------------------------------------------------------------
// Global Authority Control Helpers
// ---------------------------------------------------------------------------

async function syncAllLeasedOverlays(): Promise<void> {
  const tabIds = new Set<number>();
  for (const lease of policy.listLeases()) {
    tabIds.add(lease.tabId);
  }
  for (const open of humanHandoff.listOpenHandoffs()) {
    tabIds.add(open.tabId);
  }
  await Promise.all(
    Array.from(tabIds, (tabId) =>
      humanHandoff.syncOverlayForTab(tabId).catch(() => false),
    ),
  );
}

async function pauseGlobal(reason = "user_pause"): Promise<void> {
  await ensureAuthorityHydrated();
  policyEngine.setPaused(true, reason);
  const myTransitionSeq = policyEngine.getAuthorityTransitionSeq();
  await getAuthorityPersistPromise(myTransitionSeq);
  if (policyEngine.getAuthorityTransitionSeq() !== myTransitionSeq) return;
  const id = bridgeRef?.getIdentity();
  if (bridgeRef?.getState() === "READY" && id) {
    emitBrokerEvent({
      type: "session.paused",
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      reason,
    });
  }
  await syncAllLeasedOverlays();
  broadcastUiStateChanged();
}

function triggerEmergencyStop(reason = "emergency_stop_command"): void {
  // Latch synchronously and fan out independent parallel detaches immediately
  // without stalling on storage hydration or any single tab.
  policyEngine.triggerEmergencyStop(reason);
  handlersRef?.onEmergencyStop();
  void attachmentCoordinator.emergencyDetachAll().catch(() => undefined);
  void syncAllLeasedOverlays();
  const id = bridgeRef?.getIdentity();
  if (bridgeRef?.getState() === "READY" && id) {
    emitBrokerEvent({
      type: "session.paused",
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      reason,
    });
  }
  broadcastUiStateChanged();
}

async function resumeGlobal(
  expectedTransitionSeq: number,
): Promise<"resumed" | "already_resumed" | "superseded"> {
  await ensureAuthorityHydrated();
  if (policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
    return isEffectivelyPaused() ? "superseded" : "already_resumed";
  }
  if (!isEffectivelyPaused()) {
    return "resumed";
  }
  const persist = pausePersistQueue
    .then(() => ensureAuthorityHydrated())
    .then(async () => {
      if (policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
        return false;
      }
      const nextEpoch =
        policyEngine.isPaused() || policyEngine.isEmergencyStopLatched()
          ? policyEngine.getGlobalAuthorityEpoch() + 1
          : policyEngine.getGlobalAuthorityEpoch();
      await policy.setPaused(false, undefined, nextEpoch);
      return policyEngine.getAuthorityTransitionSeq() === expectedTransitionSeq;
    });
  pausePersistQueue = persist.then(
    () => undefined,
    () => undefined,
  );
  const committed = await persist;
  if (!committed || policyEngine.getAuthorityTransitionSeq() !== expectedTransitionSeq) {
    return isEffectivelyPaused() ? "superseded" : "already_resumed";
  }
  suppressNextResumePersist = true;
  try {
    policyEngine.resumeGlobal();
  } finally {
    suppressNextResumePersist = false;
  }
  void approvalStore
    .invalidateSupersededByAuthorityEpoch(
      policyEngine.getGlobalAuthorityEpoch(),
      "resumed_authority_epoch",
    )
    .catch(() => undefined);
  const id = bridgeRef?.getIdentity();
  if (bridgeRef?.getState() === "READY" && id) {
    emitBrokerEvent({
      type: "session.resumed",
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
    });
  }
  await syncAllLeasedOverlays();
  broadcastUiStateChanged();
  return "resumed";
}

async function buildUiStateSnapshot(): Promise<UiStateSnapshot> {
  const settings = settingsStore.get();
  const controlledTabs: UiControlledTabSnapshot[] = [];
  for (const lease of policy.listLeases()) {
    let title = "";
    let url = "about:blank";
    try {
      const tab = await chrome.tabs.get(lease.tabId);
      title = redactor.redactText(sanitizeOutgoingString(tab.title ?? ""));
      url = redactor.redactUrl(sanitizeOutgoingString(getDisplayTabUrl(tab, "about:blank")));
    } catch {
      // Tab may have closed.
    }
    const snap = tabScheduler.getRuntimeStateSnapshot(lease.tabId);
    const activeDialog = dialogCoordinator.getActiveDialog(lease.tabId);
    controlledTabs.push({
      tabId: lease.tabId,
      title,
      url,
      runtimeState: {
        ...snap.state,
        humanAuthority: isEffectivelyPaused() ? "paused" : snap.state.humanAuthority,
      },
      hasActiveDialog: Boolean(
        activeDialog &&
          (activeDialog.state === "open" ||
            activeDialog.state === "handling" ||
            activeDialog.state === "uncertain"),
      ),
      clientSessionId: lease.clientSessionId,
    });
  }

  let fileSchemeAccess: boolean | undefined;
  try {
    if (typeof chrome.extension?.isAllowedFileSchemeAccess === "function") {
      fileSchemeAccess = Boolean(await chrome.extension.isAllowedFileSchemeAccess());
    }
  } catch {
    fileSchemeAccess = undefined;
  }

  const openHandoffs = humanHandoff.listOpenHandoffs();

  return {
    connected: bridgeRef?.getState() === "READY",
    profileLabel: settings.profileLabel ?? null,
    autonomyMode: settings.autonomyMode,
    paused: isEffectivelyPaused(),
    emergencyStopLatched: policyEngine.isEmergencyStopLatched(),
    settings,
    fileSchemeAccess,
    pendingApprovals: approvalStore
      .listPendingForUi()
      .filter(
        (a) =>
          a.commandName !== "browser_request_human" ||
          openHandoffs.some((h) => h.approvalId === a.approvalId),
      ),
    openHandoffs,
    controlledTabs,
  };
}

function getLinkedApprovalApproveError(tabId: number, handoffId: string): string | null {
  const stillOpen = humanHandoff.getOpenHandoff(tabId);
  if (
    stillOpen &&
    stillOpen.handoffId === handoffId &&
    stillOpen.state === "waiting_for_human" &&
    stillOpen.approvalId
  ) {
    const grantStatus = approvalStore.getStatus(stillOpen.approvalId);
    if (grantStatus !== "pending" && grantStatus !== "approved") {
      return "The linked approval expired or was invalidated; use Reject to return control.";
    }
  }
  return null;
}

async function handlePrivilegedUiMessage(
  msg: ExtendedUiMessage,
  receivedTransitionSeq?: number,
): Promise<{ ok: boolean; state?: UiStateSnapshot; error?: string }> {
  const entryTransitionSeq = receivedTransitionSeq ?? policyEngine.getAuthorityTransitionSeq();
  const isAuthorityControlMsg =
    msg.type === "ui.pause" ||
    msg.type === "ui.resume" ||
    msg.type === "ui.emergency_stop";
  if (isAuthorityControlMsg) {
    await ensureAuthorityHydrated();
    void ensureInit().catch(() => undefined);
  } else {
    await ensureInit();
  }
  if (
    !isAuthorityControlMsg &&
    (pendingStartupPublishEntries.size > 0 ||
      pendingStartupOrphanIds.size > 0 ||
      pendingSupersededInvalidationIds.size > 0)
  ) {
    if (
      msg.type === "ui.get_state" ||
      msg.type === "ui.approve" ||
      msg.type === "ui.reject" ||
      msg.type === "ui.handoff_resolve"
    ) {
      await reconcileStartupHandoffGrants();
    } else {
      void reconcileStartupHandoffGrants();
    }
  }
  switch (msg.type) {
    case "ui.get_state":
      return { ok: true, state: await buildUiStateSnapshot() };

    case "ui.pause": {
      try {
        await pauseGlobal(msg.reason ?? "ui_pause");
        return { ok: true, state: await buildUiStateSnapshot() };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (isEffectivelyPaused()) {
          return {
            ok: false,
            error: `Paused in memory, but state could not be saved and may not survive a restart (${errMsg}).`,
            state: await buildUiStateSnapshot(),
          };
        }
        throw err;
      }
    }

    case "ui.resume": {
      try {
        const outcome = await resumeGlobal(entryTransitionSeq);
        if (outcome === "superseded") {
          return {
            ok: false,
            error: "Resume was superseded by a newer pause or emergency stop.",
            state: await buildUiStateSnapshot(),
          };
        }
        return { ok: true, state: await buildUiStateSnapshot() };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          ok: false,
          error: `Still paused: state could not be saved (${errMsg}).`,
          state: await buildUiStateSnapshot(),
        };
      }
    }

    case "ui.emergency_stop": {
      const reason = msg.reason ?? "ui_emergency_stop";
      triggerEmergencyStop(reason);
      const stopTransitionSeq = policyEngine.getAuthorityTransitionSeq();
      try {
        await getAuthorityPersistPromise(stopTransitionSeq);
        return { ok: true, state: await buildUiStateSnapshot() };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        if (policyEngine.isEmergencyStopLatched()) {
          return {
            ok: false,
            error: `Emergency stop latched in memory, but state could not be saved and may not survive a restart (${errMsg}).`,
            state: await buildUiStateSnapshot(),
          };
        }
        throw err;
      }
    }

    case "ui.approve": {
      const linked = humanHandoff
        .listOpenHandoffs()
        .find((h) => h.approvalId === msg.approvalId);
      if (linked) {
        if (linked.state !== "waiting_for_human") {
          return { ok: false, error: "Tab handoff is still draining." };
        }
        const resolved = await humanHandoff.resolveFromUi({
          tabId: linked.tabId,
          handoffId: linked.handoffId,
          status: "approved",
        });
        if (!resolved) {
          return {
            ok: false,
            error:
              getLinkedApprovalApproveError(linked.tabId, linked.handoffId) ??
              "Approval grant is no longer pending.",
          };
        }
        broadcastUiStateChanged();
        return { ok: true, state: await buildUiStateSnapshot() };
      }
      const grantDetails = approvalStore.getHumanDetails(msg.approvalId);
      if (
        grantDetails?.commandName === "browser_request_human" ||
        approvalStore.listPendingIdsForCommand("browser_request_human").includes(msg.approvalId)
      ) {
        return { ok: false, error: "Linked handoff is not ready yet." };
      }
      const approved = await approvalStore.approve(msg.approvalId);
      if (!approved) {
        return { ok: false, error: "Approval grant is no longer pending." };
      }
      broadcastUiStateChanged();
      return { ok: true, state: await buildUiStateSnapshot() };
    }

    case "ui.reject": {
      const linked = humanHandoff
        .listOpenHandoffs()
        .find((h) => h.approvalId === msg.approvalId);
      if (linked) {
        if (linked.state !== "waiting_for_human") {
          return { ok: false, error: "Tab handoff is still draining." };
        }
        const resolved = await humanHandoff.resolveFromUi({
          tabId: linked.tabId,
          handoffId: linked.handoffId,
          status: "rejected",
          note: msg.reason,
        });
        if (!resolved) {
          return { ok: false, error: "Handoff request is stale or already resolved." };
        }
        broadcastUiStateChanged();
        return { ok: true, state: await buildUiStateSnapshot() };
      }
      const grantDetails = approvalStore.getHumanDetails(msg.approvalId);
      if (
        grantDetails?.commandName === "browser_request_human" ||
        approvalStore.listPendingIdsForCommand("browser_request_human").includes(msg.approvalId)
      ) {
        return { ok: false, error: "Linked handoff is not ready yet." };
      }
      const rejected = await approvalStore.reject(msg.approvalId, msg.reason);
      if (!rejected) {
        return { ok: false, error: "Approval grant is no longer pending." };
      }
      broadcastUiStateChanged();
      return { ok: true, state: await buildUiStateSnapshot() };
    }

    case "ui.handoff_resolve": {
      const resolved = await humanHandoff.resolveFromUi({
        tabId: msg.tabId,
        handoffId: msg.handoffId,
        status: msg.status,
        note: msg.note,
      });
      if (!resolved) {
        if (msg.status === "approved") {
          const linkedErr = getLinkedApprovalApproveError(msg.tabId, msg.handoffId);
          if (linkedErr) {
            return { ok: false, error: linkedErr };
          }
        }
        return { ok: false, error: "Handoff request is stale or already resolved." };
      }
      broadcastUiStateChanged();
      return { ok: true, state: await buildUiStateSnapshot() };
    }

    case "ui.settings_update": {
      await settingsStore.update(msg.settings);
      return { ok: true, state: await buildUiStateSnapshot() };
    }

    case "ui.release_tab": {
      const lease = policy.getLeaseForTab(msg.tabId);
      if (lease) {
        handlersRef?.abortSessionRequests(lease.clientSessionId, lease.session, "released_by_user", {
          tabId: msg.tabId,
        });
        await policy.releaseTabLease(msg.tabId, lease.session, "released_by_user", lease.leaseGeneration);
        await approvalStore.invalidateForLease(msg.tabId, lease.leaseGeneration, "released_by_user");
        cdpSessionTracker.onLeaseChanged(msg.tabId);
        consoleBuffer.onLeaseChanged(msg.tabId);
        networkBuffer.onLeaseChanged(msg.tabId);
        targetResolver.onTabDetached(msg.tabId);
        const liveAttGen = debuggerTransport.getAttachmentGeneration(msg.tabId);
        await attachmentCoordinator.detachTab(msg.tabId, "released_by_user", {
          expectedLogicalGeneration: liveAttGen,
          origin: "programmatic",
        });
        const bridge = bridgeRef;
        if (bridge) {
          bridge.send({
            v: 1,
            kind: "session_closed",
            clientSessionId: lease.clientSessionId,
            session: lease.session,
            leaseGeneration: lease.leaseGeneration,
            reason: "released_by_user",
            tabIds: [msg.tabId],
          });
        }
      }
      await overlaySync.removeTab(msg.tabId);
      broadcastUiStateChanged();
      return { ok: true, state: await buildUiStateSnapshot() };
    }
  }
}

// ---------------------------------------------------------------------------
// Native Bridge & M1/M4 Handlers
// ---------------------------------------------------------------------------

const bridge = new NativeBridge({
  onReconcile: async (_helloAck, ctx) => {
    await ensureInit();
    if (!ctx.isPortCurrent()) {
      return;
    }
    // 1. Freeze leases for host restart BEFORE accepting resume claims or emitting settings.
    await handlersRef?.reconcile(true, ctx.isPortCurrent);
    if (!ctx.isPortCurrent()) {
      return;
    }
    // 2. Ordered settings-sync barrier: emit ProfileUpdated and require delivery,
    //    then await profile-correlated pong on same portGeneration BEFORE READY.
    const profileSeq = emitProfileUpdated(settingsStore.get());
    if (profileSeq === null) {
      throw new Error("Failed to emit profile.updated during reconciliation.");
    }
    await ctx.pingBarrier(profileSeq);
  },
  onEnvelope: async (env, ctx) => {
    await ensureInit();
    const response = await handlersRef?.handleEnvelope(env, {
      portGeneration: ctx.portGeneration,
      signal: ctx.signal,
    });
    if (response) {
      const sendRes = ctx.replyDetailed(response);
      if (!sendRes.ok) {
        reportSendFailure(`response:${env.kind} (${sendRes.reason})`);
        if ((env.kind === "request" || env.kind === "upload_dispatch") && sendRes.reason === "payload_too_large") {
          ctx.replyDetailed({
            v: 1,
            kind: "response",
            id: env.id,
            body: {
              status: "error",
              error: {
                code: "PAYLOAD_TOO_LARGE",
                message: "Response frame exceeded native messaging size limit.",
                outcome: "completed",
                retryable: false,
              },
            },
          });
        }
      }
    }
  },
  onDraining: () => {
    handlersRef?.abortAll("Host is draining.");
  },
  onRejectedMessage: () => {
    // Strict schema/admission rejection; do not crash the service worker.
  },
});
bridgeRef = bridge;

const handlers = new M1Handlers({
  policy,
  debuggerTransport,
  targetResolver,
  attachmentCoordinator,
  dialogCoordinator,
  lifecycleTracker,
  tabScheduler,
  actionExecutor,
  waitHandlers,
  policyEngine,
  approvalStore,
  humanHandoff,
  consoleBuffer,
  networkBuffer,
  downloadTracker,
  uploadHandler,
  evalHandler,
  redactor,
  getScreenshotDefaults: () => {
    const s = settingsStore.get();
    return {
      format: s.screenshotDefaultFormat,
      maxDimension: s.screenshotMaxDimension,
    };
  },
  overlaySuppressor,
  ensureConsoleEnabled: async (tabId, lease, signal) => {
    await consoleBuffer.ensureInit();
    await tabScheduler.raceWithDialogOpen(
      tabId,
      async (scopedCdp, opSignal) => {
        const prepared = await attachmentCoordinator.ensureFullyPrepared(
          tabId,
          lease,
          scopedCdp,
          opSignal,
        );
        const userToken = attachmentCoordinator.registerUser(tabId, "read");
        try {
          if (!targetResolver.hasFrameTree(tabId)) {
            await targetResolver.refreshFrameTreeForAction(
              tabId,
              prepared.attachmentGeneration,
              scopedCdp,
              opSignal,
            );
          }
          const sessionIds = new Set<string | null>([
            null,
            ...cdpSessionTracker.listSessionIds(tabId),
          ]);
          cdpSessionTracker.onTabPrepared(tabId, prepared.physicalAttachId);
          consoleBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
          networkBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
          await Promise.all(
            Array.from(sessionIds, async (sessionId) => {
              await Promise.all([
                cdpSessionTracker.ensureLogEnabled(tabId, sessionId, opSignal),
                cdpSessionTracker.isDomainEnabled(tabId, "runtime", sessionId)
                  ? Promise.resolve()
                  : cdpSessionTracker.replayRuntime(tabId, sessionId, opSignal),
              ]);
            }),
          );
        } finally {
          userToken.release();
        }
      },
      signal,
    );
  },
  ensureNetworkEnabled: async (tabId, lease, signal) => {
    await networkBuffer.ensureInit();
    await tabScheduler.raceWithDialogOpen(
      tabId,
      async (scopedCdp, opSignal) => {
        const prepared = await attachmentCoordinator.ensureFullyPrepared(
          tabId,
          lease,
          scopedCdp,
          opSignal,
        );
        const userToken = attachmentCoordinator.registerUser(tabId, "read");
        try {
          if (!targetResolver.hasFrameTree(tabId)) {
            await targetResolver.refreshFrameTreeForAction(
              tabId,
              prepared.attachmentGeneration,
              scopedCdp,
              opSignal,
            );
          }
          const sessionIds = new Set<string | null>([
            null,
            ...cdpSessionTracker.listSessionIds(tabId),
          ]);
          cdpSessionTracker.onTabPrepared(tabId, prepared.physicalAttachId);
          consoleBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
          networkBuffer.onTabPrepared(tabId, prepared.physicalAttachId);
          await Promise.all(
            Array.from(sessionIds, (sessionId) =>
              cdpSessionTracker.ensureNetworkEnabled(tabId, sessionId, opSignal),
            ),
          );
        } finally {
          userToken.release();
        }
      },
      signal,
    );
  },
  onTabClaimed: (tabId, url) => {
    void humanHandoff.syncOverlayForTab(tabId, url).catch(() => undefined);
    broadcastUiStateChanged();
  },
  onTabReleased: (tabId, closed) => {
    if (!closed) {
      void overlaySync.removeTab(tabId).catch(() => undefined);
    }
    broadcastUiStateChanged();
  },
  onLeaseChanged: (tabId, lease, reason, prevLeaseGeneration) => {
    if (prevLeaseGeneration !== undefined) {
      void approvalStore
        .invalidateForLease(tabId, prevLeaseGeneration, reason)
        .catch(() => undefined);
    }
    if (lease === null && reason !== "tab_closed") {
      void overlaySync.removeTab(tabId).catch(() => undefined);
    }
    cdpSessionTracker.onLeaseChanged(tabId);
    consoleBuffer.onLeaseChanged(tabId);
    networkBuffer.onLeaseChanged(tabId);
    broadcastUiStateChanged();
  },
  onLeaseExpiryScheduled: scheduleLeaseExpiryAlarm,
  onSessionDisplaced: (lease, reason) => {
    const sent = bridge.send({
      v: 1,
      kind: "session_closed",
      clientSessionId: lease.clientSessionId,
      session: lease.session,
      leaseGeneration: lease.leaseGeneration,
      reason,
      tabIds: [lease.tabId],
    });
    if (!sent) {
      reportSendFailure("session_closed");
    }
  },
  getIdentity: () => {
    const id = bridge.getIdentity();
    return {
      profileId: id?.profileId ?? "prof_pending",
      browserSessionId: id?.browserSessionId ?? "bs_pending",
      instanceId: id?.instanceId ?? "inst_pending",
      profileLabel: settingsStore.get().profileLabel ?? null,
      extensionVersion: chrome.runtime.getManifest?.().version ?? "0.1.0",
    };
  },
  getHostGeneration: () => bridge.getHostGeneration(),
  isConnected: () => bridge.getState() === "READY",
  isPaused: isEffectivelyPaused,
  getAutonomyMode: () => settingsStore.get().autonomyMode,
  useTabGroup: true,
});
handlersRef = handlers;

// ---------------------------------------------------------------------------
// Synchronous Top-Level MV3 Event Listeners
// ---------------------------------------------------------------------------

debuggerTransport.onDetach((event) => {
  if (event.tabId === undefined) return;
  const tabId = event.tabId;
  deniedTopFrameTabs.delete(tabId);
  lastKnownTopFrameByTab.delete(tabId);
  targetResolver.onTabDetached(tabId, event.attachmentGeneration);
  cdpSessionTracker.onTabDetached(tabId);
  consoleBuffer.onTabDetached(tabId);
  networkBuffer.onTabDetached(tabId);
  void ensureInit()
    .then(() => approvalStore.invalidateForDetach(tabId, "debugger_detached"))
    .catch(() => undefined);

  if (event.attachmentGeneration !== undefined) {
    void ensureInit()
      .then(() =>
        attachmentCoordinator.clearPersistedGeneration(
          tabId,
          event.attachmentGeneration!,
        ),
      )
      .catch(() => undefined);
  }

  // Emit tab.detached ONLY for browser-initiated detaches (never programmatic ones).
  if (event.detachOrigin === "browser") {
    const state = bridge.getState();
    if (state === "READY" || state === "RECONCILING") {
      const sent = bridge.emitEvent({
        type: "tab.detached",
        tabId,
        reason: sanitizeOutgoingString(event.reason),
        attachmentGeneration: event.attachmentGeneration ?? null,
      });
      if (!sent) {
        reportSendFailure("tab.detached");
      }
    }
  }
});

debuggerTransport.onEvent((event) => {
  if (
    event.method === "Page.frameNavigated" &&
    !event.source.sessionId &&
    typeof event.source.tabId === "number"
  ) {
    const navParams = event.params as
      | { frame?: { id?: string; parentId?: string; url?: string } }
      | undefined;
    if (navParams?.frame && !navParams.frame.parentId) {
      const url = typeof navParams.frame.url === "string" ? navParams.frame.url : "";
      const frameId =
        typeof navParams.frame.id === "string" && navParams.frame.id !== ""
          ? navParams.frame.id
          : undefined;
      updateTopFrameCommitState(event.source.tabId, url, frameId);
    }
  }

  // Forward telemetry/context/download CDP events to shared tracker & buffers.
  cdpSessionTracker.onCdpEvent(event);
  consoleBuffer.onCdpEvent(event);
  networkBuffer.onCdpEvent(event);
  downloadTracker.onCdpEvent(event);

  if (event.method !== "Page.frameNavigated") return;
  if (event.source.sessionId) return;
  if (typeof event.source.tabId !== "number") return;
  const params = event.params as { frame?: { parentId?: string; url?: string } } | undefined;
  if (!params?.frame || params.frame.parentId) return;
  const url = typeof params.frame.url === "string" ? params.frame.url : "";
  void ensureInit()
    .then(async () => {
      await handlers.handleTopFrameCommitted(event.source.tabId!, url, "cdp");
      if (policy.getLeaseForTab(event.source.tabId!)) {
        await humanHandoff.syncOverlayForTab(event.source.tabId!, url);
      }
    })
    .catch(() => undefined);
});

function onInstalled(_details: chrome.runtime.InstalledDetails): void {
  void bridge.connect();
}

function onStartup(): void {
  void bridge.connect();
}

function onAlarm(alarm: chrome.alarms.Alarm): void {
  if (
    pendingStartupPublishEntries.size > 0 ||
    pendingStartupOrphanIds.size > 0 ||
    pendingSupersededInvalidationIds.size > 0
  ) {
    void reconcileStartupHandoffGrants();
  }
  if (alarm.name === APPROVAL_EXPIRY_ALARM_NAME) {
    void (async () => {
      try {
        await ensureInit();
      } catch {
        const ready = await approvalStore.waitForInFlightInit();
        if (!ready) {
          await approvalStore.scheduleExpiryAlarmRetry();
          return;
        }
      }
      await approvalStore.onExpiryAlarm();
    })().catch(() => undefined);
    return;
  }
  if (alarm.name === LEASE_EXPIRY_ALARM_NAME) {
    void ensureInit()
      .then(() =>
        handlers.sweepExpiredLeases((lease) => {
          const sent = bridge.send({
            v: 1,
            kind: "session_closed",
            clientSessionId: lease.clientSessionId,
            session: lease.session,
            leaseGeneration: lease.leaseGeneration,
            reason: "grace_expired",
            tabIds: [lease.tabId],
          });
          if (!sent) {
            reportSendFailure("session_closed");
          }
        }),
      )
      .catch(() => undefined);
    return;
  }
  void bridge.handleAlarm(alarm.name);
}

function onTabRemoved(tabId: number): void {
  deniedTopFrameTabs.delete(tabId);
  lastKnownTopFrameByTab.delete(tabId);
  targetResolver.onTabDetached(tabId);
  debuggerTransport.clearUserDetached?.(tabId);
  cdpSessionTracker.onTabClosed(tabId);
  consoleBuffer.onTabClosed(tabId);
  networkBuffer.onTabClosed(tabId);
  downloadTracker.onTabClosed(tabId);
  void ensureInit()
    .then(async () => {
      await humanHandoff.onTabClosed(tabId);
      await approvalStore.invalidateForTabClose(tabId, "tab_closed");
      await handlers.handleTabRemoved(tabId);
    })
    .catch(() => undefined);
}

function onWebNavigationCommitted(
  details: chrome.webNavigation.WebNavigationTransitionCallbackDetails,
): void {
  if (details.frameId === 0) {
    const url = typeof details.url === "string" ? details.url : "";
    updateTopFrameCommitState(details.tabId, url);
    void ensureInit()
      .then(async () => {
        await handlers.handleTopFrameCommitted(details.tabId, details.url, "webnav");
        if (policy.getLeaseForTab(details.tabId)) {
          await humanHandoff.syncOverlayForTab(details.tabId, details.url);
        }
      })
      .catch(() => undefined);
  }
}

function onCommand(command: string): void {
  if (command === EMERGENCY_STOP_COMMAND) {
    triggerEmergencyStop("emergency_stop_command");
  }
}

function onDownloadCreated(item: chrome.downloads.DownloadItem): void {
  downloadTracker.handleDownloadCreated(item);
}

function onDownloadChanged(delta: chrome.downloads.DownloadDelta): void {
  downloadTracker.handleDownloadChanged(delta);
}

function onMessage(
  message: unknown,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: unknown) => void,
): boolean {
  if (
    !message ||
    typeof message !== "object" ||
    typeof (message as { type?: unknown }).type !== "string"
  ) {
    return false;
  }
  const msgType = (message as { type: string }).type;
  if (!msgType.startsWith("ui.") && !msgType.startsWith("overlay.")) {
    return false;
  }

  const receivedTransitionSeq = policyEngine.getAuthorityTransitionSeq();
  void authenticateIncomingMessage(message, sender)
    .then(async (auth) => {
      if (auth.kind === "rejected") {
        sendResponse({ ok: false, error: `Rejected (${auth.reason}).` });
        return;
      }
      if (auth.kind === "overlay_downgrade") {
        if (auth.type === "overlay.pause") {
          await pauseGlobal("overlay_pause");
          sendResponse({ ok: true });
          return;
        }
        if (auth.type === "overlay.stop") {
          triggerEmergencyStop("overlay_stop");
          sendResponse({ ok: true });
          return;
        }
      }
      const res = await handlePrivilegedUiMessage(
        message as ExtendedUiMessage,
        receivedTransitionSeq,
      );
      sendResponse(res);
    })
    .catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    });

  return true;
}

chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onStartup.addListener(onStartup);
chrome.alarms.onAlarm.addListener(onAlarm);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.webNavigation?.onCommitted?.addListener(onWebNavigationCommitted);
chrome.commands.onCommand.addListener(onCommand);
chrome.runtime.onMessage.addListener(onMessage);
chrome.downloads?.onCreated?.addListener(onDownloadCreated);
chrome.downloads?.onChanged?.addListener(onDownloadChanged);

// Kick off single-flight Native Messaging connection on service worker activation.
void bridge.connect();
