import type {
  ActiveDialogEntry,
  ApprovalSummary,
  AutonomyMode,
  BrowserSessionId,
  CommandName,
  Envelope,
  HostGeneration,
  InstanceId,
  ProfileId,
  ProtocolError,
  ScreenshotFormat,
  TabRuntimeState,
  WaitCondition,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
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
import type {
  WebNavigationCommittedEventLike,
  WebNavigationErrorEventLike,
} from "./navigation-wait.js";
import type { PostActionSnapshotSettleConfig } from "./post-action-snapshot-settle.js";
import type { TargetResolverLike } from "./read-handlers.js";
import type { TabGroupsApiLike, TabsApiLike, WindowsApiLike } from "./tab-handlers.js";
import type { OverlaySuppressor } from "./target-resolver.js";

export const DEFAULT_SCREENSHOT_TIMEOUT_MS = 10_000;
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 15_000;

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
  snapshotSettleConfig?: PostActionSnapshotSettleConfig;
  now?: () => number;
  randomHex?: (byteLength?: number) => string;
}

export interface InFlightRequest {
  portGeneration: number;
  requestId: string;
  clientSessionId: string;
  connectionId?: string;
  session?: string;
  tabId?: number;
  category: RequestCategory;
  controller: AbortController;
}

export interface TopFrameCommitRecord {
  source: "webnav" | "cdp";
  url: string;
  atMs: number;
}

export interface M1SharedDeps {
  readonly policy: MinPolicy;
  readonly debuggerTransport: CdpPort;
  readonly targetResolver: TargetResolverLike;
  readonly attachmentCoordinator?: AttachmentCoordinatorPort;
  readonly dialogCoordinator?: DialogCoordinatorPort;
  readonly lifecycleTracker?: LifecycleTrackerPort;
  readonly tabScheduler?: TabSchedulerPort;
  readonly actionExecutor?: ActionExecutorPort;
  readonly waitHandlers?: WaitHandlersPort;
  readonly policyEngine?: PolicyEnginePort;
  readonly approvalStore?: ApprovalStorePort;
  readonly humanHandoff?: HumanHandoffPort;
  readonly consoleBuffer?: ConsoleBufferPort;
  readonly networkBuffer?: NetworkBufferPort;
  readonly downloadTracker?: DownloadTrackerPort;
  readonly uploadHandler?: UploadHandlerPort;
  readonly evalHandler?: EvalHandlerPort;
  readonly redactor?: RedactorPort;
  readonly ensureConsoleEnabled?: (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly ensureNetworkEnabled?: (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly externalGetM4GateForEnv?: (
    env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
  ) => M4GatePort | undefined;
  readonly onTabReleased?: (tabId: number, closed: boolean) => void;
  readonly onLeaseChanged?: (
    tabId: number,
    lease: LeaseRecord | null,
    reason: string,
    prevLeaseGeneration?: string,
  ) => void;
  readonly tabsApi: TabsApiLike | undefined;
  readonly webNavigationApi: WebNavigationApiLike | undefined;
  readonly onLeaseExpiryScheduled?: (whenMs: number) => void;
  readonly onSessionDisplaced?: (lease: LeaseRecord, reason: string) => void;
  readonly getIdentity: M1HandlersOptions["getIdentity"];
  readonly getHostGeneration: () => HostGeneration | null;
  readonly isConnected: () => boolean;
  readonly isEffectivelyPaused: () => boolean;
  readonly getAutonomyMode: () => AutonomyMode;
  readonly getActiveDialogs: () => ActiveDialogEntry[];
  readonly getPendingApprovals: () => ApprovalSummary[];
  readonly navigationTimeoutMs: number;
  readonly snapshotSettleConfig?: PostActionSnapshotSettleConfig;
  readonly now: () => number;
  readonly inFlight: Map<string, InFlightRequest>;
  readonly navigatingTabs: Set<number>;
  readonly tabClaimLocks: Map<number, Promise<void>>;
  readonly lastTopFrameCommitByTab: Map<number, TopFrameCommitRecord>;
  readonly getTabHandlerDeps: () => Parameters<
    typeof import("./tab-handlers.js").handleTabList
  >[0];
  readonly getReadHandlerDeps: () => Parameters<
    typeof import("./read-handlers.js").handleSnapshot
  >[0];
}

export const NON_MUTATING_TOOLS: ReadonlySet<CommandName> = new Set<CommandName>([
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

export function defaultRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function inFlightKey(portGeneration: number, requestId: string): string {
  return `${portGeneration}:${requestId}`;
}

export function classifyRequestCategory(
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

export function originFromUrlString(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : rawUrl;
  } catch {
    return rawUrl || "about:blank";
  }
}

export function normalizeTopFrameUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    const hashIdx = url.indexOf("#");
    return hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  }
}

export function normalizeCommandError(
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

export function assertRequestNotPaused(deps: M1SharedDeps): void {
  if (deps.isEffectivelyPaused()) {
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

export function assertOperationAllowedForHandoff(
  deps: M1SharedDeps,
  tabId: number,
  commandName: CommandName,
  waitKind?: WaitCondition["kind"],
): void {
  if (
    deps.humanHandoff &&
    !deps.humanHandoff.isOperationAllowedDuringHandoff(tabId, commandName, waitKind)
  ) {
    throw new PolicyError(
      makeProtocolError(
        "PAUSED_BY_USER",
        `Tab ${tabId} is waiting for human control (${deps.humanHandoff.getTabState(tabId)}).`,
        "not_started",
        false,
      ),
    );
  }
}

export function assertRequestProfileMatches(
  deps: M1SharedDeps,
  profileId: string | null | undefined,
): void {
  if (typeof profileId === "string" && profileId !== "") {
    const currentProfileId = deps.getIdentity().profileId;
    if (profileId !== currentProfileId) {
      throw new PolicyError(
        makeProtocolError(
          "PROFILE_NOT_FOUND",
          `Requested profile "${profileId}" does not match connected profile "${currentProfileId}".`,
          "not_started",
          false,
        ),
      );
    }
  }
}

export function assertRequestMutationAllowed(deps: M1SharedDeps, signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason ?? createAbortError();
  }
  assertRequestNotPaused(deps);
}

export function assertLeaseOwnership(
  deps: M1SharedDeps,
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
  const check = deps.policy.verifyLeaseOwner(tabId, env.session, env.connectionId);
  if (!check.ok) {
    throw new PolicyError(check.error);
  }
  return check.lease;
}

export function getM4GateForEnvelope(
  deps: M1SharedDeps,
  env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
): M4GatePort | undefined {
  if (deps.externalGetM4GateForEnv) {
    return deps.externalGetM4GateForEnv(env);
  }
  if (!deps.policyEngine || !deps.approvalStore) {
    return undefined;
  }
  const id = deps.getIdentity();
  return createM4Gate({
    profileId: id.profileId,
    browserSessionId: id.browserSessionId,
    requester: {
      clientSessionId: env.clientSessionId,
      connectionId: env.connectionId ?? undefined,
      session: env.session ?? undefined,
    },
    approvalContinuation: env.approvalContinuation,
    policyEngine: deps.policyEngine,
    approvalStore: deps.approvalStore,
  });
}

export function makeRequesterContext(
  env: Extract<Envelope, { kind: "request" | "upload_dispatch" }>,
): RequesterContext {
  return {
    clientSessionId: env.clientSessionId,
    connectionId: env.connectionId ?? undefined,
    session: env.session ?? undefined,
  };
}

export function buildTabRuntimeState(
  deps: M1SharedDeps,
  tabId: number,
  executing = false,
): TabRuntimeState {
  if (deps.tabScheduler) {
    const snap = deps.tabScheduler.getRuntimeStateSnapshot(tabId);
    return {
      ...snap.state,
      execution: executing ? "executing" : snap.execution,
      humanAuthority: deps.isEffectivelyPaused() ? "paused" : snap.state.humanAuthority,
    };
  }
  const attached = deps.debuggerTransport.isAttached(tabId);
  const activeDialog = deps.dialogCoordinator?.getActiveDialog(tabId);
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
    humanAuthority: deps.isEffectivelyPaused() ? "paused" : "active",
    activeDialogGeneration,
  };
}

export async function detachTabDebugger(
  deps: M1SharedDeps,
  tabId: number,
  reason: string,
  options: {
    origin: "browser" | "programmatic";
    passExpectedLogicalGeneration?: boolean;
    notifyPhysicalDialogDetach?: boolean;
  },
): Promise<void> {
  const liveAttGen = deps.debuggerTransport.getAttachmentGeneration(tabId);
  if (deps.attachmentCoordinator) {
    if (options.notifyPhysicalDialogDetach) {
      const physicalAttachId = deps.attachmentCoordinator.getPhysicalAttachId(tabId);
      if (physicalAttachId) {
        deps.dialogCoordinator?.onPhysicalDetach(tabId, physicalAttachId, options.origin);
      }
    }
    const detachOpts = options.passExpectedLogicalGeneration
      ? { expectedLogicalGeneration: liveAttGen, origin: options.origin }
      : { origin: options.origin };
    await deps.attachmentCoordinator.detachTab(tabId, reason, detachOpts);
    return;
  }
  if (options.passExpectedLogicalGeneration && liveAttGen !== undefined) {
    await deps.debuggerTransport.detach(tabId, liveAttGen);
  } else {
    await deps.debuggerTransport.detach(tabId);
  }
}

export function scheduleNextExpiryAlarm(deps: M1SharedDeps): void {
  const earliest = deps.policy.getEarliestGraceExpiryMs();
  if (earliest !== null) {
    deps.onLeaseExpiryScheduled?.(earliest + 25);
  }
}
