//! Configuration and cross-process-safe persisted monotonic `hostGeneration`.

use crate::error::NativeHostError;
use agy_ipc::ensure_private_dir;
use agy_protocol::{HostGeneration, InstanceId};
use std::io::Write;
use std::path::{Path, PathBuf};
use uuid::Uuid;

/// Default timeout for waiting on extension `resume_sessions_response`.
pub const DEFAULT_RESUME_TIMEOUT_MS: u64 = 2_000;

/// Default timeout for the initial extension `hello` handshake on `stdin`.
pub const DEFAULT_NMH_HANDSHAKE_TIMEOUT_MS: u64 = 5_000;

/// Default total shutdown budget after native messaging `stdin` EOF.
pub const DEFAULT_SHUTDOWN_BUDGET_MS: u64 = 2_000;

/// Default maximum time spent staging files or awaiting initial profile settings.
pub const DEFAULT_STAGING_TIMEOUT_MS: u64 = 30_000;

/// Default bounded time spent attempting to send `host.draining` on shutdown.
pub const DEFAULT_DRAIN_NOTIFY_MS: u64 = 500;

/// Default browser label recorded in the instance descriptor.
pub const DEFAULT_BROWSER_NAME: &str = "Chrome";

/// Default extension version recorded when none is supplied by config.
pub const DEFAULT_EXTENSION_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Persisted monotonic `hostGeneration` state file inside the private runtime dir.
pub const HOST_GENERATION_STATE_FILE: &str = "host-generation.state";

/// Advisory lock file serializing concurrent updates to `host-generation.state`.
pub const HOST_GENERATION_LOCK_FILE: &str = "host-generation.lock";

/// Runtime configuration for [`crate::run_stdio_native_host`] and
/// [`crate::run_native_host_with_io`].
#[derive(Debug, Clone)]
pub struct NativeHostConfig {
    /// Minimum/default generation used when no persisted state exists yet.
    pub host_generation: HostGeneration,
    /// Optional explicit override bypassing persisted `host-generation.state` increment.
    pub host_generation_override: Option<HostGeneration>,
    /// Stable instance identifier for this host invocation.
    pub instance_id: InstanceId,
    /// Expected caller extension origin (`chrome-extension://<id>/`), when known.
    pub extension_origin: Option<String>,
    /// Maximum time to wait for the initial extension `hello` frame.
    pub nmh_handshake_timeout_ms: u64,
    /// Maximum time to wait for the extension to resolve `resume_sessions_request`.
    pub resume_timeout_ms: u64,
    /// Maximum time allowed for full teardown after `stdin` EOF.
    pub shutdown_budget_ms: u64,
    /// Maximum time spent trying to notify connected clients with `host.draining`.
    pub drain_notify_ms: u64,
    /// Maximum time allowed for staging files and waiting for initial `ProfileUpdated`.
    pub staging_timeout_ms: u64,
    /// Optional override for the IPC descriptor/socket runtime directory (used by tests).
    pub runtime_dir_override: Option<PathBuf>,
}

impl Default for NativeHostConfig {
    fn default() -> Self {
        Self {
            host_generation: HostGeneration::from_u64(1),
            host_generation_override: None,
            instance_id: InstanceId::generate(),
            extension_origin: None,
            nmh_handshake_timeout_ms: DEFAULT_NMH_HANDSHAKE_TIMEOUT_MS,
            resume_timeout_ms: DEFAULT_RESUME_TIMEOUT_MS,
            shutdown_budget_ms: DEFAULT_SHUTDOWN_BUDGET_MS,
            drain_notify_ms: DEFAULT_DRAIN_NOTIFY_MS,
            staging_timeout_ms: DEFAULT_STAGING_TIMEOUT_MS,
            runtime_dir_override: None,
        }
    }
}

impl NativeHostConfig {
    /// Build a new configuration using the provided explicit identity values and default timeouts.
    #[must_use]
    pub fn new(
        host_generation: HostGeneration,
        instance_id: InstanceId,
        extension_origin: Option<String>,
    ) -> Self {
        Self {
            host_generation: host_generation.clone(),
            host_generation_override: Some(host_generation),
            instance_id,
            extension_origin,
            ..Self::default()
        }
    }
}

/// Atomically read, increment, and persist `host-generation.state` in `runtime_dir`
/// while holding an exclusive cross-process file lock on `host-generation.lock`.
///
/// Fails closed on corrupt, non-regular, symlinked, or unwritable state files.
pub fn next_persisted_host_generation(
    runtime_dir: &Path,
    floor: &HostGeneration,
) -> Result<HostGeneration, NativeHostError> {
    ensure_private_dir(runtime_dir)?;
    let lock_path = runtime_dir.join(HOST_GENERATION_LOCK_FILE);
    let state_path = runtime_dir.join(HOST_GENERATION_STATE_FILE);
    let floor_val = floor.to_u64().unwrap_or(1).max(1);

    // Reject symlinked lock file before opening.
    if let Ok(meta) = std::fs::symlink_metadata(&lock_path)
        && (meta.file_type().is_symlink() || !meta.is_file())
    {
        return Err(NativeHostError::InvalidConfig(format!(
            "refusing to use non-regular host generation lock file: {}",
            lock_path.display()
        )));
    }

    let mut lock_opts = std::fs::OpenOptions::new();
    lock_opts
        .read(true)
        .write(true)
        .create(true)
        .truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        lock_opts.mode(agy_ipc::UNIX_PRIVATE_FILE_MODE);
    }
    let lock_file = lock_opts.open(&lock_path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        lock_file.set_permissions(std::fs::Permissions::from_mode(
            agy_ipc::UNIX_PRIVATE_FILE_MODE,
        ))?;
    }
    // Exclusive cross-process lock; released automatically when `lock_file` drops.
    lock_file.lock()?;

    let prev = match std::fs::symlink_metadata(&state_path) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => {
            return Err(NativeHostError::InvalidConfig(format!(
                "refusing to read non-regular host generation state file: {}",
                state_path.display()
            )));
        }
        Ok(_) => {
            let text = std::fs::read_to_string(&state_path)?;
            let trimmed = text.trim();
            if trimmed.is_empty() {
                return Err(NativeHostError::InvalidConfig(format!(
                    "corrupt empty host generation state file: {}",
                    state_path.display()
                )));
            }
            Some(trimmed.parse::<u64>().map_err(|_| {
                NativeHostError::InvalidConfig(format!(
                    "corrupt host generation state value: {trimmed:?}"
                ))
            })?)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(err.into()),
    };

    let next_val = match prev {
        Some(existing) => existing
            .max(floor_val.saturating_sub(1))
            .checked_add(1)
            .ok_or_else(|| {
                NativeHostError::InvalidConfig("hostGeneration counter overflowed u64".to_owned())
            })?,
        None => floor_val,
    };

    let tmp_path = runtime_dir.join(format!(".host-gen-{}.tmp", Uuid::new_v4().simple()));
    let payload = format!("{next_val}\n");

    let write_res = (|| -> Result<(), std::io::Error> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(agy_ipc::UNIX_PRIVATE_FILE_MODE);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(payload.as_bytes())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(
                agy_ipc::UNIX_PRIVATE_FILE_MODE,
            ))?;
        }
        file.sync_all()?;
        drop(file);
        std::fs::rename(&tmp_path, &state_path)
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err.into());
    }

    drop(lock_file);
    Ok(HostGeneration::from_u64(next_val))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::sync::Arc;

    #[cfg(not(unix))]
    fn test_temp_dir() -> PathBuf {
        std::env::var_os("CARGO_TARGET_TMPDIR")
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var_os("TEMP").filter(|v| !v.is_empty()))
            .or_else(|| std::env::var_os("TMP").filter(|v| !v.is_empty()))
            .or_else(|| std::env::var_os("TMPDIR").filter(|v| !v.is_empty()))
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"))
    }

    #[test]
    fn concurrent_next_persisted_host_generation_is_strictly_unique() {
        let short = &Uuid::new_v4().simple().to_string()[..8];
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/agy-hg-{short}"));
        #[cfg(not(unix))]
        let dir = test_temp_dir().join(format!("agy-hg-{short}"));
        ensure_private_dir(&dir).unwrap();

        let dir_arc = Arc::new(dir.clone());
        let threads = 6usize;
        let per_thread = 4usize;
        let mut handles = Vec::new();
        for _ in 0..threads {
            let d = Arc::clone(&dir_arc);
            handles.push(std::thread::spawn(move || {
                let mut out = Vec::with_capacity(per_thread);
                let floor = HostGeneration::from_u64(1);
                for _ in 0..per_thread {
                    out.push(
                        next_persisted_host_generation(&d, &floor)
                            .unwrap()
                            .to_u64()
                            .unwrap(),
                    );
                }
                out
            }));
        }

        let mut seen = BTreeSet::new();
        for h in handles {
            for val in h.join().unwrap() {
                assert!(seen.insert(val), "duplicate hostGeneration emitted: {val}");
            }
        }
        let expected: BTreeSet<u64> = (1..=(threads * per_thread) as u64).collect();
        assert_eq!(seen, expected);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
