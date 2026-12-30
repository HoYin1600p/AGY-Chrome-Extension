import type { PhysicalAttachmentId } from "./m3-ports.js";
import { type LeaseRecord, PolicyError, makeProtocolError } from "./min-policy.js";
import { promoteLaneToPhysical } from "./tab-scheduler-lane.js";
import {
  assertNoActiveDialog,
  getPublishedPhysicalAttachId,
  getTabAuthorityRevision,
  isTabAdmissionBlocked,
  isTabFullyBlocked,
} from "./tab-scheduler-queries.js";
import {
  type ActiveOperation,
  type LaneState,
  type SchedulerState,
  createAbortError,
  makeNotStartedCancelError,
  makeTabBlockedError,
} from "./tab-scheduler-types.js";

export function assertAdmissionEligible(
  state: SchedulerState,
  tabId: number,
  lease: LeaseRecord,
  deadlineAtMs: number,
  signal: AbortSignal,
  expectedAuthorityRevision?: number,
): void {
  assertNoActiveDialog(state, tabId);
  if (signal.aborted) {
    throw makeNotStartedCancelError(signal);
  }
  if (state.deps.now() >= deadlineAtMs) {
    throw new PolicyError(
      makeProtocolError("TIMEOUT", "Request deadline exceeded.", "not_started", false),
    );
  }
  if (state.deps.isPaused()) {
    throw new PolicyError(
      makeProtocolError(
        "PAUSED_BY_USER",
        "Browser control is paused by the user.",
        "not_started",
        false,
      ),
    );
  }
  if (isTabAdmissionBlocked(state, tabId)) {
    throw makeTabBlockedError(
      tabId,
      "not_started",
      isTabFullyBlocked(state, tabId) ? "waiting_for_human" : "handoff_pending",
    );
  }
  if (
    expectedAuthorityRevision !== undefined &&
    getTabAuthorityRevision(state, tabId) !== expectedAuthorityRevision
  ) {
    throw makeTabBlockedError(tabId, "not_started", "authority_revision_changed");
  }
  if (!state.deps.isLeaseCurrent(lease)) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${tabId} is no longer active.`,
        "not_started",
        false,
      ),
    );
  }
}

export function ensureOperationPhysicalId(
  state: SchedulerState,
  tabId: number,
  activeLane: LaneState,
  activeOp: ActiveOperation,
): PhysicalAttachmentId {
  if (activeOp.terminated) {
    return activeOp.boundPhysicalId ?? `tab:${tabId}`;
  }
  if (activeOp.boundPhysicalId !== null) {
    return activeOp.boundPhysicalId;
  }
  const liveId = getPublishedPhysicalAttachId(state, tabId);
  if (liveId !== undefined) {
    if (activeLane.physicalAttachId === null) {
      promoteLaneToPhysical(state, activeLane, liveId);
    } else if (activeLane.physicalAttachId === liveId) {
      activeOp.boundPhysicalId = liveId;
    }
    return activeOp.boundPhysicalId ?? liveId;
  }
  return activeLane.physicalAttachId ?? activeLane.key;
}

function assertPhysicalBindingCurrent(
  state: SchedulerState,
  tabId: number,
  activeLane: LaneState,
  boundPhysicalId: PhysicalAttachmentId,
  outcome: "unknown" | "not_started",
): void {
  const { cdp, attachmentCoordinator } = state.deps;
  const livePublishedPhysId = getPublishedPhysicalAttachId(state, tabId);
  const liveTransportPhysId =
    typeof cdp.getPhysicalAttachId === "function"
      ? cdp.getPhysicalAttachId(tabId)
      : undefined;
  const optionalPortGenDiverged =
    typeof cdp.getPhysicalAttachId !== "function" &&
    cdp.getAttachmentGeneration(tabId) !== undefined &&
    (attachmentCoordinator.getAttachmentGeneration(tabId) === undefined ||
      attachmentCoordinator.getAttachmentGeneration(tabId) !==
        cdp.getAttachmentGeneration(tabId) ||
      attachmentCoordinator.getPhysicalAttachId(tabId) !== boundPhysicalId);
  if (
    (activeLane.physicalAttachId !== null &&
      activeLane.physicalAttachId !== boundPhysicalId) ||
    (livePublishedPhysId !== undefined && livePublishedPhysId !== boundPhysicalId) ||
    (liveTransportPhysId !== undefined && liveTransportPhysId !== boundPhysicalId) ||
    optionalPortGenDiverged
  ) {
    throw new PolicyError(
      makeProtocolError("CANCELLED", "Debugger attachment changed.", outcome, false),
    );
  }
}

export interface AssertOperationActiveInput {
  readonly tabId: number;
  readonly activeLane: LaneState;
  readonly activeOp: ActiveOperation;
  readonly lease: LeaseRecord;
  readonly deadlineAtMs: number;
}

export function assertOperationActive(
  state: SchedulerState,
  input: AssertOperationActiveInput,
): void {
  const { tabId, activeLane, activeOp, lease, deadlineAtMs } = input;
  const { progress, controller: opController } = activeOp;
  const outcome = progress.mutatingDispatched ? "unknown" : "not_started";
  if (activeOp.terminated) {
    throw new PolicyError(
      makeProtocolError(
        "CANCELLED",
        activeOp.terminationReason ?? "Operation is no longer active.",
        outcome,
        false,
      ),
    );
  }
  if (activeOp.boundPhysicalId !== null) {
    assertPhysicalBindingCurrent(
      state,
      tabId,
      activeLane,
      activeOp.boundPhysicalId,
      outcome,
    );
  }
  if (state.deps.isPaused()) {
    throw new PolicyError(
      makeProtocolError(
        "PAUSED_BY_USER",
        "Browser control is paused by the user.",
        outcome,
        false,
      ),
    );
  }
  if (isTabFullyBlocked(state, tabId)) {
    throw makeTabBlockedError(tabId, outcome, "waiting_for_human");
  }
  const inHandoffDrain =
    state.handoffDrainBarriers.has(tabId) ||
    (state.deps.isAdmissionBlockedFn?.(tabId) === true &&
      !isTabFullyBlocked(state, tabId));
  if (!inHandoffDrain && getTabAuthorityRevision(state, tabId) !== activeOp.authorityRevision) {
    throw makeTabBlockedError(tabId, outcome, "authority_revision_changed");
  }
  if (!state.deps.isLeaseCurrent(lease)) {
    throw new PolicyError(
      makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${tabId} is no longer active.`,
        outcome,
        false,
      ),
    );
  }
  if (opController.signal.aborted) {
    const reason = opController.signal.reason;
    if (reason instanceof Error) throw reason;
    throw createAbortError("Operation aborted.");
  }
  if (state.deps.now() >= deadlineAtMs) {
    const err = createAbortError("Request deadline exceeded.");
    opController.abort(err);
    throw err;
  }
}
