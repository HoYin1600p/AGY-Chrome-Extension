// MV3 Service Worker entry point.
// All event listeners must be registered synchronously at top level.

import { createActionExecutor } from "./action-executor.js";
import { createActionTarget } from "./action-target.js";
import { createApprovalStore } from "./approval-store.js";
import { createAttachmentCoordinator } from "./attachment-coordinator.js";
import { createAutonomyContextMenu } from "./autonomy-context-menu.js";
import { CdpSessionTracker } from "./cdp-session-tracker.js";
import { ConsoleBuffer } from "./console-buffer.js";
import { DebuggerTransport } from "./debugger-transport.js";
import { createDialogCoordinator } from "./dialog-coordinator.js";
import { DownloadTracker } from "./download-tracker.js";
import { createEvalHandler } from "./eval-handler.js";
import {
  createHumanHandoffManager,
  createOverlaySyncController,
} from "./human-handoff.js";
import { createIdleDetachController } from "./idle-detach-controller.js";
import { createLifecycleTracker } from "./lifecycle-tracker.js";
import { M1Handlers } from "./m1-handlers.js";
import { DEFAULT_HANDOFF_DRAIN_CEILING_MS } from "./m4-constants.js";
import { createM4Gate } from "./m4-gate.js";
import { MinPolicy, makeProtocolError } from "./min-policy.js";
import { NativeBridge } from "./native-bridge.js";
import { NetworkBuffer } from "./network-buffer.js";
import { createPolicyEngine } from "./policy-engine.js";
import { defaultRedactor } from "./redactor.js";
import { createSettingsStore } from "./settings-store.js";
import { TabScheduler } from "./tab-scheduler.js";
import { type OverlaySuppressor, TargetResolver } from "./target-resolver.js";
import { createUploadHandler } from "./upload-handler.js";
import { createWaitHandlers } from "./wait-handlers.js";
import { createAuthorityBootstrapController } from "./sw-bootstrap.js";
import {
  bindHandoffAndApprovalSubscriptions,
  createHandoffCallbacks,
} from "./sw-handoff.js";
import {
  createBrokerEmitters,
  createLifecycleListeners,
  createM1HandlerCallbacks,
  createNativeBridgeOptions,
} from "./sw-native-events.js";
import {
  bindLifecycleAndSettingsListeners,
  createTabEventListeners,
  createTopFrameTracker,
} from "./sw-tab-events.js";
import { type SwMutableRefs, broadcastUiStateChanged } from "./sw-types.js";
import { createOnMessageListener } from "./sw-ui-messages.js";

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

const refs: SwMutableRefs = {
  bridge: null,
  handlers: null,
  cdpSessionTracker: null,
  humanHandoff: null,
  tabScheduler: null,
};

const { emitBrokerEvent, emitProfileUpdated } = createBrokerEmitters(refs, settingsStore);

const approvalStore = createApprovalStore({
  storage: chrome.storage?.session,
  alarmsApi: chrome.alarms,
  redactor,
  getCurrentAuthorityEpoch: () => policyEngine.getGlobalAuthorityEpoch(),
});

const policyEngine = createPolicyEngine({
  settingsStore,
  onAuthorityChange: (epoch, paused, emergencyStop, reason) => {
    authority.handleAuthorityChange(epoch, paused, emergencyStop, reason);
  },
});

const isEffectivelyPaused = (): boolean => policyEngine.isPaused() || policy.isPaused();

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
  isHumanControlActive: (tabId) => refs.humanHandoff?.isAdmissionBlocked(tabId) ?? false,
});
refs.cdpSessionTracker = cdpSessionTracker;

const topFrameTracker = createTopFrameTracker(policy, () => targetResolver);

const consoleBuffer = new ConsoleBuffer({
  redactor,
  storage: chrome.storage?.session,
  sessionTracker: cdpSessionTracker,
  isFrameAndAncestorsAllowedById: topFrameTracker.isTelemetryFrameAllowed,
  getRootFrameId: topFrameTracker.getTelemetryRootFrameId,
  isPaused: isEffectivelyPaused,
});

const networkBuffer = new NetworkBuffer({
  redactor,
  cdp: debuggerTransport,
  storage: chrome.storage?.session,
  sessionTracker: cdpSessionTracker,
  isFrameAndAncestorsAllowedById: topFrameTracker.isTelemetryFrameAllowed,
  getRootFrameId: topFrameTracker.getTelemetryRootFrameId,
  isPaused: isEffectivelyPaused,
  initialBodiesEnabled: false,
});

// Top-level MV3 listeners registered synchronously at bottom of index.ts forward into DownloadTracker.
const downloadTracker = new DownloadTracker({
  redactor,
  autoRegisterListeners: false,
});

const authority = createAuthorityBootstrapController({
  refs,
  policy,
  approvalStore,
  settingsStore,
  consoleBuffer,
  networkBuffer,
  downloadTracker,
  debuggerTransport,
  targetResolver,
  dialogCoordinator,
  attachmentCoordinator,
  getPolicyEngine: () => policyEngine,
  getHumanHandoff: () => humanHandoff,
  emitBrokerEvent,
});

const humanHandoff = createHumanHandoffManager({
  storage: chrome.storage?.session,
  drainCeilingMs: DEFAULT_HANDOFF_DRAIN_CEILING_MS,
  isGloballyPaused: isEffectivelyPaused,
  getGlobalAuthorityEpoch: () => policyEngine.getGlobalAuthorityEpoch(),
  getPendingApprovalCount: () => approvalStore.listPendingForUi().length,
  overlaySync,
  ...createHandoffCallbacks({
    refs,
    policy,
    policyEngine,
    approvalStore,
    settingsStore,
    debuggerTransport,
    cdpSessionTracker,
    consoleBuffer,
    networkBuffer,
    redactor,
    isEffectivelyPaused,
    markSupersededInvalidation: authority.markSupersededInvalidation,
  }),
});
refs.humanHandoff = humanHandoff;

bindHandoffAndApprovalSubscriptions({
  humanHandoff,
  approvalStore,
  cdpSessionTracker,
  consoleBuffer,
  networkBuffer,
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
refs.tabScheduler = tabScheduler;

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
  isHandoffBlocked: (tabId) => humanHandoff.isAdmissionBlocked(tabId),
  getM4GateForEnv: (env) => {
    const id = refs.bridge?.getIdentity();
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
  lifecycleTracker,
  scheduler: tabScheduler,
  getStagingRoot: () => refs.bridge?.getStagingRoot() ?? null,
  getAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
  isPaused: isEffectivelyPaused,
  redactor,
  rawCdp: debuggerTransport,
  overlaySuppressor,
});

const idleDetach = createIdleDetachController({
  isAttached: (tabId) => debuggerTransport.isAttached(tabId),
  getAttachmentGeneration: (tabId) => debuggerTransport.getAttachmentGeneration(tabId),
  isBusy: (tabId) =>
    tabScheduler.getExecutionState(tabId) !== "idle" ||
    attachmentCoordinator.countOtherUsers(tabId, new Set()) > 0 ||
    dialogCoordinator.hasActiveDialog(tabId) ||
    humanHandoff.isAdmissionBlocked(tabId) ||
    approvalStore.hasActiveGrantForTab(tabId),
  hasActiveTelemetryCapture: (tabId) =>
    cdpSessionTracker.isDomainEnabled(tabId, "log", null) ||
    cdpSessionTracker.isDomainEnabled(tabId, "network", null),
  detachTab: (tabId, reason, expectedLogicalGeneration) =>
    attachmentCoordinator.detachTab(tabId, reason, {
      expectedLogicalGeneration,
      origin: "programmatic",
    }),
  onDetached: () => {
    broadcastUiStateChanged();
  },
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
    const id = refs.bridge?.getIdentity();
    return {
      profileId: id?.profileId ?? "prof_pending",
      browserSessionId: id?.browserSessionId ?? "bs_pending",
    };
  },
  isPaused: isEffectivelyPaused,
  redactor,
  getTabAuthorityRevision: (tabId) => humanHandoff.getTabAuthorityRevision(tabId),
});

const autonomyMenu = createAutonomyContextMenu({
  getMode: () => settingsStore.get().autonomyMode,
  setMode: async (mode) => {
    await authority.ensureInit();
    await settingsStore.update({ autonomyMode: mode });
  },
});

bindLifecycleAndSettingsListeners({
  policy,
  settingsStore,
  approvalStore,
  debuggerTransport,
  targetResolver,
  attachmentCoordinator,
  cdpSessionTracker,
  consoleBuffer,
  networkBuffer,
  humanHandoff,
  topFrameTracker,
  emitProfileUpdated,
  onSettingsChanged: (nextSettings) => {
    autonomyMenu.sync(nextSettings.autonomyMode);
  },
});

// ---------------------------------------------------------------------------
// Storage Isolation & Recoverable Startup Hydration
// ---------------------------------------------------------------------------

debuggerTransport.beginHydrationBuffer?.();
void authority
  .ensureInit()
  .then(() => {
    autonomyMenu.sync(settingsStore.get().autonomyMode);
  })
  .catch(() => undefined);

// ---------------------------------------------------------------------------
// Native Bridge & M1/M4 Handlers
// ---------------------------------------------------------------------------

const bridge = new NativeBridge(
  createNativeBridgeOptions({
    refs,
    settingsStore,
    ensureInit: authority.ensureInit,
    emitProfileUpdated,
    idleDetach,
  }),
);
refs.bridge = bridge;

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
  overlaySuppressor,
  useTabGroup: true,
  ...createM1HandlerCallbacks({
    bridge,
    settingsStore,
    approvalStore,
    tabScheduler,
    attachmentCoordinator,
    targetResolver,
    cdpSessionTracker,
    consoleBuffer,
    networkBuffer,
    humanHandoff,
    overlaySync,
    isEffectivelyPaused,
  }),
});
refs.handlers = handlers;

// ---------------------------------------------------------------------------
// Synchronous Top-Level MV3 Event Listeners
// ---------------------------------------------------------------------------

const {
  onTabRemoved,
  onWebNavigationCommitted,
  onDownloadCreated,
  onDownloadChanged,
} = createTabEventListeners({
  policy,
  approvalStore,
  debuggerTransport,
  targetResolver,
  attachmentCoordinator,
  cdpSessionTracker,
  consoleBuffer,
  networkBuffer,
  downloadTracker,
  humanHandoff,
  topFrameTracker,
  bridge,
  handlers,
  ensureInit: authority.ensureInit,
  idleDetach,
});

const { onInstalled, onStartup, onAlarm, onCommand } = createLifecycleListeners({
  bridge,
  handlers,
  approvalStore,
  ensureInit: authority.ensureInit,
  hasPendingStartupReconcile: authority.hasPendingStartupReconcile,
  reconcileStartupHandoffGrants: authority.reconcileStartupHandoffGrants,
  triggerEmergencyStop: authority.triggerEmergencyStop,
  onMenuSetup: () => autonomyMenu.setup(),
});

const onMessage = createOnMessageListener({
  policy,
  policyEngine,
  settingsStore,
  approvalStore,
  humanHandoff,
  overlaySync,
  tabScheduler,
  dialogCoordinator,
  debuggerTransport,
  attachmentCoordinator,
  cdpSessionTracker,
  consoleBuffer,
  networkBuffer,
  targetResolver,
  redactor,
  bridge,
  handlers,
  isEffectivelyPaused,
  ensureAuthorityHydrated: authority.ensureAuthorityHydrated,
  ensureInit: authority.ensureInit,
  hasPendingStartupReconcile: authority.hasPendingStartupReconcile,
  reconcileStartupHandoffGrants: authority.reconcileStartupHandoffGrants,
  getAuthorityPersistPromise: authority.getAuthorityPersistPromise,
  pauseGlobal: authority.pauseGlobal,
  triggerEmergencyStop: authority.triggerEmergencyStop,
  resumeGlobal: authority.resumeGlobal,
  detachTabForUi: (tabId) => idleDetach.detachNow(tabId),
});

chrome.runtime.onInstalled.addListener(onInstalled);
chrome.runtime.onStartup.addListener(onStartup);
chrome.alarms.onAlarm.addListener(onAlarm);
chrome.tabs.onRemoved.addListener(onTabRemoved);
chrome.webNavigation?.onCommitted?.addListener(onWebNavigationCommitted);
chrome.commands.onCommand.addListener(onCommand);
chrome.runtime.onMessage.addListener(onMessage);
chrome.downloads?.onCreated?.addListener(onDownloadCreated);
chrome.downloads?.onChanged?.addListener(onDownloadChanged);
chrome.contextMenus?.onClicked?.addListener((info) => {
  void autonomyMenu.handleClick(info).catch(() => undefined);
});

// Kick off single-flight Native Messaging connection on service worker activation.
void bridge.connect();
