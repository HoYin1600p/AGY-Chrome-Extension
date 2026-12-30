/**
 * Shared Milestone 4 constants.
 *
 * Leaf module: zero imports (preserves the acyclic extension dependency DAG).
 */

/** Sentinel tab ID used exclusively for unbound `browser_tab_open` approval grants. */
export const UNBOUND_TAB_ID = 0;

// ---------------------------------------------------------------------------
// Storage keys (`chrome.storage.local` / `chrome.storage.session`)
// ---------------------------------------------------------------------------

export const SETTINGS_STORAGE_KEY = "agy_m4_settings_v1";
export const APPROVALS_STORAGE_KEY = "agy_m4_approvals_v1";
export const HANDOFF_STORAGE_KEY = "agy_m4_handoff_v1";
export const TELEMETRY_SEQ_STORAGE_KEY = "agy_m4_telemetry_seq_v1";

// ---------------------------------------------------------------------------
// Alarms (`chrome.alarms`)
// ---------------------------------------------------------------------------

export const APPROVAL_EXPIRY_ALARM_NAME = "agy_m4_approval_expiry_v1";

// ---------------------------------------------------------------------------
// Upload staging caps & TTLs (mirrored with native host)
// ---------------------------------------------------------------------------

export const STAGING_MAX_FILES_PER_CLIENT = 64;
export const STAGING_MAX_BYTES_PER_CLIENT = 128 * 1024 * 1024;
export const STAGING_MAX_FILES_GLOBAL = 128;
export const STAGING_MAX_BYTES_GLOBAL = 256 * 1024 * 1024;
export const STAGING_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const STAGING_MAX_CONCURRENCY = 4;
export const STAGING_TTL_MS = 300_000;
export const STAGING_APPROVAL_GRACE_MS = 30_000;
export const STAGING_ORPHAN_SWEEP_AGE_MS = 60_000;

// ---------------------------------------------------------------------------
// Telemetry, buffer, approval, handoff & overlay caps / TTLs
// ---------------------------------------------------------------------------

export const TELEMETRY_SEQ_BLOCK_SIZE = 100;
export const CONSOLE_BUFFER_MAX_ENTRIES = 1000;
export const NETWORK_BUFFER_MAX_ENTRIES = 1000;
export const NETWORK_BODY_MAX_BYTES = 64 * 1024;
export const DOWNLOAD_BUFFER_MAX_ENTRIES = 500;
export const EVAL_RESULT_MAX_BYTES = 256 * 1024;
export const DEFAULT_APPROVAL_TTL_MS = 300_000;
export const MAX_PENDING_APPROVALS = 500;
export const DEFAULT_HANDOFF_TIMEOUT_MS = 300_000;
export const DEFAULT_HANDOFF_DRAIN_CEILING_MS = 5_000;
export const OVERLAY_SUPPRESSION_MAX_MS = 10_000;
export const APPROVAL_SUMMARY_MAX_CHARS = 512;
export const HANDOFF_REASON_MAX_CHARS = 512;
export const HANDOFF_PROMPT_MAX_CHARS = 2048;

// ---------------------------------------------------------------------------
// Canonical mask & error strings
// ---------------------------------------------------------------------------

export const REDACTED_MASK = "[REDACTED]";
export const REDACTED_URL_PLACEHOLDER = "[redacted]";
export const FILE_SCHEME_ACCESS_REQUIRED_MESSAGE =
  "Allow access to file URLs must be enabled for this extension before uploading files.";
export const APPROVAL_PENDING_AFTER_DISPATCH_MESSAGE =
  "Cannot emit APPROVAL_PENDING after mutating dispatch has begun.";
export const APPROVAL_PENDING_INVALID_DETAILS_MESSAGE =
  "APPROVAL_PENDING error must include exactly approvalId, operationId, and expiresAtMs.";
