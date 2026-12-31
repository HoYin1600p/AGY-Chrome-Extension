//! MCP tool parameter definitions and result formatters for the 23 live tools.

pub mod actions;
pub mod m4;

pub use actions::{
    ApprovalStatusParam, BrowserClickParams, BrowserDialogParams, BrowserFillFormParams,
    BrowserPointerParams, BrowserPressKeyParams, BrowserScrollParams, BrowserTypeParams,
    BrowserWaitParams, DEFAULT_WAIT_TIMEOUT_MS, DialogActionParam, DownloadStateParam,
    ElementWaitStateParam, FormFieldEntryParam, FormFieldKindParam, KeyModifierParam,
    MAX_ACTION_TEXT_BYTES, MAX_CLICK_COUNT, MAX_FILL_FORM_FIELDS, MAX_KEY_BYTES, MAX_POINTER_STEPS,
    MAX_TYPE_DELAY_MS, MAX_WAIT_IPC_DEADLINE_MS, MAX_WAIT_TIMEOUT_MS, MIN_CLICK_COUNT,
    MIN_FILL_FORM_FIELDS, MIN_POINTER_STEPS, MIN_WAIT_IPC_DEADLINE_MS, MIN_WAIT_TIMEOUT_MS,
    MouseButtonParam, PointerActionParam, ScrollBehaviorParam, WAIT_IPC_DEADLINE_GRACE_MS,
    WaitConditionParam, WaitLoadStateParam, build_click_input, build_dialog_input,
    build_fill_form_input, build_pointer_input, build_press_key_input, build_scroll_input,
    build_type_input, build_wait_input, parse_wait_condition, resolve_wait_ipc_deadline_ms,
};
pub use m4::{
    ApprovalContinuationParam, BrowserConsoleParams, BrowserDownloadsParams, BrowserEvalParams,
    BrowserNetworkParams, BrowserRequestHumanParams, BrowserUploadFilesParams, ConsoleLevelParam,
    DEFAULT_CONSOLE_LIMIT, DEFAULT_DOWNLOADS_LIMIT, DEFAULT_NETWORK_LIMIT,
    DEFAULT_REQUEST_HUMAN_TIMEOUT_MS, MAX_CONSOLE_LIMIT, MAX_DOWNLOADS_LIMIT, MAX_NETWORK_LIMIT,
    MAX_REQUEST_HUMAN_TIMEOUT_MS, MAX_UPLOAD_CACHE_ENTRIES, MIN_REQUEST_HUMAN_TIMEOUT_MS,
    REQUEST_HUMAN_IPC_GRACE_MS, UploadCacheEntry, UploadCacheKey, UploadCacheLookup,
    UploadStagingCache, build_console_input, build_downloads_input, build_eval_input,
    build_network_input, build_request_human_input, build_upload_files_input,
    clamp_request_human_timeout_ms, hash_upload_paths, is_unknown_or_expired_staging_error,
    parse_approval_continuation, resolve_request_human_ipc_deadline_ms, validate_upload_paths,
};

use crate::error::invalid_params_error;
use agy_protocol::{
    AttachmentGeneration, DEFAULT_MCP_OUTPUT_BUDGET_BYTES, DocumentGeneration, ElementRef,
    ErrorCode, LoadState, MAX_SCREENSHOT_MAX_DIMENSION, MAX_SCREENSHOT_QUALITY,
    MIN_SCREENSHOT_MAX_DIMENSION, MIN_SCREENSHOT_QUALITY, NavigateAction, NavigateInput, Outcome,
    ProfileId, ProfileSummary, ProtocolError, ReadTextInput, ReadTextOutput, RefTarget,
    ScreenshotFormat, ScreenshotInput, ScreenshotOutput, SessionHandle, SnapshotInput,
    SnapshotOutput, StatusInput, TabClaimInput, TabListInput, TabOpenInput, TabReleaseInput,
    ViewportRect,
};
use rmcp::model::{CallToolResult, ContentBlock};
use rmcp::schemars::JsonSchema;
use serde::Deserialize;

/// Declare a snake_case wire parameter enum mirroring an `agy_protocol` enum
/// along with its `From<Param> for Target` conversion.
macro_rules! define_wire_enum {
    (
        $(#[$meta:meta])*
        pub enum $name:ident => $target:ty {
            $($variant:ident),+ $(,)?
        }
    ) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
        #[schemars(crate = "rmcp::schemars")]
        #[serde(rename_all = "snake_case")]
        pub enum $name {
            $($variant,)+
        }

        impl From<$name> for $target {
            fn from(value: $name) -> Self {
                match value {
                    $($name::$variant => Self::$variant,)+
                }
            }
        }
    };
}
pub(crate) use define_wire_enum;

/// Maximum `maxBytes` accepted by `browser_read_text`.
pub const MAX_READ_TEXT_BYTES: u32 = 1_048_576;

define_wire_enum! {
    /// Navigation action for `browser_navigate`.
    pub enum NavigateActionParam => NavigateAction {
        Goto,
        Back,
        Forward,
        Reload,
    }
}

define_wire_enum! {
    /// Supported load wait target for `browser_navigate`.
    pub enum LoadStateParam => LoadState {
        Commit,
        Load,
    }
}

define_wire_enum! {
    /// Image format for `browser_screenshot`.
    pub enum ScreenshotFormatParam => ScreenshotFormat {
        Jpeg,
        Webp,
        Png,
    }
}

/// Rectangle in root visual-viewport CSS pixels for clipped screenshots.
#[derive(Debug, Clone, Copy, PartialEq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewportRectParam {
    /// Left edge in root visual-viewport CSS pixels.
    pub x: f64,
    /// Top edge in root visual-viewport CSS pixels.
    pub y: f64,
    /// Rectangle width in CSS pixels (must be finite and positive).
    pub width: f64,
    /// Rectangle height in CSS pixels (must be finite and positive).
    pub height: f64,
}

/// Target specified either by snapshot element reference or viewport CSS coordinates.
#[derive(Debug, Clone, PartialEq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RefTargetParam {
    /// Target an element using its snapshot-bound `@eN` reference.
    Ref {
        /// Snapshot element reference formatted as `@e<N>`.
        #[serde(rename = "ref")]
        element_ref: String,
        /// Optional frame identifier containing the ref.
        #[serde(default, rename = "frameId")]
        frame_id: Option<String>,
        /// Required attachment generation fencing token (canonical decimal u64 string).
        #[serde(rename = "expectedAttachmentGeneration")]
        expected_attachment_generation: String,
        /// Optional document generation fencing token (canonical decimal u64 string).
        #[serde(default, rename = "expectedDocumentGeneration")]
        expected_document_generation: Option<String>,
    },
    /// Target an element using root visual-viewport CSS pixel coordinates.
    Coords {
        /// Horizontal coordinate in root visual-viewport CSS pixels.
        x: f64,
        /// Vertical coordinate in root visual-viewport CSS pixels.
        y: f64,
        /// Required document generation fencing token (canonical decimal u64 string).
        #[serde(rename = "expectedDocumentGeneration")]
        expected_document_generation: String,
    },
}

/// Parameters for `browser_status`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserStatusParams {
    /// Optional target Chrome profile ID (passed in `RequestEnvelope.profileId`).
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_tab_list`.
#[derive(Debug, Clone, Default, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTabListParams {
    /// When `true`, include uncontrolled tabs in addition to leased tabs.
    #[serde(default)]
    pub include_all: Option<bool>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_tab_open`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTabOpenParams {
    /// Destination URL to open (use `"about:blank"` for a blank tab).
    pub url: String,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Whether to activate the opened tab.
    #[serde(default)]
    pub active: Option<bool>,
    /// Whether to immediately claim a control lease on the opened tab.
    #[serde(default)]
    pub claim: Option<bool>,
    /// Optional existing window ID in which to open the tab.
    #[serde(default)]
    pub window_id: Option<u32>,
    /// When `true`, capture a compact inline snapshot after claiming and waiting for initial load.
    /// Rejected with `INVALID_PARAMS` when combined with `claim: false`.
    #[serde(default)]
    pub include_snapshot: Option<bool>,
    /// Optional continuation token resuming a previously approved tab open.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
}

/// Parameters for `browser_tab_claim`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTabClaimParams {
    /// Target tab ID to claim.
    pub tab_id: u32,
    /// When `true`, atomically displace an existing control lease on the tab.
    #[serde(default)]
    pub takeover: Option<bool>,
    /// Optional human-readable reason for claiming or taking over the tab.
    #[serde(default)]
    pub reason: Option<String>,
    /// Optional continuation token resuming a previously approved takeover claim.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_tab_release`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTabReleaseParams {
    /// Controlled tab ID to release.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// When `true`, also close the tab after releasing its lease.
    #[serde(default)]
    pub close_tab: Option<bool>,
    /// Optional continuation token resuming a previously approved tab close.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_snapshot`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserSnapshotParams {
    /// Controlled tab ID to snapshot.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Include hidden accessibility/DOM nodes.
    #[serde(default)]
    pub include_hidden: Option<bool>,
    /// Maximum traversal depth.
    #[serde(default)]
    pub max_depth: Option<u32>,
    /// Maximum number of nodes to return.
    #[serde(default)]
    pub max_nodes: Option<u32>,
    /// Optional frame ID to restrict the snapshot to.
    #[serde(default)]
    pub frame_id: Option<String>,
    /// When `true`, include only interactive semantic elements; active `dialog`/`alertdialog`/`alert` modals also retain bounded non-ref header, heading, and concise body text.
    #[serde(default)]
    pub interactive_only: Option<bool>,
    /// When `true`, return a compact snapshot that omits redundant `refs` entries (emitting `refs: []`) and skips unused box measurements. Defaults to `false`.
    #[serde(default)]
    pub compact: Option<bool>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_read_text`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserReadTextParams {
    /// Controlled tab ID to read text from.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Optional element ref or viewport coordinate target.
    #[serde(default)]
    pub target: Option<RefTargetParam>,
    /// Maximum UTF-8 bytes to return.
    #[serde(default)]
    pub max_bytes: Option<u32>,
    /// Optional frame ID to read text from.
    #[serde(default)]
    pub frame_id: Option<String>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_navigate`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserNavigateParams {
    /// Target tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Navigation action (`goto`, `back`, `forward`, or `reload`).
    pub action: NavigateActionParam,
    /// Target URL (required when `action` is `goto`).
    #[serde(default)]
    pub url: Option<String>,
    /// Optional navigation completion state (`commit` or `load`).
    #[serde(default)]
    pub wait_until: Option<LoadStateParam>,
    /// When `true`, return a compact inline post-action snapshot in `delta.snapshot` + `delta.snapshotSettled`, or `delta.snapshotSkippedReason`.
    #[serde(default)]
    pub include_snapshot: Option<bool>,
    /// Optional continuation token resuming a previously approved navigation.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

/// Parameters for `browser_screenshot`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserScreenshotParams {
    /// Target tab ID.
    pub tab_id: u32,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
    /// Output image format (`jpeg`, `webp`, or `png`).
    #[serde(default)]
    pub format: Option<ScreenshotFormatParam>,
    /// JPEG/WebP compression quality (`1..=100`).
    #[serde(default)]
    pub quality: Option<u8>,
    /// When `true`, capture the full scrollable page rather than just the viewport.
    #[serde(default)]
    pub full_page: Option<bool>,
    /// Maximum width or height in pixels (`1..=16384`).
    #[serde(default)]
    pub max_dimension: Option<u32>,
    /// When `true`, overlay Set-of-Mark `@eN` labels onto the captured image.
    #[serde(default)]
    pub annotate: Option<bool>,
    /// Optional clip rectangle in root visual-viewport CSS pixels.
    #[serde(default)]
    pub clip: Option<ViewportRectParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
}

pub(crate) fn normalize_true_flag(flag: Option<bool>) -> Option<bool> {
    flag.filter(|&v| v)
}

pub(crate) fn map_invalid_field<T, E: std::fmt::Display>(
    field: &str,
    result: Result<T, E>,
) -> Result<T, ProtocolError> {
    result.map_err(|err| invalid_params_error(format!("invalid {field}: {err}")))
}

pub(crate) fn parse_optional_field<I, T, E: std::fmt::Display>(
    field: &str,
    raw: Option<I>,
    parse: impl FnOnce(I) -> Result<T, E>,
) -> Result<Option<T>, ProtocolError> {
    raw.map(|value| map_invalid_field(field, parse(value)))
        .transpose()
}

pub(crate) fn validate_range<T: Ord + std::fmt::Display + Copy>(
    field: &str,
    value: T,
    min: T,
    max: T,
) -> Result<(), ProtocolError> {
    if !(min..=max).contains(&value) {
        return Err(invalid_params_error(format!(
            "{field} must be in {min}..={max}, got {value}"
        )));
    }
    Ok(())
}

pub(crate) fn validate_optional_range<T: Ord + std::fmt::Display + Copy>(
    field: &str,
    value: Option<T>,
    min: T,
    max: T,
) -> Result<(), ProtocolError> {
    if let Some(v) = value {
        validate_range(field, v, min, max)?;
    }
    Ok(())
}

pub(crate) fn validate_max_bytes(
    field: &str,
    value: &str,
    max_bytes: usize,
) -> Result<(), ProtocolError> {
    if value.len() > max_bytes {
        return Err(invalid_params_error(format!(
            "{field} exceeds maximum length of {max_bytes} bytes (got {})",
            value.len()
        )));
    }
    Ok(())
}

pub(crate) fn validate_slice_len(
    field: &str,
    len: usize,
    min: usize,
    max: usize,
) -> Result<(), ProtocolError> {
    if !(min..=max).contains(&len) {
        return Err(invalid_params_error(format!(
            "{field} must contain between {min} and {max} entries, got {len}"
        )));
    }
    Ok(())
}

pub(crate) fn check_finite_pair(x: f64, y: f64, message: &str) -> Result<(), ProtocolError> {
    if !x.is_finite() || !y.is_finite() {
        return Err(invalid_params_error(message));
    }
    Ok(())
}

pub(crate) fn parse_optional_ref_target(
    target: Option<&RefTargetParam>,
) -> Result<Option<RefTarget>, ProtocolError> {
    target.map(parse_ref_target).transpose()
}

/// Parse and validate a [`ViewportRectParam`] into a wire [`ViewportRect`].
pub fn parse_viewport_rect(rect: &ViewportRectParam) -> Result<ViewportRect, ProtocolError> {
    check_finite_pair(rect.x, rect.y, "clip x and y must be finite numbers")?;
    if !rect.width.is_finite() || rect.width <= 0.0 {
        return Err(invalid_params_error(
            "clip width must be a finite positive number",
        ));
    }
    if !rect.height.is_finite() || rect.height <= 0.0 {
        return Err(invalid_params_error(
            "clip height must be a finite positive number",
        ));
    }
    Ok(ViewportRect {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
    })
}

/// Parse and validate a [`RefTargetParam`] into a wire [`RefTarget`].
pub fn parse_ref_target(target: &RefTargetParam) -> Result<RefTarget, ProtocolError> {
    match target {
        RefTargetParam::Ref {
            element_ref,
            frame_id,
            expected_attachment_generation,
            expected_document_generation,
        } => {
            let parsed_ref = map_invalid_field("target ref", ElementRef::new(element_ref))?;
            let parsed_att_gen = map_invalid_field(
                "expectedAttachmentGeneration",
                AttachmentGeneration::new(expected_attachment_generation),
            )?;
            let parsed_doc_gen = parse_optional_field(
                "expectedDocumentGeneration",
                expected_document_generation.as_deref(),
                DocumentGeneration::new,
            )?;
            Ok(RefTarget::Ref {
                element_ref: parsed_ref,
                frame_id: frame_id.clone(),
                expected_attachment_generation: parsed_att_gen,
                expected_document_generation: parsed_doc_gen,
            })
        }
        RefTargetParam::Coords {
            x,
            y,
            expected_document_generation,
        } => {
            check_finite_pair(*x, *y, "target coords x and y must be finite numbers")?;
            let parsed_doc_gen = map_invalid_field(
                "expectedDocumentGeneration",
                DocumentGeneration::new(expected_document_generation),
            )?;
            Ok(RefTarget::Coords {
                x: *x,
                y: *y,
                expected_document_generation: parsed_doc_gen,
            })
        }
    }
}

/// Parse an optional `profileId` string into a validated [`ProfileId`].
pub fn parse_profile_id(raw: Option<&str>) -> Result<Option<ProfileId>, ProtocolError> {
    parse_optional_field("profileId", raw, ProfileId::new)
}

/// Parse an optional `session` string into a validated [`SessionHandle`].
pub fn parse_session_handle(raw: Option<&str>) -> Result<Option<SessionHandle>, ProtocolError> {
    parse_optional_field("session handle", raw, SessionHandle::new)
}

/// Build the validated `StatusInput` wire payload.
#[must_use]
pub fn build_status_input() -> StatusInput {
    StatusInput {}
}

/// Build the validated `TabListInput` wire payload.
#[must_use]
pub fn build_tab_list_input(params: &BrowserTabListParams) -> TabListInput {
    TabListInput {
        include_all: params.include_all,
    }
}

/// Build the validated `TabOpenInput` wire payload.
pub fn build_tab_open_input(params: &BrowserTabOpenParams) -> Result<TabOpenInput, ProtocolError> {
    if params.url.trim().is_empty() {
        return Err(invalid_params_error(
            "browser_tab_open requires a non-empty url",
        ));
    }
    if params.include_snapshot == Some(true) && params.claim == Some(false) {
        return Err(invalid_params_error(
            "browser_tab_open includeSnapshot=true cannot be combined with claim=false",
        ));
    }
    Ok(TabOpenInput {
        url: params.url.clone(),
        active: params.active,
        claim: params.claim,
        window_id: params.window_id,
        include_snapshot: normalize_true_flag(params.include_snapshot),
    })
}

/// Build the validated `TabClaimInput` wire payload.
#[must_use]
pub fn build_tab_claim_input(params: &BrowserTabClaimParams) -> TabClaimInput {
    TabClaimInput {
        tab_id: params.tab_id,
        takeover: params.takeover,
        reason: params.reason.clone(),
    }
}

/// Build the validated `TabReleaseInput` wire payload.
#[must_use]
pub fn build_tab_release_input(params: &BrowserTabReleaseParams) -> TabReleaseInput {
    TabReleaseInput {
        tab_id: params.tab_id,
        close_tab: params.close_tab,
    }
}

/// Build the validated `SnapshotInput` wire payload.
pub fn build_snapshot_input(
    params: &BrowserSnapshotParams,
) -> Result<SnapshotInput, ProtocolError> {
    if params.max_nodes == Some(0) {
        return Err(invalid_params_error("maxNodes must be at least 1"));
    }
    Ok(SnapshotInput {
        tab_id: params.tab_id,
        include_hidden: params.include_hidden,
        max_depth: params.max_depth,
        max_nodes: params.max_nodes,
        frame_id: params.frame_id.clone(),
        interactive_only: params.interactive_only,
        compact: normalize_true_flag(params.compact),
    })
}

/// Build the validated `ReadTextInput` wire payload.
pub fn build_read_text_input(
    params: &BrowserReadTextParams,
) -> Result<ReadTextInput, ProtocolError> {
    if let Some(max_bytes) = params.max_bytes
        && max_bytes > MAX_READ_TEXT_BYTES
    {
        return Err(invalid_params_error(format!(
            "maxBytes must be <= {MAX_READ_TEXT_BYTES}, got {max_bytes}"
        )));
    }
    let target = parse_optional_ref_target(params.target.as_ref())?;
    Ok(ReadTextInput {
        tab_id: params.tab_id,
        target,
        max_bytes: params.max_bytes,
        frame_id: params.frame_id.clone(),
    })
}

/// Build the validated `NavigateInput` wire payload.
pub fn build_navigate_input(
    params: &BrowserNavigateParams,
) -> Result<NavigateInput, ProtocolError> {
    if params.action == NavigateActionParam::Goto
        && params.url.as_deref().is_none_or(|u| u.trim().is_empty())
    {
        return Err(invalid_params_error(
            "browser_navigate action 'goto' requires a non-empty url",
        ));
    }
    Ok(NavigateInput {
        tab_id: params.tab_id,
        action: params.action.into(),
        url: params.url.clone(),
        wait_until: params.wait_until.map(Into::into),
        include_snapshot: normalize_true_flag(params.include_snapshot),
    })
}

/// Build the validated `ScreenshotInput` wire payload.
pub fn build_screenshot_input(
    params: &BrowserScreenshotParams,
) -> Result<ScreenshotInput, ProtocolError> {
    validate_optional_range(
        "quality",
        params.quality,
        MIN_SCREENSHOT_QUALITY,
        MAX_SCREENSHOT_QUALITY,
    )?;
    validate_optional_range(
        "maxDimension",
        params.max_dimension,
        MIN_SCREENSHOT_MAX_DIMENSION,
        MAX_SCREENSHOT_MAX_DIMENSION,
    )?;
    let clip = params.clip.as_ref().map(parse_viewport_rect).transpose()?;
    Ok(ScreenshotInput {
        tab_id: params.tab_id,
        format: params.format.map(Into::into),
        quality: params.quality,
        full_page: params.full_page,
        max_dimension: params.max_dimension,
        annotate: params.annotate,
        clip,
    })
}

/// Graceful `StatusOutput` payload returned by `browser_status` when zero Chrome profiles
/// are connected.
#[must_use]
pub fn disconnected_status_result() -> CallToolResult {
    let payload = agy_protocol::StatusOutput {
        connected: false,
        profiles: Vec::new(),
        active_profile_id: None,
        profile_id: None,
        profile_label: None,
        browser_session_id: None,
        host_generation: None,
        instance_id: None,
        paused: false,
        protocol_version: agy_protocol::PROTOCOL_VERSION_MAX,
        autonomy_mode: agy_protocol::AutonomyMode::ConfirmSensitive,
        controlled_tabs: Vec::new(),
        pending_approvals: Vec::new(),
        active_dialogs: Vec::new(),
    };
    json_success_result(&payload)
}

/// Build a successful `browser_status` result merging live discovered profiles with the
/// active profile's `StatusOutput` payload.
#[must_use]
pub fn format_status_result(
    mut status: agy_protocol::StatusOutput,
    discovered_profiles: Vec<ProfileSummary>,
) -> CallToolResult {
    if !discovered_profiles.is_empty() {
        status.profiles = discovered_profiles;
    }
    json_success_result(&status)
}

struct ByteCounter(usize);

impl std::io::Write for ByteCounter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn serialized_json_len<T: serde::Serialize>(value: &T) -> usize {
    let mut counter = ByteCounter(0);
    serde_json::to_writer(&mut counter, value).map_or(usize::MAX, |()| counter.0)
}

fn finalize_text_result(
    text: String,
    budget_bytes: usize,
    error_message: impl FnOnce(usize) -> String,
    tab_id: Option<u32>,
) -> Result<CallToolResult, ProtocolError> {
    let result = CallToolResult::success(vec![ContentBlock::text(text)]);
    let total_output_len = serialized_json_len(&result);
    if total_output_len > budget_bytes {
        let mut details = serde_json::json!({
            "totalOutputBytes": total_output_len,
            "budgetBytes": budget_bytes,
        });
        if let Some(id) = tab_id {
            details["tabId"] = serde_json::json!(id);
        }
        return Err(ProtocolError::new(
            ErrorCode::PayloadTooLarge,
            error_message(total_output_len),
            false,
            Outcome::Completed,
        )
        .with_details(details));
    }
    Ok(result)
}

fn format_tab_json_result<T: serde::Serialize>(
    output: &T,
    tab_id: u32,
    budget_bytes: usize,
    error_message: impl FnOnce(usize) -> String,
) -> Result<CallToolResult, ProtocolError> {
    let text = serde_json::to_string(output).unwrap_or_else(|_| "{}".to_owned());
    finalize_text_result(text, budget_bytes, error_message, Some(tab_id))
}

/// Format a `SnapshotOutput`, enforcing `budget_bytes` against the serialized MCP
/// `CallToolResult` JSON (including content-block wrapper and escaping overhead).
pub fn format_snapshot_result(
    output: SnapshotOutput,
    budget_bytes: usize,
) -> Result<CallToolResult, ProtocolError> {
    format_tab_json_result(&output, output.tab_id, budget_bytes, |total_output_len| {
        format!(
            "snapshot payload exceeds MCP output budget of {budget_bytes} bytes (total: {total_output_len}); retry with smaller maxNodes, maxDepth, interactiveOnly=true, or a specific frameId"
        )
    })
}

/// Format a `SnapshotOutput` using the default 8 MiB MCP output budget.
pub fn format_snapshot_result_default(
    output: SnapshotOutput,
) -> Result<CallToolResult, ProtocolError> {
    format_snapshot_result(output, DEFAULT_MCP_OUTPUT_BUDGET_BYTES)
}

/// Format a `ReadTextOutput`, enforcing `budget_bytes` against the serialized MCP
/// `CallToolResult` JSON (including content-block wrapper and escaping overhead).
pub fn format_read_text_result(
    output: ReadTextOutput,
    budget_bytes: usize,
) -> Result<CallToolResult, ProtocolError> {
    format_tab_json_result(&output, output.tab_id, budget_bytes, |total_output_len| {
        format!(
            "read_text payload exceeds MCP output budget of {budget_bytes} bytes (total: {total_output_len}); retry with smaller maxBytes or a narrower target/frameId"
        )
    })
}

/// Format a `ReadTextOutput` using the default 8 MiB MCP output budget.
pub fn format_read_text_result_default(
    output: ReadTextOutput,
) -> Result<CallToolResult, ProtocolError> {
    format_read_text_result(output, DEFAULT_MCP_OUTPUT_BUDGET_BYTES)
}

/// Format a `ScreenshotOutput`, enforcing [`DEFAULT_MCP_OUTPUT_BUDGET_BYTES`] against the
/// serialized MCP `CallToolResult` JSON (image base64, metadata text, and content-block overhead).
pub fn format_screenshot_result(
    output: ScreenshotOutput,
    budget_bytes: usize,
) -> Result<CallToolResult, ProtocolError> {
    let tab_id = output.tab_id;
    let metadata = serde_json::json!({
        "tabId": output.tab_id,
        "documentGeneration": output.document_generation,
        "format": output.format,
        "width": output.width,
        "height": output.height,
        "devicePixelRatio": output.device_pixel_ratio,
        "mimeType": output.mime_type,
        "annotated": output.annotated,
        "byteLength": output.byte_length,
    });
    let metadata_text = serde_json::to_string(&metadata).unwrap_or_else(|_| "{}".to_owned());

    let base64_len = output.data_base64.len();
    let metadata_len = metadata_text.len();
    let decoded_len = output.byte_length as usize;
    let result = CallToolResult::success(vec![
        ContentBlock::image(output.data_base64, output.mime_type),
        ContentBlock::text(metadata_text),
    ]);
    let total_output_len = serialized_json_len(&result);
    if total_output_len > budget_bytes || decoded_len > budget_bytes {
        let overhead_bytes =
            total_output_len.saturating_sub(base64_len.saturating_add(metadata_len));
        return Err(ProtocolError::new(
            ErrorCode::PayloadTooLarge,
            format!(
                "screenshot payload exceeds MCP output budget of {budget_bytes} bytes (decoded: {decoded_len}, base64: {base64_len}, metadata: {metadata_len}, overhead: {overhead_bytes}, total: {total_output_len}); retry with format='jpeg', lower quality, or smaller maxDimension"
            ),
            false,
            Outcome::Completed,
        )
        .with_details(serde_json::json!({
            "byteLength": decoded_len,
            "base64Length": base64_len,
            "metadataLength": metadata_len,
            "overheadBytes": overhead_bytes,
            "totalOutputBytes": total_output_len,
            "budgetBytes": budget_bytes,
            "tabId": tab_id,
        })));
    }

    Ok(result)
}

/// Format a `ScreenshotOutput` using the default 8 MiB MCP output budget.
pub fn format_screenshot_result_default(
    output: ScreenshotOutput,
) -> Result<CallToolResult, ProtocolError> {
    format_screenshot_result(output, DEFAULT_MCP_OUTPUT_BUDGET_BYTES)
}

/// Format any serializable JSON tool result, enforcing `budget_bytes` against the
/// serialized MCP `CallToolResult` JSON (including content-block wrapper and escaping overhead).
pub fn format_json_result<T: serde::Serialize>(
    value: &T,
    budget_bytes: usize,
) -> Result<CallToolResult, ProtocolError> {
    let text = serde_json::to_string(value).map_err(|err| {
        ProtocolError::new(
            ErrorCode::InternalError,
            format!("failed to serialize tool response: {err}"),
            false,
            Outcome::Completed,
        )
    })?;
    finalize_text_result(
        text,
        budget_bytes,
        |total_output_len| {
            format!(
                "tool response exceeds MCP output budget of {budget_bytes} bytes (total: {total_output_len})"
            )
        },
        None,
    )
}

/// Format any serializable JSON tool result using the default 8 MiB MCP output budget.
pub fn format_json_result_default<T: serde::Serialize>(
    value: &T,
) -> Result<CallToolResult, ProtocolError> {
    format_json_result(value, DEFAULT_MCP_OUTPUT_BUDGET_BYTES)
}

/// Serialize a value as a successful MCP text content block containing JSON.
#[must_use]
pub fn json_success_result<T: serde::Serialize>(value: &T) -> CallToolResult {
    let text = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned());
    CallToolResult::success(vec![ContentBlock::text(text)])
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::UntrustedPageContent;

    #[test]
    fn byte_counter_matches_serde_json_vec_on_escapes_and_multibyte_utf8() {
        let payload = "quotes \"here\", backslash \\, newline \n, nul \u{0000}, emoji 🚀, cjk 你好世界, accented café";
        let output = agy_protocol::ReadTextOutput {
            tab_id: 9,
            document_generation: DocumentGeneration::from_u64(3),
            truncated: false,
            byte_length: u32::try_from(payload.len()).unwrap(),
            content: UntrustedPageContent {
                origin: "https://example.com".to_owned(),
                boundary: "agy-untrusted-0123456789abcdef".to_owned(),
                content: payload.to_owned(),
            },
        };
        let text = serde_json::to_string(&output).unwrap();
        let result = CallToolResult::success(vec![ContentBlock::text(text)]);
        let expected_len = serde_json::to_vec(&result).unwrap().len();
        assert_eq!(serialized_json_len(&result), expected_len);

        let ok = format_read_text_result(output.clone(), expected_len).unwrap();
        assert_eq!(serialized_json_len(&ok), expected_len);
        let err = format_read_text_result(output, expected_len - 1).unwrap_err();
        assert_eq!(err.code, ErrorCode::PayloadTooLarge);
        assert_eq!(
            err.details.unwrap()["totalOutputBytes"].as_u64(),
            Some(expected_len as u64)
        );
    }
}
