/**
 * Persistent single-use approval store (`chrome.storage.session`) implementing
 * the full 14-field binding tuple, atomic `approved -> consumed` transitions
 * with persist-before-commit rollback safety, invalidation hooks, and the exact
 * observer transition table from `docs/PROTOCOL.md` §5.3.
 *
 * Leaf-level module: MUST NOT import `action-executor`, `tab-scheduler`,
 * `target-resolver`, or `debugger-transport`.
 */

import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  CommandName,
  LeaseGeneration,
  OperationId,
  ProtocolError,
} from "../shared/generated/protocol.js";
import { sanitizeOutgoingString } from "../shared/metadata.js";
import {
  APPROVALS_STORAGE_KEY,
  APPROVAL_EXPIRY_ALARM_NAME,
  APPROVAL_SUMMARY_MAX_CHARS,
  DEFAULT_APPROVAL_TTL_MS,
  MAX_PENDING_APPROVALS,
} from "./m4-constants.js";
import type {
  ApprovalBindingTuple,
  ApprovalHumanDetails,
  ApprovalStorePort,
  ApprovalWaitOutcome,
  ConsumeApprovalGrantInput,
  CreateApprovalGrantInput,
  RedactorPort,
  ResolvedTargetBinding,
  WaitApprovalStatusInput,
} from "./m4-ports.js";
import { PolicyError, type SessionStorageLike, makeProtocolError } from "./min-policy.js";
import { defaultRedactor } from "./redactor.js";

/** Default TTL for newly created single-use approval grants (ms). */
export const APPROVAL_DEFAULT_TTL_MS = DEFAULT_APPROVAL_TTL_MS;

/** Mask substituted for password/sensitive input values in UI-only human details. */
export const SENSITIVE_VALUE_MASK = "[MASKED]";

const DEFAULT_TERMINAL_RETENTION_MS = 300_000;
const MAX_STORED_GRANTS = MAX_PENDING_APPROVALS;

export interface AlarmsApiLike {
  create(name: string, alarmInfo: { when: number }): void | Promise<void>;
  clear(name: string): Promise<boolean> | boolean | void;
}

export interface ApprovalStoreOptions {
  readonly storage?: SessionStorageLike;
  readonly storageKey?: string;
  readonly alarmsApi?: AlarmsApiLike;
  readonly redactor?: RedactorPort;
  readonly now?: () => number;
  readonly defaultTtlMs?: number;
  readonly terminalRetentionMs?: number;
  readonly randomHex?: (byteLength?: number) => string;
  readonly getCurrentAuthorityEpoch?: () => number;
}

interface StoredApprovalRecord {
  approvalId: ApprovalId;
  operationId: OperationId;
  status: ApprovalStatus;
  binding: ApprovalBindingTuple;
  humanDetails: ApprovalHumanDetails;
  summary: ApprovalSummary;
  createdAtMs: number;
  expiresAtMs: number;
  updatedAtMs: number;
  statusReason?: string;
  exemptFromTopFrameNavigation?: boolean;
  unpublished?: true;
  publishPending?: true;
  createdAuthorityEpoch?: number;
}

export interface CreateApprovalGrantInputWithOptions extends CreateApprovalGrantInput {
  readonly exemptFromTopFrameNavigation?: boolean;
  readonly unpublished?: boolean;
  readonly createdAuthorityEpoch?: number;
}

interface PersistedApprovalsState {
  grants: StoredApprovalRecord[];
}

export type PublishGrantOutcome = "published" | "expired" | "unavailable";

type StatusObserver = (record: StoredApprovalRecord) => void;

function defaultRandomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function truncateChars(input: string, maxChars: number): string {
  const sanitized = sanitizeOutgoingString(input);
  const codePoints = Array.from(sanitized);
  if (codePoints.length <= maxChars) return sanitized;
  return codePoints.slice(0, maxChars).join("");
}

function cloneSummary(summary: ApprovalSummary): ApprovalSummary {
  return { ...summary };
}

function cloneHumanDetails(details: ApprovalHumanDetails): ApprovalHumanDetails {
  return {
    ...details,
    targetOrigins: [...details.targetOrigins],
    ...(details.maskedFields ? { maskedFields: { ...details.maskedFields } } : {}),
    ...(details.fileNames ? { fileNames: [...details.fileNames] } : {}),
  };
}

function cloneTargetBinding(target: ResolvedTargetBinding): ResolvedTargetBinding {
  return {
    ...target,
    ancestorFrameDeps: target.ancestorFrameDeps.map((dep) => ({ ...dep })),
  };
}

function cloneBinding(binding: ApprovalBindingTuple): ApprovalBindingTuple {
  return {
    ...binding,
    origins: [...binding.origins],
    resolvedTargets: binding.resolvedTargets.map(cloneTargetBinding),
  };
}

function isHiddenRecord(record: StoredApprovalRecord): boolean {
  return record.unpublished === true || record.publishPending === true;
}

function isValidAuthorityEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function cloneRecord(record: StoredApprovalRecord): StoredApprovalRecord {
  const copy: StoredApprovalRecord = {
    ...record,
    binding: cloneBinding(record.binding),
    humanDetails: cloneHumanDetails(record.humanDetails),
    summary: cloneSummary(record.summary),
  };
  if (copy.publishPending === true) {
    copy.publishPending = true;
  } else if (copy.publishPending !== undefined) {
    delete copy.publishPending;
  }
  if (copy.createdAuthorityEpoch !== undefined && !isValidAuthorityEpoch(copy.createdAuthorityEpoch)) {
    delete copy.createdAuthorityEpoch;
  }
  return copy;
}

function stringArraysEqual(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function targetsEqual(
  a: ReadonlyArray<ResolvedTargetBinding>,
  b: ReadonlyArray<ResolvedTargetBinding>,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.frameId !== y.frameId ||
      x.sessionId !== y.sessionId ||
      x.sessionIncarnation !== y.sessionIncarnation ||
      x.childDocRevision !== y.childDocRevision ||
      x.backendNodeId !== y.backendNodeId ||
      x.sensitive !== y.sensitive ||
      (x.label ?? "") !== (y.label ?? "") ||
      Boolean(x.associatedControlAbsent) !== Boolean(y.associatedControlAbsent) ||
      x.origin !== y.origin
    ) {
      return false;
    }
    if (x.ancestorFrameDeps.length !== y.ancestorFrameDeps.length) {
      return false;
    }
    for (let j = 0; j < x.ancestorFrameDeps.length; j++) {
      const dx = x.ancestorFrameDeps[j]!;
      const dy = y.ancestorFrameDeps[j]!;
      if (
        dx.frameId !== dy.frameId ||
        dx.sessionId !== dy.sessionId ||
        dx.sessionIncarnation !== dy.sessionIncarnation ||
        dx.childDocRevision !== dy.childDocRevision
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Compares all 14 fields of `ApprovalBindingTuple` strictly.
 */
export function bindingsMatch(
  stored: ApprovalBindingTuple,
  candidate: ApprovalBindingTuple,
): boolean {
  return (
    stored.profileId === candidate.profileId &&
    stored.browserSessionId === candidate.browserSessionId &&
    stored.clientSessionId === candidate.clientSessionId &&
    stored.tabId === candidate.tabId &&
    stored.leaseGeneration === candidate.leaseGeneration &&
    stored.attachmentGeneration === candidate.attachmentGeneration &&
    stored.topDocumentGeneration === candidate.topDocumentGeneration &&
    stored.targetFrameDocumentGeneration === candidate.targetFrameDocumentGeneration &&
    stored.authorityRevision === candidate.authorityRevision &&
    stringArraysEqual(stored.origins, candidate.origins) &&
    stored.commandName === candidate.commandName &&
    stored.normalizedParamsHash === candidate.normalizedParamsHash &&
    targetsEqual(stored.resolvedTargets, candidate.resolvedTargets) &&
    stored.policyRev === candidate.policyRev
  );
}

/**
 * Exact observer transition evaluation from `docs/PROTOCOL.md` §5.3.
 *
 * Returns `null` when the observer must keep waiting.
 */
export function evaluateApprovalWaitTransition(
  currentStatus: ApprovalStatus,
  targetStatus?: ApprovalStatus | null,
): { readonly satisfied: boolean; readonly status: ApprovalStatus } | null {
  if (targetStatus === undefined || targetStatus === null) {
    if (currentStatus === "pending") return null;
    if (currentStatus === "approved" || currentStatus === "consumed") {
      return { satisfied: true, status: currentStatus };
    }
    return { satisfied: false, status: currentStatus };
  }

  if (currentStatus === targetStatus) {
    return { satisfied: true, status: currentStatus };
  }

  if (currentStatus === "pending") {
    return null;
  }

  if (
    currentStatus === "approved" &&
    (targetStatus === "consumed" ||
      targetStatus === "expired" ||
      targetStatus === "invalidated")
  ) {
    return null;
  }

  return { satisfied: false, status: currentStatus };
}

function isTerminalStatus(status: ApprovalStatus): boolean {
  return (
    status === "rejected" ||
    status === "consumed" ||
    status === "expired" ||
    status === "invalidated"
  );
}

function isActiveStatus(status: ApprovalStatus): boolean {
  return status === "pending" || status === "approved";
}

function buildMaskedHumanDetails(
  input: CreateApprovalGrantInput["humanDetails"],
  approvalId: ApprovalId,
  operationId: OperationId,
  expiresAtMs: number,
  redactor: RedactorPort,
): ApprovalHumanDetails {
  let maskedFields: Record<string, string> | undefined;
  if (input.maskedFields) {
    maskedFields = {};
    for (const [key, value] of Object.entries(input.maskedFields)) {
      maskedFields[key] =
        input.sensitiveField === true ? SENSITIVE_VALUE_MASK : redactor.redactText(value);
    }
  }

  const origin = input.origin === "opaque" ? "opaque" : redactor.redactUrl(input.origin);
  return {
    ...input,
    approvalId,
    operationId,
    expiresAtMs,
    origin,
    targetOrigins: input.targetOrigins.map((o) => (o === "opaque" ? "opaque" : redactor.redactUrl(o))),
    summary: truncateChars(redactor.redactText(input.summary), APPROVAL_SUMMARY_MAX_CHARS),
    actionDescription: redactor.redactText(input.actionDescription),
    ...(maskedFields ? { maskedFields } : {}),
    ...(input.fileNames ? { fileNames: [...input.fileNames] } : {}),
    ...(input.expressionPreview !== undefined
      ? { expressionPreview: redactor.redactText(input.expressionPreview) }
      : {}),
    ...(input.handoffReason !== undefined
      ? { handoffReason: redactor.redactText(input.handoffReason) }
      : {}),
    ...(input.handoffPrompt !== undefined
      ? { handoffPrompt: redactor.redactText(input.handoffPrompt) }
      : {}),
  };
}

function isValidStoredRecord(value: unknown): value is StoredApprovalRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  return (
    typeof r.approvalId === "string" &&
    typeof r.operationId === "string" &&
    typeof r.status === "string" &&
    typeof r.createdAtMs === "number" &&
    typeof r.expiresAtMs === "number" &&
    typeof r.updatedAtMs === "number" &&
    typeof r.binding === "object" &&
    r.binding !== null &&
    typeof r.humanDetails === "object" &&
    r.humanDetails !== null &&
    typeof r.summary === "object" &&
    r.summary !== null
  );
}

/**
 * Single-use approval store implementing `ApprovalStorePort`.
 */
export class ApprovalStore implements ApprovalStorePort {
  private readonly storage: SessionStorageLike | undefined;
  private readonly storageKey: string;
  private readonly alarmsApi: AlarmsApiLike | undefined;
  private readonly redactor: RedactorPort;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private readonly terminalRetentionMs: number;
  private readonly randomHex: (byteLength?: number) => string;
  private readonly getCurrentAuthorityEpoch?: () => number;

  private readonly grants = new Map<ApprovalId, StoredApprovalRecord>();
  private readonly publicObservers = new Set<StatusObserver>();
  private readonly internalWaiters = new Set<StatusObserver>();
  private readonly unpersistedInvalidationIds = new Set<ApprovalId>();
  private readonly unpersistedExpiryIds = new Set<ApprovalId>();
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private txChain: Promise<void> = Promise.resolve();

  constructor(options: ApprovalStoreOptions = {}) {
    this.storage = options.storage ?? globalThis.chrome?.storage?.session;
    this.storageKey = options.storageKey ?? APPROVALS_STORAGE_KEY;
    this.alarmsApi = options.alarmsApi ?? globalThis.chrome?.alarms;
    this.redactor = options.redactor ?? defaultRedactor;
    this.now = options.now ?? (() => Date.now());
    this.defaultTtlMs = options.defaultTtlMs ?? APPROVAL_DEFAULT_TTL_MS;
    this.terminalRetentionMs = options.terminalRetentionMs ?? DEFAULT_TERMINAL_RETENTION_MS;
    this.randomHex = options.randomHex ?? defaultRandomHex;
    this.getCurrentAuthorityEpoch = options.getCurrentAuthorityEpoch;
  }

  public async ensureInit(): Promise<void> {
    if (!this.initPromise) {
      const attempt = this.loadFromStorage().catch((err: unknown) => {
        if (this.initPromise === attempt) {
          this.initPromise = null;
        }
        throw err;
      });
      this.initPromise = attempt;
    }
    await this.initPromise;
  }

  public isInitialized(): boolean {
    return this.initialized;
  }

  public async waitForInFlightInit(): Promise<boolean> {
    if (this.initialized) return true;
    if (!this.initPromise) return false;
    try {
      await this.initPromise;
      return this.initialized;
    } catch {
      return false;
    }
  }

  private async loadFromStorage(): Promise<void> {
    if (!this.storage) {
      this.initialized = true;
      return;
    }
    const raw = await this.storage.get(this.storageKey);
    const data = raw[this.storageKey];
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      this.initialized = true;
      return;
    }
    const persisted = data as Partial<PersistedApprovalsState>;
    if (!Array.isArray(persisted.grants)) {
      this.initialized = true;
      return;
    }

    const nowMs = this.now();
    const expiredRecords: StoredApprovalRecord[] = [];
    this.grants.clear();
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
      this.grants.set(normalized.approvalId, normalized);
    }

    if (expiredRecords.length > 0) {
      this.trimTerminalGrants(this.grants, nowMs);
      try {
        await this.persistSnapshot(this.grants);
        this.unpersistedInvalidationIds.clear();
        this.unpersistedExpiryIds.clear();
      } catch {
        for (const rec of expiredRecords) {
          this.unpersistedExpiryIds.add(rec.approvalId);
        }
        console.warn(
          "[agy-approval] failed to persist expiry transition; committing expired in memory",
        );
      }
      for (const rec of expiredRecords) {
        this.notifyObservers(rec);
      }
    }
    const hasActive = Array.from(this.grants.values()).some((rec) =>
      isActiveStatus(rec.status),
    );
    if (hasActive || expiredRecords.length > 0) {
      await this.rescheduleAlarm();
    }
    this.initialized = true;
  }

  private async withTx<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.txChain;
    let release!: () => void;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async persistSnapshot(snapshot: Map<ApprovalId, StoredApprovalRecord>): Promise<void> {
    if (!this.storage) return;
    const payload: PersistedApprovalsState = {
      grants: Array.from(snapshot.values(), cloneRecord),
    };
    await this.storage.set({ [this.storageKey]: payload });
  }

  private cloneGrantsMap(): Map<ApprovalId, StoredApprovalRecord> {
    const next = new Map<ApprovalId, StoredApprovalRecord>();
    for (const [id, rec] of this.grants.entries()) {
      next.set(id, cloneRecord(rec));
    }
    return next;
  }

  private trimTerminalGrants(snapshot: Map<ApprovalId, StoredApprovalRecord>, nowMs: number): void {
    for (const [id, rec] of snapshot.entries()) {
      if (isTerminalStatus(rec.status) && nowMs - rec.updatedAtMs > this.terminalRetentionMs) {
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

  private notifyObservers(record: StoredApprovalRecord): void {
    const copy = cloneRecord(record);
    for (const waiter of this.internalWaiters) {
      try {
        waiter(copy);
      } catch {
        // Isolate observer errors.
      }
    }
    if (isHiddenRecord(record)) return;
    for (const obs of this.publicObservers) {
      try {
        obs(copy);
      } catch {
        // Isolate observer errors.
      }
    }
  }

  private async rescheduleAlarm(): Promise<void> {
    if (!this.alarmsApi) return;
    let earliest: number | null = null;
    for (const rec of this.grants.values()) {
      if (!isActiveStatus(rec.status)) continue;
      if (earliest === null || rec.expiresAtMs < earliest) {
        earliest = rec.expiresAtMs;
      }
    }
    try {
      if (earliest === null) {
        await this.alarmsApi.clear(APPROVAL_EXPIRY_ALARM_NAME);
      } else {
        await this.alarmsApi.create(APPROVAL_EXPIRY_ALARM_NAME, { when: earliest });
      }
    } catch {
      // Alarm scheduling failures must not corrupt approval state.
    }
  }

  public subscribe(listener: (summary: ApprovalSummary) => void): () => void {
    const wrapper: StatusObserver = (rec) => listener(cloneSummary(rec.summary));
    this.publicObservers.add(wrapper);
    return () => {
      this.publicObservers.delete(wrapper);
    };
  }

  public async createGrant(input: CreateApprovalGrantInputWithOptions): Promise<{
    readonly approvalId: ApprovalId;
    readonly operationId: OperationId;
    readonly expiresAtMs: number;
    readonly summary: ApprovalSummary;
  }> {
    await this.ensureInit();
    return this.withTx(async () => {
      const nowMs = this.now();
      const next = this.cloneGrantsMap();

      // Prune expired active grants before checking the active pending cap.
      const expiredRecords: StoredApprovalRecord[] = [];
      for (const rec of next.values()) {
        if (isActiveStatus(rec.status) && rec.expiresAtMs <= nowMs) {
          rec.status = "expired";
          rec.summary.status = "expired";
          rec.updatedAtMs = nowMs;
          rec.statusReason = "expired";
          expiredRecords.push(rec);
        }
      }

      let activePendingCount = 0;
      for (const rec of next.values()) {
        if (rec.status === "pending") {
          activePendingCount += 1;
        }
      }
      if (activePendingCount >= MAX_PENDING_APPROVALS) {
        if (expiredRecords.length > 0) {
          this.trimTerminalGrants(next, nowMs);
          await this.persistSnapshot(next);
          this.grants.clear();
          for (const [id, rec] of next.entries()) {
            this.grants.set(id, rec);
          }
          this.unpersistedInvalidationIds.clear();
          this.unpersistedExpiryIds.clear();
          for (const rec of expiredRecords) {
            this.notifyObservers(rec);
          }
          await this.rescheduleAlarm();
        }
        throw new PolicyError(
          makeProtocolError(
            "ACTION_DENIED_BY_POLICY",
            `Cannot create approval grant: maximum of ${MAX_PENDING_APPROVALS} active pending approvals reached.`,
            "not_started",
            false,
          ),
        );
      }

      const ttlMs =
        input.ttlMs !== undefined && Number.isFinite(input.ttlMs) && input.ttlMs > 0
          ? Math.floor(input.ttlMs)
          : this.defaultTtlMs;
      const expiresAtMs = nowMs + ttlMs;
      const approvalId = `appr_${this.randomHex(16)}`;
      const operationId = `op_${this.randomHex(16)}`;

      const redactedOrigin =
        input.humanDetails.origin === "opaque"
          ? "opaque"
          : this.redactor.redactUrl(input.humanDetails.origin);
      const redactedSummary = truncateChars(
        this.redactor.redactText(input.redactedSummary),
        APPROVAL_SUMMARY_MAX_CHARS,
      );

      const summary: ApprovalSummary = {
        approvalId,
        operationId,
        commandName: input.binding.commandName,
        tabId: input.binding.tabId,
        origin: redactedOrigin,
        status: "pending",
        summary: redactedSummary,
        expiresAtMs,
      };

      const humanDetails = buildMaskedHumanDetails(
        input.humanDetails,
        approvalId,
        operationId,
        expiresAtMs,
        this.redactor,
      );

      const record: StoredApprovalRecord = {
        approvalId,
        operationId,
        status: "pending",
        binding: cloneBinding(input.binding),
        humanDetails,
        summary,
        createdAtMs: nowMs,
        expiresAtMs,
        updatedAtMs: nowMs,
        ...(input.exemptFromTopFrameNavigation ? { exemptFromTopFrameNavigation: true } : {}),
        ...(input.unpublished === true ? { unpublished: true as const } : {}),
        ...(isValidAuthorityEpoch(input.createdAuthorityEpoch)
          ? { createdAuthorityEpoch: input.createdAuthorityEpoch }
          : {}),
      };

      this.trimTerminalGrants(next, nowMs);
      next.set(approvalId, record);

      // Persist BEFORE mutating in-memory map.
      await this.persistSnapshot(next);

      this.grants.clear();
      for (const [id, rec] of next.entries()) {
        this.grants.set(id, rec);
      }
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
      for (const rec of expiredRecords) {
        this.notifyObservers(rec);
      }
      if (!isHiddenRecord(record)) {
        this.notifyObservers(record);
      }
      await this.rescheduleAlarm();

      return {
        approvalId,
        operationId,
        expiresAtMs,
        summary: cloneSummary(summary),
      };
    });
  }

  public getStatus(approvalId: ApprovalId): ApprovalStatus | null {
    return this.grants.get(approvalId)?.status ?? null;
  }

  public isGrantPublished(approvalId: ApprovalId): boolean {
    const rec = this.grants.get(approvalId);
    return Boolean(rec && rec.status === "pending" && !isHiddenRecord(rec));
  }

  public getCreatedAuthorityEpoch(approvalId: ApprovalId): number | undefined {
    return this.grants.get(approvalId)?.createdAuthorityEpoch;
  }

  public getSummaryForClient(
    approvalId: ApprovalId,
    clientSessionId: string,
  ): ApprovalSummary | null {
    const rec = this.grants.get(approvalId);
    if (!rec || isHiddenRecord(rec) || rec.binding.clientSessionId !== clientSessionId) {
      return null;
    }
    return cloneSummary(rec.summary);
  }

  public getHumanDetails(approvalId: ApprovalId): ApprovalHumanDetails | null {
    const rec = this.grants.get(approvalId);
    if (!rec || isHiddenRecord(rec)) return null;
    return cloneHumanDetails(rec.humanDetails);
  }

  public listPendingForClient(clientSessionId: string): ApprovalSummary[] {
    const nowMs = this.now();
    const out: ApprovalSummary[] = [];
    for (const rec of this.grants.values()) {
      if (
        rec.binding.clientSessionId === clientSessionId &&
        rec.status === "pending" &&
        !isHiddenRecord(rec) &&
        rec.expiresAtMs > nowMs
      ) {
        out.push(cloneSummary(rec.summary));
      }
    }
    return out;
  }

  /** Alias matching the Phase A brief naming. */
  public listPendingSummariesForRequester(clientSessionId: string): ApprovalSummary[] {
    return this.listPendingForClient(clientSessionId);
  }

  public listPendingForUi(): ApprovalHumanDetails[] {
    const nowMs = this.now();
    const out: ApprovalHumanDetails[] = [];
    for (const rec of this.grants.values()) {
      if (rec.status === "pending" && !isHiddenRecord(rec) && rec.expiresAtMs > nowMs) {
        out.push(cloneHumanDetails(rec.humanDetails));
      }
    }
    return out;
  }

  public listPendingIdsForCommand(commandName: CommandName): ApprovalId[] {
    const out: ApprovalId[] = [];
    for (const rec of this.grants.values()) {
      if (rec.status === "pending" && rec.binding.commandName === commandName) {
        out.push(rec.approvalId);
      }
    }
    return out;
  }

  public async publishGrant(
    approvalId: ApprovalId,
    shouldPublish?: () => boolean,
    onSupersessionPersistFailed?: () => void,
  ): Promise<PublishGrantOutcome> {
    await this.ensureInit();
    return this.withTx(async () => {
      const current = this.grants.get(approvalId);
      if (!current) return "unavailable";
      if (current.status === "expired") return "expired";
      const nowBefore = this.now();
      if (isActiveStatus(current.status) && current.expiresAtMs <= nowBefore) {
        await this.expireRecordFailClosedLocked(approvalId, nowBefore);
        return "expired";
      }
      if (current.status !== "pending") return "unavailable";

      const checkShouldPublish = (): boolean => {
        if (!shouldPublish) return true;
        try {
          return shouldPublish();
        } catch {
          return false;
        }
      };

      const retireSupersededLocked = async (
        targetRecord: StoredApprovalRecord,
        targetMap: Map<ApprovalId, StoredApprovalRecord>,
        nowMs: number,
      ): Promise<PublishGrantOutcome> => {
        targetRecord.status = "invalidated";
        targetRecord.summary.status = "invalidated";
        targetRecord.updatedAtMs = nowMs;
        targetRecord.statusReason = "superseded";
        targetRecord.unpublished = true;
        delete targetRecord.publishPending;
        this.trimTerminalGrants(targetMap, nowMs);
        let persisted = false;
        try {
          await this.persistSnapshot(targetMap);
          persisted = true;
        } catch {
          console.warn(
            "[agy-approval] failed to persist superseded grant invalidation; committing invalidated in memory",
          );
          this.unpersistedInvalidationIds.add(targetRecord.approvalId);
          try {
            onSupersessionPersistFailed?.();
          } catch {
            // Isolate callback errors.
          }
        }
        this.grants.clear();
        for (const [id, rec] of targetMap.entries()) {
          this.grants.set(id, rec);
        }
        if (persisted) {
          this.unpersistedInvalidationIds.clear();
          this.unpersistedExpiryIds.clear();
        }
        this.notifyObservers(targetRecord);
        await this.rescheduleAlarm();
        return "unavailable";
      };

      const expireLocked = async (
        targetRecord: StoredApprovalRecord,
        targetMap: Map<ApprovalId, StoredApprovalRecord>,
        nowMs: number,
      ): Promise<PublishGrantOutcome> => {
        targetRecord.status = "expired";
        targetRecord.summary.status = "expired";
        targetRecord.updatedAtMs = nowMs;
        targetRecord.statusReason = "expired";
        targetRecord.unpublished = true;
        delete targetRecord.publishPending;
        this.trimTerminalGrants(targetMap, nowMs);
        let persisted = false;
        try {
          await this.persistSnapshot(targetMap);
          persisted = true;
        } catch {
          this.unpersistedExpiryIds.add(targetRecord.approvalId);
          console.warn(
            "[agy-approval] failed to persist post-publish expiry; committing expired in memory",
          );
        }
        this.grants.clear();
        for (const [id, rec] of targetMap.entries()) {
          this.grants.set(id, rec);
        }
        if (persisted) {
          this.unpersistedInvalidationIds.clear();
          this.unpersistedExpiryIds.clear();
        }
        this.notifyObservers(targetRecord);
        await this.rescheduleAlarm();
        return "expired";
      };

      if (!checkShouldPublish()) {
        const supersededRecord = cloneRecord(current);
        const supersededMap = this.cloneGrantsMap();
        supersededMap.set(approvalId, supersededRecord);
        return await retireSupersededLocked(supersededRecord, supersededMap, nowBefore);
      }

      if (!current.unpublished && !current.publishPending) return "published";

      // Phase 1 (Write #1): persist publishPending while keeping the grant hidden on disk.
      const updated = cloneRecord(current);
      updated.unpublished = true;
      updated.publishPending = true;
      updated.updatedAtMs = nowBefore;

      const next = this.cloneGrantsMap();
      next.set(approvalId, updated);
      await this.persistSnapshot(next);
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();

      const nowMid = this.now();
      if (updated.expiresAtMs <= nowMid) {
        return await expireLocked(updated, next, nowMid);
      }
      if (!checkShouldPublish()) {
        return await retireSupersededLocked(updated, next, nowMid);
      }

      // Phase 2 (Write #2): clear hidden flags durably before committing to memory or observers.
      delete updated.unpublished;
      delete updated.publishPending;
      updated.updatedAtMs = nowMid;
      await this.persistSnapshot(next);
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();

      const nowAfter = this.now();
      if (updated.expiresAtMs <= nowAfter) {
        return await expireLocked(updated, next, nowAfter);
      }
      if (!checkShouldPublish()) {
        return await retireSupersededLocked(updated, next, nowAfter);
      }

      this.grants.clear();
      for (const [id, rec] of next.entries()) {
        this.grants.set(id, rec);
      }
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
      this.notifyObservers(updated);
      return "published";
    });
  }

  private isSupersededByLiveAuthorityEpoch(record: StoredApprovalRecord): boolean {
    if (!this.getCurrentAuthorityEpoch) return false;
    if (record.createdAuthorityEpoch === undefined) return false;
    const currentEpoch = this.getCurrentAuthorityEpoch();
    return isValidAuthorityEpoch(currentEpoch) && record.createdAuthorityEpoch < currentEpoch;
  }

  private async invalidateRecordFailClosedLocked(
    approvalId: ApprovalId,
    nowMs: number,
    reason: string,
  ): Promise<StoredApprovalRecord | null> {
    const current = this.grants.get(approvalId);
    if (!current) return null;

    const updated = cloneRecord(current);
    updated.status = "invalidated";
    updated.summary.status = "invalidated";
    updated.updatedAtMs = nowMs;
    updated.statusReason = reason;

    const next = this.cloneGrantsMap();
    next.set(approvalId, updated);
    this.trimTerminalGrants(next, nowMs);

    let persisted = false;
    try {
      await this.persistSnapshot(next);
      persisted = true;
    } catch {
      this.unpersistedInvalidationIds.add(approvalId);
      console.warn(
        "[agy-approval] failed to persist grant invalidation; committing invalidated in memory",
      );
    }

    this.grants.clear();
    for (const [id, rec] of next.entries()) {
      this.grants.set(id, rec);
    }
    if (persisted) {
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
    }
    this.notifyObservers(updated);
    if (persisted) {
      await this.rescheduleAlarm();
    } else {
      void this.rescheduleAlarm().catch(() => undefined);
    }
    return updated;
  }

  private async expireRecordFailClosedLocked(
    approvalId: ApprovalId,
    nowMs: number,
  ): Promise<StoredApprovalRecord | null> {
    const current = this.grants.get(approvalId);
    if (!current) return null;

    const expiredRecord = cloneRecord(current);
    expiredRecord.status = "expired";
    expiredRecord.summary.status = "expired";
    expiredRecord.updatedAtMs = nowMs;
    expiredRecord.statusReason = "expired";

    const next = this.cloneGrantsMap();
    next.set(approvalId, expiredRecord);
    this.trimTerminalGrants(next, nowMs);

    let persisted = false;
    try {
      await this.persistSnapshot(next);
      persisted = true;
    } catch {
      this.unpersistedExpiryIds.add(approvalId);
      console.warn(
        "[agy-approval] failed to persist expiry transition; committing expired in memory",
      );
    }

    this.grants.clear();
    for (const [id, rec] of next.entries()) {
      this.grants.set(id, rec);
    }
    if (persisted) {
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
    }
    this.notifyObservers(expiredRecord);
    if (persisted) {
      await this.rescheduleAlarm();
    } else {
      void this.rescheduleAlarm().catch(() => undefined);
    }
    return expiredRecord;
  }

  public async reconcileIfExpired(approvalId: ApprovalId): Promise<ApprovalStatus | null> {
    await this.ensureInit();
    return this.withTx(async () => {
      const current = this.grants.get(approvalId);
      if (!current) return null;
      const nowMs = this.now();
      if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
        await this.expireRecordFailClosedLocked(approvalId, nowMs);
        return "expired";
      }
      return current.status;
    });
  }

  public async approve(approvalId: ApprovalId): Promise<ApprovalSummary | null> {
    await this.ensureInit();
    return this.withTx(async () => {
      const current = this.grants.get(approvalId);
      if (!current || isHiddenRecord(current)) return null;

      const nowMs = this.now();
      if (current.status === "pending" && current.expiresAtMs <= nowMs) {
        await this.transitionLocked(approvalId, "expired", nowMs, "expired");
        return null;
      }
      if (current.status !== "pending") {
        return null;
      }
      if (this.isSupersededByLiveAuthorityEpoch(current)) {
        await this.invalidateRecordFailClosedLocked(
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

      const next = this.cloneGrantsMap();
      next.set(approvalId, updated);
      this.trimTerminalGrants(next, nowMs);

      // Persist BEFORE committing in-memory transition.
      await this.persistSnapshot(next);

      const postWriteNow = this.now();
      if (updated.expiresAtMs <= postWriteNow) {
        await this.expireRecordFailClosedLocked(approvalId, postWriteNow);
        return null;
      }

      if (this.isSupersededByLiveAuthorityEpoch(updated)) {
        await this.invalidateRecordFailClosedLocked(
          approvalId,
          postWriteNow,
          "superseded_authority_epoch",
        );
        return null;
      }

      this.grants.clear();
      for (const [id, rec] of next.entries()) {
        this.grants.set(id, rec);
      }
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
      this.notifyObservers(updated);
      return cloneSummary(updated.summary);
    });
  }

  public async reject(
    approvalId: ApprovalId,
    reason?: string,
  ): Promise<ApprovalSummary | null> {
    await this.ensureInit();
    return this.withTx(async () => {
      const current = this.grants.get(approvalId);
      if (!current || isHiddenRecord(current)) return null;
      if (current.status !== "pending") {
        return null;
      }

      const updated = await this.transitionLocked(
        approvalId,
        "rejected",
        this.now(),
        reason ?? "rejected_by_user",
      );
      await this.rescheduleAlarm();
      return updated ? cloneSummary(updated.summary) : null;
    });
  }

  private async transitionLocked(
    approvalId: ApprovalId,
    nextStatus: ApprovalStatus,
    nowMs: number,
    reason?: string,
  ): Promise<StoredApprovalRecord | null> {
    const current = this.grants.get(approvalId);
    if (!current) return null;

    const updated = cloneRecord(current);
    updated.status = nextStatus;
    updated.summary.status = nextStatus;
    updated.updatedAtMs = nowMs;
    if (reason !== undefined) {
      updated.statusReason = reason;
    }

    const next = this.cloneGrantsMap();
    next.set(approvalId, updated);
    this.trimTerminalGrants(next, nowMs);

    // CRITICAL: persist BEFORE committing in-memory transition.
    // If `storage.set` throws, `this.grants` stays untouched (not consumed).
    await this.persistSnapshot(next);

    this.grants.clear();
    for (const [id, rec] of next.entries()) {
      this.grants.set(id, rec);
    }
    this.unpersistedInvalidationIds.clear();
    this.unpersistedExpiryIds.clear();
    this.notifyObservers(updated);
    return updated;
  }

  public async consume(
    input: ConsumeApprovalGrantInput,
  ): Promise<
    | { readonly ok: true; readonly approvalId: ApprovalId }
    | { readonly ok: false; readonly error: ProtocolError }
  > {
    await this.ensureInit();
    return this.withTx(async () => {
      const { continuation, binding } = input;
      const current = this.grants.get(continuation.approvalId);
      if (!current) {
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval grant was not found or has already expired.",
            "not_started",
            false,
          ),
        };
      }

      // Authenticate requester identity & operationId BEFORE any status transition
      // so cross-client probing cannot mutate or invalidate another client's grant.
      if (
        current.operationId !== continuation.operationId ||
        current.binding.clientSessionId !== binding.clientSessionId ||
        current.binding.profileId !== binding.profileId ||
        current.binding.browserSessionId !== binding.browserSessionId ||
        current.binding.tabId !== binding.tabId
      ) {
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval continuation does not match requester identity or operationId.",
            "not_started",
            false,
          ),
        };
      }

      if (isHiddenRecord(current)) {
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval grant is no longer valid.",
            "not_started",
            false,
          ),
        };
      }

      const nowMs = this.now();
      if (isActiveStatus(current.status) && this.isSupersededByLiveAuthorityEpoch(current)) {
        await this.invalidateRecordFailClosedLocked(
          current.approvalId,
          nowMs,
          "superseded_authority_epoch",
        );
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval grant was superseded by a global authority change.",
            "not_started",
            false,
          ),
        };
      }

      if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
        await this.transitionLocked(current.approvalId, "expired", nowMs, "expired");
        await this.rescheduleAlarm();
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_EXPIRED",
            "Approval grant has expired.",
            "not_started",
            false,
          ),
        };
      }

      switch (current.status) {
        case "pending":
          return {
            ok: false,
            error: makeProtocolError(
              "APPROVAL_PENDING",
              "Approval grant is still pending human review.",
              "not_started",
              false,
              {
                approvalId: current.approvalId,
                operationId: current.operationId,
                expiresAtMs: current.expiresAtMs,
              },
            ),
          };
        case "rejected":
          return {
            ok: false,
            error: makeProtocolError(
              "APPROVAL_REJECTED",
              "Approval grant was rejected by the user.",
              "not_started",
              false,
            ),
          };
        case "expired":
          return {
            ok: false,
            error: makeProtocolError(
              "APPROVAL_EXPIRED",
              "Approval grant has expired.",
              "not_started",
              false,
            ),
          };
        case "consumed":
          return {
            ok: false,
            error: makeProtocolError(
              "APPROVAL_INVALIDATED",
              "Approval grant has already been consumed.",
              "not_started",
              false,
            ),
          };
        case "invalidated":
          return {
            ok: false,
            error: makeProtocolError(
              "APPROVAL_INVALIDATED",
              "Approval grant is no longer valid.",
              "not_started",
              false,
            ),
          };
        case "approved":
          break;
      }

      if (!bindingsMatch(current.binding, binding)) {
        await this.transitionLocked(
          current.approvalId,
          "invalidated",
          nowMs,
          "binding_mismatch",
        );
        await this.rescheduleAlarm();
        return {
          ok: false,
          error: makeProtocolError(
            "APPROVAL_INVALIDATED",
            "Approval grant binding no longer matches the current request context.",
            "not_started",
            false,
          ),
        };
      }

      // Atomic persist-before-commit `approved -> consumed`.
      // Any storage failure throws without consuming the grant in memory.
      await this.transitionLocked(current.approvalId, "consumed", nowMs);
      await this.rescheduleAlarm();

      return { ok: true, approvalId: current.approvalId };
    });
  }

  public waitForStatus(
    input: WaitApprovalStatusInput,
  ): Promise<ApprovalWaitOutcome> {
    const {
      approvalId,
      clientSessionId,
      profileId,
      browserSessionId,
      tabId,
      targetStatus,
      signal,
      deadlineAtMs,
    } = input;

    const matchesRequester = (rec: StoredApprovalRecord): boolean =>
      rec.binding.clientSessionId === clientSessionId &&
      rec.binding.profileId === profileId &&
      rec.binding.browserSessionId === browserSessionId &&
      rec.binding.tabId === tabId;

    const buildOutcome = (
      rec: StoredApprovalRecord,
      satisfied: boolean,
      status: ApprovalStatus,
    ): ApprovalWaitOutcome => {
      if (isHiddenRecord(rec) && rec.status === "pending") {
        return { satisfied, status };
      }
      return {
        satisfied,
        status,
        summary: cloneSummary(rec.summary),
      };
    };

    // Fast-path already-aborted callers before registering observers or listeners.
    if (signal.aborted) {
      const current = this.grants.get(approvalId);
      if (!current || !matchesRequester(current)) {
        return Promise.resolve({ satisfied: false, status: "not_found" });
      }
      return Promise.resolve(buildOutcome(current, false, current.status));
    }

    // Subscribe-before-check so no status transition can be missed across `await ensureInit()`.
    let resolveWait!: (outcome: ApprovalWaitOutcome) => void;
    let rejectWait!: (err: unknown) => void;
    let settled = false;
    let cleanedUp = false;
    let expiryInFlight = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const waitPromise = new Promise<ApprovalWaitOutcome>((resolve, reject) => {
      resolveWait = resolve;
      rejectWait = reject;
    });

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.internalWaiters.delete(observer);
      signal.removeEventListener("abort", onAbort);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const finish = (outcome: ApprovalWaitOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveWait(outcome);
    };

    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectWait(err);
    };

    const handleExpiry = (atMs: number): void => {
      if (settled || expiryInFlight) return;
      expiryInFlight = true;
      void this.pruneExpired(atMs).then(
        () => {
          expiryInFlight = false;
          if (settled) return;
          const post = this.grants.get(approvalId);
          if (!post || !matchesRequester(post)) {
            finish({ satisfied: false, status: "not_found" });
            return;
          }
          if (isHiddenRecord(post) && post.status === "pending" && targetStatus === "pending") {
            finish(buildOutcome(post, false, post.status));
            return;
          }
          const step = evaluateApprovalWaitTransition(post.status, targetStatus);
          finish(
            buildOutcome(
              post,
              step ? step.satisfied : false,
              step ? step.status : post.status,
            ),
          );
        },
        (err: unknown) => {
          expiryInFlight = false;
          fail(err);
        },
      );
    };

    const scheduleTimer = (): void => {
      if (settled) return;
      const latest = this.grants.get(approvalId);
      if (!latest || !matchesRequester(latest)) {
        finish({ satisfied: false, status: "not_found" });
        return;
      }
      const tNow = this.now();
      if (isActiveStatus(latest.status) && latest.expiresAtMs <= tNow) {
        handleExpiry(tNow);
        return;
      }
      const remDeadline = deadlineAtMs - tNow;
      if (remDeadline <= 0) {
        finish(buildOutcome(latest, false, latest.status));
        return;
      }
      const remExpiry = isActiveStatus(latest.status)
        ? latest.expiresAtMs - tNow
        : remDeadline;
      const wakeMs = Math.max(1, Math.min(remDeadline, remExpiry));

      timer = setTimeout(() => {
        timer = undefined;
        if (settled) return;
        const wNow = this.now();
        const cur = this.grants.get(approvalId);
        if (!cur || !matchesRequester(cur)) {
          finish({ satisfied: false, status: "not_found" });
          return;
        }
        if (isActiveStatus(cur.status) && cur.expiresAtMs <= wNow) {
          handleExpiry(wNow);
          return;
        }
        if (wNow >= deadlineAtMs) {
          finish(buildOutcome(cur, false, cur.status));
          return;
        }
        // Woke early (e.g., timer jitter before expiresAtMs or deadlineAtMs): reschedule cleanly.
        scheduleTimer();
      }, wakeMs);
    };

    const observer: StatusObserver = (rec) => {
      if (rec.approvalId !== approvalId) return;
      if (!matchesRequester(rec)) {
        finish({ satisfied: false, status: "not_found" });
        return;
      }
      if (isActiveStatus(rec.status)) {
        const obsNow = this.now();
        if (rec.expiresAtMs <= obsNow) {
          handleExpiry(obsNow);
          return;
        }
        if (expiryInFlight) {
          return;
        }
      }
      if (isHiddenRecord(rec) && rec.status === "pending" && targetStatus === "pending") {
        return;
      }
      const step = evaluateApprovalWaitTransition(rec.status, targetStatus);
      if (step) {
        finish(buildOutcome(rec, step.satisfied, step.status));
      }
    };

    const onAbort = (): void => {
      const current = this.grants.get(approvalId);
      if (!current || !matchesRequester(current)) {
        finish({ satisfied: false, status: "not_found" });
        return;
      }
      finish(buildOutcome(current, false, current.status));
    };

    this.internalWaiters.add(observer);
    signal.addEventListener("abort", onAbort, { once: true });

    void (async () => {
      try {
        await this.ensureInit();
        if (settled) return;

        const current = this.grants.get(approvalId);
        if (!current || !matchesRequester(current)) {
          finish({ satisfied: false, status: "not_found" });
          return;
        }

        const nowMs = this.now();
        if (isActiveStatus(current.status) && current.expiresAtMs <= nowMs) {
          handleExpiry(nowMs);
          return;
        }

        const immediate =
          isHiddenRecord(current) && current.status === "pending" && targetStatus === "pending"
            ? null
            : evaluateApprovalWaitTransition(current.status, targetStatus);
        if (immediate) {
          finish(buildOutcome(current, immediate.satisfied, immediate.status));
          return;
        }

        if (signal.aborted) {
          finish(buildOutcome(current, false, current.status));
          return;
        }

        const remainingMs = Math.max(0, deadlineAtMs - nowMs);
        if (remainingMs === 0) {
          finish(buildOutcome(current, false, current.status));
          return;
        }

        scheduleTimer();
      } catch (err) {
        fail(err);
      }
    })();

    return waitPromise;
  }

  private async invalidateMatching(
    predicate: (rec: StoredApprovalRecord) => boolean,
    nextStatus: "invalidated" | "expired",
    reason: string,
    nowMs: number = this.now(),
  ): Promise<number> {
    const result = await this.invalidateMatchingDetailed(
      predicate,
      nextStatus,
      reason,
      nowMs,
    );
    return result.count;
  }

  private async invalidateMatchingDetailed(
    predicate: (rec: StoredApprovalRecord) => boolean,
    nextStatus: "invalidated" | "expired",
    reason: string,
    nowMs: number = this.now(),
    checkUnpersistedId?: ApprovalId,
  ): Promise<{ readonly count: number; readonly flushedCheckedId: boolean }> {
    await this.ensureInit();
    return this.withTx(async () => {
      const hadUnpersisted =
        checkUnpersistedId !== undefined &&
        (this.unpersistedInvalidationIds.has(checkUnpersistedId) ||
          this.unpersistedExpiryIds.has(checkUnpersistedId));
      const changed: StoredApprovalRecord[] = [];
      const next = this.cloneGrantsMap();

      for (const rec of next.values()) {
        if (!isActiveStatus(rec.status)) continue;
        if (!predicate(rec)) continue;
        rec.status = nextStatus;
        rec.summary.status = nextStatus;
        rec.updatedAtMs = nowMs;
        rec.statusReason = reason;
        changed.push(rec);
      }

      if (changed.length === 0) {
        if (
          nextStatus === "invalidated" &&
          (this.unpersistedInvalidationIds.size > 0 ||
            (checkUnpersistedId !== undefined &&
              this.unpersistedExpiryIds.has(checkUnpersistedId)))
        ) {
          this.trimTerminalGrants(next, nowMs);
          await this.persistSnapshot(next);
          this.grants.clear();
          for (const [id, rec] of next.entries()) {
            this.grants.set(id, rec);
          }
          this.unpersistedInvalidationIds.clear();
          this.unpersistedExpiryIds.clear();
          return { count: 0, flushedCheckedId: hadUnpersisted };
        }
        return { count: 0, flushedCheckedId: false };
      }

      this.trimTerminalGrants(next, nowMs);
      try {
        await this.persistSnapshot(next);
      } catch (err) {
        if (nextStatus === "invalidated") {
          for (const rec of changed) {
            this.unpersistedInvalidationIds.add(rec.approvalId);
          }
          this.grants.clear();
          for (const [id, rec] of next.entries()) {
            this.grants.set(id, rec);
          }
          for (const rec of changed) {
            this.notifyObservers(rec);
          }
          void this.rescheduleAlarm().catch(() => undefined);
          console.warn(
            "[agy-approval] failed to persist grant invalidation; committing invalidated in memory",
          );
        }
        throw err;
      }

      this.grants.clear();
      for (const [id, rec] of next.entries()) {
        this.grants.set(id, rec);
      }
      this.unpersistedInvalidationIds.clear();
      this.unpersistedExpiryIds.clear();
      for (const rec of changed) {
        this.notifyObservers(rec);
      }
      await this.rescheduleAlarm();
      return { count: changed.length, flushedCheckedId: hadUnpersisted };
    });
  }

  public invalidateForTab(
    tabId: number,
    minAuthorityRevision?: number,
    reason = "tab_invalidated",
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) =>
        rec.binding.tabId === tabId &&
        !(reason === "top_frame_navigation" && rec.exemptFromTopFrameNavigation === true) &&
        (minAuthorityRevision === undefined ||
          rec.binding.authorityRevision < minAuthorityRevision),
      "invalidated",
      reason,
    );
  }

  public invalidateForTopFrameNavigation(
    tabId: number,
    reason = "top_frame_navigation",
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) =>
        rec.binding.tabId === tabId &&
        rec.exemptFromTopFrameNavigation !== true,
      "invalidated",
      reason,
    );
  }

  public invalidateForDetach(tabId: number, reason = "debugger_detached"): Promise<number> {
    return this.invalidateForTab(tabId, undefined, reason);
  }

  public invalidateForTabClose(tabId: number, reason = "tab_closed"): Promise<number> {
    return this.invalidateForTab(tabId, undefined, reason);
  }

  public invalidateForLease(
    tabId: number,
    leaseGeneration: LeaseGeneration,
    reason = "lease_changed",
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) => rec.binding.tabId === tabId && rec.binding.leaseGeneration === leaseGeneration,
      "invalidated",
      reason,
    );
  }

  public invalidateForPolicyRev(
    policyRev: number,
    reason = "policy_rev_changed",
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) => rec.binding.policyRev < policyRev,
      "invalidated",
      reason,
    );
  }

  public async invalidateGrant(
    approvalId: ApprovalId,
    reason = "grant_invalidated",
  ): Promise<boolean> {
    const result = await this.invalidateMatchingDetailed(
      (rec) => rec.approvalId === approvalId,
      "invalidated",
      reason,
      this.now(),
      approvalId,
    );
    return result.count > 0 || result.flushedCheckedId;
  }

  public invalidateOrphanedCommandGrants(
    commandName: CommandName,
    validApprovalIds: ReadonlySet<ApprovalId>,
    reason = "orphaned_grant",
    candidateIds?: ReadonlySet<ApprovalId>,
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) =>
        rec.status === "pending" &&
        rec.binding.commandName === commandName &&
        (candidateIds === undefined || candidateIds.has(rec.approvalId)) &&
        !validApprovalIds.has(rec.approvalId),
      "invalidated",
      reason,
    );
  }

  public invalidateSupersededByAuthorityEpoch(
    minAuthorityEpoch: number,
    reason = "superseded_authority_epoch",
  ): Promise<number> {
    return this.invalidateMatching(
      (rec) =>
        (rec.status === "pending" || rec.status === "approved") &&
        rec.createdAuthorityEpoch !== undefined &&
        rec.createdAuthorityEpoch < minAuthorityEpoch,
      "invalidated",
      reason,
    );
  }

  public invalidateAll(reason = "global_invalidated"): Promise<number> {
    return this.invalidateMatching(() => true, "invalidated", reason);
  }

  public pruneExpired(nowMs: number = this.now()): Promise<number> {
    return this.invalidateMatching(
      (rec) => rec.expiresAtMs <= nowMs,
      "expired",
      "expired",
      nowMs,
    );
  }

  public async scheduleExpiryAlarmRetry(): Promise<void> {
    console.warn(
      "[agy-approval] failed to initialize approval store on expiry alarm; scheduling retry",
    );
    if (!this.alarmsApi) return;
    try {
      await this.alarmsApi.create(APPROVAL_EXPIRY_ALARM_NAME, {
        when: this.now() + 5_000,
      });
    } catch {
      // Best-effort retry alarm scheduling.
    }
  }

  public async onExpiryAlarm(): Promise<void> {
    try {
      await this.ensureInit();
    } catch {
      await this.scheduleExpiryAlarmRetry();
      return;
    }
    await this.withTx(async () => {
      try {
        const nowMs = this.now();
        const expired: StoredApprovalRecord[] = [];
        const next = this.cloneGrantsMap();
        for (const rec of next.values()) {
          if (!isActiveStatus(rec.status)) continue;
          if (rec.expiresAtMs > nowMs) continue;
          rec.status = "expired";
          rec.summary.status = "expired";
          rec.updatedAtMs = nowMs;
          rec.statusReason = "expired";
          expired.push(rec);
        }
        if (expired.length === 0) return;

        this.trimTerminalGrants(next, nowMs);
        let persisted = false;
        try {
          await this.persistSnapshot(next);
          persisted = true;
        } catch {
          for (const rec of expired) {
            this.unpersistedExpiryIds.add(rec.approvalId);
          }
          console.warn(
            "[agy-approval] failed to persist alarm expiry; committing expired in memory",
          );
        }

        this.grants.clear();
        for (const [id, rec] of next.entries()) {
          this.grants.set(id, rec);
        }
        if (persisted) {
          this.unpersistedInvalidationIds.clear();
          this.unpersistedExpiryIds.clear();
        }
        for (const rec of expired) {
          this.notifyObservers(rec);
        }
      } finally {
        await this.rescheduleAlarm().catch(() => undefined);
      }
    });
  }
}

export function createApprovalStore(options: ApprovalStoreOptions = {}): ApprovalStore {
  return new ApprovalStore(options);
}
