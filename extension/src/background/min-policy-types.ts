import type {
  AttachmentGeneration,
  ConnectionId,
  DocumentGeneration,
  ErrorCode,
  LeaseGeneration,
  Outcome,
  ProtocolError,
  SessionHandle,
} from "../shared/generated/protocol.js";

export const LEASE_STORAGE_KEY = "agy_m1_leases_v1";
export const PAUSE_STORAGE_KEY = "agy_m1_paused_v1";
export const DEFAULT_LEASE_GRACE_MS = 60_000;
export const MAX_RETIRED_CONNECTIONS = 256;

export const RESUME_CREDENTIAL_PATTERN = /^[0-9a-f]{64}$/;
export const U64_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]{0,19})$/;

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
  /** Internal-only prior credential for lost-HelloAck recovery while frozen; never emit on wire. */
  previousResumeCredential?: string;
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

export interface PersistedLeaseState {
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
