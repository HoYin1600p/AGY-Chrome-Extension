import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
} from "../shared/generated/protocol.js";
import {
  cloneRecord,
  cloneSummary,
  isActiveStatus,
  isHiddenRecord,
  isSupersededByLiveAuthorityEpoch,
} from "./approval-store-records.js";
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
import type {
  ApprovalStoreState,
  StoredApprovalRecord,
} from "./approval-store-types.js";

export async function transitionLocked(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  nextStatus: ApprovalStatus,
  nowMs: number,
  reason?: string,
): Promise<StoredApprovalRecord | null> {
  const current = state.grants.get(approvalId);
  if (!current) return null;

  const updated = cloneRecord(current);
  updated.status = nextStatus;
  updated.summary.status = nextStatus;
  updated.updatedAtMs = nowMs;
  if (reason !== undefined) {
    updated.statusReason = reason;
  }

  const next = cloneGrantsMap(state);
  next.set(approvalId, updated);
  trimTerminalGrants(state, next, nowMs);

  // CRITICAL: persist BEFORE committing in-memory transition.
  // If `storage.set` throws, `state.grants` stays untouched (not consumed).
  await persistSnapshot(state, next);

  commitGrantsMap(state, next, true);
  notifyObservers(state, updated);
  return updated;
}

export async function invalidateRecordFailClosedLocked(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  nowMs: number,
  reason: string,
): Promise<StoredApprovalRecord | null> {
  const current = state.grants.get(approvalId);
  if (!current) return null;

  const updated = cloneRecord(current);
  updated.status = "invalidated";
  updated.summary.status = "invalidated";
  updated.updatedAtMs = nowMs;
  updated.statusReason = reason;

  const next = cloneGrantsMap(state);
  next.set(approvalId, updated);
  trimTerminalGrants(state, next, nowMs);

  let persisted = false;
  try {
    await persistSnapshot(state, next);
    persisted = true;
  } catch {
    state.unpersistedInvalidationIds.add(approvalId);
    console.warn(
      "[agy-approval] failed to persist grant invalidation; committing invalidated in memory",
    );
  }

  commitGrantsMap(state, next, persisted);
  notifyObservers(state, updated);
  if (persisted) {
    await rescheduleAlarm(state);
  } else {
    void rescheduleAlarm(state).catch(() => undefined);
  }
  return updated;
}

export async function expireRecordFailClosedLocked(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  nowMs: number,
): Promise<StoredApprovalRecord | null> {
  const current = state.grants.get(approvalId);
  if (!current) return null;

  const expiredRecord = cloneRecord(current);
  expiredRecord.status = "expired";
  expiredRecord.summary.status = "expired";
  expiredRecord.updatedAtMs = nowMs;
  expiredRecord.statusReason = "expired";

  const next = cloneGrantsMap(state);
  next.set(approvalId, expiredRecord);
  trimTerminalGrants(state, next, nowMs);

  let persisted = false;
  try {
    await persistSnapshot(state, next);
    persisted = true;
  } catch {
    state.unpersistedExpiryIds.add(approvalId);
    console.warn(
      "[agy-approval] failed to persist expiry transition; committing expired in memory",
    );
  }

  commitGrantsMap(state, next, persisted);
  notifyObservers(state, expiredRecord);
  if (persisted) {
    await rescheduleAlarm(state);
  } else {
    void rescheduleAlarm(state).catch(() => undefined);
  }
  return expiredRecord;
}

export async function reconcileIfExpiredOp(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
): Promise<ApprovalStatus | null> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const current = state.grants.get(approvalId);
    if (!current) return null;
    const nowMs = state.now();
    if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
      await expireRecordFailClosedLocked(state, approvalId, nowMs);
      return "expired";
    }
    return current.status;
  });
}

export async function approveGrantOp(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
): Promise<ApprovalSummary | null> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const current = state.grants.get(approvalId);
    if (!current || isHiddenRecord(current)) return null;

    const nowMs = state.now();
    if (current.status === "pending" && current.expiresAtMs <= nowMs) {
      await transitionLocked(state, approvalId, "expired", nowMs, "expired");
      return null;
    }
    if (current.status !== "pending") {
      return null;
    }
    if (isSupersededByLiveAuthorityEpoch(current, state.getCurrentAuthorityEpoch)) {
      await invalidateRecordFailClosedLocked(
        state,
        approvalId,
        nowMs,
        "superseded_authority_epoch",
      );
      return null;
    }

    const updated = cloneRecord(current);
    updated.status = "approved";
    updated.summary.status = "approved";
    updated.updatedAtMs = nowMs;

    const next = cloneGrantsMap(state);
    next.set(approvalId, updated);
    trimTerminalGrants(state, next, nowMs);

    // Persist BEFORE committing in-memory transition.
    await persistSnapshot(state, next);

    const postWriteNow = state.now();
    if (updated.expiresAtMs <= postWriteNow) {
      await expireRecordFailClosedLocked(state, approvalId, postWriteNow);
      return null;
    }

    if (isSupersededByLiveAuthorityEpoch(updated, state.getCurrentAuthorityEpoch)) {
      await invalidateRecordFailClosedLocked(
        state,
        approvalId,
        postWriteNow,
        "superseded_authority_epoch",
      );
      return null;
    }

    commitGrantsMap(state, next, true);
    notifyObservers(state, updated);
    return cloneSummary(updated.summary);
  });
}

export async function rejectGrantOp(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  reason?: string,
): Promise<ApprovalSummary | null> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const current = state.grants.get(approvalId);
    if (!current || isHiddenRecord(current)) return null;
    if (current.status !== "pending") {
      return null;
    }

    const updated = await transitionLocked(
      state,
      approvalId,
      "rejected",
      state.now(),
      reason ?? "rejected_by_user",
    );
    await rescheduleAlarm(state);
    return updated ? cloneSummary(updated.summary) : null;
  });
}
