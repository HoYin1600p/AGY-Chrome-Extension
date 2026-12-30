import type { ApprovalId } from "../shared/generated/protocol.js";
import { cloneRecord, isActiveStatus } from "./approval-store-records.js";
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
import { expireRecordFailClosedLocked } from "./approval-store-transitions.js";
import type {
  ApprovalStoreState,
  PublishGrantOutcome,
  StoredApprovalRecord,
} from "./approval-store-types.js";

function checkShouldPublish(shouldPublish?: () => boolean): boolean {
  if (!shouldPublish) return true;
  try {
    return shouldPublish();
  } catch {
    return false;
  }
}

async function retireSupersededLocked(
  state: ApprovalStoreState,
  targetRecord: StoredApprovalRecord,
  targetMap: Map<ApprovalId, StoredApprovalRecord>,
  nowMs: number,
  onSupersessionPersistFailed?: () => void,
): Promise<PublishGrantOutcome> {
  targetRecord.status = "invalidated";
  targetRecord.summary.status = "invalidated";
  targetRecord.updatedAtMs = nowMs;
  targetRecord.statusReason = "superseded";
  targetRecord.unpublished = true;
  delete targetRecord.publishPending;
  trimTerminalGrants(state, targetMap, nowMs);
  let persisted = false;
  try {
    await persistSnapshot(state, targetMap);
    persisted = true;
  } catch {
    console.warn(
      "[agy-approval] failed to persist superseded grant invalidation; committing invalidated in memory",
    );
    state.unpersistedInvalidationIds.add(targetRecord.approvalId);
    try {
      onSupersessionPersistFailed?.();
    } catch {
      // Isolate callback errors.
    }
  }
  commitGrantsMap(state, targetMap, persisted);
  notifyObservers(state, targetRecord);
  await rescheduleAlarm(state);
  return "unavailable";
}

async function expirePublishLocked(
  state: ApprovalStoreState,
  targetRecord: StoredApprovalRecord,
  targetMap: Map<ApprovalId, StoredApprovalRecord>,
  nowMs: number,
): Promise<PublishGrantOutcome> {
  targetRecord.status = "expired";
  targetRecord.summary.status = "expired";
  targetRecord.updatedAtMs = nowMs;
  targetRecord.statusReason = "expired";
  targetRecord.unpublished = true;
  delete targetRecord.publishPending;
  trimTerminalGrants(state, targetMap, nowMs);
  let persisted = false;
  try {
    await persistSnapshot(state, targetMap);
    persisted = true;
  } catch {
    state.unpersistedExpiryIds.add(targetRecord.approvalId);
    console.warn(
      "[agy-approval] failed to persist post-publish expiry; committing expired in memory",
    );
  }
  commitGrantsMap(state, targetMap, persisted);
  notifyObservers(state, targetRecord);
  await rescheduleAlarm(state);
  return "expired";
}

export async function publishGrantOp(
  state: ApprovalStoreState,
  approvalId: ApprovalId,
  shouldPublish?: () => boolean,
  onSupersessionPersistFailed?: () => void,
): Promise<PublishGrantOutcome> {
  await ensureStoreInit(state);
  return runInTx(state, async () => {
    const current = state.grants.get(approvalId);
    if (!current) return "unavailable";
    if (current.status === "expired") return "expired";
    const nowBefore = state.now();
    if (isActiveStatus(current.status) && current.expiresAtMs <= nowBefore) {
      await expireRecordFailClosedLocked(state, approvalId, nowBefore);
      return "expired";
    }
    if (current.status !== "pending") return "unavailable";

    if (!checkShouldPublish(shouldPublish)) {
      const supersededRecord = cloneRecord(current);
      const supersededMap = cloneGrantsMap(state);
      supersededMap.set(approvalId, supersededRecord);
      return await retireSupersededLocked(
        state,
        supersededRecord,
        supersededMap,
        nowBefore,
        onSupersessionPersistFailed,
      );
    }

    if (!current.unpublished && !current.publishPending) return "published";

    // Phase 1 (Write #1): persist publishPending while keeping the grant hidden on disk.
    const updated = cloneRecord(current);
    updated.unpublished = true;
    updated.publishPending = true;
    updated.updatedAtMs = nowBefore;

    const next = cloneGrantsMap(state);
    next.set(approvalId, updated);
    await persistSnapshot(state, next);
    state.unpersistedInvalidationIds.clear();
    state.unpersistedExpiryIds.clear();

    const nowMid = state.now();
    if (updated.expiresAtMs <= nowMid) {
      return await expirePublishLocked(state, updated, next, nowMid);
    }
    if (!checkShouldPublish(shouldPublish)) {
      return await retireSupersededLocked(
        state,
        updated,
        next,
        nowMid,
        onSupersessionPersistFailed,
      );
    }

    // Phase 2 (Write #2): clear hidden flags durably before committing to memory or observers.
    delete updated.unpublished;
    delete updated.publishPending;
    updated.updatedAtMs = nowMid;
    await persistSnapshot(state, next);
    state.unpersistedInvalidationIds.clear();
    state.unpersistedExpiryIds.clear();

    const nowAfter = state.now();
    if (updated.expiresAtMs <= nowAfter) {
      return await expirePublishLocked(state, updated, next, nowAfter);
    }
    if (!checkShouldPublish(shouldPublish)) {
      return await retireSupersededLocked(
        state,
        updated,
        next,
        nowAfter,
        onSupersessionPersistFailed,
      );
    }

    commitGrantsMap(state, next, true);
    notifyObservers(state, updated);
    return "published";
  });
}
