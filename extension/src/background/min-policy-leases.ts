import type { ConnectionId, SessionHandle } from "../shared/generated/protocol.js";
import {
  type LeaseStoreState,
  flushClampedRollback,
  persistLeases,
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
  if (record.frozenAtMs !== undefined) {
    return {
      ok: false,
      error: makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Control lease for tab ${tabId} is frozen awaiting client resume.`,
        "not_started",
        false,
      ),
    };
  }
  if (record.session !== session || record.ownerConnectionId !== connectionId) {
    return {
      ok: false,
      error: makeProtocolError(
        "TAB_LEASE_CONFLICT",
        `Caller does not own the active lease for tab ${tabId}.`,
        "not_started",
        false,
      ),
    };
  }
  return { ok: true, lease: cloneLease(record) };
}
