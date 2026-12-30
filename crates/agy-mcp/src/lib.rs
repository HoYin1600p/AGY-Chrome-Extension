//! Official `rmcp` 3.17.1 stdio MCP server for AGY-Chrome-Extension.

pub mod client_pool;
pub mod error;
pub mod ipc_backend;
pub mod server;
mod server_dispatch;
mod server_upload;
pub mod tools;

pub use client_pool::{
    AsyncIpcStream, CallOutcome, ClientPool, DiscoveredProfile, HandshakeOutput, MCP_CLIENT_NAME,
    MCP_CLIENT_VERSION, ProfileBackend, ProfileStream, select_live_profile,
};
pub use error::{McpBridgeError, invalid_params_error};
pub use ipc_backend::AgyIpcBackend;
pub use server::{McpServer, run_stdio_mcp_server};
pub use tools::{
    ApprovalStatusParam, BrowserClickParams, BrowserDialogParams, BrowserFillFormParams,
    BrowserNavigateParams, BrowserPointerParams, BrowserPressKeyParams, BrowserReadTextParams,
    BrowserScreenshotParams, BrowserScrollParams, BrowserSnapshotParams, BrowserStatusParams,
    BrowserTabClaimParams, BrowserTabListParams, BrowserTabOpenParams, BrowserTabReleaseParams,
    BrowserTypeParams, BrowserWaitParams, DEFAULT_WAIT_TIMEOUT_MS, DialogActionParam,
    DownloadStateParam, ElementWaitStateParam, FormFieldEntryParam, FormFieldKindParam,
    KeyModifierParam, LoadStateParam, MAX_ACTION_TEXT_BYTES, MAX_CLICK_COUNT, MAX_FILL_FORM_FIELDS,
    MAX_KEY_BYTES, MAX_POINTER_STEPS, MAX_READ_TEXT_BYTES, MAX_TYPE_DELAY_MS,
    MAX_WAIT_IPC_DEADLINE_MS, MAX_WAIT_TIMEOUT_MS, MIN_CLICK_COUNT, MIN_FILL_FORM_FIELDS,
    MIN_POINTER_STEPS, MIN_WAIT_IPC_DEADLINE_MS, MIN_WAIT_TIMEOUT_MS, MouseButtonParam,
    NavigateActionParam, PointerActionParam, RefTargetParam, ScreenshotFormatParam,
    ScrollBehaviorParam, ViewportRectParam, WAIT_IPC_DEADLINE_GRACE_MS, WaitConditionParam,
    WaitLoadStateParam,
};
