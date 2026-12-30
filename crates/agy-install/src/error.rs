//! Error types for the installer, uninstaller, and doctor crate.

use std::path::PathBuf;
use thiserror::Error;

/// Errors returned by `agy-install` operations.
#[derive(Debug, Error)]
pub enum InstallError {
    /// Extension ID did not match Chrome's 32 lowercase `a`-`p` format.
    #[error(
        "invalid Chrome extension ID {id:?}: must be exactly 32 lowercase characters in 'a'..='p'"
    )]
    InvalidExtensionId { id: String },

    /// At least one extension ID is required to generate an NMH manifest.
    #[error("at least one extension ID is required")]
    NoExtensionIds,

    /// Unknown browser name passed to CLI or parser.
    #[error("unknown browser {name:?}")]
    UnknownBrowser { name: String },

    /// Target binary does not exist or is invalid.
    #[error("binary path is invalid or missing: {path}")]
    InvalidBinaryPath { path: PathBuf },

    /// No Native Messaging manifest location could be determined on this platform.
    #[error("could not resolve Native Messaging host path for {browser}")]
    UnsupportedLocation { browser: String },

    /// Native Messaging manifest contains non-UTF-8 path or invalid data.
    #[error("manifest path is not valid UTF-8: {path}")]
    NonUtf8Path { path: PathBuf },

    /// Manifest JSON serialization/deserialization failed.
    #[error("manifest JSON error: {0}")]
    Json(#[from] serde_json::Error),

    /// Filesystem I/O failure.
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    /// Windows Registry operation failed.
    #[cfg(windows)]
    #[error("registry error on HKCU\\{key}: OS error {code}")]
    Registry { key: String, code: u32 },

    /// IPC discovery or validation error.
    #[error("IPC error: {0}")]
    Ipc(String),
}
