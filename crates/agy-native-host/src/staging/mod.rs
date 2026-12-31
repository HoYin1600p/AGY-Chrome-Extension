//! Private native-host upload staging root, safe file copying, stale sweep,
//! and exclusive per-`fwd_id` reservation state machine.

mod paths;
mod protected_paths;
mod store;
mod worker;

pub use paths::{
    canonicalize_allowed_roots, format_chrome_path, is_path_allowed, is_path_within_root,
    sanitize_basename,
};
pub use store::{SharedStagingStore, StagingEntry, StagingState, StagingStore};
pub use worker::{StageWorkItem, run_stage_files_blocking};

use agy_ipc::{ensure_private_dir, is_process_alive, validate_instance_hex16};
use agy_protocol::InstanceId;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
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

pub(super) fn is_symlink_or_reparse(meta: &fs::Metadata) -> bool {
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

pub(super) fn remove_dir_all_if_exists(path: &Path) -> Result<(), std::io::Error> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}
