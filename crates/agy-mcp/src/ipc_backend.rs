//! Production [`ProfileBackend`] backed by `agy-ipc` OS-private discovery and mutual HMAC.

use crate::client_pool::{
    DiscoveredProfile, HandshakeOutput, MCP_CLIENT_NAME, MCP_CLIENT_VERSION, ProfileBackend,
    ProfileStream,
};
use agy_ipc::{
    IpcStream, LiveProfile, candidate_runtime_dirs, discover_profiles,
    perform_client_handshake_with_progress, select_profile,
};
use agy_protocol::{ErrorCode, Outcome, ProfileId, ProtocolError, ResumeCredentialClaim};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::Duration;

/// Production profile backend discovering live hosts across OS-private runtime directories.
#[derive(Debug, Clone)]
pub struct AgyIpcBackend {
    runtime_dirs: Option<Vec<PathBuf>>,
}

impl Default for AgyIpcBackend {
    fn default() -> Self {
        Self::new()
    }
}

impl AgyIpcBackend {
    /// Use the platform's default candidate runtime directories from `agy_ipc::candidate_runtime_dirs`.
    #[must_use]
    pub fn new() -> Self {
        Self { runtime_dirs: None }
    }

    /// Override the runtime directories scanned during profile discovery (useful for isolated tests).
    #[must_use]
    pub fn with_runtime_dirs(runtime_dirs: Vec<PathBuf>) -> Self {
        Self {
            runtime_dirs: Some(runtime_dirs),
        }
    }

    fn dirs(&self) -> Vec<PathBuf> {
        self.runtime_dirs
            .clone()
            .unwrap_or_else(candidate_runtime_dirs)
    }

    /// Discover live profiles and apply [`agy_ipc::select_profile`], preserving `NO_CONNECTED_PROFILE`,
    /// `PROFILE_NOT_FOUND`, `AMBIGUOUS_PROFILE`, and `DUPLICATE_PROFILE_ID`.
    pub async fn discover_and_select(
        &self,
        requested: Option<&ProfileId>,
    ) -> Result<(Vec<LiveProfile>, LiveProfile), ProtocolError> {
        let live = discover_profiles(&self.dirs()).await;
        let selected = select_profile(&live, requested)
            .map_err(|err| err.to_protocol_error(Outcome::NotStarted))?
            .clone();
        Ok((live, selected))
    }
}

impl ProfileBackend for AgyIpcBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        Box::pin(async move {
            let dirs = self.dirs();
            let live = discover_profiles(&dirs).await;
            let is_single = live.len() == 1;
            let profiles = live
                .into_iter()
                .map(|entry| DiscoveredProfile::from_live(entry, is_single))
                .collect();
            Ok(profiles)
        })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        self.connect_and_handshake_with_progress(
            profile,
            client_session_id,
            resume_claims,
            connect_timeout,
            Arc::new(AtomicBool::new(false)),
        )
    }

    fn connect_and_handshake_with_progress<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
        credentials_sent: Arc<AtomicBool>,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        Box::pin(async move {
            let mut stream = IpcStream::connect_with_timeout(
                &profile.ipc_address,
                Some(profile.pid),
                connect_timeout,
            )
            .await
            .map_err(|err| err.to_protocol_error(Outcome::NotStarted))?;

            let handshake = perform_client_handshake_with_progress(
                &mut stream,
                &profile.auth_secret,
                MCP_CLIENT_NAME,
                MCP_CLIENT_VERSION,
                client_session_id,
                resume_claims,
                Some(&credentials_sent),
            )
            .await
            .map_err(|err| err.to_protocol_error(Outcome::NotStarted))?;

            if handshake.profile_id != profile.summary.profile_id
                || handshake.host_generation != profile.summary.host_generation
            {
                return Err(ProtocolError::new(
                    ErrorCode::IpcDisconnected,
                    format!(
                        "connected host identity changed during handshake (expected {} gen {}, got {} gen {})",
                        profile.summary.profile_id,
                        profile.summary.host_generation,
                        handshake.profile_id,
                        handshake.host_generation
                    ),
                    true,
                    Outcome::NotStarted,
                ));
            }

            Ok(HandshakeOutput {
                stream: Box::new(stream) as ProfileStream,
                resumed_sessions: handshake.resumed_sessions,
            })
        })
    }
}
