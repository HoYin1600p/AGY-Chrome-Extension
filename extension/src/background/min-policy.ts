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
  createLeaseRecord,
  ensurePreviousCredentialPurgedRecord,
  getLeaseBySessionRecord,
  getLeaseForTabRecord,
  isLeaseCurrentRecord,
  listActiveLeases,
  listAllLeases,
  makeOwnershipTokenFromLease,
  swapLeaseForTakeoverRecord,
  verifyLeaseOwnerRecord,
} from "./min-policy-leases.js";
import {
  bumpDocumentGenerationState,
  expireFrozenLeasesState,
  freezeAllForHostRestartState,
  freezeForDisconnectState,
  getEarliestGraceExpiryMsState,
  reconcileWithTargetsState,
  releaseTabLeaseState,
  resumeClaimsState,
  updateAttachmentGenerationIfMatchesState,
  updateAttachmentGenerationState,
} from "./min-policy-lifecycle.js";
import {
  type LeaseStoreState,
  loadPolicyState,
  persistLeases,
  setPausedState,
  waitForPendingLeaseMutationsState,
} from "./min-policy-storage.js";
import {
  type CreateLeaseInput,
  DEFAULT_LEASE_GRACE_MS,
  type DomainRuleChecker,
  type ExplicitBlockChecker,
  LEASE_STORAGE_KEY,
  type LeaseRecord,
  type LeaseVerifyResult,
  type MinPolicyOptions,
  type OwnershipToken,
  PAUSE_STORAGE_KEY,
  PolicyError,
  type SessionStorageLike,
  type SwapLeaseForTakeoverInput,
  type SwapLeaseForTakeoverResult,
  type UrlPolicyResult,
  makeProtocolError,
} from "./min-policy-types.js";
import { checkUrlAllowed, isAboutBlankUrl, isProtectedOriginUrl } from "./min-policy-url.js";
import {
  defaultRandomHex,
  effectiveDocGen,
  isConnectionRetiredInState,
  retireConnectionInState,
  seedMinDocGen,
} from "./min-policy-validation.js";

export {
  DEFAULT_LEASE_GRACE_MS,
  LEASE_STORAGE_KEY,
  PAUSE_STORAGE_KEY,
  PolicyError,
  checkUrlAllowed,
  isProtectedOriginUrl,
  makeProtocolError,
};
export type {
  CreateLeaseInput,
  DomainRuleChecker,
  ExplicitBlockChecker,
  LeaseRecord,
  LeaseVerifyResult,
  MinPolicyOptions,
  OwnershipToken,
  SessionStorageLike,
  SwapLeaseForTakeoverInput,
  SwapLeaseForTakeoverResult,
  UrlPolicyResult,
};

/**
 * M1 Minimum Security Boundary + `chrome.storage.session`-backed Session Lease Store.
 *
 * Intentionally has zero dependencies on CDP, handlers, or native-bridge modules.
 */
export class MinPolicy {
  private readonly ownExtensionIdGetter: () => string;
  private domainRuleChecker?: DomainRuleChecker;
  private explicitBlockChecker?: ExplicitBlockChecker;
  private readonly state: LeaseStoreState;

  constructor(options: MinPolicyOptions = {}) {
    const getGlobalChrome = (): {
      runtime?: { id?: string };
      storage?: { session?: SessionStorageLike };
    } | undefined =>
      (
        globalThis as {
          chrome?: {
            runtime?: { id?: string };
            storage?: { session?: SessionStorageLike };
          };
        }
      ).chrome;
    const extId = options.ownExtensionId;
    if (typeof extId === "function") {
      this.ownExtensionIdGetter = extId;
    } else if (typeof extId === "string") {
      this.ownExtensionIdGetter = () => extId;
    } else {
      this.ownExtensionIdGetter = () => getGlobalChrome()?.runtime?.id ?? "";
    }
    this.domainRuleChecker = options.domainRuleChecker;
    this.explicitBlockChecker = options.explicitBlockChecker;
    this.state = {
      storage: options.storage ?? getGlobalChrome()?.storage?.session,
      storageKey: options.storageKey ?? LEASE_STORAGE_KEY,
      now: options.now ?? (() => Date.now()),
      graceMs: options.graceMs ?? DEFAULT_LEASE_GRACE_MS,
      randomHex: options.randomHex ?? defaultRandomHex,
      leasesByTab: new Map<number, LeaseRecord>(),
      minDocGenByTab: new Map<number, bigint>(),
      retiredConnectionOrder: [],
      retiredConnectionSet: new Set<string>(),
      nextLeaseGeneration: 1n,
      persistChain: Promise.resolve(),
      leaseTxChain: Promise.resolve(),
      activeLeaseTxCount: 0,
      leasesDirty: false,
      paused: false,
      pauseReason: null,
      persistedAuthorityEpoch: 0,
      pauseOpSeq: 0,
    };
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
    if (isAboutBlankUrl(layer1.url)) {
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
    if (isAboutBlankUrl(parsed)) {
      return false;
    }
    return this.explicitBlockChecker(parsed) !== null;
  }

  public isProtectedOriginUrl(rawUrl: string): boolean {
    return isProtectedOriginUrl(rawUrl, this.ownExtensionIdGetter());
  }

  public seedMinDocGen(tabId: number, docGen: DocumentGeneration): void {
    seedMinDocGen(this.state, tabId, docGen);
  }

  public clearTabNavFloor(tabId: number): void {
    this.state.minDocGenByTab.delete(tabId);
  }

  public isPaused(): boolean {
    return this.state.paused;
  }

  public getPauseReason(): string | null {
    return this.state.pauseReason;
  }

  public getPersistedAuthorityEpoch(): number {
    return this.state.persistedAuthorityEpoch;
  }

  public setPaused(
    paused: boolean,
    reason?: string | null,
    authorityEpoch?: number,
  ): Promise<void> {
    return setPausedState(this.state, paused, reason, authorityEpoch);
  }

  public load(): Promise<void> {
    return loadPolicyState(this.state);
  }

  public persist(): Promise<void> {
    return persistLeases(this.state);
  }

  public waitForPendingLeaseMutations(signal?: AbortSignal): Promise<void> {
    return waitForPendingLeaseMutationsState(this.state, signal);
  }

  public retireConnection(clientSessionId: string, connectionId: ConnectionId): void {
    retireConnectionInState(this.state, clientSessionId, connectionId);
  }

  public isConnectionRetired(clientSessionId: string, connectionId: ConnectionId): boolean {
    return isConnectionRetiredInState(this.state, clientSessionId, connectionId);
  }

  public createLease(input: CreateLeaseInput): Promise<LeaseRecord> {
    return createLeaseRecord(this.state, input);
  }

  /**
   * Atomically replaces the lease on `input.tabId` in memory before persisting,
   * rolling back in-memory state if `persist()` rejects.
   */
  public swapLeaseForTakeover(
    input: SwapLeaseForTakeoverInput,
  ): Promise<SwapLeaseForTakeoverResult> {
    return swapLeaseForTakeoverRecord(this.state, input);
  }

  public makeOwnershipToken(lease: LeaseRecord): OwnershipToken {
    return makeOwnershipTokenFromLease(lease);
  }

  public isLeaseCurrent(token: OwnershipToken): boolean {
    return isLeaseCurrentRecord(this.state, token);
  }

  public getDocumentGeneration(tabId: number): DocumentGeneration {
    return effectiveDocGen(this.state, tabId, this.state.leasesByTab.get(tabId)?.documentGeneration);
  }

  public getLeaseForTab(tabId: number): LeaseRecord | undefined {
    return getLeaseForTabRecord(this.state, tabId);
  }

  public getLeaseBySession(session: SessionHandle): LeaseRecord | undefined {
    return getLeaseBySessionRecord(this.state, session);
  }

  public listLeases(): LeaseRecord[] {
    return listActiveLeases(this.state);
  }

  public listLeasesIncludingExpired(): LeaseRecord[] {
    return listAllLeases(this.state);
  }

  public ensurePreviousCredentialPurged(
    tabId: number,
    session: SessionHandle,
    connectionId: ConnectionId,
  ): Promise<void> {
    return ensurePreviousCredentialPurgedRecord(this.state, tabId, session, connectionId);
  }

  public verifyLeaseOwner(
    tabId: number,
    session: SessionHandle,
    connectionId: ConnectionId,
  ): LeaseVerifyResult {
    return verifyLeaseOwnerRecord(this.state, tabId, session, connectionId);
  }

  /**
   * Freezes all currently unfrozen leases on native-host restart so prior-host
   * leases enter the reconnect grace window instead of stranding or accepting
   * commands from an unresumed connection.
   */
  public freezeAllForHostRestart(): Promise<number> {
    return freezeAllForHostRestartState(this.state);
  }

  /**
   * Freezes leases owned by `(clientSessionId, connectionId)` for reconnect grace.
   * Strictly ignores stale `connectionId` values so a delayed disconnect never
   * freezes a lease that has already been resumed on a newer connection.
   */
  public freezeForDisconnect(
    clientSessionId: string,
    connectionId: ConnectionId,
    _reason: string,
  ): Promise<number> {
    return freezeForDisconnectState(this.state, clientSessionId, connectionId);
  }

  /**
   * Resumes eligible leases matching `(clientSessionId, claim.session, claim.resumeCredential)`
   * within their reconnect grace window, rotating `resumeCredential` on every match.
   * Refuses expired, mismatched, and duplicate claims.
   * Restores previous frozen lease records if `persist()` rejects.
   */
  public resumeClaims(
    clientSessionId: string,
    newConnectionId: ConnectionId,
    claims: ReadonlyArray<ResumeCredentialClaim>,
  ): Promise<ResumedSessionInfo[]> {
    return resumeClaimsState(this.state, clientSessionId, newConnectionId, claims);
  }

  public releaseTabLease(
    tabId: number,
    session?: SessionHandle,
    _reason?: string,
    expectedLeaseGeneration?: LeaseGeneration,
  ): Promise<LeaseRecord | undefined> {
    return releaseTabLeaseState(this.state, tabId, session, expectedLeaseGeneration);
  }

  public updateAttachmentGeneration(
    tabId: number,
    attachmentGeneration: AttachmentGeneration | undefined,
  ): Promise<void> {
    return updateAttachmentGenerationState(this.state, tabId, attachmentGeneration);
  }

  /**
   * Updates `attachmentGeneration` on `tabId` only if its current stored value
   * strictly matches `expectedGen`. Returns `true` when updated, `false` when
   * the lease is absent or has a different `attachmentGeneration`.
   */
  public updateAttachmentGenerationIfMatches(
    tabId: number,
    expectedGen: AttachmentGeneration | undefined,
    nextGen: AttachmentGeneration | undefined,
  ): Promise<boolean> {
    return updateAttachmentGenerationIfMatchesState(this.state, tabId, expectedGen, nextGen);
  }

  public bumpDocumentGeneration(
    tabId: number,
    expectedLeaseGeneration?: LeaseGeneration,
  ): Promise<DocumentGeneration> {
    return bumpDocumentGenerationState(this.state, tabId, expectedLeaseGeneration);
  }

  public getEarliestGraceExpiryMs(): number | null {
    return getEarliestGraceExpiryMsState(this.state);
  }

  public expireFrozenLeases(): Promise<LeaseRecord[]> {
    return expireFrozenLeasesState(this.state);
  }

  public reconcileWithTargets(liveTabIds: ReadonlySet<number>): Promise<LeaseRecord[]> {
    return reconcileWithTargetsState(this.state, liveTabIds);
  }
}
