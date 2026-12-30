import type {
  AttachmentGeneration,
  BridgeEvent,
  DialogGeneration,
  DialogInfo,
  DialogInput,
  DialogType,
  UntrustedPageContent,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString, truncateMetadata } from "../shared/metadata.js";
import type { CdpEventPayload, CdpPort, StorageSessionLike } from "./debugger-transport.js";
import type {
  ActiveDialogRecord,
  DetachOrigin,
  DialogCoordinatorPort,
  DialogHandleResult,
  DialogOpeningEvent,
  DialogState,
  PhysicalAttachmentId,
  RequesterContext,
} from "./m3-ports.js";
import {
  type LeaseRecord,
  type MinPolicy,
  PolicyError,
  makeProtocolError,
} from "./min-policy.js";
import { wrapUntrustedContent } from "./provenance.js";

export const DIALOG_GEN_STORAGE_KEY = "agy_m3_dialog_gen_v1";
export const ACTIVE_DIALOGS_STORAGE_KEY = "agy_m3_active_dialogs_v1";
export const DIALOG_TAB_STORAGE_KEY_PREFIX = "agy_m3_dialog_tab_v1:";
export const DIALOG_TAB_ROTATION_KEY_PREFIX = "agy_m3_dialog_tab_rot_v1:";
export const DIALOG_GEN_BLOCK_SIZE = 1024n;
export const DIALOG_GEN_LOW_WATERMARK = 128n;
export const MAX_DIALOG_TEXT_BYTES = 8192;
export const MAX_DIALOG_URL_CHARS = 2048;
export const DEFAULT_FOLLOW_UP_SETTLE_MS = 100;
export const DEFAULT_CLOSED_SETTLE_MS = 75;

const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;
const REV_EPOCH_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const U64_MAX = 18446744073709551615n;
const MAX_CLOSED_GEN_HISTORY = 512;
const MAX_RECONCILING_RETRIES = 2;

export function getDialogTabStorageKey(tabId: number): string {
  return `${DIALOG_TAB_STORAGE_KEY_PREFIX}${tabId}`;
}

export function getDialogTabRotationStorageKey(tabId: number): string {
  return `${DIALOG_TAB_ROTATION_KEY_PREFIX}${tabId}`;
}

export function parsePendingPlaceholderEpoch(
  tabId: number,
  physId: PhysicalAttachmentId,
): number | undefined {
  const prefix = `phys-provisional-${tabId}:pending:`;
  if (!physId.startsWith(prefix)) return undefined;
  const raw = physId.slice(prefix.length);
  if (!/^\d+$/.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

export function isPlaceholderPhysicalId(tabId: number, physId: PhysicalAttachmentId): boolean {
  return physId === `phys-unknown-${tabId}` || physId.startsWith(`phys-provisional-${tabId}:`);
}

export function isPendingPlaceholderPhysicalId(
  tabId: number,
  physId: PhysicalAttachmentId,
): boolean {
  const prefix = `phys-provisional-${tabId}:pending`;
  return physId === prefix || physId.startsWith(`${prefix}:`);
}

export interface StorageRevision {
  readonly epoch: string;
  readonly seq: number;
}

const ZERO_REVISION: StorageRevision = { epoch: "0", seq: 0 };

function isValidStorageRevision(value: unknown): value is StorageRevision {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.epoch === "string" &&
    REV_EPOCH_PATTERN.test(r.epoch) &&
    typeof r.seq === "number" &&
    Number.isSafeInteger(r.seq) &&
    r.seq >= 0
  );
}

function compareStorageRevisions(a: StorageRevision, b: StorageRevision): number {
  const ae = BigInt(a.epoch);
  const be = BigInt(b.epoch);
  if (ae < be) return -1;
  if (ae > be) return 1;
  if (a.seq < b.seq) return -1;
  if (a.seq > b.seq) return 1;
  return 0;
}

interface PersistedTabDialogEnvelope {
  readonly tabId: number;
  readonly revision: StorageRevision;
  readonly kind: "dialog" | "absent";
  readonly record?: PersistedDialogRecord;
}

interface RecordLineage {
  readonly logicalGeneration: AttachmentGeneration | undefined;
  readonly pendingLogicalGeneration: AttachmentGeneration | undefined;
  readonly adoptionOriginLogicalGeneration: AttachmentGeneration | undefined;
}

function saveRecordLineage(rec: {
  logicalGeneration?: AttachmentGeneration;
  pendingLogicalGeneration?: AttachmentGeneration;
  adoptionOriginLogicalGeneration?: AttachmentGeneration;
}): RecordLineage {
  return {
    logicalGeneration: rec.logicalGeneration,
    pendingLogicalGeneration: rec.pendingLogicalGeneration,
    adoptionOriginLogicalGeneration: rec.adoptionOriginLogicalGeneration,
  };
}

function restoreRecordLineage(
  rec: {
    logicalGeneration?: AttachmentGeneration;
    pendingLogicalGeneration?: AttachmentGeneration;
    adoptionOriginLogicalGeneration?: AttachmentGeneration;
  },
  saved: RecordLineage,
): void {
  if (saved.logicalGeneration === undefined) {
    delete rec.logicalGeneration;
  } else {
    rec.logicalGeneration = saved.logicalGeneration;
  }
  if (saved.pendingLogicalGeneration === undefined) {
    delete rec.pendingLogicalGeneration;
  } else {
    rec.pendingLogicalGeneration = saved.pendingLogicalGeneration;
  }
  if (saved.adoptionOriginLogicalGeneration === undefined) {
    delete rec.adoptionOriginLogicalGeneration;
  } else {
    rec.adoptionOriginLogicalGeneration = saved.adoptionOriginLogicalGeneration;
  }
}

interface PersistedDialogGenState {
  nextBlockStart: string;
}

interface PersistedDialogRecord {
  tabId: number;
  physicalAttachId: PhysicalAttachmentId;
  logicalGeneration?: AttachmentGeneration;
  pendingLogicalGeneration?: AttachmentGeneration;
  adoptionOriginLogicalGeneration?: AttachmentGeneration;
  storageRevision?: StorageRevision;
  dialogGeneration: DialogGeneration;
  state: DialogState;
  info: DialogInfo;
  originatingFrameId?: string;
  originatingOriginAllowed: boolean;
  openedSeq: number;
}

interface InternalDialogRecord extends Omit<ActiveDialogRecord, "state"> {
  state: DialogState;
  logicalGeneration?: AttachmentGeneration;
  pendingLogicalGeneration?: AttachmentGeneration;
  adoptionOriginLogicalGeneration?: AttachmentGeneration;
  originatingUrl?: string;
  published: boolean;
}

export interface DialogCoordinatorDeps {
  cdp: Pick<CdpPort, "onEvent" | "sendCommand" | "getAttachmentGeneration" | "getPhysicalAttachId"> &
    Partial<Pick<CdpPort, "isAttached" | "getInFlightAttachTabs" | "getDetachEpoch">>;
  policy: Pick<MinPolicy, "checkUrlAllowed" | "isPaused" | "getLeaseForTab">;
  storage?: StorageSessionLike;
  dialogGenStorageKey?: string;
  activeDialogsStorageKey?: string;
  blockSize?: bigint;
  lowWatermark?: bigint;
  /** Bounded settle window waiting for a chained follow-up dialog after `Page.handleJavaScriptDialog` resolves. */
  followUpSettleMs?: number;
  /** Bounded settle window waiting for `Page.javascriptDialogClosed.result` after `Page.handleJavaScriptDialog` resolves. */
  closedSettleMs?: number;
  /** Optional pause check overriding `policy.isPaused()` (e.g. synchronous emergency-stop latch). */
  isPaused?: () => boolean;
  now?: () => number;
  /** Emits broker events (e.g. universally redacted `dialog.opened` and `dialog.closed`). */
  emitEvent?: (event: BridgeEvent) => void;
  /** Optional hook invoked when `"No dialog is showing"` clears a stale record (renderer health remains uncertified). */
  onStaleDialogCleared?: (tabId: number, dialogGeneration: DialogGeneration) => void;
  /** Optional resolver hook for checking originating frame policy at handle time. */
  isFrameAllowed?: (tabId: number, frameId: string) => boolean;
}

export interface DialogCoordinator extends DialogCoordinatorPort {
  /** Hydrates persisted dialog records and reserves the next monotonic `dialogGeneration` block. */
  load(): Promise<void>;
  /** Records a durable transition marker before rotating a lease's logical generation during cold adoption. */
  prepareColdAdoptionTransition(
    tabId: number,
    previousLogicalGen: AttachmentGeneration,
    nextLogicalGen: AttachmentGeneration,
  ): Promise<void>;
  /** Records a durable rotation marker BEFORE committing a logical-generation rotation to transport/lease. */
  prepareLogicalRotationTransition(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousLogicalGen: AttachmentGeneration | undefined,
    nextLogicalGen: AttachmentGeneration,
    pendingAdoptionPrevGen?: AttachmentGeneration,
    options?: { displacedPhysicalOwner?: boolean },
  ): Promise<void>;
  /** Reverts an uncommitted logical-generation rotation marker and enqueues a durable snapshot flush. */
  abortLogicalRotationTransition(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    nextLogicalGen: AttachmentGeneration,
  ): void;
  /** Tracks whether a tab has an active cold restoration in progress. */
  onColdRestorationStateChanged(tabId: number, active: boolean): void;
  /** Tracks whether a tab has an active replacement `attachOnly()` in progress. */
  onReplacementAttachStateChanged(tabId: number, active: boolean): void;
  /** Synchronously registers a cold transition marker immediately after transport commit. */
  registerPendingColdTransition(
    tabId: number,
    previousLogicalGen: AttachmentGeneration,
    nextLogicalGen: AttachmentGeneration,
    physicalAttachId?: PhysicalAttachmentId,
  ): void;
  /** Clears a pending cold transition marker when matching the expected successor/physical ID. */
  clearPendingColdTransition(
    tabId: number,
    expectedNextGen?: AttachmentGeneration,
    expectedPhysId?: PhysicalAttachmentId,
  ): void;
  /** Records a durable replacement-attach transition marker BEFORE advancing the lease's logical generation. */
  prepareReplacementDialogTransition(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    candidatePrevGens: readonly AttachmentGeneration[],
    anchorLeaseGen: AttachmentGeneration | undefined,
    nextLogicalGen: AttachmentGeneration,
  ): Promise<void>;
  /** Reverts an uncommitted replacement-attach transition marker and enqueues a durable snapshot flush. */
  abortReplacementDialogTransition(
    tabId: number,
    nextLogicalGen: AttachmentGeneration,
  ): void;
  /** Clears any leftover cold transition marker and transfers matching saved cold dialog lineage before delegating to `onPhysicalAttach` for a replacement attach. */
  onReplacementAttachPublished(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousColdGen?: AttachmentGeneration,
    options?: { physicalDiscontinuity?: boolean },
  ): void;
  /** Synchronously invalidates displaced dialog lineage on a physical discontinuity and awaits durable absence persistence (using overlapped direct write when `serializeTabPersist` is busy). */
  invalidateDiscontinuousDialog(
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
  ): Promise<void>;
  /** Detaches listeners. */
  dispose(): void;
}

function isValidDialogType(raw: unknown): raw is DialogType {
  return raw === "alert" || raw === "confirm" || raw === "prompt" || raw === "beforeunload";
}

function capDialogUrl(rawUrl: string): string {
  return truncateMetadata(sanitizeOutgoingString(rawUrl), MAX_DIALOG_URL_CHARS).value;
}

function wrapDialogText(origin: string, rawText: string): UntrustedPageContent {
  const wrapped = wrapUntrustedContent(origin, rawText, { maxBytes: MAX_DIALOG_TEXT_BYTES });
  // Construct strict 3-field UntrustedPageContent.
  return {
    origin: wrapped.content.origin,
    boundary: wrapped.content.boundary,
    content: wrapped.content.content,
  };
}

/**
 * Redacts sensitive URL components (path, query, fragment, credentials,
 * extension IDs) for direct IPC / broker broadcast events.
 */
export function redactDialogUrl(rawUrl: string): string {
  const trimmed = sanitizeOutgoingString(rawUrl).trim();
  if (trimmed === "") return "";
  if (trimmed.toLowerCase() === "about:blank") return "about:blank";
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "http:" || protocol === "https:") {
      return parsed.origin;
    }
    return "[redacted]";
  } catch {
    return "[redacted]";
  }
}

/**
 * Universally redacts `message`, `defaultPrompt`, and sensitive URL components
 * so unsolicited broker events and unauthorized callers never leak dialog content.
 */
export function redactDialogInfo(info: DialogInfo): DialogInfo {
  const redacted: DialogInfo = {
    dialogGeneration: info.dialogGeneration,
    dialogType: info.dialogType,
    hasBrowserHandler: info.hasBrowserHandler,
    message: wrapDialogText("opaque", "[redacted]"),
    url: redactDialogUrl(info.url),
  };
  if (info.defaultPrompt !== undefined && info.defaultPrompt !== null) {
    redacted.defaultPrompt = wrapDialogText("opaque", "[redacted]");
  } else {
    redacted.defaultPrompt = info.defaultPrompt ?? null;
  }
  return redacted;
}

function cloneDialogInfo(info: DialogInfo): DialogInfo {
  const copy: DialogInfo = {
    dialogGeneration: info.dialogGeneration,
    dialogType: info.dialogType,
    hasBrowserHandler: info.hasBrowserHandler,
    message: {
      origin: info.message.origin,
      boundary: info.message.boundary,
      content: info.message.content,
    },
    url: info.url,
  };
  if (info.defaultPrompt !== undefined && info.defaultPrompt !== null) {
    copy.defaultPrompt = {
      origin: info.defaultPrompt.origin,
      boundary: info.defaultPrompt.boundary,
      content: info.defaultPrompt.content,
    };
  } else if (info.defaultPrompt === null) {
    copy.defaultPrompt = null;
  }
  return copy;
}

function clonePersistedDialogRecord(rec: PersistedDialogRecord): PersistedDialogRecord {
  return {
    ...rec,
    ...(rec.storageRevision !== undefined
      ? { storageRevision: { ...rec.storageRevision } }
      : {}),
    info: cloneDialogInfo(rec.info),
  };
}

function clonePersistedEnvelope(env: PersistedTabDialogEnvelope): PersistedTabDialogEnvelope {
  return {
    tabId: env.tabId,
    revision: { ...env.revision },
    kind: env.kind,
    ...(env.record !== undefined ? { record: clonePersistedDialogRecord(env.record) } : {}),
  };
}

function isValidPersistedDialogRecord(value: unknown): value is PersistedDialogRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    typeof r.tabId !== "number" ||
    !Number.isInteger(r.tabId) ||
    r.tabId < 0 ||
    typeof r.physicalAttachId !== "string" ||
    r.physicalAttachId.length === 0 ||
    typeof r.dialogGeneration !== "string" ||
    !U64_DECIMAL_PATTERN.test(r.dialogGeneration) ||
    typeof r.originatingOriginAllowed !== "boolean" ||
    typeof r.openedSeq !== "number" ||
    !Number.isInteger(r.openedSeq) ||
    r.openedSeq < 0
  ) {
    return false;
  }
  if (
    r.pendingLogicalGeneration !== undefined &&
    (typeof r.pendingLogicalGeneration !== "string" ||
      !U64_DECIMAL_PATTERN.test(r.pendingLogicalGeneration))
  ) {
    return false;
  }
  if (
    r.adoptionOriginLogicalGeneration !== undefined &&
    (typeof r.adoptionOriginLogicalGeneration !== "string" ||
      !U64_DECIMAL_PATTERN.test(r.adoptionOriginLogicalGeneration))
  ) {
    return false;
  }
  if (r.storageRevision !== undefined && !isValidStorageRevision(r.storageRevision)) {
    return false;
  }
  if (
    r.state !== "absent" &&
    r.state !== "open" &&
    r.state !== "handling" &&
    r.state !== "uncertain" &&
    r.state !== "closed"
  ) {
    return false;
  }
  if (typeof r.info !== "object" || r.info === null || Array.isArray(r.info)) return false;
  const info = r.info as Record<string, unknown>;
  if (
    typeof info.dialogGeneration !== "string" ||
    !isValidDialogType(info.dialogType) ||
    typeof info.hasBrowserHandler !== "boolean" ||
    typeof info.url !== "string" ||
    typeof info.message !== "object" ||
    info.message === null
  ) {
    return false;
  }
  return true;
}

function isValidPersistedTabEnvelope(value: unknown): value is PersistedTabDialogEnvelope {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (
    typeof r.tabId !== "number" ||
    !Number.isInteger(r.tabId) ||
    r.tabId < 0 ||
    !isValidStorageRevision(r.revision)
  ) {
    return false;
  }
  if (r.kind === "absent") {
    return r.record === undefined;
  }
  if (r.kind === "dialog") {
    if (!isValidPersistedDialogRecord(r.record)) return false;
    return (
      r.record.tabId === r.tabId &&
      r.record.state !== "absent" &&
      r.record.state !== "closed"
    );
  }
  return false;
}

function isNoDialogShowingError(message: string): boolean {
  return message.toLowerCase().includes("no dialog is showing");
}

function isLeaseActiveForRequester(
  lease: LeaseRecord | undefined,
  requester: RequesterContext,
  nowMs: number,
): boolean {
  if (!lease) return false;
  if (lease.frozenAtMs !== undefined) return false;
  if (lease.graceExpiresAtMs !== undefined && nowMs > lease.graceExpiresAtMs) return false;
  if (!requester.clientSessionId || lease.clientSessionId !== requester.clientSessionId) {
    return false;
  }
  if (!requester.connectionId || lease.ownerConnectionId !== requester.connectionId) {
    return false;
  }
  if (requester.session !== undefined && lease.session !== requester.session) {
    return false;
  }
  return true;
}

/**
 * Coordinates serialized dialog opening, block-allocated synchronous monotonic
 * `dialogGeneration`, redacted broker events, authorized disclosure, origin and
 * pause enforcement, and cold-start recovery for persisted `handling`/`uncertain`
 * records.
 */
export function createDialogCoordinator(deps: DialogCoordinatorDeps): DialogCoordinator {
  const storage = deps.storage ?? globalThis.chrome?.storage?.session;
  const dialogGenKey = deps.dialogGenStorageKey ?? DIALOG_GEN_STORAGE_KEY;
  const activeDialogsKey = deps.activeDialogsStorageKey ?? ACTIVE_DIALOGS_STORAGE_KEY;
  const blockSize = deps.blockSize ?? DIALOG_GEN_BLOCK_SIZE;
  const lowWatermark = deps.lowWatermark ?? DIALOG_GEN_LOW_WATERMARK;
  const followUpSettleMs = Math.max(0, deps.followUpSettleMs ?? DEFAULT_FOLLOW_UP_SETTLE_MS);
  const closedSettleMs = Math.max(0, deps.closedSettleMs ?? DEFAULT_CLOSED_SETTLE_MS);
  const now = deps.now ?? (() => Date.now());

  if (blockSize < 1n) {
    throw new RangeError("blockSize must be >= 1n.");
  }

  // In-memory block starts pre-reserved for tests that omit storage hydration;
  // load() immediately replaces this with a durably persisted block.
  let nextDialogId = 1n;
  let reservedCeiling = storage ? 0n : 1n + blockSize;
  let exhausted = false;
  let refillPromise: Promise<void> | null = null;
  let nextEventSeq = 1;
  let sessionRevEpoch = 1n;
  let nextRevSeq = 1;
  const allocateStorageRevision = (): StorageRevision => ({
    epoch: sessionRevEpoch.toString(10),
    seq: nextRevSeq++,
  });
  const bumpSessionRevEpochIfNeeded = (rev: StorageRevision): void => {
    const revEpoch = BigInt(rev.epoch);
    if (revEpoch >= sessionRevEpoch) {
      sessionRevEpoch = revEpoch + 1n;
      nextRevSeq = 1;
    }
  };

  interface ColdTransitionRecord {
    readonly previousLogicalGen: AttachmentGeneration;
    readonly nextLogicalGen: AttachmentGeneration;
    readonly physicalAttachId: PhysicalAttachmentId | undefined;
  }
  interface PendingLogicalRotation {
    readonly physicalAttachId: PhysicalAttachmentId;
    readonly previousLogicalGen: AttachmentGeneration | undefined;
    readonly nextLogicalGen: AttachmentGeneration;
    readonly targetKind: "live" | "persisted" | "none";
    readonly liveRec?: InternalDialogRecord;
    readonly liveSeq?: number;
    readonly persistedRec?: PersistedDialogRecord;
    readonly prevPhysId?: PhysicalAttachmentId;
    readonly prevLogicalGen?: AttachmentGeneration;
    readonly prevPendingGen: AttachmentGeneration | undefined;
    readonly prevAdoptionOrigin?: AttachmentGeneration;
    durablePersisted: boolean;
  }
  const makeProvisionalPhysicalId = (
    tabId: number,
    logicalGeneration: AttachmentGeneration | undefined,
    hasPendingReplacement: boolean,
    pendingEpoch?: number,
  ): PhysicalAttachmentId =>
    logicalGeneration !== undefined
      ? `phys-provisional-${tabId}:${logicalGeneration}`
      : hasPendingReplacement
        ? pendingEpoch !== undefined
          ? `phys-provisional-${tabId}:pending:${pendingEpoch}`
          : `phys-provisional-${tabId}:pending`
        : `phys-unknown-${tabId}`;
  const matchesPersistedGeneration = (
    persisted: PersistedDialogRecord,
    expectedGen: AttachmentGeneration | undefined,
  ): boolean => {
    if (persisted.physicalAttachId.startsWith(`phys-provisional-${persisted.tabId}:pending`)) {
      return false;
    }
    if (persisted.logicalGeneration === undefined) {
      return true;
    }
    if (expectedGen === undefined) {
      return false;
    }
    return (
      persisted.logicalGeneration === expectedGen ||
      persisted.pendingLogicalGeneration === expectedGen ||
      persisted.adoptionOriginLogicalGeneration === expectedGen
    );
  };

  let disposed = false;
  let fullStorageScannedOnLoad = false;
  const hydratedTabIds = new Set<number>();
  const revisionFloorScannedTabs = new Set<number>();
  const inFlightFloorScanByTab = new Map<number, Promise<void>>();
  const activeHydrationTokensByTab = new Map<number, Set<{ cancelled: boolean }>>();
  const cancelActiveHydrationsForTab = (tabId: number): void => {
    const tokens = activeHydrationTokensByTab.get(tabId);
    if (!tokens) return;
    for (const token of tokens) {
      token.cancelled = true;
    }
  };
  const cancelAllActiveHydrations = (): void => {
    for (const tokens of activeHydrationTokensByTab.values()) {
      for (const token of tokens) {
        token.cancelled = true;
      }
    }
    activeHydrationTokensByTab.clear();
  };
  const markTabHydrated = (tabId: number): void => {
    cancelActiveHydrationsForTab(tabId);
    if (!fullStorageScannedOnLoad) {
      hydratedTabIds.delete(tabId);
      hydratedTabIds.add(tabId);
      if (hydratedTabIds.size > MAX_CLOSED_GEN_HISTORY) {
        for (const candidateTab of Array.from(hydratedTabIds)) {
          if (hydratedTabIds.size <= MAX_CLOSED_GEN_HISTORY) break;
          if (
            activeByTab.has(candidateTab) ||
            persistedByTab.has(candidateTab) ||
            dirtyTabsForRepair.has(candidateTab) ||
            pendingAbsenceTokenByTab.has(candidateTab) ||
            persistChainByTab.has(candidateTab) ||
            (activeSerializedPersistCountByTab.get(candidateTab) ?? 0) > 0 ||
            (activeWritesByTab.get(candidateTab) ?? 0) > 0
          ) {
            continue;
          }
          hydratedTabIds.delete(candidateTab);
        }
      }
    }
  };
  const markTabFloorScanned = (tabId: number): void => {
    if (!fullStorageScannedOnLoad) {
      revisionFloorScannedTabs.delete(tabId);
      revisionFloorScannedTabs.add(tabId);
      if (revisionFloorScannedTabs.size > MAX_CLOSED_GEN_HISTORY) {
        for (const candidateTab of Array.from(revisionFloorScannedTabs)) {
          if (revisionFloorScannedTabs.size <= MAX_CLOSED_GEN_HISTORY) break;
          if (
            activeByTab.has(candidateTab) ||
            persistedByTab.has(candidateTab) ||
            (activeWritesByTab.get(candidateTab) ?? 0) > 0
          ) {
            continue;
          }
          revisionFloorScannedTabs.delete(candidateTab);
        }
      }
    }
  };
  const persistChainByTab = new Map<number, Promise<void>>();
  const activeSerializedPersistCountByTab = new Map<number, number>();
  const activeWritesByTab = new Map<number, number>();
  const activeDirectWritesByTab = new Map<number, number>();
  interface RotKeyStateEntry {
    readonly kind: "dialog" | "absent";
    readonly rotRev: StorageRevision;
    supersededByTabKey?: StorageRevision;
  }
  const rotKeyStateByTab = new Map<number, RotKeyStateEntry>();
  const rotKeyScrubCandidateTabs = new Set<number>();
  const rotKeyWriteChainByTab = new Map<number, Promise<void>>();
  const inFlightRotKeyScrubTabs = new Set<number>();
  const rotKeyScrubAttempts = new Map<number, number>();
  const rotKeyScrubRequeueRequested = new Set<number>();
  let nextAbsenceTokenSeq = 1;
  const pendingAbsenceTokenByTab = new Map<number, number>();
  const pendingRollbackPersistCountByTab = new Map<number, number>();
  interface ActiveLoadOverlay {
    readonly touchedTabs: Set<number>;
    readonly latestEnvelopeByTab: Map<number, PersistedTabDialogEnvelope>;
    readonly latestRotStateByTab: Map<number, { kind: "dialog" | "absent"; rev: StorageRevision }>;
    readonly latestTabKeyRevByTab: Map<number, StorageRevision>;
  }
  let activeLoadOverlay: ActiveLoadOverlay | null = null;
  let loadChain: Promise<void> = Promise.resolve();
  let blockReserveChain: Promise<void> = Promise.resolve();
  const recordLoadOverlayMutation = (
    tabId: number,
    envelope?: PersistedTabDialogEnvelope,
  ): void => {
    if (activeLoadOverlay === null) return;
    activeLoadOverlay.touchedTabs.add(tabId);
    if (envelope !== undefined) {
      const prev = activeLoadOverlay.latestEnvelopeByTab.get(tabId);
      const winner = pickWinningEnvelope(prev, envelope);
      activeLoadOverlay.latestEnvelopeByTab.set(tabId, clonePersistedEnvelope(winner));
    }
  };
  const recordLoadOverlayRotState = (
    tabId: number,
    kind: "dialog" | "absent",
    rev: StorageRevision,
  ): void => {
    if (activeLoadOverlay === null) return;
    const prev = activeLoadOverlay.latestRotStateByTab.get(tabId);
    if (
      !prev ||
      compareStorageRevisions(rev, prev.rev) > 0 ||
      (compareStorageRevisions(rev, prev.rev) === 0 && kind === "absent" && prev.kind === "dialog")
    ) {
      activeLoadOverlay.latestRotStateByTab.set(tabId, { kind, rev: { ...rev } });
    }
  };
  const recordLoadOverlayTabKeyRev = (tabId: number, rev: StorageRevision): void => {
    if (activeLoadOverlay === null) return;
    const prev = activeLoadOverlay.latestTabKeyRevByTab.get(tabId);
    if (!prev || compareStorageRevisions(rev, prev) > 0) {
      activeLoadOverlay.latestTabKeyRevByTab.set(tabId, { ...rev });
    }
  };
  const enqueueRollbackPersist = (tabId: number): void => {
    if (!storage) return;
    pendingRollbackPersistCountByTab.set(
      tabId,
      (pendingRollbackPersistCountByTab.get(tabId) ?? 0) + 1,
    );
    void serializeTabPersist(tabId, async () => {
      await persistTabStateNow(tabId);
    })
      .catch(() => {
        markTabDirtyForRepair(tabId);
      })
      .finally(() => {
        const rem = (pendingRollbackPersistCountByTab.get(tabId) ?? 1) - 1;
        if (rem <= 0) {
          pendingRollbackPersistCountByTab.delete(tabId);
        } else {
          pendingRollbackPersistCountByTab.set(tabId, rem);
        }
      });
  };
  let rotKeyScrubTimer: ReturnType<typeof setTimeout> | null = null;
  const dirtyTabsForRepair = new Set<number>();
  let nextDirtyRepairTokenSeq = 1;
  const dirtyRepairTokenByTab = new Map<number, number>();
  const tabRepairAttempts = new Map<number, number>();
  const inFlightDirtyRepairTabs = new Set<number>();
  const dirtyRepairRequeueRequested = new Set<number>();
  let tabRepairTimer: ReturnType<typeof setTimeout> | null = null;
  const committedEnvelopeByTab = new Map<number, PersistedTabDialogEnvelope>();
  const committedAbsentOrder: number[] = [];
  let mirrorWriteEpoch = 0;
  let activeMirrorWrites = 0;
  let needsMirrorRepair = false;
  let mirrorRepairQueued = false;
  let mirrorRepairAttempts = 0;
  let mirrorRepairTimer: ReturnType<typeof setTimeout> | null = null;
  let mirrorRepairChain: Promise<void> = Promise.resolve();
  let nextAdoptionInvalidationRev = 1;
  const activeAdoptionsByTab = new Map<number, number>();
  const tabAdoptionInvalidationRevByTab = new Map<number, number>();
  const adoptionInvalidationWaitersByTab = new Map<number, Set<() => void>>();
  const coldRestoringTabs = new Map<number, number>();
  const replacementAttachingTabs = new Map<number, number>();
  const invalidateTabAdoptions = (tabId: number, options?: { wakeWaiters?: boolean }): void => {
    cancelActiveHydrationsForTab(tabId);
    tabAdoptionInvalidationRevByTab.set(tabId, ++nextAdoptionInvalidationRev);
    if (options?.wakeWaiters !== false) {
      const waiters = adoptionInvalidationWaitersByTab.get(tabId);
      if (waiters) {
        adoptionInvalidationWaitersByTab.delete(tabId);
        for (const wake of waiters) wake();
      }
    }
    if (
      (activeAdoptionsByTab.get(tabId) ?? 0) === 0 &&
      tabAdoptionInvalidationRevByTab.size > MAX_CLOSED_GEN_HISTORY
    ) {
      for (const candidateTab of Array.from(tabAdoptionInvalidationRevByTab.keys())) {
        if (tabAdoptionInvalidationRevByTab.size <= MAX_CLOSED_GEN_HISTORY) break;
        if ((activeAdoptionsByTab.get(candidateTab) ?? 0) > 0) continue;
        tabAdoptionInvalidationRevByTab.delete(candidateTab);
      }
    }
  };
  const wakeAllAdoptionInvalidationWaiters = (): void => {
    if (adoptionInvalidationWaitersByTab.size === 0) return;
    const allSets = Array.from(adoptionInvalidationWaitersByTab.values());
    adoptionInvalidationWaitersByTab.clear();
    for (const set of allSets) {
      for (const wake of set) wake();
    }
  };
  const setCommittedEnvelope = (tabId: number, env: PersistedTabDialogEnvelope): void => {
    const prev = committedEnvelopeByTab.get(tabId);
    if (prev && compareStorageRevisions(env.revision, prev.revision) <= 0) {
      if (
        env.kind === "absent" &&
        prev.kind === "dialog" &&
        compareStorageRevisions(env.revision, prev.revision) === 0
      ) {
        // Tie-break identical revision safely toward "absent".
      } else {
        return;
      }
    }
    committedEnvelopeByTab.set(tabId, clonePersistedEnvelope(env));
    const existingIdx = committedAbsentOrder.indexOf(tabId);
    if (existingIdx !== -1) {
      committedAbsentOrder.splice(existingIdx, 1);
    }
    if (env.kind === "absent") {
      committedAbsentOrder.push(tabId);
      let scanned = 0;
      while (
        committedAbsentOrder.length > MAX_CLOSED_GEN_HISTORY &&
        scanned < committedAbsentOrder.length
      ) {
        const oldest = committedAbsentOrder.shift()!;
        const oldestEnv = committedEnvelopeByTab.get(oldest);
        if (oldestEnv?.kind !== "absent") {
          continue;
        }
        if ((activeWritesByTab.get(oldest) ?? 0) > 0) {
          committedAbsentOrder.push(oldest);
          scanned += 1;
          continue;
        }
        committedEnvelopeByTab.delete(oldest);
      }
    }
  };
  const physicalAttachByTab = new Map<number, PhysicalAttachmentId>();
  const publishedLogicalGenByTab = new Map<number, AttachmentGeneration>();
  interface PendingReplacementTransition {
    readonly targetKind: "live" | "persisted";
    readonly liveRec?: InternalDialogRecord;
    readonly liveSeq?: number;
    persistedRec?: PersistedDialogRecord;
    readonly nextLogicalGen: AttachmentGeneration;
    readonly savedLineage: RecordLineage;
    readonly prevPhysId?: PhysicalAttachmentId;
    readonly boundPhysId?: PhysicalAttachmentId;
  }
  const activeColdTransitionsByTab = new Map<number, ColdTransitionRecord>();
  const pendingLogicalRotationsByTab = new Map<number, PendingLogicalRotation>();
  const pendingReplacementTransitionsByTab = new Map<number, PendingReplacementTransition>();
  const activeByTab = new Map<number, InternalDialogRecord>();
  const persistedByTab = new Map<number, PersistedDialogRecord>();
  const closedGenerations = new Set<DialogGeneration>();
  const closedGenerationOrder: DialogGeneration[] = [];

  const openingListenersByTab = new Map<number, Set<(event: DialogOpeningEvent) => void>>();
  const stateWaitersByTab = new Map<
    number,
    Set<{ active: boolean; resolve: (info: DialogInfo | null) => void; cleanup: () => void }>
  >();
  const closeResolversByGen = new Map<
    DialogGeneration,
    (event: { accepted: boolean }) => void
  >();

  const recordClosedGeneration = (gen: DialogGeneration): void => {
    if (closedGenerations.has(gen)) return;
    closedGenerations.add(gen);
    closedGenerationOrder.push(gen);
    while (closedGenerationOrder.length > MAX_CLOSED_GEN_HISTORY) {
      const oldest = closedGenerationOrder.shift();
      if (oldest !== undefined) {
        closedGenerations.delete(oldest);
      }
    }
  };

  const serializeTabPersist = <T>(tabId: number, fn: () => Promise<T>): Promise<T> => {
    const prevChain = persistChainByTab.get(tabId) ?? Promise.resolve();
    const run = async (): Promise<T> => {
      activeSerializedPersistCountByTab.set(
        tabId,
        (activeSerializedPersistCountByTab.get(tabId) ?? 0) + 1,
      );
      try {
        return await fn();
      } finally {
        const rem = (activeSerializedPersistCountByTab.get(tabId) ?? 1) - 1;
        if (rem <= 0) {
          activeSerializedPersistCountByTab.delete(tabId);
        } else {
          activeSerializedPersistCountByTab.set(tabId, rem);
        }
      }
    };
    const next = prevChain.then(run, run);
    const settledChain = next.then(
      () => undefined,
      () => undefined,
    );
    persistChainByTab.set(tabId, settledChain);
    void settledChain.finally(() => {
      if (persistChainByTab.get(tabId) === settledChain) {
        persistChainByTab.delete(tabId);
      }
    });
    return next;
  };

  const reserveBlockFrom = (
    requestedStart: bigint,
    options?: { advanceCursor?: boolean },
  ): Promise<void> => {
    const advanceCursor = options?.advanceCursor !== false;
    const run = async (): Promise<void> => {
      const floor = nextDialogId > reservedCeiling ? nextDialogId : reservedCeiling;
      const effectiveStart = requestedStart > floor ? requestedStart : floor;
      if (effectiveStart > U64_MAX) {
        if (!advanceCursor && nextDialogId <= U64_MAX && nextDialogId < reservedCeiling) {
          return;
        }
        exhausted = true;
        nextDialogId = U64_MAX + 1n;
        reservedCeiling = 0n;
        throw new PolicyError(
          makeProtocolError(
            "INTERNAL_ERROR",
            "dialogGeneration u64::MAX exhausted.",
            "not_started",
            false,
          ),
        );
      }
      const maxEndExclusive = U64_MAX + 1n;
      const end =
        effectiveStart + blockSize <= maxEndExclusive
          ? effectiveStart + blockSize
          : maxEndExclusive;
      if (storage) {
        const payload: PersistedDialogGenState = { nextBlockStart: end.toString(10) };
        await storage.set({ [dialogGenKey]: payload });
      }
      if (advanceCursor && effectiveStart > nextDialogId) {
        nextDialogId = effectiveStart;
      }
      if (end > reservedCeiling) {
        reservedCeiling = end;
      }
      exhausted = false;
    };
    const next = blockReserveChain.then(run, run);
    blockReserveChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const refillBlockAsync = (): void => {
    if (refillPromise || exhausted || !storage) return;
    if (reservedCeiling > U64_MAX) return;
    const p = reserveBlockFrom(reservedCeiling, { advanceCursor: false })
      .catch(() => {
        // Keep current remaining IDs usable; allocation will throw once exhausted.
      })
      .finally(() => {
        if (refillPromise === p) {
          refillPromise = null;
        }
      });
    refillPromise = p;
  };

  const allocateDialogGenerationSync = (): DialogGeneration => {
    if (exhausted || nextDialogId > U64_MAX) {
      throw new PolicyError(
        makeProtocolError(
          "INTERNAL_ERROR",
          "dialogGeneration u64::MAX exhausted.",
          "not_started",
          false,
        ),
      );
    }
    if (nextDialogId >= reservedCeiling) {
      if (!storage) {
        const maxEndExclusive = U64_MAX + 1n;
        const end =
          nextDialogId + blockSize <= maxEndExclusive ? nextDialogId + blockSize : maxEndExclusive;
        reservedCeiling = end;
      } else {
        refillBlockAsync();
        throw new PolicyError(
          makeProtocolError(
            "INTERNAL_ERROR",
            "dialogGeneration block exhausted awaiting persistence.",
            "not_started",
            false,
          ),
        );
      }
    }

    const allocated = nextDialogId.toString(10);
    nextDialogId += 1n;
    if (storage && reservedCeiling - nextDialogId <= lowWatermark) {
      refillBlockAsync();
    }
    return allocated;
  };

  const buildCurrentTabEnvelope = (
    tabId: number,
    revision: StorageRevision,
  ): PersistedTabDialogEnvelope => {
    const rec = activeByTab.get(tabId);
    if (rec && rec.state !== "absent" && rec.state !== "closed") {
      return {
        tabId,
        revision,
        kind: "dialog",
        record: {
          tabId: rec.tabId,
          physicalAttachId: rec.physicalAttachId,
          logicalGeneration: rec.logicalGeneration,
          pendingLogicalGeneration: rec.pendingLogicalGeneration,
          ...(rec.adoptionOriginLogicalGeneration !== undefined
            ? { adoptionOriginLogicalGeneration: rec.adoptionOriginLogicalGeneration }
            : {}),
          storageRevision: revision,
          dialogGeneration: rec.dialogGeneration,
          state: rec.state,
          info: cloneDialogInfo(rec.info),
          originatingFrameId: rec.originatingFrameId,
          originatingOriginAllowed: rec.originatingOriginAllowed,
          openedSeq: rec.openedSeq,
        },
      };
    }
    const persisted = persistedByTab.get(tabId);
    if (
      persisted &&
      !closedGenerations.has(persisted.dialogGeneration) &&
      persisted.state !== "absent" &&
      persisted.state !== "closed"
    ) {
      return {
        tabId,
        revision,
        kind: "dialog",
        record: {
          ...persisted,
          storageRevision: revision,
          info: cloneDialogInfo(persisted.info),
        },
      };
    }
    return { tabId, revision, kind: "absent" };
  };

  const buildActiveDialogsMirror = (
    overrideTabId?: number,
    overrideEnvelope?: PersistedTabDialogEnvelope,
  ): PersistedDialogRecord[] => {
    const records: PersistedDialogRecord[] = [];
    if (
      overrideTabId !== undefined &&
      overrideEnvelope !== undefined &&
      overrideEnvelope.kind === "dialog" &&
      overrideEnvelope.record !== undefined &&
      !closedGenerations.has(overrideEnvelope.record.dialogGeneration) &&
      overrideEnvelope.record.state !== "absent" &&
      overrideEnvelope.record.state !== "closed"
    ) {
      records.push({
        ...overrideEnvelope.record,
        info: cloneDialogInfo(overrideEnvelope.record.info),
      });
    }
    for (const [otherTabId, env] of committedEnvelopeByTab.entries()) {
      if (otherTabId === overrideTabId) continue;
      if (env.kind !== "dialog" || !env.record) continue;
      if (closedGenerations.has(env.record.dialogGeneration)) continue;
      if (env.record.state === "absent" || env.record.state === "closed") continue;
      records.push({
        ...env.record,
        info: cloneDialogInfo(env.record.info),
      });
    }
    return records;
  };

  const scheduleBoundedMirrorRepairRetry = (): void => {
    if (!storage || disposed || mirrorRepairTimer !== null) return;
    if (mirrorRepairAttempts >= MAX_RECONCILING_RETRIES) return;
    mirrorRepairAttempts += 1;
    mirrorRepairTimer = setTimeout(() => {
      mirrorRepairTimer = null;
      if (disposed) return;
      scheduleActiveDialogsMirrorRepair();
    }, 0);
  };

  const scheduleActiveDialogsMirrorRepair = (): void => {
    if (!storage || disposed) return;
    if (activeMirrorWrites > 0 || mirrorRepairQueued) {
      needsMirrorRepair = true;
      return;
    }
    needsMirrorRepair = false;
    mirrorRepairQueued = true;
    const run = async (): Promise<void> => {
      mirrorRepairQueued = false;
      needsMirrorRepair = false;
      if (disposed) return;
      const overlappedAtStart = activeMirrorWrites > 0;
      const writeEpoch = ++mirrorWriteEpoch;
      activeMirrorWrites += 1;
      let succeeded = false;
      try {
        await storage.set({ [activeDialogsKey]: buildActiveDialogsMirror() });
        succeeded = true;
      } catch {
        // Bounded retry scheduled in finally.
      } finally {
        activeMirrorWrites -= 1;
        const overlapped =
          overlappedAtStart || mirrorWriteEpoch !== writeEpoch || activeMirrorWrites > 0;
        if (overlapped || needsMirrorRepair || !succeeded) {
          if (activeMirrorWrites > 0) {
            needsMirrorRepair = true;
          } else if (!succeeded) {
            needsMirrorRepair = true;
            scheduleBoundedMirrorRepairRetry();
          } else {
            scheduleActiveDialogsMirrorRepair();
          }
        } else {
          mirrorRepairAttempts = 0;
        }
      }
    };
    mirrorRepairChain = mirrorRepairChain.then(run, run);
  };

  const scheduleDirtyTabRepair = (resetBudget = false): void => {
    if (!storage || disposed || dirtyTabsForRepair.size === 0) return;
    if (resetBudget) {
      for (const t of dirtyTabsForRepair) {
        if (inFlightDirtyRepairTabs.has(t)) {
          dirtyRepairRequeueRequested.add(t);
        } else if ((tabRepairAttempts.get(t) ?? 0) >= MAX_RECONCILING_RETRIES) {
          tabRepairAttempts.set(t, MAX_RECONCILING_RETRIES - 1);
        }
      }
    }
    let hasEligible = false;
    for (const t of dirtyTabsForRepair) {
      if (
        !inFlightDirtyRepairTabs.has(t) &&
        (tabRepairAttempts.get(t) ?? 0) < MAX_RECONCILING_RETRIES
      ) {
        hasEligible = true;
        break;
      }
    }
    if (!hasEligible || tabRepairTimer !== null) return;
    tabRepairTimer = setTimeout(() => {
      tabRepairTimer = null;
      if (disposed) return;
      void flushDirtyTabsNow();
    }, 0);
  };

  const markTabDirtyForRepair = (tabId: number): void => {
    if (!storage || disposed) return;
    dirtyTabsForRepair.add(tabId);
    dirtyRepairTokenByTab.set(tabId, nextDirtyRepairTokenSeq++);
    scheduleDirtyTabRepair(false);
  };

  const mergeRotKeyEntry = (
    existing: RotKeyStateEntry | undefined,
    kind: "dialog" | "absent",
    rev: StorageRevision,
    supersededByTabKey?: StorageRevision,
  ): RotKeyStateEntry => {
    let winKind: "dialog" | "absent" = kind;
    let winRev: StorageRevision = rev;
    if (existing) {
      const cmp = compareStorageRevisions(rev, existing.rotRev);
      if (cmp < 0) {
        winKind = existing.kind;
        winRev = existing.rotRev;
      } else if (cmp === 0 && existing.kind === "absent" && kind === "dialog") {
        winKind = "absent";
        winRev = existing.rotRev;
      }
    }
    let maxSup: StorageRevision | undefined;
    for (const cand of [existing?.supersededByTabKey, supersededByTabKey]) {
      if (cand && compareStorageRevisions(cand, winRev) > 0) {
        if (!maxSup || compareStorageRevisions(cand, maxSup) > 0) {
          maxSup = cand;
        }
      }
    }
    return {
      kind: winKind,
      rotRev: { ...winRev },
      ...(maxSup ? { supersededByTabKey: { ...maxSup } } : {}),
    };
  };

  const enqueueRotKeyWrite = <T>(tabId: number, fn: () => Promise<T>): Promise<T> => {
    const prevChain = rotKeyWriteChainByTab.get(tabId) ?? Promise.resolve();
    const next = prevChain.then(fn, fn);
    const settledChain = next.then(
      () => undefined,
      () => undefined,
    );
    rotKeyWriteChainByTab.set(tabId, settledChain);
    void settledChain.finally(() => {
      if (rotKeyWriteChainByTab.get(tabId) === settledChain) {
        rotKeyWriteChainByTab.delete(tabId);
      }
    });
    return next;
  };

  const isRotKeyScrubEligible = (tabId: number): boolean => {
    if (!storage || disposed) return false;
    const entry = rotKeyStateByTab.get(tabId);
    if (!entry || entry.kind !== "dialog") return false;
    if ((activeDirectWritesByTab.get(tabId) ?? 0) > 0) return false;
    return (
      entry.supersededByTabKey !== undefined &&
      compareStorageRevisions(entry.supersededByTabKey, entry.rotRev) > 0
    );
  };

  const setRotKeyStateEntry = (tabId: number, entry: RotKeyStateEntry): void => {
    rotKeyStateByTab.delete(tabId);
    rotKeyStateByTab.set(tabId, entry);
    if (entry.kind === "dialog") {
      rotKeyScrubCandidateTabs.add(tabId);
    } else {
      rotKeyScrubCandidateTabs.delete(tabId);
    }
  };

  const deleteRotKeyStateEntry = (tabId: number): void => {
    rotKeyStateByTab.delete(tabId);
    rotKeyScrubCandidateTabs.delete(tabId);
  };

  const pruneIdleRotKeyAbsences = (): void => {
    if (activeLoadOverlay !== null || rotKeyStateByTab.size <= MAX_CLOSED_GEN_HISTORY) {
      return;
    }
    for (const [candidateTab, entry] of Array.from(rotKeyStateByTab.entries())) {
      if (rotKeyStateByTab.size <= MAX_CLOSED_GEN_HISTORY) break;
      if (entry.kind !== "absent") continue;
      if (
        (activeWritesByTab.get(candidateTab) ?? 0) > 0 ||
        (activeDirectWritesByTab.get(candidateTab) ?? 0) > 0
      ) {
        continue;
      }
      deleteRotKeyStateEntry(candidateTab);
    }
  };

  const recordRotKeyState = (
    tabId: number,
    kind: "dialog" | "absent",
    rev: StorageRevision,
  ): void => {
    if (kind === "absent" && compareStorageRevisions(rev, ZERO_REVISION) === 0) {
      return;
    }
    const prev = rotKeyStateByTab.get(tabId);
    const merged = mergeRotKeyEntry(prev, kind, rev);
    setRotKeyStateEntry(tabId, merged);
    if (
      !prev ||
      prev.kind !== merged.kind ||
      compareStorageRevisions(prev.rotRev, merged.rotRev) !== 0 ||
      merged.kind === "absent"
    ) {
      rotKeyScrubAttempts.delete(tabId);
      rotKeyScrubRequeueRequested.delete(tabId);
    }
    recordLoadOverlayRotState(tabId, kind, rev);
    pruneIdleRotKeyAbsences();
  };

  const markRotKeySupersededByTabKeyIfNewer = (
    tabId: number,
    tabKeyRev: StorageRevision,
  ): void => {
    const entry = rotKeyStateByTab.get(tabId);
    if (!entry) return;
    if (compareStorageRevisions(tabKeyRev, entry.rotRev) <= 0) return;
    if (
      !entry.supersededByTabKey ||
      compareStorageRevisions(tabKeyRev, entry.supersededByTabKey) > 0
    ) {
      entry.supersededByTabKey = { ...tabKeyRev };
    }
  };

  const flushRotKeyScrubsNow = (): void => {
    if (!storage || disposed) return;
    for (const tabId of Array.from(rotKeyScrubCandidateTabs)) {
      if (inFlightRotKeyScrubTabs.has(tabId)) continue;
      if ((rotKeyScrubAttempts.get(tabId) ?? 0) >= MAX_RECONCILING_RETRIES) continue;
      if (!isRotKeyScrubEligible(tabId)) continue;
      const initialEntry = rotKeyStateByTab.get(tabId);
      if (!initialEntry || initialEntry.kind !== "dialog") continue;
      inFlightRotKeyScrubTabs.add(tabId);
      const scrubbedRotRev = initialEntry.rotRev;
      const run = async (): Promise<void> => {
        if (disposed || !isRotKeyScrubEligible(tabId)) return;
        const curEntryBeforeSet = rotKeyStateByTab.get(tabId);
        if (
          !curEntryBeforeSet ||
          curEntryBeforeSet.kind !== "dialog" ||
          compareStorageRevisions(curEntryBeforeSet.rotRev, scrubbedRotRev) !== 0
        ) {
          return;
        }
        const curAttempts = rotKeyScrubAttempts.get(tabId) ?? 0;
        if (curAttempts >= MAX_RECONCILING_RETRIES) return;
        rotKeyScrubAttempts.set(tabId, curAttempts + 1);
        const scrubEnvelope: PersistedTabDialogEnvelope = {
          tabId,
          revision: ZERO_REVISION,
          kind: "absent",
        };
        await storage.set({ [getDialogTabRotationStorageKey(tabId)]: scrubEnvelope });
        const curEntry = rotKeyStateByTab.get(tabId);
        if (
          curEntry !== undefined &&
          curEntry.kind === "dialog" &&
          compareStorageRevisions(curEntry.rotRev, scrubbedRotRev) === 0 &&
          (activeDirectWritesByTab.get(tabId) ?? 0) === 0
        ) {
          deleteRotKeyStateEntry(tabId);
          rotKeyScrubAttempts.delete(tabId);
          rotKeyScrubRequeueRequested.delete(tabId);
        }
      };
      void enqueueRotKeyWrite(tabId, run)
        .catch(() => undefined)
        .finally(() => {
          inFlightRotKeyScrubTabs.delete(tabId);
          const requeued = rotKeyScrubRequeueRequested.delete(tabId);
          if (!disposed && isRotKeyScrubEligible(tabId)) {
            if (requeued && (rotKeyScrubAttempts.get(tabId) ?? 0) >= MAX_RECONCILING_RETRIES) {
              rotKeyScrubAttempts.set(tabId, MAX_RECONCILING_RETRIES - 1);
            }
            maybeScheduleRotKeyScrub(tabId);
          }
        });
    }
  };

  const maybeScheduleRotKeyScrub = (tabId: number): void => {
    if (!isRotKeyScrubEligible(tabId)) return;
    if (inFlightRotKeyScrubTabs.has(tabId)) return;
    if ((rotKeyScrubAttempts.get(tabId) ?? 0) >= MAX_RECONCILING_RETRIES) return;
    if (rotKeyScrubTimer !== null) return;
    rotKeyScrubTimer = setTimeout(() => {
      rotKeyScrubTimer = null;
      if (disposed) return;
      flushRotKeyScrubsNow();
    }, 0);
  };

  const ensureTabRevisionFloorScanned = async (tabId: number): Promise<void> => {
    if (!storage || fullStorageScannedOnLoad || revisionFloorScannedTabs.has(tabId)) {
      return;
    }
    const existing = inFlightFloorScanByTab.get(tabId);
    if (existing) {
      await existing;
      return;
    }
    const scanPromise = (async () => {
      const tabKey = getDialogTabStorageKey(tabId);
      const rotKey = getDialogTabRotationStorageKey(tabId);
      const raw = await storage.get([tabKey, rotKey]);
      let diskTabKeyRev: StorageRevision | undefined;
      for (const [k, v] of [
        [tabKey, raw[tabKey]],
        [rotKey, raw[rotKey]],
      ] as const) {
        if (!isValidPersistedTabEnvelope(v)) continue;
        if (v.tabId !== tabId) continue;
        if (k !== tabKey && k !== rotKey) continue;
        bumpSessionRevEpochIfNeeded(v.revision);
        if (k === rotKey) {
          recordRotKeyState(tabId, v.kind, v.revision);
        } else if (
          !diskTabKeyRev ||
          compareStorageRevisions(v.revision, diskTabKeyRev) > 0
        ) {
          diskTabKeyRev = v.revision;
        }
      }
      if (diskTabKeyRev) {
        markRotKeySupersededByTabKeyIfNewer(tabId, diskTabKeyRev);
      }
      markTabFloorScanned(tabId);
    })();
    inFlightFloorScanByTab.set(tabId, scanPromise);
    try {
      await scanPromise;
    } finally {
      if (inFlightFloorScanByTab.get(tabId) === scanPromise) {
        inFlightFloorScanByTab.delete(tabId);
      }
    }
  };

  const flushDirtyTabsNow = async (): Promise<void> => {
    if (!storage || disposed || dirtyTabsForRepair.size === 0) return;
    const eligible: number[] = [];
    for (const t of Array.from(dirtyTabsForRepair)) {
      if (
        !inFlightDirtyRepairTabs.has(t) &&
        (tabRepairAttempts.get(t) ?? 0) < MAX_RECONCILING_RETRIES
      ) {
        eligible.push(t);
      }
    }
    for (const t of eligible) {
      inFlightDirtyRepairTabs.add(t);
      let failed = false;
      void serializeTabPersist(t, async () => {
        if (disposed || !dirtyTabsForRepair.has(t)) return;
        const curAttempts = tabRepairAttempts.get(t) ?? 0;
        if (curAttempts >= MAX_RECONCILING_RETRIES) return;
        tabRepairAttempts.set(t, curAttempts + 1);
        await persistTabStateNow(t);
      })
        .catch(() => {
          failed = true;
        })
        .finally(() => {
          inFlightDirtyRepairTabs.delete(t);
          const requeued = dirtyRepairRequeueRequested.delete(t);
          if (disposed || !dirtyTabsForRepair.has(t)) return;
          if (requeued && (tabRepairAttempts.get(t) ?? 0) >= MAX_RECONCILING_RETRIES) {
            tabRepairAttempts.set(t, MAX_RECONCILING_RETRIES - 1);
          }
          if (failed || requeued) {
            scheduleDirtyTabRepair(false);
          }
        });
    }
  };

  const persistTabStateNow = async (
    tabId: number,
    options?: {
      sameTabOverlappedDirect?: boolean;
      onFailureBeforeRepair?: () => void;
    },
  ): Promise<boolean> => {
    if (!storage) return false;
    const isDirect = options?.sameTabOverlappedDirect === true;
    activeWritesByTab.set(tabId, (activeWritesByTab.get(tabId) ?? 0) + 1);
    if (isDirect) {
      activeDirectWritesByTab.set(tabId, (activeDirectWritesByTab.get(tabId) ?? 0) + 1);
    }
    try {
      const executeWrite = async (): Promise<boolean> => {
        await ensureTabRevisionFloorScanned(tabId);
        markTabHydrated(tabId);
        const revision = allocateStorageRevision();
        const absenceTokenAtStart = pendingAbsenceTokenByTab.get(tabId);
        const dirtyTokenAtStart = dirtyRepairTokenByTab.get(tabId);
        const envelope = buildCurrentTabEnvelope(tabId, revision);
        const mirror = buildActiveDialogsMirror(tabId, envelope);
        const tabKey = getDialogTabStorageKey(tabId);
        const rotKey = getDialogTabRotationStorageKey(tabId);
        const payload: Record<string, unknown> = {
          [activeDialogsKey]: mirror,
        };
        if (isDirect) {
          payload[rotKey] = envelope;
          if (envelope.kind === "dialog") {
            recordRotKeyState(tabId, "dialog", envelope.revision);
          }
        } else {
          payload[tabKey] = envelope;
        }
        const overlappedAtStart = activeMirrorWrites > 0;
        const writeEpoch = ++mirrorWriteEpoch;
        activeMirrorWrites += 1;
        let overlapped!: boolean;
        try {
          await storage.set(payload);
          setCommittedEnvelope(tabId, envelope);
          recordLoadOverlayMutation(tabId, envelope);
          if (isDirect && envelope.kind === "absent") {
            recordRotKeyState(tabId, "absent", envelope.revision);
          }
          if (!isDirect) {
            recordLoadOverlayTabKeyRev(tabId, envelope.revision);
            markRotKeySupersededByTabKeyIfNewer(tabId, envelope.revision);
            if (dirtyRepairTokenByTab.get(tabId) === dirtyTokenAtStart) {
              dirtyTabsForRepair.delete(tabId);
              dirtyRepairTokenByTab.delete(tabId);
              tabRepairAttempts.delete(tabId);
              dirtyRepairRequeueRequested.delete(tabId);
            }
            if (
              absenceTokenAtStart !== undefined &&
              pendingAbsenceTokenByTab.get(tabId) === absenceTokenAtStart
            ) {
              pendingAbsenceTokenByTab.delete(tabId);
            }
          }
          if (dirtyTabsForRepair.size > 0) {
            scheduleDirtyTabRepair(true);
          }
          for (const t of Array.from(rotKeyScrubCandidateTabs)) {
            if (!isRotKeyScrubEligible(t)) continue;
            const attempts = rotKeyScrubAttempts.get(t) ?? 0;
            if (inFlightRotKeyScrubTabs.has(t) && attempts >= MAX_RECONCILING_RETRIES - 1) {
              rotKeyScrubRequeueRequested.add(t);
            } else if (!inFlightRotKeyScrubTabs.has(t) && attempts >= MAX_RECONCILING_RETRIES) {
              rotKeyScrubAttempts.set(t, MAX_RECONCILING_RETRIES - 1);
              maybeScheduleRotKeyScrub(t);
            }
          }
        } catch (err) {
          options?.onFailureBeforeRepair?.();
          throw err;
        } finally {
          activeMirrorWrites -= 1;
          overlapped =
            overlappedAtStart || mirrorWriteEpoch !== writeEpoch || activeMirrorWrites > 0;
          if (overlapped || needsMirrorRepair) {
            if (activeMirrorWrites > 0) {
              needsMirrorRepair = true;
            } else {
              scheduleActiveDialogsMirrorRepair();
            }
          }
        }
        if (!overlapped) {
          mirrorRepairAttempts = 0;
        }
        return !overlapped;
      };
      if (isDirect) {
        return await enqueueRotKeyWrite(tabId, executeWrite);
      }
      return await executeWrite();
    } finally {
      const remWrites = (activeWritesByTab.get(tabId) ?? 1) - 1;
      if (remWrites <= 0) {
        activeWritesByTab.delete(tabId);
      } else {
        activeWritesByTab.set(tabId, remWrites);
      }
      if (isDirect) {
        const remDirect = (activeDirectWritesByTab.get(tabId) ?? 1) - 1;
        if (remDirect <= 0) {
          activeDirectWritesByTab.delete(tabId);
        } else {
          activeDirectWritesByTab.set(tabId, remDirect);
        }
      }
      maybeScheduleRotKeyScrub(tabId);
    }
  };

  const writeActiveDialogsSnapshot = (
    tabId: number,
    token?: {
      physicalAttachId: PhysicalAttachmentId;
      openedSeq: number;
      record?: InternalDialogRecord;
    },
  ): void => {
    if (!storage) return;
    markTabHydrated(tabId);
    void serializeTabPersist(tabId, async () => {
      // Guard against late persistence resurrecting a closed or replaced dialog.
      if (token) {
        const live = activeByTab.get(tabId);
        if (
          !live ||
          live.openedSeq !== token.openedSeq ||
          (token.record !== undefined
            ? live !== token.record
            : live.physicalAttachId !== token.physicalAttachId)
        ) {
          return;
        }
      }

      await persistTabStateNow(tabId);
    }).catch(() => {
      markTabDirtyForRepair(tabId);
    });
  };

  const markPendingAbsence = (tabId: number): number => {
    const token = nextAbsenceTokenSeq++;
    pendingAbsenceTokenByTab.set(tabId, token);
    markTabHydrated(tabId);
    return token;
  };

  const persistRemovalIfStillAbsentOrNewer = (
    tabId: number,
    closedPhysId: PhysicalAttachmentId,
    closedSeq: number,
  ): void => {
    if (!storage) return;
    const token = markPendingAbsence(tabId);
    void serializeTabPersist(tabId, async () => {
      const live = activeByTab.get(tabId);
      if (
        live &&
        live.physicalAttachId === closedPhysId &&
        live.openedSeq === closedSeq
      ) {
        // Record was not actually cleared.
        if (pendingAbsenceTokenByTab.get(tabId) === token) {
          pendingAbsenceTokenByTab.delete(tabId);
        }
        return;
      }
      await persistTabStateNow(tabId);
    }).catch(() => {
      markTabDirtyForRepair(tabId);
    });
  };

  const persistLazyAbsenceTombstone = (tabId: number): void => {
    if (!storage) return;
    const token = markPendingAbsence(tabId);
    void serializeTabPersist(tabId, async () => {
      if (activeByTab.has(tabId) || persistedByTab.has(tabId)) {
        if (pendingAbsenceTokenByTab.get(tabId) === token) {
          pendingAbsenceTokenByTab.delete(tabId);
        }
        return;
      }
      await persistTabStateNow(tabId);
    }).catch(() => {
      markTabDirtyForRepair(tabId);
    });
  };

  const retireActiveRecord = (tabId: number, record: InternalDialogRecord): void => {
    if (activeByTab.get(tabId) !== record) return;
    recordLoadOverlayMutation(tabId);
    const stalePhysId = record.physicalAttachId;
    const staleSeq = record.openedSeq;
    markTabHydrated(tabId);
    activeByTab.delete(tabId);
    persistedByTab.delete(tabId);
    persistRemovalIfStillAbsentOrNewer(tabId, stalePhysId, staleSeq);
    closeResolversByGen.delete(record.dialogGeneration);
    resolveStateWaiters(tabId, false, null);
  };

  const resolveStateWaiters = (tabId: number, active: boolean, info: DialogInfo | null): void => {
    const waiters = stateWaitersByTab.get(tabId);
    if (!waiters || waiters.size === 0) return;
    for (const waiter of Array.from(waiters)) {
      if (waiter.active === active) {
        waiters.delete(waiter);
        waiter.cleanup();
        waiter.resolve(info ? cloneDialogInfo(info) : null);
      }
    }
    if (waiters.size === 0) {
      stateWaitersByTab.delete(tabId);
    }
  };

  const emitOpeningListeners = (event: DialogOpeningEvent): void => {
    const listeners = openingListenersByTab.get(event.tabId);
    if (!listeners || listeners.size === 0) return;
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const checkOriginAllowed = (
    tabId: number,
    rawUrl: string,
    frameId: string | undefined,
  ): { ok: true } | { ok: false; code: "OWN_ORIGIN_BLOCKED" | "PROTECTED_ORIGIN"; message: string } => {
    if (frameId && deps.isFrameAllowed && !deps.isFrameAllowed(tabId, frameId)) {
      const urlCheck = deps.policy.checkUrlAllowed(rawUrl);
      if (!urlCheck.ok && urlCheck.error.code === "OWN_ORIGIN_BLOCKED") {
        return {
          ok: false,
          code: "OWN_ORIGIN_BLOCKED",
          message: urlCheck.error.message,
        };
      }
      return {
        ok: false,
        code: "PROTECTED_ORIGIN",
        message: "Originating frame is protected and cannot be controlled.",
      };
    }

    const urlCheck = deps.policy.checkUrlAllowed(rawUrl);
    if (!urlCheck.ok) {
      if (urlCheck.error.code === "OWN_ORIGIN_BLOCKED") {
        return { ok: false, code: "OWN_ORIGIN_BLOCKED", message: urlCheck.error.message };
      }
      // Fail closed on ALL non-allowed URLs (including INVALID_PARAMS / empty / malformed).
      return {
        ok: false,
        code: "PROTECTED_ORIGIN",
        message: urlCheck.error.message,
      };
    }
    return { ok: true };
  };

  const handleDialogOpeningEvent = (
    tabId: number,
    source: chrome.debugger.DebuggerSession,
    params: Record<string, unknown>,
    eventAttachmentGen?: AttachmentGeneration,
  ): void => {
    const dialogType = isValidDialogType(params.type) ? params.type : "alert";
    const rawUrl = typeof params.url === "string" ? params.url : "";
    const cappedUrl = capDialogUrl(rawUrl);
    const rawMessage = typeof params.message === "string" ? params.message : "";
    const rawDefaultPrompt =
      typeof params.defaultPrompt === "string" ? params.defaultPrompt : undefined;
    const hasBrowserHandler = Boolean(params.hasBrowserHandler);
    const originatingFrameId =
      typeof params.frameId === "string"
        ? params.frameId
        : typeof source.sessionId === "string"
          ? undefined
          : undefined;

    const liveTransportGen = deps.cdp.getAttachmentGeneration(tabId);
    const liveTransportPhysId = deps.cdp.getPhysicalAttachId?.(tabId);
    const cachedPhysId = physicalAttachByTab.get(tabId);
    const cachedPublishedGen = publishedLogicalGenByTab.get(tabId);
    const logicalGeneration = eventAttachmentGen ?? liveTransportGen;
    const hasPendingCdpAttach = deps.cdp.getInFlightAttachTabs?.().includes(tabId) === true;
    const isColdRestoring = (coldRestoringTabs.get(tabId) ?? 0) > 0;
    const hasPendingReplacementAttach =
      (replacementAttachingTabs.get(tabId) ?? 0) > 0 || (hasPendingCdpAttach && !isColdRestoring);
    const transportDetached = deps.cdp.isAttached?.(tabId) === false;
    const transportDetachedWithPendingReplacement =
      hasPendingReplacementAttach && transportDetached;
    const identitylessColdRestoration =
      isColdRestoring &&
      liveTransportGen === undefined &&
      liveTransportPhysId === undefined &&
      logicalGeneration === undefined;
    const belongsToLiveTransport =
      liveTransportPhysId !== undefined &&
      (eventAttachmentGen === undefined ||
        liveTransportGen === undefined ||
        eventAttachmentGen === liveTransportGen);
    const cachedMatchesEventGen =
      !transportDetachedWithPendingReplacement &&
      !identitylessColdRestoration &&
      !(transportDetached && liveTransportPhysId === undefined && logicalGeneration === undefined) &&
      cachedPhysId !== undefined &&
      (logicalGeneration === undefined ||
        cachedPublishedGen === undefined ||
        cachedPublishedGen === logicalGeneration);
    const physicalAttachId = belongsToLiveTransport
      ? liveTransportPhysId
      : cachedMatchesEventGen
        ? cachedPhysId
        : (liveTransportPhysId ??
            makeProvisionalPhysicalId(
              tabId,
              logicalGeneration,
              transportDetachedWithPendingReplacement,
              deps.cdp.getDetachEpoch?.(tabId),
            ));
    const dialogGeneration = allocateDialogGenerationSync();
    const openedSeq = nextEventSeq++;

    const info: DialogInfo = {
      dialogGeneration,
      dialogType,
      hasBrowserHandler,
      message: wrapDialogText(rawUrl, rawMessage),
      url: cappedUrl,
      defaultPrompt:
        rawDefaultPrompt !== undefined ? wrapDialogText(rawUrl, rawDefaultPrompt) : null,
    };

    const originCheck = checkOriginAllowed(tabId, rawUrl, originatingFrameId);
    const coldTransition = activeColdTransitionsByTab.get(tabId);
    let effectiveLogicalGen = logicalGeneration;
    let pendingLogicalGeneration: AttachmentGeneration | undefined;
    let adoptionOriginLogicalGeneration: AttachmentGeneration | undefined;
    if (
      coldTransition !== undefined &&
      logicalGeneration === coldTransition.nextLogicalGen &&
      (coldTransition.physicalAttachId === undefined ||
        physicalAttachId === coldTransition.physicalAttachId ||
        isPlaceholderPhysicalId(tabId, physicalAttachId))
    ) {
      effectiveLogicalGen = coldTransition.previousLogicalGen;
      pendingLogicalGeneration = coldTransition.nextLogicalGen;
    }
    const pendingRotation = pendingLogicalRotationsByTab.get(tabId);
    if (
      pendingRotation !== undefined &&
      (pendingRotation.physicalAttachId === physicalAttachId ||
        isPlaceholderPhysicalId(tabId, physicalAttachId))
    ) {
      if (pendingLogicalGeneration !== undefined) {
        adoptionOriginLogicalGeneration = adoptionOriginLogicalGeneration ?? effectiveLogicalGen;
        effectiveLogicalGen =
          pendingRotation.previousLogicalGen ?? pendingLogicalGeneration ?? effectiveLogicalGen;
        pendingLogicalGeneration = pendingRotation.nextLogicalGen;
      } else {
        pendingLogicalGeneration = pendingRotation.nextLogicalGen;
        if (
          effectiveLogicalGen === pendingRotation.nextLogicalGen &&
          pendingRotation.previousLogicalGen !== undefined
        ) {
          effectiveLogicalGen = pendingRotation.previousLogicalGen;
        }
      }
    }
    const record: InternalDialogRecord = {
      tabId,
      physicalAttachId,
      logicalGeneration: effectiveLogicalGen,
      pendingLogicalGeneration,
      ...(adoptionOriginLogicalGeneration !== undefined ? { adoptionOriginLogicalGeneration } : {}),
      dialogGeneration,
      state: "open",
      info,
      originatingFrameId,
      originatingUrl: rawUrl,
      originatingOriginAllowed: originCheck.ok,
      openedSeq,
      published: physicalAttachByTab.get(tabId) === physicalAttachId,
    };

    recordLoadOverlayMutation(tabId);
    markTabHydrated(tabId);
    pendingAbsenceTokenByTab.delete(tabId);
    activeByTab.set(tabId, record);
    persistedByTab.delete(tabId);
    writeActiveDialogsSnapshot(tabId, { physicalAttachId, openedSeq, record });

    // Notify internal opening listeners synchronously so normal lanes block immediately.
    emitOpeningListeners({
      tabId,
      physicalAttachId,
      dialogGeneration,
      info: cloneDialogInfo(info),
      openedSeq,
    });
    resolveStateWaiters(tabId, true, info);

    // Broadcast UNIVERSALLY REDACTED dialog.opened event on the broker stream.
    deps.emitEvent?.({
      type: "dialog.opened",
      tabId,
      dialog: redactDialogInfo(info),
    });
  };

  const handleDialogClosedEvent = (
    tabId: number,
    params: Record<string, unknown>,
  ): void => {
    // Map CDP `result` -> wire `accepted`. NEVER read or copy CDP `userInput`.
    const accepted = Boolean(params.result);
    const record = activeByTab.get(tabId);
    if (!record) {
      // Also clear matching persisted record so a closed dialog cannot resurrect on cold start.
      const persisted = persistedByTab.get(tabId);
      if (persisted) {
        recordLoadOverlayMutation(tabId);
        markTabHydrated(tabId);
        persistedByTab.delete(tabId);
        recordClosedGeneration(persisted.dialogGeneration);
        persistRemovalIfStillAbsentOrNewer(tabId, persisted.physicalAttachId, persisted.openedSeq);
      } else if (storage && !fullStorageScannedOnLoad && !hydratedTabIds.has(tabId)) {
        recordLoadOverlayMutation(tabId);
        markTabHydrated(tabId);
        persistLazyAbsenceTombstone(tabId);
      }
      return;
    }

    const closedGen = record.dialogGeneration;
    const closedPhysId = record.physicalAttachId;
    const closedSeq = record.openedSeq;
    recordLoadOverlayMutation(tabId);
    markTabHydrated(tabId);
    activeByTab.delete(tabId);
    persistedByTab.delete(tabId);
    recordClosedGeneration(closedGen);
    persistRemovalIfStillAbsentOrNewer(tabId, closedPhysId, closedSeq);

    const resolver = closeResolversByGen.get(closedGen);
    if (resolver) {
      closeResolversByGen.delete(closedGen);
      resolver({ accepted });
    }

    resolveStateWaiters(tabId, false, null);

    deps.emitEvent?.({
      type: "dialog.closed",
      tabId,
      dialogGeneration: closedGen,
      accepted,
    });
  };

  const handleCdpEvent = (event: CdpEventPayload): void => {
    const tabId = event.source.tabId;
    if (typeof tabId !== "number") return;
    const liveTransportGen = deps.cdp.getAttachmentGeneration(tabId);
    if (
      event.attachmentGeneration !== undefined &&
      liveTransportGen !== undefined &&
      event.attachmentGeneration !== liveTransportGen
    ) {
      return;
    }
    const params =
      event.params && typeof event.params === "object"
        ? (event.params as Record<string, unknown>)
        : {};

    if (event.method === "Page.javascriptDialogOpening") {
      handleDialogOpeningEvent(tabId, event.source, params, event.attachmentGeneration);
    } else if (event.method === "Page.javascriptDialogClosed") {
      handleDialogClosedEvent(tabId, params);
    }
  };

  const unsubscribeCdp = deps.cdp.onEvent(handleCdpEvent);

  const pickWinningEnvelope = (
    current: PersistedTabDialogEnvelope | undefined,
    candidate: PersistedTabDialogEnvelope,
  ): PersistedTabDialogEnvelope => {
    if (!current) return candidate;
    const cmp = compareStorageRevisions(candidate.revision, current.revision);
    if (cmp > 0) return candidate;
    if (cmp === 0 && candidate.kind === "absent" && current.kind === "dialog") {
      return candidate;
    }
    return current;
  };

  const reconcileEnvelopeCandidate = (
    winners: Map<number, PersistedTabDialogEnvelope>,
    candidate: PersistedTabDialogEnvelope,
  ): void => {
    bumpSessionRevEpochIfNeeded(candidate.revision);
    winners.set(candidate.tabId, pickWinningEnvelope(winners.get(candidate.tabId), candidate));
  };

  const hydrateTabIfNeeded = async (tabId: number): Promise<void> => {
    if (
      !storage ||
      fullStorageScannedOnLoad ||
      hydratedTabIds.has(tabId) ||
      dirtyTabsForRepair.has(tabId) ||
      pendingAbsenceTokenByTab.has(tabId)
    ) {
      return;
    }
    const token = { cancelled: false };
    let tokens = activeHydrationTokensByTab.get(tabId);
    if (!tokens) {
      tokens = new Set();
      activeHydrationTokensByTab.set(tabId, tokens);
    }
    tokens.add(token);
    const tabKey = getDialogTabStorageKey(tabId);
    const rotKey = getDialogTabRotationStorageKey(tabId);
    let raw: Record<string, unknown>;
    try {
      raw = await storage.get([tabKey, rotKey]);
    } finally {
      const curTokens = activeHydrationTokensByTab.get(tabId);
      if (curTokens) {
        curTokens.delete(token);
        if (curTokens.size === 0) activeHydrationTokensByTab.delete(tabId);
      }
    }
    const candidates: PersistedTabDialogEnvelope[] = [];
    const rotObservations: Array<{ kind: "dialog" | "absent"; rev: StorageRevision }> = [];
    let diskTabKeyRev: StorageRevision | undefined;
    for (const [k, v] of [
      [tabKey, raw[tabKey]],
      [rotKey, raw[rotKey]],
    ] as const) {
      if (!isValidPersistedTabEnvelope(v)) continue;
      if (v.tabId !== tabId) continue;
      if (k !== tabKey && k !== rotKey) continue;
      bumpSessionRevEpochIfNeeded(v.revision);
      if (k === rotKey) {
        rotObservations.push({ kind: v.kind, rev: v.revision });
      } else if (!diskTabKeyRev || compareStorageRevisions(v.revision, diskTabKeyRev) > 0) {
        diskTabKeyRev = v.revision;
      }
      candidates.push(v);
    }
    if (
      token.cancelled ||
      disposed ||
      hydratedTabIds.has(tabId) ||
      dirtyTabsForRepair.has(tabId) ||
      pendingAbsenceTokenByTab.has(tabId)
    ) {
      return;
    }
    for (const obs of rotObservations) {
      recordRotKeyState(tabId, obs.kind, obs.rev);
    }
    if (diskTabKeyRev) {
      markRotKeySupersededByTabKeyIfNewer(tabId, diskTabKeyRev);
    }
    markTabFloorScanned(tabId);
    markTabHydrated(tabId);
    if (candidates.length === 0) return;
    let winner = committedEnvelopeByTab.get(tabId);
    for (const cand of candidates) {
      winner = pickWinningEnvelope(winner, cand);
    }
    if (!winner) return;
    setCommittedEnvelope(tabId, winner);
    if (!activeByTab.has(tabId)) {
      if (
        winner.kind === "dialog" &&
        winner.record &&
        !closedGenerations.has(winner.record.dialogGeneration)
      ) {
        persistedByTab.set(tabId, clonePersistedDialogRecord(winner.record));
      } else {
        persistedByTab.delete(tabId);
      }
    }
    maybeScheduleRotKeyScrub(tabId);
  };

  interface LoadSnapshotData {
    readonly scannedFull: boolean;
    readonly fullRaw: Record<string, unknown> | undefined;
    readonly perTabRaw: Record<string, unknown> | undefined;
    readonly winners: Map<number, PersistedTabDialogEnvelope>;
    readonly mirrorTabIds: Set<number>;
    readonly prevRotEntries: Map<number, RotKeyStateEntry>;
  }

  const collectLoadSnapshots = async (): Promise<LoadSnapshotData> => {
    let fullRaw: Record<string, unknown> | undefined;
    try {
      const candidate = await (
        storage!.get as (keys?: string | string[] | null) => Promise<Record<string, unknown>>
      )(null);
      if (
        candidate &&
        typeof candidate === "object" &&
        !Array.isArray(candidate) &&
        Object.keys(candidate).length > 0
      ) {
        fullRaw = candidate;
      }
    } catch {
      fullRaw = undefined;
    }

    const scannedFull = fullRaw !== undefined;
    const raw: Record<string, unknown> = scannedFull
      ? fullRaw!
      : await storage!.get([dialogGenKey, activeDialogsKey]);

    const genRaw = raw[dialogGenKey] as Partial<PersistedDialogGenState> | undefined;
    let start = 1n;
    if (
      genRaw &&
      typeof genRaw === "object" &&
      typeof genRaw.nextBlockStart === "string" &&
      U64_DECIMAL_PATTERN.test(genRaw.nextBlockStart)
    ) {
      start = BigInt(genRaw.nextBlockStart);
    }
    if (start < nextDialogId) {
      start = nextDialogId;
    }
    await reserveBlockFrom(start, { advanceCursor: true });
    const curEpochBase = nextDialogId > start ? nextDialogId : start;
    if (curEpochBase > sessionRevEpoch) {
      sessionRevEpoch = curEpochBase;
      nextRevSeq = 1;
    }

    const winners = new Map<number, PersistedTabDialogEnvelope>();
    const mirrorTabIds = new Set<number>();
    const savedDialogs = raw[activeDialogsKey];
    if (Array.isArray(savedDialogs)) {
      for (const entry of savedDialogs) {
        if (!isValidPersistedDialogRecord(entry)) continue;
        if (entry.state === "absent" || entry.state === "closed") continue;
        const rev = entry.storageRevision ?? ZERO_REVISION;
        mirrorTabIds.add(entry.tabId);
        reconcileEnvelopeCandidate(winners, {
          tabId: entry.tabId,
          revision: rev,
          kind: "dialog",
          record: entry,
        });
      }
    }

    const prevRotEntries = new Map<number, RotKeyStateEntry>();
    for (const [t, entry] of rotKeyStateByTab.entries()) {
      prevRotEntries.set(t, {
        kind: entry.kind,
        rotRev: { ...entry.rotRev },
        ...(entry.supersededByTabKey
          ? { supersededByTabKey: { ...entry.supersededByTabKey } }
          : {}),
      });
    }

    let perTabRaw: Record<string, unknown> | undefined;
    if (!scannedFull && mirrorTabIds.size > 0) {
      const perTabKeys: string[] = [];
      for (const t of mirrorTabIds) {
        perTabKeys.push(getDialogTabStorageKey(t), getDialogTabRotationStorageKey(t));
      }
      perTabRaw = await storage!.get(perTabKeys);
    }
    return { scannedFull, fullRaw, perTabRaw, winners, mirrorTabIds, prevRotEntries };
  };

  const mergeRotKeyRevisionsOnLoad = (
    prevRotEntries: Map<number, RotKeyStateEntry>,
    overlayRotStates: Map<number, { kind: "dialog" | "absent"; rev: StorageRevision }>,
  ): void => {
    const mergeLiveRotState = (
      tabId: number,
      kind: "dialog" | "absent",
      rev: StorageRevision,
      supersededByTabKey?: StorageRevision,
    ): void => {
      if (kind === "absent" && compareStorageRevisions(rev, ZERO_REVISION) === 0) {
        return;
      }
      const prev = rotKeyStateByTab.get(tabId);
      const merged = mergeRotKeyEntry(prev, kind, rev, supersededByTabKey);
      setRotKeyStateEntry(tabId, merged);
      if (
        !prev ||
        prev.kind !== merged.kind ||
        compareStorageRevisions(prev.rotRev, merged.rotRev) !== 0 ||
        merged.kind === "absent"
      ) {
        rotKeyScrubAttempts.delete(tabId);
        rotKeyScrubRequeueRequested.delete(tabId);
      }
    };
    for (const [tabId, prevEntry] of prevRotEntries.entries()) {
      mergeLiveRotState(
        tabId,
        prevEntry.kind,
        prevEntry.rotRev,
        prevEntry.supersededByTabKey,
      );
    }
    for (const [tabId, overlayState] of overlayRotStates.entries()) {
      mergeLiveRotState(tabId, overlayState.kind, overlayState.rev);
    }
  };

  const mergeTabOnLoad = (
    tabId: number,
    diskWinner: PersistedTabDialogEnvelope | undefined,
    mutatedOrOwned: boolean,
    overlay: ActiveLoadOverlay,
    prevCommitted: Map<number, PersistedTabDialogEnvelope>,
    prevPersisted: Map<number, PersistedDialogRecord>,
    dirtyAbsenceBeforeLoad: Set<number>,
    preservedDirtyPersisted: Map<number, PersistedDialogRecord>,
  ): void => {
    if (mutatedOrOwned) {
      const overlayOrPrevEnv =
        overlay.latestEnvelopeByTab.get(tabId) ?? prevCommitted.get(tabId);
      const mergedEnv =
        overlayOrPrevEnv && diskWinner
          ? pickWinningEnvelope(overlayOrPrevEnv, diskWinner)
          : (overlayOrPrevEnv ?? diskWinner);
      if (mergedEnv) {
        setCommittedEnvelope(tabId, mergedEnv);
      }
      const savedPrevPersisted = prevPersisted.get(tabId);
      if (
        savedPrevPersisted &&
        mergedEnv?.kind !== "absent" &&
        !pendingAbsenceTokenByTab.has(tabId) &&
        !dirtyAbsenceBeforeLoad.has(tabId) &&
        !activeByTab.has(tabId)
      ) {
        persistedByTab.set(tabId, savedPrevPersisted);
      }
      markTabHydrated(tabId);
      return;
    }
    if (!diskWinner) return;
    setCommittedEnvelope(tabId, diskWinner);
    if (
      diskWinner.kind === "dialog" &&
      diskWinner.record &&
      !activeByTab.has(tabId) &&
      !pendingAbsenceTokenByTab.has(tabId) &&
      !dirtyAbsenceBeforeLoad.has(tabId) &&
      !preservedDirtyPersisted.has(tabId)
    ) {
      persistedByTab.set(tabId, clonePersistedDialogRecord(diskWinner.record));
    }
  };

  const commitLoadStateSync = (
    snap: LoadSnapshotData,
    overlay: ActiveLoadOverlay,
  ): void => {
    // Commit fullStorageScannedOnLoad FIRST so both minimal->full and full->minimal
    // update hydratedTabIds / revisionFloorScannedTabs accurately during commit.
    fullStorageScannedOnLoad = snap.scannedFull;

    for (const [t, entry] of rotKeyStateByTab.entries()) {
      const prev = snap.prevRotEntries.get(t);
      snap.prevRotEntries.set(
        t,
        mergeRotKeyEntry(prev, entry.kind, entry.rotRev, entry.supersededByTabKey),
      );
    }

    revisionFloorScannedTabs.clear();
    rotKeyStateByTab.clear();
    rotKeyScrubCandidateTabs.clear();
    rotKeyScrubAttempts.clear();
    rotKeyScrubRequeueRequested.clear();
    if (rotKeyScrubTimer !== null) {
      clearTimeout(rotKeyScrubTimer);
      rotKeyScrubTimer = null;
    }
    cancelAllActiveHydrations();
    const diskTabKeyRevByTab = new Map<number, StorageRevision>();
    const sourceEntries = snap.scannedFull
      ? Object.entries(snap.fullRaw!)
      : snap.perTabRaw
        ? Object.entries(snap.perTabRaw)
        : [];
    for (const [k, v] of sourceEntries) {
      if (
        snap.scannedFull &&
        !k.startsWith(DIALOG_TAB_STORAGE_KEY_PREFIX) &&
        !k.startsWith(DIALOG_TAB_ROTATION_KEY_PREFIX)
      ) {
        continue;
      }
      if (!isValidPersistedTabEnvelope(v)) continue;
      const expectedTabKey = getDialogTabStorageKey(v.tabId);
      const expectedRotKey = getDialogTabRotationStorageKey(v.tabId);
      if (k !== expectedTabKey && k !== expectedRotKey) continue;
      if (k === expectedRotKey) {
        if (
          v.kind === "dialog" ||
          (v.kind === "absent" && compareStorageRevisions(v.revision, ZERO_REVISION) > 0)
        ) {
          setRotKeyStateEntry(
            v.tabId,
            mergeRotKeyEntry(rotKeyStateByTab.get(v.tabId), v.kind, v.revision),
          );
        }
      } else {
        const prevTabRev = diskTabKeyRevByTab.get(v.tabId);
        if (!prevTabRev || compareStorageRevisions(v.revision, prevTabRev) > 0) {
          diskTabKeyRevByTab.set(v.tabId, { ...v.revision });
        }
      }
      reconcileEnvelopeCandidate(snap.winners, v);
    }

    mergeRotKeyRevisionsOnLoad(snap.prevRotEntries, overlay.latestRotStateByTab);
    for (const [tabId, tabRev] of diskTabKeyRevByTab.entries()) {
      markRotKeySupersededByTabKeyIfNewer(tabId, tabRev);
    }
    for (const [tabId, tabRev] of overlay.latestTabKeyRevByTab.entries()) {
      markRotKeySupersededByTabKeyIfNewer(tabId, tabRev);
    }

    const prevCommitted = new Map(committedEnvelopeByTab);
    const prevPersisted = new Map(persistedByTab);
    const preservedDirtyPersisted = new Map<number, PersistedDialogRecord>();
    const dirtyAbsenceBeforeLoad = new Set<number>();
    for (const t of dirtyTabsForRepair) {
      if (pendingAbsenceTokenByTab.has(t)) continue;
      const pRec = persistedByTab.get(t);
      if (pRec) {
        preservedDirtyPersisted.set(t, pRec);
      } else if (!activeByTab.has(t)) {
        dirtyAbsenceBeforeLoad.add(t);
      }
    }
    const transitionOwnedPersistedTabs = new Set<number>();
    for (const [t, rotEntry] of pendingLogicalRotationsByTab.entries()) {
      if (rotEntry.targetKind === "persisted") {
        transitionOwnedPersistedTabs.add(t);
      }
    }
    for (const [t, replEntry] of pendingReplacementTransitionsByTab.entries()) {
      if (replEntry.targetKind === "persisted") {
        transitionOwnedPersistedTabs.add(t);
      }
    }
    for (const t of pendingRollbackPersistCountByTab.keys()) {
      transitionOwnedPersistedTabs.add(t);
    }
    for (const t of activeColdTransitionsByTab.keys()) {
      if (prevPersisted.has(t)) {
        transitionOwnedPersistedTabs.add(t);
      }
    }

    committedEnvelopeByTab.clear();
    committedAbsentOrder.length = 0;
    persistedByTab.clear();
    hydratedTabIds.clear();
    for (const [t, rec] of preservedDirtyPersisted.entries()) {
      persistedByTab.set(t, rec);
      markTabHydrated(t);
    }
    if (!snap.scannedFull) {
      for (const t of snap.mirrorTabIds) {
        markTabFloorScanned(t);
        markTabHydrated(t);
      }
    }
    const allMergeTabs = new Set<number>(snap.winners.keys());
    for (const t of overlay.touchedTabs) {
      allMergeTabs.add(t);
    }
    for (const t of transitionOwnedPersistedTabs) {
      allMergeTabs.add(t);
    }
    for (const tabId of allMergeTabs) {
      mergeTabOnLoad(
        tabId,
        snap.winners.get(tabId),
        overlay.touchedTabs.has(tabId) || transitionOwnedPersistedTabs.has(tabId),
        overlay,
        prevCommitted,
        prevPersisted,
        dirtyAbsenceBeforeLoad,
        preservedDirtyPersisted,
      );
    }
    for (const t of pendingAbsenceTokenByTab.keys()) {
      markTabHydrated(t);
    }
    for (const t of dirtyAbsenceBeforeLoad) {
      markTabHydrated(t);
    }
    for (const t of preservedDirtyPersisted.keys()) {
      markTabHydrated(t);
    }
    for (const tabId of Array.from(rotKeyScrubCandidateTabs)) {
      maybeScheduleRotKeyScrub(tabId);
    }
  };

  const runLoad = async (): Promise<void> => {
    if (!storage) {
      if (reservedCeiling <= nextDialogId && !exhausted) {
        await reserveBlockFrom(nextDialogId, { advanceCursor: true });
      }
      return;
    }

    const overlay: ActiveLoadOverlay = {
      touchedTabs: new Set(),
      latestEnvelopeByTab: new Map(),
      latestRotStateByTab: new Map(),
      latestTabKeyRevByTab: new Map(),
    };
    activeLoadOverlay = overlay;
    try {
      const snap = await collectLoadSnapshots();
      commitLoadStateSync(snap, overlay);
    } finally {
      if (activeLoadOverlay === overlay) {
        activeLoadOverlay = null;
        pruneIdleRotKeyAbsences();
      }
    }
  };

  const load = (): Promise<void> => {
    const next = loadChain.then(runLoad, runLoad);
    loadChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const getActiveDialog = (tabId: number): ActiveDialogRecord | undefined => {
    const rec = activeByTab.get(tabId);
    if (!rec || rec.state === "absent" || rec.state === "closed") return undefined;
    return {
      tabId: rec.tabId,
      physicalAttachId: rec.physicalAttachId,
      dialogGeneration: rec.dialogGeneration,
      state: rec.state,
      info: cloneDialogInfo(rec.info),
      originatingFrameId: rec.originatingFrameId,
      originatingOriginAllowed: rec.originatingOriginAllowed,
      openedSeq: rec.openedSeq,
    };
  };

  const hasActiveDialog = (tabId: number): boolean => {
    const rec = activeByTab.get(tabId);
    return rec !== undefined && rec.state !== "absent" && rec.state !== "closed";
  };

  const getDialogInfoForRequester = (
    tabId: number,
    requester: RequesterContext,
  ): DialogInfo | null => {
    const rec = activeByTab.get(tabId);
    if (!rec || rec.state === "absent" || rec.state === "closed") return null;
    const lease = deps.policy.getLeaseForTab(tabId);
    if (isLeaseActiveForRequester(lease, requester, now())) {
      return cloneDialogInfo(rec.info);
    }
    // Foreign, ownerless, frozen, or expired requester receives redacted metadata only.
    return redactDialogInfo(rec.info);
  };

  const listActiveDialogsForRequester = (requester: RequesterContext): DialogInfo[] => {
    const out: DialogInfo[] = [];
    for (const tabId of activeByTab.keys()) {
      const info = getDialogInfoForRequester(tabId, requester);
      if (info) out.push(info);
    }
    return out;
  };

  const handleDialog = async (
    tabId: number,
    input: DialogInput,
    lease: LeaseRecord,
    requester: RequesterContext,
    signal: AbortSignal,
  ): Promise<DialogHandleResult> => {
    // 1. Enforce PAUSED_BY_USER (incl. synchronous emergency-stop latch) before any side effect.
    if (deps.isPaused?.() ?? deps.policy.isPaused()) {
      throw new PolicyError(
        makeProtocolError(
          "PAUSED_BY_USER",
          "Extension is paused by user; dialog handling refused.",
          "not_started",
          false,
        ),
      );
    }

    // 2. Verify requester owns an active, non-frozen, non-expired lease (never fall back to stale caller snapshot).
    const liveLease = deps.policy.getLeaseForTab(tabId);
    if (!isLeaseActiveForRequester(liveLease, requester, now())) {
      throw new PolicyError(
        makeProtocolError(
          "TAB_LEASE_CONFLICT",
          `Requester does not hold an active lease for tab ${tabId}.`,
          "not_started",
          false,
        ),
      );
    }

    // 3. Validate canonical u64 dialogGeneration and active dialog state.
    if (
      typeof input.dialogGeneration !== "string" ||
      !U64_DECIMAL_PATTERN.test(input.dialogGeneration)
    ) {
      throw new PolicyError(
        makeProtocolError(
          "INVALID_PARAMS",
          "dialogGeneration must be a canonical decimal u64 string.",
          "not_started",
          false,
        ),
      );
    }

    const record = activeByTab.get(tabId);
    if (!record || record.state === "absent" || record.state === "closed") {
      throw new PolicyError(
        makeProtocolError(
          "DIALOG_NOT_ACTIVE",
          `No active dialog on tab ${tabId}.`,
          "not_started",
          false,
        ),
      );
    }

    if (record.dialogGeneration !== input.dialogGeneration) {
      throw new PolicyError(
        makeProtocolError(
          "DIALOG_GENERATION_MISMATCH",
          `Expected active dialog generation ${record.dialogGeneration}, got ${input.dialogGeneration}.`,
          "not_started",
          false,
        ),
      );
    }

    // 4. Enforce originating-frame origin policy before handling.
    const originCheck = checkOriginAllowed(
      tabId,
      record.originatingUrl ?? record.info.url,
      record.originatingFrameId,
    );
    if (!originCheck.ok || !record.originatingOriginAllowed) {
      const code = originCheck.ok ? "PROTECTED_ORIGIN" : originCheck.code;
      const message = originCheck.ok
        ? "Dialog originated from a protected origin and cannot be handled."
        : originCheck.message;
      throw new PolicyError(makeProtocolError(code, message, "not_started", false));
    }

    // 5. Refuse competing concurrent handle attempts cleanly; keep `uncertain` distinct.
    if (record.state === "handling") {
      throw new PolicyError(
        makeProtocolError(
          "DIALOG_GENERATION_MISMATCH",
          `Dialog ${record.dialogGeneration} is already being handled.`,
          "not_started",
          false,
        ),
      );
    }
    if (record.state === "uncertain") {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Dialog ${record.dialogGeneration} is currently in state "uncertain".`,
          "unknown",
          false,
        ),
      );
    }

    // Pre-dispatch cancellation and live-attachment checks: keep dialog in "open"
    // with outcome "not_started" if aborted or detached before mutating state.
    if (signal.aborted) {
      const reasonMsg =
        signal.reason instanceof Error
          ? signal.reason.message
          : typeof signal.reason === "string"
            ? signal.reason
            : "Dialog handling cancelled before dispatch.";
      const code = /timeout|timed out|deadline/i.test(reasonMsg) ? "TIMEOUT" : "CANCELLED";
      throw new PolicyError(makeProtocolError(code, reasonMsg, "not_started", false));
    }
    const attachedNow = deps.cdp.isAttached ? deps.cdp.isAttached(tabId) : true;
    const liveGenBeforeDispatch = deps.cdp.getAttachmentGeneration(tabId);
    if (!attachedNow || liveGenBeforeDispatch === undefined) {
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Tab ${tabId} is not attached before dialog dispatch.`,
          "not_started",
          false,
        ),
      );
    }
    const livePhysBeforeDispatch = deps.cdp.getPhysicalAttachId?.(tabId);
    const pendingEpochBeforeDispatch = parsePendingPlaceholderEpoch(tabId, record.physicalAttachId);
    const currentEpochBeforeDispatch = deps.cdp.getDetachEpoch?.(tabId);
    const pendingEpochValid =
      pendingEpochBeforeDispatch === undefined ||
      currentEpochBeforeDispatch === undefined ||
      currentEpochBeforeDispatch === pendingEpochBeforeDispatch;
    const genMatchesRecord =
      record.logicalGeneration === undefined ||
      record.logicalGeneration === liveGenBeforeDispatch ||
      record.pendingLogicalGeneration === liveGenBeforeDispatch;
    const recordOwnedNow =
      pendingEpochValid &&
      (livePhysBeforeDispatch !== undefined
        ? record.physicalAttachId === livePhysBeforeDispatch ||
          (isPlaceholderPhysicalId(tabId, record.physicalAttachId) && genMatchesRecord)
        : genMatchesRecord);
    if (!recordOwnedNow) {
      retireActiveRecord(tabId, record);
      throw new PolicyError(
        makeProtocolError(
          "DIALOG_NOT_ACTIVE",
          `Dialog ${record.dialogGeneration} is no longer owned by tab ${tabId}'s active attachment.`,
          "not_started",
          false,
        ),
      );
    }

    // 6. Transition open -> handling synchronously before dispatch.
    const targetGen = record.dialogGeneration;
    const targetPhysId = record.physicalAttachId;
    const targetSeq = record.openedSeq;
    const isSameTargetRecord = (cur: InternalDialogRecord | undefined): boolean =>
      cur !== undefined &&
      cur === record &&
      cur.dialogGeneration === targetGen &&
      cur.openedSeq === targetSeq;
    record.state = "handling";
    writeActiveDialogsSnapshot(tabId, {
      physicalAttachId: targetPhysId,
      openedSeq: targetSeq,
      record,
    });

    let closedEventResult: { accepted: boolean } | undefined;
    let notifyClosedWaiter: ((ev: { accepted: boolean }) => void) | undefined;
    let followUpDialog: DialogInfo | null = null;
    let notifyFollowUpWaiter: ((info: DialogInfo) => void) | undefined;
    closeResolversByGen.set(targetGen, (event) => {
      closedEventResult = event;
      if (notifyClosedWaiter) {
        const notify = notifyClosedWaiter;
        notifyClosedWaiter = undefined;
        notify(event);
      }
    });
    const unsubscribeFollowUp = subscribeDialogOpening(tabId, (event) => {
      if (event.openedSeq > targetSeq) {
        const cloned = cloneDialogInfo(event.info);
        followUpDialog = cloned;
        if (notifyFollowUpWaiter) {
          const notify = notifyFollowUpWaiter;
          notifyFollowUpWaiter = undefined;
          notify(cloned);
        }
      }
    });

    const commandParams: Record<string, unknown> = {
      accept: input.action === "accept",
    };
    if (
      input.action === "accept" &&
      record.info.dialogType === "prompt" &&
      typeof input.promptText === "string"
    ) {
      commandParams.promptText = input.promptText;
    }

    try {
      const liveGen = deps.cdp.getAttachmentGeneration(tabId);
      await deps.cdp.sendCommand(
        { tabId },
        "Page.handleJavaScriptDialog",
        commandParams,
        liveGen,
        signal,
      );
    } catch (err) {
      closeResolversByGen.delete(targetGen);
      unsubscribeFollowUp();
      const message = err instanceof Error ? err.message : String(err);

      if (isNoDialogShowingError(message)) {
        // Clear stale record WITHOUT synthesizing dialog.closed (accepted is unknown)
        // and without certifying renderer health.
        const current = activeByTab.get(tabId);
        if (current && isSameTargetRecord(current)) {
          activeByTab.delete(tabId);
          persistedByTab.delete(tabId);
          persistRemovalIfStillAbsentOrNewer(tabId, current.physicalAttachId, targetSeq);
          resolveStateWaiters(tabId, false, null);
        }
        deps.onStaleDialogCleared?.(tabId, targetGen);
        throw new PolicyError(
          makeProtocolError(
            "DIALOG_NOT_ACTIVE",
            "No dialog is showing.",
            "unknown",
            false,
          ),
        );
      }

      // Ambiguous failure/timeout/abort: move to uncertain and persist.
      const current = activeByTab.get(tabId);
      if (current && isSameTargetRecord(current) && current.state === "handling") {
        current.state = "uncertain";
        writeActiveDialogsSnapshot(tabId, {
          physicalAttachId: current.physicalAttachId,
          openedSeq: targetSeq,
          record: current,
        });
      }
      throw new PolicyError(
        makeProtocolError(
          "CDP_COMMAND_FAILED",
          `Failed to handle dialog ${targetGen}: ${message}`,
          "unknown",
          false,
        ),
      );
    }

    // Wait briefly for `Page.javascriptDialogClosed` so CDP's observed `result -> accepted`
    // wins whenever delivered right after `Page.handleJavaScriptDialog` resolves.
    if (!closedEventResult && closedSettleMs > 0 && !signal.aborted) {
      closedEventResult = await new Promise<{ accepted: boolean } | undefined>((resolve) => {
        let settled = false;
        const finish = (ev: { accepted: boolean } | undefined): void => {
          if (settled) return;
          settled = true;
          notifyClosedWaiter = undefined;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(ev);
        };
        const onAbort = (): void => finish(undefined);
        const timer = setTimeout(() => finish(undefined), closedSettleMs);
        notifyClosedWaiter = (ev) => finish(ev);
        signal.addEventListener("abort", onAbort, { once: true });
        if (closedEventResult) {
          finish(closedEventResult);
        } else if (signal.aborted) {
          finish(undefined);
        }
      });
    }
    closeResolversByGen.delete(targetGen);

    const accepted = closedEventResult?.accepted ?? input.action === "accept";
    const current = activeByTab.get(tabId);
    if (current && isSameTargetRecord(current)) {
      activeByTab.delete(tabId);
      persistedByTab.delete(tabId);
      recordClosedGeneration(targetGen);
      persistRemovalIfStillAbsentOrNewer(tabId, current.physicalAttachId, targetSeq);
      resolveStateWaiters(tabId, false, null);
      deps.emitEvent?.({
        type: "dialog.closed",
        tabId,
        dialogGeneration: targetGen,
        accepted,
      });
    } else if (!followUpDialog && current && current.openedSeq > targetSeq) {
      followUpDialog = cloneDialogInfo(current.info);
    }

    // Keep the follow-up listener active across a bounded settle window so
    // chained CDP `Page.javascriptDialogOpening` events arriving just after
    // `Page.handleJavaScriptDialog` resolves are captured immediately.
    if (!followUpDialog && followUpSettleMs > 0 && !signal.aborted) {
      followUpDialog = await new Promise<DialogInfo | null>((resolve) => {
        let settled = false;
        const finish = (info: DialogInfo | null): void => {
          if (settled) return;
          settled = true;
          notifyFollowUpWaiter = undefined;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          resolve(info);
        };
        const onAbort = (): void => finish(null);
        const timer = setTimeout(() => finish(null), followUpSettleMs);
        notifyFollowUpWaiter = (info) => finish(info);
        signal.addEventListener("abort", onAbort, { once: true });

        const latest = activeByTab.get(tabId);
        if (latest && latest.openedSeq > targetSeq) {
          finish(cloneDialogInfo(latest.info));
        } else if (signal.aborted) {
          finish(null);
        }
      });
    }
    unsubscribeFollowUp();

    // Re-gate returned follow-up dialog through requester authorization after
    // async settle windows in case the lease was displaced or frozen.
    const authorizedFollowUp = followUpDialog
      ? getDialogInfoForRequester(tabId, requester)
      : null;

    return {
      tabId,
      dialogGeneration: targetGen,
      handled: true,
      accepted,
      followUpDialog: authorizedFollowUp,
    };
  };

  const subscribeDialogOpening = (
    tabId: number,
    listener: (event: DialogOpeningEvent) => void,
  ): (() => void) => {
    let set = openingListenersByTab.get(tabId);
    if (!set) {
      set = new Set();
      openingListenersByTab.set(tabId, set);
    }
    set.add(listener);
    return () => {
      const current = openingListenersByTab.get(tabId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        openingListenersByTab.delete(tabId);
      }
    };
  };

  const waitForDialogState = (
    tabId: number,
    active: boolean,
    signal: AbortSignal,
  ): Promise<DialogInfo | null> => {
    if (signal.aborted) {
      return Promise.resolve(null);
    }

    return new Promise<DialogInfo | null>((resolve) => {
      // Subscribe BEFORE checking current state so no edge transition is missed.
      let waiters = stateWaitersByTab.get(tabId);
      if (!waiters) {
        waiters = new Set();
        stateWaitersByTab.set(tabId, waiters);
      }

      const onAbort = (): void => {
        waiters?.delete(waiter);
        waiter.cleanup();
        resolve(null);
      };

      const waiter = {
        active,
        resolve,
        cleanup: () => {
          signal.removeEventListener("abort", onAbort);
        },
      };

      waiters.add(waiter);
      signal.addEventListener("abort", onAbort, { once: true });

      const currentlyActive = activeByTab.get(tabId);
      const isActive =
        currentlyActive !== undefined &&
        currentlyActive.state !== "absent" &&
        currentlyActive.state !== "closed";
      if (isActive === active) {
        waiters.delete(waiter);
        waiter.cleanup();
        resolve(isActive ? cloneDialogInfo(currentlyActive.info) : null);
      }
    });
  };

  const rebindPlaceholderIfNeeded = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    options?: { fromColdAdoption?: boolean },
  ): void => {
    const rec = activeByTab.get(tabId);
    if (!rec || !isPlaceholderPhysicalId(tabId, rec.physicalAttachId)) return;
    if (isPendingPlaceholderPhysicalId(tabId, rec.physicalAttachId)) {
      if (
        options?.fromColdAdoption === true ||
        activeColdTransitionsByTab.get(tabId)?.physicalAttachId === physicalAttachId ||
        ((coldRestoringTabs.get(tabId) ?? 0) > 0 && activeColdTransitionsByTab.has(tabId))
      ) {
        return;
      }
    }
    const pendingEpoch = parsePendingPlaceholderEpoch(tabId, rec.physicalAttachId);
    const currentEpoch = deps.cdp.getDetachEpoch?.(tabId);
    if (
      pendingEpoch !== undefined &&
      currentEpoch !== undefined &&
      currentEpoch !== pendingEpoch
    ) {
      retireActiveRecord(tabId, rec);
      return;
    }
    const liveGen = deps.cdp.getAttachmentGeneration(tabId);
    if (
      liveGen !== undefined &&
      rec.logicalGeneration !== undefined &&
      rec.logicalGeneration !== liveGen &&
      rec.pendingLogicalGeneration !== liveGen
    ) {
      retireActiveRecord(tabId, rec);
      return;
    }
    const mutableRec = rec as {
      physicalAttachId: PhysicalAttachmentId;
      logicalGeneration?: AttachmentGeneration;
      published: boolean;
    };
    mutableRec.physicalAttachId = physicalAttachId;
    mutableRec.published = true;
    persistedByTab.delete(tabId);
    if (rec.pendingLogicalGeneration === undefined) {
      mutableRec.logicalGeneration = liveGen ?? rec.logicalGeneration;
      writeActiveDialogsSnapshot(tabId, {
        physicalAttachId: mutableRec.physicalAttachId,
        openedSeq: rec.openedSeq,
        record: rec,
      });
    }
  };

  const onPhysicalAttach = (tabId: number, physicalAttachId: PhysicalAttachmentId): void => {
    physicalAttachByTab.set(tabId, physicalAttachId);
    const liveGen = deps.cdp.getAttachmentGeneration(tabId);
    if (liveGen !== undefined) {
      publishedLogicalGenByTab.set(tabId, liveGen);
    } else {
      publishedLogicalGenByTab.delete(tabId);
    }
    rebindPlaceholderIfNeeded(tabId, physicalAttachId);
    const live = activeByTab.get(tabId);
    if (live && live.state !== "absent" && live.state !== "closed") {
      if (live.physicalAttachId === physicalAttachId) {
        live.published = true;
        if (
          live.pendingLogicalGeneration === undefined &&
          liveGen !== undefined &&
          live.logicalGeneration !== liveGen
        ) {
          live.logicalGeneration = liveGen;
          writeActiveDialogsSnapshot(tabId, {
            physicalAttachId: live.physicalAttachId,
            openedSeq: live.openedSeq,
            record: live,
          });
        }
      } else if (
        liveGen !== undefined &&
        live.logicalGeneration !== undefined &&
        live.logicalGeneration !== liveGen &&
        live.pendingLogicalGeneration !== liveGen
      ) {
        retireActiveRecord(tabId, live);
      }
    }
  };

  const onPhysicalDetach = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    _origin: DetachOrigin,
  ): void => {
    const pendingRot = pendingLogicalRotationsByTab.get(tabId);
    const activeTransition = activeColdTransitionsByTab.get(tabId);
    const currentOwnerPhysId =
      physicalAttachByTab.get(tabId) ??
      pendingRot?.physicalAttachId ??
      activeTransition?.physicalAttachId;
    const matchedPublished = physicalAttachByTab.get(tabId) === physicalAttachId;
    if (matchedPublished) {
      physicalAttachByTab.delete(tabId);
      publishedLogicalGenByTab.delete(tabId);
    }
    const matchedPendingRot = pendingRot?.physicalAttachId === physicalAttachId;
    if (matchedPendingRot) {
      pendingLogicalRotationsByTab.delete(tabId);
    }
    const matchedActiveTransition =
      activeTransition !== undefined &&
      (activeTransition.physicalAttachId === undefined ||
        activeTransition.physicalAttachId === physicalAttachId);
    if (matchedActiveTransition) {
      activeColdTransitionsByTab.delete(tabId);
    }
    const pendingRepl = pendingReplacementTransitionsByTab.get(tabId);
    const matchedPendingRepl =
      pendingRepl !== undefined &&
      ((pendingRepl.targetKind === "live" &&
        pendingRepl.liveRec?.physicalAttachId === physicalAttachId) ||
        (pendingRepl.targetKind === "persisted" &&
          pendingRepl.persistedRec?.physicalAttachId === physicalAttachId) ||
        matchedPublished ||
        matchedPendingRot ||
        matchedActiveTransition);
    if (matchedPendingRepl) {
      pendingReplacementTransitionsByTab.delete(tabId);
    }
    const rec = activeByTab.get(tabId);
    if (rec) {
      if (rec.physicalAttachId === physicalAttachId) {
        retireActiveRecord(tabId, rec);
        invalidateTabAdoptions(tabId);
      } else if (matchedPublished || matchedPendingRot || matchedActiveTransition) {
        invalidateTabAdoptions(tabId);
      }
      return;
    }
    const persisted = persistedByTab.get(tabId);
    if (persisted) {
      const persistedMatches =
        matchedPublished ||
        matchedPendingRot ||
        matchedActiveTransition ||
        (currentOwnerPhysId === undefined && persisted.physicalAttachId === physicalAttachId);
      if (persistedMatches) {
        recordLoadOverlayMutation(tabId);
        markTabHydrated(tabId);
        persistedByTab.delete(tabId);
        activeColdTransitionsByTab.delete(tabId);
        persistRemovalIfStillAbsentOrNewer(tabId, persisted.physicalAttachId, persisted.openedSeq);
        invalidateTabAdoptions(tabId);
      }
      return;
    }
    if (matchedPublished || matchedPendingRot || matchedActiveTransition) {
      recordLoadOverlayMutation(tabId);
      if (storage && !fullStorageScannedOnLoad && !hydratedTabIds.has(tabId)) {
        markTabHydrated(tabId);
        persistLazyAbsenceTombstone(tabId);
      }
      invalidateTabAdoptions(tabId);
    }
  };

  const getCompatiblePendingRotation = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    liveGen: AttachmentGeneration | undefined,
  ): PendingLogicalRotation | undefined => {
    const rot = pendingLogicalRotationsByTab.get(tabId);
    if (!rot || rot.physicalAttachId !== physicalAttachId) return undefined;
    if (
      liveGen !== undefined &&
      rot.previousLogicalGen !== undefined &&
      rot.previousLogicalGen !== liveGen
    ) {
      return undefined;
    }
    return rot;
  };

  const rollbackPendingLogicalRotation = (
    tabId: number,
    pendingEntry: PendingLogicalRotation,
    options: { flushSnapshot: boolean },
  ): void => {
    if (pendingLogicalRotationsByTab.get(tabId) === pendingEntry) {
      pendingLogicalRotationsByTab.delete(tabId);
      recordLoadOverlayMutation(tabId);
    }
    if (pendingEntry.targetKind === "live" && pendingEntry.liveRec) {
      const liveRec = pendingEntry.liveRec;
      if (
        activeByTab.get(tabId) === liveRec &&
        liveRec.openedSeq === pendingEntry.liveSeq &&
        liveRec.pendingLogicalGeneration === pendingEntry.nextLogicalGen
      ) {
        recordLoadOverlayMutation(tabId);
        restoreRecordLineage(liveRec, {
          logicalGeneration: pendingEntry.prevLogicalGen,
          pendingLogicalGeneration: pendingEntry.prevPendingGen,
          adoptionOriginLogicalGeneration: pendingEntry.prevAdoptionOrigin,
        });
      }
    } else if (pendingEntry.targetKind === "persisted" && pendingEntry.persistedRec) {
      const pRec = pendingEntry.persistedRec;
      if (
        persistedByTab.get(tabId) === pRec &&
        pRec.physicalAttachId === pendingEntry.physicalAttachId &&
        pRec.pendingLogicalGeneration === pendingEntry.nextLogicalGen
      ) {
        recordLoadOverlayMutation(tabId);
        if (pendingEntry.prevPhysId !== undefined) {
          (pRec as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId =
            pendingEntry.prevPhysId;
        }
        restoreRecordLineage(pRec, {
          logicalGeneration: pendingEntry.prevLogicalGen,
          pendingLogicalGeneration: pendingEntry.prevPendingGen,
          adoptionOriginLogicalGeneration: pendingEntry.prevAdoptionOrigin,
        });
      }
    }
    let replacementCleaned = false;
    const curLive = activeByTab.get(tabId);
    if (
      curLive &&
      curLive !== pendingEntry.liveRec &&
      (curLive.physicalAttachId === pendingEntry.physicalAttachId ||
        isPlaceholderPhysicalId(tabId, curLive.physicalAttachId)) &&
      curLive.pendingLogicalGeneration === pendingEntry.nextLogicalGen
    ) {
      recordLoadOverlayMutation(tabId);
      const cold = activeColdTransitionsByTab.get(tabId);
      if (
        cold !== undefined &&
        curLive.adoptionOriginLogicalGeneration === cold.previousLogicalGen &&
        curLive.logicalGeneration === cold.nextLogicalGen
      ) {
        curLive.logicalGeneration = cold.previousLogicalGen;
        curLive.pendingLogicalGeneration = cold.nextLogicalGen;
        delete curLive.adoptionOriginLogicalGeneration;
      } else {
        delete curLive.pendingLogicalGeneration;
        delete curLive.adoptionOriginLogicalGeneration;
      }
      replacementCleaned = true;
    }
    if (storage && (options.flushSnapshot || replacementCleaned)) {
      enqueueRollbackPersist(tabId);
    }
  };

  const prepareLogicalRotationTransition = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousLogicalGen: AttachmentGeneration | undefined,
    nextLogicalGen: AttachmentGeneration,
    pendingAdoptionPrevGen?: AttachmentGeneration,
    options?: { displacedPhysicalOwner?: boolean },
  ): Promise<void> => {
    if (!activeByTab.has(tabId) && !persistedByTab.has(tabId)) {
      await hydrateTabIfNeeded(tabId);
    }
    const sameTabOverlapped = (activeSerializedPersistCountByTab.get(tabId) ?? 0) > 0;
    const executeRotationPrep = async (): Promise<void> => {
      const rec = activeByTab.get(tabId);
      if (rec && rec.state !== "absent" && rec.state !== "closed" && rec.physicalAttachId === physicalAttachId) {
        const saved = saveRecordLineage(rec);
        const liveSeq = rec.openedSeq;
        const pendingEntry: PendingLogicalRotation = {
          physicalAttachId,
          previousLogicalGen,
          nextLogicalGen,
          targetKind: "live",
          liveRec: rec,
          liveSeq,
          prevLogicalGen: saved.logicalGeneration,
          prevPendingGen: saved.pendingLogicalGeneration,
          prevAdoptionOrigin: saved.adoptionOriginLogicalGeneration,
          durablePersisted: false,
        };
        if (rec.pendingLogicalGeneration !== undefined) {
          const nextAdoptionOrigin =
            pendingAdoptionPrevGen ?? rec.adoptionOriginLogicalGeneration ?? rec.logicalGeneration;
          if (nextAdoptionOrigin === undefined) {
            delete rec.adoptionOriginLogicalGeneration;
          } else {
            rec.adoptionOriginLogicalGeneration = nextAdoptionOrigin;
          }
          const nextLogical =
            previousLogicalGen ?? rec.pendingLogicalGeneration ?? rec.logicalGeneration;
          if (nextLogical === undefined) {
            delete rec.logicalGeneration;
          } else {
            rec.logicalGeneration = nextLogical;
          }
        }
        rec.pendingLogicalGeneration = nextLogicalGen;
        pendingLogicalRotationsByTab.set(tabId, pendingEntry);
        recordLoadOverlayMutation(tabId);
        if (storage) {
          let rolledBack = false;
          const doRollback = (): void => {
            if (rolledBack) return;
            rolledBack = true;
            const committedRec = committedEnvelopeByTab.get(tabId)?.record;
            const siblingPublishedAbandoned =
              (committedRec !== undefined &&
                committedRec.pendingLogicalGeneration === pendingEntry.nextLogicalGen) ||
              (activeWritesByTab.get(tabId) ?? 0) > 1;
            rollbackPendingLogicalRotation(tabId, pendingEntry, {
              flushSnapshot: siblingPublishedAbandoned,
            });
          };
          try {
            const cleanOrder = await persistTabStateNow(tabId, {
              sameTabOverlappedDirect: sameTabOverlapped,
              onFailureBeforeRepair: doRollback,
            });
            if (pendingLogicalRotationsByTab.get(tabId) === pendingEntry) {
              pendingEntry.durablePersisted = cleanOrder;
            }
          } catch (err) {
            doRollback();
            throw err;
          }
        }
        return;
      }

      const persisted = persistedByTab.get(tabId);
      if (!persisted) {
        pendingLogicalRotationsByTab.set(tabId, {
          physicalAttachId,
          previousLogicalGen,
          nextLogicalGen,
          targetKind: "none",
          prevPendingGen: undefined,
          durablePersisted: true,
        });
        return;
      }
      const activeTransition = activeColdTransitionsByTab.get(tabId);
      const matchesPhys = persisted.physicalAttachId === physicalAttachId;
      const matchesActiveTransition =
        activeTransition !== undefined &&
        (activeTransition.physicalAttachId === undefined ||
          activeTransition.physicalAttachId === physicalAttachId) &&
        (matchesPersistedGeneration(persisted, activeTransition.previousLogicalGen) ||
          persisted.pendingLogicalGeneration === activeTransition.nextLogicalGen);
      const matchesPendingAdoption =
        pendingAdoptionPrevGen !== undefined &&
        matchesPersistedGeneration(persisted, pendingAdoptionPrevGen);
      const matchesPrevGen =
        !options?.displacedPhysicalOwner &&
        previousLogicalGen !== undefined &&
        matchesPersistedGeneration(persisted, previousLogicalGen);
      if (!matchesPhys && !matchesActiveTransition && !matchesPendingAdoption && !matchesPrevGen) {
        pendingLogicalRotationsByTab.set(tabId, {
          physicalAttachId,
          previousLogicalGen,
          nextLogicalGen,
          targetKind: "none",
          prevPendingGen: undefined,
          durablePersisted: true,
        });
        return;
      }
      const prevPersistedPhysId = persisted.physicalAttachId;
      const saved = saveRecordLineage(persisted);
      const pendingEntry: PendingLogicalRotation = {
        physicalAttachId,
        previousLogicalGen,
        nextLogicalGen,
        targetKind: "persisted",
        persistedRec: persisted,
        prevPhysId: prevPersistedPhysId,
        prevLogicalGen: saved.logicalGeneration,
        prevPendingGen: saved.pendingLogicalGeneration,
        prevAdoptionOrigin: saved.adoptionOriginLogicalGeneration,
        durablePersisted: false,
      };
      const nextAdoptionOrigin =
        pendingAdoptionPrevGen ?? persisted.adoptionOriginLogicalGeneration ?? persisted.logicalGeneration;
      if (nextAdoptionOrigin === undefined) {
        delete persisted.adoptionOriginLogicalGeneration;
      } else {
        persisted.adoptionOriginLogicalGeneration = nextAdoptionOrigin;
      }
      const nextLogical =
        previousLogicalGen ?? persisted.pendingLogicalGeneration ?? persisted.logicalGeneration;
      if (nextLogical === undefined) {
        delete persisted.logicalGeneration;
      } else {
        persisted.logicalGeneration = nextLogical;
      }
      (persisted as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId = physicalAttachId;
      persisted.pendingLogicalGeneration = nextLogicalGen;
      pendingLogicalRotationsByTab.set(tabId, pendingEntry);
      recordLoadOverlayMutation(tabId);
      if (storage) {
        let rolledBack = false;
        const doRollback = (): void => {
          if (rolledBack) return;
          rolledBack = true;
          const committedRec = committedEnvelopeByTab.get(tabId)?.record;
          const siblingPublishedAbandoned =
            (committedRec !== undefined &&
              committedRec.pendingLogicalGeneration === pendingEntry.nextLogicalGen) ||
            (activeWritesByTab.get(tabId) ?? 0) > 1;
          rollbackPendingLogicalRotation(tabId, pendingEntry, {
            flushSnapshot: siblingPublishedAbandoned,
          });
        };
        try {
          const cleanOrder = await persistTabStateNow(tabId, {
            sameTabOverlappedDirect: sameTabOverlapped,
            onFailureBeforeRepair: doRollback,
          });
          if (pendingLogicalRotationsByTab.get(tabId) === pendingEntry) {
            pendingEntry.durablePersisted = cleanOrder;
          }
        } catch (err) {
          doRollback();
          throw err;
        }
      }
    };

    if (storage && !sameTabOverlapped) {
      await serializeTabPersist(tabId, executeRotationPrep);
    } else {
      await executeRotationPrep();
    }
  };

  const abortLogicalRotationTransition = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    nextLogicalGen: AttachmentGeneration,
  ): void => {
    const pendingEntry = pendingLogicalRotationsByTab.get(tabId);
    if (
      !pendingEntry ||
      pendingEntry.physicalAttachId !== physicalAttachId ||
      pendingEntry.nextLogicalGen !== nextLogicalGen
    ) {
      return;
    }
    rollbackPendingLogicalRotation(tabId, pendingEntry, { flushSnapshot: true });
  };

  const onLogicalGenerationRotated = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    nextLogicalGen: AttachmentGeneration,
  ): void => {
    const prevPublishedGen = publishedLogicalGenByTab.get(tabId);
    if (physicalAttachByTab.get(tabId) === physicalAttachId) {
      publishedLogicalGenByTab.set(tabId, nextLogicalGen);
    }
    const pendingEntry = pendingLogicalRotationsByTab.get(tabId);
    const matchesPendingEntry =
      pendingEntry !== undefined &&
      pendingEntry.physicalAttachId === physicalAttachId &&
      pendingEntry.nextLogicalGen === nextLogicalGen;
    if (matchesPendingEntry) {
      pendingLogicalRotationsByTab.delete(tabId);
    }
    const activeTransition = activeColdTransitionsByTab.get(tabId);
    const matchesTransition =
      activeTransition !== undefined &&
      (activeTransition.physicalAttachId === undefined ||
        activeTransition.physicalAttachId === physicalAttachId);
    if (matchesTransition) {
      activeColdTransitionsByTab.delete(tabId);
    }
    invalidateTabAdoptions(tabId, { wakeWaiters: false });
    const rec = activeByTab.get(tabId);
    if (rec && rec.physicalAttachId === physicalAttachId) {
      recordLoadOverlayMutation(tabId);
      rec.logicalGeneration = nextLogicalGen;
      delete rec.pendingLogicalGeneration;
      delete rec.adoptionOriginLogicalGeneration;
      writeActiveDialogsSnapshot(tabId, {
        physicalAttachId: rec.physicalAttachId,
        openedSeq: rec.openedSeq,
        record: rec,
      });
    }
    const persisted = persistedByTab.get(tabId);
    if (persisted) {
      let mutated = false;
      if (persisted.physicalAttachId === physicalAttachId) {
        if (persisted.pendingLogicalGeneration !== undefined) {
          if (persisted.pendingLogicalGeneration !== nextLogicalGen) {
            const originGen =
              persisted.adoptionOriginLogicalGeneration ?? persisted.logicalGeneration;
            if (originGen !== undefined) {
              persisted.adoptionOriginLogicalGeneration = originGen;
            }
            const nextLogical =
              prevPublishedGen ?? persisted.pendingLogicalGeneration ?? persisted.logicalGeneration;
            if (nextLogical !== undefined) {
              persisted.logicalGeneration = nextLogical;
            }
            persisted.pendingLogicalGeneration = nextLogicalGen;
            mutated = true;
          }
        } else if (persisted.logicalGeneration !== nextLogicalGen) {
          persisted.logicalGeneration = nextLogicalGen;
          mutated = true;
        }
      } else if (
        (matchesTransition &&
          activeTransition !== undefined &&
          (matchesPersistedGeneration(persisted, activeTransition.previousLogicalGen) ||
            persisted.pendingLogicalGeneration === activeTransition.nextLogicalGen)) ||
        (prevPublishedGen !== undefined && matchesPersistedGeneration(persisted, prevPublishedGen))
      ) {
        const originGen =
          persisted.adoptionOriginLogicalGeneration ?? persisted.logicalGeneration;
        if (originGen !== undefined) {
          persisted.adoptionOriginLogicalGeneration = originGen;
        }
        const nextLogical =
          prevPublishedGen ?? persisted.pendingLogicalGeneration ?? persisted.logicalGeneration;
        if (nextLogical !== undefined) {
          persisted.logicalGeneration = nextLogical;
        }
        (persisted as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId =
          physicalAttachId;
        persisted.pendingLogicalGeneration = nextLogicalGen;
        mutated = true;
      }
      const alreadyDurable =
        matchesPendingEntry &&
        pendingEntry.targetKind === "persisted" &&
        pendingEntry.persistedRec === persisted &&
        pendingEntry.durablePersisted;
      if (storage && (mutated || !alreadyDurable)) {
        if (mutated) {
          recordLoadOverlayMutation(tabId);
        }
        void serializeTabPersist(tabId, async () => {
          if (persistedByTab.get(tabId) !== persisted) return;
          await persistTabStateNow(tabId);
        }).catch(() => {
          markTabDirtyForRepair(tabId);
        });
      }
    }
  };

  const clearDialogForTab = (tabId: number, _origin: DetachOrigin): void => {
    recordLoadOverlayMutation(tabId);
    const wasUnhydrated = !fullStorageScannedOnLoad && !hydratedTabIds.has(tabId);
    physicalAttachByTab.delete(tabId);
    publishedLogicalGenByTab.delete(tabId);
    pendingLogicalRotationsByTab.delete(tabId);
    pendingReplacementTransitionsByTab.delete(tabId);
    activeColdTransitionsByTab.delete(tabId);
    markTabHydrated(tabId);
    invalidateTabAdoptions(tabId);
    const rec = activeByTab.get(tabId);
    if (rec) {
      retireActiveRecord(tabId, rec);
    } else if (persistedByTab.has(tabId)) {
      const persisted = persistedByTab.get(tabId)!;
      persistedByTab.delete(tabId);
      persistRemovalIfStillAbsentOrNewer(tabId, persisted.physicalAttachId, persisted.openedSeq);
    } else if (storage && wasUnhydrated) {
      persistLazyAbsenceTombstone(tabId);
    }
  };

  const isStillSameAdoptionTarget = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
  ): boolean => {
    if (deps.cdp.isAttached && !deps.cdp.isAttached(tabId)) {
      return false;
    }
    if (deps.cdp.getPhysicalAttachId) {
      const livePhysId = deps.cdp.getPhysicalAttachId(tabId);
      if (livePhysId !== undefined && livePhysId !== physicalAttachId) {
        return false;
      }
    }
    return true;
  };

  const clearCapturedTransitionIfStillOwned = (
    tabId: number,
    capturedTransition: ColdTransitionRecord | undefined,
  ): void => {
    if (
      capturedTransition !== undefined &&
      activeColdTransitionsByTab.get(tabId) === capturedTransition
    ) {
      activeColdTransitionsByTab.delete(tabId);
    }
  };

  const onColdRestorationStateChanged = (tabId: number, active: boolean): void => {
    if (active) {
      coldRestoringTabs.set(tabId, (coldRestoringTabs.get(tabId) ?? 0) + 1);
    } else {
      const remaining = (coldRestoringTabs.get(tabId) ?? 1) - 1;
      if (remaining <= 0) {
        coldRestoringTabs.delete(tabId);
      } else {
        coldRestoringTabs.set(tabId, remaining);
      }
    }
  };

  const onReplacementAttachStateChanged = (tabId: number, active: boolean): void => {
    if (active) {
      replacementAttachingTabs.set(tabId, (replacementAttachingTabs.get(tabId) ?? 0) + 1);
    } else {
      const remaining = (replacementAttachingTabs.get(tabId) ?? 1) - 1;
      if (remaining <= 0) {
        replacementAttachingTabs.delete(tabId);
      } else {
        replacementAttachingTabs.set(tabId, remaining);
      }
    }
  };

  const registerPendingColdTransition = (
    tabId: number,
    previousLogicalGen: AttachmentGeneration,
    nextLogicalGen: AttachmentGeneration,
    physicalAttachId?: PhysicalAttachmentId,
  ): void => {
    activeColdTransitionsByTab.set(tabId, {
      previousLogicalGen,
      nextLogicalGen,
      physicalAttachId,
    });
    invalidateTabAdoptions(tabId);
  };

  const clearPendingColdTransition = (
    tabId: number,
    expectedNextGen?: AttachmentGeneration,
    expectedPhysId?: PhysicalAttachmentId,
  ): void => {
    const activeTransition = activeColdTransitionsByTab.get(tabId);
    if (!activeTransition) return;
    if (expectedNextGen !== undefined && activeTransition.nextLogicalGen !== expectedNextGen) {
      return;
    }
    if (
      expectedPhysId !== undefined &&
      activeTransition.physicalAttachId !== undefined &&
      activeTransition.physicalAttachId !== expectedPhysId
    ) {
      return;
    }
    activeColdTransitionsByTab.delete(tabId);
  };

  const isLiveOwnedByPendingRotation = (
    tabId: number,
    live: InternalDialogRecord | undefined,
  ): boolean => {
    const pendingRot = pendingLogicalRotationsByTab.get(tabId);
    return (
      pendingRot !== undefined &&
      live !== undefined &&
      ((pendingRot.targetKind === "live" && pendingRot.liveRec === live) ||
        live.pendingLogicalGeneration === pendingRot.nextLogicalGen)
    );
  };

  const isPersistedOwnedByPendingRotation = (
    tabId: number,
    persisted: PersistedDialogRecord | undefined,
  ): boolean => {
    const pendingRot = pendingLogicalRotationsByTab.get(tabId);
    return (
      pendingRot !== undefined &&
      persisted !== undefined &&
      ((pendingRot.targetKind === "persisted" && pendingRot.persistedRec === persisted) ||
        (persisted.pendingLogicalGeneration !== undefined &&
          persisted.pendingLogicalGeneration === pendingRot.nextLogicalGen))
    );
  };

  const applyReplacementLineage = (
    record: {
      logicalGeneration?: AttachmentGeneration;
      pendingLogicalGeneration?: AttachmentGeneration;
      adoptionOriginLogicalGeneration?: AttachmentGeneration;
    },
    savedLineage: RecordLineage,
    anchorGen: AttachmentGeneration | undefined,
    nextLogicalGen: AttachmentGeneration,
  ): void => {
    const prevOrigin =
      savedLineage.adoptionOriginLogicalGeneration ??
      (savedLineage.logicalGeneration !== undefined &&
      savedLineage.logicalGeneration !== anchorGen &&
      savedLineage.logicalGeneration !== nextLogicalGen
        ? savedLineage.logicalGeneration
        : savedLineage.pendingLogicalGeneration !== undefined &&
            savedLineage.pendingLogicalGeneration !== anchorGen &&
            savedLineage.pendingLogicalGeneration !== nextLogicalGen
          ? savedLineage.pendingLogicalGeneration
          : undefined);
    if (prevOrigin !== undefined) {
      record.adoptionOriginLogicalGeneration = prevOrigin;
    } else {
      delete record.adoptionOriginLogicalGeneration;
    }
    if (anchorGen !== undefined) {
      record.logicalGeneration = anchorGen;
    }
    record.pendingLogicalGeneration = nextLogicalGen;
  };

  const flushAbandonedReplacementIfCommitted = (
    tabId: number,
    nextLogicalGen: AttachmentGeneration,
  ): void => {
    const committedRec = committedEnvelopeByTab.get(tabId)?.record;
    if (
      committedRec?.pendingLogicalGeneration === nextLogicalGen ||
      (activeWritesByTab.get(tabId) ?? 0) > 1
    ) {
      enqueueRollbackPersist(tabId);
    }
  };

  const prepareReplacementDialogTransition = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    candidatePrevGens: readonly AttachmentGeneration[],
    anchorLeaseGen: AttachmentGeneration | undefined,
    nextLogicalGen: AttachmentGeneration,
  ): Promise<void> => {
    const runPrep = async (): Promise<void> => {
      if (!activeByTab.has(tabId) && !persistedByTab.has(tabId)) {
        await hydrateTabIfNeeded(tabId);
      }
      const existingEntry = pendingReplacementTransitionsByTab.get(tabId);
      const live = activeByTab.get(tabId);
      const persisted = persistedByTab.get(tabId);
      if (live && live.state !== "absent" && live.state !== "closed") {
        if (isLiveOwnedByPendingRotation(tabId, live)) {
          return;
        }
        const pendingEpoch = parsePendingPlaceholderEpoch(tabId, live.physicalAttachId);
        const currentEpoch = deps.cdp.getDetachEpoch?.(tabId);
        const epochValid =
          pendingEpoch === undefined || currentEpoch === undefined || currentEpoch === pendingEpoch;
        const activeTransition = activeColdTransitionsByTab.get(tabId);
        const matchesCandidateGen = candidatePrevGens.some(
          (g) =>
            live.logicalGeneration === g ||
            live.pendingLogicalGeneration === g ||
            live.adoptionOriginLogicalGeneration === g,
        );
        const matchesLive =
          live.physicalAttachId === physicalAttachId ||
          (epochValid && isPlaceholderPhysicalId(tabId, live.physicalAttachId)) ||
          (!live.published &&
            (live.pendingLogicalGeneration !== undefined || activeTransition !== undefined)) ||
          matchesCandidateGen;
        if (!matchesLive) {
          return;
        }
        const isRetrySame =
          existingEntry?.targetKind === "live" &&
          existingEntry.liveRec === live &&
          existingEntry.liveSeq === live.openedSeq &&
          existingEntry.nextLogicalGen === nextLogicalGen;
        const savedLineage = isRetrySame ? existingEntry.savedLineage : saveRecordLineage(live);
        const shouldBindPlaceholder = epochValid && isPlaceholderPhysicalId(tabId, live.physicalAttachId);
        const prevPhysId = isRetrySame
          ? existingEntry.prevPhysId
          : shouldBindPlaceholder
            ? live.physicalAttachId
            : undefined;
        const boundPhysId = prevPhysId !== undefined ? physicalAttachId : existingEntry?.boundPhysId;
        const transitionEntry: PendingReplacementTransition = {
          targetKind: "live",
          liveRec: live,
          liveSeq: live.openedSeq,
          nextLogicalGen,
          savedLineage,
          ...(prevPhysId !== undefined ? { prevPhysId } : {}),
          ...(boundPhysId !== undefined ? { boundPhysId } : {}),
        };
        pendingReplacementTransitionsByTab.set(tabId, transitionEntry);
        recordLoadOverlayMutation(tabId);
        if (shouldBindPlaceholder) {
          (live as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId = physicalAttachId;
        }
        const anchorGen = anchorLeaseGen ?? savedLineage.logicalGeneration ?? candidatePrevGens[0];
        applyReplacementLineage(live, savedLineage, anchorGen, nextLogicalGen);
        const rollback = (): void => {
          if (pendingReplacementTransitionsByTab.get(tabId) === transitionEntry) {
            pendingReplacementTransitionsByTab.delete(tabId);
          }
          const curLive = activeByTab.get(tabId);
          if (
            curLive === live &&
            curLive.openedSeq === transitionEntry.liveSeq &&
            curLive.pendingLogicalGeneration === nextLogicalGen
          ) {
            if (!isLiveOwnedByPendingRotation(tabId, curLive)) {
              if (
                transitionEntry.prevPhysId !== undefined &&
                curLive.physicalAttachId === transitionEntry.boundPhysId
              ) {
                (curLive as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId =
                  transitionEntry.prevPhysId;
              }
              restoreRecordLineage(curLive, savedLineage);
            }
          }
        };
        if (storage) {
          try {
            await persistTabStateNow(tabId, { onFailureBeforeRepair: rollback });
          } catch (err) {
            rollback();
            flushAbandonedReplacementIfCommitted(tabId, nextLogicalGen);
            throw err;
          }
        }
        return;
      }
      if (persisted) {
        if (isPersistedOwnedByPendingRotation(tabId, persisted)) {
          return;
        }
        const activeTransition = activeColdTransitionsByTab.get(tabId);
        const matchesCold =
          activeTransition !== undefined &&
          (matchesPersistedGeneration(persisted, activeTransition.previousLogicalGen) ||
            persisted.pendingLogicalGeneration === activeTransition.nextLogicalGen);
        const matchesCandidate = candidatePrevGens.some((g) =>
          matchesPersistedGeneration(persisted, g),
        );
        if (
          persisted.physicalAttachId !== physicalAttachId &&
          !matchesCold &&
          !matchesCandidate
        ) {
          return;
        }
        const isRetrySame =
          existingEntry?.targetKind === "persisted" &&
          existingEntry.persistedRec === persisted &&
          existingEntry.nextLogicalGen === nextLogicalGen;
        const savedLineage = isRetrySame
          ? existingEntry.savedLineage
          : saveRecordLineage(persisted);
        const transitionEntry: PendingReplacementTransition = {
          targetKind: "persisted",
          persistedRec: persisted,
          nextLogicalGen,
          savedLineage,
        };
        pendingReplacementTransitionsByTab.set(tabId, transitionEntry);
        recordLoadOverlayMutation(tabId);
        const anchorGen = anchorLeaseGen ?? savedLineage.logicalGeneration ?? candidatePrevGens[0];
        applyReplacementLineage(persisted, savedLineage, anchorGen, nextLogicalGen);
        const rollback = (): void => {
          if (pendingReplacementTransitionsByTab.get(tabId) === transitionEntry) {
            pendingReplacementTransitionsByTab.delete(tabId);
          }
          if (
            persistedByTab.get(tabId) === persisted &&
            persisted.pendingLogicalGeneration === nextLogicalGen
          ) {
            if (!isPersistedOwnedByPendingRotation(tabId, persisted)) {
              restoreRecordLineage(persisted, savedLineage);
            }
          }
        };
        if (storage) {
          try {
            await persistTabStateNow(tabId, { onFailureBeforeRepair: rollback });
          } catch (err) {
            rollback();
            flushAbandonedReplacementIfCommitted(tabId, nextLogicalGen);
            throw err;
          }
        }
      }
    };
    if (storage) {
      await serializeTabPersist(tabId, runPrep);
    } else {
      await runPrep();
    }
  };

  const abortReplacementDialogTransition = (
    tabId: number,
    nextLogicalGen: AttachmentGeneration,
  ): void => {
    const entry = pendingReplacementTransitionsByTab.get(tabId);
    if (!entry || entry.nextLogicalGen !== nextLogicalGen) return;
    pendingReplacementTransitionsByTab.delete(tabId);
    recordLoadOverlayMutation(tabId);
    let restored = false;
    if (entry.targetKind === "live" && entry.liveRec) {
      const curLive = activeByTab.get(tabId);
      if (
        curLive === entry.liveRec &&
        curLive.openedSeq === entry.liveSeq &&
        curLive.pendingLogicalGeneration === nextLogicalGen &&
        !isLiveOwnedByPendingRotation(tabId, curLive)
      ) {
        if (entry.prevPhysId !== undefined && curLive.physicalAttachId === entry.boundPhysId) {
          (curLive as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId =
            entry.prevPhysId;
        }
        restoreRecordLineage(curLive, entry.savedLineage);
        restored = true;
      }
    } else if (entry.targetKind === "persisted" && entry.persistedRec) {
      const curPersisted = persistedByTab.get(tabId);
      if (
        curPersisted === entry.persistedRec &&
        curPersisted.pendingLogicalGeneration === nextLogicalGen &&
        !isPersistedOwnedByPendingRotation(tabId, curPersisted)
      ) {
        restoreRecordLineage(curPersisted, entry.savedLineage);
        restored = true;
      }
    }
    if (restored && storage) {
      enqueueRollbackPersist(tabId);
    }
  };

  const applyDiscontinuityCleanupSync = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    enqueueAsyncTombstone: boolean,
    options?: { deferPhysicalAttach?: boolean },
  ): boolean => {
    let invalidated = false;
    activeColdTransitionsByTab.delete(tabId);
    pendingReplacementTransitionsByTab.delete(tabId);
    const liveDisc = activeByTab.get(tabId);
    if (liveDisc && liveDisc.state !== "absent" && liveDisc.state !== "closed") {
      const pendingEpoch = parsePendingPlaceholderEpoch(tabId, liveDisc.physicalAttachId);
      const currentEpoch = deps.cdp.getDetachEpoch?.(tabId);
      const isCurrentEpochPendingPlaceholder =
        isPlaceholderPhysicalId(tabId, liveDisc.physicalAttachId) &&
        (pendingEpoch === undefined || currentEpoch === undefined || currentEpoch === pendingEpoch);
      if (liveDisc.physicalAttachId !== physicalAttachId && !isCurrentEpochPendingPlaceholder) {
        invalidated = true;
        if (enqueueAsyncTombstone) {
          retireActiveRecord(tabId, liveDisc);
        } else {
          recordLoadOverlayMutation(tabId);
          markTabHydrated(tabId);
          activeByTab.delete(tabId);
          persistedByTab.delete(tabId);
          closeResolversByGen.delete(liveDisc.dialogGeneration);
          resolveStateWaiters(tabId, false, null);
        }
      }
    }
    const persistedDisc = persistedByTab.get(tabId);
    const pendingRotDisc = pendingLogicalRotationsByTab.get(tabId);
    if (
      persistedDisc &&
      persistedDisc.physicalAttachId !== physicalAttachId &&
      !(
        isPersistedOwnedByPendingRotation(tabId, persistedDisc) &&
        pendingRotDisc?.physicalAttachId === physicalAttachId
      )
    ) {
      invalidated = true;
      recordLoadOverlayMutation(tabId);
      markTabHydrated(tabId);
      persistedByTab.delete(tabId);
      if (enqueueAsyncTombstone) {
        persistRemovalIfStillAbsentOrNewer(
          tabId,
          persistedDisc.physicalAttachId,
          persistedDisc.openedSeq,
        );
      }
    } else if (
      !activeByTab.has(tabId) &&
      !persistedByTab.has(tabId) &&
      storage &&
      !fullStorageScannedOnLoad &&
      !hydratedTabIds.has(tabId)
    ) {
      invalidated = true;
      recordLoadOverlayMutation(tabId);
      markTabHydrated(tabId);
      if (enqueueAsyncTombstone) {
        persistLazyAbsenceTombstone(tabId);
      }
    }
    invalidateTabAdoptions(tabId);
    if (options?.deferPhysicalAttach) {
      if (physicalAttachByTab.get(tabId) !== physicalAttachId) {
        physicalAttachByTab.delete(tabId);
        publishedLogicalGenByTab.delete(tabId);
      }
    } else {
      onPhysicalAttach(tabId, physicalAttachId);
    }
    return invalidated;
  };

  const invalidateDiscontinuousDialog = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
  ): Promise<void> => {
    const invalidated = applyDiscontinuityCleanupSync(tabId, physicalAttachId, false, {
      deferPhysicalAttach: true,
    });
    const hasPendingTabWrites =
      (activeWritesByTab.get(tabId) ?? 0) > 0 ||
      (activeSerializedPersistCountByTab.get(tabId) ?? 0) > 0 ||
      persistChainByTab.has(tabId);
    const needsPersist =
      invalidated ||
      hasPendingTabWrites ||
      pendingAbsenceTokenByTab.has(tabId) ||
      dirtyTabsForRepair.has(tabId) ||
      committedEnvelopeByTab.get(tabId)?.kind === "dialog";
    if (!storage || !needsPersist) return;
    if (!activeByTab.has(tabId) && !persistedByTab.has(tabId)) {
      markPendingAbsence(tabId);
    }
    const sameTabOverlapped = (activeSerializedPersistCountByTab.get(tabId) ?? 0) > 0;
    if (sameTabOverlapped) {
      try {
        await persistTabStateNow(tabId, { sameTabOverlappedDirect: true });
      } catch (err) {
        markTabDirtyForRepair(tabId);
        throw err;
      }
      enqueueRollbackPersist(tabId);
      return;
    }
    try {
      await serializeTabPersist(tabId, async () => {
        await persistTabStateNow(tabId);
      });
    } catch (err) {
      markTabDirtyForRepair(tabId);
      throw err;
    }
  };

  const onReplacementAttachPublished = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousColdGen?: AttachmentGeneration,
    options?: { physicalDiscontinuity?: boolean },
  ): void => {
    if (options?.physicalDiscontinuity === true) {
      applyDiscontinuityCleanupSync(tabId, physicalAttachId, true);
      return;
    }
    const clearedCold = activeColdTransitionsByTab.get(tabId);
    activeColdTransitionsByTab.delete(tabId);
    const liveGen = deps.cdp.getAttachmentGeneration(tabId);
    const pendingRepl = pendingReplacementTransitionsByTab.get(tabId);
    if (pendingRepl && (liveGen === undefined || pendingRepl.nextLogicalGen === liveGen)) {
      pendingReplacementTransitionsByTab.delete(tabId);
    }
    const live = activeByTab.get(tabId);
    const persisted = persistedByTab.get(tabId);
    const liveRotationOwnsPending = isLiveOwnedByPendingRotation(tabId, live);
    const persistedRotationOwnsPending = isPersistedOwnedByPendingRotation(tabId, persisted);
    if (live && live.state !== "absent" && live.state !== "closed" && !liveRotationOwnsPending) {
      const pendingEpoch = parsePendingPlaceholderEpoch(tabId, live.physicalAttachId);
      const currentEpoch = deps.cdp.getDetachEpoch?.(tabId);
      const epochValid =
        pendingEpoch === undefined || currentEpoch === undefined || currentEpoch === pendingEpoch;
      const hasAbandonedColdPending = live.pendingLogicalGeneration !== undefined;
      const matchesTargetOrCold =
        live.physicalAttachId === physicalAttachId ||
        isPlaceholderPhysicalId(tabId, live.physicalAttachId) ||
        (!live.published && (hasAbandonedColdPending || clearedCold !== undefined));
      if (
        epochValid &&
        matchesTargetOrCold &&
        (live.physicalAttachId !== physicalAttachId ||
          hasAbandonedColdPending ||
          (liveGen !== undefined && live.logicalGeneration !== liveGen))
      ) {
        recordLoadOverlayMutation(tabId);
        (live as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId = physicalAttachId;
        live.published = true;
        persistedByTab.delete(tabId);
        if (liveGen !== undefined) {
          live.logicalGeneration = liveGen;
        }
        delete live.pendingLogicalGeneration;
        delete live.adoptionOriginLogicalGeneration;
        writeActiveDialogsSnapshot(tabId, {
          physicalAttachId: live.physicalAttachId,
          openedSeq: live.openedSeq,
          record: live,
        });
      }
    } else if (
      (!live || live.state === "absent" || live.state === "closed") &&
      persisted &&
      !persistedRotationOwnsPending
    ) {
      const matchesClearedCold =
        clearedCold !== undefined &&
        (matchesPersistedGeneration(persisted, clearedCold.previousLogicalGen) ||
          persisted.pendingLogicalGeneration === clearedCold.nextLogicalGen);
      const matchesPrevColdGen =
        previousColdGen !== undefined && matchesPersistedGeneration(persisted, previousColdGen);
      const matchesPhys = persisted.physicalAttachId === physicalAttachId;
      if (matchesClearedCold || matchesPrevColdGen || matchesPhys) {
        recordLoadOverlayMutation(tabId);
        (persisted as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId =
          physicalAttachId;
        if (liveGen !== undefined) {
          persisted.logicalGeneration = liveGen;
        }
        delete persisted.pendingLogicalGeneration;
        delete persisted.adoptionOriginLogicalGeneration;
        if (storage) {
          void serializeTabPersist(tabId, async () => {
            if (persistedByTab.get(tabId) !== persisted) return;
            await persistTabStateNow(tabId);
          }).catch(() => {
            markTabDirtyForRepair(tabId);
          });
        }
      }
    }
    onPhysicalAttach(tabId, physicalAttachId);
  };

  const prepareColdAdoptionTransition = async (
    tabId: number,
    previousLogicalGen: AttachmentGeneration,
    nextLogicalGen: AttachmentGeneration,
  ): Promise<void> => {
    const prevTransition = activeColdTransitionsByTab.get(tabId);
    const sameAsPrev =
      prevTransition !== undefined &&
      prevTransition.previousLogicalGen === previousLogicalGen &&
      prevTransition.nextLogicalGen === nextLogicalGen;
    const transitionRecord: ColdTransitionRecord = {
      previousLogicalGen,
      nextLogicalGen,
      physicalAttachId:
        deps.cdp.getPhysicalAttachId?.(tabId) ??
        (sameAsPrev ? prevTransition.physicalAttachId : undefined),
    };
    const restoreTarget = sameAsPrev ? undefined : prevTransition;
    const restorePrevTransitionIfOwned = (): void => {
      if (activeColdTransitionsByTab.get(tabId) !== transitionRecord) return;
      if (restoreTarget === undefined) {
        activeColdTransitionsByTab.delete(tabId);
      } else {
        activeColdTransitionsByTab.set(tabId, restoreTarget);
      }
    };
    activeColdTransitionsByTab.set(tabId, transitionRecord);
    if (prevTransition !== undefined && prevTransition !== transitionRecord) {
      invalidateTabAdoptions(tabId);
    }

    const runTransition = async (): Promise<void> => {
      const cleanReplacementPending = (excludeLive?: InternalDialogRecord): boolean => {
        const curLive = activeByTab.get(tabId);
        if (
          !curLive ||
          curLive === excludeLive ||
          curLive.pendingLogicalGeneration !== nextLogicalGen
        ) {
          return false;
        }
        const pendingRot = pendingLogicalRotationsByTab.get(tabId);
        if (pendingRot !== undefined && pendingRot.nextLogicalGen !== nextLogicalGen) {
          return false;
        }
        curLive.logicalGeneration = previousLogicalGen;
        delete curLive.pendingLogicalGeneration;
        delete curLive.adoptionOriginLogicalGeneration;
        recordLoadOverlayMutation(tabId);
        return true;
      };
      try {
        await hydrateTabIfNeeded(tabId);
      } catch (err) {
        const stillOwnsTransition = activeColdTransitionsByTab.get(tabId) === transitionRecord;
        restorePrevTransitionIfOwned();
        if (stillOwnsTransition) {
          const replacementCleaned = cleanReplacementPending();
          const committedRec = committedEnvelopeByTab.get(tabId)?.record;
          const siblingPublishedAbandoned =
            committedRec?.pendingLogicalGeneration === nextLogicalGen ||
            (activeWritesByTab.get(tabId) ?? 0) > 1;
          if (replacementCleaned || siblingPublishedAbandoned) {
            enqueueRollbackPersist(tabId);
          }
        }
        throw err;
      }
      // Fence queued preparations superseded before per-tab persist chain runs them.
      if (activeColdTransitionsByTab.get(tabId) !== transitionRecord) {
        return;
      }
      const liveGenNow = deps.cdp.getAttachmentGeneration(tabId);
      if (
        liveGenNow !== undefined &&
        liveGenNow !== nextLogicalGen &&
        liveGenNow !== previousLogicalGen
      ) {
        restorePrevTransitionIfOwned();
        return;
      }
      if (pendingReplacementTransitionsByTab.has(tabId)) {
        restorePrevTransitionIfOwned();
        return;
      }
      const pendingRotFence = pendingLogicalRotationsByTab.get(tabId);
      if (pendingRotFence !== undefined && pendingRotFence.nextLogicalGen !== nextLogicalGen) {
        restorePrevTransitionIfOwned();
        return;
      }
      const persisted = persistedByTab.get(tabId);
      if (!persisted) {
        const live = activeByTab.get(tabId);
        if (!live || live.state === "absent" || live.state === "closed") return;
        if (isPendingPlaceholderPhysicalId(tabId, live.physicalAttachId)) return;
        const livePhys = deps.cdp.getPhysicalAttachId?.(tabId);
        if (
          transitionRecord.physicalAttachId !== undefined &&
          livePhys !== undefined &&
          livePhys !== transitionRecord.physicalAttachId
        ) {
          restorePrevTransitionIfOwned();
          return;
        }
        const exactOrPlaceholder =
          livePhys === undefined ||
          live.physicalAttachId === livePhys ||
          isPlaceholderPhysicalId(tabId, live.physicalAttachId);
        const recoverableUnpublished = !live.published && livePhys !== undefined;
        if (!exactOrPlaceholder && !recoverableUnpublished) return;
        const prevPhysId = live.physicalAttachId;
        const savedLineage = saveRecordLineage(live);
        const liveSeq = live.openedSeq;
        const installedPhysId =
          recoverableUnpublished && livePhys !== undefined ? livePhys : prevPhysId;
        if (recoverableUnpublished && livePhys !== undefined) {
          (live as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId = livePhys;
        }
        live.logicalGeneration = previousLogicalGen;
        live.pendingLogicalGeneration = nextLogicalGen;
        delete live.adoptionOriginLogicalGeneration;
        recordLoadOverlayMutation(tabId);
        if (storage) {
          let rolledBack = false;
          const restoreColdTransitionLineage = (): void => {
            if (rolledBack) return;
            rolledBack = true;
            const stillOwnsTransition = activeColdTransitionsByTab.get(tabId) === transitionRecord;
            restorePrevTransitionIfOwned();
            const livePhysNow = deps.cdp.getPhysicalAttachId?.(tabId);
            const liveGenNow = deps.cdp.getAttachmentGeneration(tabId);
            if (
              stillOwnsTransition &&
              activeByTab.get(tabId) === live &&
              live.openedSeq === liveSeq &&
              live.physicalAttachId === installedPhysId &&
              live.logicalGeneration === previousLogicalGen &&
              live.pendingLogicalGeneration === nextLogicalGen &&
              (livePhysNow === undefined || livePhysNow === installedPhysId) &&
              (liveGenNow === undefined || liveGenNow === nextLogicalGen)
            ) {
              (live as { physicalAttachId: PhysicalAttachmentId }).physicalAttachId = prevPhysId;
              const pendingRot = pendingLogicalRotationsByTab.get(tabId);
              if (
                savedLineage.pendingLogicalGeneration === nextLogicalGen &&
                (pendingRot === undefined || pendingRot.nextLogicalGen === nextLogicalGen)
              ) {
                live.logicalGeneration = previousLogicalGen;
                delete live.pendingLogicalGeneration;
                delete live.adoptionOriginLogicalGeneration;
              } else {
                restoreRecordLineage(live, savedLineage);
              }
              recordLoadOverlayMutation(tabId);
            }
            const replacementCleaned = cleanReplacementPending(live);
            const committedRec = committedEnvelopeByTab.get(tabId)?.record;
            const siblingPublishedAbandoned =
              committedRec?.pendingLogicalGeneration === nextLogicalGen ||
              (activeWritesByTab.get(tabId) ?? 0) > 1;
            if (siblingPublishedAbandoned || replacementCleaned) {
              enqueueRollbackPersist(tabId);
            }
          };
          try {
            await persistTabStateNow(tabId, {
              onFailureBeforeRepair: restoreColdTransitionLineage,
            });
          } catch (err) {
            restoreColdTransitionLineage();
            throw err;
          }
        }
        return;
      }
      const matches = matchesPersistedGeneration(persisted, previousLogicalGen);
      if (!matches) return;

      const savedLineage = saveRecordLineage(persisted);
      persisted.logicalGeneration = previousLogicalGen;
      persisted.pendingLogicalGeneration = nextLogicalGen;
      delete persisted.adoptionOriginLogicalGeneration;
      recordLoadOverlayMutation(tabId);

      if (storage) {
        let rolledBack = false;
        const restoreColdTransitionLineage = (): void => {
          if (rolledBack) return;
          rolledBack = true;
          const stillOwnsTransition = activeColdTransitionsByTab.get(tabId) === transitionRecord;
          restorePrevTransitionIfOwned();
          const liveGenNow = deps.cdp.getAttachmentGeneration(tabId);
          if (
            stillOwnsTransition &&
            persistedByTab.get(tabId) === persisted &&
            persisted.logicalGeneration === previousLogicalGen &&
            persisted.pendingLogicalGeneration === nextLogicalGen &&
            (liveGenNow === undefined || liveGenNow === nextLogicalGen)
          ) {
            const pendingRot = pendingLogicalRotationsByTab.get(tabId);
            if (
              savedLineage.pendingLogicalGeneration === nextLogicalGen &&
              (pendingRot === undefined || pendingRot.nextLogicalGen === nextLogicalGen)
            ) {
              persisted.logicalGeneration = previousLogicalGen;
              delete persisted.pendingLogicalGeneration;
              delete persisted.adoptionOriginLogicalGeneration;
            } else {
              restoreRecordLineage(persisted, savedLineage);
            }
            recordLoadOverlayMutation(tabId);
          }
          const replacementCleaned = cleanReplacementPending();
          const committedRec = committedEnvelopeByTab.get(tabId)?.record;
          const siblingPublishedAbandoned =
            committedRec?.pendingLogicalGeneration === nextLogicalGen ||
            (activeWritesByTab.get(tabId) ?? 0) > 1;
          if (siblingPublishedAbandoned || replacementCleaned) {
            enqueueRollbackPersist(tabId);
          }
        };
        try {
          await persistTabStateNow(tabId, {
            onFailureBeforeRepair: restoreColdTransitionLineage,
          });
        } catch (err) {
          restoreColdTransitionLineage();
          throw err;
        }
      }
    };

    if (storage) {
      await serializeTabPersist(tabId, runTransition);
    } else {
      await runTransition();
    }
  };

  const isStillOwnedAdoption = (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    expectedLogicalGen: AttachmentGeneration | undefined,
    capturedTransition: ColdTransitionRecord | undefined,
    startInvalidationRev: number,
  ): boolean => {
    if (disposed || (tabAdoptionInvalidationRevByTab.get(tabId) ?? 0) !== startInvalidationRev) {
      return false;
    }
    if (!isStillSameAdoptionTarget(tabId, physicalAttachId)) {
      return false;
    }
    const liveGen = deps.cdp.getAttachmentGeneration(tabId);
    if (
      expectedLogicalGen !== undefined &&
      liveGen !== undefined &&
      liveGen !== expectedLogicalGen
    ) {
      return false;
    }
    const curTransition = activeColdTransitionsByTab.get(tabId);
    if (curTransition !== undefined && curTransition !== capturedTransition) {
      return false;
    }
    return true;
  };

  const raceWithAdoptionInvalidation = <T>(
    tabId: number,
    startInvalidationRev: number,
    promise: Promise<T>,
  ): Promise<{ invalidated: true } | { invalidated: false; value: T }> => {
    if (disposed || (tabAdoptionInvalidationRevByTab.get(tabId) ?? 0) !== startInvalidationRev) {
      return Promise.resolve({ invalidated: true });
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = (): void => {
        const set = adoptionInvalidationWaitersByTab.get(tabId);
        if (set) {
          set.delete(onInvalidated);
          if (set.size === 0) adoptionInvalidationWaitersByTab.delete(tabId);
        }
      };
      const onInvalidated = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ invalidated: true });
      };
      let set = adoptionInvalidationWaitersByTab.get(tabId);
      if (!set) {
        set = new Set();
        adoptionInvalidationWaitersByTab.set(tabId, set);
      }
      set.add(onInvalidated);
      promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({ invalidated: false, value });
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

  const reconcileAndPersistLiveDialog = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    expectedLogicalGen: AttachmentGeneration | undefined,
    capturedTransition: ColdTransitionRecord | undefined,
    startInvalidationRev: number,
  ): Promise<ActiveDialogRecord | undefined> => {
    for (let iter = 0; iter < 8; iter += 1) {
      if (
        !isStillOwnedAdoption(
          tabId,
          physicalAttachId,
          expectedLogicalGen,
          capturedTransition,
          startInvalidationRev,
        )
      ) {
        return undefined;
      }
      const currentLive = activeByTab.get(tabId);
      if (!currentLive || currentLive.state === "absent" || currentLive.state === "closed") {
        if (
          storage &&
          !inFlightFloorScanByTab.has(tabId) &&
          (committedEnvelopeByTab.get(tabId)?.kind === "dialog" ||
            persistChainByTab.has(tabId))
        ) {
          const flushP = serializeTabPersist(tabId, async () => {
            if (
              !isStillOwnedAdoption(
                tabId,
                physicalAttachId,
                expectedLogicalGen,
                capturedTransition,
                startInvalidationRev,
              )
            ) {
              return;
            }
            const cur = activeByTab.get(tabId);
            if (cur && cur.state !== "absent" && cur.state !== "closed") return;
            if (persistedByTab.has(tabId)) return;
            if (committedEnvelopeByTab.get(tabId)?.kind !== "dialog") return;
            await persistTabStateNow(tabId);
          });
          const raced = await raceWithAdoptionInvalidation(tabId, startInvalidationRev, flushP);
          if (raced.invalidated) {
            flushP.catch(() => undefined);
            return undefined;
          }
        }
        if (
          !isStillOwnedAdoption(
            tabId,
            physicalAttachId,
            expectedLogicalGen,
            capturedTransition,
            startInvalidationRev,
          )
        ) {
          return undefined;
        }
        const afterAbsentRec = activeByTab.get(tabId);
        if (
          afterAbsentRec &&
          afterAbsentRec.state !== "absent" &&
          afterAbsentRec.state !== "closed"
        ) {
          if (afterAbsentRec.physicalAttachId === physicalAttachId) {
            continue;
          }
          return undefined;
        }
        clearCapturedTransitionIfStillOwned(tabId, capturedTransition);
        return undefined;
      }
      if (currentLive.physicalAttachId !== physicalAttachId) {
        return undefined;
      }
      const savedLineage = saveRecordLineage(currentLive);
      const prevPublished = currentLive.published;
      const liveSeq = currentLive.openedSeq;
      const installedLogicalGen =
        deps.cdp.getAttachmentGeneration(tabId) ?? currentLive.logicalGeneration;
      const compatRot = getCompatiblePendingRotation(
        tabId,
        physicalAttachId,
        installedLogicalGen,
      );
      const installedPendingGen = compatRot?.nextLogicalGen;
      currentLive.logicalGeneration = installedLogicalGen;
      if (installedPendingGen === undefined) {
        delete currentLive.pendingLogicalGeneration;
      } else {
        currentLive.pendingLogicalGeneration = installedPendingGen;
      }
      delete currentLive.adoptionOriginLogicalGeneration;
      currentLive.published = true;
      if (storage) {
        const persistLiveP = serializeTabPersist(tabId, async () => {
          if (
            !isStillOwnedAdoption(
              tabId,
              physicalAttachId,
              expectedLogicalGen,
              capturedTransition,
              startInvalidationRev,
            )
          ) {
            return;
          }
          const cur = activeByTab.get(tabId);
          if (
            cur !== currentLive ||
            cur.physicalAttachId !== physicalAttachId ||
            cur.openedSeq !== liveSeq
          ) {
            return;
          }
          await persistTabStateNow(tabId);
        });
        try {
          const raced = await raceWithAdoptionInvalidation(
            tabId,
            startInvalidationRev,
            persistLiveP,
          );
          if (raced.invalidated) {
            persistLiveP.catch(() => undefined);
            return undefined;
          }
        } catch (err) {
          if (
            activeByTab.get(tabId) === currentLive &&
            currentLive.physicalAttachId === physicalAttachId &&
            currentLive.openedSeq === liveSeq &&
            isStillOwnedAdoption(
              tabId,
              physicalAttachId,
              expectedLogicalGen,
              capturedTransition,
              startInvalidationRev,
            ) &&
            (capturedTransition === undefined ||
              activeColdTransitionsByTab.get(tabId) === capturedTransition) &&
            currentLive.logicalGeneration === installedLogicalGen &&
            currentLive.pendingLogicalGeneration === installedPendingGen &&
            currentLive.adoptionOriginLogicalGeneration === undefined &&
            currentLive.published === true
          ) {
            restoreRecordLineage(currentLive, savedLineage);
            currentLive.published = prevPublished;
          }
          throw err;
        }
      }
      if (
        !isStillOwnedAdoption(
          tabId,
          physicalAttachId,
          expectedLogicalGen,
          capturedTransition,
          startInvalidationRev,
        )
      ) {
        return undefined;
      }
      const finalRec = activeByTab.get(tabId);
      if (
        finalRec === currentLive &&
        finalRec.physicalAttachId === physicalAttachId &&
        finalRec.openedSeq === liveSeq
      ) {
        clearCapturedTransitionIfStillOwned(tabId, capturedTransition);
        return getActiveDialog(tabId);
      }
      if (
        !finalRec ||
        finalRec.state === "absent" ||
        finalRec.state === "closed" ||
        finalRec.physicalAttachId === physicalAttachId
      ) {
        continue;
      }
      return undefined;
    }
    throw new PolicyError(
      makeProtocolError(
        "CDP_COMMAND_FAILED",
        `Dialog adoption reconciliation on tab ${tabId} did not stabilize after repeated changes.`,
        "unknown",
        true,
      ),
    );
  };

  const adoptPersistedDialog = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousLogicalGen: AttachmentGeneration,
  ): Promise<ActiveDialogRecord | undefined> => {
    activeAdoptionsByTab.set(tabId, (activeAdoptionsByTab.get(tabId) ?? 0) + 1);
    try {
      return await adoptPersistedDialogInner(tabId, physicalAttachId, previousLogicalGen);
    } finally {
      const rem = (activeAdoptionsByTab.get(tabId) ?? 1) - 1;
      if (rem <= 0) {
        activeAdoptionsByTab.delete(tabId);
      } else {
        activeAdoptionsByTab.set(tabId, rem);
      }
    }
  };

  const adoptPersistedDialogInner = async (
    tabId: number,
    physicalAttachId: PhysicalAttachmentId,
    previousLogicalGen: AttachmentGeneration,
  ): Promise<ActiveDialogRecord | undefined> => {
    const startInvalidationRev = tabAdoptionInvalidationRevByTab.get(tabId) ?? 0;
    // Reject stale adoption when tab is no longer attached or belongs to a
    // different physical attachment.
    if (!isStillSameAdoptionTarget(tabId, physicalAttachId)) {
      return undefined;
    }
    const liveGenAtEntry = deps.cdp.getAttachmentGeneration(tabId);
    const initialTransition = activeColdTransitionsByTab.get(tabId);
    if (
      initialTransition !== undefined &&
      !(
        (initialTransition.physicalAttachId === undefined ||
          initialTransition.physicalAttachId === physicalAttachId) &&
        initialTransition.previousLogicalGen === previousLogicalGen &&
        (liveGenAtEntry === undefined || initialTransition.nextLogicalGen === liveGenAtEntry)
      )
    ) {
      return undefined;
    }
    const capturedTransition: ColdTransitionRecord | undefined = initialTransition;

    physicalAttachByTab.set(tabId, physicalAttachId);
    if (liveGenAtEntry !== undefined) {
      publishedLogicalGenByTab.set(tabId, liveGenAtEntry);
    } else {
      publishedLogicalGenByTab.delete(tabId);
    }
    rebindPlaceholderIfNeeded(tabId, physicalAttachId, { fromColdAdoption: true });

    // Never overwrite or resurrect over an already-live dialog record.
    let live = activeByTab.get(tabId);
    if (live && live.state !== "absent" && live.state !== "closed") {
      if (live.physicalAttachId !== physicalAttachId) {
        clearCapturedTransitionIfStillOwned(tabId, capturedTransition);
        return undefined;
      }
      return reconcileAndPersistLiveDialog(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      );
    }

    if (!persistedByTab.has(tabId)) {
      const hydP = hydrateTabIfNeeded(tabId);
      const racedHyd = await raceWithAdoptionInvalidation(tabId, startInvalidationRev, hydP);
      if (racedHyd.invalidated) {
        hydP.catch(() => undefined);
        return undefined;
      }
      if (
        !isStillOwnedAdoption(
          tabId,
          physicalAttachId,
          liveGenAtEntry,
          capturedTransition,
          startInvalidationRev,
        )
      ) {
        return undefined;
      }
      live = activeByTab.get(tabId);
      if (live && live.state !== "absent" && live.state !== "closed") {
        if (live.physicalAttachId !== physicalAttachId) {
          clearCapturedTransitionIfStillOwned(tabId, capturedTransition);
          return undefined;
        }
        return reconcileAndPersistLiveDialog(
          tabId,
          physicalAttachId,
          liveGenAtEntry,
          capturedTransition,
          startInvalidationRev,
        );
      }
    }

    const persisted = persistedByTab.get(tabId);
    if (!persisted) {
      return reconcileAndPersistLiveDialog(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      );
    }
    if (closedGenerations.has(persisted.dialogGeneration)) {
      markTabHydrated(tabId);
      persistedByTab.delete(tabId);
      return reconcileAndPersistLiveDialog(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      );
    }
    const matchesGeneration = matchesPersistedGeneration(persisted, previousLogicalGen);
    if (!matchesGeneration) {
      return reconcileAndPersistLiveDialog(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      );
    }

    // Cold-start recovery: persisted `handling` or `uncertain` MUST adopt as
    // `uncertain` because the outcome of an interrupted Page.handleJavaScriptDialog
    // is unknown; `open` remains `open`.
    const adoptedState: DialogState =
      persisted.state === "handling" || persisted.state === "uncertain"
        ? "uncertain"
        : "open";
    const openedSeq = nextEventSeq++;

    const adoptedLogicalGen = deps.cdp.getAttachmentGeneration(tabId) ?? previousLogicalGen;
    const compatRot = getCompatiblePendingRotation(tabId, physicalAttachId, adoptedLogicalGen);
    const adopted: InternalDialogRecord = {
      tabId,
      physicalAttachId,
      logicalGeneration: adoptedLogicalGen,
      ...(compatRot !== undefined ? { pendingLogicalGeneration: compatRot.nextLogicalGen } : {}),
      dialogGeneration: persisted.dialogGeneration,
      state: adoptedState,
      info: cloneDialogInfo(persisted.info),
      originatingFrameId: persisted.originatingFrameId,
      originatingOriginAllowed: persisted.originatingOriginAllowed,
      originatingUrl: persisted.info.url,
      openedSeq,
      published: true,
    };

    delete persisted.pendingLogicalGeneration;
    delete persisted.adoptionOriginLogicalGeneration;
    recordLoadOverlayMutation(tabId);
    markTabHydrated(tabId);
    activeByTab.set(tabId, adopted);
    persistedByTab.delete(tabId);
    if (storage) {
      const adoptPersistP = serializeTabPersist(tabId, async () => {
        if (
          !isStillOwnedAdoption(
            tabId,
            physicalAttachId,
            liveGenAtEntry,
            capturedTransition,
            startInvalidationRev,
          )
        ) {
          return;
        }
        const cur = activeByTab.get(tabId);
        if (
          !cur ||
          cur.physicalAttachId !== physicalAttachId ||
          cur.openedSeq !== openedSeq
        ) {
          return;
        }
        try {
          await persistTabStateNow(tabId);
        } catch (err) {
          markTabDirtyForRepair(tabId);
          throw err;
        }
      });
      const racedAdopt = await raceWithAdoptionInvalidation(
        tabId,
        startInvalidationRev,
        adoptPersistP,
      );
      if (racedAdopt.invalidated) {
        adoptPersistP.catch(() => undefined);
        return undefined;
      }
    }
    if (
      !isStillOwnedAdoption(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      )
    ) {
      return undefined;
    }
    const finalRec = activeByTab.get(tabId);
    if (
      finalRec === adopted &&
      finalRec.physicalAttachId === physicalAttachId &&
      finalRec.openedSeq === openedSeq
    ) {
      clearCapturedTransitionIfStillOwned(tabId, capturedTransition);
      return getActiveDialog(tabId);
    }
    if (
      !finalRec ||
      finalRec.state === "absent" ||
      finalRec.state === "closed" ||
      finalRec.physicalAttachId === physicalAttachId
    ) {
      return reconcileAndPersistLiveDialog(
        tabId,
        physicalAttachId,
        liveGenAtEntry,
        capturedTransition,
        startInvalidationRev,
      );
    }
    return undefined;
  };

  const dispose = (): void => {
    disposed = true;
    if (mirrorRepairTimer !== null) {
      clearTimeout(mirrorRepairTimer);
      mirrorRepairTimer = null;
    }
    if (tabRepairTimer !== null) {
      clearTimeout(tabRepairTimer);
      tabRepairTimer = null;
    }
    if (rotKeyScrubTimer !== null) {
      clearTimeout(rotKeyScrubTimer);
      rotKeyScrubTimer = null;
    }
    dirtyTabsForRepair.clear();
    dirtyRepairTokenByTab.clear();
    tabRepairAttempts.clear();
    inFlightDirtyRepairTabs.clear();
    dirtyRepairRequeueRequested.clear();
    rotKeyStateByTab.clear();
    rotKeyScrubCandidateTabs.clear();
    rotKeyWriteChainByTab.clear();
    inFlightRotKeyScrubTabs.clear();
    rotKeyScrubAttempts.clear();
    rotKeyScrubRequeueRequested.clear();
    pendingAbsenceTokenByTab.clear();
    pendingRollbackPersistCountByTab.clear();
    cancelAllActiveHydrations();
    inFlightFloorScanByTab.clear();
    unsubscribeCdp();
    publishedLogicalGenByTab.clear();
    pendingLogicalRotationsByTab.clear();
    pendingReplacementTransitionsByTab.clear();
    activeColdTransitionsByTab.clear();
    coldRestoringTabs.clear();
    replacementAttachingTabs.clear();
    wakeAllAdoptionInvalidationWaiters();
    for (const waiters of stateWaitersByTab.values()) {
      for (const waiter of waiters) {
        waiter.cleanup();
        waiter.resolve(null);
      }
    }
    stateWaitersByTab.clear();
    openingListenersByTab.clear();
    closeResolversByGen.clear();
  };

  return {
    load,
    dispose,
    getActiveDialog,
    getDialogInfoForRequester,
    listActiveDialogsForRequester,
    hasActiveDialog,
    handleDialog,
    waitForDialogState,
    subscribeDialogOpening,
    onPhysicalAttach,
    onPhysicalDetach,
    onLogicalGenerationRotated,
    clearDialogForTab,
    prepareColdAdoptionTransition,
    prepareLogicalRotationTransition,
    abortLogicalRotationTransition,
    onColdRestorationStateChanged,
    onReplacementAttachStateChanged,
    registerPendingColdTransition,
    clearPendingColdTransition,
    prepareReplacementDialogTransition,
    abortReplacementDialogTransition,
    onReplacementAttachPublished,
    invalidateDiscontinuousDialog,
    adoptPersistedDialog,
  };
}
