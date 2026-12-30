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

use crate::client_conn::{
    ClientDisconnectNotice, ClientHandle, ClientInboundMessage, SharedClientBudgets,
};
use crate::config::NativeHostConfig;
use crate::correlation::{CorrelationTable, disconnected_response, timeout_response};
use crate::error::NativeHostError;
use crate::nmh_io::{NmhInbound, NmhReaderControl, NmhWriter};
use crate::staging::{
    SharedStagingStore, StageWorkItem, canonicalize_allowed_roots, run_stage_files_blocking,
};
use agy_protocol::{
    ApprovalContinuation, AuthErrorCode, AuthErrorEnvelope, BridgeEvent, BrowserSessionId,
    ClientDisconnectedEnvelope, CommandName, CommandRequest, CommandResponse, ConnectionId,
    Envelope, ErrorCode, EventEnvelope, HelloAckEnvelope, HelloEnvelope, HostGeneration,
    MAX_SAFE_INT, Outcome, PROTOCOL_VERSION_MAX, PongEnvelope, ProfileId, ProtocolError,
    ResponseBody, ResponseEnvelope, ResumeCredentialClaim, ResumeSessionsRequestEnvelope,
    ResumedSessionInfo, SafeU64, SequenceNumber, SessionHandle, StageFilesBody,
    StageFilesResponseEnvelope, StagedFileSummary, TransportDirection, UploadDispatchEnvelope,
    UploadFilesInput,
};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;
use tracing::{debug, info, warn};

/// Interval for sweeping overdue request correlations.
const DEADLINE_SWEEP_INTERVAL: Duration = Duration::from_millis(250);

/// Maximum number of pending `ping_sync_profile_<seq>_...` waiters retained in memory.
const MAX_PENDING_SYNC_PONGS: usize = 64;

/// Prefix identifying a profile-settings barrier synchronization ping (`ping_sync_profile_<seq>_...`).
pub const PROFILE_SYNC_PING_PREFIX: &str = "ping_sync_profile_";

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

/// Maximum wall-clock time spent canonicalizing a single `uploadAllowedRoots` entry
/// before skipping it with a warning (prevents unreachable network/UNC shares from
/// hanging `spawn_blocking` or stalling the extension's 5 s settings-sync pong).
pub const PER_ROOT_CANONICALIZE_TIMEOUT: Duration = Duration::from_millis(1_000);

/// Maximum aggregate wall-clock time spent canonicalizing all `uploadAllowedRoots`
/// entries in a single `ProfileUpdated` event (must stay well under the extension's
/// 5 s settings-sync `Pong` deadline).
pub const AGGREGATE_CANONICALIZE_TIMEOUT: Duration = Duration::from_millis(2_500);

/// Hard cap on simultaneously stuck detached root-canonicalization helper threads.
const MAX_INFLIGHT_CANON_THREADS: usize = 32;

static INFLIGHT_CANON_THREADS: AtomicUsize = AtomicUsize::new(0);

struct CanonThreadSlot;

impl CanonThreadSlot {
    fn try_acquire() -> Option<(Self, usize)> {
        let prev = INFLIGHT_CANON_THREADS.fetch_add(1, Ordering::SeqCst);
        if prev >= MAX_INFLIGHT_CANON_THREADS {
            INFLIGHT_CANON_THREADS.fetch_sub(1, Ordering::SeqCst);
            return None;
        }
        Some((Self, prev))
    }
}

impl Drop for CanonThreadSlot {
    fn drop(&mut self) {
        INFLIGHT_CANON_THREADS.fetch_sub(1, Ordering::SeqCst);
    }
}

enum CanonWorkerEvent {
    Ok {
        index: usize,
        resolved: Vec<PathBuf>,
    },
    Panicked {
        index: usize,
    },
}

struct CanonWorkerGuard {
    index: usize,
    slot: Option<CanonThreadSlot>,
    tx: Option<std::sync::mpsc::Sender<CanonWorkerEvent>>,
}

impl CanonWorkerGuard {
    fn complete(mut self, resolved: Vec<PathBuf>) {
        // Release the thread slot before notifying the coordinator so a queued root
        // can reuse it immediately upon wake-up.
        drop(self.slot.take());
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(CanonWorkerEvent::Ok {
                index: self.index,
                resolved,
            });
        }
    }
}

impl Drop for CanonWorkerGuard {
    fn drop(&mut self) {
        drop(self.slot.take());
        if let Some(tx) = self.tx.take() {
            let _ = tx.send(CanonWorkerEvent::Panicked { index: self.index });
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct CanonDrainStats {
    accepted_pending: usize,
    released_slots: usize,
}

fn drain_canon_events(
    rx: &std::sync::mpsc::Receiver<CanonWorkerEvent>,
    entries: &[String],
    pending: &mut HashMap<usize, Instant>,
    results: &mut [Option<Vec<PathBuf>>],
) -> Result<CanonDrainStats, String> {
    let mut stats = CanonDrainStats::default();
    loop {
        match rx.try_recv() {
            Ok(CanonWorkerEvent::Ok { index, resolved }) => {
                // `CanonWorkerGuard::complete` released its thread slot before sending `Ok`,
                // even when `index` already expired out of `pending`.
                stats.released_slots += 1;
                if pending.remove(&index).is_some() {
                    results[index] = Some(resolved);
                    stats.accepted_pending += 1;
                }
            }
            Ok(CanonWorkerEvent::Panicked { index }) => {
                let root = &entries[index];
                warn!(
                    root = %root,
                    "uploadAllowedRoot canonicalization helper panicked; failing profile closed"
                );
                return Err(format!(
                    "uploadAllowedRoot canonicalization helper panicked for root {root:?}"
                ));
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => break,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                if !pending.is_empty() {
                    warn!(
                        remaining = pending.len(),
                        "uploadAllowedRoot canonicalization helper exited unexpectedly; failing profile closed"
                    );
                    return Err(
                        "uploadAllowedRoot canonicalization helper exited unexpectedly".to_owned(),
                    );
                }
                break;
            }
        }
    }
    Ok(stats)
}

/// Canonicalize `raw_roots` concurrently (bounded by `MAX_INFLIGHT_CANON_THREADS`)
/// with both a per-root timeout and a single aggregate wall-clock deadline.
///
/// Slow or unreachable entries are skipped with a warning while valid entries are
/// preserved in order and deduplicated. Any helper-thread panic or unexpected
/// disconnect returns `Err(...)` so the caller fails closed for the whole profile.
pub fn canonicalize_roots_with_timeouts<F>(
    raw_roots: &[String],
    per_root_timeout: Duration,
    aggregate_timeout: Duration,
    resolver: F,
) -> Result<Vec<PathBuf>, String>
where
    F: Fn(&[String]) -> Vec<PathBuf> + Send + Sync + 'static,
{
    let aggregate_deadline = Instant::now() + aggregate_timeout;
    let mut seen_inputs: HashSet<&str> = HashSet::new();
    let mut entries: Vec<String> = Vec::new();
    for raw in raw_roots {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen_inputs.insert(trimmed) {
            entries.push(trimmed.to_owned());
        }
    }
    if entries.is_empty() {
        return Ok(Vec::new());
    }

    let resolver = Arc::new(resolver);
    let (tx, rx) = std::sync::mpsc::channel::<CanonWorkerEvent>();
    let mut tx_opt = Some(tx);
    let mut next_idx: usize = 0;
    let mut pending: HashMap<usize, Instant> = HashMap::new();
    let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];

    loop {
        while next_idx < entries.len() {
            let now = Instant::now();
            if now >= aggregate_deadline {
                for skipped in &entries[next_idx..] {
                    warn!(
                        root = %skipped,
                        aggregate_timeout_ms =
                            u64::try_from(aggregate_timeout.as_millis()).unwrap_or(u64::MAX),
                        "aggregate canonicalization deadline elapsed; skipping remaining uploadAllowedRoot"
                    );
                }
                next_idx = entries.len();
                break;
            }
            let Some((slot, _prev)) = CanonThreadSlot::try_acquire() else {
                if pending.is_empty() {
                    let active = INFLIGHT_CANON_THREADS.load(Ordering::SeqCst);
                    for skipped in &entries[next_idx..] {
                        warn!(
                            root = %skipped,
                            active,
                            max = MAX_INFLIGHT_CANON_THREADS,
                            "too many stuck root-canonicalization threads; skipping uploadAllowedRoot"
                        );
                    }
                    next_idx = entries.len();
                }
                break;
            };

            let index = next_idx;
            let owned = entries[index].clone();
            let resolver_clone = Arc::clone(&resolver);
            let Some(worker_tx) = tx_opt.as_ref().cloned() else {
                drop(slot);
                next_idx = entries.len();
                break;
            };
            match std::thread::Builder::new()
                .name("agy-root-canon".to_owned())
                .spawn(move || {
                    let guard = CanonWorkerGuard {
                        index,
                        slot: Some(slot),
                        tx: Some(worker_tx),
                    };
                    let resolved = resolver_clone(std::slice::from_ref(&owned));
                    guard.complete(resolved);
                }) {
                Ok(_detached) => {
                    let root_deadline = (Instant::now() + per_root_timeout).min(aggregate_deadline);
                    pending.insert(index, root_deadline);
                }
                Err(err) => {
                    warn!(
                        root = %entries[index],
                        error = %err,
                        "failed to spawn canonicalization helper thread; skipping root"
                    );
                }
            }
            next_idx += 1;
        }

        if next_idx >= entries.len() {
            tx_opt.take();
        }

        let drained = drain_canon_events(&rx, &entries, &mut pending, &mut results)?;

        if next_idx < entries.len() {
            if pending.is_empty() {
                continue;
            }
            if drained.released_slots > 0 && Instant::now() < aggregate_deadline {
                continue;
            }
        }
        if pending.is_empty() {
            break;
        }

        let now = Instant::now();
        let mut expired_any = false;
        let expired_indices: Vec<usize> = pending
            .iter()
            .filter_map(|(&idx, &deadline)| (deadline <= now).then_some(idx))
            .collect();
        for idx in expired_indices {
            pending.remove(&idx);
            expired_any = true;
            if now >= aggregate_deadline {
                warn!(
                    root = %entries[idx],
                    aggregate_timeout_ms =
                        u64::try_from(aggregate_timeout.as_millis()).unwrap_or(u64::MAX),
                    "aggregate canonicalization deadline elapsed; skipping slow root"
                );
            } else {
                warn!(
                    root = %entries[idx],
                    timeout_ms = u64::try_from(per_root_timeout.as_millis()).unwrap_or(u64::MAX),
                    "timed out canonicalizing uploadAllowedRoot; skipping slow root"
                );
            }
        }
        if expired_any && next_idx < entries.len() && Instant::now() < aggregate_deadline {
            continue;
        }
        if pending.is_empty() {
            drain_canon_events(&rx, &entries, &mut pending, &mut results)?;
            if next_idx < entries.len() {
                continue;
            }
            break;
        }

        let earliest = pending
            .values()
            .copied()
            .min()
            .unwrap_or(aggregate_deadline)
            .min(aggregate_deadline);
        let wait = earliest.saturating_duration_since(Instant::now());
        match rx.recv_timeout(wait) {
            Ok(CanonWorkerEvent::Ok { index, resolved }) => {
                if pending.remove(&index).is_some() {
                    results[index] = Some(resolved);
                }
            }
            Ok(CanonWorkerEvent::Panicked { index }) => {
                let root = &entries[index];
                warn!(
                    root = %root,
                    "uploadAllowedRoot canonicalization helper panicked; failing profile closed"
                );
                return Err(format!(
                    "uploadAllowedRoot canonicalization helper panicked for root {root:?}"
                ));
            }
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                warn!(
                    remaining = pending.len(),
                    "uploadAllowedRoot canonicalization helper exited unexpectedly; failing profile closed"
                );
                return Err(
                    "uploadAllowedRoot canonicalization helper exited unexpectedly".to_owned(),
                );
            }
        }
    }

    let mut seen_paths: HashSet<PathBuf> = HashSet::new();
    let mut out: Vec<PathBuf> = Vec::new();
    for resolved in results.into_iter().flatten() {
        for path in resolved {
            if seen_paths.insert(path.clone()) {
                out.push(path);
            }
        }
    }
    Ok(out)
}

/// Canonicalize `raw_roots` concurrently using `per_root_timeout` together with
/// [`AGGREGATE_CANONICALIZE_TIMEOUT`]. Returns `Err(...)` if a helper thread panics
/// or disconnects unexpectedly.
pub fn canonicalize_roots_with_per_root_timeout<F>(
    raw_roots: &[String],
    per_root_timeout: Duration,
    resolver: F,
) -> Result<Vec<PathBuf>, String>
where
    F: Fn(&[String]) -> Vec<PathBuf> + Send + Sync + 'static,
{
    canonicalize_roots_with_timeouts(
        raw_roots,
        per_root_timeout,
        AGGREGATE_CANONICALIZE_TIMEOUT,
        resolver,
    )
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
struct StagingWorkerQuiescence {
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

    async fn wait_idle(&self) {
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
    pub reply: oneshot::Sender<Vec<ResumedSessionInfo>>,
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
    ) -> Vec<ResumedSessionInfo> {
        if claims.is_empty() || self.shutdown.is_cancelled() {
            return Vec::new();
        }
        let (reply_tx, reply_rx) = oneshot::channel();
        let req = ResumeRelayRequest {
            connection_id,
            client_session_id,
            claims,
            reply: reply_tx,
        };
        if self.resume_tx.send(req).await.is_err() {
            return Vec::new();
        }
        match tokio::time::timeout(self.resume_timeout, reply_rx).await {
            Ok(Ok(resumed)) => resumed,
            Ok(Err(_)) => Vec::new(),
            Err(_elapsed) => {
                debug!("resume_sessions_request timed out; returning empty resumedSessions");
                Vec::new()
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

/// Pending `stage_files_request` waiting for an in-flight `ProfileUpdated` barrier.
struct PendingStageWaiter {
    connection_id: ConnectionId,
    client_session_id: String,
    request_id: String,
    source_paths: Vec<String>,
    deadline: Instant,
}

/// Pending `browser_upload_files` request waiting for an in-flight `ProfileUpdated` barrier.
///
/// The request's `forwarding_id` is already reserved in `CorrelationTable` at ingress so no
/// concurrent request on the same connection can reuse `request_id` while queued.
struct PendingUploadDispatch {
    connection_id: ConnectionId,
    client_session_id: String,
    request_id: String,
    forwarding_id: String,
    sent_flag: Arc<AtomicBool>,
    profile_id: Option<ProfileId>,
    session: SessionHandle,
    upload_input: UploadFilesInput,
    deadline_ms: SafeU64,
    approval_continuation: Option<ApprovalContinuation>,
    deadline: Instant,
}

/// Active async blocking staging worker tracked for cancel, timeout, disconnect, and shutdown.
struct ActiveStagingTask {
    connection_id: ConnectionId,
    client_session_id: String,
    request_id: String,
    deadline: Instant,
    cancelled: bool,
    timed_out: bool,
    disconnected: bool,
    cancel: CancellationToken,
    handle: JoinHandle<()>,
}

/// Completion message sent by a blocking staging worker back to the broker loop.
struct StageCompletion {
    task_id: u64,
    result: Result<Vec<StagedFileSummary>, ProtocolError>,
}

/// Result of off-loop canonicalization for a `BridgeEvent::ProfileUpdated`.
struct ProfileCanonicalizationDone {
    seq: u64,
    result: Result<Vec<PathBuf>, String>,
}

/// Mutable broker-local state coordinating staging, settings barrier, and active workers.
struct StagingBrokerState {
    store: Option<SharedStagingStore>,
    initial_profile_applied: bool,
    latest_received_profile_seq: Option<u64>,
    last_applied_profile_seq: Option<u64>,
    pending_sync_pongs: VecDeque<(u64, String)>,
    pending_stage_requests: VecDeque<PendingStageWaiter>,
    pending_upload_dispatches: VecDeque<PendingUploadDispatch>,
    active_tasks: HashMap<u64, ActiveStagingTask>,
    next_task_id: u64,
    done_tx: mpsc::Sender<StageCompletion>,
    profile_done_tx: mpsc::Sender<ProfileCanonicalizationDone>,
    staging_timeout: Duration,
    hooks: BrokerHooks,
    quiescence: StagingWorkerQuiescence,
}

impl StagingBrokerState {
    fn new(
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
    fn is_policy_update_pending(&self) -> bool {
        !self.initial_profile_applied
            || self.last_applied_profile_seq < self.latest_received_profile_seq
    }

    fn cancel_client_tasks(&mut self, connection_id: &ConnectionId) {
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
    let mut next_event_seq: u64 = 1;
    let mut deadline_tick = tokio::time::interval(DEADLINE_SWEEP_INTERVAL);
    deadline_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let drain_reason = loop {
        tokio::select! {
            _ = channels.shutdown.cancelled() => {
                break "shutdown_requested".to_owned();
            }
            _ = deadline_tick.tick() => {
                sweep_expired_requests(
                    &mut correlation,
                    &nmh_writer,
                    &mut clients,
                    &mut staging,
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
                        );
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
                let Some(req) = maybe_resume else {
                    continue;
                };
                handle_resume_relay(
                    req,
                    &nmh_writer,
                    &mut correlation,
                    Duration::from_millis(config.resume_timeout_ms),
                    channels.ingress.resume_cancel_tx.clone(),
                );
            }
            maybe_cancel_res = channels.resume_cancel_rx.recv() => {
                if let Some(res_id) = maybe_cancel_res {
                    correlation.remove_resume(&res_id);
                }
            }
            maybe_abort = channels.handshake_abort_rx.recv() => {
                if let Some(aborted) = maybe_abort {
                    debug!(
                        connection_id = %aborted.connection_id,
                        reason = %aborted.reason,
                        "emitting client_disconnected for handshake aborted after resume"
                    );
                    let _ = nmh_writer.cancel_normal_by_connection_id(&aborted.connection_id);
                    let removed = correlation.disconnect_client(&aborted.connection_id);
                    settle_disconnected_pending(&staging.store, &removed, current_time_ms());
                    emit_client_disconnected(
                        &nmh_writer,
                        &aborted.client_session_id,
                        &aborted.connection_id,
                        &aborted.reason,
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
                    );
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
                );
            }
        }
    };

    // Immediate teardown sequence:
    channels.shutdown.cancel();
    on_drain_start();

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
    drop(profile_done_rx);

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
        seq: SequenceNumber::from_u64(next_event_seq),
        timestamp_ms: SafeU64::new(now_ms.min(MAX_SAFE_INT)).unwrap_or_default(),
        event: BridgeEvent::HostDraining {
            host_generation: effective_host_generation.clone(),
            reason: drain_reason.clone(),
            deadline_ms: SafeU64::new(deadline_ms.min(MAX_SAFE_INT)).unwrap_or_default(),
        },
    });
    next_event_seq = next_event_seq.saturating_add(1);
    let _ = next_event_seq;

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

    drain_reason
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

fn sweep_expired_requests(
    correlation: &mut CorrelationTable,
    nmh_writer: &NmhWriter,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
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
                ProtocolError::new(
                    ErrorCode::Timeout,
                    "timed out waiting for profile settings update before upload dispatch; retry shortly",
                    true,
                    Outcome::NotStarted,
                ),
                nmh_writer,
                correlation,
                clients,
                staging,
            );
            continue;
        }
        let cancelled_unsent = nmh_writer.cancel_normal_by_forwarding_id(&entry.forwarding_id);
        if entry.is_upload_dispatch
            && let Some(ref store) = staging.store
        {
            let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
            if cancelled_unsent || !entry.was_sent() {
                guard.settle_unsent_cancel(&entry.forwarding_id);
            } else {
                guard.settle_sent_timeout_or_disconnect(&entry.forwarding_id, now_ms);
            }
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
        );
    }

    // Expire pending stage_files_request waiters blocked on a ProfileUpdated barrier.
    let mut kept = VecDeque::new();
    let mut timed_out_waiters = Vec::new();
    while let Some(waiter) = staging.pending_stage_requests.pop_front() {
        if waiter.deadline <= now {
            timed_out_waiters.push(waiter);
        } else {
            kept.push_back(waiter);
        }
    }
    staging.pending_stage_requests = kept;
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
        );
    }

    // Expire pending browser_upload_files dispatches blocked on a ProfileUpdated barrier.
    let mut kept_uploads = VecDeque::new();
    let mut timed_out_uploads = Vec::new();
    while let Some(upload) = staging.pending_upload_dispatches.pop_front() {
        if upload.deadline <= now {
            timed_out_uploads.push(upload);
        } else {
            kept_uploads.push_back(upload);
        }
    }
    staging.pending_upload_dispatches = kept_uploads;
    for upload in timed_out_uploads {
        correlation.remove_by_forwarding_id(&upload.forwarding_id);
        send_error_response(
            &upload.connection_id,
            &upload.client_session_id,
            upload.request_id,
            ProtocolError::new(
                ErrorCode::Timeout,
                "timed out waiting for profile settings update before upload dispatch; retry shortly",
                true,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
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
        );
    }

    // Reclaim expired Staged / Delivered / PendingUnknown entries and closed-tab tombstones.
    if let Some(ref store) = staging.store {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        let _ = guard.sweep_expired(now_ms);
    }
}

fn settle_disconnected_pending(
    store: &Option<SharedStagingStore>,
    pending: &[crate::correlation::PendingRequest],
    now_ms: u64,
) {
    let Some(store) = store else {
        return;
    };
    let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
    for entry in pending {
        if entry.is_upload_dispatch {
            if !entry.was_sent() {
                guard.settle_unsent_cancel(&entry.forwarding_id);
            } else {
                guard.settle_sent_timeout_or_disconnect(&entry.forwarding_id, now_ms);
            }
        }
    }
}

fn handle_stage_completion(
    done: StageCompletion,
    staging: &mut StagingBrokerState,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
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
    );
}

#[allow(clippy::too_many_arguments)]
fn dispatch_stage_request(
    connection_id: ConnectionId,
    client_session_id: String,
    request_id: String,
    source_paths: Vec<String>,
    deadline: Instant,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let Some(store) = staging.store.clone() else {
        correlation.release_local_stage_request(&connection_id, &request_id);
        send_stage_error(
            &connection_id,
            &client_session_id,
            request_id,
            ProtocolError::new(
                ErrorCode::FileAccessDenied,
                "file staging store is not initialized",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    };

    if deadline <= Instant::now() {
        correlation.release_local_stage_request(&connection_id, &request_id);
        send_stage_error(
            &connection_id,
            &client_session_id,
            request_id,
            ProtocolError::new(
                ErrorCode::Timeout,
                "file staging timed out before worker start; retry",
                true,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    let now_ms = current_time_ms();
    let reservation = {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .begin_copy_reservation(&client_session_id, source_paths.len(), now_ms)
            .map(|(copy_id, started_policy_gen, allowed_roots)| {
                (
                    copy_id,
                    started_policy_gen,
                    allowed_roots,
                    guard.staging_root().to_path_buf(),
                )
            })
    };

    let (copy_id, started_policy_gen, allowed_roots, staging_root) = match reservation {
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
fn send_stage_error(
    connection_id: &ConnectionId,
    client_session_id: &str,
    request_id: String,
    error: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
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
    );
}

fn handle_profile_canonicalization_done(
    done: ProfileCanonicalizationDone,
    staging: &mut StagingBrokerState,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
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
        cancel_revoked_unsent_uploads(&store, nmh_writer, correlation, clients, staging);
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
        );
    }

    let queued_uploads: Vec<PendingUploadDispatch> =
        staging.pending_upload_dispatches.drain(..).collect();
    for upload in queued_uploads {
        if !clients.contains_key(&upload.connection_id) {
            correlation.remove_by_forwarding_id(&upload.forwarding_id);
            continue;
        }
        dispatch_upload_request(upload, nmh_writer, correlation, clients, staging);
    }

    flush_ready_profile_sync_pongs(staging, nmh_writer);
}

fn dispatch_upload_request(
    upload: PendingUploadDispatch,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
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

    let Some(store) = staging.store.clone() else {
        correlation.remove_by_forwarding_id(&fwd_id);
        send_error_response(
            &connection_id,
            &client_session_id,
            original_id,
            ProtocolError::new(
                ErrorCode::FileAccessDenied,
                "file staging store is not initialized",
                false,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    };

    if deadline <= Instant::now() {
        correlation.remove_by_forwarding_id(&fwd_id);
        send_error_response(
            &connection_id,
            &client_session_id,
            original_id,
            ProtocolError::new(
                ErrorCode::Timeout,
                "upload dispatch timed out before transmission; retry",
                true,
                Outcome::NotStarted,
            ),
            nmh_writer,
            correlation,
            clients,
            staging,
        );
        return;
    }

    let reserved = {
        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
        guard.reserve_for_dispatch(
            &fwd_id,
            &client_session_id,
            &upload_input.staging_ids,
            current_time_ms(),
        )
    };
    let resolved_files = match reserved {
        Ok(files) => files,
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
                );
            }
        }
    }
}

fn handle_resume_relay(
    req: ResumeRelayRequest,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    resume_timeout: Duration,
    resume_cancel_tx: mpsc::Sender<String>,
) {
    if req.claims.is_empty() {
        let _ = req.reply.send(Vec::new());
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
        let _ = req.reply.send(Vec::new());
        return;
    }
    tokio::spawn(async move {
        match tokio::time::timeout(resume_timeout, rx).await {
            Ok(Ok(resumed)) => {
                let _ = req.reply.send(resumed);
            }
            Ok(Err(_)) => {
                let _ = req.reply.send(Vec::new());
            }
            Err(_elapsed) => {
                let _ = resume_cancel_tx.try_send(res_id);
                let _ = req.reply.send(Vec::new());
            }
        }
    });
}

fn handle_extension_frame<L>(
    envelope: Envelope,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
    on_profile_label: &mut L,
) where
    L: FnMut(Option<String>),
{
    if let Err(err) = envelope.validate_for_transport(TransportDirection::NmhExtToHost) {
        warn!(
            kind = envelope.kind(),
            error = %err,
            "rejecting invalid inbound extension envelope"
        );
        // Never leave a client hanging when an extension response fails validation.
        if let Envelope::Response(invalid_resp) = envelope
            && let Some(entry) = correlation.remove_by_forwarding_id(&invalid_resp.id)
        {
            if entry.is_upload_dispatch
                && let Some(ref store) = staging.store
            {
                let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                guard.settle_sent_timeout_or_disconnect(&entry.forwarding_id, current_time_ms());
            }
            let err_env = Envelope::Response(ResponseEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: entry.original_id,
                body: ResponseBody::Error {
                    error: ProtocolError::new(
                        ErrorCode::InternalError,
                        format!(
                            "extension returned invalid response envelope: {}",
                            err.message
                        ),
                        false,
                        Outcome::Unknown,
                    ),
                },
            });
            send_mandatory_to_client(
                &entry.connection_id,
                &entry.client_session_id,
                err_env,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        return;
    }

    match envelope {
        Envelope::Response(resp) => {
            if let Some(resolved) = correlation.resolve_response(resp) {
                let now_ms = current_time_ms();
                if let Some(ref store) = staging.store {
                    if resolved.is_upload_dispatch {
                        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                        match &resolved.response.body {
                            ResponseBody::Ok { result } => match result.as_ref() {
                                CommandResponse::BrowserUploadFiles(out) => {
                                    if let Some(ref session) = resolved.session {
                                        guard.settle_dispatch_ok(
                                            &resolved.forwarding_id,
                                            out.tab_id,
                                            session,
                                            now_ms,
                                        );
                                    } else {
                                        guard.settle_sent_timeout_or_disconnect(
                                            &resolved.forwarding_id,
                                            now_ms,
                                        );
                                    }
                                }
                                _ => {
                                    guard.settle_sent_timeout_or_disconnect(
                                        &resolved.forwarding_id,
                                        now_ms,
                                    );
                                }
                            },
                            ResponseBody::Error { error } => {
                                guard.settle_dispatch_error(&resolved.forwarding_id, error, now_ms);
                            }
                        }
                    } else if resolved.command_name == CommandName::BrowserTabRelease
                        && let ResponseBody::Ok { ref result } = resolved.response.body
                        && let CommandResponse::BrowserTabRelease(out) = result.as_ref()
                        && out.closed
                    {
                        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                        guard.release_for_closed_tab(
                            &resolved.client_session_id,
                            out.tab_id,
                            resolved.session.as_ref(),
                            now_ms,
                        );
                    }
                }

                if let Some(client_sess) = clients
                    .get(&resolved.connection_id)
                    .map(|c| c.client_session_id.clone())
                {
                    send_mandatory_to_client(
                        &resolved.connection_id,
                        &client_sess,
                        Envelope::Response(resolved.response),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                }
            } else {
                debug!("discarding late or unknown extension response");
            }
        }
        Envelope::ResumeSessionsResponse(res) => {
            let delivered = correlation.resolve_resume(&res.id, &res.connection_id, res.resumed);
            if !delivered {
                debug!(
                    id = %res.id,
                    connection_id = %res.connection_id,
                    "discarding late or mismatched resume_sessions_response"
                );
            }
        }
        Envelope::Event(ev) => {
            // Never broadcast ApprovalUpdated to IPC clients (contains approvalId + operationId).
            if matches!(ev.event, BridgeEvent::ApprovalUpdated { .. }) {
                debug!("dropping ApprovalUpdated event from IPC fan-out");
                return;
            }

            if let BridgeEvent::ProfileUpdated {
                profile_id,
                profile_label,
                mut settings,
            } = ev.event
            {
                if &profile_id == expected_profile_id {
                    let Ok(ev_seq) = ev.seq.to_u64() else {
                        warn!(seq = %ev.seq.as_str(), "ignoring ProfileUpdated with invalid sequence number");
                        return;
                    };
                    let is_stale_seq = staging
                        .latest_received_profile_seq
                        .is_some_and(|prev| ev_seq < prev);
                    if !is_stale_seq {
                        staging.latest_received_profile_seq = Some(ev_seq);
                        on_profile_label(profile_label.clone());
                        let raw_roots = settings.upload_allowed_roots.clone();
                        let canonicalizer = Arc::clone(&staging.hooks.canonicalize_roots);
                        let profile_done_tx = staging.profile_done_tx.clone();
                        tokio::spawn(async move {
                            let result = tokio::task::spawn_blocking(move || {
                                canonicalizer(&raw_roots)
                            })
                            .await
                            .map_err(|join_err| {
                                format!(
                                    "uploadAllowedRoots canonicalization task panicked: {join_err}"
                                )
                            })
                            .and_then(|res| res);
                            let _ = profile_done_tx
                                .send(ProfileCanonicalizationDone {
                                    seq: ev_seq,
                                    result,
                                })
                                .await;
                        });
                    } else {
                        debug!(
                            seq = ev_seq,
                            latest_received = ?staging.latest_received_profile_seq,
                            "ignoring stale ProfileUpdated with older seq"
                        );
                    }
                }
                // Strip local host upload roots before IPC fan-out (preserves required field).
                settings.upload_allowed_roots.clear();
                let sanitized = Envelope::Event(EventEnvelope {
                    v: ev.v,
                    seq: ev.seq,
                    timestamp_ms: ev.timestamp_ms,
                    event: BridgeEvent::ProfileUpdated {
                        profile_id,
                        profile_label,
                        settings,
                    },
                });
                for client in clients.values() {
                    let _ = client.try_send_event(sanitized.clone());
                }
                return;
            }

            let is_critical = matches!(
                ev.event,
                BridgeEvent::SessionPaused { .. }
                    | BridgeEvent::SessionResumed { .. }
                    | BridgeEvent::DialogOpened { .. }
                    | BridgeEvent::DialogClosed { .. }
                    | BridgeEvent::HostDraining { .. }
            );
            let env = Envelope::Event(ev);
            if is_critical {
                let targets: Vec<(ConnectionId, String)> = clients
                    .values()
                    .map(|c| (c.connection_id.clone(), c.client_session_id.clone()))
                    .collect();
                for (conn_id, sess_id) in targets {
                    let sent = clients
                        .get(&conn_id)
                        .is_some_and(|c| c.try_send_control(env.clone()));
                    if !sent && clients.contains_key(&conn_id) {
                        warn!(
                            connection_id = %conn_id,
                            event = env.kind(),
                            "critical control event delivery failed; disconnecting lagging client"
                        );
                        handle_client_disconnect(
                            &conn_id,
                            &sess_id,
                            "critical control event queue saturated",
                            nmh_writer,
                            correlation,
                            clients,
                            staging,
                        );
                    }
                }
            } else {
                for client in clients.values() {
                    let _ = client.try_send_event(env.clone());
                }
            }
        }
        Envelope::SessionClosed(closed) => {
            if closed.reason == "tab_closed"
                && let Some(ref store) = staging.store
            {
                let now_ms = current_time_ms();
                let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                for &tab_id in &closed.tab_ids {
                    guard.release_for_closed_tab(
                        &closed.client_session_id,
                        tab_id,
                        closed.session.as_ref(),
                        now_ms,
                    );
                }
            }

            let targets: Vec<(ConnectionId, String)> = clients
                .values()
                .filter(|c| c.client_session_id == closed.client_session_id)
                .map(|c| (c.connection_id.clone(), c.client_session_id.clone()))
                .collect();
            let env = Envelope::SessionClosed(closed);
            for (conn_id, sess_id) in targets {
                send_mandatory_to_client(
                    &conn_id,
                    &sess_id,
                    env.clone(),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
            }
        }
        Envelope::Ping(ping) => {
            if let Some(required_seq) = parse_profile_sync_ping_seq(&ping.id) {
                if staging
                    .last_applied_profile_seq
                    .is_some_and(|applied| applied >= required_seq)
                {
                    let pong = Envelope::Pong(PongEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        id: ping.id,
                        timestamp_ms: now_safe_u64(),
                    });
                    let _ = nmh_writer.send_control(pong);
                } else {
                    if staging.pending_sync_pongs.len() >= MAX_PENDING_SYNC_PONGS {
                        staging.pending_sync_pongs.pop_front();
                        warn!(
                            max = MAX_PENDING_SYNC_PONGS,
                            "dropped oldest pending profile-sync ping waiter"
                        );
                    }
                    staging
                        .pending_sync_pongs
                        .push_back((required_seq, ping.id));
                }
            } else {
                let pong = Envelope::Pong(PongEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: ping.id,
                    timestamp_ms: now_safe_u64(),
                });
                let _ = nmh_writer.send_control(pong);
            }
        }
        Envelope::Pong(_) => {
            debug!("received pong from extension");
        }
        Envelope::Hello(_) => {
            warn!("ignoring unexpected duplicate hello from extension");
        }
        other => {
            warn!(
                kind = other.kind(),
                "unexpected extension envelope after validation"
            );
        }
    }
}

fn handle_client_frame(
    msg: ClientInboundMessage,
    expected_profile_id: &ProfileId,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let connection_id = &msg.connection_id;
    let client_session_id = msg.client_session_id.as_str();
    let received_at = msg.received_at;
    let envelope = *msg.envelope;
    if !clients.contains_key(connection_id) {
        return;
    }

    if let Err(err) = envelope.validate_for_transport(TransportDirection::IpcClientToHost) {
        warn!(
            connection_id = %connection_id,
            kind = envelope.kind(),
            error = %err,
            "rejecting invalid inbound IPC envelope"
        );
        match envelope {
            Envelope::Request(req) => {
                send_error_response(
                    connection_id,
                    client_session_id,
                    req.id,
                    err,
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
            }
            Envelope::UploadDispatch(upload) => {
                send_error_response(
                    connection_id,
                    client_session_id,
                    upload.id,
                    err,
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
            }
            Envelope::StageFilesRequest(stage) => {
                send_stage_error(
                    connection_id,
                    client_session_id,
                    stage.id,
                    err,
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
            }
            _ => {}
        }
        return;
    }

    match envelope {
        Envelope::Request(mut req) => {
            if req.connection_id.is_some() {
                send_error_response(
                    connection_id,
                    client_session_id,
                    req.id,
                    ProtocolError::new(
                        ErrorCode::InvalidParams,
                        "IPC client request must not supply connectionId",
                        false,
                        Outcome::NotStarted,
                    ),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
                return;
            }

            if let Some(ref requested) = req.profile_id
                && requested != expected_profile_id
            {
                send_error_response(
                    connection_id,
                    client_session_id,
                    req.id,
                    ProtocolError::new(
                        ErrorCode::ProfileNotFound,
                        format!(
                            "requested profileId {requested} does not match connected profile {expected_profile_id}"
                        ),
                        false,
                        Outcome::NotStarted,
                    ),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
                return;
            }

            if let CommandRequest::BrowserUploadFiles(upload_input) = req.command {
                let original_id = req.id.clone();
                let Some(session) = req.session else {
                    send_error_response(
                        connection_id,
                        client_session_id,
                        original_id,
                        ProtocolError::new(
                            ErrorCode::InvalidParams,
                            "browser_upload_files requires an active session handle",
                            false,
                            Outcome::NotStarted,
                        ),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                    return;
                };
                if staging.store.is_none() {
                    send_error_response(
                        connection_id,
                        client_session_id,
                        original_id,
                        ProtocolError::new(
                            ErrorCode::FileAccessDenied,
                            "file staging store is not initialized",
                            false,
                            Outcome::NotStarted,
                        ),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                    return;
                }
                let reg = match correlation.register_upload_dispatch_at(
                    connection_id.clone(),
                    client_session_id.to_owned(),
                    original_id.clone(),
                    session.clone(),
                    received_at,
                    req.deadline_ms.get(),
                ) {
                    Ok(reg) => reg,
                    Err(err) => {
                        send_error_response(
                            connection_id,
                            client_session_id,
                            original_id,
                            err,
                            nmh_writer,
                            correlation,
                            clients,
                            staging,
                        );
                        return;
                    }
                };
                let pending_upload = PendingUploadDispatch {
                    connection_id: connection_id.clone(),
                    client_session_id: client_session_id.to_owned(),
                    request_id: original_id,
                    forwarding_id: reg.forwarding_id,
                    sent_flag: reg.sent_flag,
                    profile_id: req.profile_id,
                    session,
                    upload_input,
                    deadline_ms: req.deadline_ms,
                    approval_continuation: req.approval_continuation,
                    deadline: reg.deadline,
                };
                if staging.is_policy_update_pending() {
                    staging.pending_upload_dispatches.push_back(pending_upload);
                    return;
                }
                dispatch_upload_request(pending_upload, nmh_writer, correlation, clients, staging);
                return;
            }

            let original_id = req.id.clone();
            let reg = match correlation.register_request_at(
                connection_id.clone(),
                client_session_id.to_owned(),
                original_id.clone(),
                &req.command,
                received_at,
                req.deadline_ms.get(),
            ) {
                Ok(reg) => reg,
                Err(err) => {
                    send_error_response(
                        connection_id,
                        client_session_id,
                        original_id,
                        err,
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                    return;
                }
            };

            let fwd_id = reg.forwarding_id;
            if matches!(req.command, CommandRequest::BrowserTabRelease(_)) {
                correlation.set_request_session(&fwd_id, req.session.clone());
            }
            req.id = fwd_id.clone();
            req.connection_id = Some(connection_id.clone());
            req.client_session_id = client_session_id.to_owned();

            let outbound = Envelope::Request(req);
            if let Err(err) = nmh_writer.try_send_normal_tracked(
                outbound,
                fwd_id.clone(),
                connection_id.clone(),
                reg.sent_flag,
                reg.deadline,
            ) {
                correlation.remove_by_forwarding_id(&fwd_id);
                send_error_response(
                    connection_id,
                    client_session_id,
                    original_id,
                    map_nmh_send_error(err),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
            }
        }
        Envelope::Cancel(mut cancel) => {
            let Some(fwd_id) = correlation.lookup_cancel_target(
                connection_id,
                client_session_id,
                &cancel.request_id,
            ) else {
                // Also handle local queued/active `StageFilesRequest` cancellations.
                if let Some(pos) = staging.pending_stage_requests.iter().position(|w| {
                    &w.connection_id == connection_id
                        && w.client_session_id == client_session_id
                        && w.request_id == cancel.request_id
                }) {
                    let removed = staging.pending_stage_requests.remove(pos).unwrap();
                    correlation
                        .release_local_stage_request(&removed.connection_id, &removed.request_id);
                    send_stage_error(
                        &removed.connection_id,
                        &removed.client_session_id,
                        removed.request_id,
                        ProtocolError::new(
                            ErrorCode::Cancelled,
                            "file staging cancelled before worker start",
                            false,
                            Outcome::NotStarted,
                        ),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                    return;
                }
                if let Some(task) = staging.active_tasks.values_mut().find(|t| {
                    &t.connection_id == connection_id
                        && t.client_session_id == client_session_id
                        && t.request_id == cancel.request_id
                        && !t.cancelled
                        && !t.timed_out
                        && !t.disconnected
                }) {
                    task.cancelled = true;
                    task.cancel.cancel();
                    let req_id = task.request_id.clone();
                    correlation.release_local_stage_request(connection_id, &req_id);
                    send_stage_error(
                        connection_id,
                        client_session_id,
                        req_id,
                        ProtocolError::new(
                            ErrorCode::Cancelled,
                            "file staging cancelled by client",
                            false,
                            Outcome::NotStarted,
                        ),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                    return;
                }
                debug!(
                    connection_id = %connection_id,
                    request_id = %cancel.request_id,
                    "ignoring cancel with no matching in-flight request"
                );
                return;
            };
            // Queued `browser_upload_files` dispatches are already reserved in `correlation`
            // but have not been enqueued onto the NMH writer yet.
            if let Some(pos) = staging.pending_upload_dispatches.iter().position(|w| {
                w.forwarding_id == fwd_id
                    && &w.connection_id == connection_id
                    && w.client_session_id == client_session_id
            }) {
                let removed = staging.pending_upload_dispatches.remove(pos).unwrap();
                correlation.remove_by_forwarding_id(&removed.forwarding_id);
                send_error_response(
                    &removed.connection_id,
                    &removed.client_session_id,
                    removed.request_id,
                    ProtocolError::new(
                        ErrorCode::Cancelled,
                        "upload dispatch cancelled before policy update completed",
                        false,
                        Outcome::NotStarted,
                    ),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
                return;
            }
            // Remove directly from the unsent NMH normal queue if it has not been dequeued yet.
            if nmh_writer.cancel_normal_by_forwarding_id(&fwd_id) {
                if let Some(removed) = correlation.remove_by_forwarding_id(&fwd_id) {
                    if removed.is_upload_dispatch
                        && let Some(ref store) = staging.store
                    {
                        let mut guard = store.lock().unwrap_or_else(|e| e.into_inner());
                        guard.settle_unsent_cancel(&fwd_id);
                    }
                    send_error_response(
                        connection_id,
                        client_session_id,
                        removed.original_id,
                        ProtocolError::new(
                            ErrorCode::Cancelled,
                            "request cancelled before transmission to extension",
                            false,
                            Outcome::NotStarted,
                        ),
                        nmh_writer,
                        correlation,
                        clients,
                        staging,
                    );
                }
                return;
            }
            cancel.request_id = fwd_id;
            cancel.client_session_id = client_session_id.to_owned();
            if let Err(err) = nmh_writer.send_control(Envelope::Cancel(cancel)) {
                warn!(error = %err, "failed to forward cancel on control lane");
            }
        }
        Envelope::StageFilesRequest(stage) => {
            if staging.store.is_none() {
                send_stage_error(
                    connection_id,
                    client_session_id,
                    stage.id,
                    ProtocolError::new(
                        ErrorCode::FileAccessDenied,
                        "file staging store is not initialized",
                        false,
                        Outcome::NotStarted,
                    ),
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
                return;
            }
            if let Err(err) = correlation.register_local_stage_request(
                connection_id.clone(),
                client_session_id.to_owned(),
                stage.id.clone(),
            ) {
                send_stage_error(
                    connection_id,
                    client_session_id,
                    stage.id,
                    err,
                    nmh_writer,
                    correlation,
                    clients,
                    staging,
                );
                return;
            }
            let deadline = received_at
                .checked_add(staging.staging_timeout)
                .unwrap_or_else(|| received_at + Duration::from_secs(30));
            if staging.is_policy_update_pending() {
                staging
                    .pending_stage_requests
                    .push_back(PendingStageWaiter {
                        connection_id: connection_id.clone(),
                        client_session_id: client_session_id.to_owned(),
                        request_id: stage.id,
                        source_paths: stage.source_paths,
                        deadline,
                    });
                return;
            }
            dispatch_stage_request(
                connection_id.clone(),
                client_session_id.to_owned(),
                stage.id,
                stage.source_paths,
                deadline,
                nmh_writer,
                correlation,
                clients,
                staging,
            );
        }
        Envelope::Ping(ping) => {
            if let Some(client) = clients.get(connection_id) {
                let pong = Envelope::Pong(PongEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: ping.id,
                    timestamp_ms: now_safe_u64(),
                });
                let _ = client.try_send_control(pong);
            }
        }
        Envelope::Pong(_) => {
            debug!(connection_id = %connection_id, "received pong from IPC client");
        }
        Envelope::Hello(_) | Envelope::AuthResponse(_) => {
            warn!(
                connection_id = %connection_id,
                kind = envelope.kind(),
                "ignoring unexpected post-handshake frame from IPC client"
            );
        }
        other => {
            warn!(
                connection_id = %connection_id,
                kind = other.kind(),
                "unexpected IPC client envelope after validation"
            );
        }
    }
}

fn send_mandatory_to_client(
    connection_id: &ConnectionId,
    client_session_id: &str,
    envelope: Envelope,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let is_bulk_response = matches!(
        envelope,
        Envelope::Response(ResponseEnvelope {
            body: ResponseBody::Ok { .. },
            ..
        }) | Envelope::StageFilesResponse(StageFilesResponseEnvelope {
            body: StageFilesBody::Ok { .. },
            ..
        })
    );
    let sent = clients.get(connection_id).is_some_and(|client| {
        if is_bulk_response {
            client.try_send_response(envelope.clone())
        } else {
            client.try_send_control(envelope.clone())
        }
    });
    if !sent && clients.contains_key(connection_id) {
        // If a bulk response failed to fit, emit a tiny PAYLOAD_TOO_LARGE on the
        // reserved control lane instead of tearing down the client connection.
        if is_bulk_response && let Some(client) = clients.get(connection_id) {
            let fallback = match &envelope {
                Envelope::Response(resp) => Some(Envelope::Response(ResponseEnvelope {
                    v: PROTOCOL_VERSION_MAX,
                    id: resp.id.clone(),
                    body: ResponseBody::Error {
                        error: ProtocolError::new(
                            ErrorCode::PayloadTooLarge,
                            "response exceeded client outbound queue budget",
                            false,
                            Outcome::Unknown,
                        ),
                    },
                })),
                Envelope::StageFilesResponse(stage) => {
                    Some(Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        id: stage.id.clone(),
                        body: StageFilesBody::Error {
                            error: ProtocolError::new(
                                ErrorCode::PayloadTooLarge,
                                "stage_files_response exceeded client outbound queue budget",
                                false,
                                Outcome::NotStarted,
                            ),
                        },
                    }))
                }
                _ => None,
            };
            if let Some(err_env) = fallback
                && client.try_send_control(err_env)
            {
                warn!(
                    connection_id = %connection_id,
                    "bulk response budget full; sent PAYLOAD_TOO_LARGE fallback on control lane"
                );
                return;
            }
        }
        warn!(
            connection_id = %connection_id,
            "mandatory control delivery failed; disconnecting client deterministically"
        );
        handle_client_disconnect(
            connection_id,
            client_session_id,
            "control queue saturated or closed",
            nmh_writer,
            correlation,
            clients,
            staging,
        );
    }
}

fn handle_client_disconnect(
    connection_id: &ConnectionId,
    client_session_id: &str,
    reason: &str,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let Some(handle) = clients.remove(connection_id) else {
        return;
    };
    handle.abort();

    staging.cancel_client_tasks(connection_id);

    // Remove unsent queued requests before sending client_disconnected on the control lane.
    let cancelled_unsent = nmh_writer.cancel_normal_by_connection_id(connection_id);
    let pending = correlation.disconnect_client(connection_id);
    settle_disconnected_pending(&staging.store, &pending, current_time_ms());
    debug!(
        connection_id = %connection_id,
        cancelled_unsent,
        pending_cleaned = pending.len(),
        reason = %reason,
        "IPC client disconnected; emitting connection-fenced client_disconnected"
    );

    emit_client_disconnected(nmh_writer, client_session_id, connection_id, reason);
}

fn emit_client_disconnected(
    nmh_writer: &NmhWriter,
    client_session_id: &str,
    connection_id: &ConnectionId,
    reason: &str,
) {
    let env = Envelope::ClientDisconnected(ClientDisconnectedEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_session_id: client_session_id.to_owned(),
        connection_id: connection_id.clone(),
        reason: reason.to_owned(),
    });
    if let Err(err) = nmh_writer.send_control(env) {
        debug!(error = %err, "could not emit client_disconnected (nmh writer closed)");
    }
}

#[allow(clippy::too_many_arguments)]
fn send_error_response(
    connection_id: &ConnectionId,
    client_session_id: &str,
    id: String,
    error: ProtocolError,
    nmh_writer: &NmhWriter,
    correlation: &mut CorrelationTable,
    clients: &mut HashMap<ConnectionId, ClientHandle>,
    staging: &mut StagingBrokerState,
) {
    let resp = Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id,
        body: ResponseBody::Error { error },
    });
    send_mandatory_to_client(
        connection_id,
        client_session_id,
        resp,
        nmh_writer,
        correlation,
        clients,
        staging,
    );
}

fn map_nmh_send_error(err: NativeHostError) -> ProtocolError {
    match err {
        NativeHostError::Framing(agy_protocol::FramingError::FrameTooLarge { .. }) => {
            ProtocolError::new(
                ErrorCode::PayloadTooLarge,
                err.to_string(),
                false,
                Outcome::NotStarted,
            )
        }
        NativeHostError::WriterClosed | NativeHostError::Shutdown => ProtocolError::new(
            ErrorCode::IpcDisconnected,
            "native messaging host connection closed",
            false,
            Outcome::NotStarted,
        ),
        NativeHostError::Protocol(proto) => proto,
        other => ProtocolError::new(
            ErrorCode::InternalError,
            other.to_string(),
            false,
            Outcome::NotStarted,
        ),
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drain_canon_events_preserves_ok_at_deadline_and_fails_on_panic() {
        let entries = vec!["root-a".to_owned(), "root-b".to_owned()];

        // 1. Pre-queued Ok is collected before any expiration check runs.
        let (tx, rx) = std::sync::mpsc::channel();
        let mut pending = HashMap::new();
        let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
        let expired = Instant::now() - Duration::from_secs(1);
        pending.insert(0, expired);
        pending.insert(1, expired);
        tx.send(CanonWorkerEvent::Ok {
            index: 0,
            resolved: vec![PathBuf::from("a")],
        })
        .unwrap();
        drop(tx);
        // Entry 1 is still pending when channel disconnects -> fail closed.
        let err = drain_canon_events(&rx, &entries, &mut pending, &mut results).unwrap_err();
        assert!(err.contains("exited unexpectedly"));
        assert_eq!(results[0], Some(vec![PathBuf::from("a")]));

        // 2. When all pending entries completed before Disconnect, drain returns Ok.
        let (tx, rx) = std::sync::mpsc::channel();
        let mut pending = HashMap::new();
        let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
        pending.insert(0, expired);
        tx.send(CanonWorkerEvent::Ok {
            index: 0,
            resolved: vec![PathBuf::from("a")],
        })
        .unwrap();
        drop(tx);
        let drained = drain_canon_events(&rx, &entries, &mut pending, &mut results).unwrap();
        assert_eq!(drained.accepted_pending, 1);
        assert_eq!(drained.released_slots, 1);
        assert!(pending.is_empty());
        assert_eq!(results[0], Some(vec![PathBuf::from("a")]));

        // 3. Pre-queued Ok for an already-timed-out entry is ignored for results
        //    but still counts its released thread slot.
        let (tx, rx) = std::sync::mpsc::channel();
        let mut pending = HashMap::new();
        let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
        tx.send(CanonWorkerEvent::Ok {
            index: 0,
            resolved: vec![PathBuf::from("late")],
        })
        .unwrap();
        drop(tx);
        let drained = drain_canon_events(&rx, &entries, &mut pending, &mut results).unwrap();
        assert_eq!(drained.accepted_pending, 0);
        assert_eq!(drained.released_slots, 1);
        assert_eq!(results[0], None);

        // 4. Pre-queued Panicked fails closed even if that index already timed out.
        let (tx, rx) = std::sync::mpsc::channel();
        let mut pending = HashMap::new();
        let mut results: Vec<Option<Vec<PathBuf>>> = vec![None; entries.len()];
        // Intentionally do NOT insert index 1 in `pending` to simulate prior timeout.
        tx.send(CanonWorkerEvent::Panicked { index: 1 }).unwrap();
        drop(tx);
        let err = drain_canon_events(&rx, &entries, &mut pending, &mut results).unwrap_err();
        assert!(err.contains("panicked"));
        assert!(err.contains("root-b"));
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
            ActiveStagingTask {
                connection_id: conn_id.clone(),
                client_session_id: sess_id.clone(),
                request_id: req_id.clone(),
                deadline,
                cancelled: true,
                timed_out: false,
                disconnected: false,
                cancel: CancellationToken::new(),
                handle: tokio::spawn(async {}),
            },
        );
        staging.active_tasks.insert(
            2,
            ActiveStagingTask {
                connection_id: conn_id.clone(),
                client_session_id: sess_id.clone(),
                request_id: req_id.clone(),
                deadline,
                cancelled: false,
                timed_out: true,
                disconnected: false,
                cancel: CancellationToken::new(),
                handle: tokio::spawn(async {}),
            },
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
        );
        assert!(!staging.active_tasks.contains_key(&1));
        let dup_stage_err = correlation
            .register_local_stage_request(conn_id.clone(), sess_id.clone(), req_id.clone())
            .unwrap_err();
        assert_eq!(dup_stage_err.code, ErrorCode::InvalidParams);
        assert_eq!(dup_stage_err.outcome, Outcome::NotStarted);
        let dup_req_err = correlation
            .register_request_at(
                conn_id.clone(),
                sess_id.clone(),
                req_id.clone(),
                &status_cmd,
                Instant::now(),
                5_000,
            )
            .unwrap_err();
        assert_eq!(dup_req_err.code, ErrorCode::InvalidParams);
        assert_eq!(dup_req_err.outcome, Outcome::NotStarted);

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
        );
        assert!(staging.active_tasks.is_empty());
        let dup_after_timeout = correlation
            .register_local_stage_request(conn_id.clone(), sess_id.clone(), req_id.clone())
            .unwrap_err();
        assert_eq!(dup_after_timeout.code, ErrorCode::InvalidParams);
        assert_eq!(dup_after_timeout.outcome, Outcome::NotStarted);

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
