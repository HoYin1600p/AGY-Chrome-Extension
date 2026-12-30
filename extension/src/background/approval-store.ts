/**
 * Persistent single-use approval store (`chrome.storage.session`) implementing
 * the full 14-field binding tuple, atomic `approved -> consumed` transitions
 * with persist-before-commit rollback safety, invalidation hooks, and the exact
 * observer transition table from `docs/PROTOCOL.md` §5.3.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  CommandName,
  LeaseGeneration,
  OperationId,
  ProtocolError,
} from "../shared/generated/protocol.js";
import { APPROVALS_STORAGE_KEY } from "./m4-constants.js";
import type {
  ApprovalHumanDetails,
  ApprovalStorePort,
  ApprovalWaitOutcome,
  ConsumeApprovalGrantInput,
  WaitApprovalStatusInput,
} from "./m4-ports.js";
import { defaultRedactor } from "./redactor.js";
import { consumeGrantOp } from "./approval-store-consume.js";
import { createGrantOp } from "./approval-store-create.js";
import {
  invalidateAllOp,
  invalidateForLeaseOp,
  invalidateForPolicyRevOp,
  invalidateForTabOp,
  invalidateForTopFrameNavigationOp,
  invalidateGrantOp,
  invalidateOrphanedCommandGrantsOp,
  invalidateSupersededByAuthorityEpochOp,
  onExpiryAlarmOp,
  pruneExpiredOp,
  scheduleExpiryAlarmRetry as scheduleExpiryAlarmRetryOp,
} from "./approval-store-invalidation.js";
import { publishGrantOp } from "./approval-store-publish.js";
import {
  cloneHumanDetails,
  cloneSummary,
  defaultRandomHex,
  isHiddenRecord,
} from "./approval-store-records.js";
import {
  ensureStoreInit,
  notifyObservers as notifyObserversOp,
  waitForStoreInFlightInit,
} from "./approval-store-storage.js";
import {
  approveGrantOp,
  reconcileIfExpiredOp,
  rejectGrantOp,
} from "./approval-store-transitions.js";
import {
  APPROVAL_DEFAULT_TTL_MS,
  DEFAULT_TERMINAL_RETENTION_MS,
  SENSITIVE_VALUE_MASK,
  type AlarmsApiLike,
  type ApprovalStoreOptions,
  type ApprovalStoreState,
  type CreateApprovalGrantInputWithOptions,
  type PublishGrantOutcome,
  type StatusObserver,
  type StoredApprovalRecord,
} from "./approval-store-types.js";
import { waitForStatusOp } from "./approval-store-wait.js";

export { APPROVAL_DEFAULT_TTL_MS, SENSITIVE_VALUE_MASK };
export type {
  AlarmsApiLike,
  ApprovalStoreOptions,
  CreateApprovalGrantInputWithOptions,
  PublishGrantOutcome,
};
export { bindingsMatch, evaluateApprovalWaitTransition } from "./approval-store-matching.js";

/**
 * Single-use approval store implementing `ApprovalStorePort`.
 */
export class ApprovalStore implements ApprovalStorePort {
  private readonly state: ApprovalStoreState;
  /** @internal */ readonly grants: ApprovalStoreState["grants"];
  /** @internal */ readonly internalWaiters: ApprovalStoreState["internalWaiters"];
  /** @internal */ readonly unpersistedExpiryIds: ApprovalStoreState["unpersistedExpiryIds"];
  /** @internal */ readonly unpersistedInvalidationIds: ApprovalStoreState["unpersistedInvalidationIds"];

  constructor(options: ApprovalStoreOptions = {}) {
    this.state = {
      storage: options.storage ?? globalThis.chrome?.storage?.session,
      storageKey: options.storageKey ?? APPROVALS_STORAGE_KEY,
      alarmsApi: options.alarmsApi ?? globalThis.chrome?.alarms,
      redactor: options.redactor ?? defaultRedactor,
      now: options.now ?? (() => Date.now()),
      defaultTtlMs: options.defaultTtlMs ?? APPROVAL_DEFAULT_TTL_MS,
      terminalRetentionMs: options.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS,
      randomHex: options.randomHex ?? defaultRandomHex,
      getCurrentAuthorityEpoch: options.getCurrentAuthorityEpoch,
      grants: new Map(),
      publicObservers: new Set(),
      internalWaiters: new Set(),
      unpersistedInvalidationIds: new Set(),
      unpersistedExpiryIds: new Set(),
      initPromise: null,
      initialized: false,
      txChain: Promise.resolve(),
    };
    this.grants = this.state.grants;
    this.internalWaiters = this.state.internalWaiters;
    this.unpersistedExpiryIds = this.state.unpersistedExpiryIds;
    this.unpersistedInvalidationIds = this.state.unpersistedInvalidationIds;
  }

  /** @internal */
  notifyObservers(record: StoredApprovalRecord): void {
    notifyObserversOp(this.state, record);
  }

  public ensureInit(): Promise<void> {
    return ensureStoreInit(this.state);
  }

  public isInitialized(): boolean {
    return this.state.initialized;
  }

  public waitForInFlightInit(): Promise<boolean> {
    return waitForStoreInFlightInit(this.state);
  }

  public subscribe(listener: (summary: ApprovalSummary) => void): () => void {
    const wrapper: StatusObserver = (rec) => listener(cloneSummary(rec.summary));
    this.state.publicObservers.add(wrapper);
    return () => {
      this.state.publicObservers.delete(wrapper);
    };
  }

  public createGrant(input: CreateApprovalGrantInputWithOptions): Promise<{
    readonly approvalId: ApprovalId;
    readonly operationId: OperationId;
    readonly expiresAtMs: number;
    readonly summary: ApprovalSummary;
  }> {
    return createGrantOp(this.state, input);
  }

  public getStatus(approvalId: ApprovalId): ApprovalStatus | null {
    return this.state.grants.get(approvalId)?.status ?? null;
  }

  public isGrantPublished(approvalId: ApprovalId): boolean {
    const rec = this.state.grants.get(approvalId);
    return Boolean(rec && rec.status === "pending" && !isHiddenRecord(rec));
  }

  public getCreatedAuthorityEpoch(approvalId: ApprovalId): number | undefined {
    return this.state.grants.get(approvalId)?.createdAuthorityEpoch;
  }

  public getSummaryForClient(
    approvalId: ApprovalId,
    clientSessionId: string,
  ): ApprovalSummary | null {
    const rec = this.state.grants.get(approvalId);
    if (!rec || isHiddenRecord(rec) || rec.binding.clientSessionId !== clientSessionId) {
      return null;
    }
    return cloneSummary(rec.summary);
  }

  public getHumanDetails(approvalId: ApprovalId): ApprovalHumanDetails | null {
    const rec = this.state.grants.get(approvalId);
    if (!rec || isHiddenRecord(rec)) return null;
    return cloneHumanDetails(rec.humanDetails);
  }

  public listPendingForClient(clientSessionId: string): ApprovalSummary[] {
    const nowMs = this.state.now();
    const out: ApprovalSummary[] = [];
    for (const rec of this.state.grants.values()) {
      if (
        rec.binding.clientSessionId === clientSessionId &&
        rec.status === "pending" &&
        !isHiddenRecord(rec) &&
        rec.expiresAtMs > nowMs
      ) {
        out.push(cloneSummary(rec.summary));
      }
    }
    return out;
  }

  /** Alias matching the Phase A brief naming. */
  public listPendingSummariesForRequester(clientSessionId: string): ApprovalSummary[] {
    return this.listPendingForClient(clientSessionId);
  }

  public listPendingForUi(): ApprovalHumanDetails[] {
    const nowMs = this.state.now();
    const out: ApprovalHumanDetails[] = [];
    for (const rec of this.state.grants.values()) {
      if (rec.status === "pending" && !isHiddenRecord(rec) && rec.expiresAtMs > nowMs) {
        out.push(cloneHumanDetails(rec.humanDetails));
      }
    }
    return out;
  }

  public listPendingIdsForCommand(commandName: CommandName): ApprovalId[] {
    const out: ApprovalId[] = [];
    for (const rec of this.state.grants.values()) {
      if (rec.status === "pending" && rec.binding.commandName === commandName) {
        out.push(rec.approvalId);
      }
    }
    return out;
  }

  public hasActiveGrantForTab(tabId: number): boolean {
    const nowMs = this.state.now();
    for (const rec of this.state.grants.values()) {
      if (
        rec.binding.tabId === tabId &&
        (rec.status === "pending" || rec.status === "approved") &&
        rec.expiresAtMs > nowMs
      ) {
        return true;
      }
    }
    return false;
  }

  public publishGrant(
    approvalId: ApprovalId,
    shouldPublish?: () => boolean,
    onSupersessionPersistFailed?: () => void,
  ): Promise<PublishGrantOutcome> {
    return publishGrantOp(this.state, approvalId, shouldPublish, onSupersessionPersistFailed);
  }

  public reconcileIfExpired(approvalId: ApprovalId): Promise<ApprovalStatus | null> {
    return reconcileIfExpiredOp(this.state, approvalId);
  }

  public approve(approvalId: ApprovalId): Promise<ApprovalSummary | null> {
    return approveGrantOp(this.state, approvalId);
  }

  public reject(
    approvalId: ApprovalId,
    reason?: string,
  ): Promise<ApprovalSummary | null> {
    return rejectGrantOp(this.state, approvalId, reason);
  }

  public consume(
    input: ConsumeApprovalGrantInput,
  ): Promise<
    | { readonly ok: true; readonly approvalId: ApprovalId }
    | { readonly ok: false; readonly error: ProtocolError }
  > {
    return consumeGrantOp(this.state, input);
  }

  public waitForStatus(input: WaitApprovalStatusInput): Promise<ApprovalWaitOutcome> {
    return waitForStatusOp(this.state, input);
  }

  public invalidateForTab(
    tabId: number,
    minAuthorityRevision?: number,
    reason = "tab_invalidated",
  ): Promise<number> {
    return invalidateForTabOp(this.state, tabId, minAuthorityRevision, reason);
  }

  public invalidateForTopFrameNavigation(
    tabId: number,
    reason = "top_frame_navigation",
  ): Promise<number> {
    return invalidateForTopFrameNavigationOp(this.state, tabId, reason);
  }

  public invalidateForDetach(tabId: number, reason = "debugger_detached"): Promise<number> {
    return this.invalidateForTab(tabId, undefined, reason);
  }

  public invalidateForTabClose(tabId: number, reason = "tab_closed"): Promise<number> {
    return this.invalidateForTab(tabId, undefined, reason);
  }

  public invalidateForLease(
    tabId: number,
    leaseGeneration: LeaseGeneration,
    reason = "lease_changed",
  ): Promise<number> {
    return invalidateForLeaseOp(this.state, tabId, leaseGeneration, reason);
  }

  public invalidateForPolicyRev(
    policyRev: number,
    reason = "policy_rev_changed",
  ): Promise<number> {
    return invalidateForPolicyRevOp(this.state, policyRev, reason);
  }

  public invalidateGrant(
    approvalId: ApprovalId,
    reason = "grant_invalidated",
  ): Promise<boolean> {
    return invalidateGrantOp(this.state, approvalId, reason);
  }

  public invalidateOrphanedCommandGrants(
    commandName: CommandName,
    validApprovalIds: ReadonlySet<ApprovalId>,
    reason = "orphaned_grant",
    candidateIds?: ReadonlySet<ApprovalId>,
  ): Promise<number> {
    return invalidateOrphanedCommandGrantsOp(
      this.state,
      commandName,
      validApprovalIds,
      reason,
      candidateIds,
    );
  }

  public invalidateSupersededByAuthorityEpoch(
    minAuthorityEpoch: number,
    reason = "superseded_authority_epoch",
  ): Promise<number> {
    return invalidateSupersededByAuthorityEpochOp(this.state, minAuthorityEpoch, reason);
  }

  public invalidateAll(reason = "global_invalidated"): Promise<number> {
    return invalidateAllOp(this.state, reason);
  }

  public pruneExpired(nowMs: number = this.state.now()): Promise<number> {
    return pruneExpiredOp(this.state, nowMs);
  }

  public scheduleExpiryAlarmRetry(): Promise<void> {
    return scheduleExpiryAlarmRetryOp(this.state);
  }

  public onExpiryAlarm(): Promise<void> {
    return onExpiryAlarmOp(this.state);
  }
}

export function createApprovalStore(options: ApprovalStoreOptions = {}): ApprovalStore {
  return new ApprovalStore(options);
}
