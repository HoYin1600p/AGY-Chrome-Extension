//! Tagged wire envelopes and asynchronous bridge events.
//!
//! Every variant embeds `v: u32` directly alongside the internal `kind` tag so
//! schemas avoid `serde(flatten)` and remain strictly compatible with JSON
//! Schema Draft 2020-12, Ajv standalone compilation, and TypeScript codegen.
//! `deny_unknown_fields` is enforced on every variant struct and nested tagged enum.

use crate::commands::{
    ApprovalContinuation, ApprovalSummary, CommandRequest, CommandResponse, DialogInfo, RefTarget,
    StagedFileEntry, StagedFileSummary,
};
use crate::errors::{AuthErrorCode, ErrorCode, Outcome, ProtocolError};
#[cfg(feature = "schema-gen")]
use crate::ids::HEX64_PATTERN;
use crate::ids::{
    AttachmentGeneration, BrowserSessionId, ConnectionId, DialogGeneration, HostGeneration,
    InstanceId, LeaseGeneration, ProfileId, SafeU64, SequenceNumber, SessionHandle, StagingId,
    deserialize_hex64,
};
use crate::limits::{MAX_UPLOAD_FILES_PER_REQUEST, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN};
use crate::settings::Settings;
use serde::{Deserialize, Deserializer, Serialize};
use std::collections::HashSet;

fn deserialize_negotiated_version<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<u32, D::Error> {
    let v = u32::deserialize(deserializer)?;
    if !(PROTOCOL_VERSION_MIN..=PROTOCOL_VERSION_MAX).contains(&v) {
        return Err(serde::de::Error::custom(format!(
            "negotiatedVersion {v} outside supported range {PROTOCOL_VERSION_MIN}..={PROTOCOL_VERSION_MAX}"
        )));
    }
    Ok(v)
}

fn deserialize_non_empty_vec<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Vec<T>, D::Error> {
    let items = Vec::<T>::deserialize(deserializer)?;
    if items.is_empty() {
        return Err(serde::de::Error::custom(
            "array must contain at least 1 item",
        ));
    }
    Ok(items)
}

/// Direction and transport channel used to enforce envelope admission rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TransportDirection {
    /// Local IPC: MCP / CLI client → native host.
    IpcClientToHost,
    /// Local IPC: native host → MCP / CLI client.
    IpcHostToClient,
    /// Chrome Native Messaging: native host → MV3 extension.
    NmhHostToExt,
    /// Chrome Native Messaging: MV3 extension → native host.
    NmhExtToHost,
}

/// Top-level discriminated wire message exchanged over IPC and Native Messaging.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Envelope {
    Hello(HelloEnvelope),
    HelloAck(HelloAckEnvelope),
    AuthChallenge(AuthChallengeEnvelope),
    AuthResponse(AuthResponseEnvelope),
    AuthError(AuthErrorEnvelope),
    ResumeSessionsRequest(ResumeSessionsRequestEnvelope),
    ResumeSessionsResponse(ResumeSessionsResponseEnvelope),
    ClientDisconnected(ClientDisconnectedEnvelope),
    Request(RequestEnvelope),
    StageFilesRequest(StageFilesRequestEnvelope),
    StageFilesResponse(StageFilesResponseEnvelope),
    UploadDispatch(UploadDispatchEnvelope),
    Response(ResponseEnvelope),
    Event(EventEnvelope),
    Cancel(CancelEnvelope),
    SessionClosed(SessionClosedEnvelope),
    Ping(PingEnvelope),
    Pong(PongEnvelope),
}

impl Envelope {
    /// Return the protocol version carried in this envelope.
    #[must_use]
    pub fn version(&self) -> u32 {
        match self {
            Self::Hello(e) => e.v,
            Self::HelloAck(e) => e.v,
            Self::AuthChallenge(e) => e.v,
            Self::AuthResponse(e) => e.v,
            Self::AuthError(e) => e.v,
            Self::ResumeSessionsRequest(e) => e.v,
            Self::ResumeSessionsResponse(e) => e.v,
            Self::ClientDisconnected(e) => e.v,
            Self::Request(e) => e.v,
            Self::StageFilesRequest(e) => e.v,
            Self::StageFilesResponse(e) => e.v,
            Self::UploadDispatch(e) => e.v,
            Self::Response(e) => e.v,
            Self::Event(e) => e.v,
            Self::Cancel(e) => e.v,
            Self::SessionClosed(e) => e.v,
            Self::Ping(e) => e.v,
            Self::Pong(e) => e.v,
        }
    }

    /// Validate that the envelope's protocol version falls within supported bounds.
    pub fn validate_version(&self) -> Result<(), ProtocolError> {
        let v = self.version();
        if (PROTOCOL_VERSION_MIN..=PROTOCOL_VERSION_MAX).contains(&v) {
            return Ok(());
        }
        Err(ProtocolError::new(
            ErrorCode::ProtocolVersionMismatch,
            format!(
                "unsupported protocol version {v} (supported: {PROTOCOL_VERSION_MIN}..={PROTOCOL_VERSION_MAX})"
            ),
            false,
            Outcome::NotStarted,
        )
        .with_details(serde_json::json!({
            "received": v,
            "minSupported": PROTOCOL_VERSION_MIN,
            "maxSupported": PROTOCOL_VERSION_MAX,
        })))
    }

    /// Validate v1 envelope version bounds, intersecting `hello` ranges,
    /// `hello_ack.negotiatedVersion`, outbound `ProtocolError` invariants,
    /// and `upload_dispatch` non-empty unique 1-to-1 staging alignment.
    pub fn validate_for_v1(&self) -> Result<(), ProtocolError> {
        self.validate_version()?;
        match self {
            Self::Hello(hello) => {
                if hello.min_protocol_version > hello.max_protocol_version {
                    return Err(ProtocolError::new(
                        ErrorCode::ProtocolVersionMismatch,
                        format!(
                            "inverted hello version range: minProtocolVersion ({}) > maxProtocolVersion ({})",
                            hello.min_protocol_version, hello.max_protocol_version
                        ),
                        false,
                        Outcome::NotStarted,
                    ));
                }
                if hello.min_protocol_version > PROTOCOL_VERSION_MAX
                    || hello.max_protocol_version < PROTOCOL_VERSION_MIN
                {
                    return Err(ProtocolError::new(
                        ErrorCode::ProtocolVersionMismatch,
                        format!(
                            "hello version range [{}, {}] does not intersect supported [{PROTOCOL_VERSION_MIN}, {PROTOCOL_VERSION_MAX}]",
                            hello.min_protocol_version, hello.max_protocol_version
                        ),
                        false,
                        Outcome::NotStarted,
                    ));
                }
                Ok(())
            }
            Self::HelloAck(ack)
                if !(PROTOCOL_VERSION_MIN..=PROTOCOL_VERSION_MAX)
                    .contains(&ack.negotiated_version) =>
            {
                Err(ProtocolError::new(
                    ErrorCode::ProtocolVersionMismatch,
                    format!(
                        "negotiatedVersion {} outside supported range {PROTOCOL_VERSION_MIN}..={PROTOCOL_VERSION_MAX}",
                        ack.negotiated_version
                    ),
                    false,
                    Outcome::NotStarted,
                ))
            }
            Self::Response(resp) => {
                if let ResponseBody::Error { ref error } = resp.body {
                    error.validate().map_err(|msg| {
                        ProtocolError::new(
                            ErrorCode::InvalidParams,
                            msg,
                            false,
                            Outcome::NotStarted,
                        )
                    })?;
                }
                Ok(())
            }
            Self::ResumeSessionsRequest(req) => {
                if req.claims.is_empty() {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        "resume_sessions_request claims must not be empty",
                        false,
                        Outcome::NotStarted,
                    ));
                }
                Ok(())
            }
            Self::Request(req) => {
                if let CommandRequest::BrowserUploadFiles(ref upload) = req.command {
                    if upload.staging_ids.is_empty()
                        || upload.staging_ids.len() > MAX_UPLOAD_FILES_PER_REQUEST
                    {
                        return Err(ProtocolError::new(
                            ErrorCode::InvalidParams,
                            format!(
                                "browser_upload_files stagingIds count must be in 1..={MAX_UPLOAD_FILES_PER_REQUEST}"
                            ),
                            false,
                            Outcome::NotStarted,
                        ));
                    }
                    let mut seen = HashSet::with_capacity(upload.staging_ids.len());
                    for id in &upload.staging_ids {
                        if !seen.insert(id.as_str()) {
                            return Err(ProtocolError::new(
                                ErrorCode::InvalidParams,
                                format!(
                                    "browser_upload_files stagingIds must be unique (duplicate: {id})"
                                ),
                                false,
                                Outcome::NotStarted,
                            ));
                        }
                    }
                }
                Ok(())
            }
            Self::StageFilesRequest(req) => {
                if req.source_paths.is_empty()
                    || req.source_paths.len() > MAX_UPLOAD_FILES_PER_REQUEST
                {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        format!(
                            "stage_files_request sourcePaths count must be in 1..={MAX_UPLOAD_FILES_PER_REQUEST}"
                        ),
                        false,
                        Outcome::NotStarted,
                    ));
                }
                Ok(())
            }
            Self::StageFilesResponse(resp) => {
                match resp.body {
                    StageFilesBody::Ok { ref staged } => {
                        if staged.is_empty() || staged.len() > MAX_UPLOAD_FILES_PER_REQUEST {
                            return Err(ProtocolError::new(
                                ErrorCode::InvalidParams,
                                format!(
                                    "stage_files_response staged count must be in 1..={MAX_UPLOAD_FILES_PER_REQUEST}"
                                ),
                                false,
                                Outcome::NotStarted,
                            ));
                        }
                        let mut seen = HashSet::with_capacity(staged.len());
                        for item in staged {
                            if !seen.insert(item.staging_id.as_str()) {
                                return Err(ProtocolError::new(
                                    ErrorCode::InvalidParams,
                                    format!(
                                        "stage_files_response staged IDs must be unique (duplicate: {})",
                                        item.staging_id
                                    ),
                                    false,
                                    Outcome::NotStarted,
                                ));
                            }
                        }
                    }
                    StageFilesBody::Error { ref error } => {
                        error.validate().map_err(|msg| {
                            ProtocolError::new(
                                ErrorCode::InvalidParams,
                                msg,
                                false,
                                Outcome::NotStarted,
                            )
                        })?;
                    }
                }
                Ok(())
            }
            Self::UploadDispatch(upload) => {
                if upload.staging_ids.is_empty()
                    || upload.resolved_files.is_empty()
                    || upload.staging_ids.len() > MAX_UPLOAD_FILES_PER_REQUEST
                    || upload.resolved_files.len() > MAX_UPLOAD_FILES_PER_REQUEST
                {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        format!(
                            "upload_dispatch stagingIds and resolvedFiles counts must be in 1..={MAX_UPLOAD_FILES_PER_REQUEST}"
                        ),
                        false,
                        Outcome::NotStarted,
                    ));
                }
                let mut seen_ids = HashSet::with_capacity(upload.staging_ids.len());
                for id in &upload.staging_ids {
                    if !seen_ids.insert(id.as_str()) {
                        return Err(ProtocolError::new(
                            ErrorCode::InvalidParams,
                            format!("upload_dispatch stagingIds must be unique (duplicate: {id})"),
                            false,
                            Outcome::NotStarted,
                        ));
                    }
                }
                let mut seen_resolved = HashSet::with_capacity(upload.resolved_files.len());
                for entry in &upload.resolved_files {
                    if !seen_resolved.insert(entry.staging_id.as_str()) {
                        return Err(ProtocolError::new(
                            ErrorCode::InvalidParams,
                            format!(
                                "upload_dispatch resolvedFiles stagingIds must be unique (duplicate: {})",
                                entry.staging_id
                            ),
                            false,
                            Outcome::NotStarted,
                        ));
                    }
                }
                if upload.staging_ids.len() != upload.resolved_files.len()
                    || !upload
                        .staging_ids
                        .iter()
                        .zip(&upload.resolved_files)
                        .all(|(id, entry)| &entry.staging_id == id)
                {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        "upload_dispatch resolvedFiles must match stagingIds 1-to-1 in order",
                        false,
                        Outcome::NotStarted,
                    ));
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// Enforce transport, direction, event variant, and direction-specific field rules.
    pub fn validate_for_transport(&self, dir: TransportDirection) -> Result<(), ProtocolError> {
        self.validate_for_v1()?;
        let allowed = match dir {
            TransportDirection::IpcClientToHost => matches!(
                self,
                Self::Hello(_)
                    | Self::AuthResponse(_)
                    | Self::Request(_)
                    | Self::StageFilesRequest(_)
                    | Self::Cancel(_)
                    | Self::Ping(_)
                    | Self::Pong(_)
            ),
            TransportDirection::IpcHostToClient => matches!(
                self,
                Self::HelloAck(_)
                    | Self::AuthChallenge(_)
                    | Self::AuthError(_)
                    | Self::Response(_)
                    | Self::StageFilesResponse(_)
                    | Self::Event(_)
                    | Self::SessionClosed(_)
                    | Self::Ping(_)
                    | Self::Pong(_)
            ),
            TransportDirection::NmhHostToExt => match self {
                Self::HelloAck(_)
                | Self::AuthError(_)
                | Self::ResumeSessionsRequest(_)
                | Self::ClientDisconnected(_)
                | Self::UploadDispatch(_)
                | Self::Cancel(_)
                | Self::SessionClosed(_)
                | Self::Ping(_)
                | Self::Pong(_) => true,
                Self::Request(req) => !matches!(req.command, CommandRequest::BrowserUploadFiles(_)),
                Self::Event(ev) => matches!(ev.event, BridgeEvent::HostDraining { .. }),
                _ => false,
            },
            TransportDirection::NmhExtToHost => match self {
                Self::Hello(_)
                | Self::ResumeSessionsResponse(_)
                | Self::Response(_)
                | Self::SessionClosed(_)
                | Self::Ping(_)
                | Self::Pong(_) => true,
                Self::Event(ev) => !matches!(ev.event, BridgeEvent::HostDraining { .. }),
                _ => false,
            },
        };
        if !allowed {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                format!(
                    "envelope kind {:?} is not permitted on {dir:?}",
                    self.kind()
                ),
                false,
                Outcome::NotStarted,
            ));
        }

        if dir == TransportDirection::NmhExtToHost
            && let Self::Hello(hello) = self
            && (hello.profile_id.is_none()
                || hello.browser_session_id.is_none()
                || hello.instance_id.is_none())
        {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                "extension hello over Native Messaging requires profileId, browserSessionId, and instanceId",
                false,
                Outcome::NotStarted,
            ));
        }

        // Connection-identity binding for authoritative lease ownership:
        // clients must not spoof connectionId on IPC; native host injects it on NMH.
        if dir == TransportDirection::IpcClientToHost
            && let Self::Request(req) = self
            && req.connection_id.is_some()
        {
            return Err(ProtocolError::new(
                ErrorCode::InvalidParams,
                "IPC client request must not supply connectionId",
                false,
                Outcome::NotStarted,
            ));
        }

        if dir == TransportDirection::NmhHostToExt {
            match self {
                Self::Request(req) if req.connection_id.is_none() => {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        "host->extension request requires host-assigned connectionId",
                        false,
                        Outcome::NotStarted,
                    ));
                }
                Self::UploadDispatch(upload) if upload.connection_id.is_none() => {
                    return Err(ProtocolError::new(
                        ErrorCode::InvalidParams,
                        "host->extension upload_dispatch requires host-assigned connectionId",
                        false,
                        Outcome::NotStarted,
                    ));
                }
                _ => {}
            }
        }

        Ok(())
    }

    /// Return the canonical `kind` tag name for this envelope.
    #[must_use]
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Hello(_) => "hello",
            Self::HelloAck(_) => "hello_ack",
            Self::AuthChallenge(_) => "auth_challenge",
            Self::AuthResponse(_) => "auth_response",
            Self::AuthError(_) => "auth_error",
            Self::ResumeSessionsRequest(_) => "resume_sessions_request",
            Self::ResumeSessionsResponse(_) => "resume_sessions_response",
            Self::ClientDisconnected(_) => "client_disconnected",
            Self::Request(_) => "request",
            Self::StageFilesRequest(_) => "stage_files_request",
            Self::StageFilesResponse(_) => "stage_files_response",
            Self::UploadDispatch(_) => "upload_dispatch",
            Self::Response(_) => "response",
            Self::Event(_) => "event",
            Self::Cancel(_) => "cancel",
            Self::SessionClosed(_) => "session_closed",
            Self::Ping(_) => "ping",
            Self::Pong(_) => "pong",
        }
    }
}

/// Rotating resume credential presented during authenticated `auth_response`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeCredentialClaim {
    pub session: SessionHandle,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub resume_credential: String,
}

/// Rotated resume credential issued inside `hello_ack.resumedSessions` or `resume_sessions_response`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumedSessionInfo {
    pub session: SessionHandle,
    pub lease_generation: LeaseGeneration,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub resume_credential: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloEnvelope {
    pub v: u32,
    pub client_name: String,
    pub client_version: String,
    pub min_protocol_version: u32,
    pub max_protocol_version: u32,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub client_nonce: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_session_id: Option<BrowserSessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<InstanceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_generation: Option<HostGeneration>,
    pub capabilities: Vec<String>,
}

/// Server challenge carrying `serverProof` over transcript:
/// `HMAC-SHA256(authSecret, "agy-chrome-auth-v1\0server\0" || connectionId || "\0" || clientNonce || "\0" || serverNonce)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthChallengeEnvelope {
    pub v: u32,
    pub connection_id: ConnectionId,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub server_nonce: String,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub server_proof: String,
}

/// Client proof over transcript:
/// `HMAC-SHA256(authSecret, "agy-chrome-auth-v1\0client\0" || connectionId || "\0" || clientNonce || "\0" || serverNonce)`.
///
/// Resume credentials are presented here (after authenticating the server).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthResponseEnvelope {
    pub v: u32,
    pub connection_id: ConnectionId,
    pub client_session_id: String,
    #[serde(deserialize_with = "deserialize_hex64")]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub client_proof: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resume_credentials: Option<Vec<ResumeCredentialClaim>>,
}

/// Pre-request handshake failure (`AUTH_FAILED`, `PROTOCOL_VERSION_MISMATCH`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AuthErrorEnvelope {
    pub v: u32,
    pub code: AuthErrorCode,
    pub message: String,
}

/// Native-messaging-only host→extension request forwarding authenticated
/// resume claims to the extension (the sole lease owner).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeSessionsRequestEnvelope {
    pub v: u32,
    pub id: String,
    pub client_session_id: String,
    pub connection_id: ConnectionId,
    #[serde(deserialize_with = "deserialize_non_empty_vec")]
    #[cfg_attr(feature = "schema-gen", schemars(length(min = 1)))]
    pub claims: Vec<ResumeCredentialClaim>,
}

/// Native-messaging-only extension→host response returning rotated resume credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResumeSessionsResponseEnvelope {
    pub v: u32,
    pub id: String,
    pub connection_id: ConnectionId,
    pub resumed: Vec<ResumedSessionInfo>,
}

/// Native-messaging-only host→extension notification fenced by `connectionId`
/// so a delayed disconnect from an older connection never freezes a resumed lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientDisconnectedEnvelope {
    pub v: u32,
    pub client_session_id: String,
    pub connection_id: ConnectionId,
    pub reason: String,
}

/// Sent after the server verifies `clientProof` (or immediately on trusted Native Messaging).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HelloAckEnvelope {
    pub v: u32,
    #[serde(deserialize_with = "deserialize_negotiated_version")]
    #[cfg_attr(feature = "schema-gen", schemars(range(min = 1, max = 1)))]
    pub negotiated_version: u32,
    pub connection_id: ConnectionId,
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    pub instance_id: InstanceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staging_root: Option<String>,
    pub resumed_sessions: Vec<ResumedSessionInfo>,
    pub capabilities: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestEnvelope {
    pub v: u32,
    pub id: String,
    pub client_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<ConnectionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionHandle>,
    pub command: CommandRequest,
    pub deadline_ms: SafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_continuation: Option<ApprovalContinuation>,
}

/// IPC-only client→host request asking the native host to copy local source files
/// into its private `stagingRoot` and return opaque `stagingIds`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageFilesRequestEnvelope {
    pub v: u32,
    pub id: String,
    pub client_session_id: String,
    #[serde(deserialize_with = "deserialize_non_empty_vec")]
    #[cfg_attr(feature = "schema-gen", schemars(length(min = 1, max = 64)))]
    pub source_paths: Vec<String>,
}

/// Discriminated body for `stage_files_response`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum StageFilesBody {
    Ok {
        #[serde(deserialize_with = "deserialize_non_empty_vec")]
        #[cfg_attr(feature = "schema-gen", schemars(length(min = 1, max = 64)))]
        staged: Vec<StagedFileSummary>,
    },
    Error {
        error: ProtocolError,
    },
}

/// IPC-only host→client response returning opaque staged file summaries (no host paths).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StageFilesResponseEnvelope {
    pub v: u32,
    pub id: String,
    pub body: StageFilesBody,
}

/// Host→extension-only dispatch envelope carrying native-host-resolved staged
/// file paths scoped strictly inside `stagingRoot`.
///
/// Must be rejected if received over IPC. `resolvedFiles` must match
/// `stagingIds` 1-to-1 in order with unique IDs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadDispatchEnvelope {
    pub v: u32,
    pub id: String,
    pub client_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<ConnectionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<ProfileId>,
    pub session: SessionHandle,
    pub tab_id: u32,
    pub target: RefTarget,
    #[serde(deserialize_with = "deserialize_non_empty_vec")]
    #[cfg_attr(
        feature = "schema-gen",
        schemars(length(min = 1, max = 64), extend("uniqueItems" = true))
    )]
    pub staging_ids: Vec<StagingId>,
    #[serde(deserialize_with = "deserialize_non_empty_vec")]
    #[cfg_attr(
        feature = "schema-gen",
        schemars(length(min = 1, max = 64), extend("uniqueItems" = true))
    )]
    pub resolved_files: Vec<StagedFileEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_events: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
    pub deadline_ms: SafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_continuation: Option<ApprovalContinuation>,
}

/// Discriminated response body making contradictory success/error payloads unrepresentable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResponseBody {
    Ok { result: Box<CommandResponse> },
    Error { error: ProtocolError },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResponseEnvelope {
    pub v: u32,
    pub id: String,
    pub body: ResponseBody,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EventEnvelope {
    pub v: u32,
    pub seq: SequenceNumber,
    pub timestamp_ms: SafeU64,
    pub event: BridgeEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelEnvelope {
    pub v: u32,
    pub request_id: String,
    pub client_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionClosedEnvelope {
    pub v: u32,
    pub client_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session: Option<SessionHandle>,
    pub tab_ids: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_generation: Option<LeaseGeneration>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PingEnvelope {
    pub v: u32,
    pub id: String,
    pub timestamp_ms: SafeU64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PongEnvelope {
    pub v: u32,
    pub id: String,
    pub timestamp_ms: SafeU64,
}

/// Typed asynchronous events emitted over the bridge.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "type", deny_unknown_fields)]
pub enum BridgeEvent {
    #[serde(rename = "session.paused", rename_all = "camelCase")]
    SessionPaused {
        profile_id: ProfileId,
        browser_session_id: BrowserSessionId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
    #[serde(rename = "session.resumed", rename_all = "camelCase")]
    SessionResumed {
        profile_id: ProfileId,
        browser_session_id: BrowserSessionId,
    },
    #[serde(rename = "tab.detached", rename_all = "camelCase")]
    TabDetached {
        tab_id: u32,
        reason: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachment_generation: Option<AttachmentGeneration>,
    },
    #[serde(rename = "dialog.opened", rename_all = "camelCase")]
    DialogOpened { tab_id: u32, dialog: DialogInfo },
    #[serde(rename = "dialog.closed", rename_all = "camelCase")]
    DialogClosed {
        tab_id: u32,
        dialog_generation: DialogGeneration,
        accepted: bool,
    },
    #[serde(rename = "approval.updated", rename_all = "camelCase")]
    ApprovalUpdated { approval: ApprovalSummary },
    #[serde(rename = "host.draining", rename_all = "camelCase")]
    HostDraining {
        host_generation: HostGeneration,
        reason: String,
        deadline_ms: SafeU64,
    },
    #[serde(rename = "profile.updated", rename_all = "camelCase")]
    ProfileUpdated {
        profile_id: ProfileId,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        profile_label: Option<String>,
        settings: Settings,
    },
}
