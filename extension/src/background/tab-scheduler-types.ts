import type {
  AttachmentState,
  DialogGeneration,
  DocumentGeneration,
  ExecutionState,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  AttachmentCoordinatorPort,
  AttachmentReadiness,
  AttachmentUserToken,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  OperationCleanupFn,
  PhysicalAttachmentId,
  ActionProgress,
} from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";

export const DEFAULT_FORCED_DETACH_CEILING_MS = 10_000;

export interface TabSchedulerDeps {
  cdp: CdpPort;
  attachmentCoordinator: AttachmentCoordinatorPort;
  dialogCoordinator: DialogCoordinatorPort;
  lifecycleTracker?: LifecycleTrackerPort;
  isPaused?: () => boolean;
  isLeaseCurrent?: (lease: LeaseRecord) => boolean;
  getDocumentGeneration?: (tabId: number) => DocumentGeneration | undefined;
  /** True when the tab is in `waiting_for_human` (blocks admissions, waiters, and active ops). */
  isTabBlocked?: (tabId: number) => boolean;
  /** True during `handoff_pending` (blocks new admissions & queued waiters while letting incumbent op drain). */
  isAdmissionBlocked?: (tabId: number) => boolean;
  getTabAuthorityRevision?: (tabId: number) => number;
  getTabHumanAuthority?: (tabId: number) => "active" | "paused" | "waiting_for_human";
  now?: () => number;
  forcedDetachCeilingMs?: number;
}

export interface UnsettledRawOp {
  readonly id: number;
  readonly label: string;
  readonly kind: "cdp" | "navigation" | "other";
  physicalAttachId: PhysicalAttachmentId | null;
}

export interface QueuedWaiter {
  readonly id: number;
  readonly tabId: number;
  readonly lease: LeaseRecord;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
  readonly authorityRevision: number;
  readonly execute: () => void;
  readonly reject: (err: unknown) => void;
  cleanup: () => void;
}

export interface ActiveOperation {
  readonly controller: AbortController;
  readonly progress: ActionProgress;
  readonly opSignal: AbortSignal;
  readonly authorityRevision: number;
  boundPhysicalId: PhysicalAttachmentId | null;
  terminationReason?: string;
  terminated: boolean;
  unsubscribeDialog: (() => void) | null;
}

export interface LaneState {
  key: string;
  tabId: number;
  physicalAttachId: PhysicalAttachmentId | null;
  execution: ExecutionState;
  activeOp: ActiveOperation | null;
  actionToken: AttachmentUserToken | null;
  drainToken: AttachmentUserToken | null;
  readonly unsettledOps: Map<number, UnsettledRawOp>;
  readonly waiters: QueuedWaiter[];
  readonly cleanups: Map<string, OperationCleanupFn>;
  readonly supersededPhysicalIds: Set<PhysicalAttachmentId>;
  focusEmulationEnabled: boolean;
  forcedDetachTimer: ReturnType<typeof setTimeout> | null;
  forcedDetachTimerPhysicalId: PhysicalAttachmentId | null;
  dialogClearController: AbortController | null;
  dialogOpenUnsubscribe: (() => void) | null;
  activeCleanupRun: symbol | null;
}

export interface SchedulerDepsResolved {
  readonly cdp: CdpPort;
  readonly attachmentCoordinator: AttachmentCoordinatorPort;
  readonly dialogCoordinator: DialogCoordinatorPort;
  readonly isPaused: () => boolean;
  readonly isLeaseCurrent: (lease: LeaseRecord) => boolean;
  readonly getDocumentGeneration?: (tabId: number) => DocumentGeneration | undefined;
  readonly isTabBlockedFn?: (tabId: number) => boolean;
  readonly isAdmissionBlockedFn?: (tabId: number) => boolean;
  readonly getTabAuthorityRevisionFn?: (tabId: number) => number;
  readonly getTabHumanAuthorityFn?: (
    tabId: number,
  ) => "active" | "paused" | "waiting_for_human";
  readonly now: () => number;
  readonly forcedDetachCeilingMs: number;
}

export interface SchedulerState {
  readonly deps: SchedulerDepsResolved;
  readonly lanesByKey: Map<string, LaneState>;
  readonly laneKeyByTabId: Map<number, string>;
  readonly handoffDrainBarriers: Set<number>;
  readonly drainWaitersByTab: Map<number, Set<() => void>>;
  readonly pendingCleanupsByAttachId: Map<
    PhysicalAttachmentId,
    Map<string, OperationCleanupFn>
  >;
  readonly pendingCleanupAttachIdsByTab: Map<number, Set<PhysicalAttachmentId>>;
  readonly retiredPhysicalIdsByTab: Map<number, Set<PhysicalAttachmentId>>;
  readonly recentlyRetiredPhysicalIds: Set<PhysicalAttachmentId>;
  readonly focusEmulationByAttachId: Set<PhysicalAttachmentId>;
  disposed: boolean;
  nextOpId: number;
  nextWaiterId: number;
}

export function createSchedulerState(deps: TabSchedulerDeps): SchedulerState {
  return {
    deps: {
      cdp: deps.cdp,
      attachmentCoordinator: deps.attachmentCoordinator,
      dialogCoordinator: deps.dialogCoordinator,
      isPaused: deps.isPaused ?? (() => false),
      isLeaseCurrent: deps.isLeaseCurrent ?? (() => true),
      getDocumentGeneration: deps.getDocumentGeneration,
      isTabBlockedFn: deps.isTabBlocked,
      isAdmissionBlockedFn: deps.isAdmissionBlocked,
      getTabAuthorityRevisionFn: deps.getTabAuthorityRevision,
      getTabHumanAuthorityFn: deps.getTabHumanAuthority,
      now: deps.now ?? (() => Date.now()),
      forcedDetachCeilingMs:
        deps.forcedDetachCeilingMs ?? DEFAULT_FORCED_DETACH_CEILING_MS,
    },
    lanesByKey: new Map(),
    laneKeyByTabId: new Map(),
    handoffDrainBarriers: new Set(),
    drainWaitersByTab: new Map(),
    pendingCleanupsByAttachId: new Map(),
    pendingCleanupAttachIdsByTab: new Map(),
    retiredPhysicalIdsByTab: new Map(),
    recentlyRetiredPhysicalIds: new Set(),
    focusEmulationByAttachId: new Set(),
    disposed: false,
    nextOpId: 1,
    nextWaiterId: 1,
  };
}

export function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function extractLateObjectId(method: string, res: unknown): string | undefined {
  if (!res || typeof res !== "object") return undefined;
  const rec = res as { object?: { objectId?: unknown }; result?: { objectId?: unknown } };
  if (
    method === "DOM.resolveNode" &&
    typeof rec.object?.objectId === "string" &&
    rec.object.objectId !== ""
  ) {
    return rec.object.objectId;
  }
  if (
    (method === "Runtime.evaluate" || method === "Runtime.callFunctionOn") &&
    typeof rec.result?.objectId === "string" &&
    rec.result.objectId !== ""
  ) {
    return rec.result.objectId;
  }
  return undefined;
}

export function makeDialogActiveError(
  dialogGeneration: DialogGeneration,
  message = "A JavaScript dialog is active on this tab and must be handled first.",
): PolicyError {
  return new PolicyError(
    makeProtocolError("CDP_COMMAND_FAILED", message, "not_started", true, {
      reason: "dialog_active",
      dialogGeneration,
    }),
  );
}

export function makeNotStartedCancelError(signal: AbortSignal): PolicyError {
  const reason = signal.reason;
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string"
        ? reason
        : "Operation cancelled while queued on tab scheduler.";
  const isTimeout = /timeout|timed out|deadline/i.test(message);
  return new PolicyError(
    makeProtocolError(isTimeout ? "TIMEOUT" : "CANCELLED", message, "not_started", false),
  );
}

export function makeTabBlockedError(
  tabId: number,
  outcome: "not_started" | "unknown",
  reason: "waiting_for_human" | "handoff_pending" | "authority_revision_changed",
): PolicyError {
  const message =
    reason === "waiting_for_human"
      ? `Tab ${tabId} is waiting for human input.`
      : reason === "handoff_pending"
        ? `Tab ${tabId} is draining for a human handoff.`
        : `Tab ${tabId} authority revision changed before operation executed.`;
  return new PolicyError(
    makeProtocolError("PAUSED_BY_USER", message, outcome, false, { reason }),
  );
}

export function readinessToWireAttachment(readiness: AttachmentReadiness): AttachmentState {
  switch (readiness) {
    case "physically_attached":
    case "dialog_observable":
    case "fully_prepared":
      return "attached";
    case "detaching":
      return "detaching";
    case "detached":
    case "detach_failed":
      return "detached";
  }
}

export function isPublishedReadiness(readiness: AttachmentReadiness): boolean {
  return (
    readiness === "physically_attached" ||
    readiness === "dialog_observable" ||
    readiness === "fully_prepared"
  );
}

export function isDialogBlocking(state: string): boolean {
  return state === "open" || state === "handling" || state === "uncertain";
}

export function isDialogForPhysical(
  tabId: number,
  targetPhysId: PhysicalAttachmentId | null,
  dialogPhysId: PhysicalAttachmentId,
): boolean {
  if (targetPhysId === null) return true;
  if (dialogPhysId === `phys-unknown-${tabId}`) return true;
  return dialogPhysId === targetPhysId;
}

export function hasPendingDrainWork(lane: LaneState): boolean {
  return (
    lane.cleanups.size > 0 ||
    lane.unsettledOps.size > 0 ||
    lane.activeCleanupRun !== null
  );
}

export function hasUnsettledCdpOps(lane: LaneState): boolean {
  for (const op of lane.unsettledOps.values()) {
    if (op.kind !== "cdp") continue;
    if (
      lane.physicalAttachId === null ||
      op.physicalAttachId === null ||
      op.physicalAttachId === lane.physicalAttachId
    ) {
      return true;
    }
  }
  return false;
}
