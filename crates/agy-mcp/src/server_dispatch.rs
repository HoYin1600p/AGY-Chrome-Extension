//! Shared dispatch helpers for [`crate::server::McpServer`] tool handlers.

use crate::client_pool::ClientPool;
use crate::error::McpBridgeError;
use crate::tools::{
    ApprovalContinuationParam, BrowserStatusParams, build_status_input, disconnected_status_result,
    format_json_result_default, format_status_result, parse_approval_continuation,
    parse_profile_id, parse_session_handle,
};
use agy_protocol::{
    ApprovalContinuation, CommandRequest, CommandResponse, ErrorCode, Outcome, ProfileId,
    ProtocolError, SessionHandle,
};
use rmcp::model::CallToolResult;
use rmcp::service::{RequestContext, RoleServer};
use serde::Serialize;

/// Optional routing and approval metadata extracted from tool parameters.
pub(crate) struct CallMeta<'a> {
    pub profile_id: Option<&'a str>,
    pub session: Option<&'a str>,
    pub approval_continuation: Option<&'a ApprovalContinuationParam>,
}

impl<'a> CallMeta<'a> {
    pub(crate) fn profile_only(profile_id: Option<&'a str>) -> Self {
        Self {
            profile_id,
            session: None,
            approval_continuation: None,
        }
    }

    pub(crate) fn with_session(profile_id: Option<&'a str>, session: Option<&'a str>) -> Self {
        Self {
            profile_id,
            session,
            approval_continuation: None,
        }
    }

    pub(crate) fn profile_with_approval(
        profile_id: Option<&'a str>,
        approval_continuation: Option<&'a ApprovalContinuationParam>,
    ) -> Self {
        Self {
            profile_id,
            session: None,
            approval_continuation,
        }
    }

    pub(crate) fn full(
        profile_id: Option<&'a str>,
        session: Option<&'a str>,
        approval_continuation: Option<&'a ApprovalContinuationParam>,
    ) -> Self {
        Self {
            profile_id,
            session,
            approval_continuation,
        }
    }
}

struct ParsedCallMeta {
    profile_id: Option<ProfileId>,
    session: Option<SessionHandle>,
    approval_continuation: Option<ApprovalContinuation>,
}

fn parse_call_meta(meta: CallMeta<'_>) -> Result<ParsedCallMeta, ProtocolError> {
    let profile_id = parse_profile_id(meta.profile_id)?;
    let session = parse_session_handle(meta.session)?;
    let approval_continuation = parse_approval_continuation(meta.approval_continuation)?;
    Ok(ParsedCallMeta {
        profile_id,
        session,
        approval_continuation,
    })
}

pub(crate) fn unexpected_response(expected: &str, actual: &CommandResponse) -> CallToolResult {
    let err = ProtocolError::new(
        ErrorCode::InternalError,
        format!("expected {expected} response, got {:?}", actual.name()),
        false,
        Outcome::Unknown,
    );
    McpBridgeError::protocol_error_to_call_result(&err)
}

pub(crate) fn to_json_call_result<T: Serialize>(output: &T) -> CallToolResult {
    match format_json_result_default(output) {
        Ok(result) => result,
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

pub(crate) fn unwrap_call_result(res: Result<CallToolResult, ProtocolError>) -> CallToolResult {
    match res {
        Ok(result) => result,
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

pub(crate) async fn dispatch_simple<F, R>(
    pool: &ClientPool,
    meta: CallMeta<'_>,
    build_request: F,
    context: RequestContext<RoleServer>,
    map_response: R,
) -> CallToolResult
where
    F: FnOnce() -> Result<CommandRequest, ProtocolError>,
    R: FnOnce(CommandResponse) -> CallToolResult,
{
    let parsed = match parse_call_meta(meta) {
        Ok(parsed) => parsed,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    let req = match build_request() {
        Ok(req) => req,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    match pool
        .call_command(parsed.profile_id.as_ref(), parsed.session, req, context.ct)
        .await
    {
        Ok(outcome) => map_response(outcome.response),
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

pub(crate) async fn dispatch_with_approval<F, R>(
    pool: &ClientPool,
    meta: CallMeta<'_>,
    build_request: F,
    context: RequestContext<RoleServer>,
    map_response: R,
) -> CallToolResult
where
    F: FnOnce() -> Result<CommandRequest, ProtocolError>,
    R: FnOnce(CommandResponse) -> CallToolResult,
{
    let parsed = match parse_call_meta(meta) {
        Ok(parsed) => parsed,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    let req = match build_request() {
        Ok(req) => req,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    match pool
        .call_command_with_approval(
            parsed.profile_id.as_ref(),
            parsed.session,
            req,
            parsed.approval_continuation,
            context.ct,
        )
        .await
    {
        Ok(outcome) => map_response(outcome.response),
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

pub(crate) async fn dispatch_with_deadline<F, R>(
    pool: &ClientPool,
    meta: CallMeta<'_>,
    build_request: F,
    context: RequestContext<RoleServer>,
    map_response: R,
) -> CallToolResult
where
    F: FnOnce() -> Result<(CommandRequest, u64), ProtocolError>,
    R: FnOnce(CommandResponse) -> CallToolResult,
{
    let parsed = match parse_call_meta(meta) {
        Ok(parsed) => parsed,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    let (req, ipc_deadline_ms) = match build_request() {
        Ok(pair) => pair,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };
    match pool
        .call_command_with_deadline(
            parsed.profile_id.as_ref(),
            parsed.session,
            req,
            ipc_deadline_ms,
            context.ct,
        )
        .await
    {
        Ok(outcome) => map_response(outcome.response),
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

pub(crate) async fn dispatch_status(
    pool: &ClientPool,
    params: BrowserStatusParams,
    context: RequestContext<RoleServer>,
) -> CallToolResult {
    let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
        Ok(id) => id,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    let total_deadline_ms = pool
        .default_deadline_ms()
        .clamp(1, agy_protocol::MAX_SAFE_INT);
    let deadline =
        tokio::time::Instant::now() + std::time::Duration::from_millis(total_deadline_ms);

    let discovered = match pool
        .discover_profiles_until(deadline, total_deadline_ms, &context.ct)
        .await
    {
        Ok(list) => list,
        Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
    };

    if discovered.is_empty() && requested_profile.is_none() {
        return disconnected_status_result();
    }

    let summaries: Vec<_> = discovered.iter().map(|p| p.summary.clone()).collect();
    let req = CommandRequest::BrowserStatus(build_status_input());
    match pool
        .call_command_with_discovered_until(
            &discovered,
            requested_profile.as_ref(),
            None,
            req,
            deadline,
            total_deadline_ms,
            context.ct,
        )
        .await
    {
        Ok(outcome) => match outcome.response {
            CommandResponse::BrowserStatus(status) => format_status_result(status, summaries),
            other => unexpected_response("browser_status", &other),
        },
        Err(err) if err.code == ErrorCode::NoConnectedProfile && requested_profile.is_none() => {
            disconnected_status_result()
        }
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}
