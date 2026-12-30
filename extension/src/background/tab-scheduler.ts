import type { ExecutionState } from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import type {
  OperationCleanupFn,
  OperationContext,
  PhysicalAttachmentId,
  TabRuntimeStateSnapshot,
  TabSchedulerPort,
} from "./m3-ports.js";
import type { LeaseRecord } from "./min-policy.js";
import { raceWithDialogOpen, runNormalLane } from "./tab-scheduler-exec.js";
import {
  drainActiveForHandoff,
  waitUntilHandoffDrained,
} from "./tab-scheduler-handoff.js";
import { handlePhysicalDetach as handlePhysicalDetachOp } from "./tab-scheduler-lane.js";
import {
  disposeScheduler,
  ensureFocusEmulation,
  handlePhysicalAttach,
  onEmergencyStop,
  onTabRemoved,
} from "./tab-scheduler-lifecycle.js";
import {
  assertNoActiveDialog,
  getExecutionState,
  getPublishedPhysicalAttachId as getPublishedPhysicalAttachIdOp,
  getRuntimeStateSnapshot,
} from "./tab-scheduler-queries.js";
import {
  markPhysicalIdRetired as markPhysicalIdRetiredOp,
  registerSchedulerResource,
} from "./tab-scheduler-registry.js";
import {
  DEFAULT_FORCED_DETACH_CEILING_MS,
  type SchedulerState,
  type TabSchedulerDeps,
  createSchedulerState,
  isAbortError,
  makeDialogActiveError,
} from "./tab-scheduler-types.js";

export class TabScheduler implements TabSchedulerPort {
  private readonly state: SchedulerState;
  private readonly detachUnsubscribe: () => void;
  private readonly physicalLifecycleUnsubscribe: (() => void) | null;
  /** @internal */ readonly lanesByKey: SchedulerState["lanesByKey"];
  /** @internal */ readonly pendingCleanupsByAttachId: SchedulerState["pendingCleanupsByAttachId"];
  /** @internal */ readonly retiredPhysicalIdsByTab: SchedulerState["retiredPhysicalIdsByTab"];
  /** @internal */ readonly recentlyRetiredPhysicalIds: SchedulerState["recentlyRetiredPhysicalIds"];

  constructor(deps: TabSchedulerDeps) {
    this.state = createSchedulerState(deps);
    this.lanesByKey = this.state.lanesByKey;
    this.pendingCleanupsByAttachId = this.state.pendingCleanupsByAttachId;
    this.retiredPhysicalIdsByTab = this.state.retiredPhysicalIdsByTab;
    this.recentlyRetiredPhysicalIds = this.state.recentlyRetiredPhysicalIds;
    this.physicalLifecycleUnsubscribe =
      this.state.deps.attachmentCoordinator.subscribePhysicalLifecycle?.({
        onAttach: (tabId, physicalAttachId) => {
          handlePhysicalAttach(this.state, tabId, physicalAttachId);
        },
        onDetach: (tabId, physicalAttachId) => {
          handlePhysicalDetachOp(this.state, tabId, physicalAttachId);
        },
      }) ?? null;
    this.detachUnsubscribe =
      this.physicalLifecycleUnsubscribe === null
        ? this.state.deps.cdp.onDetach((event) => {
            if (event.tabId !== undefined) {
              handlePhysicalDetachOp(this.state, event.tabId);
            }
          })
        : () => undefined;
  }

  /** @internal */
  handlePhysicalDetach(tabId: number, physicalAttachId?: PhysicalAttachmentId): void {
    handlePhysicalDetachOp(this.state, tabId, physicalAttachId);
  }

  /** @internal */
  getPublishedPhysicalAttachId(tabId: number): PhysicalAttachmentId | undefined {
    return getPublishedPhysicalAttachIdOp(this.state, tabId);
  }

  /** @internal */
  markPhysicalIdRetired(tabId: number, physicalAttachId: PhysicalAttachmentId): void {
    markPhysicalIdRetiredOp(this.state, tabId, physicalAttachId);
  }

  public dispose(): void {
    disposeScheduler(
      this.state,
      this.detachUnsubscribe,
      this.physicalLifecycleUnsubscribe,
    );
  }

  public async waitUntilHandoffDrained(tabId: number): Promise<void> {
    return waitUntilHandoffDrained(this.state, tabId);
  }

  public async drainActiveForHandoff(
    tabId: number,
    timeoutMs: number,
  ): Promise<{ drained: boolean; unsettled: boolean }> {
    return drainActiveForHandoff(this.state, tabId, timeoutMs);
  }

  public getExecutionState(tabId: number): ExecutionState {
    return getExecutionState(this.state, tabId);
  }

  public assertNoActiveDialog(tabId: number): void {
    assertNoActiveDialog(this.state, tabId);
  }

  public async raceWithDialogOpen<T>(
    tabId: number,
    factory: (scopedCdp: CdpPort, opSignal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return raceWithDialogOpen(this.state, tabId, factory, signal);
  }

  public async runNormalLane<T>(
    tabId: number,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
    op: (ctx: OperationContext) => Promise<T>,
  ): Promise<T> {
    return runNormalLane(this.state, tabId, lease, deadlineAtMs, signal, op);
  }

  public registerResource(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    key: string,
    cleanup: OperationCleanupFn,
  ): void {
    registerSchedulerResource(this.state, tabId, physicalAttachId, key, cleanup);
  }

  public async ensureFocusEmulation(tabId: number, ctx: OperationContext): Promise<void> {
    return ensureFocusEmulation(this.state, tabId, ctx);
  }

  public onTabRemoved(tabId: number): void {
    onTabRemoved(this.state, tabId);
  }

  public onEmergencyStop(): void {
    onEmergencyStop(this.state);
  }

  public getRuntimeStateSnapshot(tabId: number): TabRuntimeStateSnapshot {
    return getRuntimeStateSnapshot(this.state, tabId);
  }
}

export function createTabScheduler(deps: TabSchedulerDeps): TabSchedulerPort {
  return new TabScheduler(deps);
}

export {
  DEFAULT_FORCED_DETACH_CEILING_MS,
  isAbortError,
  makeDialogActiveError,
  type TabSchedulerDeps,
  type TabSchedulerPort,
};
