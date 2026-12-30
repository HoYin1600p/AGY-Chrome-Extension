import type {
  AttachmentGeneration,
  AttachmentState,
  DialogGeneration,
  DialogInfo,
  DocumentGeneration,
  ExecutionState,
} from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  ActionProgress,
  AttachmentCoordinatorPort,
  AttachmentReadiness,
  AttachmentUserToken,
  CleanupDispatchContext,
  DialogCoordinatorPort,
  DialogOpeningEvent,
  LifecycleTrackerPort,
  OperationCleanupFn,
  OperationContext,
  PhysicalAttachmentId,
  TabRuntimeStateSnapshot,
  TabSchedulerPort,
  TrackRawOperationOptions,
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

interface UnsettledRawOp {
  readonly id: number;
  readonly label: string;
  readonly kind: "cdp" | "navigation" | "other";
  physicalAttachId: PhysicalAttachmentId | null;
}

interface QueuedWaiter {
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

interface ActiveOperation {
  readonly controller: AbortController;
  readonly progress: ActionProgress;
  readonly opSignal: AbortSignal;
  readonly authorityRevision: number;
  boundPhysicalId: PhysicalAttachmentId | null;
  terminationReason?: string;
  terminated: boolean;
  unsubscribeDialog: (() => void) | null;
}

interface LaneState {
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

function createAbortError(message = "Operation cancelled."): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function extractLateObjectId(method: string, res: unknown): string | undefined {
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

function makeNotStartedCancelError(signal: AbortSignal): PolicyError {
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

function readinessToWireAttachment(readiness: AttachmentReadiness): AttachmentState {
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

function isDialogBlocking(state: string): boolean {
  return state === "open" || state === "handling" || state === "uncertain";
}

export class TabScheduler implements TabSchedulerPort {
  private readonly cdp: CdpPort;
  private readonly attachmentCoordinator: AttachmentCoordinatorPort;
  private readonly dialogCoordinator: DialogCoordinatorPort;
  private readonly isPaused: () => boolean;
  private readonly isLeaseCurrent: (lease: LeaseRecord) => boolean;
  private readonly getDocumentGeneration?: (tabId: number) => DocumentGeneration | undefined;
  private readonly isTabBlockedFn?: (tabId: number) => boolean;
  private readonly isAdmissionBlockedFn?: (tabId: number) => boolean;
  private readonly getTabAuthorityRevisionFn?: (tabId: number) => number;
  private readonly getTabHumanAuthorityFn?: (tabId: number) => "active" | "paused" | "waiting_for_human";
  private readonly now: () => number;
  private readonly forcedDetachCeilingMs: number;

  private readonly lanesByKey = new Map<string, LaneState>();
  private readonly laneKeyByTabId = new Map<number, string>();
  private readonly handoffDrainBarriers = new Set<number>();
  private readonly drainWaitersByTab = new Map<number, Set<() => void>>();
  private readonly pendingCleanupsByAttachId = new Map<
    PhysicalAttachmentId,
    Map<string, OperationCleanupFn>
  >();
  private readonly pendingCleanupAttachIdsByTab = new Map<number, Set<PhysicalAttachmentId>>();
  private readonly retiredPhysicalIdsByTab = new Map<number, Set<PhysicalAttachmentId>>();
  private readonly recentlyRetiredPhysicalIds = new Set<PhysicalAttachmentId>();
  private readonly focusEmulationByAttachId = new Set<PhysicalAttachmentId>();
  private readonly detachUnsubscribe: () => void;
  private readonly physicalLifecycleUnsubscribe: (() => void) | null;
  private disposed = false;

  private nextOpId = 1;
  private nextWaiterId = 1;

  constructor(deps: TabSchedulerDeps) {
    this.cdp = deps.cdp;
    this.attachmentCoordinator = deps.attachmentCoordinator;
    this.dialogCoordinator = deps.dialogCoordinator;
    this.isPaused = deps.isPaused ?? (() => false);
    this.isLeaseCurrent = deps.isLeaseCurrent ?? (() => true);
    this.getDocumentGeneration = deps.getDocumentGeneration;
    this.isTabBlockedFn = deps.isTabBlocked;
    this.isAdmissionBlockedFn = deps.isAdmissionBlocked;
    this.getTabAuthorityRevisionFn = deps.getTabAuthorityRevision;
    this.getTabHumanAuthorityFn = deps.getTabHumanAuthority;
    this.now = deps.now ?? (() => Date.now());
    this.forcedDetachCeilingMs =
      deps.forcedDetachCeilingMs ?? DEFAULT_FORCED_DETACH_CEILING_MS;

    this.physicalLifecycleUnsubscribe =
      this.attachmentCoordinator.subscribePhysicalLifecycle?.({
        onAttach: (tabId, physicalAttachId) => {
          this.handlePhysicalAttach(tabId, physicalAttachId);
        },
        onDetach: (tabId, physicalAttachId) => {
          this.handlePhysicalDetach(tabId, physicalAttachId);
        },
      }) ?? null;
    this.detachUnsubscribe =
      this.physicalLifecycleUnsubscribe === null
        ? this.cdp.onDetach((event) => {
            if (event.tabId !== undefined) {
              this.handlePhysicalDetach(event.tabId);
            }
          })
        : () => undefined;
  }

  public dispose(): void {
    this.disposed = true;
    this.detachUnsubscribe();
    this.physicalLifecycleUnsubscribe?.();
    for (const lane of this.lanesByKey.values()) {
      this.teardownLaneTimersAndSubs(lane);
      this.releaseActionToken(lane);
      this.releaseDrainToken(lane);
    }
    this.pendingCleanupsByAttachId.clear();
    this.focusEmulationByAttachId.clear();
    this.pendingCleanupAttachIdsByTab.clear();
    this.retiredPhysicalIdsByTab.clear();
    this.recentlyRetiredPhysicalIds.clear();
    this.handoffDrainBarriers.clear();
    this.notifyDrainCompleteAll();
  }

  private isTabFullyBlocked(tabId: number): boolean {
    return this.isTabBlockedFn?.(tabId) === true;
  }

  private isTabAdmissionBlocked(tabId: number): boolean {
    return (
      this.handoffDrainBarriers.has(tabId) ||
      this.isAdmissionBlockedFn?.(tabId) === true ||
      this.isTabFullyBlocked(tabId)
    );
  }

  private getTabAuthorityRevision(tabId: number): number {
    return this.getTabAuthorityRevisionFn?.(tabId) ?? 0;
  }

  private makeTabBlockedError(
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

  private notifyDrainComplete(tabId: number): void {
    const waiters = this.drainWaitersByTab.get(tabId);
    if (!waiters || waiters.size === 0) return;
    this.drainWaitersByTab.delete(tabId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private notifyDrainCompleteAll(): void {
    for (const tabId of Array.from(this.drainWaitersByTab.keys())) {
      this.notifyDrainComplete(tabId);
    }
  }

  private isLaneDrained(tabId: number): boolean {
    const lane = this.getExistingLane(tabId);
    if (!lane) return true;
    return (
      lane.execution === "idle" &&
      lane.activeOp === null &&
      !this.hasPendingDrainWork(lane)
    );
  }

  private acquireHandoffBarrierAndRejectWaiters(tabId: number): void {
    this.handoffDrainBarriers.add(tabId);

    // Reject already-queued waiters immediately so they do not wait behind a handoff.
    const existingLane = this.getExistingLane(tabId);
    if (existingLane && existingLane.waiters.length > 0) {
      const err = this.makeTabBlockedError(tabId, "not_started", "handoff_pending");
      const waiters = existingLane.waiters.splice(0, existingLane.waiters.length);
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.reject(err);
      }
    }
  }

  /**
   * Acquires a synchronous admission barrier on `tabId`, immediately rejects
   * queued waiters, and resolves **only** when `isLaneDrained(tabId)` actually
   * becomes `true` (or the scheduler is disposed).
   */
  public async waitUntilHandoffDrained(tabId: number): Promise<void> {
    this.acquireHandoffBarrierAndRejectWaiters(tabId);

    while (!this.disposed && !this.isLaneDrained(tabId)) {
      await new Promise<void>((resolve) => {
        let set = this.drainWaitersByTab.get(tabId);
        if (!set) {
          set = new Set();
          this.drainWaitersByTab.set(tabId, set);
        }
        set.add(resolve);
      });
    }

    this.handoffDrainBarriers.delete(tabId);
    if (!this.disposed) {
      const lane = this.getExistingLane(tabId);
      if (lane && lane.execution === "idle") {
        this.wakeNextWaiterIfIdle(lane);
      }
    }
  }

  /**
   * Acquires a synchronous admission barrier on `tabId` and waits up to
   * `timeoutMs` for the incumbent normal-lane operation and deferred cleanups
   * to drain without aborting the incumbent operation.
   *
   * If `timeoutMs` expires while work is still unsettled, the barrier is
   * RETAINED until draining actually completes so no new operation can slip in.
   */
  public async drainActiveForHandoff(
    tabId: number,
    timeoutMs: number,
  ): Promise<{ drained: boolean; unsettled: boolean }> {
    this.acquireHandoffBarrierAndRejectWaiters(tabId);

    if (this.isLaneDrained(tabId)) {
      this.handoffDrainBarriers.delete(tabId);
      return { drained: true, unsettled: false };
    }

    const boundedMs = Math.max(0, timeoutMs);
    const drained = await new Promise<boolean>((resolve) => {
      let finished = false;
      const done = (ok: boolean): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        const set = this.drainWaitersByTab.get(tabId);
        if (set) {
          set.delete(onIdle);
          if (set.size === 0) this.drainWaitersByTab.delete(tabId);
        }
        resolve(ok);
      };
      const onIdle = (): void => {
        done(true);
      };
      let set = this.drainWaitersByTab.get(tabId);
      if (!set) {
        set = new Set();
        this.drainWaitersByTab.set(tabId, set);
      }
      set.add(onIdle);
      const timer = setTimeout(() => {
        done(this.isLaneDrained(tabId));
      }, boundedMs);
    });

    if (drained) {
      this.handoffDrainBarriers.delete(tabId);
      const lane = this.getExistingLane(tabId);
      if (lane && lane.execution === "idle") {
        this.wakeNextWaiterIfIdle(lane);
      }
      return { drained: true, unsettled: false };
    }

    // Retain barrier until unsettled work actually drains.
    return { drained: false, unsettled: true };
  }

  private trackPendingCleanupAttachId(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
  ): void {
    let set = this.pendingCleanupAttachIdsByTab.get(tabId);
    if (!set) {
      set = new Set();
      this.pendingCleanupAttachIdsByTab.set(tabId, set);
    }
    set.add(physicalAttachId);
  }

  private deletePendingCleanupForAttachId(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
  ): void {
    this.pendingCleanupsByAttachId.delete(physicalAttachId);
    const set = this.pendingCleanupAttachIdsByTab.get(tabId);
    if (set) {
      set.delete(physicalAttachId);
      if (set.size === 0) {
        this.pendingCleanupAttachIdsByTab.delete(tabId);
      }
    }
  }

  private recordRecentlyRetiredPhysicalId(physicalAttachId: PhysicalAttachmentId): void {
    if (this.recentlyRetiredPhysicalIds.has(physicalAttachId)) {
      this.recentlyRetiredPhysicalIds.delete(physicalAttachId);
    }
    this.recentlyRetiredPhysicalIds.add(physicalAttachId);
    while (this.recentlyRetiredPhysicalIds.size > 256) {
      const oldest = this.recentlyRetiredPhysicalIds.values().next().value;
      if (oldest === undefined) break;
      this.recentlyRetiredPhysicalIds.delete(oldest);
    }
  }

  private markPhysicalIdRetired(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    this.recordRecentlyRetiredPhysicalId(physicalAttachId);
    let set = this.retiredPhysicalIdsByTab.get(tabId);
    if (set) {
      // Refresh LRU insertion order for tabId.
      this.retiredPhysicalIdsByTab.delete(tabId);
    } else {
      set = new Set();
    }
    this.retiredPhysicalIdsByTab.set(tabId, set);
    while (this.retiredPhysicalIdsByTab.size > 256) {
      const oldestTab = this.retiredPhysicalIdsByTab.keys().next().value;
      if (oldestTab === undefined) break;
      this.retiredPhysicalIdsByTab.delete(oldestTab);
    }
    if (set.has(physicalAttachId)) {
      set.delete(physicalAttachId);
    }
    set.add(physicalAttachId);
    while (set.size > 32) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  private resolveActiveDialogForLane(lane: LaneState): {
    dialogGeneration: DialogGeneration;
    info: DialogInfo;
  } | null {
    const rec = this.dialogCoordinator.getActiveDialog(lane.tabId);
    if (!rec || !isDialogBlocking(rec.state)) {
      return null;
    }
    if (!this.isDialogForPhysical(lane.tabId, lane.physicalAttachId, rec.physicalAttachId)) {
      return null;
    }
    return { dialogGeneration: rec.dialogGeneration, info: rec.info };
  }

  private resolveActiveDialog(tabId: number): {
    dialogGeneration: DialogGeneration;
    info: DialogInfo;
  } | null {
    const rec = this.dialogCoordinator.getActiveDialog(tabId);
    if (!rec || !isDialogBlocking(rec.state)) {
      return null;
    }
    return { dialogGeneration: rec.dialogGeneration, info: rec.info };
  }

  private acquireActionToken(lane: LaneState): void {
    if (lane.actionToken) return;
    const tok = this.attachmentCoordinator.registerUser(lane.tabId, "action");
    lane.actionToken = tok ?? null;
  }

  private releaseActionToken(lane: LaneState): void {
    const tok = lane.actionToken;
    if (!tok) return;
    lane.actionToken = null;
    tok.release();
  }

  private acquireDrainToken(lane: LaneState): void {
    if (lane.drainToken) return;
    const tok = this.attachmentCoordinator.registerUser(lane.tabId, "drain");
    lane.drainToken = tok ?? null;
  }

  private releaseDrainToken(lane: LaneState): void {
    const tok = lane.drainToken;
    if (!tok) return;
    lane.drainToken = null;
    tok.release();
  }

  private getPublishedPhysicalAttachId(tabId: number): PhysicalAttachmentId | undefined {
    const readiness = this.attachmentCoordinator.getReadiness(tabId);
    if (
      readiness !== "physically_attached" &&
      readiness !== "dialog_observable" &&
      readiness !== "fully_prepared"
    ) {
      return undefined;
    }
    if (!this.cdp.isAttached(tabId)) {
      return undefined;
    }
    const publishedId = this.attachmentCoordinator.getPhysicalAttachId(tabId);
    if (publishedId === undefined) {
      return undefined;
    }
    if (typeof this.cdp.getPhysicalAttachId === "function") {
      const transportId = this.cdp.getPhysicalAttachId(tabId);
      if (transportId === undefined || transportId !== publishedId) {
        return undefined;
      }
    } else {
      const publishedGen = this.attachmentCoordinator.getAttachmentGeneration(tabId);
      const transportGen = this.cdp.getAttachmentGeneration(tabId);
      if (
        publishedGen !== undefined &&
        transportGen !== undefined &&
        transportGen !== publishedGen
      ) {
        return undefined;
      }
    }
    return publishedId;
  }

  private promoteLaneToPhysical(lane: LaneState, physicalAttachId: PhysicalAttachmentId): void {
    this.lanesByKey.delete(lane.key);
    lane.key = physicalAttachId;
    lane.physicalAttachId = physicalAttachId;
    lane.supersededPhysicalIds.clear();
    this.lanesByKey.set(physicalAttachId, lane);
    this.laneKeyByTabId.set(lane.tabId, physicalAttachId);
    const pending = this.pendingCleanupsByAttachId.get(physicalAttachId);
    if (pending) {
      for (const [k, fn] of pending) {
        if (!lane.cleanups.has(k)) lane.cleanups.set(k, fn);
      }
      this.deletePendingCleanupForAttachId(lane.tabId, physicalAttachId);
    }
    if (this.focusEmulationByAttachId.has(physicalAttachId)) {
      lane.focusEmulationEnabled = true;
    }
    if (
      lane.activeOp !== null &&
      !lane.activeOp.terminated &&
      lane.activeOp.boundPhysicalId === null
    ) {
      lane.activeOp.boundPhysicalId = physicalAttachId;
    }
  }

  private reconcileConfirmedPhysicalAttach(
    lane: LaneState,
    physicalAttachId: PhysicalAttachmentId,
  ): void {
    if (lane.physicalAttachId === null) {
      for (const op of lane.unsettledOps.values()) {
        if (op.kind === "cdp" && op.physicalAttachId === null) {
          op.physicalAttachId = physicalAttachId;
        }
      }
      this.promoteLaneToPhysical(lane, physicalAttachId);
      if (lane.execution === "idle" && this.hasPendingDrainWork(lane)) {
        lane.execution = "draining";
        this.acquireDrainToken(lane);
        this.checkDrainComplete(lane);
      } else if (lane.execution === "draining") {
        this.refreshHeldTokens(lane);
        this.checkDrainComplete(lane);
      } else if (lane.execution === "executing") {
        this.refreshHeldTokens(lane);
      }
      return;
    }
    if (lane.physicalAttachId === physicalAttachId) return;
    if (lane.execution === "draining" && lane.activeOp === null) {
      this.reconcileSupersededDrainingLane(lane, physicalAttachId);
    } else if (lane.execution === "idle" && lane.activeOp === null) {
      this.clearForcedDetachTimer(lane);
      if (lane.dialogClearController) {
        lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
        lane.dialogClearController = null;
      }
      this.retireDisplacedCdpOps(lane, physicalAttachId);
      this.demoteLaneToUnattached(lane);
      this.promoteLaneToPhysical(lane, physicalAttachId);
      if (this.hasPendingDrainWork(lane)) {
        lane.execution = "draining";
        this.acquireDrainToken(lane);
        this.checkDrainComplete(lane);
      }
    } else if (lane.execution === "executing" && lane.activeOp !== null) {
      this.fenceSupersededExecutingLane(lane, physicalAttachId);
    } else {
      this.reconcileSupersededReservedLane(lane, physicalAttachId);
    }
  }

  private hasPendingDrainWork(lane: LaneState): boolean {
    return (
      lane.cleanups.size > 0 ||
      lane.unsettledOps.size > 0 ||
      lane.activeCleanupRun !== null
    );
  }

  private retireDisplacedCdpOps(
    lane: LaneState,
    nextPhysicalId: PhysicalAttachmentId | null,
  ): void {
    const oldPhysical = lane.physicalAttachId;
    for (const [opId, op] of Array.from(lane.unsettledOps.entries())) {
      if (op.kind !== "cdp") continue;
      if (
        nextPhysicalId === null ||
        op.physicalAttachId === null ||
        op.physicalAttachId === oldPhysical ||
        op.physicalAttachId !== nextPhysicalId
      ) {
        lane.unsettledOps.delete(opId);
      }
    }
  }

  private fenceSupersededExecutingLane(
    lane: LaneState,
    livePhysicalId: PhysicalAttachmentId,
  ): void {
    if (lane.activeOp) {
      lane.activeOp.terminated = true;
      lane.activeOp.terminationReason = "Debugger attachment changed.";
      lane.activeOp.unsubscribeDialog?.();
      lane.activeOp.unsubscribeDialog = null;
      if (!lane.activeOp.controller.signal.aborted) {
        lane.activeOp.controller.abort(createAbortError("Debugger attachment changed."));
      }
    }
    this.reconcileSupersededReservedLane(lane, livePhysicalId);
  }

  private reconcileSupersededReservedLane(
    lane: LaneState,
    livePhysicalId: PhysicalAttachmentId,
  ): void {
    this.clearForcedDetachTimer(lane);
    if (lane.dialogClearController) {
      lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
      lane.dialogClearController = null;
    }
    this.retireDisplacedCdpOps(lane, livePhysicalId);
    this.demoteLaneToUnattached(lane);
    this.promoteLaneToPhysical(lane, livePhysicalId);
    this.refreshHeldTokens(lane);
  }

  private reconcileSupersededDrainingLane(
    lane: LaneState,
    livePhysicalId: PhysicalAttachmentId | null,
  ): void {
    this.clearForcedDetachTimer(lane);
    if (lane.dialogClearController) {
      lane.dialogClearController.abort(createAbortError("Physical attachment changed."));
      lane.dialogClearController = null;
    }
    this.retireDisplacedCdpOps(lane, livePhysicalId);
    this.demoteLaneToUnattached(lane);
    if (livePhysicalId !== null) {
      this.promoteLaneToPhysical(lane, livePhysicalId);
    }
    if (this.hasPendingDrainWork(lane)) {
      lane.execution = "draining";
      this.refreshHeldTokens(lane);
      this.acquireDrainToken(lane);
      this.checkDrainComplete(lane);
      return;
    }
    lane.execution = "idle";
    this.releaseDrainToken(lane);
    if (this.handoffDrainBarriers.has(lane.tabId) && this.isLaneDrained(lane.tabId)) {
      this.handoffDrainBarriers.delete(lane.tabId);
    }
    this.notifyDrainComplete(lane.tabId);
    this.wakeNextWaiterIfIdle(lane);
  }

  private demoteLaneToUnattached(lane: LaneState): void {
    const oldPhysical = lane.physicalAttachId;
    if (oldPhysical !== null) {
      this.markPhysicalIdRetired(lane.tabId, oldPhysical);
      lane.supersededPhysicalIds.add(oldPhysical);
      this.focusEmulationByAttachId.delete(oldPhysical);
      this.deletePendingCleanupForAttachId(lane.tabId, oldPhysical);
    }
    lane.cleanups.clear();
    lane.activeCleanupRun = null;
    lane.focusEmulationEnabled = false;
    this.lanesByKey.delete(lane.key);
    lane.physicalAttachId = null;
    lane.key = `tab:${lane.tabId}`;
    this.lanesByKey.set(lane.key, lane);
    this.laneKeyByTabId.set(lane.tabId, lane.key);
  }

  private getOrCreateLane(tabId: number): LaneState {
    const livePhysicalId = this.getPublishedPhysicalAttachId(tabId) ?? null;
    const existingKey = this.laneKeyByTabId.get(tabId);
    let lane = existingKey !== undefined ? this.lanesByKey.get(existingKey) : undefined;

    let displacedPhysicalIds: Set<PhysicalAttachmentId> | undefined;
    if (lane && livePhysicalId === null && lane.physicalAttachId !== null) {
      const oldPhysical = lane.physicalAttachId;
      this.focusEmulationByAttachId.delete(oldPhysical);
      this.deletePendingCleanupForAttachId(lane.tabId, oldPhysical);
      if (lane.execution === "idle" && lane.activeOp === null && lane.waiters.length === 0) {
        displacedPhysicalIds = new Set<PhysicalAttachmentId>([
          ...lane.supersededPhysicalIds,
          oldPhysical,
        ]);
        this.terminateAndDropLane(lane, "Debugger detached.");
        lane = undefined;
      } else if (lane.execution === "idle" && lane.activeOp === null) {
        this.demoteLaneToUnattached(lane);
      }
    } else if (lane && livePhysicalId !== null && lane.physicalAttachId !== livePhysicalId) {
      this.reconcileConfirmedPhysicalAttach(lane, livePhysicalId);
    }

    if (!lane) {
      const key = livePhysicalId ?? `tab:${tabId}`;
      const existingByKey = this.lanesByKey.get(key);
      if (existingByKey) {
        lane = existingByKey;
        lane.tabId = tabId;
        this.laneKeyByTabId.set(tabId, key);
      } else {
        lane = {
          key,
          tabId,
          physicalAttachId: livePhysicalId,
          execution: "idle",
          activeOp: null,
          actionToken: null,
          drainToken: null,
          unsettledOps: new Map(),
          waiters: [],
          cleanups: new Map(),
          supersededPhysicalIds: displacedPhysicalIds ?? new Set(),
          focusEmulationEnabled:
            livePhysicalId !== null && this.focusEmulationByAttachId.has(livePhysicalId),
          forcedDetachTimer: null,
          forcedDetachTimerPhysicalId: null,
          dialogClearController: null,
          dialogOpenUnsubscribe: null,
          activeCleanupRun: null,
        };
        if (livePhysicalId !== null) {
          const pending = this.pendingCleanupsByAttachId.get(livePhysicalId);
          if (pending) {
            for (const [k, fn] of pending) {
              lane.cleanups.set(k, fn);
            }
            this.deletePendingCleanupForAttachId(tabId, livePhysicalId);
          }
        }
        this.lanesByKey.set(key, lane);
        this.laneKeyByTabId.set(tabId, key);
        this.attachLaneDialogSubscription(lane);
      }
    }

    return lane;
  }

  private getExistingLane(tabId: number): LaneState | undefined {
    const key = this.laneKeyByTabId.get(tabId);
    if (key === undefined) return undefined;
    return this.lanesByKey.get(key);
  }

  private attachLaneDialogSubscription(lane: LaneState): void {
    if (lane.dialogOpenUnsubscribe) return;
    lane.dialogOpenUnsubscribe = this.dialogCoordinator.subscribeDialogOpening(
      lane.tabId,
      (event: DialogOpeningEvent) => {
        this.handleDialogOpening(lane, event);
      },
    );
  }

  private isDialogForPhysical(
    tabId: number,
    targetPhysId: PhysicalAttachmentId | null,
    dialogPhysId: PhysicalAttachmentId,
  ): boolean {
    if (targetPhysId === null) return true;
    if (dialogPhysId === `phys-unknown-${tabId}`) return true;
    return dialogPhysId === targetPhysId;
  }

  private handleDialogOpening(lane: LaneState, event: DialogOpeningEvent): void {
    const matchesLanePhys = this.isDialogForPhysical(
      lane.tabId,
      lane.physicalAttachId,
      event.physicalAttachId,
    );
    if (matchesLanePhys) {
      // Disarm forced detach recovery: a modal dialog legitimately stalls CDP.
      this.clearForcedDetachTimer(lane);
    }

    // Record dialog on active operation only when it belongs to that operation's attachment.
    if (
      lane.activeOp &&
      !lane.activeOp.terminated &&
      this.isDialogForPhysical(
        lane.tabId,
        lane.activeOp.boundPhysicalId ?? lane.physicalAttachId,
        event.physicalAttachId,
      )
    ) {
      lane.activeOp.progress.interruptedByDialog = event.info;
    }

    // Fail fast all queued FIFO normal-lane waiters so they do not wait behind a modal dialog.
    if (lane.waiters.length > 0) {
      const err = makeDialogActiveError(event.dialogGeneration);
      const waiters = lane.waiters.splice(0, lane.waiters.length);
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.reject(err);
      }
    }

    // Ensure forced-detach recovery & deferred cleanups resume once this dialog clears.
    if (
      matchesLanePhys &&
      (lane.execution === "draining" || lane.unsettledOps.size > 0 || lane.cleanups.size > 0)
    ) {
      this.scheduleDialogClearWatch(lane);
    }
  }

  private clearForcedDetachTimer(lane: LaneState): void {
    if (lane.forcedDetachTimer !== null) {
      clearTimeout(lane.forcedDetachTimer);
      lane.forcedDetachTimer = null;
    }
    lane.forcedDetachTimerPhysicalId = null;
  }

  private hasUnsettledCdpOps(lane: LaneState): boolean {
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

  private armForcedDetachTimerIfNeeded(lane: LaneState): void {
    if (lane.execution !== "draining") {
      this.clearForcedDetachTimer(lane);
      return;
    }
    if (!this.hasUnsettledCdpOps(lane)) {
      // Never force-detach for slow navigation settlement or non-CDP ops.
      this.clearForcedDetachTimer(lane);
      return;
    }
    if (this.resolveActiveDialogForLane(lane) !== null) {
      this.clearForcedDetachTimer(lane);
      this.scheduleDialogClearWatch(lane);
      return;
    }
    if (lane.forcedDetachTimer !== null) {
      if (lane.forcedDetachTimerPhysicalId === lane.physicalAttachId) return;
      this.clearForcedDetachTimer(lane);
    }

    const targetPhysicalId = lane.physicalAttachId;
    lane.forcedDetachTimerPhysicalId = targetPhysicalId;
    lane.forcedDetachTimer = setTimeout(() => {
      lane.forcedDetachTimer = null;
      lane.forcedDetachTimerPhysicalId = null;
      if (lane.execution !== "draining") return;
      if (!this.hasUnsettledCdpOps(lane)) return;
      if (this.resolveActiveDialogForLane(lane) !== null) {
        this.scheduleDialogClearWatch(lane);
        return;
      }
      if (lane.physicalAttachId !== targetPhysicalId) return;
      const hasPendingTransportAttach = this.cdp.getInFlightAttachTabs?.().includes(lane.tabId) === true;
      if (
        targetPhysicalId === null &&
        (hasPendingTransportAttach ||
          (this.cdp.isAttached(lane.tabId) &&
            this.getPublishedPhysicalAttachId(lane.tabId) === undefined))
      ) {
        this.armForcedDetachTimerIfNeeded(lane);
        return;
      }

      void this.attachmentCoordinator
        .detachTab(lane.tabId, "forced_drain_timeout", {
          force: true,
          expectedPhysicalAttachId: targetPhysicalId ?? undefined,
          origin: "programmatic",
        })
        .then((detached) => {
          // Handle confirmed physical detach even if Chrome emits no separate native onDetach event.
          if (
            this.getExistingLane(lane.tabId) !== lane ||
            lane.physicalAttachId !== targetPhysicalId ||
            lane.execution !== "draining"
          ) {
            return;
          }
          if (detached) {
            this.handlePhysicalDetach(lane.tabId, targetPhysicalId ?? undefined);
            return;
          }
          const readiness = this.attachmentCoordinator.getReadiness(lane.tabId);
          if (readiness === "detaching" || readiness === "detach_failed") {
            return;
          }
          const livePhysicalId = this.getPublishedPhysicalAttachId(lane.tabId) ?? null;
          if (livePhysicalId === null) {
            this.armForcedDetachTimerIfNeeded(lane);
            return;
          }
          if (livePhysicalId !== targetPhysicalId) {
            this.reconcileSupersededDrainingLane(lane, livePhysicalId);
          }
        })
        .catch(() => undefined);
    }, Math.max(10, this.forcedDetachCeilingMs));
  }

  private scheduleDialogClearWatch(lane: LaneState): void {
    if (lane.dialogClearController) return;
    if (lane.unsettledOps.size === 0 && lane.cleanups.size === 0 && lane.execution !== "draining") {
      return;
    }

    const controller = new AbortController();
    lane.dialogClearController = controller;
    const expectedPhysicalId = lane.physicalAttachId;

    void this.dialogCoordinator
      .waitForDialogState(lane.tabId, false, controller.signal)
      .then(() => {
        if (lane.dialogClearController === controller) {
          lane.dialogClearController = null;
        }
        if (controller.signal.aborted) return;
        if (expectedPhysicalId !== null && lane.physicalAttachId !== expectedPhysicalId) return;
        if (this.getExistingLane(lane.tabId) !== lane) return;
        if (this.resolveActiveDialogForLane(lane) !== null) {
          this.scheduleDialogClearWatch(lane);
          return;
        }
        // Rearm forced-detach recovery if raw CDP work remains unsettled, and drain pending cleanups.
        if (lane.execution === "draining") {
          this.checkDrainComplete(lane);
        } else if (lane.execution === "idle" && (lane.cleanups.size > 0 || lane.unsettledOps.size > 0)) {
          lane.execution = "draining";
          this.acquireDrainToken(lane);
          this.checkDrainComplete(lane);
        }
      })
      .catch(() => {
        if (lane.dialogClearController === controller) {
          lane.dialogClearController = null;
        }
      });
  }

  private createTrackedCleanupCdp(
    lane: LaneState,
    cleanupPhysicalAttachId: PhysicalAttachmentId,
  ): CdpPort {
    const baseCdp = this.cdp;
    return {
      attach: (id) => baseCdp.attach(id),
      detach: (id, expectedGen) => baseCdp.detach(id, expectedGen),
      getTargets: () => baseCdp.getTargets(),
      onEvent: (listener) => baseCdp.onEvent(listener),
      onDetach: (listener) => baseCdp.onDetach(listener),
      getAttachmentGeneration: (id) => baseCdp.getAttachmentGeneration(id),
      getDetachEpoch: baseCdp.getDetachEpoch
        ? (id) => baseCdp.getDetachEpoch!(id)
        : undefined,
      isAttached: (id) => baseCdp.isAttached(id),
      isUserDetached: baseCdp.isUserDetached
        ? (id) => baseCdp.isUserDetached!(id)
        : undefined,
      clearUserDetached: baseCdp.clearUserDetached
        ? (id) => baseCdp.clearUserDetached!(id)
        : undefined,
      restoreAttachment: baseCdp.restoreAttachment
        ? (id, gen) => baseCdp.restoreAttachment!(id, gen)
        : undefined,
      allocateRestoredAttachmentGeneration: baseCdp.allocateRestoredAttachmentGeneration
        ? (id, epoch) => baseCdp.allocateRestoredAttachmentGeneration!(id, epoch)
        : undefined,
      clearLocalAttachment: baseCdp.clearLocalAttachment
        ? (id) => baseCdp.clearLocalAttachment!(id)
        : undefined,
      sendCommand: <T = unknown>(
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>,
        expectedAttachmentGeneration?: AttachmentGeneration,
        signal?: AbortSignal,
      ): Promise<T> => {
        if (
          this.getExistingLane(lane.tabId) !== lane ||
          lane.physicalAttachId !== cleanupPhysicalAttachId ||
          this.getPublishedPhysicalAttachId(lane.tabId) !== cleanupPhysicalAttachId
        ) {
          return Promise.reject(
            new PolicyError(
              makeProtocolError(
                "CANCELLED",
                "Physical attachment changed before cleanup command dispatched.",
                "not_started",
                false,
              ),
            ),
          );
        }
        if (signal?.aborted) {
          return Promise.reject(
            signal.reason instanceof Error
              ? signal.reason
              : createAbortError("Cleanup command aborted before dispatch."),
          );
        }
        const opId = this.nextOpId++;
        lane.unsettledOps.set(opId, {
          id: opId,
          label: `cleanup:${method}`,
          kind: "cdp",
          physicalAttachId: cleanupPhysicalAttachId,
        });
        this.armForcedDetachTimerIfNeeded(lane);
        let p: Promise<T>;
        try {
          p = baseCdp.sendCommand<T>(
            target,
            method,
            params,
            expectedAttachmentGeneration,
            undefined,
          );
        } catch (err) {
          lane.unsettledOps.delete(opId);
          this.armForcedDetachTimerIfNeeded(lane);
          throw err;
        }
        const onSettle = (): void => {
          if (lane.physicalAttachId !== cleanupPhysicalAttachId) return;
          if (!lane.unsettledOps.delete(opId)) return;
          if (lane.execution === "draining" && lane.activeCleanupRun === null) {
            this.checkDrainComplete(lane);
          } else {
            this.armForcedDetachTimerIfNeeded(lane);
          }
        };
        p.then(onSettle, onSettle);
        if (!signal) {
          return p;
        }
        return new Promise<T>((resolve, reject) => {
          let settled = false;
          const onAbort = (): void => {
            if (settled) return;
            settled = true;
            reject(
              signal.reason instanceof Error
                ? signal.reason
                : createAbortError("Cleanup command aborted."),
            );
          };
          const cleanupListener = (): void => {
            signal.removeEventListener("abort", onAbort);
          };
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
          p.then(
            (val) => {
              if (settled) return;
              settled = true;
              cleanupListener();
              resolve(val);
            },
            (err) => {
              if (settled) return;
              settled = true;
              cleanupListener();
              reject(err);
            },
          );
        });
      },
    };
  }

  private async runDeferredCleanups(lane: LaneState): Promise<void> {
    if (lane.activeCleanupRun !== null) return;
    if (lane.cleanups.size === 0) return;
    if (this.resolveActiveDialog(lane.tabId) !== null) {
      this.scheduleDialogClearWatch(lane);
      return;
    }
    const physicalAttachId =
      lane.physicalAttachId ?? this.getPublishedPhysicalAttachId(lane.tabId);
    if (!physicalAttachId) {
      lane.cleanups.clear();
      return;
    }

    const readiness = this.attachmentCoordinator.getReadiness(lane.tabId);
    if (readiness === "detached" || readiness === "detaching" || readiness === "detach_failed") {
      lane.cleanups.clear();
      return;
    }

    const runToken = Symbol("cleanup-run");
    lane.activeCleanupRun = runToken;
    const allEntries = Array.from(lane.cleanups.entries());
    lane.cleanups.clear();
    const priorityEntries: Array<[string, OperationCleanupFn]> = [];
    const deferredReleaseEntries: Array<[string, OperationCleanupFn]> = [];
    for (const entry of allEntries) {
      if (entry[0].startsWith("release:")) {
        deferredReleaseEntries.push(entry);
      } else {
        priorityEntries.push(entry);
      }
    }
    const entries = [...priorityEntries, ...deferredReleaseEntries];
    const cleanupCtx: CleanupDispatchContext = {
      tabId: lane.tabId,
      physicalAttachId,
      getCurrentAttachmentGeneration: () =>
        this.attachmentCoordinator.getAttachmentGeneration(lane.tabId),
      cdp: this.createTrackedCleanupCdp(lane, physicalAttachId),
    };

    try {
      for (let i = 0; i < entries.length; i++) {
        if (lane.activeCleanupRun !== runToken || lane.physicalAttachId !== physicalAttachId) {
          return;
        }
        const [, fn] = entries[i]!;
        if (this.resolveActiveDialog(lane.tabId) !== null) {
          for (let j = i; j < entries.length; j++) {
            const [remKey, remFn] = entries[j]!;
            if (!lane.cleanups.has(remKey)) {
              lane.cleanups.set(remKey, remFn);
            }
          }
          this.scheduleDialogClearWatch(lane);
          return;
        }
        try {
          await fn(cleanupCtx);
        } catch {
          // Cleanup errors are best-effort and must not wedge the lane.
        }
        if (lane.activeCleanupRun !== runToken || lane.physicalAttachId !== physicalAttachId) {
          return;
        }
      }
    } finally {
      if (lane.activeCleanupRun === runToken) {
        lane.activeCleanupRun = null;
      }
    }
  }

  private wakeNextWaiterIfIdle(lane: LaneState): void {
    if (lane.execution !== "idle") return;
    if (this.hasPendingDrainWork(lane)) {
      // Never admit the next normal-lane op while cleanup or unsettled raw ops remain.
      lane.execution = "draining";
      this.acquireDrainToken(lane);
      this.checkDrainComplete(lane);
      return;
    }
    if (lane.waiters.length === 0) return;

    if (lane.activeOp === null) {
      const livePhysicalId = this.getPublishedPhysicalAttachId(lane.tabId) ?? null;
      if (livePhysicalId !== lane.physicalAttachId) {
        this.demoteLaneToUnattached(lane);
        if (livePhysicalId !== null) {
          this.promoteLaneToPhysical(lane, livePhysicalId);
        }
      }
      if (this.hasPendingDrainWork(lane)) {
        lane.execution = "draining";
        this.acquireDrainToken(lane);
        this.checkDrainComplete(lane);
        return;
      }
    }

    const dialog = this.resolveActiveDialog(lane.tabId);
    if (dialog !== null) {
      const err = makeDialogActiveError(dialog.dialogGeneration);
      const waiters = lane.waiters.splice(0, lane.waiters.length);
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.reject(err);
      }
      return;
    }

    while (lane.waiters.length > 0) {
      const next = lane.waiters.shift()!;
      next.cleanup();
      if (next.signal.aborted) {
        next.reject(makeNotStartedCancelError(next.signal));
        continue;
      }
      if (this.now() >= next.deadlineAtMs) {
        next.reject(
          new PolicyError(
            makeProtocolError(
              "TIMEOUT",
              "Request deadline exceeded while queued on tab scheduler.",
              "not_started",
              false,
            ),
          ),
        );
        continue;
      }
      if (this.isPaused()) {
        next.reject(
          new PolicyError(
            makeProtocolError(
              "PAUSED_BY_USER",
              "Browser control is paused by the user.",
              "not_started",
              false,
            ),
          ),
        );
        continue;
      }
      if (this.isTabAdmissionBlocked(next.tabId)) {
        next.reject(
          this.makeTabBlockedError(
            next.tabId,
            "not_started",
            this.isTabFullyBlocked(next.tabId) ? "waiting_for_human" : "handoff_pending",
          ),
        );
        continue;
      }
      if (this.getTabAuthorityRevision(next.tabId) !== next.authorityRevision) {
        next.reject(
          this.makeTabBlockedError(next.tabId, "not_started", "authority_revision_changed"),
        );
        continue;
      }
      if (!this.isLeaseCurrent(next.lease)) {
        next.reject(
          new PolicyError(
            makeProtocolError(
              "TAB_LEASE_CONFLICT",
              `Control lease for tab ${next.tabId} is no longer active.`,
              "not_started",
              false,
            ),
          ),
        );
        continue;
      }
      // Synchronously reserve the lane BEFORE waking the queued caller so no new
      // idle arrival can race ahead of it in the same microtask turn.
      lane.execution = "executing";
      this.acquireActionToken(lane);
      this.clearForcedDetachTimer(lane);
      next.execute();
      return;
    }
  }

  private revertReservedExecution(lane: LaneState): void {
    this.releaseActionToken(lane);
    if (lane.execution !== "executing" || lane.activeOp !== null) return;
    if (this.hasPendingDrainWork(lane)) {
      lane.execution = "draining";
      this.acquireDrainToken(lane);
      this.checkDrainComplete(lane);
      return;
    }
    lane.execution = "idle";
    this.releaseDrainToken(lane);
    if (this.handoffDrainBarriers.has(lane.tabId) && this.isLaneDrained(lane.tabId)) {
      this.handoffDrainBarriers.delete(lane.tabId);
    }
    this.notifyDrainComplete(lane.tabId);
    this.wakeNextWaiterIfIdle(lane);
  }

  private checkDrainComplete(lane: LaneState): void {
    if (lane.execution !== "draining") return;
    if (lane.unsettledOps.size > 0) {
      this.armForcedDetachTimerIfNeeded(lane);
      return;
    }
    if (lane.activeCleanupRun !== null) return;
    this.clearForcedDetachTimer(lane);

    if (lane.cleanups.size > 0) {
      if (this.resolveActiveDialog(lane.tabId) !== null) {
        // Keep lane in draining state with drain token held until dialog clears and cleanups run.
        this.scheduleDialogClearWatch(lane);
        return;
      }
      const beforePhys = lane.physicalAttachId;
      void this.runDeferredCleanups(lane).finally(() => {
        if (this.getExistingLane(lane.tabId) !== lane) return;
        if (lane.physicalAttachId !== beforePhys) return;
        if (lane.execution === "draining") {
          this.checkDrainComplete(lane);
        }
      });
      return;
    }

    lane.execution = "idle";
    this.releaseDrainToken(lane);
    if (this.handoffDrainBarriers.has(lane.tabId) && this.isLaneDrained(lane.tabId)) {
      this.handoffDrainBarriers.delete(lane.tabId);
    }
    this.notifyDrainComplete(lane.tabId);
    this.wakeNextWaiterIfIdle(lane);
  }

  private teardownLaneTimersAndSubs(lane: LaneState): void {
    this.clearForcedDetachTimer(lane);
    if (lane.dialogClearController) {
      lane.dialogClearController.abort(createAbortError("Lane torn down."));
      lane.dialogClearController = null;
    }
    if (lane.dialogOpenUnsubscribe) {
      lane.dialogOpenUnsubscribe();
      lane.dialogOpenUnsubscribe = null;
    }
  }

  private terminateAndDropLane(lane: LaneState, reason: string): void {
    this.teardownLaneTimersAndSubs(lane);
    if (lane.activeOp) {
      lane.activeOp.terminated = true;
      lane.activeOp.unsubscribeDialog?.();
      lane.activeOp.unsubscribeDialog = null;
      if (!lane.activeOp.controller.signal.aborted) {
        lane.activeOp.controller.abort(createAbortError(reason));
      }
      lane.activeOp = null;
    }
    lane.unsettledOps.clear();
    lane.cleanups.clear();
    if (lane.physicalAttachId !== null) {
      this.markPhysicalIdRetired(lane.tabId, lane.physicalAttachId);
    }
    lane.supersededPhysicalIds.clear();
    lane.activeCleanupRun = null;
    lane.focusEmulationEnabled = false;
    lane.execution = "idle";
    this.releaseActionToken(lane);
    this.releaseDrainToken(lane);

    if (lane.waiters.length > 0) {
      const err = new PolicyError(
        makeProtocolError("CANCELLED", reason, "not_started", false),
      );
      const waiters = lane.waiters.splice(0, lane.waiters.length);
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.reject(err);
      }
    }

    this.lanesByKey.delete(lane.key);
    if (this.laneKeyByTabId.get(lane.tabId) === lane.key) {
      this.laneKeyByTabId.delete(lane.tabId);
    }
    if (this.handoffDrainBarriers.has(lane.tabId) && this.isLaneDrained(lane.tabId)) {
      this.handoffDrainBarriers.delete(lane.tabId);
    }
    this.notifyDrainComplete(lane.tabId);
  }

  private handlePhysicalAttach(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    const lane = this.getExistingLane(tabId);
    if (!lane) return;
    const readiness = this.attachmentCoordinator.getReadiness(tabId);
    if (readiness === "detaching" || readiness === "detach_failed") return;
    if (this.getPublishedPhysicalAttachId(tabId) !== physicalAttachId) return;
    this.reconcileConfirmedPhysicalAttach(lane, physicalAttachId);
  }

  private refreshHeldTokens(lane: LaneState): void {
    if (lane.actionToken !== null) {
      lane.actionToken.release();
      lane.actionToken = null;
      this.acquireActionToken(lane);
    }
    if (lane.drainToken !== null) {
      lane.drainToken.release();
      lane.drainToken = null;
      this.acquireDrainToken(lane);
    }
  }

  private handlePhysicalDetach(
    tabId: number,
    expectedPhysicalAttachId?: PhysicalAttachmentId,
  ): void {
    const lane = this.getExistingLane(tabId);
    if (expectedPhysicalAttachId !== undefined) {
      this.recordRecentlyRetiredPhysicalId(expectedPhysicalAttachId);
      const hadPendingForPhys =
        this.pendingCleanupsByAttachId.has(expectedPhysicalAttachId) ||
        this.focusEmulationByAttachId.has(expectedPhysicalAttachId);
      if (lane !== undefined || hadPendingForPhys) {
        this.markPhysicalIdRetired(tabId, expectedPhysicalAttachId);
      }
      this.focusEmulationByAttachId.delete(expectedPhysicalAttachId);
      this.deletePendingCleanupForAttachId(tabId, expectedPhysicalAttachId);
    }
    if (!lane) return;
    if (
      expectedPhysicalAttachId !== undefined &&
      lane.physicalAttachId === null &&
      lane.supersededPhysicalIds.has(expectedPhysicalAttachId)
    ) {
      lane.supersededPhysicalIds.delete(expectedPhysicalAttachId);
      this.refreshHeldTokens(lane);
      return;
    }
    if (
      expectedPhysicalAttachId !== undefined &&
      lane.physicalAttachId !== null &&
      lane.physicalAttachId !== expectedPhysicalAttachId
    ) {
      this.refreshHeldTokens(lane);
      return;
    }
    if (expectedPhysicalAttachId !== undefined && this.cdp.isAttached(tabId)) {
      if (typeof this.cdp.getPhysicalAttachId === "function") {
        const liveTransportPhysId = this.cdp.getPhysicalAttachId(tabId);
        if (
          liveTransportPhysId !== undefined &&
          liveTransportPhysId !== expectedPhysicalAttachId
        ) {
          this.refreshHeldTokens(lane);
          return;
        }
      } else {
        const publishedPhysId = this.attachmentCoordinator.getPhysicalAttachId(tabId);
        const publishedGen = this.attachmentCoordinator.getAttachmentGeneration(tabId);
        const transportGen = this.cdp.getAttachmentGeneration(tabId);
        if (
          (publishedPhysId !== undefined && publishedPhysId !== expectedPhysicalAttachId) ||
          (publishedPhysId === undefined && transportGen !== undefined) ||
          (publishedGen !== undefined &&
            transportGen !== undefined &&
            transportGen !== publishedGen)
        ) {
          this.refreshHeldTokens(lane);
          return;
        }
      }
    }
    if (lane.physicalAttachId !== null) {
      this.focusEmulationByAttachId.delete(lane.physicalAttachId);
      this.deletePendingCleanupForAttachId(tabId, lane.physicalAttachId);
    }
    this.terminateAndDropLane(lane, "Debugger detached.");
  }

  private createScopedCdp(
    tabId: number,
    opSignal: AbortSignal,
    trackRaw: <T>(
      label: string,
      factory: () => Promise<T>,
      options?: TrackRawOperationOptions,
    ) => Promise<T>,
    assertActive: () => void,
    onDialogOpened?: (event: DialogOpeningEvent) => void,
    isDialogForThisOp?: (dialogPhysId: PhysicalAttachmentId) => boolean,
    getMismatchOutcome?: () => "unknown" | "not_started",
    onLateObjectId?: (target: chrome.debugger.DebuggerSession, objectId: string) => void,
  ): CdpPort {
    const baseCdp = this.cdp;
    return {
      attach: (id) => baseCdp.attach(id),
      detach: (id, expectedGen) => baseCdp.detach(id, expectedGen),
      getTargets: () => baseCdp.getTargets(),
      onEvent: (listener) => baseCdp.onEvent(listener),
      onDetach: (listener) => baseCdp.onDetach(listener),
      getAttachmentGeneration: (id) => baseCdp.getAttachmentGeneration(id),
      getDetachEpoch: baseCdp.getDetachEpoch
        ? (id) => baseCdp.getDetachEpoch!(id)
        : undefined,
      isAttached: (id) => baseCdp.isAttached(id),
      isUserDetached: baseCdp.isUserDetached
        ? (id) => baseCdp.isUserDetached!(id)
        : undefined,
      clearUserDetached: baseCdp.clearUserDetached
        ? (id) => baseCdp.clearUserDetached!(id)
        : undefined,
      restoreAttachment: baseCdp.restoreAttachment
        ? (id, gen) => baseCdp.restoreAttachment!(id, gen)
        : undefined,
      allocateRestoredAttachmentGeneration: baseCdp.allocateRestoredAttachmentGeneration
        ? (id, epoch) => baseCdp.allocateRestoredAttachmentGeneration!(id, epoch)
        : undefined,
      clearLocalAttachment: baseCdp.clearLocalAttachment
        ? (id) => baseCdp.clearLocalAttachment!(id)
        : undefined,
      sendCommand: async <T = unknown>(
        target: chrome.debugger.DebuggerSession,
        method: string,
        params?: Record<string, unknown>,
        expectedAttachmentGeneration?: AttachmentGeneration,
        _signal?: AbortSignal,
      ): Promise<T> => {
        assertActive();
        const activeDialog = this.resolveActiveDialog(tabId);
        if (activeDialog !== null) {
          const activeRec =
            typeof this.dialogCoordinator.getActiveDialog === "function"
              ? this.dialogCoordinator.getActiveDialog(tabId)
              : undefined;
          if (
            isDialogForThisOp &&
            activeRec !== undefined &&
            !isDialogForThisOp(activeRec.physicalAttachId)
          ) {
            throw new PolicyError(
              makeProtocolError(
                "CANCELLED",
                "Debugger attachment changed.",
                getMismatchOutcome?.() ?? "not_started",
                false,
              ),
            );
          }
          throw makeDialogActiveError(activeDialog.dialogGeneration);
        }

        // Always dispatch raw CDP with signal: undefined so Chrome's true settlement is tracked.
        const rawPromise = trackRaw(
          `cdp:${method}`,
          () =>
            baseCdp.sendCommand<T>(
              target,
              method,
              params,
              expectedAttachmentGeneration,
              undefined,
            ),
          { kind: "cdp" },
        );

        return new Promise<T>((resolve, reject) => {
          let settled = false;
          let unsubDialog: (() => void) | null = null;

          const finish = (cb: () => void): void => {
            if (settled) return;
            settled = true;
            opSignal.removeEventListener("abort", onAbort);
            if (_signal) {
              _signal.removeEventListener("abort", onCallerSignalAbort);
            }
            if (unsubDialog) {
              unsubDialog();
              unsubDialog = null;
            }
            cb();
          };

          const onAbort = (): void => {
            finish(() => reject(opSignal.reason ?? createAbortError()));
          };

          const onCallerSignalAbort = (): void => {
            finish(() => reject(_signal?.reason ?? createAbortError()));
          };

          unsubDialog = this.dialogCoordinator.subscribeDialogOpening(
            tabId,
            (event: DialogOpeningEvent) => {
              if (isDialogForThisOp && !isDialogForThisOp(event.physicalAttachId)) {
                finish(() =>
                  reject(
                    new PolicyError(
                      makeProtocolError(
                        "CANCELLED",
                        "Debugger attachment changed.",
                        getMismatchOutcome?.() ?? "unknown",
                        false,
                      ),
                    ),
                  ),
                );
                return;
              }
              onDialogOpened?.(event);
              finish(() => reject(makeDialogActiveError(event.dialogGeneration)));
            },
          );

          rawPromise.then(
            (res) => {
              if (settled) {
                const lateObjectId = extractLateObjectId(method, res);
                if (lateObjectId) {
                  onLateObjectId?.(target, lateObjectId);
                }
                return;
              }
              finish(() => resolve(res));
            },
            (err: unknown) => finish(() => reject(err)),
          );

          const postSubDialog = this.resolveActiveDialog(tabId);
          if (postSubDialog !== null) {
            const postSubRec =
              typeof this.dialogCoordinator.getActiveDialog === "function"
                ? this.dialogCoordinator.getActiveDialog(tabId)
                : undefined;
            if (
              isDialogForThisOp &&
              postSubRec !== undefined &&
              !isDialogForThisOp(postSubRec.physicalAttachId)
            ) {
              finish(() =>
                reject(
                  new PolicyError(
                    makeProtocolError(
                      "CANCELLED",
                      "Debugger attachment changed.",
                      getMismatchOutcome?.() ?? "unknown",
                      false,
                    ),
                  ),
                ),
              );
              return;
            }
            finish(() => reject(makeDialogActiveError(postSubDialog.dialogGeneration)));
            return;
          }
          if (opSignal.aborted) {
            onAbort();
            return;
          }
          if (_signal?.aborted) {
            onCallerSignalAbort();
            return;
          }

          opSignal.addEventListener("abort", onAbort, { once: true });
          if (_signal) {
            _signal.addEventListener("abort", onCallerSignalAbort, { once: true });
          }
        });
      },
    };
  }

  public getExecutionState(tabId: number): ExecutionState {
    return this.getExistingLane(tabId)?.execution ?? "idle";
  }

  public assertNoActiveDialog(tabId: number): void {
    const dialog = this.resolveActiveDialog(tabId);
    if (dialog !== null) {
      throw makeDialogActiveError(dialog.dialogGeneration);
    }
  }

  public async raceWithDialogOpen<T>(
    tabId: number,
    factory: (scopedCdp: CdpPort, opSignal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    this.assertNoActiveDialog(tabId);
    if (signal.aborted) {
      throw makeNotStartedCancelError(signal);
    }

    const opController = new AbortController();
    let dialogError: PolicyError | null = null;
    let settled = false;

    const onExternalAbort = (): void => {
      if (!opController.signal.aborted) {
        opController.abort(signal.reason ?? createAbortError());
      }
    };
    signal.addEventListener("abort", onExternalAbort, { once: true });

    const trackIfLaneExists = <R>(
      label: string,
      rawFactory: () => Promise<R>,
      options?: TrackRawOperationOptions,
    ): Promise<R> => {
      const lane = this.getExistingLane(tabId);
      const opId = this.nextOpId++;
      const kind = options?.kind ?? "other";
      if (lane) {
        lane.unsettledOps.set(opId, {
          id: opId,
          label,
          kind,
          physicalAttachId:
            kind === "cdp"
              ? (lane.physicalAttachId ?? this.getPublishedPhysicalAttachId(tabId) ?? null)
              : null,
        });
      }
      const p = rawFactory();
      const onSettle = (): void => {
        if (lane) {
          if (!lane.unsettledOps.delete(opId)) return;
          this.checkDrainComplete(lane);
        }
      };
      p.then(onSettle, onSettle);
      return p;
    };

    let rejectRace!: (err: unknown) => void;
    const dialogRacePromise = new Promise<never>((_resolve, reject) => {
      rejectRace = reject;
    });

    const unsubDialog = this.dialogCoordinator.subscribeDialogOpening(
      tabId,
      (event: DialogOpeningEvent) => {
        if (settled) return;
        const err = makeDialogActiveError(event.dialogGeneration);
        dialogError = err;
        if (!opController.signal.aborted) {
          opController.abort(err);
        }
        rejectRace(err);
      },
    );

    const postSubDialog = this.resolveActiveDialog(tabId);
    if (postSubDialog !== null) {
      settled = true;
      unsubDialog();
      signal.removeEventListener("abort", onExternalAbort);
      throw makeDialogActiveError(postSubDialog.dialogGeneration);
    }

    const scopedCdp = this.createScopedCdp(
      tabId,
      opController.signal,
      trackIfLaneExists,
      () => {
        if (settled) {
          throw new PolicyError(
            makeProtocolError("CANCELLED", "Operation already terminated.", "not_started", false),
          );
        }
        if (dialogError) {
          throw dialogError;
        }
        if (opController.signal.aborted) {
          throw opController.signal.reason ?? createAbortError();
        }
      },
      (event) => {
        if (!dialogError) {
          dialogError = makeDialogActiveError(event.dialogGeneration);
        }
      },
    );

    try {
      const opPromise = Promise.resolve().then(() => factory(scopedCdp, opController.signal));
      const result = await Promise.race([opPromise, dialogRacePromise]);
      if (dialogError) {
        throw dialogError;
      }
      this.assertNoActiveDialog(tabId);
      return result;
    } catch (err) {
      if (dialogError) {
        throw dialogError;
      }
      const active = this.resolveActiveDialog(tabId);
      if (active !== null) {
        throw makeDialogActiveError(active.dialogGeneration);
      }
      throw err;
    } finally {
      settled = true;
      unsubDialog();
      signal.removeEventListener("abort", onExternalAbort);
    }
  }

  public async runNormalLane<T>(
    tabId: number,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
    op: (ctx: OperationContext) => Promise<T>,
  ): Promise<T> {
    this.assertNoActiveDialog(tabId);
    if (signal.aborted) {
      throw makeNotStartedCancelError(signal);
    }
    if (this.now() >= deadlineAtMs) {
      throw new PolicyError(
        makeProtocolError("TIMEOUT", "Request deadline exceeded.", "not_started", false),
      );
    }
    if (this.isPaused()) {
      throw new PolicyError(
        makeProtocolError("PAUSED_BY_USER", "Browser control is paused by the user.", "not_started", false),
      );
    }
    if (this.isTabAdmissionBlocked(tabId)) {
      throw this.makeTabBlockedError(
        tabId,
        "not_started",
        this.isTabFullyBlocked(tabId) ? "waiting_for_human" : "handoff_pending",
      );
    }
    const capturedAuthorityRevision = this.getTabAuthorityRevision(tabId);
    if (!this.isLeaseCurrent(lease)) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Control lease for tab ${tabId} is no longer active.`,
          "not_started",
          false,
        ),
      );
    }

    const enqueueAndWait = (
      lane: LaneState,
      front: boolean,
      beforeWait?: () => void,
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const waiter: QueuedWaiter = {
          id: this.nextWaiterId++,
          tabId,
          lease,
          deadlineAtMs,
          signal,
          authorityRevision: capturedAuthorityRevision,
          execute: resolve,
          reject,
          cleanup: () => {
            signal.removeEventListener("abort", onAbort);
          },
        };
        const onAbort = (): void => {
          const idx = lane.waiters.indexOf(waiter);
          if (idx >= 0) {
            lane.waiters.splice(idx, 1);
            waiter.cleanup();
            reject(makeNotStartedCancelError(signal));
          }
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (front) {
          lane.waiters.unshift(waiter);
        } else {
          lane.waiters.push(waiter);
        }
        beforeWait?.();
      });

    const reservedLane = this.getOrCreateLane(tabId);

    if (reservedLane.execution !== "idle" || this.hasPendingDrainWork(reservedLane)) {
      if (reservedLane.execution === "idle") {
        reservedLane.execution = "draining";
        this.acquireDrainToken(reservedLane);
        this.checkDrainComplete(reservedLane);
      }
      await enqueueAndWait(reservedLane, false);
    } else {
      reservedLane.execution = "executing";
      this.acquireActionToken(reservedLane);
      this.clearForcedDetachTimer(reservedLane);
    }

    const assertWaiterEligible = (): void => {
      this.assertNoActiveDialog(tabId);
      if (signal.aborted) {
        throw makeNotStartedCancelError(signal);
      }
      if (this.now() >= deadlineAtMs) {
        throw new PolicyError(
          makeProtocolError("TIMEOUT", "Request deadline exceeded.", "not_started", false),
        );
      }
      if (this.isPaused()) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            "Browser control is paused by the user.",
            "not_started",
            false,
          ),
        );
      }
      if (this.isTabAdmissionBlocked(tabId)) {
        throw this.makeTabBlockedError(
          tabId,
          "not_started",
          this.isTabFullyBlocked(tabId) ? "waiting_for_human" : "handoff_pending",
        );
      }
      if (this.getTabAuthorityRevision(tabId) !== capturedAuthorityRevision) {
        throw this.makeTabBlockedError(tabId, "not_started", "authority_revision_changed");
      }
      if (!this.isLeaseCurrent(lease)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${tabId} is no longer active.`,
            "not_started",
            false,
          ),
        );
      }
    };

    // Never execute on a freshly recreated idle lane if the reserved lane was dropped mid-handoff.
    let activeLane = this.getExistingLane(tabId);
    while (
      activeLane === reservedLane &&
      activeLane.execution === "executing" &&
      activeLane.activeOp === null &&
      this.hasPendingDrainWork(activeLane)
    ) {
      try {
        assertWaiterEligible();
      } catch (err) {
        this.revertReservedExecution(activeLane);
        throw err;
      }
      const laneToRevert = activeLane;
      await enqueueAndWait(reservedLane, true, () => {
        this.revertReservedExecution(laneToRevert);
      });
      activeLane = this.getExistingLane(tabId);
    }
    if (
      activeLane !== reservedLane ||
      activeLane.execution !== "executing" ||
      activeLane.activeOp !== null
    ) {
      if (activeLane === reservedLane) {
        this.revertReservedExecution(activeLane);
      }
      throw new PolicyError(
        makeProtocolError(
          "CANCELLED",
          "Operation lane was torn down before execution started.",
          "not_started",
          false,
        ),
      );
    }

    // Re-check dialog, abort, pause, and live ownership before running.
    try {
      assertWaiterEligible();
    } catch (err) {
      this.revertReservedExecution(activeLane);
      throw err;
    }

    const opController = new AbortController();
    const onExternalAbort = (): void => {
      if (!opController.signal.aborted) {
        opController.abort(signal.reason ?? createAbortError());
      }
    };
    signal.addEventListener("abort", onExternalAbort, { once: true });

    const progress: ActionProgress = {
      phase: "preparing",
      mutatingDispatched: false,
      decisiveDispatched: false,
      confirmed: false,
      witnessKind: "decisive_dispatched_or_settled",
      stepsCompleted: 0,
    };

    const activeOp: ActiveOperation = {
      controller: opController,
      progress,
      opSignal: opController.signal,
      authorityRevision: capturedAuthorityRevision,
      boundPhysicalId: activeLane.physicalAttachId,
      terminated: false,
      unsubscribeDialog: null,
    };
    activeLane.activeOp = activeOp;

    activeOp.unsubscribeDialog = this.dialogCoordinator.subscribeDialogOpening(
      tabId,
      (event: DialogOpeningEvent) => {
        if (
          !activeOp.terminated &&
          this.isDialogForPhysical(
            tabId,
            activeOp.boundPhysicalId ?? activeLane.physicalAttachId,
            event.physicalAttachId,
          )
        ) {
          progress.interruptedByDialog = event.info;
        }
      },
    );

    const ensurePhysicalId = (): PhysicalAttachmentId => {
      if (activeOp.terminated) {
        return activeOp.boundPhysicalId ?? `tab:${tabId}`;
      }
      if (activeOp.boundPhysicalId !== null) {
        return activeOp.boundPhysicalId;
      }
      const liveId = this.getPublishedPhysicalAttachId(tabId);
      if (liveId !== undefined) {
        if (activeLane.physicalAttachId === null) {
          this.promoteLaneToPhysical(activeLane, liveId);
        } else if (activeLane.physicalAttachId === liveId) {
          activeOp.boundPhysicalId = liveId;
        }
        return activeOp.boundPhysicalId ?? liveId;
      }
      return activeLane.physicalAttachId ?? activeLane.key;
    };

    const assertActive = (): void => {
      if (activeOp.terminated) {
        throw new PolicyError(
          makeProtocolError(
            "CANCELLED",
            activeOp.terminationReason ?? "Operation is no longer active.",
            progress.mutatingDispatched ? "unknown" : "not_started",
            false,
          ),
        );
      }
      if (activeOp.boundPhysicalId !== null) {
        const livePublishedPhysId = this.getPublishedPhysicalAttachId(tabId);
        const liveTransportPhysId =
          typeof this.cdp.getPhysicalAttachId === "function"
            ? this.cdp.getPhysicalAttachId(tabId)
            : undefined;
        const optionalPortGenDiverged =
          typeof this.cdp.getPhysicalAttachId !== "function" &&
          this.cdp.getAttachmentGeneration(tabId) !== undefined &&
          (this.attachmentCoordinator.getAttachmentGeneration(tabId) === undefined ||
            this.attachmentCoordinator.getAttachmentGeneration(tabId) !==
              this.cdp.getAttachmentGeneration(tabId) ||
            this.attachmentCoordinator.getPhysicalAttachId(tabId) !== activeOp.boundPhysicalId);
        if (
          (activeLane.physicalAttachId !== null &&
            activeLane.physicalAttachId !== activeOp.boundPhysicalId) ||
          (livePublishedPhysId !== undefined && livePublishedPhysId !== activeOp.boundPhysicalId) ||
          (liveTransportPhysId !== undefined && liveTransportPhysId !== activeOp.boundPhysicalId) ||
          optionalPortGenDiverged
        ) {
          throw new PolicyError(
            makeProtocolError(
              "CANCELLED",
              "Debugger attachment changed.",
              progress.mutatingDispatched ? "unknown" : "not_started",
              false,
            ),
          );
        }
      }
      if (this.isPaused()) {
        throw new PolicyError(
          makeProtocolError(
            "PAUSED_BY_USER",
            "Browser control is paused by the user.",
            progress.mutatingDispatched ? "unknown" : "not_started",
            false,
          ),
        );
      }
      if (this.isTabFullyBlocked(tabId)) {
        throw this.makeTabBlockedError(
          tabId,
          progress.mutatingDispatched ? "unknown" : "not_started",
          "waiting_for_human",
        );
      }
      const inHandoffDrain =
        this.handoffDrainBarriers.has(tabId) ||
        (this.isAdmissionBlockedFn?.(tabId) === true && !this.isTabFullyBlocked(tabId));
      if (!inHandoffDrain && this.getTabAuthorityRevision(tabId) !== activeOp.authorityRevision) {
        throw this.makeTabBlockedError(
          tabId,
          progress.mutatingDispatched ? "unknown" : "not_started",
          "authority_revision_changed",
        );
      }
      if (!this.isLeaseCurrent(lease)) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Control lease for tab ${tabId} is no longer active.`,
            progress.mutatingDispatched ? "unknown" : "not_started",
            false,
          ),
        );
      }
      if (opController.signal.aborted) {
        const reason = opController.signal.reason;
        if (reason instanceof Error) throw reason;
        throw createAbortError("Operation aborted.");
      }
      if (this.now() >= deadlineAtMs) {
        const err = createAbortError("Request deadline exceeded.");
        opController.abort(err);
        throw err;
      }
    };

    const trackRawOperation = <R>(
      label: string,
      factory: () => Promise<R>,
      options?: TrackRawOperationOptions,
    ): Promise<R> => {
      assertActive();
      const opId = this.nextOpId++;
      const kind = options?.kind ?? "other";
      activeLane.unsettledOps.set(opId, {
        id: opId,
        label,
        kind,
        physicalAttachId:
          kind === "cdp"
            ? (activeOp.boundPhysicalId ??
              activeLane.physicalAttachId ??
              this.getPublishedPhysicalAttachId(tabId) ??
              null)
            : null,
      });
      let p: Promise<R>;
      try {
        p = factory();
      } catch (err) {
        activeLane.unsettledOps.delete(opId);
        this.checkDrainComplete(activeLane);
        throw err;
      }
      const onSettle = (): void => {
        if (!activeLane.unsettledOps.delete(opId)) return;
        this.checkDrainComplete(activeLane);
      };
      p.then(onSettle, onSettle);
      return p;
    };

    const scopedCdp = this.createScopedCdp(
      tabId,
      opController.signal,
      trackRawOperation,
      assertActive,
      (event) => {
        if (
          !activeOp.terminated &&
          this.isDialogForPhysical(
            tabId,
            activeOp.boundPhysicalId ?? activeLane.physicalAttachId,
            event.physicalAttachId,
          )
        ) {
          progress.interruptedByDialog = event.info;
        }
      },
      (dialogPhysId) =>
        this.isDialogForPhysical(
          tabId,
          activeOp.boundPhysicalId ?? activeLane.physicalAttachId,
          dialogPhysId,
        ),
      () => (progress.mutatingDispatched ? "unknown" : "not_started"),
      (target, objectId) => {
        const physId = activeOp.boundPhysicalId ?? activeLane.physicalAttachId;
        if (
          !physId ||
          this.getExistingLane(tabId) !== activeLane ||
          activeLane.physicalAttachId !== physId
        ) {
          return;
        }
        const releaseKey = `release:${target.tabId ?? tabId}:${target.sessionId ?? "root"}:${objectId}`;
        this.registerResource(tabId, physId, releaseKey, async (c) => {
          const gen = c.getCurrentAttachmentGeneration();
          if (!gen) return;
          const releaseSignal =
            typeof AbortSignal.timeout === "function"
              ? AbortSignal.timeout(500)
              : new AbortController().signal;
          await c.cdp
            .sendCommand(target, "Runtime.releaseObject", { objectId }, gen, releaseSignal)
            .catch(() => undefined);
        });
        if (this.resolveActiveDialog(tabId) === null) {
          if (activeLane.execution === "draining") {
            this.checkDrainComplete(activeLane);
          } else if (activeLane.execution === "idle" && activeLane.activeCleanupRun === null) {
            activeLane.execution = "draining";
            this.acquireDrainToken(activeLane);
            this.checkDrainComplete(activeLane);
          }
        } else {
          this.scheduleDialogClearWatch(activeLane);
        }
      },
    );

    const ctx: OperationContext = {
      tabId,
      get physicalAttachId() {
        return ensurePhysicalId();
      },
      getAttachmentGeneration: () =>
        this.attachmentCoordinator.getAttachmentGeneration(tabId),
      getLiveDocumentGeneration: () => this.getDocumentGeneration?.(tabId),
      assertDocumentGeneration: (expectedDocGen: DocumentGeneration) => {
        assertActive();
        const liveDocGen = this.getDocumentGeneration?.(tabId);
        if (liveDocGen !== undefined && liveDocGen !== expectedDocGen) {
          throw new PolicyError(
            makeProtocolError(
              "STALE_ELEMENT_REF",
              `Tab ${tabId} navigated (expected documentGeneration ${expectedDocGen}, got ${liveDocGen}).`,
              progress.mutatingDispatched ? "unknown" : "not_started",
              !progress.mutatingDispatched,
            ),
          );
        }
      },
      scopedCdp,
      signal: opController.signal,
      progress,
      deadlineAtMs,
      trackRawOperation,
      isTerminated: () => activeOp.terminated,
      assertActive,
      registerCleanup: (key, fn) => {
        if (
          activeOp.terminated ||
          (activeOp.boundPhysicalId !== null &&
            activeLane.physicalAttachId !== null &&
            activeLane.physicalAttachId !== activeOp.boundPhysicalId)
        ) {
          return;
        }
        const physId = ensurePhysicalId();
        this.registerResource(tabId, physId, key, fn);
      },
      unregisterCleanup: (key) => {
        if (
          activeOp.terminated ||
          (activeOp.boundPhysicalId !== null &&
            activeLane.physicalAttachId !== null &&
            activeLane.physicalAttachId !== activeOp.boundPhysicalId)
        ) {
          return;
        }
        activeLane.cleanups.delete(key);
        const physId = activeLane.physicalAttachId;
        if (physId) {
          const pending = this.pendingCleanupsByAttachId.get(physId);
          if (pending) {
            pending.delete(key);
            if (pending.size === 0) {
              this.deletePendingCleanupForAttachId(tabId, physId);
            }
          }
        }
      },
    };

    try {
      return await op(ctx);
    } finally {
      activeOp.terminated = true;
      activeOp.unsubscribeDialog?.();
      activeOp.unsubscribeDialog = null;
      signal.removeEventListener("abort", onExternalAbort);
      if (activeLane.activeOp === activeOp) {
        activeLane.activeOp = null;
      }
      // Transition executing -> draining -> idle, swapping action token for drain token.
      if (activeLane.execution === "executing") {
        if (this.hasPendingDrainWork(activeLane)) {
          activeLane.execution = "draining";
          this.acquireDrainToken(activeLane);
          this.releaseActionToken(activeLane);
          this.checkDrainComplete(activeLane);
        } else {
          activeLane.execution = "idle";
          this.releaseActionToken(activeLane);
          this.releaseDrainToken(activeLane);
          if (
            this.handoffDrainBarriers.has(activeLane.tabId) &&
            this.isLaneDrained(activeLane.tabId)
          ) {
            this.handoffDrainBarriers.delete(activeLane.tabId);
          }
          this.notifyDrainComplete(activeLane.tabId);
          this.wakeNextWaiterIfIdle(activeLane);
        }
      } else {
        this.releaseActionToken(activeLane);
      }
    }
  }

  public registerResource(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    key: string,
    cleanup: OperationCleanupFn,
  ): void {
    const lane = this.getExistingLane(tabId);
    if (
      this.retiredPhysicalIdsByTab.get(tabId)?.has(physicalAttachId) ||
      this.recentlyRetiredPhysicalIds.has(physicalAttachId)
    ) {
      return;
    }
    if (physicalAttachId.startsWith("tab:")) {
      if (lane && lane.physicalAttachId === null && lane.key === physicalAttachId) {
        lane.cleanups.set(key, cleanup);
      }
      return;
    }
    if (lane && (lane.physicalAttachId === physicalAttachId || lane.key === physicalAttachId)) {
      lane.cleanups.set(key, cleanup);
      return;
    }
    const byPhys = this.lanesByKey.get(physicalAttachId);
    if (byPhys) {
      byPhys.cleanups.set(key, cleanup);
      return;
    }
    let pending = this.pendingCleanupsByAttachId.get(physicalAttachId);
    if (!pending) {
      pending = new Map();
      this.pendingCleanupsByAttachId.set(physicalAttachId, pending);
    }
    this.trackPendingCleanupAttachId(tabId, physicalAttachId);
    pending.set(key, cleanup);
  }

  public async ensureFocusEmulation(tabId: number, ctx: OperationContext): Promise<void> {
    ctx.assertActive();
    const physicalAttachId =
      this.getPublishedPhysicalAttachId(tabId) ?? ctx.physicalAttachId;
    if (this.focusEmulationByAttachId.has(physicalAttachId)) {
      return;
    }
    const lane = this.getExistingLane(tabId);
    if (lane && lane.focusEmulationEnabled && lane.physicalAttachId === physicalAttachId) {
      return;
    }

    await ctx.scopedCdp.sendCommand(
      { tabId },
      "Emulation.setFocusEmulationEnabled",
      { enabled: true },
      ctx.getAttachmentGeneration(),
    );

    this.focusEmulationByAttachId.add(physicalAttachId);
    if (lane) {
      lane.focusEmulationEnabled = true;
    }
  }

  public onTabRemoved(tabId: number): void {
    const coordPhysId = this.attachmentCoordinator.getPhysicalAttachId(tabId);
    if (coordPhysId !== undefined) {
      this.recordRecentlyRetiredPhysicalId(coordPhysId);
    }
    const transportPhysId = this.cdp.getPhysicalAttachId?.(tabId);
    if (transportPhysId !== undefined) {
      this.recordRecentlyRetiredPhysicalId(transportPhysId);
    }
    const purgePendingForTab = (): void => {
      const tracked = this.pendingCleanupAttachIdsByTab.get(tabId);
      if (tracked) {
        for (const physId of tracked) {
          this.recordRecentlyRetiredPhysicalId(physId);
          this.pendingCleanupsByAttachId.delete(physId);
          this.focusEmulationByAttachId.delete(physId);
        }
        this.pendingCleanupAttachIdsByTab.delete(tabId);
      }
    };
    const lane = this.getExistingLane(tabId);
    if (!lane) {
      purgePendingForTab();
      this.retiredPhysicalIdsByTab.delete(tabId);
      return;
    }
    if (lane.physicalAttachId !== null) {
      this.recordRecentlyRetiredPhysicalId(lane.physicalAttachId);
      this.focusEmulationByAttachId.delete(lane.physicalAttachId);
      this.deletePendingCleanupForAttachId(tabId, lane.physicalAttachId);
    }
    purgePendingForTab();
    this.terminateAndDropLane(lane, `Tab ${tabId} was closed.`);
    this.retiredPhysicalIdsByTab.delete(tabId);
  }

  public onEmergencyStop(): void {
    const allLanes = Array.from(this.lanesByKey.values());
    for (const lane of allLanes) {
      if (lane.physicalAttachId !== null) {
        this.focusEmulationByAttachId.delete(lane.physicalAttachId);
        this.deletePendingCleanupForAttachId(lane.tabId, lane.physicalAttachId);
      }
      this.terminateAndDropLane(lane, "Emergency stop activated.");
    }
    this.focusEmulationByAttachId.clear();
    this.pendingCleanupsByAttachId.clear();
    this.pendingCleanupAttachIdsByTab.clear();
    this.retiredPhysicalIdsByTab.clear();
    this.recentlyRetiredPhysicalIds.clear();
    this.handoffDrainBarriers.clear();
    this.notifyDrainCompleteAll();
  }

  public getRuntimeStateSnapshot(tabId: number): TabRuntimeStateSnapshot {
    const readiness = this.attachmentCoordinator.getReadiness(tabId);
    const isPublishedReadiness =
      readiness === "physically_attached" ||
      readiness === "dialog_observable" ||
      readiness === "fully_prepared";
    const effectiveReadiness: AttachmentReadiness =
      isPublishedReadiness && this.getPublishedPhysicalAttachId(tabId) === undefined
        ? "detached"
        : readiness;
    const execution = this.getExecutionState(tabId);
    const dialog = this.resolveActiveDialog(tabId);
    const activeDialogGeneration = dialog?.dialogGeneration ?? null;
    const attachment = readinessToWireAttachment(effectiveReadiness);
    const tabAuthority = this.getTabHumanAuthorityFn?.(tabId);
    const humanAuthority =
      tabAuthority === "waiting_for_human" || this.isTabFullyBlocked(tabId)
        ? "waiting_for_human"
        : this.isPaused() || tabAuthority === "paused"
          ? "paused"
          : "active";

    return {
      execution,
      activeDialogGeneration,
      state: {
        attachment,
        execution,
        humanAuthority,
        activeDialogGeneration,
      },
    };
  }
}

export function createTabScheduler(deps: TabSchedulerDeps): TabSchedulerPort {
  return new TabScheduler(deps);
}

export type { TabSchedulerPort };
export { isAbortError };
