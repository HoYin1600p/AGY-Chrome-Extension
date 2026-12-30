import type {
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  OperationId,
} from "../shared/generated/protocol.js";
import { DEFAULT_APPROVAL_TTL_MS, MAX_PENDING_APPROVALS } from "./m4-constants.js";
import type {
  ApprovalBindingTuple,
  ApprovalHumanDetails,
  CreateApprovalGrantInput,
  RedactorPort,
} from "./m4-ports.js";
import type { SessionStorageLike } from "./min-policy.js";

/** Default TTL for newly created single-use approval grants (ms). */
export const APPROVAL_DEFAULT_TTL_MS = DEFAULT_APPROVAL_TTL_MS;

/** Mask substituted for password/sensitive input values in UI-only human details. */
export const SENSITIVE_VALUE_MASK = "[MASKED]";

export const DEFAULT_TERMINAL_RETENTION_MS = 300_000;
export const MAX_STORED_GRANTS = MAX_PENDING_APPROVALS;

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

export interface StoredApprovalRecord {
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

export interface PersistedApprovalsState {
  grants: StoredApprovalRecord[];
}

export type PublishGrantOutcome = "published" | "expired" | "unavailable";

export type StatusObserver = (record: StoredApprovalRecord) => void;

export interface ApprovalStoreState {
  readonly storage: SessionStorageLike | undefined;
  readonly storageKey: string;
  readonly alarmsApi: AlarmsApiLike | undefined;
  readonly redactor: RedactorPort;
  readonly now: () => number;
  readonly defaultTtlMs: number;
  readonly terminalRetentionMs: number;
  readonly randomHex: (byteLength?: number) => string;
  readonly getCurrentAuthorityEpoch?: () => number;
  readonly grants: Map<ApprovalId, StoredApprovalRecord>;
  readonly publicObservers: Set<StatusObserver>;
  readonly internalWaiters: Set<StatusObserver>;
  readonly unpersistedInvalidationIds: Set<ApprovalId>;
  readonly unpersistedExpiryIds: Set<ApprovalId>;
  initPromise: Promise<void> | null;
  initialized: boolean;
  txChain: Promise<void>;
}
