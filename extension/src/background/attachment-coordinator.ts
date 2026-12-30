import type { AttachmentGeneration } from "../shared/generated/protocol.js";
import type { CdpPort } from "./debugger-transport.js";
import {
  isPendingPlaceholderPhysicalId,
  isPlaceholderPhysicalId,
  parsePendingPlaceholderEpoch,
} from "./dialog-coordinator.js";
import type {
  ActionTargetResolverPort,
  ActiveDialogRecord,
  AttachmentCoordinatorPort,
  AttachmentReadiness,
  AttachmentReconcileResult,
  AttachmentUserKind,
  AttachmentUserToken,
  DetachOrigin,
  DetachTabOptions,
  DialogCoordinatorPort,
  LifecycleTrackerPort,
  PhysicalAttachmentId,
  ReservedLogicalGeneration,
} from "./m3-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  PolicyError,
  makeProtocolError,
} from "./min-policy.js";

export const DEFAULT_DETACH_RETRY_BASE_MS = 1000;
export const DEFAULT_DETACH_RETRY_MAX_MS = 30_000;
export const DEFAULT_EMERGENCY_DETACH_TIMEOUT_MS = 5000;

interface ActiveUserEntry {
  readonly id: string;
  readonly tabId: number;
  readonly kind: AttachmentUserKind;
  readonly physicalAttachId: PhysicalAttachmentId;
  released: boolean;
}

const NON_RECOVERABLE_USER_KINDS = new Set<AttachmentUserKind>([
  "action",
  "drain",
  "dialog",
  "wait",
]);

/**
 * Tracks active attachment users per tab and supports multi-wedged recovery:
 * two simultaneously wedged read/screenshot probes do NOT mutually deadlock
 * `isRecoveryEligible(tabId, excludeIds)`, whereas active `action`, `drain`,
 * `dialog`, or `wait` users always block recovery.
 */
export class AttachmentLeaseTracker {
  private readonly usersByTab = new Map<number, Map<string, ActiveUserEntry>>();
  private nextTokenSeq = 1;

  public register(
    tabId: number,
    kind: AttachmentUserKind,
    physicalAttachId: PhysicalAttachmentId,
  ): AttachmentUserToken {
    const id = `att-user-${this.nextTokenSeq++}`;
    const entry: ActiveUserEntry = {
      id,
      tabId,
      kind,
      physicalAttachId,
      released: false,
    };

    let tabUsers = this.usersByTab.get(tabId);
    if (!tabUsers) {
      tabUsers = new Map();
      this.usersByTab.set(tabId, tabUsers);
    }
    tabUsers.set(id, entry);

    return {
      id,
      tabId,
      kind,
      physicalAttachId,
      release: () => {
        if (entry.released) return;
        entry.released = true;
        const current = this.usersByTab.get(tabId);
        if (!current) return;
        current.delete(id);
        if (current.size === 0) {
          this.usersByTab.delete(tabId);
        }
      },
    };
  }

  public countOtherUsers(tabId: number, excludeIds: ReadonlySet<string>): number {
    const tabUsers = this.usersByTab.get(tabId);
    if (!tabUsers) return 0;
    let count = 0;
    for (const id of tabUsers.keys()) {
      if (!excludeIds.has(id)) {
        count += 1;
      }
    }
    return count;
  }

  public isRecoveryEligible(tabId: number, excludeIds: ReadonlySet<string>): boolean {
    const tabUsers = this.usersByTab.get(tabId);
    if (!tabUsers || tabUsers.size === 0) return true;
    for (const entry of tabUsers.values()) {
      if (excludeIds.has(entry.id)) continue;
      if (NON_RECOVERABLE_USER_KINDS.has(entry.kind)) {
        return false;
      }
    }
    return true;
  }

  public clearTab(tabId: number): void {
    const tabUsers = this.usersByTab.get(tabId);
    if (!tabUsers) return;
    for (const entry of tabUsers.values()) {
      entry.released = true;
    }
    this.usersByTab.delete(tabId);
  }
}

interface DetachCompletionToken {
  completed: boolean;
  readonly startTab: TabAttachmentState | undefined;
  readonly detachedGen: AttachmentGeneration | undefined;
  readonly detachedPhysId: PhysicalAttachmentId | undefined;
  readonly ownership: DeferredDetachOwnership;
  readonly previousPersistedGen: AttachmentGeneration | undefined;
}

interface DetachSnapshot {
  readonly startTab: TabAttachmentState | undefined;
  readonly startTabGen: AttachmentGeneration | undefined;
  readonly startTabPhysId: PhysicalAttachmentId | undefined;
  readonly detachedGen: AttachmentGeneration | undefined;
  readonly detachedPhysId: PhysicalAttachmentId | undefined;
  readonly completionToken: DetachCompletionToken;
}

interface TabAttachmentState {
  readiness: "detached" | "physically_attached" | "dialog_observable" | "fully_prepared";
  physicalAttachId?: PhysicalAttachmentId;
  logicalGeneration?: AttachmentGeneration;
  dialogObservableForPhysicalAttachId?: PhysicalAttachmentId;
  preparedForPhysicalAttachId?: PhysicalAttachmentId;
  pendingDialogAdoptionPrevGen?: AttachmentGeneration;
  pendingDialogAdoptionPromise?: {
    readonly physicalAttachId: PhysicalAttachmentId;
    readonly logicalGeneration: AttachmentGeneration;
    readonly prevGen: AttachmentGeneration;
    readonly promise: Promise<ActiveDialogRecord | undefined>;
  };
}

type DeferredDetachOwnership = "published" | "unpublished" | "provisional";

interface InFlightColdAdoption {
  readonly gen: AttachmentGeneration;
  readonly physId: PhysicalAttachmentId;
  /** Cleanup lineage only; never use for dialog continuity. */
  readonly previousPersistedGen: AttachmentGeneration | undefined;
  /** Dialog-continuity lineage; undefined while restoration is discontinuous. */
  continuityPrevGen: AttachmentGeneration | undefined;
  discontinuous: boolean;
  readonly detachEpoch: number | undefined;
}

interface InFlightAttachEntry {
  promise: Promise<{
    physicalAttachId: PhysicalAttachmentId;
    attachmentGeneration: AttachmentGeneration;
  }>;
  subscribers: Set<symbol>;
  physicalAttachId?: PhysicalAttachmentId;
  logicalGeneration?: AttachmentGeneration;
}

interface DetachTabInternalOptions extends DetachTabOptions {
  readonly ownership?: DeferredDetachOwnership;
  readonly previousPersistedGeneration?: AttachmentGeneration;
  readonly skipCancelEpochBump?: boolean;
}

interface DeferredDetachEntry {
  tabId: number;
  reason: string;
  readonly ownership: DeferredDetachOwnership;
  expectedPhysicalAttachId?: PhysicalAttachmentId;
  expectedLogicalGeneration?: AttachmentGeneration;
  previousPersistedGeneration?: AttachmentGeneration;
  attempts: number;
  nextRetryAtMs: number;
}

interface DeferredGenClearEntry {
  tabId: number;
  expectedLogicalGeneration: AttachmentGeneration;
  attempts: number;
  nextRetryAtMs: number;
}

export interface AttachmentCoordinatorDeps {
  cdp: CdpPort;
  policy: Pick<MinPolicy, "updateAttachmentGenerationIfMatches"> &
    Partial<Pick<MinPolicy, "getLeaseForTab" | "isLeaseCurrent" | "makeOwnershipToken">>;
  targetResolver?: Pick<
    ActionTargetResolverPort,
    "ensureTabPrepared" | "rotateLogicalGeneration" | "markUnprepared" | "getRootFrameId"
  >;
  dialogCoordinator?: Pick<
    DialogCoordinatorPort,
    | "hasActiveDialog"
    | "onPhysicalAttach"
    | "onPhysicalDetach"
    | "onLogicalGenerationRotated"
    | "clearDialogForTab"
    | "adoptPersistedDialog"
  > &
    Partial<Pick<DialogCoordinatorPort, "subscribeDialogOpening" | "getActiveDialog">> & {
      prepareColdAdoptionTransition?(
        tabId: number,
        previousLogicalGen: AttachmentGeneration,
        nextLogicalGen: AttachmentGeneration,
      ): Promise<void>;
      prepareLogicalRotationTransition?(
        tabId: number,
        physicalAttachId: PhysicalAttachmentId,
        previousLogicalGen: AttachmentGeneration | undefined,
        nextLogicalGen: AttachmentGeneration,
        pendingAdoptionPrevGen?: AttachmentGeneration,
        options?: { displacedPhysicalOwner?: boolean },
      ): Promise<void>;
      abortLogicalRotationTransition?(
        tabId: number,
        physicalAttachId: PhysicalAttachmentId,
        nextLogicalGen: AttachmentGeneration,
      ): void;
      onColdRestorationStateChanged?(tabId: number, active: boolean): void;
      onReplacementAttachStateChanged?(tabId: number, active: boolean): void;
      registerPendingColdTransition?(
        tabId: number,
        previousLogicalGen: AttachmentGeneration,
        nextLogicalGen: AttachmentGeneration,
        physicalAttachId?: PhysicalAttachmentId,
      ): void;
      clearPendingColdTransition?(
        tabId: number,
        expectedNextGen?: AttachmentGeneration,
        expectedPhysId?: PhysicalAttachmentId,
      ): void;
      prepareReplacementDialogTransition?(
        tabId: number,
        physicalAttachId: PhysicalAttachmentId,
        candidatePrevGens: readonly AttachmentGeneration[],
        anchorLeaseGen: AttachmentGeneration | undefined,
        nextLogicalGen: AttachmentGeneration,
      ): Promise<void>;
      abortReplacementDialogTransition?(
        tabId: number,
        nextLogicalGen: AttachmentGeneration,
      ): void;
      onReplacementAttachPublished?(
        tabId: number,
        physicalAttachId: PhysicalAttachmentId,
        previousColdGen?: AttachmentGeneration,
        options?: { physicalDiscontinuity?: boolean },
      ): void;
      invalidateDiscontinuousDialog?(
        tabId: number,
        physicalAttachId: PhysicalAttachmentId,
      ): Promise<void>;
    };
  lifecycleTracker?: Pick<
    LifecycleTrackerPort,
    "onTabPrepared" | "setTopFrameId" | "onPhysicalDetach"
  >;
  leaseTracker?: AttachmentLeaseTracker;
  isPaused?: () => boolean;
  now?: () => number;
  detachRetryBaseMs?: number;
  detachRetryMaxMs?: number;
  emergencyDetachTimeoutMs?: number;
  generatePhysicalAttachId?: () => PhysicalAttachmentId;
}

export interface AttachmentCoordinator extends AttachmentCoordinatorPort {
  /** Conditionally clears persisted `attachmentGeneration` on detach, queueing a retry on storage failure. */
  clearPersistedGeneration(
    tabId: number,
    expectedLogicalGen: AttachmentGeneration,
  ): Promise<void>;
  /** Manually runs due ownerless deferred detach retries. */
  flushDeferredCleanups(forceAll?: boolean): Promise<number>;
  /** Number of tabs waiting in the ownerless deferred detach retry queue. */
  getDeferredCleanupCount(): number;
  /** Disposes listeners and pending retry timers. */
  dispose(): void;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new PolicyError(
    makeProtocolError("CANCELLED", "Attachment operation cancelled.", "not_started", false),
  );
  return err;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), Math.max(10, timeoutMs));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(createAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Coordinates 3-tier attachment readiness (`physically_attached` ->
 * `dialog_observable` -> `fully_prepared`), warm reconnect vs cold SW adoption
 * (deferring all renderer prep while a dialog is active), multi-wedged recovery
 * eligibility, parallel `emergencyDetachAll()`, and ownerless deferred detach
 * retry queueing.
 */
export function createAttachmentCoordinator(
  deps: AttachmentCoordinatorDeps,
): AttachmentCoordinator {
  const cdp = deps.cdp;
  const leaseTracker = deps.leaseTracker ?? new AttachmentLeaseTracker();
  const now = deps.now ?? (() => Date.now());
  const retryBaseMs = deps.detachRetryBaseMs ?? DEFAULT_DETACH_RETRY_BASE_MS;
  const retryMaxMs = deps.detachRetryMaxMs ?? DEFAULT_DETACH_RETRY_MAX_MS;
  const emergencyTimeoutMs =
    deps.emergencyDetachTimeoutMs ?? DEFAULT_EMERGENCY_DETACH_TIMEOUT_MS;

  let localPhysSeq = 1;
  const generatePhysicalAttachId =
    deps.generatePhysicalAttachId ??
    (() => {
      if (typeof globalThis.crypto?.randomUUID === "function") {
        return `phys-${globalThis.crypto.randomUUID()}`;
      }
      return `phys-coord-${localPhysSeq++}`;
    });

  const tabs = new Map<number, TabAttachmentState>();
  const EMPTY_EXCLUDE_SET: ReadonlySet<string> = new Set();
  const inFlightAttach = new Map<number, InFlightAttachEntry>();
  const physicalLifecycleListeners = new Set<{
    onAttach?: (tabId: number, physicalAttachId: PhysicalAttachmentId) => void;
    onDetach?: (tabId: number, physicalAttachId?: PhysicalAttachmentId) => void;
  }>();
  const emitPhysicalAttach = (tabId: number, physicalAttachId: PhysicalAttachmentId): void => {
    for (const listener of physicalLifecycleListeners) {
      listener.onAttach?.(tabId, physicalAttachId);
    }
  };
  const emitPhysicalDetach = (tabId: number, physicalAttachId?: PhysicalAttachmentId): void => {
    for (const listener of physicalLifecycleListeners) {
      listener.onDetach?.(tabId, physicalAttachId);
    }
  };
  const subscribePhysicalLifecycle = (listener: {
    onAttach?: (tabId: number, physicalAttachId: PhysicalAttachmentId) => void;
    onDetach?: (tabId: number, physicalAttachId?: PhysicalAttachmentId) => void;
  }): (() => void) => {
    physicalLifecycleListeners.add(listener);
    return () => {
      physicalLifecycleListeners.delete(listener);
    };
  };
  const makeDialogActiveError = (tabId: number, dialogGeneration?: string): PolicyError => {
    const activeGen =
      dialogGeneration ?? deps.dialogCoordinator?.getActiveDialog?.(tabId)?.dialogGeneration;
    return new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Tab ${tabId} has an active dialog; renderer preparation is deferred.`,
        "not_started",
        true,
        activeGen !== undefined
          ? { reason: "dialog_active", dialogGeneration: activeGen }
          : { reason: "dialog_active" },
      ),
    );
  };
  const raceWithSignalAndDialog = <T>(
    tabId: number,
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> => {
    if (signal.aborted) {
      return Promise.reject(createAbortError(signal));
    }
    if (deps.dialogCoordinator?.hasActiveDialog(tabId)) {
      return Promise.reject(makeDialogActiveError(tabId));
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        signal.removeEventListener("abort", onAbort);
        unsubDialog?.();
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(createAbortError(signal));
      };
      const unsubDialog = deps.dialogCoordinator?.subscribeDialogOpening?.(tabId, (ev) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(makeDialogActiveError(tabId, ev.dialogGeneration));
      });
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  };
  const inFlightDialogObs = new Map<
    string,
    Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }>
  >();
  const inFlightFullPrep = new Map<
    string,
    Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }>
  >();
  const deferredCleanups = new Map<number, DeferredDetachEntry>();
  const deferredGenClears = new Map<number, DeferredGenClearEntry>();
  const inFlightDeferredDetaches = new Map<number, DeferredDetachEntry>();
  const inFlightDeferredGenClears = new Map<number, DeferredGenClearEntry>();
  interface PendingColdRestorationToken {
    readonly previousPersistedGen: AttachmentGeneration;
    readonly discontinuous: boolean;
  }
  const hasTwoStepRestore = Boolean(
    cdp.reserveRestoredAttachmentGeneration && cdp.commitRestoredAttachmentGeneration,
  );
  const inFlightColdAdoptions = new Map<number, Set<InFlightColdAdoption>>();
  const pendingColdRestorations = new Map<number, Set<PendingColdRestorationToken>>();
  const pendingColdRestorationPromises = new Map<number, Set<Promise<unknown>>>();
  const activeLogicalReservations = new Map<number, Set<Promise<unknown>>>();
  const phaseADeferredReconnectTabs = new Set<number>();
  const pendingDiscontinuityGenByTab = new Map<number, AttachmentGeneration>();
  interface OutstandingTakeoverEntry {
    readonly key: string;
    readonly transportPhysId: PhysicalAttachmentId;
    readonly coordPhysId: PhysicalAttachmentId;
    readonly previousGeneration?: AttachmentGeneration;
    readonly nextGeneration: AttachmentGeneration;
    readonly hasValidatedColdOverlap: boolean;
    readonly displacedWithoutCold: boolean;
    deferredReconnect?: boolean;
    deferredUnpublishedRollback?: {
      readonly reason: string;
      readonly gen: AttachmentGeneration;
      readonly physId: PhysicalAttachmentId | undefined;
      readonly ownerAttachEntry: InFlightAttachEntry | undefined;
      readonly clearGenOnDetach: boolean;
    };
  }
  const makeReservationKey = (res: ReservedLogicalGeneration): string =>
    `${res.physicalAttachId}:${res.nextGeneration}`;
  const outstandingTakeoverReservations = new Map<number, Map<string, OutstandingTakeoverEntry>>();
  const findLiveTakeoverReservationForTarget = (
    tabId: number,
    targetPhysId: PhysicalAttachmentId | undefined,
    targetGen: AttachmentGeneration | undefined,
  ): OutstandingTakeoverEntry | undefined => {
    const resMap = outstandingTakeoverReservations.get(tabId);
    if (!resMap || resMap.size === 0) return undefined;
    const detachState = cdp.getDetachState?.(tabId);
    const transportStillHolding =
      cdp.isAttached(tabId) || detachState === "detaching" || detachState === "detach_failed";
    if (!transportStillHolding) return undefined;
    const liveTransportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const liveTransportGen = cdp.getAttachmentGeneration(tabId);
    for (const entry of resMap.values()) {
      const physMatchesTarget =
        targetPhysId === undefined ||
        entry.coordPhysId === targetPhysId ||
        entry.transportPhysId === targetPhysId;
      if (!physMatchesTarget) continue;
      if (
        liveTransportPhysId !== undefined &&
        liveTransportPhysId !== entry.transportPhysId &&
        liveTransportPhysId !== entry.coordPhysId
      ) {
        continue;
      }
      const genMatchesReservation =
        liveTransportGen === undefined ||
        liveTransportGen === entry.nextGeneration ||
        (entry.previousGeneration !== undefined && liveTransportGen === entry.previousGeneration) ||
        (targetGen !== undefined && liveTransportGen === targetGen);
      if (!genMatchesReservation) continue;
      return entry;
    }
    return undefined;
  };
  const hasLiveTakeoverOwnershipForTarget = (
    tabId: number,
    targetPhysId: PhysicalAttachmentId | undefined,
    targetGen: AttachmentGeneration | undefined,
  ): boolean => findLiveTakeoverReservationForTarget(tabId, targetPhysId, targetGen) !== undefined;
  const deferRollbackToLiveTakeoverIfOwned = (
    tabId: number,
    reason: string,
    gen: AttachmentGeneration,
    physId: PhysicalAttachmentId | undefined,
    clearGenOnDetach: boolean,
    ownerAttachEntry?: InFlightAttachEntry,
  ): boolean => {
    const liveRes = findLiveTakeoverReservationForTarget(tabId, physId, gen);
    if (!liveRes) return false;
    liveRes.deferredUnpublishedRollback = {
      reason,
      gen,
      physId,
      ownerAttachEntry,
      clearGenOnDetach,
    };
    return true;
  };
  const maybeRetirePendingDiscontinuityOnTerminalDetach = (
    tabId: number,
    clearedGen?: AttachmentGeneration,
  ): void => {
    const pendingGen = pendingDiscontinuityGenByTab.get(tabId);
    if (pendingGen === undefined) return;
    const detachState = cdp.getDetachState?.(tabId);
    if (
      cdp.isAttached(tabId) ||
      detachState === "detaching" ||
      detachState === "detach_failed" ||
      inFlightAttach.has(tabId) ||
      deferredCleanups.has(tabId) ||
      (pendingColdRestorations.get(tabId)?.size ?? 0) > 0
    ) {
      return;
    }
    const leaseGen = deps.policy.getLeaseForTab?.(tabId)?.attachmentGeneration;
    if (
      (clearedGen !== undefined && clearedGen === pendingGen && leaseGen !== pendingGen) ||
      (deps.policy.getLeaseForTab !== undefined && leaseGen !== pendingGen)
    ) {
      pendingDiscontinuityGenByTab.delete(tabId);
    }
  };
  const addOutstandingTakeoverReservation = (
    tabId: number,
    entry: OutstandingTakeoverEntry,
  ): void => {
    if (phaseADeferredReconnectTabs.has(tabId)) {
      entry.deferredReconnect = true;
    }
    let map = outstandingTakeoverReservations.get(tabId);
    if (!map) {
      map = new Map();
      outstandingTakeoverReservations.set(tabId, map);
    }
    map.set(entry.key, entry);
  };
  const takeOutstandingTakeoverReservation = (
    tabId: number,
    reservation: ReservedLogicalGeneration,
  ): OutstandingTakeoverEntry | undefined => {
    const map = outstandingTakeoverReservations.get(tabId);
    if (!map) return undefined;
    const key = makeReservationKey(reservation);
    const entry = map.get(key);
    if (entry !== undefined) {
      map.delete(key);
      if (map.size === 0) {
        outstandingTakeoverReservations.delete(tabId);
      }
    }
    pruneAttachCancelEpochsIfNeeded();
    return entry;
  };
  const clearOutstandingTakeoverReservationsForTab = (
    tabId: number,
    detachedPhysId?: PhysicalAttachmentId,
  ): void => {
    const map = outstandingTakeoverReservations.get(tabId);
    if (!map) return;
    if (detachedPhysId === undefined || !cdp.isAttached(tabId)) {
      outstandingTakeoverReservations.delete(tabId);
      return;
    }
    for (const [key, entry] of Array.from(map.entries())) {
      if (entry.coordPhysId === detachedPhysId || entry.transportPhysId === detachedPhysId) {
        map.delete(key);
      }
    }
    if (map.size === 0) {
      outstandingTakeoverReservations.delete(tabId);
    }
  };
  const hasOutstandingTakeoverReservation = (tabId: number): boolean =>
    (outstandingTakeoverReservations.get(tabId)?.size ?? 0) > 0;
  const hasActiveLogicalReservation = (tabId: number): boolean =>
    (activeLogicalReservations.get(tabId)?.size ?? 0) > 0 ||
    hasOutstandingTakeoverReservation(tabId);
  const MAX_ATTACH_CANCEL_EPOCH_HISTORY = 512;
  const attachCancelEpochByTab = new Map<number, number>();
  const pruneAttachCancelEpochsIfNeeded = (): void => {
    if (attachCancelEpochByTab.size <= MAX_ATTACH_CANCEL_EPOCH_HISTORY) return;
    for (const candidateTab of Array.from(attachCancelEpochByTab.keys())) {
      if (attachCancelEpochByTab.size <= MAX_ATTACH_CANCEL_EPOCH_HISTORY) break;
      if (
        tabs.has(candidateTab) ||
        inFlightAttach.has(candidateTab) ||
        pendingColdRestorations.has(candidateTab) ||
        inFlightColdAdoptions.has(candidateTab) ||
        outstandingTakeoverReservations.has(candidateTab)
      ) {
        continue;
      }
      attachCancelEpochByTab.delete(candidateTab);
    }
  };
  const bumpAttachCancelEpoch = (tabId: number): void => {
    const next = (attachCancelEpochByTab.get(tabId) ?? 0) + 1;
    attachCancelEpochByTab.delete(tabId);
    attachCancelEpochByTab.set(tabId, next);
    pruneAttachCancelEpochsIfNeeded();
  };
  const isColdAdoptionDiscontinuous = (tabId: number, rec: InFlightColdAdoption): boolean =>
    rec.discontinuous ||
    (rec.previousPersistedGen !== undefined &&
      pendingDiscontinuityGenByTab.get(tabId) === rec.previousPersistedGen);
  const isPendingColdTokenDiscontinuous = (
    tabId: number,
    token: PendingColdRestorationToken,
  ): boolean =>
    token.discontinuous ||
    pendingDiscontinuityGenByTab.get(tabId) === token.previousPersistedGen;
  const inspectColdContinuityForTab = (
    tabId: number,
    physId?: PhysicalAttachmentId,
  ): {
    readonly continuityPrevGen: AttachmentGeneration | undefined;
    readonly hasDiscontinuousCold: boolean;
    readonly hasConflictingPhysCold: boolean;
  } => {
    let continuityPrevGen: AttachmentGeneration | undefined;
    let hasDiscontinuousCold = false;
    let hasConflictingPhysCold = false;
    const coldSet = inFlightColdAdoptions.get(tabId);
    if (coldSet) {
      for (const rec of coldSet) {
        if (physId !== undefined && rec.physId !== physId) {
          hasConflictingPhysCold = true;
          continue;
        }
        if (isColdAdoptionDiscontinuous(tabId, rec)) {
          hasDiscontinuousCold = true;
          continue;
        }
        if (continuityPrevGen === undefined && rec.continuityPrevGen !== undefined) {
          continuityPrevGen = rec.continuityPrevGen;
        }
      }
    }
    if (physId === undefined) {
      const pendingSet = pendingColdRestorations.get(tabId);
      if (pendingSet) {
        for (const token of pendingSet) {
          if (isPendingColdTokenDiscontinuous(tabId, token)) {
            hasDiscontinuousCold = true;
            continue;
          }
          if (continuityPrevGen === undefined) {
            continuityPrevGen = token.previousPersistedGen;
          }
        }
      }
    }
    return {
      continuityPrevGen: hasDiscontinuousCold ? undefined : continuityPrevGen,
      hasDiscontinuousCold,
      hasConflictingPhysCold,
    };
  };
  const areIdentitiesCompatible = (
    aGen: AttachmentGeneration | undefined,
    aPhys: PhysicalAttachmentId | undefined,
    bGen: AttachmentGeneration | undefined,
    bPhys: PhysicalAttachmentId | undefined,
  ): boolean => {
    if (aGen !== undefined && bGen !== undefined && aGen !== bGen) return false;
    if (aPhys !== undefined && bPhys !== undefined && aPhys !== bPhys) return false;
    return (
      (aGen !== undefined && aGen === bGen) ||
      (aPhys !== undefined && aPhys === bPhys) ||
      (aGen === undefined && aPhys === undefined && bGen === undefined && bPhys === undefined)
    );
  };
  const findMatchingInFlightColdAdoption = (
    tabId: number,
    gen: AttachmentGeneration | undefined,
    physId: PhysicalAttachmentId | undefined,
  ): InFlightColdAdoption | undefined => {
    const set = inFlightColdAdoptions.get(tabId);
    if (!set) return undefined;
    if (gen === undefined && physId === undefined) return undefined;
    for (const rec of set) {
      if (areIdentitiesCompatible(rec.gen, rec.physId, gen, physId)) {
        return rec;
      }
    }
    return undefined;
  };
  const inFlightDetaches = new Map<string, Promise<boolean>>();
  const MAX_RECENT_LOCAL_DETACHES = 64;
  const recentLocalDetaches: Array<{
    tabId: number;
    gen?: AttachmentGeneration;
    detachEpoch?: number;
  }> = [];
  const clearRecentLocalDetachesForTab = (tabId: number): void => {
    for (let i = recentLocalDetaches.length - 1; i >= 0; i -= 1) {
      if (recentLocalDetaches[i]!.tabId === tabId) {
        recentLocalDetaches.splice(i, 1);
      }
    }
  };
  const recordLocalDetachCompleted = (
    tabId: number,
    gen: AttachmentGeneration | undefined,
    detachEpoch: number | undefined,
  ): void => {
    if (gen === undefined && detachEpoch === undefined) return;
    recentLocalDetaches.push({ tabId, gen, detachEpoch });
    if (recentLocalDetaches.length > MAX_RECENT_LOCAL_DETACHES) {
      recentLocalDetaches.shift();
    }
  };
  const consumeRecentLocalDetach = (
    tabId: number,
    expectedLogicalGen: AttachmentGeneration | undefined,
    currentEpoch: number | undefined,
  ): boolean => {
    if (expectedLogicalGen !== undefined) {
      for (let i = recentLocalDetaches.length - 1; i >= 0; i -= 1) {
        const entry = recentLocalDetaches[i]!;
        if (entry.tabId === tabId && entry.gen === expectedLogicalGen) {
          recentLocalDetaches.splice(i, 1);
          return true;
        }
      }
      return false;
    }
    if (currentEpoch === undefined) return false;
    for (let i = recentLocalDetaches.length - 1; i >= 0; i -= 1) {
      const entry = recentLocalDetaches[i]!;
      if (
        entry.tabId === tabId &&
        entry.detachEpoch !== undefined &&
        currentEpoch === entry.detachEpoch + 1
      ) {
        recentLocalDetaches.splice(i, 1);
        return true;
      }
    }
    return false;
  };
  const activeDetachCompletionTokens = new Map<number, Set<DetachCompletionToken>>();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let retryTimerDeadlineMs: number | undefined;
  let disposed = false;

  const resolveLiveIdentity = (
    tabId: number,
  ): {
    logicalGeneration: AttachmentGeneration | undefined;
    physicalAttachId: PhysicalAttachmentId | undefined;
  } => {
    const state = tabs.get(tabId);
    const transportGen = cdp.getAttachmentGeneration(tabId);
    const transportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const stateMatchesTransportGen =
      transportGen === undefined ||
      state?.logicalGeneration === undefined ||
      state.logicalGeneration === transportGen;
    return {
      logicalGeneration: transportGen ?? state?.logicalGeneration,
      physicalAttachId:
        transportPhysId ?? (stateMatchesTransportGen ? state?.physicalAttachId : undefined),
    };
  };

  const matchesDeferredIdentity = (
    entry: DeferredDetachEntry | undefined,
    targetGen: AttachmentGeneration | undefined,
    targetPhysId: PhysicalAttachmentId | undefined,
  ): boolean => {
    if (!entry) return false;
    if (
      entry.expectedLogicalGeneration === undefined &&
      entry.expectedPhysicalAttachId === undefined
    ) {
      return false;
    }
    if (
      entry.expectedLogicalGeneration !== undefined &&
      entry.expectedLogicalGeneration !== targetGen
    ) {
      return false;
    }
    if (
      entry.expectedPhysicalAttachId !== undefined &&
      entry.expectedPhysicalAttachId !== targetPhysId
    ) {
      return false;
    }
    return true;
  };

  const isDeferredDetachObsolete = (entry: DeferredDetachEntry): boolean => {
    const detachState = cdp.getDetachState?.(entry.tabId);
    if (entry.ownership === "provisional") {
      const transportGen = cdp.getAttachmentGeneration(entry.tabId);
      const transportPhysId = cdp.getPhysicalAttachId?.(entry.tabId);
      if (
        transportGen !== undefined ||
        transportPhysId !== undefined ||
        cdp.isAttached(entry.tabId)
      ) {
        return true;
      }
      return detachState !== "detaching" && detachState !== "detach_failed";
    }
    const { logicalGeneration: liveGen, physicalAttachId: livePhysId } =
      resolveLiveIdentity(entry.tabId);
    const entryTransportGen = cdp.getAttachmentGeneration(entry.tabId);
    const hasUnpublishedEntryGenEvidence =
      entry.ownership === "unpublished" &&
      entry.expectedLogicalGeneration !== undefined &&
      entryTransportGen === entry.expectedLogicalGeneration;
    if (
      entry.expectedLogicalGeneration !== undefined &&
      liveGen !== undefined &&
      liveGen !== entry.expectedLogicalGeneration
    ) {
      return true;
    }
    if (
      entry.expectedPhysicalAttachId !== undefined &&
      ((livePhysId !== undefined && livePhysId !== entry.expectedPhysicalAttachId) ||
        (livePhysId === undefined &&
          (cdp.isAttached(entry.tabId) || entryTransportGen !== undefined) &&
          !hasUnpublishedEntryGenEvidence))
    ) {
      return true;
    }
    return (
      !cdp.isAttached(entry.tabId) &&
      detachState !== "detaching" &&
      detachState !== "detach_failed" &&
      !tabs.has(entry.tabId)
    );
  };

  const buildDetachSnapshot = (
    tabId: number,
    detachedGen: AttachmentGeneration | undefined,
    detachedPhysId: PhysicalAttachmentId | undefined,
    ownership: DeferredDetachOwnership,
    previousPersistedGen: AttachmentGeneration | undefined,
  ): DetachSnapshot => {
    const startTab = tabs.get(tabId);
    const completionToken: DetachCompletionToken = {
      completed: false,
      startTab,
      detachedGen,
      detachedPhysId,
      ownership,
      previousPersistedGen,
    };
    let set = activeDetachCompletionTokens.get(tabId);
    if (!set) {
      set = new Set();
      activeDetachCompletionTokens.set(tabId, set);
    }
    set.add(completionToken);
    return {
      startTab,
      startTabGen: startTab?.logicalGeneration,
      startTabPhysId: startTab?.physicalAttachId,
      detachedGen,
      detachedPhysId,
      completionToken,
    };
  };

  const findMatchingActiveDetachToken = (
    tabId: number,
    expectedLogicalGen: AttachmentGeneration | undefined,
    expectedPhysId?: PhysicalAttachmentId,
  ): DetachCompletionToken | undefined => {
    const set = activeDetachCompletionTokens.get(tabId);
    if (!set) return undefined;
    const activeTokens = Array.from(set).filter((t) => !t.completed);
    if (activeTokens.length === 0) return undefined;

    // Pass 1: exact generation match (preferring exact physicalAttachId when provided).
    if (expectedLogicalGen !== undefined) {
      if (expectedPhysId !== undefined) {
        const exactBoth = activeTokens.find(
          (t) => t.detachedGen === expectedLogicalGen && t.detachedPhysId === expectedPhysId,
        );
        if (exactBoth) return exactBoth;
      }
      const exactGen = activeTokens.find(
        (t) =>
          t.detachedGen === expectedLogicalGen &&
          (expectedPhysId === undefined ||
            t.detachedPhysId === undefined ||
            t.detachedPhysId === expectedPhysId),
      );
      if (exactGen) return exactGen;
    }

    // Pass 2: physicalAttachId match with non-conflicting generation.
    if (expectedPhysId !== undefined) {
      const exactPhys = activeTokens.find(
        (t) =>
          t.detachedPhysId === expectedPhysId &&
          (expectedLogicalGen === undefined ||
            t.detachedGen === undefined ||
            t.detachedGen === expectedLogicalGen),
      );
      if (exactPhys) return exactPhys;
    }

    // Pass 3: ONLY when caller provided no identity at all.
    if (expectedLogicalGen === undefined && expectedPhysId === undefined) {
      const unidentified = activeTokens.find(
        (t) => t.detachedGen === undefined && t.detachedPhysId === undefined,
      );
      if (unidentified) return unidentified;
      if (activeTokens.length === 1) return activeTokens[0];
    }

    return undefined;
  };

  const releaseDetachSnapshot = (tabId: number, snapshot: DetachSnapshot): void => {
    const set = activeDetachCompletionTokens.get(tabId);
    if (!set) return;
    set.delete(snapshot.completionToken);
    if (set.size === 0) {
      activeDetachCompletionTokens.delete(tabId);
    }
  };

  const markTabCleanupCompleted = (
    tabId: number,
    completedGen: AttachmentGeneration | undefined,
    completedPhysId: PhysicalAttachmentId | undefined,
    completedTab: TabAttachmentState | undefined,
  ): void => {
    const set = activeDetachCompletionTokens.get(tabId);
    if (!set) return;
    const detachState = cdp.getDetachState?.(tabId);
    const transportConfirmedDetached =
      !cdp.isAttached(tabId) &&
      detachState !== "detaching" &&
      detachState !== "detach_failed";
    for (const token of set) {
      const genConflicts =
        completedGen !== undefined &&
        token.detachedGen !== undefined &&
        token.detachedGen !== completedGen;
      const physConflicts =
        completedPhysId !== undefined &&
        token.detachedPhysId !== undefined &&
        token.detachedPhysId !== completedPhysId;
      const sameTab =
        completedTab !== undefined && token.startTab === completedTab && !genConflicts && !physConflicts;
      const sameGen =
        completedGen !== undefined && token.detachedGen === completedGen && !physConflicts;
      const samePhys =
        completedPhysId !== undefined && token.detachedPhysId === completedPhysId && !genConflicts;
      const tokenUnidentified =
        token.detachedGen === undefined &&
        token.detachedPhysId === undefined &&
        token.startTab === undefined;
      if (sameTab || sameGen || samePhys || (tokenUnidentified && transportConfirmedDetached)) {
        token.completed = true;
      }
    }
  };

  const isDeferredEntryCompatibleWithTarget = (
    entry: DeferredDetachEntry | undefined,
    targetGen: AttachmentGeneration | undefined,
    targetPhys: PhysicalAttachmentId | undefined,
  ): boolean => {
    if (!entry) return false;
    return areIdentitiesCompatible(
      entry.expectedLogicalGeneration,
      entry.expectedPhysicalAttachId,
      targetGen,
      targetPhys,
    );
  };

  const withPendingColdRestorationToken = async <T>(
    tabId: number,
    previousPersistedGen: AttachmentGeneration,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const token: PendingColdRestorationToken = {
      previousPersistedGen,
      discontinuous: pendingDiscontinuityGenByTab.get(tabId) === previousPersistedGen,
    };
    let set = pendingColdRestorations.get(tabId);
    if (!set) {
      set = new Set();
      pendingColdRestorations.set(tabId, set);
    }
    set.add(token);
    deps.dialogCoordinator?.onColdRestorationStateChanged?.(tabId, true);
    try {
      return await fn();
    } finally {
      deps.dialogCoordinator?.onColdRestorationStateChanged?.(tabId, false);
      const curSet = pendingColdRestorations.get(tabId);
      if (curSet) {
        curSet.delete(token);
        if (curSet.size === 0) {
          pendingColdRestorations.delete(tabId);
          maybeRetirePendingDiscontinuityOnTerminalDetach(tabId);
        }
      }
      pruneAttachCancelEpochsIfNeeded();
    }
  };

  const withPendingColdRestorationPromise = async <T>(
    tabId: number,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const innerPromise = fn();
    let promiseSet = pendingColdRestorationPromises.get(tabId);
    if (!promiseSet) {
      promiseSet = new Set();
      pendingColdRestorationPromises.set(tabId, promiseSet);
    }
    promiseSet.add(innerPromise);
    try {
      return await innerPromise;
    } finally {
      const curPromiseSet = pendingColdRestorationPromises.get(tabId);
      if (curPromiseSet) {
        curPromiseSet.delete(innerPromise);
        if (curPromiseSet.size === 0) {
          pendingColdRestorationPromises.delete(tabId);
          maybeRetirePendingDiscontinuityOnTerminalDetach(tabId);
        }
      }
    }
  };

  const withPendingColdRestoration = async <T>(
    tabId: number,
    previousPersistedGen: AttachmentGeneration,
    fn: () => Promise<T>,
  ): Promise<T> =>
    withPendingColdRestorationToken(tabId, previousPersistedGen, () =>
      withPendingColdRestorationPromise(tabId, fn),
    );

  const findPendingColdRestorePrevGen = (
    tabId: number,
    liveGen: AttachmentGeneration | undefined,
    allowUndefinedLiveGen = false,
  ): AttachmentGeneration | undefined => {
    const set = pendingColdRestorations.get(tabId);
    if (!set || set.size === 0) return undefined;
    if (liveGen === undefined) {
      if (!allowUndefinedLiveGen || tabs.get(tabId) !== undefined) {
        return undefined;
      }
      return set.values().next().value?.previousPersistedGen;
    }
    if (tabs.get(tabId)?.logicalGeneration === liveGen) {
      return undefined;
    }
    for (const entry of set) {
      if (entry.previousPersistedGen !== liveGen) {
        return entry.previousPersistedGen;
      }
    }
    return undefined;
  };

  const retireLiveDialogForUnpublishedTarget = (
    tabId: number,
    origin: DetachOrigin,
    unpublishedPhysId: PhysicalAttachmentId | undefined,
    unpublishedGen?: AttachmentGeneration,
  ): void => {
    const liveDialog = deps.dialogCoordinator?.getActiveDialog?.(tabId);
    if (!liveDialog) return;
    const liveTab = tabs.get(tabId);
    const transportAttached = cdp.isAttached(tabId);
    const transportGen = cdp.getAttachmentGeneration(tabId);
    const transportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const livePublishedOwnsSamePhysNewerGen =
      unpublishedGen !== undefined &&
      liveTab !== undefined &&
      liveTab.readiness !== "detached" &&
      liveTab.logicalGeneration !== undefined &&
      liveTab.logicalGeneration !== unpublishedGen &&
      (unpublishedPhysId === undefined
        ? liveTab.physicalAttachId === liveDialog.physicalAttachId
        : liveTab.physicalAttachId === unpublishedPhysId);
    const transportOwnsSamePhysNewerGen =
      unpublishedGen !== undefined &&
      transportAttached &&
      transportGen !== undefined &&
      transportGen !== unpublishedGen &&
      (unpublishedPhysId === undefined
        ? transportPhysId === undefined || transportPhysId === liveDialog.physicalAttachId
        : transportPhysId === undefined || transportPhysId === unpublishedPhysId);
    const takeoverReservationOwnsSamePhys =
      unpublishedPhysId !== undefined &&
      hasLiveTakeoverOwnershipForTarget(tabId, unpublishedPhysId, unpublishedGen);
    if (
      livePublishedOwnsSamePhysNewerGen ||
      transportOwnsSamePhysNewerGen ||
      takeoverReservationOwnsSamePhys
    ) {
      return;
    }
    if (unpublishedPhysId !== undefined && liveDialog.physicalAttachId === unpublishedPhysId) {
      deps.dialogCoordinator?.onPhysicalDetach(tabId, unpublishedPhysId, origin);
      return;
    }
    if (!isPlaceholderPhysicalId(tabId, liveDialog.physicalAttachId)) {
      return;
    }
    const id = liveDialog.physicalAttachId;
    if (id === `phys-unknown-${tabId}`) {
      if (unpublishedPhysId === undefined || !cdp.isAttached(tabId)) {
        deps.dialogCoordinator?.onPhysicalDetach(tabId, id, origin);
      }
      return;
    }
    if (isPendingPlaceholderPhysicalId(tabId, id)) {
      deps.dialogCoordinator?.onPhysicalDetach(tabId, id, origin);
      return;
    }
    if (id.startsWith(`phys-provisional-${tabId}:`)) {
      if (unpublishedGen === undefined || id === `phys-provisional-${tabId}:${unpublishedGen}`) {
        deps.dialogCoordinator?.onPhysicalDetach(tabId, id, origin);
      }
    }
  };

  const resolveDetachOwnership = (
    tabId: number,
    options: DetachTabInternalOptions | undefined,
    startTransportGen: AttachmentGeneration | undefined,
    startTransportPhysId: PhysicalAttachmentId | undefined,
    detachState: ReturnType<NonNullable<CdpPort["getDetachState"]>> | undefined,
  ): DeferredDetachOwnership => {
    if (options?.ownership !== undefined) {
      return options.ownership;
    }
    const hasCallerExpectation =
      options?.expectedLogicalGeneration !== undefined ||
      options?.expectedPhysicalAttachId !== undefined;
    const existingDeferredAtStart = deferredCleanups.get(tabId);
    const transportIdentityless =
      startTransportGen === undefined &&
      startTransportPhysId === undefined &&
      !cdp.isAttached(tabId);
    if (
      !hasCallerExpectation &&
      existingDeferredAtStart?.ownership === "provisional" &&
      transportIdentityless
    ) {
      return "provisional";
    }
    const targetGen = options?.expectedLogicalGeneration ?? startTransportGen;
    const targetPhys = options?.expectedPhysicalAttachId ?? startTransportPhysId;
    const matchesExistingUnpublished =
      existingDeferredAtStart?.ownership === "unpublished" &&
      isDeferredEntryCompatibleWithTarget(existingDeferredAtStart, targetGen, targetPhys);
    if (matchesExistingUnpublished) {
      return "unpublished";
    }
    if (
      (pendingColdRestorations.get(tabId)?.size ?? 0) > 0 &&
      startTransportGen === undefined &&
      tabs.get(tabId) === undefined
    ) {
      return "unpublished";
    }
    if (
      (inFlightAttach.has(tabId) ||
        (pendingColdRestorations.get(tabId)?.size ?? 0) > 0 ||
        findMatchingInFlightColdAdoption(tabId, startTransportGen, startTransportPhysId) !==
          undefined) &&
      startTransportGen !== undefined &&
      tabs.get(tabId)?.logicalGeneration !== startTransportGen
    ) {
      return "unpublished";
    }
    if (
      !hasCallerExpectation &&
      transportIdentityless &&
      (detachState === "detaching" || detachState === "detach_failed")
    ) {
      return "provisional";
    }
    const activeToken = findMatchingActiveDetachToken(tabId, targetGen, targetPhys);
    if (activeToken?.ownership === "unpublished") {
      return "unpublished";
    }
    if (
      activeToken?.ownership === "provisional" &&
      !hasCallerExpectation &&
      transportIdentityless
    ) {
      return "provisional";
    }
    return "published";
  };

  const isTransportOwnedByGen = (tabId: number, gen: AttachmentGeneration): boolean =>
    cdp.getAttachmentGeneration(tabId) === gen &&
    (cdp.isAttached(tabId) ||
      cdp.getDetachState?.(tabId) === "detaching" ||
      cdp.getDetachState?.(tabId) === "detach_failed");

  const computeRetryBackoffMs = (attempts: number): number =>
    Math.min(retryMaxMs, retryBaseMs * Math.pow(2, Math.min(Math.max(attempts, 1) - 1, 10)));

  const isAttachmentStillUnresolvedOrAttached = (
    tabId: number,
    detachedGen: AttachmentGeneration | undefined,
    detachedPhysId: PhysicalAttachmentId | undefined,
  ): boolean => {
    const postDetachState = cdp.getDetachState?.(tabId);
    const liveGen = cdp.getAttachmentGeneration(tabId);
    const livePhys = cdp.getPhysicalAttachId?.(tabId);
    const sameGenAttached =
      detachedGen !== undefined &&
      liveGen === detachedGen &&
      (detachedPhysId === undefined || livePhys === undefined || livePhys === detachedPhysId);
    const samePhysAttached =
      detachedPhysId !== undefined &&
      livePhys === detachedPhysId &&
      (detachedGen === undefined || liveGen === undefined || liveGen === detachedGen);
    return (
      postDetachState === "detaching" ||
      postDetachState === "detach_failed" ||
      (cdp.isAttached(tabId) && (sameGenAttached || samePhysAttached))
    );
  };

  const getOrCreateTab = (tabId: number): TabAttachmentState => {
    let state = tabs.get(tabId);
    if (!state) {
      state = { readiness: "detached" };
      tabs.set(tabId, state);
    }
    return state;
  };

  const clearRetryTimer = (): void => {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    retryTimerDeadlineMs = undefined;
  };

  const clearRetryTimerIfEmpty = (): void => {
    if (deferredCleanups.size === 0 && deferredGenClears.size === 0) {
      clearRetryTimer();
    }
  };

  const scheduleDeferredRetry = (): void => {
    if (disposed || (deferredCleanups.size === 0 && deferredGenClears.size === 0)) {
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of deferredCleanups.values()) {
      if (inFlightDeferredDetaches.get(entry.tabId) === entry) {
        continue;
      }
      if (entry.nextRetryAtMs < earliest) {
        earliest = entry.nextRetryAtMs;
      }
    }
    for (const entry of deferredGenClears.values()) {
      if (inFlightDeferredGenClears.get(entry.tabId) === entry) {
        continue;
      }
      if (entry.nextRetryAtMs < earliest) {
        earliest = entry.nextRetryAtMs;
      }
    }
    if (!Number.isFinite(earliest)) {
      return;
    }
    const currentMs = now();
    const delayMs = Math.max(10, earliest - currentMs);
    const deadlineMs = currentMs + delayMs;
    if (retryTimer !== undefined) {
      if (retryTimerDeadlineMs !== undefined && deadlineMs < retryTimerDeadlineMs) {
        clearRetryTimer();
      } else {
        return;
      }
    }
    retryTimerDeadlineMs = deadlineMs;
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      retryTimerDeadlineMs = undefined;
      void flushDeferredCleanups(false).catch(() => undefined);
    }, delayMs);
    if (typeof (retryTimer as { unref?: () => void }).unref === "function") {
      (retryTimer as { unref: () => void }).unref();
    }
  };

  const scheduleRetryForDeadline = (nextRetryAtMs: number): void => {
    if (
      retryTimer === undefined ||
      nextRetryAtMs < (retryTimerDeadlineMs ?? Number.POSITIVE_INFINITY)
    ) {
      scheduleDeferredRetry();
    }
  };

  const enqueueDeferredGenClear = (
    tabId: number,
    expectedLogicalGeneration: AttachmentGeneration,
  ): void => {
    const existing = deferredGenClears.get(tabId);
    const attempts = (existing?.attempts ?? 0) + 1;
    const backoff = computeRetryBackoffMs(attempts);
    const nextRetryAtMs = now() + backoff;
    deferredGenClears.set(tabId, {
      tabId,
      expectedLogicalGeneration,
      attempts,
      nextRetryAtMs,
    });
    scheduleRetryForDeadline(nextRetryAtMs);
  };

  const enqueueDeferredDetach = (
    tabId: number,
    reason: string,
    options?: DetachTabInternalOptions,
    ownership: DeferredDetachOwnership = "published",
  ): void => {
    const existing = deferredCleanups.get(tabId);
    const rawOptGen = options?.expectedLogicalGeneration;
    const rawOptPhys = options?.expectedPhysicalAttachId;
    const optPrevPersistedGen = options?.previousPersistedGeneration;
    const effectiveOwnership: DeferredDetachOwnership =
      ownership === "published" && rawOptGen === undefined && rawOptPhys === undefined
        ? "provisional"
        : ownership;
    const optGen = effectiveOwnership === "provisional" ? undefined : rawOptGen;
    const optPhys = effectiveOwnership === "provisional" ? undefined : rawOptPhys;
    const sameAttachment =
      existing !== undefined &&
      existing.ownership === effectiveOwnership &&
      areIdentitiesCompatible(
        existing.expectedLogicalGeneration,
        existing.expectedPhysicalAttachId,
        optGen,
        optPhys,
      );
    const attempts = sameAttachment ? existing.attempts + 1 : 1;
    const backoff = computeRetryBackoffMs(attempts);
    const nextRetryAtMs = now() + backoff;
    deferredCleanups.set(tabId, {
      tabId,
      reason,
      ownership: effectiveOwnership,
      expectedPhysicalAttachId: sameAttachment
        ? (optPhys ?? existing.expectedPhysicalAttachId)
        : optPhys,
      expectedLogicalGeneration: sameAttachment
        ? (optGen ?? existing.expectedLogicalGeneration)
        : optGen,
      previousPersistedGeneration: sameAttachment
        ? (optPrevPersistedGen ?? existing.previousPersistedGeneration)
        : optPrevPersistedGen,
      attempts,
      nextRetryAtMs,
    });
    scheduleRetryForDeadline(nextRetryAtMs);
  };

  const finalizeConfirmedLocalDetach = (
    tabId: number,
    origin: DetachOrigin,
    snapshot: DetachSnapshot,
    options?: { ownership?: DeferredDetachOwnership; clearPersistedDialog?: boolean },
  ): boolean => {
    const {
      startTab,
      startTabGen,
      startTabPhysId,
      detachedGen,
      detachedPhysId,
      completionToken,
    } = snapshot;
    const ownership: DeferredDetachOwnership = options?.ownership ?? "published";
    const currentTab = tabs.get(tabId);
    const currentTransportGen = cdp.getAttachmentGeneration(tabId);
    const currentTransportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const hadNoStartIdentity = detachedGen === undefined && detachedPhysId === undefined;
    const currentTabHasIdentity =
      currentTab !== undefined &&
      (currentTab.logicalGeneration !== undefined || currentTab.physicalAttachId !== undefined);
    const tabChangedDuringAwait =
      currentTab !== startTab ||
      currentTab?.logicalGeneration !== startTabGen ||
      currentTab?.physicalAttachId !== startTabPhysId;
    const tabInstalledNewAttachment =
      currentTab !== undefined &&
      tabChangedDuringAwait &&
      ((hadNoStartIdentity && currentTabHasIdentity) ||
        (detachedGen !== undefined && currentTab.logicalGeneration !== detachedGen) ||
        (detachedPhysId !== undefined && currentTab.physicalAttachId !== detachedPhysId));
    const transportHasReplacement =
      cdp.isAttached(tabId) &&
      (hadNoStartIdentity ||
        (detachedGen !== undefined &&
          currentTransportGen !== undefined &&
          currentTransportGen !== detachedGen) ||
        (detachedPhysId !== undefined &&
          currentTransportPhysId !== undefined &&
          currentTransportPhysId !== detachedPhysId));
    const wasReplaced = tabInstalledNewAttachment || transportHasReplacement;

    const transportConfirmedDetached =
      !cdp.isAttached(tabId) &&
      cdp.getDetachState?.(tabId) !== "detaching" &&
      cdp.getDetachState?.(tabId) !== "detach_failed";
    const existingDeferred = deferredCleanups.get(tabId);
    if (
      existingDeferred !== undefined &&
      (matchesDeferredIdentity(existingDeferred, detachedGen, detachedPhysId) ||
        (!wasReplaced && transportConfirmedDetached))
    ) {
      deferredCleanups.delete(tabId);
    }
    clearRetryTimerIfEmpty();

    const alreadyCompleted = completionToken.completed;
    const startTabStillPresent = startTab !== undefined && currentTab === startTab;
    const currentEpoch = cdp.getDetachEpoch?.(tabId);

    if (!wasReplaced) {
      const completeLocalDetachTokens = (): void => {
        const startTabHasDistinctIdentity =
          startTab !== undefined &&
          ((startTabGen !== undefined && startTabGen !== detachedGen) ||
            (startTabPhysId !== undefined && startTabPhysId !== detachedPhysId));
        markTabCleanupCompleted(
          tabId,
          detachedGen,
          detachedPhysId,
          startTabHasDistinctIdentity ? undefined : startTab,
        );
        if (startTabHasDistinctIdentity) {
          markTabCleanupCompleted(tabId, startTabGen, startTabPhysId, startTab);
        }
      };
      if (ownership === "unpublished" || ownership === "provisional") {
        if (!alreadyCompleted) {
          clearOutstandingTakeoverReservationsForTab(tabId, detachedPhysId);
          if (startTabStillPresent) {
            tabs.delete(tabId);
            if (startTabPhysId !== undefined && startTabPhysId !== detachedPhysId) {
              clearOutstandingTakeoverReservationsForTab(tabId, startTabPhysId);
            }
            if (startTabPhysId !== undefined) {
              leaseTracker.clearTab(tabId);
              deps.dialogCoordinator?.onPhysicalDetach(tabId, startTabPhysId, origin);
              deps.lifecycleTracker?.onPhysicalDetach(tabId);
              emitPhysicalDetach(tabId, startTabPhysId);
            }
            if (startTabGen !== undefined && startTabGen !== detachedGen) {
              recordLocalDetachCompleted(tabId, startTabGen, currentEpoch);
            }
          }
          if (detachedPhysId === undefined || detachedPhysId !== startTabPhysId) {
            retireLiveDialogForUnpublishedTarget(tabId, origin, detachedPhysId, detachedGen);
          }
          if (options?.clearPersistedDialog === true) {
            deps.dialogCoordinator?.clearDialogForTab?.(tabId, origin);
          }
          recordLocalDetachCompleted(tabId, detachedGen, currentEpoch);
        }
        completeLocalDetachTokens();
      } else {
        if (!alreadyCompleted) {
          tabs.delete(tabId);
          clearOutstandingTakeoverReservationsForTab(tabId, detachedPhysId);
          if (startTabPhysId !== undefined && startTabPhysId !== detachedPhysId) {
            clearOutstandingTakeoverReservationsForTab(tabId, startTabPhysId);
          }
          leaseTracker.clearTab(tabId);
          if (detachedPhysId) {
            deps.dialogCoordinator?.onPhysicalDetach(tabId, detachedPhysId, origin);
          } else {
            deps.dialogCoordinator?.clearDialogForTab?.(tabId, origin);
          }
          if (startTabPhysId !== undefined && startTabPhysId !== detachedPhysId) {
            deps.dialogCoordinator?.onPhysicalDetach(tabId, startTabPhysId, origin);
          }
          deps.lifecycleTracker?.onPhysicalDetach(tabId);
          emitPhysicalDetach(tabId, detachedPhysId);
          if (startTabPhysId !== undefined && startTabPhysId !== detachedPhysId) {
            emitPhysicalDetach(tabId, startTabPhysId);
          }
          recordLocalDetachCompleted(tabId, detachedGen, currentEpoch);
          if (startTabGen !== undefined && startTabGen !== detachedGen) {
            recordLocalDetachCompleted(tabId, startTabGen, currentEpoch);
          }
        }
        if (!cdp.isAttached(tabId)) {
          const remaining = deps.dialogCoordinator?.getActiveDialog?.(tabId);
          if (remaining && isPlaceholderPhysicalId(tabId, remaining.physicalAttachId)) {
            deps.dialogCoordinator?.onPhysicalDetach(tabId, remaining.physicalAttachId, origin);
          }
        }
        completeLocalDetachTokens();
      }
    }
    if (!wasReplaced) {
      maybeRetirePendingDiscontinuityOnTerminalDetach(tabId);
    }
    pruneAttachCancelEpochsIfNeeded();
    return !wasReplaced;
  };

  const onPhysicalDetach = (
    tabId: number,
    origin: DetachOrigin,
    _reason: string,
    expectedLogicalGen?: AttachmentGeneration,
  ): void => {
    if (origin === "browser") {
      bumpAttachCancelEpoch(tabId);
    }
    const state = tabs.get(tabId);
    const existingDeferred = deferredCleanups.get(tabId);
    const detachState = cdp.getDetachState?.(tabId);
    const transportGen = cdp.getAttachmentGeneration(tabId);
    const transportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const transportActive =
      cdp.isAttached(tabId) ||
      detachState === "detaching" ||
      detachState === "detach_failed";
    const provisionalRecoveryActive =
      expectedLogicalGen !== undefined &&
      transportActive &&
      transportGen === undefined &&
      transportPhysId === undefined &&
      (detachState === "detaching" ||
        detachState === "detach_failed" ||
        existingDeferred?.ownership === "provisional");
    const conflictingActiveTransport =
      provisionalRecoveryActive ||
      (expectedLogicalGen !== undefined &&
        transportActive &&
        ((transportGen !== undefined && transportGen !== expectedLogicalGen) ||
          (transportGen === undefined &&
            state?.logicalGeneration !== undefined &&
            state.logicalGeneration !== expectedLogicalGen)));
    if (conflictingActiveTransport) {
      if (
        existingDeferred?.ownership !== "provisional" &&
        existingDeferred?.expectedLogicalGeneration === expectedLogicalGen
      ) {
        deferredCleanups.delete(tabId);
        clearRetryTimerIfEmpty();
      }
      return;
    }

    if (
      state === undefined &&
      existingDeferred === undefined &&
      consumeRecentLocalDetach(tabId, expectedLogicalGen, cdp.getDetachEpoch?.(tabId))
    ) {
      return;
    }

    const activeColdSet = inFlightColdAdoptions.get(tabId);
    const displacedCachedGen = state?.logicalGeneration;
    const prevPhysId = state?.physicalAttachId;
    const cachedMatchesEvent =
      state !== undefined &&
      (expectedLogicalGen === undefined ||
        displacedCachedGen === undefined ||
        displacedCachedGen === expectedLogicalGen);
    const activeDetachToken = findMatchingActiveDetachToken(
      tabId,
      expectedLogicalGen,
      cachedMatchesEvent ? prevPhysId : undefined,
    );
    const targetDetachGen =
      expectedLogicalGen ?? activeDetachToken?.detachedGen ?? displacedCachedGen;
    const targetDetachPhysId =
      activeDetachToken?.detachedPhysId ?? (cachedMatchesEvent ? prevPhysId : undefined);
    const matchedColdAdoption =
      targetDetachGen !== undefined || targetDetachPhysId !== undefined
        ? findMatchingInFlightColdAdoption(tabId, targetDetachGen, targetDetachPhysId)
        : activeColdSet?.size === 1
          ? activeColdSet.values().next().value
          : undefined;
    const resolvedDetachPhysId = targetDetachPhysId ?? matchedColdAdoption?.physId;
    const compatibleDeferred = isDeferredEntryCompatibleWithTarget(
      existingDeferred,
      targetDetachGen,
      resolvedDetachPhysId,
    )
      ? existingDeferred
      : undefined;
    const deferredPhysId = compatibleDeferred?.expectedPhysicalAttachId;
    const activeDetachUnpublished =
      activeDetachToken?.ownership === "unpublished" ||
      activeDetachToken?.ownership === "provisional";
    const deferredUnpublished =
      compatibleDeferred?.ownership === "unpublished" ||
      compatibleDeferred?.ownership === "provisional";
    const pendingColdPrevGen = findPendingColdRestorePrevGen(tabId, targetDetachGen, true);
    const hasPendingColdRestore =
      (pendingColdRestorations.get(tabId)?.size ?? 0) > 0 &&
      (state === undefined || state.logicalGeneration !== targetDetachGen);
    const isUnpublishedDetach =
      activeDetachToken !== undefined
        ? activeDetachUnpublished
        : deferredUnpublished ||
          inFlightAttach.has(tabId) ||
          matchedColdAdoption !== undefined ||
          hasPendingColdRestore;
    const deferredPrevPersistedGen =
      matchedColdAdoption?.previousPersistedGen ??
      pendingColdPrevGen ??
      activeDetachToken?.previousPersistedGen ??
      compatibleDeferred?.previousPersistedGeneration;
    markTabCleanupCompleted(
      tabId,
      targetDetachGen,
      resolvedDetachPhysId ?? deferredPhysId,
      cachedMatchesEvent ? state : undefined,
    );
    if (!cachedMatchesEvent && state !== undefined) {
      markTabCleanupCompleted(tabId, displacedCachedGen, prevPhysId, state);
    }
    tabs.delete(tabId);
    phaseADeferredReconnectTabs.delete(tabId);
    clearOutstandingTakeoverReservationsForTab(tabId, resolvedDetachPhysId ?? prevPhysId);
    pruneAttachCancelEpochsIfNeeded();
    if (
      (compatibleDeferred !== undefined && compatibleDeferred.ownership !== "provisional") ||
      !transportActive
    ) {
      deferredCleanups.delete(tabId);
    }
    clearRetryTimerIfEmpty();

    if (prevPhysId !== undefined) {
      leaseTracker.clearTab(tabId);
      deps.dialogCoordinator?.onPhysicalDetach(tabId, prevPhysId, origin);
      deps.lifecycleTracker?.onPhysicalDetach(tabId);
      emitPhysicalDetach(tabId, prevPhysId);
    } else if (!isUnpublishedDetach) {
      leaseTracker.clearTab(tabId);
      if (resolvedDetachPhysId !== undefined) {
        deps.dialogCoordinator?.onPhysicalDetach(tabId, resolvedDetachPhysId, origin);
      } else {
        deps.dialogCoordinator?.clearDialogForTab?.(tabId, origin);
      }
      deps.lifecycleTracker?.onPhysicalDetach(tabId);
      emitPhysicalDetach(tabId, resolvedDetachPhysId);
    }

    const inFlightAttachEntry = inFlightAttach.get(tabId);
    const inFlightAttachPhysId = inFlightAttachEntry?.physicalAttachId;
    const unpublishedPhysId =
      activeDetachToken?.detachedPhysId ??
      matchedColdAdoption?.physId ??
      (compatibleDeferred?.ownership === "unpublished"
        ? compatibleDeferred.expectedPhysicalAttachId
        : undefined) ??
      inFlightAttachPhysId;

    const remainingDialogAfterDetach = deps.dialogCoordinator?.getActiveDialog?.(tabId);
    const hasPendingReplacementAttach =
      inFlightAttachEntry !== undefined ||
      (pendingColdRestorations.get(tabId)?.size ?? 0) > 0 ||
      cdp.getInFlightAttachTabs?.().includes(tabId) === true;
    const remPhys = remainingDialogAfterDetach?.physicalAttachId;
    const pendingEpoch =
      remPhys !== undefined ? parsePendingPlaceholderEpoch(tabId, remPhys) : undefined;
    const preservePendingPlaceholder =
      expectedLogicalGen !== undefined &&
      state?.logicalGeneration !== undefined &&
      expectedLogicalGen === state.logicalGeneration &&
      hasPendingReplacementAttach &&
      prevPhysId !== undefined &&
      prevPhysId !== inFlightAttachPhysId &&
      remPhys !== undefined &&
      isPendingPlaceholderPhysicalId(tabId, remPhys) &&
      (pendingEpoch === undefined || cdp.getDetachEpoch?.(tabId) === pendingEpoch);

    if (prevPhysId === undefined && deferredPrevPersistedGen !== undefined) {
      deps.dialogCoordinator?.clearDialogForTab?.(tabId, origin);
    }
    if (unpublishedPhysId !== prevPhysId && !preservePendingPlaceholder) {
      retireLiveDialogForUnpublishedTarget(tabId, origin, unpublishedPhysId, targetDetachGen);
    }
    if (!transportActive) {
      const remainingDialog = deps.dialogCoordinator?.getActiveDialog?.(tabId);
      if (
        remainingDialog &&
        !preservePendingPlaceholder &&
        ((prevPhysId !== undefined && remainingDialog.physicalAttachId !== prevPhysId) ||
          isPlaceholderPhysicalId(tabId, remainingDialog.physicalAttachId))
      ) {
        deps.dialogCoordinator?.onPhysicalDetach(tabId, remainingDialog.physicalAttachId, origin);
      }
    }

    if (
      displacedCachedGen !== undefined &&
      displacedCachedGen !== expectedLogicalGen &&
      !isTransportOwnedByGen(tabId, displacedCachedGen)
    ) {
      void clearPersistedGeneration(tabId, displacedCachedGen).catch(() => undefined);
    }
    if (
      deferredPrevPersistedGen !== undefined &&
      deferredPrevPersistedGen !== expectedLogicalGen &&
      deferredPrevPersistedGen !== displacedCachedGen &&
      !isTransportOwnedByGen(tabId, deferredPrevPersistedGen)
    ) {
      void clearPersistedGeneration(tabId, deferredPrevPersistedGen).catch(() => undefined);
    }
    maybeRetirePendingDiscontinuityOnTerminalDetach(tabId);
  };

  const markUnprepared = (tabId: number): void => {
    const state = tabs.get(tabId);
    if (state) {
      state.preparedForPhysicalAttachId = undefined;
      if (state.readiness === "fully_prepared") {
        state.readiness =
          state.physicalAttachId &&
          state.dialogObservableForPhysicalAttachId === state.physicalAttachId
            ? "dialog_observable"
            : state.physicalAttachId
              ? "physically_attached"
              : "detached";
      }
    }
    deps.targetResolver?.markUnprepared?.(tabId);
  };

  // Keep coordinator state synchronized with transport detach & overflow events.
  const unsubscribeDetach = cdp.onDetach((event) => {
    if (event.tabId !== undefined) {
      onPhysicalDetach(
        event.tabId,
        event.detachOrigin,
        event.reason,
        event.attachmentGeneration,
      );
    }
  });

  const unsubscribeOverflow = cdp.onBufferOverflow?.((tabId) => {
    if (tabId !== undefined) {
      markUnprepared(tabId);
      return;
    }
    for (const id of tabs.keys()) {
      markUnprepared(id);
    }
  });

  // Passive read-only getters (NEVER call attach — keeps browser_status passive).
  const getReadiness = (tabId: number): AttachmentReadiness => {
    const detachState = cdp.getDetachState?.(tabId);
    if (detachState === "detaching" || detachState === "detach_failed") {
      return detachState;
    }
    return tabs.get(tabId)?.readiness ?? "detached";
  };

  const getPhysicalAttachId = (tabId: number): PhysicalAttachmentId | undefined => {
    const state = tabs.get(tabId);
    const transportPhysId = cdp.getPhysicalAttachId?.(tabId);
    if (transportPhysId !== undefined) {
      return state?.physicalAttachId ?? transportPhysId;
    }
    const transportGen = cdp.getAttachmentGeneration(tabId);
    if (
      transportGen !== undefined &&
      state?.logicalGeneration !== undefined &&
      state.logicalGeneration !== transportGen
    ) {
      return undefined;
    }
    return state?.physicalAttachId;
  };

  const getAttachmentGeneration = (tabId: number): AttachmentGeneration | undefined => {
    return tabs.get(tabId)?.logicalGeneration ?? cdp.getAttachmentGeneration(tabId);
  };

  const clearDisplacedGenerations = async (params: {
    tabId: number;
    primaryGen: AttachmentGeneration | undefined;
    startTabGen: AttachmentGeneration | undefined;
    prevPersistedGen: AttachmentGeneration | undefined;
    wasReplaced: boolean;
    clearPrimary: boolean;
  }): Promise<void> => {
    const { tabId, primaryGen, startTabGen, prevPersistedGen, wasReplaced, clearPrimary } = params;
    if (clearPrimary && primaryGen !== undefined && !isTransportOwnedByGen(tabId, primaryGen)) {
      await clearPersistedGeneration(tabId, primaryGen);
    }
    if (
      !wasReplaced &&
      startTabGen !== undefined &&
      startTabGen !== primaryGen &&
      !isTransportOwnedByGen(tabId, startTabGen)
    ) {
      await clearPersistedGeneration(tabId, startTabGen);
    }
    if (
      !wasReplaced &&
      prevPersistedGen !== undefined &&
      prevPersistedGen !== primaryGen &&
      prevPersistedGen !== startTabGen &&
      !isTransportOwnedByGen(tabId, prevPersistedGen)
    ) {
      await clearPersistedGeneration(tabId, prevPersistedGen);
    }
  };

  const retireDisplacedPublishedBeforeReplace = (
    tabId: number,
    newPhysicalAttachId: PhysicalAttachmentId,
    options: { preservePersistedIfNoActiveDialog: boolean; skipDialogDetach?: boolean },
  ): void => {
    const prevState = tabs.get(tabId);
    const prevPhysId = prevState?.physicalAttachId;
    if (prevPhysId === undefined || prevPhysId === newPhysicalAttachId) {
      return;
    }
    tabs.delete(tabId);
    markTabCleanupCompleted(tabId, prevState?.logicalGeneration, prevPhysId, prevState);
    if (
      !options.skipDialogDetach &&
      (!options.preservePersistedIfNoActiveDialog ||
        Boolean(deps.dialogCoordinator?.hasActiveDialog(tabId)))
    ) {
      deps.dialogCoordinator?.onPhysicalDetach(tabId, prevPhysId, "browser");
    }
    deps.lifecycleTracker?.onPhysicalDetach(tabId);
    emitPhysicalDetach(tabId, prevPhysId);
  };

  const rollbackUnpublishedTarget = async (
    tabId: number,
    reason: string,
    gen: AttachmentGeneration,
    detachedPhysId?: PhysicalAttachmentId,
    previousPersistedGeneration?: AttachmentGeneration,
  ): Promise<boolean> => {
    const snapshot = buildDetachSnapshot(
      tabId,
      gen,
      detachedPhysId,
      "unpublished",
      previousPersistedGeneration,
    );
    const clearPersistedDialog = previousPersistedGeneration !== undefined;
    try {
      const liveTransportGen = cdp.getAttachmentGeneration(tabId);
      const liveTransportPhysId = cdp.getPhysicalAttachId?.(tabId);
      const curDetachState = cdp.getDetachState?.(tabId);
      const genMismatches = liveTransportGen !== gen;
      const physMismatches =
        detachedPhysId !== undefined &&
        liveTransportPhysId !== undefined &&
        liveTransportPhysId !== detachedPhysId;
      if (genMismatches || physMismatches) {
        if (
          physMismatches &&
          liveTransportGen === gen &&
          (cdp.isAttached(tabId) ||
            curDetachState === "detaching" ||
            curDetachState === "detach_failed")
        ) {
          return false;
        }
        if (isAttachmentStillUnresolvedOrAttached(tabId, gen, detachedPhysId)) {
          return false;
        }
        const notReplaced = finalizeConfirmedLocalDetach(tabId, "programmatic", snapshot, {
          ownership: "unpublished",
          clearPersistedDialog,
        });
        if (!notReplaced) {
          retireLiveDialogForUnpublishedTarget(tabId, "browser", detachedPhysId, gen);
        }
        await clearDisplacedGenerations({
          tabId,
          primaryGen: gen,
          startTabGen: snapshot.startTabGen,
          prevPersistedGen: previousPersistedGeneration,
          wasReplaced: !notReplaced,
          clearPrimary: false,
        });
        return true;
      }
      try {
        await cdp.detach(tabId, gen);
        if (isAttachmentStillUnresolvedOrAttached(tabId, gen, detachedPhysId)) {
          return false;
        }
        const notReplaced = finalizeConfirmedLocalDetach(tabId, "programmatic", snapshot, {
          ownership: "unpublished",
          clearPersistedDialog,
        });
        if (!notReplaced) {
          retireLiveDialogForUnpublishedTarget(tabId, "browser", detachedPhysId, gen);
        }
        await clearDisplacedGenerations({
          tabId,
          primaryGen: gen,
          startTabGen: snapshot.startTabGen,
          prevPersistedGen: previousPersistedGeneration,
          wasReplaced: !notReplaced,
          clearPrimary: false,
        });
        if (isTransportOwnedByGen(tabId, gen)) {
          return false;
        }
        return true;
      } catch {
        const catchObsolete = isDeferredDetachObsolete({
          tabId,
          reason,
          ownership: "unpublished",
          expectedLogicalGeneration: gen,
          expectedPhysicalAttachId: detachedPhysId,
          previousPersistedGeneration,
          attempts: 0,
          nextRetryAtMs: 0,
        });
        if (!catchObsolete) {
          enqueueDeferredDetach(
            tabId,
            reason,
            {
              expectedLogicalGeneration: gen,
              expectedPhysicalAttachId: detachedPhysId,
              previousPersistedGeneration,
              origin: "programmatic",
            },
            "unpublished",
          );
        }
        return false;
      }
    } finally {
      releaseDetachSnapshot(tabId, snapshot);
    }
  };

  const executeUnpublishedRollback = async (
    tabId: number,
    reason: string,
    gen: AttachmentGeneration,
    physId: PhysicalAttachmentId | undefined,
    clearGenOnDetach: boolean,
  ): Promise<void> => {
    const detached = await rollbackUnpublishedTarget(tabId, reason, gen, physId);
    if (detached) {
      if (clearGenOnDetach) {
        await clearPersistedGeneration(tabId, gen);
      }
    } else {
      retireLiveDialogForUnpublishedTarget(tabId, "browser", physId, gen);
    }
  };

  const attachOnly = async (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }> => {
    if (signal.aborted) {
      throw createAbortError(signal);
    }
    if (cdp.isUserDetached?.(tabId)) {
      throw new PolicyError(
        makeProtocolError(
          "DEBUGGER_DETACHED_BY_USER",
          `Debugger was detached by user on tab ${tabId}.`,
          "not_started",
          false,
        ),
      );
    }

    const detachState = cdp.getDetachState?.(tabId);
    if (detachState === "detaching" || detachState === "detach_failed") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Tab ${tabId} is ${detachState}; attach refused.`,
          "not_started",
          false,
        ),
      );
    }

    if (deps.isPaused?.()) {
      throw new PolicyError(
        makeProtocolError(
          "PAUSED_BY_USER",
          `Extension is paused; attach refused for tab ${tabId}.`,
          "not_started",
          false,
        ),
      );
    }

    let entry = inFlightAttach.get(tabId);
    if (!entry) {
      const existing = tabs.get(tabId);
      if (
        existing !== undefined &&
        existing.physicalAttachId !== undefined &&
        existing.logicalGeneration !== undefined &&
        existing.readiness !== "detached" &&
        cdp.isAttached(tabId) &&
        cdp.getAttachmentGeneration(tabId) === existing.logicalGeneration &&
        (!cdp.getPhysicalAttachId || cdp.getPhysicalAttachId(tabId) === existing.physicalAttachId)
      ) {
        const capturedPhysId = existing.physicalAttachId;
        const capturedGen = existing.logicalGeneration;
        if (
          existing.pendingDialogAdoptionPrevGen !== undefined &&
          !deps.dialogCoordinator?.hasActiveDialog(tabId)
        ) {
          const adoptP = runOrJoinPendingDialogAdoption(
            tabId,
            existing,
            capturedPhysId,
            capturedGen,
            deps.policy.getLeaseForTab?.(tabId) ?? lease,
          );
          await raceWithSignal(adoptP.catch(() => undefined), signal);
          const liveLeaseAfter = deps.policy.getLeaseForTab?.(tabId);
          const leaseExpiredAfter =
            liveLeaseAfter?.graceExpiresAtMs !== undefined &&
            now() > liveLeaseAfter.graceExpiresAtMs;
          const leaseStillValid =
            !deps.policy.getLeaseForTab ||
            (liveLeaseAfter !== undefined &&
              !leaseExpiredAfter &&
              liveLeaseAfter.session === lease.session &&
              liveLeaseAfter.leaseGeneration === lease.leaseGeneration &&
              liveLeaseAfter.ownerConnectionId === lease.ownerConnectionId &&
              liveLeaseAfter.attachmentGeneration === capturedGen);
          if (
            !isSameLiveAttachment(tabId, existing, capturedPhysId, capturedGen) ||
            !leaseStillValid
          ) {
            throw new PolicyError(
              makeProtocolError(
                "STALE_ELEMENT_REF",
                "Debugger attachment changed while adopting persisted dialog.",
                "not_started",
                true,
              ),
            );
          }
        }
        return {
          physicalAttachId: capturedPhysId,
          attachmentGeneration: capturedGen,
        };
      }
      const subscribers = new Set<symbol>();
      const entryRef: { current?: InFlightAttachEntry } = {};

      const readMatchingLiveLease = (): LeaseRecord | undefined => {
        if (!deps.policy.getLeaseForTab) return undefined;
        const liveLease = deps.policy.getLeaseForTab(tabId);
        if (!liveLease) return undefined;
        if (liveLease.graceExpiresAtMs !== undefined && now() > liveLease.graceExpiresAtMs) {
          return undefined;
        }
        if (
          liveLease.session !== lease.session ||
          liveLease.leaseGeneration !== lease.leaseGeneration ||
          liveLease.ownerConnectionId !== lease.ownerConnectionId
        ) {
          return undefined;
        }
        return liveLease;
      };

      const sharedPromise = (async () => {
        if (!hasTwoStepRestore && (pendingColdRestorationPromises.get(tabId)?.size ?? 0) > 0) {
          const startAttachCancelEpoch = attachCancelEpochByTab.get(tabId) ?? 0;
          const startDetachEpoch = cdp.getDetachEpoch?.(tabId);
          await Promise.allSettled(Array.from(pendingColdRestorationPromises.get(tabId)!));
          if (
            (attachCancelEpochByTab.get(tabId) ?? 0) !== startAttachCancelEpoch ||
            (startDetachEpoch !== undefined && cdp.getDetachEpoch?.(tabId) !== startDetachEpoch) ||
            cdp.isUserDetached?.(tabId)
          ) {
            throw new PolicyError(
              makeProtocolError(
                "CANCELLED",
                `Attachment cancelled while waiting on cold restoration for tab ${tabId}.`,
                "not_started",
                false,
              ),
            );
          }
          if (deps.isPaused?.()) {
            throw new PolicyError(
              makeProtocolError(
                "PAUSED_BY_USER",
                `Extension paused while waiting on cold restoration for tab ${tabId}.`,
                "not_started",
                false,
              ),
            );
          }
          if (subscribers.size === 0 && leaseTracker.countOtherUsers(tabId, EMPTY_EXCLUDE_SET) === 0) {
            throw new PolicyError(
              makeProtocolError(
                "CANCELLED",
                `All callers aborted while waiting on cold restoration for tab ${tabId}.`,
                "not_started",
                false,
              ),
            );
          }
          if (deps.policy.getLeaseForTab && !readMatchingLiveLease()) {
            throw new PolicyError(
              makeProtocolError(
                "TAB_NOT_CONTROLLED",
                `Lease lost while waiting on cold restoration for tab ${tabId}.`,
                "not_started",
                false,
              ),
            );
          }
        }
        const existingAtAttachStart = tabs.get(tabId);
        const existingPhysAtAttachStart = existingAtAttachStart?.physicalAttachId;
        const existingGenAtAttachStart = existingAtAttachStart?.logicalGeneration;
        const detachEpochBeforeCdp = cdp.getDetachEpoch?.(tabId);
        const coldContinuityAtStart = inspectColdContinuityForTab(tabId);
        const overlappingColdPrevGenAtStart = coldContinuityAtStart.continuityPrevGen;
        const overlappingColdDiscontinuousAtStart = coldContinuityAtStart.hasDiscontinuousCold;
        let overlappingColdPhysAtStart: PhysicalAttachmentId | undefined;
        let overlappingColdGenAtStart: AttachmentGeneration | undefined;
        const coldSetAtStart = inFlightColdAdoptions.get(tabId);
        if (coldSetAtStart) {
          for (const rec of coldSetAtStart) {
            if (rec.physId !== undefined) {
              overlappingColdPhysAtStart = rec.physId;
              overlappingColdGenAtStart = rec.gen;
              break;
            }
          }
        }
        let gen: AttachmentGeneration;
        try {
          gen = await cdp.attach(tabId);
        } catch (err) {
          if (!cdp.isAttached(tabId)) {
            retireLiveDialogForUnpublishedTarget(tabId, "programmatic", undefined);
          } else {
            // Retire only the failed replacement attach's own `:pending:<epoch>` placeholder
            // while leaving an already-attached cold restoration P2 intact.
            const liveDialog = deps.dialogCoordinator?.getActiveDialog?.(tabId);
            if (liveDialog && isPendingPlaceholderPhysicalId(tabId, liveDialog.physicalAttachId)) {
              deps.dialogCoordinator?.onPhysicalDetach(tabId, liveDialog.physicalAttachId, "programmatic");
            }
          }
          if (
            cdp.getDetachState?.(tabId) === "detach_failed" &&
            !cdp.isAttached(tabId) &&
            cdp.getAttachmentGeneration(tabId) === undefined &&
            cdp.getPhysicalAttachId?.(tabId) === undefined
          ) {
            enqueueDeferredDetach(
              tabId,
              "failed_pending_attach_cleanup",
              { origin: "programmatic" },
              "provisional",
            );
          }
          throw err;
        }
        clearRecentLocalDetachesForTab(tabId);
        const transportPhysicalAttachId = cdp.getPhysicalAttachId?.(tabId);
        const existingBeforePublish = tabs.get(tabId);
        const detachEpochUnchanged =
          detachEpochBeforeCdp === undefined ||
          cdp.getDetachEpoch?.(tabId) === detachEpochBeforeCdp;
        const samePhysicalNoGetter =
          !transportPhysicalAttachId &&
          existingBeforePublish?.physicalAttachId !== undefined &&
          existingBeforePublish.readiness !== "detached" &&
          detachEpochUnchanged &&
          (existingBeforePublish.logicalGeneration === gen ||
            existingBeforePublish.physicalAttachId !== existingPhysAtAttachStart ||
            existingBeforePublish.logicalGeneration !== existingGenAtAttachStart);
        const matchingColdNoGetter =
          !transportPhysicalAttachId && detachEpochUnchanged && !samePhysicalNoGetter
            ? findMatchingInFlightColdAdoption(tabId, gen, undefined)
            : undefined;
        let physicalAttachId =
          transportPhysicalAttachId ??
          (samePhysicalNoGetter
            ? existingBeforePublish!.physicalAttachId!
            : (matchingColdNoGetter?.physId ?? generatePhysicalAttachId()));
        if (entryRef.current) {
          entryRef.current.physicalAttachId = physicalAttachId;
          entryRef.current.logicalGeneration = gen;
        }
        const rollbackOrDeferUnpublishedAttach = async (
          reason: string,
          options: { allowDeferToTakeover: boolean; clearGenOnDetach: boolean },
        ): Promise<void> => {
          if (
            options.allowDeferToTakeover &&
            deferRollbackToLiveTakeoverIfOwned(
              tabId,
              reason,
              gen,
              transportPhysicalAttachId,
              options.clearGenOnDetach,
              entryRef.current,
            )
          ) {
            return;
          }
          await executeUnpublishedRollback(
            tabId,
            reason,
            gen,
            transportPhysicalAttachId,
            options.clearGenOnDetach,
          );
        };
        if (deps.isPaused?.()) {
          await rollbackOrDeferUnpublishedAttach("paused_during_attach", {
            allowDeferToTakeover: false,
            clearGenOnDetach: false,
          });
          throw new PolicyError(
            makeProtocolError(
              "PAUSED_BY_USER",
              `Extension paused while attaching tab ${tabId}.`,
              "not_started",
              false,
            ),
          );
        }
        if (subscribers.size === 0 && leaseTracker.countOtherUsers(tabId, EMPTY_EXCLUDE_SET) === 0) {
          await rollbackOrDeferUnpublishedAttach("attach_aborted_all_callers", {
            allowDeferToTakeover: true,
            clearGenOnDetach: false,
          });
          throw new PolicyError(
            makeProtocolError(
              "CANCELLED",
              `All callers aborted while attaching tab ${tabId}.`,
              "not_started",
              false,
            ),
          );
        }

        // Verify live lease still matches before persisting `gen`; never delete
        // `deferredGenClears` until durable persistence of `gen` succeeds.
        let expectedAttGen: AttachmentGeneration | undefined = lease.attachmentGeneration;
        if (deps.policy.getLeaseForTab) {
          const liveLease = readMatchingLiveLease();
          if (!liveLease) {
            await rollbackOrDeferUnpublishedAttach("attach_lease_lost", {
              allowDeferToTakeover: true,
              clearGenOnDetach: false,
            });
            throw new PolicyError(
              makeProtocolError(
                "TAB_NOT_CONTROLLED",
                `Lease lost while attaching tab ${tabId}.`,
                "not_started",
                false,
              ),
            );
          }
          expectedAttGen = liveLease.attachmentGeneration;
        }

        const continuityState = {
          latchedPhysicalSwap: false,
          latchedOverlappingColdPrevGen: undefined as AttachmentGeneration | undefined,
          latchedSamePhysicalContinuity: false,
          latchedCandidatePrevGens: new Set<AttachmentGeneration>(),
        };
        if (
          overlappingColdDiscontinuousAtStart ||
          (overlappingColdPhysAtStart !== undefined &&
            overlappingColdPhysAtStart !== physicalAttachId &&
            (expectedAttGen === gen || overlappingColdGenAtStart === gen))
        ) {
          continuityState.latchedPhysicalSwap = true;
        }

        const computeReplacementContinuity = (
          expectedLeaseGen: AttachmentGeneration | undefined,
        ): {
          readonly overlappingColdPrevGen: AttachmentGeneration | undefined;
          readonly hasContinuity: boolean;
          readonly candidatePrevGens: AttachmentGeneration[];
        } => {
          if (continuityState.latchedPhysicalSwap) {
            return {
              overlappingColdPrevGen: undefined,
              hasContinuity: false,
              candidatePrevGens: [],
            };
          }
          const curTab = tabs.get(tabId);
          const matchingColdForGen = findMatchingInFlightColdAdoption(tabId, gen, undefined);
          let coldSwapByGen =
            overlappingColdGenAtStart === gen &&
            overlappingColdPhysAtStart !== undefined &&
            overlappingColdPhysAtStart !== physicalAttachId;
          if (!coldSwapByGen) {
            const coldSetNow = inFlightColdAdoptions.get(tabId);
            if (coldSetNow) {
              for (const rec of coldSetNow) {
                if (rec.gen === gen && rec.physId !== physicalAttachId) {
                  coldSwapByGen = true;
                  break;
                }
              }
            }
          }
          const isPhysicalSwapSameGen =
            expectedLeaseGen === gen &&
            ((existingBeforePublish !== undefined &&
              existingBeforePublish.readiness !== "detached" &&
              existingBeforePublish.physicalAttachId !== undefined &&
              existingBeforePublish.physicalAttachId !== physicalAttachId &&
              existingBeforePublish.logicalGeneration === gen) ||
              (curTab !== undefined &&
                curTab.readiness !== "detached" &&
                curTab.physicalAttachId !== undefined &&
                curTab.physicalAttachId !== physicalAttachId &&
                curTab.logicalGeneration === gen) ||
              (matchingColdForGen?.physId !== undefined &&
                matchingColdForGen.physId !== physicalAttachId));
          const coldContinuityNow = inspectColdContinuityForTab(tabId);
          const hasPendingDiscontinuityForGen = pendingDiscontinuityGenByTab.get(tabId) === gen;
          const hasPendingDiscontinuityForLease =
            expectedLeaseGen !== undefined &&
            pendingDiscontinuityGenByTab.get(tabId) === expectedLeaseGen;
          const isPhysicalSwap =
            coldSwapByGen ||
            isPhysicalSwapSameGen ||
            hasPendingDiscontinuityForGen ||
            hasPendingDiscontinuityForLease ||
            overlappingColdDiscontinuousAtStart ||
            coldContinuityNow.hasDiscontinuousCold;
          if (isPhysicalSwap) {
            continuityState.latchedPhysicalSwap = true;
            continuityState.latchedOverlappingColdPrevGen = undefined;
            continuityState.latchedSamePhysicalContinuity = false;
            continuityState.latchedCandidatePrevGens.clear();
            return {
              overlappingColdPrevGen: undefined,
              hasContinuity: false,
              candidatePrevGens: [],
            };
          }
          const curSamePhysicalContinuity =
            continuityState.latchedSamePhysicalContinuity ||
            (existingBeforePublish !== undefined &&
              existingBeforePublish.readiness !== "detached" &&
              existingBeforePublish.physicalAttachId === physicalAttachId &&
              (existingBeforePublish.logicalGeneration !== gen ||
                existingBeforePublish.pendingDialogAdoptionPrevGen !== undefined)) ||
            (curTab !== undefined &&
              curTab.readiness !== "detached" &&
              curTab.physicalAttachId === physicalAttachId &&
              (curTab.logicalGeneration !== gen ||
                curTab.pendingDialogAdoptionPrevGen !== undefined));
          const curOverlappingColdPrevGen =
            coldContinuityNow.continuityPrevGen ??
            continuityState.latchedOverlappingColdPrevGen ??
            overlappingColdPrevGenAtStart ??
            (curSamePhysicalContinuity
              ? (curTab?.pendingDialogAdoptionPrevGen ??
                existingBeforePublish?.pendingDialogAdoptionPrevGen)
              : undefined);
          if (curOverlappingColdPrevGen !== undefined) {
            continuityState.latchedOverlappingColdPrevGen = curOverlappingColdPrevGen;
          }
          if (curSamePhysicalContinuity) {
            continuityState.latchedSamePhysicalContinuity = true;
          }
          const hasContinuity = curOverlappingColdPrevGen !== undefined || curSamePhysicalContinuity;
          if (hasContinuity) {
            for (const cand of [
              curOverlappingColdPrevGen,
              curTab?.logicalGeneration,
              existingBeforePublish?.logicalGeneration,
              expectedLeaseGen,
            ]) {
              if (cand !== undefined && cand !== gen) {
                continuityState.latchedCandidatePrevGens.add(cand);
              }
            }
          }
          return {
            overlappingColdPrevGen: curOverlappingColdPrevGen,
            hasContinuity,
            candidatePrevGens: hasContinuity
              ? Array.from(continuityState.latchedCandidatePrevGens)
              : [],
          };
        };

        let preparedReplacementTransition = false;
        const abortPreparedReplacement = (): void => {
          if (preparedReplacementTransition) {
            preparedReplacementTransition = false;
            deps.dialogCoordinator?.abortReplacementDialogTransition?.(tabId, gen);
          }
        };

        const liveDialogBeforePersist = deps.dialogCoordinator?.getActiveDialog?.(tabId);
        const hasProvisionalLiveDialog =
          liveDialogBeforePersist !== undefined &&
          isPendingPlaceholderPhysicalId(tabId, liveDialogBeforePersist.physicalAttachId);
        const prePersistContinuity = computeReplacementContinuity(expectedAttGen);
        if (
          (prePersistContinuity.hasContinuity || hasProvisionalLiveDialog) &&
          expectedAttGen !== gen &&
          deps.dialogCoordinator?.prepareReplacementDialogTransition
        ) {
          try {
            await deps.dialogCoordinator.prepareReplacementDialogTransition(
              tabId,
              physicalAttachId,
              prePersistContinuity.candidatePrevGens,
              expectedAttGen,
              gen,
            );
            preparedReplacementTransition = true;
          } catch (err) {
            await rollbackOrDeferUnpublishedAttach("attach_dialog_prep_failed", {
              allowDeferToTakeover: true,
              clearGenOnDetach: false,
            });
            throw err;
          }
        }

        let persistedOk: boolean;
        try {
          persistedOk = await deps.policy.updateAttachmentGenerationIfMatches(
            tabId,
            expectedAttGen,
            gen,
          );
          if (!persistedOk && deps.policy.getLeaseForTab) {
            const afterLease = readMatchingLiveLease();
            if (afterLease && afterLease.attachmentGeneration !== expectedAttGen) {
              const retryContinuity = computeReplacementContinuity(afterLease.attachmentGeneration);
              const liveDialogBeforeRetry = deps.dialogCoordinator?.getActiveDialog?.(tabId);
              const hasProvisionalBeforeRetry =
                liveDialogBeforeRetry !== undefined &&
                isPendingPlaceholderPhysicalId(tabId, liveDialogBeforeRetry.physicalAttachId);
              if (
                (retryContinuity.hasContinuity || hasProvisionalBeforeRetry) &&
                afterLease.attachmentGeneration !== gen &&
                deps.dialogCoordinator?.prepareReplacementDialogTransition
              ) {
                await deps.dialogCoordinator.prepareReplacementDialogTransition(
                  tabId,
                  physicalAttachId,
                  retryContinuity.candidatePrevGens,
                  afterLease.attachmentGeneration,
                  gen,
                );
                preparedReplacementTransition = true;
              }
              persistedOk = await deps.policy.updateAttachmentGenerationIfMatches(
                tabId,
                afterLease.attachmentGeneration,
                gen,
              );
              if (persistedOk) {
                expectedAttGen = afterLease.attachmentGeneration;
              }
            }
          }
        } catch (err) {
          abortPreparedReplacement();
          await rollbackOrDeferUnpublishedAttach("attach_persist_failed", {
            allowDeferToTakeover: true,
            clearGenOnDetach: false,
          });
          throw err;
        }

        if (!persistedOk && deps.policy.getLeaseForTab) {
          abortPreparedReplacement();
          await rollbackOrDeferUnpublishedAttach("attach_lease_mismatch", {
            allowDeferToTakeover: true,
            clearGenOnDetach: false,
          });
          throw new PolicyError(
            makeProtocolError(
              "TAB_LEASE_CONFLICT",
              `Lease changed while persisting attachment generation on tab ${tabId}.`,
              "not_started",
              false,
            ),
          );
        }

        // Synchronous post-await check: zero microtask gap on the passing path.
        const checkPostPersistAttachSync = (
          stage: "persist" | "invalidation",
        ): (() => Promise<never>) | null => {
          if (
            !cdp.isAttached(tabId) ||
            cdp.getAttachmentGeneration(tabId) !== gen ||
            (cdp.getPhysicalAttachId && cdp.getPhysicalAttachId(tabId) !== physicalAttachId)
          ) {
            return async () => {
              abortPreparedReplacement();
              const postDetachState = cdp.getDetachState?.(tabId);
              const confirmedDetached =
                !cdp.isAttached(tabId) &&
                postDetachState !== "detaching" &&
                postDetachState !== "detach_failed";
              if (confirmedDetached) {
                clearOutstandingTakeoverReservationsForTab(
                  tabId,
                  transportPhysicalAttachId ?? physicalAttachId,
                );
                if (tabs.has(tabId) || deferredCleanups.has(tabId)) {
                  const postSnapshot = buildDetachSnapshot(
                    tabId,
                    gen,
                    transportPhysicalAttachId,
                    "unpublished",
                    undefined,
                  );
                  try {
                    finalizeConfirmedLocalDetach(tabId, "programmatic", postSnapshot, {
                      ownership: "unpublished",
                    });
                  } finally {
                    releaseDetachSnapshot(tabId, postSnapshot);
                  }
                } else {
                  retireLiveDialogForUnpublishedTarget(
                    tabId,
                    "browser",
                    transportPhysicalAttachId,
                    gen,
                  );
                }
                await clearPersistedGeneration(tabId, gen);
              } else {
                const liveTransportPhysNow = cdp.getPhysicalAttachId?.(tabId);
                if (
                  liveTransportPhysNow !== undefined &&
                  liveTransportPhysNow !== physicalAttachId
                ) {
                  clearOutstandingTakeoverReservationsForTab(
                    tabId,
                    transportPhysicalAttachId ?? physicalAttachId,
                  );
                }
                if (
                  cdp.isAttached(tabId) &&
                  cdp.getAttachmentGeneration(tabId) === gen &&
                  liveTransportPhysNow !== undefined &&
                  liveTransportPhysNow !== physicalAttachId
                ) {
                  pendingDiscontinuityGenByTab.set(tabId, gen);
                }
                retireLiveDialogForUnpublishedTarget(
                  tabId,
                  "browser",
                  transportPhysicalAttachId,
                  gen,
                );
              }
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  stage === "persist"
                    ? "Debugger attachment changed or detached while persisting generation."
                    : "Debugger attachment changed while invalidating displaced dialog.",
                  "not_started",
                  true,
                ),
              );
            };
          }
          if (deps.isPaused?.()) {
            return async () => {
              abortPreparedReplacement();
              await rollbackOrDeferUnpublishedAttach(
                stage === "persist" ? "paused_after_attach_persist" : "paused_during_attach",
                { allowDeferToTakeover: false, clearGenOnDetach: true },
              );
              throw new PolicyError(
                makeProtocolError(
                  "PAUSED_BY_USER",
                  stage === "persist"
                    ? `Extension paused while persisting attachment on tab ${tabId}.`
                    : `Extension paused while attaching tab ${tabId}.`,
                  "not_started",
                  false,
                ),
              );
            };
          }
          if (
            subscribers.size === 0 &&
            leaseTracker.countOtherUsers(tabId, EMPTY_EXCLUDE_SET) === 0
          ) {
            return async () => {
              abortPreparedReplacement();
              await rollbackOrDeferUnpublishedAttach(
                stage === "persist"
                  ? "attach_aborted_after_persist"
                  : "attach_aborted_all_callers",
                { allowDeferToTakeover: true, clearGenOnDetach: true },
              );
              throw new PolicyError(
                makeProtocolError(
                  "CANCELLED",
                  stage === "persist"
                    ? `All callers aborted while persisting attachment on tab ${tabId}.`
                    : `All callers aborted while attaching tab ${tabId}.`,
                  "not_started",
                  false,
                ),
              );
            };
          }
          if (deps.policy.getLeaseForTab) {
            const liveLease = readMatchingLiveLease();
            if (!liveLease || liveLease.attachmentGeneration !== gen) {
              return async () => {
                abortPreparedReplacement();
                await rollbackOrDeferUnpublishedAttach(
                  stage === "persist" ? "attach_lease_lost_after_persist" : "attach_lease_lost",
                  { allowDeferToTakeover: true, clearGenOnDetach: true },
                );
                throw new PolicyError(
                  makeProtocolError(
                    "TAB_NOT_CONTROLLED",
                    stage === "persist"
                      ? `Lease lost while persisting attachment on tab ${tabId}.`
                      : `Lease lost while attaching tab ${tabId}.`,
                    "not_started",
                    false,
                  ),
                );
              };
            }
          }
          return null;
        };

        const persistFailure = checkPostPersistAttachSync("persist");
        if (persistFailure !== null) {
          return await persistFailure();
        }

        if (!transportPhysicalAttachId && detachEpochUnchanged) {
          const liveTabNow = tabs.get(tabId);
          if (
            liveTabNow !== undefined &&
            liveTabNow.readiness !== "detached" &&
            liveTabNow.physicalAttachId !== undefined &&
            liveTabNow.logicalGeneration === gen &&
            liveTabNow.physicalAttachId !== physicalAttachId
          ) {
            physicalAttachId = liveTabNow.physicalAttachId;
            if (entryRef.current) {
              entryRef.current.physicalAttachId = physicalAttachId;
            }
          }
        }
        const publishContinuity = computeReplacementContinuity(expectedAttGen);
        const isDiscontinuity = continuityState.latchedPhysicalSwap === true;
        const hasInvalidateHook = Boolean(deps.dialogCoordinator?.invalidateDiscontinuousDialog);
        if (isDiscontinuity) {
          pendingDiscontinuityGenByTab.set(tabId, gen);
        }
        retireDisplacedPublishedBeforeReplace(tabId, physicalAttachId, {
          preservePersistedIfNoActiveDialog: !isDiscontinuity && publishContinuity.hasContinuity,
          skipDialogDetach: isDiscontinuity && hasInvalidateHook,
        });

        if (isDiscontinuity && hasInvalidateHook) {
          try {
            await deps.dialogCoordinator!.invalidateDiscontinuousDialog!(tabId, physicalAttachId);
          } catch (err) {
            abortPreparedReplacement();
            await rollbackOrDeferUnpublishedAttach("attach_discontinuity_invalidation_failed", {
              allowDeferToTakeover: true,
              clearGenOnDetach: true,
            });
            throw err;
          }
          const invFailure = checkPostPersistAttachSync("invalidation");
          if (invFailure !== null) {
            return await invFailure();
          }
        }

        const state = getOrCreateTab(tabId);
        const physChanged = state.physicalAttachId !== physicalAttachId;
        state.physicalAttachId = physicalAttachId;
        state.logicalGeneration = gen;
        if (publishContinuity.hasContinuity) {
          state.pendingDialogAdoptionPrevGen = gen;
        }
        if (physChanged || state.readiness === "detached") {
          state.readiness = "physically_attached";
          state.dialogObservableForPhysicalAttachId = undefined;
          state.preparedForPhysicalAttachId = undefined;
        }
        deferredGenClears.delete(tabId);
        pendingDiscontinuityGenByTab.delete(tabId);
        clearRetryTimerIfEmpty();
        clearRecentLocalDetachesForTab(tabId);

        if (isDiscontinuity && hasInvalidateHook) {
          // Already durably invalidated and revalidated above; now publish physical ownership.
          deps.dialogCoordinator?.onPhysicalAttach(tabId, physicalAttachId);
        } else if (deps.dialogCoordinator?.onReplacementAttachPublished) {
          if (isDiscontinuity) {
            deps.dialogCoordinator.onReplacementAttachPublished(
              tabId,
              physicalAttachId,
              undefined,
              { physicalDiscontinuity: true },
            );
          } else {
            deps.dialogCoordinator.onReplacementAttachPublished(
              tabId,
              physicalAttachId,
              publishContinuity.hasContinuity
                ? (publishContinuity.overlappingColdPrevGen ?? publishContinuity.candidatePrevGens[0])
                : undefined,
            );
          }
        } else {
          deps.dialogCoordinator?.onPhysicalAttach(tabId, physicalAttachId);
        }
        preparedReplacementTransition = false;
        emitPhysicalAttach(tabId, physicalAttachId);

        if (publishContinuity.hasContinuity) {
          const dialogAlreadyLiveOnPhys =
            deps.dialogCoordinator?.hasActiveDialog(tabId) &&
            deps.dialogCoordinator?.getActiveDialog?.(tabId)?.physicalAttachId === physicalAttachId;
          if (!dialogAlreadyLiveOnPhys && state.pendingDialogAdoptionPrevGen !== undefined) {
            try {
              await runOrJoinPendingDialogAdoption(
                tabId,
                state,
                physicalAttachId,
                gen,
                readMatchingLiveLease() ?? { ...lease, attachmentGeneration: gen },
              );
            } catch {
              // Transition is already durably prepared as pending:gen; dirty repair heals storage.
            }
            if (!isSameLiveAttachment(tabId, state, physicalAttachId, gen)) {
              throw new PolicyError(
                makeProtocolError(
                  "STALE_ELEMENT_REF",
                  "Debugger attachment changed while adopting persisted dialog.",
                  "not_started",
                  true,
                ),
              );
            }
          } else if (dialogAlreadyLiveOnPhys) {
            state.pendingDialogAdoptionPrevGen = undefined;
          }
        }

        return { physicalAttachId, attachmentGeneration: gen };
      })();

      entry = { promise: sharedPromise, subscribers };
      entryRef.current = entry;
      deps.dialogCoordinator?.onReplacementAttachStateChanged?.(tabId, true);
      inFlightAttach.set(tabId, entry);
      const created = entry;
      let replacementStateReleased = false;
      created.promise
        .finally(() => {
          if (!replacementStateReleased) {
            replacementStateReleased = true;
            deps.dialogCoordinator?.onReplacementAttachStateChanged?.(tabId, false);
          }
          if (inFlightAttach.get(tabId) === created) {
            inFlightAttach.delete(tabId);
            maybeRetirePendingDiscontinuityOnTerminalDetach(tabId);
          }
          const pendingClear = deferredGenClears.get(tabId);
          if (pendingClear) {
            pendingClear.nextRetryAtMs = now();
            scheduleDeferredRetry();
          }
          pruneAttachCancelEpochsIfNeeded();
        })
        .catch(() => undefined);
    }

    const token = Symbol("attach-caller");
    entry.subscribers.add(token);
    try {
      return await raceWithSignal(entry.promise, signal);
    } finally {
      entry.subscribers.delete(token);
    }
  };

  const ensureDialogObservable = async (
    tabId: number,
    lease: LeaseRecord,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }> => {
    const attached = await attachOnly(tabId, lease, signal);
    const state = getOrCreateTab(tabId);

    if (
      state.dialogObservableForPhysicalAttachId === attached.physicalAttachId &&
      (state.readiness === "dialog_observable" || state.readiness === "fully_prepared")
    ) {
      return attached;
    }

    const dedupeKey = `${tabId}:${attached.physicalAttachId}`;
    let sharedPromise = inFlightDialogObs.get(dedupeKey);
    if (!sharedPromise) {
      sharedPromise = (async () => {
        // Tier 2 sends ONLY Page.enable using unscoped deps.cdp (no caller signal)
        // so one caller's abort never poisons concurrent waiters.
        await cdp.sendCommand(
          { tabId },
          "Page.enable",
          undefined,
          attached.attachmentGeneration,
        );

        const current = tabs.get(tabId);
        if (!current || current.physicalAttachId !== attached.physicalAttachId) {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              `Physical attachment changed on tab ${tabId} during Page.enable.`,
              "not_started",
              false,
            ),
          );
        }

        current.dialogObservableForPhysicalAttachId = attached.physicalAttachId;
        if (current.readiness !== "fully_prepared") {
          current.readiness = "dialog_observable";
        }
        return attached;
      })();

      inFlightDialogObs.set(dedupeKey, sharedPromise);
      const created = sharedPromise;
      created.finally(() => {
        if (inFlightDialogObs.get(dedupeKey) === created) {
          inFlightDialogObs.delete(dedupeKey);
        }
      }).catch(() => undefined);
    }

    return raceWithSignal(sharedPromise, signal);
  };

  const ensureFullyPrepared = async (
    tabId: number,
    lease: LeaseRecord,
    _explicitCdp: CdpPort | undefined,
    signal: AbortSignal,
  ): Promise<{ physicalAttachId: PhysicalAttachmentId; attachmentGeneration: AttachmentGeneration }> => {
    const observable = await ensureDialogObservable(tabId, lease, signal);

    // Never run renderer-side preparation while a JS dialog is blocking the tab.
    if (deps.dialogCoordinator?.hasActiveDialog(tabId)) {
      throw makeDialogActiveError(tabId);
    }

    const state = getOrCreateTab(tabId);
    if (
      state.preparedForPhysicalAttachId === observable.physicalAttachId &&
      state.readiness === "fully_prepared"
    ) {
      return observable;
    }

    const dedupeKey = `${tabId}:${observable.physicalAttachId}`;
    let sharedPromise = inFlightFullPrep.get(dedupeKey);
    if (!sharedPromise) {
      sharedPromise = (async () => {
        // Shared single-flight prep always runs with unscoped deps.cdp and no caller
        // signal so one caller cancelling never poisons another caller.
        // Order MUST be:
        //   1. targetResolver.ensureTabPrepared
        //   2. Obtain authoritative rootFrameId (targetResolver or Page.getFrameTree probe)
        //   3. lifecycleTracker.setTopFrameId(tabId, rootFrameId)
        //   4. lifecycleTracker.onTabPrepared(tabId, physicalAttachId)
        //   5. Page.setLifecycleEventsEnabled({ enabled: true })
        // so Chrome's dt=0 replayed lifecycle events match the authoritative topFrameId.
        if (deps.targetResolver) {
          await deps.targetResolver.ensureTabPrepared(tabId, undefined, {
            cdp,
            physicalAttachId: observable.physicalAttachId,
          });
        }
        let rootFrameId = deps.targetResolver?.getRootFrameId?.(tabId);
        if (!rootFrameId) {
          const tree = await cdp
            .sendCommand<{ frameTree?: { frame?: { id?: string } } }>(
              { tabId },
              "Page.getFrameTree",
              undefined,
              observable.attachmentGeneration,
            )
            .catch(() => undefined);
          rootFrameId = tree?.frameTree?.frame?.id;
        }
        if (!rootFrameId) {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              "Could not determine authoritative root frame ID during preparation.",
              "not_started",
              true,
            ),
          );
        }
        deps.lifecycleTracker?.setTopFrameId?.(tabId, rootFrameId);
        deps.lifecycleTracker?.onTabPrepared(tabId, observable.physicalAttachId);
        await cdp.sendCommand(
          { tabId },
          "Page.setLifecycleEventsEnabled",
          { enabled: true },
          observable.attachmentGeneration,
        );

        if (deps.dialogCoordinator?.hasActiveDialog(tabId)) {
          throw makeDialogActiveError(tabId);
        }

        const current = tabs.get(tabId);
        if (!current || current.physicalAttachId !== observable.physicalAttachId) {
          throw new PolicyError(
            makeProtocolError(
              "CDP_COMMAND_FAILED",
              `Physical attachment changed on tab ${tabId} during preparation.`,
              "not_started",
              false,
            ),
          );
        }

        current.preparedForPhysicalAttachId = observable.physicalAttachId;
        current.readiness = "fully_prepared";
        return observable;
      })();

      inFlightFullPrep.set(dedupeKey, sharedPromise);
      const created = sharedPromise;
      created.finally(() => {
        if (inFlightFullPrep.get(dedupeKey) === created) {
          inFlightFullPrep.delete(dedupeKey);
        }
      }).catch(() => undefined);
    }

    return raceWithSignalAndDialog(tabId, sharedPromise, signal);
  };

  const reserveLogicalGeneration = async (
    tabId: number,
  ): Promise<ReservedLogicalGeneration | undefined> => {
    if (!cdp.reserveLogicalGeneration) return undefined;
    const runReservation = async (): Promise<ReservedLogicalGeneration | undefined> => {
      if (!hasTwoStepRestore && (pendingColdRestorationPromises.get(tabId)?.size ?? 0) > 0) {
        await Promise.allSettled(Array.from(pendingColdRestorationPromises.get(tabId)!));
      }
      const liveGenBeforeReserve = cdp.getAttachmentGeneration(tabId);
      const detachEpochBeforeReserve = cdp.getDetachEpoch?.(tabId);
      const stateBeforeReserve = tabs.get(tabId);
      const statePhysBeforeReserve =
        stateBeforeReserve && stateBeforeReserve.readiness !== "detached"
          ? stateBeforeReserve.physicalAttachId
          : undefined;
      const coldSnapshotBeforeReserve = Array.from(inFlightColdAdoptions.get(tabId) ?? []);
      const reservation = await cdp.reserveLogicalGeneration!(tabId);
      if (!reservation) return undefined;
      const allColdRecords = Array.from(
        new Set([
          ...coldSnapshotBeforeReserve,
          ...(inFlightColdAdoptions.get(tabId) ?? []),
        ]),
      );
      const expectedPrevGen = reservation.previousGeneration ?? liveGenBeforeReserve;
      const state = tabs.get(tabId);
      const detachEpochNow = cdp.getDetachEpoch?.(tabId);
      const detachEpochUnchangedSinceReserve =
        detachEpochBeforeReserve === undefined ||
        detachEpochNow === undefined ||
        detachEpochNow === detachEpochBeforeReserve;
      const sameSyntheticOwner =
        !cdp.getPhysicalAttachId &&
        detachEpochUnchangedSinceReserve &&
        state !== undefined &&
        state.readiness !== "detached" &&
        state.physicalAttachId !== undefined &&
        state.logicalGeneration !== undefined &&
        expectedPrevGen !== undefined &&
        state.logicalGeneration === expectedPrevGen;
      const matchingSyntheticCold =
        !cdp.getPhysicalAttachId &&
        !sameSyntheticOwner &&
        detachEpochUnchangedSinceReserve &&
        expectedPrevGen !== undefined
          ? allColdRecords.find(
              (rec) =>
                rec.gen === expectedPrevGen &&
                (rec.detachEpoch === undefined ||
                  detachEpochNow === undefined ||
                  rec.detachEpoch === detachEpochNow),
            )
          : undefined;
      const coordPhysId = sameSyntheticOwner
        ? state.physicalAttachId!
        : (matchingSyntheticCold?.physId ?? reservation.physicalAttachId);
      let overlappingColdPrevGen: AttachmentGeneration | undefined;
      let hasConflictingInFlightCold = false;
      let hasDiscontinuousInFlightCold = false;
      for (const rec of allColdRecords) {
        if (rec.physId === coordPhysId) {
          if (isColdAdoptionDiscontinuous(tabId, rec)) {
            hasDiscontinuousInFlightCold = true;
          } else if (overlappingColdPrevGen === undefined && rec.continuityPrevGen !== undefined) {
            overlappingColdPrevGen = rec.continuityPrevGen;
          }
        } else {
          hasConflictingInFlightCold = true;
        }
      }
      if (hasDiscontinuousInFlightCold) {
        overlappingColdPrevGen = undefined;
      }
      const displacedCachedOwner =
        (state !== undefined &&
          state.readiness !== "detached" &&
          state.physicalAttachId !== undefined &&
          state.physicalAttachId !== coordPhysId) ||
        (statePhysBeforeReserve !== undefined && statePhysBeforeReserve !== coordPhysId);
      const hasPendingDiscontinuityForPrevGen =
        expectedPrevGen !== undefined &&
        pendingDiscontinuityGenByTab.get(tabId) === expectedPrevGen;
      const displacedPhysicalOwner =
        overlappingColdPrevGen === undefined &&
        (displacedCachedOwner ||
          hasConflictingInFlightCold ||
          hasDiscontinuousInFlightCold ||
          hasPendingDiscontinuityForPrevGen);
      const resEntry: OutstandingTakeoverEntry = {
        key: makeReservationKey(reservation),
        transportPhysId: reservation.physicalAttachId,
        coordPhysId,
        previousGeneration: expectedPrevGen,
        nextGeneration: reservation.nextGeneration,
        hasValidatedColdOverlap: overlappingColdPrevGen !== undefined,
        displacedWithoutCold: displacedPhysicalOwner,
      };
      addOutstandingTakeoverReservation(tabId, resEntry);
      if (deps.dialogCoordinator?.prepareLogicalRotationTransition) {
        const stateMatchesCoordPhys =
          state !== undefined &&
          state.readiness !== "detached" &&
          state.physicalAttachId === coordPhysId;
        const previousLogicalGen = stateMatchesCoordPhys
          ? state.logicalGeneration
          : (expectedPrevGen ?? cdp.getAttachmentGeneration(tabId));
        const pendingAdoptionPrevGen = stateMatchesCoordPhys
          ? state.pendingDialogAdoptionPrevGen
          : overlappingColdPrevGen;
        try {
          await deps.dialogCoordinator.prepareLogicalRotationTransition(
            tabId,
            coordPhysId,
            previousLogicalGen,
            reservation.nextGeneration,
            pendingAdoptionPrevGen,
            displacedPhysicalOwner ? { displacedPhysicalOwner: true } : undefined,
          );
        } catch (err) {
          const failedEntry = takeOutstandingTakeoverReservation(tabId, reservation);
          cdp.abortReservedGeneration?.(reservation);
          cleanupFailedTakeoverReservation(
            tabId,
            coordPhysId,
            reservation.physicalAttachId,
            failedEntry,
          );
          throw err;
        }
      }
      return reservation;
    };
    const resPromise = runReservation();
    let set = activeLogicalReservations.get(tabId);
    if (!set) {
      set = new Set();
      activeLogicalReservations.set(tabId, set);
    }
    set.add(resPromise);
    try {
      return await resPromise;
    } finally {
      const curSet = activeLogicalReservations.get(tabId);
      if (curSet) {
        curSet.delete(resPromise);
        if (curSet.size === 0) {
          activeLogicalReservations.delete(tabId);
          phaseADeferredReconnectTabs.delete(tabId);
        }
      }
    }
  };

  const cleanupFailedTakeoverReservation = (
    tabId: number,
    coordPhysId: PhysicalAttachmentId,
    reservationPhysId: PhysicalAttachmentId,
    entry: OutstandingTakeoverEntry | undefined,
  ): void => {
    const livePhys = cdp.getPhysicalAttachId?.(tabId);
    const detachState = cdp.getDetachState?.(tabId);
    const transportLostCoord =
      (!cdp.isAttached(tabId) && detachState !== "detaching" && detachState !== "detach_failed") ||
      (livePhys !== undefined && livePhys !== coordPhysId && livePhys !== reservationPhysId);
    if (transportLostCoord && tabs.get(tabId)?.physicalAttachId !== coordPhysId) {
      const liveDlg = deps.dialogCoordinator?.getActiveDialog?.(tabId);
      if (liveDlg && liveDlg.physicalAttachId === coordPhysId) {
        retireLiveDialogForUnpublishedTarget(
          tabId,
          "browser",
          coordPhysId,
          entry?.previousGeneration,
        );
      }
    }
    const deferredRb = entry?.deferredUnpublishedRollback;
    if (deferredRb !== undefined) {
      entry!.deferredUnpublishedRollback = undefined;
      const curInFlight = inFlightAttach.get(tabId);
      const ownedByOtherInFlight =
        curInFlight !== undefined && curInFlight !== deferredRb.ownerAttachEntry;
      if (tabs.get(tabId)?.physicalAttachId !== coordPhysId && !ownedByOtherInFlight) {
        const successorRes = findLiveTakeoverReservationForTarget(
          tabId,
          deferredRb.physId,
          deferredRb.gen,
        );
        if (successorRes) {
          successorRes.deferredUnpublishedRollback = deferredRb;
        } else {
          void executeUnpublishedRollback(
            tabId,
            deferredRb.reason,
            deferredRb.gen,
            deferredRb.physId,
            deferredRb.clearGenOnDetach,
          ).catch(() => undefined);
        }
      }
    }
  };

  const commitLogicalGeneration = (reservation: ReservedLogicalGeneration): boolean => {
    const entry = takeOutstandingTakeoverReservation(reservation.tabId, reservation);
    const hadDeferredReconnectDuringTakeover = Boolean(entry?.deferredReconnect);
    const coordPhysId = entry?.coordPhysId ?? reservation.physicalAttachId;
    const committed = cdp.commitLogicalGeneration
      ? cdp.commitLogicalGeneration(reservation)
      : false;
    if (!committed) {
      deps.dialogCoordinator?.abortLogicalRotationTransition?.(
        reservation.tabId,
        coordPhysId,
        reservation.nextGeneration,
      );
      cleanupFailedTakeoverReservation(
        reservation.tabId,
        coordPhysId,
        reservation.physicalAttachId,
        entry,
      );
      return false;
    }
    const state = tabs.get(reservation.tabId);
    const hadPendingAdoptionBeforeCommit = Boolean(
      state &&
        state.physicalAttachId === coordPhysId &&
        state.pendingDialogAdoptionPrevGen !== undefined,
    );
    const hasColdOnCoord =
      Boolean(entry?.hasValidatedColdOverlap) ||
      inspectColdContinuityForTab(reservation.tabId, coordPhysId).continuityPrevGen !== undefined;
    const displacedWithoutCold =
      !hasColdOnCoord &&
      (Boolean(entry?.displacedWithoutCold) ||
        (state !== undefined &&
          state.physicalAttachId !== undefined &&
          state.physicalAttachId !== coordPhysId &&
          state.readiness !== "detached"));
    if (state && state.physicalAttachId === coordPhysId) {
      state.logicalGeneration = reservation.nextGeneration;
    } else {
      if (
        state &&
        state.physicalAttachId !== undefined &&
        state.physicalAttachId !== coordPhysId &&
        state.readiness !== "detached"
      ) {
        delete state.pendingDialogAdoptionPromise;
        state.pendingDialogAdoptionPrevGen = undefined;
        retireDisplacedPublishedBeforeReplace(reservation.tabId, coordPhysId, {
          preservePersistedIfNoActiveDialog: hasColdOnCoord,
        });
      }
      const publishedState = getOrCreateTab(reservation.tabId);
      publishedState.physicalAttachId = coordPhysId;
      publishedState.logicalGeneration = reservation.nextGeneration;
      publishedState.readiness = "physically_attached";
      publishedState.dialogObservableForPhysicalAttachId = undefined;
      publishedState.preparedForPhysicalAttachId = undefined;
      if (!displacedWithoutCold && !deps.dialogCoordinator?.hasActiveDialog(reservation.tabId)) {
        publishedState.pendingDialogAdoptionPrevGen = reservation.nextGeneration;
      }
      deps.dialogCoordinator?.onPhysicalAttach(reservation.tabId, coordPhysId);
      emitPhysicalAttach(reservation.tabId, coordPhysId);
    }
    if (pendingDiscontinuityGenByTab.get(reservation.tabId) !== reservation.nextGeneration) {
      pendingDiscontinuityGenByTab.delete(reservation.tabId);
    }
    deps.targetResolver?.rotateLogicalGeneration(
      reservation.tabId,
      reservation.nextGeneration,
    );
    deps.dialogCoordinator?.onLogicalGenerationRotated?.(
      reservation.tabId,
      coordPhysId,
      reservation.nextGeneration,
    );
    const committedState = tabs.get(reservation.tabId);
    if (
      !displacedWithoutCold &&
      (hadPendingAdoptionBeforeCommit ||
        hadDeferredReconnectDuringTakeover ||
        hasColdOnCoord) &&
      committedState &&
      committedState.physicalAttachId === coordPhysId &&
      committedState.logicalGeneration === reservation.nextGeneration &&
      !deps.dialogCoordinator?.hasActiveDialog(reservation.tabId)
    ) {
      committedState.pendingDialogAdoptionPrevGen = reservation.nextGeneration;
      const liveLease = deps.policy.getLeaseForTab?.(reservation.tabId);
      if (liveLease && liveLease.attachmentGeneration === reservation.nextGeneration) {
        void runOrJoinPendingDialogAdoption(
          reservation.tabId,
          committedState,
          coordPhysId,
          reservation.nextGeneration,
          liveLease,
        ).catch(() => undefined);
      }
    }
    return true;
  };

  const abortReservedGeneration = (reservation: ReservedLogicalGeneration): void => {
    const entry = takeOutstandingTakeoverReservation(reservation.tabId, reservation);
    const coordPhysId = entry?.coordPhysId ?? reservation.physicalAttachId;
    cdp.abortReservedGeneration?.(reservation);
    deps.dialogCoordinator?.abortLogicalRotationTransition?.(
      reservation.tabId,
      coordPhysId,
      reservation.nextGeneration,
    );
    cleanupFailedTakeoverReservation(
      reservation.tabId,
      coordPhysId,
      reservation.physicalAttachId,
      entry,
    );
  };

  const detachTab = async (
    tabId: number,
    reason: string,
    options?: DetachTabInternalOptions,
  ): Promise<boolean> => {
    const startTransportGen = cdp.getAttachmentGeneration(tabId);
    const startTransportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const detachState = cdp.getDetachState?.(tabId);
    const { logicalGeneration: liveGen, physicalAttachId: livePhysId } =
      resolveLiveIdentity(tabId);

    const startTab = tabs.get(tabId);
    const startTabMatchesTransportGen =
      startTransportGen === undefined ||
      startTab?.logicalGeneration === undefined ||
      startTab.logicalGeneration === startTransportGen;
    const hasCallerExpectation =
      options?.expectedLogicalGeneration !== undefined ||
      options?.expectedPhysicalAttachId !== undefined;
    if (!options?.skipCancelEpochBump && (!hasCallerExpectation || reason === "emergency_stop")) {
      bumpAttachCancelEpoch(tabId);
    }

    // Fence targeted and forced-drain detaches against pending replacement attaches or cold restorations
    // (preserve unconditional emergency stop when hasCallerExpectation === false and reason !== "forced_drain_timeout").
    const isTargetedOrForcedRecovery =
      hasCallerExpectation || reason === "forced_drain_timeout";
    const inFlight = inFlightAttach.get(tabId);
    const hasPendingColdRestore = (pendingColdRestorations.get(tabId)?.size ?? 0) > 0;
    const hasPendingTransportAttach = cdp.getInFlightAttachTabs?.().includes(tabId) === true;
    if (isTargetedOrForcedRecovery && options?.ownership !== "provisional") {
      if (
        ((inFlight !== undefined && inFlight.physicalAttachId === undefined) ||
          hasPendingColdRestore ||
          hasPendingTransportAttach) &&
        (!cdp.isAttached(tabId) || hasPendingColdRestore) &&
        startTransportGen === undefined &&
        startTransportPhysId === undefined
      ) {
        return false;
      }
      if (
        inFlight?.physicalAttachId !== undefined &&
        options?.expectedPhysicalAttachId !== undefined &&
        inFlight.physicalAttachId !== options.expectedPhysicalAttachId
      ) {
        return false;
      }
    }

    // Validate explicit caller expectations FIRST and unconditionally before ownership branching.
    const hasUnpublishedGenEvidence =
      options?.ownership === "unpublished" &&
      options.expectedLogicalGeneration !== undefined &&
      startTransportGen === options.expectedLogicalGeneration;
    if (
      options?.expectedPhysicalAttachId !== undefined &&
      ((livePhysId !== undefined && livePhysId !== options.expectedPhysicalAttachId) ||
        (livePhysId === undefined &&
          (cdp.isAttached(tabId) || startTransportGen !== undefined) &&
          !hasUnpublishedGenEvidence))
    ) {
      return false;
    }
    if (
      options?.expectedLogicalGeneration !== undefined &&
      liveGen !== undefined &&
      liveGen !== options.expectedLogicalGeneration
    ) {
      return false;
    }

    const transportIdentityless =
      startTransportGen === undefined &&
      startTransportPhysId === undefined &&
      !cdp.isAttached(tabId);
    const provisionalRecoveryPending =
      transportIdentityless &&
      (detachState === "detaching" ||
        detachState === "detach_failed" ||
        deferredCleanups.get(tabId)?.ownership === "provisional");
    if (
      hasCallerExpectation &&
      provisionalRecoveryPending &&
      options?.ownership !== "provisional"
    ) {
      return false;
    }

    const ownership = resolveDetachOwnership(
      tabId,
      options,
      startTransportGen,
      startTransportPhysId,
      detachState,
    );
    const isProvisional = ownership === "provisional";
    if (
      isProvisional &&
      (startTransportGen !== undefined ||
        startTransportPhysId !== undefined ||
        cdp.isAttached(tabId))
    ) {
      return false;
    }

    const existingDeferredAtStart = deferredCleanups.get(tabId);
    const targetGen = options?.expectedLogicalGeneration ?? startTransportGen;
    const targetPhys = options?.expectedPhysicalAttachId ?? startTransportPhysId;
    const deferredMatchesTarget = isDeferredEntryCompatibleWithTarget(
      existingDeferredAtStart,
      targetGen,
      targetPhys,
    );
    const prevPersistedGen =
      options?.previousPersistedGeneration ??
      findMatchingInFlightColdAdoption(tabId, startTransportGen, startTransportPhysId)
        ?.previousPersistedGen ??
      findPendingColdRestorePrevGen(tabId, startTransportGen, true) ??
      findMatchingActiveDetachToken(tabId, targetGen, targetPhys)?.previousPersistedGen ??
      (deferredMatchesTarget ? existingDeferredAtStart?.previousPersistedGeneration : undefined);
    const detachedGen = isProvisional
      ? undefined
      : (startTransportGen ?? options?.expectedLogicalGeneration ?? startTab?.logicalGeneration);
    const detachedPhysId = isProvisional
      ? undefined
      : (startTransportPhysId ??
        options?.expectedPhysicalAttachId ??
        (startTabMatchesTransportGen ? startTab?.physicalAttachId : undefined));
    const startTabMatchesExpectedPhys =
      startTab !== undefined &&
      startTabMatchesTransportGen &&
      (options?.expectedPhysicalAttachId === undefined ||
        startTab.physicalAttachId === options.expectedPhysicalAttachId);
    const cdpExpectedGen = isProvisional
      ? undefined
      : (options?.expectedLogicalGeneration ??
          startTransportGen ??
          (hasCallerExpectation && startTabMatchesExpectedPhys
            ? startTab.logicalGeneration
            : undefined));
    const origin: DetachOrigin = options?.origin ?? "programmatic";
    const canCoalesce =
      !isProvisional && (cdpExpectedGen !== undefined || detachedPhysId !== undefined);
    const detachKey = `${tabId}:${ownership}:${cdpExpectedGen ?? ""}:${detachedPhysId ?? ""}:${origin}`;
    if (canCoalesce) {
      const existingInFlight = inFlightDetaches.get(detachKey);
      if (existingInFlight) {
        return existingInFlight;
      }
    }

    const snapshot = buildDetachSnapshot(
      tabId,
      detachedGen,
      detachedPhysId,
      ownership,
      prevPersistedGen,
    );
    const skipUnidentifiedDetachedCdpCall =
      hasCallerExpectation &&
      !isProvisional &&
      cdpExpectedGen === undefined &&
      !cdp.isAttached(tabId) &&
      startTransportGen === undefined &&
      startTransportPhysId === undefined &&
      detachState !== "detaching" &&
      detachState !== "detach_failed";
    const detachPromise = (async (): Promise<boolean> => {
      let wasReplacedDuringAwait: boolean;
      try {
        try {
          if (!skipUnidentifiedDetachedCdpCall) {
            await cdp.detach(tabId, cdpExpectedGen);
          }
          if (isAttachmentStillUnresolvedOrAttached(tabId, detachedGen, detachedPhysId)) {
            return false;
          }

          // Run ALL synchronous local cleanup and notifications with zero awaits in
          // between so a concurrent reattach during persistence cannot be wiped.
          wasReplacedDuringAwait = !finalizeConfirmedLocalDetach(tabId, origin, snapshot, {
            ownership,
            clearPersistedDialog: prevPersistedGen !== undefined,
          });
        } catch {
          const catchGen = isProvisional ? undefined : (options?.expectedLogicalGeneration ?? detachedGen);
          const catchPhys = isProvisional ? undefined : (options?.expectedPhysicalAttachId ?? detachedPhysId);
          const catchOwnership: DeferredDetachOwnership =
            catchGen === undefined && catchPhys === undefined ? "provisional" : ownership;
          const catchObsolete = isDeferredDetachObsolete({
            tabId,
            reason,
            ownership: catchOwnership,
            expectedLogicalGeneration: catchGen,
            expectedPhysicalAttachId: catchPhys,
            previousPersistedGeneration: prevPersistedGen,
            attempts: 0,
            nextRetryAtMs: 0,
          });
          if (!catchObsolete) {
            // Queue ownerless deferred cleanup retry when detach fails, preserving captured live IDs.
            enqueueDeferredDetach(
              tabId,
              reason,
              {
                ...options,
                expectedLogicalGeneration: catchGen,
                expectedPhysicalAttachId: catchPhys,
                previousPersistedGeneration: prevPersistedGen,
              },
              catchOwnership,
            );
          }
          return false;
        }
      } finally {
        releaseDetachSnapshot(tabId, snapshot);
      }

      await clearDisplacedGenerations({
        tabId,
        primaryGen: detachedGen,
        startTabGen: snapshot.startTabGen,
        prevPersistedGen,
        wasReplaced: wasReplacedDuringAwait,
        clearPrimary: true,
      });
      return !wasReplacedDuringAwait;
    })().finally(() => {
      if (canCoalesce && inFlightDetaches.get(detachKey) === detachPromise) {
        inFlightDetaches.delete(detachKey);
      }
    });
    if (canCoalesce) {
      inFlightDetaches.set(detachKey, detachPromise);
    }
    return detachPromise;
  };

  const clearPersistedGeneration = async (
    tabId: number,
    expectedLogicalGen: AttachmentGeneration,
  ): Promise<void> => {
    try {
      await deps.policy.updateAttachmentGenerationIfMatches(
        tabId,
        expectedLogicalGen,
        undefined,
      );
      if (deferredGenClears.get(tabId)?.expectedLogicalGeneration === expectedLogicalGen) {
        deferredGenClears.delete(tabId);
      }
      clearRetryTimerIfEmpty();
      maybeRetirePendingDiscontinuityOnTerminalDetach(tabId, expectedLogicalGen);
    } catch {
      enqueueDeferredGenClear(tabId, expectedLogicalGen);
    }
  };

  const flushDeferredCleanups = async (forceAll = false): Promise<number> => {
    if (deferredCleanups.size === 0 && deferredGenClears.size === 0) return 0;
    const currentMs = now();
    const dueDetaches: DeferredDetachEntry[] = [];
    let skippedActiveAttachClear = false;
    for (const entry of deferredCleanups.values()) {
      if (inFlightDeferredDetaches.get(entry.tabId) === entry) {
        entry.nextRetryAtMs = Math.max(entry.nextRetryAtMs, currentMs + retryBaseMs);
        skippedActiveAttachClear = true;
        continue;
      }
      if (forceAll || entry.nextRetryAtMs <= currentMs) {
        dueDetaches.push(entry);
      }
    }
    const dueGenClears: DeferredGenClearEntry[] = [];
    for (const entry of deferredGenClears.values()) {
      if (
        inFlightAttach.has(entry.tabId) ||
        inFlightDeferredGenClears.get(entry.tabId) === entry
      ) {
        // Advance nextRetryAtMs so scheduleDeferredRetry() does not spin every 10ms.
        entry.nextRetryAtMs = Math.max(entry.nextRetryAtMs, currentMs + retryBaseMs);
        skippedActiveAttachClear = true;
        continue;
      }
      if (forceAll || entry.nextRetryAtMs <= currentMs) {
        dueGenClears.push(entry);
      }
    }
    // Synchronously retire obsolete detaches and register all active entries BEFORE
    // awaiting so independent tabs with later deadlines are scheduled immediately.
    const activeDueDetaches: DeferredDetachEntry[] = [];
    for (const entry of dueDetaches) {
      if (isDeferredDetachObsolete(entry)) {
        if (deferredCleanups.get(entry.tabId) === entry) {
          deferredCleanups.delete(entry.tabId);
          clearRetryTimerIfEmpty();
        }
        continue;
      }
      inFlightDeferredDetaches.set(entry.tabId, entry);
      activeDueDetaches.push(entry);
    }
    for (const entry of dueGenClears) {
      inFlightDeferredGenClears.set(entry.tabId, entry);
    }
    if (activeDueDetaches.length === 0 && dueGenClears.length === 0) {
      if (skippedActiveAttachClear || deferredCleanups.size > 0 || deferredGenClears.size > 0) {
        scheduleDeferredRetry();
      }
      return 0;
    }

    // Arm timer now for any independent tabs with later deadlines while active retries run.
    scheduleDeferredRetry();

    let succeeded = 0;
    await Promise.allSettled([
      ...activeDueDetaches.map(async (entry) => {
        try {
          const ok = await detachTab(entry.tabId, entry.reason, {
            ...(entry.expectedLogicalGeneration === undefined ? { force: true } : {}),
            origin: "programmatic",
            expectedPhysicalAttachId: entry.expectedPhysicalAttachId,
            expectedLogicalGeneration: entry.expectedLogicalGeneration,
            previousPersistedGeneration: entry.previousPersistedGeneration,
            ownership: entry.ownership,
          });
          if (ok) {
            succeeded += 1;
          } else if (isDeferredDetachObsolete(entry)) {
            if (deferredCleanups.get(entry.tabId) === entry) {
              deferredCleanups.delete(entry.tabId);
              clearRetryTimerIfEmpty();
            }
          } else if (deferredCleanups.get(entry.tabId) === entry) {
            // Unresolved false return without throwing: advance backoff to avoid 10ms spin.
            entry.attempts += 1;
            entry.nextRetryAtMs = now() + computeRetryBackoffMs(entry.attempts);
          }
        } finally {
          if (inFlightDeferredDetaches.get(entry.tabId) === entry) {
            inFlightDeferredDetaches.delete(entry.tabId);
          }
          const queued = deferredCleanups.get(entry.tabId);
          if (queued !== undefined) {
            scheduleRetryForDeadline(queued.nextRetryAtMs);
          }
        }
      }),
      ...dueGenClears.map(async (entry) => {
        try {
          await deps.policy.updateAttachmentGenerationIfMatches(
            entry.tabId,
            entry.expectedLogicalGeneration,
            undefined,
          );
          if (deferredGenClears.get(entry.tabId) === entry) {
            deferredGenClears.delete(entry.tabId);
          }
          clearRetryTimerIfEmpty();
          maybeRetirePendingDiscontinuityOnTerminalDetach(
            entry.tabId,
            entry.expectedLogicalGeneration,
          );
          succeeded += 1;
        } catch {
          if (deferredGenClears.get(entry.tabId) === entry) {
            enqueueDeferredGenClear(entry.tabId, entry.expectedLogicalGeneration);
          }
        } finally {
          if (inFlightDeferredGenClears.get(entry.tabId) === entry) {
            inFlightDeferredGenClears.delete(entry.tabId);
          }
          const queued = deferredGenClears.get(entry.tabId);
          if (queued !== undefined) {
            scheduleRetryForDeadline(queued.nextRetryAtMs);
          }
        }
      }),
    ]);

    if (deferredCleanups.size > 0 || deferredGenClears.size > 0) {
      scheduleDeferredRetry();
    }
    return succeeded;
  };

  const emergencyDetachAll = async (): Promise<void> => {
    const tabIds = new Set<number>();
    for (const id of tabs.keys()) tabIds.add(id);
    for (const id of deferredCleanups.keys()) tabIds.add(id);
    for (const id of inFlightAttach.keys()) tabIds.add(id);
    for (const id of pendingColdRestorations.keys()) tabIds.add(id);
    for (const id of inFlightColdAdoptions.keys()) tabIds.add(id);
    const transportTabs = cdp.listAttachedTabs?.();
    if (transportTabs) {
      for (const id of transportTabs.keys()) tabIds.add(id);
    }
    const invalidatedPending = cdp.invalidatePendingAttaches?.() ?? [];
    for (const id of invalidatedPending) tabIds.add(id);
    for (const id of tabIds) {
      bumpAttachCancelEpoch(id);
    }

    if (tabIds.size === 0) return;

    // Launch independent parallel best-effort detaches so one hung tab never stalls others.
    await Promise.allSettled(
      Array.from(tabIds).map((tabId) =>
        withTimeout(
          detachTab(tabId, "emergency_stop", {
            force: true,
            origin: "programmatic",
            skipCancelEpochBump: true,
          }),
          emergencyTimeoutMs,
        ).catch(() => undefined),
      ),
    );
    pruneAttachCancelEpochsIfNeeded();
  };

  const registerUser = (tabId: number, kind: AttachmentUserKind): AttachmentUserToken => {
    const physicalAttachId =
      tabs.get(tabId)?.physicalAttachId ?? cdp.getPhysicalAttachId?.(tabId) ?? `phys-unbound-${tabId}`;
    return leaseTracker.register(tabId, kind, physicalAttachId);
  };

  const countOtherUsers = (tabId: number, excludeIds: ReadonlySet<string>): number => {
    return leaseTracker.countOtherUsers(tabId, excludeIds);
  };

  const isRecoveryEligible = (tabId: number, excludeIds: ReadonlySet<string>): boolean => {
    return leaseTracker.isRecoveryEligible(tabId, excludeIds);
  };

  const runOrJoinPendingDialogAdoption = async (
    tabId: number,
    state: TabAttachmentState,
    physicalAttachId: PhysicalAttachmentId,
    logicalGeneration: AttachmentGeneration,
    lease: LeaseRecord,
  ): Promise<ActiveDialogRecord | undefined> => {
    if (!deps.dialogCoordinator || deps.isPaused?.()) {
      return undefined;
    }
    const existingPending = state.pendingDialogAdoptionPromise;
    if (
      existingPending &&
      existingPending.physicalAttachId === physicalAttachId &&
      existingPending.logicalGeneration === logicalGeneration &&
      (state.pendingDialogAdoptionPrevGen === undefined ||
        existingPending.prevGen === state.pendingDialogAdoptionPrevGen)
    ) {
      return existingPending.promise;
    }
    const adoptionPrevGen = state.pendingDialogAdoptionPrevGen;
    if (adoptionPrevGen === undefined) {
      return undefined;
    }
    const liveLease = deps.policy.getLeaseForTab?.(tabId);
    const expired =
      liveLease?.graceExpiresAtMs !== undefined && now() > liveLease.graceExpiresAtMs;
    const leaseMatches =
      !deps.policy.getLeaseForTab ||
      (liveLease !== undefined &&
        !expired &&
        liveLease.session === lease.session &&
        liveLease.leaseGeneration === lease.leaseGeneration &&
        liveLease.ownerConnectionId === lease.ownerConnectionId &&
        liveLease.attachmentGeneration === logicalGeneration);
    if (!leaseMatches) {
      return undefined;
    }
    const pendingRecord = {
      physicalAttachId,
      logicalGeneration,
      prevGen: adoptionPrevGen,
      promise: deps.dialogCoordinator.adoptPersistedDialog(
        tabId,
        physicalAttachId,
        adoptionPrevGen,
      ),
    };
    state.pendingDialogAdoptionPromise = pendingRecord;
    try {
      const adopted = await pendingRecord.promise;
      if (
        tabs.get(tabId) === state &&
        state.physicalAttachId === physicalAttachId &&
        state.logicalGeneration === logicalGeneration &&
        state.pendingDialogAdoptionPrevGen === adoptionPrevGen
      ) {
        state.pendingDialogAdoptionPrevGen = undefined;
      }
      return adopted;
    } finally {
      if (state.pendingDialogAdoptionPromise === pendingRecord) {
        delete state.pendingDialogAdoptionPromise;
      }
    }
  };

  const isDialogActiveForPhysical = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    adoptedRecord?: ActiveDialogRecord,
  ): boolean =>
    typeof deps.dialogCoordinator?.getActiveDialog === "function"
      ? deps.dialogCoordinator.getActiveDialog(tabId)?.physicalAttachId === physicalAttachId
      : adoptedRecord?.physicalAttachId === physicalAttachId ||
        Boolean(deps.dialogCoordinator?.hasActiveDialog(tabId));

  const isSameLiveAttachment = (
    tabId: number,
    state: TabAttachmentState,
    physicalAttachId: PhysicalAttachmentId,
    logicalGeneration: AttachmentGeneration,
  ): boolean =>
    tabs.get(tabId) === state &&
    state.physicalAttachId === physicalAttachId &&
    state.logicalGeneration === logicalGeneration &&
    cdp.isAttached(tabId) &&
    cdp.getAttachmentGeneration(tabId) === logicalGeneration &&
    (!cdp.getPhysicalAttachId || cdp.getPhysicalAttachId(tabId) === physicalAttachId);

  const reconcileAttachment = async (
    tabId: number,
    lease: LeaseRecord,
    liveAttached: boolean,
    preDetachEpoch?: number,
    options?: { isCurrent?: () => boolean },
  ): Promise<AttachmentReconcileResult> => {
    if (options?.isCurrent && !options.isCurrent()) {
      return { mode: "none", dialogDeferredPrep: false };
    }

    if (!liveAttached) {
      if (tabs.has(tabId) || cdp.isAttached(tabId)) {
        cdp.clearLocalAttachment?.(tabId);
        deferredCleanups.delete(tabId);
        clearRetryTimerIfEmpty();
        onPhysicalDetach(tabId, "browser", "target_detached");
        return { mode: "detached", dialogDeferredPrep: false };
      }
      cdp.clearLocalAttachment?.(tabId);
      deferredCleanups.delete(tabId);
      clearRetryTimerIfEmpty();
      // Purge stale hydrated persisted dialog on confirmed-unattached cold tab.
      deps.dialogCoordinator?.clearDialogForTab?.(tabId, "browser");
      return { mode: "none", dialogDeferredPrep: false };
    }

    const makeTakeoverDeferredWarmResult = (tId: number): AttachmentReconcileResult => {
      const resMap = outstandingTakeoverReservations.get(tId);
      if (resMap) {
        for (const resEntry of resMap.values()) {
          resEntry.deferredReconnect = true;
        }
      }
      if ((activeLogicalReservations.get(tId)?.size ?? 0) > 0) {
        phaseADeferredReconnectTabs.add(tId);
      }
      const firstEntry = resMap?.values().next().value;
      const liveGenNow = cdp.getAttachmentGeneration(tId);
      const cached = tabs.get(tId);
      const resolvedPhysId =
        firstEntry?.coordPhysId ??
        cdp.getPhysicalAttachId?.(tId) ??
        (cached?.logicalGeneration === liveGenNow ? cached?.physicalAttachId : undefined);
      const dialogActive =
        resolvedPhysId !== undefined
          ? isDialogActiveForPhysical(tId, resolvedPhysId)
          : Boolean(deps.dialogCoordinator?.hasActiveDialog(tId));
      return {
        mode: "warm_reconnect",
        physicalAttachId: resolvedPhysId,
        previousGeneration: liveGenNow,
        nextGeneration: undefined,
        dialogDeferredPrep: dialogActive,
      };
    };

    if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
      return makeTakeoverDeferredWarmResult(tabId);
    }

    // Warm reconnect: physical attachment and generation are already live in memory.
    const existing = tabs.get(tabId);
    const existingGen = cdp.getAttachmentGeneration(tabId);
    const transportPhysId = cdp.getPhysicalAttachId?.(tabId);
    const existingPhysId = existing?.physicalAttachId ?? transportPhysId;
    if (
      existing &&
      existing.physicalAttachId &&
      existingGen !== undefined &&
      existing.logicalGeneration === existingGen &&
      existingPhysId &&
      (!cdp.getPhysicalAttachId ||
        (transportPhysId !== undefined && transportPhysId === existing.physicalAttachId))
    ) {
      // Resume interrupted cold adoption if port rotated during persistence.
      const capturedPhysId = existing.physicalAttachId;
      const adoptedWarm = await runOrJoinPendingDialogAdoption(
        tabId,
        existing,
        capturedPhysId,
        existingGen,
        lease,
      );
      if (!isSameLiveAttachment(tabId, existing, capturedPhysId, existingGen)) {
        return { mode: "none", dialogDeferredPrep: false };
      }
      const dialogActive = isDialogActiveForPhysical(tabId, capturedPhysId, adoptedWarm);
      return {
        mode: "warm_reconnect",
        physicalAttachId: capturedPhysId,
        previousGeneration: existingGen,
        nextGeneration: existingGen,
        dialogDeferredPrep: dialogActive,
      };
    }

    // Cold SW adoption: strictly require a persisted attachmentGeneration on the
    // lease so we NEVER hijack a tab attached by DevTools or another extension.
    if (!lease?.attachmentGeneration) {
      return { mode: "none", dialogDeferredPrep: false };
    }
    if (deps.isPaused?.() || cdp.isUserDetached?.(tabId)) {
      return { mode: "none", dialogDeferredPrep: false };
    }

    let allocatedGen: AttachmentGeneration | undefined;
    let physicalAttachId: PhysicalAttachmentId | undefined;
    const isLeaseEligible = (expectedAttGen?: AttachmentGeneration): boolean => {
      // During host restart, leases are legitimately frozen within their grace
      // window. Accept still-matching non-expired leases (incl. frozen), while
      // rejecting released, replaced, or grace-expired leases.
      if (deps.policy.getLeaseForTab) {
        const liveLease = deps.policy.getLeaseForTab(tabId);
        const expired =
          liveLease?.graceExpiresAtMs !== undefined &&
          now() > liveLease.graceExpiresAtMs;
        return (
          liveLease !== undefined &&
          !expired &&
          liveLease.session === lease.session &&
          liveLease.leaseGeneration === lease.leaseGeneration &&
          liveLease.ownerConnectionId === lease.ownerConnectionId &&
          (expectedAttGen === undefined || liveLease.attachmentGeneration === expectedAttGen)
        );
      }
      if (deps.policy.isLeaseCurrent && deps.policy.makeOwnershipToken) {
        return deps.policy.isLeaseCurrent(deps.policy.makeOwnershipToken(lease));
      }
      return true;
    };

    const registerColdAdoptionSync = (
      gen: AttachmentGeneration,
      physId: PhysicalAttachmentId,
    ): InFlightColdAdoption => {
      clearRecentLocalDetachesForTab(tabId);
      const isDiscontinuous =
        lease.attachmentGeneration !== undefined &&
        pendingDiscontinuityGenByTab.get(tabId) === lease.attachmentGeneration;
      const record: InFlightColdAdoption = {
        gen,
        physId,
        previousPersistedGen: lease.attachmentGeneration,
        continuityPrevGen: isDiscontinuous ? undefined : lease.attachmentGeneration,
        discontinuous: isDiscontinuous,
        detachEpoch: cdp.getDetachEpoch?.(tabId),
      };
      let coldAdoptionSet = inFlightColdAdoptions.get(tabId);
      if (!coldAdoptionSet) {
        coldAdoptionSet = new Set();
        inFlightColdAdoptions.set(tabId, coldAdoptionSet);
      }
      coldAdoptionSet.add(record);
      if (lease.attachmentGeneration !== undefined && !isDiscontinuous) {
        deps.dialogCoordinator?.registerPendingColdTransition?.(
          tabId,
          lease.attachmentGeneration,
          gen,
          physId,
        );
      }
      return record;
    };

    const hasMatchingLivePublishedTab = (): boolean => {
      const liveTab = tabs.get(tabId);
      if (!liveTab || !cdp.isAttached(tabId)) return false;
      if (liveTab.logicalGeneration !== cdp.getAttachmentGeneration(tabId)) return false;
      if (cdp.getPhysicalAttachId && liveTab.physicalAttachId !== cdp.getPhysicalAttachId(tabId)) {
        return false;
      }
      return true;
    };
    const hasMidPersistReplacementAttach = (): boolean =>
      cdp.isAttached(tabId) && inFlightAttach.get(tabId)?.physicalAttachId !== undefined;

    let coldAdoptionRecord: InFlightColdAdoption | undefined;
    if (hasTwoStepRestore) {
      const committed = await withPendingColdRestoration(tabId, lease.attachmentGeneration, async () => {
        if (hasActiveLogicalReservation(tabId)) return undefined;
        const reservation = await cdp.reserveRestoredAttachmentGeneration!(tabId, preDetachEpoch);
        if (!reservation) return undefined;
        if (options?.isCurrent && !options.isCurrent()) return undefined;
        if (deps.isPaused?.()) return undefined;
        if (!isLeaseEligible(lease.attachmentGeneration)) return undefined;
        if (
          hasMatchingLivePublishedTab() ||
          hasMidPersistReplacementAttach() ||
          hasActiveLogicalReservation(tabId)
        ) {
          return undefined;
        }
        if (!cdp.commitRestoredAttachmentGeneration!(reservation)) return undefined;
        coldAdoptionRecord = registerColdAdoptionSync(
          reservation.generation,
          reservation.physicalAttachId,
        );
        return reservation;
      });
      if (!committed) {
        if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
          return makeTakeoverDeferredWarmResult(tabId);
        }
        return { mode: "none", dialogDeferredPrep: false };
      }
      allocatedGen = committed.generation;
      physicalAttachId = committed.physicalAttachId;
    } else {
      const fallbackResult = await withPendingColdRestorationToken(tabId, lease.attachmentGeneration, async () => {
        // Acyclic pre-wait loop BEFORE registering in pendingColdRestorationPromises
        // so competing attachOnly / reserveLogicalGeneration can never deadlock against us.
        while (true) {
          if (
            hasOutstandingTakeoverReservation(tabId) ||
            (options?.isCurrent && !options.isCurrent()) ||
            deps.isPaused?.() ||
            hasMatchingLivePublishedTab() ||
            hasMidPersistReplacementAttach() ||
            !isLeaseEligible(lease.attachmentGeneration)
          ) {
            return undefined;
          }
          const pendingAttach = inFlightAttach.get(tabId);
          if (pendingAttach) {
            await pendingAttach.promise.catch(() => undefined);
            continue;
          }
          const pendingReservations = activeLogicalReservations.get(tabId);
          if (pendingReservations && pendingReservations.size > 0) {
            await Promise.allSettled(Array.from(pendingReservations));
            continue;
          }
          break;
        }
        return withPendingColdRestorationPromise(tabId, async () => {
          if (
            hasOutstandingTakeoverReservation(tabId) ||
            (options?.isCurrent && !options.isCurrent()) ||
            deps.isPaused?.() ||
            hasMatchingLivePublishedTab() ||
            hasMidPersistReplacementAttach() ||
            !isLeaseEligible(lease.attachmentGeneration)
          ) {
            return undefined;
          }
          const staleTabBeforeAlloc = !cdp.isAttached(tabId) ? tabs.get(tabId) : undefined;
          const staleTabGenBeforeAlloc = staleTabBeforeAlloc?.logicalGeneration;
          const staleTabPhysBeforeAlloc = staleTabBeforeAlloc?.physicalAttachId;
          const gen = cdp.allocateRestoredAttachmentGeneration
            ? await cdp.allocateRestoredAttachmentGeneration(tabId, preDetachEpoch)
            : undefined;
          if (!gen) return undefined;
          const liveTabAfter = tabs.get(tabId);
          const inflightAfter = inFlightAttach.get(tabId);
          const isUnchangedStaleTab =
            liveTabAfter !== undefined &&
            liveTabAfter === staleTabBeforeAlloc &&
            liveTabAfter.logicalGeneration === staleTabGenBeforeAlloc &&
            liveTabAfter.physicalAttachId === staleTabPhysBeforeAlloc;
          const supersededByLiveTab =
            liveTabAfter !== undefined &&
            !isUnchangedStaleTab &&
            liveTabAfter.logicalGeneration !== undefined &&
            liveTabAfter.logicalGeneration !== gen;
          const supersededByInFlight =
            inflightAfter?.physicalAttachId !== undefined &&
            inflightAfter.logicalGeneration !== undefined &&
            inflightAfter.logicalGeneration !== gen;
          const stillEligible =
            !(options?.isCurrent && !options.isCurrent()) &&
            !deps.isPaused?.() &&
            !hasOutstandingTakeoverReservation(tabId) &&
            isLeaseEligible(lease.attachmentGeneration) &&
            !supersededByLiveTab &&
            !supersededByInFlight;
          const ownedByLiveOrInFlight =
            (!isUnchangedStaleTab && liveTabAfter?.logicalGeneration === gen) ||
            inflightAfter?.logicalGeneration === gen;
          if (!stillEligible) {
            if (cdp.getAttachmentGeneration(tabId) === gen && !ownedByLiveOrInFlight) {
              if (
                liveTabAfter !== undefined &&
                !isUnchangedStaleTab &&
                liveTabAfter.logicalGeneration !== undefined &&
                cdp.restoreAttachment
              ) {
                cdp.restoreAttachment(
                  tabId,
                  liveTabAfter.logicalGeneration,
                  liveTabAfter.physicalAttachId,
                );
              } else if (
                inflightAfter?.logicalGeneration !== undefined &&
                inflightAfter.physicalAttachId !== undefined &&
                cdp.restoreAttachment
              ) {
                cdp.restoreAttachment(
                  tabId,
                  inflightAfter.logicalGeneration,
                  inflightAfter.physicalAttachId,
                );
              } else {
                const ds = cdp.getDetachState?.(tabId);
                if (
                  ds !== "detaching" &&
                  ds !== "detach_failed" &&
                  !hasActiveLogicalReservation(tabId)
                ) {
                  cdp.clearLocalAttachment?.(tabId);
                }
              }
            }
            return undefined;
          }
          const physId = cdp.getPhysicalAttachId?.(tabId) ?? generatePhysicalAttachId();
          coldAdoptionRecord = registerColdAdoptionSync(gen, physId);
          return { gen, physId };
        });
      });
      if (!fallbackResult) {
        if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
          return makeTakeoverDeferredWarmResult(tabId);
        }
        return { mode: "none", dialogDeferredPrep: false };
      }
      allocatedGen = fallbackResult.gen;
      physicalAttachId = fallbackResult.physId;
    }

    try {
      const isSameColdAdoptionTarget = (): boolean =>
        cdp.getAttachmentGeneration(tabId) === allocatedGen &&
        (!cdp.getPhysicalAttachId || cdp.getPhysicalAttachId(tabId) === physicalAttachId);
      const canClearColdAdoptionLocal = (): boolean => {
        const ds = cdp.getDetachState?.(tabId);
        return (
          isSameColdAdoptionTarget() &&
          !hasMatchingLivePublishedTab() &&
          !hasMidPersistReplacementAttach() &&
          !hasActiveLogicalReservation(tabId) &&
          ds !== "detaching" &&
          ds !== "detach_failed"
        );
      };

      const isStillEligible = (expectedAttGen: AttachmentGeneration): boolean => {
        if (options?.isCurrent && !options.isCurrent()) return false;
        if (deps.isPaused?.()) return false;
        if (!cdp.isAttached(tabId)) return false;
        if (cdp.getAttachmentGeneration(tabId) !== allocatedGen) return false;
        if (cdp.getPhysicalAttachId && cdp.getPhysicalAttachId(tabId) !== physicalAttachId) {
          return false;
        }
        const liveTab = tabs.get(tabId);
        if (
          !liveTab ||
          liveTab.physicalAttachId !== physicalAttachId ||
          liveTab.logicalGeneration !== allocatedGen
        ) {
          return false;
        }
        return isLeaseEligible(expectedAttGen);
      };

      const isConfirmedDetached = (): boolean => {
        const detachState = cdp.getDetachState?.(tabId);
        return (
          !cdp.isAttached(tabId) &&
          detachState !== "detaching" &&
          detachState !== "detach_failed"
        );
      };

      // (a) Durably prepare dialog transition BEFORE rotating the lease generation.
      // Do NOT insert into tabs or publish onPhysicalAttach / emitPhysicalAttach yet.
      if (!cdp.isAttached(tabId)) {
        if (isConfirmedDetached()) {
          deps.dialogCoordinator?.clearDialogForTab?.(tabId, "browser");
          return { mode: "detached", dialogDeferredPrep: false };
        }
        return { mode: "none", dialogDeferredPrep: false };
      }
      if (!isSameColdAdoptionTarget() || hasMidPersistReplacementAttach()) {
        return { mode: "none", dialogDeferredPrep: false };
      }
      const discontinuousAtPrep =
        lease.attachmentGeneration !== undefined &&
        pendingDiscontinuityGenByTab.get(tabId) === lease.attachmentGeneration;
      let discontinuityInvalidatedDurably = false;
      if (discontinuousAtPrep) {
        if (deps.dialogCoordinator?.invalidateDiscontinuousDialog) {
          try {
            await deps.dialogCoordinator.invalidateDiscontinuousDialog(tabId, physicalAttachId);
          } catch (err) {
            if (canClearColdAdoptionLocal()) {
              cdp.clearLocalAttachment?.(tabId);
            }
            throw err;
          }
          if (
            cdp.isAttached(tabId) &&
            isSameColdAdoptionTarget() &&
            !hasMidPersistReplacementAttach()
          ) {
            discontinuityInvalidatedDurably = true;
            if (pendingDiscontinuityGenByTab.get(tabId) === lease.attachmentGeneration) {
              pendingDiscontinuityGenByTab.delete(tabId);
            }
            if (coldAdoptionRecord) {
              coldAdoptionRecord.discontinuous = false;
              coldAdoptionRecord.continuityPrevGen = lease.attachmentGeneration;
            }
            deps.dialogCoordinator?.registerPendingColdTransition?.(
              tabId,
              lease.attachmentGeneration,
              allocatedGen,
              physicalAttachId,
            );
            if (deps.dialogCoordinator?.prepareColdAdoptionTransition) {
              try {
                await deps.dialogCoordinator.prepareColdAdoptionTransition(
                  tabId,
                  lease.attachmentGeneration,
                  allocatedGen,
                );
              } catch (err) {
                if (canClearColdAdoptionLocal()) {
                  cdp.clearLocalAttachment?.(tabId);
                }
                throw err;
              }
            }
          }
        }
      } else if (deps.dialogCoordinator?.prepareColdAdoptionTransition) {
        try {
          await deps.dialogCoordinator.prepareColdAdoptionTransition(
            tabId,
            lease.attachmentGeneration,
            allocatedGen,
          );
        } catch (err) {
          if (canClearColdAdoptionLocal()) {
            cdp.clearLocalAttachment?.(tabId);
          }
          throw err;
        }
      }

      // (b) Re-check before persisting lease generation (order: superseded port -> detached -> gen/phys superseded -> paused).
      if (options?.isCurrent && !options.isCurrent()) {
        if (canClearColdAdoptionLocal()) {
          cdp.clearLocalAttachment?.(tabId);
        }
        return { mode: "none", dialogDeferredPrep: false };
      }
      if (!cdp.isAttached(tabId)) {
        if (isConfirmedDetached()) {
          deps.dialogCoordinator?.clearDialogForTab?.(tabId, "browser");
          return { mode: "detached", dialogDeferredPrep: false };
        }
        // Tab is detaching or detach_failed (not confirmed detached): preserve persisted dialog.
        return { mode: "none", dialogDeferredPrep: false };
      }
      if (!isSameColdAdoptionTarget()) {
        // Another attachment superseded us while still attached: do NOT touch dialog or cdp.
        return { mode: "none", dialogDeferredPrep: false };
      }
      if (deps.isPaused?.()) {
        if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
          return makeTakeoverDeferredWarmResult(tabId);
        }
        if (canClearColdAdoptionLocal()) {
          cdp.clearLocalAttachment?.(tabId);
        }
        return { mode: "none", dialogDeferredPrep: false };
      }

      // (c) Persist the new lease attachmentGeneration conditionally (propagate storage errors).
      let persistedOk: boolean;
      try {
        persistedOk = await deps.policy.updateAttachmentGenerationIfMatches(
          tabId,
          lease.attachmentGeneration,
          allocatedGen,
        );
      } catch (err) {
        // min-policy.ts already rolled back in-memory attachmentGeneration.
        if (canClearColdAdoptionLocal()) {
          cdp.clearLocalAttachment?.(tabId);
        }
        throw err;
      }

      if (!persistedOk) {
        if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
          return makeTakeoverDeferredWarmResult(tabId);
        }
        const liveLeaseAfterPersist = deps.policy.getLeaseForTab?.(tabId);
        if (
          liveLeaseAfterPersist?.attachmentGeneration === undefined &&
          isSameColdAdoptionTarget()
        ) {
          await rollbackUnpublishedTarget(
            tabId,
            "cold_adoption_rollback",
            allocatedGen,
            physicalAttachId,
            lease.attachmentGeneration,
          );
        } else if (canClearColdAdoptionLocal()) {
          cdp.clearLocalAttachment?.(tabId);
        }
        return { mode: "none", dialogDeferredPrep: false };
      }

      // persistedOk === true: distinguish confirmed physical detach from detaching/detach_failed or supersession.
      const handlePostPersistDetach = async (
        committedGen: AttachmentGeneration,
      ): Promise<AttachmentReconcileResult> => {
        if (!isConfirmedDetached()) {
          // Tab is detaching or detach_failed (not confirmed detached): preserve BOTH allocatedGen and persisted dialog.
          return { mode: "none", dialogDeferredPrep: false };
        }
        try {
          await deps.policy.updateAttachmentGenerationIfMatches(tabId, committedGen, undefined);
          if (deferredGenClears.get(tabId)?.expectedLogicalGeneration === committedGen) {
            deferredGenClears.delete(tabId);
          }
          clearRetryTimerIfEmpty();
          maybeRetirePendingDiscontinuityOnTerminalDetach(tabId, committedGen);
        } catch {
          enqueueDeferredGenClear(tabId, committedGen);
        }
        if (isConfirmedDetached() && !tabs.has(tabId)) {
          deps.dialogCoordinator?.clearDialogForTab?.(tabId, "browser");
          return { mode: "detached", dialogDeferredPrep: false };
        }
        return { mode: "none", dialogDeferredPrep: false };
      };
      if (!cdp.isAttached(tabId)) {
        return await handlePostPersistDetach(allocatedGen);
      }
      if (!isSameColdAdoptionTarget()) {
        // Superseded while still attached: do NOT clear dialog or clobber replacement attachment.
        return { mode: "none", dialogDeferredPrep: false };
      }

      const lateDiscontinuity =
        !discontinuousAtPrep &&
        lease.attachmentGeneration !== undefined &&
        pendingDiscontinuityGenByTab.get(tabId) === lease.attachmentGeneration;
      if (lateDiscontinuity && deps.dialogCoordinator?.invalidateDiscontinuousDialog) {
        try {
          await deps.dialogCoordinator.invalidateDiscontinuousDialog(tabId, physicalAttachId);
        } catch (err) {
          if (!cdp.isAttached(tabId)) {
            await handlePostPersistDetach(allocatedGen);
          } else if (isSameColdAdoptionTarget() && !hasActiveLogicalReservation(tabId)) {
            const detached = await rollbackUnpublishedTarget(
              tabId,
              "cold_adoption_late_invalidation_failed",
              allocatedGen,
              physicalAttachId,
              lease.attachmentGeneration,
            );
            if (detached) {
              await clearPersistedGeneration(tabId, allocatedGen);
            }
          }
          throw err;
        }
        if (!cdp.isAttached(tabId)) {
          return await handlePostPersistDetach(allocatedGen);
        }
        if (!isSameColdAdoptionTarget()) {
          return { mode: "none", dialogDeferredPrep: false };
        }
        discontinuityInvalidatedDurably = true;
        if (pendingDiscontinuityGenByTab.get(tabId) === lease.attachmentGeneration) {
          pendingDiscontinuityGenByTab.delete(tabId);
        }
        if (coldAdoptionRecord) {
          coldAdoptionRecord.discontinuous = false;
          coldAdoptionRecord.continuityPrevGen = lease.attachmentGeneration;
        }
        deps.dialogCoordinator?.registerPendingColdTransition?.(
          tabId,
          lease.attachmentGeneration,
          allocatedGen,
          physicalAttachId,
        );
      }

      // NOW commit tabs state and publish physical attach events.
      const discontinuousAtPublish = discontinuousAtPrep || lateDiscontinuity;
      const skipAdoptionForUninvalidatedDiscontinuity =
        discontinuousAtPublish && !discontinuityInvalidatedDurably;
      retireDisplacedPublishedBeforeReplace(tabId, physicalAttachId, {
        preservePersistedIfNoActiveDialog: !discontinuousAtPublish,
        skipDialogDetach: discontinuityInvalidatedDurably,
      });
      const state = getOrCreateTab(tabId);
      state.physicalAttachId = physicalAttachId;
      state.logicalGeneration = allocatedGen;
      state.readiness = "physically_attached";
      state.dialogObservableForPhysicalAttachId = undefined;
      state.preparedForPhysicalAttachId = undefined;
      state.pendingDialogAdoptionPrevGen = skipAdoptionForUninvalidatedDiscontinuity
        ? undefined
        : lease.attachmentGeneration;
      deferredGenClears.delete(tabId);
      if (discontinuousAtPublish || pendingDiscontinuityGenByTab.get(tabId) !== allocatedGen) {
        pendingDiscontinuityGenByTab.delete(tabId);
      }
      clearRetryTimerIfEmpty();
      clearRecentLocalDetachesForTab(tabId);

      if (
        skipAdoptionForUninvalidatedDiscontinuity &&
        deps.dialogCoordinator?.onReplacementAttachPublished
      ) {
        deps.dialogCoordinator.onReplacementAttachPublished(tabId, physicalAttachId, undefined, {
          physicalDiscontinuity: true,
        });
      } else {
        deps.dialogCoordinator?.onPhysicalAttach(tabId, physicalAttachId);
      }
      emitPhysicalAttach(tabId, physicalAttachId);

      // Re-check eligibility after publishing: retain pendingDialogAdoptionPrevGen
      // ONLY when superseded by a newer port while tab remains attached, unpaused,
      // and lease still holds allocatedGen.
      if (!isStillEligible(allocatedGen)) {
        if (cdp.isAttached(tabId) && hasActiveLogicalReservation(tabId)) {
          return makeTakeoverDeferredWarmResult(tabId);
        }
        const onlyPortSuperseded =
          options?.isCurrent !== undefined &&
          !options.isCurrent() &&
          !deps.isPaused?.() &&
          cdp.isAttached(tabId) &&
          cdp.getAttachmentGeneration(tabId) === allocatedGen &&
          isLeaseEligible(allocatedGen);
        if (onlyPortSuperseded) {
          return { mode: "none", dialogDeferredPrep: false };
        }
        state.pendingDialogAdoptionPrevGen = undefined;
        if (!isLeaseEligible(allocatedGen)) {
          await detachTab(tabId, "cold_adoption_rollback", {
            expectedPhysicalAttachId: physicalAttachId,
            expectedLogicalGeneration: allocatedGen,
            origin: "programmatic",
          });
        }
        return { mode: "none", dialogDeferredPrep: false };
      }

      if (skipAdoptionForUninvalidatedDiscontinuity) {
        return {
          mode: "cold_adoption",
          physicalAttachId,
          previousGeneration: lease.attachmentGeneration,
          nextGeneration: allocatedGen,
          dialogDeferredPrep: isDialogActiveForPhysical(tabId, physicalAttachId),
        };
      }

      const adoptedCold = await runOrJoinPendingDialogAdoption(
        tabId,
        state,
        physicalAttachId,
        allocatedGen,
        lease,
      );
      if (!isSameLiveAttachment(tabId, state, physicalAttachId, allocatedGen)) {
        return { mode: "none", dialogDeferredPrep: false };
      }
      const dialogActive = isDialogActiveForPhysical(tabId, physicalAttachId, adoptedCold);

      return {
        mode: "cold_adoption",
        physicalAttachId,
        previousGeneration: lease.attachmentGeneration,
        nextGeneration: allocatedGen,
        dialogDeferredPrep: dialogActive,
      };
    } finally {
      deps.dialogCoordinator?.clearPendingColdTransition?.(
        tabId,
        allocatedGen,
        physicalAttachId,
      );
      const currentSet = inFlightColdAdoptions.get(tabId);
      if (currentSet && coldAdoptionRecord !== undefined) {
        currentSet.delete(coldAdoptionRecord);
        if (currentSet.size === 0) {
          inFlightColdAdoptions.delete(tabId);
        }
      }
      pruneAttachCancelEpochsIfNeeded();
    }
  };

  const dispose = (): void => {
    disposed = true;
    recentLocalDetaches.length = 0;
    pendingColdRestorations.clear();
    pendingColdRestorationPromises.clear();
    activeLogicalReservations.clear();
    outstandingTakeoverReservations.clear();
    phaseADeferredReconnectTabs.clear();
    pendingDiscontinuityGenByTab.clear();
    attachCancelEpochByTab.clear();
    clearRetryTimer();
    unsubscribeDetach();
    unsubscribeOverflow?.();
  };

  return {
    getReadiness,
    getPhysicalAttachId,
    getAttachmentGeneration,
    attachOnly,
    ensureDialogObservable,
    ensureFullyPrepared,
    reserveLogicalGeneration,
    commitLogicalGeneration,
    abortReservedGeneration,
    detachTab,
    emergencyDetachAll,
    registerUser,
    countOtherUsers,
    isRecoveryEligible,
    reconcileAttachment,
    markUnprepared,
    onPhysicalDetach,
    subscribePhysicalLifecycle,
    clearPersistedGeneration,
    flushDeferredCleanups,
    getDeferredCleanupCount: () => deferredCleanups.size + deferredGenClears.size,
    dispose,
  };
}
