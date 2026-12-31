//! Input and output wire types for all 23 orthogonal browser tools.

#[cfg(feature = "schema-gen")]
use crate::ids::HEX64_PATTERN;
use crate::ids::{
    AttachmentGeneration, BrowserSessionId, DialogGeneration, DocumentGeneration, ElementRef,
    HostGeneration, InstanceId, LeaseGeneration, OperationId, ProfileId, SafeU64, SequenceNumber,
    SessionHandle, StagingId, deserialize_hex64_opt,
};
pub use crate::settings::ScreenshotFormat;
use crate::settings::{AutonomyMode, MAX_SCREENSHOT_MAX_DIMENSION, MIN_SCREENSHOT_MAX_DIMENSION};
use serde::{Deserialize, Deserializer, Serialize};

/// Minimum valid JPEG/WebP screenshot quality.
pub const MIN_SCREENSHOT_QUALITY: u8 = 1;

/// Maximum valid JPEG/WebP screenshot quality.
pub const MAX_SCREENSHOT_QUALITY: u8 = 100;

/// Maximum byte/character length for short exempt tab metadata (`url`, `title`).
pub const MAX_TAB_METADATA_LEN: usize = 2048;

/// Truncate metadata strings to at most [`MAX_TAB_METADATA_LEN`] Unicode scalar values.
///
/// Returns the bounded string and `true` if truncation occurred.
#[must_use]
pub fn truncate_metadata(input: &str) -> (String, bool) {
    let mut chars = input.char_indices();
    for _ in 0..MAX_TAB_METADATA_LEN {
        if chars.next().is_none() {
            return (input.to_owned(), false);
        }
    }
    match chars.next() {
        Some((byte_idx, _)) => (input[..byte_idx].to_owned(), true),
        None => (input.to_owned(), false),
    }
}

fn deserialize_quality_opt<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u8>, D::Error> {
    let value = Option::<u8>::deserialize(deserializer)?;
    if let Some(q) = value
        && !(MIN_SCREENSHOT_QUALITY..=MAX_SCREENSHOT_QUALITY).contains(&q)
    {
        return Err(serde::de::Error::custom(format!(
            "quality must be in {MIN_SCREENSHOT_QUALITY}..={MAX_SCREENSHOT_QUALITY}, got {q}"
        )));
    }
    Ok(value)
}

fn deserialize_max_dimension_opt<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u32>, D::Error> {
    let value = Option::<u32>::deserialize(deserializer)?;
    if let Some(dim) = value
        && !(MIN_SCREENSHOT_MAX_DIMENSION..=MAX_SCREENSHOT_MAX_DIMENSION).contains(&dim)
    {
        return Err(serde::de::Error::custom(format!(
            "maxDimension must be in {MIN_SCREENSHOT_MAX_DIMENSION}..={MAX_SCREENSHOT_MAX_DIMENSION}, got {dim}"
        )));
    }
    Ok(value)
}

fn deserialize_bounded_metadata<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<String, D::Error> {
    let s = String::deserialize(deserializer)?;
    if s.chars().count() > MAX_TAB_METADATA_LEN {
        return Err(serde::de::Error::custom(format!(
            "metadata string exceeds maximum length of {MAX_TAB_METADATA_LEN} characters"
        )));
    }
    Ok(s)
}

/// Token consumed by the policy/approval store to resume a previously approved action.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalContinuation {
    pub approval_id: crate::ids::ApprovalId,
    pub operation_id: OperationId,
}

/// Provenance wrapper isolating untrusted web page content from control text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UntrustedPageContent {
    pub origin: String,
    pub boundary: String,
    pub content: String,
}

/// Debugger attachment lifecycle dimension of a tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum AttachmentState {
    Detached,
    Attaching,
    Attached,
    Detaching,
    Closed,
}

/// Human authority dimension of a tab or session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum HumanAuthorityState {
    Active,
    Paused,
    WaitingForHuman,
}

/// In-flight execution occupancy dimension of a tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ExecutionState {
    Idle,
    Executing,
    Draining,
}

/// Explicit 4-dimensional runtime state replacing a flattened single-enum tab state.
///
/// `activeDialogGeneration` is the sole unambiguous indicator of an active dialog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabRuntimeState {
    pub attachment: AttachmentState,
    pub human_authority: HumanAuthorityState,
    pub execution: ExecutionState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_dialog_generation: Option<DialogGeneration>,
}

/// JavaScript dialog category reported by CDP.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DialogType {
    Alert,
    Confirm,
    Prompt,
    Beforeunload,
}

/// Active JavaScript dialog metadata including its fencing generation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogInfo {
    pub dialog_generation: DialogGeneration,
    pub dialog_type: DialogType,
    pub message: UntrustedPageContent,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_prompt: Option<UntrustedPageContent>,
    pub has_browser_handler: bool,
}

/// Tab-scoped active dialog entry returned by `browser_status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActiveDialogEntry {
    pub tab_id: u32,
    pub dialog: DialogInfo,
}

/// Summary of a discovered Chrome profile connected to the native host.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProfileSummary {
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    pub browser_name: String,
    pub extension_version: String,
    pub connected: bool,
    pub is_default: bool,
}

/// Approval grant lifecycle state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Rejected,
    Consumed,
    Expired,
    Invalidated,
}

/// Compact summary of a pending or resolved human approval grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ApprovalSummary {
    pub approval_id: crate::ids::ApprovalId,
    pub operation_id: OperationId,
    pub status: ApprovalStatus,
    pub tab_id: u32,
    pub command_name: CommandName,
    pub origin: String,
    pub summary: String,
    pub expires_at_ms: SafeU64,
}

/// Reason an optional post-action inline snapshot (`includeSnapshot: true`) was skipped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum SnapshotSkipReason {
    DialogActive,
    NavigationPending,
    DeadlineInsufficient,
    BlockedOrigin,
    AuthorityChanged,
    TabBusy,
    OutputBudgetExceeded,
    CaptureFailed,
}

/// Compact post-action state delta returned by mutating commands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ActionDelta {
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub url: String,
    pub url_truncated: bool,
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub title: String,
    pub title_truncated: bool,
    pub document_generation: DocumentGeneration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_generation: Option<AttachmentGeneration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dialog: Option<DialogInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused_ref: Option<ElementRef>,
    /// Optional inline post-action snapshot captured when `includeSnapshot: true` succeeded.
    ///
    /// Three-state producer contract (enforced producer-side; explicit JSON `null` deserializes to
    /// `None` and is omitted on re-serialization):
    /// - Unrequested (`includeSnapshot` omitted/`false`/`null`, approval waits, or unsatisfied
    ///   non-dialog `browser_wait` timeouts without dialog interruption): `snapshot`,
    ///   `snapshot_settled`, and `snapshot_skipped_reason` are all `None`.
    /// - Captured: `snapshot` is `Some`, `snapshot_settled` is `Some(true | false)`, and
    ///   `snapshot_skipped_reason` is `None`.
    /// - Skipped: `snapshot` and `snapshot_settled` are `None`, and `snapshot_skipped_reason` is
    ///   `Some(...)`.
    ///
    /// `snapshot` and `snapshot_skipped_reason` are mutually exclusive.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Box<SnapshotOutput>>,
    /// Whether the DOM settled before `snapshot` was captured (`false` = DOM did not quiet within
    /// the bounded settle window, or settle was skipped for `scroll`, `wait`, or `navigate` with
    /// `waitUntil != "commit"`). Present (`Some`) only when `snapshot` is `Some`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_settled: Option<bool>,
    /// Reason an optional post-action inline snapshot (`includeSnapshot: true`) was skipped.
    /// Mutually exclusive with `snapshot` and `snapshot_settled`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_skipped_reason: Option<SnapshotSkipReason>,
    pub runtime_state: TabRuntimeState,
    pub summary: String,
}

/// Point in root visual-viewport CSS pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CoordinatePoint {
    pub x: f64,
    pub y: f64,
}

/// Rectangle in root visual-viewport CSS pixels.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ViewportRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Target specified either by snapshot element reference or viewport CSS coordinates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RefTarget {
    Ref {
        #[serde(rename = "ref")]
        element_ref: ElementRef,
        #[serde(default, skip_serializing_if = "Option::is_none", rename = "frameId")]
        frame_id: Option<String>,
        #[serde(rename = "expectedAttachmentGeneration")]
        expected_attachment_generation: AttachmentGeneration,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "expectedDocumentGeneration"
        )]
        expected_document_generation: Option<DocumentGeneration>,
    },
    Coords {
        x: f64,
        y: f64,
        #[serde(rename = "expectedDocumentGeneration")]
        expected_document_generation: DocumentGeneration,
    },
}

/// Confidence that a Chrome download was triggered by the queried tab.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DownloadAttributionConfidence {
    Exact,
    High,
    Ambiguous,
    ProfileWide,
}

/// Metadata describing an open Chrome tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabSummary {
    pub tab_id: u32,
    pub window_id: u32,
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub url: String,
    pub url_truncated: bool,
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub title: String,
    pub title_truncated: bool,
    pub active: bool,
    pub controlled: bool,
    pub runtime_state: TabRuntimeState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease_generation: Option<LeaseGeneration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fav_icon_url: Option<String>,
}

/// Fenced session lease identity returned when claiming or opening a controlled tab.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SessionLeaseInfo {
    pub session_handle: SessionHandle,
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub lease_generation: LeaseGeneration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attachment_generation: Option<AttachmentGeneration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub document_generation: Option<DocumentGeneration>,
    pub tab_id: u32,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_hex64_opt"
    )]
    #[cfg_attr(feature = "schema-gen", schemars(regex(pattern = HEX64_PATTERN)))]
    pub resume_credential: Option<String>,
}

/// Caller-facing summary returned by `stage_files_response` without exposing host paths.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StagedFileSummary {
    pub staging_id: StagingId,
    pub file_name: String,
    pub byte_size: SafeU64,
}

/// Native-host-resolved file metadata scoped strictly within the private `stagingRoot`.
///
/// Carried exclusively in `Envelope::UploadDispatch` (host→extension only).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StagedFileEntry {
    pub staging_id: StagingId,
    pub staged_path: String,
    pub file_name: String,
    pub byte_size: SafeU64,
}

/// Canonical names of the 23 orthogonal browser tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum CommandName {
    BrowserStatus,
    BrowserTabList,
    BrowserTabOpen,
    BrowserTabClaim,
    BrowserTabRelease,
    BrowserSnapshot,
    BrowserReadText,
    BrowserScreenshot,
    BrowserConsole,
    BrowserNetwork,
    BrowserNavigate,
    BrowserClick,
    BrowserType,
    BrowserPressKey,
    BrowserFillForm,
    BrowserPointer,
    BrowserScroll,
    BrowserDialog,
    BrowserUploadFiles,
    BrowserDownloads,
    BrowserEval,
    BrowserWait,
    BrowserRequestHuman,
}

impl CommandName {
    /// Complete ordered list of all 23 protocol command names.
    pub const ALL: [CommandName; 23] = [
        CommandName::BrowserStatus,
        CommandName::BrowserTabList,
        CommandName::BrowserTabOpen,
        CommandName::BrowserTabClaim,
        CommandName::BrowserTabRelease,
        CommandName::BrowserSnapshot,
        CommandName::BrowserReadText,
        CommandName::BrowserScreenshot,
        CommandName::BrowserConsole,
        CommandName::BrowserNetwork,
        CommandName::BrowserNavigate,
        CommandName::BrowserClick,
        CommandName::BrowserType,
        CommandName::BrowserPressKey,
        CommandName::BrowserFillForm,
        CommandName::BrowserPointer,
        CommandName::BrowserScroll,
        CommandName::BrowserDialog,
        CommandName::BrowserUploadFiles,
        CommandName::BrowserDownloads,
        CommandName::BrowserEval,
        CommandName::BrowserWait,
        CommandName::BrowserRequestHuman,
    ];
}

// ---------------------------------------------------------------------------
// 1. browser_status
// ---------------------------------------------------------------------------

/// Profile selection is specified via the single authoritative `RequestEnvelope.profileId`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatusInput {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct StatusOutput {
    pub connected: bool,
    pub profiles: Vec<ProfileSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<ProfileId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_session_id: Option<BrowserSessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_generation: Option<HostGeneration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instance_id: Option<InstanceId>,
    pub paused: bool,
    pub protocol_version: u32,
    pub autonomy_mode: AutonomyMode,
    pub controlled_tabs: Vec<TabSummary>,
    pub pending_approvals: Vec<ApprovalSummary>,
    pub active_dialogs: Vec<ActiveDialogEntry>,
}

// ---------------------------------------------------------------------------
// 2. browser_tab_list
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabListInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_all: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabListOutput {
    pub tabs: Vec<TabSummary>,
}

// ---------------------------------------------------------------------------
// 3. browser_tab_open
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabOpenInput {
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u32>,
    /// When `true`, captures a compact inline snapshot after claiming and waiting for initial load.
    /// Rejected with `INVALID_PARAMS` when `claim == Some(false)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabOpenOutput {
    pub tab: TabSummary,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lease: Option<SessionLeaseInfo>,
    /// Optional compact inline snapshot captured when `includeSnapshot` is `true` and the tab was claimed.
    /// Mutually exclusive with `snapshot_skipped_reason`; all three snapshot fields are absent when unrequested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<Box<SnapshotOutput>>,
    /// Whether the DOM quieted within the bounded settle window for `snapshot` (`false` = did not quiet or settle skipped).
    /// Present only when `snapshot` is `Some`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_settled: Option<bool>,
    /// Reason the requested inline snapshot was skipped. Mutually exclusive with `snapshot` and `snapshot_settled`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_skipped_reason: Option<SnapshotSkipReason>,
}

// ---------------------------------------------------------------------------
// 4. browser_tab_claim
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabClaimInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub takeover: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabClaimOutput {
    pub tab: TabSummary,
    pub lease: SessionLeaseInfo,
}

// ---------------------------------------------------------------------------
// 5. browser_tab_release
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabReleaseInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_tab: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TabReleaseOutput {
    pub tab_id: u32,
    pub released: bool,
    pub closed: bool,
}

// ---------------------------------------------------------------------------
// 6. browser_snapshot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_hidden: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_nodes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interactive_only: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotRefMeta {
    #[serde(rename = "ref")]
    pub element_ref: ElementRef,
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<UntrustedPageContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_id: Option<String>,
    pub document_generation: DocumentGeneration,
    pub origin: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SnapshotOutput {
    pub tab_id: u32,
    pub document_generation: DocumentGeneration,
    pub attachment_generation: AttachmentGeneration,
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub url: String,
    pub url_truncated: bool,
    #[serde(deserialize_with = "deserialize_bounded_metadata")]
    #[cfg_attr(feature = "schema-gen", schemars(length(max = 2048)))]
    pub title: String,
    pub title_truncated: bool,
    pub truncated: bool,
    pub node_count: u32,
    pub content: UntrustedPageContent,
    pub refs: Vec<SnapshotRefMeta>,
}

// ---------------------------------------------------------------------------
// 7. browser_read_text
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadTextInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<RefTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReadTextOutput {
    pub tab_id: u32,
    pub document_generation: DocumentGeneration,
    pub truncated: bool,
    pub byte_length: u32,
    pub content: UntrustedPageContent,
}

// ---------------------------------------------------------------------------
// 8. browser_screenshot
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScreenshotInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub format: Option<ScreenshotFormat>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_quality_opt"
    )]
    #[cfg_attr(feature = "schema-gen", schemars(range(min = 1, max = 100)))]
    pub quality: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub full_page: Option<bool>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_max_dimension_opt"
    )]
    #[cfg_attr(feature = "schema-gen", schemars(range(min = 1, max = 16384)))]
    pub max_dimension: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clip: Option<ViewportRect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScreenshotOutput {
    pub tab_id: u32,
    pub document_generation: DocumentGeneration,
    pub format: ScreenshotFormat,
    pub width: u32,
    pub height: u32,
    pub device_pixel_ratio: f64,
    pub mime_type: String,
    pub data_base64: String,
    pub annotated: bool,
    pub byte_length: u32,
}

// ---------------------------------------------------------------------------
// 9. browser_console
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ConsoleLevel {
    Debug,
    Log,
    Info,
    Warn,
    Error,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsoleEntry {
    pub seq: SequenceNumber,
    pub timestamp_ms: SafeU64,
    pub level: ConsoleLevel,
    pub text: UntrustedPageContent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_number: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsoleInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub level: Option<ConsoleLevel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<SequenceNumber>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConsoleOutput {
    pub tab_id: u32,
    pub entries: Vec<ConsoleEntry>,
    pub truncated: bool,
    pub next_seq: SequenceNumber,
}

// ---------------------------------------------------------------------------
// 10. browser_network
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkEntry {
    pub seq: SequenceNumber,
    pub request_id: String,
    pub timestamp_ms: SafeU64,
    pub method: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_text: Option<UntrustedPageContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_body: Option<UntrustedPageContent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url_pattern: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_min: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_max: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_bodies: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<SequenceNumber>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkOutput {
    pub tab_id: u32,
    pub entries: Vec<NetworkEntry>,
    pub truncated: bool,
    pub next_seq: SequenceNumber,
    pub bodies_enabled: bool,
}

// ---------------------------------------------------------------------------
// 11. browser_navigate
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum NavigateAction {
    Goto,
    Back,
    Forward,
    Reload,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum LoadState {
    Commit,
    DomContentLoaded,
    Load,
    NetworkIdle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigateInput {
    pub tab_id: u32,
    pub action: NavigateAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wait_until: Option<LoadState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NavigateOutput {
    pub tab_id: u32,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 12. browser_click
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    #[default]
    Left,
    Middle,
    Right,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum KeyModifier {
    Alt,
    Control,
    Meta,
    Shift,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClickInput {
    pub tab_id: u32,
    pub target: RefTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub button: Option<MouseButton>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub click_count: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifiers: Option<Vec<KeyModifier>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub force: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClickOutput {
    pub tab_id: u32,
    pub delta: ActionDelta,
    pub hit_point: CoordinatePoint,
}

// ---------------------------------------------------------------------------
// 13. browser_type
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypeInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<RefTarget>,
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_first: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delay_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TypeOutput {
    pub tab_id: u32,
    pub delta: ActionDelta,
    pub chars_typed: u32,
}

// ---------------------------------------------------------------------------
// 14. browser_press_key
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressKeyInput {
    pub tab_id: u32,
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifiers: Option<Vec<KeyModifier>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<RefTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressKeyOutput {
    pub tab_id: u32,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 15. browser_fill_form
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum FormFieldKind {
    Text,
    Select,
    Checkbox,
    Radio,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FormFieldEntry {
    pub target: RefTarget,
    pub kind: FormFieldKind,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FillFormInput {
    pub tab_id: u32,
    pub fields: Vec<FormFieldEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submit_target: Option<RefTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FillFormOutput {
    pub tab_id: u32,
    pub filled_count: u32,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 16. browser_pointer
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum PointerAction {
    Hover,
    Drag,
    Move,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointerInput {
    pub tab_id: u32,
    pub action: PointerAction,
    pub target: RefTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_target: Option<RefTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steps: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub modifiers: Option<Vec<KeyModifier>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PointerOutput {
    pub tab_id: u32,
    pub delta: ActionDelta,
    pub start_point: CoordinatePoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_point: Option<CoordinatePoint>,
}

// ---------------------------------------------------------------------------
// 17. browser_scroll
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ScrollBehavior {
    #[default]
    Auto,
    Smooth,
    Instant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScrollInput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<RefTarget>,
    pub delta_x: f64,
    pub delta_y: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behavior: Option<ScrollBehavior>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScrollOutput {
    pub tab_id: u32,
    pub scroll_x: f64,
    pub scroll_y: f64,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 18. browser_dialog
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DialogAction {
    Accept,
    Dismiss,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogInput {
    pub tab_id: u32,
    pub dialog_generation: DialogGeneration,
    pub action: DialogAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DialogOutput {
    pub tab_id: u32,
    pub dialog_generation: DialogGeneration,
    pub handled: bool,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 19. browser_upload_files
// ---------------------------------------------------------------------------

fn deserialize_non_empty_unique_staging_ids<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<StagingId>, D::Error> {
    let ids = Vec::<StagingId>::deserialize(deserializer)?;
    if ids.is_empty() {
        return Err(serde::de::Error::custom(
            "stagingIds must contain at least 1 item",
        ));
    }
    if ids.len() > crate::limits::MAX_UPLOAD_FILES_PER_REQUEST {
        return Err(serde::de::Error::custom(format!(
            "stagingIds must contain at most {} items",
            crate::limits::MAX_UPLOAD_FILES_PER_REQUEST
        )));
    }
    let mut seen = std::collections::HashSet::with_capacity(ids.len());
    for id in &ids {
        if !seen.insert(id.as_str()) {
            return Err(serde::de::Error::custom(format!(
                "stagingIds must be unique (duplicate: {id})"
            )));
        }
    }
    Ok(ids)
}

/// Caller-facing file upload command accepting opaque `stagingIds` only.
///
/// The native host resolves staged files strictly inside its private
/// `stagingRoot` and forwards them exclusively via `Envelope::UploadDispatch`
/// (`kind: "upload_dispatch"`, host→extension only).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadFilesInput {
    pub tab_id: u32,
    pub target: RefTarget,
    #[serde(deserialize_with = "deserialize_non_empty_unique_staging_ids")]
    #[cfg_attr(
        feature = "schema-gen",
        schemars(length(min = 1, max = 64), extend("uniqueItems" = true))
    )]
    pub staging_ids: Vec<StagingId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dispatch_events: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UploadFilesOutput {
    pub tab_id: u32,
    pub file_count: u32,
    pub delta: ActionDelta,
}

// ---------------------------------------------------------------------------
// 20. browser_downloads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum DownloadState {
    InProgress,
    Complete,
    Interrupted,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadEntry {
    pub id: String,
    pub filename: UntrustedPageContent,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    pub state: DownloadState,
    pub bytes_received: SafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_bytes: Option<SafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<u32>,
    pub attribution_confidence: DownloadAttributionConfidence,
    pub started_at_ms: SafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<SafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub danger: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadsInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<DownloadState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<SafeU64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DownloadsOutput {
    pub downloads: Vec<DownloadEntry>,
}

// ---------------------------------------------------------------------------
// 21. browser_eval
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalInput {
    pub tab_id: u32,
    pub expression: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub await_promise: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub return_by_value: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EvalOutput {
    pub tab_id: u32,
    pub document_generation: DocumentGeneration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<UntrustedPageContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exception_message: Option<UntrustedPageContent>,
}

// ---------------------------------------------------------------------------
// 22. browser_wait
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum ElementWaitState {
    Visible,
    Hidden,
    Attached,
    Detached,
    Enabled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WaitCondition {
    RefState {
        #[serde(rename = "ref")]
        element_ref: ElementRef,
        state: ElementWaitState,
        #[serde(rename = "expectedAttachmentGeneration")]
        expected_attachment_generation: AttachmentGeneration,
    },
    Text {
        text: String,
        present: bool,
    },
    Url {
        pattern: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exact: Option<bool>,
    },
    LoadState {
        state: LoadState,
    },
    Dialog {
        active: bool,
    },
    Download {
        state: DownloadState,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "filenameContains"
        )]
        filename_contains: Option<String>,
    },
    Approval {
        #[serde(rename = "approvalId")]
        approval_id: crate::ids::ApprovalId,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "targetStatus"
        )]
        target_status: Option<ApprovalStatus>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitInput {
    pub tab_id: u32,
    pub condition: WaitCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<SafeU64>,
    /// Request an optional post-wait inline snapshot on `delta`.
    /// Ignored when `condition.kind == "approval"` (no normal lease / `delta` is `None`).
    /// Unsatisfied non-dialog `browser_wait` timeouts (without dialog interruption) omit all
    /// three snapshot fields (`snapshot`, `snapshotSettled`, `snapshotSkippedReason`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_snapshot: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitOutput {
    pub tab_id: u32,
    pub satisfied: bool,
    pub elapsed_ms: SafeU64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_value: Option<UntrustedPageContent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta: Option<ActionDelta>,
}

// ---------------------------------------------------------------------------
// 23. browser_request_human
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "snake_case")]
pub enum HumanRequestStatus {
    Completed,
    Approved,
    Rejected,
    TimedOut,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestHumanInput {
    pub tab_id: u32,
    pub reason: String,
    pub prompt: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<SafeU64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub require_approval: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestHumanOutput {
    pub tab_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<crate::ids::ApprovalId>,
    pub status: HumanRequestStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    pub elapsed_ms: SafeU64,
}

// ---------------------------------------------------------------------------
// Discriminated unions over all 23 commands
// ---------------------------------------------------------------------------

/// Tagged command request payload carried inside `RequestEnvelope`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(
    tag = "tool",
    content = "params",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum CommandRequest {
    BrowserStatus(StatusInput),
    BrowserTabList(TabListInput),
    BrowserTabOpen(TabOpenInput),
    BrowserTabClaim(TabClaimInput),
    BrowserTabRelease(TabReleaseInput),
    BrowserSnapshot(SnapshotInput),
    BrowserReadText(ReadTextInput),
    BrowserScreenshot(ScreenshotInput),
    BrowserConsole(ConsoleInput),
    BrowserNetwork(NetworkInput),
    BrowserNavigate(NavigateInput),
    BrowserClick(ClickInput),
    BrowserType(TypeInput),
    BrowserPressKey(PressKeyInput),
    BrowserFillForm(FillFormInput),
    BrowserPointer(PointerInput),
    BrowserScroll(ScrollInput),
    BrowserDialog(DialogInput),
    BrowserUploadFiles(UploadFilesInput),
    BrowserDownloads(DownloadsInput),
    BrowserEval(EvalInput),
    BrowserWait(WaitInput),
    BrowserRequestHuman(RequestHumanInput),
}

impl CommandRequest {
    /// Return the canonical `CommandName` for this request.
    #[must_use]
    pub fn name(&self) -> CommandName {
        match self {
            Self::BrowserStatus(_) => CommandName::BrowserStatus,
            Self::BrowserTabList(_) => CommandName::BrowserTabList,
            Self::BrowserTabOpen(_) => CommandName::BrowserTabOpen,
            Self::BrowserTabClaim(_) => CommandName::BrowserTabClaim,
            Self::BrowserTabRelease(_) => CommandName::BrowserTabRelease,
            Self::BrowserSnapshot(_) => CommandName::BrowserSnapshot,
            Self::BrowserReadText(_) => CommandName::BrowserReadText,
            Self::BrowserScreenshot(_) => CommandName::BrowserScreenshot,
            Self::BrowserConsole(_) => CommandName::BrowserConsole,
            Self::BrowserNetwork(_) => CommandName::BrowserNetwork,
            Self::BrowserNavigate(_) => CommandName::BrowserNavigate,
            Self::BrowserClick(_) => CommandName::BrowserClick,
            Self::BrowserType(_) => CommandName::BrowserType,
            Self::BrowserPressKey(_) => CommandName::BrowserPressKey,
            Self::BrowserFillForm(_) => CommandName::BrowserFillForm,
            Self::BrowserPointer(_) => CommandName::BrowserPointer,
            Self::BrowserScroll(_) => CommandName::BrowserScroll,
            Self::BrowserDialog(_) => CommandName::BrowserDialog,
            Self::BrowserUploadFiles(_) => CommandName::BrowserUploadFiles,
            Self::BrowserDownloads(_) => CommandName::BrowserDownloads,
            Self::BrowserEval(_) => CommandName::BrowserEval,
            Self::BrowserWait(_) => CommandName::BrowserWait,
            Self::BrowserRequestHuman(_) => CommandName::BrowserRequestHuman,
        }
    }
}

/// Tagged command response payload carried inside `ResponseEnvelope`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "schema-gen", derive(schemars::JsonSchema))]
#[serde(
    tag = "tool",
    content = "data",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum CommandResponse {
    BrowserStatus(StatusOutput),
    BrowserTabList(TabListOutput),
    BrowserTabOpen(TabOpenOutput),
    BrowserTabClaim(TabClaimOutput),
    BrowserTabRelease(TabReleaseOutput),
    BrowserSnapshot(SnapshotOutput),
    BrowserReadText(ReadTextOutput),
    BrowserScreenshot(ScreenshotOutput),
    BrowserConsole(ConsoleOutput),
    BrowserNetwork(NetworkOutput),
    BrowserNavigate(NavigateOutput),
    BrowserClick(ClickOutput),
    BrowserType(TypeOutput),
    BrowserPressKey(PressKeyOutput),
    BrowserFillForm(FillFormOutput),
    BrowserPointer(PointerOutput),
    BrowserScroll(ScrollOutput),
    BrowserDialog(DialogOutput),
    BrowserUploadFiles(UploadFilesOutput),
    BrowserDownloads(DownloadsOutput),
    BrowserEval(EvalOutput),
    BrowserWait(WaitOutput),
    BrowserRequestHuman(RequestHumanOutput),
}

impl CommandResponse {
    /// Return the canonical `CommandName` for this response.
    #[must_use]
    pub fn name(&self) -> CommandName {
        match self {
            Self::BrowserStatus(_) => CommandName::BrowserStatus,
            Self::BrowserTabList(_) => CommandName::BrowserTabList,
            Self::BrowserTabOpen(_) => CommandName::BrowserTabOpen,
            Self::BrowserTabClaim(_) => CommandName::BrowserTabClaim,
            Self::BrowserTabRelease(_) => CommandName::BrowserTabRelease,
            Self::BrowserSnapshot(_) => CommandName::BrowserSnapshot,
            Self::BrowserReadText(_) => CommandName::BrowserReadText,
            Self::BrowserScreenshot(_) => CommandName::BrowserScreenshot,
            Self::BrowserConsole(_) => CommandName::BrowserConsole,
            Self::BrowserNetwork(_) => CommandName::BrowserNetwork,
            Self::BrowserNavigate(_) => CommandName::BrowserNavigate,
            Self::BrowserClick(_) => CommandName::BrowserClick,
            Self::BrowserType(_) => CommandName::BrowserType,
            Self::BrowserPressKey(_) => CommandName::BrowserPressKey,
            Self::BrowserFillForm(_) => CommandName::BrowserFillForm,
            Self::BrowserPointer(_) => CommandName::BrowserPointer,
            Self::BrowserScroll(_) => CommandName::BrowserScroll,
            Self::BrowserDialog(_) => CommandName::BrowserDialog,
            Self::BrowserUploadFiles(_) => CommandName::BrowserUploadFiles,
            Self::BrowserDownloads(_) => CommandName::BrowserDownloads,
            Self::BrowserEval(_) => CommandName::BrowserEval,
            Self::BrowserWait(_) => CommandName::BrowserWait,
            Self::BrowserRequestHuman(_) => CommandName::BrowserRequestHuman,
        }
    }
}
