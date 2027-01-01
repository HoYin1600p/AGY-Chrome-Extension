import type { ConnectionId, SessionHandle } from "../shared/generated/protocol.js";
import {
  type LeaseStoreState,
  flushClampedRollback,
  persistLeases,
  persistMutationOrMarkDirty,
  withLeaseTx,
} from "./min-policy-storage.js";
import {
  type CreateLeaseInput,
  type LeaseRecord,
  type LeaseVerifyResult,
  type OwnershipToken,
  PolicyError,
  type SwapLeaseForTakeoverInput,
  type SwapLeaseForTakeoverResult,
  makeProtocolError,
} from "./min-policy-types.js";
import {
  clampRecordDocGen,
  cloneClampedLease,
  cloneLease,
  effectiveDocGen,
  isConnectionRetiredInState,
  seedMinDocGen,
} from "./min-policy-validation.js";

function assertConnectionNotRetired(
  state: LeaseStoreState,
  clientSessionId: string,
  connectionId: ConnectionId,
): void {
  if (isConnectionRetiredInState(state, clientSessionId, connectionId)) {
    throw new PolicyError(
      makeProtocolError(
        "IPC_DISCONNECTED",
        `Cannot create lease for retired connection "${connectionId}".`,
        "not_started",
        false,
      ),
    );
  }
}

function isLeaseExpiredAt(record: LeaseRecord, nowMs: number): boolean {
  return record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs;
}

async function allocateAndPersistLease(
  state: LeaseStoreState,
  input: CreateLeaseInput,
  existing: LeaseRecord | undefined,
): Promise<{ record: LeaseRecord; prevRecord: LeaseRecord | undefined }> {
  const prevRecord = existing ? cloneLease(existing) : undefined;
  if (prevRecord) {
    seedMinDocGen(state, input.tabId, prevRecord.documentGeneration);
  }
  const prevNextGen = state.nextLeaseGeneration;
  const leaseGeneration = state.nextLeaseGeneration.toString(10);
  state.nextLeaseGeneration += 1n;

  const record: LeaseRecord = {
    session: input.session,
    ownerConnectionId: input.ownerConnectionId,
    clientSessionId: input.clientSessionId,
    tabId: input.tabId,
    leaseGeneration,
    documentGeneration: effectiveDocGen(state, input.tabId, input.documentGeneration),
    resumeCredential: state.randomHex(32),
  };
  seedMinDocGen(state, input.tabId, record.documentGeneration);
  if (input.attachmentGeneration !== undefined) {
    record.attachmentGeneration = input.attachmentGeneration;
  }

  state.leasesByTab.set(input.tabId, record);
  try {
    await persistLeases(state);
    state.leasesDirty = false;
  } catch (err) {
    let clamped = false;
    if (state.leasesByTab.get(input.tabId) === record) {
      if (prevRecord) {
        clamped = clampRecordDocGen(state, prevRecord);
        state.leasesByTab.set(input.tabId, prevRecord);
      } else {
        state.leasesByTab.delete(input.tabId);
      }
    }
    if (state.nextLeaseGeneration === prevNextGen + 1n) {
      state.nextLeaseGeneration = prevNextGen;
    }
    if (clamped) {
      await flushClampedRollback(state);
    }
    throw err;
  }
  return { record, prevRecord };
}

export async function createLeaseRecord(
  state: LeaseStoreState,
  input: CreateLeaseInput,
): Promise<LeaseRecord> {
  return withLeaseTx(state, async () => {
    assertConnectionNotRetired(state, input.clientSessionId, input.ownerConnectionId);
    const nowMs = state.now();
    const existing = state.leasesByTab.get(input.tabId);
    if (existing) {
      const expired = isLeaseExpiredAt(existing, nowMs);
      const sameOwner =
        existing.session === input.session &&
        existing.clientSessionId === input.clientSessionId &&
        existing.ownerConnectionId === input.ownerConnectionId;
      if (!expired && !sameOwner) {
        throw new PolicyError(
          makeProtocolError(
            "TAB_LEASE_CONFLICT",
            `Tab ${input.tabId} is already leased by another active session.`,
            "not_started",
            false,
          ),
        );
      }
    }
    const { record } = await allocateAndPersistLease(state, input, existing);
    return cloneClampedLease(state, record);
  });
}

export async function swapLeaseForTakeoverRecord(
  state: LeaseStoreState,
  input: SwapLeaseForTakeoverInput,
): Promise<SwapLeaseForTakeoverResult> {
  return withLeaseTx(state, async () => {
    assertConnectionNotRetired(state, input.clientSessionId, input.ownerConnectionId);
    const nowMs = state.now();
    const existing = state.leasesByTab.get(input.tabId);
    if (
      input.expectedLeaseGeneration !== undefined &&
      existing?.leaseGeneration !== input.expectedLeaseGeneration
    ) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Tab ${input.tabId} lease changed during takeover.`,
          "not_started",
          false,
        ),
      );
    }
    const displacedExpired = existing !== undefined && isLeaseExpiredAt(existing, nowMs);
    const { record, prevRecord } = await allocateAndPersistLease(state, input, existing);
    return {
      lease: cloneClampedLease(state, record),
      displaced: prevRecord ? cloneClampedLease(state, prevRecord) : undefined,
      displacedExpired,
    };
  });
}

export function makeOwnershipTokenFromLease(lease: LeaseRecord): OwnershipToken {
  return {
    tabId: lease.tabId,
    session: lease.session,
    connectionId: lease.ownerConnectionId,
    leaseGeneration: lease.leaseGeneration,
  };
}

export function isLeaseCurrentRecord(state: LeaseStoreState, token: OwnershipToken): boolean {
  const record = state.leasesByTab.get(token.tabId);
  if (!record) return false;
  if (isLeaseExpiredAt(record, state.now())) return false;
  if (record.frozenAtMs !== undefined) return false;
  return (
    record.session === token.session &&
    record.ownerConnectionId === token.connectionId &&
    record.leaseGeneration === token.leaseGeneration
  );
}

export function getLeaseForTabRecord(
  state: LeaseStoreState,
  tabId: number,
): LeaseRecord | undefined {
  const record = state.leasesByTab.get(tabId);
  return record ? cloneClampedLease(state, record) : undefined;
}

export function getLeaseBySessionRecord(
  state: LeaseStoreState,
  session: SessionHandle,
): LeaseRecord | undefined {
  for (const record of state.leasesByTab.values()) {
    if (record.session === session) {
      return cloneClampedLease(state, record);
    }
  }
  return undefined;
}

export function listActiveLeases(state: LeaseStoreState): LeaseRecord[] {
  const nowMs = state.now();
  const out: LeaseRecord[] = [];
  for (const record of state.leasesByTab.values()) {
    if (isLeaseExpiredAt(record, nowMs)) continue;
    out.push(cloneClampedLease(state, record));
  }
  return out;
}

export function listAllLeases(state: LeaseStoreState): LeaseRecord[] {
  return Array.from(state.leasesByTab.values(), (record) => cloneClampedLease(state, record));
}

function leaseConflictResult(
  message: string,
  retryable: boolean,
  leaseGeneration: string,
  reason: string,
): LeaseVerifyResult {
  return {
    ok: false,
    error: makeProtocolError("TAB_LEASE_CONFLICT", message, "not_started", retryable, {
      leaseGeneration,
      reason,
    }),
  };
}

function classifyFrozenLeaseConflict(
  tabId: number,
  record: LeaseRecord,
  session: SessionHandle,
  connectionId: ConnectionId,
): LeaseVerifyResult {
  if (record.session !== session) {
    return leaseConflictResult(
      `Tab ${tabId} lease (generation ${record.leaseGeneration}) is frozen for a different session.`,
      false,
      record.leaseGeneration,
      "session_mismatch",
    );
  }
  if (record.ownerConnectionId !== connectionId) {
    return leaseConflictResult(
      `Control lease (generation ${record.leaseGeneration}) for tab ${tabId} is frozen for a different connection; resume the session or call browser_tab_claim with takeover: true to reclaim it if authorized.`,
      false,
      record.leaseGeneration,
      "lease_frozen_different_connection",
    );
  }
  return leaseConflictResult(
    `Control lease (generation ${record.leaseGeneration}) for tab ${tabId} is frozen awaiting client resume.`,
    true,
    record.leaseGeneration,
    "lease_frozen_awaiting_resume",
  );
}

function classifyLeaseConflict(
  tabId: number,
  record: LeaseRecord,
  session: SessionHandle,
  connectionId: ConnectionId,
): LeaseVerifyResult | null {
  if (record.frozenAtMs !== undefined) {
    return classifyFrozenLeaseConflict(tabId, record, session, connectionId);
  }
  if (record.session !== session) {
    return leaseConflictResult(
      `Session "${session}" does not own the active lease (generation ${record.leaseGeneration}) for tab ${tabId}.`,
      false,
      record.leaseGeneration,
      "session_mismatch",
    );
  }
  if (record.ownerConnectionId !== connectionId) {
    return leaseConflictResult(
      `Connection "${connectionId}" does not own the active lease (generation ${record.leaseGeneration}) for tab ${tabId}; resume the session or claim with takeover: true to replace it.`,
      false,
      record.leaseGeneration,
      "connection_mismatch",
    );
  }
  return null;
}

function needsPreviousCredentialPurge(
  record: LeaseRecord | undefined,
  session: SessionHandle,
  connectionId: ConnectionId,
): record is LeaseRecord {
  return (
    record !== undefined &&
    record.frozenAtMs === undefined &&
    record.session === session &&
    record.ownerConnectionId === connectionId &&
    record.previousResumeCredential !== undefined
  );
}

export async function ensurePreviousCredentialPurgedRecord(
  state: LeaseStoreState,
  tabId: number,
  session: SessionHandle,
  connectionId: ConnectionId,
): Promise<void> {
  if (!needsPreviousCredentialPurge(state.leasesByTab.get(tabId), session, connectionId)) {
    return;
  }
  await withLeaseTx(state, async () => {
    const record = state.leasesByTab.get(tabId);
    if (!needsPreviousCredentialPurge(record, session, connectionId)) {
      return;
    }
    const prev = record.previousResumeCredential;
    delete record.previousResumeCredential;
    try {
      await persistLeases(state);
      state.leasesDirty = false;
    } catch (err) {
      if (
        state.leasesByTab.get(tabId) === record &&
        record.previousResumeCredential === undefined
      ) {
        record.previousResumeCredential = prev;
      }
      state.leasesDirty = true;
      throw err;
    }
  });
}

export function verifyLeaseOwnerRecord(
  state: LeaseStoreState,
  tabId: number,
  session: SessionHandle,
  connectionId: ConnectionId,
): LeaseVerifyResult {
  const record = state.leasesByTab.get(tabId);
  if (!record) {
    return {
      ok: false,
      error: makeProtocolError(
        "TAB_NOT_CONTROLLED",
        `Tab ${tabId} has no active control lease.`,
        "not_started",
        false,
      ),
    };
  }
  if (isLeaseExpiredAt(record, state.now())) {
    return {
      ok: false,
      error: makeProtocolError(
        "TAB_NOT_CONTROLLED",
        `Control lease for tab ${tabId} has expired.`,
        "not_started",
        false,
      ),
    };
  }
  const conflict = classifyLeaseConflict(tabId, record, session, connectionId);
  if (conflict) {
    return conflict;
  }
  if (record.previousResumeCredential !== undefined) {
    delete record.previousResumeCredential;
    state.leasesDirty = true;
    if (state.storage) {
      void withLeaseTx(state, () => persistMutationOrMarkDirty(state), true, false).catch(
        () => undefined,
      );
    }
  }
  return { ok: true, lease: cloneLease(record) };
}
