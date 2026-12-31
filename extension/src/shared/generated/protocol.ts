// GENERATED FILE - DO NOT EDIT.
// Source: protocol/schema/*.json via scripts/generate-ts-protocol.mjs
// Run `npm run codegen:ts` to regenerate.

/**
 * Compact post-action state delta returned by mutating commands.
 */
export interface ActionDelta {
  attachmentGeneration?: AttachmentGeneration | null;
  dialog?: DialogInfo | null;
  documentGeneration: DocumentGeneration;
  focusedRef?: ElementRef | null;
  runtimeState: TabRuntimeState;
  /**
   * Optional inline post-action snapshot captured when `includeSnapshot: true` succeeded.
   *
   * Three-state producer contract (enforced producer-side; explicit JSON `null` deserializes to
   * `None` and is omitted on re-serialization):
   * - Unrequested (`includeSnapshot` omitted/`false`/`null`, approval waits, or unsatisfied
   *   non-dialog `browser_wait` timeouts without dialog interruption): `snapshot`,
   *   `snapshot_settled`, and `snapshot_skipped_reason` are all `None`.
   * - Captured: `snapshot` is `Some`, `snapshot_settled` is `Some(true | false)`, and
   *   `snapshot_skipped_reason` is `None`.
   * - Skipped: `snapshot` and `snapshot_settled` are `None`, and `snapshot_skipped_reason` is
   *   `Some(...)`.
   *
   * `snapshot` and `snapshot_skipped_reason` are mutually exclusive.
   */
  snapshot?: SnapshotOutput | null;
  /**
   * Whether the DOM settled before `snapshot` was captured (`false` = DOM did not quiet within
   * the bounded settle window, or settle was skipped for `scroll`, `wait`, or `navigate` with
   * `waitUntil != "commit"`). Present (`Some`) only when `snapshot` is `Some`.
   */
  snapshotSettled?: boolean | null;
  /**
   * Reason an optional post-action inline snapshot (`includeSnapshot: true`) was skipped.
   * Mutually exclusive with `snapshot` and `snapshot_settled`.
   */
  snapshotSkippedReason?: SnapshotSkipReason | null;
  summary: string;
  title: string;
  titleTruncated: boolean;
  url: string;
  urlTruncated: boolean;
}

/**
 * Tab-scoped active dialog entry returned by `browser_status`.
 */
export interface ActiveDialogEntry {
  dialog: DialogInfo;
  tabId: number;
}

/**
 * Token consumed by the policy/approval store to resume a previously approved action.
 */
export interface ApprovalContinuation {
  approvalId: ApprovalId;
  operationId: OperationId;
}

/**
 * Unique identifier for a single-use human approval grant.
 */
export type ApprovalId = string;

/**
 * Typed `details` payload required for `APPROVAL_PENDING` errors.
 */
export interface ApprovalPendingDetails {
  approvalId: ApprovalId;
  expiresAtMs: SafeU64;
  operationId: OperationId;
}

/**
 * Approval grant lifecycle state.
 */
export type ApprovalStatus = "pending" | "approved" | "rejected" | "consumed" | "expired" | "invalidated";

/**
 * Compact summary of a pending or resolved human approval grant.
 */
export interface ApprovalSummary {
  approvalId: ApprovalId;
  commandName: CommandName;
  expiresAtMs: SafeU64;
  operationId: OperationId;
  origin: string;
  status: ApprovalStatus;
  summary: string;
  tabId: number;
}

/**
 * Monotonic CDP debugger attachment generation (stringified `u64`).
 */
export type AttachmentGeneration = string;

/**
 * Debugger attachment lifecycle dimension of a tab.
 */
export type AttachmentState = "detached" | "attaching" | "attached" | "detaching" | "closed";

/**
 * Narrowed error code subset permitted in pre-request `auth_error` envelopes.
 */
export type AuthErrorCode = "AUTH_FAILED" | "PROTOCOL_VERSION_MISMATCH";

/**
 * Autonomy level governing when human approval is required.
 */
export type AutonomyMode = "autonomous" | "confirm_sensitive" | "strict";

/**
 * Typed asynchronous events emitted over the bridge.
 */
export type BridgeEvent =
  | {
      browserSessionId: BrowserSessionId;
      profileId: ProfileId;
      reason?: string | null;
      type: "session.paused";
    }
  | {
      browserSessionId: BrowserSessionId;
      profileId: ProfileId;
      type: "session.resumed";
    }
  | {
      attachmentGeneration?: AttachmentGeneration | null;
      reason: string;
      tabId: number;
      type: "tab.detached";
    }
  | {
      dialog: DialogInfo;
      tabId: number;
      type: "dialog.opened";
    }
  | {
      accepted: boolean;
      dialogGeneration: DialogGeneration;
      tabId: number;
      type: "dialog.closed";
    }
  | {
      approval: ApprovalSummary;
      type: "approval.updated";
    }
  | {
      deadlineMs: SafeU64;
      hostGeneration: HostGeneration;
      reason: string;
      type: "host.draining";
    }
  | {
      profileId: ProfileId;
      profileLabel?: string | null;
      settings: Settings;
      type: "profile.updated";
    };

/**
 * Unique identifier for a browser extension runtime session.
 */
export type BrowserSessionId = string;

export interface ClickInput {
  button?: MouseButton | null;
  clickCount?: number | null;
  force?: boolean | null;
  includeSnapshot?: boolean | null;
  modifiers?: KeyModifier[] | null;
  tabId: number;
  target: RefTarget;
}

export interface ClickOutput {
  delta: ActionDelta;
  hitPoint: CoordinatePoint;
  tabId: number;
}

/**
 * Canonical names of the 23 orthogonal browser tools.
 */
export type CommandName =
  | "browser_status"
  | "browser_tab_list"
  | "browser_tab_open"
  | "browser_tab_claim"
  | "browser_tab_release"
  | "browser_snapshot"
  | "browser_read_text"
  | "browser_screenshot"
  | "browser_console"
  | "browser_network"
  | "browser_navigate"
  | "browser_click"
  | "browser_type"
  | "browser_press_key"
  | "browser_fill_form"
  | "browser_pointer"
  | "browser_scroll"
  | "browser_dialog"
  | "browser_upload_files"
  | "browser_downloads"
  | "browser_eval"
  | "browser_wait"
  | "browser_request_human";

/**
 * Tagged command request payload carried inside `RequestEnvelope`.
 */
export type CommandRequest =
  | {
      params: StatusInput;
      tool: "browser_status";
    }
  | {
      params: TabListInput;
      tool: "browser_tab_list";
    }
  | {
      params: TabOpenInput;
      tool: "browser_tab_open";
    }
  | {
      params: TabClaimInput;
      tool: "browser_tab_claim";
    }
  | {
      params: TabReleaseInput;
      tool: "browser_tab_release";
    }
  | {
      params: SnapshotInput;
      tool: "browser_snapshot";
    }
  | {
      params: ReadTextInput;
      tool: "browser_read_text";
    }
  | {
      params: ScreenshotInput;
      tool: "browser_screenshot";
    }
  | {
      params: ConsoleInput;
      tool: "browser_console";
    }
  | {
      params: NetworkInput;
      tool: "browser_network";
    }
  | {
      params: NavigateInput;
      tool: "browser_navigate";
    }
  | {
      params: ClickInput;
      tool: "browser_click";
    }
  | {
      params: TypeInput;
      tool: "browser_type";
    }
  | {
      params: PressKeyInput;
      tool: "browser_press_key";
    }
  | {
      params: FillFormInput;
      tool: "browser_fill_form";
    }
  | {
      params: PointerInput;
      tool: "browser_pointer";
    }
  | {
      params: ScrollInput;
      tool: "browser_scroll";
    }
  | {
      params: DialogInput;
      tool: "browser_dialog";
    }
  | {
      params: UploadFilesInput;
      tool: "browser_upload_files";
    }
  | {
      params: DownloadsInput;
      tool: "browser_downloads";
    }
  | {
      params: EvalInput;
      tool: "browser_eval";
    }
  | {
      params: WaitInput;
      tool: "browser_wait";
    }
  | {
      params: RequestHumanInput;
      tool: "browser_request_human";
    };

/**
 * Tagged command response payload carried inside `ResponseEnvelope`.
 */
export type CommandResponse =
  | {
      data: StatusOutput;
      tool: "browser_status";
    }
  | {
      data: TabListOutput;
      tool: "browser_tab_list";
    }
  | {
      data: TabOpenOutput;
      tool: "browser_tab_open";
    }
  | {
      data: TabClaimOutput;
      tool: "browser_tab_claim";
    }
  | {
      data: TabReleaseOutput;
      tool: "browser_tab_release";
    }
  | {
      data: SnapshotOutput;
      tool: "browser_snapshot";
    }
  | {
      data: ReadTextOutput;
      tool: "browser_read_text";
    }
  | {
      data: ScreenshotOutput;
      tool: "browser_screenshot";
    }
  | {
      data: ConsoleOutput;
      tool: "browser_console";
    }
  | {
      data: NetworkOutput;
      tool: "browser_network";
    }
  | {
      data: NavigateOutput;
      tool: "browser_navigate";
    }
  | {
      data: ClickOutput;
      tool: "browser_click";
    }
  | {
      data: TypeOutput;
      tool: "browser_type";
    }
  | {
      data: PressKeyOutput;
      tool: "browser_press_key";
    }
  | {
      data: FillFormOutput;
      tool: "browser_fill_form";
    }
  | {
      data: PointerOutput;
      tool: "browser_pointer";
    }
  | {
      data: ScrollOutput;
      tool: "browser_scroll";
    }
  | {
      data: DialogOutput;
      tool: "browser_dialog";
    }
  | {
      data: UploadFilesOutput;
      tool: "browser_upload_files";
    }
  | {
      data: DownloadsOutput;
      tool: "browser_downloads";
    }
  | {
      data: EvalOutput;
      tool: "browser_eval";
    }
  | {
      data: WaitOutput;
      tool: "browser_wait";
    }
  | {
      data: RequestHumanOutput;
      tool: "browser_request_human";
    };

/**
 * Unique identifier for a single IPC or native messaging connection.
 */
export type ConnectionId = string;

export interface ConsoleEntry {
  level: ConsoleLevel;
  lineNumber?: number | null;
  seq: SequenceNumber;
  text: UntrustedPageContent;
  timestampMs: SafeU64;
  url?: string | null;
}

export interface ConsoleInput {
  clear?: boolean | null;
  level?: ConsoleLevel | null;
  limit?: number | null;
  sinceSeq?: SequenceNumber | null;
  tabId: number;
}

export type ConsoleLevel = "debug" | "log" | "info" | "warn" | "error";

export interface ConsoleOutput {
  entries: ConsoleEntry[];
  nextSeq: SequenceNumber;
  tabId: number;
  truncated: boolean;
}

/**
 * Point in root visual-viewport CSS pixels.
 */
export interface CoordinatePoint {
  x: number;
  y: number;
}

export type DialogAction = "accept" | "dismiss";

/**
 * Monotonic JavaScript dialog generation (stringified `u64`).
 */
export type DialogGeneration = string;

/**
 * Active JavaScript dialog metadata including its fencing generation.
 */
export interface DialogInfo {
  defaultPrompt?: UntrustedPageContent | null;
  dialogGeneration: DialogGeneration;
  dialogType: DialogType;
  hasBrowserHandler: boolean;
  message: UntrustedPageContent;
  url: string;
}

export interface DialogInput {
  action: DialogAction;
  dialogGeneration: DialogGeneration;
  includeSnapshot?: boolean | null;
  promptText?: string | null;
  tabId: number;
}

export interface DialogOutput {
  delta: ActionDelta;
  dialogGeneration: DialogGeneration;
  handled: boolean;
  tabId: number;
}

/**
 * JavaScript dialog category reported by CDP.
 */
export type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";

/**
 * Monotonic document navigation generation (stringified `u64`).
 */
export type DocumentGeneration = string;

/**
 * Origin/domain allow and block lists enforced by the policy engine.
 */
export interface DomainRules {
  allow: string[];
  block: string[];
}

/**
 * Confidence that a Chrome download was triggered by the queried tab.
 */
export type DownloadAttributionConfidence = "exact" | "high" | "ambiguous" | "profile_wide";

export interface DownloadEntry {
  attributionConfidence: DownloadAttributionConfidence;
  bytesReceived: SafeU64;
  danger?: string | null;
  endedAtMs?: SafeU64 | null;
  filename: UntrustedPageContent;
  id: string;
  mimeType?: string | null;
  startedAtMs: SafeU64;
  state: DownloadState;
  tabId?: number | null;
  totalBytes?: SafeU64 | null;
  url: string;
}

export type DownloadState = "in_progress" | "complete" | "interrupted";

export interface DownloadsInput {
  limit?: number | null;
  sinceMs?: SafeU64 | null;
  state?: DownloadState | null;
  tabId?: number | null;
}

export interface DownloadsOutput {
  downloads: DownloadEntry[];
}

/**
 * Snapshot-bound element reference formatted as `@e<N>` (where `N >= 1`).
 */
export type ElementRef = string;

export type ElementWaitState = "visible" | "hidden" | "attached" | "detached" | "enabled";

/**
 * Top-level discriminated wire message exchanged over IPC and Native Messaging.
 */
export type Envelope =
  | {
      browserSessionId?: BrowserSessionId | null;
      capabilities: string[];
      clientName: string;
      clientNonce: string;
      clientVersion: string;
      hostGeneration?: HostGeneration | null;
      instanceId?: InstanceId | null;
      kind: "hello";
      maxProtocolVersion: number;
      minProtocolVersion: number;
      profileId?: ProfileId | null;
      v: 1;
    }
  | {
      browserSessionId: BrowserSessionId;
      capabilities: string[];
      connectionId: ConnectionId;
      hostGeneration: HostGeneration;
      instanceId: InstanceId;
      kind: "hello_ack";
      negotiatedVersion: number;
      profileId: ProfileId;
      resumedSessions: ResumedSessionInfo[];
      stagingRoot?: string | null;
      v: 1;
    }
  | {
      connectionId: ConnectionId;
      kind: "auth_challenge";
      serverNonce: string;
      serverProof: string;
      v: 1;
    }
  | {
      clientProof: string;
      clientSessionId: string;
      connectionId: ConnectionId;
      kind: "auth_response";
      resumeCredentials?: ResumeCredentialClaim[] | null;
      v: 1;
    }
  | {
      code: AuthErrorCode;
      kind: "auth_error";
      message: string;
      v: 1;
    }
  | {
      /**
       * @minItems 1
       */
      claims: [ResumeCredentialClaim, ...ResumeCredentialClaim[]];
      clientSessionId: string;
      connectionId: ConnectionId;
      id: string;
      kind: "resume_sessions_request";
      v: 1;
    }
  | {
      connectionId: ConnectionId;
      id: string;
      kind: "resume_sessions_response";
      resumed: ResumedSessionInfo[];
      v: 1;
    }
  | {
      clientSessionId: string;
      connectionId: ConnectionId;
      kind: "client_disconnected";
      reason: string;
      v: 1;
    }
  | {
      approvalContinuation?: ApprovalContinuation | null;
      clientSessionId: string;
      command: CommandRequest;
      connectionId?: ConnectionId | null;
      deadlineMs: SafeU64;
      id: string;
      kind: "request";
      profileId?: ProfileId | null;
      session?: SessionHandle | null;
      v: 1;
    }
  | {
      clientSessionId: string;
      id: string;
      kind: "stage_files_request";
      /**
       * @minItems 1
       * @maxItems 64
       */
      sourcePaths: [string, ...string[]];
      v: 1;
    }
  | {
      body: StageFilesBody;
      id: string;
      kind: "stage_files_response";
      v: 1;
    }
  | {
      approvalContinuation?: ApprovalContinuation | null;
      clientSessionId: string;
      connectionId?: ConnectionId | null;
      deadlineMs: SafeU64;
      dispatchEvents?: boolean | null;
      id: string;
      includeSnapshot?: boolean | null;
      kind: "upload_dispatch";
      profileId?: ProfileId | null;
      /**
       * @minItems 1
       * @maxItems 64
       */
      resolvedFiles: [StagedFileEntry, ...StagedFileEntry[]];
      session: SessionHandle;
      /**
       * @minItems 1
       * @maxItems 64
       */
      stagingIds: [StagingId, ...StagingId[]];
      tabId: number;
      target: RefTarget;
      v: 1;
    }
  | {
      body: ResponseBody;
      id: string;
      kind: "response";
      v: 1;
    }
  | {
      event: BridgeEvent;
      kind: "event";
      seq: SequenceNumber;
      timestampMs: SafeU64;
      v: 1;
    }
  | {
      clientSessionId: string;
      kind: "cancel";
      reason?: string | null;
      requestId: string;
      v: 1;
    }
  | {
      clientSessionId: string;
      kind: "session_closed";
      leaseGeneration?: LeaseGeneration | null;
      reason: string;
      session?: SessionHandle | null;
      tabIds: number[];
      v: 1;
    }
  | {
      id: string;
      kind: "ping";
      timestampMs: SafeU64;
      v: 1;
    }
  | {
      id: string;
      kind: "pong";
      timestampMs: SafeU64;
      v: 1;
    };

/**
 * Machine-readable wire error codes.
 */
export type ErrorCode =
  | "NO_CONNECTED_PROFILE"
  | "PROFILE_NOT_FOUND"
  | "AMBIGUOUS_PROFILE"
  | "DUPLICATE_PROFILE_ID"
  | "IPC_DISCONNECTED"
  | "AUTH_FAILED"
  | "PROTOCOL_VERSION_MISMATCH"
  | "TAB_NOT_FOUND"
  | "TAB_NOT_CONTROLLED"
  | "TAB_LEASE_CONFLICT"
  | "OWN_ORIGIN_BLOCKED"
  | "PROTECTED_ORIGIN"
  | "ATTACH_DENIED"
  | "ATTACH_BLOCKED_BY_EXTENSION_FRAME"
  | "DEBUGGER_DETACHED_BY_USER"
  | "CDP_COMMAND_FAILED"
  | "STALE_ELEMENT_REF"
  | "ELEMENT_NOT_FOUND"
  | "ELEMENT_NOT_VISIBLE"
  | "ELEMENT_OCCLUDED"
  | "FRAME_NOT_FOUND"
  | "DIALOG_NOT_ACTIVE"
  | "DIALOG_GENERATION_MISMATCH"
  | "SCREENSHOT_UNAVAILABLE"
  | "PAUSED_BY_USER"
  | "ACTION_DENIED_BY_POLICY"
  | "APPROVAL_PENDING"
  | "APPROVAL_REJECTED"
  | "APPROVAL_EXPIRED"
  | "APPROVAL_INVALIDATED"
  | "FILE_SCHEME_ACCESS_REQUIRED"
  | "FILE_NOT_FOUND"
  | "FILE_ACCESS_DENIED"
  | "PAYLOAD_TOO_LARGE"
  | "TIMEOUT"
  | "CANCELLED"
  | "INVALID_PARAMS"
  | "INTERNAL_ERROR";

export interface EvalInput {
  awaitPromise?: boolean | null;
  expression: string;
  frameId?: string | null;
  returnByValue?: boolean | null;
  tabId: number;
}

export interface EvalOutput {
  documentGeneration: DocumentGeneration;
  exceptionMessage?: UntrustedPageContent | null;
  result?: UntrustedPageContent | null;
  tabId: number;
}

/**
 * In-flight execution occupancy dimension of a tab.
 */
export type ExecutionState = "idle" | "executing" | "draining";

export interface FillFormInput {
  fields: FormFieldEntry[];
  includeSnapshot?: boolean | null;
  submitTarget?: RefTarget | null;
  tabId: number;
}

export interface FillFormOutput {
  delta: ActionDelta;
  filledCount: number;
  tabId: number;
}

export interface FormFieldEntry {
  kind: FormFieldKind;
  target: RefTarget;
  value: string;
}

export type FormFieldKind = "text" | "select" | "checkbox" | "radio";

/**
 * Monotonic native-host process generation (stringified `u64`).
 */
export type HostGeneration = string;

/**
 * Human authority dimension of a tab or session.
 */
export type HumanAuthorityState = "active" | "paused" | "waiting_for_human";

export type HumanRequestStatus = "completed" | "approved" | "rejected" | "timed_out" | "cancelled";

/**
 * Unique identifier for a native-host or extension instance.
 */
export type InstanceId = string;

export type KeyModifier = "alt" | "control" | "meta" | "shift";

/**
 * Monotonic tab lease generation (stringified `u64`).
 */
export type LeaseGeneration = string;

export type LoadState = "commit" | "dom_content_loaded" | "load" | "network_idle";

export type MouseButton = "left" | "middle" | "right";

export type NavigateAction = "goto" | "back" | "forward" | "reload";

export interface NavigateInput {
  action: NavigateAction;
  includeSnapshot?: boolean | null;
  tabId: number;
  url?: string | null;
  waitUntil?: LoadState | null;
}

export interface NavigateOutput {
  delta: ActionDelta;
  tabId: number;
}

export interface NetworkEntry {
  errorText?: UntrustedPageContent | null;
  method: string;
  mimeType?: string | null;
  requestId: string;
  resourceType?: string | null;
  responseBody?: UntrustedPageContent | null;
  seq: SequenceNumber;
  status?: number | null;
  timestampMs: SafeU64;
  url: string;
}

export interface NetworkInput {
  clear?: boolean | null;
  includeBodies?: boolean | null;
  limit?: number | null;
  sinceSeq?: SequenceNumber | null;
  statusMax?: number | null;
  statusMin?: number | null;
  tabId: number;
  urlPattern?: string | null;
}

export interface NetworkOutput {
  bodiesEnabled: boolean;
  entries: NetworkEntry[];
  nextSeq: SequenceNumber;
  tabId: number;
  truncated: boolean;
}

/**
 * Unique identifier for an individual operation / side-effecting call.
 */
export type OperationId = string;

/**
 * Execution outcome classification for safe retry decisions.
 */
export type Outcome = "not_started" | "completed" | "unknown";

export type PointerAction = "hover" | "drag" | "move";

export interface PointerInput {
  action: PointerAction;
  endTarget?: RefTarget | null;
  includeSnapshot?: boolean | null;
  modifiers?: KeyModifier[] | null;
  steps?: number | null;
  tabId: number;
  target: RefTarget;
}

export interface PointerOutput {
  delta: ActionDelta;
  endPoint?: CoordinatePoint | null;
  startPoint: CoordinatePoint;
  tabId: number;
}

export interface PressKeyInput {
  includeSnapshot?: boolean | null;
  key: string;
  modifiers?: KeyModifier[] | null;
  tabId: number;
  target?: RefTarget | null;
}

export interface PressKeyOutput {
  delta: ActionDelta;
  tabId: number;
}

/**
 * Stable user-visible identifier for a Chrome profile.
 */
export type ProfileId = string;

/**
 * Summary of a discovered Chrome profile connected to the native host.
 */
export interface ProfileSummary {
  browserName: string;
  browserSessionId: BrowserSessionId;
  connected: boolean;
  extensionVersion: string;
  hostGeneration: HostGeneration;
  isDefault: boolean;
  profileId: ProfileId;
  profileLabel?: string | null;
}

/**
 * Structured protocol error returned in failed response envelopes.
 *
 * When `code` is [`ErrorCode::ApprovalPending`], `details` is required and
 * must conform to [`ApprovalPendingDetails`].
 */
export type ProtocolError = {
  code: ErrorCode;
  details?: unknown;
  message: string;
  outcome: Outcome;
  retryable: boolean;
};

export interface ReadTextInput {
  frameId?: string | null;
  maxBytes?: number | null;
  tabId: number;
  target?: RefTarget | null;
}

export interface ReadTextOutput {
  byteLength: number;
  content: UntrustedPageContent;
  documentGeneration: DocumentGeneration;
  tabId: number;
  truncated: boolean;
}

/**
 * Target specified either by snapshot element reference or viewport CSS coordinates.
 */
export type RefTarget =
  | {
      expectedAttachmentGeneration: AttachmentGeneration;
      expectedDocumentGeneration?: DocumentGeneration | null;
      frameId?: string | null;
      ref: ElementRef;
      type: "ref";
    }
  | {
      expectedDocumentGeneration: DocumentGeneration;
      type: "coords";
      x: number;
      y: number;
    };

export interface RequestHumanInput {
  prompt: string;
  reason: string;
  requireApproval?: boolean | null;
  tabId: number;
  timeoutMs?: SafeU64 | null;
}

export interface RequestHumanOutput {
  approvalId?: ApprovalId | null;
  elapsedMs: SafeU64;
  note?: string | null;
  status: HumanRequestStatus;
  tabId: number;
}

/**
 * Discriminated response body making contradictory success/error payloads unrepresentable.
 */
export type ResponseBody =
  | {
      result: CommandResponse;
      status: "ok";
    }
  | {
      error: ProtocolError;
      status: "error";
    };

/**
 * Rotating resume credential presented during authenticated `auth_response`.
 */
export interface ResumeCredentialClaim {
  resumeCredential: string;
  session: SessionHandle;
}

/**
 * Rotated resume credential issued inside `hello_ack.resumedSessions` or `resume_sessions_response`.
 */
export interface ResumedSessionInfo {
  leaseGeneration: LeaseGeneration;
  resumeCredential: string;
  session: SessionHandle;
}

export type SafeU64 = number;

/**
 * Image format used for browser screenshots.
 */
export type ScreenshotFormat = "jpeg" | "webp" | "png";

export interface ScreenshotInput {
  annotate?: boolean | null;
  clip?: ViewportRect | null;
  format?: ScreenshotFormat | null;
  fullPage?: boolean | null;
  maxDimension?: number | null;
  quality?: number | null;
  tabId: number;
}

export interface ScreenshotOutput {
  annotated: boolean;
  byteLength: number;
  dataBase64: string;
  devicePixelRatio: number;
  documentGeneration: DocumentGeneration;
  format: ScreenshotFormat;
  height: number;
  mimeType: string;
  tabId: number;
  width: number;
}

export type ScrollBehavior = "auto" | "smooth" | "instant";

export interface ScrollInput {
  behavior?: ScrollBehavior | null;
  deltaX: number;
  deltaY: number;
  includeSnapshot?: boolean | null;
  tabId: number;
  target?: RefTarget | null;
}

export interface ScrollOutput {
  delta: ActionDelta;
  scrollX: number;
  scrollY: number;
  tabId: number;
}

/**
 * Monotonic event or telemetry cursor sequence number (stringified `u64`).
 */
export type SequenceNumber = string;

/**
 * Opaque handle representing a fenced tab control session.
 */
export type SessionHandle = string;

/**
 * Fenced session lease identity returned when claiming or opening a controlled tab.
 */
export interface SessionLeaseInfo {
  attachmentGeneration?: AttachmentGeneration | null;
  browserSessionId: BrowserSessionId;
  documentGeneration?: DocumentGeneration | null;
  leaseGeneration: LeaseGeneration;
  profileId: ProfileId;
  resumeCredential?: string | null;
  sessionHandle: SessionHandle;
  tabId: number;
}

/**
 * Persistent extension settings synchronized with the native host.
 */
export interface Settings {
  autonomyMode: AutonomyMode;
  captureResponseBodies: boolean;
  domainRules: DomainRules;
  onboardingCompleted: boolean;
  profileLabel?: string | null;
  screenshotDefaultFormat: ScreenshotFormat;
  screenshotMaxDimension: number;
  showCursorFeedback: boolean;
  showTakeoverHud: boolean;
  uploadAllowedRoots: string[];
}

export interface SnapshotInput {
  compact?: boolean | null;
  frameId?: string | null;
  includeHidden?: boolean | null;
  interactiveOnly?: boolean | null;
  maxDepth?: number | null;
  maxNodes?: number | null;
  tabId: number;
}

export interface SnapshotOutput {
  attachmentGeneration: AttachmentGeneration;
  content: UntrustedPageContent;
  documentGeneration: DocumentGeneration;
  nodeCount: number;
  refs: SnapshotRefMeta[];
  tabId: number;
  title: string;
  titleTruncated: boolean;
  truncated: boolean;
  url: string;
  urlTruncated: boolean;
}

export interface SnapshotRefMeta {
  documentGeneration: DocumentGeneration;
  frameId?: string | null;
  name?: UntrustedPageContent | null;
  origin: string;
  ref: ElementRef;
  role: string;
}

/**
 * Reason an optional post-action inline snapshot (`includeSnapshot: true`) was skipped.
 */
export type SnapshotSkipReason =
  | "dialog_active"
  | "navigation_pending"
  | "deadline_insufficient"
  | "blocked_origin"
  | "authority_changed"
  | "tab_busy"
  | "output_budget_exceeded"
  | "capture_failed";

/**
 * Discriminated body for `stage_files_response`.
 */
export type StageFilesBody =
  | {
      /**
       * @minItems 1
       * @maxItems 64
       */
      staged: [StagedFileSummary, ...StagedFileSummary[]];
      status: "ok";
    }
  | {
      error: ProtocolError;
      status: "error";
    };

/**
 * Native-host-resolved file metadata scoped strictly within the private `stagingRoot`.
 *
 * Carried exclusively in `Envelope::UploadDispatch` (host→extension only).
 */
export interface StagedFileEntry {
  byteSize: SafeU64;
  fileName: string;
  stagedPath: string;
  stagingId: StagingId;
}

/**
 * Caller-facing summary returned by `stage_files_response` without exposing host paths.
 */
export interface StagedFileSummary {
  byteSize: SafeU64;
  fileName: string;
  stagingId: StagingId;
}

/**
 * Opaque staged file identifier passed to the extension on file uploads.
 */
export type StagingId = string;

/**
 * Profile selection is specified via the single authoritative `RequestEnvelope.profileId`.
 */
export interface StatusInput {}

export interface StatusOutput {
  activeDialogs: ActiveDialogEntry[];
  activeProfileId?: ProfileId | null;
  autonomyMode: AutonomyMode;
  browserSessionId?: BrowserSessionId | null;
  connected: boolean;
  controlledTabs: TabSummary[];
  hostGeneration?: HostGeneration | null;
  instanceId?: InstanceId | null;
  paused: boolean;
  pendingApprovals: ApprovalSummary[];
  profileId?: ProfileId | null;
  profileLabel?: string | null;
  profiles: ProfileSummary[];
  protocolVersion: number;
}

export interface TabClaimInput {
  reason?: string | null;
  tabId: number;
  takeover?: boolean | null;
}

export interface TabClaimOutput {
  lease: SessionLeaseInfo;
  tab: TabSummary;
}

export interface TabListInput {
  includeAll?: boolean | null;
}

export interface TabListOutput {
  tabs: TabSummary[];
}

export interface TabOpenInput {
  active?: boolean | null;
  claim?: boolean | null;
  /**
   * When `true`, captures a compact inline snapshot after claiming and waiting for initial load.
   * Rejected with `INVALID_PARAMS` when `claim == Some(false)`.
   */
  includeSnapshot?: boolean | null;
  url: string;
  windowId?: number | null;
}

export interface TabOpenOutput {
  lease?: SessionLeaseInfo | null;
  /**
   * Optional compact inline snapshot captured when `includeSnapshot` is `true` and the tab was claimed.
   * Mutually exclusive with `snapshot_skipped_reason`; all three snapshot fields are absent when unrequested.
   */
  snapshot?: SnapshotOutput | null;
  /**
   * Whether the DOM quieted within the bounded settle window for `snapshot` (`false` = did not quiet or settle skipped).
   * Present only when `snapshot` is `Some`.
   */
  snapshotSettled?: boolean | null;
  /**
   * Reason the requested inline snapshot was skipped. Mutually exclusive with `snapshot` and `snapshot_settled`.
   */
  snapshotSkippedReason?: SnapshotSkipReason | null;
  tab: TabSummary;
}

export interface TabReleaseInput {
  closeTab?: boolean | null;
  tabId: number;
}

export interface TabReleaseOutput {
  closed: boolean;
  released: boolean;
  tabId: number;
}

/**
 * Explicit 4-dimensional runtime state replacing a flattened single-enum tab state.
 *
 * `activeDialogGeneration` is the sole unambiguous indicator of an active dialog.
 */
export interface TabRuntimeState {
  activeDialogGeneration?: DialogGeneration | null;
  attachment: AttachmentState;
  execution: ExecutionState;
  humanAuthority: HumanAuthorityState;
}

/**
 * Metadata describing an open Chrome tab.
 */
export interface TabSummary {
  active: boolean;
  controlled: boolean;
  favIconUrl?: string | null;
  groupId?: number | null;
  leaseGeneration?: LeaseGeneration | null;
  runtimeState: TabRuntimeState;
  tabId: number;
  title: string;
  titleTruncated: boolean;
  url: string;
  urlTruncated: boolean;
  windowId: number;
}

export interface TypeInput {
  clearFirst?: boolean | null;
  delayMs?: number | null;
  includeSnapshot?: boolean | null;
  submit?: boolean | null;
  tabId: number;
  target?: RefTarget | null;
  text: string;
}

export interface TypeOutput {
  charsTyped: number;
  delta: ActionDelta;
  tabId: number;
}

/**
 * Provenance wrapper isolating untrusted web page content from control text.
 */
export interface UntrustedPageContent {
  boundary: string;
  content: string;
  origin: string;
}

/**
 * Caller-facing file upload command accepting opaque `stagingIds` only.
 *
 * The native host resolves staged files strictly inside its private
 * `stagingRoot` and forwards them exclusively via `Envelope::UploadDispatch`
 * (`kind: "upload_dispatch"`, host→extension only).
 */
export interface UploadFilesInput {
  dispatchEvents?: boolean | null;
  includeSnapshot?: boolean | null;
  /**
   * @minItems 1
   * @maxItems 64
   */
  stagingIds: [StagingId, ...StagingId[]];
  tabId: number;
  target: RefTarget;
}

export interface UploadFilesOutput {
  delta: ActionDelta;
  fileCount: number;
  tabId: number;
}

/**
 * Rectangle in root visual-viewport CSS pixels.
 */
export interface ViewportRect {
  height: number;
  width: number;
  x: number;
  y: number;
}

export type WaitCondition =
  | {
      expectedAttachmentGeneration: AttachmentGeneration;
      kind: "ref_state";
      ref: ElementRef;
      state: ElementWaitState;
    }
  | {
      kind: "text";
      present: boolean;
      text: string;
    }
  | {
      exact?: boolean | null;
      kind: "url";
      pattern: string;
    }
  | {
      kind: "load_state";
      state: LoadState;
    }
  | {
      active: boolean;
      kind: "dialog";
    }
  | {
      filenameContains?: string | null;
      kind: "download";
      state: DownloadState;
    }
  | {
      approvalId: ApprovalId;
      kind: "approval";
      targetStatus?: ApprovalStatus | null;
    };

export interface WaitInput {
  condition: WaitCondition;
  /**
   * Request an optional post-wait inline snapshot on `delta`.
   * Ignored when `condition.kind == "approval"` (no normal lease / `delta` is `None`).
   * Unsatisfied non-dialog `browser_wait` timeouts (without dialog interruption) omit all
   * three snapshot fields (`snapshot`, `snapshotSettled`, `snapshotSkippedReason`).
   */
  includeSnapshot?: boolean | null;
  tabId: number;
  timeoutMs?: SafeU64 | null;
}

export interface WaitOutput {
  delta?: ActionDelta | null;
  elapsedMs: SafeU64;
  matchedValue?: UntrustedPageContent | null;
  satisfied: boolean;
  tabId: number;
}
