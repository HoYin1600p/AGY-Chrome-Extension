/**
 * Frozen Milestone 4 TypeScript port and contract definitions.
 *
 * Types-only module (zero runtime code, zero circular imports). Imports strictly
 * generated protocol types, `min-policy.ts` types, and `m3-ports.ts` types.
 */

import type {
  ApprovalContinuation,
  ApprovalId,
  ApprovalStatus,
  ApprovalSummary,
  AttachmentGeneration,
  BrowserSessionId,
  CommandName,
  ConsoleInput,
  ConsoleOutput,
  DialogGeneration,
  DialogInfo,
  DocumentGeneration,
  DownloadState,
  DownloadsInput,
  DownloadsOutput,
  EvalInput,
  EvalOutput,
  HumanRequestStatus,
  LeaseGeneration,
  NetworkEntry,
  NetworkInput,
  NetworkOutput,
  OperationId,
  ProfileId,
  ProtocolError,
  RefTarget,
  RequestHumanInput,
  RequestHumanOutput,
  Settings,
  StagedFileEntry,
  StagingId,
  UntrustedPageContent,
  UploadFilesOutput,
  WaitCondition,
  WaitOutput,
} from "../shared/generated/protocol.js";
import type {
  PhysicalAttachmentId,
  RecipientAncestorDep,
  RequestEnvelope,
  RequesterContext,
} from "./m3-ports.js";
import type { LeaseRecord, UrlPolicyResult } from "./min-policy.js";

// ---------------------------------------------------------------------------
// Core Scalar & Classification Types
// ---------------------------------------------------------------------------

/** Monotonic revision invalidated on pause, resume, body toggle, clear, lease change, or handoff. */
export type CaptureRevision = number;

/** Exhaustive command classification driving policy checks across all 23 tools. */
export type PolicyActionClass =
  | "read"
  | "tab_meta"
  | "tab_open"
  | "tab_claim"
  | "tab_release"
  | "navigate"
  | "action"
  | "action_sensitive"
  | "dialog"
  | "upload"
  | "eval"
  | "wait"
  | "human_handoff";

/** Four execution contexts where approval grants may be created and consumed. */
export type ApprovalContext =
  | "unbound_tab_open"
  | "lease_takeover_or_close"
  | "dialog_control"
  | "normal_lane";

/** Per-tab human-handoff admission state machine. */
export type HandoffState = "active" | "handoff_pending" | "waiting_for_human";

/** Minimal structural CDP event shape (avoids importing `debugger-transport.ts`). */
export interface TelemetryCdpEvent {
  readonly source: {
    readonly tabId?: number;
    readonly sessionId?: string;
  };
  readonly method: string;
  readonly params?: unknown;
}

// ---------------------------------------------------------------------------
// Target Binding, Approval Details & Wait Outcome
// ---------------------------------------------------------------------------

/** Side-effect-free pinned target identity bound inside single-use approval grants. */
export interface ResolvedTargetBinding {
  readonly frameId: string;
  readonly sessionId: string | null;
  readonly sessionIncarnation: number | null;
  readonly childDocRevision: number;
  readonly backendNodeId: number;
  readonly ancestorFrameDeps: ReadonlyArray<RecipientAncestorDep>;
  readonly sensitive: boolean;
  readonly label?: string;
  readonly associatedControlAbsent?: boolean;
  readonly origin: string;
}

/** Human-facing, masked details displayed solely in Popup / Side Panel UI. */
export interface ApprovalHumanDetails {
  readonly approvalId: ApprovalId;
  readonly operationId: OperationId;
  readonly commandName: CommandName;
  readonly context: ApprovalContext;
  readonly tabId: number;
  readonly origin: string;
  readonly targetOrigins: ReadonlyArray<string>;
  readonly summary: string;
  readonly actionDescription: string;
  readonly sensitiveField?: boolean;
  readonly maskedFields?: Readonly<Record<string, string>>;
  readonly fileNames?: ReadonlyArray<string>;
  readonly totalBytes?: number;
  readonly expressionPreview?: string;
  readonly expressionLength?: number;
  readonly dialogType?: DialogInfo["dialogType"];
  readonly handoffReason?: string;
  readonly handoffPrompt?: string;
  readonly expiresAtMs: number;
}

/** Result returned by `ApprovalStorePort.waitForStatus` following the observer transition table. */
export interface ApprovalWaitOutcome {
  readonly satisfied: boolean;
  readonly status: ApprovalStatus | "not_found";
  readonly summary?: ApprovalSummary;
}

/** Exact 14-field binding tuple for single-use approval grants. */
export interface ApprovalBindingTuple {
  readonly profileId: ProfileId;
  readonly browserSessionId: BrowserSessionId;
  readonly clientSessionId: string;
  readonly tabId: number;
  readonly leaseGeneration: LeaseGeneration | null;
  readonly attachmentGeneration: AttachmentGeneration | null;
  readonly topDocumentGeneration: DocumentGeneration | null;
  readonly targetFrameDocumentGeneration: DocumentGeneration | null;
  readonly authorityRevision: number;
  readonly origins: ReadonlyArray<string>;
  readonly commandName: CommandName;
  readonly normalizedParamsHash: string;
  readonly resolvedTargets: ReadonlyArray<ResolvedTargetBinding>;
  readonly policyRev: number;
}

/** Active human handoff request metadata for a tab. */
export interface OpenHandoffRecord {
  readonly handoffId: string;
  readonly tabId: number;
  readonly clientSessionId: string;
  readonly reason: string;
  readonly prompt: string;
  readonly state: HandoffState;
  readonly authorityRevision: number;
  readonly createdAtMs: number;
  readonly expiresAtMs?: number;
  readonly approvalId?: ApprovalId;
  readonly requireApproval?: boolean;
  readonly drainUnresolved?: boolean;
}

// ---------------------------------------------------------------------------
// Privileged UI & Downgrade-Only Overlay Messages
// ---------------------------------------------------------------------------

/** Privileged Popup / Side Panel messages (strictly gated by `verifyPrivilegedUiSender`). */
export type UiMessage =
  | { readonly type: "ui.get_state" }
  | { readonly type: "ui.pause"; readonly reason?: string }
  | { readonly type: "ui.resume" }
  | { readonly type: "ui.emergency_stop"; readonly reason?: string }
  | { readonly type: "ui.approve"; readonly approvalId: ApprovalId }
  | { readonly type: "ui.reject"; readonly approvalId: ApprovalId; readonly reason?: string }
  | {
      readonly type: "ui.handoff_resolve";
      readonly tabId: number;
      readonly handoffId: string;
      readonly status: Extract<HumanRequestStatus, "completed" | "approved" | "rejected">;
      readonly note?: string;
    }
  | { readonly type: "ui.settings_update"; readonly settings: Partial<Settings> };

/** In-page overlay messages (downgrade-only from content script; suppression from SW). */
export type OverlayMessage =
  | { readonly type: "overlay.pause"; readonly tabId?: number }
  | { readonly type: "overlay.stop"; readonly tabId?: number }
  | {
      readonly type: "overlay.state_update";
      readonly paused: boolean;
      readonly handoffState?: HandoffState;
      readonly reason?: string;
      readonly prompt?: string;
    }
  | { readonly type: "overlay.suppress"; readonly token: string; readonly maxMs: number }
  | { readonly type: "overlay.restore"; readonly token: string };

// ---------------------------------------------------------------------------
// Policy, Settings, Redaction, Approvals & Handoff Ports
// ---------------------------------------------------------------------------

/** Result of redacting text while tracking a UTF-16 half-open span `[spanStart, spanEnd)`. */
export interface RedactedTextSpan {
  readonly text: string;
  readonly spanStart: number;
  readonly spanEnd: number;
  readonly spanRedacted: boolean;
}

/** Unified redaction pipeline for headers, URLs, logs, bodies, and error strings. */
export interface RedactorPort {
  redactText(text: string): string;
  redactTextWithSpan?(text: string, spanStart: number, spanEnd: number): RedactedTextSpan;
  redactUrl(url: string): string;
  redactHeaders(headers: Readonly<Record<string, string>>): Record<string, string>;
  redactErrorText(text: string): string;
  redactUntrusted(content: UntrustedPageContent): UntrustedPageContent;
  redactNetworkEntry(entry: NetworkEntry): NetworkEntry;
}

/** Persistent extension settings store synchronized with the native host. */
export interface SettingsStorePort {
  ensureInit(): Promise<void>;
  get(): Settings;
  update(patch: Partial<Settings>): Promise<Settings>;
  getAppliedSeq(): number;
  subscribe(listener: (settings: Settings, appliedSeq: number) => void): () => void;
}

export type PolicyDecision =
  | { readonly outcome: "allow" }
  | { readonly outcome: "deny"; readonly error: ProtocolError }
  | { readonly outcome: "require_approval"; readonly reason: string };

export interface PolicyEvaluationInput {
  readonly commandName: CommandName;
  readonly context: ApprovalContext;
  readonly url?: string;
  readonly targetOrigins?: ReadonlyArray<string>;
  readonly sensitive?: boolean;
  readonly textInsertingKey?: boolean;
  readonly takeover?: boolean;
  readonly closeTab?: boolean;
}

/** Policy engine unifying mode rules, hard-blocks, domain rules, and global authority epoch. */
export interface PolicyEnginePort {
  classifyCommand(commandName: CommandName): PolicyActionClass;
  getPolicyRevision(): number;
  getGlobalAuthorityEpoch(): number;
  isPaused(): boolean;
  isEmergencyStopLatched(): boolean;
  setPaused(paused: boolean, reason?: string): void;
  hydratePaused?(paused: boolean, reason?: string): void;
  triggerEmergencyStop(reason?: string): void;
  resumeGlobal(): void;
  checkUrlAllowed(url: string): UrlPolicyResult;
  isDomainExplicitlyBlocked(url: string): boolean;
  evaluateCommand(input: PolicyEvaluationInput): PolicyDecision;
  getSettings(): Settings;
}

export interface CreateApprovalGrantInput {
  readonly context: ApprovalContext;
  readonly binding: ApprovalBindingTuple;
  readonly humanDetails: Omit<
    ApprovalHumanDetails,
    "approvalId" | "operationId" | "expiresAtMs"
  >;
  readonly redactedSummary: string;
  readonly ttlMs?: number;
}

export interface ConsumeApprovalGrantInput {
  readonly continuation: ApprovalContinuation;
  readonly binding: ApprovalBindingTuple;
}

export interface WaitApprovalStatusInput {
  readonly approvalId: ApprovalId;
  readonly clientSessionId: string;
  readonly profileId: ProfileId;
  readonly browserSessionId: BrowserSessionId;
  readonly tabId: number;
  readonly targetStatus?: ApprovalStatus | null;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
}

/** Persistent single-use approval store with strict binding & observer transition semantics. */
export interface ApprovalStorePort {
  ensureInit(): Promise<void>;
  createGrant(input: CreateApprovalGrantInput): Promise<{
    readonly approvalId: ApprovalId;
    readonly operationId: OperationId;
    readonly expiresAtMs: number;
    readonly summary: ApprovalSummary;
  }>;
  getSummaryForClient(approvalId: ApprovalId, clientSessionId: string): ApprovalSummary | null;
  getHumanDetails(approvalId: ApprovalId): ApprovalHumanDetails | null;
  listPendingForClient(clientSessionId: string): ApprovalSummary[];
  listPendingForUi(): ApprovalHumanDetails[];
  approve(approvalId: ApprovalId): Promise<ApprovalSummary | null>;
  reject(approvalId: ApprovalId, reason?: string): Promise<ApprovalSummary | null>;
  consume(input: ConsumeApprovalGrantInput): Promise<
    | { readonly ok: true; readonly approvalId: ApprovalId }
    | { readonly ok: false; readonly error: ProtocolError }
  >;
  waitForStatus(input: WaitApprovalStatusInput): Promise<ApprovalWaitOutcome>;
  invalidateForTab(tabId: number, minAuthorityRevision?: number, reason?: string): Promise<number>;
  invalidateForLease(tabId: number, leaseGeneration: LeaseGeneration, reason?: string): Promise<number>;
  invalidateForPolicyRev(policyRev: number, reason?: string): Promise<number>;
  invalidateAll(reason?: string): Promise<number>;
  pruneExpired(nowMs?: number): Promise<number>;
  onExpiryAlarm(): Promise<void>;
}

export interface RequestHumanHandoffInput {
  readonly env: RequestEnvelope;
  readonly params: RequestHumanInput;
  readonly lease: LeaseRecord;
  readonly deadlineAtMs: number;
  readonly signal: AbortSignal;
}

export interface ResolveHandoffFromUiInput {
  readonly tabId: number;
  readonly handoffId: string;
  readonly status: Extract<HumanRequestStatus, "completed" | "approved" | "rejected">;
  readonly note?: string;
}

/** Atomic per-tab human-handoff barrier persisted across SW restarts. */
export interface HumanHandoffPort {
  ensureInit(): Promise<void>;
  getTabState(tabId: number): HandoffState;
  getTabAuthorityRevision(tabId: number): number;
  getOpenHandoff(tabId: number): OpenHandoffRecord | null;
  listOpenHandoffs(): OpenHandoffRecord[];
  notifyPendingApproval?(details: ApprovalHumanDetails): Promise<void>;
  isAdmissionBlocked(tabId: number): boolean;
  isOperationAllowedDuringHandoff(
    tabId: number,
    commandName: CommandName,
    waitKind?: WaitCondition["kind"],
  ): boolean;
  requestHuman(input: RequestHumanHandoffInput): Promise<RequestHumanOutput>;
  resolveFromUi(input: ResolveHandoffFromUiInput): Promise<boolean>;
  onTabClosed(tabId: number): Promise<void>;
  onGlobalPauseOrStop(reason?: string): Promise<void>;
  subscribe(listener: (tabId: number, record: OpenHandoffRecord | null) => void): () => void;
}

// ---------------------------------------------------------------------------
// Telemetry Buffers, Downloads, Upload & Eval Ports
// ---------------------------------------------------------------------------

/** Per-tab console telemetry ring buffer fenced by `captureRevision`. */
export interface ConsoleBufferPort {
  ensureInit(): Promise<void>;
  onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void;
  onTabDetached(tabId: number): void;
  invalidateCapture(tabId?: number): CaptureRevision;
  setHumanControlActive(tabId: number, active: boolean): void;
  onCdpEvent(event: TelemetryCdpEvent): void;
  read(params: ConsoleInput, lease: LeaseRecord, requester: RequesterContext): Promise<ConsoleOutput>;
  clear(tabId: number): Promise<void>;
}

/** Per-tab network telemetry ring buffer fenced by `captureRevision`. */
export interface NetworkBufferPort {
  ensureInit(): Promise<void>;
  onTabPrepared(tabId: number, physicalAttachId: PhysicalAttachmentId): void;
  onTabDetached(tabId: number): void;
  invalidateCapture(tabId?: number): CaptureRevision;
  setBodiesEnabled(enabled: boolean): void;
  setHumanControlActive(tabId: number, active: boolean): void;
  onCdpEvent(event: TelemetryCdpEvent): void;
  read(params: NetworkInput, lease: LeaseRecord, requester: RequesterContext): Promise<NetworkOutput>;
  clear(tabId: number): Promise<void>;
}

export interface WaitForDownloadInput {
  readonly tabId: number;
  readonly state: DownloadState;
  readonly filenameContains?: string | null;
  readonly signal: AbortSignal;
  readonly deadlineAtMs: number;
}

/** Heuristic download attribution tracker (capped at `"high"` confidence). */
export interface DownloadTrackerPort {
  ensureInit(): Promise<void>;
  onCdpEvent(event: TelemetryCdpEvent): void;
  onTabClosed(tabId: number): void;
  list(params: DownloadsInput, requester: RequesterContext): Promise<DownloadsOutput>;
  waitForDownload(input: WaitForDownloadInput): Promise<WaitOutput>;
}

/** Host-validated upload envelope payload passed to `UploadHandlerPort`. */
export interface UploadDispatchRequest {
  readonly env: RequestEnvelope;
  readonly tabId: number;
  readonly target: RefTarget;
  readonly stagingIds: ReadonlyArray<StagingId>;
  readonly resolvedFiles: ReadonlyArray<StagedFileEntry>;
  readonly dispatchEvents?: boolean | null;
  readonly includeSnapshot?: boolean | null;
  readonly approvalContinuation?: ApprovalContinuation | null;
}

/** File upload executor verifying `stagingRoot` confinement and file-scheme access. */
export interface UploadHandlerPort {
  uploadFiles(
    request: UploadDispatchRequest,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
    gate?: M4GatePort,
  ): Promise<UploadFilesOutput>;
}

/** Scoped JS evaluator keyed by exact `(tabId, physicalAttachId, sessionIncarnation, frameId, docRevision)`. */
export interface EvalHandlerPort {
  evaluate(
    env: RequestEnvelope,
    params: EvalInput,
    lease: LeaseRecord,
    deadlineAtMs: number,
    signal: AbortSignal,
    gate?: M4GatePort,
  ): Promise<EvalOutput>;
}

// ---------------------------------------------------------------------------
// Request-Scoped Approval Gate Port
// ---------------------------------------------------------------------------

export interface M4GateCheckInput {
  readonly context: ApprovalContext;
  readonly tabId: number;
  readonly commandName: CommandName;
  readonly origin: string;
  readonly targetOrigins: ReadonlyArray<string>;
  readonly normalizedParamsHash: string;
  readonly resolvedTargets: ReadonlyArray<ResolvedTargetBinding>;
  readonly leaseGeneration: LeaseGeneration | null;
  readonly attachmentGeneration: AttachmentGeneration | null;
  readonly topDocumentGeneration: DocumentGeneration | null;
  readonly targetFrameDocumentGeneration: DocumentGeneration | null;
  readonly authorityRevision: number;
  readonly sensitive?: boolean;
  readonly textInsertingKey?: boolean;
  readonly takeover?: boolean;
  readonly closeTab?: boolean;
  readonly humanDetails: Omit<
    ApprovalHumanDetails,
    "approvalId" | "operationId" | "expiresAtMs"
  >;
  readonly redactedSummary: string;
  readonly dialogGeneration?: DialogGeneration;
  /**
   * Optional lazy resolver for the recipient approval label. Invoked ONLY when
   * creating a pending approval grant or consuming an existing continuation,
   * avoiding prediction drift between settings evaluation and grant creation.
   *
   * Single-target only (`resolvedTargets.length === 1`); supplying this hook
   * when `resolvedTargets.length !== 1` fails closed with `INTERNAL_ERROR`
   * (`outcome: "not_started"`).
   *
   * When this resolver returns a `string`, that freshly resolved label is
   * authoritative for `resolvedTargets[0].label` on BOTH grant-creation and
   * continuation-consume paths (overriding any eager `resolvedTargets[0].label`
   * consistently without mutating caller inputs).
   */
  readonly resolveLazyHumanLabel?: () => Promise<string | undefined>;
  /**
   * Optional factory invoked on grant creation with the authoritative resolved
   * label (`lazyLabel ?? resolvedTargets[0]?.label`) so Popup / Side Panel UI
   * reflects the real target label without mutating caller-owned inputs.
   */
  readonly buildHumanDetails?: (label: string | undefined) => {
    readonly humanDetails: Omit<
      ApprovalHumanDetails,
      "approvalId" | "operationId" | "expiresAtMs"
    >;
    readonly redactedSummary: string;
  };
}

/** Request-scoped policy/approval gate bound into execution helpers. */
export interface M4GatePort {
  getApprovalContinuation(): ApprovalContinuation | undefined;
  getRequester(): RequesterContext;
  validateContinuationIfPresent(
    binding: ApprovalBindingTuple,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: ProtocolError }>;
  /**
   * Checks policy or consumes a supplied continuation.
   * Callers supplying `resolveLazyHumanLabel` MUST pass the returned
   * `resolvedLazyLabel` into post-gate label-drift checks (such as
   * `assertApprovalLabelUnchanged`).
   */
  checkOrConsume(
    input: M4GateCheckInput,
  ): Promise<
    | {
        readonly ok: true;
        readonly approvalConsumed?: boolean;
        readonly resolvedLazyLabel?: string;
      }
    | { readonly ok: false; readonly error: ProtocolError }
  >;
}
