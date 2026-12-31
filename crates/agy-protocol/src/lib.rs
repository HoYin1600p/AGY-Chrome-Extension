//! Wire protocol types, framing codec, and JSON Schema generation for AGY-Chrome-Extension.

pub mod commands;
pub mod envelope;
pub mod errors;
pub mod framing;
pub mod ids;
pub mod limits;
pub mod settings;

pub use commands::{
    ActionDelta, ActiveDialogEntry, ApprovalContinuation, ApprovalStatus, ApprovalSummary,
    AttachmentState, ClickInput, ClickOutput, CommandName, CommandRequest, CommandResponse,
    ConsoleEntry, ConsoleInput, ConsoleLevel, ConsoleOutput, CoordinatePoint, DialogAction,
    DialogInfo, DialogInput, DialogOutput, DialogType, DownloadAttributionConfidence,
    DownloadEntry, DownloadState, DownloadsInput, DownloadsOutput, ElementWaitState, EvalInput,
    EvalOutput, ExecutionState, FillFormInput, FillFormOutput, FormFieldEntry, FormFieldKind,
    HumanAuthorityState, HumanRequestStatus, KeyModifier, LoadState, MAX_SCREENSHOT_QUALITY,
    MAX_TAB_METADATA_LEN, MIN_SCREENSHOT_QUALITY, MouseButton, NavigateAction, NavigateInput,
    NavigateOutput, NetworkEntry, NetworkInput, NetworkOutput, PointerAction, PointerInput,
    PointerOutput, PressKeyInput, PressKeyOutput, ProfileSummary, ReadTextInput, ReadTextOutput,
    RefTarget, RequestHumanInput, RequestHumanOutput, ScreenshotInput, ScreenshotOutput,
    ScrollBehavior, ScrollInput, ScrollOutput, SessionLeaseInfo, SnapshotInput, SnapshotOutput,
    SnapshotRefMeta, SnapshotSkipReason, StagedFileEntry, StagedFileSummary, StatusInput,
    StatusOutput, TabClaimInput, TabClaimOutput, TabListInput, TabListOutput, TabOpenInput,
    TabOpenOutput, TabReleaseInput, TabReleaseOutput, TabRuntimeState, TabSummary, TypeInput,
    TypeOutput, UntrustedPageContent, UploadFilesInput, UploadFilesOutput, ViewportRect,
    WaitCondition, WaitInput, WaitOutput, truncate_metadata,
};
pub use envelope::{
    AuthChallengeEnvelope, AuthErrorEnvelope, AuthResponseEnvelope, BridgeEvent, CancelEnvelope,
    ClientDisconnectedEnvelope, Envelope, EventEnvelope, HelloAckEnvelope, HelloEnvelope,
    PingEnvelope, PongEnvelope, RequestEnvelope, ResponseBody, ResponseEnvelope,
    ResumeCredentialClaim, ResumeSessionsRequestEnvelope, ResumeSessionsResponseEnvelope,
    ResumedSessionInfo, SessionClosedEnvelope, StageFilesBody, StageFilesRequestEnvelope,
    StageFilesResponseEnvelope, TransportDirection, UploadDispatchEnvelope,
};
pub use errors::{ApprovalPendingDetails, AuthErrorCode, ErrorCode, Outcome, ProtocolError};
pub use framing::{
    FramingError, decode_frame, encode_frame, read_frame, read_frame_async, validate_frame_len,
    write_frame, write_frame_async,
};
pub use ids::{
    ApprovalId, AttachmentGeneration, BrowserSessionId, ConnectionId, DialogGeneration,
    DocumentGeneration, ELEMENT_REF_PATTERN, ElementRef, HEX64_PATTERN, HostGeneration, IdError,
    InstanceId, LeaseGeneration, MAX_SAFE_INT, OperationId, ProfileId, SafeU64, SequenceNumber,
    SessionHandle, StagingId, U64_DECIMAL_PATTERN, is_valid_hex64,
};
pub use limits::{
    DEFAULT_COMMAND_DEADLINE_MS, DEFAULT_MAX_CONCURRENT_SCREENSHOTS,
    DEFAULT_MCP_OUTPUT_BUDGET_BYTES, MAX_EXT_TO_NATIVE_BYTES, MAX_GLOBAL_QUEUED_BYTES,
    MAX_IPC_FRAME_BYTES, MAX_NATIVE_TO_EXT_BYTES, MAX_QUEUED_BYTES_PER_CLIENT,
    MAX_UPLOAD_FILES_PER_REQUEST, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN,
};
pub use settings::{
    AutonomyMode, DomainRules, MAX_SCREENSHOT_MAX_DIMENSION, MIN_SCREENSHOT_MAX_DIMENSION,
    ScreenshotFormat, Settings,
};
