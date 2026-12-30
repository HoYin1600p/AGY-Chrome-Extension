//! MCP tool parameter definitions, validators, and upload approval-retry cache for M4 tools.

use crate::error::invalid_params_error;
use crate::tools::{DownloadStateParam, RefTargetParam, parse_ref_target};
use agy_protocol::{
    ApprovalContinuation, ApprovalId, ConsoleInput, ConsoleLevel, DownloadsInput, EvalInput,
    HostGeneration, MAX_NATIVE_TO_EXT_BYTES, MAX_UPLOAD_FILES_PER_REQUEST, NetworkInput,
    OperationId, ProfileId, ProtocolError, RequestHumanInput, SafeU64, SequenceNumber, StagingId,
    UploadFilesInput,
};
use rmcp::schemars::JsonSchema;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

/// Default entry limit for `browser_console`.
pub const DEFAULT_CONSOLE_LIMIT: u32 = 100;

/// Maximum entry limit for `browser_console`.
pub const MAX_CONSOLE_LIMIT: u32 = 500;

/// Default entry limit for `browser_network`.
pub const DEFAULT_NETWORK_LIMIT: u32 = 100;

/// Maximum entry limit for `browser_network`.
pub const MAX_NETWORK_LIMIT: u32 = 500;

/// Default entry limit for `browser_downloads`.
pub const DEFAULT_DOWNLOADS_LIMIT: u32 = 50;

/// Maximum entry limit for `browser_downloads`.
pub const MAX_DOWNLOADS_LIMIT: u32 = 200;

/// Default `timeoutMs` applied by `browser_request_human` when omitted.
pub const DEFAULT_REQUEST_HUMAN_TIMEOUT_MS: u64 = 120_000;

/// Minimum `timeoutMs` enforced (via clamping) by `browser_request_human`.
pub const MIN_REQUEST_HUMAN_TIMEOUT_MS: u64 = 1_000;

/// Maximum `timeoutMs` enforced (via clamping) by `browser_request_human`.
pub const MAX_REQUEST_HUMAN_TIMEOUT_MS: u64 = 300_000;

/// IPC deadline grace headroom added on top of `browser_request_human.timeoutMs`.
pub const REQUEST_HUMAN_IPC_GRACE_MS: u64 = 5_000;

/// Maximum number of cached approval-retry upload entries held per MCP server.
pub const MAX_UPLOAD_CACHE_ENTRIES: usize = 128;

/// Compute the clamped `browser_request_human` timeout in milliseconds.
#[must_use]
pub fn clamp_request_human_timeout_ms(timeout_ms: Option<u64>) -> u64 {
    timeout_ms
        .unwrap_or(DEFAULT_REQUEST_HUMAN_TIMEOUT_MS)
        .clamp(MIN_REQUEST_HUMAN_TIMEOUT_MS, MAX_REQUEST_HUMAN_TIMEOUT_MS)
}

/// Compute the IPC deadline in milliseconds for a clamped `browser_request_human` timeout.
#[must_use]
pub fn resolve_request_human_ipc_deadline_ms(clamped_timeout_ms: u64) -> u64 {
    clamped_timeout_ms.saturating_add(REQUEST_HUMAN_IPC_GRACE_MS)
}

/// Optional continuation token carried on potentially approval-gated MCP tools.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalContinuationParam {
    /// Approval grant ID returned by `APPROVAL_PENDING.details.approvalId`.
    pub approval_id: String,
    /// Operation ID returned by `APPROVAL_PENDING.details.operationId`.
    pub operation_id: String,
}

/// Parse and validate an optional [`ApprovalContinuationParam`].
pub fn parse_approval_continuation(
    param: Option<&ApprovalContinuationParam>,
) -> Result<Option<ApprovalContinuation>, ProtocolError> {
    let Some(raw) = param else {
        return Ok(None);
    };
    let approval_id = ApprovalId::new(&raw.approval_id)
        .map_err(|err| invalid_params_error(format!("invalid approvalId: {err}")))?;
    let operation_id = OperationId::new(&raw.operation_id)
        .map_err(|err| invalid_params_error(format!("invalid operationId: {err}")))?;
    Ok(Some(ApprovalContinuation {
        approval_id,
        operation_id,
    }))
}

/// Console severity filter for `browser_console`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum ConsoleLevelParam {
    Debug,
    Log,
    Info,
    Warn,
    Error,
}

impl From<ConsoleLevelParam> for ConsoleLevel {
    fn from(value: ConsoleLevelParam) -> Self {
        match value {
            ConsoleLevelParam::Debug => Self::Debug,
            ConsoleLevelParam::Log => Self::Log,
            ConsoleLevelParam::Info => Self::Info,
            ConsoleLevelParam::Warn => Self::Warn,
            ConsoleLevelParam::Error => Self::Error,
        }
    }
}

/// Parameters for `browser_console`.
///
/// Pagination uses an exclusive `sinceSeq` cursor: returned `nextSeq` is the last
/// delivered or allocated sequence number, so passing `nextSeq` back as `sinceSeq`
/// skips zero entries.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserConsoleParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Optional minimum/filter severity level (`debug`, `log`, `info`, `warn`, `error`).
    #[serde(default)]
    pub level: Option<ConsoleLevelParam>,
    /// Maximum number of entries to return (`1..=500`, defaults to `100`).
    #[serde(default)]
    pub limit: Option<u32>,
    /// When `true`, clear the console buffer after reading.
    #[serde(default)]
    pub clear: Option<bool>,
    /// Optional exclusive cursor returning only entries strictly after this sequence number
    /// (decimal u64 string). Pass the previous response's `nextSeq` (last delivered or allocated
    /// sequence number) to continue paging without skipping entries.
    #[serde(default)]
    pub since_seq: Option<String>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_network`.
///
/// Pagination uses an exclusive `sinceSeq` cursor: returned `nextSeq` is the last
/// delivered or allocated sequence number, so passing `nextSeq` back as `sinceSeq`
/// skips zero entries.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserNetworkParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Optional URL substring/pattern filter.
    #[serde(default)]
    pub url_pattern: Option<String>,
    /// Optional inclusive lower HTTP status code filter (`100..=599`).
    #[serde(default)]
    pub status_min: Option<u16>,
    /// Optional inclusive upper HTTP status code filter (`100..=599`).
    #[serde(default)]
    pub status_max: Option<u16>,
    /// Maximum number of entries to return (`1..=500`, defaults to `100`).
    #[serde(default)]
    pub limit: Option<u32>,
    /// When `true`, include captured response bodies (subject to extension settings).
    #[serde(default)]
    pub include_bodies: Option<bool>,
    /// When `true`, clear the network buffer after reading.
    #[serde(default)]
    pub clear: Option<bool>,
    /// Optional exclusive cursor returning only entries strictly after this sequence number
    /// (decimal u64 string). Pass the previous response's `nextSeq` (last delivered or allocated
    /// sequence number) to continue paging without skipping entries.
    #[serde(default)]
    pub since_seq: Option<String>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_downloads`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserDownloadsParams {
    /// Optional controlled tab ID filter.
    #[serde(default)]
    pub tab_id: Option<u32>,
    /// Fenced session handle (required when filtering by controlled tab ownership).
    #[serde(default)]
    pub session: Option<String>,
    /// Maximum number of downloads to return (`1..=200`, defaults to `50`).
    #[serde(default)]
    pub limit: Option<u32>,
    /// Optional download state filter (`in_progress`, `complete`, `interrupted`).
    #[serde(default)]
    pub state: Option<DownloadStateParam>,
    /// Optional lower timestamp bound in epoch milliseconds (`<= MAX_SAFE_INT`).
    #[serde(default)]
    pub since_ms: Option<u64>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_eval`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserEvalParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Non-empty JavaScript expression to evaluate in the target frame's main world.
    pub expression: String,
    /// Optional exact target frame ID.
    #[serde(default)]
    pub frame_id: Option<String>,
    /// When `true`, await promise results before returning.
    #[serde(default)]
    pub await_promise: Option<bool>,
    /// When `true`, serialize the result by value (default behavior in CDP).
    #[serde(default)]
    pub return_by_value: Option<bool>,
    /// Optional continuation token resuming a previously approved evaluation.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_request_human`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserRequestHumanParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Non-empty short reason for handing control to the human operator.
    pub reason: String,
    /// Non-empty operator-facing instructions describing what action is needed.
    pub prompt: String,
    /// Wait duration in milliseconds (defaults to `120000`; clamped to `1000..=300000`).
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// When `true`, also require explicit approval alongside the human handoff.
    #[serde(default)]
    pub require_approval: Option<bool>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_upload_files`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserUploadFilesParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Required fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Target file-input element ref or viewport coordinate target.
    pub target: RefTargetParam,
    /// Ordered list of 1..=64 non-empty, NUL-free local file paths within configured allowed roots.
    pub paths: Vec<String>,
    /// When `true`, dispatch synthetic `input`/`change` events after setting files.
    #[serde(default)]
    pub dispatch_events: Option<bool>,
    /// Optional continuation token resuming a previously approved upload (reuses exact cached staging IDs).
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

fn parse_bounded_limit(
    field_name: &str,
    raw: Option<u32>,
    default_value: u32,
    max_value: u32,
) -> Result<u32, ProtocolError> {
    let limit = raw.unwrap_or(default_value);
    if limit == 0 || limit > max_value {
        return Err(invalid_params_error(format!(
            "{field_name} must be in 1..={max_value}, got {limit}"
        )));
    }
    Ok(limit)
}

fn parse_since_seq(raw: Option<&str>) -> Result<Option<SequenceNumber>, ProtocolError> {
    raw.map(SequenceNumber::new)
        .transpose()
        .map_err(|err| invalid_params_error(format!("invalid sinceSeq: {err}")))
}

fn validate_non_empty_bounded(field_name: &str, value: &str) -> Result<(), ProtocolError> {
    if value.trim().is_empty() {
        return Err(invalid_params_error(format!(
            "{field_name} must be a non-empty string"
        )));
    }
    if value.len() > MAX_NATIVE_TO_EXT_BYTES {
        return Err(invalid_params_error(format!(
            "{field_name} exceeds maximum length of {MAX_NATIVE_TO_EXT_BYTES} bytes (got {})",
            value.len()
        )));
    }
    Ok(())
}

/// Build the validated `ConsoleInput` wire payload.
pub fn build_console_input(params: &BrowserConsoleParams) -> Result<ConsoleInput, ProtocolError> {
    let limit = parse_bounded_limit(
        "limit",
        params.limit,
        DEFAULT_CONSOLE_LIMIT,
        MAX_CONSOLE_LIMIT,
    )?;
    let since_seq = parse_since_seq(params.since_seq.as_deref())?;
    Ok(ConsoleInput {
        tab_id: params.tab_id,
        level: params.level.map(Into::into),
        limit: Some(limit),
        clear: params.clear,
        since_seq,
    })
}

/// Build the validated `NetworkInput` wire payload.
pub fn build_network_input(params: &BrowserNetworkParams) -> Result<NetworkInput, ProtocolError> {
    let limit = parse_bounded_limit(
        "limit",
        params.limit,
        DEFAULT_NETWORK_LIMIT,
        MAX_NETWORK_LIMIT,
    )?;
    let since_seq = parse_since_seq(params.since_seq.as_deref())?;
    if let Some(ref pattern) = params.url_pattern
        && pattern.len() > MAX_NATIVE_TO_EXT_BYTES
    {
        return Err(invalid_params_error(format!(
            "urlPattern exceeds maximum length of {MAX_NATIVE_TO_EXT_BYTES} bytes (got {})",
            pattern.len()
        )));
    }
    if let Some(min_status) = params.status_min
        && !(100..=599).contains(&min_status)
    {
        return Err(invalid_params_error(format!(
            "statusMin must be in 100..=599, got {min_status}"
        )));
    }
    if let Some(max_status) = params.status_max
        && !(100..=599).contains(&max_status)
    {
        return Err(invalid_params_error(format!(
            "statusMax must be in 100..=599, got {max_status}"
        )));
    }
    if let (Some(min_status), Some(max_status)) = (params.status_min, params.status_max)
        && min_status > max_status
    {
        return Err(invalid_params_error(format!(
            "statusMin ({min_status}) must be <= statusMax ({max_status})"
        )));
    }
    Ok(NetworkInput {
        tab_id: params.tab_id,
        url_pattern: params.url_pattern.clone(),
        status_min: params.status_min,
        status_max: params.status_max,
        limit: Some(limit),
        include_bodies: params.include_bodies,
        clear: params.clear,
        since_seq,
    })
}

/// Build the validated `DownloadsInput` wire payload.
pub fn build_downloads_input(
    params: &BrowserDownloadsParams,
) -> Result<DownloadsInput, ProtocolError> {
    let limit = parse_bounded_limit(
        "limit",
        params.limit,
        DEFAULT_DOWNLOADS_LIMIT,
        MAX_DOWNLOADS_LIMIT,
    )?;
    let since_ms = params
        .since_ms
        .map(SafeU64::new)
        .transpose()
        .map_err(|err| invalid_params_error(format!("invalid sinceMs: {err}")))?;
    Ok(DownloadsInput {
        tab_id: params.tab_id,
        limit: Some(limit),
        state: params.state.map(Into::into),
        since_ms,
    })
}

/// Build the validated `EvalInput` wire payload.
pub fn build_eval_input(params: &BrowserEvalParams) -> Result<EvalInput, ProtocolError> {
    validate_non_empty_bounded("expression", &params.expression)?;
    Ok(EvalInput {
        tab_id: params.tab_id,
        expression: params.expression.clone(),
        frame_id: params.frame_id.clone(),
        await_promise: params.await_promise,
        return_by_value: params.return_by_value,
    })
}

/// Build the validated `RequestHumanInput` wire payload alongside the resolved IPC deadline.
pub fn build_request_human_input(
    params: &BrowserRequestHumanParams,
) -> Result<(RequestHumanInput, u64), ProtocolError> {
    validate_non_empty_bounded("reason", &params.reason)?;
    validate_non_empty_bounded("prompt", &params.prompt)?;
    let clamped_timeout_ms = clamp_request_human_timeout_ms(params.timeout_ms);
    let safe_timeout = SafeU64::new(clamped_timeout_ms)
        .map_err(|err| invalid_params_error(format!("invalid timeoutMs: {err}")))?;
    let ipc_deadline_ms = resolve_request_human_ipc_deadline_ms(clamped_timeout_ms);
    let input = RequestHumanInput {
        tab_id: params.tab_id,
        reason: params.reason.clone(),
        prompt: params.prompt.clone(),
        timeout_ms: Some(safe_timeout),
        require_approval: params.require_approval,
    };
    Ok((input, ipc_deadline_ms))
}

/// Validate `browser_upload_files.paths` (`1..=64` non-empty, NUL-free strings).
pub fn validate_upload_paths(paths: &[String]) -> Result<(), ProtocolError> {
    if paths.is_empty() || paths.len() > MAX_UPLOAD_FILES_PER_REQUEST {
        return Err(invalid_params_error(format!(
            "paths must contain between 1 and {MAX_UPLOAD_FILES_PER_REQUEST} entries, got {}",
            paths.len()
        )));
    }
    for (idx, path) in paths.iter().enumerate() {
        if path.trim().is_empty() {
            return Err(invalid_params_error(format!(
                "paths[{idx}] must be a non-empty path"
            )));
        }
        if path.contains('\0') {
            return Err(invalid_params_error(format!(
                "paths[{idx}] must not contain NUL bytes"
            )));
        }
    }
    Ok(())
}

/// Build the validated `UploadFilesInput` wire payload using resolved staging IDs.
pub fn build_upload_files_input(
    params: &BrowserUploadFilesParams,
    staging_ids: Vec<StagingId>,
) -> Result<UploadFilesInput, ProtocolError> {
    if staging_ids.is_empty() || staging_ids.len() > MAX_UPLOAD_FILES_PER_REQUEST {
        return Err(invalid_params_error(format!(
            "stagingIds must contain between 1 and {MAX_UPLOAD_FILES_PER_REQUEST} entries, got {}",
            staging_ids.len()
        )));
    }
    let target = parse_ref_target(&params.target)?;
    Ok(UploadFilesInput {
        tab_id: params.tab_id,
        target,
        staging_ids,
        dispatch_events: params.dispatch_events,
    })
}

/// Compute a deterministic, unambiguous SHA-256 hex digest over an ordered list of upload paths.
///
/// Uses domain separation and big-endian byte-length prefixing so reordering, adding, removing,
/// or shifting delimiters between paths always yields a different digest.
#[must_use]
pub fn hash_upload_paths(paths: &[String]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"agy-upload-paths-v1\0");
    let count = u64::try_from(paths.len()).unwrap_or(u64::MAX);
    hasher.update(count.to_be_bytes());
    for path in paths {
        let len = u64::try_from(path.len()).unwrap_or(u64::MAX);
        hasher.update(len.to_be_bytes());
        hasher.update(path.as_bytes());
    }
    hex::encode(hasher.finalize())
}

/// Return `true` if a dispatch error indicates an unknown, expired, or missing staged upload ID.
#[must_use]
pub fn is_unknown_or_expired_staging_error(err: &ProtocolError) -> bool {
    if matches!(err.code, agy_protocol::ErrorCode::FileNotFound) {
        return true;
    }
    let msg = err.message.to_ascii_lowercase();
    msg.contains("staging")
        && (msg.contains("unknown")
            || msg.contains("expired")
            || msg.contains("missing")
            || msg.contains("not found")
            || msg.contains("invalid"))
}

/// Lookup key for the MCP-side approval-retry upload staging cache.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UploadCacheKey {
    pub profile_id: ProfileId,
    pub host_generation: HostGeneration,
    pub approval_id: ApprovalId,
}

/// Cached staged file IDs bound to an `APPROVAL_PENDING` upload grant.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UploadCacheEntry {
    pub normalized_paths_hash: String,
    pub staging_ids: Vec<StagingId>,
    pub expires_at_ms: u64,
    last_used_seq: u64,
}

/// Lookup result from [`UploadStagingCache::lookup_for_retry`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UploadCacheLookup {
    Hit(Vec<StagingId>),
    MissOrExpired,
    HashMismatch,
}

/// Bounded LRU + TTL cache binding `(profile_id, host_generation, approval_id)` to the exact
/// normalized paths hash and ordered `staging_ids` produced before `APPROVAL_PENDING`.
///
/// Guarantees a retry carrying `approvalContinuation` never silently re-stages different or
/// expired files under an existing human approval grant.
#[derive(Debug)]
pub struct UploadStagingCache {
    max_entries: usize,
    access_seq: u64,
    entries: HashMap<UploadCacheKey, UploadCacheEntry>,
}

impl Default for UploadStagingCache {
    fn default() -> Self {
        Self::new(MAX_UPLOAD_CACHE_ENTRIES)
    }
}

impl UploadStagingCache {
    /// Construct a new bounded cache with capacity `max_entries` (minimum 1).
    #[must_use]
    pub fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            access_seq: 0,
            entries: HashMap::new(),
        }
    }

    /// Current number of stored entries (before pruning).
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Return `true` if the cache holds no entries.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Drop any expired entries and any entries belonging to `profile_id` with a stale
    /// `host_generation != current_host_generation`.
    pub fn prune_and_invalidate_profile(
        &mut self,
        profile_id: &ProfileId,
        current_host_generation: &HostGeneration,
        now_ms: u64,
    ) {
        self.entries.retain(|key, entry| {
            if entry.expires_at_ms <= now_ms {
                return false;
            }
            if &key.profile_id == profile_id && &key.host_generation != current_host_generation {
                return false;
            }
            true
        });
    }

    /// Insert or replace a staged upload entry after receiving `APPROVAL_PENDING`.
    ///
    /// Evicts expired entries first, invalidates older `host_generation` entries for the same
    /// profile, and finally evicts the least-recently-used entry if capacity is full.
    pub fn insert(
        &mut self,
        key: UploadCacheKey,
        normalized_paths_hash: String,
        staging_ids: Vec<StagingId>,
        expires_at_ms: u64,
        now_ms: u64,
    ) {
        self.prune_and_invalidate_profile(&key.profile_id, &key.host_generation, now_ms);
        if expires_at_ms <= now_ms {
            self.entries.remove(&key);
            return;
        }
        if !self.entries.contains_key(&key)
            && self.entries.len() >= self.max_entries
            && let Some(lru_key) = self
                .entries
                .iter()
                .min_by_key(|(_, entry)| entry.last_used_seq)
                .map(|(k, _)| k.clone())
        {
            self.entries.remove(&lru_key);
        }
        self.access_seq = self.access_seq.saturating_add(1);
        let seq = self.access_seq;
        self.entries.insert(
            key,
            UploadCacheEntry {
                normalized_paths_hash,
                staging_ids,
                expires_at_ms,
                last_used_seq: seq,
            },
        );
    }

    /// Look up cached staging IDs for a retry carrying `approvalContinuation`.
    ///
    /// On a path-hash mismatch or expiry, the entry is evicted immediately so stale state cannot
    /// linger.
    pub fn lookup_for_retry(
        &mut self,
        key: &UploadCacheKey,
        expected_paths_hash: &str,
        now_ms: u64,
    ) -> UploadCacheLookup {
        self.prune_and_invalidate_profile(&key.profile_id, &key.host_generation, now_ms);
        let Some(entry) = self.entries.get_mut(key) else {
            return UploadCacheLookup::MissOrExpired;
        };
        if entry.normalized_paths_hash != expected_paths_hash {
            self.entries.remove(key);
            return UploadCacheLookup::HashMismatch;
        }
        self.access_seq = self.access_seq.saturating_add(1);
        entry.last_used_seq = self.access_seq;
        UploadCacheLookup::Hit(entry.staging_ids.clone())
    }

    /// Explicitly evict a single cache key.
    pub fn remove(&mut self, key: &UploadCacheKey) {
        self.entries.remove(key);
    }
}
