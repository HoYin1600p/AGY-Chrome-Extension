//! Error types and MCP error-result conversion for `agy-mcp`.

use agy_protocol::{ErrorCode, Outcome, ProtocolError};
use rmcp::model::{CallToolResult, ContentBlock};
use thiserror::Error;

/// Error returned by the MCP bridge client pool or server layer.
#[derive(Debug, Error)]
pub enum McpBridgeError {
    /// Structured error preserving all wire fields from `agy-protocol`.
    #[error("{0}")]
    Protocol(#[from] ProtocolError),

    /// Unexpected transport or runtime I/O error outside a wire `ProtocolError`.
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

impl McpBridgeError {
    /// Convert any bridge error into an authoritative [`ProtocolError`].
    #[must_use]
    pub fn into_protocol_error(self) -> ProtocolError {
        match self {
            Self::Protocol(err) => err,
            Self::Io(err) => ProtocolError::new(
                ErrorCode::IpcDisconnected,
                err.to_string(),
                false,
                Outcome::Unknown,
            ),
        }
    }

    /// Borrow or convert into a structured JSON value preserving `code`, `message`,
    /// `retryable`, `outcome`, and optional `details`.
    #[must_use]
    pub fn to_error_json(err: &ProtocolError) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        map.insert(
            "code".to_owned(),
            serde_json::Value::String(err.code.as_str().to_owned()),
        );
        map.insert(
            "message".to_owned(),
            serde_json::Value::String(err.message.clone()),
        );
        map.insert(
            "retryable".to_owned(),
            serde_json::Value::Bool(err.retryable),
        );
        let outcome = match err.outcome {
            Outcome::NotStarted => "not_started",
            Outcome::Completed => "completed",
            Outcome::Unknown => "unknown",
        };
        map.insert(
            "outcome".to_owned(),
            serde_json::Value::String(outcome.to_owned()),
        );
        if let Some(ref details) = err.details {
            map.insert("details".to_owned(), details.clone());
        }
        serde_json::Value::Object(map)
    }

    /// Convert a [`ProtocolError`] into an MCP tool-level error result (`isError: true`).
    #[must_use]
    pub fn protocol_error_to_call_result(err: &ProtocolError) -> CallToolResult {
        let json = Self::to_error_json(err);
        let text = serde_json::to_string(&json).unwrap_or_else(|_| {
            format!(
                "{{\"code\":\"INTERNAL_ERROR\",\"message\":{:?},\"retryable\":false,\"outcome\":\"unknown\"}}",
                err.message
            )
        });
        CallToolResult::error(vec![ContentBlock::text(text)])
    }
}

impl From<McpBridgeError> for CallToolResult {
    fn from(err: McpBridgeError) -> Self {
        let proto = err.into_protocol_error();
        McpBridgeError::protocol_error_to_call_result(&proto)
    }
}

/// Convert a [`serde_json::Error`] into a structured `INVALID_PARAMS` [`ProtocolError`].
#[must_use]
pub fn invalid_params_error(message: impl Into<String>) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::InvalidParams,
        message,
        false,
        Outcome::NotStarted,
    )
}
