import type { ApprovalId, CommandName, LeaseGeneration } from "../shared/generated/protocol.js";
import { APPROVAL_EXPIRY_ALARM_NAME } from "./m4-constants.js";
import { isActiveStatus } from "./approval-store-records.js";
import {
  cloneGrantsMap,
  commitGrantsMap,
  ensureStoreInit,
  notifyObservers,
  persistSnapshot,
  rescheduleAlarm,
  runInTx,
  trimTerminalGrants,
} from "./approval-store-storage.js";
import type { ApprovalStoreState, StoredApprovalRecord } from "./approval-store-types.js";

export async function invalidateMatching(
  state: ApprovalStoreState,
  predicate: (rec: StoredApprovalRecord) => boolean,
  nextStatus: "invalidated" | "expired",
  reason: string,
  nowMs: number = state.now(),
): Promise<number> {
  const result = await invalidateMatchingDetailed(
    state,
    predicate,
    nextStatus,
    reason,
    nowMs,
  );
  return result.count;
}

export async function invalidateMatchingDetailed(
  state: ApprovalStoreState,
  predicate: (rec: StoredApprovalRecord) => boolean,
  nextStatus: "invalidated" | "expired",
  reason: string,
  nowMs: number = state.now(),
  checkUnpersistedId?: ApprovalId,
): Promise<{ readonly count: number; readonly flushedCheckedId: boolean }> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const hadUnpersisted =
      checkUnpersistedId !== undefined &&
      (state.unpersistedInvalidationIds.has(checkUnpersistedId) ||
        state.unpersistedExpiryIds.has(checkUnpersistedId));
    const changed: StoredApprovalRecord[] = [];
    const next = cloneGrantsMap(state);

    for (const rec of next.values()) {
      if (!isActiveStatus(rec.status)) continue;
      if (!predicate(rec)) continue;
      rec.status = nextStatus;
      rec.summary.status = nextStatus;
      rec.updatedAtMs = nowMs;
      rec.statusReason = reason;
      changed.push(rec);
    }

    if (changed.length === 0) {
      if (
        nextStatus === "invalidated" &&
        (state.unpersistedInvalidationIds.size > 0 ||
          (checkUnpersistedId !== undefined &&
            state.unpersistedExpiryIds.has(checkUnpersistedId)))
      ) {
        trimTerminalGrants(state, next, nowMs);
        await persistSnapshot(state, next);
        commitGrantsMap(state, next, true);
        return { count: 0, flushedCheckedId: hadUnpersisted };
      }
      return { count: 0, flushedCheckedId: false };
    }

    trimTerminalGrants(state, next, nowMs);
    try {
      await persistSnapshot(state, next);
    } catch (err) {
      if (nextStatus === "invalidated") {
        for (const rec of changed) {
          state.unpersistedInvalidationIds.add(rec.approvalId);
        }
        commitGrantsMap(state, next, false);
        for (const rec of changed) {
          notifyObservers(state, rec);
        }
        void rescheduleAlarm(state).catch(() => undefined);
        console.warn(
          "[agy-approval] failed to persist grant invalidation; committing invalidated in memory",
        );
      }
      throw err;
    }

    commitGrantsMap(state, next, true);
    for (const rec of changed) {
      notifyObservers(state, rec);
    }
    await rescheduleAlarm(state);
    return { count: changed.length, flushedCheckedId: hadUnpersisted };
  });
}

export async function scheduleExpiryAlarmRetry(state: ApprovalStoreState): Promise<void> {
  console.warn(
    "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
  );
  if (!state.alarmsApi) return;
  try {
    await state.alarmsApi.create(APPROVAL_EXPIRY_ALARM_NAME, {
      when: state.now() + 5_000,
    });
  } catch {
    // Best-effort retry alarm scheduling.
  }
}

export async function onExpiryAlarmOp(state: ApprovalStoreState): Promise<void> {
  try {
    await ensureStoreInit(state);
  } catch {
    await scheduleExpiryAlarmRetry(state);
    return;
  }
  await runInTx(state, async () => {
    try {
      const nowMs = state.now();
      const expired: StoredApprovalRecord[] = [];
      const next = cloneGrantsMap(state);
      for (const rec of next.values()) {
        if (!isActiveStatus(rec.status)) continue;
        if (rec.expiresAtMs > nowMs) continue;
        rec.status = "expired";
        rec.summary.status = "expired";
        rec.updatedAtMs = nowMs;
        rec.statusReason = "expired";
        expired.push(rec);
      }
      if (expired.length === 0) return;

      trimTerminalGrants(state, next, nowMs);
      let persisted = false;
      try {
        await persistSnapshot(state, next);
        persisted = true;
      } catch {
        for (const rec of expired) {
          state.unpersistedExpiryIds.add(rec.approvalId);
        }
        console.warn(
          "[agy-approval] failed to persist alarm expiry; committing expired in memory",
        );
      }

      commitGrantsMap(state, next, persisted);
      for (const rec of expired) {
        notifyObservers(state, rec);
      }
    } finally {
      await rescheduleAlarm(state).catch(() => undefined);
    }
  });
}

export function invalidateForTabOp(
  state: ApprovalStoreState,
  tabId: number,
  minAuthorityRevision?: number,
  reason = "tab_invalidated",
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) =>
      rec.binding.tabId === tabId &&
      !(reason === "top_frame_navigation" && rec.exemptFromTopFrameNavigation === true) &&
      (minAuthorityRevision === undefined ||
        rec.binding.authorityRevision < minAuthorityRevision),
    "invalidated",
    reason,
  );
}

export function invalidateForTopFrameNavigationOp(
  state: ApprovalStoreState,
  tabId: number,
  reason = "top_frame_navigation",
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) =>
      rec.binding.tabId === tabId &&
      rec.exemptFromTopFrameNavigation !== true,
    "invalidated",
    reason,
  );
}

export function invalidateForLeaseOp(
  state: ApprovalStoreState,
  tabId: number,
  leaseGeneration: LeaseGeneration,
  reason = "lease_changed",
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) => rec.binding.tabId === tabId && rec.binding.leaseGeneration === leaseGeneration,
    "invalidated",
    reason,
  );
}

export function invalidateForPolicyRevOp(
  state: ApprovalStoreState,
  policyRev: number,
  reason = "policy_rev_changed",
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) => rec.binding.policyRev < policyRev,
    "invalidated",
    reason,
  );
}

export async function invalidateGrantOp(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  reason = "grant_invalidated",
): Promise<boolean> {
  const result = await invalidateMatchingDetailed(
    state,
    (rec) => rec.approvalId === approvalId,
    "invalidated",
    reason,
    state.now(),
    approvalId,
  );
  return result.count > 0 || result.flushedCheckedId;
}

export function invalidateOrphanedCommandGrantsOp(
  state: ApprovalStoreState,
  commandName: CommandName,
  validApprovalIds: ReadonlySet<ApprovalId>,
  reason = "orphaned_grant",
  candidateIds?: ReadonlySet<ApprovalId>,
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) =>
      rec.status === "pending" &&
      rec.binding.commandName === commandName &&
      (candidateIds === undefined || candidateIds.has(rec.approvalId)) &&
      !validApprovalIds.has(rec.approvalId),
    "invalidated",
    reason,
  );
}

export function invalidateSupersededByAuthorityEpochOp(
  state: ApprovalStoreState,
  minAuthorityEpoch: number,
  reason = "superseded_authority_epoch",
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) =>
      (rec.status === "pending" || rec.status === "approved") &&
      rec.createdAuthorityEpoch !== undefined &&
      rec.createdAuthorityEpoch < minAuthorityEpoch,
    "invalidated",
    reason,
  );
}

export function invalidateAllOp(
  state: ApprovalStoreState,
  reason = "global_invalidated",
): Promise<number> {
  return invalidateMatching(state, () => true, "invalidated", reason);
}

export function pruneExpiredOp(
  state: ApprovalStoreState,
  nowMs: number = state.now(),
): Promise<number> {
  return invalidateMatching(
    state,
    (rec) => rec.expiresAtMs <= nowMs,
    "expired",
    "expired",
    nowMs,
  );
}
