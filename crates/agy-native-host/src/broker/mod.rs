//! Core multi-client Native Messaging broker engine.
//!
//! Coordinates:
//! - Startup `hello` / `hello_ack` handshake with `auth_error` on version mismatch
//! - Authenticated IPC client registration and `resume_sessions_request` relay
//! - Strict `validate_for_v1()` + `validate_for_transport()` admission checks
//! - Host-prefixed forwarding ID correlation (`fwd-<hex8>-<seq>`), unsent queue
//!   cancellation, and periodic deadline expiry
//! - Bounded browser event fan-out on an independent event lane
//! - Connection-fenced `client_disconnected` notifications (including aborted
//!   handshakes after a successful resume relay)
//! - Bounded `host.draining` + `IPC_DISCONNECTED` shutdown on `stdin` EOF

mod canonicalize;
mod client;
mod extension;
mod staging_coord;

pub use canonicalize::{
    AGGREGATE_CANONICALIZE_TIMEOUT, PER_ROOT_CANONICALIZE_TIMEOUT,
    canonicalize_roots_with_per_root_timeout, canonicalize_roots_with_timeouts,
};
pub use staging_coord::{BrokerHooks, RootCanonicalizer, StageWorkerFn};

use client::{
    PendingDisconnectNotice, PendingDisconnectQueue, flush_pending_disconnects,
    handle_client_disconnect, handle_client_frame, queue_or_emit_client_disconnected,
};
use extension::handle_extension_frame;
use staging_coord::{
    PendingStageWaiter, PendingUploadDispatch, ProfileCanonicalizationDone, StageCompletion,
    StagingBrokerState, handle_profile_canonicalization_done, handle_stage_completion,
    settle_disconnected_pending, sweep_expired_requests,
};

use crate::client_conn::{
    ClientDisconnectNotice, ClientHandle, ClientInboundMessage, SharedClientBudgets,
};
use crate::config::NativeHostConfig;
use crate::correlation::{CorrelationTable, disconnected_response};
use crate::error::NativeHostError;
use crate::nmh_io::{NmhInbound, NmhReaderControl, NmhWriter};
use crate::staging::SharedStagingStore;
use agy_protocol::{
    AuthErrorCode, AuthErrorEnvelope, BridgeEvent, BrowserSessionId, ConnectionId, Envelope,
    ErrorCode, EventEnvelope, HelloAckEnvelope, HelloEnvelope, HostGeneration, MAX_SAFE_INT,
    Outcome, PROTOCOL_VERSION_MAX, ProfileId, ProtocolError, ResponseBody, ResponseEnvelope,
    ResumeCredentialClaim, ResumeSessionsRequestEnvelope, ResumedSessionInfo, SafeU64,
    SequenceNumber, StageFilesBody, StageFilesResponseEnvelope, TransportDirection,
};
use std::collections::HashMap;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Interval for sweeping overdue request correlations.
const DEADLINE_SWEEP_INTERVAL: Duration = Duration::from_millis(250);

/// Prefix identifying a profile-settings barrier synchronization ping (`ping_sync_profile_<seq>_...`).
pub const PROFILE_SYNC_PING_PREFIX: &str = "ping_sync_profile_";

/// Parse `<seq>` from a profile-sync ping ID of the form `"ping_sync_profile_<seq>_..."`.
///
/// Returns `None` for ordinary non-sync pings or malformed IDs so ordinary pings still reply
/// immediately.
#[must_use]
pub fn parse_profile_sync_ping_seq(id: &str) -> Option<u64> {
    let rest = id.strip_prefix(PROFILE_SYNC_PING_PREFIX)?;
    let (seq_str, _suffix) = rest.split_once('_')?;
    if seq_str.is_empty() || !seq_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    seq_str.parse::<u64>().ok()
}

/// Authenticated extension identity established during NMH `hello` handshake.
#[derive(Debug, Clone)]
pub struct ExtensionIdentity {
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub nmh_connection_id: ConnectionId,
    pub extension_version: String,
    pub client_name: String,
}

/// Newly authenticated IPC client handed into the broker loop.
pub struct RegisteredClient<S> {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub stream: S,
}

/// Internal request from a handshake task asking the broker to relay resume claims
/// to the extension and await `resume_sessions_response` up to `resume_timeout_ms`.
pub struct ResumeRelayRequest {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub claims: Vec<ResumeCredentialClaim>,
    pub reply: oneshot::Sender<Result<Vec<ResumedSessionInfo>, agy_ipc::IpcError>>,
}

/// Notification sent when a handshake fails or drops *after* `relay_resume`
/// returned non-empty resumed sessions.
#[derive(Debug, Clone)]
pub struct HandshakeAbortedNotice {
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    pub reason: String,
}

/// Control/data channel handed to the IPC accept/handshake layer.
pub struct BrokerIngress<S> {
    client_tx: mpsc::Sender<RegisteredClient<S>>,
    resume_tx: mpsc::Sender<ResumeRelayRequest>,
    resume_cancel_tx: mpsc::Sender<String>,
    handshake_abort_tx: mpsc::UnboundedSender<HandshakeAbortedNotice>,
    shutdown: CancellationToken,
    resume_timeout: Duration,
}

impl<S> Clone for BrokerIngress<S> {
    fn clone(&self) -> Self {
        Self {
            client_tx: self.client_tx.clone(),
            resume_tx: self.resume_tx.clone(),
            resume_cancel_tx: self.resume_cancel_tx.clone(),
            handshake_abort_tx: self.handshake_abort_tx.clone(),
            shutdown: self.shutdown.clone(),
            resume_timeout: self.resume_timeout,
        }
    }
}

impl<S> BrokerIngress<S> {
    /// Submit an authenticated IPC client stream to the broker.
    pub async fn register_client(
        &self,
        client: RegisteredClient<S>,
    ) -> Result<(), NativeHostError> {
        if self.shutdown.is_cancelled() {
            return Err(NativeHostError::Shutdown);
        }
        self.client_tx
            .send(client)
            .await
            .map_err(|_| NativeHostError::Shutdown)
    }

    /// Relay non-empty resume claims to the extension with bounded timeout.
    pub async fn relay_resume(
        &self,
        connection_id: ConnectionId,
        client_session_id: String,
        claims: Vec<ResumeCredentialClaim>,
    ) -> Result<Vec<ResumedSessionInfo>, agy_ipc::IpcError> {
        if claims.is_empty() {
            return Ok(Vec::new());
        }
        if self.shutdown.is_cancelled() {
            return Err(agy_ipc::IpcError::Disconnected(
                "native host shutting down before resume relay".to_owned(),
            ));
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        let req = ResumeRelayRequest {
            connection_id,
            client_session_id,
            claims,
            reply: reply_tx,
        };
        if self.resume_tx.send(req).await.is_err() {
            return Err(agy_ipc::IpcError::Disconnected(
                "broker closed before accepting resume relay".to_owned(),
            ));
        }
        match tokio::time::timeout(self.resume_timeout, reply_rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(agy_ipc::IpcError::Disconnected(
                "broker dropped resume relay reply channel".to_owned(),
            )),
            Err(_elapsed) => {
                debug!("resume_sessions_request outer relay timed out");
                Err(agy_ipc::IpcError::Timeout(
                    "resume_sessions_request timed out waiting for broker reply".to_owned(),
                ))
            }
        }
    }

    /// Emit a `client_disconnected` notice for a client whose handshake failed
    /// or dropped after `relay_resume` succeeded.
    pub fn notify_handshake_aborted(
        &self,
        connection_id: ConnectionId,
        client_session_id: String,
        reason: String,
    ) {
        let _ = self.handshake_abort_tx.send(HandshakeAbortedNotice {
            connection_id,
            client_session_id,
            reason,
        });
    }

    /// Enqueue a resume relay request without awaiting the extension reply
    /// (available for deterministic unit/integration tests).
    #[doc(hidden)]
    pub fn try_enqueue_resume_for_test(
        &self,
        connection_id: ConnectionId,
        client_session_id: String,
        claims: Vec<ResumeCredentialClaim>,
    ) -> oneshot::Receiver<Result<Vec<ResumedSessionInfo>, agy_ipc::IpcError>> {
        let (reply_tx, reply_rx) = oneshot::channel();
        let req = ResumeRelayRequest {
            connection_id,
            client_session_id,
            claims,
            reply: reply_tx,
        };
        self.resume_tx
            .try_send(req)
            .expect("test resume_rx channel has capacity");
        reply_rx
    }

    /// Cancellation token signaled when the broker begins draining.
    #[must_use]
    pub fn shutdown_token(&self) -> CancellationToken {
        self.shutdown.clone()
    }
}

/// Channels returned by [`create_broker_ingress`] for wiring an IPC listener into
/// [`run_broker_loop`].
pub struct BrokerChannels<S> {
    pub ingress: BrokerIngress<S>,
    pub client_rx: mpsc::Receiver<RegisteredClient<S>>,
    pub resume_rx: mpsc::Receiver<ResumeRelayRequest>,
    pub resume_cancel_rx: mpsc::Receiver<String>,
    pub handshake_abort_rx: mpsc::UnboundedReceiver<HandshakeAbortedNotice>,
    pub shutdown: CancellationToken,
}

/// Create the bounded ingress channels connecting IPC accept/handshake tasks
/// to the broker loop.
#[must_use]
pub fn create_broker_ingress<S>(resume_timeout_ms: u64) -> BrokerChannels<S> {
    let (client_tx, client_rx) = mpsc::channel(128);
    let (resume_tx, resume_rx) = mpsc::channel(128);
    let (resume_cancel_tx, resume_cancel_rx) = mpsc::channel(128);
    let (handshake_abort_tx, handshake_abort_rx) = mpsc::unbounded_channel();
    let shutdown = CancellationToken::new();
    let ingress = BrokerIngress {
        client_tx,
        resume_tx,
        resume_cancel_tx,
        handshake_abort_tx,
        shutdown: shutdown.clone(),
        resume_timeout: Duration::from_millis(resume_timeout_ms),
    };
    BrokerChannels {
        ingress,
        client_rx,
        resume_rx,
        resume_cancel_rx,
        handshake_abort_rx,
        shutdown,
    }
}

/// Perform the initial Native Messaging `hello` -> `hello_ack` handshake with
/// the Chrome extension before binding IPC or publishing the descriptor.
///
/// Sends `auth_error(PROTOCOL_VERSION_MISMATCH)` if version negotiation fails.
pub async fn perform_nmh_startup_handshake(
    nmh_rx: &mut mpsc::Receiver<NmhInbound>,
    nmh_writer: &NmhWriter,
    reader_ctrl: &NmhReaderControl,
    config: &NativeHostConfig,
    effective_host_generation: &HostGeneration,
    staging_root: Option<&str>,
) -> Result<ExtensionIdentity, NativeHostError> {
    let hs_timeout = Duration::from_millis(config.nmh_handshake_timeout_ms);
    let first = match tokio::time::timeout(hs_timeout, nmh_rx.recv()).await {
        Ok(Some(NmhInbound::Frame(env))) => *env,
        Ok(Some(NmhInbound::Eof) | None) => {
            return Err(NativeHostError::Handshake(
                "extension closed stdin before sending hello".to_owned(),
            ));
        }
        Ok(Some(NmhInbound::FatalError(msg))) => {
            send_nmh_auth_error(nmh_writer, AuthErrorCode::AuthFailed, &msg);
            return Err(NativeHostError::Handshake(format!(
                "framing error before hello: {msg}"
            )));
        }
        Err(_elapsed) => {
            send_nmh_auth_error(
                nmh_writer,
                AuthErrorCode::AuthFailed,
                "timed out waiting for extension hello",
            );
            return Err(NativeHostError::Handshake(
                "timed out waiting for extension hello".to_owned(),
            ));
        }
    };

    if let Err(err) = first.validate_for_transport(TransportDirection::NmhExtToHost) {
        let code = if err.code == ErrorCode::ProtocolVersionMismatch {
            AuthErrorCode::ProtocolVersionMismatch
        } else {
            AuthErrorCode::AuthFailed
        };
        send_nmh_auth_error(nmh_writer, code, &err.message);
        return Err(err.into());
    }

    let hello: HelloEnvelope = match first {
        Envelope::Hello(h) => h,
        other => {
            let msg = format!("expected hello as first NMH frame, got {:?}", other.kind());
            send_nmh_auth_error(nmh_writer, AuthErrorCode::AuthFailed, &msg);
            return Err(NativeHostError::Handshake(msg));
        }
    };

    let profile_id = hello.profile_id.ok_or_else(|| {
        NativeHostError::Handshake("extension hello missing profileId".to_owned())
    })?;
    let browser_session_id = hello.browser_session_id.ok_or_else(|| {
        NativeHostError::Handshake("extension hello missing browserSessionId".to_owned())
    })?;

    let nmh_connection_id = ConnectionId::generate();
    let ack = Envelope::HelloAck(HelloAckEnvelope {
        v: PROTOCOL_VERSION_MAX,
        negotiated_version: PROTOCOL_VERSION_MAX,
        connection_id: nmh_connection_id.clone(),
        profile_id: profile_id.clone(),
        browser_session_id: browser_session_id.clone(),
        host_generation: effective_host_generation.clone(),
        instance_id: config.instance_id.clone(),
        staging_root: staging_root.map(str::to_owned),
        resumed_sessions: Vec::new(),
        capabilities: vec!["broker.v1".to_owned(), "resume.v1".to_owned()],
    });

    nmh_writer.send_control(ack)?;
    reader_ctrl.mark_handshake_complete();

    Ok(ExtensionIdentity {
        profile_id,
        browser_session_id,
        nmh_connection_id,
        extension_version: hello.client_version,
        client_name: hello.client_name,
    })
}

fn send_nmh_auth_error(nmh_writer: &NmhWriter, code: AuthErrorCode, message: &str) {
    let auth_err = Envelope::AuthError(AuthErrorEnvelope {
        v: PROTOCOL_VERSION_MAX,
        code,
        message: message.to_owned(),
    });
    let _ = nmh_writer.send_control(auth_err);
    nmh_writer.wait_empty_timeout(Duration::from_millis(200));
}

/// Drive the broker event loop until NMH `stdin` EOF, fatal framing error, or
/// external shutdown cancellation (without staging store, for standalone tests).
pub async fn run_broker_loop<S, F>(
    config: &NativeHostConfig,
    effective_host_generation: &HostGeneration,
    expected_profile_id: &ProfileId,
    nmh_rx: mpsc::Receiver<NmhInbound>,
    nmh_writer: NmhWriter,
    channels: BrokerChannels<S>,
    on_drain_start: F,
) -> String
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: FnOnce() + Send,
{
    run_broker_loop_with_staging(
        config,
        effective_host_generation,
        expected_profile_id,
        nmh_rx,
        nmh_writer,
        channels,
        None,
        on_drain_start,
        |_| {},
    )
    .await
}

/// Drive the broker event loop with M4 upload staging, settings barrier,
/// `ProfileUpdated` sanitization/label rewrite, and graceful staging-worker shutdown.
#[allow(clippy::too_many_arguments)]
pub async fn run_broker_loop_with_staging<S, F, L>(
    config: &NativeHostConfig,
    effective_host_generation: &HostGeneration,
    expected_profile_id: &ProfileId,
    nmh_rx: mpsc::Receiver<NmhInbound>,
    nmh_writer: NmhWriter,
    channels: BrokerChannels<S>,
    staging_store: Option<SharedStagingStore>,
    on_drain_start: F,
    on_profile_label: L,
) -> String
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: FnOnce() + Send,
    L: FnMut(Option<String>) + Send,
{
    run_broker_loop_with_staging_and_hooks(
        config,
        effective_host_generation,
        expected_profile_id,
        nmh_rx,
        nmh_writer,
        channels,
        staging_store,
        BrokerHooks::default(),
        on_drain_start,
        on_profile_label,
    )
    .await
}

/// Same as [`run_broker_loop_with_staging`] with injectable hooks for deterministic tests.
#[allow(clippy::too_many_arguments)]
pub async fn run_broker_loop_with_staging_and_hooks<S, F, L>(
    config: &NativeHostConfig,
    effective_host_generation: &HostGeneration,
    expected_profile_id: &ProfileId,
    mut nmh_rx: mpsc::Receiver<NmhInbound>,
    nmh_writer: NmhWriter,
    mut channels: BrokerChannels<S>,
    staging_store: Option<SharedStagingStore>,
    hooks: BrokerHooks,
    on_drain_start: F,
    mut on_profile_label: L,
) -> String
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: FnOnce() + Send,
    L: FnMut(Option<String>) + Send,
{
    let (inbound_tx, mut inbound_rx) = mpsc::channel::<ClientInboundMessage>(512);
    let (disconnect_tx, mut disconnect_rx) = mpsc::unbounded_channel::<ClientDisconnectNotice>();
    let (stage_done_tx, mut stage_done_rx) = mpsc::channel::<StageCompletion>(32);
    let (profile_done_tx, mut profile_done_rx) = mpsc::channel::<ProfileCanonicalizationDone>(64);
    let mut staging = StagingBrokerState::new(
        staging_store,
        stage_done_tx,
        profile_done_tx,
        Duration::from_millis(config.staging_timeout_ms),
        hooks,
    );
    let global_budgets = SharedClientBudgets::default();
    let mut clients: HashMap<ConnectionId, ClientHandle> = HashMap::new();
    let mut correlation = CorrelationTable::new();
    let mut pending_disconnects = PendingDisconnectQueue::default();
    let mut next_event_seq: u64 = 1;
    let mut deadline_tick = tokio::time::interval(DEADLINE_SWEEP_INTERVAL);
    deadline_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let drain_reason = loop {
        tokio::select! {
            biased;
            _ = channels.shutdown.cancelled() => {
                break "shutdown_requested".to_owned();
            }
            maybe_abort = channels.handshake_abort_rx.recv() => {
                if let Some(aborted) = maybe_abort {
                    handle_handshake_aborted(
                        aborted,
                        &nmh_writer,
                        &mut correlation,
                        &staging,
                        &mut pending_disconnects,
                    );
                }
            }
            maybe_disc = disconnect_rx.recv() => {
                if let Some(disc) = maybe_disc {
                    handle_client_disconnect(
                        &disc.connection_id,
                        &disc.client_session_id,
                        &disc.reason,
                        &nmh_writer,
                        &mut correlation,
                        &mut clients,
                        &mut staging,
                        &mut pending_disconnects,
                    );
                }
            }
            _ = deadline_tick.tick() => {
                flush_pending_disconnects(&mut pending_disconnects, &nmh_writer);
                sweep_expired_requests(
                    &mut correlation,
                    &nmh_writer,
                    &mut clients,
                    &mut staging,
                    &mut pending_disconnects,
                );
            }
            maybe_profile = profile_done_rx.recv() => {
                if let Some(done) = maybe_profile {
                    handle_profile_canonicalization_done(
                        done,
                        &mut staging,
                        &nmh_writer,
                        &mut correlation,
                        &mut clients,
                        &mut pending_disconnects,
                    );
                }
            }
            maybe_stage = stage_done_rx.recv() => {
                if let Some(done) = maybe_stage {
                    handle_stage_completion(
                        done,
                        &mut staging,
                        &nmh_writer,
                        &mut correlation,
                        &mut clients,
                        &mut pending_disconnects,
                    );
                }
            }
            inbound = nmh_rx.recv() => {
                match inbound {
                    Some(NmhInbound::Frame(env)) => {
                        handle_extension_frame(
                            *env,
                            expected_profile_id,
                            &nmh_writer,
                            &mut correlation,
                            &mut clients,
                            &mut staging,
                            &mut on_profile_label,
                            &mut pending_disconnects,
                        );
                        flush_pending_disconnects(&mut pending_disconnects, &nmh_writer);
                    }
                    Some(NmhInbound::Eof) | None => {
                        info!("native messaging stdin EOF received; draining broker");
                        break "native_host_eof".to_owned();
                    }
                    Some(NmhInbound::FatalError(err)) => {
                        warn!(error = %err, "native messaging fatal error; draining broker");
                        break "native_host_framing_error".to_owned();
                    }
                }
            }
            maybe_client = channels.client_rx.recv() => {
                let Some(reg) = maybe_client else {
                    break "accept_loop_closed".to_owned();
                };
                if channels.shutdown.is_cancelled() {
                    continue;
                }
                let conn_id = reg.connection_id.clone();
                let handle = ClientHandle::spawn(
                    reg.connection_id,
                    reg.client_session_id,
                    reg.stream,
                    inbound_tx.clone(),
                    disconnect_tx.clone(),
                    global_budgets.clone(),
                );
                clients.insert(conn_id, handle);
            }
            maybe_resume = channels.resume_rx.recv() => {
                drain_pending_handshake_aborts(
                    &mut channels.handshake_abort_rx,
                    &nmh_writer,
                    &mut correlation,
                    &staging,
                    &mut pending_disconnects,
                );
                flush_pending_disconnects(&mut pending_disconnects, &nmh_writer);
                let Some(req) = maybe_resume else {
                    continue;
                };
                handle_resume_relay(
                    req,
                    &nmh_writer,
                    &mut correlation,
                    Duration::from_millis(config.resume_timeout_ms),
                    channels.ingress.resume_cancel_tx.clone(),
                    &pending_disconnects,
                );
            }
            maybe_cancel_res = channels.resume_cancel_rx.recv() => {
                if let Some(res_id) = maybe_cancel_res {
                    correlation.remove_resume(&res_id);
                }
            }
            maybe_msg = inbound_rx.recv() => {
                let Some(msg) = maybe_msg else {
                    continue;
                };
                handle_client_frame(
                    msg,
                    expected_profile_id,
                    &nmh_writer,
                    &mut correlation,
                    &mut clients,
                    &mut staging,
                    &mut pending_disconnects,
                );
            }
        }
    };

    channels.shutdown.cancel();
    on_drain_start();
    drop(profile_done_rx);

    drain_broker(
        config,
        effective_host_generation,
        &drain_reason,
        &mut next_event_seq,
        &mut staging,
        &mut correlation,
        &mut clients,
        &nmh_writer,
        stage_done_rx,
        &mut pending_disconnects,
    )
    .await;

    drain_reason
}

#[allow(clippy::too_many_arguments)]
async fn drain_broker(
    config: &NativeHostConfig,
    effective_host_generation: &HostGeneration,
    drain_reason: &str,
    next_event_seq: &mut u64,
    staging: &mut StagingBrokerState,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    nmh_writer: &NmhWriter,
    stage_done_rx: mpsc::Receiver<StageCompletion>,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    // Cancel all queued/active staging workers immediately.
    // We notify/drain IPC clients within `shutdown_budget`, and then unconditionally wait
    // until every remaining blocking staging worker has actually exited before returning
    // (so `StagingRootGuard::cleanup_now()` in `host.rs` never unlinks files under a live worker).
    let shutdown_budget = Duration::from_millis(config.shutdown_budget_ms);
    let shutdown_deadline = Instant::now() + shutdown_budget;
    let pending_waiters: Vec<PendingStageWaiter> =
        staging.pending_stage_requests.drain(..).collect();
    for waiter in pending_waiters {
        if let Some(client) = clients.get(&waiter.connection_id) {
            let resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: waiter.request_id,
                body: StageFilesBody::Error {
                    error: ProtocolError::new(
                        ErrorCode::IpcDisconnected,
                        "native host draining before staging started",
                        false,
                        Outcome::NotStarted,
                    ),
                },
            });
            let _ = client.try_send_control(resp);
        }
    }
    let pending_uploads: Vec<PendingUploadDispatch> =
        staging.pending_upload_dispatches.drain(..).collect();
    for upload in pending_uploads {
        correlation.remove_by_forwarding_id(&upload.forwarding_id);
        if let Some(client) = clients.get(&upload.connection_id) {
            let resp = Envelope::Response(ResponseEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: upload.request_id,
                body: ResponseBody::Error {
                    error: ProtocolError::new(
                        ErrorCode::IpcDisconnected,
                        "native host draining before upload dispatch started",
                        false,
                        Outcome::NotStarted,
                    ),
                },
            });
            let _ = client.try_send_control(resp);
        }
    }
    let active_handles: Vec<JoinHandle<()>> = staging
        .active_tasks
        .drain()
        .map(|(_, task)| {
            task.cancel.cancel();
            task.handle
        })
        .collect();
    staging.pending_sync_pongs.clear();

    // Purge unsent normal-lane frames BEFORE draining correlations so every
    // unsent request classifies strictly as `not_started` (and dequeued as `unknown`).
    let purged_unsent = nmh_writer.purge_all_normal();
    if purged_unsent > 0 {
        debug!(
            purged_unsent,
            "purged unsent normal-lane NMH frames during shutdown"
        );
    }

    let drain_notify_timeout = Duration::from_millis(config.drain_notify_ms);
    let effective_drain_wait = drain_notify_timeout.min(shutdown_budget);

    let now_ms = current_time_ms();
    let deadline_ms = now_ms.saturating_add(config.shutdown_budget_ms);
    let draining_env = Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(*next_event_seq),
        timestamp_ms: SafeU64::new(now_ms.min(MAX_SAFE_INT)).unwrap_or_default(),
        event: BridgeEvent::HostDraining {
            host_generation: effective_host_generation.clone(),
            reason: drain_reason.to_owned(),
            deadline_ms: SafeU64::new(deadline_ms.min(MAX_SAFE_INT)).unwrap_or_default(),
        },
    });
    *next_event_seq = next_event_seq.saturating_add(1);

    for client in clients.values() {
        let _ = client.try_send_control(draining_env.clone());
    }

    let pending = correlation.drain_all();
    settle_disconnected_pending(&staging.store, &pending, now_ms);
    for entry in &pending {
        if let Some(client) = clients.get(&entry.connection_id) {
            let resp = Envelope::Response(disconnected_response(entry, "native host draining"));
            let _ = client.try_send_control(resp);
        }
    }

    let drained_handles: Vec<ClientHandle> = clients.drain().map(|(_, h)| h).collect();
    let drain_futs = drained_handles
        .into_iter()
        .map(|handle| handle.drain_and_abort(effective_drain_wait));
    let remaining_budget = shutdown_deadline.saturating_duration_since(Instant::now());
    let _ = tokio::time::timeout(remaining_budget, futures_join_all(drain_futs)).await;

    flush_pending_disconnects(pending_disconnects, nmh_writer);
    nmh_writer.close();
    nmh_writer.wait_empty_timeout(Duration::from_millis(100));

    // Drop the completion receiver so finishing workers can never block on a full channel,
    // then wait unconditionally until every active blocking staging worker has exited.
    drop(stage_done_rx);
    if !active_handles.is_empty() {
        let mut logged_over_budget = false;
        let worker_count = active_handles.len();
        let quiesce_fut = async move {
            for handle in active_handles {
                let _ = handle.await;
            }
        };
        tokio::pin!(quiesce_fut);
        let budget_sleep = tokio::time::sleep_until(shutdown_deadline.into());
        tokio::pin!(budget_sleep);
        loop {
            tokio::select! {
                () = &mut quiesce_fut => break,
                () = &mut budget_sleep, if !logged_over_budget => {
                    logged_over_budget = true;
                    warn!(
                        worker_count,
                        "blocking staging worker(s) exceeded shutdown budget; waiting for exit before removing staging root"
                    );
                }
            }
        }
    }
    staging.quiescence.wait_idle().await;
}

fn handle_handshake_aborted(
    aborted: HandshakeAbortedNotice,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    staging: &StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    debug!(
        connection_id = %aborted.connection_id,
        reason = %aborted.reason,
        "emitting client_disconnected for handshake aborted after resume"
    );
    let _ = nmh_writer.cancel_normal_by_connection_id(&aborted.connection_id);
    let removed = correlation.disconnect_client(&aborted.connection_id);
    settle_disconnected_pending(&staging.store, &removed, current_time_ms());
    queue_or_emit_client_disconnected(
        pending_disconnects,
        nmh_writer,
        PendingDisconnectNotice {
            client_session_id: aborted.client_session_id,
            connection_id: aborted.connection_id,
            reason: aborted.reason,
        },
    );
}

fn drain_pending_handshake_aborts(
    handshake_abort_rx: &mut mpsc::UnboundedReceiver<HandshakeAbortedNotice>,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    staging: &StagingBrokerState,
    pending_disconnects: &mut PendingDisconnectQueue,
) {
    while let Ok(aborted) = handshake_abort_rx.try_recv() {
        handle_handshake_aborted(
            aborted,
            nmh_writer,
            correlation,
            staging,
            pending_disconnects,
        );
    }
}

fn handle_resume_relay(
    req: ResumeRelayRequest,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    resume_timeout: Duration,
    resume_cancel_tx: mpsc::Sender<String>,
    pending_disconnects: &PendingDisconnectQueue,
) {
    if req.claims.is_empty() {
        let _ = req.reply.send(Ok(Vec::new()));
        return;
    }
    if req.reply.is_closed() {
        return;
    }
    if pending_disconnects.blocks_resume() {
        let msg = if pending_disconnects.is_overflowed() {
            warn!(
                connection_id = %req.connection_id,
                "rejecting resume_sessions_request due to overflowed client_disconnected queue"
            );
            "control queue backpressure: pending client_disconnected queue overflowed; resume blocked until host reconnects"
        } else {
            warn!(
                connection_id = %req.connection_id,
                "rejecting resume_sessions_request due to undelivered client_disconnected backlog"
            );
            "control queue backpressure: pending client_disconnected not yet delivered"
        };
        let _ = req
            .reply
            .send(Err(agy_ipc::IpcError::Disconnected(msg.to_owned())));
        return;
    }
    let (res_id, rx) = correlation.register_resume(req.connection_id.clone());
    let envelope = Envelope::ResumeSessionsRequest(ResumeSessionsRequestEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: res_id.clone(),
        client_session_id: req.client_session_id,
        connection_id: req.connection_id,
        claims: req.claims,
    });
    if let Err(err) = nmh_writer.send_control(envelope) {
        warn!(error = %err, "failed to send resume_sessions_request to extension");
        correlation.remove_resume(&res_id);
        let _ = req.reply.send(Err(agy_ipc::IpcError::Disconnected(format!(
            "failed to send resume_sessions_request: {err}"
        ))));
        return;
    }
    tokio::spawn(await_resume_reply(
        res_id,
        rx,
        req.reply,
        resume_timeout,
        resume_cancel_tx,
    ));
}

async fn await_resume_reply(
    res_id: String,
    rx: oneshot::Receiver<Vec<ResumedSessionInfo>>,
    reply: oneshot::Sender<Result<Vec<ResumedSessionInfo>, agy_ipc::IpcError>>,
    resume_timeout: Duration,
    resume_cancel_tx: mpsc::Sender<String>,
) {
    let outcome = match tokio::time::timeout(resume_timeout, rx).await {
        Ok(Ok(resumed)) => Ok(resumed),
        Ok(Err(_)) => {
            let _ = resume_cancel_tx.try_send(res_id);
            Err(agy_ipc::IpcError::Disconnected(
                "resume correlation channel closed before response".to_owned(),
            ))
        }
        Err(_elapsed) => {
            let _ = resume_cancel_tx.try_send(res_id);
            Err(agy_ipc::IpcError::Timeout(
                "extension resume_sessions_request timed out".to_owned(),
            ))
        }
    };
    let _ = reply.send(outcome);
}

async fn futures_join_all<I, F>(iter: I)
where
    I: IntoIterator<Item = F>,
    F: std::future::Future<Output = ()> + Send + 'static,
{
    let handles: Vec<_> = iter.into_iter().map(tokio::spawn).collect();
    for handle in handles {
        let _ = handle.await;
    }
}

pub(crate) fn current_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(MAX_SAFE_INT))
        .unwrap_or(0)
}

pub(crate) fn now_safe_u64() -> SafeU64 {
    SafeU64::new(current_time_ms().min(MAX_SAFE_INT)).unwrap_or_default()
}
