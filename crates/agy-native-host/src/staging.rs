//! Private native-host upload staging root, safe file copying, stale sweep,
//! and exclusive per-`fwd_id` reservation state machine.

use agy_ipc::{ensure_private_dir, is_process_alive, validate_instance_hex16};
use agy_protocol::{
    ApprovalPendingDetails, ErrorCode, InstanceId, Outcome, ProtocolError, SafeU64, SessionHandle,
    StagedFileEntry, StagedFileSummary, StagingId,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};
use uuid::Uuid;

/// Per-client staged file count limit (matches `MAX_UPLOAD_FILES_PER_REQUEST`).
pub const MAX_FILES_PER_CLIENT: usize = 64;

/// Per-client staged byte budget (128 MiB).
pub const MAX_BYTES_PER_CLIENT: u64 = 128 * 1024 * 1024;

/// Global staged file count limit across all clients.
pub const MAX_FILES_GLOBAL: usize = 128;

/// Global staged byte budget across all clients (256 MiB).
pub const MAX_BYTES_GLOBAL: u64 = 256 * 1024 * 1024;

/// Maximum allowed size of a single staged file (100 MiB).
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;

/// Maximum number of concurrent blocking file-staging workers.
pub const MAX_CONCURRENT_STAGING_WORKERS: usize = 4;

/// Default staging retention TTL (300 s) for `Staged`, `Delivered`, and `PendingUnknown`.
pub const STAGING_TTL_MS: u64 = 300_000;

/// Extra grace window added beyond `APPROVAL_PENDING.details.expiresAtMs`.
pub const STAGING_APPROVAL_GRACE_MS: u64 = 30_000;

/// Minimum age before an ownerless staging directory is swept (60 s).
pub const ORPHAN_SWEEP_AGE_MS: u64 = 60_000;

/// Retention duration for closed-tab tombstones preventing late resurrection (300 s).
pub const CLOSED_TAB_TOMBSTONE_TTL_MS: u64 = 300_000;

/// Owner metadata file stored inside each `<runtime_dir>/staging/<instance_hex16>/` dir.
pub const OWNER_FILE_NAME: &str = ".owner.json";

/// Parent directory name under `runtime_dir` holding per-instance staging roots.
pub const STAGING_PARENT_DIR_NAME: &str = "staging";

/// Chunk size used during cancellable file copies (64 KiB).
pub const COPY_CHUNK_BYTES: usize = 64 * 1024;

/// Windows legacy MAX_PATH ceiling enforced on Chrome-facing paths (`len < 260`).
pub const WINDOWS_MAX_CHROME_PATH_LEN: usize = 260;

/// Ownership metadata written atomically to `.owner.json` inside `<stagingRoot>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerMetadata {
    pub pid: u32,
    pub started_at_ms: u64,
    pub instance_id: InstanceId,
}

/// RAII guard owning `<runtime_dir>/staging/<instance_hex16>/`.
///
/// Must be dropped **only after** all blocking staging workers have exited.
pub struct StagingRootGuard {
    root_dir: PathBuf,
    advertising_path: String,
    cleaned: bool,
}

impl StagingRootGuard {
    /// Create `<runtime_dir>/staging/<instance_hex16>/` with OS-private permissions
    /// and atomically write `.owner.json` (`0600` on Unix).
    pub fn create(
        runtime_dir: &Path,
        instance_hex16: &str,
        instance_id: &InstanceId,
        started_at_ms: u64,
    ) -> Result<Self, std::io::Error> {
        validate_instance_hex16(instance_hex16)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidInput, e.to_string()))?;

        ensure_private_dir(runtime_dir).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string())
        })?;

        let parent = runtime_dir.join(STAGING_PARENT_DIR_NAME);
        ensure_private_dir(&parent).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string())
        })?;

        let root_dir = parent.join(instance_hex16);
        ensure_private_dir(&root_dir).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::PermissionDenied, e.to_string())
        })?;

        let advertising_path = format_chrome_path(&root_dir).map_err(|e| {
            let _ = fs::remove_dir_all(&root_dir);
            std::io::Error::new(std::io::ErrorKind::InvalidInput, e.message)
        })?;

        let owner = OwnerMetadata {
            pid: std::process::id(),
            started_at_ms,
            instance_id: instance_id.clone(),
        };
        if let Err(err) = write_owner_atomic(&root_dir, &owner) {
            let _ = fs::remove_dir_all(&root_dir);
            return Err(err);
        }

        Ok(Self {
            root_dir,
            advertising_path,
            cleaned: false,
        })
    }

    /// Filesystem path of `<stagingRoot>`.
    #[must_use]
    pub fn root_dir(&self) -> &Path {
        &self.root_dir
    }

    /// Chrome-facing path string advertised strictly on NMH `hello_ack.staging_root`.
    #[must_use]
    pub fn advertising_path(&self) -> &str {
        &self.advertising_path
    }

    /// Remove `<stagingRoot>` explicitly (idempotent).
    pub fn cleanup_now(&mut self) {
        if self.cleaned {
            return;
        }
        self.cleaned = true;
        if let Err(err) = remove_dir_all_if_exists(&self.root_dir) {
            warn!(
                path = %self.root_dir.display(),
                error = %err,
                "failed to clean up staging root directory"
            );
        }
    }
}

impl Drop for StagingRootGuard {
    fn drop(&mut self) {
        self.cleanup_now();
    }
}

/// Atomically write `.owner.json` inside `staging_root` with `0600` mode on Unix.
pub fn write_owner_atomic(
    staging_root: &Path,
    owner: &OwnerMetadata,
) -> Result<(), std::io::Error> {
    let payload = serde_json::to_vec(owner)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    let final_path = staging_root.join(OWNER_FILE_NAME);
    let tmp_path = staging_root.join(format!(".owner-{}.tmp", Uuid::new_v4().simple()));

    let write_res = (|| -> Result<(), std::io::Error> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(agy_ipc::UNIX_PRIVATE_FILE_MODE);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(&payload)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(agy_ipc::UNIX_PRIVATE_FILE_MODE))?;
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp_path, &final_path)
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(())
}

/// Collect `instanceId` values from all valid regular descriptor files in `runtime_dir`.
#[must_use]
pub fn read_live_descriptor_instance_ids(runtime_dir: &Path) -> HashSet<String> {
    let mut ids = HashSet::new();
    let Ok(entries) = fs::read_dir(runtime_dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("instance-") || !name.ends_with(".json") {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_file() || meta.len() > 64 * 1024 {
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let Ok(desc) = serde_json::from_slice::<agy_ipc::InstanceDescriptor>(&bytes) else {
            continue;
        };
        if desc.validate().is_ok() {
            ids.insert(desc.instance_id.as_str().to_owned());
        }
    }
    ids
}

/// Safely sweep abandoned per-instance staging directories under `<runtime_dir>/staging/`.
///
/// Rules:
/// - **Never** delete a directory whose `instanceId` matches any live descriptor (regardless of age).
/// - When `.owner.json` exists: delete **only** if `agy_ipc::is_process_alive(owner.pid) == Some(false)`
///   AND `owner.instance_id` is absent from live descriptors. Unreadable, malformed, or
///   non-regular/symlink `.owner.json` entries are preserved (never age-swept).
/// - When `.owner.json` is genuinely absent (`ErrorKind::NotFound`): delete **only** if
///   directory mtime is older than `60_000 ms`.
/// - Never follow symlinks or reparse points.
pub fn sweep_stale_staging_dirs(
    runtime_dir: &Path,
    now_ms: u64,
    own_instance_id: Option<&InstanceId>,
) -> usize {
    let mut live_ids = read_live_descriptor_instance_ids(runtime_dir);
    if let Some(own) = own_instance_id {
        live_ids.insert(own.as_str().to_owned());
    }
    sweep_stale_staging_dirs_with_live(runtime_dir, now_ms, &live_ids)
}

/// Same as [`sweep_stale_staging_dirs`] with an explicit set of live descriptor `instanceId`s.
pub fn sweep_stale_staging_dirs_with_live(
    runtime_dir: &Path,
    now_ms: u64,
    live_instance_ids: &HashSet<String>,
) -> usize {
    let staging_parent = runtime_dir.join(STAGING_PARENT_DIR_NAME);
    let Ok(parent_meta) = fs::symlink_metadata(&staging_parent) else {
        return 0;
    };
    if is_symlink_or_reparse(&parent_meta) || !parent_meta.is_dir() {
        return 0;
    }

    let Ok(entries) = fs::read_dir(&staging_parent) else {
        return 0;
    };

    let mut swept = 0usize;
    for entry in entries.flatten() {
        let dir_path = entry.path();
        let Some(name) = dir_path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if validate_instance_hex16(name).is_err() {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&dir_path) else {
            continue;
        };
        if is_symlink_or_reparse(&meta) || !meta.is_dir() {
            continue;
        }

        let owner_path = dir_path.join(OWNER_FILE_NAME);
        let should_sweep = match fs::symlink_metadata(&owner_path) {
            Ok(owner_meta) => {
                if is_symlink_or_reparse(&owner_meta) || !owner_meta.is_file() {
                    false
                } else {
                    match read_owner_metadata(&owner_path) {
                        Ok(owner) => {
                            if live_instance_ids.contains(owner.instance_id.as_str()) {
                                false
                            } else {
                                is_process_alive(owner.pid) == Some(false)
                            }
                        }
                        Err(_) => false,
                    }
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                dir_older_than_ms(&meta, now_ms, ORPHAN_SWEEP_AGE_MS)
            }
            Err(_) => false,
        };

        if should_sweep {
            match remove_dir_all_if_exists(&dir_path) {
                Ok(()) => {
                    debug!(path = %dir_path.display(), "swept stale staging directory");
                    swept += 1;
                }
                Err(err) => {
                    warn!(path = %dir_path.display(), error = %err, "failed to sweep stale staging dir");
                }
            }
        }
    }
    swept
}

fn read_owner_metadata(path: &Path) -> Result<OwnerMetadata, std::io::Error> {
    let bytes = fs::read(path)?;
    if bytes.len() > 16 * 1024 {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "owner metadata too large",
        ));
    }
    serde_json::from_slice(&bytes)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))
}

fn dir_older_than_ms(meta: &fs::Metadata, now_ms: u64, threshold_ms: u64) -> bool {
    let Ok(mtime) = meta.modified() else {
        return false;
    };
    let Ok(dur) = mtime.duration_since(UNIX_EPOCH) else {
        return false;
    };
    let mtime_ms = u64::try_from(dur.as_millis()).unwrap_or(u64::MAX);
    now_ms.saturating_sub(mtime_ms) > threshold_ms
}

fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
    if meta.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return true;
        }
    }
    false
}

fn remove_dir_all_if_exists(path: &Path) -> Result<(), std::io::Error> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

// ---------------------------------------------------------------------------
// Path sanitization & cross-platform canonical containment
// ---------------------------------------------------------------------------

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
        let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{rest}")
        } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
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

struct OpenedSource {
    file: File,
    canonical_path: PathBuf,
    byte_size: u64,
}

fn open_source_safe(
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

    Ok(OpenedSource {
        file,
        canonical_path,
        byte_size: fmeta.len(),
    })
}

// ---------------------------------------------------------------------------
// Exclusive reservation state machine (`StagingStore`)
// ---------------------------------------------------------------------------

/// Lifecycle state of one staged file inside [`StagingStore`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StagingState {
    Staged {
        expires_at_ms: u64,
    },
    InFlight {
        fwd_id: String,
        prev_expires_at_ms: u64,
        reserved_at_ms: u64,
    },
    Delivered {
        tab_id: u32,
        session: SessionHandle,
        expires_at_ms: u64,
    },
    PendingUnknown {
        fwd_id: String,
        expires_at_ms: u64,
    },
}

impl StagingState {
    fn expires_at_ms(&self) -> Option<u64> {
        match self {
            Self::Staged { expires_at_ms }
            | Self::Delivered { expires_at_ms, .. }
            | Self::PendingUnknown { expires_at_ms, .. } => Some(*expires_at_ms),
            Self::InFlight { .. } => None,
        }
    }
}

/// Metadata retained for one staged file owned by the native host.
#[derive(Debug, Clone)]
pub struct StagingEntry {
    pub staging_id: StagingId,
    pub client_session_id: String,
    pub canonical_source_path: PathBuf,
    pub staged_dir: PathBuf,
    pub staged_path_disk: PathBuf,
    pub staged_path_wire: String,
    pub file_name: String,
    pub byte_size: u64,
    pub policy_gen: u64,
    pub state: StagingState,
}

/// Active reservation held while a blocking staging worker runs.
#[derive(Debug, Clone)]
struct CopyReservation {
    client_session_id: String,
    file_count: usize,
    reserved_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TombstoneKey {
    client_session_id: String,
    tab_id: u32,
    session: Option<SessionHandle>,
}

/// Stateful store managing staged files, quotas, `upload_policy_gen`,
/// independent `fwd_id -> Vec<StagingId>` reservations, and closed-tab tombstones.
pub struct StagingStore {
    staging_root: PathBuf,
    upload_policy_gen: u64,
    allowed_roots: Vec<PathBuf>,
    entries: HashMap<StagingId, StagingEntry>,
    in_flight_by_fwd: HashMap<String, Vec<StagingId>>,
    active_copies: HashMap<u64, CopyReservation>,
    next_copy_id: u64,
    closed_tab_tombstones: HashMap<TombstoneKey, u64>,
}

impl StagingStore {
    /// Create an empty store rooted at `staging_root` with empty allowed roots.
    #[must_use]
    pub fn new(staging_root: PathBuf) -> Self {
        Self {
            staging_root,
            upload_policy_gen: 0,
            allowed_roots: Vec::new(),
            entries: HashMap::new(),
            in_flight_by_fwd: HashMap::new(),
            active_copies: HashMap::new(),
            next_copy_id: 0,
            closed_tab_tombstones: HashMap::new(),
        }
    }

    /// Staging root path owned by this host instance.
    #[must_use]
    pub fn staging_root(&self) -> &Path {
        &self.staging_root
    }

    /// Current monotonic upload policy generation.
    #[must_use]
    pub fn upload_policy_gen(&self) -> u64 {
        self.upload_policy_gen
    }

    /// Current canonicalized `uploadAllowedRoots`.
    #[must_use]
    pub fn allowed_roots(&self) -> &[PathBuf] {
        &self.allowed_roots
    }

    /// Snapshot of `(entry_count, total_bytes)` across all committed staged entries.
    #[must_use]
    pub fn committed_usage(&self) -> (usize, u64) {
        let bytes = self.entries.values().map(|e| e.byte_size).sum();
        (self.entries.len(), bytes)
    }

    /// Snapshot of `(files, bytes)` for a client including active in-flight copy reservations.
    #[must_use]
    pub fn client_usage(&self, client_session_id: &str) -> (usize, u64) {
        let mut files = 0usize;
        let mut bytes = 0u64;
        for entry in self.entries.values() {
            if entry.client_session_id == client_session_id {
                files += 1;
                bytes = bytes.saturating_add(entry.byte_size);
            }
        }
        for res in self.active_copies.values() {
            if res.client_session_id == client_session_id {
                files += res.file_count;
                bytes = bytes.saturating_add(res.reserved_bytes);
            }
        }
        (files, bytes)
    }

    /// Snapshot of `(files, bytes)` globally including active in-flight copy reservations.
    #[must_use]
    pub fn global_usage(&self) -> (usize, u64) {
        let mut files = self.entries.len();
        let mut bytes: u64 = self.entries.values().map(|e| e.byte_size).sum();
        for res in self.active_copies.values() {
            files += res.file_count;
            bytes = bytes.saturating_add(res.reserved_bytes);
        }
        (files, bytes)
    }

    /// Earliest expiry timestamp across non-`InFlight` entries (optionally filtered by client).
    #[must_use]
    pub fn earliest_expiry_ms(&self, client_session_id: Option<&str>) -> Option<u64> {
        self.entries
            .values()
            .filter(|e| client_session_id.is_none_or(|c| e.client_session_id == c))
            .filter_map(|e| e.state.expires_at_ms())
            .min()
    }

    /// Read current state for a staging ID (useful for tests/diagnostics).
    #[must_use]
    pub fn entry_state(&self, staging_id: &StagingId) -> Option<&StagingState> {
        self.entries.get(staging_id).map(|e| &e.state)
    }

    /// Read current metadata for a staging ID.
    #[must_use]
    pub fn entry(&self, staging_id: &StagingId) -> Option<&StagingEntry> {
        self.entries.get(staging_id)
    }

    /// Bump `upload_policy_gen`, replace canonicalized `uploadAllowedRoots`, and
    /// invalidate `Staged` entries whose source paths are no longer permitted.
    pub fn apply_allowed_roots(&mut self, raw_roots: &[String]) -> (u64, Vec<PathBuf>) {
        let new_roots = canonicalize_allowed_roots(raw_roots);
        let policy_gen = self.apply_canonical_allowed_roots(new_roots.clone());
        (policy_gen, new_roots)
    }

    /// Bump `upload_policy_gen`, replace `uploadAllowedRoots` with already-canonicalized
    /// paths (avoiding blocking filesystem I/O while holding the store lock), and
    /// invalidate `Staged` entries whose source paths are no longer permitted.
    pub fn apply_canonical_allowed_roots(&mut self, new_roots: Vec<PathBuf>) -> u64 {
        self.upload_policy_gen = self.upload_policy_gen.wrapping_add(1);
        self.allowed_roots = new_roots;

        let to_remove: Vec<StagingId> = self
            .entries
            .iter()
            .filter_map(|(id, entry)| {
                if matches!(entry.state, StagingState::Staged { .. })
                    && !is_path_allowed(&entry.canonical_source_path, &self.allowed_roots)
                {
                    Some(id.clone())
                } else {
                    None
                }
            })
            .collect();

        for id in to_remove {
            self.remove_entry(&id);
        }

        self.upload_policy_gen
    }

    /// Return queued `fwd_id`s whose entries contain any source path disallowed under
    /// current `allowed_roots` (used to cancel unsent queued `UploadDispatch` frames).
    #[must_use]
    pub fn in_flight_fwd_ids_violating_current_roots(&self) -> Vec<String> {
        self.in_flight_by_fwd
            .iter()
            .filter_map(|(fwd_id, ids)| {
                let violated = ids.iter().any(|id| {
                    self.entries.get(id).is_some_and(|e| {
                        !is_path_allowed(&e.canonical_source_path, &self.allowed_roots)
                    })
                });
                if violated { Some(fwd_id.clone()) } else { None }
            })
            .collect()
    }

    /// Reserve a concurrency slot and file-count quota BEFORE spawning a blocking copy worker.
    pub fn begin_copy_reservation(
        &mut self,
        client_session_id: &str,
        file_count: usize,
        now_ms: u64,
    ) -> Result<(u64, u64, Vec<PathBuf>), ProtocolError> {
        let _ = self.sweep_expired(now_ms);
        if file_count == 0 || file_count > MAX_FILES_PER_CLIENT {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("sourcePaths count must be in 1..={MAX_FILES_PER_CLIENT}"),
                false,
                Outcome::NotStarted,
            ));
        }
        if self.active_copies.len() >= MAX_CONCURRENT_STAGING_WORKERS {
            return Err(ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                format!(
                    "maximum concurrent file staging workers ({MAX_CONCURRENT_STAGING_WORKERS}) reached; retry shortly"
                ),
                true,
                Outcome::NotStarted,
            ));
        }

        let (client_files, _) = self.client_usage(client_session_id);
        if client_files.saturating_add(file_count) > MAX_FILES_PER_CLIENT {
            return Err(self.quota_full_error(
                format!(
                    "per-client staging file limit exceeded ({client_files} + {file_count} > {MAX_FILES_PER_CLIENT})"
                ),
                Some(client_session_id),
                now_ms,
            ));
        }

        let (global_files, _) = self.global_usage();
        if global_files.saturating_add(file_count) > MAX_FILES_GLOBAL {
            return Err(self.quota_full_error(
                format!(
                    "global staging file limit exceeded ({global_files} + {file_count} > {MAX_FILES_GLOBAL})"
                ),
                None,
                now_ms,
            ));
        }

        self.next_copy_id = self.next_copy_id.wrapping_add(1);
        let copy_id = self.next_copy_id;
        self.active_copies.insert(
            copy_id,
            CopyReservation {
                client_session_id: client_session_id.to_owned(),
                file_count,
                reserved_bytes: 0,
            },
        );
        Ok((copy_id, self.upload_policy_gen, self.allowed_roots.clone()))
    }

    /// Upgrade an active copy reservation with exact source byte total before copying.
    pub fn reserve_copy_bytes(
        &mut self,
        copy_id: u64,
        total_bytes: u64,
        now_ms: u64,
    ) -> Result<(), ProtocolError> {
        let _ = self.sweep_expired(now_ms);
        let Some(client_session_id) = self
            .active_copies
            .get(&copy_id)
            .map(|r| r.client_session_id.clone())
        else {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "staging reservation was cancelled",
                false,
                Outcome::NotStarted,
            ));
        };

        let (_, client_bytes) = self.client_usage(&client_session_id);
        let prev = self
            .active_copies
            .get(&copy_id)
            .map(|r| r.reserved_bytes)
            .unwrap_or(0);
        let next_client = client_bytes
            .saturating_sub(prev)
            .saturating_add(total_bytes);
        if next_client > MAX_BYTES_PER_CLIENT {
            return Err(self.quota_full_error(
                format!(
                    "per-client staging byte limit exceeded ({next_client} > {MAX_BYTES_PER_CLIENT} bytes)"
                ),
                Some(&client_session_id),
                now_ms,
            ));
        }

        let (_, global_bytes) = self.global_usage();
        let next_global = global_bytes
            .saturating_sub(prev)
            .saturating_add(total_bytes);
        if next_global > MAX_BYTES_GLOBAL {
            return Err(self.quota_full_error(
                format!(
                    "global staging byte limit exceeded ({next_global} > {MAX_BYTES_GLOBAL} bytes)"
                ),
                None,
                now_ms,
            ));
        }

        if let Some(res) = self.active_copies.get_mut(&copy_id) {
            res.reserved_bytes = total_bytes;
        }
        Ok(())
    }

    /// Release an active copy reservation without committing entries (error/cancel/rollback).
    pub fn abort_copy_reservation(&mut self, copy_id: u64) {
        self.active_copies.remove(&copy_id);
    }

    /// Atomically commit copied entries if policy roots still allow every file and the
    /// reservation is still active. Returns `Err` if fenced by root revocation.
    pub fn commit_copy_entries(
        &mut self,
        copy_id: u64,
        entries: Vec<StagingEntry>,
        started_policy_gen: u64,
    ) -> Result<Vec<StagedFileSummary>, ProtocolError> {
        let _res = self.active_copies.remove(&copy_id);

        if self.upload_policy_gen != started_policy_gen {
            for entry in &entries {
                if !is_path_allowed(&entry.canonical_source_path, &self.allowed_roots) {
                    return Err(ProtocolError::new(
                        ErrorCode::FileAccessDenied,
                        "uploadAllowedRoots changed while staging file; access revoked",
                        false,
                        Outcome::NotStarted,
                    ));
                }
            }
        }

        let mut summaries = Vec::with_capacity(entries.len());
        for entry in entries {
            summaries.push(StagedFileSummary {
                staging_id: entry.staging_id.clone(),
                file_name: entry.file_name.clone(),
                byte_size: SafeU64::new(entry.byte_size).unwrap_or_default(),
            });
            self.entries.insert(entry.staging_id.clone(), entry);
        }
        Ok(summaries)
    }

    /// Exclusively reserve `staging_ids` for `fwd_id` belonging to `client_session_id`.
    ///
    /// All-or-nothing: conflicting retries touching `InFlight`, `PendingUnknown`, or
    /// `Delivered` entries fail cleanly without modifying existing reservations.
    pub fn reserve_for_dispatch(
        &mut self,
        fwd_id: &str,
        client_session_id: &str,
        staging_ids: &[StagingId],
        now_ms: u64,
    ) -> Result<Vec<StagedFileEntry>, ProtocolError> {
        let _ = self.sweep_expired(now_ms);
        if staging_ids.is_empty() || staging_ids.len() > MAX_FILES_PER_CLIENT {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("stagingIds count must be in 1..={MAX_FILES_PER_CLIENT}"),
                false,
                Outcome::NotStarted,
            ));
        }

        let mut seen = HashSet::with_capacity(staging_ids.len());
        let mut resolved = Vec::with_capacity(staging_ids.len());
        let mut revoked_ids = Vec::new();
        let mut prev_expiries = Vec::with_capacity(staging_ids.len());

        for id in staging_ids {
            if !seen.insert(id.as_str()) {
                return Err(ProtocolError::new(
                    ErrorCode::InvalidParams,
                    format!("duplicate stagingId in upload request: {id}"),
                    false,
                    Outcome::NotStarted,
                ));
            }
            let Some(entry) = self.entries.get(id) else {
                return Err(ProtocolError::new(
                    ErrorCode::FileNotFound,
                    format!("staged file not found or expired: {id}"),
                    false,
                    Outcome::NotStarted,
                ));
            };
            if entry.client_session_id != client_session_id {
                return Err(ProtocolError::new(
                    ErrorCode::FileAccessDenied,
                    format!("staged file {id} is not owned by this client session"),
                    false,
                    Outcome::NotStarted,
                ));
            }
            let prev_exp = match &entry.state {
                StagingState::Staged { expires_at_ms } => *expires_at_ms,
                StagingState::InFlight { .. }
                | StagingState::PendingUnknown { .. }
                | StagingState::Delivered { .. } => {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        format!(
                            "staged file {id} is already reserved, unknown, or delivered; conflicting retry rejected"
                        ),
                        false,
                        Outcome::NotStarted,
                    ));
                }
            };
            if !is_path_allowed(&entry.canonical_source_path, &self.allowed_roots) {
                revoked_ids.push(id.clone());
                continue;
            }
            let meta = fs::symlink_metadata(&entry.staged_path_disk).map_err(|_| {
                ProtocolError::new(
                    ErrorCode::FileNotFound,
                    format!("staged file bytes missing on disk: {id}"),
                    false,
                    Outcome::NotStarted,
                )
            })?;
            if is_symlink_or_reparse(&meta) || !meta.is_file() {
                return Err(ProtocolError::new(
                    ErrorCode::FileAccessDenied,
                    format!("staged file path is no longer a regular file: {id}"),
                    false,
                    Outcome::NotStarted,
                ));
            }
            prev_expiries.push((id.clone(), prev_exp));
            resolved.push(StagedFileEntry {
                staging_id: entry.staging_id.clone(),
                staged_path: entry.staged_path_wire.clone(),
                file_name: entry.file_name.clone(),
                byte_size: SafeU64::new(entry.byte_size).unwrap_or_default(),
            });
        }

        if !revoked_ids.is_empty() {
            for id in revoked_ids {
                self.remove_entry(&id);
            }
            return Err(ProtocolError::new(
                ErrorCode::FileAccessDenied,
                "staged file source root was revoked by updated settings",
                false,
                Outcome::NotStarted,
            ));
        }

        for (id, prev_exp) in prev_expiries {
            if let Some(entry) = self.entries.get_mut(&id) {
                entry.state = StagingState::InFlight {
                    fwd_id: fwd_id.to_owned(),
                    prev_expires_at_ms: prev_exp,
                    reserved_at_ms: now_ms,
                };
            }
        }
        self.in_flight_by_fwd
            .insert(fwd_id.to_owned(), staging_ids.to_vec());

        Ok(resolved)
    }

    /// Settle a successful `upload_dispatch` response (`InFlight(fwd_id) -> Delivered`,
    /// or `Removed` immediately if a closed-tab tombstone already exists).
    pub fn settle_dispatch_ok(
        &mut self,
        fwd_id: &str,
        tab_id: u32,
        session: &SessionHandle,
        now_ms: u64,
    ) {
        let Some(ids) = self.in_flight_by_fwd.remove(fwd_id) else {
            return;
        };
        let expires_at_ms = now_ms.saturating_add(STAGING_TTL_MS);
        for id in ids {
            let tombstoned = self.entries.get(&id).is_some_and(|e| {
                self.is_tab_tombstoned(&e.client_session_id, tab_id, session, now_ms)
            });
            let matches_fwd = self.entries.get(&id).is_some_and(|e| {
                matches!(
                    &e.state,
                    StagingState::InFlight { fwd_id: f, .. }
                        | StagingState::PendingUnknown { fwd_id: f, .. }
                        if f == fwd_id
                )
            });
            if !matches_fwd {
                continue;
            }
            if tombstoned {
                self.remove_entry(&id);
            } else if let Some(entry) = self.entries.get_mut(&id) {
                entry.state = StagingState::Delivered {
                    tab_id,
                    session: session.clone(),
                    expires_at_ms,
                };
            }
        }
    }

    /// Settle a failed `upload_dispatch` response for matching `fwd_id`.
    /// Late failures never demote `Delivered` entries.
    pub fn settle_dispatch_error(&mut self, fwd_id: &str, error: &ProtocolError, now_ms: u64) {
        let Some(ids) = self.in_flight_by_fwd.remove(fwd_id) else {
            return;
        };

        if error.code == ErrorCode::ApprovalPending {
            let approval_exp = error
                .details
                .as_ref()
                .and_then(|d| serde_json::from_value::<ApprovalPendingDetails>(d.clone()).ok())
                .map(|details| {
                    details
                        .expires_at_ms
                        .get()
                        .saturating_add(STAGING_APPROVAL_GRACE_MS)
                })
                .unwrap_or_else(|| now_ms.saturating_add(STAGING_TTL_MS));
            for id in ids {
                if let Some(entry) = self.entries.get_mut(&id)
                    && let StagingState::InFlight {
                        fwd_id: ref f,
                        prev_expires_at_ms,
                        ..
                    } = entry.state
                    && f == fwd_id
                {
                    entry.state = StagingState::Staged {
                        expires_at_ms: prev_expires_at_ms.max(approval_exp),
                    };
                }
            }
            return;
        }

        match error.outcome {
            Outcome::NotStarted => {
                for id in ids {
                    let can_remove = self.entries.get(&id).is_some_and(|e| {
                        matches!(&e.state, StagingState::InFlight { fwd_id: f, .. } if f == fwd_id)
                    });
                    if can_remove {
                        self.remove_entry(&id);
                    }
                }
            }
            Outcome::Unknown | Outcome::Completed => {
                let expires_at_ms = now_ms.saturating_add(STAGING_TTL_MS);
                for id in ids {
                    if let Some(entry) = self.entries.get_mut(&id)
                        && let StagingState::InFlight { fwd_id: ref f, .. } = entry.state
                        && f == fwd_id
                    {
                        entry.state = StagingState::PendingUnknown {
                            fwd_id: fwd_id.to_owned(),
                            expires_at_ms,
                        };
                    }
                }
            }
        }
    }

    /// Settle an unsent cancel / unsent disconnect / unsent timeout (`InFlight -> Removed`).
    pub fn settle_unsent_cancel(&mut self, fwd_id: &str) {
        let Some(ids) = self.in_flight_by_fwd.remove(fwd_id) else {
            return;
        };
        for id in ids {
            let can_remove = self.entries.get(&id).is_some_and(
                |e| matches!(&e.state, StagingState::InFlight { fwd_id: f, .. } if f == fwd_id),
            );
            if can_remove {
                self.remove_entry(&id);
            }
        }
    }

    /// Settle a sent timeout or sent disconnect (`InFlight -> PendingUnknown` for 300s).
    pub fn settle_sent_timeout_or_disconnect(&mut self, fwd_id: &str, now_ms: u64) {
        let Some(ids) = self.in_flight_by_fwd.remove(fwd_id) else {
            return;
        };
        let expires_at_ms = now_ms.saturating_add(STAGING_TTL_MS);
        for id in ids {
            if let Some(entry) = self.entries.get_mut(&id)
                && let StagingState::InFlight { fwd_id: ref f, .. } = entry.state
                && f == fwd_id
            {
                entry.state = StagingState::PendingUnknown {
                    fwd_id: fwd_id.to_owned(),
                    expires_at_ms,
                };
            }
        }
    }

    /// Release `Delivered` entries for a closed tab and record a tombstone so late
    /// `Ok` responses never resurrect deleted entries.
    pub fn release_for_closed_tab(
        &mut self,
        client_session_id: &str,
        tab_id: u32,
        session: Option<&SessionHandle>,
        now_ms: u64,
    ) -> usize {
        let key = TombstoneKey {
            client_session_id: client_session_id.to_owned(),
            tab_id,
            session: session.cloned(),
        };
        self.closed_tab_tombstones
            .insert(key, now_ms.saturating_add(CLOSED_TAB_TOMBSTONE_TTL_MS));

        let to_remove: Vec<StagingId> = self
            .entries
            .iter()
            .filter_map(|(id, entry)| match &entry.state {
                StagingState::Delivered {
                    tab_id: d_tab,
                    session: d_sess,
                    ..
                } if entry.client_session_id == client_session_id
                    && *d_tab == tab_id
                    && session.is_none_or(|s| s == d_sess) =>
                {
                    Some(id.clone())
                }
                _ => None,
            })
            .collect();

        let count = to_remove.len();
        for id in to_remove {
            self.remove_entry(&id);
        }
        count
    }

    fn is_tab_tombstoned(
        &self,
        client_session_id: &str,
        tab_id: u32,
        session: &SessionHandle,
        now_ms: u64,
    ) -> bool {
        let exact = TombstoneKey {
            client_session_id: client_session_id.to_owned(),
            tab_id,
            session: Some(session.clone()),
        };
        if self
            .closed_tab_tombstones
            .get(&exact)
            .is_some_and(|exp| *exp > now_ms)
        {
            return true;
        }
        let any_sess = TombstoneKey {
            client_session_id: client_session_id.to_owned(),
            tab_id,
            session: None,
        };
        self.closed_tab_tombstones
            .get(&any_sess)
            .is_some_and(|exp| *exp > now_ms)
    }

    /// Sweep expired `Staged`, `Delivered`, and `PendingUnknown` entries and old tombstones.
    /// Never removes `InFlight` entries.
    pub fn sweep_expired(&mut self, now_ms: u64) -> usize {
        self.closed_tab_tombstones.retain(|_, exp| *exp > now_ms);

        let expired: Vec<StagingId> = self
            .entries
            .iter()
            .filter_map(|(id, entry)| match entry.state.expires_at_ms() {
                Some(exp) if exp <= now_ms => Some(id.clone()),
                _ => None,
            })
            .collect();

        let count = expired.len();
        for id in expired {
            self.remove_entry(&id);
        }
        count
    }

    /// Remove specific staged entries by ID and unlink their staging subdirectories.
    pub fn remove_entries_by_ids(&mut self, ids: &[StagingId]) {
        for id in ids {
            self.remove_entry(id);
        }
    }

    fn remove_entry(&mut self, id: &StagingId) {
        if let Some(entry) = self.entries.remove(id)
            && let Err(err) = remove_dir_all_if_exists(&entry.staged_dir)
        {
            warn!(
                staging_id = %entry.staging_id,
                path = %entry.staged_dir.display(),
                error = %err,
                "failed to remove staged file directory"
            );
        }
    }

    fn quota_full_error(
        &self,
        message: String,
        client_session_id: Option<&str>,
        now_ms: u64,
    ) -> ProtocolError {
        let earliest = self.earliest_expiry_ms(client_session_id);
        let hint = match earliest {
            Some(exp) => {
                let wait_s = exp.saturating_sub(now_ms).div_ceil(1_000).max(1);
                format!("{message}; earliest staged file expires in ~{wait_s}s")
            }
            None => format!("{message}; active staging requests in progress, retry shortly"),
        };
        let mut err =
            ProtocolError::new(ErrorCode::PayloadTooLarge, hint, true, Outcome::NotStarted);
        if let Some(exp) = earliest {
            err = err.with_details(serde_json::json!({
                "earliestExpiryMs": exp,
                "retryAfterMs": exp.saturating_sub(now_ms),
            }));
        }
        err
    }
}

/// Thread-safe handle wrapping [`StagingStore`].
pub type SharedStagingStore = Arc<Mutex<StagingStore>>;

/// Parameters for one async blocking `stage_files_request` worker.
pub struct StageWorkItem {
    pub store: SharedStagingStore,
    pub copy_id: u64,
    pub started_policy_gen: u64,
    pub allowed_roots: Vec<PathBuf>,
    pub client_session_id: String,
    pub source_paths: Vec<String>,
    pub staging_root: PathBuf,
    pub cancel: CancellationToken,
}

struct StageWorkRollbackGuard<'a> {
    store: &'a SharedStagingStore,
    copy_id: u64,
    created_dirs: Vec<PathBuf>,
    committed: bool,
}

impl Drop for StageWorkRollbackGuard<'_> {
    fn drop(&mut self) {
        if !self.committed {
            for dir in &self.created_dirs {
                let _ = remove_dir_all_if_exists(dir);
            }
            let mut store = self.store.lock().unwrap_or_else(|e| e.into_inner());
            store.abort_copy_reservation(self.copy_id);
        }
    }
}

/// Execute cancellable, all-or-nothing file staging on a blocking worker thread.
///
/// Opens every source safely, reserves exact byte quota before copying, copies
/// in 64 KiB chunks checking `cancel.is_cancelled()`, validates root containment
/// and policy generation, and rolls back all created staging subdirectories on
/// any failure, cancel, timeout, panic unwind, or root revocation.
pub fn run_stage_files_blocking(
    item: StageWorkItem,
) -> Result<Vec<StagedFileSummary>, ProtocolError> {
    let mut rollback = StageWorkRollbackGuard {
        store: &item.store,
        copy_id: item.copy_id,
        created_dirs: Vec::new(),
        committed: false,
    };
    let result = run_stage_files_inner(&item, &mut rollback.created_dirs);
    if result.is_ok() {
        rollback.committed = true;
    }
    result
}

fn run_stage_files_inner(
    item: &StageWorkItem,
    created_dirs: &mut Vec<PathBuf>,
) -> Result<Vec<StagedFileSummary>, ProtocolError> {
    if item.cancel.is_cancelled() {
        return Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "file staging cancelled before start",
            false,
            Outcome::NotStarted,
        ));
    }

    // 1. Safely open every source file and collect exact byte sizes.
    let mut opened_files = Vec::with_capacity(item.source_paths.len());
    let mut total_bytes = 0u64;
    for raw_path in &item.source_paths {
        if item.cancel.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "file staging cancelled",
                false,
                Outcome::NotStarted,
            ));
        }
        let file_name = sanitize_basename(raw_path)?;
        let opened = open_source_safe(raw_path, &item.allowed_roots)?;
        total_bytes = total_bytes.checked_add(opened.byte_size).ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                "total staging byte size overflowed",
                false,
                Outcome::NotStarted,
            )
        })?;
        opened_files.push((opened, file_name));
    }

    // 2. Reserve exact byte quota atomically before copying any bytes to disk.
    {
        let mut store = item.store.lock().unwrap_or_else(|e| e.into_inner());
        store.reserve_copy_bytes(item.copy_id, total_bytes, current_time_ms())?;
    }

    // 3. Copy each file in 64 KiB chunks into `<stagingRoot>/<staging_id>/<sanitized_basename>`.
    let mut entries = Vec::with_capacity(opened_files.len());
    let mut buf = vec![0u8; COPY_CHUNK_BYTES];
    let expires_at_ms = current_time_ms().saturating_add(STAGING_TTL_MS);

    for (mut opened, file_name) in opened_files {
        if item.cancel.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "file staging cancelled during copy",
                false,
                Outcome::NotStarted,
            ));
        }

        let staging_id =
            StagingId::new(format!("stg_{}", Uuid::new_v4().simple())).map_err(|e| {
                ProtocolError::new(
                    ErrorCode::InternalError,
                    e.to_string(),
                    false,
                    Outcome::NotStarted,
                )
            })?;
        let staged_dir = item.staging_root.join(staging_id.as_str());
        ensure_private_dir(&staged_dir).map_err(|err| {
            ProtocolError::new(
                ErrorCode::InternalError,
                format!("failed to create staging entry dir: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;
        created_dirs.push(staged_dir.clone());

        let staged_path_disk = staged_dir.join(&file_name);
        let mut dest = create_private_file(&staged_path_disk).map_err(|err| {
            ProtocolError::new(
                ErrorCode::InternalError,
                format!("failed to create staged file: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;

        let mut copied = 0u64;
        loop {
            if item.cancel.is_cancelled() {
                return Err(ProtocolError::new(
                    ErrorCode::Cancelled,
                    "file staging cancelled during copy",
                    false,
                    Outcome::NotStarted,
                ));
            }
            let n = opened.file.read(&mut buf).map_err(|err| {
                ProtocolError::new(
                    ErrorCode::FileAccessDenied,
                    format!("failed reading source file: {err}"),
                    false,
                    Outcome::NotStarted,
                )
            })?;
            if n == 0 {
                break;
            }
            copied = copied.saturating_add(n as u64);
            if copied > MAX_FILE_BYTES || copied > opened.byte_size {
                return Err(ProtocolError::new(
                    ErrorCode::PayloadTooLarge,
                    "source file grew beyond reserved limit while copying",
                    false,
                    Outcome::NotStarted,
                ));
            }
            dest.write_all(&buf[..n]).map_err(|err| {
                ProtocolError::new(
                    ErrorCode::InternalError,
                    format!("failed writing staged file: {err}"),
                    false,
                    Outcome::NotStarted,
                )
            })?;
        }
        dest.flush().map_err(|err| {
            ProtocolError::new(
                ErrorCode::InternalError,
                format!("failed flushing staged file: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;
        drop(dest);

        let staged_path_wire = format_chrome_path(&staged_path_disk)?;
        entries.push(StagingEntry {
            staging_id,
            client_session_id: item.client_session_id.clone(),
            canonical_source_path: opened.canonical_path,
            staged_dir,
            staged_path_disk,
            staged_path_wire,
            file_name,
            byte_size: copied,
            policy_gen: item.started_policy_gen,
            state: StagingState::Staged { expires_at_ms },
        });
    }

    // 4. Final cancellation & policy-gen check + atomic commit under lock.
    if item.cancel.is_cancelled() {
        return Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "file staging cancelled before commit",
            false,
            Outcome::NotStarted,
        ));
    }
    let mut store = item.store.lock().unwrap_or_else(|e| e.into_inner());
    if item.cancel.is_cancelled() {
        return Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "file staging cancelled before commit",
            false,
            Outcome::NotStarted,
        ));
    }
    store.commit_copy_entries(item.copy_id, entries, item.started_policy_gen)
}

fn create_private_file(path: &Path) -> Result<File, std::io::Error> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(agy_ipc::UNIX_PRIVATE_FILE_MODE);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(agy_ipc::UNIX_PRIVATE_FILE_MODE))?;
    }
    Ok(file)
}

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}
