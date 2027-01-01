//! Cross-platform OS-private local IPC, mutual authentication, and profile instance registry.

pub mod auth;
pub mod error;
pub mod paths;
pub mod registry;
pub mod transport;

#[cfg(unix)]
mod transport_unix;
#[cfg(windows)]
mod transport_win;

pub use auth::{
    AUTH_TRANSCRIPT_PREFIX, ClientHandshakeResult, ServerHandshakeResult, ServerIdentity,
    compute_auth_proof, generate_instance_hex16, generate_secret_hex64, perform_client_handshake,
    perform_client_handshake_with_progress, perform_server_handshake,
    perform_server_handshake_fallible, verify_auth_proof,
};
pub use error::{IpcError, ProfileCandidate};
#[cfg(windows)]
pub use paths::current_user_sid_string;
pub use paths::{
    LINUX_SUN_PATH_MAX_BYTES, MACOS_SUN_PATH_MAX_BYTES, UNIX_PRIVATE_DIR_MODE,
    UNIX_PRIVATE_FILE_MODE, candidate_runtime_dirs, ensure_private_dir, is_process_alive,
    pipe_or_socket_path, pipe_or_socket_path_in_dir, primary_runtime_dir, sid_hash12,
    unix_sun_path_max_bytes, validate_instance_hex16, validate_unix_socket_path,
    validate_unix_socket_path_for_limit, verify_private_dir,
};
pub use registry::{
    DiscoveryReport, InstanceDescriptor, LiveProfile, ProbeStatus, descriptor_file_name,
    discover_profiles, discover_profiles_with_probe, probe_descriptor_default,
    remove_descriptor_guarded, select_profile, should_unlink_socket, write_descriptor_atomic,
};
pub use transport::{DEFAULT_CONNECT_TIMEOUT, IpcListener, IpcStream};
