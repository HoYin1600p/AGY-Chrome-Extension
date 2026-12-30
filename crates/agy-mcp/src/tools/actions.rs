//! MCP tool parameter definitions and validators for the 8 M3 trusted action and wait tools.

use crate::error::invalid_params_error;
use crate::tools::{ApprovalContinuationParam, RefTargetParam, parse_ref_target};
use agy_protocol::{
    ApprovalId, ApprovalStatus, AttachmentGeneration, ClickInput, DEFAULT_COMMAND_DEADLINE_MS,
    DialogAction, DialogGeneration, DialogInput, DownloadState, ElementRef, ElementWaitState,
    FillFormInput, FormFieldEntry, FormFieldKind, KeyModifier, LoadState, MAX_NATIVE_TO_EXT_BYTES,
    MouseButton, PointerAction, PointerInput, PressKeyInput, ProtocolError, SafeU64,
    ScrollBehavior, ScrollInput, TypeInput, WaitCondition, WaitInput,
};
use rmcp::schemars::JsonSchema;
use serde::Deserialize;

/// Minimum `clickCount` accepted by `browser_click`.
pub const MIN_CLICK_COUNT: u8 = 1;

/// Maximum `clickCount` accepted by `browser_click`.
pub const MAX_CLICK_COUNT: u8 = 3;

/// Maximum UTF-8 byte length for `browser_type.text`, form field `value`, `browser_dialog.promptText`,
/// and wait text/pattern fields (bounded by `limits.json` `MAX_NATIVE_TO_EXT_BYTES`).
pub const MAX_ACTION_TEXT_BYTES: usize = MAX_NATIVE_TO_EXT_BYTES;

/// Maximum per-character `delayMs` accepted by `browser_type`.
pub const MAX_TYPE_DELAY_MS: u32 = 2_000;

/// Maximum UTF-8 byte length accepted for `browser_press_key.key`.
pub const MAX_KEY_BYTES: usize = 128;

/// Minimum number of entries required in `browser_fill_form.fields`.
pub const MIN_FILL_FORM_FIELDS: usize = 1;

/// Maximum number of entries allowed in `browser_fill_form.fields`.
pub const MAX_FILL_FORM_FIELDS: usize = 64;

/// Minimum interpolation `steps` accepted by `browser_pointer`.
pub const MIN_POINTER_STEPS: u32 = 1;

/// Maximum interpolation `steps` accepted by `browser_pointer`.
pub const MAX_POINTER_STEPS: u32 = 50;

/// Minimum `timeoutMs` accepted by `browser_wait`.
pub const MIN_WAIT_TIMEOUT_MS: u64 = 1;

/// Maximum `timeoutMs` accepted by `browser_wait`.
pub const MAX_WAIT_TIMEOUT_MS: u64 = 300_000;

/// Default `timeoutMs` applied by `browser_wait` when omitted.
pub const DEFAULT_WAIT_TIMEOUT_MS: u64 = DEFAULT_COMMAND_DEADLINE_MS;

/// IPC grace window added on top of `browser_wait.timeoutMs` so the extension can
/// return `{ satisfied: false }` cleanly before the IPC deadline expires.
pub const WAIT_IPC_DEADLINE_GRACE_MS: u64 = 5_000;

/// Minimum IPC deadline enforced for `browser_wait`.
pub const MIN_WAIT_IPC_DEADLINE_MS: u64 = 1_000;

/// Maximum IPC deadline enforced for `browser_wait`.
pub const MAX_WAIT_IPC_DEADLINE_MS: u64 = 310_000;

/// Compute the IPC call deadline in milliseconds for a `browser_wait` timeout.
#[must_use]
pub fn resolve_wait_ipc_deadline_ms(timeout_ms: u64) -> u64 {
    timeout_ms
        .saturating_add(WAIT_IPC_DEADLINE_GRACE_MS)
        .clamp(MIN_WAIT_IPC_DEADLINE_MS, MAX_WAIT_IPC_DEADLINE_MS)
}

/// Mouse button for `browser_click`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum MouseButtonParam {
    Left,
    Middle,
    Right,
}

impl From<MouseButtonParam> for MouseButton {
    fn from(value: MouseButtonParam) -> Self {
        match value {
            MouseButtonParam::Left => Self::Left,
            MouseButtonParam::Middle => Self::Middle,
            MouseButtonParam::Right => Self::Right,
        }
    }
}

/// Keyboard modifier for pointer and key input commands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum KeyModifierParam {
    Alt,
    Control,
    Meta,
    Shift,
}

impl From<KeyModifierParam> for KeyModifier {
    fn from(value: KeyModifierParam) -> Self {
        match value {
            KeyModifierParam::Alt => Self::Alt,
            KeyModifierParam::Control => Self::Control,
            KeyModifierParam::Meta => Self::Meta,
            KeyModifierParam::Shift => Self::Shift,
        }
    }
}

/// Form field control kind for `browser_fill_form`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum FormFieldKindParam {
    Text,
    Select,
    Checkbox,
    Radio,
}

impl From<FormFieldKindParam> for FormFieldKind {
    fn from(value: FormFieldKindParam) -> Self {
        match value {
            FormFieldKindParam::Text => Self::Text,
            FormFieldKindParam::Select => Self::Select,
            FormFieldKindParam::Checkbox => Self::Checkbox,
            FormFieldKindParam::Radio => Self::Radio,
        }
    }
}

/// Pointer action for `browser_pointer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum PointerActionParam {
    Hover,
    Move,
    Drag,
}

impl From<PointerActionParam> for PointerAction {
    fn from(value: PointerActionParam) -> Self {
        match value {
            PointerActionParam::Hover => Self::Hover,
            PointerActionParam::Move => Self::Move,
            PointerActionParam::Drag => Self::Drag,
        }
    }
}

/// Scroll animation behavior for `browser_scroll`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum ScrollBehaviorParam {
    Auto,
    Smooth,
    Instant,
}

impl From<ScrollBehaviorParam> for ScrollBehavior {
    fn from(value: ScrollBehaviorParam) -> Self {
        match value {
            ScrollBehaviorParam::Auto => Self::Auto,
            ScrollBehaviorParam::Smooth => Self::Smooth,
            ScrollBehaviorParam::Instant => Self::Instant,
        }
    }
}

/// JavaScript dialog action for `browser_dialog`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum DialogActionParam {
    Accept,
    Dismiss,
}

impl From<DialogActionParam> for DialogAction {
    fn from(value: DialogActionParam) -> Self {
        match value {
            DialogActionParam::Accept => Self::Accept,
            DialogActionParam::Dismiss => Self::Dismiss,
        }
    }
}

/// Full set of document load states supported by `browser_wait`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum WaitLoadStateParam {
    Commit,
    DomContentLoaded,
    Load,
    NetworkIdle,
}

impl From<WaitLoadStateParam> for LoadState {
    fn from(value: WaitLoadStateParam) -> Self {
        match value {
            WaitLoadStateParam::Commit => Self::Commit,
            WaitLoadStateParam::DomContentLoaded => Self::DomContentLoaded,
            WaitLoadStateParam::Load => Self::Load,
            WaitLoadStateParam::NetworkIdle => Self::NetworkIdle,
        }
    }
}

/// Target element state for `browser_wait` `ref_state` conditions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum ElementWaitStateParam {
    Visible,
    Hidden,
    Attached,
    Detached,
    Enabled,
}

impl From<ElementWaitStateParam> for ElementWaitState {
    fn from(value: ElementWaitStateParam) -> Self {
        match value {
            ElementWaitStateParam::Visible => Self::Visible,
            ElementWaitStateParam::Hidden => Self::Hidden,
            ElementWaitStateParam::Attached => Self::Attached,
            ElementWaitStateParam::Detached => Self::Detached,
            ElementWaitStateParam::Enabled => Self::Enabled,
        }
    }
}

/// Download state filter for `browser_wait` `download` conditions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum DownloadStateParam {
    InProgress,
    Complete,
    Interrupted,
}

impl From<DownloadStateParam> for DownloadState {
    fn from(value: DownloadStateParam) -> Self {
        match value {
            DownloadStateParam::InProgress => Self::InProgress,
            DownloadStateParam::Complete => Self::Complete,
            DownloadStateParam::Interrupted => Self::Interrupted,
        }
    }
}

/// Approval grant lifecycle status for `browser_wait` `approval` conditions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatusParam {
    Pending,
    Approved,
    Rejected,
    Consumed,
    Expired,
    Invalidated,
}

impl From<ApprovalStatusParam> for ApprovalStatus {
    fn from(value: ApprovalStatusParam) -> Self {
        match value {
            ApprovalStatusParam::Pending => Self::Pending,
            ApprovalStatusParam::Approved => Self::Approved,
            ApprovalStatusParam::Rejected => Self::Rejected,
            ApprovalStatusParam::Consumed => Self::Consumed,
            ApprovalStatusParam::Expired => Self::Expired,
            ApprovalStatusParam::Invalidated => Self::Invalidated,
        }
    }
}

/// Single field entry for `browser_fill_form`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormFieldEntryParam {
    /// Element ref or viewport coordinate target for the field.
    pub target: RefTargetParam,
    /// Control kind (`text`, `select`, `checkbox`, or `radio`).
    pub kind: FormFieldKindParam,
    /// Value to apply (for `radio`, `"false"` is rejected because checked radios cannot be unchecked by clicking).
    pub value: String,
}

/// Wait predicate for `browser_wait`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WaitConditionParam {
    /// Wait until a snapshot element reference reaches the desired state.
    RefState {
        /// Snapshot element reference formatted as `@e<N>`.
        #[serde(rename = "ref")]
        element_ref: String,
        /// Target element state (`visible`, `hidden`, `attached`, `detached`, or `enabled`).
        state: ElementWaitStateParam,
        /// Required attachment generation fencing token (canonical decimal u64 string).
        #[serde(rename = "expectedAttachmentGeneration")]
        expected_attachment_generation: String,
    },
    /// Wait until page text is present or absent.
    Text {
        /// Text substring to wait for.
        text: String,
        /// `true` to wait for presence, `false` to wait for absence.
        present: bool,
    },
    /// Wait until the active tab URL matches `pattern`.
    Url {
        /// URL substring or exact URL string to match.
        pattern: String,
        /// When `true`, require an exact URL match instead of substring matching.
        #[serde(default)]
        exact: Option<bool>,
    },
    /// Wait until the document reaches the requested load state.
    LoadState {
        /// Target load state (`commit`, `dom_content_loaded`, `load`, or `network_idle`).
        state: WaitLoadStateParam,
    },
    /// Wait until a JavaScript dialog is active or dismissed.
    Dialog {
        /// `true` to wait for an active dialog, `false` to wait until no dialog is active.
        active: bool,
    },
    /// Wait until a download reaches the requested state.
    Download {
        /// Target download state (`in_progress`, `complete`, or `interrupted`).
        state: DownloadStateParam,
        /// Optional filename substring filter.
        #[serde(default, rename = "filenameContains")]
        filename_contains: Option<String>,
    },
    /// Wait until a human approval grant reaches the requested status.
    Approval {
        /// Approval identifier to watch.
        #[serde(rename = "approvalId")]
        approval_id: String,
        /// Optional target status (defaults to any terminal/resolved status in the host).
        #[serde(default, rename = "targetStatus")]
        target_status: Option<ApprovalStatusParam>,
    },
}

/// Parameters for `browser_click`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserClickParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Element ref or viewport coordinate target to click.
    pub target: RefTargetParam,
    /// Mouse button (`left`, `middle`, or `right`).
    #[serde(default)]
    pub button: Option<MouseButtonParam>,
    /// Number of clicks (`1..=3`).
    #[serde(default)]
    pub click_count: Option<u8>,
    /// Optional keyboard modifiers held during the click.
    #[serde(default)]
    pub modifiers: Option<Vec<KeyModifierParam>>,
    /// When `true`, bypass actionability checks such as hit-test occlusion.
    #[serde(default)]
    pub force: Option<bool>,
    /// Optional continuation token resuming a previously approved click.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_type`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserTypeParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Optional element ref or viewport coordinate target to focus before typing.
    #[serde(default)]
    pub target: Option<RefTargetParam>,
    /// Text string to type into the focused or targeted element.
    pub text: String,
    /// When `true`, clear the existing value before typing.
    #[serde(default)]
    pub clear_first: Option<bool>,
    /// When `true`, press Enter after typing to submit.
    #[serde(default)]
    pub submit: Option<bool>,
    /// Per-character typing delay in milliseconds (`0..=2000`).
    #[serde(default)]
    pub delay_ms: Option<u32>,
    /// Optional continuation token resuming a previously approved type action.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_press_key`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserPressKeyParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// W3C keyboard key value (for example `"Enter"`, `"Escape"`, `"Tab"`, or `"a"`).
    pub key: String,
    /// Optional keyboard modifiers held while pressing `key`.
    #[serde(default)]
    pub modifiers: Option<Vec<KeyModifierParam>>,
    /// Optional element ref or viewport coordinate target to focus before pressing the key.
    #[serde(default)]
    pub target: Option<RefTargetParam>,
    /// Optional continuation token resuming a previously approved key press.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_fill_form`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserFillFormParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Non-empty list of form fields to populate (`1..=64`).
    pub fields: Vec<FormFieldEntryParam>,
    /// Optional submit control target to click after filling all fields.
    #[serde(default)]
    pub submit_target: Option<RefTargetParam>,
    /// Optional continuation token resuming a previously approved form fill.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_pointer`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserPointerParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Pointer action (`hover`, `move`, or `drag`).
    pub action: PointerActionParam,
    /// Primary element ref or viewport coordinate target.
    pub target: RefTargetParam,
    /// Destination target (required when `action` is `drag`; rejected otherwise).
    #[serde(default)]
    pub end_target: Option<RefTargetParam>,
    /// Number of intermediate pointer movement steps (`1..=50`).
    #[serde(default)]
    pub steps: Option<u32>,
    /// Optional keyboard modifiers held during the pointer action.
    #[serde(default)]
    pub modifiers: Option<Vec<KeyModifierParam>>,
    /// Optional continuation token resuming a previously approved pointer action.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_scroll`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserScrollParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Horizontal scroll delta in CSS pixels (must be finite).
    pub delta_x: f64,
    /// Vertical scroll delta in CSS pixels (must be finite).
    pub delta_y: f64,
    /// Optional scrollable container target (defaults to the viewport).
    #[serde(default)]
    pub target: Option<RefTargetParam>,
    /// Scroll animation behavior (`auto`, `smooth`, or `instant`).
    #[serde(default)]
    pub behavior: Option<ScrollBehaviorParam>,
    /// Optional continuation token resuming a previously approved scroll action.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_dialog`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserDialogParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Fencing generation of the active dialog (canonical decimal u64 string).
    pub dialog_generation: String,
    /// Dialog resolution action (`accept` or `dismiss`).
    pub action: DialogActionParam,
    /// Optional response text for `prompt` dialogs.
    #[serde(default)]
    pub prompt_text: Option<String>,
    /// Optional continuation token resuming a previously approved dialog resolution.
    #[serde(default)]
    pub approval_continuation: Option<ApprovalContinuationParam>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

/// Parameters for `browser_wait`.
#[derive(Debug, Clone, Deserialize, JsonSchema)]
#[schemars(crate = "rmcp::schemars")]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrowserWaitParams {
    /// Controlled tab ID.
    pub tab_id: u32,
    /// Condition to wait for.
    pub condition: WaitConditionParam,
    /// Maximum wait duration in milliseconds (`1..=300000`, defaults to `30000`).
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    /// Optional target Chrome profile ID.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// Fenced session handle returned when the tab was claimed or opened.
    #[serde(default)]
    pub session: Option<String>,
}

fn validate_text_len(field_name: &str, value: &str) -> Result<(), ProtocolError> {
    if value.len() > MAX_ACTION_TEXT_BYTES {
        return Err(invalid_params_error(format!(
            "{field_name} exceeds maximum length of {MAX_ACTION_TEXT_BYTES} bytes (got {})",
            value.len()
        )));
    }
    Ok(())
}

fn map_modifiers(mods: Option<&[KeyModifierParam]>) -> Option<Vec<KeyModifier>> {
    mods.map(|list| list.iter().copied().map(Into::into).collect())
}

/// Build the validated `ClickInput` wire payload.
pub fn build_click_input(params: &BrowserClickParams) -> Result<ClickInput, ProtocolError> {
    if let Some(count) = params.click_count
        && !(MIN_CLICK_COUNT..=MAX_CLICK_COUNT).contains(&count)
    {
        return Err(invalid_params_error(format!(
            "clickCount must be in {MIN_CLICK_COUNT}..={MAX_CLICK_COUNT}, got {count}"
        )));
    }
    let target = parse_ref_target(&params.target)?;
    Ok(ClickInput {
        tab_id: params.tab_id,
        target,
        button: params.button.map(Into::into),
        click_count: params.click_count,
        modifiers: map_modifiers(params.modifiers.as_deref()),
        force: params.force,
    })
}

/// Build the validated `TypeInput` wire payload.
pub fn build_type_input(params: &BrowserTypeParams) -> Result<TypeInput, ProtocolError> {
    validate_text_len("text", &params.text)?;
    if let Some(delay) = params.delay_ms
        && delay > MAX_TYPE_DELAY_MS
    {
        return Err(invalid_params_error(format!(
            "delayMs must be in 0..={MAX_TYPE_DELAY_MS}, got {delay}"
        )));
    }
    let target = params.target.as_ref().map(parse_ref_target).transpose()?;
    Ok(TypeInput {
        tab_id: params.tab_id,
        target,
        text: params.text.clone(),
        clear_first: params.clear_first,
        submit: params.submit,
        delay_ms: params.delay_ms,
    })
}

/// Build the validated `PressKeyInput` wire payload.
pub fn build_press_key_input(
    params: &BrowserPressKeyParams,
) -> Result<PressKeyInput, ProtocolError> {
    if params.key.is_empty() {
        return Err(invalid_params_error(
            "browser_press_key requires a non-empty key",
        ));
    }
    if params.key.len() > MAX_KEY_BYTES {
        return Err(invalid_params_error(format!(
            "key exceeds maximum length of {MAX_KEY_BYTES} bytes (got {})",
            params.key.len()
        )));
    }
    let target = params.target.as_ref().map(parse_ref_target).transpose()?;
    Ok(PressKeyInput {
        tab_id: params.tab_id,
        key: params.key.clone(),
        modifiers: map_modifiers(params.modifiers.as_deref()),
        target,
    })
}

/// Build the validated `FillFormInput` wire payload.
pub fn build_fill_form_input(
    params: &BrowserFillFormParams,
) -> Result<FillFormInput, ProtocolError> {
    if !(MIN_FILL_FORM_FIELDS..=MAX_FILL_FORM_FIELDS).contains(&params.fields.len()) {
        return Err(invalid_params_error(format!(
            "fields must contain between {MIN_FILL_FORM_FIELDS} and {MAX_FILL_FORM_FIELDS} entries, got {}",
            params.fields.len()
        )));
    }
    let mut fields = Vec::with_capacity(params.fields.len());
    for (idx, field) in params.fields.iter().enumerate() {
        validate_text_len(&format!("fields[{idx}].value"), &field.value)?;
        match field.kind {
            FormFieldKindParam::Checkbox => {
                if field.value != "true" && field.value != "false" {
                    return Err(invalid_params_error(format!(
                        "fields[{idx}]: checkbox value must be 'true' or 'false'"
                    )));
                }
            }
            FormFieldKindParam::Radio => {
                if field.value == "false" {
                    return Err(invalid_params_error(format!(
                        "fields[{idx}]: radio button value 'false' is not supported because checked radio buttons cannot be unchecked by clicking; select a different radio option instead"
                    )));
                }
                if field.value != "true" {
                    return Err(invalid_params_error(format!(
                        "fields[{idx}]: radio button value must be 'true'"
                    )));
                }
            }
            FormFieldKindParam::Text | FormFieldKindParam::Select => {}
        }
        let target = parse_ref_target(&field.target)?;
        fields.push(FormFieldEntry {
            target,
            kind: field.kind.into(),
            value: field.value.clone(),
        });
    }
    let submit_target = params
        .submit_target
        .as_ref()
        .map(parse_ref_target)
        .transpose()?;
    Ok(FillFormInput {
        tab_id: params.tab_id,
        fields,
        submit_target,
    })
}

/// Build the validated `PointerInput` wire payload.
pub fn build_pointer_input(params: &BrowserPointerParams) -> Result<PointerInput, ProtocolError> {
    if let Some(steps) = params.steps
        && !(MIN_POINTER_STEPS..=MAX_POINTER_STEPS).contains(&steps)
    {
        return Err(invalid_params_error(format!(
            "steps must be in {MIN_POINTER_STEPS}..={MAX_POINTER_STEPS}, got {steps}"
        )));
    }
    if params.action == PointerActionParam::Drag && params.end_target.is_none() {
        return Err(invalid_params_error(
            "browser_pointer action 'drag' requires endTarget",
        ));
    }
    if params.action != PointerActionParam::Drag && params.end_target.is_some() {
        return Err(invalid_params_error(
            "endTarget is only allowed when browser_pointer action is 'drag'",
        ));
    }
    let target = parse_ref_target(&params.target)?;
    let end_target = params
        .end_target
        .as_ref()
        .map(parse_ref_target)
        .transpose()?;
    Ok(PointerInput {
        tab_id: params.tab_id,
        action: params.action.into(),
        target,
        end_target,
        steps: params.steps,
        modifiers: map_modifiers(params.modifiers.as_deref()),
    })
}

/// Build the validated `ScrollInput` wire payload.
pub fn build_scroll_input(params: &BrowserScrollParams) -> Result<ScrollInput, ProtocolError> {
    if !params.delta_x.is_finite() || !params.delta_y.is_finite() {
        return Err(invalid_params_error(
            "deltaX and deltaY must be finite numbers",
        ));
    }
    let target = params.target.as_ref().map(parse_ref_target).transpose()?;
    Ok(ScrollInput {
        tab_id: params.tab_id,
        target,
        delta_x: params.delta_x,
        delta_y: params.delta_y,
        behavior: params.behavior.map(Into::into),
    })
}

/// Build the validated `DialogInput` wire payload.
pub fn build_dialog_input(params: &BrowserDialogParams) -> Result<DialogInput, ProtocolError> {
    let dialog_generation = DialogGeneration::new(&params.dialog_generation)
        .map_err(|err| invalid_params_error(format!("invalid dialogGeneration: {err}")))?;
    if let Some(ref text) = params.prompt_text {
        validate_text_len("promptText", text)?;
    }
    Ok(DialogInput {
        tab_id: params.tab_id,
        dialog_generation,
        action: params.action.into(),
        prompt_text: params.prompt_text.clone(),
    })
}

/// Parse and validate a [`WaitConditionParam`] into a wire [`WaitCondition`].
pub fn parse_wait_condition(
    condition: &WaitConditionParam,
) -> Result<WaitCondition, ProtocolError> {
    match condition {
        WaitConditionParam::RefState {
            element_ref,
            state,
            expected_attachment_generation,
        } => {
            let parsed_ref = ElementRef::new(element_ref)
                .map_err(|err| invalid_params_error(format!("invalid condition ref: {err}")))?;
            let parsed_att_gen = AttachmentGeneration::new(expected_attachment_generation)
                .map_err(|err| {
                    invalid_params_error(format!("invalid expectedAttachmentGeneration: {err}"))
                })?;
            Ok(WaitCondition::RefState {
                element_ref: parsed_ref,
                state: (*state).into(),
                expected_attachment_generation: parsed_att_gen,
            })
        }
        WaitConditionParam::Text { text, present } => {
            if text.is_empty() {
                return Err(invalid_params_error(
                    "wait condition 'text' requires a non-empty text string",
                ));
            }
            validate_text_len("condition.text", text)?;
            Ok(WaitCondition::Text {
                text: text.clone(),
                present: *present,
            })
        }
        WaitConditionParam::Url { pattern, exact } => {
            if pattern.is_empty() {
                return Err(invalid_params_error(
                    "wait condition 'url' requires a non-empty pattern",
                ));
            }
            validate_text_len("condition.pattern", pattern)?;
            Ok(WaitCondition::Url {
                pattern: pattern.clone(),
                exact: *exact,
            })
        }
        WaitConditionParam::LoadState { state } => Ok(WaitCondition::LoadState {
            state: (*state).into(),
        }),
        WaitConditionParam::Dialog { active } => Ok(WaitCondition::Dialog { active: *active }),
        WaitConditionParam::Download {
            state,
            filename_contains,
        } => {
            if let Some(substr) = filename_contains {
                validate_text_len("condition.filenameContains", substr)?;
            }
            Ok(WaitCondition::Download {
                state: (*state).into(),
                filename_contains: filename_contains.clone(),
            })
        }
        WaitConditionParam::Approval {
            approval_id,
            target_status,
        } => {
            let parsed_id = ApprovalId::new(approval_id)
                .map_err(|err| invalid_params_error(format!("invalid approvalId: {err}")))?;
            Ok(WaitCondition::Approval {
                approval_id: parsed_id,
                target_status: target_status.map(Into::into),
            })
        }
    }
}

/// Build the validated `WaitInput` wire payload.
pub fn build_wait_input(params: &BrowserWaitParams) -> Result<WaitInput, ProtocolError> {
    let timeout_ms = params.timeout_ms.unwrap_or(DEFAULT_WAIT_TIMEOUT_MS);
    if !(MIN_WAIT_TIMEOUT_MS..=MAX_WAIT_TIMEOUT_MS).contains(&timeout_ms) {
        return Err(invalid_params_error(format!(
            "timeoutMs must be in {MIN_WAIT_TIMEOUT_MS}..={MAX_WAIT_TIMEOUT_MS}, got {timeout_ms}"
        )));
    }
    let condition = parse_wait_condition(&params.condition)?;
    let safe_timeout = SafeU64::new(timeout_ms)
        .map_err(|err| invalid_params_error(format!("invalid timeoutMs: {err}")))?;
    Ok(WaitInput {
        tab_id: params.tab_id,
        condition,
        timeout_ms: Some(safe_timeout),
    })
}
