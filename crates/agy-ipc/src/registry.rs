//! Atomic instance descriptor registry, discovery, safe dead-endpoint pruning, and profile selection.

use crate::error::{IpcError, ProfileCandidate};
#[cfg(unix)]
use crate::paths::UNIX_PRIVATE_FILE_MODE;
use crate::paths::{ensure_private_dir, is_process_alive, verify_private_dir};
use crate::transport::IpcStream;
use agy_protocol::{
    BrowserSessionId, HostGeneration, InstanceId, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN,
    ProfileId, is_valid_hex64,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

const MAX_DESCRIPTOR_BYTES: u64 = 64 * 1024;
const PROBE_CONNECT_TIMEOUT: Duration = Duration::from_millis(500);

/// Metadata published by a running native host instance for local IPC discovery.
///
/// The custom `Debug` implementation redacts `auth_secret`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InstanceDescriptor {
    pub instance_id: InstanceId,
    pub profile_id: ProfileId,
    pub browser_session_id: BrowserSessionId,
    pub host_generation: HostGeneration,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_label: Option<String>,
    pub browser_name: String,
    pub extension_version: String,
    pub pid: u32,
    pub ipc_address: String,
    pub auth_secret: String,
    pub protocol_min: u32,
    pub protocol_max: u32,
    pub started_at_ms: u64,
}

impl fmt::Debug for InstanceDescriptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("InstanceDescriptor")
            .field("instance_id", &self.instance_id)
            .field("profile_id", &self.profile_id)
            .field("browser_session_id", &self.browser_session_id)
            .field("host_generation", &self.host_generation)
            .field("profile_label", &self.profile_label)
            .field("browser_name", &self.browser_name)
            .field("extension_version", &self.extension_version)
            .field("pid", &self.pid)
            .field("ipc_address", &self.ipc_address)
            .field("auth_secret", &"<redacted>")
            .field("protocol_min", &self.protocol_min)
            .field("protocol_max", &self.protocol_max)
            .field("started_at_ms", &self.started_at_ms)
            .finish()
    }
}

impl InstanceDescriptor {
    /// Validate descriptor invariants before writing or accepting from disk.
    pub fn validate(&self) -> Result<(), IpcError> {
        let _ = descriptor_file_name(&self.instance_id)?;
        if !is_valid_hex64(&self.auth_secret) {
            return Err(IpcError::InvalidParams(
                "descriptor authSecret must be 64 lowercase hex chars".to_owned(),
            ));
        }
        if self.ipc_address.trim().is_empty() {
            return Err(IpcError::InvalidParams(
                "descriptor ipcAddress must not be empty".to_owned(),
            ));
        }
        if self.protocol_min > self.protocol_max {
            return Err(IpcError::InvalidParams(
                "descriptor protocolMin must be <= protocolMax".to_owned(),
            ));
        }
        if self.pid == 0 {
            return Err(IpcError::InvalidParams(
                "descriptor pid must be greater than zero".to_owned(),
            ));
        }
        Ok(())
    }

    /// Build a non-secret candidate summary suitable for error details and listings.
    #[must_use]
    pub fn to_candidate(&self) -> ProfileCandidate {
        ProfileCandidate {
            instance_id: self.instance_id.as_str().to_owned(),
            profile_id: self.profile_id.as_str().to_owned(),
            browser_session_id: self.browser_session_id.as_str().to_owned(),
            host_generation: self.host_generation.as_str().to_owned(),
            profile_label: self.profile_label.clone(),
            browser_name: self.browser_name.clone(),
            extension_version: self.extension_version.clone(),
            pid: self.pid,
        }
    }

    /// Return true when the descriptor protocol range overlaps this crate's supported range.
    #[must_use]
    pub fn protocol_overlaps_supported(&self) -> bool {
        self.protocol_min <= PROTOCOL_VERSION_MAX && self.protocol_max >= PROTOCOL_VERSION_MIN
    }
}

/// Discovered live instance entry paired with the descriptor file path it came from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveProfile {
    pub descriptor: InstanceDescriptor,
    pub descriptor_path: PathBuf,
}

/// Outcome of probing a discovered instance descriptor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeStatus {
    /// Endpoint is live and matches the descriptor's PID and supported protocol range.
    Live,
    /// Endpoint answered with a mismatched peer while the recorded PID is dead.
    /// Safe to remove the descriptor only — never unlink the socket file.
    DeadConfirmed,
    /// Endpoint explicitly returned `NotFound`/`ConnectionRefused` and the recorded PID is dead.
    /// Safe to remove both the descriptor and a matching local Unix socket in the same dir.
    DeadNoListener,
    /// Endpoint is busy, permission-denied, timed out, or protocol-mismatched; never prune.
    KeepUncertain,
}

/// Return `true` only when a probe status explicitly confirmed there is no live listener,
/// making it safe to unlink a matching Unix socket file alongside its descriptor.
#[must_use]
pub const fn should_unlink_socket(status: ProbeStatus) -> bool {
    matches!(status, ProbeStatus::DeadNoListener)
}

/// Detailed report produced by profile discovery.
#[derive(Debug, Default)]
pub struct DiscoveryReport {
    pub live: Vec<LiveProfile>,
    pub pruned: Vec<PathBuf>,
    pub kept_uncertain: Vec<PathBuf>,
    pub protocol_mismatches: Vec<LiveProfile>,
}

/// Compute the canonical descriptor filename `instance-<instance_id>.json`.
///
/// Rejects characters that are unsafe in cross-platform filenames (e.g. `:`, `/`, `\`).
pub fn descriptor_file_name(instance_id: &InstanceId) -> Result<String, IpcError> {
    let raw = instance_id.as_str();
    if raw.is_empty()
        || !raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(IpcError::InvalidParams(format!(
            "instanceId contains characters unsafe for descriptor filenames: {raw}"
        )));
    }
    Ok(format!("instance-{raw}.json"))
}

/// Atomically write an [`InstanceDescriptor`] into `dir/instance-<instance_id>.json`.
///
/// Writes to a temporary file in the same directory (`0600` on Unix), fsyncs it, and renames
/// atomically into place so readers never observe partial JSON or trailing bytes.
pub fn write_descriptor_atomic(dir: &Path, desc: &InstanceDescriptor) -> Result<PathBuf, IpcError> {
    desc.validate()?;
    ensure_private_dir(dir)?;

    let file_name = descriptor_file_name(&desc.instance_id)?;
    let final_path = dir.join(&file_name);
    let tmp_path = dir.join(format!(
        ".instance-{}-{}.tmp",
        desc.instance_id.as_str(),
        Uuid::new_v4().simple()
    ));

    let payload = serde_json::to_vec(desc)?;

    let write_res = (|| -> Result<(), IpcError> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(UNIX_PRIVATE_FILE_MODE);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(UNIX_PRIVATE_FILE_MODE))?;
        }
        drop(file);
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    if let Err(err) = std::fs::rename(&tmp_path, &final_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(IpcError::Io(err));
    }

    Ok(final_path)
}

fn read_regular_descriptor(path: &Path) -> Result<Option<InstanceDescriptor>, IpcError> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(IpcError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Ok(None);
    }
    if meta.len() > MAX_DESCRIPTOR_BYTES {
        tracing::warn!(path = %path.display(), size = meta.len(), "ignoring oversized descriptor");
        return Ok(None);
    }
    let bytes = std::fs::read(path)?;
    let desc: InstanceDescriptor = serde_json::from_slice(&bytes)?;
    desc.validate()?;
    Ok(Some(desc))
}

/// Remove `dir/instance-<instance_id>.json` **only** if it is a regular non-symlink file
/// whose parsed `instanceId` matches `instance_id`.
///
/// Never follows descriptor-supplied paths or symlinks. Returns `Ok(true)` if removed.
pub fn remove_descriptor_guarded(dir: &Path, instance_id: &InstanceId) -> Result<bool, IpcError> {
    let file_name = descriptor_file_name(instance_id)?;
    let path = dir.join(file_name);

    let desc = match read_regular_descriptor(&path) {
        Ok(Some(d)) => d,
        Ok(None) => return Ok(false),
        Err(err) => {
            tracing::warn!(
                path = %path.display(),
                error = %err,
                "refusing to remove unreadable or invalid descriptor"
            );
            return Ok(false);
        }
    };

    if desc.instance_id != *instance_id {
        tracing::warn!(
            path = %path.display(),
            expected = %instance_id,
            found = %desc.instance_id,
            "refusing to remove descriptor with mismatched instanceId"
        );
        return Ok(false);
    }

    // Re-check symlink immediately before unlink.
    let meta = match std::fs::symlink_metadata(&path) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(IpcError::Io(err)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Ok(false);
    }

    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(IpcError::Io(err)),
    }
}

/// Default endpoint probe used during discovery.
///
/// Never classifies busy, permission-denied, timeout, or protocol-mismatch conditions
/// as `DeadConfirmed`.
pub async fn probe_descriptor_default(desc: &InstanceDescriptor) -> ProbeStatus {
    if !desc.protocol_overlaps_supported() {
        return ProbeStatus::KeepUncertain;
    }

    let pid_alive = is_process_alive(desc.pid);
    match IpcStream::connect_with_timeout(&desc.ipc_address, Some(desc.pid), PROBE_CONNECT_TIMEOUT)
        .await
    {
        Ok(stream) => {
            let matches_pid = stream.peer_pid().is_none_or(|peer| peer == desc.pid);
            drop(stream);
            if matches_pid {
                ProbeStatus::Live
            } else if pid_alive == Some(false) {
                ProbeStatus::DeadConfirmed
            } else {
                ProbeStatus::KeepUncertain
            }
        }
        Err(err) if err.is_endpoint_missing() => {
            if pid_alive == Some(false) {
                ProbeStatus::DeadNoListener
            } else {
                // Process appears alive (or status unknown); avoid racing startup/shutdown.
                ProbeStatus::KeepUncertain
            }
        }
        Err(IpcError::AuthFailed(_)) => {
            // PID mismatch on connect means a different process now owns this endpoint.
            if pid_alive == Some(false) {
                ProbeStatus::DeadConfirmed
            } else {
                ProbeStatus::KeepUncertain
            }
        }
        Err(IpcError::Timeout(_)) => ProbeStatus::KeepUncertain,
        Err(IpcError::Io(ref io_err))
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
            ) =>
        {
            ProbeStatus::KeepUncertain
        }
        Err(_) => ProbeStatus::KeepUncertain,
    }
}

/// Scan candidate runtime directories using a caller-supplied async probe function.
///
/// Only entries for which `probe` returns [`ProbeStatus::DeadConfirmed`] or
/// [`ProbeStatus::DeadNoListener`] are pruned via [`remove_descriptor_guarded`].
/// A matching Unix socket file is unlinked only for [`ProbeStatus::DeadNoListener`].
pub async fn discover_profiles_with_probe<F, Fut>(dirs: &[PathBuf], mut probe: F) -> DiscoveryReport
where
    F: FnMut(InstanceDescriptor) -> Fut,
    Fut: std::future::Future<Output = ProbeStatus>,
{
    let mut report = DiscoveryReport::default();
    let mut seen_instances = BTreeSet::new();

    for dir in dirs {
        if let Err(err) = verify_private_dir(dir) {
            tracing::debug!(dir = %dir.display(), error = %err, "skipping runtime directory");
            continue;
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(rd) => rd,
            Err(err) => {
                tracing::debug!(dir = %dir.display(), error = %err, "unable to read runtime directory");
                continue;
            }
        };

        for entry in entries.flatten() {
            let path = entry.path();
            let Some(file_name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if !file_name.starts_with("instance-") || !file_name.ends_with(".json") {
                continue;
            }

            let desc = match read_regular_descriptor(&path) {
                Ok(Some(d)) => d,
                Ok(None) => continue,
                Err(err) => {
                    tracing::debug!(path = %path.display(), error = %err, "skipping invalid descriptor");
                    continue;
                }
            };

            let Ok(expected_name) = descriptor_file_name(&desc.instance_id) else {
                continue;
            };
            if file_name != expected_name {
                tracing::warn!(
                    path = %path.display(),
                    expected = %expected_name,
                    "skipping descriptor whose filename does not match instanceId"
                );
                continue;
            }

            if !desc.protocol_overlaps_supported() {
                if seen_instances.insert(desc.instance_id.as_str().to_owned()) {
                    report.protocol_mismatches.push(LiveProfile {
                        descriptor: desc,
                        descriptor_path: path.clone(),
                    });
                }
                report.kept_uncertain.push(path);
                continue;
            }

            let status = probe(desc.clone()).await;
            match status {
                ProbeStatus::Live => {
                    if seen_instances.insert(desc.instance_id.as_str().to_owned()) {
                        report.live.push(LiveProfile {
                            descriptor: desc,
                            descriptor_path: path,
                        });
                    }
                }
                ProbeStatus::DeadConfirmed | ProbeStatus::DeadNoListener => {
                    match remove_descriptor_guarded(dir, &desc.instance_id) {
                        Ok(true) => {
                            #[cfg(unix)]
                            if should_unlink_socket(status) {
                                remove_matching_unix_socket_in_dir(dir, &desc.ipc_address);
                            }
                            report.pruned.push(path);
                        }
                        Ok(false) => report.kept_uncertain.push(path),
                        Err(err) => {
                            tracing::warn!(
                                path = %path.display(),
                                error = %err,
                                "failed to prune dead descriptor"
                            );
                            report.kept_uncertain.push(path);
                        }
                    }
                }
                ProbeStatus::KeepUncertain => {
                    report.kept_uncertain.push(path);
                }
            }
        }
    }

    report
}

/// Scan all candidate runtime directories and return live profile instances, pruning only
/// definitively dead descriptors.
pub async fn discover_profiles(dirs: &[PathBuf]) -> Vec<LiveProfile> {
    discover_profiles_with_probe(
        dirs,
        |desc| async move { probe_descriptor_default(&desc).await },
    )
    .await
    .live
}

#[cfg(unix)]
fn remove_matching_unix_socket_in_dir(dir: &Path, ipc_address: &str) {
    use std::os::unix::fs::FileTypeExt;
    let sock_path = Path::new(ipc_address);
    if sock_path.parent() != Some(dir) {
        return;
    }
    let Some(file_name) = sock_path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let Some(hex16) = file_name.strip_suffix(".sock") else {
        return;
    };
    if crate::paths::validate_instance_hex16(hex16).is_err() {
        return;
    }
    if let Ok(meta) = std::fs::symlink_metadata(sock_path)
        && meta.file_type().is_socket()
    {
        let _ = std::fs::remove_file(sock_path);
    }
}

fn pick_newest<'a>(profiles: &[&'a LiveProfile]) -> &'a LiveProfile {
    profiles
        .iter()
        .copied()
        .max_by(|a, b| {
            let gen_cmp = a
                .descriptor
                .host_generation
                .cmp(&b.descriptor.host_generation);
            gen_cmp
                .then_with(|| a.descriptor.started_at_ms.cmp(&b.descriptor.started_at_ms))
                .then_with(|| a.descriptor.instance_id.cmp(&b.descriptor.instance_id))
        })
        .expect("profiles slice is non-empty")
}

/// Select the target live profile from discovered profiles, enforcing single-session uniqueness.
pub fn select_profile<'a>(
    profiles: &'a [LiveProfile],
    requested_profile_id: Option<&ProfileId>,
) -> Result<&'a LiveProfile, IpcError> {
    if profiles.is_empty() {
        return Err(IpcError::NoConnectedProfile);
    }

    if let Some(req_id) = requested_profile_id {
        let matching: Vec<&LiveProfile> = profiles
            .iter()
            .filter(|p| &p.descriptor.profile_id == req_id)
            .collect();
        if matching.is_empty() {
            return Err(IpcError::ProfileNotFound {
                profile_id: req_id.as_str().to_owned(),
            });
        }
        let distinct_sessions: BTreeSet<&str> = matching
            .iter()
            .map(|p| p.descriptor.browser_session_id.as_str())
            .collect();
        if distinct_sessions.len() > 1 {
            return Err(IpcError::DuplicateProfileId {
                profile_id: req_id.as_str().to_owned(),
                candidates: matching
                    .iter()
                    .map(|p| p.descriptor.to_candidate())
                    .collect(),
            });
        }
        return Ok(pick_newest(&matching));
    }

    // No explicit profile requested: group by profile_id.
    let mut by_profile: BTreeMap<&str, Vec<&LiveProfile>> = BTreeMap::new();
    for p in profiles {
        by_profile
            .entry(p.descriptor.profile_id.as_str())
            .or_default()
            .push(p);
    }

    if by_profile.len() > 1 {
        let candidates = profiles
            .iter()
            .map(|p| p.descriptor.to_candidate())
            .collect();
        return Err(IpcError::AmbiguousProfile { candidates });
    }

    let (profile_id, group) = by_profile
        .into_iter()
        .next()
        .expect("profiles slice is non-empty");
    let distinct_sessions: BTreeSet<&str> = group
        .iter()
        .map(|p| p.descriptor.browser_session_id.as_str())
        .collect();
    if distinct_sessions.len() > 1 {
        return Err(IpcError::DuplicateProfileId {
            profile_id: profile_id.to_owned(),
            candidates: group.iter().map(|p| p.descriptor.to_candidate()).collect(),
        });
    }

    Ok(pick_newest(&group))
}
