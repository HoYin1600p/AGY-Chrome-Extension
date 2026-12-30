//! Copy-phase quota reservations on [`StagingStore`] and the cancellable
//! blocking file-staging worker.

use super::paths::{
    OpenedSource, format_chrome_path, is_path_allowed, open_source_safe, sanitize_basename,
};
use super::store::{CopyReservation, SharedStagingStore, StagingEntry, StagingState, StagingStore};
use super::{
    COPY_CHUNK_BYTES, MAX_BYTES_GLOBAL, MAX_BYTES_PER_CLIENT, MAX_CONCURRENT_STAGING_WORKERS,
    MAX_FILE_BYTES, MAX_FILES_GLOBAL, MAX_FILES_PER_CLIENT, STAGING_TTL_MS,
    remove_dir_all_if_exists,
};
use agy_ipc::ensure_private_dir;
use agy_protocol::{ErrorCode, Outcome, ProtocolError, SafeU64, StagedFileSummary, StagingId};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

impl StagingStore {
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

    for (opened, file_name) in opened_files {
        let entry = copy_single_file_chunked(
            item,
            opened,
            file_name,
            expires_at_ms,
            &mut buf,
            created_dirs,
        )?;
        entries.push(entry);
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

fn copy_single_file_chunked(
    item: &StageWorkItem,
    mut opened: OpenedSource,
    file_name: String,
    expires_at_ms: u64,
    buf: &mut [u8],
    created_dirs: &mut Vec<PathBuf>,
) -> Result<StagingEntry, ProtocolError> {
    if item.cancel.is_cancelled() {
        return Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "file staging cancelled during copy",
            false,
            Outcome::NotStarted,
        ));
    }

    let staging_id = StagingId::new(format!("stg_{}", Uuid::new_v4().simple())).map_err(|e| {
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
        let n = opened.file.read(buf).map_err(|err| {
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
    Ok(StagingEntry {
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
    })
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
        file.set_permissions(std::fs::Permissions::from_mode(
            agy_ipc::UNIX_PRIVATE_FILE_MODE,
        ))?;
    }
    Ok(file)
}

fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}
