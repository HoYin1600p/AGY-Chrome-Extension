import type {
  AttachmentGeneration,
  ConnectionId,
  DocumentGeneration,
  LeaseGeneration,
  ResumeCredentialClaim,
  ResumedSessionInfo,
  SessionHandle,
} from "../shared/generated/protocol.js";
import {
  type LeaseStoreState,
  flushClampedRollback,
  persistLeases,
  persistMutationOrMarkDirty,
  withLeaseTx,
} from "./min-policy-storage.js";
import { type LeaseRecord, RESUME_CREDENTIAL_PATTERN } from "./min-policy-types.js";
import {
  clampRecordDocGen,
  cloneClampedLease,
  cloneLease,
  constantTimeHexEqual,
  effectiveDocGen,
  isConnectionRetiredInState,
  retireConnectionInState,
  seedMinDocGen,
} from "./min-policy-validation.js";

async function freezeMatchingLeases(
  state: LeaseStoreState,
  matches: (record: LeaseRecord) => boolean,
): Promise<number> {
  const nowMs = state.now();
  let frozenCount = 0;

  for (const record of state.leasesByTab.values()) {
    if (!matches(record)) continue;
    if (record.frozenAtMs === undefined) {
      record.frozenAtMs = nowMs;
      record.graceExpiresAtMs = nowMs + state.graceMs;
      frozenCount += 1;
    }
  }

  if (frozenCount > 0) {
    await persistMutationOrMarkDirty(state);
  }
  return frozenCount;
}

async function deleteMatchingLeases(
  state: LeaseStoreState,
  shouldDelete: (tabId: number, record: LeaseRecord, nowMs: number) => boolean,
): Promise<LeaseRecord[]> {
  const nowMs = state.now();
  const removed: LeaseRecord[] = [];

  for (const [tabId, record] of state.leasesByTab.entries()) {
    if (!shouldDelete(tabId, record, nowMs)) continue;
    // Seed minDocGenByTab BEFORE deleting record so an intervening nav during
    // pending persist() rollback always advances past the prior generation.
    seedMinDocGen(state, tabId, record.documentGeneration);
    state.leasesByTab.delete(tabId);
    removed.push(cloneLease(record));
  }

  if (removed.length > 0) {
    await persistMutationOrMarkDirty(state);
  }
  return removed;
}

function findLeaseBySessionRef(
  state: LeaseStoreState,
  session: SessionHandle,
): LeaseRecord | undefined {
  for (const record of state.leasesByTab.values()) {
    if (record.session === session) {
      return record;
    }
  }
  return undefined;
}

function setRecordAttachmentGen(
  record: LeaseRecord,
  value: AttachmentGeneration | undefined,
): void {
  if (value === undefined) {
    delete record.attachmentGeneration;
  } else {
    record.attachmentGeneration = value;
  }
}

export async function freezeAllForHostRestartState(state: LeaseStoreState): Promise<number> {
  return withLeaseTx(state, () => freezeMatchingLeases(state, () => true));
}

export async function freezeForDisconnectState(
  state: LeaseStoreState,
  clientSessionId: string,
  connectionId: ConnectionId,
): Promise<number> {
  return withLeaseTx(state, async () => {
    // Retire this (clientSessionId, connectionId) even if no lease exists yet so
    // an in-flight browser_tab_open cannot later create a lease for a dead client.
    retireConnectionInState(state, clientSessionId, connectionId);
    return freezeMatchingLeases(
      state,
      (record) =>
        record.clientSessionId === clientSessionId && record.ownerConnectionId === connectionId,
    );
  });
}

function findEligibleClaimTarget(
  state: LeaseStoreState,
  clientSessionId: string,
  claim: ResumeCredentialClaim,
  nowMs: number,
): LeaseRecord | undefined {
  if (!RESUME_CREDENTIAL_PATTERN.test(claim.resumeCredential)) {
    return undefined;
  }
  const target = findLeaseBySessionRef(state, claim.session);
  if (!target || target.clientSessionId !== clientSessionId) {
    return undefined;
  }
  if (target.graceExpiresAtMs !== undefined && nowMs > target.graceExpiresAtMs) {
    return undefined;
  }
  const matchesCurrent = constantTimeHexEqual(target.resumeCredential, claim.resumeCredential);
  const matchesPreviousFrozen =
    target.frozenAtMs !== undefined &&
    target.previousResumeCredential !== undefined &&
    constantTimeHexEqual(target.previousResumeCredential, claim.resumeCredential);
  if (!matchesCurrent && !matchesPreviousFrozen) {
    return undefined;
  }
  return target;
}

export async function resumeClaimsState(
  state: LeaseStoreState,
  clientSessionId: string,
  newConnectionId: ConnectionId,
  claims: ReadonlyArray<ResumeCredentialClaim>,
): Promise<ResumedSessionInfo[]> {
  return withLeaseTx(state, async () => {
    // Refuse resuming onto a connection that has already been retired/disconnected.
    if (isConnectionRetiredInState(state, clientSessionId, newConnectionId)) {
      return [];
    }

    const nowMs = state.now();
    const seenSessions = new Set<string>();
    const resumed: ResumedSessionInfo[] = [];
    const backups = new Map<number, LeaseRecord>();
    let mutated = false;

    for (const claim of claims) {
      if (seenSessions.has(claim.session)) continue;
      seenSessions.add(claim.session);

      const target = findEligibleClaimTarget(state, clientSessionId, claim, nowMs);
      if (!target) continue;

      if (!backups.has(target.tabId)) {
        seedMinDocGen(state, target.tabId, target.documentGeneration);
        backups.set(target.tabId, cloneLease(target));
      }

      const prevCredential = claim.resumeCredential;
      const rotatedCredential = state.randomHex(32);
      target.ownerConnectionId = newConnectionId;
      target.previousResumeCredential = prevCredential;
      target.resumeCredential = rotatedCredential;
      delete target.frozenAtMs;
      delete target.graceExpiresAtMs;
      mutated = true;

      resumed.push({
        session: target.session,
        leaseGeneration: target.leaseGeneration,
        resumeCredential: rotatedCredential,
      });
    }

    if (mutated) {
      try {
        await persistLeases(state);
        state.leasesDirty = false;
      } catch (err) {
        let clamped = false;
        for (const [tabId, backup] of backups.entries()) {
          if (clampRecordDocGen(state, backup)) {
            clamped = true;
          }
          state.leasesByTab.set(tabId, backup);
        }
        if (clamped) {
          await flushClampedRollback(state);
        }
        throw err;
      }
    }
    return resumed;
  });
}

export async function releaseTabLeaseState(
  state: LeaseStoreState,
  tabId: number,
  session?: SessionHandle,
  expectedLeaseGeneration?: LeaseGeneration,
): Promise<LeaseRecord | undefined> {
  return withLeaseTx(state, async () => {
    const record = state.leasesByTab.get(tabId);
    if (!record) return undefined;
    if (session !== undefined && record.session !== session) return undefined;
    if (
      expectedLeaseGeneration !== undefined &&
      record.leaseGeneration !== expectedLeaseGeneration
    ) {
      return undefined;
    }
    // Seed minDocGenByTab BEFORE deleting record so an intervening nav during
    // pending persist() rollback always advances past the prior generation.
    seedMinDocGen(state, tabId, record.documentGeneration);
    state.leasesByTab.delete(tabId);
    try {
      await persistLeases(state);
      state.leasesDirty = false;
    } catch (err) {
      let clamped = false;
      if (!state.leasesByTab.has(tabId)) {
        clamped = clampRecordDocGen(state, record);
        state.leasesByTab.set(tabId, record);
      }
      if (clamped) {
        await flushClampedRollback(state);
      }
      throw err;
    }
    return cloneClampedLease(state, record);
  });
}

export async function updateAttachmentGenerationState(
  state: LeaseStoreState,
  tabId: number,
  attachmentGeneration: AttachmentGeneration | undefined,
): Promise<void> {
  return withLeaseTx(
    state,
    async () => {
      const record = state.leasesByTab.get(tabId);
      if (!record) return;
      setRecordAttachmentGen(record, attachmentGeneration);
      await persistMutationOrMarkDirty(state);
    },
    false,
    false,
  );
}

export async function updateAttachmentGenerationIfMatchesState(
  state: LeaseStoreState,
  tabId: number,
  expectedGen: AttachmentGeneration | undefined,
  nextGen: AttachmentGeneration | undefined,
): Promise<boolean> {
  return withLeaseTx(
    state,
    async () => {
      const record = state.leasesByTab.get(tabId);
      if (!record || record.attachmentGeneration !== expectedGen) return false;
      const prevValue = record.attachmentGeneration;
      setRecordAttachmentGen(record, nextGen);
      try {
        await persistLeases(state);
        state.leasesDirty = false;
      } catch (err) {
        // Restore in-memory value so failed persistence never leaves a phantom generation.
        setRecordAttachmentGen(record, prevValue);
        state.leasesDirty = true;
        throw err;
      }
      return true;
    },
    false,
    false,
  );
}

export async function bumpDocumentGenerationState(
  state: LeaseStoreState,
  tabId: number,
  expectedLeaseGeneration?: LeaseGeneration,
): Promise<DocumentGeneration> {
  const record = state.leasesByTab.get(tabId);
  if (
    expectedLeaseGeneration !== undefined &&
    record &&
    record.leaseGeneration !== expectedLeaseGeneration
  ) {
    return effectiveDocGen(state, tabId, record.documentGeneration);
  }
  // Always advance minDocGenByTab synchronously even if the lease record is
  // temporarily absent (e.g. during a pending releaseTabLease rollback) so a
  // failed rollback or new lease can NEVER regress documentGeneration.
  const currentEffective = BigInt(effectiveDocGen(state, tabId, record?.documentGeneration));
  const nextBig = currentEffective + 1n;
  const next = nextBig.toString(10);
  state.minDocGenByTab.set(tabId, nextBig);
  if (!record) {
    return next;
  }
  record.documentGeneration = next;
  state.leasesDirty = true;

  await withLeaseTx(
    state,
    async () => {
      const liveRecord = state.leasesByTab.get(tabId);
      if (liveRecord) {
        liveRecord.documentGeneration = effectiveDocGen(
          state,
          tabId,
          liveRecord.documentGeneration,
        );
      }
      await persistMutationOrMarkDirty(state);
    },
    true,
    false,
  );
  return next;
}

export function getEarliestGraceExpiryMsState(state: LeaseStoreState): number | null {
  let earliest: number | null = null;
  for (const record of state.leasesByTab.values()) {
    if (record.graceExpiresAtMs === undefined) continue;
    if (earliest === null || record.graceExpiresAtMs < earliest) {
      earliest = record.graceExpiresAtMs;
    }
  }
  return earliest;
}

export async function expireFrozenLeasesState(state: LeaseStoreState): Promise<LeaseRecord[]> {
  return withLeaseTx(state, () =>
    deleteMatchingLeases(
      state,
      (_tabId, record, nowMs) =>
        record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs,
    ),
  );
}

export async function reconcileWithTargetsState(
  state: LeaseStoreState,
  liveTabIds: ReadonlySet<number>,
): Promise<LeaseRecord[]> {
  return withLeaseTx(state, () =>
    deleteMatchingLeases(
      state,
      (tabId, record, nowMs) =>
        !liveTabIds.has(tabId) ||
        (record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs),
    ),
  );
}
