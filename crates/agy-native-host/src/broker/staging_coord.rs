//! Staging coordinator, policy barrier, deadline sweep, and worker quiescence state.

use super::canonicalize::{
    AGGREGATE_CANONICALIZE_TIMEOUT, PER_ROOT_CANONICALIZE_TIMEOUT, canonicalize_roots_with_timeouts,
};
use super::client::{
    PendingDisconnectQueue, map_nmh_send_error, send_error_response, send_mandatory_to_client,
};
use super::{current_time_ms, now_safe_u64};
use crate::client_conn::ClientHandle;
use crate::correlation::{CorrelationTable, PendingRequest, timeout_response};
use crate::nmh_io::NmhWriter;
use crate::staging::{
    SharedStagingStore, StageWorkItem, canonicalize_allowed_roots, run_stage_files_blocking,
};
use agy_protocol::{
    ApprovalContinuation, ConnectionId, Envelope, ErrorCode, Outcome, PROTOCOL_VERSION_MAX,
    PongEnvelope, ProfileId, ProtocolError, SafeU64, SessionHandle, StageFilesBody,
    StageFilesResponseEnvelope, StagedFileSummary, UploadDispatchEnvelope, UploadFilesInput,
};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, mpsc};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

/// Maximum number of pending `ping_sync_profile_<seq>_...` waiters retained in memory.
pub(super) const MAX_PENDING_SYNC_PONGS: usize = 64;

/// Callback used to canonicalize `uploadAllowedRoots` inside `spawn_blocking`.
///
/// Returns `Err(...)` on fatal helper failures (such as a helper-thread panic) so
/// callers fail closed and clear `allowed_roots` rather than applying partial roots.
pub type RootCanonicalizer = Arc<dyn Fn(&[String]) -> Result<Vec<PathBuf>, String> + Send + Sync>;

/// Callback used to execute one blocking `stage_files_request` worker.
pub type StageWorkerFn =
    Arc<dyn Fn(StageWorkItem) -> Result<Vec<StagedFileSummary>, ProtocolError> + Send + Sync>;

/// Optional broker hooks (used by integration tests for deterministic barrier/shutdown coverage).
#[derive(Clone)]
pub struct BrokerHooks {
    pub canonicalize_roots: RootCanonicalizer,
    pub stage_worker: StageWorkerFn,
}

impl Default for BrokerHooks {
    fn default() -> Self {
        Self {
            canonicalize_roots: Arc::new(|raw_roots| {
                canonicalize_roots_with_timeouts(
                    raw_roots,
                    PER_ROOT_CANONICALIZE_TIMEOUT,
                    AGGREGATE_CANONICALIZE_TIMEOUT,
                    canonicalize_allowed_roots,
                )
            }),
            stage_worker: Arc::new(run_stage_files_blocking),
        }
    }
}

/// Tracks active blocking staging workers so shutdown never returns while one is still running.
#[derive(Clone, Default)]
pub(super) struct StagingWorkerQuiescence {
    active: Arc<AtomicUsize>,
    idle: Arc<Notify>,
}

impl StagingWorkerQuiescence {
    fn enter(&self) -> StagingWorkerToken {
        self.active.fetch_add(1, Ordering::SeqCst);
        StagingWorkerToken {
            active: Arc::clone(&self.active),
            idle: Arc::clone(&self.idle),
        }
    }

    pub(super) async fn wait_idle(&self) {
        loop {
            let notified = self.idle.notified();
            if self.active.load(Ordering::SeqCst) == 0 {
                return;
            }
            notified.await;
        }
    }
}

struct StagingWorkerToken {
    active: Arc<AtomicUsize>,
    idle: Arc<Notify>,
}

impl Drop for StagingWorkerToken {
    fn drop(&mut self) {
        if self.active.fetch_sub(1, Ordering::SeqCst) == 1 {
            self.idle.notify_waiters();
        }
    }
}

/// Pending `stage_files_request` waiting for an in-flight `ProfileUpdated` barrier.
pub(super) struct PendingStageWaiter {
    pub(super) connection_id: ConnectionId,
    pub(super) client_session_id: String,
    pub(super) request_id: String,
    pub(super) source_paths: Vec<String>,
    pub(super) deadline: Instant,
}

/// Pending `browser_upload_files` request waiting for an in-flight `ProfileUpdated` barrier.
///
/// The request's `forwarding_id` is already reserved in `CorrelationTable` at ingress so no
/// concurrent request on the same connection can reuse `request_id` while queued.
pub(super) struct PendingUploadDispatch {
    pub(super) connection_id: ConnectionId,
    pub(super) client_session_id: String,
    pub(super) request_id: String,
    pub(super) forwarding_id: String,
    pub(super) sent_flag: Arc<AtomicBool>,
    pub(super) profile_id: Option<ProfileId>,
    pub(super) session: SessionHandle,
    pub(super) upload_input: UploadFilesInput,
    pub(super) deadline_ms: SafeU64,
    pub(super) approval_continuation: Option<ApprovalContinuation>,
    pub(super) deadline: Instant,
}

/// Active async blocking staging worker tracked for cancel, timeout, disconnect, and shutdown.
pub(super) struct ActiveStagingTask {
    pub(super) connection_id: ConnectionId,
    pub(super) client_session_id: String,
    pub(super) request_id: String,
    pub(super) deadline: Instant,
    pub(super) cancelled: bool,
    pub(super) timed_out: bool,
    pub(super) disconnected: bool,
    pub(super) cancel: CancellationToken,
    pub(super) handle: JoinHandle<()>,
}

/// Completion message sent by a blocking staging worker back to the broker loop.
pub(super) struct StageCompletion {
    pub(super) task_id: u64,
    pub(super) result: Result<Vec<StagedFileSummary>, ProtocolError>,
}

/// Result of off-loop canonicalization for a `BridgeEvent::ProfileUpdated`.
pub(super) struct ProfileCanonicalizationDone {
    pub(super) seq: u64,
    pub(super) result: Result<Vec<PathBuf>, String>,
}

/// Mutable broker-local state coordinating staging, settings barrier, and active workers.
pub(super) struct StagingBrokerState {
    pub(super) store: Option<SharedStagingStore>,
    pub(super) initial_profile_applied: bool,
    pub(super) latest_received_profile_seq: Option<u64>,
    pub(super) last_applied_profile_seq: Option<u64>,
    pub(super) pending_sync_pongs: VecDeque<(u64, String)>,
    pub(super) pending_stage_requests: VecDeque<PendingStageWaiter>,
    pub(super) pending_upload_dispatches: VecDeque<PendingUploadDispatch>,
    pub(super) active_tasks: HashMap<u64, ActiveStagingTask>,
    next_task_id: u64,
    done_tx: mpsc::Sender<StageCompletion>,
    pub(super) profile_done_tx: mpsc::Sender<ProfileCanonicalizationDone>,
    pub(super) staging_timeout: Duration,
    pub(super) hooks: BrokerHooks,
    pub(super) quiescence: StagingWorkerQuiescence,
}

impl StagingBrokerState {
    pub(super) fn new(
        store: Option<SharedStagingStore>,
        done_tx: mpsc::Sender<StageCompletion>,
        profile_done_tx: mpsc::Sender<ProfileCanonicalizationDone>,
        staging_timeout: Duration,
        hooks: BrokerHooks,
    ) -> Self {
        Self {
            store,
            initial_profile_applied: false,
            latest_received_profile_seq: None,
            last_applied_profile_seq: None,
            pending_sync_pongs: VecDeque::new(),
            pending_stage_requests: VecDeque::new(),
            pending_upload_dispatches: VecDeque::new(),
            active_tasks: HashMap::new(),
            next_task_id: 0,
            done_tx,
            profile_done_tx,
            staging_timeout,
            hooks,
            quiescence: StagingWorkerQuiescence::default(),
        }
    }

    /// Return `true` whenever no profile has been applied yet or a newer received
    /// `ProfileUpdated` sequence is still awaiting canonicalization.
    pub(super) fn is_policy_update_pending(&self) -> bool {
        !self.initial_profile_applied
            || self.last_applied_profile_seq < self.latest_received_profile_seq
    }

    pub(super) fn cancel_client_tasks(&mut self, connection_id: &ConnectionId) {
        self.pending_stage_requests
            .retain(|req| &req.connection_id != connection_id);
        self.pending_upload_dispatches
            .retain(|req| &req.connection_id != connection_id);
        for task in self.active_tasks.values_mut() {
            if &task.connection_id == connection_id {
                task.disconnected = true;
                task.cancel.cancel();
            }
        }
    }
}

fn upload_barrier_timeout_error() -> ProtocolError {
    ProtocolError::new(
        ErrorCode::Timeout,
        "timed out waiting for profile settings update before upload dispatch; retry shortly",
        true,
        Outcome::NotStarted,
    )
}

fn settle_upload_entry(store: &SharedStagingStore, fwd_id: &str, was_sent: bool, now_ms: u64) {
    let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
    if !was_sent {
        guard.settle_unsent_cancel(fwd_id);
    } else {
        guard.settle_sent_timeout_or_disconnect(fwd_id, now_ms);
    }
}

fn partition_expired<T, F>(queue: &mut VecDeque<T>, now: Instant, deadline_of: F) -> Vec<T>
where
    F: Fn(&T) -> Instant,
{
    let mut kept = VecDeque::new();
    let mut expired = Vec::new();
    while let Some(item) = queue.pop_front() {
        if deadline_of(&item) <= now {
            expired.push(item);
        } else {
            kept.push_back(item);
        }
    }
    *queue = kept;
    expired
}

pub(super) fn sweep_expired_requests(
    correlation: &mut CorrelationTable,
    nmh_writer: &NmhWriter,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let now = Instant::now();
    let now_ms = current_time_ms();

    let expired = correlation.expire_overdue(now);
    for entry in expired {
        if let Some(pos) = staging
            .pending_upload_dispatches
            .iter()
            .position(|u| u.forwarding_id == entry.forwarding_id)
        {
            let upload = staging.pending_upload_dispatches.remove(pos).unwrap();
            send_error_response(
                &upload.connection_id,
                &upload.client_session_id,
                upload.request_id,
                upload_barrier_timeout_error(),
                nmh_writer,
                correlation,
                clients,
                staging,
                pending_disconnects,
            );
            continue;
        }
        let cancelled_unsent = nmh_writer.cancel_normal_by_forwarding_id(&entry.forwarding_id);
        if entry.is_upload_dispatch
            && let Some(ref store) = staging.store
        {
            settle_upload_entry(
                store,
                &entry.forwarding_id,
                !cancelled_unsent && entry.was_sent(),
                now_ms,
            );
        }
        let resp = Envelope::Response(timeout_response(&entry));
        send_mandatory_to_client(
            &entry.connection_id,
            &entry.client_session_id,
            resp,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    sweep_expired_staging_queues(
        now,
        nmh_writer,
        correlation,
        clients,
        staging,
        pending_disconnects,
    );

    // Reclaim expired Staged / Delivered / PendingUnknown entries and closed-tab tombstones.
    if let Some(ref store) = staging.store {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        let _ = guard.sweep_expired(now_ms);
    }
}

fn sweep_expired_staging_queues(
    now: Instant,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    // Expire pending stage_files_request waiters blocked on a ProfileUpdated barrier.
    let timed_out_waiters =
        partition_expired(&mut staging.pending_stage_requests, now, |w| w.deadline);
    for waiter in timed_out_waiters {
        correlation.release_local_stage_request(&waiter.connection_id, &waiter.request_id);
        send_stage_error(
            &waiter.connection_id,
            &waiter.client_session_id,
            waiter.request_id,
            ProtocolError::new(
                ErrorCode::Timeout,
                "timed out waiting for profile settings update before staging files; retry shortly",
                true,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    // Expire pending browser_upload_files dispatches blocked on a ProfileUpdated barrier.
    let timed_out_uploads =
        partition_expired(&mut staging.pending_upload_dispatches, now, |u| u.deadline);
    for upload in timed_out_uploads {
        correlation.remove_by_forwarding_id(&upload.forwarding_id);
        send_error_response(
            &upload.connection_id,
            &upload.client_session_id,
            upload.request_id,
            upload_barrier_timeout_error(),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    // Cancel overdue active staging workers.
    let mut timed_out_tasks = Vec::new();
    for task in staging.active_tasks.values_mut() {
        if !task.cancelled && !task.timed_out && !task.disconnected && task.deadline <= now {
            task.timed_out = true;
            task.cancel.cancel();
            timed_out_tasks.push((
                task.connection_id.clone(),
                task.client_session_id.clone(),
                task.request_id.clone(),
            ));
        }
    }
    for (conn_id, sess_id, req_id) in timed_out_tasks {
        correlation.release_local_stage_request(&conn_id, &req_id);
        send_stage_error(
            &conn_id,
            &sess_id,
            req_id,
            ProtocolError::new(
                ErrorCode::Timeout,
                "file staging timed out; retry",
                true,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }
}

pub(super) fn settle_disconnected_pending(
    store: &Option<SharedStagingStore>,
    pending: &[PendingRequest],
    now_ms: u64,
) {
    let Some(store) = store else {
        return;
    };
    for entry in pending {
        if entry.is_upload_dispatch {
            settle_upload_entry(store, &entry.forwarding_id, entry.was_sent(), now_ms);
        }
    }
}

pub(super) fn handle_stage_completion(
    done: StageCompletion,
    staging: &mut StagingBrokerState,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let Some(task) = staging.active_tasks.remove(&done.task_id) else {
        return;
    };
    if task.cancelled
        || task.timed_out
        || task.disconnected
        || !clients.contains_key(&task.connection_id)
    {
        // Do NOT release `local_stage_requests` here: cancelled/timed_out/disconnected tasks
        // already released their ID when the terminal error or disconnect ran, and a newer
        // request may already be using that ID.
        // Discard any committed entries if the worker finished right before cancel,
        // timeout, or disconnect arrived so clients never orphan entries they never received.
        if let Ok(summaries) = done.result
            && let Some(ref store) = staging.store
        {
            let ids: Vec<_> = summaries.into_iter().map(|s| s.staging_id).collect();
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove_entries_by_ids(&ids);
        }
        return;
    }

    correlation.release_local_stage_request(&task.connection_id, &task.request_id);
    let resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: task.request_id,
        body: match done.result {
            Ok(staged) => StageFilesBody::Ok { staged },
            Err(error) => StageFilesBody::Error { error },
        },
    });
    send_mandatory_to_client(
        &task.connection_id,
        &task.client_session_id,
        resp,
        nmh_writer,
        correlation,
        clients,
        staging,
        pending_disconnects,
    );
}

fn prepare_stage_reservation(
    store: &Option<SharedStagingStore>,
    client_session_id: &str,
    file_count: usize,
    deadline: Instant,
) -> Result<(SharedStagingStore, u64, u64, Vec<PathBuf>, PathBuf), ProtocolError> {
    let Some(store) = store.clone() else {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "file staging store is not initialized",
            false,
            Outcome::NotStarted,
        ));
    };
    if deadline <= Instant::now() {
        return Err(ProtocolError::new(
            ErrorCode::Timeout,
            "file staging timed out before worker start; retry",
            true,
            Outcome::NotStarted,
        ));
    }
    let now_ms = current_time_ms();
    let (copy_id, started_policy_gen, allowed_roots, staging_root) = {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        let (copy_id, started_policy_gen, allowed_roots) =
            guard.begin_copy_reservation(client_session_id, file_count, now_ms)?;
        (
            copy_id,
            started_policy_gen,
            allowed_roots,
            guard.staging_root().to_path_buf(),
        )
    };
    Ok((
        store,
        copy_id,
        started_policy_gen,
        allowed_roots,
        staging_root,
    ))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn dispatch_stage_request(
    connection_id: ConnectionId,
    client_session_id: String,
    request_id: String,
    source_paths: Vec<String>,
    deadline: Instant,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let (store, copy_id, started_policy_gen, allowed_roots, staging_root) =
        match prepare_stage_reservation(
            &staging.store,
            &client_session_id,
            source_paths.len(),
            deadline,
        ) {
            Ok(res) => res,
            Err(error) => {
                correlation.release_local_stage_request(&connection_id, &request_id);
                send_stage_error(
                    &connection_id,
                    &client_session_id,
                    request_id,
                    error,
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                    pending_disconnects,
                );
                return;
            }
        };

    staging.next_task_id = staging.next_task_id.wrapping_add(1);
    let task_id = staging.next_task_id;
    let cancel = CancellationToken::new();
    let worker_cancel = cancel.clone();
    let done_tx = staging.done_tx.clone();
    let worker_session = client_session_id.clone();
    let stage_worker = Arc::clone(&staging.hooks.stage_worker);
    let worker_token = staging.quiescence.enter();

    let handle = tokio::spawn(async move {
        let res = tokio::task::spawn_blocking(move || {
            let _token = worker_token;
            stage_worker(StageWorkItem {
                store,
                copy_id,
                started_policy_gen,
                allowed_roots,
                client_session_id: worker_session,
                source_paths,
                staging_root,
                cancel: worker_cancel,
            })
        })
        .await
        .unwrap_or_else(|join_err| {
            Err(ProtocolError::new(
                ErrorCode::InternalError,
                format!("staging worker panicked: {join_err}"),
                false,
                Outcome::NotStarted,
            ))
        });
        let _ = done_tx
            .send(StageCompletion {
                task_id,
                result: res,
            })
            .await;
    });

    staging.active_tasks.insert(
        task_id,
        ActiveStagingTask {
            connection_id,
            client_session_id,
            request_id,
            deadline,
            cancelled: false,
            timed_out: false,
            disconnected: false,
            cancel,
            handle,
        },
    );
}

#[allow(clippy::too_many_arguments)]
pub(super) fn send_stage_error(
    connection_id: &ConnectionId,
    client_session_id: &str,
    request_id: String,
    error: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: request_id,
        body: StageFilesBody::Error { error },
    });
    send_mandatory_to_client(
        connection_id,
        client_session_id,
        resp,
        nmh_writer,
        correlation,
        clients,
        staging,
        pending_disconnects,
    );
}

pub(super) fn handle_profile_canonicalization_done(
    done: ProfileCanonicalizationDone,
    staging: &mut StagingBrokerState,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    // Monotonic fence: ignore stale completions older than the latest received or applied seq.
    let is_stale_received = staging
        .latest_received_profile_seq
        .is_some_and(|latest| done.seq < latest);
    let is_stale_applied = staging
        .last_applied_profile_seq
        .is_some_and(|applied| done.seq < applied);
    if is_stale_received || is_stale_applied {
        debug!(
            seq = done.seq,
            latest_received = ?staging.latest_received_profile_seq,
            last_applied = ?staging.last_applied_profile_seq,
            "discarding stale out-of-order ProfileUpdated canonicalization result"
        );
        return;
    }

    let roots_to_apply = match done.result {
        Ok(canonical_roots) => canonical_roots,
        Err(reason) => {
            warn!(
                seq = done.seq,
                error = %reason,
                "uploadAllowedRoots canonicalization failed; clearing allowed_roots (fail closed)"
            );
            Vec::new()
        }
    };

    if let Some(store) = staging.store.clone() {
        {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            let _ = guard.apply_canonical_allowed_roots(roots_to_apply);
        }
        cancel_revoked_unsent_uploads(
            &store,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    staging.last_applied_profile_seq = Some(
        staging
            .last_applied_profile_seq
            .map_or(done.seq, |prev| prev.max(done.seq)),
    );
    staging.initial_profile_applied = true;

    let queued: Vec<PendingStageWaiter> = staging.pending_stage_requests.drain(..).collect();
    for waiter in queued {
        if !clients.contains_key(&waiter.connection_id) {
            correlation.release_local_stage_request(&waiter.connection_id, &waiter.request_id);
            continue;
        }
        dispatch_stage_request(
            waiter.connection_id,
            waiter.client_session_id,
            waiter.request_id,
            waiter.source_paths,
            waiter.deadline,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    let queued_uploads: Vec<PendingUploadDispatch> =
        staging.pending_upload_dispatches.drain(..).collect();
    for upload in queued_uploads {
        if !clients.contains_key(&upload.connection_id) {
            correlation.remove_by_forwarding_id(&upload.forwarding_id);
            continue;
        }
        dispatch_upload_request(
            upload,
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }

    flush_ready_profile_sync_pongs(staging, nmh_writer);
}

fn prepare_upload_dispatch(
    store: &Option<SharedStagingStore>,
    fwd_id: &str,
    client_session_id: &str,
    staging_ids: &[agy_protocol::StagingId],
    deadline: Instant,
) -> Result<(SharedStagingStore, Vec<agy_protocol::StagedFileEntry>), ProtocolError> {
    let Some(store) = store.clone() else {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            "file staging store is not initialized",
            false,
            Outcome::NotStarted,
        ));
    };
    if deadline <= Instant::now() {
        return Err(ProtocolError::new(
            ErrorCode::Timeout,
            "upload dispatch timed out before transmission; retry",
            true,
            Outcome::NotStarted,
        ));
    }
    let resolved_files = {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        guard.reserve_for_dispatch(fwd_id, client_session_id, staging_ids, current_time_ms())?
    };
    Ok((store, resolved_files))
}

pub(super) fn dispatch_upload_request(
    upload: PendingUploadDispatch,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let PendingUploadDispatch {
        connection_id,
        client_session_id,
        request_id: original_id,
        forwarding_id: fwd_id,
        sent_flag,
        profile_id,
        session,
        upload_input,
        deadline_ms,
        approval_continuation,
        deadline,
    } = upload;

    let (store, resolved_files) = match prepare_upload_dispatch(
        &staging.store,
        &fwd_id,
        &client_session_id,
        &upload_input.staging_ids,
        deadline,
    ) {
        Ok(res) => res,
        Err(err) => {
            correlation.remove_by_forwarding_id(&fwd_id);
            send_error_response(
                &connection_id,
                &client_session_id,
                original_id,
                err,
                nmh_writer,
                correlation,
                clients,
                staging,
                pending_disconnects,
            );
            return;
        }
    };

    let outbound = Envelope::UploadDispatch(UploadDispatchEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: fwd_id.clone(),
        client_session_id: client_session_id.clone(),
        connection_id: Some(connection_id.clone()),
        profile_id,
        session,
        tab_id: upload_input.tab_id,
        target: upload_input.target,
        staging_ids: upload_input.staging_ids,
        resolved_files,
        dispatch_events: upload_input.dispatch_events,
        include_snapshot: upload_input.include_snapshot,
        deadline_ms,
        approval_continuation,
    });
    if let Err(err) = nmh_writer.try_send_normal_tracked(
        outbound,
        fwd_id.clone(),
        connection_id.clone(),
        sent_flag,
        deadline,
    ) {
        correlation.remove_by_forwarding_id(&fwd_id);
        {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            guard.settle_unsent_cancel(&fwd_id);
        }
        send_error_response(
            &connection_id,
            &client_session_id,
            original_id,
            map_nmh_send_error(err),
            nmh_writer,
            correlation,
            clients,
            staging,
            pending_disconnects,
        );
    }
}

fn flush_ready_profile_sync_pongs(staging: &mut StagingBrokerState, nmh_writer: &NmhWriter) {
    let Some(applied_seq) = staging.last_applied_profile_seq else {
        return;
    };
    let mut still_pending = VecDeque::new();
    while let Some((required_seq, ping_id)) = staging.pending_sync_pongs.pop_front() {
        if applied_seq >= required_seq {
            let pong = Envelope::Pong(PongEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: ping_id,
                timestamp_ms: now_safe_u64(),
            });
            let _ = nmh_writer.send_control(pong);
        } else {
            still_pending.push_back((required_seq, ping_id));
        }
    }
    staging.pending_sync_pongs = still_pending;
}

fn cancel_revoked_unsent_uploads(
    store: &SharedStagingStore,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging_for_send: &mut StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    let violated_fwds = {
        let guard = store.lock().unwrap_or_else(|e| e.into_inner());
        guard.in_flight_fwd_ids_violating_current_roots()
    };
    for fwd_id in violated_fwds {
        if nmh_writer.cancel_normal_by_forwarding_id(&fwd_id) {
            {
                let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                guard.settle_unsent_cancel(&fwd_id);
            }
            if let Some(removed) = correlation.remove_by_forwarding_id(&fwd_id) {
                send_error_response(
                    &removed.connection_id,
                    &removed.client_session_id,
                    removed.original_id,
                    ProtocolError::new(
                        ErrorCode::FileAccessDenied,
                        "upload source root was revoked before dispatch",
                        false,
                        Outcome::NotStarted,
                    ),
                    nmh_writer,
                    correlation,
                    clients,
                    staging_for_send,
                    pending_disconnects,
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client_conn::SharedClientBudgets;
    use agy_protocol::CommandRequest;

    fn make_inactive_test_task(
        connection_id: &ConnectionId,
        client_session_id: &str,
        request_id: &str,
        deadline: Instant,
        cancelled: bool,
        timed_out: bool,
    ) -> ActiveStagingTask {
        ActiveStagingTask {
            connection_id: connection_id.clone(),
            client_session_id: client_session_id.to_owned(),
            request_id: request_id.to_owned(),
            deadline,
            cancelled,
            timed_out,
            disconnected: false,
            cancel: CancellationToken::new(),
            handle: tokio::spawn(async {}),
        }
    }

    fn assert_dup_invalid_params(err: ProtocolError) {
        assert_eq!(err.code, ErrorCode::InvalidParams);
        assert_eq!(err.outcome, Outcome::NotStarted);
    }

    #[tokio::test]
    async fn handle_stage_completion_keeps_reused_reservation_after_cancel_or_timeout() {
        let (stage_done_tx, _stage_done_rx) = mpsc::channel(4);
        let (profile_done_tx, _profile_done_rx) = mpsc::channel(4);
        let mut staging = StagingBrokerState::new(
            None,
            stage_done_tx,
            profile_done_tx,
            Duration::from_secs(5),
            BrokerHooks::default(),
        );
        let (nmh_writer, writer_handle) = crate::nmh_io::spawn_nmh_writer(std::io::sink());
        let mut correlation = CorrelationTable::new();
        let mut clients: HashMap<ConnectionId, ClientHandle> = HashMap::new();
        let mut pending_disconnects = PendingDisconnectQueue::default();

        let conn_id = ConnectionId::new("conn_m4_r6").unwrap();
        let sess_id = "sess-m4-r6".to_owned();
        let req_id = "req-reused".to_owned();

        // Insert a live client so the guard triggers strictly on `cancelled` / `timed_out`,
        // not on missing client membership.
        let (broker_stream, _client_stream) = tokio::io::duplex(4096);
        let (inbound_tx, _inbound_rx) = mpsc::channel(4);
        let (disc_tx, _disc_rx) = mpsc::unbounded_channel();
        let client_handle = ClientHandle::spawn(
            conn_id.clone(),
            sess_id.clone(),
            broker_stream,
            inbound_tx,
            disc_tx,
            SharedClientBudgets::default(),
        );
        clients.insert(conn_id.clone(), client_handle);

        // Register a new reservation reusing the exact same `(connection_id, request_id)`
        // after earlier cancelled and timed-out tasks already released it.
        correlation
            .register_local_stage_request(conn_id.clone(), sess_id.clone(), req_id.clone())
            .expect("reused reservation should register");

        let deadline = Instant::now() + Duration::from_secs(5);
        staging.active_tasks.insert(
            1,
            make_inactive_test_task(&conn_id, &sess_id, &req_id, deadline, true, false),
        );
        staging.active_tasks.insert(
            2,
            make_inactive_test_task(&conn_id, &sess_id, &req_id, deadline, false, true),
        );

        let status_cmd = CommandRequest::BrowserStatus(agy_protocol::StatusInput {});

        // Late completion for cancelled task must not release the reused reservation.
        handle_stage_completion(
            StageCompletion {
                task_id: 1,
                result: Ok(Vec::new()),
            },
            &mut staging,
            &nmh_writer,
            &mut correlation,
            &mut clients,
            &mut pending_disconnects,
        );
        assert!(!staging.active_tasks.contains_key(&1));
        assert_dup_invalid_params(
            correlation
                .register_local_stage_request(conn_id.clone(), sess_id.clone(), req_id.clone())
                .unwrap_err(),
        );
        assert_dup_invalid_params(
            correlation
                .register_request_at(
                    conn_id.clone(),
                    sess_id.clone(),
                    req_id.clone(),
                    &status_cmd,
                    Instant::now(),
                    5_000,
                )
                .unwrap_err(),
        );

        // Late completion for timed-out task must also leave the reused reservation active.
        handle_stage_completion(
            StageCompletion {
                task_id: 2,
                result: Ok(Vec::new()),
            },
            &mut staging,
            &nmh_writer,
            &mut correlation,
            &mut clients,
            &mut pending_disconnects,
        );
        assert!(staging.active_tasks.is_empty());
        assert_dup_invalid_params(
            correlation
                .register_local_stage_request(conn_id.clone(), sess_id.clone(), req_id.clone())
                .unwrap_err(),
        );

        // Explicit release of the live reservation allows reuse again.
        assert!(correlation.release_local_stage_request(&conn_id, &req_id));
        correlation
            .register_local_stage_request(conn_id.clone(), sess_id, req_id)
            .expect("explicitly released reservation should be reusable");

        for (_, handle) in clients.drain() {
            handle.abort();
        }
        nmh_writer.close();
        let _ = writer_handle.join();
    }
}
