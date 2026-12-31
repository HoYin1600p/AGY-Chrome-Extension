//! Path sanitization, cross-platform canonical root containment, and safe
//! non-reparse source file opening.

#[cfg(windows)]
use super::WINDOWS_MAX_CHROME_PATH_LEN;
use super::{MAX_FILE_BYTES, is_symlink_or_reparse};
use agy_protocol::{ErrorCode, Outcome, ProtocolError};
use std::fs::{self, File, OpenOptions};
use std::path::{Component, Path, PathBuf};
use tracing::warn;

/// Strip Windows verbatim prefix (`\\?\` / `\\?\UNC\`) and enforce `< 260` path length
/// for Chrome-facing paths.
pub fn format_chrome_path(path: &Path) -> Result<String, ProtocolError> {
    let canonical = fs::canonicalize(path).map_err(|err| {
        ProtocolError::new(
            ErrorCode::FileNotFound,
            format!("failed to canonicalize staging path: {err}"),
            false,
            Outcome::NotStarted,
        )
    })?;

    #[cfg(windows)]
    {
        let raw = canonical.to_string_lossy().replace('/', "\\");
        let stripped = if let Some(rest) = raw.strip_prefix("\\\\?\\UNC\\") {
            format!("\\\\{rest}")
        } else if let Some(rest) = raw.strip_prefix("\\\\?\\") {
            rest.to_owned()
        } else {
            raw
        };
        let utf16_len = stripped.encode_utf16().count();
        if utf16_len >= WINDOWS_MAX_CHROME_PATH_LEN {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!(
                    "resolved path length ({utf16_len}) exceeds Chrome Windows MAX_PATH limit (< {WINDOWS_MAX_CHROME_PATH_LEN})"
                ),
                false,
                Outcome::NotStarted,
            ));
        }
        Ok(stripped)
    }

    #[cfg(not(windows))]
    {
        canonical.into_os_string().into_string().map_err(|_| {
            ProtocolError::new(
                ErrorCode::InvalidParams,
                "resolved staging path is not valid UTF-8",
                false,
                Outcome::NotStarted,
            )
        })
    }
}

/// Sanitize a source file's basename while preserving valid original names so Blink
/// reports the expected `File.name`.
pub fn sanitize_basename(raw_path: &str) -> Result<String, ProtocolError> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return Err(ProtocolError::new(
            ErrorCode::InvalidParams,
            "source file path must not be empty or contain NUL bytes",
            false,
            Outcome::NotStarted,
        ));
    }
    if raw_path.ends_with('/') || raw_path.ends_with('\\') {
        return Err(ProtocolError::new(
            ErrorCode::InvalidParams,
            "source file path must point to a file, not a directory",
            false,
            Outcome::NotStarted,
        ));
    }
    // Extract basename across both POSIX and Windows separators.
    let base = raw_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '.']);
    if base.is_empty() || base == "." || base == ".." {
        return Err(ProtocolError::new(
            ErrorCode::InvalidParams,
            "source file path has an invalid basename",
            false,
            Outcome::NotStarted,
        ));
    }

    let mut out = String::with_capacity(base.len());
    for ch in base.chars() {
        let forbidden =
            ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*');
        if forbidden {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    let trimmed = out.trim_end_matches([' ', '.']).to_owned();
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return Err(ProtocolError::new(
            ErrorCode::InvalidParams,
            "source file basename is empty after sanitization",
            false,
            Outcome::NotStarted,
        ));
    }

    // Prefix Windows reserved device names (`CON`, `NUL`, `COM1`, etc.).
    let stem = trimmed.split('.').next().unwrap_or("");
    let upper = stem.to_ascii_uppercase();
    let is_reserved = matches!(
        upper.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    );
    let safe = if is_reserved {
        format!("_{trimmed}")
    } else {
        trimmed
    };

    // Keep filename bounded so `<stagingRoot>/<staging_id>/<name>` fits cleanly.
    const MAX_BASENAME_CHARS: usize = 128;
    if safe.chars().count() <= MAX_BASENAME_CHARS {
        return Ok(safe);
    }
    if let Some((stem_part, ext)) = safe.rsplit_once('.')
        && !stem_part.is_empty()
        && ext.chars().count() <= 16
    {
        let keep = MAX_BASENAME_CHARS.saturating_sub(ext.chars().count() + 1);
        let prefix: String = stem_part.chars().take(keep).collect();
        return Ok(format!("{prefix}.{ext}"));
    }
    Ok(safe.chars().take(MAX_BASENAME_CHARS).collect())
}

/// Canonicalize configured `uploadAllowedRoots` into valid absolute directories.
/// Non-existent, non-directory, or symlinked entries are skipped with warnings (fail closed).
#[must_use]
pub fn canonicalize_allowed_roots(raw_roots: &[String]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    for raw in raw_roots {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let path = Path::new(trimmed);
        if !path.is_absolute() {
            warn!(root = %trimmed, "ignoring non-absolute uploadAllowedRoot");
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(path) else {
            warn!(root = %trimmed, "ignoring missing or unreadable uploadAllowedRoot");
            continue;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            warn!(root = %trimmed, "ignoring symlink or non-directory uploadAllowedRoot");
            continue;
        }
        match fs::canonicalize(path) {
            Ok(canon) => {
                if !out.iter().any(|existing| paths_equal(&canon, existing)) {
                    out.push(canon);
                }
            }
            Err(err) => {
                warn!(root = %trimmed, error = %err, "failed to canonicalize uploadAllowedRoot");
            }
        }
    }
    out
}

/// Return `true` iff `canonical_path` is strictly contained inside `canonical_root`
/// using component-wise prefix matching (case-insensitive on Windows).
#[must_use]
pub fn is_path_within_root(canonical_path: &Path, canonical_root: &Path) -> bool {
    let mut path_comps = canonical_path.components();
    for root_comp in canonical_root.components() {
        let Some(p_comp) = path_comps.next() else {
            return false;
        };
        if !components_equal(&p_comp, &root_comp) {
            return false;
        }
    }
    true
}

/// Return `true` iff `canonical_path` is contained inside any root in `allowed_roots`.
#[must_use]
pub fn is_path_allowed(canonical_path: &Path, allowed_roots: &[PathBuf]) -> bool {
    allowed_roots
        .iter()
        .any(|root| is_path_within_root(canonical_path, root))
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    let mut ac = a.components();
    let mut bc = b.components();
    loop {
        match (ac.next(), bc.next()) {
            (Some(x), Some(y)) => {
                if !components_equal(&x, &y) {
                    return false;
                }
            }
            (None, None) => return true,
            _ => return false,
        }
    }
}

fn components_equal(a: &Component<'_>, b: &Component<'_>) -> bool {
    #[cfg(windows)]
    {
        match (a, b) {
            (Component::Prefix(pa), Component::Prefix(pb)) => pa
                .as_os_str()
                .to_string_lossy()
                .eq_ignore_ascii_case(&pb.as_os_str().to_string_lossy()),
            (Component::RootDir, Component::RootDir) => true,
            (Component::Normal(na), Component::Normal(nb)) => {
                na.to_string_lossy().to_lowercase() == nb.to_string_lossy().to_lowercase()
            }
            _ => a == b,
        }
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

// ---------------------------------------------------------------------------
// Safe nonblocking / non-reparse source file open
// ---------------------------------------------------------------------------

pub(super) struct OpenedSource {
    pub(super) file: File,
    pub(super) canonical_path: PathBuf,
    pub(super) byte_size: u64,
}

pub(super) fn open_source_safe(
    raw_path: &str,
    allowed_roots: &[PathBuf],
) -> Result<OpenedSource, ProtocolError> {
    if allowed_roots.is_empty() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "uploadAllowedRoots is empty; configure allowed directories in extension settings",
            false,
            Outcome::NotStarted,
        ));
    }
    let path = Path::new(raw_path);
    if !path.is_absolute() {
        return Err(ProtocolError::new(
            ErrorCode::InvalidParams,
            "source file path must be absolute",
            false,
            Outcome::NotStarted,
        ));
    }

    let lmeta = fs::symlink_metadata(path).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ProtocolError::new(
                ErrorCode::FileNotFound,
                format!("source file not found: {raw_path}"),
                false,
                Outcome::NotStarted,
            )
        } else {
            ProtocolError::new(
                ErrorCode::FileAccessDenied,
                format!("cannot access source file: {err}"),
                false,
                Outcome::NotStarted,
            )
        }
    })?;
    if is_symlink_or_reparse(&lmeta) {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "refusing to stage symlink or reparse point",
            false,
            Outcome::NotStarted,
        ));
    }
    if !lmeta.is_file() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source path is not a regular file",
            false,
            Outcome::NotStarted,
        ));
    }

    #[cfg(windows)]
    let opened = open_source_windows(path, allowed_roots)?;

    #[cfg(unix)]
    let opened = open_source_unix(path, &lmeta, allowed_roots)?;

    if opened.byte_size > MAX_FILE_BYTES {
        return Err(ProtocolError::new(
            ErrorCode::PayloadTooLarge,
            format!(
                "source file exceeds maximum per-file limit ({} bytes > {MAX_FILE_BYTES} bytes)",
                opened.byte_size
            ),
            false,
            Outcome::NotStarted,
        ));
    }

    Ok(opened)
}

#[cfg(windows)]
fn open_source_windows(
    path: &Path,
    allowed_roots: &[PathBuf],
) -> Result<OpenedSource, ProtocolError> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_NAME_NORMALIZED, FILE_TYPE_DISK,
        GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW, VOLUME_NAME_DOS,
    };

    let file = OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|err| {
            let code = if err.kind() == std::io::ErrorKind::NotFound {
                ErrorCode::FileNotFound
            } else {
                ErrorCode::FileAccessDenied
            };
            ProtocolError::new(
                code,
                format!("failed to open source file safely: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;

    let handle = file.as_raw_handle() as HANDLE;
    // Reject pipes, devices, and console handles.
    // SAFETY: `handle` is borrowed from live `file` for the duration of this call.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let file_type = unsafe { GetFileType(handle) };
    if file_type != FILE_TYPE_DISK {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source handle is not a disk file",
            false,
            Outcome::NotStarted,
        ));
    }

    // SAFETY: `BY_HANDLE_FILE_INFORMATION` is a plain-old-data Win32 struct valid when zeroed.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: `handle` is valid and `info` is a writable out-pointer.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { GetFileInformationByHandle(handle, &mut info) };
    if ok == 0 {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!(
                "GetFileInformationByHandle failed: {}",
                std::io::Error::last_os_error()
            ),
            false,
            Outcome::NotStarted,
        ));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "refusing to stage NTFS reparse point",
            false,
            Outcome::NotStarted,
        ));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source handle refers to a directory",
            false,
            Outcome::NotStarted,
        ));
    }

    let byte_size = (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow);
    let flags = FILE_NAME_NORMALIZED | VOLUME_NAME_DOS;
    // SAFETY: `handle` is valid; null buffer with length 0 queries the required UTF-16 length.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let needed = unsafe { GetFinalPathNameByHandleW(handle, std::ptr::null_mut(), 0, flags) };
    if needed == 0 {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!(
                "GetFinalPathNameByHandleW failed: {}",
                std::io::Error::last_os_error()
            ),
            false,
            Outcome::NotStarted,
        ));
    }
    let mut buf = vec![0u16; (needed as usize).saturating_add(1)];
    // SAFETY: `handle` is valid and `buf` has capacity for `buf.len()` UTF-16 code units.
    let written =
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe { GetFinalPathNameByHandleW(handle, buf.as_mut_ptr(), buf.len() as u32, flags) };
    if written == 0 || (written as usize) >= buf.len() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "failed to read normalized final path from opened handle",
            false,
            Outcome::NotStarted,
        ));
    }
    let final_str = String::from_utf16_lossy(&buf[..written as usize]);
    let canonical_path = PathBuf::from(final_str);

    if !is_path_allowed(&canonical_path, allowed_roots) {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source file path is outside configured uploadAllowedRoots",
            false,
            Outcome::NotStarted,
        ));
    }
    super::protected_paths::check_not_protected_upload_path(&canonical_path)?;

    Ok(OpenedSource {
        file,
        canonical_path,
        byte_size,
    })
}

#[cfg(unix)]
fn open_source_unix(
    path: &Path,
    lmeta: &fs::Metadata,
    allowed_roots: &[PathBuf],
) -> Result<OpenedSource, ProtocolError> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    // O_RDONLY | O_NOFOLLOW | O_NONBLOCK prevents blocking on FIFOs before fstat.
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|err| {
            let code = if err.kind() == std::io::ErrorKind::NotFound {
                ErrorCode::FileNotFound
            } else {
                ErrorCode::FileAccessDenied
            };
            ProtocolError::new(
                code,
                format!("failed to open source file safely: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;

    let fmeta = file.metadata().map_err(|err| {
        ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!("fstat failed on source file: {err}"),
            false,
            Outcome::NotStarted,
        )
    })?;
    if !fmeta.file_type().is_file() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source file descriptor is not a regular file",
            false,
            Outcome::NotStarted,
        ));
    }
    if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source file changed concurrently during open",
            false,
            Outcome::NotStarted,
        ));
    }

    let canonical_path = fs::canonicalize(path).map_err(|err| {
        ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!("failed to resolve canonical source path: {err}"),
            false,
            Outcome::NotStarted,
        )
    })?;
    let cmeta = fs::symlink_metadata(&canonical_path).map_err(|err| {
        ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!("failed to stat canonical source path: {err}"),
            false,
            Outcome::NotStarted,
        )
    })?;
    if cmeta.dev() != fmeta.dev() || cmeta.ino() != fmeta.ino() {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "canonical source path does not match opened file descriptor",
            false,
            Outcome::NotStarted,
        ));
    }

    if !is_path_allowed(&canonical_path, allowed_roots) {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "source file path is outside configured uploadAllowedRoots",
            false,
            Outcome::NotStarted,
        ));
    }
    super::protected_paths::check_not_protected_upload_path(&canonical_path)?;

    Ok(OpenedSource {
        file,
        canonical_path,
        byte_size: fmeta.len(),
    })
}
