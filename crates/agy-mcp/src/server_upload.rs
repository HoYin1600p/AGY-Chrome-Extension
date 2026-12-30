//! Upload staging and approval-retry coordination for `browser_upload_files`.

use crate::client_pool::{ClientPool, DiscoveredProfile, select_live_profile};
use crate::error::{McpBridgeError, invalid_params_error};
use crate::server_dispatch::{to_json_call_result, unexpected_response};
use crate::tools::{
    BrowserUploadFilesParams, UploadCacheKey, UploadCacheLookup, UploadStagingCache,
    build_upload_files_input, hash_upload_paths, is_unknown_or_expired_staging_error,
    parse_approval_continuation, parse_profile_id, parse_session_handle, validate_upload_paths,
};
use agy_protocol::{
    ApprovalContinuation, ApprovalPendingDetails, CommandRequest, CommandResponse, ErrorCode,
    HostGeneration, Outcome, ProfileId, ProtocolError, SessionHandle, StagingId,
};
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

struct ValidatedUploadParams {
    requested_profile: Option<ProfileId>,
    session: SessionHandle,
    approval_continuation: Option<ApprovalContinuation>,
    paths_hash: String,
}

struct StagingContext<'a> {
    pool: &'a ClientPool,
    upload_cache: &'a Mutex<UploadStagingCache>,
    discovered: &'a [DiscoveredProfile],
    pinned_profile_id: &'a ProfileId,
    pinned_host_generation: &'a HostGeneration,
    deadline: Instant,
    total_deadline_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

fn lock_upload_cache(
    upload_cache: &Mutex<UploadStagingCache>,
) -> MutexGuard<'_, UploadStagingCache> {
    upload_cache
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn validate_upload_params(
    params: &BrowserUploadFilesParams,
) -> Result<ValidatedUploadParams, ProtocolError> {
    let requested_profile = parse_profile_id(params.profile_id.as_deref())?;
    // Reject missing session BEFORE staging any files on the host.
    let session = match parse_session_handle(params.session.as_deref())? {
        Some(handle) => handle,
        None => {
            return Err(invalid_params_error(
                "browser_upload_files requires a non-empty session handle",
            ));
        }
    };
    let approval_continuation = parse_approval_continuation(params.approval_continuation.as_ref())?;
    validate_upload_paths(&params.paths)?;
    let paths_hash = hash_upload_paths(&params.paths);
    // Validate target early before doing any IPC or staging work.
    crate::tools::parse_ref_target(&params.target)?;
    Ok(ValidatedUploadParams {
        requested_profile,
        session,
        approval_continuation,
        paths_hash,
    })
}

fn lookup_cached_staging_ids(
    upload_cache: &Mutex<UploadStagingCache>,
    key: &UploadCacheKey,
    paths_hash: &str,
    current_ms: u64,
) -> Result<Vec<StagingId>, ProtocolError> {
    let lookup = lock_upload_cache(upload_cache).lookup_for_retry(key, paths_hash, current_ms);
    match lookup {
        UploadCacheLookup::Hit(ids) => Ok(ids),
        UploadCacheLookup::MissOrExpired => Err(ProtocolError::new(
            ErrorCode::ApprovalInvalidated,
            "cached staged files for approvalContinuation are missing or expired; submit a fresh upload without approvalContinuation and obtain new approval",
            false,
            Outcome::NotStarted,
        )),
        UploadCacheLookup::HashMismatch => Err(ProtocolError::new(
            ErrorCode::ApprovalInvalidated,
            "upload paths do not match the staged files bound to this approvalContinuation; cached entry evicted — submit a fresh upload and obtain new approval",
            false,
            Outcome::NotStarted,
        )),
    }
}

async fn resolve_staging_ids(
    ctx: &StagingContext<'_>,
    params: &BrowserUploadFilesParams,
    validated: &ValidatedUploadParams,
    current_ms: u64,
    cancel_token: CancellationToken,
) -> Result<Vec<StagingId>, ProtocolError> {
    if let Some(ref continuation) = validated.approval_continuation {
        let key = UploadCacheKey {
            profile_id: ctx.pinned_profile_id.clone(),
            host_generation: ctx.pinned_host_generation.clone(),
            approval_id: continuation.approval_id.clone(),
        };
        return lookup_cached_staging_ids(
            ctx.upload_cache,
            &key,
            &validated.paths_hash,
            current_ms,
        );
    }

    let stage_outcome = ctx
        .pool
        .stage_files_until(
            ctx.discovered,
            Some(ctx.pinned_profile_id),
            Some(ctx.pinned_host_generation),
            params.paths.clone(),
            ctx.deadline,
            ctx.total_deadline_ms,
            cancel_token,
        )
        .await?;

    if &stage_outcome.profile.profile_id != ctx.pinned_profile_id
        || &stage_outcome.profile.host_generation != ctx.pinned_host_generation
    {
        return Err(ProtocolError::new(
            ErrorCode::IpcDisconnected,
            "host generation changed during file staging; please retry",
            false,
            Outcome::NotStarted,
        ));
    }

    Ok(stage_outcome
        .staged
        .into_iter()
        .map(|entry| entry.staging_id)
        .collect())
}

fn handle_upload_error(
    upload_cache: &Mutex<UploadStagingCache>,
    pinned_profile_id: ProfileId,
    pinned_host_generation: HostGeneration,
    approval_continuation: Option<&ApprovalContinuation>,
    paths_hash: String,
    staging_ids: Vec<StagingId>,
    err: &ProtocolError,
) -> CallToolResult {
    if err.code == ErrorCode::ApprovalPending
        && let Some(ref details_val) = err.details
        && let Ok(details) = serde_json::from_value::<ApprovalPendingDetails>(details_val.clone())
    {
        let key = UploadCacheKey {
            profile_id: pinned_profile_id,
            host_generation: pinned_host_generation,
            approval_id: details.approval_id,
        };
        lock_upload_cache(upload_cache).insert(
            key,
            paths_hash,
            staging_ids,
            details.expires_at_ms.get(),
            now_ms(),
        );
        return McpBridgeError::protocol_error_to_call_result(err);
    }

    if let Some(cont) = approval_continuation {
        let key = UploadCacheKey {
            profile_id: pinned_profile_id,
            host_generation: pinned_host_generation,
            approval_id: cont.approval_id.clone(),
        };
        if is_unknown_or_expired_staging_error(err) {
            lock_upload_cache(upload_cache).remove(&key);
            let mut wrapped = err.clone();
            wrapped.message = format!(
                "{} (cached staging invalidated; submit a fresh upload without approvalContinuation and obtain new approval)",
                err.message
            );
            return McpBridgeError::protocol_error_to_call_result(&wrapped);
        }
        if matches!(
            err.code,
            ErrorCode::ApprovalRejected
                | ErrorCode::ApprovalExpired
                | ErrorCode::ApprovalInvalidated
        ) {
            lock_upload_cache(upload_cache).remove(&key);
        }
    }

    McpBridgeError::protocol_error_to_call_result(err)
}

pub(crate) async fn dispatch_upload_files(
    pool: &ClientPool,
    upload_cache: &Mutex<UploadStagingCache>,
    params: BrowserUploadFilesParams,
    context: RequestContext<RoleServer>,
) -> CallToolResult {
    let validated = match validate_upload_params(&params) {
        Ok(v) => v,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    let total_deadline_ms = pool
        .default_deadline_ms()
        .clamp(1, agy_protocol::MAX_SAFE_INT);
    let deadline = Instant::now() + std::time::Duration::from_millis(total_deadline_ms);

    let discovered = match pool
        .discover_profiles_until(deadline, total_deadline_ms, &context.ct)
        .await
    {
        Ok(list) => list,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    let selected = match select_live_profile(&discovered, validated.requested_profile.as_ref()) {
        Ok(profile) => profile.clone(),
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    let pinned_profile_id = selected.summary.profile_id.clone();
    let pinned_host_generation = selected.summary.host_generation.clone();
    let current_ms = now_ms();

    // Always prune expired entries and invalidate entries from prior host generations.
    lock_upload_cache(upload_cache).prune_and_invalidate_profile(
        &pinned_profile_id,
        &pinned_host_generation,
        current_ms,
    );

    let staging_ctx = StagingContext {
        pool,
        upload_cache,
        discovered: &discovered,
        pinned_profile_id: &pinned_profile_id,
        pinned_host_generation: &pinned_host_generation,
        deadline,
        total_deadline_ms,
    };
    let staging_ids = match resolve_staging_ids(
        &staging_ctx,
        &params,
        &validated,
        current_ms,
        context.ct.clone(),
    )
    .await
    {
        Ok(ids) => ids,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    let input = match build_upload_files_input(&params, staging_ids.clone()) {
        Ok(inp) => inp,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    match pool
        .call_command_with_approval_until(
            &discovered,
            Some(&pinned_profile_id),
            Some(&pinned_host_generation),
            Some(validated.session),
            CommandRequest::BrowserUploadFiles(input),
            validated.approval_continuation.clone(),
            deadline,
            total_deadline_ms,
            context.ct,
        )
        .await
    {
        Ok(outcome) => match outcome.response {
            CommandResponse::BrowserUploadFiles(output) => {
                if let Some(ref cont) = validated.approval_continuation {
                    let key = UploadCacheKey {
                        profile_id: pinned_profile_id,
                        host_generation: pinned_host_generation,
                        approval_id: cont.approval_id.clone(),
                    };
                    lock_upload_cache(upload_cache).remove(&key);
                }
                to_json_call_result(&output)
            }
            other => unexpected_response("browser_upload_files", &other),
        },
        Err(err) => handle_upload_error(
            upload_cache,
            pinned_profile_id,
            pinned_host_generation,
            validated.approval_continuation.as_ref(),
            validated.paths_hash,
            staging_ids,
            &err,
        ),
    }
}
