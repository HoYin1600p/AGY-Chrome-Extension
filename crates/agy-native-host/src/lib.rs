//! Chrome Native Messaging host and multi-client IPC broker.

pub mod broker;
pub mod client_conn;
pub mod config;
pub mod correlation;
pub mod error;
pub mod host;
pub mod nmh_io;
pub mod staging;

pub use config::{
    DEFAULT_DRAIN_NOTIFY_MS, DEFAULT_NMH_HANDSHAKE_TIMEOUT_MS, DEFAULT_RESUME_TIMEOUT_MS,
    DEFAULT_SHUTDOWN_BUDGET_MS, DEFAULT_STAGING_TIMEOUT_MS, HOST_GENERATION_LOCK_FILE,
    HOST_GENERATION_STATE_FILE, NativeHostConfig, next_persisted_host_generation,
};
pub use error::NativeHostError;
pub use host::{
    BrokerReady, run_native_host_with_io, run_native_host_with_io_and_ready, run_stdio_native_host,
};
