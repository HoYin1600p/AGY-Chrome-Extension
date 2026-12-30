//! Protocol version bounds, frame size limits, and backpressure budgets.

/// Minimum supported wire protocol version.
pub const PROTOCOL_VERSION_MIN: u32 = 1;

/// Maximum supported wire protocol version.
pub const PROTOCOL_VERSION_MAX: u32 = 1;

/// Maximum payload size (bytes) sent from native host to Chrome extension.
pub const MAX_NATIVE_TO_EXT_BYTES: usize = 512 * 1024;

/// Maximum payload size (bytes) sent from Chrome extension to native host.
pub const MAX_EXT_TO_NATIVE_BYTES: usize = 32 * 1024 * 1024;

/// Maximum payload size (bytes) for a single local IPC frame.
pub const MAX_IPC_FRAME_BYTES: usize = 32 * 1024 * 1024;

/// Default output budget (bytes) returned by MCP tool responses.
pub const DEFAULT_MCP_OUTPUT_BUDGET_BYTES: usize = 8 * 1024 * 1024;

/// Default maximum number of concurrent screenshot captures per profile.
pub const DEFAULT_MAX_CONCURRENT_SCREENSHOTS: usize = 2;

/// Maximum queued outgoing bytes allowed per connected IPC client.
pub const MAX_QUEUED_BYTES_PER_CLIENT: usize = 32 * 1024 * 1024;

/// Maximum total queued outgoing bytes allowed across all clients.
pub const MAX_GLOBAL_QUEUED_BYTES: usize = 96 * 1024 * 1024;

/// Default command execution deadline in milliseconds.
pub const DEFAULT_COMMAND_DEADLINE_MS: u64 = 30_000;

/// Maximum number of files permitted in a single staging or upload request.
pub const MAX_UPLOAD_FILES_PER_REQUEST: usize = 64;
