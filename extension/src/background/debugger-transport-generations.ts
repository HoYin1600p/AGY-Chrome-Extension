import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import {
  allocateNextGeneration,
  bumpDetachEpoch,
  getDetachEpochState,
  isDetachBlockingState,
  persistCounter,
  persistUserDetached,
} from "./debugger-transport-storage.js";
import {
  type ReservedRestoredAttachmentGeneration,
  type TransportState,
  U64_DECIMAL_PATTERN,
} from "./debugger-transport-types.js";
import type { PhysicalAttachmentId, ReservedLogicalGeneration } from "./m3-ports.js";

export async function reserveLogicalGenerationState(
  state: TransportState,
  tabId: number,
): Promise<ReservedLogicalGeneration | undefined> {
  if (state.userDetachedTabs.has(tabId)) return undefined;
  if (state.detachStateByTab.has(tabId)) return undefined;
  const physicalAttachId = state.physicalAttachIdByTab.get(tabId);
  const previousGeneration = state.attachedByTab.get(tabId);
  if (!physicalAttachId || previousGeneration === undefined) {
    return undefined;
  }

  const startEpoch = getDetachEpochState(state, tabId);
  const nextGeneration = allocateNextGeneration(state);
  await persistCounter(state);

  if (
    getDetachEpochState(state, tabId) !== startEpoch ||
    state.userDetachedTabs.has(tabId) ||
    state.detachStateByTab.has(tabId) ||
    state.physicalAttachIdByTab.get(tabId) !== physicalAttachId ||
    state.attachedByTab.get(tabId) !== previousGeneration
  ) {
    return undefined;
  }

  const reservation: ReservedLogicalGeneration = {
    tabId,
    physicalAttachId,
    previousGeneration,
    nextGeneration,
  };
  state.reservedGenerationByTab.set(tabId, reservation);
  return reservation;
}

export function commitLogicalGenerationState(
  state: TransportState,
  reservation: ReservedLogicalGeneration,
): boolean {
  const current = state.reservedGenerationByTab.get(reservation.tabId);
  if (
    !current ||
    current.physicalAttachId !== reservation.physicalAttachId ||
    current.nextGeneration !== reservation.nextGeneration ||
    current.previousGeneration !== reservation.previousGeneration
  ) {
    return false;
  }
  if (
    state.detachStateByTab.has(reservation.tabId) ||
    state.physicalAttachIdByTab.get(reservation.tabId) !== reservation.physicalAttachId ||
    state.attachedByTab.get(reservation.tabId) !== reservation.previousGeneration
  ) {
    state.reservedGenerationByTab.delete(reservation.tabId);
    return false;
  }
  state.reservedGenerationByTab.delete(reservation.tabId);
  state.attachedByTab.set(reservation.tabId, reservation.nextGeneration);
  return true;
}

export function abortReservedGenerationState(
  state: TransportState,
  reservation: ReservedLogicalGeneration,
): void {
  const current = state.reservedGenerationByTab.get(reservation.tabId);
  if (
    current &&
    current.physicalAttachId === reservation.physicalAttachId &&
    current.nextGeneration === reservation.nextGeneration
  ) {
    state.reservedGenerationByTab.delete(reservation.tabId);
  }
}

export function restoreAttachmentState(
  state: TransportState,
  tabId: number,
  generation: AttachmentGeneration,
  physicalAttachId?: PhysicalAttachmentId,
): void {
  if (!U64_DECIMAL_PATTERN.test(generation)) return;
  state.attachedByTab.set(tabId, generation);
  state.detachStateByTab.delete(tabId);
  state.reservedGenerationByTab.delete(tabId);
  state.physicalAttachIdByTab.set(
    tabId,
    physicalAttachId ?? state.physicalAttachIdByTab.get(tabId) ?? state.generatePhysicalAttachIdFn(),
  );
  if (state.userDetachedTabs.delete(tabId)) {
    void persistUserDetached(state).catch(() => undefined);
  }
  const parsed = BigInt(generation);
  if (parsed >= state.nextAttachmentGeneration) {
    state.nextAttachmentGeneration = parsed + 1n;
  }
}

function canCommitRestored(
  state: TransportState,
  tabId: number,
  startEpoch: number,
): boolean {
  return (
    !state.userDetachedTabs.has(tabId) &&
    getDetachEpochState(state, tabId) === startEpoch &&
    !isDetachBlockingState(state, tabId)
  );
}

export async function reserveRestoredAttachmentGenerationState(
  state: TransportState,
  tabId: number,
  expectedDetachEpoch?: number,
  physicalAttachId?: PhysicalAttachmentId,
): Promise<ReservedRestoredAttachmentGeneration | undefined> {
  if (state.userDetachedTabs.has(tabId)) return undefined;
  const startEpoch = expectedDetachEpoch ?? getDetachEpochState(state, tabId);
  if (getDetachEpochState(state, tabId) !== startEpoch) return undefined;

  const generation = allocateNextGeneration(state);
  state.pendingRestorations.add(tabId);
  try {
    await persistCounter(state);
  } finally {
    state.pendingRestorations.delete(tabId);
  }

  if (!canCommitRestored(state, tabId, startEpoch)) {
    return undefined;
  }
  return {
    tabId,
    generation,
    startEpoch,
    physicalAttachId:
      physicalAttachId ??
      state.physicalAttachIdByTab.get(tabId) ??
      state.generatePhysicalAttachIdFn(),
  };
}

export function commitRestoredAttachmentGenerationState(
  state: TransportState,
  reservation: ReservedRestoredAttachmentGeneration,
): boolean {
  if (!canCommitRestored(state, reservation.tabId, reservation.startEpoch)) {
    return false;
  }
  state.attachedByTab.set(reservation.tabId, reservation.generation);
  state.detachStateByTab.delete(reservation.tabId);
  state.reservedGenerationByTab.delete(reservation.tabId);
  state.physicalAttachIdByTab.set(reservation.tabId, reservation.physicalAttachId);
  return true;
}

export async function allocateRestoredAttachmentGenerationState(
  state: TransportState,
  tabId: number,
  expectedDetachEpoch?: number,
  physicalAttachId?: PhysicalAttachmentId,
): Promise<AttachmentGeneration | undefined> {
  const reservation = await reserveRestoredAttachmentGenerationState(
    state,
    tabId,
    expectedDetachEpoch,
    physicalAttachId,
  );
  if (!reservation) return undefined;
  return commitRestoredAttachmentGenerationState(state, reservation)
    ? reservation.generation
    : undefined;
}

export function getInFlightAttachTabsState(state: TransportState): number[] {
  const ids = new Set<number>(state.inFlightAttach.keys());
  for (const id of state.pendingRestorations) {
    ids.add(id);
  }
  return Array.from(ids);
}

export function invalidatePendingAttachesState(state: TransportState): number[] {
  const tabIds = getInFlightAttachTabsState(state);
  for (const tabId of tabIds) {
    bumpDetachEpoch(state, tabId);
  }
  return tabIds;
}
