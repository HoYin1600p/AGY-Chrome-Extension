import type { ApprovalId } from "../shared/generated/protocol.js";
import { APPROVAL_EXPIRY_ALARM_NAME } from "./m4-constants.js";
import {
  cloneRecord,
  isActiveStatus,
  isHiddenRecord,
  isTerminalStatus,
  isValidAuthorityEpoch,
  isValidStoredRecord,
} from "./approval-store-records.js";
import {
  type ApprovalStoreState,
  MAX_STORED_GRANTS,
  type PersistedApprovalsState,
  type StoredApprovalRecord,
} from "./approval-store-types.js";

export async function runInTx<T>(
  state: ApprovalStoreState,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = state.txChain;
  let release!: () => void;
  state.txChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

export async function persistSnapshot(
  state: ApprovalStoreState,
  snapshot: Map<ApprovalId, StoredApprovalRecord>,
): Promise<void> {
  if (!state.storage) return;
  const payload: PersistedApprovalsState = {
    grants: Array.from(snapshot.values(), cloneRecord),
  };
  await state.storage.set({ [state.storageKey]: payload });
}

export function cloneGrantsMap(
  state: ApprovalStoreState,
): Map<ApprovalId, StoredApprovalRecord> {
  const next = new Map<ApprovalId, StoredApprovalRecord>();
  for (const [id, rec] of state.grants.entries()) {
    next.set(id, cloneRecord(rec));
  }
  return next;
}

export function commitGrantsMap(
  state: ApprovalStoreState,
  next: Map<ApprovalId, StoredApprovalRecord>,
  clearUnpersisted: boolean,
): void {
  state.grants.clear();
  for (const [id, rec] of next.entries()) {
    state.grants.set(id, rec);
  }
  if (clearUnpersisted) {
    state.unpersistedInvalidationIds.clear();
    state.unpersistedExpiryIds.clear();
  }
}

export function trimTerminalGrants(
  state: ApprovalStoreState,
  snapshot: Map<ApprovalId, StoredApprovalRecord>,
  nowMs: number,
): void {
  for (const [id, rec] of snapshot.entries()) {
    if (isTerminalStatus(rec.status) && nowMs - rec.updatedAtMs > state.terminalRetentionMs) {
      snapshot.delete(id);
    }
  }
  if (snapshot.size <= MAX_STORED_GRANTS) return;
  const terminals = Array.from(snapshot.values())
    .filter((r) => isTerminalStatus(r.status))
    .sort((a, b) => a.updatedAtMs - b.updatedAtMs);
  for (const rec of terminals) {
    if (snapshot.size <= MAX_STORED_GRANTS) break;
    snapshot.delete(rec.approvalId);
  }
}

export function notifyObservers(
  state: ApprovalStoreState,
  record: StoredApprovalRecord,
): void {
  const copy = cloneRecord(record);
  for (const waiter of state.internalWaiters) {
    try {
      waiter(copy);
    } catch {
      // Isolate observer errors.
    }
  }
  if (isHiddenRecord(record)) return;
  for (const obs of state.publicObservers) {
    try {
      obs(copy);
    } catch {
      // Isolate observer errors.
    }
  }
}

export async function rescheduleAlarm(state: ApprovalStoreState): Promise<void> {
  if (!state.alarmsApi) return;
  let earliest: number | null = null;
  for (const rec of state.grants.values()) {
    if (!isActiveStatus(rec.status)) continue;
    if (earliest === null || rec.expiresAtMs < earliest) {
      earliest = rec.expiresAtMs;
    }
  }
  try {
    if (earliest === null) {
      await state.alarmsApi.clear(APPROVAL_EXPIRY_ALARM_NAME);
    } else {
      await state.alarmsApi.create(APPROVAL_EXPIRY_ALARM_NAME, { when: earliest });
    }
  } catch {
    // Alarm scheduling failures must not corrupt approval state.
  }
}

export async function loadFromStorage(state: ApprovalStoreState): Promise<void> {
  if (!state.storage) {
    state.initialized = true;
    return;
  }
  const raw = await state.storage.get(state.storageKey);
  const data = raw[state.storageKey];
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    state.initialized = true;
    return;
  }
  const persisted = data as Partial<PersistedApprovalsState>;
  if (!Array.isArray(persisted.grants)) {
    state.initialized = true;
    return;
  }

  const nowMs = state.now();
  const expiredRecords: StoredApprovalRecord[] = [];
  state.grants.clear();
  for (const entry of persisted.grants) {
    if (!isValidStoredRecord(entry)) continue;
    const normalized = cloneRecord(entry);
    if (normalized.publishPending === true) {
      normalized.publishPending = true;
    } else if (normalized.publishPending !== undefined) {
      delete normalized.publishPending;
    }
    if (
      normalized.createdAuthorityEpoch !== undefined &&
      !isValidAuthorityEpoch(normalized.createdAuthorityEpoch)
    ) {
      delete normalized.createdAuthorityEpoch;
    }
    if (isActiveStatus(normalized.status) && normalized.expiresAtMs <= nowMs) {
      normalized.status = "expired";
      normalized.summary.status = "expired";
      normalized.updatedAtMs = nowMs;
      normalized.statusReason = "expired";
      expiredRecords.push(normalized);
    }
    state.grants.set(normalized.approvalId, normalized);
  }

  if (expiredRecords.length > 0) {
    trimTerminalGrants(state, state.grants, nowMs);
    try {
      await persistSnapshot(state, state.grants);
      state.unpersistedInvalidationIds.clear();
      state.unpersistedExpiryIds.clear();
    } catch {
      for (const rec of expiredRecords) {
        state.unpersistedExpiryIds.add(rec.approvalId);
      }
      console.warn(
        "[agy-approval] failed to persist expiry transition; committing expired in memory",
      );
    }
    for (const rec of expiredRecords) {
      notifyObservers(state, rec);
    }
  }
  const hasActive = Array.from(state.grants.values()).some((rec) =>
    isActiveStatus(rec.status),
  );
  if (hasActive || expiredRecords.length > 0) {
    await rescheduleAlarm(state);
  }
  state.initialized = true;
}

export async function ensureStoreInit(state: ApprovalStoreState): Promise<void> {
  if (!state.initPromise) {
    const attempt = loadFromStorage(state).catch((err: unknown) => {
      if (state.initPromise === attempt) {
        state.initPromise = null;
      }
      throw err;
    });
    state.initPromise = attempt;
  }
  await state.initPromise;
}

export async function waitForStoreInFlightInit(state: ApprovalStoreState): Promise<boolean> {
  if (state.initialized) return true;
  if (!state.initPromise) return false;
  try {
    await state.initPromise;
    return state.initialized;
  } catch {
    return false;
  }
}
