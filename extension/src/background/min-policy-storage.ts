import {
  type LeaseRecord,
  PAUSE_STORAGE_KEY,
  type PersistedLeaseState,
  type SessionStorageLike,
  U64_DECIMAL_PATTERN,
} from "./min-policy-types.js";
import {
  type LeaseFloorState,
  type RetiredConnectionState,
  cloneLease,
  isNonNegativeInteger,
  isPlainObject,
  isValidStoredLease,
  seedMinDocGen,
} from "./min-policy-validation.js";

export interface LeaseStoreState extends LeaseFloorState, RetiredConnectionState {
  readonly storage: SessionStorageLike | undefined;
  readonly storageKey: string;
  readonly now: () => number;
  readonly graceMs: number;
  readonly randomHex: (byteLength?: number) => string;
  readonly leasesByTab: Map<number, LeaseRecord>;
  nextLeaseGeneration: bigint;
  persistChain: Promise<void>;
  leaseTxChain: Promise<void>;
  activeLeaseTxCount: number;
  paused: boolean;
  pauseReason: string | null;
  persistedAuthorityEpoch: number;
  pauseOpSeq: number;
}

function enqueueStorageWrite(
  state: LeaseStoreState,
  items: Record<string, unknown>,
): Promise<void> {
  const write = state.persistChain.then(
    () => state.storage!.set(items),
    () => state.storage!.set(items),
  );
  state.persistChain = write.catch(() => undefined);
  return write;
}

export async function persistLeases(state: LeaseStoreState): Promise<void> {
  if (!state.storage) return;
  const payload: PersistedLeaseState = {
    nextLeaseGeneration: state.nextLeaseGeneration.toString(10),
    leases: Array.from(state.leasesByTab.values(), cloneLease),
  };
  await enqueueStorageWrite(state, { [state.storageKey]: payload });
}

export async function flushClampedRollback(state: LeaseStoreState): Promise<void> {
  try {
    await persistLeases(state);
    state.leasesDirty = false;
  } catch {
    state.leasesDirty = true;
  }
}

export async function persistMutationOrMarkDirty(state: LeaseStoreState): Promise<void> {
  try {
    await persistLeases(state);
    state.leasesDirty = false;
  } catch (err) {
    state.leasesDirty = true;
    throw err;
  }
}

function makeAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const err = new Error(
    typeof signal.reason === "string" && signal.reason.length > 0
      ? signal.reason
      : "Operation aborted.",
  );
  err.name = "AbortError";
  return err;
}

export async function waitForPendingLeaseMutationsState(
  state: LeaseStoreState,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  if (state.activeLeaseTxCount === 0) {
    return;
  }
  const snapshot = state.leaseTxChain;
  if (!signal) {
    await snapshot;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(makeAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    snapshot.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
    );
  });
}

export async function withLeaseTx<T>(
  state: LeaseStoreState,
  fn: () => Promise<T>,
  skipDirtyFlush = false,
  tracksLeaseMutation = true,
): Promise<T> {
  if (tracksLeaseMutation) {
    state.activeLeaseTxCount += 1;
  }
  const prev = state.leaseTxChain;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.leaseTxChain = current;
  try {
    await prev;
    if (!skipDirtyFlush && state.leasesDirty && state.storage) {
      try {
        await persistLeases(state);
        state.leasesDirty = false;
      } catch {
        // Remain dirty and allow the incoming transaction to proceed/retry.
      }
    }
    return await fn();
  } finally {
    if (tracksLeaseMutation) {
      state.activeLeaseTxCount -= 1;
    }
    release();
  }
}

export async function setPausedState(
  state: LeaseStoreState,
  paused: boolean,
  reason?: string | null,
  authorityEpoch?: number,
): Promise<void> {
  const opSeq = ++state.pauseOpSeq;
  const nextEpoch = isNonNegativeInteger(authorityEpoch)
    ? Math.max(state.persistedAuthorityEpoch, authorityEpoch)
    : state.persistedAuthorityEpoch;

  if (paused) {
    const nextReason = reason ?? "paused_by_user";
    // Fail-closed: latch pause synchronously BEFORE awaiting storage write.
    state.paused = true;
    state.pauseReason = nextReason;
    state.persistedAuthorityEpoch = nextEpoch;
    if (!state.storage) return;
    await enqueueStorageWrite(state, {
      [PAUSE_STORAGE_KEY]: { paused: true, reason: nextReason, authorityEpoch: nextEpoch },
    });
    return;
  }

  // Lowering restriction: persist first and only clear memory if no newer op superseded us.
  if (state.storage) {
    await enqueueStorageWrite(state, {
      [PAUSE_STORAGE_KEY]: { paused: false, reason: null, authorityEpoch: nextEpoch },
    });
  }
  state.persistedAuthorityEpoch = Math.max(state.persistedAuthorityEpoch, nextEpoch);
  if (state.pauseOpSeq === opSeq) {
    state.paused = false;
    state.pauseReason = null;
  }
}

function applyLoadedPauseState(state: LeaseStoreState, pauseData: unknown): void {
  if (!isPlainObject(pauseData)) return;
  if (typeof pauseData.paused === "boolean") {
    state.paused = pauseData.paused;
  }
  if (typeof pauseData.reason === "string" || pauseData.reason === null) {
    state.pauseReason = pauseData.reason;
  }
  if (isNonNegativeInteger(pauseData.authorityEpoch)) {
    state.persistedAuthorityEpoch = Math.max(
      state.persistedAuthorityEpoch,
      pauseData.authorityEpoch,
    );
  }
}

function applyLoadedLeaseState(state: LeaseStoreState, data: unknown): void {
  if (!isPlainObject(data)) return;
  const persisted = data as Partial<PersistedLeaseState>;
  state.leasesByTab.clear();

  let maxSeen = 0n;
  if (
    typeof persisted.nextLeaseGeneration === "string" &&
    U64_DECIMAL_PATTERN.test(persisted.nextLeaseGeneration)
  ) {
    const parsedNext = BigInt(persisted.nextLeaseGeneration);
    if (parsedNext > maxSeen) {
      maxSeen = parsedNext;
    }
  }

  if (Array.isArray(persisted.leases)) {
    for (const entry of persisted.leases) {
      if (!isValidStoredLease(entry)) continue;
      const copy = cloneLease(entry);
      seedMinDocGen(state, copy.tabId, copy.documentGeneration);
      state.leasesByTab.set(copy.tabId, copy);
      const gen = BigInt(copy.leaseGeneration);
      if (gen + 1n > maxSeen) {
        maxSeen = gen + 1n;
      }
    }
  }

  state.nextLeaseGeneration = maxSeen > 0n ? maxSeen : 1n;
}

export async function loadPolicyState(state: LeaseStoreState): Promise<void> {
  if (!state.storage) return;
  const raw = await state.storage.get([state.storageKey, PAUSE_STORAGE_KEY]);
  applyLoadedPauseState(state, Object.getOwnPropertyDescriptor(raw, PAUSE_STORAGE_KEY)?.value);
  applyLoadedLeaseState(state, Object.getOwnPropertyDescriptor(raw, state.storageKey)?.value);
}
