//! Error types and protocol error code mapping for `agy-ipc`.

use agy_protocol::{ErrorCode, Outcome, ProtocolError};
use serde::{Deserialize, Serialize};
use std::io;
use thiserror::Error;

/// Non-secret summary of a discovered browser profile instance.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProfileCandidate {
    pub instance_id: String,
    pub profile_id: String,
    pub browser_session_id: String,
    pub host_generation: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    pub browser_name: String,
    pub extension_version: String,
    pub pid: u32,
}

/// Errors produced by OS-private IPC paths, transport, authentication, and profile registry.
#[derive(Debug, Error)]
pub enum IpcError {
    #[error("no connected browser profile found")]
    NoConnectedProfile,

    #[error("browser profile not found: {profile_id}")]
    ProfileNotFound { profile_id: String },

    #[error("multiple browser profiles are connected; specify profileId")]
    AmbiguousProfile { candidates: Vec<ProfileCandidate> },

    #[error("duplicate live sessions share profileId {profile_id}")]
    DuplicateProfileId {
        profile_id: String,
        candidates: Vec<ProfileCandidate>,
    },

    #[error("IPC connection closed: {0}")]
    Disconnected(String),

    #[error("IPC authentication failed: {0}")]
    AuthFailed(String),

    #[error("protocol version mismatch: {0}")]
    ProtocolVersionMismatch(String),

    #[error("IPC operation timed out: {0}")]
    Timeout(String),

    #[error("invalid IPC parameter: {0}")]
    InvalidParams(String),

    #[error("IPC framing error: {0}")]
    Framing(#[from] agy_protocol::FramingError),

    #[error("IPC I/O error: {0}")]
    Io(#[from] io::Error),

    #[error("JSON serialization error: {0}")]
    Json(#[from] serde_json::Error),
}

impl IpcError {
    /// Map this IPC error to the canonical wire [`ErrorCode`].
    #[must_use]
    pub fn error_code(&self) -> ErrorCode {
        match self {
            Self::NoConnectedProfile => ErrorCode::NoConnectedProfile,
            Self::ProfileNotFound { .. } => ErrorCode::ProfileNotFound,
            Self::AmbiguousProfile { .. } => ErrorCode::AmbiguousProfile,
            Self::DuplicateProfileId { .. } => ErrorCode::DuplicateProfileId,
            Self::Disconnected(_) => ErrorCode::IpcDisconnected,
            Self::AuthFailed(_) => ErrorCode::AuthFailed,
            Self::ProtocolVersionMismatch(_) => ErrorCode::ProtocolVersionMismatch,
            Self::Timeout(_) => ErrorCode::Timeout,
            Self::InvalidParams(_) => ErrorCode::InvalidParams,
            Self::Framing(err) => match err {
                agy_protocol::FramingError::Io(io_err)
                    if matches!(
                        io_err.kind(),
                        io::ErrorKind::BrokenPipe
                            | io::ErrorKind::ConnectionReset
                            | io::ErrorKind::ConnectionAborted
                            | io::ErrorKind::UnexpectedEof
                    ) =>
                {
                    ErrorCode::IpcDisconnected
                }
                _ => ErrorCode::InvalidParams,
            },
            Self::Io(io_err) => match io_err.kind() {
                io::ErrorKind::TimedOut => ErrorCode::Timeout,
                io::ErrorKind::BrokenPipe
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::ConnectionAborted
                | io::ErrorKind::NotConnected
                | io::ErrorKind::UnexpectedEof => ErrorCode::IpcDisconnected,
                _ => ErrorCode::IpcDisconnected,
            },
            Self::Json(_) => ErrorCode::InvalidParams,
        }
    }

    /// Convert this error into a structured [`ProtocolError`] with safe non-secret details.
    #[must_use]
    pub fn to_protocol_error(&self, outcome: Outcome) -> ProtocolError {
        let retryable = matches!(self, Self::Timeout(_) | Self::Disconnected(_));
        let mut err = ProtocolError::new(self.error_code(), self.to_string(), retryable, outcome);
        match self {
            Self::AmbiguousProfile { candidates } => {
                err = err.with_details(serde_json::json!({ "candidates": candidates }));
            }
            Self::DuplicateProfileId {
                profile_id,
                candidates,
            } => {
                err = err.with_details(serde_json::json!({
                    "profileId": profile_id,
                    "candidates": candidates,
                }));
            }
            Self::ProfileNotFound { profile_id } => {
                err = err.with_details(serde_json::json!({ "profileId": profile_id }));
            }
            _ => {}
        }
        err
    }

    /// Return true when an I/O failure indicates the endpoint is definitively absent or refused.
    #[must_use]
    pub fn is_endpoint_missing(&self) -> bool {
        matches!(
            self,
            Self::Io(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::NotFound | io::ErrorKind::ConnectionRefused
                )
        )
    }
}
