import type {
  DialogGeneration,
  DialogInfo,
  ExecutionState,
} from "../shared/generated/protocol.js";
import type {
  AttachmentReadiness,
  PhysicalAttachmentId,
  TabRuntimeStateSnapshot,
} from "./m3-ports.js";
import {
  type LaneState,
  type SchedulerState,
  hasPendingDrainWork,
  isDialogBlocking,
  isDialogForPhysical,
  isPublishedReadiness,
  makeDialogActiveError,
  readinessToWireAttachment,
} from "./tab-scheduler-types.js";

export function isTabFullyBlocked(state: SchedulerState, tabId: number): boolean {
  return state.deps.isTabBlockedFn?.(tabId) === true;
}

export function isTabAdmissionBlocked(state: SchedulerState, tabId: number): boolean {
  return (
    state.handoffDrainBarriers.has(tabId) ||
    state.deps.isAdmissionBlockedFn?.(tabId) === true ||
    isTabFullyBlocked(state, tabId)
  );
}

export function getTabAuthorityRevision(state: SchedulerState, tabId: number): number {
  return state.deps.getTabAuthorityRevisionFn?.(tabId) ?? 0;
}

export function getExistingLane(
  state: SchedulerState,
  tabId: number,
): LaneState | undefined {
  const key = state.laneKeyByTabId.get(tabId);
  if (key === undefined) return undefined;
  return state.lanesByKey.get(key);
}

export function isLaneDrained(state: SchedulerState, tabId: number): boolean {
  const lane = getExistingLane(state, tabId);
  if (!lane) return true;
  return (
    lane.execution === "idle" &&
    lane.activeOp === null &&
    !hasPendingDrainWork(lane)
  );
}

export function resolveActiveDialogForLane(
  state: SchedulerState,
  lane: LaneState,
): {
  dialogGeneration: DialogGeneration;
  info: DialogInfo;
} | null {
  const rec = state.deps.dialogCoordinator.getActiveDialog(lane.tabId);
  if (!rec || !isDialogBlocking(rec.state)) {
    return null;
  }
  if (!isDialogForPhysical(lane.tabId, lane.physicalAttachId, rec.physicalAttachId)) {
    return null;
  }
  return { dialogGeneration: rec.dialogGeneration, info: rec.info };
}

export function resolveActiveDialog(
  state: SchedulerState,
  tabId: number,
): {
  dialogGeneration: DialogGeneration;
  info: DialogInfo;
} | null {
  const rec = state.deps.dialogCoordinator.getActiveDialog(tabId);
  if (!rec || !isDialogBlocking(rec.state)) {
    return null;
  }
  return { dialogGeneration: rec.dialogGeneration, info: rec.info };
}

export function getPublishedPhysicalAttachId(
  state: SchedulerState,
  tabId: number,
): PhysicalAttachmentId | undefined {
  const { attachmentCoordinator, cdp } = state.deps;
  const readiness = attachmentCoordinator.getReadiness(tabId);
  if (!isPublishedReadiness(readiness)) {
    return undefined;
  }
  if (!cdp.isAttached(tabId)) {
    return undefined;
  }
  const publishedId = attachmentCoordinator.getPhysicalAttachId(tabId);
  if (publishedId === undefined) {
    return undefined;
  }
  if (typeof cdp.getPhysicalAttachId === "function") {
    const transportId = cdp.getPhysicalAttachId(tabId);
    if (transportId === undefined || transportId !== publishedId) {
      return undefined;
    }
  } else {
    const publishedGen = attachmentCoordinator.getAttachmentGeneration(tabId);
    const transportGen = cdp.getAttachmentGeneration(tabId);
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

export function getExecutionState(state: SchedulerState, tabId: number): ExecutionState {
  return getExistingLane(state, tabId)?.execution ?? "idle";
}

export function assertNoActiveDialog(state: SchedulerState, tabId: number): void {
  const dialog = resolveActiveDialog(state, tabId);
  if (dialog !== null) {
    throw makeDialogActiveError(dialog.dialogGeneration);
  }
}

export function getRuntimeStateSnapshot(
  state: SchedulerState,
  tabId: number,
): TabRuntimeStateSnapshot {
  const readiness = state.deps.attachmentCoordinator.getReadiness(tabId);
  const effectiveReadiness: AttachmentReadiness =
    isPublishedReadiness(readiness) && getPublishedPhysicalAttachId(state, tabId) === undefined
      ? "detached"
      : readiness;
  const execution = getExecutionState(state, tabId);
  const dialog = resolveActiveDialog(state, tabId);
  const activeDialogGeneration = dialog?.dialogGeneration ?? null;
  const attachment = readinessToWireAttachment(effectiveReadiness);
  const tabAuthority = state.deps.getTabHumanAuthorityFn?.(tabId);
  const humanAuthority =
    tabAuthority === "waiting_for_human" || isTabFullyBlocked(state, tabId)
      ? "waiting_for_human"
      : state.deps.isPaused() || tabAuthority === "paused"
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
