import type {
  ActiveDialogEntry,
  ApprovalSummary,
  AutonomyMode,
  Envelope,
  HostGeneration,
  ScreenshotFormat,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionExecutorPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  TabSchedulerPort,
  WaitHandlersPort,
} from "./m3-ports.js";
import type {
  ApprovalStorePort,
  ConsoleBufferPort,
  DownloadTrackerPort,
  EvalHandlerPort,
  HumanHandoffPort,
  M4GatePort,
  NetworkBufferPort,
  PolicyEnginePort,
  RedactorPort,
  UploadHandlerPort,
} from "./m4-ports.js";
import type { LeaseRecord, MinPolicy } from "./min-policy.js";
import type {
  TabRemovedEventLike,
  TabUpdatedEventLike,
  WebNavigationCommittedEventLike,
  WebNavigationErrorEventLike,
} from "./navigation-wait.js";
import { ScreenshotConcurrencyGate, type TargetResolverLike } from "./read-handlers.js";
import {
  AGY_TAB_GROUP_COLOR,
  AGY_TAB_GROUP_TITLE,
  type TabGroupsApiLike,
  type TabsApiLike,
  type WindowsApiLike,
} from "./tab-handlers.js";
import { type OverlaySuppressor, TargetResolver } from "./target-resolver.js";
import {
  abortAllRequests,
  abortMatchingSessionRequests,
  abortRequestsForHandoff,
  handleCancelEnvelope,
  handleClientDisconnectedEnvelope,
  handleSessionClosedEnvelope,
  handleTabRemovedImpl,
  handleTopFrameCommittedImpl,
  sweepExpiredLeasesImpl,
} from "./m1-handlers-lifecycle.js";
import { reconcileTargetsAndLeases } from "./m1-handlers-reconcile.js";
import {
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
  type InFlightRequest,
  type M1HandlersOptions,
  type M1SharedDeps,
  type RequestCategory,
  type RequestDispatchContext,
  type TopFrameCommitRecord,
  type WebNavigationApiLike,
  assertLeaseOwnership,
  assertRequestMutationAllowed,
  assertRequestNotPaused,
  buildTabRuntimeState,
  defaultRandomHex,
  getM4GateForEnvelope,
  inFlightKey,
} from "./m1-handlers-shared.js";
import { handleRequestEnvelope, handleUploadDispatchEnvelope } from "./m1-handlers-upload.js";

export {
  AGY_TAB_GROUP_COLOR,
  AGY_TAB_GROUP_TITLE,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_SCREENSHOT_TIMEOUT_MS,
};

export type {
  M1HandlersOptions,
  RequestCategory,
  RequestDispatchContext,
  TabGroupsApiLike,
  TabRemovedEventLike,
  TabUpdatedEventLike,
  TabsApiLike,
  WebNavigationApiLike,
  WebNavigationCommittedEventLike,
  WebNavigationErrorEventLike,
  WindowsApiLike,
};

/**
 * Thin command & control envelope router delegating to:
 * - `tab-handlers.ts` (tab list/open/claim/release)
 * - `read-handlers.ts` (snapshot/read_text/screenshot)
 * - `navigation-wait.ts` (navigate)
 * - `m1-handlers-*.ts` (lifecycle, reconcile, dispatch, upload, dialog, navigate)
 */
export class M1Handlers {
  private readonly policy: MinPolicy;
  private readonly debuggerTransport: CdpPort;
  private readonly targetResolver: TargetResolverLike;
  private readonly attachmentCoordinator?: AttachmentCoordinatorPort;
  private readonly dialogCoordinator?: DialogCoordinatorPort;
  private readonly lifecycleTracker?: LifecycleTrackerPort;
  private readonly tabScheduler?: TabSchedulerPort;
  private readonly actionExecutor?: ActionExecutorPort;
  private readonly waitHandlers?: WaitHandlersPort;
  private readonly policyEngine?: PolicyEnginePort;
  private readonly approvalStore?: ApprovalStorePort;
  private readonly humanHandoff?: HumanHandoffPort;
  private readonly consoleBuffer?: ConsoleBufferPort;
  private readonly networkBuffer?: NetworkBufferPort;
  private readonly downloadTracker?: DownloadTrackerPort;
  private readonly uploadHandler?: UploadHandlerPort;
  private readonly evalHandler?: EvalHandlerPort;
  private readonly redactor?: RedactorPort;
  private readonly getScreenshotDefaults?: () => {
    format?: ScreenshotFormat;
    maxDimension?: number;
  };
  private readonly overlaySuppressor?: OverlaySuppressor;
  private readonly ensureConsoleEnabled?: (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly ensureNetworkEnabled?: (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  private readonly externalGetM4GateForEnv?: (
    env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
  ) => M4GatePort | undefined;
  private readonly onTabClaimed?: (tabId: number, url?: string) => void;
  private readonly onTabReleased?: (tabId: number, closed: boolean) => void;
  private readonly onLeaseChanged?: (
    tabId: number,
    lease: LeaseRecord | null,
    reason: string,
    prevLeaseGeneration?: string,
  ) => void;
  private readonly tabsApi: TabsApiLike | undefined;
  private readonly tabGroupsApi: TabGroupsApiLike | undefined;
  private readonly windowsApi: WindowsApiLike | undefined;
  private readonly webNavigationApi: WebNavigationApiLike | undefined;
  private readonly onLeaseExpiryScheduled?: (whenMs: number) => void;
  private readonly onSessionDisplaced?: (lease: LeaseRecord, reason: string) => void;
  private readonly getIdentity: M1HandlersOptions["getIdentity"];
  private readonly getHostGeneration: () => HostGeneration | null;
  private readonly isConnected: () => boolean;
  private readonly externalIsPaused: () => boolean;
  private readonly getAutonomyMode: () => AutonomyMode;
  private readonly getActiveDialogs: () => ActiveDialogEntry[];
  private readonly getPendingApprovals: () => ApprovalSummary[];
  private readonly useTabGroup: boolean;
  private readonly screenshotTimeoutMs: number;
  private readonly screenshotOrphanCeilingMs: number;
  private readonly navigationTimeoutMs: number;
  private readonly now: () => number;
  private readonly randomHex: (byteLength?: number) => string;

  private readonly inFlight = new Map<string, InFlightRequest>();
  private readonly navigatingTabs = new Set<number>();
  private readonly activeScreenshotsByTab = new Map<number, number>();
  private readonly inFlightCaptureTabs = new Set<number>();
  private readonly screenshotGate = new ScreenshotConcurrencyGate();
  private readonly agyGroupIdByWindow = new Map<number, number>();
  private readonly tabClaimLocks = new Map<number, Promise<void>>();
  private readonly lastTopFrameCommitByTab = new Map<number, TopFrameCommitRecord>();

  constructor(options: M1HandlersOptions) {
    this.policy = options.policy;
    this.debuggerTransport = options.debuggerTransport;
    this.targetResolver =
      options.targetResolver ??
      new TargetResolver({
        policy: this.policy,
        debuggerTransport: this.debuggerTransport,
        externalTopFrameNavigation: true,
      });
    this.attachmentCoordinator = options.attachmentCoordinator;
    this.dialogCoordinator = options.dialogCoordinator;
    this.lifecycleTracker = options.lifecycleTracker;
    this.tabScheduler = options.tabScheduler;
    this.actionExecutor = options.actionExecutor;
    this.waitHandlers = options.waitHandlers;
    this.policyEngine = options.policyEngine;
    this.approvalStore = options.approvalStore;
    this.humanHandoff = options.humanHandoff;
    this.consoleBuffer = options.consoleBuffer;
    this.networkBuffer = options.networkBuffer;
    this.downloadTracker = options.downloadTracker;
    this.uploadHandler = options.uploadHandler;
    this.evalHandler = options.evalHandler;
    this.redactor = options.redactor;
    this.getScreenshotDefaults = options.getScreenshotDefaults;
    this.overlaySuppressor = options.overlaySuppressor;
    this.ensureConsoleEnabled = options.ensureConsoleEnabled;
    this.ensureNetworkEnabled = options.ensureNetworkEnabled;
    this.externalGetM4GateForEnv = options.getM4GateForEnv;
    this.onTabClaimed = options.onTabClaimed;
    this.onTabReleased = options.onTabReleased;
    this.onLeaseChanged = options.onLeaseChanged;
    this.tabsApi = options.tabsApi ?? globalThis.chrome?.tabs;
    this.tabGroupsApi = options.tabGroupsApi ?? globalThis.chrome?.tabGroups;
    this.windowsApi = options.windowsApi ?? globalThis.chrome?.windows;
    this.webNavigationApi = options.webNavigationApi ?? globalThis.chrome?.webNavigation;
    this.onLeaseExpiryScheduled = options.onLeaseExpiryScheduled;
    this.onSessionDisplaced = options.onSessionDisplaced;
    this.getIdentity = options.getIdentity;
    this.getHostGeneration = options.getHostGeneration ?? (() => null);
    this.isConnected = options.isConnected ?? (() => false);
    this.externalIsPaused = options.isPaused ?? (() => false);
    this.getAutonomyMode = options.getAutonomyMode ?? (() => "confirm_sensitive");
    this.getActiveDialogs = options.getActiveDialogs ?? (() => []);
    this.getPendingApprovals = options.getPendingApprovals ?? (() => []);
    this.useTabGroup = options.useTabGroup ?? true;
    this.screenshotTimeoutMs = options.screenshotTimeoutMs ?? DEFAULT_SCREENSHOT_TIMEOUT_MS;
    this.screenshotOrphanCeilingMs =
      options.screenshotOrphanCeilingMs ?? Math.min(2_000, this.screenshotTimeoutMs);
    this.navigationTimeoutMs = options.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.randomHex = options.randomHex ?? defaultRandomHex;
  }

  private isEffectivelyPaused(): boolean {
    return this.policy.isPaused() || this.externalIsPaused();
  }

  private getSharedDeps(): M1SharedDeps {
    return {
      policy: this.policy,
      debuggerTransport: this.debuggerTransport,
      targetResolver: this.targetResolver,
      attachmentCoordinator: this.attachmentCoordinator,
      dialogCoordinator: this.dialogCoordinator,
      lifecycleTracker: this.lifecycleTracker,
      tabScheduler: this.tabScheduler,
      actionExecutor: this.actionExecutor,
      waitHandlers: this.waitHandlers,
      policyEngine: this.policyEngine,
      approvalStore: this.approvalStore,
      humanHandoff: this.humanHandoff,
      consoleBuffer: this.consoleBuffer,
      networkBuffer: this.networkBuffer,
      downloadTracker: this.downloadTracker,
      uploadHandler: this.uploadHandler,
      evalHandler: this.evalHandler,
      redactor: this.redactor,
      ensureConsoleEnabled: this.ensureConsoleEnabled,
      ensureNetworkEnabled: this.ensureNetworkEnabled,
      externalGetM4GateForEnv: this.externalGetM4GateForEnv,
      onTabReleased: this.onTabReleased,
      onLeaseChanged: this.onLeaseChanged,
      tabsApi: this.tabsApi,
      webNavigationApi: this.webNavigationApi,
      onLeaseExpiryScheduled: this.onLeaseExpiryScheduled,
      onSessionDisplaced: this.onSessionDisplaced,
      getIdentity: this.getIdentity,
      getHostGeneration: this.getHostGeneration,
      isConnected: this.isConnected,
      isEffectivelyPaused: () => this.isEffectivelyPaused(),
      getAutonomyMode: this.getAutonomyMode,
      getActiveDialogs: this.getActiveDialogs,
      getPendingApprovals: this.getPendingApprovals,
      navigationTimeoutMs: this.navigationTimeoutMs,
      now: this.now,
      inFlight: this.inFlight,
      navigatingTabs: this.navigatingTabs,
      tabClaimLocks: this.tabClaimLocks,
      lastTopFrameCommitByTab: this.lastTopFrameCommitByTab,
      getTabHandlerDeps: () => this.getTabHandlerDeps(),
      getReadHandlerDeps: () => this.getReadHandlerDeps(),
    };
  }

  private getTabHandlerDeps() {
    const shared = this.getSharedDeps();
    return {
      policy: this.policy,
      debuggerTransport: this.debuggerTransport,
      attachmentCoordinator: this.attachmentCoordinator,
      tabsApi: this.tabsApi,
      tabGroupsApi: this.tabGroupsApi,
      windowsApi: this.windowsApi,
      targetResolver: this.targetResolver,
      getIdentity: this.getIdentity,
      isEffectivelyPaused: () => this.isEffectivelyPaused(),
      assertMutationAllowed: (signal: AbortSignal) => assertRequestMutationAllowed(shared, signal),
      assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
        assertLeaseOwnership(shared, tabId, env),
      buildRuntimeState: (tabId: number, executing?: boolean) =>
        buildTabRuntimeState(shared, tabId, executing),
      useTabGroup: this.useTabGroup,
      agyGroupIdByWindow: this.agyGroupIdByWindow,
      tabClaimLocks: this.tabClaimLocks,
      now: this.now,
      randomHex: this.randomHex,
      onSessionDisplaced: this.onSessionDisplaced,
      abortSessionRequests: (
        csId: string,
        sess: string,
        reason: string,
        options?: { tabId?: number; excludeRequestId?: string },
      ) => this.abortSessionRequests(csId, sess, reason, options),
      getM4GateForEnv: (env: Extract<Envelope, { kind: "request" }>) =>
        getM4GateForEnvelope(shared, env),
      getTabAuthorityRevision: (tabId: number) =>
        this.humanHandoff?.getTabAuthorityRevision(tabId) ?? 0,
      isTabBlocked: (tabId: number) => this.humanHandoff?.isAdmissionBlocked(tabId) === true,
      redactor: this.redactor,
      onTabClaimed: this.onTabClaimed,
      onTabReleased: this.onTabReleased,
      onLeaseChanged: this.onLeaseChanged,
    };
  }

  private getReadHandlerDeps() {
    const shared = this.getSharedDeps();
    return {
      policy: this.policy,
      debuggerTransport: this.debuggerTransport,
      tabsApi: this.tabsApi,
      targetResolver: this.targetResolver,
      attachmentCoordinator: this.attachmentCoordinator,
      dialogCoordinator: this.dialogCoordinator,
      tabScheduler: this.tabScheduler,
      isEffectivelyPaused: () => this.isEffectivelyPaused(),
      assertNotPaused: () => assertRequestNotPaused(shared),
      assertMutationAllowed: (signal: AbortSignal) => assertRequestMutationAllowed(shared, signal),
      assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
        assertLeaseOwnership(shared, tabId, env),
      activeScreenshotsByTab: this.activeScreenshotsByTab,
      inFlightCaptureTabs: this.inFlightCaptureTabs,
      screenshotGate: this.screenshotGate,
      screenshotTimeoutMs: this.screenshotTimeoutMs,
      screenshotOrphanCeilingMs: this.screenshotOrphanCeilingMs,
      getScreenshotDefaults: this.getScreenshotDefaults,
      overlaySuppressor: this.overlaySuppressor,
      redactor: this.redactor,
      now: this.now,
    };
  }

  public isRequestInFlight(requestId: string, portGeneration?: number): boolean {
    if (portGeneration !== undefined) {
      return this.inFlight.has(inFlightKey(portGeneration, requestId));
    }
    for (const entry of this.inFlight.values()) {
      if (entry.requestId === requestId) return true;
    }
    return false;
  }

  public abortAll(reason = "Aborted by extension."): number {
    return abortAllRequests(this.inFlight, reason);
  }

  public abortSessionRequests(
    clientSessionId: string,
    session: string,
    reason = "Session displaced.",
    options?: { tabId?: number; excludeRequestId?: string },
  ): number {
    return abortMatchingSessionRequests(this.inFlight, clientSessionId, session, reason, options);
  }

  /**
   * Selectively aborts in-flight reads, non-approval waits, and dialog requests
   * on `tabId` when human handoff begins, WITHOUT aborting approval observers
   * (`approval_wait`), the handoff request itself (`handoff`), or the draining
   * incumbent `mutation`.
   */
  public abortForHandoff(
    tabId: number,
    reason = "Tab paused for human handoff.",
  ): number {
    return abortRequestsForHandoff(this.inFlight, tabId, reason);
  }

  /**
   * Handles an authoritative top-frame commit from either `webNavigation.onCommitted`
   * (`frameId === 0`) or root CDP `Page.frameNavigated` (`!parentId`), deduplicating
   * cross-source twin events for the same `(tabId, urlWithoutHash)` within 500ms.
   */
  public async handleTopFrameCommitted(
    tabId: number,
    url: string,
    source: "webnav" | "cdp",
  ): Promise<void> {
    return handleTopFrameCommittedImpl(this.getSharedDeps(), tabId, url, source);
  }

  public onEmergencyStop(): void {
    this.abortAll("Emergency stop activated.");
    this.tabScheduler?.onEmergencyStop();
  }

  public async handleTabRemoved(tabId: number): Promise<void> {
    return handleTabRemovedImpl(this.getSharedDeps(), tabId);
  }

  public async sweepExpiredLeases(
    onLeaseExpired?: (lease: LeaseRecord) => void,
  ): Promise<LeaseRecord[]> {
    return sweepExpiredLeasesImpl(this.getSharedDeps(), onLeaseExpired);
  }

  /**
   * Reconciles live CDP targets with persisted leases on startup/reconnect.
   * Propagates `getTargets()` errors so `NativeBridge` retries rather than
   * treating a transient failure as an empty target list.
   */
  public async reconcile(
    isHostRestart = false,
    isPortCurrent?: () => boolean,
  ): Promise<void> {
    return reconcileTargetsAndLeases(this.getSharedDeps(), isHostRestart, isPortCurrent);
  }

  /**
   * Handles a validated inbound `nmh_host_to_ext` envelope and returns an
   * optional response envelope to post back to the host.
   */
  public async handleEnvelope(
    env: Envelope,
    ctx: RequestDispatchContext = {},
  ): Promise<Envelope | null> {
    switch (env.kind) {
      case "ping":
        return {
          v: 1,
          kind: "pong",
          id: env.id,
          timestampMs: this.now(),
        };

      case "pong":
        return null;

      case "cancel":
        handleCancelEnvelope(this.inFlight, env, ctx);
        return null;

      case "resume_sessions_request": {
        const resumed = await this.policy.resumeClaims(
          env.clientSessionId,
          env.connectionId,
          env.claims,
        );
        return {
          v: 1,
          kind: "resume_sessions_response",
          id: env.id,
          connectionId: env.connectionId,
          resumed,
        };
      }

      case "client_disconnected":
        await handleClientDisconnectedEnvelope(this.getSharedDeps(), env);
        return null;

      case "session_closed":
        await handleSessionClosedEnvelope(this.getSharedDeps(), env);
        return null;

      case "request":
        return handleRequestEnvelope(this.getSharedDeps(), env, ctx);

      case "upload_dispatch":
        return handleUploadDispatchEnvelope(this.getSharedDeps(), env, ctx);

      default:
        return null;
    }
  }
}
