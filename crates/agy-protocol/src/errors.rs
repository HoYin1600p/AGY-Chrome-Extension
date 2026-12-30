//! Structured wire error codes, side-effect outcomes, and error payloads.

use crate::ids::{ApprovalId, OperationId, SafeU64};
use serde::{Deserialize, Serialize};
use std::fmt;

/// Machine-readable wire error codes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NoConnectedProfile,
    ProfileNotFound,
    AmbiguousProfile,
    DuplicateProfileId,
    IpcDisconnected,
    AuthFailed,
    ProtocolVersionMismatch,
    TabNotFound,
    TabNotControlled,
    TabLeaseConflict,
    OwnOriginBlocked,
    ProtectedOrigin,
    AttachDenied,
    AttachBlockedByExtensionFrame,
    DebuggerDetachedByUser,
    CdpCommandFailed,
    StaleElementRef,
    ElementNotFound,
    ElementNotVisible,
    ElementOccluded,
    FrameNotFound,
    DialogNotActive,
    DialogGenerationMismatch,
    ScreenshotUnavailable,
    PausedByUser,
    ActionDeniedByPolicy,
    ApprovalPending,
    ApprovalRejected,
    ApprovalExpired,
    ApprovalInvalidated,
    FileSchemeAccessRequired,
    FileNotFound,
    FileAccessDenied,
    PayloadTooLarge,
    Timeout,
    Cancelled,
    InvalidParams,
    InternalError,
}

impl ErrorCode {
    /// Complete ordered list of all 38 protocol error codes.
    pub const ALL: [ErrorCode; 38] = [
        ErrorCode::NoConnectedProfile,
        ErrorCode::ProfileNotFound,
        ErrorCode::AmbiguousProfile,
        ErrorCode::DuplicateProfileId,
        ErrorCode::IpcDisconnected,
        ErrorCode::AuthFailed,
        ErrorCode::ProtocolVersionMismatch,
        ErrorCode::TabNotFound,
        ErrorCode::TabNotControlled,
        ErrorCode::TabLeaseConflict,
        ErrorCode::OwnOriginBlocked,
        ErrorCode::ProtectedOrigin,
        ErrorCode::AttachDenied,
        ErrorCode::AttachBlockedByExtensionFrame,
        ErrorCode::DebuggerDetachedByUser,
        ErrorCode::CdpCommandFailed,
        ErrorCode::StaleElementRef,
        ErrorCode::ElementNotFound,
        ErrorCode::ElementNotVisible,
        ErrorCode::ElementOccluded,
        ErrorCode::FrameNotFound,
        ErrorCode::DialogNotActive,
        ErrorCode::DialogGenerationMismatch,
        ErrorCode::ScreenshotUnavailable,
        ErrorCode::PausedByUser,
        ErrorCode::ActionDeniedByPolicy,
        ErrorCode::ApprovalPending,
        ErrorCode::ApprovalRejected,
        ErrorCode::ApprovalExpired,
        ErrorCode::ApprovalInvalidated,
        ErrorCode::FileSchemeAccessRequired,
        ErrorCode::FileNotFound,
        ErrorCode::FileAccessDenied,
        ErrorCode::PayloadTooLarge,
        ErrorCode::Timeout,
        ErrorCode::Cancelled,
        ErrorCode::InvalidParams,
        ErrorCode::InternalError,
    ];

    /// Zero-allocation canonical `SCREAMING_SNAKE_CASE` wire code name.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::NoConnectedProfile => "NO_CONNECTED_PROFILE",
            Self::ProfileNotFound => "PROFILE_NOT_FOUND",
            Self::AmbiguousProfile => "AMBIGUOUS_PROFILE",
            Self::DuplicateProfileId => "DUPLICATE_PROFILE_ID",
            Self::IpcDisconnected => "IPC_DISCONNECTED",
            Self::AuthFailed => "AUTH_FAILED",
            Self::ProtocolVersionMismatch => "PROTOCOL_VERSION_MISMATCH",
            Self::TabNotFound => "TAB_NOT_FOUND",
            Self::TabNotControlled => "TAB_NOT_CONTROLLED",
            Self::TabLeaseConflict => "TAB_LEASE_CONFLICT",
            Self::OwnOriginBlocked => "OWN_ORIGIN_BLOCKED",
            Self::ProtectedOrigin => "PROTECTED_ORIGIN",
            Self::AttachDenied => "ATTACH_DENIED",
            Self::AttachBlockedByExtensionFrame => "ATTACH_BLOCKED_BY_EXTENSION_FRAME",
            Self::DebuggerDetachedByUser => "DEBUGGER_DETACHED_BY_USER",
            Self::CdpCommandFailed => "CDP_COMMAND_FAILED",
            Self::StaleElementRef => "STALE_ELEMENT_REF",
            Self::ElementNotFound => "ELEMENT_NOT_FOUND",
            Self::ElementNotVisible => "ELEMENT_NOT_VISIBLE",
            Self::ElementOccluded => "ELEMENT_OCCLUDED",
            Self::FrameNotFound => "FRAME_NOT_FOUND",
            Self::DialogNotActive => "DIALOG_NOT_ACTIVE",
            Self::DialogGenerationMismatch => "DIALOG_GENERATION_MISMATCH",
            Self::ScreenshotUnavailable => "SCREENSHOT_UNAVAILABLE",
            Self::PausedByUser => "PAUSED_BY_USER",
            Self::ActionDeniedByPolicy => "ACTION_DENIED_BY_POLICY",
            Self::ApprovalPending => "APPROVAL_PENDING",
            Self::ApprovalRejected => "APPROVAL_REJECTED",
            Self::ApprovalExpired => "APPROVAL_EXPIRED",
            Self::ApprovalInvalidated => "APPROVAL_INVALIDATED",
            Self::FileSchemeAccessRequired => "FILE_SCHEME_ACCESS_REQUIRED",
            Self::FileNotFound => "FILE_NOT_FOUND",
            Self::FileAccessDenied => "FILE_ACCESS_DENIED",
            Self::PayloadTooLarge => "PAYLOAD_TOO_LARGE",
            Self::Timeout => "TIMEOUT",
            Self::Cancelled => "CANCELLED",
            Self::InvalidParams => "INVALID_PARAMS",
            Self::InternalError => "INTERNAL_ERROR",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Execution outcome classification for safe retry decisions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    /// The operation provably did not start executing side effects.
    NotStarted,
    /// The operation completed before the error occurred (e.g. post-read failure).
    Completed,
    /// Whether side effects occurred cannot be determined; do not auto-retry mutations.
    Unknown,
}

/// Typed `details` payload required for `APPROVAL_PENDING` errors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalPendingDetails {
    pub approval_id: ApprovalId,
    pub operation_id: OperationId,
    pub expires_at_ms: SafeU64,
}

/// Narrowed error code subset permitted in pre-request `auth_error` envelopes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum AuthErrorCode {
    AuthFailed,
    ProtocolVersionMismatch,
}

impl AuthErrorCode {
    /// Return the zero-allocation wire code string.
    #[must_use]
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::AuthFailed => "AUTH_FAILED",
            Self::ProtocolVersionMismatch => "PROTOCOL_VERSION_MISMATCH",
        }
    }
}

impl fmt::Display for AuthErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ProtocolErrorRaw {
    code: ErrorCode,
    message: String,
    retryable: bool,
    outcome: Outcome,
    #[serde(default)]
    details: Option<serde_json::Value>,
}

/// Structured protocol error returned in failed response envelopes.
///
/// When `code` is [`ErrorCode::ApprovalPending`], `details` is required and
/// must conform to [`ApprovalPendingDetails`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(
    rename_all = "camelCase",
    deny_unknown_fields,
    try_from = "ProtocolErrorRaw"
)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
    pub outcome: Outcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl ProtocolError {
    /// Construct a new protocol error without optional details.
    #[must_use]
    pub fn new(
        code: ErrorCode,
        message: impl Into<String>,
        retryable: bool,
        outcome: Outcome,
    ) -> Self {
        Self {
            code,
            message: message.into(),
            retryable,
            outcome,
            details: None,
        }
    }

    /// Attach structured details to this error.
    #[must_use]
    pub fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }

    /// Construct an `APPROVAL_PENDING` error with typed [`ApprovalPendingDetails`].
    #[must_use]
    pub fn approval_pending(message: impl Into<String>, details: ApprovalPendingDetails) -> Self {
        Self::new(
            ErrorCode::ApprovalPending,
            message,
            false,
            Outcome::NotStarted,
        )
        .with_details(serde_json::to_value(details).expect("serialize ApprovalPendingDetails"))
    }

    /// Validate conditional payload invariants (e.g., `APPROVAL_PENDING` requires an object
    /// conforming to `ApprovalPendingDetails`).
    pub fn validate(&self) -> Result<(), String> {
        if self.code == ErrorCode::ApprovalPending {
            let Some(ref details) = self.details else {
                return Err(
                    "APPROVAL_PENDING requires details conforming to ApprovalPendingDetails"
                        .to_owned(),
                );
            };
            if !details.is_object() {
                return Err(
                    "APPROVAL_PENDING details must be a JSON object conforming to ApprovalPendingDetails"
                        .to_owned(),
                );
            }
            serde_json::from_value::<ApprovalPendingDetails>(details.clone()).map_err(|err| {
                format!("APPROVAL_PENDING details must conform to ApprovalPendingDetails: {err}")
            })?;
        }
        Ok(())
    }
}

impl TryFrom<ProtocolErrorRaw> for ProtocolError {
    type Error = String;

    fn try_from(raw: ProtocolErrorRaw) -> Result<Self, Self::Error> {
        let err = Self {
            code: raw.code,
            message: raw.message,
            retryable: raw.retryable,
            outcome: raw.outcome,
            details: raw.details,
        };
        err.validate()?;
        Ok(err)
    }
}

impl fmt::Display for ProtocolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ProtocolError {}
