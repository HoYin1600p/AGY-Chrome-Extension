//! Shared profile, stream, backend, and deadline types for [`super::ClientPool`].

use agy_ipc::{InstanceDescriptor, LiveProfile, select_profile};
use agy_protocol::{
    CommandResponse, ErrorCode, HostGeneration, InstanceId, Outcome, PROTOCOL_VERSION_MAX,
    PROTOCOL_VERSION_MIN, ProfileId, ProfileSummary, ProtocolError, ResumeCredentialClaim,
    ResumedSessionInfo, SafeU64, StagedFileSummary,
};
use std::fmt;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::Instant;

/// Default client metadata sent during IPC handshakes.
pub const MCP_CLIENT_NAME: &str = "agy-mcp";
pub const MCP_CLIENT_VERSION: &str = env!("CARGO_PKG_VERSION");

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

/// Supertrait for async IPC streams usable inside [`super::ClientPool`].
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

    /// Connect to `profile`, complete the mutual HMAC handshake within `connect_timeout`,
    /// and record via `credentials_sent` whether non-empty `resume_claims` were attempted
    /// against an authenticated peer (set immediately before writing `auth_response` so an
    /// uncertain partial write counts conservatively as presented).
    ///
    /// The default implementation leaves `credentials_sent` as `false` and delegates to
    /// [`Self::connect_and_handshake`], so backends that fail after attempting credential
    /// presentation must override this method to set `credentials_sent`.
    fn connect_and_handshake_with_progress<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
        _credentials_sent: Arc<AtomicBool>,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        self.connect_and_handshake(profile, client_session_id, resume_claims, connect_timeout)
    }
}

/// Result of routing a request through [`super::ClientPool`].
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ConnectionEndpoint {
    pub ipc_address: String,
    pub host_generation: HostGeneration,
    pub pid: u32,
}

impl ConnectionEndpoint {
    pub(super) fn from_profile(profile: &DiscoveredProfile) -> Self {
        Self {
            ipc_address: profile.ipc_address.clone(),
            host_generation: profile.summary.host_generation.clone(),
            pid: profile.pid,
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

pub(super) fn remaining_deadline_ms(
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

pub(super) fn now_safe_ms() -> SafeU64 {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| {
        u64::try_from(d.as_millis()).unwrap_or(agy_protocol::MAX_SAFE_INT)
    });
    SafeU64::new(ms.min(agy_protocol::MAX_SAFE_INT)).unwrap_or_default()
}
