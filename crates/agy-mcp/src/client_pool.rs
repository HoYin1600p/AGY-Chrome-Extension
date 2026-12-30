//! Persistent `clientSessionId`, private resume credential store, and lazy multiplexed
//! IPC connection pool keyed by `ProfileId`.

use agy_ipc::{InstanceDescriptor, LiveProfile, select_profile};
use agy_protocol::{
    ApprovalContinuation, CancelEnvelope, CommandRequest, CommandResponse,
    DEFAULT_COMMAND_DEADLINE_MS, Envelope, ErrorCode, HostGeneration, InstanceId,
    MAX_IPC_FRAME_BYTES, Outcome, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, PongEnvelope,
    ProfileId, ProfileSummary, ProtocolError, RequestEnvelope, ResponseBody, ResumeCredentialClaim,
    ResumedSessionInfo, SafeU64, SessionHandle, StageFilesBody, StageFilesRequestEnvelope,
    StagedFileSummary, TransportDirection, read_frame_async, write_frame_async,
};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{Mutex, mpsc, oneshot};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;
use tracing::{debug, trace, warn};
use uuid::Uuid;

/// Outgoing frame queue capacity per pooled profile connection.
const OUTBOUND_QUEUE_CAPACITY: usize = 64;

/// Discovered live Chrome profile endpoint returned by a [`ProfileBackend`].
///
/// The custom `Debug` implementation redacts `auth_secret`.
#[derive(Clone)]
pub struct DiscoveredProfile {
    pub summary: ProfileSummary,
    pub instance_id: InstanceId,
    pub ipc_address: String,
    pub auth_secret: String,
    pub pid: u32,
    pub protocol_min: u32,
    pub protocol_max: u32,
    pub started_at_ms: u64,
    pub descriptor_path: PathBuf,
}

impl fmt::Debug for DiscoveredProfile {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DiscoveredProfile")
            .field("summary", &self.summary)
            .field("instance_id", &self.instance_id)
            .field("ipc_address", &self.ipc_address)
            .field("auth_secret", &"<redacted>")
            .field("pid", &self.pid)
            .field("protocol_min", &self.protocol_min)
            .field("protocol_max", &self.protocol_max)
            .field("started_at_ms", &self.started_at_ms)
            .field("descriptor_path", &self.descriptor_path)
            .finish()
    }
}

impl DiscoveredProfile {
    /// Construct a [`DiscoveredProfile`] from an [`agy_ipc::LiveProfile`].
    #[must_use]
    pub fn from_live(entry: LiveProfile, is_default: bool) -> Self {
        let desc = entry.descriptor;
        Self {
            summary: ProfileSummary {
                profile_id: desc.profile_id,
                browser_session_id: desc.browser_session_id,
                host_generation: desc.host_generation,
                profile_label: desc.profile_label,
                browser_name: desc.browser_name,
                extension_version: desc.extension_version,
                connected: true,
                is_default,
            },
            instance_id: desc.instance_id,
            ipc_address: desc.ipc_address,
            auth_secret: desc.auth_secret,
            pid: desc.pid,
            protocol_min: desc.protocol_min,
            protocol_max: desc.protocol_max,
            started_at_ms: desc.started_at_ms,
            descriptor_path: entry.descriptor_path,
        }
    }

    /// Convert into an [`agy_ipc::LiveProfile`] for canonical selection via [`agy_ipc::select_profile`].
    #[must_use]
    pub fn to_live_profile(&self) -> LiveProfile {
        LiveProfile {
            descriptor: InstanceDescriptor {
                instance_id: self.instance_id.clone(),
                profile_id: self.summary.profile_id.clone(),
                browser_session_id: self.summary.browser_session_id.clone(),
                host_generation: self.summary.host_generation.clone(),
                profile_label: self.summary.profile_label.clone(),
                browser_name: self.summary.browser_name.clone(),
                extension_version: self.summary.extension_version.clone(),
                pid: self.pid,
                ipc_address: self.ipc_address.clone(),
                auth_secret: self.auth_secret.clone(),
                protocol_min: self.protocol_min,
                protocol_max: self.protocol_max,
                started_at_ms: self.started_at_ms,
            },
            descriptor_path: self.descriptor_path.clone(),
        }
    }

    /// Construct a default-bounded [`DiscoveredProfile`] using protocol v1 constants.
    #[must_use]
    pub fn with_defaults(
        summary: ProfileSummary,
        instance_id: InstanceId,
        ipc_address: String,
        auth_secret: String,
        pid: u32,
        started_at_ms: u64,
    ) -> Self {
        Self {
            summary,
            instance_id,
            ipc_address,
            auth_secret,
            pid,
            protocol_min: PROTOCOL_VERSION_MIN,
            protocol_max: PROTOCOL_VERSION_MAX,
            started_at_ms,
            descriptor_path: PathBuf::new(),
        }
    }
}

/// Boxed bidirectional async stream representing an authenticated IPC session.
pub type ProfileStream = Box<dyn AsyncIpcStream>;

/// Supertrait for async IPC streams usable inside [`ClientPool`].
pub trait AsyncIpcStream: AsyncRead + AsyncWrite + Unpin + Send + 'static {}

impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> AsyncIpcStream for T {}

/// Authenticated IPC stream plus rotated resume credentials returned from handshake.
pub struct HandshakeOutput {
    pub stream: ProfileStream,
    pub resumed_sessions: Vec<ResumedSessionInfo>,
}

/// Abstraction over profile discovery, selection, and authenticated IPC connection setup.
///
/// The default production backend delegates directly to `agy-ipc`. Tests can supply
/// an in-memory backend backed by `tokio::io::duplex` streams.
pub trait ProfileBackend: Send + Sync + 'static {
    /// Discover all currently live Chrome profile instances.
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>;

    /// Connect to `profile`, complete the mutual HMAC handshake within `connect_timeout`,
    /// present any stored `resume_claims`, and return the authenticated stream with rotated
    /// resume session credentials.
    fn connect_and_handshake<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>>;
}

/// Result of routing a request through [`ClientPool`].
#[derive(Debug, Clone)]
pub struct CallOutcome {
    pub profile_id: ProfileId,
    pub response: CommandResponse,
}

/// Result of staging local files on a selected Chrome profile's native host.
#[derive(Debug, Clone)]
pub struct StageFilesOutcome {
    pub profile: ProfileSummary,
    pub staged: Vec<StagedFileSummary>,
}

/// Default client metadata sent during IPC handshakes.
pub const MCP_CLIENT_NAME: &str = "agy-mcp";
pub const MCP_CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Maximum number of recently closed `(ProfileId, SessionHandle)` tombstones retained
/// to prevent delayed claim/open responses from resurrecting dead credentials.
const MAX_CLOSED_SESSION_TOMBSTONES: usize = 1024;

/// Maximum number of recently closed `ProfileId` tombstones retained.
const MAX_CLOSED_PROFILE_TOMBSTONES: usize = 256;

#[derive(Default)]
struct ResumeState {
    creds: HashMap<ProfileId, HashMap<SessionHandle, String>>,
    event_seq: u64,
    evicted_closed_seq: u64,
    evicted_profile_closed_seq: u64,
    profile_closed_seq: HashMap<ProfileId, u64>,
    profile_closed_order: VecDeque<(ProfileId, u64)>,
    closed_sessions: HashMap<(ProfileId, SessionHandle), u64>,
    closed_order: VecDeque<((ProfileId, SessionHandle), u64)>,
}

impl ResumeState {
    fn record_session_closed(&mut self, profile_id: &ProfileId, session: &SessionHandle) {
        self.event_seq = self.event_seq.saturating_add(1);
        let seq = self.event_seq;
        if let Some(map) = self.creds.get_mut(profile_id) {
            map.remove(session);
            if map.is_empty() {
                self.creds.remove(profile_id);
            }
        }
        let key = (profile_id.clone(), session.clone());
        self.closed_sessions.insert(key.clone(), seq);
        self.closed_order.push_back((key, seq));
        while self.closed_order.len() > MAX_CLOSED_SESSION_TOMBSTONES {
            if let Some((old_key, old_seq)) = self.closed_order.pop_front()
                && self.closed_sessions.get(&old_key) == Some(&old_seq)
            {
                self.closed_sessions.remove(&old_key);
                self.evicted_closed_seq = self.evicted_closed_seq.max(old_seq);
            }
        }
    }

    fn record_profile_closed(&mut self, profile_id: &ProfileId) {
        self.event_seq = self.event_seq.saturating_add(1);
        let seq = self.event_seq;
        self.creds.remove(profile_id);
        self.profile_closed_seq.insert(profile_id.clone(), seq);
        self.profile_closed_order
            .push_back((profile_id.clone(), seq));
        while self.profile_closed_order.len() > MAX_CLOSED_PROFILE_TOMBSTONES {
            if let Some((old_profile, old_seq)) = self.profile_closed_order.pop_front()
                && self.profile_closed_seq.get(&old_profile) == Some(&old_seq)
            {
                self.profile_closed_seq.remove(&old_profile);
                self.evicted_profile_closed_seq = self.evicted_profile_closed_seq.max(old_seq);
            }
        }
    }

    fn is_closed_since(
        &self,
        profile_id: &ProfileId,
        session: &SessionHandle,
        start_seq: u64,
    ) -> bool {
        if self.evicted_closed_seq > start_seq || self.evicted_profile_closed_seq > start_seq {
            return true;
        }
        if self
            .profile_closed_seq
            .get(profile_id)
            .is_some_and(|&seq| seq > start_seq)
        {
            return true;
        }
        self.closed_sessions
            .get(&(profile_id.clone(), session.clone()))
            .is_some_and(|&seq| seq > start_seq)
    }
}

type ResumeStore = Arc<Mutex<ResumeState>>;

#[derive(Debug, Clone, PartialEq, Eq)]
struct ConnectionEndpoint {
    ipc_address: String,
    host_generation: HostGeneration,
    pid: u32,
}

impl ConnectionEndpoint {
    fn from_profile(profile: &DiscoveredProfile) -> Self {
        Self {
            ipc_address: profile.ipc_address.clone(),
            host_generation: profile.summary.host_generation.clone(),
            pid: profile.pid,
        }
    }
}

/// Lazy multiplexed IPC connection pool maintaining a stable `clientSessionId` and a
/// private per-profile resume credential store (never exposed in MCP tool outputs).
pub struct ClientPool {
    client_session_id: String,
    backend: Arc<dyn ProfileBackend>,
    connections: Arc<Mutex<HashMap<ProfileId, Arc<PooledConnection>>>>,
    connect_locks: Mutex<HashMap<ProfileId, Arc<Mutex<()>>>>,
    resume_store: ResumeStore,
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
            None,
            deadline,
            bounded_deadline,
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
        let bounded_deadline = self
            .default_deadline_ms
            .clamp(1, agy_protocol::MAX_SAFE_INT);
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
    /// shared monotonic `deadline`, returning the pinned [`ProfileSummary`] and opaque staged file
    /// summaries.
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
        if cancel_token.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "request cancelled before file staging",
                false,
                Outcome::NotStarted,
            ));
        }

        let selected = select_live_profile(discovered, profile_id)?.clone();
        if let Some(expected_gen) = expected_host_generation
            && &selected.summary.host_generation != expected_gen
        {
            return Err(ProtocolError::new(
                ErrorCode::IpcDisconnected,
                "host generation changed before file staging; please retry",
                false,
                Outcome::NotStarted,
            ));
        }
        let target_profile_id = selected.summary.profile_id.clone();
        let expected_count = source_paths.len();

        let conn = self
            .get_or_connect(&selected, deadline, total_deadline_ms, &cancel_token)
            .await?;

        let _ = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let req_seq = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        let req_id = format!("req-{req_seq}");

        let envelope = Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: req_id.clone(),
            client_session_id: self.client_session_id.clone(),
            source_paths,
        });

        let result = conn
            .send_tracked(
                req_id,
                None,
                ExpectedReplyKind::StageFiles,
                envelope,
                &self.client_session_id,
                deadline,
                total_deadline_ms,
                cancel_token,
            )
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
        if cancel_token.is_cancelled() {
            return Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "request cancelled before dispatch",
                false,
                Outcome::NotStarted,
            ));
        }

        let selected = select_live_profile(discovered, profile_id)?.clone();
        if let Some(expected_gen) = expected_host_generation
            && &selected.summary.host_generation != expected_gen
        {
            return Err(ProtocolError::new(
                ErrorCode::IpcDisconnected,
                "host generation changed before command dispatch; please retry",
                false,
                Outcome::NotStarted,
            ));
        }
        let target_profile_id = selected.summary.profile_id.clone();

        let conn = self
            .get_or_connect(&selected, deadline, total_deadline_ms, &cancel_token)
            .await?;

        let remaining_ms = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let req_seq = self.next_request_id.fetch_add(1, Ordering::Relaxed);
        let req_id = format!("req-{req_seq}");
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
            .send_tracked(
                req_id,
                session.clone(),
                ExpectedReplyKind::Command,
                envelope,
                &self.client_session_id,
                deadline,
                total_deadline_ms,
                cancel_token,
            )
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
        {
            let guard = self.connections.lock().await;
            if let Some(existing) = guard.get(profile_id)
                && !existing.is_closed()
                && existing.endpoint == expected_endpoint
            {
                return Ok(Arc::clone(existing));
            }
        }

        // Serialize cold connects / reconnects per profile without holding global map lock.
        // Use an owned guard moved into the detached handshake task so cancelling a caller
        // never releases the lock while the handshake is still settling.
        let connect_lock = self.get_connect_lock(profile_id).await;
        let connect_guard = tokio::select! {
            () = cancel_token.cancelled() => {
                return Err(ProtocolError::new(
                    ErrorCode::Cancelled,
                    "request cancelled while waiting to connect",
                    false,
                    Outcome::NotStarted,
                ));
            }
            res = tokio::time::timeout_at(deadline, connect_lock.lock_owned()) => {
                match res {
                    Ok(g) => g,
                    Err(_) => {
                        return Err(ProtocolError::new(
                            ErrorCode::Timeout,
                            format!("IPC connect lock exceeded deadline of {total_deadline_ms} ms"),
                            false,
                            Outcome::NotStarted,
                        ));
                    }
                }
            }
        };

        // Re-check after acquiring per-profile lock; evict stale host-restarted endpoint.
        let stale_to_close = {
            let mut guard = self.connections.lock().await;
            if let Some(existing) = guard.get(profile_id) {
                if !existing.is_closed() && existing.endpoint == expected_endpoint {
                    return Ok(Arc::clone(existing));
                }
                guard.remove(profile_id)
            } else {
                None
            }
        };
        if let Some(stale) = stale_to_close {
            debug!(
                profile = %profile_id,
                old_pid = stale.endpoint.pid,
                new_pid = expected_endpoint.pid,
                "evicting stale pooled IPC connection after host restart or disconnect"
            );
            stale.close();
        }

        let remaining_ms = remaining_deadline_ms(deadline, total_deadline_ms, Outcome::NotStarted)?;
        let (handshake_start_seq, resume_claims) =
            self.snapshot_resume_claims_with_seq(profile_id).await;

        // Run connect + handshake + pool registration inside a detached task owning
        // `connect_guard` and bounded by an internal timeout so:
        // 1. rotated resume credentials commit atomically even if the caller cancels mid-handshake,
        // 2. the new PooledConnection is inserted BEFORE `connect_guard` drops (no duplicate connect race),
        // 3. a hung backend cannot wedge the per-profile lock indefinitely.
        let backend = Arc::clone(&self.backend);
        let profile_owned = profile.clone();
        let client_session_id = self.client_session_id.clone();
        let store_for_task = Arc::clone(&self.resume_store);
        let connections_for_task = Arc::clone(&self.connections);
        let profile_id_for_task = profile_id.clone();
        let claims_for_task = resume_claims.clone();
        let hs_timeout = Duration::from_millis(remaining_ms);
        let hs_task = tokio::spawn(async move {
            let _owned_guard = connect_guard;
            let output = tokio::time::timeout(
                hs_timeout,
                backend.connect_and_handshake(
                    &profile_owned,
                    &client_session_id,
                    claims_for_task.clone(),
                    hs_timeout,
                ),
            )
            .await
            .map_err(|_| {
                ProtocolError::new(
                    ErrorCode::Timeout,
                    format!("IPC connect/handshake exceeded deadline of {total_deadline_ms} ms"),
                    false,
                    Outcome::NotStarted,
                )
            })??;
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
        });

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
            res = tokio::time::timeout_at(deadline, hs_task) => {
                match res {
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
                }
            }
        }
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
        guard.get(profile_id).map_or(0, |conn| {
            conn.tx.max_capacity().saturating_sub(conn.tx.capacity())
        })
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

/// Select a single live profile by delegating directly to [`agy_ipc::select_profile`]
/// so `hostGeneration` tie-breaking, `NO_CONNECTED_PROFILE`, `PROFILE_NOT_FOUND`,
/// `AMBIGUOUS_PROFILE`, and `DUPLICATE_PROFILE_ID` stay strictly consistent across crates.
pub fn select_live_profile<'a>(
    profiles: &'a [DiscoveredProfile],
    requested: Option<&ProfileId>,
) -> Result<&'a DiscoveredProfile, ProtocolError> {
    let live_entries: Vec<LiveProfile> = profiles
        .iter()
        .map(DiscoveredProfile::to_live_profile)
        .collect();
    let selected = select_profile(&live_entries, requested)
        .map_err(|err| err.to_protocol_error(Outcome::NotStarted))?;
    let selected_id = &selected.descriptor.instance_id;
    profiles
        .iter()
        .find(|p| &p.instance_id == selected_id)
        .ok_or_else(|| {
            ProtocolError::new(
                ErrorCode::InternalError,
                "selected instance missing from discovered profile list",
                false,
                Outcome::NotStarted,
            )
        })
}

fn remaining_deadline_ms(
    deadline: Instant,
    total_deadline_ms: u64,
    outcome: Outcome,
) -> Result<u64, ProtocolError> {
    let now = Instant::now();
    if now >= deadline {
        return Err(ProtocolError::new(
            ErrorCode::Timeout,
            format!("command exceeded deadline of {total_deadline_ms} ms"),
            false,
            outcome,
        ));
    }
    let ms = u64::try_from(deadline.saturating_duration_since(now).as_millis())
        .unwrap_or(agy_protocol::MAX_SAFE_INT)
        .clamp(1, agy_protocol::MAX_SAFE_INT);
    Ok(ms)
}

enum PendingReply {
    Command(Box<CommandResponse>),
    StageFiles(Vec<StagedFileSummary>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExpectedReplyKind {
    Command,
    StageFiles,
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

enum OutboundItem {
    Control(Box<Envelope>),
    Tracked {
        req_id: String,
        req: TrackedOutbound,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
        /// Linearizable state: 0 = queued, 1 = sending, 2 = cancelled.
        dispatch_state: Arc<std::sync::atomic::AtomicU8>,
    },
}

async fn apply_resumed_credentials(
    resume_store: &ResumeStore,
    profile_id: &ProfileId,
    sent_claims: &[ResumeCredentialClaim],
    resumed: &[ResumedSessionInfo],
    handshake_start_seq: u64,
) {
    if sent_claims.is_empty() && resumed.is_empty() {
        return;
    }
    let mut store = resume_store.lock().await;
    let allowed_resumed: Vec<&ResumedSessionInfo> = resumed
        .iter()
        .filter(|info| {
            let closed = store.is_closed_since(profile_id, &info.session, handshake_start_seq);
            if closed {
                debug!(
                    profile = %profile_id,
                    session = %info.session,
                    "ignoring rotated credential from handshake for session closed mid-handshake"
                );
            }
            !closed
        })
        .collect();
    let entry = store.creds.entry(profile_id.clone()).or_default();
    // Compare-and-remove: only drop a presented claim if the stored credential still matches
    // the exact value that was presented (never overwrite a newer concurrent rotation).
    for claim in sent_claims {
        let matches_current = entry
            .get(&claim.session)
            .is_some_and(|stored| stored == &claim.resume_credential);
        if matches_current {
            entry.remove(&claim.session);
        }
    }
    // Install rotated credentials only for sessions that were not closed mid-handshake.
    for info in allowed_resumed {
        entry.insert(info.session.clone(), info.resume_credential.clone());
    }
    if entry.is_empty() {
        store.creds.remove(profile_id);
    }
}

struct PooledConnection {
    endpoint: ConnectionEndpoint,
    tx: mpsc::Sender<OutboundItem>,
    pending: Arc<Mutex<PendingMap>>,
    closed: Arc<std::sync::atomic::AtomicBool>,
    shutdown: CancellationToken,
}

impl PooledConnection {
    fn spawn(
        stream: ProfileStream,
        profile_id: ProfileId,
        client_session_id: String,
        endpoint: ConnectionEndpoint,
        resume_store: ResumeStore,
    ) -> Arc<Self> {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::channel::<OutboundItem>(OUTBOUND_QUEUE_CAPACITY);
        let pending: Arc<Mutex<PendingMap>> = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let shutdown = CancellationToken::new();

        // Writer task: serializes outbound envelopes and recomputes remaining deadline_ms
        // immediately before writing RequestEnvelopes.
        let writer_closed = Arc::clone(&closed);
        let writer_shutdown = shutdown.clone();
        let writer_pending = Arc::clone(&pending);
        let writer_profile = profile_id.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = writer_shutdown.cancelled() => break,
                    maybe_item = rx.recv() => {
                        let Some(item) = maybe_item else { break };
                        let env = match item {
                            OutboundItem::Control(env) => *env,
                            OutboundItem::Tracked {
                                req_id,
                                req,
                                deadline,
                                total_deadline_ms,
                                cancel_token,
                                dispatch_state,
                            } => {
                                if cancel_token.is_cancelled() {
                                    let _ = dispatch_state.compare_exchange(
                                        0,
                                        2,
                                        Ordering::AcqRel,
                                        Ordering::Acquire,
                                    );
                                    if let Some(entry) = writer_pending.lock().await.remove(&req_id) {
                                        let _ = entry.tx.send(Err(ProtocolError::new(
                                            ErrorCode::Cancelled,
                                            "request cancelled before write",
                                            false,
                                            Outcome::NotStarted,
                                        )));
                                    }
                                    debug!(
                                        profile = %writer_profile,
                                        request_id = %req_id,
                                        "suppressing cancelled queued request before write"
                                    );
                                    continue;
                                }
                                let rem_ms = match remaining_deadline_ms(
                                    deadline,
                                    total_deadline_ms,
                                    Outcome::NotStarted,
                                ) {
                                    Ok(rem_ms) => rem_ms,
                                    Err(timeout_err) => {
                                        let _ = dispatch_state.compare_exchange(
                                            0,
                                            2,
                                            Ordering::AcqRel,
                                            Ordering::Acquire,
                                        );
                                        if let Some(entry) =
                                            writer_pending.lock().await.remove(&req_id)
                                        {
                                            let _ = entry.tx.send(Err(timeout_err));
                                        }
                                        continue;
                                    }
                                };
                                if dispatch_state
                                    .compare_exchange(0, 1, Ordering::AcqRel, Ordering::Acquire)
                                    .is_err()
                                {
                                    if let Some(entry) = writer_pending.lock().await.remove(&req_id) {
                                        let _ = entry.tx.send(Err(ProtocolError::new(
                                            ErrorCode::Cancelled,
                                            "request cancelled before write",
                                            false,
                                            Outcome::NotStarted,
                                        )));
                                    }
                                    debug!(
                                        profile = %writer_profile,
                                        request_id = %req_id,
                                        "suppressing cancelled queued request before write"
                                    );
                                    continue;
                                }
                                match req {
                                    TrackedOutbound::Request(mut req_env) => {
                                        if let Ok(safe) = SafeU64::new(rem_ms) {
                                            req_env.deadline_ms = safe;
                                        }
                                        Envelope::Request(*req_env)
                                    }
                                    TrackedOutbound::StageFiles(stage_env) => {
                                        Envelope::StageFilesRequest(*stage_env)
                                    }
                                }
                            }
                        };
                        if let Err(err) = write_frame_async(&mut writer, &env, MAX_IPC_FRAME_BYTES).await {
                            warn!(profile = %writer_profile, error = %err, "IPC write failed");
                            break;
                        }
                    }
                }
            }
            writer_closed.store(true, Ordering::Release);
            writer_shutdown.cancel();
            fail_all_pending(
                &writer_pending,
                "IPC connection closed during write",
                Outcome::Unknown,
            )
            .await;
        });

        // Reader task: validates and demultiplexes Response, Event, SessionClosed, Ping, Pong.
        let reader_tx = tx.clone();
        let reader_pending = Arc::clone(&pending);
        let reader_closed = Arc::clone(&closed);
        let reader_shutdown = shutdown.clone();
        let reader_profile = profile_id;
        tokio::spawn(async move {
            loop {
                let frame = tokio::select! {
                    () = reader_shutdown.cancelled() => break,
                    res = read_frame_async::<_, Envelope>(&mut reader, MAX_IPC_FRAME_BYTES) => res,
                };
                let env = match frame {
                    Ok(Some(env)) => env,
                    Ok(None) => {
                        debug!(profile = %reader_profile, "IPC stream reached EOF");
                        break;
                    }
                    Err(err) => {
                        warn!(profile = %reader_profile, error = %err, "IPC read failed");
                        break;
                    }
                };

                if let Err(err) = env.validate_for_transport(TransportDirection::IpcHostToClient) {
                    warn!(
                        profile = %reader_profile,
                        kind = env.kind(),
                        code = %err.code,
                        error = %err.message,
                        "dropping invalid post-handshake envelope from host"
                    );
                    continue;
                }

                match env {
                    Envelope::Response(resp) => {
                        let entry = reader_pending.lock().await.remove(&resp.id);
                        if let Some(entry) = entry {
                            let res = if entry.expected == ExpectedReplyKind::Command {
                                match resp.body {
                                    ResponseBody::Ok { result } => {
                                        Ok(PendingReply::Command(result))
                                    }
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
                        } else {
                            debug!(
                                profile = %reader_profile,
                                request_id = %resp.id,
                                "discarding response with no matching pending waiter"
                            );
                        }
                    }
                    Envelope::StageFilesResponse(resp) => {
                        let entry = reader_pending.lock().await.remove(&resp.id);
                        if let Some(entry) = entry {
                            let res = if entry.expected == ExpectedReplyKind::StageFiles {
                                match resp.body {
                                    StageFilesBody::Ok { staged } => {
                                        Ok(PendingReply::StageFiles(staged))
                                    }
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
                        } else {
                            debug!(
                                profile = %reader_profile,
                                request_id = %resp.id,
                                "discarding stage_files_response with no matching pending waiter"
                            );
                        }
                    }
                    Envelope::Ping(ping) => {
                        let pong = Envelope::Pong(PongEnvelope {
                            v: PROTOCOL_VERSION_MAX,
                            id: ping.id,
                            timestamp_ms: now_safe_ms(),
                        });
                        if reader_tx
                            .try_send(OutboundItem::Control(Box::new(pong)))
                            .is_err()
                        {
                            debug!(profile = %reader_profile, "dropped pong: outbound queue full");
                        }
                    }
                    Envelope::Pong(pong) => {
                        trace!(profile = %reader_profile, id = %pong.id, "received pong");
                    }
                    Envelope::Event(ev) => {
                        debug!(
                            profile = %reader_profile,
                            seq = %ev.seq,
                            "received bridge event"
                        );
                    }
                    Envelope::SessionClosed(closed_ev) => {
                        if closed_ev.client_session_id != client_session_id {
                            debug!(
                                profile = %reader_profile,
                                other_session_id = %closed_ev.client_session_id,
                                "ignoring session_closed for a different clientSessionId"
                            );
                            continue;
                        }
                        warn!(
                            profile = %reader_profile,
                            session = ?closed_ev.session,
                            reason = %closed_ev.reason,
                            "session closed by host"
                        );
                        if let Some(ref closed_sess) = closed_ev.session {
                            resume_store
                                .lock()
                                .await
                                .record_session_closed(&reader_profile, closed_sess);
                            fail_session_pending(
                                &reader_pending,
                                closed_sess,
                                format!("session closed: {}", closed_ev.reason),
                                Outcome::Unknown,
                            )
                            .await;
                        } else {
                            resume_store
                                .lock()
                                .await
                                .record_profile_closed(&reader_profile);
                            fail_all_pending(
                                &reader_pending,
                                format!("session closed: {}", closed_ev.reason),
                                Outcome::Unknown,
                            )
                            .await;
                        }
                    }
                    other => {
                        warn!(
                            profile = %reader_profile,
                            kind = other.kind(),
                            "ignoring unexpected envelope from host"
                        );
                    }
                }
            }
            reader_closed.store(true, Ordering::Release);
            reader_shutdown.cancel();
            fail_all_pending(&reader_pending, "IPC connection closed", Outcome::Unknown).await;
        });

        Arc::new(Self {
            endpoint,
            tx,
            pending,
            closed,
            shutdown,
        })
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire) || self.tx.is_closed()
    }

    fn close(&self) {
        self.closed.store(true, Ordering::Release);
        self.shutdown.cancel();
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_tracked(
        &self,
        req_id: String,
        session: Option<SessionHandle>,
        expected: ExpectedReplyKind,
        envelope: Envelope,
        client_session_id: &str,
        deadline: Instant,
        total_deadline_ms: u64,
        cancel_token: CancellationToken,
    ) -> Result<PendingReply, ProtocolError> {
        let (resp_tx, resp_rx) = oneshot::channel();
        self.pending.lock().await.insert(
            req_id.clone(),
            PendingEntry {
                session,
                expected,
                tx: resp_tx,
            },
        );

        let dispatch_state = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let outbound = match envelope {
            Envelope::Request(req) => OutboundItem::Tracked {
                req_id: req_id.clone(),
                req: TrackedOutbound::Request(Box::new(req)),
                deadline,
                total_deadline_ms,
                cancel_token: cancel_token.clone(),
                dispatch_state: Arc::clone(&dispatch_state),
            },
            Envelope::StageFilesRequest(req) => OutboundItem::Tracked {
                req_id: req_id.clone(),
                req: TrackedOutbound::StageFiles(Box::new(req)),
                deadline,
                total_deadline_ms,
                cancel_token: cancel_token.clone(),
                dispatch_state: Arc::clone(&dispatch_state),
            },
            other => OutboundItem::Control(Box::new(other)),
        };

        let send_res = tokio::select! {
            () = cancel_token.cancelled() => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(&req_id);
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
            Ok(Ok(())) => {}
            Ok(Err(_)) => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(&req_id);
                self.close();
                return Err(ProtocolError::new(
                    ErrorCode::IpcDisconnected,
                    "IPC connection closed before request could be queued",
                    false,
                    Outcome::NotStarted,
                ));
            }
            Err(_) => {
                dispatch_state.store(2, Ordering::Release);
                self.pending.lock().await.remove(&req_id);
                return Err(ProtocolError::new(
                    ErrorCode::Timeout,
                    format!("command queue wait exceeded deadline of {total_deadline_ms} ms"),
                    false,
                    Outcome::NotStarted,
                ));
            }
        }

        tokio::select! {
            res = resp_rx => {
                match res {
                    Ok(inner) => inner,
                    Err(_) => Err(ProtocolError::new(
                        ErrorCode::IpcDisconnected,
                        "IPC connection closed while awaiting response",
                        false,
                        Outcome::Unknown,
                    )),
                }
            }
            () = cancel_token.cancelled() => {
                let prev = dispatch_state.compare_exchange(
                    0,
                    2,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                self.pending.lock().await.remove(&req_id);
                if prev == Ok(0) || prev == Err(2) {
                    Err(ProtocolError::new(
                        ErrorCode::Cancelled,
                        "request cancelled before write",
                        false,
                        Outcome::NotStarted,
                    ))
                } else {
                    let cancel_env = Envelope::Cancel(CancelEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        request_id: req_id,
                        client_session_id: client_session_id.to_owned(),
                        reason: Some("mcp_request_cancelled".to_owned()),
                    });
                    let _ = self.tx.try_send(OutboundItem::Control(Box::new(cancel_env)));
                    Err(ProtocolError::new(
                        ErrorCode::Cancelled,
                        "request cancelled by MCP client",
                        false,
                        Outcome::Unknown,
                    ))
                }
            }
            () = tokio::time::sleep_until(deadline) => {
                let prev = dispatch_state.compare_exchange(
                    0,
                    2,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                );
                self.pending.lock().await.remove(&req_id);
                if prev == Ok(0) || prev == Err(2) {
                    Err(ProtocolError::new(
                        ErrorCode::Timeout,
                        format!("command queue wait exceeded deadline of {total_deadline_ms} ms"),
                        false,
                        Outcome::NotStarted,
                    ))
                } else {
                    let cancel_env = Envelope::Cancel(CancelEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        request_id: req_id,
                        client_session_id: client_session_id.to_owned(),
                        reason: Some("deadline_exceeded".to_owned()),
                    });
                    let _ = self.tx.try_send(OutboundItem::Control(Box::new(cancel_env)));
                    Err(ProtocolError::new(
                        ErrorCode::Timeout,
                        format!("command exceeded deadline of {total_deadline_ms} ms"),
                        false,
                        Outcome::Unknown,
                    ))
                }
            }
        }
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

fn now_safe_ms() -> SafeU64 {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| {
        u64::try_from(d.as_millis()).unwrap_or(agy_protocol::MAX_SAFE_INT)
    });
    SafeU64::new(ms.min(agy_protocol::MAX_SAFE_INT)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::LeaseGeneration;

    #[tokio::test]
    async fn apply_resumed_credentials_skips_session_closed_mid_handshake() {
        let profile = ProfileId::new("prof_hs").unwrap();
        let kept_sess = SessionHandle::new("sess_keep").unwrap();
        let closed_sess = SessionHandle::new("sess_closed").unwrap();
        let old_kept = "1".repeat(64);
        let new_kept = "2".repeat(64);
        let old_closed = "3".repeat(64);
        let new_closed = "4".repeat(64);

        let store = Arc::new(Mutex::new(ResumeState::default()));
        {
            let mut guard = store.lock().await;
            let map = guard.creds.entry(profile.clone()).or_default();
            map.insert(kept_sess.clone(), old_kept.clone());
            map.insert(closed_sess.clone(), old_closed.clone());
        }

        let handshake_start_seq = store.lock().await.event_seq;
        // Close `closed_sess` while handshake is in flight.
        store
            .lock()
            .await
            .record_session_closed(&profile, &closed_sess);

        let sent_claims = vec![
            ResumeCredentialClaim {
                session: kept_sess.clone(),
                resume_credential: old_kept,
            },
            ResumeCredentialClaim {
                session: closed_sess.clone(),
                resume_credential: old_closed,
            },
        ];
        let resumed = vec![
            ResumedSessionInfo {
                session: kept_sess.clone(),
                lease_generation: LeaseGeneration::from_u64(2),
                resume_credential: new_kept.clone(),
            },
            ResumedSessionInfo {
                session: closed_sess.clone(),
                lease_generation: LeaseGeneration::from_u64(2),
                resume_credential: new_closed,
            },
        ];

        apply_resumed_credentials(
            &store,
            &profile,
            &sent_claims,
            &resumed,
            handshake_start_seq,
        )
        .await;

        let guard = store.lock().await;
        let map = guard
            .creds
            .get(&profile)
            .expect("profile entry should remain");
        assert_eq!(map.get(&kept_sess), Some(&new_kept));
        assert!(
            !map.contains_key(&closed_sess),
            "credential for session closed mid-handshake must not be reinstalled"
        );
    }

    #[test]
    fn resume_state_bounds_profile_closed_tombstones_with_watermark() {
        let mut state = ResumeState::default();
        let target_profile = ProfileId::new("prof_0").unwrap();
        let sess = SessionHandle::new("sess_0").unwrap();
        let start_seq = state.event_seq;

        state.record_profile_closed(&target_profile);
        for i in 1..=(MAX_CLOSED_PROFILE_TOMBSTONES + 10) {
            let p = ProfileId::new(format!("prof_{i}")).unwrap();
            state.record_profile_closed(&p);
        }

        assert!(state.profile_closed_seq.len() <= MAX_CLOSED_PROFILE_TOMBSTONES);
        assert!(state.evicted_profile_closed_seq > start_seq);
        assert!(state.is_closed_since(&target_profile, &sess, start_seq));
    }
}
