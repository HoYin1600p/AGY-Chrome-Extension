//! Official `rmcp` 3.17.1 stdio MCP server exposing the 23 live tools.

use crate::client_pool::{ClientPool, select_live_profile};
use crate::error::{McpBridgeError, invalid_params_error};
use crate::tools::{
    BrowserClickParams, BrowserConsoleParams, BrowserDialogParams, BrowserDownloadsParams,
    BrowserEvalParams, BrowserFillFormParams, BrowserNavigateParams, BrowserNetworkParams,
    BrowserPointerParams, BrowserPressKeyParams, BrowserReadTextParams, BrowserRequestHumanParams,
    BrowserScreenshotParams, BrowserScrollParams, BrowserSnapshotParams, BrowserStatusParams,
    BrowserTabClaimParams, BrowserTabListParams, BrowserTabOpenParams, BrowserTabReleaseParams,
    BrowserTypeParams, BrowserUploadFilesParams, BrowserWaitParams, DEFAULT_WAIT_TIMEOUT_MS,
    UploadCacheKey, UploadCacheLookup, UploadStagingCache, build_click_input, build_console_input,
    build_dialog_input, build_downloads_input, build_eval_input, build_fill_form_input,
    build_navigate_input, build_network_input, build_pointer_input, build_press_key_input,
    build_read_text_input, build_request_human_input, build_screenshot_input, build_scroll_input,
    build_snapshot_input, build_status_input, build_tab_claim_input, build_tab_list_input,
    build_tab_open_input, build_tab_release_input, build_type_input, build_upload_files_input,
    build_wait_input, disconnected_status_result, format_json_result_default,
    format_read_text_result_default, format_screenshot_result_default,
    format_snapshot_result_default, format_status_result, hash_upload_paths,
    is_unknown_or_expired_staging_error, json_success_result, parse_approval_continuation,
    parse_profile_id, parse_session_handle, resolve_wait_ipc_deadline_ms, validate_upload_paths,
};
use agy_protocol::{
    ApprovalPendingDetails, CommandRequest, CommandResponse, ErrorCode, Outcome, ProtocolError,
};
use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ServerHandler, ServiceExt, tool, tool_handler, tool_router};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// MCP server bridging Antigravity tool calls over local authenticated IPC.
#[derive(Clone)]
pub struct McpServer {
    pool: Arc<ClientPool>,
    upload_cache: Arc<Mutex<UploadStagingCache>>,
    tool_router: ToolRouter<Self>,
}

impl McpServer {
    /// Construct a new [`McpServer`] wrapping the given [`ClientPool`].
    #[must_use]
    pub fn new(pool: Arc<ClientPool>) -> Self {
        Self {
            pool,
            upload_cache: Arc::new(Mutex::new(UploadStagingCache::default())),
            tool_router: Self::tool_router(),
        }
    }

    /// Borrow the underlying [`ClientPool`].
    #[must_use]
    pub fn pool(&self) -> &Arc<ClientPool> {
        &self.pool
    }

    fn now_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    fn lock_upload_cache(&self) -> std::sync::MutexGuard<'_, UploadStagingCache> {
        self.upload_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn unexpected_response(expected: &str, actual: &CommandResponse) -> CallToolResult {
        let err = ProtocolError::new(
            ErrorCode::InternalError,
            format!("expected {expected} response, got {:?}", actual.name()),
            false,
            Outcome::Unknown,
        );
        McpBridgeError::protocol_error_to_call_result(&err)
    }
}

#[tool_router]
impl McpServer {
    /// Report connected Chrome profiles, active profile status, controlled tabs, and active dialogs.
    #[tool(
        name = "browser_status",
        description = "Inspect connected Chrome profiles, active profile state, controlled tabs, pending approvals, and active JavaScript dialogs. Returns connected: false with empty arrays when no profile is connected."
    )]
    pub async fn browser_status(
        &self,
        Parameters(params): Parameters<BrowserStatusParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        let total_deadline_ms = self
            .pool
            .default_deadline_ms()
            .clamp(1, agy_protocol::MAX_SAFE_INT);
        let deadline =
            tokio::time::Instant::now() + std::time::Duration::from_millis(total_deadline_ms);

        let discovered = match self
            .pool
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
        match self
            .pool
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
                other => Self::unexpected_response("browser_status", &other),
            },
            Err(err)
                if err.code == ErrorCode::NoConnectedProfile && requested_profile.is_none() =>
            {
                disconnected_status_result()
            }
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// List open Chrome tabs in the selected profile.
    #[tool(
        name = "browser_tab_list",
        description = "List open Chrome tabs in the selected profile. Returns controlled tabs by default; set includeAll to true to include uncontrolled tabs."
    )]
    pub async fn browser_tab_list(
        &self,
        Parameters(params): Parameters<BrowserTabListParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = build_tab_list_input(&params);

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                None,
                CommandRequest::BrowserTabList(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserTabList(output) => json_success_result(&output),
                other => Self::unexpected_response("browser_tab_list", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Open a browser tab to the specified URL (use `"about:blank"` for a blank tab).
    #[tool(
        name = "browser_tab_open",
        description = "Open a new Chrome tab to the specified URL (use 'about:blank' for a blank tab) and optionally claim a control lease."
    )]
    pub async fn browser_tab_open(
        &self,
        Parameters(params): Parameters<BrowserTabOpenParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_tab_open_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                None,
                CommandRequest::BrowserTabOpen(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserTabOpen(mut output) => {
                    // Defense-in-depth: never expose resumeCredential to MCP callers.
                    if let Some(ref mut lease) = output.lease {
                        lease.resume_credential = None;
                    }
                    json_success_result(&output)
                }
                other => Self::unexpected_response("browser_tab_open", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Claim a control lease on an existing Chrome tab.
    #[tool(
        name = "browser_tab_claim",
        description = "Claim a fenced control lease on an existing Chrome tab. Set takeover to true to atomically displace an existing lease. Never exposes resumeCredential."
    )]
    pub async fn browser_tab_claim(
        &self,
        Parameters(params): Parameters<BrowserTabClaimParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = build_tab_claim_input(&params);

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                None,
                CommandRequest::BrowserTabClaim(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserTabClaim(mut output) => {
                    // Defense-in-depth: never expose resumeCredential to MCP callers.
                    output.lease.resume_credential = None;
                    json_success_result(&output)
                }
                other => Self::unexpected_response("browser_tab_claim", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Release a control lease on a controlled Chrome tab, optionally closing it.
    #[tool(
        name = "browser_tab_release",
        description = "Release a fenced control lease on a controlled Chrome tab and optionally close the tab when closeTab is true."
    )]
    pub async fn browser_tab_release(
        &self,
        Parameters(params): Parameters<BrowserTabReleaseParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = build_tab_release_input(&params);

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserTabRelease(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserTabRelease(output) => json_success_result(&output),
                other => Self::unexpected_response("browser_tab_release", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Capture an accessibility and DOM snapshot of a controlled tab.
    #[tool(
        name = "browser_snapshot",
        description = "Capture a compact accessibility and DOM snapshot of a controlled Chrome tab with fenced @eN element references and untrusted content provenance metadata."
    )]
    pub async fn browser_snapshot(
        &self,
        Parameters(params): Parameters<BrowserSnapshotParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_snapshot_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserSnapshot(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserSnapshot(output) => {
                    match format_snapshot_result_default(output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_snapshot", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Read text from a controlled tab (page, frame, ref, or viewport coordinates).
    #[tool(
        name = "browser_read_text",
        description = "Read text from a controlled Chrome tab (full page, frameId, @eN ref, or viewport coordinates) wrapped in untrusted content provenance metadata."
    )]
    pub async fn browser_read_text(
        &self,
        Parameters(params): Parameters<BrowserReadTextParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_read_text_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserReadText(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserReadText(output) => {
                    match format_read_text_result_default(output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_read_text", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Navigate a controlled tab (`goto`, `back`, `forward`, or `reload`).
    #[tool(
        name = "browser_navigate",
        description = "Navigate a controlled Chrome tab using action 'goto', 'back', 'forward', or 'reload'."
    )]
    pub async fn browser_navigate(
        &self,
        Parameters(params): Parameters<BrowserNavigateParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_navigate_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserNavigate(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserNavigate(output) => json_success_result(&output),
                other => Self::unexpected_response("browser_navigate", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Capture a screenshot of a controlled tab, enforcing the 8 MiB MCP output budget.
    #[tool(
        name = "browser_screenshot",
        description = "Capture a screenshot of a controlled Chrome tab, returning an image content block plus metadata JSON within the 8 MiB MCP output budget. Supports fullPage, clip, and annotate (Set-of-Mark overlays)."
    )]
    pub async fn browser_screenshot(
        &self,
        Parameters(params): Parameters<BrowserScreenshotParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_screenshot_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserScreenshot(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserScreenshot(output) => {
                    match format_screenshot_result_default(output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_screenshot", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Click an element reference or viewport coordinates in a controlled tab.
    #[tool(
        name = "browser_click",
        description = "Click a fenced @eN element reference or viewport CSS coordinates in a controlled Chrome tab. Supports mouse button, clickCount (1..=3), modifiers, and force."
    )]
    pub async fn browser_click(
        &self,
        Parameters(params): Parameters<BrowserClickParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_click_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserClick(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserClick(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_click", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Type text into a targeted or currently focused element in a controlled tab.
    #[tool(
        name = "browser_type",
        description = "Type text into an optional target element or the currently focused element in a controlled Chrome tab. Supports clearFirst, submit, and delayMs (0..=2000)."
    )]
    pub async fn browser_type(
        &self,
        Parameters(params): Parameters<BrowserTypeParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_type_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserType(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserType(output) => match format_json_result_default(&output) {
                    Ok(result) => result,
                    Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                },
                other => Self::unexpected_response("browser_type", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Press a keyboard key with optional modifiers in a controlled tab.
    #[tool(
        name = "browser_press_key",
        description = "Dispatch a key press (with optional modifiers and target element focus) in a controlled Chrome tab."
    )]
    pub async fn browser_press_key(
        &self,
        Parameters(params): Parameters<BrowserPressKeyParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_press_key_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserPressKey(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserPressKey(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_press_key", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Fill one or more form fields in a controlled tab and optionally submit.
    #[tool(
        name = "browser_fill_form",
        description = "Fill 1..=64 form fields (text, select, checkbox, or radio) in a controlled Chrome tab and optionally click submitTarget. Rejects radio value 'false' because checked radios cannot be unchecked by clicking."
    )]
    pub async fn browser_fill_form(
        &self,
        Parameters(params): Parameters<BrowserFillFormParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_fill_form_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserFillForm(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserFillForm(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_fill_form", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Perform hover, move, or drag pointer interactions in a controlled tab.
    #[tool(
        name = "browser_pointer",
        description = "Perform a pointer 'hover', 'move', or 'drag' interaction in a controlled Chrome tab. endTarget is required for 'drag' and rejected otherwise; steps must be in 1..=50."
    )]
    pub async fn browser_pointer(
        &self,
        Parameters(params): Parameters<BrowserPointerParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_pointer_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserPointer(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserPointer(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_pointer", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Scroll the viewport or a target element in a controlled tab.
    #[tool(
        name = "browser_scroll",
        description = "Scroll the viewport or an optional target container in a controlled Chrome tab by finite CSS pixel deltas (deltaX, deltaY)."
    )]
    pub async fn browser_scroll(
        &self,
        Parameters(params): Parameters<BrowserScrollParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_scroll_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserScroll(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserScroll(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_scroll", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Accept or dismiss an active JavaScript dialog fenced by `dialogGeneration`.
    #[tool(
        name = "browser_dialog",
        description = "Accept or dismiss an active JavaScript alert/confirm/prompt/beforeunload dialog in a controlled Chrome tab using its fencing dialogGeneration."
    )]
    pub async fn browser_dialog(
        &self,
        Parameters(params): Parameters<BrowserDialogParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_dialog_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserDialog(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserDialog(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_dialog", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Wait for a condition in a controlled tab with IPC deadline headroom.
    #[tool(
        name = "browser_wait",
        description = "Wait for a condition (ref_state, text, url, load_state, dialog, download, or approval) in a controlled Chrome tab up to timeoutMs (1..=300000, default 30000). Extends the IPC deadline so timeouts return { satisfied: false } cleanly."
    )]
    pub async fn browser_wait(
        &self,
        Parameters(params): Parameters<BrowserWaitParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_wait_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let wait_timeout_ms = input
            .timeout_ms
            .map_or(DEFAULT_WAIT_TIMEOUT_MS, agy_protocol::SafeU64::get);
        let ipc_deadline_ms = resolve_wait_ipc_deadline_ms(wait_timeout_ms);

        match self
            .pool
            .call_command_with_deadline(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserWait(input),
                ipc_deadline_ms,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserWait(output) => match format_json_result_default(&output) {
                    Ok(result) => result,
                    Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                },
                other => Self::unexpected_response("browser_wait", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Read redacted console entries for a controlled tab.
    #[tool(
        name = "browser_console",
        description = "Read redacted console messages and uncaught exceptions from a controlled Chrome tab. Defaults to limit 100 (range 1..=500) and supports level, sinceSeq, and clear filters within the 8 MiB MCP output budget."
    )]
    pub async fn browser_console(
        &self,
        Parameters(params): Parameters<BrowserConsoleParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_console_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserConsole(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserConsole(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_console", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Read redacted network request/response entries for a controlled tab.
    #[tool(
        name = "browser_network",
        description = "Read redacted network requests and responses from a controlled Chrome tab. First call enables capture and does not replay prior network history. Defaults to limit 100 (range 1..=500) and supports urlPattern, statusMin, statusMax, includeBodies, sinceSeq, and clear filters within the 8 MiB MCP output budget."
    )]
    pub async fn browser_network(
        &self,
        Parameters(params): Parameters<BrowserNetworkParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_network_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserNetwork(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserNetwork(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_network", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// List recent Chrome downloads with redacted metadata and basename-only filenames.
    #[tool(
        name = "browser_downloads",
        description = "List recent Chrome downloads with basename-only filenames and attribution confidence (never exposing host filesystem paths). Defaults to limit 50 (range 1..=200) and supports tabId, state, and sinceMs filters within the 8 MiB MCP output budget."
    )]
    pub async fn browser_downloads(
        &self,
        Parameters(params): Parameters<BrowserDownloadsParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let input = match build_downloads_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserDownloads(input),
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserDownloads(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_downloads", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Evaluate a JavaScript expression in a controlled tab's main world.
    #[tool(
        name = "browser_eval",
        description = "Evaluate a non-empty JavaScript expression in a controlled Chrome tab's main world (or specified exact frameId). Supports awaitPromise, returnByValue, and approvalContinuation within the 8 MiB MCP output budget."
    )]
    pub async fn browser_eval(
        &self,
        Parameters(params): Parameters<BrowserEvalParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        let input = match build_eval_input(&params) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserEval(input),
                approval_continuation,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserEval(output) => match format_json_result_default(&output) {
                    Ok(result) => result,
                    Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                },
                other => Self::unexpected_response("browser_eval", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Hand control of a tab to the human operator and wait for completion or resolution.
    #[tool(
        name = "browser_request_human",
        description = "Request human intervention on a controlled Chrome tab (e.g. sign-in, CAPTCHA, or approval). Defaults to timeoutMs 120000 (clamped to 1000..=300000) and extends the IPC deadline by 5000 ms within the 8 MiB MCP output budget."
    )]
    pub async fn browser_request_human(
        &self,
        Parameters(params): Parameters<BrowserRequestHumanParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(handle) => handle,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let (input, ipc_deadline_ms) = match build_request_human_input(&params) {
            Ok(pair) => pair,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_deadline(
                requested_profile.as_ref(),
                session,
                CommandRequest::BrowserRequestHuman(input),
                ipc_deadline_ms,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserRequestHuman(output) => {
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_request_human", &other),
            },
            Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
        }
    }

    /// Stage 1..=64 local files inside the native host's private staging root and attach them
    /// to a file input element in a controlled tab.
    #[tool(
        name = "browser_upload_files",
        description = "Stage 1..=64 local files via the native host and assign them to a target file input in a controlled Chrome tab. Requires session. On APPROVAL_PENDING, retries carrying approvalContinuation reuse the exact cached staging IDs without re-staging."
    )]
    pub async fn browser_upload_files(
        &self,
        Parameters(params): Parameters<BrowserUploadFilesParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        let requested_profile = match parse_profile_id(params.profile_id.as_deref()) {
            Ok(id) => id,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        // Reject missing session BEFORE staging any files on the host.
        let session = match parse_session_handle(params.session.as_deref()) {
            Ok(Some(handle)) => handle,
            Ok(None) => {
                return McpBridgeError::protocol_error_to_call_result(&invalid_params_error(
                    "browser_upload_files requires a non-empty session handle",
                ));
            }
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let approval_continuation =
            match parse_approval_continuation(params.approval_continuation.as_ref()) {
                Ok(cont) => cont,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
        if let Err(err) = validate_upload_paths(&params.paths) {
            return McpBridgeError::protocol_error_to_call_result(&err);
        }
        let paths_hash = hash_upload_paths(&params.paths);
        // Validate target early before doing any IPC or staging work.
        if let Err(err) = crate::tools::parse_ref_target(&params.target) {
            return McpBridgeError::protocol_error_to_call_result(&err);
        }

        let total_deadline_ms = self
            .pool
            .default_deadline_ms()
            .clamp(1, agy_protocol::MAX_SAFE_INT);
        let deadline =
            tokio::time::Instant::now() + std::time::Duration::from_millis(total_deadline_ms);

        let discovered = match self
            .pool
            .discover_profiles_until(deadline, total_deadline_ms, &context.ct)
            .await
        {
            Ok(list) => list,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        let selected = match select_live_profile(&discovered, requested_profile.as_ref()) {
            Ok(profile) => profile.clone(),
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };
        let pinned_profile_id = selected.summary.profile_id.clone();
        let pinned_host_generation = selected.summary.host_generation.clone();
        let now_ms = Self::now_ms();

        // Always prune expired entries and invalidate entries from prior host generations.
        {
            let mut cache = self.lock_upload_cache();
            cache.prune_and_invalidate_profile(&pinned_profile_id, &pinned_host_generation, now_ms);
        }

        let staging_ids = if let Some(ref continuation) = approval_continuation {
            let key = UploadCacheKey {
                profile_id: pinned_profile_id.clone(),
                host_generation: pinned_host_generation.clone(),
                approval_id: continuation.approval_id.clone(),
            };
            let lookup = {
                let mut cache = self.lock_upload_cache();
                cache.lookup_for_retry(&key, &paths_hash, now_ms)
            };
            match lookup {
                UploadCacheLookup::Hit(ids) => ids,
                UploadCacheLookup::MissOrExpired => {
                    return McpBridgeError::protocol_error_to_call_result(&ProtocolError::new(
                        ErrorCode::ApprovalInvalidated,
                        "cached staged files for approvalContinuation are missing or expired; submit a fresh upload without approvalContinuation and obtain new approval",
                        false,
                        Outcome::NotStarted,
                    ));
                }
                UploadCacheLookup::HashMismatch => {
                    return McpBridgeError::protocol_error_to_call_result(&ProtocolError::new(
                        ErrorCode::ApprovalInvalidated,
                        "upload paths do not match the staged files bound to this approvalContinuation; cached entry evicted — submit a fresh upload and obtain new approval",
                        false,
                        Outcome::NotStarted,
                    ));
                }
            }
        } else {
            let stage_outcome = match self
                .pool
                .stage_files_until(
                    &discovered,
                    Some(&pinned_profile_id),
                    Some(&pinned_host_generation),
                    params.paths.clone(),
                    deadline,
                    total_deadline_ms,
                    context.ct.clone(),
                )
                .await
            {
                Ok(out) => out,
                Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
            };
            if stage_outcome.profile.profile_id != pinned_profile_id
                || stage_outcome.profile.host_generation != pinned_host_generation
            {
                return McpBridgeError::protocol_error_to_call_result(&ProtocolError::new(
                    ErrorCode::IpcDisconnected,
                    "host generation changed during file staging; please retry",
                    false,
                    Outcome::NotStarted,
                ));
            }
            stage_outcome
                .staged
                .into_iter()
                .map(|entry| entry.staging_id)
                .collect()
        };

        let input = match build_upload_files_input(&params, staging_ids.clone()) {
            Ok(inp) => inp,
            Err(err) => return McpBridgeError::protocol_error_to_call_result(&err),
        };

        match self
            .pool
            .call_command_with_approval_until(
                &discovered,
                Some(&pinned_profile_id),
                Some(&pinned_host_generation),
                Some(session),
                CommandRequest::BrowserUploadFiles(input),
                approval_continuation.clone(),
                deadline,
                total_deadline_ms,
                context.ct,
            )
            .await
        {
            Ok(outcome) => match outcome.response {
                CommandResponse::BrowserUploadFiles(output) => {
                    if let Some(ref cont) = approval_continuation {
                        let key = UploadCacheKey {
                            profile_id: pinned_profile_id,
                            host_generation: pinned_host_generation,
                            approval_id: cont.approval_id.clone(),
                        };
                        self.lock_upload_cache().remove(&key);
                    }
                    match format_json_result_default(&output) {
                        Ok(result) => result,
                        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
                    }
                }
                other => Self::unexpected_response("browser_upload_files", &other),
            },
            Err(err) => {
                if err.code == ErrorCode::ApprovalPending
                    && let Some(ref details_val) = err.details
                    && let Ok(details) =
                        serde_json::from_value::<ApprovalPendingDetails>(details_val.clone())
                {
                    let key = UploadCacheKey {
                        profile_id: pinned_profile_id,
                        host_generation: pinned_host_generation,
                        approval_id: details.approval_id,
                    };
                    self.lock_upload_cache().insert(
                        key,
                        paths_hash,
                        staging_ids,
                        details.expires_at_ms.get(),
                        Self::now_ms(),
                    );
                } else if let Some(ref cont) = approval_continuation {
                    let key = UploadCacheKey {
                        profile_id: pinned_profile_id,
                        host_generation: pinned_host_generation,
                        approval_id: cont.approval_id.clone(),
                    };
                    if is_unknown_or_expired_staging_error(&err) {
                        self.lock_upload_cache().remove(&key);
                        let mut wrapped = err.clone();
                        wrapped.message = format!(
                            "{} (cached staging invalidated; submit a fresh upload without approvalContinuation and obtain new approval)",
                            err.message
                        );
                        return McpBridgeError::protocol_error_to_call_result(&wrapped);
                    }
                    if matches!(
                        err.code,
                        ErrorCode::ApprovalRejected
                            | ErrorCode::ApprovalExpired
                            | ErrorCode::ApprovalInvalidated
                    ) {
                        self.lock_upload_cache().remove(&key);
                    }
                }
                McpBridgeError::protocol_error_to_call_result(&err)
            }
        }
    }
}

#[tool_handler(router = self.tool_router)]
impl ServerHandler for McpServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("agy-chrome", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Bridge to authenticated Chrome profiles via local OS-private IPC. Call browser_status first to inspect connected profiles and pass profileId when multiple profiles are connected.",
            )
    }
}

/// Run the stdio MCP server until the client disconnects or closes stdin.
///
/// Logs strictly to stderr via `tracing`; stdout is reserved exclusively for MCP JSON-RPC.
pub async fn run_stdio_mcp_server(pool: Arc<ClientPool>) -> Result<(), McpBridgeError> {
    let server = McpServer::new(pool);
    let running = server
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|err| std::io::Error::other(format!("MCP stdio init failed: {err}")))?;
    running
        .waiting()
        .await
        .map_err(|err| std::io::Error::other(format!("MCP server terminated with error: {err}")))?;
    Ok(())
}
