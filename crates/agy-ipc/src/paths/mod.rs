//! OS-private runtime directories, socket/pipe addressing, and owner verification.

use crate::error::IpcError;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::is_process_alive;
#[cfg(windows)]
pub use windows::{current_user_sid_string, is_process_alive};

/// Maximum encoded byte length for a macOS Unix domain socket path (`sun_path` 104 - NUL).
pub const MACOS_SUN_PATH_MAX_BYTES: usize = 103;

/// Maximum encoded byte length for a Linux Unix domain socket path (`sun_path` 108 - NUL).
pub const LINUX_SUN_PATH_MAX_BYTES: usize = 107;

/// Private directory permission bits on Unix.
pub const UNIX_PRIVATE_DIR_MODE: u32 = 0o700;

/// Private file/socket permission bits on Unix.
pub const UNIX_PRIVATE_FILE_MODE: u32 = 0o600;

/// Return the maximum allowed encoded byte length for Unix domain socket paths on this OS.
#[must_use]
pub const fn unix_sun_path_max_bytes() -> usize {
    if cfg!(target_os = "macos") {
        MACOS_SUN_PATH_MAX_BYTES
    } else {
        LINUX_SUN_PATH_MAX_BYTES
    }
}

/// Validate that `instance_hex16` is exactly 16 lowercase ASCII hexadecimal characters.
pub fn validate_instance_hex16(instance_hex16: &str) -> Result<(), IpcError> {
    if instance_hex16.len() != 16
        || !instance_hex16
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(IpcError::InvalidParams(
            "instance_hex16 must be exactly 16 lowercase hexadecimal characters".to_owned(),
        ));
    }
    Ok(())
}

/// Compute a deterministic 12-character lowercase hex SHA-256 prefix for a user SID string.
#[must_use]
pub fn sid_hash12(sid: &str) -> String {
    let digest = Sha256::digest(sid.as_bytes());
    hex::encode(&digest[..6])
}

/// Validate a Unix domain socket path against an explicit encoded-byte limit.
pub fn validate_unix_socket_path_for_limit(path: &Path, max_bytes: usize) -> Result<(), IpcError> {
    #[cfg(unix)]
    let byte_len = {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().len()
    };
    #[cfg(not(unix))]
    let byte_len = path.as_os_str().as_encoded_bytes().len();

    if byte_len == 0 {
        return Err(IpcError::InvalidParams(
            "Unix socket path must not be empty".to_owned(),
        ));
    }
    if byte_len > max_bytes {
        return Err(IpcError::InvalidParams(format!(
            "Unix socket path length ({byte_len} bytes) exceeds sun_path limit ({max_bytes} bytes)"
        )));
    }
    if path.as_os_str().as_encoded_bytes().contains(&0) {
        return Err(IpcError::InvalidParams(
            "Unix socket path must not contain NUL bytes".to_owned(),
        ));
    }
    Ok(())
}

/// Validate a Unix domain socket path against the current platform's `sun_path` limit minus NUL.
pub fn validate_unix_socket_path(path: &Path) -> Result<(), IpcError> {
    validate_unix_socket_path_for_limit(path, unix_sun_path_max_bytes())
}

/// Return all candidate OS-private runtime directories in preference order.
#[must_use]
pub fn candidate_runtime_dirs() -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        windows::candidate_runtime_dirs()
    }
    #[cfg(unix)]
    {
        unix::candidate_runtime_dirs()
    }
    #[cfg(not(any(unix, windows)))]
    {
        Vec::new()
    }
}

/// Return the primary OS-private runtime directory for this user.
pub fn primary_runtime_dir() -> Result<PathBuf, IpcError> {
    #[cfg(windows)]
    {
        windows::primary_runtime_dir()
    }
    #[cfg(unix)]
    {
        unix::primary_runtime_dir()
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(IpcError::InvalidParams(
            "HOME environment variable is missing or empty".to_owned(),
        ))
    }
}

/// Construct the canonical Windows Named Pipe or Unix domain socket address for an instance.
pub fn pipe_or_socket_path(instance_hex16: &str) -> Result<String, IpcError> {
    validate_instance_hex16(instance_hex16)?;

    #[cfg(windows)]
    {
        windows::pipe_or_socket_path(instance_hex16)
    }
    #[cfg(unix)]
    {
        unix::pipe_or_socket_path(instance_hex16)
    }
    #[cfg(not(any(unix, windows)))]
    {
        Err(IpcError::InvalidParams(
            "unsupported platform for local IPC endpoint addressing".to_owned(),
        ))
    }
}

/// Construct the IPC endpoint address scoped to `dir` (Unix uses `dir/<hex16>.sock`;
/// Windows always uses the SID-scoped Named Pipe namespace).
pub fn pipe_or_socket_path_in_dir(dir: &Path, instance_hex16: &str) -> Result<String, IpcError> {
    validate_instance_hex16(instance_hex16)?;

    #[cfg(windows)]
    {
        let _ = dir;
        windows::pipe_or_socket_path(instance_hex16)
    }
    #[cfg(unix)]
    {
        unix::pipe_or_socket_path_in_dir(dir, instance_hex16)
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = dir;
        Err(IpcError::InvalidParams(
            "unsupported platform for local IPC endpoint addressing".to_owned(),
        ))
    }
}

/// Create `path` if absent and verify it is a non-symlink private directory owned by the
/// current user (`0700` with no group/other bits on Unix).
pub fn ensure_private_dir(path: &Path) -> Result<(), IpcError> {
    if path.as_os_str().is_empty() {
        return Err(IpcError::InvalidParams(
            "runtime directory path must not be empty".to_owned(),
        ));
    }

    let existed = match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            reject_symlink_or_reparse(path, &meta)?;
            if !meta.is_dir() {
                return Err(IpcError::InvalidParams(format!(
                    "runtime path exists and is not a directory: {}",
                    path.display()
                )));
            }
            true
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => return Err(IpcError::Io(err)),
    };

    if !existed {
        #[cfg(unix)]
        unix::create_private_dir(path)?;
        #[cfg(windows)]
        windows::create_private_dir(path)?;
        #[cfg(not(any(unix, windows)))]
        std::fs::create_dir_all(path)?;
    } else {
        #[cfg(windows)]
        windows::repair_private_dir_if_needed(path)?;
    }

    verify_private_dir(path)
}

pub(super) fn reject_symlink_or_reparse(
    path: &Path,
    meta: &std::fs::Metadata,
) -> Result<(), IpcError> {
    if meta.file_type().is_symlink() {
        return Err(IpcError::InvalidParams(format!(
            "runtime directory must not be a symlink: {}",
            path.display()
        )));
    }
    #[cfg(windows)]
    windows::reject_reparse_point(path, meta)?;
    Ok(())
}

/// Verify an existing directory is not a symlink and is owned by the current user with a
/// private ACL (`0700` with no group/other bits on Unix; protected current-user-only DACL
/// on Windows).
pub fn verify_private_dir(path: &Path) -> Result<(), IpcError> {
    let meta = std::fs::symlink_metadata(path)?;
    reject_symlink_or_reparse(path, &meta)?;
    if !meta.is_dir() {
        return Err(IpcError::InvalidParams(format!(
            "runtime path is not a directory: {}",
            path.display()
        )));
    }

    #[cfg(unix)]
    unix::verify_private_dir_security(path, &meta)?;
    #[cfg(windows)]
    windows::verify_private_dir_security(path)?;

    Ok(())
}

#[cfg(any(windows, unix))]
pub(super) fn push_unique(list: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !list.iter().any(|existing| existing == &candidate) {
        list.push(candidate);
    }
}
