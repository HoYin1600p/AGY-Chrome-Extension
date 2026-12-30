import { PROTOCOL_VERSION_MAX } from "../shared/generated/limits.js";
import type {
  ActiveDialogEntry,
  ApprovalSummary,
  AutonomyMode,
  BrowserSessionId,
  CommandName,
  CommandResponse,
  ConnectionId,
  DialogInput,
  DialogOutput,
  Envelope,
  HostGeneration,
  InstanceId,
  NavigateInput,
  NavigateOutput,
  ProfileId,
  ProtocolError,
  ScreenshotFormat,
  StatusOutput,
  TabRuntimeState,
  TabSummary,
  WaitCondition,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import { buildActionDelta } from "./action-delta.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionExecutorPort,
  AttachmentCoordinatorPort,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  RequesterContext,
  TabSchedulerPort,
  WaitHandlersPort,
} from "./m3-ports.js";
import { createM4Gate } from "./m4-gate.js";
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
import { type LeaseRecord, type MinPolicy, PolicyError, makeProtocolError } from "./min-policy.js";
import {
  type TabRemovedEventLike,
  type TabUpdatedEventLike,
  type WebNavigationCommittedEventLike,
  type WebNavigationErrorEventLike,
  createNavigationWait,
  validateWaitUntil,
} from "./navigation-wait.js";
import { computeNormalizedParamsHash } from "./policy-engine.js";
import {
  ScreenshotConcurrencyGate,
  type TargetResolverLike,
  handleReadText,
  handleScreenshot,
  handleSnapshot,
} from "./read-handlers.js";
import {
  AGY_TAB_GROUP_COLOR,
  AGY_TAB_GROUP_TITLE,
  type TabGroupsApiLike,
  type TabsApiLike,
  type WindowsApiLike,
  buildTabSummary,
  getDisplayTabUrl,
  handleTabClaim,
  handleTabList,
  handleTabOpen,
  handleTabRelease,
  validateTabUrls,
  withTabLock,
} from "./tab-handlers.js";
import { type OverlaySuppressor, TargetResolver } from "./target-resolver.js";

export { AGY_TAB_GROUP_COLOR, AGY_TAB_GROUP_TITLE };
export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 10_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;

export type {
  TabGroupsApiLike,
  TabRemovedEventLike,
  TabUpdatedEventLike,
  TabsApiLike,
  WebNavigationCommittedEventLike,
  WebNavigationErrorEventLike,
  WindowsApiLike,
};

export interface WebNavigationApiLike {
  onBeforeNavigate?: WebNavigationCommittedEventLike;
  onCommitted?: WebNavigationCommittedEventLike;
  onReferenceFragmentUpdated?: WebNavigationCommittedEventLike;
  onHistoryStateUpdated?: WebNavigationCommittedEventLike;
  onErrorOccurred?: WebNavigationErrorEventLike;
}

export interface RequestDispatchContext {
  portGeneration?: number;
  signal?: AbortSignal;
}

const NON_MUTATING_TOOLS: ReadonlySet<CommandName> = new Set<CommandName>([
  "browser_status",
  "browser_tab_list",
  "browser_snapshot",
  "browser_read_text",
  "browser_screenshot",
  "browser_console",
  "browser_network",
  "browser_downloads",
  "browser_wait",
]);

export type RequestCategory =
  | "status"
  | "tab_meta"
  | "tab_mut"
  | "read"
  | "wait"
  | "approval_wait"
  | "handoff"
  | "dialog"
  | "mutation";

export interface M1HandlersOptions {
  policy: MinPolicy;
  debuggerTransport: CdpPort;
  targetResolver?: TargetResolverLike;
  attachmentCoordinator?: AttachmentCoordinatorPort;
  dialogCoordinator?: DialogCoordinatorPort;
  lifecycleTracker?: LifecycleTrackerPort;
  tabScheduler?: TabSchedulerPort;
  actionExecutor?: ActionExecutorPort;
  waitHandlers?: WaitHandlersPort;
  policyEngine?: PolicyEnginePort;
  approvalStore?: ApprovalStorePort;
  humanHandoff?: HumanHandoffPort;
  consoleBuffer?: ConsoleBufferPort;
  networkBuffer?: NetworkBufferPort;
  downloadTracker?: DownloadTrackerPort;
  uploadHandler?: UploadHandlerPort;
  evalHandler?: EvalHandlerPort;
  redactor?: RedactorPort;
  getScreenshotDefaults?: () => { format?: ScreenshotFormat; maxDimension?: number };
  overlaySuppressor?: OverlaySuppressor;
  ensureConsoleEnabled?: (tabId: number, lease: LeaseRecord, signal: AbortSignal) => Promise<void>;
  ensureNetworkEnabled?: (tabId: number, lease: LeaseRecord, signal: AbortSignal) => Promise<void>;
  getM4GateForEnv?: (
    env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
  ) => M4GatePort | undefined;
  onTabClaimed?: (tabId: number, url?: string) => void;
  onTabReleased?: (tabId: number, closed: boolean) => void;
  onLeaseChanged?: (
    tabId: number,
    lease: LeaseRecord | null,
    reason: string,
    prevLeaseGeneration?: string,
  ) => void;
  tabsApi?: TabsApiLike;
  tabGroupsApi?: TabGroupsApiLike;
  windowsApi?: WindowsApiLike;
  webNavigationApi?: WebNavigationApiLike;
  onLeaseExpiryScheduled?: (whenMs: number) => void;
  onSessionDisplaced?: (lease: LeaseRecord, reason: string) => void;
  getIdentity: () => {
    profileId: ProfileId;
    browserSessionId: BrowserSessionId;
    instanceId: InstanceId;
    profileLabel?: string | null;
    extensionVersion?: string;
  };
  getHostGeneration?: () => HostGeneration | null;
  isConnected?: () => boolean;
  isPaused?: () => boolean;
  getAutonomyMode?: () => AutonomyMode;
  getActiveDialogs?: () => ActiveDialogEntry[];
  getPendingApprovals?: () => ApprovalSummary[];
  useTabGroup?: boolean;
  screenshotTimeoutMs?: number;
  screenshotOrphanCeilingMs?: number;
  navigationTimeoutMs?: number;
  now?: () => number;
  randomHex?: (byteLength?: number) => string;
}

function defaultRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function inFlightKey(portGeneration: number, requestId: string): string {
  return `${portGeneration}:${requestId}`;
}

interface InFlightRequest {
  portGeneration: number;
  requestId: string;
  clientSessionId: string;
  connectionId?: ConnectionId;
  session?: string;
  tabId?: number;
  category: RequestCategory;
  controller: AbortController;
}

function classifyRequestCategory(
  env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
): RequestCategory {
  if (env.kind === "upload_dispatch") return "mutation";
  switch (env.command.tool) {
    case "browser_status":
      return "status";
    case "browser_tab_list":
      return "tab_meta";
    case "browser_tab_open":
    case "browser_tab_claim":
    case "browser_tab_release":
      return "tab_mut";
    case "browser_snapshot":
    case "browser_read_text":
    case "browser_screenshot":
    case "browser_console":
    case "browser_network":
    case "browser_downloads":
      return "read";
    case "browser_wait":
      return env.command.params.condition.kind === "approval" ? "approval_wait" : "wait";
    case "browser_request_human":
      return "handoff";
    case "browser_dialog":
      return "dialog";
    default:
      return "mutation";
  }
}

function originFromUrlString(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : rawUrl;
  } catch {
    return rawUrl || "about:blank";
  }
}

interface TopFrameCommitRecord {
  source: "webnav" | "cdp";
  url: string;
  atMs: number;
}

/**
 * Thin command & control envelope router delegating to:
 * - `tab-handlers.ts` (tab list/open/claim/release)
 * - `read-handlers.ts` (snapshot/read_text/screenshot)
 * - `navigation-wait.ts` (navigate)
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
    let count = 0;
    for (const entry of this.inFlight.values()) {
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(createAbortError(reason));
        count += 1;
      }
    }
    return count;
  }

  public abortSessionRequests(
    clientSessionId: string,
    session: string,
    reason = "Session displaced.",
    options?: { tabId?: number; excludeRequestId?: string },
  ): number {
    let count = 0;
    for (const entry of this.inFlight.values()) {
      if (
        entry.clientSessionId === clientSessionId &&
        entry.session === session &&
        (options?.tabId === undefined || entry.tabId === options.tabId) &&
        (options?.excludeRequestId === undefined ||
          entry.requestId !== options.excludeRequestId) &&
        !entry.controller.signal.aborted
      ) {
        entry.controller.abort(createAbortError(reason));
        count += 1;
      }
    }
    return count;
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
    let count = 0;
    for (const entry of this.inFlight.values()) {
      if (entry.tabId !== tabId || entry.controller.signal.aborted) continue;
      if (
        entry.category === "read" ||
        entry.category === "wait" ||
        entry.category === "dialog"
      ) {
        entry.controller.abort(createAbortError(reason));
        count += 1;
      }
    }
    return count;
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
    const nowMs = this.now();
    let normalizedUrl: string;
    try {
      const parsed = new URL(url);
      parsed.hash = "";
      normalizedUrl = parsed.href;
    } catch {
      const hashIdx = url.indexOf("#");
      normalizedUrl = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
    }
    const prev = this.lastTopFrameCommitByTab.get(tabId);
    if (
      prev &&
      prev.source !== source &&
      prev.url === normalizedUrl &&
      nowMs - prev.atMs < 500
    ) {
      // Consume the paired entry so a subsequent navigation starts fresh.
      this.lastTopFrameCommitByTab.delete(tabId);
      return;
    }
    this.lastTopFrameCommitByTab.set(tabId, { source, url: normalizedUrl, atMs: nowMs });
    this.targetResolver.onDocumentNavigated(tabId);
    await this.policy.bumpDocumentGeneration(tabId);
    await this.approvalStore?.invalidateForTab(tabId, undefined, "top_frame_navigation");
  }

  public onEmergencyStop(): void {
    this.abortAll("Emergency stop activated.");
    this.tabScheduler?.onEmergencyStop();
  }

  public async handleTabRemoved(tabId: number): Promise<void> {
    this.lastTopFrameCommitByTab.delete(tabId);
    this.tabScheduler?.onTabRemoved(tabId);
    this.lifecycleTracker?.onPhysicalDetach(tabId);
    this.downloadTracker?.onTabClosed(tabId);
    void this.humanHandoff?.onTabClosed(tabId).catch(() => undefined);
    void this.approvalStore?.invalidateForTab(tabId, undefined, "tab_closed").catch(() => undefined);
    void this.consoleBuffer?.clear(tabId).catch(() => undefined);
    void this.networkBuffer?.clear(tabId).catch(() => undefined);
    await withTabLock(this.tabClaimLocks, tabId, async () => {
      const existing = this.policy.getLeaseForTab(tabId);
      const released = existing
        ? await this.policy.releaseTabLease(
            tabId,
            existing.session,
            "tab_closed",
            existing.leaseGeneration,
          )
        : undefined;
      if (!this.policy.getLeaseForTab(tabId)) {
        this.policy.clearTabNavFloor(tabId);
      }
      this.targetResolver.onTabDetached(tabId);
      const liveAttGen = this.debuggerTransport.getAttachmentGeneration(tabId);
      if (this.attachmentCoordinator) {
        const physicalAttachId = this.attachmentCoordinator.getPhysicalAttachId(tabId);
        if (physicalAttachId) {
          this.dialogCoordinator?.onPhysicalDetach(tabId, physicalAttachId, "browser");
        }
        await this.attachmentCoordinator.detachTab(tabId, "tab_closed", {
          expectedLogicalGeneration: liveAttGen,
          origin: "browser",
        });
      } else if (liveAttGen !== undefined) {
        await this.debuggerTransport.detach(tabId, liveAttGen);
      } else {
        await this.debuggerTransport.detach(tabId);
      }
      if (released) {
        this.onLeaseChanged?.(tabId, null, "tab_closed", released.leaseGeneration);
        this.onSessionDisplaced?.(released, "tab_closed");
      }
      this.onTabReleased?.(tabId, true);
    });
  }

  private scheduleNextExpiryAlarm(): void {
    const earliest = this.policy.getEarliestGraceExpiryMs();
    if (earliest !== null) {
      this.onLeaseExpiryScheduled?.(earliest + 25);
    }
  }

  public async sweepExpiredLeases(
    onLeaseExpired?: (lease: LeaseRecord) => void,
  ): Promise<LeaseRecord[]> {
    const nowMs = this.now();
    const candidates: Array<{ tabId: number; leaseGeneration: string }> = [];
    for (const lease of this.policy.listLeasesIncludingExpired()) {
      if (lease.graceExpiresAtMs !== undefined && nowMs > lease.graceExpiresAtMs) {
        candidates.push({ tabId: lease.tabId, leaseGeneration: lease.leaseGeneration });
      }
    }

    const expired: LeaseRecord[] = [];
    for (const candidate of candidates) {
      await withTabLock(this.tabClaimLocks, candidate.tabId, async () => {
        const current = this.policy.getLeaseForTab(candidate.tabId);
        if (!current) return;
        if (current.leaseGeneration !== candidate.leaseGeneration) return;
        if (current.graceExpiresAtMs === undefined || this.now() <= current.graceExpiresAtMs) {
          return;
        }
        const released = await this.policy.releaseTabLease(
          candidate.tabId,
          current.session,
          "grace_expired",
          current.leaseGeneration,
        );
        if (!released) return;
        expired.push(released);
        void this.approvalStore?.invalidateForLease(candidate.tabId, released.leaseGeneration, "grace_expired").catch(() => undefined);
        this.onLeaseChanged?.(candidate.tabId, null, "grace_expired", released.leaseGeneration);
        if (!this.policy.getLeaseForTab(candidate.tabId)) {
          this.targetResolver.onTabDetached(candidate.tabId);
          const liveAttGen = this.debuggerTransport.getAttachmentGeneration(candidate.tabId);
          if (this.attachmentCoordinator) {
            await this.attachmentCoordinator.detachTab(candidate.tabId, "grace_expired", {
              expectedLogicalGeneration: liveAttGen,
              origin: "programmatic",
            });
          } else if (liveAttGen !== undefined) {
            await this.debuggerTransport.detach(candidate.tabId, liveAttGen);
          } else {
            await this.debuggerTransport.detach(candidate.tabId);
          }
          this.onTabReleased?.(candidate.tabId, false);
        }
        onLeaseExpired?.(released);
      });
    }

    if (candidates.length === 0) {
      // Fallback for any expired frozen lease not yet swept.
      const fallbackExpired = await this.policy.expireFrozenLeases();
      for (const lease of fallbackExpired) {
        await withTabLock(this.tabClaimLocks, lease.tabId, async () => {
          if (!this.policy.getLeaseForTab(lease.tabId)) {
            void this.approvalStore
              ?.invalidateForLease(lease.tabId, lease.leaseGeneration, "grace_expired")
              .catch(() => undefined);
            this.onLeaseChanged?.(lease.tabId, null, "grace_expired", lease.leaseGeneration);
            this.targetResolver.onTabDetached(lease.tabId);
            const liveAttGen = this.debuggerTransport.getAttachmentGeneration(lease.tabId);
            if (this.attachmentCoordinator) {
              await this.attachmentCoordinator.detachTab(lease.tabId, "grace_expired", {
                expectedLogicalGeneration: liveAttGen,
                origin: "programmatic",
              });
            } else if (liveAttGen !== undefined) {
              await this.debuggerTransport.detach(lease.tabId, liveAttGen);
            } else {
              await this.debuggerTransport.detach(lease.tabId);
            }
            this.onTabReleased?.(lease.tabId, false);
          }
        });
        expired.push(lease);
        onLeaseExpired?.(lease);
      }
    }

    this.scheduleNextExpiryAlarm();
    return expired;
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
    if (isPortCurrent && !isPortCurrent()) {
      return;
    }
    if (isHostRestart) {
      await this.policy.freezeAllForHostRestart();
    }

    // Capture per-tab detach epochs before awaiting getTargets() so any
    // canceled_by_user detach occurring mid-IPC prevents stale restoration.
    const preDetachEpochs = new Map<number, number>();
    for (const lease of this.policy.listLeases()) {
      if (typeof this.debuggerTransport.getDetachEpoch === "function") {
        preDetachEpochs.set(lease.tabId, this.debuggerTransport.getDetachEpoch(lease.tabId));
      }
    }

    // Do NOT swallow getTargets() errors: fail/propagate so onReconcile retries.
    const liveTargets = await this.debuggerTransport.getTargets();

    // Fence state mutation if the native port rotated during getTargets().
    if (isPortCurrent && !isPortCurrent()) {
      return;
    }

    const liveTabIds = new Set<number>();
    const liveAttachedTabIds = new Set<number>();
    const attachedTabIds = new Set<number>();
    for (const target of liveTargets) {
      if (typeof target.tabId === "number") {
        liveTabIds.add(target.tabId);
        if (target.attached) {
          liveAttachedTabIds.add(target.tabId);
        }
      }
    }

    if (this.attachmentCoordinator) {
      for (const lease of this.policy.listLeases()) {
        if (isPortCurrent && !isPortCurrent()) {
          return;
        }
        const isLiveAttached = liveAttachedTabIds.has(lease.tabId);
        const result = await this.attachmentCoordinator.reconcileAttachment(
          lease.tabId,
          lease,
          isLiveAttached,
          preDetachEpochs.get(lease.tabId),
          isPortCurrent ? { isCurrent: isPortCurrent } : undefined,
        );
        if (isPortCurrent && !isPortCurrent()) {
          return;
        }
        if (result.mode === "warm_reconnect") {
          // Preserve physical attachment, active dialog, and drain state.
          attachedTabIds.add(lease.tabId);
          if (
            result.nextGeneration !== undefined &&
            lease.attachmentGeneration !== result.nextGeneration
          ) {
            await this.policy.updateAttachmentGenerationIfMatches(
              lease.tabId,
              lease.attachmentGeneration,
              result.nextGeneration,
            );
          }
        } else if (result.mode === "cold_adoption") {
          // Single owner of dialog adoption and generation persistence is attachmentCoordinator.reconcileAttachment.
          attachedTabIds.add(lease.tabId);
        } else if (result.mode === "detached") {
          this.targetResolver.onTabDetached(lease.tabId);
          if (lease.attachmentGeneration !== undefined) {
            await this.policy.updateAttachmentGenerationIfMatches(
              lease.tabId,
              lease.attachmentGeneration,
              undefined,
            );
          }
        } else if (result.mode === "none" && lease.attachmentGeneration !== undefined) {
          const readiness = this.attachmentCoordinator.getReadiness(lease.tabId);
          if (readiness !== "detaching" && readiness !== "detach_failed") {
            await this.policy.updateAttachmentGenerationIfMatches(
              lease.tabId,
              lease.attachmentGeneration,
              undefined,
            );
          }
        }
      }
    } else {
      for (const target of liveTargets) {
        if (typeof target.tabId === "number" && target.attached && !attachedTabIds.has(target.tabId)) {
          const lease = this.policy.getLeaseForTab(target.tabId);
          // Only adopt an already-attached target when we previously recorded
          // an attachmentGeneration on the lease AND the user did not detach it.
          if (
            lease?.attachmentGeneration &&
            !this.debuggerTransport.isUserDetached?.(target.tabId)
          ) {
            if (typeof this.debuggerTransport.allocateRestoredAttachmentGeneration === "function") {
              const newGen = await this.debuggerTransport.allocateRestoredAttachmentGeneration(
                target.tabId,
                preDetachEpochs.get(target.tabId),
              );
              if (newGen !== undefined) {
                attachedTabIds.add(target.tabId);
                await this.policy.updateAttachmentGeneration(target.tabId, newGen);
              }
            } else {
              attachedTabIds.add(target.tabId);
              this.debuggerTransport.restoreAttachment?.(
                target.tabId,
                lease.attachmentGeneration,
              );
            }
          }
        }
      }
    }

    // Preserve leases for tabs that still exist in Chrome even if debugger is detached.
    if (this.tabsApi) {
      for (const lease of this.policy.listLeases()) {
        if (liveTabIds.has(lease.tabId)) continue;
        try {
          const tab = await this.tabsApi.get(lease.tabId);
          if (typeof tab.id === "number") {
            liveTabIds.add(tab.id);
          }
        } catch {
          // Tab is closed — will be pruned below.
        }
      }
    }

    if (isPortCurrent && !isPortCurrent()) {
      return;
    }

    const removed = await this.policy.reconcileWithTargets(liveTabIds);
    for (const lease of removed) {
      this.targetResolver.onTabDetached(lease.tabId);
      if (this.attachmentCoordinator) {
        await this.attachmentCoordinator.detachTab(lease.tabId, "reconcile_removed", {
          origin: "programmatic",
        });
      } else {
        await this.debuggerTransport.detach(lease.tabId);
      }
      if (!this.policy.getLeaseForTab(lease.tabId)) {
        void this.approvalStore
          ?.invalidateForLease(lease.tabId, lease.leaseGeneration, "reconcile_removed")
          .catch(() => undefined);
        this.onLeaseChanged?.(lease.tabId, null, "reconcile_removed", lease.leaseGeneration);
        this.onTabReleased?.(lease.tabId, true);
      }
    }

    if (!this.attachmentCoordinator) {
      // Clear persisted attachmentGeneration and stale local attachment state
      // only for tabs that have NO attached target (never wipe an attached page
      // target just because an OOPIF/sub-target shares its tabId with attached: false).
      for (const target of liveTargets) {
        if (typeof target.tabId === "number" && !attachedTabIds.has(target.tabId)) {
          this.targetResolver.onTabDetached(target.tabId);
          this.debuggerTransport.clearLocalAttachment?.(target.tabId);
        }
      }
      for (const lease of this.policy.listLeases()) {
        const isLiveAttached = attachedTabIds.has(lease.tabId);
        if (!isLiveAttached) {
          this.targetResolver.onTabDetached(lease.tabId);
          this.debuggerTransport.clearLocalAttachment?.(lease.tabId);
        }
        const liveGen = isLiveAttached
          ? this.debuggerTransport.getAttachmentGeneration(lease.tabId)
          : undefined;
        if (lease.attachmentGeneration !== liveGen) {
          await this.policy.updateAttachmentGeneration(lease.tabId, liveGen);
        }
      }
    }

    this.scheduleNextExpiryAlarm();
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

      case "cancel": {
        for (const entry of this.inFlight.values()) {
          if (
            entry.requestId === env.requestId &&
            entry.clientSessionId === env.clientSessionId &&
            (ctx.portGeneration === undefined || entry.portGeneration === ctx.portGeneration)
          ) {
            entry.controller.abort(createAbortError(env.reason ?? "Cancelled by client."));
          }
        }
        return null;
      }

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

      case "client_disconnected": {
        for (const entry of this.inFlight.values()) {
          if (
            entry.clientSessionId === env.clientSessionId &&
            entry.connectionId === env.connectionId
          ) {
            entry.controller.abort(
              createAbortError(`Client disconnected: ${env.reason}`),
            );
          }
        }
        await this.policy.freezeForDisconnect(
          env.clientSessionId,
          env.connectionId,
          env.reason,
        );
        this.scheduleNextExpiryAlarm();
        return null;
      }

      case "session_closed": {
        const targetTabIds = new Set<number>(env.tabIds);
        if (env.session) {
          for (const lease of this.policy.listLeases()) {
            if (lease.session === env.session && lease.clientSessionId === env.clientSessionId) {
              targetTabIds.add(lease.tabId);
            }
          }
        } else if (env.tabIds.length === 0) {
          for (const lease of this.policy.listLeases()) {
            if (lease.clientSessionId === env.clientSessionId) {
              targetTabIds.add(lease.tabId);
            }
          }
        }
        for (const tabId of targetTabIds) {
          await withTabLock(this.tabClaimLocks, tabId, async () => {
            const lease = this.policy.getLeaseForTab(tabId);
            if (!lease) return;
            if (lease.clientSessionId !== env.clientSessionId) return;
            if (env.session && lease.session !== env.session) return;
            if (env.leaseGeneration && lease.leaseGeneration !== env.leaseGeneration) return;
            // Only abort requests after verifying lease identity/generation matches.
            this.abortSessionRequests(lease.clientSessionId, lease.session, env.reason);
            const released = await this.policy.releaseTabLease(
              tabId,
              lease.session,
              env.reason,
              lease.leaseGeneration,
            );
            if (released && !this.policy.getLeaseForTab(tabId)) {
              void this.approvalStore?.invalidateForLease(tabId, lease.leaseGeneration, env.reason).catch(() => undefined);
              this.onLeaseChanged?.(tabId, null, env.reason, lease.leaseGeneration);
              this.targetResolver.onTabDetached(tabId);
              const liveAttGen = this.debuggerTransport.getAttachmentGeneration(tabId);
              if (this.attachmentCoordinator) {
                await this.attachmentCoordinator.detachTab(tabId, env.reason, {
                  expectedLogicalGeneration: liveAttGen,
                  origin: "programmatic",
                });
              } else if (liveAttGen !== undefined) {
                await this.debuggerTransport.detach(tabId, liveAttGen);
              } else {
                await this.debuggerTransport.detach(tabId);
              }
              this.onTabReleased?.(tabId, false);
            }
          });
        }
        return null;
      }

      case "request":
        return this.handleRequest(env, ctx);

      case "upload_dispatch":
        return this.handleUploadDispatch(env, ctx);

      default:
        return null;
    }
  }

  private async handleRequest(
    env: Extract<Envelope, { kind: "request" }>,
    ctx: RequestDispatchContext,
  ): Promise<Envelope> {
    const portGeneration = ctx.portGeneration ?? 0;
    const key = inFlightKey(portGeneration, env.id);
    const controller = new AbortController();

    const onExternalAbort = (): void => {
      controller.abort(ctx.signal?.reason ?? createAbortError("Connection aborted."));
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onExternalAbort();
      } else {
        ctx.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const reqTabId = (env.command.params as { tabId?: unknown } | undefined)?.tabId;
    this.inFlight.set(key, {
      portGeneration,
      requestId: env.id,
      clientSessionId: env.clientSessionId,
      connectionId: env.connectionId ?? undefined,
      session: env.session ?? undefined,
      tabId: typeof reqTabId === "number" ? reqTabId : undefined,
      category: classifyRequestCategory(env),
      controller,
    });

    const deadlineMs =
      typeof env.deadlineMs === "number" && env.deadlineMs > 0
        ? env.deadlineMs
        : this.navigationTimeoutMs;
    const deadlineAt = this.now() + deadlineMs;
    const timer = setTimeout(() => {
      controller.abort(createAbortError("Request deadline exceeded."));
    }, deadlineMs);

    try {
      const result = await this.dispatchCommand(env, controller.signal, deadlineAt);
      return {
        v: 1,
        kind: "response",
        id: env.id,
        body: { status: "ok", result },
      };
    } catch (err) {
      const protocolError = this.normalizeError(err, controller.signal, env.command.tool);
      return {
        v: 1,
        kind: "response",
        id: env.id,
        body: { status: "error", error: protocolError },
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onExternalAbort);
      const current = this.inFlight.get(key);
      if (current && current.controller === controller) {
        this.inFlight.delete(key);
      }
    }
  }

  private async handleUploadDispatch(
    env: Extract<Envelope, { kind: "upload_dispatch" }>,
    ctx: RequestDispatchContext,
  ): Promise<Envelope> {
    const portGeneration = ctx.portGeneration ?? 0;
    const key = inFlightKey(portGeneration, env.id);
    const controller = new AbortController();

    const onExternalAbort = (): void => {
      controller.abort(ctx.signal?.reason ?? createAbortError("Connection aborted."));
    };
    if (ctx.signal) {
      if (ctx.signal.aborted) {
        onExternalAbort();
      } else {
        ctx.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    this.inFlight.set(key, {
      portGeneration,
      requestId: env.id,
      clientSessionId: env.clientSessionId,
      connectionId: env.connectionId ?? undefined,
      session: env.session,
      tabId: env.tabId,
      category: "mutation",
      controller,
    });

    const deadlineMs =
      typeof env.deadlineMs === "number" && env.deadlineMs > 0
        ? env.deadlineMs
        : this.navigationTimeoutMs;
    const deadlineAt = this.now() + deadlineMs;
    const timer = setTimeout(() => {
      controller.abort(createAbortError("Request deadline exceeded."));
    }, deadlineMs);

    try {
      if (controller.signal.aborted) {
        throw controller.signal.reason ?? createAbortError();
      }
      if (typeof env.profileId === "string" && env.profileId !== "") {
        const currentProfileId = this.getIdentity().profileId;
        if (env.profileId !== currentProfileId) {
          throw new PolicyError(
            makeProtocolError(
              "PROFILE_NOT_FOUND",
              `Requested profile "${env.profileId}" does not match connected profile "${currentProfileId}".`,
              "not_started",
              false,
            ),
          );
        }
      }
      this.assertNotPaused();
      this.assertNotBlockedForHandoff(env.tabId, "browser_upload_files");
      if (!env.connectionId) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_NOT_CONTROLLED",
            "Active session handle and connectionId are required.",
            "not_started",
            false,
          ),
        );
      }
      const check = this.policy.verifyLeaseOwner(env.tabId, env.session, env.connectionId);
      if (!check.ok) {
        throw new PolicyError(check.error);
      }
      if (!this.uploadHandler) {
        throw new PolicyError(
          makeProtocolError(
            "INTERNAL_ERROR",
            "Upload handler is not configured.",
            "not_started",
            false,
          ),
        );
      }
      const gate = this.getM4GateForEnv(env);
      const uploadReqEnv: Extract<Envelope, { kind: "request" }> = {
        v: 1,
        kind: "request",
        id: env.id,
        clientSessionId: env.clientSessionId,
        connectionId: env.connectionId,
        profileId: env.profileId,
        session: env.session,
        deadlineMs: env.deadlineMs,
        approvalContinuation: env.approvalContinuation,
        command: {
          tool: "browser_upload_files",
          params: {
            tabId: env.tabId,
            target: env.target,
            stagingIds: env.stagingIds,
            dispatchEvents: env.dispatchEvents,
          },
        },
      };
      const data = await this.uploadHandler.uploadFiles(
        {
          env: uploadReqEnv,
          tabId: env.tabId,
          target: env.target,
          stagingIds: env.stagingIds,
          resolvedFiles: env.resolvedFiles,
          dispatchEvents: env.dispatchEvents,
          approvalContinuation: env.approvalContinuation,
        },
        check.lease,
        deadlineAt,
        controller.signal,
        gate,
      );
      return {
        v: 1,
        kind: "response",
        id: env.id,
        body: {
          status: "ok",
          result: {
            tool: "browser_upload_files",
            data,
          },
        },
      };
    } catch (err) {
      const protocolError = this.normalizeError(err, controller.signal, "browser_upload_files");
      return {
        v: 1,
        kind: "response",
        id: env.id,
        body: { status: "error", error: protocolError },
      };
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onExternalAbort);
      const current = this.inFlight.get(key);
      if (current && current.controller === controller) {
        this.inFlight.delete(key);
      }
    }
  }

  private normalizeError(
    err: unknown,
    signal: AbortSignal,
    commandTool?: CommandName,
  ): ProtocolError {
    // Progress-aware structured errors take strict precedence over generic abort/timeout mapping.
    if (err instanceof PolicyError) {
      return err.protocolError;
    }
    if (typeof err === "object" && err !== null && "protocolError" in err) {
      return (err as { protocolError: ProtocolError }).protocolError;
    }
    if (signal.aborted || isAbortError(err)) {
      const reason = signal.reason instanceof Error ? signal.reason.message : "Request cancelled.";
      const isTimeout = reason.toLowerCase().includes("deadline");
      const retryable =
        isTimeout && commandTool !== undefined && NON_MUTATING_TOOLS.has(commandTool);
      return makeProtocolError(
        isTimeout ? "TIMEOUT" : "CANCELLED",
        reason,
        "unknown",
        retryable,
      );
    }
    const message = sanitizeOutgoingString(err instanceof Error ? err.message : String(err));
    return makeProtocolError("INTERNAL_ERROR", message, "unknown", false);
  }

  private assertNotPaused(): void {
    if (this.isEffectivelyPaused()) {
      throw new PolicyError(
        makeProtocolError(
          "PAUSED_BY_USER",
          "Browser control is paused by the user.",
          "not_started",
          false,
        ),
      );
    }
  }

  private assertNotBlockedForHandoff(
    tabId: number,
    commandName: CommandName,
    waitKind?: WaitCondition["kind"],
  ): void {
    if (
      this.humanHandoff &&
      !this.humanHandoff.isOperationAllowedDuringHandoff(tabId, commandName, waitKind)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "PAUSED_BY_USER",
          `Tab ${tabId} is waiting for human control (${this.humanHandoff.getTabState(tabId)}).`,
          "not_started",
          false,
        ),
      );
    }
  }

  private getM4GateForEnv(
    env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
  ): M4GatePort | undefined {
    if (this.externalGetM4GateForEnv) {
      return this.externalGetM4GateForEnv(env);
    }
    if (!this.policyEngine || !this.approvalStore) {
      return undefined;
    }
    const id = this.getIdentity();
    return createM4Gate({
      profileId: id.profileId,
      browserSessionId: id.browserSessionId,
      requester: {
        clientSessionId: env.clientSessionId,
        connectionId: env.connectionId ?? undefined,
        session: env.session ?? undefined,
      },
      approvalContinuation: env.approvalContinuation,
      policyEngine: this.policyEngine,
      approvalStore: this.approvalStore,
    });
  }

  private makeRequesterContext(
    env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
  ): RequesterContext {
    return {
      clientSessionId: env.clientSessionId,
      connectionId: env.connectionId ?? undefined,
      session: env.session ?? undefined,
    };
  }

  private assertMutationAllowed(signal: AbortSignal): void {
    if (signal.aborted) {
      throw signal.reason ?? createAbortError();
    }
    this.assertNotPaused();
  }

  private assertOwnership(
    tabId: number,
    env: Extract<Envelope, { kind: "request" }>,
  ): LeaseRecord {
    if (!env.session || !env.connectionId) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_NOT_CONTROLLED",
          "Active session handle and connectionId are required.",
          "not_started",
          false,
        ),
      );
    }
    const check = this.policy.verifyLeaseOwner(tabId, env.session, env.connectionId);
    if (!check.ok) {
      throw new PolicyError(check.error);
    }
    return check.lease;
  }

  private buildRuntimeState(tabId: number, executing = false): TabRuntimeState {
    if (this.tabScheduler) {
      const snap = this.tabScheduler.getRuntimeStateSnapshot(tabId);
      return {
        ...snap.state,
        execution: executing ? "executing" : snap.execution,
        humanAuthority: this.isEffectivelyPaused() ? "paused" : snap.state.humanAuthority,
      };
    }
    const attached = this.debuggerTransport.isAttached(tabId);
    const activeDialog = this.dialogCoordinator?.getActiveDialog(tabId);
    const activeDialogGeneration =
      activeDialog &&
      (activeDialog.state === "open" ||
        activeDialog.state === "handling" ||
        activeDialog.state === "uncertain")
        ? activeDialog.dialogGeneration
        : null;
    return {
      attachment: attached ? "attached" : "detached",
      execution: executing ? "executing" : "idle",
      humanAuthority: this.isEffectivelyPaused() ? "paused" : "active",
      activeDialogGeneration,
    };
  }

  private getTabHandlerDeps() {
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
      assertMutationAllowed: (signal: AbortSignal) => this.assertMutationAllowed(signal),
      assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
        this.assertOwnership(tabId, env),
      buildRuntimeState: (tabId: number, executing?: boolean) =>
        this.buildRuntimeState(tabId, executing),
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
      getM4GateForEnv: (env: Extract<Envelope, { kind: "request" }>) => this.getM4GateForEnv(env),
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
    return {
      policy: this.policy,
      debuggerTransport: this.debuggerTransport,
      tabsApi: this.tabsApi,
      targetResolver: this.targetResolver,
      attachmentCoordinator: this.attachmentCoordinator,
      dialogCoordinator: this.dialogCoordinator,
      tabScheduler: this.tabScheduler,
      isEffectivelyPaused: () => this.isEffectivelyPaused(),
      assertNotPaused: () => this.assertNotPaused(),
      assertMutationAllowed: (signal: AbortSignal) => this.assertMutationAllowed(signal),
      assertOwnership: (tabId: number, env: Extract<Envelope, { kind: "request" }>) =>
        this.assertOwnership(tabId, env),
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

  private requireActionExecutor(): ActionExecutorPort {
    if (!this.actionExecutor) {
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "Action executor is not configured.",
          "not_started",
          false,
        ),
      );
    }
    return this.actionExecutor;
  }

  private async dispatchCommand(
    env: Extract<Envelope, { kind: "request" }>,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<CommandResponse> {
    if (signal.aborted) {
      throw signal.reason ?? createAbortError();
    }

    // Explicit profileId targeting must match this profile.
    if (typeof env.profileId === "string" && env.profileId !== "") {
      const currentProfileId = this.getIdentity().profileId;
      if (env.profileId !== currentProfileId) {
        throw new PolicyError(
          makeProtocolError(
            "PROFILE_NOT_FOUND",
            `Requested profile "${env.profileId}" does not match connected profile "${currentProfileId}".`,
            "not_started",
            false,
          ),
        );
      }
    }

    switch (env.command.tool) {
      case "browser_status":
        return {
          tool: "browser_status",
          data: await this.handleStatus(this.makeRequesterContext(env)),
        };

      case "browser_tab_list":
        return {
          tool: "browser_tab_list",
          data: await handleTabList(this.getTabHandlerDeps(), env.command.params),
        };

      case "browser_tab_open":
        return {
          tool: "browser_tab_open",
          data: await handleTabOpen(this.getTabHandlerDeps(), env, env.command.params, signal),
        };

      case "browser_tab_claim":
        return {
          tool: "browser_tab_claim",
          data: await handleTabClaim(this.getTabHandlerDeps(), env, env.command.params, signal),
        };

      case "browser_tab_release":
        return {
          tool: "browser_tab_release",
          data: await handleTabRelease(this.getTabHandlerDeps(), env, env.command.params, signal),
        };

      case "browser_snapshot":
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_snapshot");
        return {
          tool: "browser_snapshot",
          data: await handleSnapshot(this.getReadHandlerDeps(), env, env.command.params, signal),
        };

      case "browser_read_text":
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_read_text");
        return {
          tool: "browser_read_text",
          data: await handleReadText(this.getReadHandlerDeps(), env, env.command.params, signal),
        };

      case "browser_screenshot":
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_screenshot");
        return {
          tool: "browser_screenshot",
          data: await handleScreenshot(
            this.getReadHandlerDeps(),
            env,
            env.command.params,
            signal,
            deadlineAt,
          ),
        };

      case "browser_console": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_console");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        if (!this.consoleBuffer) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Console buffer is not configured.",
              "not_started",
              false,
            ),
          );
        }
        if (this.ensureConsoleEnabled) {
          await this.ensureConsoleEnabled(env.command.params.tabId, lease, signal);
        }
        return {
          tool: "browser_console",
          data: await this.consoleBuffer.read(
            env.command.params,
            lease,
            this.makeRequesterContext(env),
          ),
        };
      }

      case "browser_network": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_network");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        if (!this.networkBuffer) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Network buffer is not configured.",
              "not_started",
              false,
            ),
          );
        }
        if (this.ensureNetworkEnabled) {
          await this.ensureNetworkEnabled(env.command.params.tabId, lease, signal);
        }
        return {
          tool: "browser_network",
          data: await this.networkBuffer.read(
            env.command.params,
            lease,
            this.makeRequesterContext(env),
          ),
        };
      }

      case "browser_downloads": {
        if (!this.downloadTracker) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Download tracker is not configured.",
              "not_started",
              false,
            ),
          );
        }
        return {
          tool: "browser_downloads",
          data: await this.downloadTracker.list(
            env.command.params,
            this.makeRequesterContext(env),
          ),
        };
      }

      case "browser_eval": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_eval");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        if (!this.evalHandler) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Eval handler is not configured.",
              "not_started",
              false,
            ),
          );
        }
        const gate = this.getM4GateForEnv(env);
        return {
          tool: "browser_eval",
          data: await this.evalHandler.evaluate(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
            gate,
          ),
        };
      }

      case "browser_request_human": {
        const lease = this.assertOwnership(env.command.params.tabId, env);
        if (!this.humanHandoff) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Human handoff manager is not configured.",
              "not_started",
              false,
            ),
          );
        }
        return {
          tool: "browser_request_human",
          data: await this.humanHandoff.requestHuman({
            env,
            params: env.command.params,
            lease,
            deadlineAtMs: deadlineAt,
            signal,
          }),
        };
      }

      case "browser_upload_files":
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            "browser_upload_files cannot be invoked via generic request; use host-only upload_dispatch.",
            "not_started",
            false,
          ),
        );

      case "browser_navigate":
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_navigate");
        return {
          tool: "browser_navigate",
          data: await this.handleNavigate(env, env.command.params, signal, deadlineAt),
        };

      case "browser_click": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_click");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_click",
          data: await this.requireActionExecutor().click(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_type": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_type");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_type",
          data: await this.requireActionExecutor().type(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_press_key": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_press_key");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_press_key",
          data: await this.requireActionExecutor().pressKey(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_fill_form": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_fill_form");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_fill_form",
          data: await this.requireActionExecutor().fillForm(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_pointer": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_pointer");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_pointer",
          data: await this.requireActionExecutor().pointer(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_scroll": {
        this.assertNotPaused();
        this.assertNotBlockedForHandoff(env.command.params.tabId, "browser_scroll");
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_scroll",
          data: await this.requireActionExecutor().scroll(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      case "browser_dialog":
        return {
          tool: "browser_dialog",
          data: await this.handleDialog(env, env.command.params, signal),
        };

      case "browser_wait": {
        if (!this.waitHandlers) {
          throw new PolicyError(
            makeProtocolError(
              "INTERNAL_ERROR",
              "Wait handlers are not configured.",
              "not_started",
              false,
            ),
          );
        }
        // Approval observer MUST run BEFORE assertOwnership() and handoff barriers
        // so unbound (tabId: 0), takeover, and active-dialog approval waits succeed.
        if (env.command.params.condition.kind === "approval") {
          const existingLease = this.policy.getLeaseForTab(env.command.params.tabId);
          const syntheticLease: LeaseRecord = existingLease ?? {
            tabId: env.command.params.tabId,
            session: env.session ?? "sess_approval_observer",
            ownerConnectionId: env.connectionId ?? "conn_approval_observer",
            clientSessionId: env.clientSessionId,
            leaseGeneration: "0",
            documentGeneration: "0",
            resumeCredential: "",
          };
          return {
            tool: "browser_wait",
            data: await this.waitHandlers.wait(
              env,
              env.command.params,
              syntheticLease,
              deadlineAt,
              signal,
            ),
          };
        }
        this.assertNotBlockedForHandoff(
          env.command.params.tabId,
          "browser_wait",
          env.command.params.condition.kind,
        );
        const lease = this.assertOwnership(env.command.params.tabId, env);
        return {
          tool: "browser_wait",
          data: await this.waitHandlers.wait(
            env,
            env.command.params,
            lease,
            deadlineAt,
            signal,
          ),
        };
      }

      default:
        throw new PolicyError(
          makeProtocolError(
            "INVALID_PARAMS",
            `Command "${(env.command as { tool: string }).tool}" is not implemented.`,
            "not_started",
            false,
          ),
        );
    }
  }

  private async handleDialog(
    env: Extract<Envelope, { kind: "request" }>,
    params: DialogInput,
    signal: AbortSignal,
  ): Promise<DialogOutput> {
    this.assertNotPaused();
    this.assertNotBlockedForHandoff(params.tabId, "browser_dialog");
    if (!this.dialogCoordinator) {
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "Dialog coordinator is not configured.",
          "not_started",
          false,
        ),
      );
    }
    const lease = this.assertOwnership(params.tabId, env);
    const requester = this.makeRequesterContext(env);

    // On a tab without a populated frame tree, verify top-level tab URL policy before handling.
    let dialogOriginUrl = "about:blank";
    if (!(this.targetResolver.hasFrameTree?.(params.tabId) ?? false) && this.tabsApi) {
      let tab: chrome.tabs.Tab;
      try {
        tab = await this.tabsApi.get(params.tabId);
      } catch {
        throw new PolicyError(
          makeProtocolError(
            "TAB_NOT_FOUND",
            `Tab ${params.tabId} was not found.`,
            "not_started",
            false,
          ),
        );
      }
      const urlCheck = validateTabUrls(this.policy, tab, true);
      if (!urlCheck.ok) {
        throw new PolicyError(urlCheck.error);
      }
      dialogOriginUrl = getDisplayTabUrl(tab, "about:blank");
    }

    // Context 3: dialog control-lane approval gate (strict mode) while dialog is active.
    const gate = this.getM4GateForEnv(env);
    if (gate) {
      const activeDialogInfo = this.dialogCoordinator.getDialogInfoForRequester(
        params.tabId,
        requester,
      );
      if (activeDialogInfo?.url) {
        dialogOriginUrl = activeDialogInfo.url;
      } else if (dialogOriginUrl === "about:blank" && this.tabsApi) {
        try {
          const tab = await this.tabsApi.get(params.tabId);
          dialogOriginUrl = getDisplayTabUrl(tab, "about:blank");
        } catch {
          // Best-effort metadata fetch.
        }
      }
      const origin = originFromUrlString(dialogOriginUrl);
      const redactedOrigin = this.redactor ? this.redactor.redactUrl(origin) : origin;
      const normalizedParamsHash = await computeNormalizedParamsHash("browser_dialog", params);
      const gateRes = await gate.checkOrConsume({
        context: "dialog_control",
        tabId: params.tabId,
        commandName: "browser_dialog",
        origin: dialogOriginUrl,
        targetOrigins: [origin],
        normalizedParamsHash,
        resolvedTargets: [],
        leaseGeneration: lease.leaseGeneration,
        attachmentGeneration: this.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
        topDocumentGeneration: this.policy.getDocumentGeneration(params.tabId),
        targetFrameDocumentGeneration: this.policy.getDocumentGeneration(params.tabId),
        authorityRevision: this.humanHandoff?.getTabAuthorityRevision(params.tabId) ?? 0,
        dialogGeneration: params.dialogGeneration,
        humanDetails: {
          commandName: "browser_dialog",
          context: "dialog_control",
          tabId: params.tabId,
          origin: redactedOrigin,
          targetOrigins: [redactedOrigin],
          summary: `${params.action === "accept" ? "Accept" : "Dismiss"} ${activeDialogInfo?.dialogType ?? "browser"} dialog on ${redactedOrigin}`,
          actionDescription: `Handle active JavaScript dialog (${params.action})`,
          dialogType: activeDialogInfo?.dialogType,
        },
        redactedSummary: `${params.action === "accept" ? "Accept" : "Dismiss"} dialog on ${redactedOrigin}`,
      });
      if (!gateRes.ok) {
        throw new PolicyError(gateRes.error);
      }
      this.assertMutationAllowed(signal);
      this.assertNotBlockedForHandoff(params.tabId, "browser_dialog");
      this.assertOwnership(params.tabId, env);
    }

    const result = await this.dialogCoordinator.handleDialog(
      params.tabId,
      params,
      lease,
      requester,
      signal,
    );

    let url = "about:blank";
    let title = "";
    if (this.tabsApi) {
      try {
        const tab = await this.tabsApi.get(params.tabId);
        url = getDisplayTabUrl(tab, "about:blank");
        title = tab.title ?? "";
      } catch {
        // Best-effort metadata fetch; never attach debugger.
      }
    }

    // Re-check requester authorization after awaiting metadata fetch so follow-up
    // dialog disclosure always matches current lease/origin policy.
    const followUpDialog = this.dialogCoordinator.getDialogInfoForRequester(
      params.tabId,
      requester,
    );

    const summary = followUpDialog
      ? `Dialog ${result.accepted ? "accepted" : "dismissed"}; follow-up dialog opened`
      : `Dialog ${result.accepted ? "accepted" : "dismissed"}`;

    const delta = buildActionDelta({
      attachmentGeneration: this.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
      documentGeneration: this.policy.getDocumentGeneration(params.tabId),
      url,
      title,
      focusedRef: null,
      runtimeState: this.buildRuntimeState(params.tabId),
      dialog: followUpDialog,
      summary,
      redactor: this.redactor,
    });

    return {
      tabId: params.tabId,
      dialogGeneration: result.dialogGeneration,
      handled: result.handled,
      delta,
    };
  }

  private async handleStatus(requester: RequesterContext = {}): Promise<StatusOutput> {
    const identity = this.getIdentity();
    const hostGeneration = this.getHostGeneration();
    const leases = this.policy.listLeases();
    const controlledTabs: TabSummary[] = [];

    if (this.tabsApi) {
      for (const lease of leases) {
        try {
          const tab = await this.tabsApi.get(lease.tabId);
          controlledTabs.push(
            buildTabSummary(tab, this.buildRuntimeState(lease.tabId), lease, this.redactor),
          );
        } catch {
          // Tab may have just closed before reconciliation ran.
        }
      }
    }

    const activeDialogs: ActiveDialogEntry[] = [];
    if (this.dialogCoordinator) {
      // Ensure requester-aware authorization runs through DialogCoordinator (never attaches debugger).
      const allowedDialogs = this.dialogCoordinator.listActiveDialogsForRequester(requester);
      const allowedByGen = new Set(allowedDialogs.map((d) => d.dialogGeneration));
      for (const lease of leases) {
        const info = this.dialogCoordinator.getDialogInfoForRequester(lease.tabId, requester);
        if (info && allowedByGen.has(info.dialogGeneration)) {
          activeDialogs.push({ tabId: lease.tabId, dialog: info });
        }
      }
    } else {
      activeDialogs.push(...this.getActiveDialogs());
    }

    const connected = this.isConnected();
    const profileLabel = identity.profileLabel ?? null;
    const pendingApprovals = this.approvalStore
      ? this.approvalStore.listPendingForClient(requester.clientSessionId ?? "")
      : this.getPendingApprovals();

    return {
      activeDialogs,
      activeProfileId: identity.profileId,
      autonomyMode: this.getAutonomyMode(),
      browserSessionId: identity.browserSessionId,
      connected,
      controlledTabs,
      hostGeneration,
      instanceId: identity.instanceId,
      paused: this.isEffectivelyPaused(),
      pendingApprovals,
      profileId: identity.profileId,
      profileLabel,
      profiles: [
        {
          browserName: "chrome",
          browserSessionId: identity.browserSessionId,
          connected,
          extensionVersion: identity.extensionVersion ?? "0.1.0",
          hostGeneration: hostGeneration ?? "0",
          isDefault: true,
          profileId: identity.profileId,
          profileLabel,
        },
      ],
      protocolVersion: PROTOCOL_VERSION_MAX,
    };
  }

  private async handleNavigate(
    env: Extract<Envelope, { kind: "request" }>,
    params: NavigateInput,
    signal: AbortSignal,
    deadlineAt: number,
  ): Promise<NavigateOutput> {
    this.assertMutationAllowed(signal);
    const lease = this.assertOwnership(params.tabId, env);

    if (!this.tabsApi) {
      throw new PolicyError(
        makeProtocolError("INTERNAL_ERROR", "chrome.tabs API is unavailable.", "not_started", false),
      );
    }

    const runBody = async (
      opSignal: AbortSignal,
      trackRaw: <T>(
        label: string,
        factory: () => Promise<T>,
        options?: { kind?: "cdp" | "navigation" | "other" },
      ) => Promise<T>,
      markProgress?: (patch: { mutatingDispatched?: boolean; decisiveDispatched?: boolean }) => void,
    ): Promise<NavigateOutput> => {
      const token = this.policy.makeOwnershipToken(lease);
      const startDocGen = this.policy.getDocumentGeneration(params.tabId);
      const waitUntil = validateWaitUntil(params.waitUntil);

      // Pre-navigation policy check.
      let targetUrl: string | undefined;
      let initialUrl: string | undefined;
      if (params.action === "goto") {
        if (typeof params.url !== "string" || params.url.trim() === "") {
          throw new PolicyError(
            makeProtocolError(
              "INVALID_PARAMS",
              "browser_navigate with action 'goto' requires a non-empty url.",
              "not_started",
              false,
            ),
          );
        }
        const check = this.policy.checkUrlAllowed(params.url);
        if (!check.ok) {
          throw new PolicyError(check.error);
        }
        targetUrl = check.url.href;
        try {
          const currentTab = await this.tabsApi!.get(params.tabId);
          initialUrl = getDisplayTabUrl(currentTab, "");
        } catch {
          initialUrl = undefined;
        }
      } else {
        const currentTab = await this.tabsApi!.get(params.tabId);
        initialUrl = getDisplayTabUrl(currentTab, "");
        const currentCheck = validateTabUrls(this.policy, currentTab, true);
        if (!currentCheck.ok) {
          throw new PolicyError(currentCheck.error);
        }
      }

      this.assertMutationAllowed(opSignal);
      if (!this.policy.isLeaseCurrent(token)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${params.tabId} is no longer active.`,
            "not_started",
            false,
          ),
        );
      }

      // Ensure dialog observability before navigating so beforeunload dialogs are captured.
      if (this.attachmentCoordinator) {
        await this.attachmentCoordinator.ensureDialogObservable(params.tabId, lease, opSignal);
      }

      this.assertMutationAllowed(opSignal);
      if (!this.policy.isLeaseCurrent(token)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${params.tabId} is no longer active.`,
            "not_started",
            false,
          ),
        );
      }

      // Context 4: navigate approval gate (strict mode) after ensureDialogObservable.
      const gate = this.getM4GateForEnv(env);
      if (gate) {
        const navUrl = targetUrl ?? initialUrl ?? "about:blank";
        const navOrigin = originFromUrlString(navUrl);
        const redactedUrl = this.redactor ? this.redactor.redactUrl(navUrl) : navUrl;
        const normalizedParamsHash = await computeNormalizedParamsHash("browser_navigate", params);
        const gateRes = await gate.checkOrConsume({
          context: "normal_lane",
          tabId: params.tabId,
          commandName: "browser_navigate",
          origin: navUrl,
          targetOrigins: [navOrigin],
          normalizedParamsHash,
          resolvedTargets: [],
          leaseGeneration: lease.leaseGeneration,
          attachmentGeneration: this.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
          topDocumentGeneration: startDocGen,
          targetFrameDocumentGeneration: startDocGen,
          authorityRevision: this.humanHandoff?.getTabAuthorityRevision(params.tabId) ?? 0,
          humanDetails: {
            commandName: "browser_navigate",
            context: "normal_lane",
            tabId: params.tabId,
            origin: navOrigin,
            targetOrigins: [navOrigin],
            summary: `Navigate (${params.action}) to ${redactedUrl}`,
            actionDescription: `Navigate tab ${params.tabId} (${params.action}) to ${redactedUrl}`,
          },
          redactedSummary: `Navigate (${params.action}) to ${redactedUrl}`,
        });
        if (!gateRes.ok) {
          throw new PolicyError(gateRes.error);
        }
        this.assertMutationAllowed(opSignal);
        if (!this.policy.isLeaseCurrent(token)) {
          throw new PolicyError(
            makeProtocolError(
              "TAB_LEASE_CONFLICT",
              `Control lease for tab ${params.tabId} changed during approval.`,
              "not_started",
              true,
            ),
          );
        }
      }

      const remainingMs = Math.max(10, Math.min(this.navigationTimeoutMs, deadlineAt - this.now()));
      const waitHandle = createNavigationWait(
        {
          onUpdated: this.tabsApi!.onUpdated,
          onRemoved: this.tabsApi!.onRemoved,
          onBeforeNavigate: this.webNavigationApi?.onBeforeNavigate,
          onCommitted: this.webNavigationApi?.onCommitted,
          onReferenceFragmentUpdated: this.webNavigationApi?.onReferenceFragmentUpdated,
          onHistoryStateUpdated: this.webNavigationApi?.onHistoryStateUpdated,
          onErrorOccurred: this.webNavigationApi?.onErrorOccurred,
        },
        params.tabId,
        waitUntil,
        opSignal,
        remainingMs,
        { action: params.action, targetUrl, initialUrl: initialUrl || undefined },
      );

      // Track navigation settlement independently from caller timeout/abort.
      const settlement = (
        waitHandle as { settlementPromise?: Promise<void>; promise: Promise<void> }
      ).settlementPromise ?? waitHandle.promise;
      const navEpoch = this.lifecycleTracker?.markPendingNavigation(
        params.tabId,
        params.action,
        params.action === "goto" ? targetUrl : undefined,
      );
      const expectedNavEpoch = typeof navEpoch === "number" ? navEpoch : undefined;
      const trackedSettlement = trackRaw(
        `navigation:${params.action}`,
        () => settlement,
        { kind: "navigation" },
      );
      void trackedSettlement.then(
        () => {
          this.lifecycleTracker?.clearPendingNavigation(params.tabId, expectedNavEpoch);
        },
        () => {
          this.lifecycleTracker?.clearPendingNavigation(params.tabId, expectedNavEpoch);
        },
      );

      try {
        this.assertMutationAllowed(opSignal);
        markProgress?.({ mutatingDispatched: true, decisiveDispatched: true });
        await trackRaw(
          `tabs.${params.action}`,
          () => {
            switch (params.action) {
              case "goto":
                return this.tabsApi!.update(params.tabId, { url: targetUrl }).then(() => undefined);
              case "reload":
                return this.tabsApi!.reload(params.tabId);
              case "back":
                return this.tabsApi!.goBack(params.tabId);
              case "forward":
                return this.tabsApi!.goForward(params.tabId);
            }
          },
          { kind: "other" },
        );
      } catch (err) {
        // The browser rejected starting the navigation itself; fully remove listeners.
        waitHandle.cancel();
        throw err;
      }

      try {
        await waitHandle.promise;
      } catch (err) {
        if (
          this.tabScheduler &&
          typeof (waitHandle as { cancelCaller?: () => void }).cancelCaller === "function"
        ) {
          (waitHandle as { cancelCaller: () => void }).cancelCaller();
        } else {
          waitHandle.cancel();
        }
        throw err;
      }

      if (!this.policy.isLeaseCurrent(token)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${params.tabId} is no longer active.`,
            "unknown",
            false,
          ),
        );
      }

      const updatedTab = await this.tabsApi!.get(params.tabId);
      if (!this.policy.isLeaseCurrent(token)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${params.tabId} is no longer active.`,
            "unknown",
            false,
          ),
        );
      }

      // Post-navigation policy check (catches redirects and pendingUrl transitions).
      const postCheck = validateTabUrls(this.policy, updatedTab, true);
      if (!postCheck.ok) {
        throw new PolicyError({
          ...postCheck.error,
          outcome: "completed",
        });
      }

      const finalRawUrl = getDisplayTabUrl(updatedTab, targetUrl ?? "about:blank");
      // Avoid double-bumping when an authoritative top-frame commit event already
      // incremented documentGeneration during this navigation.
      let documentGeneration = this.policy.getDocumentGeneration(params.tabId);
      if (documentGeneration === startDocGen) {
        documentGeneration = await this.policy.bumpDocumentGeneration(
          params.tabId,
          token.leaseGeneration,
        );
        this.targetResolver.onDocumentNavigated(params.tabId);
      }

      const delta = buildActionDelta({
        attachmentGeneration: this.debuggerTransport.getAttachmentGeneration(params.tabId) ?? null,
        documentGeneration,
        url: finalRawUrl,
        title: updatedTab.title ?? "",
        focusedRef: null,
        runtimeState: this.buildRuntimeState(params.tabId),
        dialog: null,
        summary: `Navigated (${params.action}) to ${finalRawUrl}`,
        redactor: this.redactor,
      });

      return {
        tabId: params.tabId,
        delta,
      };
    };

    if (this.tabScheduler) {
      return this.tabScheduler.runNormalLane(
        params.tabId,
        lease,
        deadlineAt,
        signal,
        (ctx) =>
          runBody(
            ctx.signal,
            (label, factory, options) => ctx.trackRawOperation(label, factory, options),
            (patch) => {
              if (patch.mutatingDispatched) ctx.progress.mutatingDispatched = true;
              if (patch.decisiveDispatched) ctx.progress.decisiveDispatched = true;
            },
          ),
      );
    }

    // Legacy fallback when no TabScheduler is wired.
    if (this.navigatingTabs.has(params.tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Tab ${params.tabId} already has an in-flight navigation.`,
          "not_started",
          true,
        ),
      );
    }
    this.navigatingTabs.add(params.tabId);
    try {
      return await runBody(signal, (_label, factory) => factory());
    } finally {
      this.navigatingTabs.delete(params.tabId);
    }
  }
}
