//! Persistent `clientSessionId`, private resume credential store, and lazy multiplexed
//! IPC connection pool keyed by `ProfileId`.

mod connection;
mod resume;
mod types;

pub use types::{
    AsyncIpcStream, CallOutcome, DiscoveredProfile, HandshakeOutput, MCP_CLIENT_NAME,
    MCP_CLIENT_VERSION, ProfileBackend, ProfileStream, StageFilesOutcome, select_live_profile,
};

use agy_protocol::{
    ApprovalContinuation, CommandRequest, CommandResponse, DEFAULT_COMMAND_DEADLINE_MS, Envelope,
    ErrorCode, HostGeneration, Outcome, PROTOCOL_VERSION_MAX, ProfileId, ProtocolError,
    RequestEnvelope, ResumeCredentialClaim, SafeU64, SessionHandle, StageFilesRequestEnvelope,
};
use connection::{ExpectedReplyKind, PendingReply, PooledConnection, SendTrackedParams};
use resume::{ResumeState, ResumeStore, apply_resumed_credentials};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::debug;
use types::{ConnectionEndpoint, remaining_deadline_ms};
use uuid::Uuid;

/// Minimum handshake timeout applied when presenting resume credentials so a
/// short caller deadline cannot abort an in-flight lease rotation prematurely.
const MIN_CREDENTIAL_HANDSHAKE_TIMEOUT_MS: u64 = 10_000;

/// Consecutive credential-bearing timeout or disconnect failures before the next
/// connect falls back to empty claims while keeping `ResumeStore` intact.
const MAX_CONSECUTIVE_RESUME_FAILURES: u32 = 2;

/// Lazy multiplexed IPC connection pool maintaining a stable `clientSessionId` and a
/// private per-profile resume credential store (never exposed in MCP tool outputs).
pub struct ClientPool {
    client_session_id: String,
    backend: Arc<dyn ProfileBackend>,
    connections: Arc<Mutex<HashMap<ProfileId, Arc<PooledConnection>>>>,
    connect_locks: Mutex<HashMap<ProfileId, Arc<Mutex<()>>>>,
    resume_store: ResumeStore,
    consecutive_resume_failures: Arc<Mutex<HashMap<ProfileId, u32>>>,
    next_request_id: AtomicU64,
    default_deadline_ms: u64,
}

impl ClientPool {
    /// Create a new pool backed by `backend` with a fresh UUID v4 `clientSessionId`.
    #[must_use]
    pub fn new(backend: Arc<dyn ProfileBackend>) -> Self {
        Self::with_client_session_id(backend, Uuid::new_v4().to_string())
    }

    /// Create a new pool with an explicit `clientSessionId`.
    #[must_use]
    pub fn with_client_session_id(
        backend: Arc<dyn ProfileBackend>,
        client_session_id: impl Into<String>,
    ) -> Self {
        Self {
            client_session_id: client_session_id.into(),
            backend,
            connections: Arc::new(Mutex::new(HashMap::new())),
            connect_locks: Mutex::new(HashMap::new()),
            resume_store: Arc::new(Mutex::new(ResumeState::default())),
            consecutive_resume_failures: Arc::new(Mutex::new(HashMap::new())),
            next_request_id: AtomicU64::new(1),
            default_deadline_ms: DEFAULT_COMMAND_DEADLINE_MS,
        }
    }

    /// Override the default per-command deadline in milliseconds.
    #[must_use]
    pub fn with_default_deadline_ms(mut self, deadline_ms: u64) -> Self {
        self.default_deadline_ms = deadline_ms.max(1);
        self
    }

    /// Return this pool's persistent `clientSessionId`.
    #[must_use]
    pub fn client_session_id(&self) -> &str {
        &self.client_session_id
    }

    /// Return the configured default command deadline in milliseconds.
    #[must_use]
    pub fn default_deadline_ms(&self) -> u64 {
        self.default_deadline_ms
    }

    /// Discover all live Chrome profile summaries.
    pub async fn discover_profiles(&self) -> Result<Vec<DiscoveredProfile>, ProtocolError> {
        self.backend.discover_profiles().await
    }

    /// Discover all live Chrome profiles bounded by an absolute monotonic `deadline`.
    pub async fn discover_profiles_until(
        &self,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: &CancellationToken,
    ) -> Result<Vec<DiscoveredProfile>, ProtocolError> {
        if cancel_token.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "request cancelled before profile discovery",
                false,
                Outcome::NotStarted,
            ));
        }

        tokio::select! {
            () = cancel_token.cancelled() => {
                Err(ProtocolError::new(
                    ErrorCode::Cancelled,
                    "request cancelled during profile discovery",
                    false,
                    Outcome::NotStarted,
                ))
            }
            res = tokio::time::timeout_at(deadline, self.backend.discover_profiles()) => {
                match res {
                    Ok(inner) => inner,
                    Err(_) => Err(ProtocolError::new(
                        ErrorCode::Timeout,
                        format!("profile discovery exceeded deadline of {total_deadline_ms} ms"),
                        false,
                        Outcome::NotStarted,
                    )),
                }
            }
        }
    }

    /// Send a single command to the selected Chrome profile using a single monotonic deadline
    /// covering discovery, handshake, queueing, and response wait.
    ///
    /// Mutating commands are **never** auto-retried on disconnect or timeout.
    pub async fn call_command(
        &self,
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        self.call_command_with_deadline(
            profile_id,
            session,
            command,
            self.default_deadline_ms,
            cancel_token,
        )
        .await
    }

    /// Send a command with an explicit monotonic deadline in milliseconds (never auto-retries).
    pub async fn call_command_with_deadline(
        &self,
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        self.call_command_with_approval_and_deadline(
            profile_id,
            session,
            command,
            None,
            deadline_ms,
            cancel_token,
        )
        .await
    }

    /// Send a command carrying an optional `approvalContinuation` using a fresh discovery scan.
    pub async fn call_command_with_approval(
        &self,
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        approval_continuation: Option<ApprovalContinuation>,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        self.call_command_with_approval_and_deadline(
            profile_id,
            session,
            command,
            approval_continuation,
            self.default_deadline_ms,
            cancel_token,
        )
        .await
    }

    /// Send a command carrying an optional `approvalContinuation` and an explicit monotonic
    /// deadline in milliseconds (never auto-retries).
    pub async fn call_command_with_approval_and_deadline(
        &self,
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        approval_continuation: Option<ApprovalContinuation>,
        deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        let bounded_deadline = deadline_ms.clamp(1, agy_protocol::MAX_SAFE_INT);
        let deadline = Instant::now() + Duration::from_millis(bounded_deadline);
        let discovered = self
            .discover_profiles_until(deadline, bounded_deadline, &cancel_token)
            .await?;

        self.dispatch_with_discovered(
            &discovered,
            profile_id,
            None,
            session,
            command,
            approval_continuation,
            deadline,
            bounded_deadline,
            cancel_token,
        )
        .await
    }

    /// Send a command reusing an already-discovered profile list (avoiding duplicate scans).
    pub async fn call_command_with_discovered(
        &self,
        discovered: &[DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        let bounded_deadline = self
            .default_deadline_ms
            .clamp(1, agy_protocol::MAX_SAFE_INT);
        let deadline = Instant::now() + Duration::from_millis(bounded_deadline);
        self.dispatch_with_discovered(
            discovered,
            profile_id,
            None,
            session,
            command,
            None,
            deadline,
            bounded_deadline,
            cancel_token,
        )
        .await
    }

    /// Send a command reusing both an already-discovered profile list and the caller's
    /// original monotonic `deadline`.
    #[allow(clippy::too_many_arguments)]
    pub async fn call_command_with_discovered_until(
        &self,
        discovered: &[DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        self.dispatch_with_discovered(
            discovered,
            profile_id,
            None,
            session,
            command,
            None,
            deadline,
            total_deadline_ms,
            cancel_token,
        )
        .await
    }

    /// Send a command pinned to an optional `expected_host_generation`, forwarding
    /// `approval_continuation` and sharing the caller's original monotonic `deadline`.
    #[allow(clippy::too_many_arguments)]
    pub async fn call_command_with_approval_until(
        &self,
        discovered: &[DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        expected_host_generation: Option<&HostGeneration>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        approval_continuation: Option<ApprovalContinuation>,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        self.dispatch_with_discovered(
            discovered,
            profile_id,
            expected_host_generation,
            session,
            command,
            approval_continuation,
            deadline,
            total_deadline_ms,
            cancel_token,
        )
        .await
    }

    /// Stage local source files on the selected Chrome profile's native host under the caller's
    /// shared monotonic `deadline`, returning the pinned [`agy_protocol::ProfileSummary`] and
    /// opaque staged file summaries.
    #[allow(clippy::too_many_arguments)]
    pub async fn stage_files_until(
        &self,
        discovered: &[DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        expected_host_generation: Option<&HostGeneration>,
        source_paths: Vec<String>,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<StageFilesOutcome, ProtocolError> {
        let selected = self
            .select_pinned_profile(
                discovered,
                profile_id,
                expected_host_generation,
                &cancel_token,
                "request cancelled before file staging",
                "host generation changed before file staging; please retry",
            )?
            .clone();
        let target_profile_id = selected.summary.profile_id.clone();
        let expected_count = source_paths.len();

        let conn = self
            .get_or_connect(&selected, deadline, total_deadline_ms, &cancel_token)
            .await?;

        let _ = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let req_id = self.next_req_id();
        let envelope = Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: req_id.clone(),
            client_session_id: self.client_session_id.clone(),
            source_paths,
        });

        let result = conn
            .send_tracked(SendTrackedParams {
                req_id,
                session: None,
                expected: ExpectedReplyKind::StageFiles,
                envelope,
                client_session_id: &self.client_session_id,
                deadline,
                total_deadline_ms,
                cancel_token,
            })
            .await;

        if conn.is_closed() {
            self.evict_if_same(&target_profile_id, &conn).await;
        }

        let staged = match result? {
            PendingReply::StageFiles(staged) => staged,
            PendingReply::Command(other) => {
                return Err(ProtocolError::new(
                    ErrorCode::InternalError,
                    format!(
                        "expected stage_files_response, got command response {:?}",
                        other.name()
                    ),
                    false,
                    Outcome::Unknown,
                ));
            }
        };

        if staged.len() != expected_count {
            return Err(ProtocolError::new(
                ErrorCode::InternalError,
                format!(
                    "stage_files_response returned {} items for {expected_count} requested paths",
                    staged.len()
                ),
                false,
                Outcome::Unknown,
            ));
        }

        Ok(StageFilesOutcome {
            profile: selected.summary,
            staged,
        })
    }

    fn next_req_id(&self) -> String {
        let req_seq = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        format!("req-{req_seq}")
    }

    fn select_pinned_profile<'a>(
        &self,
        discovered: &'a [DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        expected_host_generation: Option<&HostGeneration>,
        cancel_token: &CancellationToken,
        cancelled_msg: &str,
        gen_changed_msg: &str,
    ) -> Result<&'a DiscoveredProfile, ProtocolError> {
        if cancel_token.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                cancelled_msg,
                false,
                Outcome::NotStarted,
            ));
        }

        let selected = select_live_profile(discovered, profile_id)?;
        if let Some(expected_gen) = expected_host_generation
            && &selected.summary.host_generation != expected_gen
        {
            return Err(ProtocolError::new(
                ErrorCode::IpcDisconnected,
                gen_changed_msg,
                false,
                Outcome::NotStarted,
            ));
        }
        Ok(selected)
    }

    #[allow(clippy::too_many_arguments)]
    async fn dispatch_with_discovered(
        &self,
        discovered: &[DiscoveredProfile],
        profile_id: Option<&ProfileId>,
        expected_host_generation: Option<&HostGeneration>,
        session: Option<SessionHandle>,
        command: CommandRequest,
        approval_continuation: Option<ApprovalContinuation>,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<CallOutcome, ProtocolError> {
        let selected = self
            .select_pinned_profile(
                discovered,
                profile_id,
                expected_host_generation,
                &cancel_token,
                "request cancelled before dispatch",
                "host generation changed before command dispatch; please retry",
            )?
            .clone();
        let target_profile_id = selected.summary.profile_id.clone();

        let conn = self
            .get_or_connect(&selected, deadline, total_deadline_ms, &cancel_token)
            .await?;

        let remaining_ms = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let req_id = self.next_req_id();
        let deadline_safe = SafeU64::new(remaining_ms).map_err(|err| {
            ProtocolError::new(
                ErrorCode::InvalidParams,
                format!("invalid deadlineMs: {err}"),
                false,
                Outcome::NotStarted,
            )
        })?;

        let envelope = Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: req_id.clone(),
            client_session_id: self.client_session_id.clone(),
            // Never supply connectionId from IPC client; host assigns it authoritatively.
            connection_id: None,
            profile_id: Some(target_profile_id.clone()),
            session: session.clone(),
            command,
            deadline_ms: deadline_safe,
            approval_continuation,
        });

        let dispatch_seq = self.resume_store.lock().await.event_seq;
        let result = conn
            .send_tracked(SendTrackedParams {
                req_id,
                session: session.clone(),
                expected: ExpectedReplyKind::Command,
                envelope,
                client_session_id: &self.client_session_id,
                deadline,
                total_deadline_ms,
                cancel_token,
            })
            .await;

        if conn.is_closed() {
            self.evict_if_same(&target_profile_id, &conn).await;
        }

        let mut response = match result? {
            PendingReply::Command(resp) => *resp,
            PendingReply::StageFiles(_) => {
                return Err(ProtocolError::new(
                    ErrorCode::InternalError,
                    "expected command response, got stage_files_response",
                    false,
                    Outcome::Unknown,
                ));
            }
        };
        self.capture_and_strip_resume_credential(&target_profile_id, &mut response, dispatch_seq)
            .await;
        if let CommandResponse::BrowserTabRelease(ref out) = response
            && out.released
            && let Some(ref released_session) = session
        {
            self.evict_resume_credential(&target_profile_id, released_session)
                .await;
        }

        Ok(CallOutcome {
            profile_id: target_profile_id,
            response,
        })
    }

    async fn get_connect_lock(&self, profile_id: &ProfileId) -> Arc<Mutex<()>> {
        let mut locks = self.connect_locks.lock().await;
        Arc::clone(
            locks
                .entry(profile_id.clone())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    async fn lookup_healthy_connection(
        &self,
        profile_id: &ProfileId,
        expected_endpoint: &ConnectionEndpoint,
        evict_stale: bool,
    ) -> Option<Arc<PooledConnection>> {
        let mut guard = self.connections.lock().await;
        let stale = if let Some(existing) = guard.get(profile_id) {
            if !existing.is_closed() && &existing.endpoint == expected_endpoint {
                return Some(Arc::clone(existing));
            }
            if evict_stale {
                guard.remove(profile_id)
            } else {
                None
            }
        } else {
            None
        };
        drop(guard);
        if let Some(stale_conn) = stale {
            debug!(
                profile = %profile_id,
                old_pid = stale_conn.endpoint.pid,
                new_pid = expected_endpoint.pid,
                "evicting stale pooled IPC connection after host restart or disconnect"
            );
            stale_conn.close();
        }
        None
    }

    async fn get_or_connect(
        &self,
        profile: &DiscoveredProfile,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: &CancellationToken,
    ) -> Result<Arc<PooledConnection>, ProtocolError> {
        let profile_id = &profile.summary.profile_id;
        let expected_endpoint = ConnectionEndpoint::from_profile(profile);

        // Fast path: reuse healthy connection matching the exact host endpoint identity.
        if let Some(existing) = self
            .lookup_healthy_connection(profile_id, &expected_endpoint, false)
            .await
        {
            return Ok(existing);
        }

        // Serialize cold connects / reconnects per profile without holding global map lock.
        // Use an owned guard moved into the detached handshake task so cancelling a caller
        // never releases the lock while the handshake is still settling.
        let connect_lock = self.get_connect_lock(profile_id).await;
        let connect_guard =
            acquire_connect_guard(connect_lock, deadline, total_deadline_ms, cancel_token).await?;

        // Re-check after acquiring per-profile lock; evict stale host-restarted endpoint.
        if let Some(existing) = self
            .lookup_healthy_connection(profile_id, &expected_endpoint, true)
            .await
        {
            return Ok(existing);
        }

        let remaining_ms = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let (handshake_start_seq, stored_claims) =
            self.snapshot_resume_claims_with_seq(profile_id).await;
        let resume_claims = self
            .select_claims_for_connect(profile_id, stored_claims)
            .await;

        let hs_task = self.spawn_handshake_task(
            connect_guard,
            profile.clone(),
            expected_endpoint,
            resume_claims,
            handshake_start_seq,
            remaining_ms,
            total_deadline_ms,
        );

        await_handshake_task(hs_task, deadline, total_deadline_ms, cancel_token).await
    }

    /// Select resume claims for the next connect attempt.
    ///
    /// Once a profile reaches `MAX_CONSECUTIVE_RESUME_FAILURES`, empty-claims fallback
    /// persists across consecutive failed fallback attempts until a handshake succeeds
    /// (which resets the failure counter in `record_resume_failure_outcome`) or stored
    /// claims become empty.
    async fn select_claims_for_connect(
        &self,
        profile_id: &ProfileId,
        stored_claims: Vec<ResumeCredentialClaim>,
    ) -> Vec<ResumeCredentialClaim> {
        let mut failures = self.consecutive_resume_failures.lock().await;
        if stored_claims.is_empty() {
            failures.remove(profile_id);
            return Vec::new();
        }
        let count = failures.get(profile_id).copied().unwrap_or(0);
        if count >= MAX_CONSECUTIVE_RESUME_FAILURES {
            debug!(
                profile = %profile_id,
                failures = count,
                "falling back to empty resume claims while preserving stored credentials"
            );
            return Vec::new();
        }
        stored_claims
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_handshake_task(
        &self,
        connect_guard: tokio::sync::OwnedMutexGuard<()>,
        profile_owned: DiscoveredProfile,
        expected_endpoint: ConnectionEndpoint,
        claims_for_task: Vec<ResumeCredentialClaim>,
        handshake_start_seq: u64,
        remaining_ms: u64,
        total_deadline_ms: u64,
    ) -> tokio::task::JoinHandle<Result<Arc<PooledConnection>, ProtocolError>> {
        // Run connect + handshake + pool registration inside a detached task owning
        // `connect_guard` and bounded by an internal timeout so:
        // 1. rotated resume credentials commit atomically even if the caller cancels mid-handshake,
        // 2. the new PooledConnection is inserted BEFORE `connect_guard` drops (no duplicate connect race),
        // 3. a hung backend cannot wedge the per-profile lock indefinitely.
        let backend = Arc::clone(&self.backend);
        let client_session_id = self.client_session_id.clone();
        let store_for_task = Arc::clone(&self.resume_store);
        let failures_for_task = Arc::clone(&self.consecutive_resume_failures);
        let connections_for_task = Arc::clone(&self.connections);
        let profile_id_for_task = profile_owned.summary.profile_id.clone();
        let has_claims = !claims_for_task.is_empty();
        let hs_timeout_ms = if has_claims {
            remaining_ms.max(MIN_CREDENTIAL_HANDSHAKE_TIMEOUT_MS)
        } else {
            remaining_ms
        };
        let reported_ms = if has_claims {
            hs_timeout_ms
        } else {
            total_deadline_ms
        };
        let hs_timeout = Duration::from_millis(hs_timeout_ms);
        tokio::spawn(async move {
            let _owned_guard = connect_guard;
            let (res, credentials_sent) = run_handshake_attempt(
                &backend,
                &profile_owned,
                &client_session_id,
                claims_for_task.clone(),
                hs_timeout,
                reported_ms,
            )
            .await;
            record_resume_failure_outcome(
                &failures_for_task,
                &profile_id_for_task,
                credentials_sent,
                res.as_ref().err(),
            )
            .await;
            let output = res?;
            apply_resumed_credentials(
                &store_for_task,
                &profile_id_for_task,
                &claims_for_task,
                &output.resumed_sessions,
                handshake_start_seq,
            )
            .await;

            let conn = PooledConnection::spawn(
                output.stream,
                profile_id_for_task.clone(),
                client_session_id,
                expected_endpoint,
                store_for_task,
            );
            connections_for_task
                .lock()
                .await
                .insert(profile_id_for_task, Arc::clone(&conn));
            Ok::<Arc<PooledConnection>, ProtocolError>(conn)
        })
    }

    async fn snapshot_resume_claims_with_seq(
        &self,
        profile_id: &ProfileId,
    ) -> (u64, Vec<ResumeCredentialClaim>) {
        let store = self.resume_store.lock().await;
        let claims = store
            .creds
            .get(profile_id)
            .map(|map| {
                map.iter()
                    .map(|(session, cred)| ResumeCredentialClaim {
                        session: session.clone(),
                        resume_credential: cred.clone(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        (store.event_seq, claims)
    }

    async fn capture_and_strip_resume_credential(
        &self,
        profile_id: &ProfileId,
        response: &mut CommandResponse,
        dispatch_seq: u64,
    ) {
        let extracted = match response {
            CommandResponse::BrowserTabOpen(out) => out.lease.as_mut().and_then(|lease| {
                lease
                    .resume_credential
                    .take()
                    .map(|cred| (lease.session_handle.clone(), cred))
            }),
            CommandResponse::BrowserTabClaim(out) => out
                .lease
                .resume_credential
                .take()
                .map(|cred| (out.lease.session_handle.clone(), cred)),
            _ => None,
        };

        if let Some((session, cred)) = extracted {
            let mut store = self.resume_store.lock().await;
            if store.is_closed_since(profile_id, &session, dispatch_seq) {
                debug!(
                    profile = %profile_id,
                    session = %session,
                    "ignoring resume credential from delayed response for closed lease"
                );
                return;
            }
            store
                .creds
                .entry(profile_id.clone())
                .or_default()
                .insert(session, cred);
        }
    }

    async fn evict_resume_credential(&self, profile_id: &ProfileId, session: &SessionHandle) {
        self.resume_store
            .lock()
            .await
            .record_session_closed(profile_id, session);
    }

    /// Return the current number of outbound frames queued for `profile_id`.
    #[doc(hidden)]
    pub async fn outbound_queue_len(&self, profile_id: &ProfileId) -> usize {
        let guard = self.connections.lock().await;
        guard
            .get(profile_id)
            .map_or(0, |conn| conn.outbound_queue_len())
    }

    /// Return the number of stored resume credentials for `profile_id`.
    #[doc(hidden)]
    pub async fn resume_claim_count(&self, profile_id: &ProfileId) -> usize {
        self.resume_store
            .lock()
            .await
            .creds
            .get(profile_id)
            .map_or(0, HashMap::len)
    }

    async fn evict_if_same(&self, profile_id: &ProfileId, conn: &Arc<PooledConnection>) {
        let mut guard = self.connections.lock().await;
        if let Some(existing) = guard.get(profile_id)
            && Arc::ptr_eq(existing, conn)
        {
            guard.remove(profile_id);
        }
    }
}

async fn acquire_connect_guard(
    connect_lock: Arc<Mutex<()>>,
    deadline: Instant,
    total_deadline_ms: u64,
    cancel_token: &CancellationToken,
) -> Result<tokio::sync::OwnedMutexGuard<()>, ProtocolError> {
    tokio::select! {
        () = cancel_token.cancelled() => Err(ProtocolError::new(
            ErrorCode::Cancelled,
            "request cancelled while waiting to connect",
            false,
            Outcome::NotStarted,
        )),
        res = tokio::time::timeout_at(deadline, connect_lock.lock_owned()) => res.map_err(|_| {
            ProtocolError::new(
                ErrorCode::Timeout,
                format!("IPC connect lock exceeded deadline of {total_deadline_ms} ms"),
                false,
                Outcome::NotStarted,
            )
        }),
    }
}

async fn run_handshake_attempt(
    backend: &Arc<dyn ProfileBackend>,
    profile: &DiscoveredProfile,
    client_session_id: &str,
    claims: Vec<ResumeCredentialClaim>,
    hs_timeout: Duration,
    reported_deadline_ms: u64,
) -> (Result<HandshakeOutput, ProtocolError>, bool) {
    let credentials_sent = Arc::new(AtomicBool::new(false));
    let res = match tokio::time::timeout(
        hs_timeout,
        backend.connect_and_handshake_with_progress(
            profile,
            client_session_id,
            claims,
            hs_timeout,
            Arc::clone(&credentials_sent),
        ),
    )
    .await
    {
        Ok(inner) => inner,
        Err(_) => Err(ProtocolError::new(
            ErrorCode::Timeout,
            format!("IPC connect/handshake exceeded deadline of {reported_deadline_ms} ms"),
            false,
            Outcome::NotStarted,
        )),
    };
    (res, credentials_sent.load(Ordering::Acquire))
}

async fn record_resume_failure_outcome(
    failures_map: &Arc<Mutex<HashMap<ProfileId, u32>>>,
    profile_id: &ProfileId,
    credentials_sent: bool,
    err: Option<&ProtocolError>,
) {
    let mut guard = failures_map.lock().await;
    match err {
        None => {
            guard.remove(profile_id);
        }
        Some(e)
            if credentials_sent
                && matches!(e.code, ErrorCode::Timeout | ErrorCode::IpcDisconnected) =>
        {
            let entry = guard.entry(profile_id.clone()).or_insert(0);
            *entry = entry.saturating_add(1);
        }
        Some(_) => {}
    }
}

async fn await_handshake_task(
    hs_task: tokio::task::JoinHandle<Result<Arc<PooledConnection>, ProtocolError>>,
    deadline: Instant,
    total_deadline_ms: u64,
    cancel_token: &CancellationToken,
) -> Result<Arc<PooledConnection>, ProtocolError> {
    tokio::select! {
        () = cancel_token.cancelled() => {
            // Do not abort hs_task: let it finish committing rotated credentials and registering conn.
            Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "request cancelled during IPC handshake",
                false,
                Outcome::NotStarted,
            ))
        }
        res = tokio::time::timeout_at(deadline, hs_task) => match res {
            Ok(Ok(inner)) => inner,
            Ok(Err(join_err)) => Err(ProtocolError::new(
                ErrorCode::InternalError,
                format!("IPC handshake task failed: {join_err}"),
                false,
                Outcome::NotStarted,
            )),
            Err(_) => Err(ProtocolError::new(
                ErrorCode::Timeout,
                format!("IPC connect/handshake exceeded deadline of {total_deadline_ms} ms"),
                false,
                Outcome::NotStarted,
            )),
        },
    }
}
