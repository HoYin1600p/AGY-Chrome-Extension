//! Exclusive reservation state machine (`StagingStore`), policy generations,
//! dispatch settlement, closed-tab tombstones, and expiry sweeping.

use super::paths::{canonicalize_allowed_roots, is_path_allowed};
use super::{
    CLOSED_TAB_TOMBSTONE_TTL_MS, MAX_FILES_PER_CLIENT, STAGING_APPROVAL_GRACE_MS, STAGING_TTL_MS,
    is_symlink_or_reparse, remove_dir_all_if_exists,
};
use agy_protocol::{
    ApprovalPendingDetails, ErrorCode, Outcome, ProtocolError, SafeU64, SessionHandle,
    StagedFileEntry, StagingId,
};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing::warn;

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
pub(super) struct CopyReservation {
    pub(super) client_session_id: String,
    pub(super) file_count: usize,
    pub(super) reserved_bytes: u64,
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
    pub(super) upload_policy_gen: u64,
    pub(super) allowed_roots: Vec<PathBuf>,
    pub(super) entries: HashMap<StagingId, StagingEntry>,
    in_flight_by_fwd: HashMap<String, Vec<StagingId>>,
    pub(super) active_copies: HashMap<u64, CopyReservation>,
    pub(super) next_copy_id: u64,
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
}

/// Thread-safe handle wrapping [`StagingStore`].
pub type SharedStagingStore = Arc<Mutex<StagingStore>>;
