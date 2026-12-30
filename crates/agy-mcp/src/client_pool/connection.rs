//! Multiplexed per-profile IPC connection tasks and pending request tracking.

use super::resume::ResumeStore;
use super::types::{ConnectionEndpoint, ProfileStream, now_safe_ms, remaining_deadline_ms};
use agy_protocol::{
    CancelEnvelope, CommandResponse, Envelope, ErrorCode, Outcome, PROTOCOL_VERSION_MAX,
    PongEnvelope, ProfileId, ProtocolError, RequestEnvelope, ResponseBody, SessionClosedEnvelope,
    SessionHandle, StageFilesBody, StageFilesRequestEnvelope, StageFilesResponseEnvelope,
    StagedFileSummary, TransportDirection, read_frame_async, write_frame_async,
};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use tokio::io::{ReadHalf, WriteHalf};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, trace, warn};

/// Outgoing frame queue capacity per pooled profile connection.
const OUTBOUND_QUEUE_CAPACITY: usize = 64;

pub(super) enum PendingReply {
    Command(Box<CommandResponse>),
    StageFiles(Vec<StagedFileSummary>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ExpectedReplyKind {
    Command,
    StageFiles,
}

struct SendTrackedWait<'a> {
    req_id: String,
    deadline: Instant,
    total_deadline_ms: u64,
    cancel_token: CancellationToken,
    client_session_id: &'a str,
}

struct PendingEntry {
    session: Option<SessionHandle>,
    expected: ExpectedReplyKind,
    tx: oneshot::Sender<Result<PendingReply, ProtocolError>>,
}

type PendingMap = HashMap<String, PendingEntry>;

enum TrackedOutbound {
    Request(Box<RequestEnvelope>),
    StageFiles(Box<StageFilesRequestEnvelope>),
}

struct TrackedItem {
    req_id: String,
    req: TrackedOutbound,
    deadline: Instant,
    total_deadline_ms: u64,
    cancel_token: CancellationToken,
    /// Linearizable state: 0 = queued, 1 = sending, 2 = cancelled.
    dispatch_state: Arc<AtomicU8>,
}

enum OutboundItem {
    Control(Box<Envelope>),
    Tracked(TrackedItem),
}

pub(super) struct SendTrackedParams<'a> {
    pub req_id: String,
    pub session: Option<SessionHandle>,
    pub expected: ExpectedReplyKind,
    pub envelope: Envelope,
    pub client_session_id: &'a str,
    pub deadline: Instant,
    pub total_deadline_ms: u64,
    pub cancel_token: CancellationToken,
}

struct ReaderContext {
    tx: mpsc::Sender<OutboundItem>,
    pending: Arc<Mutex<PendingMap>>,
    profile_id: ProfileId,
    client_session_id: String,
    resume_store: ResumeStore,
}

pub(super) struct PooledConnection {
    pub endpoint: ConnectionEndpoint,
    tx: mpsc::Sender<OutboundItem>,
    pending: Arc<Mutex<PendingMap>>,
    closed: Arc<AtomicBool>,
    shutdown: CancellationToken,
}

impl PooledConnection {
    pub(super) fn spawn(
        stream: ProfileStream,
        profile_id: ProfileId,
        client_session_id: String,
        endpoint: ConnectionEndpoint,
        resume_store: ResumeStore,
    ) -> Arc<Self> {
        let (reader, writer) = tokio::io::split(stream);
        let (tx, rx) = mpsc::channel::<OutboundItem>(OUTBOUND_QUEUE_CAPACITY);
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let shutdown = CancellationToken::new();

        tokio::spawn(run_writer_task(
            writer,
            rx,
            Arc::clone(&pending),
            Arc::clone(&closed),
            shutdown.clone(),
            profile_id.clone(),
        ));

        let reader_ctx = ReaderContext {
            tx: tx.clone(),
            pending: Arc::clone(&pending),
            profile_id,
            client_session_id,
            resume_store,
        };
        tokio::spawn(run_reader_task(
            reader,
            reader_ctx,
            Arc::clone(&closed),
            shutdown.clone(),
        ));

        Arc::new(Self {
            endpoint,
            tx,
            pending,
            closed,
            shutdown,
        })
    }

    pub(super) fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire) || self.tx.is_closed()
    }

    pub(super) fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.shutdown.cancel();
    }

    pub(super) fn outbound_queue_len(&self) -> usize {
        self.tx.max_capacity().saturating_sub(self.tx.capacity())
    }

    pub(super) async fn send_tracked(
        &self,
        params: SendTrackedParams<'_>,
    ) -> Result<PendingReply, ProtocolError> {
        let SendTrackedParams {
            req_id,
            session,
            expected,
            envelope,
            deadline,
            total_deadline_ms,
            cancel_token,
            client_session_id,
        } = params;
        let (resp_tx, resp_rx) = oneshot::channel();
        self.pending.lock().await.insert(
            req_id.clone(),
            PendingEntry {
                session,
                expected,
                tx: resp_tx,
            },
        );

        let dispatch_state = Arc::new(AtomicU8::new(0));
        let outbound = build_outbound_item(
            envelope,
            &req_id,
            deadline,
            total_deadline_ms,
            &cancel_token,
            &dispatch_state,
        );

        self.queue_outbound(
            outbound,
            &req_id,
            deadline,
            total_deadline_ms,
            &cancel_token,
            &dispatch_state,
        )
        .await?;

        let wait_params = SendTrackedWait {
            req_id,
            deadline,
            total_deadline_ms,
            cancel_token,
            client_session_id,
        };
        self.await_pending_reply(resp_rx, &wait_params, &dispatch_state)
            .await
    }

    async fn queue_outbound(
        &self,
        outbound: OutboundItem,
        req_id: &str,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: &CancellationToken,
        dispatch_state: &AtomicU8,
    ) -> Result<(), ProtocolError> {
        let send_res = tokio::select! {
            () = cancel_token.cancelled() => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(req_id);
                return Err(ProtocolError::new(
                    ErrorCode::Cancelled,
                    "request cancelled before queueing",
                    false,
                    Outcome::NotStarted,
                ));
            }
            res = tokio::time::timeout_at(deadline, self.tx.send(outbound)) => res,
        };
        match send_res {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(req_id);
                self.close();
                Err(ProtocolError::new(
                    ErrorCode::IpcDisconnected,
                    "IPC connection closed before request could be queued",
                    false,
                    Outcome::NotStarted,
                ))
            }
            Err(_) => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(req_id);
                Err(ProtocolError::new(
                    ErrorCode::Timeout,
                    format!("command queue wait exceeded deadline of {total_deadline_ms} ms"),
                    false,
                    Outcome::NotStarted,
                ))
            }
        }
    }

    async fn await_pending_reply(
        &self,
        resp_rx: oneshot::Receiver<Result<PendingReply, ProtocolError>>,
        params: &SendTrackedWait<'_>,
        dispatch_state: &AtomicU8,
    ) -> Result<PendingReply, ProtocolError> {
        tokio::select! {
            res = resp_rx => res.unwrap_or_else(|_| Err(ProtocolError::new(
                ErrorCode::IpcDisconnected,
                "IPC connection closed while awaiting response",
                false,
                Outcome::Unknown,
            ))),
            () = params.cancel_token.cancelled() => {
                Err(self.finish_aborted_wait(
                    params,
                    dispatch_state,
                    true,
                ).await)
            }
            () = tokio::time::sleep_until(params.deadline) => {
                Err(self.finish_aborted_wait(
                    params,
                    dispatch_state,
                    false,
                ).await)
            }
        }
    }

    async fn finish_aborted_wait(
        &self,
        params: &SendTrackedWait<'_>,
        dispatch_state: &AtomicU8,
        cancelled: bool,
    ) -> ProtocolError {
        let prev = dispatch_state.compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
        self.pending.lock().await.remove(&params.req_id);
        if prev == Ok(0) || prev == Err(2) {
            return if cancelled {
                ProtocolError::new(
                    ErrorCode::Cancelled,
                    "request cancelled before write",
                    false,
                    Outcome::NotStarted,
                )
            } else {
                ProtocolError::new(
                    ErrorCode::Timeout,
                    format!(
                        "command queue wait exceeded deadline of {} ms",
                        params.total_deadline_ms
                    ),
                    false,
                    Outcome::NotStarted,
                )
            };
        }

        let reason = if cancelled {
            "mcp_request_cancelled"
        } else {
            "deadline_exceeded"
        };
        let cancel_env = Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: params.req_id.clone(),
            client_session_id: params.client_session_id.to_owned(),
            reason: Some(reason.to_owned()),
        });
        let _ = self
            .tx
            .try_send(OutboundItem::Control(Box::new(cancel_env)));

        if cancelled {
            ProtocolError::new(
                ErrorCode::Cancelled,
                "request cancelled by MCP client",
                false,
                Outcome::Unknown,
            )
        } else {
            ProtocolError::new(
                ErrorCode::Timeout,
                format!(
                    "command exceeded deadline of {} ms",
                    params.total_deadline_ms
                ),
                false,
                Outcome::Unknown,
            )
        }
    }
}

fn build_outbound_item(
    envelope: Envelope,
    req_id: &str,
    deadline: Instant,
    total_deadline_ms: u64,
    cancel_token: &CancellationToken,
    dispatch_state: &Arc<AtomicU8>,
) -> OutboundItem {
    match envelope {
        Envelope::Request(req) => OutboundItem::Tracked(TrackedItem {
            req_id: req_id.to_owned(),
            req: TrackedOutbound::Request(Box::new(req)),
            deadline,
            total_deadline_ms,
            cancel_token: cancel_token.clone(),
            dispatch_state: Arc::clone(dispatch_state),
        }),
        Envelope::StageFilesRequest(req) => OutboundItem::Tracked(TrackedItem {
            req_id: req_id.to_owned(),
            req: TrackedOutbound::StageFiles(Box::new(req)),
            deadline,
            total_deadline_ms,
            cancel_token: cancel_token.clone(),
            dispatch_state: Arc::clone(dispatch_state),
        }),
        other => OutboundItem::Control(Box::new(other)),
    }
}

/// Writer task: serializes outbound envelopes and recomputes remaining `deadline_ms`
/// immediately before writing `RequestEnvelope`s.
async fn run_writer_task(
    mut writer: WriteHalf<ProfileStream>,
    mut rx: mpsc::Receiver<OutboundItem>,
    pending: Arc<Mutex<PendingMap>>,
    closed: Arc<AtomicBool>,
    shutdown: CancellationToken,
    profile_id: ProfileId,
) {
    loop {
        tokio::select! {
            () = shutdown.cancelled() => break,
            maybe_item = rx.recv() => {
                let Some(item) = maybe_item else { break };
                let Some(env) = prepare_outbound_envelope(item, &pending, &profile_id).await else {
                    continue;
                };
                if let Err(err) = write_frame_async(&mut writer, &env, agy_protocol::MAX_IPC_FRAME_BYTES).await {
                    warn!(profile = %profile_id, error = %err, "IPC write failed");
                    break;
                }
            }
        }
    }
    closed.store(true, Ordering::Release);
    shutdown.cancel();
    fail_all_pending(
        &pending,
        "IPC connection closed during write",
        Outcome::Unknown,
    )
    .await;
}

async fn prepare_outbound_envelope(
    item: OutboundItem,
    pending: &Arc<Mutex<PendingMap>>,
    profile_id: &ProfileId,
) -> Option<Envelope> {
    let tracked = match item {
        OutboundItem::Control(env) => return Some(*env),
        OutboundItem::Tracked(tracked) => tracked,
    };

    if tracked.cancel_token.is_cancelled() {
        suppress_cancelled_tracked(&tracked, pending, profile_id).await;
        return None;
    }

    let rem_ms = match remaining_deadline_ms(
        tracked.deadline,
        tracked.total_deadline_ms,
        Outcome::NotStarted,
    ) {
        Ok(rem_ms) => rem_ms,
        Err(timeout_err) => {
            let _ =
                tracked
                    .dispatch_state
                    .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
            if let Some(entry) = pending.lock().await.remove(&tracked.req_id) {
                let _ = entry.tx.send(Err(timeout_err));
            }
            return None;
        }
    };

    if tracked
        .dispatch_state
        .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        suppress_cancelled_tracked(&tracked, pending, profile_id).await;
        return None;
    }

    Some(match tracked.req {
        TrackedOutbound::Request(mut req_env) => {
            if let Ok(safe) = agy_protocol::SafeU64::new(rem_ms) {
                req_env.deadline_ms = safe;
            }
            Envelope::Request(*req_env)
        }
        TrackedOutbound::StageFiles(stage_env) => Envelope::StageFilesRequest(*stage_env),
    })
}

async fn suppress_cancelled_tracked(
    tracked: &TrackedItem,
    pending: &Arc<Mutex<PendingMap>>,
    profile_id: &ProfileId,
) {
    let _ = tracked
        .dispatch_state
        .compare_exchange(0, 2, Ordering::AcqRel, Ordering::Acquire);
    if let Some(entry) = pending.lock().await.remove(&tracked.req_id) {
        let _ = entry.tx.send(Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "request cancelled before write",
            false,
            Outcome::NotStarted,
        )));
    }
    debug!(
        profile = %profile_id,
        request_id = %tracked.req_id,
        "suppressing cancelled queued request before write"
    );
}

/// Reader task: validates and demultiplexes Response, Event, SessionClosed, Ping, Pong.
async fn run_reader_task(
    mut reader: ReadHalf<ProfileStream>,
    ctx: ReaderContext,
    closed: Arc<AtomicBool>,
    shutdown: CancellationToken,
) {
    loop {
        let frame = tokio::select! {
            () = shutdown.cancelled() => break,
            res = read_frame_async::<_, Envelope>(&mut reader, agy_protocol::MAX_IPC_FRAME_BYTES) => res,
        };
        let env = match frame {
            Ok(Some(env)) => env,
            Ok(None) => {
                debug!(profile = %ctx.profile_id, "IPC stream reached EOF");
                break;
            }
            Err(err) => {
                warn!(profile = %ctx.profile_id, error = %err, "IPC read failed");
                break;
            }
        };

        if let Err(err) = env.validate_for_transport(TransportDirection::IpcHostToClient) {
            warn!(
                profile = %ctx.profile_id,
                kind = env.kind(),
                code = %err.code,
                error = %err.message,
                "dropping invalid post-handshake envelope from host"
            );
            continue;
        }

        handle_inbound_envelope(&ctx, env).await;
    }
    closed.store(true, Ordering::Release);
    shutdown.cancel();
    fail_all_pending(&ctx.pending, "IPC connection closed", Outcome::Unknown).await;
}

async fn handle_inbound_envelope(ctx: &ReaderContext, env: Envelope) {
    match env {
        Envelope::Response(resp) => {
            resolve_command_response(&ctx.pending, &ctx.profile_id, resp.id, resp.body).await;
        }
        Envelope::StageFilesResponse(resp) => {
            resolve_stage_files_response(&ctx.pending, &ctx.profile_id, resp).await;
        }
        Envelope::Ping(ping) => {
            let pong = Envelope::Pong(PongEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: ping.id,
                timestamp_ms: now_safe_ms(),
            });
            if ctx
                .tx
                .try_send(OutboundItem::Control(Box::new(pong)))
                .is_err()
            {
                debug!(profile = %ctx.profile_id, "dropped pong: outbound queue full");
            }
        }
        Envelope::Pong(pong) => {
            trace!(profile = %ctx.profile_id, id = %pong.id, "received pong");
        }
        Envelope::Event(ev) => {
            debug!(
                profile = %ctx.profile_id,
                seq = %ev.seq,
                "received bridge event"
            );
        }
        Envelope::SessionClosed(closed_ev) => {
            handle_session_closed(ctx, closed_ev).await;
        }
        other => {
            warn!(
                profile = %ctx.profile_id,
                kind = other.kind(),
                "ignoring unexpected envelope from host"
            );
        }
    }
}

async fn resolve_command_response(
    pending: &Arc<Mutex<PendingMap>>,
    profile_id: &ProfileId,
    request_id: String,
    body: ResponseBody,
) {
    let Some(entry) = pending.lock().await.remove(&request_id) else {
        debug!(
            profile = %profile_id,
            request_id = %request_id,
            "discarding response with no matching pending waiter"
        );
        return;
    };
    let res = if entry.expected == ExpectedReplyKind::Command {
        match body {
            ResponseBody::Ok { result } => Ok(PendingReply::Command(result)),
            ResponseBody::Error { error } => Err(error),
        }
    } else {
        Err(ProtocolError::new(
            ErrorCode::InternalError,
            "received response envelope for pending stage_files_request",
            false,
            Outcome::Unknown,
        ))
    };
    let _ = entry.tx.send(res);
}

async fn resolve_stage_files_response(
    pending: &Arc<Mutex<PendingMap>>,
    profile_id: &ProfileId,
    resp: StageFilesResponseEnvelope,
) {
    let Some(entry) = pending.lock().await.remove(&resp.id) else {
        debug!(
            profile = %profile_id,
            request_id = %resp.id,
            "discarding stage_files_response with no matching pending waiter"
        );
        return;
    };
    let res = if entry.expected == ExpectedReplyKind::StageFiles {
        match resp.body {
            StageFilesBody::Ok { staged } => Ok(PendingReply::StageFiles(staged)),
            StageFilesBody::Error { error } => Err(error),
        }
    } else {
        Err(ProtocolError::new(
            ErrorCode::InternalError,
            "received stage_files_response envelope for pending command request",
            false,
            Outcome::Unknown,
        ))
    };
    let _ = entry.tx.send(res);
}

async fn handle_session_closed(ctx: &ReaderContext, closed_ev: SessionClosedEnvelope) {
    if closed_ev.client_session_id != ctx.client_session_id {
        debug!(
            profile = %ctx.profile_id,
            other_session_id = %closed_ev.client_session_id,
            "ignoring session_closed for a different clientSessionId"
        );
        return;
    }
    warn!(
        profile = %ctx.profile_id,
        session = ?closed_ev.session,
        reason = %closed_ev.reason,
        "session closed by host"
    );
    if let Some(ref closed_sess) = closed_ev.session {
        ctx.resume_store
            .lock()
            .await
            .record_session_closed(&ctx.profile_id, closed_sess);
        fail_session_pending(
            &ctx.pending,
            closed_sess,
            format!("session closed: {}", closed_ev.reason),
            Outcome::Unknown,
        )
        .await;
    } else {
        ctx.resume_store
            .lock()
            .await
            .record_profile_closed(&ctx.profile_id);
        fail_all_pending(
            &ctx.pending,
            format!("session closed: {}", closed_ev.reason),
            Outcome::Unknown,
        )
        .await;
    }
}

async fn fail_session_pending(
    pending: &Arc<Mutex<PendingMap>>,
    session: &SessionHandle,
    message: impl Into<String>,
    outcome: Outcome,
) {
    let msg = message.into();
    let mut guard = pending.lock().await;
    let matching_ids: Vec<String> = guard
        .iter()
        .filter(|(_, entry)| entry.session.as_ref() == Some(session))
        .map(|(id, _)| id.clone())
        .collect();
    for id in matching_ids {
        if let Some(entry) = guard.remove(&id) {
            let _ = entry.tx.send(Err(ProtocolError::new(
                ErrorCode::IpcDisconnected,
                msg.clone(),
                false,
                outcome,
            )));
        }
    }
}

async fn fail_all_pending(
    pending: &Arc<Mutex<PendingMap>>,
    message: impl Into<String>,
    outcome: Outcome,
) {
    let msg = message.into();
    let waiters: Vec<_> = pending.lock().await.drain().collect();
    for (_, entry) in waiters {
        let _ = entry.tx.send(Err(ProtocolError::new(
            ErrorCode::IpcDisconnected,
            msg.clone(),
            false,
            outcome,
        )));
    }
}
