//! Official `rmcp` 3.17.1 stdio MCP server exposing the 23 live tools.

use crate::client_pool::ClientPool;
use crate::error::McpBridgeError;
use crate::server_dispatch::{
    CallMeta, dispatch_simple, dispatch_status, dispatch_with_approval, dispatch_with_deadline,
    to_json_call_result, unexpected_response, unwrap_call_result,
};
use crate::server_upload::dispatch_upload_files;
use crate::tools::{
    BrowserClickParams, BrowserConsoleParams, BrowserDialogParams, BrowserDownloadsParams,
    BrowserEvalParams, BrowserFillFormParams, BrowserNavigateParams, BrowserNetworkParams,
    BrowserPointerParams, BrowserPressKeyParams, BrowserReadTextParams, BrowserRequestHumanParams,
    BrowserScreenshotParams, BrowserScrollParams, BrowserSnapshotParams, BrowserStatusParams,
    BrowserTabClaimParams, BrowserTabListParams, BrowserTabOpenParams, BrowserTabReleaseParams,
    BrowserTypeParams, BrowserUploadFilesParams, BrowserWaitParams, DEFAULT_WAIT_TIMEOUT_MS,
    UploadStagingCache, build_click_input, build_console_input, build_dialog_input,
    build_downloads_input, build_eval_input, build_fill_form_input, build_navigate_input,
    build_network_input, build_pointer_input, build_press_key_input, build_read_text_input,
    build_request_human_input, build_screenshot_input, build_scroll_input, build_snapshot_input,
    build_tab_claim_input, build_tab_list_input, build_tab_open_input, build_tab_release_input,
    build_type_input, build_wait_input, format_json_result_default,
    format_read_text_result_default, format_screenshot_result_default,
    format_snapshot_result_default, json_success_result, resolve_wait_ipc_deadline_ms,
};
use agy_protocol::{CommandRequest, CommandResponse, ErrorCode, SnapshotSkipReason, TabOpenOutput};
use rmcp::handler::server::router::tool::ToolRouter;
use rmcp::handler::server::wrapper::Parameters;
use rmcp::model::{CallToolResult, Implementation, ServerCapabilities, ServerConfig};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ServerHandler, ServiceExt, tool, tool_handler, tool_router};
use std::sync::{Arc, Mutex};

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
}

fn format_tab_open_result(mut output: TabOpenOutput) -> CallToolResult {
    // Defense-in-depth: never expose resumeCredential to MCP callers.
    if let Some(ref mut lease) = output.lease {
        lease.resume_credential = None;
    }
    match format_json_result_default(&output) {
        Ok(result) => result,
        Err(err) if err.code == ErrorCode::PayloadTooLarge && output.snapshot.is_some() => {
            output.snapshot = None;
            output.snapshot_settled = None;
            output.snapshot_skipped_reason = Some(SnapshotSkipReason::OutputBudgetExceeded);
            to_json_call_result(&output)
        }
        Err(err) => McpBridgeError::protocol_error_to_call_result(&err),
    }
}

#[tool_router]
impl McpServer {
    /// Report connected Chrome profiles, active profile status, controlled tabs, and active dialogs.
    #[tool(
        name = "browser_status",
        description = "Inspect connected Chrome profiles, active profile state, controlled tabs, pending approvals, and active JavaScript dialogs. Returns connected: false with empty arrays when no profile is connected.",
        annotations(
            title = "Browser Status",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_status(
        &self,
        Parameters(params): Parameters<BrowserStatusParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_status(&self.pool, params, context).await
    }

    /// List open Chrome tabs in the selected profile.
    #[tool(
        name = "browser_tab_list",
        description = "List open Chrome tabs in the selected profile. Returns controlled tabs by default; set includeAll to true to include uncontrolled tabs.",
        annotations(
            title = "List Tabs",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_tab_list(
        &self,
        Parameters(params): Parameters<BrowserTabListParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::profile_only(params.profile_id.as_deref()),
            || {
                Ok(CommandRequest::BrowserTabList(build_tab_list_input(
                    &params,
                )))
            },
            context,
            |resp| match resp {
                CommandResponse::BrowserTabList(output) => json_success_result(&output),
                other => unexpected_response("browser_tab_list", &other),
            },
        )
        .await
    }

    /// Open a browser tab to the specified URL (use `"about:blank"` for a blank tab).
    #[tool(
        name = "browser_tab_open",
        description = "Open a new Chrome tab to the specified URL (use 'about:blank' for a blank tab) and optionally claim a control lease. Set includeSnapshot to true (cannot be combined with claim: false) to return a compact inline snapshot (to help keep output inline under 10 KiB) within the 8 MiB MCP output budget.",
        annotations(
            title = "Open Tab",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_tab_open(
        &self,
        Parameters(params): Parameters<BrowserTabOpenParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::profile_with_approval(
                params.profile_id.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_tab_open_input(&params).map(CommandRequest::BrowserTabOpen),
            context,
            |resp| match resp {
                CommandResponse::BrowserTabOpen(output) => format_tab_open_result(output),
                other => unexpected_response("browser_tab_open", &other),
            },
        )
        .await
    }

    /// Claim a control lease on an existing Chrome tab.
    #[tool(
        name = "browser_tab_claim",
        description = "Claim a fenced control lease on an existing Chrome tab. Set takeover to true to atomically displace an existing lease. Never exposes resumeCredential.",
        annotations(
            title = "Claim Tab Lease",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_tab_claim(
        &self,
        Parameters(params): Parameters<BrowserTabClaimParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::profile_with_approval(
                params.profile_id.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || {
                Ok(CommandRequest::BrowserTabClaim(build_tab_claim_input(
                    &params,
                )))
            },
            context,
            |resp| match resp {
                CommandResponse::BrowserTabClaim(mut output) => {
                    // Defense-in-depth: never expose resumeCredential to MCP callers.
                    output.lease.resume_credential = None;
                    json_success_result(&output)
                }
                other => unexpected_response("browser_tab_claim", &other),
            },
        )
        .await
    }

    /// Release a control lease on a controlled Chrome tab, optionally closing it.
    #[tool(
        name = "browser_tab_release",
        description = "Release a fenced control lease on a controlled Chrome tab and optionally close the tab when closeTab is true.",
        annotations(
            title = "Release Tab Lease",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_tab_release(
        &self,
        Parameters(params): Parameters<BrowserTabReleaseParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || {
                Ok(CommandRequest::BrowserTabRelease(build_tab_release_input(
                    &params,
                )))
            },
            context,
            |resp| match resp {
                CommandResponse::BrowserTabRelease(output) => json_success_result(&output),
                other => unexpected_response("browser_tab_release", &other),
            },
        )
        .await
    }

    /// Capture an accessibility and DOM snapshot of a controlled tab.
    #[tool(
        name = "browser_snapshot",
        description = "Capture an accessibility and DOM snapshot of a controlled Chrome tab with fenced @eN element references and untrusted content provenance metadata. Set compact to true to omit redundant refs entries (emitting refs: []) and skip unused box measurements. Prefer compact: true (and interactiveOnly: true on prose-heavy pages) to help keep output inline under 10 KiB.",
        annotations(
            title = "Capture Accessibility Snapshot",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_snapshot(
        &self,
        Parameters(params): Parameters<BrowserSnapshotParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_snapshot_input(&params).map(CommandRequest::BrowserSnapshot),
            context,
            |resp| match resp {
                CommandResponse::BrowserSnapshot(output) => {
                    unwrap_call_result(format_snapshot_result_default(output))
                }
                other => unexpected_response("browser_snapshot", &other),
            },
        )
        .await
    }

    /// Read text from a controlled tab (page, frame, ref, or viewport coordinates).
    #[tool(
        name = "browser_read_text",
        description = "Read text from a controlled Chrome tab (full page, frameId, @eN ref, or viewport coordinates) wrapped in untrusted content provenance metadata.",
        annotations(
            title = "Read Page Text",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_read_text(
        &self,
        Parameters(params): Parameters<BrowserReadTextParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_read_text_input(&params).map(CommandRequest::BrowserReadText),
            context,
            |resp| match resp {
                CommandResponse::BrowserReadText(output) => {
                    unwrap_call_result(format_read_text_result_default(output))
                }
                other => unexpected_response("browser_read_text", &other),
            },
        )
        .await
    }

    /// Navigate a controlled tab (`goto`, `back`, `forward`, or `reload`).
    #[tool(
        name = "browser_navigate",
        description = "Navigate a controlled Chrome tab using action 'goto', 'back', 'forward', or 'reload'. Set includeSnapshot to true to return a compact inline post-action snapshot within the 8 MiB MCP output budget.",
        annotations(
            title = "Navigate Tab",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_navigate(
        &self,
        Parameters(params): Parameters<BrowserNavigateParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_navigate_input(&params).map(CommandRequest::BrowserNavigate),
            context,
            |resp| match resp {
                CommandResponse::BrowserNavigate(output) => to_json_call_result(&output),
                other => unexpected_response("browser_navigate", &other),
            },
        )
        .await
    }

    /// Capture a screenshot of a controlled tab, enforcing the 8 MiB MCP output budget.
    #[tool(
        name = "browser_screenshot",
        description = "Capture a screenshot of a controlled Chrome tab, returning an image content block plus metadata JSON within the 8 MiB MCP output budget. Supports fullPage, clip, and annotate (Set-of-Mark overlays).",
        annotations(
            title = "Capture Screenshot",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_screenshot(
        &self,
        Parameters(params): Parameters<BrowserScreenshotParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_screenshot_input(&params).map(CommandRequest::BrowserScreenshot),
            context,
            |resp| match resp {
                CommandResponse::BrowserScreenshot(output) => {
                    unwrap_call_result(format_screenshot_result_default(output))
                }
                other => unexpected_response("browser_screenshot", &other),
            },
        )
        .await
    }

    /// Click an element reference or viewport coordinates in a controlled tab.
    #[tool(
        name = "browser_click",
        description = "Click a fenced @eN element reference or viewport CSS coordinates in a controlled Chrome tab. Supports mouse button, clickCount (1..=3), modifiers, force, and includeSnapshot.",
        annotations(
            title = "Click Element",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_click(
        &self,
        Parameters(params): Parameters<BrowserClickParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_click_input(&params).map(CommandRequest::BrowserClick),
            context,
            |resp| match resp {
                CommandResponse::BrowserClick(output) => to_json_call_result(&output),
                other => unexpected_response("browser_click", &other),
            },
        )
        .await
    }

    /// Type text into a targeted or currently focused element in a controlled tab.
    #[tool(
        name = "browser_type",
        description = "Type text into an optional target element or the currently focused element in a controlled Chrome tab. Supports clearFirst, submit, delayMs (0..=2000), and includeSnapshot.",
        annotations(
            title = "Type Text",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_type(
        &self,
        Parameters(params): Parameters<BrowserTypeParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_type_input(&params).map(CommandRequest::BrowserType),
            context,
            |resp| match resp {
                CommandResponse::BrowserType(output) => to_json_call_result(&output),
                other => unexpected_response("browser_type", &other),
            },
        )
        .await
    }

    /// Press a keyboard key with optional modifiers in a controlled tab.
    #[tool(
        name = "browser_press_key",
        description = "Dispatch a key press (with optional modifiers and target element focus) in a controlled Chrome tab. Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Press Key",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_press_key(
        &self,
        Parameters(params): Parameters<BrowserPressKeyParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_press_key_input(&params).map(CommandRequest::BrowserPressKey),
            context,
            |resp| match resp {
                CommandResponse::BrowserPressKey(output) => to_json_call_result(&output),
                other => unexpected_response("browser_press_key", &other),
            },
        )
        .await
    }

    /// Fill one or more form fields in a controlled tab and optionally submit.
    #[tool(
        name = "browser_fill_form",
        description = "Fill 1..=64 form fields (text, select, checkbox, or radio) in a controlled Chrome tab and optionally click submitTarget. Rejects radio value 'false' because checked radios cannot be unchecked by clicking. Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Fill Form",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_fill_form(
        &self,
        Parameters(params): Parameters<BrowserFillFormParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_fill_form_input(&params).map(CommandRequest::BrowserFillForm),
            context,
            |resp| match resp {
                CommandResponse::BrowserFillForm(output) => to_json_call_result(&output),
                other => unexpected_response("browser_fill_form", &other),
            },
        )
        .await
    }

    /// Perform hover, move, or drag pointer interactions in a controlled tab.
    #[tool(
        name = "browser_pointer",
        description = "Perform a pointer 'hover', 'move', or 'drag' interaction in a controlled Chrome tab. endTarget is required for 'drag' and rejected otherwise; steps must be in 1..=50. Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Pointer Interaction",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_pointer(
        &self,
        Parameters(params): Parameters<BrowserPointerParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_pointer_input(&params).map(CommandRequest::BrowserPointer),
            context,
            |resp| match resp {
                CommandResponse::BrowserPointer(output) => to_json_call_result(&output),
                other => unexpected_response("browser_pointer", &other),
            },
        )
        .await
    }

    /// Scroll the viewport or a target element in a controlled tab.
    #[tool(
        name = "browser_scroll",
        description = "Scroll the viewport or an optional target container in a controlled Chrome tab by finite CSS pixel deltas (deltaX, deltaY). Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Scroll Page",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn browser_scroll(
        &self,
        Parameters(params): Parameters<BrowserScrollParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_scroll_input(&params).map(CommandRequest::BrowserScroll),
            context,
            |resp| match resp {
                CommandResponse::BrowserScroll(output) => to_json_call_result(&output),
                other => unexpected_response("browser_scroll", &other),
            },
        )
        .await
    }

    /// Accept or dismiss an active JavaScript dialog fenced by `dialogGeneration`.
    #[tool(
        name = "browser_dialog",
        description = "Accept or dismiss an active JavaScript alert/confirm/prompt/beforeunload dialog in a controlled Chrome tab using its fencing dialogGeneration. Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Handle JavaScript Dialog",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_dialog(
        &self,
        Parameters(params): Parameters<BrowserDialogParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_dialog_input(&params).map(CommandRequest::BrowserDialog),
            context,
            |resp| match resp {
                CommandResponse::BrowserDialog(output) => to_json_call_result(&output),
                other => unexpected_response("browser_dialog", &other),
            },
        )
        .await
    }

    /// Wait for a condition in a controlled tab with IPC deadline headroom.
    #[tool(
        name = "browser_wait",
        description = "Wait for a condition (ref_state, text, url, load_state, dialog, download, or approval) in a controlled Chrome tab up to timeoutMs (1..=300000, default 30000). Extends the IPC deadline so timeouts return { satisfied: false } cleanly. Set includeSnapshot to true to return a compact inline post-wait snapshot (ignored when condition.kind is 'approval').",
        annotations(
            title = "Wait for Condition",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_wait(
        &self,
        Parameters(params): Parameters<BrowserWaitParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_deadline(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || {
                let input = build_wait_input(&params)?;
                let wait_timeout_ms = input
                    .timeout_ms
                    .map_or(DEFAULT_WAIT_TIMEOUT_MS, agy_protocol::SafeU64::get);
                let ipc_deadline_ms = resolve_wait_ipc_deadline_ms(wait_timeout_ms);
                Ok((CommandRequest::BrowserWait(input), ipc_deadline_ms))
            },
            context,
            |resp| match resp {
                CommandResponse::BrowserWait(output) => to_json_call_result(&output),
                other => unexpected_response("browser_wait", &other),
            },
        )
        .await
    }

    /// Read redacted console entries for a controlled tab.
    #[tool(
        name = "browser_console",
        description = "Read redacted console messages and uncaught exceptions from a controlled Chrome tab. Defaults to limit 100 (range 1..=500) and supports level, sinceSeq, and clear filters within the 8 MiB MCP output budget.",
        annotations(
            title = "Read Console Messages",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn browser_console(
        &self,
        Parameters(params): Parameters<BrowserConsoleParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_console_input(&params).map(CommandRequest::BrowserConsole),
            context,
            |resp| match resp {
                CommandResponse::BrowserConsole(output) => to_json_call_result(&output),
                other => unexpected_response("browser_console", &other),
            },
        )
        .await
    }

    /// Read redacted network request/response entries for a controlled tab.
    #[tool(
        name = "browser_network",
        description = "Read redacted network requests and responses from a controlled Chrome tab. First call enables capture and does not replay prior network history. Defaults to limit 100 (range 1..=500) and supports urlPattern, statusMin, statusMax, includeBodies, sinceSeq, and clear filters within the 8 MiB MCP output budget.",
        annotations(
            title = "Read Network Telemetry",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn browser_network(
        &self,
        Parameters(params): Parameters<BrowserNetworkParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_network_input(&params).map(CommandRequest::BrowserNetwork),
            context,
            |resp| match resp {
                CommandResponse::BrowserNetwork(output) => to_json_call_result(&output),
                other => unexpected_response("browser_network", &other),
            },
        )
        .await
    }

    /// List recent Chrome downloads with redacted metadata and basename-only filenames.
    #[tool(
        name = "browser_downloads",
        description = "List recent Chrome downloads with basename-only filenames and attribution confidence (never exposing host filesystem paths). Defaults to limit 50 (range 1..=200) and supports tabId, state, and sinceMs filters within the 8 MiB MCP output budget.",
        annotations(
            title = "List Downloads",
            read_only_hint = true,
            destructive_hint = false,
            idempotent_hint = true,
            open_world_hint = false
        )
    )]
    pub async fn browser_downloads(
        &self,
        Parameters(params): Parameters<BrowserDownloadsParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_simple(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || build_downloads_input(&params).map(CommandRequest::BrowserDownloads),
            context,
            |resp| match resp {
                CommandResponse::BrowserDownloads(output) => to_json_call_result(&output),
                other => unexpected_response("browser_downloads", &other),
            },
        )
        .await
    }

    /// Evaluate a JavaScript expression in a controlled tab's main world.
    #[tool(
        name = "browser_eval",
        description = "Evaluate a non-empty JavaScript expression in a controlled Chrome tab's main world (or specified exact frameId). Supports awaitPromise, returnByValue, and approvalContinuation within the 8 MiB MCP output budget.",
        annotations(
            title = "Evaluate JavaScript",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_eval(
        &self,
        Parameters(params): Parameters<BrowserEvalParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_approval(
            &self.pool,
            CallMeta::full(
                params.profile_id.as_deref(),
                params.session.as_deref(),
                params.approval_continuation.as_ref(),
            ),
            || build_eval_input(&params).map(CommandRequest::BrowserEval),
            context,
            |resp| match resp {
                CommandResponse::BrowserEval(output) => to_json_call_result(&output),
                other => unexpected_response("browser_eval", &other),
            },
        )
        .await
    }

    /// Hand control of a tab to the human operator and wait for completion or resolution.
    #[tool(
        name = "browser_request_human",
        description = "Request human intervention on a controlled Chrome tab (e.g. sign-in, CAPTCHA, or approval). Defaults to timeoutMs 120000 (clamped to 1000..=300000) and extends the IPC deadline by 5000 ms within the 8 MiB MCP output budget.",
        annotations(
            title = "Request Human Intervention",
            read_only_hint = false,
            destructive_hint = false,
            idempotent_hint = false,
            open_world_hint = false
        )
    )]
    pub async fn browser_request_human(
        &self,
        Parameters(params): Parameters<BrowserRequestHumanParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_with_deadline(
            &self.pool,
            CallMeta::with_session(params.profile_id.as_deref(), params.session.as_deref()),
            || {
                let (input, ipc_deadline_ms) = build_request_human_input(&params)?;
                Ok((CommandRequest::BrowserRequestHuman(input), ipc_deadline_ms))
            },
            context,
            |resp| match resp {
                CommandResponse::BrowserRequestHuman(output) => to_json_call_result(&output),
                other => unexpected_response("browser_request_human", &other),
            },
        )
        .await
    }

    /// Stage 1..=64 local files inside the native host's private staging root and attach them
    /// to a file input element in a controlled tab.
    #[tool(
        name = "browser_upload_files",
        description = "Stage 1..=64 local files via the native host and assign them to a target file input in a controlled Chrome tab. Requires session. On APPROVAL_PENDING, retries carrying approvalContinuation reuse the exact cached staging IDs without re-staging. Set includeSnapshot to true to return a compact inline post-action snapshot.",
        annotations(
            title = "Upload Local Files",
            read_only_hint = false,
            destructive_hint = true,
            idempotent_hint = false,
            open_world_hint = true
        )
    )]
    pub async fn browser_upload_files(
        &self,
        Parameters(params): Parameters<BrowserUploadFilesParams>,
        context: RequestContext<RoleServer>,
    ) -> CallToolResult {
        dispatch_upload_files(&self.pool, &self.upload_cache, params, context).await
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
