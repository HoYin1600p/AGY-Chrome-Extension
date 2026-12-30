import type {
  AttachmentGeneration,
  ConnectionId,
  DocumentGeneration,
  ErrorCode,
  LeaseGeneration,
  Outcome,
  ProtocolError,
  ResumeCredentialClaim,
  ResumedSessionInfo,
  SessionHandle,
} from "../shared/generated/protocol.js";

export const LEASE_STORAGE_KEY = "agy_m1_leases_v1";
export const PAUSE_STORAGE_KEY = "agy_m1_paused_v1";
export const DEFAULT_LEASE_GRACE_MS = 60_000;
const MAX_RETIRED_CONNECTIONS = 256;

const RESUME_CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;
const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;

const BLOCKED_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "javascript:",
  "data:",
  "blob:",
  "file:",
]);

const PROTECTED_ORIGIN_SCHEMES = new Set<string>([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "chrome-search:",
  "edge:",
  "brave:",
  "devtools:",
  "view-source:",
  "file:",
]);

export interface SessionStorageLike {
  get(keys?: string | string[] | Record<string, unknown> | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export interface LeaseRecord {
  session: SessionHandle;
  ownerConnectionId: ConnectionId;
  clientSessionId: string;
  tabId: number;
  leaseGeneration: LeaseGeneration;
  attachmentGeneration?: AttachmentGeneration;
  documentGeneration: DocumentGeneration;
  resumeCredential: string;
  frozenAtMs?: number;
  graceExpiresAtMs?: number;
}

export interface OwnershipToken {
  tabId: number;
  session: SessionHandle;
  connectionId: ConnectionId;
  leaseGeneration: LeaseGeneration;
}

export interface SwapLeaseForTakeoverInput extends CreateLeaseInput {
  expectedLeaseGeneration?: LeaseGeneration;
}

export interface SwapLeaseForTakeoverResult {
  lease: LeaseRecord;
  displaced?: LeaseRecord;
  displacedExpired: boolean;
}

export interface CreateLeaseInput {
  session: SessionHandle;
  ownerConnectionId: ConnectionId;
  clientSessionId: string;
  tabId: number;
  attachmentGeneration?: AttachmentGeneration;
  documentGeneration?: DocumentGeneration;
}

export type UrlPolicyResult =
  | { ok: true; url: URL }
  | { ok: false; error: ProtocolError };

export type LeaseVerifyResult =
  | { ok: true; lease: LeaseRecord }
  | { ok: false; error: ProtocolError };

export type DomainRuleChecker = (parsedUrl: URL) => ProtocolError | null;
export type ExplicitBlockChecker = (parsedUrl: URL) => ProtocolError | null;

export interface MinPolicyOptions {
  storage?: SessionStorageLike;
  storageKey?: string;
  ownExtensionId?: string | (() => string);
  now?: () => number;
  graceMs?: number;
  randomHex?: (byteLength?: number) => string;
  domainRuleChecker?: DomainRuleChecker;
  explicitBlockChecker?: ExplicitBlockChecker;
}

interface PersistedLeaseState {
  nextLeaseGeneration: string;
  leases: LeaseRecord[];
}

export class PolicyError extends Error {
  public readonly protocolError: ProtocolError;

  constructor(protocolError: ProtocolError) {
    super(protocolError.message);
    this.name = "PolicyError";
    this.protocolError = protocolError;
  }
}

export function makeProtocolError(
  code: ErrorCode,
  message: string,
  outcome: Outcome,
  retryable: boolean,
  details?: unknown,
): ProtocolError {
  const err: ProtocolError = {
    code,
    message,
    outcome,
    retryable,
  };
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function defaultRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function cloneLease(record: LeaseRecord): LeaseRecord {
  const copy: LeaseRecord = {
    session: record.session,
    ownerConnectionId: record.ownerConnectionId,
    clientSessionId: record.clientSessionId,
    tabId: record.tabId,
    leaseGeneration: record.leaseGeneration,
    documentGeneration: record.documentGeneration,
    resumeCredential: record.resumeCredential,
  };
  if (record.attachmentGeneration !== undefined) {
    copy.attachmentGeneration = record.attachmentGeneration;
  }
  if (record.frozenAtMs !== undefined) {
    copy.frozenAtMs = record.frozenAtMs;
  }
  if (record.graceExpiresAtMs !== undefined) {
    copy.graceExpiresAtMs = record.graceExpiresAtMs;
  }
  return copy;
}

function normalizeUrlPathname(rawPathname: string): string | null {
  let decoded = rawPathname;
  for (let i = 0; i < 3; i++) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return null;
    }
    if (next === decoded) break;
    decoded = next;
  }
  return decoded.replace(/\/{2,}/g, "/").toLowerCase();
}

function isWebStoreUrl(parsed: URL): boolean {
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "chromewebstore.google.com" || host.endsWith(".chromewebstore.google.com")) {
    return true;
  }
  if (host === "chrome.google.com") {
    const path = normalizeUrlPathname(parsed.pathname);
    if (path === null) {
      // Fail closed on malformed percent-encoding on a Web Store host.
      return true;
    }
    return path === "/webstore" || path.startsWith("/webstore/");
  }
  if (host === "microsoftedge.microsoft.com" || host.endsWith(".microsoftedge.microsoft.com")) {
    const path = normalizeUrlPathname(parsed.pathname);
    if (path === null) {
      return true;
    }
    return path === "/addons" || path.startsWith("/addons/");
  }
  return false;
}

function isValidStoredLease(value: unknown): value is LeaseRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const r = value as Record<string, unknown>;
  if (
    typeof r.session !== "string" ||
    typeof r.ownerConnectionId !== "string" ||
    typeof r.clientSessionId !== "string" ||
    typeof r.tabId !== "number" ||
    !Number.isInteger(r.tabId) ||
    r.tabId < 0 ||
    typeof r.leaseGeneration !== "string" ||
    !U64_DECIMAL_PATTERN.test(r.leaseGeneration) ||
    typeof r.documentGeneration !== "string" ||
    !U64_DECIMAL_PATTERN.test(r.documentGeneration) ||
    typeof r.resumeCredential !== "string" ||
    !RESUME_CREDENTIAL_PATTERN.test(r.resumeCredential)
  ) {
    return false;
  }
  if (
    r.attachmentGeneration !== undefined &&
    (typeof r.attachmentGeneration !== "string" || !U64_DECIMAL_PATTERN.test(r.attachmentGeneration))
  ) {
    return false;
  }
  if (r.frozenAtMs !== undefined && (typeof r.frozenAtMs !== "number" || !Number.isFinite(r.frozenAtMs))) {
    return false;
  }
  if (
    r.graceExpiresAtMs !== undefined &&
    (typeof r.graceExpiresAtMs !== "number" || !Number.isFinite(r.graceExpiresAtMs))
  ) {
    return false;
  }
  return true;
}

/**
 * Checks whether a URL is allowed under the non-configurable M1 security boundary.
 *
 * Blocks:
 * - Own extension origin (`OWN_ORIGIN_BLOCKED`)
 * - Restricted/internal schemes and Chrome Web Store (`PROTECTED_ORIGIN`)
 * - All `about:` URLs except `about:blank` (`PROTECTED_ORIGIN`)
 * - Malformed URLs (`INVALID_PARAMS`)
 */
export function checkUrlAllowed(rawUrl: string, ownExtensionId: string): UrlPolicyResult {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    return {
      ok: false,
      error: makeProtocolError("INVALID_PARAMS", "URL must be a non-empty string.", "not_started", false),
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {
      ok: false,
      error: makeProtocolError("INVALID_PARAMS", "Malformed URL.", "not_started", false),
    };
  }

  const protocol = parsed.protocol.toLowerCase();
  const normalizedOwnId = ownExtensionId.trim().toLowerCase();

  // Check own extension origin before the generic chrome-extension: rule.
  if (
    protocol === "chrome-extension:" &&
    normalizedOwnId !== "" &&
    parsed.hostname.toLowerCase() === normalizedOwnId
  ) {
    return {
      ok: false,
      error: makeProtocolError(
        "OWN_ORIGIN_BLOCKED",
        "Navigation and control of the extension's own origin is forbidden.",
        "not_started",
        false,
      ),
    };
  }

  if (BLOCKED_SCHEMES.has(protocol)) {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        `Origin scheme "${protocol}" is protected and cannot be controlled.`,
        "not_started",
        false,
      ),
    };
  }

  if (protocol === "about:") {
    if (rawUrl.trim().toLowerCase() !== "about:blank") {
      return {
        ok: false,
        error: makeProtocolError(
          "PROTECTED_ORIGIN",
          "Internal about: URLs (except about:blank) are protected and cannot be controlled.",
          "not_started",
          false,
        ),
      };
    }
    return { ok: true, url: parsed };
  }

  if ((protocol === "http:" || protocol === "https:") && isWebStoreUrl(parsed)) {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        "Chrome Web Store pages are protected and cannot be controlled.",
        "not_started",
        false,
      ),
    };
  }

  if (protocol !== "http:" && protocol !== "https:") {
    return {
      ok: false,
      error: makeProtocolError(
        "PROTECTED_ORIGIN",
        `Unsupported or protected origin scheme "${protocol}".`,
        "not_started",
        false,
      ),
    };
  }

  return { ok: true, url: parsed };
}

/**
 * Returns true ONLY for protected origins (own extension, other
 * `chrome-extension:`, `chrome:`, `chrome-untrusted:`, `devtools:`, `edge:`,
 * `brave:`, `view-source:`, `chrome-search:`, `file:`, and Web Store / Edge
 * Add-ons). Returns false for `http:`, non-store `https:`, `about:srcdoc`,
 * `about:blank`, `data:`, `blob:`, `javascript:`, and `""`.
 */
export function isProtectedOriginUrl(rawUrl: string, ownExtensionId: string): boolean {
  if (typeof rawUrl !== "string") return false;
  const trimmed = rawUrl.trim();
  if (trimmed === "") return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  const protocol = parsed.protocol.toLowerCase();
  const normalizedOwnId = ownExtensionId.trim().toLowerCase();
  if (
    protocol === "chrome-extension:" &&
    normalizedOwnId !== "" &&
    parsed.hostname.toLowerCase() === normalizedOwnId
  ) {
    return true;
  }
  if (PROTECTED_ORIGIN_SCHEMES.has(protocol)) {
    return true;
  }
  if ((protocol === "http:" || protocol === "https:") && isWebStoreUrl(parsed)) {
    return true;
  }
  return false;
}

/**
 * M1 Minimum Security Boundary + `chrome.storage.session`-backed Session Lease Store.
 *
 * Intentionally has zero dependencies on CDP, handlers, or native-bridge modules.
 */
export class MinPolicy {
  private readonly storage: SessionStorageLike | undefined;
  private readonly storageKey: string;
  private readonly ownExtensionIdGetter: () => string;
  private readonly now: () => number;
  private readonly graceMs: number;
  private readonly randomHex: (byteLength?: number) => string;
  private domainRuleChecker?: DomainRuleChecker;
  private explicitBlockChecker?: ExplicitBlockChecker;

  private readonly leasesByTab = new Map<number, LeaseRecord>();
  private readonly minDocGenByTab = new Map<number, bigint>();
  private readonly retiredConnectionOrder: string[] = [];
  private readonly retiredConnectionSet = new Set<string>();
  private nextLeaseGeneration = 1n;
  private persistChain: Promise<void> = Promise.resolve();
  private leaseTxChain: Promise<void> = Promise.resolve();
  private leasesDirty = false;
  private paused = false;
  private pauseReason: string | null = null;
  private persistedAuthorityEpoch = 0;
  private pauseOpSeq = 0;

  constructor(options: MinPolicyOptions = {}) {
    this.storage = options.storage ?? globalThis.chrome?.storage?.session;
    this.storageKey = options.storageKey ?? LEASE_STORAGE_KEY;
    const extId = options.ownExtensionId;
    if (typeof extId === "function") {
      this.ownExtensionIdGetter = extId;
    } else if (typeof extId === "string") {
      this.ownExtensionIdGetter = () => extId;
    } else {
      this.ownExtensionIdGetter = () => globalThis.chrome?.runtime?.id ?? "";
    }
    this.now = options.now ?? (() => Date.now());
    this.graceMs = options.graceMs ?? DEFAULT_LEASE_GRACE_MS;
    this.randomHex = options.randomHex ?? defaultRandomHex;
    this.domainRuleChecker = options.domainRuleChecker;
    this.explicitBlockChecker = options.explicitBlockChecker;
  }

  public setDomainRuleChecker(checker?: DomainRuleChecker): void {
    this.domainRuleChecker = checker;
  }

  public setExplicitBlockChecker(checker?: ExplicitBlockChecker): void {
    this.explicitBlockChecker = checker;
  }

  public checkUrlAllowed(rawUrl: string): UrlPolicyResult {
    const layer1 = checkUrlAllowed(rawUrl, this.ownExtensionIdGetter());
    if (!layer1.ok) {
      return layer1;
    }
    // Exempt about:blank from Layer 2 domain rules.
    if (
      layer1.url.protocol.toLowerCase() === "about:" &&
      layer1.url.pathname.toLowerCase() === "blank"
    ) {
      return layer1;
    }
    const domainError = this.domainRuleChecker?.(layer1.url);
    if (domainError) {
      return { ok: false, error: domainError };
    }
    return layer1;
  }

  public isExplicitlyBlockedUrl(rawUrl: string): boolean {
    if (!this.explicitBlockChecker || typeof rawUrl !== "string") {
      return false;
    }
    const trimmed = rawUrl.trim();
    if (trimmed === "") {
      return false;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return false;
    }
    if (parsed.protocol.toLowerCase() === "about:" && parsed.pathname.toLowerCase() === "blank") {
      return false;
    }
    return this.explicitBlockChecker(parsed) !== null;
  }

  public isProtectedOriginUrl(rawUrl: string): boolean {
    return isProtectedOriginUrl(rawUrl, this.ownExtensionIdGetter());
  }

  private effectiveDocGen(tabId: number, raw?: DocumentGeneration): DocumentGeneration {
    const rawBig = raw !== undefined && U64_DECIMAL_PATTERN.test(raw) ? BigInt(raw) : 1n;
    const minBig = this.minDocGenByTab.get(tabId) ?? 1n;
    return (rawBig >= minBig ? rawBig : minBig).toString(10);
  }

  public seedMinDocGen(tabId: number, docGen: DocumentGeneration): void {
    if (!U64_DECIMAL_PATTERN.test(docGen)) return;
    const candidate = BigInt(docGen);
    const current = this.minDocGenByTab.get(tabId) ?? 1n;
    if (candidate > current) {
      this.minDocGenByTab.set(tabId, candidate);
    }
  }

  public clearTabNavFloor(tabId: number): void {
    this.minDocGenByTab.delete(tabId);
  }

  private clampRecordDocGen(record: LeaseRecord): boolean {
    const clamped = this.effectiveDocGen(record.tabId, record.documentGeneration);
    if (record.documentGeneration !== clamped) {
      record.documentGeneration = clamped;
      this.leasesDirty = true;
      return true;
    }
    return false;
  }

  private async flushClampedRollback(): Promise<void> {
    try {
      await this.persist();
      this.leasesDirty = false;
    } catch {
      this.leasesDirty = true;
    }
  }

  private cloneClampedLease(record: LeaseRecord): LeaseRecord {
    const copy = cloneLease(record);
    copy.documentGeneration = this.effectiveDocGen(record.tabId, copy.documentGeneration);
    return copy;
  }

  private async withLeaseTx<T>(fn: () => Promise<T>, skipDirtyFlush = false): Promise<T> {
    const prev = this.leaseTxChain;
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.leaseTxChain = current;
    await prev;
    try {
      if (!skipDirtyFlush && this.leasesDirty && this.storage) {
        try {
          await this.persist();
          this.leasesDirty = false;
        } catch {
          // Remain dirty and allow the incoming transaction to proceed/retry.
        }
      }
      return await fn();
    } finally {
      release();
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public getPauseReason(): string | null {
    return this.pauseReason;
  }

  public getPersistedAuthorityEpoch(): number {
    return this.persistedAuthorityEpoch;
  }

  public async setPaused(
    paused: boolean,
    reason?: string | null,
    authorityEpoch?: number,
  ): Promise<void> {
    const opSeq = ++this.pauseOpSeq;
    const nextEpoch =
      typeof authorityEpoch === "number" &&
      Number.isInteger(authorityEpoch) &&
      authorityEpoch >= 0
        ? Math.max(this.persistedAuthorityEpoch, authorityEpoch)
        : this.persistedAuthorityEpoch;
    if (paused) {
      const nextReason = reason ?? "paused_by_user";
      // Fail-closed: latch pause synchronously BEFORE awaiting storage write.
      this.paused = true;
      this.pauseReason = nextReason;
      this.persistedAuthorityEpoch = nextEpoch;
      if (!this.storage) return;
      const payload = { paused: true, reason: nextReason, authorityEpoch: nextEpoch };
      const write = this.persistChain.then(
        () => this.storage!.set({ [PAUSE_STORAGE_KEY]: payload }),
        () => this.storage!.set({ [PAUSE_STORAGE_KEY]: payload }),
      );
      this.persistChain = write.catch(() => undefined);
      await write;
      return;
    }

    // Lowering restriction: persist first and only clear memory if no newer op superseded us.
    if (!this.storage) {
      if (this.pauseOpSeq === opSeq) {
        this.paused = false;
        this.pauseReason = null;
      }
      this.persistedAuthorityEpoch = Math.max(this.persistedAuthorityEpoch, nextEpoch);
      return;
    }
    const payload = { paused: false, reason: null, authorityEpoch: nextEpoch };
    const write = this.persistChain.then(
      () => this.storage!.set({ [PAUSE_STORAGE_KEY]: payload }),
      () => this.storage!.set({ [PAUSE_STORAGE_KEY]: payload }),
    );
    this.persistChain = write.catch(() => undefined);
    await write;
    this.persistedAuthorityEpoch = Math.max(this.persistedAuthorityEpoch, nextEpoch);
    if (this.pauseOpSeq === opSeq) {
      this.paused = false;
      this.pauseReason = null;
    }
  }

  public async load(): Promise<void> {
    if (!this.storage) return;
    const raw = await this.storage.get([this.storageKey, PAUSE_STORAGE_KEY]);

    const pauseData = raw[PAUSE_STORAGE_KEY];
    if (typeof pauseData === "object" && pauseData !== null && !Array.isArray(pauseData)) {
      const p = pauseData as Record<string, unknown>;
      if (typeof p.paused === "boolean") {
        this.paused = p.paused;
      }
      if (typeof p.reason === "string" || p.reason === null) {
        this.pauseReason = p.reason;
      }
      if (
        typeof p.authorityEpoch === "number" &&
        Number.isInteger(p.authorityEpoch) &&
        p.authorityEpoch >= 0
      ) {
        this.persistedAuthorityEpoch = Math.max(
          this.persistedAuthorityEpoch,
          p.authorityEpoch,
        );
      }
    }

    const data = raw[this.storageKey];
    if (typeof data !== "object" || data === null || Array.isArray(data)) {
      return;
    }
    const persisted = data as Partial<PersistedLeaseState>;
    this.leasesByTab.clear();

    let maxSeen = 0n;
    if (typeof persisted.nextLeaseGeneration === "string" && U64_DECIMAL_PATTERN.test(persisted.nextLeaseGeneration)) {
      const parsedNext = BigInt(persisted.nextLeaseGeneration);
      if (parsedNext > maxSeen) {
        maxSeen = parsedNext;
      }
    }

    if (Array.isArray(persisted.leases)) {
      for (const entry of persisted.leases) {
        if (!isValidStoredLease(entry)) continue;
        const copy = cloneLease(entry);
        this.seedMinDocGen(copy.tabId, copy.documentGeneration);
        this.leasesByTab.set(copy.tabId, copy);
        const gen = BigInt(copy.leaseGeneration);
        if (gen + 1n > maxSeen) {
          maxSeen = gen + 1n;
        }
      }
    }

    this.nextLeaseGeneration = maxSeen > 0n ? maxSeen : 1n;
  }

  public async persist(): Promise<void> {
    if (!this.storage) return;
    const payload: PersistedLeaseState = {
      nextLeaseGeneration: this.nextLeaseGeneration.toString(10),
      leases: Array.from(this.leasesByTab.values(), cloneLease),
    };
    this.persistChain = this.persistChain.then(
      () => this.storage!.set({ [this.storageKey]: payload }),
      () => this.storage!.set({ [this.storageKey]: payload }),
    );
    await this.persistChain;
  }

  private connectionKey(clientSessionId: string, connectionId: ConnectionId): string {
    return `${clientSessionId}\0${connectionId}`;
  }

  public retireConnection(clientSessionId: string, connectionId: ConnectionId): void {
    const key = this.connectionKey(clientSessionId, connectionId);
    if (this.retiredConnectionSet.has(key)) return;
    this.retiredConnectionSet.add(key);
    this.retiredConnectionOrder.push(key);
    while (this.retiredConnectionOrder.length > MAX_RETIRED_CONNECTIONS) {
      const oldest = this.retiredConnectionOrder.shift();
      if (oldest !== undefined) {
        this.retiredConnectionSet.delete(oldest);
      }
    }
  }

  public isConnectionRetired(clientSessionId: string, connectionId: ConnectionId): boolean {
    return this.retiredConnectionSet.has(this.connectionKey(clientSessionId, connectionId));
  }

  public async createLease(input: CreateLeaseInput): Promise<LeaseRecord> {
    return this.withLeaseTx(async () => {
      if (this.isConnectionRetired(input.clientSessionId, input.ownerConnectionId)) {
        throw new PolicyError(
          makeProtocolError(
            "IPC_DISCONNECTED",
            `Cannot create lease for retired connection "${input.ownerConnectionId}".`,
            "not_started",
            false,
          ),
        );
      }

      const nowMs = this.now();
      const existing = this.leasesByTab.get(input.tabId);
      if (existing) {
        const expired = existing.graceExpiresAtMs !== undefined && nowMs > existing.graceExpiresAtMs;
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

      const prevRecord = existing ? cloneLease(existing) : undefined;
      if (prevRecord) {
        this.seedMinDocGen(input.tabId, prevRecord.documentGeneration);
      }
      const prevNextGen = this.nextLeaseGeneration;
      const leaseGeneration = this.nextLeaseGeneration.toString(10);
      this.nextLeaseGeneration += 1n;

      const record: LeaseRecord = {
        session: input.session,
        ownerConnectionId: input.ownerConnectionId,
        clientSessionId: input.clientSessionId,
        tabId: input.tabId,
        leaseGeneration,
        documentGeneration: this.effectiveDocGen(input.tabId, input.documentGeneration),
        resumeCredential: this.randomHex(32),
      };
      this.seedMinDocGen(input.tabId, record.documentGeneration);
      if (input.attachmentGeneration !== undefined) {
        record.attachmentGeneration = input.attachmentGeneration;
      }

      this.leasesByTab.set(input.tabId, record);
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        let clamped = false;
        if (this.leasesByTab.get(input.tabId) === record) {
          if (prevRecord) {
            clamped = this.clampRecordDocGen(prevRecord);
            this.leasesByTab.set(input.tabId, prevRecord);
          } else {
            this.leasesByTab.delete(input.tabId);
          }
        }
        if (this.nextLeaseGeneration === prevNextGen + 1n) {
          this.nextLeaseGeneration = prevNextGen;
        }
        if (clamped) {
          await this.flushClampedRollback();
        }
        throw err;
      }
      return this.cloneClampedLease(record);
    });
  }

  /**
   * Atomically replaces the lease on `input.tabId` in memory before persisting,
   * rolling back in-memory state if `persist()` rejects.
   */
  public async swapLeaseForTakeover(
    input: SwapLeaseForTakeoverInput,
  ): Promise<SwapLeaseForTakeoverResult> {
    return this.withLeaseTx(async () => {
      if (this.isConnectionRetired(input.clientSessionId, input.ownerConnectionId)) {
        throw new PolicyError(
          makeProtocolError(
            "IPC_DISCONNECTED",
            `Cannot create lease for retired connection "${input.ownerConnectionId}".`,
            "not_started",
            false,
          ),
        );
      }

      const nowMs = this.now();
      const existing = this.leasesByTab.get(input.tabId);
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

      const prevRecord = existing ? cloneLease(existing) : undefined;
      if (prevRecord) {
        this.seedMinDocGen(input.tabId, prevRecord.documentGeneration);
      }
      const displacedExpired =
        existing !== undefined &&
        existing.graceExpiresAtMs !== undefined &&
        nowMs > existing.graceExpiresAtMs;
      const prevNextGen = this.nextLeaseGeneration;
      const leaseGeneration = this.nextLeaseGeneration.toString(10);
      this.nextLeaseGeneration += 1n;

      const record: LeaseRecord = {
        session: input.session,
        ownerConnectionId: input.ownerConnectionId,
        clientSessionId: input.clientSessionId,
        tabId: input.tabId,
        leaseGeneration,
        documentGeneration: this.effectiveDocGen(input.tabId, input.documentGeneration),
        resumeCredential: this.randomHex(32),
      };
      this.seedMinDocGen(input.tabId, record.documentGeneration);
      if (input.attachmentGeneration !== undefined) {
        record.attachmentGeneration = input.attachmentGeneration;
      }

      this.leasesByTab.set(input.tabId, record);
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        let clamped = false;
        if (this.leasesByTab.get(input.tabId) === record) {
          if (prevRecord) {
            clamped = this.clampRecordDocGen(prevRecord);
            this.leasesByTab.set(input.tabId, prevRecord);
          } else {
            this.leasesByTab.delete(input.tabId);
          }
        }
        if (this.nextLeaseGeneration === prevNextGen + 1n) {
          this.nextLeaseGeneration = prevNextGen;
        }
        if (clamped) {
          await this.flushClampedRollback();
        }
        throw err;
      }

      return {
        lease: this.cloneClampedLease(record),
        displaced: prevRecord ? this.cloneClampedLease(prevRecord) : undefined,
        displacedExpired,
      };
    });
  }

  public makeOwnershipToken(lease: LeaseRecord): OwnershipToken {
    return {
      tabId: lease.tabId,
      session: lease.session,
      connectionId: lease.ownerConnectionId,
      leaseGeneration: lease.leaseGeneration,
    };
  }

  public isLeaseCurrent(token: OwnershipToken): boolean {
    const record = this.leasesByTab.get(token.tabId);
    if (!record) return false;
    if (record.graceExpiresAtMs !== undefined && this.now() > record.graceExpiresAtMs) {
      return false;
    }
    if (record.frozenAtMs !== undefined) return false;
    return (
      record.session === token.session &&
      record.ownerConnectionId === token.connectionId &&
      record.leaseGeneration === token.leaseGeneration
    );
  }

  public getDocumentGeneration(tabId: number): DocumentGeneration {
    return this.effectiveDocGen(tabId, this.leasesByTab.get(tabId)?.documentGeneration);
  }

  public getLeaseForTab(tabId: number): LeaseRecord | undefined {
    const record = this.leasesByTab.get(tabId);
    return record ? this.cloneClampedLease(record) : undefined;
  }

  public getLeaseBySession(session: SessionHandle): LeaseRecord | undefined {
    for (const record of this.leasesByTab.values()) {
      if (record.session === session) {
        return this.cloneClampedLease(record);
      }
    }
    return undefined;
  }

  public listLeases(): LeaseRecord[] {
    const nowMs = this.now();
    const out: LeaseRecord[] = [];
    for (const record of this.leasesByTab.values()) {
      if (record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs) {
        continue;
      }
      out.push(this.cloneClampedLease(record));
    }
    return out;
  }

  public listLeasesIncludingExpired(): LeaseRecord[] {
    return Array.from(this.leasesByTab.values(), (record) => this.cloneClampedLease(record));
  }

  public verifyLeaseOwner(
    tabId: number,
    session: SessionHandle,
    connectionId: ConnectionId,
  ): LeaseVerifyResult {
    const record = this.leasesByTab.get(tabId);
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

    if (record.graceExpiresAtMs !== undefined && this.now() > record.graceExpiresAtMs) {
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

  /**
   * Freezes all currently unfrozen leases on native-host restart so prior-host
   * leases enter the reconnect grace window instead of stranding or accepting
   * commands from an unresumed connection.
   */
  public async freezeAllForHostRestart(): Promise<number> {
    return this.withLeaseTx(async () => {
      const nowMs = this.now();
      let frozenCount = 0;

      for (const record of this.leasesByTab.values()) {
        if (record.frozenAtMs === undefined) {
          record.frozenAtMs = nowMs;
          record.graceExpiresAtMs = nowMs + this.graceMs;
          frozenCount += 1;
        }
      }

      if (frozenCount > 0) {
        try {
          await this.persist();
          this.leasesDirty = false;
        } catch (err) {
          this.leasesDirty = true;
          throw err;
        }
      }
      return frozenCount;
    });
  }

  /**
   * Freezes leases owned by `(clientSessionId, connectionId)` for reconnect grace.
   * Strictly ignores stale `connectionId` values so a delayed disconnect never
   * freezes a lease that has already been resumed on a newer connection.
   */
  public async freezeForDisconnect(
    clientSessionId: string,
    connectionId: ConnectionId,
    _reason: string,
  ): Promise<number> {
    return this.withLeaseTx(async () => {
      // Retire this (clientSessionId, connectionId) even if no lease exists yet so
      // an in-flight browser_tab_open cannot later create a lease for a dead client.
      this.retireConnection(clientSessionId, connectionId);

      const nowMs = this.now();
      let frozenCount = 0;

      for (const record of this.leasesByTab.values()) {
        if (record.clientSessionId !== clientSessionId) continue;
        if (record.ownerConnectionId !== connectionId) continue;

        if (record.frozenAtMs === undefined) {
          record.frozenAtMs = nowMs;
          record.graceExpiresAtMs = nowMs + this.graceMs;
          frozenCount += 1;
        }
      }

      if (frozenCount > 0) {
        try {
          await this.persist();
          this.leasesDirty = false;
        } catch (err) {
          this.leasesDirty = true;
          throw err;
        }
      }
      return frozenCount;
    });
  }

  /**
   * Resumes eligible leases matching `(clientSessionId, claim.session, claim.resumeCredential)`
   * within their reconnect grace window, rotating `resumeCredential` on every match.
   * Refuses expired, mismatched, and duplicate claims.
   * Restores previous frozen lease records if `persist()` rejects.
   */
  public async resumeClaims(
    clientSessionId: string,
    newConnectionId: ConnectionId,
    claims: ReadonlyArray<ResumeCredentialClaim>,
  ): Promise<ResumedSessionInfo[]> {
    return this.withLeaseTx(async () => {
      // Refuse resuming onto a connection that has already been retired/disconnected.
      if (this.isConnectionRetired(clientSessionId, newConnectionId)) {
        return [];
      }

      const nowMs = this.now();
      const seenSessions = new Set<string>();
      const resumed: ResumedSessionInfo[] = [];
      const backups = new Map<number, LeaseRecord>();
      let mutated = false;

      for (const claim of claims) {
        if (seenSessions.has(claim.session)) {
          // Refuse duplicate session claims within the same request.
          continue;
        }
        seenSessions.add(claim.session);

        if (!RESUME_CREDENTIAL_PATTERN.test(claim.resumeCredential)) {
          continue;
        }

        let target: LeaseRecord | undefined;
        for (const record of this.leasesByTab.values()) {
          if (record.session === claim.session) {
            target = record;
            break;
          }
        }
        if (!target) continue;
        if (target.clientSessionId !== clientSessionId) continue;
        if (target.graceExpiresAtMs !== undefined && nowMs > target.graceExpiresAtMs) {
          continue;
        }
        if (!constantTimeHexEqual(target.resumeCredential, claim.resumeCredential)) {
          continue;
        }

        if (!backups.has(target.tabId)) {
          this.seedMinDocGen(target.tabId, target.documentGeneration);
          backups.set(target.tabId, cloneLease(target));
        }

        const rotatedCredential = this.randomHex(32);
        target.ownerConnectionId = newConnectionId;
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
          await this.persist();
          this.leasesDirty = false;
        } catch (err) {
          let clamped = false;
          for (const [tabId, backup] of backups.entries()) {
            if (this.clampRecordDocGen(backup)) {
              clamped = true;
            }
            this.leasesByTab.set(tabId, backup);
          }
          if (clamped) {
            await this.flushClampedRollback();
          }
          throw err;
        }
      }
      return resumed;
    });
  }

  public async releaseTabLease(
    tabId: number,
    session?: SessionHandle,
    _reason?: string,
    expectedLeaseGeneration?: LeaseGeneration,
  ): Promise<LeaseRecord | undefined> {
    return this.withLeaseTx(async () => {
      const record = this.leasesByTab.get(tabId);
      if (!record) return undefined;
      if (session !== undefined && record.session !== session) {
        return undefined;
      }
      if (
        expectedLeaseGeneration !== undefined &&
        record.leaseGeneration !== expectedLeaseGeneration
      ) {
        return undefined;
      }
      // Seed minDocGenByTab BEFORE deleting record so an intervening nav during
      // pending persist() rollback always advances past the prior generation.
      this.seedMinDocGen(tabId, record.documentGeneration);
      this.leasesByTab.delete(tabId);
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        let clamped = false;
        if (!this.leasesByTab.has(tabId)) {
          clamped = this.clampRecordDocGen(record);
          this.leasesByTab.set(tabId, record);
        }
        if (clamped) {
          await this.flushClampedRollback();
        }
        throw err;
      }
      return this.cloneClampedLease(record);
    });
  }

  public async updateAttachmentGeneration(
    tabId: number,
    attachmentGeneration: AttachmentGeneration | undefined,
  ): Promise<void> {
    return this.withLeaseTx(async () => {
      const record = this.leasesByTab.get(tabId);
      if (!record) return;
      if (attachmentGeneration === undefined) {
        delete record.attachmentGeneration;
      } else {
        record.attachmentGeneration = attachmentGeneration;
      }
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        this.leasesDirty = true;
        throw err;
      }
    });
  }

  /**
   * Updates `attachmentGeneration` on `tabId` only if its current stored value
   * strictly matches `expectedGen`. Returns `true` when updated, `false` when
   * the lease is absent or has a different `attachmentGeneration`.
   */
  public async updateAttachmentGenerationIfMatches(
    tabId: number,
    expectedGen: AttachmentGeneration | undefined,
    nextGen: AttachmentGeneration | undefined,
  ): Promise<boolean> {
    return this.withLeaseTx(async () => {
      const record = this.leasesByTab.get(tabId);
      if (!record) return false;
      if (record.attachmentGeneration !== expectedGen) return false;
      const prevValue = record.attachmentGeneration;
      if (nextGen === undefined) {
        delete record.attachmentGeneration;
      } else {
        record.attachmentGeneration = nextGen;
      }
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        // Restore in-memory value so failed persistence never leaves a phantom generation.
        if (prevValue === undefined) {
          delete record.attachmentGeneration;
        } else {
          record.attachmentGeneration = prevValue;
        }
        this.leasesDirty = true;
        throw err;
      }
      return true;
    });
  }

  public async bumpDocumentGeneration(
    tabId: number,
    expectedLeaseGeneration?: LeaseGeneration,
  ): Promise<DocumentGeneration> {
    const record = this.leasesByTab.get(tabId);
    if (
      expectedLeaseGeneration !== undefined &&
      record &&
      record.leaseGeneration !== expectedLeaseGeneration
    ) {
      return this.effectiveDocGen(tabId, record.documentGeneration);
    }
    // Always advance minDocGenByTab synchronously even if the lease record is
    // temporarily absent (e.g. during a pending releaseTabLease rollback) so a
    // failed rollback or new lease can NEVER regress documentGeneration.
    const currentEffective = BigInt(this.effectiveDocGen(tabId, record?.documentGeneration));
    const nextBig = currentEffective + 1n;
    const next = nextBig.toString(10);
    this.minDocGenByTab.set(tabId, nextBig);
    if (!record) {
      return next;
    }
    record.documentGeneration = next;
    this.leasesDirty = true;

    await this.withLeaseTx(async () => {
      const liveRecord = this.leasesByTab.get(tabId);
      if (liveRecord) {
        liveRecord.documentGeneration = this.effectiveDocGen(tabId, liveRecord.documentGeneration);
      }
      try {
        await this.persist();
        this.leasesDirty = false;
      } catch (err) {
        this.leasesDirty = true;
        throw err;
      }
    }, true);
    return next;
  }

  public getEarliestGraceExpiryMs(): number | null {
    let earliest: number | null = null;
    for (const record of this.leasesByTab.values()) {
      if (record.graceExpiresAtMs === undefined) continue;
      if (earliest === null || record.graceExpiresAtMs < earliest) {
        earliest = record.graceExpiresAtMs;
      }
    }
    return earliest;
  }

  public async expireFrozenLeases(): Promise<LeaseRecord[]> {
    return this.withLeaseTx(async () => {
      const nowMs = this.now();
      const expired: LeaseRecord[] = [];

      for (const [tabId, record] of this.leasesByTab.entries()) {
        if (record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs) {
          // Seed minDocGenByTab BEFORE deleting record so an intervening nav during
          // pending persist() rollback always advances past the prior generation.
          this.seedMinDocGen(tabId, record.documentGeneration);
          this.leasesByTab.delete(tabId);
          expired.push(cloneLease(record));
        }
      }

      if (expired.length > 0) {
        try {
          await this.persist();
          this.leasesDirty = false;
        } catch (err) {
          this.leasesDirty = true;
          throw err;
        }
      }
      return expired;
    });
  }

  public async reconcileWithTargets(liveTabIds: ReadonlySet<number>): Promise<LeaseRecord[]> {
    return this.withLeaseTx(async () => {
      const nowMs = this.now();
      const removed: LeaseRecord[] = [];

      for (const [tabId, record] of this.leasesByTab.entries()) {
        const expired = record.graceExpiresAtMs !== undefined && nowMs > record.graceExpiresAtMs;
        if (!liveTabIds.has(tabId) || expired) {
          // Seed minDocGenByTab BEFORE deleting record so an intervening nav during
          // pending persist() rollback always advances past the prior generation.
          this.seedMinDocGen(tabId, record.documentGeneration);
          this.leasesByTab.delete(tabId);
          removed.push(cloneLease(record));
        }
      }

      if (removed.length > 0) {
        try {
          await this.persist();
          this.leasesDirty = false;
        } catch (err) {
          this.leasesDirty = true;
          throw err;
        }
      }
      return removed;
    });
  }
}
