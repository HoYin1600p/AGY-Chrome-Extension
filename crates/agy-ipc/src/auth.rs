//! Mutual HMAC-SHA256 authentication and IPC handshake routines.

use crate::error::IpcError;
use agy_protocol::{
    AuthChallengeEnvelope, AuthErrorCode, AuthErrorEnvelope, AuthResponseEnvelope,
    BrowserSessionId, ConnectionId, Envelope, ErrorCode, HelloAckEnvelope, HelloEnvelope,
    HostGeneration, InstanceId, MAX_IPC_FRAME_BYTES, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN,
    ProfileId, ResumeCredentialClaim, ResumedSessionInfo, TransportDirection, is_valid_hex64,
    read_frame_async, write_frame_async,
};
use hmac::{Hmac, Mac};
use rand::TryRngCore;
use rand::rngs::OsRng;
use sha2::Sha256;
use std::future::Future;
use std::sync::atomic::{AtomicBool, Ordering};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncRead, AsyncWrite};

type HmacSha256 = Hmac<Sha256>;

/// Transcript domain separator for IPC mutual authentication proofs.
pub const AUTH_TRANSCRIPT_PREFIX: &str = "agy-chrome-auth-v1";

/// Generate a cryptographically secure 256-bit secret encoded as 64 lowercase hex chars.
#[must_use]
pub fn generate_secret_hex64() -> String {
    let mut bytes = [0u8; 32];
    OsRng
        .try_fill_bytes(&mut bytes)
        .expect("OS CSPRNG unavailable");
    hex::encode(bytes)
}

/// Generate a cryptographically secure 16-char lowercase hex instance identifier.
#[must_use]
pub fn generate_instance_hex16() -> String {
    let mut bytes = [0u8; 8];
    OsRng
        .try_fill_bytes(&mut bytes)
        .expect("OS CSPRNG unavailable");
    hex::encode(bytes)
}

fn decode_secret_bytes(secret_hex: &str) -> Result<[u8; 32], IpcError> {
    if !is_valid_hex64(secret_hex) {
        return Err(IpcError::AuthFailed(
            "shared secret must be 64 lowercase hexadecimal characters".to_owned(),
        ));
    }
    let mut key = [0u8; 32];
    hex::decode_to_slice(secret_hex, &mut key)
        .map_err(|_| IpcError::AuthFailed("shared secret is not valid hex".to_owned()))?;
    Ok(key)
}

fn compute_auth_proof_bytes(
    secret_hex: &str,
    role: &str,
    connection_id: &str,
    client_nonce: &str,
    server_nonce: &str,
) -> Result<[u8; 32], IpcError> {
    if role.is_empty()
        || connection_id.is_empty()
        || client_nonce.is_empty()
        || server_nonce.is_empty()
    {
        return Err(IpcError::AuthFailed(
            "auth transcript fields must be non-empty".to_owned(),
        ));
    }
    if role.contains('\0')
        || connection_id.contains('\0')
        || client_nonce.contains('\0')
        || server_nonce.contains('\0')
    {
        return Err(IpcError::AuthFailed(
            "auth transcript fields must not contain NUL bytes".to_owned(),
        ));
    }
    let key = decode_secret_bytes(secret_hex)?;
    let mut mac = HmacSha256::new_from_slice(&key)
        .map_err(|_| IpcError::AuthFailed("invalid HMAC key length".to_owned()))?;
    mac.update(AUTH_TRANSCRIPT_PREFIX.as_bytes());
    mac.update(b"\0");
    mac.update(role.as_bytes());
    mac.update(b"\0");
    mac.update(connection_id.as_bytes());
    mac.update(b"\0");
    mac.update(client_nonce.as_bytes());
    mac.update(b"\0");
    mac.update(server_nonce.as_bytes());
    let tag = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&tag);
    Ok(out)
}

/// Compute the 64-char lowercase hex HMAC-SHA256 authentication proof for the exact transcript
/// `"agy-chrome-auth-v1\0{role}\0{connection_id}\0{client_nonce}\0{server_nonce}"`.
pub fn compute_auth_proof(
    secret_hex: &str,
    role: &str,
    connection_id: &str,
    client_nonce: &str,
    server_nonce: &str,
) -> Result<String, IpcError> {
    let tag =
        compute_auth_proof_bytes(secret_hex, role, connection_id, client_nonce, server_nonce)?;
    Ok(hex::encode(tag))
}

/// Verify a candidate 64-char lowercase hex HMAC-SHA256 proof in constant time.
#[must_use]
pub fn verify_auth_proof(
    secret_hex: &str,
    role: &str,
    connection_id: &str,
    client_nonce: &str,
    server_nonce: &str,
    candidate_hex: &str,
) -> bool {
    if !is_valid_hex64(candidate_hex) {
        return false;
    }
    let Ok(expected) =
        compute_auth_proof_bytes(secret_hex, role, connection_id, client_nonce, server_nonce)
    else {
        return false;
    };
    let mut candidate = [0u8; 32];
    if hex::decode_to_slice(candidate_hex, &mut candidate).is_err() {
        return false;
    }
    expected.ct_eq(&candidate).into()
}

/// Server identity advertised inside `hello_ack` after mutual authentication succeeds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerIdentity {
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    pub instance_id: InstanceId,
    pub staging_root: Option<String>,
    pub capabilities: Vec<String>,
}

/// Result returned to an IPC client after completing mutual authentication.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientHandshakeResult {
    pub connection_id: ConnectionId,
    pub negotiated_version: u32,
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    pub instance_id: InstanceId,
    pub staging_root: Option<String>,
    pub resumed_sessions: Vec<ResumedSessionInfo>,
    pub capabilities: Vec<String>,
}

/// Result returned to an IPC server after authenticating a client connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerHandshakeResult {
    pub connection_id: ConnectionId,
    pub negotiated_version: u32,
    pub client_name: String,
    pub client_version: String,
    pub client_session_id: String,
    pub capabilities: Vec<String>,
    pub resumed_sessions: Vec<ResumedSessionInfo>,
}

fn auth_error_to_ipc(err: &AuthErrorEnvelope) -> IpcError {
    match err.code {
        AuthErrorCode::ProtocolVersionMismatch => {
            IpcError::ProtocolVersionMismatch(err.message.clone())
        }
        AuthErrorCode::AuthFailed => IpcError::AuthFailed(err.message.clone()),
    }
}

async fn send_auth_error<S: AsyncWrite + Unpin>(
    stream: &mut S,
    code: AuthErrorCode,
    message: impl Into<String>,
) {
    let env = Envelope::AuthError(AuthErrorEnvelope {
        v: PROTOCOL_VERSION_MAX,
        code,
        message: message.into(),
    });
    if env
        .validate_for_transport(TransportDirection::IpcHostToClient)
        .is_ok()
    {
        let _ = write_frame_async(stream, &env, MAX_IPC_FRAME_BYTES).await;
    }
}

/// Execute the client side of the mutually authenticated IPC handshake.
///
/// Verifies `serverProof` **before** sending `auth_response` so `resume_claims` are
/// never disclosed to an unauthenticated peer.
pub async fn perform_client_handshake<S>(
    stream: &mut S,
    auth_secret: &str,
    client_name: &str,
    client_version: &str,
    client_session_id: &str,
    resume_claims: Vec<ResumeCredentialClaim>,
) -> Result<ClientHandshakeResult, IpcError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    perform_client_handshake_with_progress(
        stream,
        auth_secret,
        client_name,
        client_version,
        client_session_id,
        resume_claims,
        None,
    )
    .await
}

/// Execute the client side of the mutually authenticated IPC handshake, setting
/// `credentials_sent` to record **attempted** credential presentation immediately
/// before writing an `auth_response` carrying non-empty `resume_credentials` (so
/// an uncertain partial write counts conservatively as presented).
///
/// Verifies `serverProof` **before** setting `credentials_sent` or sending
/// `auth_response` so `resume_claims` are never disclosed to an unauthenticated peer.
pub async fn perform_client_handshake_with_progress<S>(
    stream: &mut S,
    auth_secret: &str,
    client_name: &str,
    client_version: &str,
    client_session_id: &str,
    resume_claims: Vec<ResumeCredentialClaim>,
    credentials_sent: Option<&AtomicBool>,
) -> Result<ClientHandshakeResult, IpcError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if client_session_id.trim().is_empty() {
        return Err(IpcError::InvalidParams(
            "client_session_id must not be empty".to_owned(),
        ));
    }
    let _ = decode_secret_bytes(auth_secret)?;

    let client_nonce = generate_secret_hex64();
    let hello = Envelope::Hello(HelloEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_name: client_name.to_owned(),
        client_version: client_version.to_owned(),
        min_protocol_version: PROTOCOL_VERSION_MIN,
        max_protocol_version: PROTOCOL_VERSION_MAX,
        client_nonce: client_nonce.clone(),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: Vec::new(),
    });
    hello
        .validate_for_transport(TransportDirection::IpcClientToHost)
        .map_err(|e| IpcError::InvalidParams(e.message))?;
    write_frame_async(stream, &hello, MAX_IPC_FRAME_BYTES).await?;

    let challenge_env: Envelope = read_frame_async(stream, MAX_IPC_FRAME_BYTES)
        .await?
        .ok_or_else(|| {
            IpcError::Disconnected("peer closed stream before auth_challenge".to_owned())
        })?;
    challenge_env
        .validate_for_transport(TransportDirection::IpcHostToClient)
        .map_err(|e| match e.code {
            ErrorCode::ProtocolVersionMismatch => IpcError::ProtocolVersionMismatch(e.message),
            _ => IpcError::InvalidParams(e.message),
        })?;

    let challenge = match challenge_env {
        Envelope::AuthChallenge(ch) => ch,
        Envelope::AuthError(err) => return Err(auth_error_to_ipc(&err)),
        other => {
            return Err(IpcError::InvalidParams(format!(
                "expected auth_challenge during handshake, got {}",
                other.kind()
            )));
        }
    };

    // Verify server proof BEFORE sending auth_response or any resume credentials.
    if !verify_auth_proof(
        auth_secret,
        "server",
        challenge.connection_id.as_str(),
        &client_nonce,
        &challenge.server_nonce,
        &challenge.server_proof,
    ) {
        return Err(IpcError::AuthFailed(
            "serverProof verification failed".to_owned(),
        ));
    }

    let client_proof = compute_auth_proof(
        auth_secret,
        "client",
        challenge.connection_id.as_str(),
        &client_nonce,
        &challenge.server_nonce,
    )?;

    let resume_credentials = if resume_claims.is_empty() {
        None
    } else {
        Some(resume_claims)
    };
    let has_resume_credentials = resume_credentials.is_some();

    let auth_response = Envelope::AuthResponse(AuthResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        connection_id: challenge.connection_id.clone(),
        client_session_id: client_session_id.to_owned(),
        client_proof,
        resume_credentials,
    });
    auth_response
        .validate_for_transport(TransportDirection::IpcClientToHost)
        .map_err(|e| IpcError::InvalidParams(e.message))?;
    if has_resume_credentials && let Some(flag) = credentials_sent {
        flag.store(true, Ordering::Release);
    }
    write_frame_async(stream, &auth_response, MAX_IPC_FRAME_BYTES).await?;

    let ack_env: Envelope = read_frame_async(stream, MAX_IPC_FRAME_BYTES)
        .await?
        .ok_or_else(|| IpcError::Disconnected("peer closed stream before hello_ack".to_owned()))?;
    ack_env
        .validate_for_transport(TransportDirection::IpcHostToClient)
        .map_err(|e| match e.code {
            ErrorCode::ProtocolVersionMismatch => IpcError::ProtocolVersionMismatch(e.message),
            _ => IpcError::InvalidParams(e.message),
        })?;

    match ack_env {
        Envelope::HelloAck(ack) => {
            if ack.connection_id != challenge.connection_id {
                return Err(IpcError::AuthFailed(
                    "hello_ack connectionId did not match auth_challenge".to_owned(),
                ));
            }
            Ok(ClientHandshakeResult {
                connection_id: ack.connection_id,
                negotiated_version: ack.negotiated_version,
                profile_id: ack.profile_id,
                browser_session_id: ack.browser_session_id,
                host_generation: ack.host_generation,
                instance_id: ack.instance_id,
                staging_root: ack.staging_root,
                resumed_sessions: ack.resumed_sessions,
                capabilities: ack.capabilities,
            })
        }
        Envelope::AuthError(err) => Err(auth_error_to_ipc(&err)),
        other => Err(IpcError::InvalidParams(format!(
            "expected hello_ack during handshake, got {}",
            other.kind()
        ))),
    }
}

/// Execute the server side of the mutually authenticated IPC handshake.
///
/// Only invokes `on_resume` when `auth_response.resumeCredentials` is present and non-empty
/// and after `clientProof` has been verified in constant time.
pub async fn perform_server_handshake<S, F, Fut>(
    stream: &mut S,
    auth_secret: &str,
    identity: &ServerIdentity,
    on_resume: F,
) -> Result<ServerHandshakeResult, IpcError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(ConnectionId, String, Vec<ResumeCredentialClaim>) -> Fut,
    Fut: Future<Output = Vec<ResumedSessionInfo>>,
{
    perform_server_handshake_fallible(
        stream,
        auth_secret,
        identity,
        |conn_id, client_session_id, claims| async move {
            Ok(on_resume(conn_id, client_session_id, claims).await)
        },
    )
    .await
}

/// Execute the server side of the mutually authenticated IPC handshake with a fallible
/// resume callback.
///
/// When `on_resume` returns `Err(err)`, the handshake is aborted before writing `hello_ack`
/// and `Err(err)` is returned so transport or timeout failures are never disguised as an
/// empty `resumedSessions` list.
pub async fn perform_server_handshake_fallible<S, F, Fut>(
    stream: &mut S,
    auth_secret: &str,
    identity: &ServerIdentity,
    on_resume: F,
) -> Result<ServerHandshakeResult, IpcError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    F: FnOnce(ConnectionId, String, Vec<ResumeCredentialClaim>) -> Fut,
    Fut: Future<Output = Result<Vec<ResumedSessionInfo>, IpcError>>,
{
    let _ = decode_secret_bytes(auth_secret)?;

    let hello_env: Envelope = read_frame_async(stream, MAX_IPC_FRAME_BYTES)
        .await?
        .ok_or_else(|| IpcError::Disconnected("client closed stream before hello".to_owned()))?;

    if let Err(err) = hello_env.validate_for_transport(TransportDirection::IpcClientToHost) {
        if err.code == ErrorCode::ProtocolVersionMismatch {
            send_auth_error(stream, AuthErrorCode::ProtocolVersionMismatch, &err.message).await;
            return Err(IpcError::ProtocolVersionMismatch(err.message));
        }
        return Err(IpcError::InvalidParams(err.message));
    }

    let hello = match hello_env {
        Envelope::Hello(h) => h,
        other => {
            return Err(IpcError::InvalidParams(format!(
                "expected hello during handshake, got {}",
                other.kind()
            )));
        }
    };

    if hello.min_protocol_version > hello.max_protocol_version
        || hello.min_protocol_version > PROTOCOL_VERSION_MAX
        || hello.max_protocol_version < PROTOCOL_VERSION_MIN
    {
        let msg = format!(
            "client protocol range [{}, {}] does not overlap server range [{PROTOCOL_VERSION_MIN}, {PROTOCOL_VERSION_MAX}]",
            hello.min_protocol_version, hello.max_protocol_version
        );
        send_auth_error(stream, AuthErrorCode::ProtocolVersionMismatch, &msg).await;
        return Err(IpcError::ProtocolVersionMismatch(msg));
    }

    let negotiated_version = hello.max_protocol_version.min(PROTOCOL_VERSION_MAX);
    let connection_id = ConnectionId::generate();
    let server_nonce = generate_secret_hex64();
    let server_proof = compute_auth_proof(
        auth_secret,
        "server",
        connection_id.as_str(),
        &hello.client_nonce,
        &server_nonce,
    )?;

    let challenge = Envelope::AuthChallenge(AuthChallengeEnvelope {
        v: negotiated_version,
        connection_id: connection_id.clone(),
        server_nonce: server_nonce.clone(),
        server_proof,
    });
    challenge
        .validate_for_transport(TransportDirection::IpcHostToClient)
        .map_err(|e| IpcError::InvalidParams(e.message))?;
    write_frame_async(stream, &challenge, MAX_IPC_FRAME_BYTES).await?;

    let resp_env: Envelope = read_frame_async(stream, MAX_IPC_FRAME_BYTES)
        .await?
        .ok_or_else(|| {
            IpcError::Disconnected("client closed stream before auth_response".to_owned())
        })?;
    resp_env
        .validate_for_transport(TransportDirection::IpcClientToHost)
        .map_err(|e| IpcError::InvalidParams(e.message))?;

    let resp = match resp_env {
        Envelope::AuthResponse(r) => r,
        other => {
            return Err(IpcError::InvalidParams(format!(
                "expected auth_response during handshake, got {}",
                other.kind()
            )));
        }
    };

    if resp.connection_id != connection_id {
        let msg = "auth_response connectionId mismatch";
        send_auth_error(stream, AuthErrorCode::AuthFailed, msg).await;
        return Err(IpcError::AuthFailed(msg.to_owned()));
    }
    if resp.client_session_id.trim().is_empty() {
        let msg = "auth_response clientSessionId must not be empty";
        send_auth_error(stream, AuthErrorCode::AuthFailed, msg).await;
        return Err(IpcError::AuthFailed(msg.to_owned()));
    }
    if !verify_auth_proof(
        auth_secret,
        "client",
        connection_id.as_str(),
        &hello.client_nonce,
        &server_nonce,
        &resp.client_proof,
    ) {
        let msg = "clientProof verification failed";
        send_auth_error(stream, AuthErrorCode::AuthFailed, msg).await;
        return Err(IpcError::AuthFailed(msg.to_owned()));
    }

    let resumed_sessions = match resp.resume_credentials {
        Some(claims) if !claims.is_empty() => {
            on_resume(
                connection_id.clone(),
                resp.client_session_id.clone(),
                claims,
            )
            .await?
        }
        _ => Vec::new(),
    };

    let ack = Envelope::HelloAck(HelloAckEnvelope {
        v: negotiated_version,
        negotiated_version,
        connection_id: connection_id.clone(),
        profile_id: identity.profile_id.clone(),
        browser_session_id: identity.browser_session_id.clone(),
        host_generation: identity.host_generation.clone(),
        instance_id: identity.instance_id.clone(),
        staging_root: identity.staging_root.clone(),
        resumed_sessions: resumed_sessions.clone(),
        capabilities: identity.capabilities.clone(),
    });
    ack.validate_for_transport(TransportDirection::IpcHostToClient)
        .map_err(|e| IpcError::InvalidParams(e.message))?;
    write_frame_async(stream, &ack, MAX_IPC_FRAME_BYTES).await?;

    Ok(ServerHandshakeResult {
        connection_id,
        negotiated_version,
        client_name: hello.client_name,
        client_version: hello.client_version,
        client_session_id: resp.client_session_id,
        capabilities: hello.capabilities,
        resumed_sessions,
    })
}
