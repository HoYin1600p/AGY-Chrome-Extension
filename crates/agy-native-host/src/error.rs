//! Error types for the native messaging host and IPC broker.

use agy_ipc::IpcError;
use agy_protocol::{FramingError, ProtocolError};
use thiserror::Error;

/// Errors returned by native host startup, I/O, handshake, and IPC operations.
#[derive(Debug, Error)]
pub enum NativeHostError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("native messaging framing error: {0}")]
    Framing(#[from] FramingError),
    #[error("protocol error: {0}")]
    Protocol(#[from] ProtocolError),
    #[error("IPC error: {0}")]
    Ipc(#[from] IpcError),
    #[error("native messaging queue backpressure: {0}")]
    Backpressure(String),
    #[error("native messaging handshake failed: {0}")]
    Handshake(String),
    #[error("invalid native host configuration: {0}")]
    InvalidConfig(String),
    #[error("native messaging writer channel closed")]
    WriterClosed,
    #[error("native host shutting down")]
    Shutdown,
}
