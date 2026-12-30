//! Unix-specific runtime directory discovery, socket path construction, permission checks,
//! and process liveness probing.

use crate::error::IpcError;
use std::path::{Path, PathBuf};

use super::{UNIX_PRIVATE_DIR_MODE, push_unique, validate_unix_socket_path};

fn current_euid() -> u32 {
    // SAFETY: geteuid() has no preconditions and never fails.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { libc::geteuid() }
}

pub(super) fn candidate_runtime_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join(".agy-chrome").join("run"));
            }
        }
    }

    #[cfg(not(target_os = "macos"))]
    {
        if let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
            && !xdg.is_empty()
        {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join("agy-chrome"));
            }
        }

        let uid = current_euid();
        push_unique(
            &mut dirs,
            PathBuf::from(format!("/run/user/{uid}/agy-chrome")),
        );

        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join(".agy-chrome").join("run"));
            }
        }
    }

    dirs
}

pub(super) fn primary_runtime_dir() -> Result<PathBuf, IpcError> {
    #[cfg(not(target_os = "macos"))]
    {
        // Prefer XDG_RUNTIME_DIR if set; otherwise prefer /run/user/<uid>/agy-chrome
        // when its parent exists, else fall back to ~/.agy-chrome/run.
        if let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
            && !xdg.is_empty()
        {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                return Ok(p.join("agy-chrome"));
            }
        }
        let uid = current_euid();
        let run_user = PathBuf::from(format!("/run/user/{uid}"));
        if run_user.is_dir() {
            return Ok(run_user.join("agy-chrome"));
        }
        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                return Ok(p.join(".agy-chrome").join("run"));
            }
        }
        Err(IpcError::InvalidParams(
            "unable to determine private runtime directory (set XDG_RUNTIME_DIR or HOME)"
                .to_owned(),
        ))
    }

    #[cfg(target_os = "macos")]
    {
        candidate_runtime_dirs().into_iter().next().ok_or_else(|| {
            IpcError::InvalidParams("HOME environment variable is missing or empty".to_owned())
        })
    }
}

pub(super) fn pipe_or_socket_path(instance_hex16: &str) -> Result<String, IpcError> {
    let dir = primary_runtime_dir()?;
    pipe_or_socket_path_in_dir(&dir, instance_hex16)
}

pub(super) fn pipe_or_socket_path_in_dir(
    dir: &Path,
    instance_hex16: &str,
) -> Result<String, IpcError> {
    let sock = dir.join(format!("{instance_hex16}.sock"));
    validate_unix_socket_path(&sock)?;
    sock.into_os_string()
        .into_string()
        .map_err(|_| IpcError::InvalidParams("Unix socket path is not valid UTF-8".to_owned()))
}

pub(super) fn create_private_dir(path: &Path) -> Result<(), IpcError> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true).mode(UNIX_PRIVATE_DIR_MODE);
    builder.create(path)?;
    // Explicitly apply 0700 to defeat restrictive/permissive umask edge cases.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(UNIX_PRIVATE_DIR_MODE))?;
    Ok(())
}

pub(super) fn verify_private_dir_security(
    path: &Path,
    meta: &std::fs::Metadata,
) -> Result<(), IpcError> {
    use std::os::unix::fs::MetadataExt;

    let euid = current_euid();
    if meta.uid() != euid {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} is owned by uid {}, expected {euid}",
            path.display(),
            meta.uid()
        )));
    }
    let mode = meta.mode() & 0o777;
    if (mode & 0o077) != 0 {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} has overly permissive mode {:04o} (must have no group/other bits)",
            path.display(),
            mode
        )));
    }
    Ok(())
}

/// Best-effort check whether a process ID is currently alive.
pub fn is_process_alive(pid: u32) -> Option<bool> {
    if pid == 0 {
        return Some(false);
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return None;
    };
    // SAFETY: Signal 0 performs existence/permission check without delivering a signal.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let rc = unsafe { libc::kill(raw_pid, 0) };
    if rc == 0 {
        return Some(true);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => Some(false),
        Some(libc::EPERM) => Some(true),
        _ => None,
    }
}
