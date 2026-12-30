//! Environment diagnostics (`doctor`) for binary, NMH manifests, sockets, and live profiles.

use crate::browsers::{
    BrowserKind, HostEnv, Platform, detect_installed_browsers, detect_unsupported_hints,
    manifest_filename_for, resolve_nmh_location,
};
use crate::nmh::{NATIVE_MESSAGING_HOST_NAME, NmhManifest, validate_extension_id};
use agy_ipc::{
    ProfileCandidate, candidate_runtime_dirs, discover_profiles_with_probe, primary_runtime_dir,
    probe_descriptor_default, validate_unix_socket_path_for_limit, verify_private_dir,
};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

/// Options controlling what [`run_doctor`] inspects.
#[derive(Debug, Clone, Default)]
pub struct DoctorOptions {
    pub binary_path: Option<PathBuf>,
    pub expected_extension_ids: Vec<String>,
    pub browsers: Vec<BrowserKind>,
    pub user_data_dir: Option<PathBuf>,
    /// Override runtime directories scanned for live profiles (used by tests).
    pub runtime_dirs_override: Option<Vec<PathBuf>>,
    /// Override NMH manifest directory (used by tests).
    pub manifest_dir_override: Option<PathBuf>,
    /// Skip reading Windows HKCU Registry keys (used by tests).
    pub skip_registry: bool,
}

/// Binary existence and executability check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryCheck {
    pub path: Option<PathBuf>,
    pub exists: bool,
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Health check for a single browser's Native Messaging registration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NmhRegistrationCheck {
    pub browser: BrowserKind,
    pub manifest_path: PathBuf,
    pub manifest_exists: bool,
    pub manifest_valid: bool,
    pub host_name_matches: bool,
    pub binary_path_matches: bool,
    pub origins_match: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_value: Option<String>,
    pub registry_matches: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub issues: Vec<String>,
}

/// Status of an OS-private runtime directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeDirCheck {
    pub path: PathBuf,
    pub exists: bool,
    pub is_dir: bool,
    pub private_permissions_ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Validation result for Unix domain socket `sun_path` encoded byte length.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SunPathCheck {
    pub applicable: bool,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_socket_path: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encoded_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Summary of discovered live Chrome profiles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveProfilesCheck {
    pub count: usize,
    pub profiles: Vec<ProfileCandidate>,
    pub protocol_mismatch_count: usize,
    pub pruned_stale_count: usize,
}

/// Structured output returned by [`run_doctor`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub ok: bool,
    pub binary: BinaryCheck,
    pub nmh_registrations: Vec<NmhRegistrationCheck>,
    pub runtime_dirs: Vec<RuntimeDirCheck>,
    pub sun_path_check: SunPathCheck,
    pub live_profiles: LiveProfilesCheck,
    pub warnings: Vec<String>,
}

/// Validate the worst-case Unix domain socket path byte length for a runtime directory
/// (`<dir>/<16-hex>.sock`, max 103 bytes on macOS, 107 bytes on Linux).
#[must_use]
pub fn check_sun_path_len(runtime_dir: &Path, platform: Platform) -> SunPathCheck {
    let Some(max_bytes) = platform.max_sun_path_bytes() else {
        return SunPathCheck {
            applicable: false,
            ok: true,
            sample_socket_path: None,
            encoded_bytes: None,
            max_bytes: None,
            detail: Some("Unix sun_path limit does not apply on Windows Named Pipes".to_owned()),
        };
    };

    let sample_socket_path = runtime_dir.join("0123456789abcdef.sock");
    let encoded_bytes = {
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStrExt;
            sample_socket_path.as_os_str().as_bytes().len()
        }
        #[cfg(not(unix))]
        {
            sample_socket_path.as_os_str().as_encoded_bytes().len()
        }
    };

    let validation = validate_unix_socket_path_for_limit(&sample_socket_path, max_bytes);
    match validation {
        Ok(()) => SunPathCheck {
            applicable: true,
            ok: true,
            sample_socket_path: Some(sample_socket_path),
            encoded_bytes: Some(encoded_bytes),
            max_bytes: Some(max_bytes),
            detail: None,
        },
        Err(err) => SunPathCheck {
            applicable: true,
            ok: false,
            sample_socket_path: Some(sample_socket_path),
            encoded_bytes: Some(encoded_bytes),
            max_bytes: Some(max_bytes),
            detail: Some(err.to_string()),
        },
    }
}

/// Run environment diagnostics across binary, NMH manifests/registry, runtime dirs,
/// Unix `sun_path` limits, unsupported packaging hints, and live IPC profiles.
pub async fn run_doctor(opts: &DoctorOptions) -> DoctorReport {
    let reg = crate::nmh::SystemRegistry;
    run_doctor_with_platform(opts, Platform::current(), &reg).await
}

/// Same as [`run_doctor`] with injectable `platform` and `registry` for deterministic testing.
pub async fn run_doctor_with_platform(
    opts: &DoctorOptions,
    platform: Platform,
    registry: &dyn crate::nmh::RegistryAccess,
) -> DoctorReport {
    let env = HostEnv::from_process();
    let mut warnings = detect_unsupported_hints();

    let binary = check_binary(opts.binary_path.as_deref());
    if !binary.exists || !binary.executable {
        warnings.push(
            "agy-chrome binary check failed; verify installation path and executable permissions"
                .to_owned(),
        );
    }

    let browsers = if opts.browsers.is_empty() {
        let detected = detect_installed_browsers();
        if detected.is_empty() {
            vec![BrowserKind::Chrome]
        } else {
            detected
        }
    } else {
        opts.browsers.clone()
    };

    let mut expected_origins = Vec::with_capacity(opts.expected_extension_ids.len());
    let mut expected_ids_valid = true;
    for id in &opts.expected_extension_ids {
        match validate_extension_id(id) {
            Ok(()) => expected_origins.push(format!("chrome-extension://{id}/")),
            Err(err) => {
                expected_ids_valid = false;
                warnings.push(err.to_string());
            }
        }
    }

    let mut nmh_registrations = Vec::with_capacity(browsers.len());
    for browser in browsers {
        let check = check_nmh_registration(
            platform,
            &env,
            browser,
            opts.user_data_dir.as_deref(),
            opts.manifest_dir_override.as_deref(),
            opts.skip_registry,
            registry,
            opts.binary_path.as_deref(),
            &expected_origins,
        );
        if !check.issues.is_empty() {
            for issue in &check.issues {
                warnings.push(format!("{}: {issue}", browser.display_name()));
            }
        }
        nmh_registrations.push(check);
    }

    let dirs = opts
        .runtime_dirs_override
        .clone()
        .unwrap_or_else(candidate_runtime_dirs);

    let runtime_dirs: Vec<RuntimeDirCheck> = dirs.iter().map(|d| check_runtime_dir(d)).collect();
    let runtime_dirs_ok = runtime_dirs.iter().all(|d| d.private_permissions_ok);
    for dir in &runtime_dirs {
        if !dir.private_permissions_ok {
            let reason = dir
                .detail
                .as_deref()
                .unwrap_or("runtime directory failed privacy verification");
            warnings.push(format!(
                "{}: {reason} (remedy: remove symlink or ensure directory is owned by the current user with private permissions — chmod 0700 on Unix, or on Windows point AGY_CHROME_RUNTIME_DIR at a dedicated empty directory, or delete only an AGY-owned runtime directory and restart the browser so the native host recreates it with the protected user-only ACL; never delete an unrelated user folder)",
                dir.path.display()
            ));
        }
    }

    let sun_path_target = opts
        .runtime_dirs_override
        .as_ref()
        .and_then(|list| list.first().cloned())
        .or_else(|| primary_runtime_dir().ok());
    let sun_path_check = sun_path_target.map_or_else(
        || SunPathCheck {
            applicable: platform.max_sun_path_bytes().is_some(),
            ok: false,
            sample_socket_path: None,
            encoded_bytes: None,
            max_bytes: platform.max_sun_path_bytes(),
            detail: Some("no primary runtime directory could be resolved".to_owned()),
        },
        |dir| check_sun_path_len(&dir, platform),
    );
    if !sun_path_check.ok
        && let Some(ref detail) = sun_path_check.detail
    {
        warnings.push(detail.clone());
    }

    let discovery = discover_profiles_with_probe(&dirs, |desc| async move {
        probe_descriptor_default(&desc).await
    })
    .await;
    if !discovery.protocol_mismatches.is_empty() {
        warnings.push(format!(
            "{} connected profile(s) use an incompatible protocol version; restart Chrome after updating",
            discovery.protocol_mismatches.len()
        ));
    }

    let live_profiles = LiveProfilesCheck {
        count: discovery.live.len(),
        profiles: discovery
            .live
            .iter()
            .map(|p| p.descriptor.to_candidate())
            .collect(),
        protocol_mismatch_count: discovery.protocol_mismatches.len(),
        pruned_stale_count: discovery.pruned.len(),
    };

    let nmh_ok = nmh_registrations.iter().all(|r| {
        r.manifest_exists
            && r.manifest_valid
            && r.host_name_matches
            && r.binary_path_matches
            && r.origins_match
            && r.registry_matches
    });

    let ok = binary.exists
        && binary.executable
        && expected_ids_valid
        && nmh_ok
        && runtime_dirs_ok
        && sun_path_check.ok;

    DoctorReport {
        ok,
        binary,
        nmh_registrations,
        runtime_dirs,
        sun_path_check,
        live_profiles,
        warnings,
    }
}

fn check_binary(path: Option<&Path>) -> BinaryCheck {
    let Some(path) = path else {
        return match std::env::current_exe() {
            Ok(exe) => check_binary(Some(&exe)),
            Err(err) => BinaryCheck {
                path: None,
                exists: false,
                executable: false,
                error: Some(err.to_string()),
            },
        };
    };

    let meta = match std::fs::metadata(path) {
        Ok(m) => m,
        Err(err) => {
            return BinaryCheck {
                path: Some(path.to_path_buf()),
                exists: false,
                executable: false,
                error: Some(err.to_string()),
            };
        }
    };
    if !meta.is_file() {
        return BinaryCheck {
            path: Some(path.to_path_buf()),
            exists: false,
            executable: false,
            error: Some("path is not a regular file".to_owned()),
        };
    }

    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = true;

    let error = (!executable).then(|| "file is not marked executable".to_owned());
    BinaryCheck {
        path: Some(path.to_path_buf()),
        exists: true,
        executable,
        error,
    }
}

#[allow(clippy::too_many_arguments)]
fn check_nmh_registration(
    platform: Platform,
    env: &HostEnv,
    browser: BrowserKind,
    user_data_dir: Option<&Path>,
    manifest_dir_override: Option<&Path>,
    skip_registry: bool,
    registry: &dyn crate::nmh::RegistryAccess,
    expected_binary: Option<&Path>,
    expected_origins: &[String],
) -> NmhRegistrationCheck {
    let loc = if let Some(dir) = manifest_dir_override {
        let filename = manifest_filename_for(platform, browser);
        let registry_key =
            matches!(platform, Platform::Windows).then(|| browser.windows_registry_subkey());
        Some(crate::browsers::NativeMessagingLocation {
            browser,
            manifest_dir: dir.to_path_buf(),
            manifest_path: dir.join(filename),
            registry_key,
            custom_user_data_dir: user_data_dir.is_some(),
        })
    } else {
        resolve_nmh_location(platform, env, browser, user_data_dir)
    };

    let Some(loc) = loc else {
        return NmhRegistrationCheck {
            browser,
            manifest_path: PathBuf::new(),
            manifest_exists: false,
            manifest_valid: false,
            host_name_matches: false,
            binary_path_matches: false,
            origins_match: false,
            registry_key: None,
            registry_value: None,
            registry_matches: false,
            issues: vec!["could not resolve Native Messaging host path".to_owned()],
        };
    };

    let mut issues = Vec::new();
    let manifest_exists = loc.manifest_path.is_file();
    let mut manifest_valid = false;
    let mut host_name_matches = false;
    let mut binary_path_matches = false;
    let mut origins_match = false;

    if !manifest_exists {
        issues.push(format!(
            "manifest missing at {}",
            loc.manifest_path.display()
        ));
    } else {
        match std::fs::read(&loc.manifest_path) {
            Ok(bytes) => {
                match serde_json::from_slice::<NmhManifest>(&bytes) {
                    Ok(manifest) => {
                        manifest_valid = manifest.host_type == "stdio";
                        if !manifest_valid {
                            issues.push(format!(
                                "manifest type must be \"stdio\", got {:?}",
                                manifest.host_type
                            ));
                        }
                        host_name_matches = manifest.name == NATIVE_MESSAGING_HOST_NAME;
                        if !host_name_matches {
                            issues.push(format!("manifest name mismatch: {:?}", manifest.name));
                        }
                        binary_path_matches = match expected_binary {
                            Some(expected) => Path::new(&manifest.path) == expected,
                            None => Path::new(&manifest.path).is_file(),
                        };
                        if !binary_path_matches {
                            issues.push(format!(
                                "manifest binary path invalid or mismatched: {:?}",
                                manifest.path
                            ));
                        }
                        origins_match = if expected_origins.is_empty() {
                            !manifest.allowed_origins.is_empty()
                        } else {
                            expected_origins
                                .iter()
                                .all(|origin| manifest.allowed_origins.contains(origin))
                        };
                        if !origins_match {
                            issues.push("manifest allowed_origins does not include expected extension ID(s)".to_owned());
                        }
                    }
                    Err(err) => {
                        issues.push(format!("failed to parse manifest JSON: {err}"));
                    }
                }
            }
            Err(err) => {
                issues.push(format!("failed to read manifest file: {err}"));
            }
        }
    }

    let (registry_value, registry_matches) = if skip_registry {
        (None, true)
    } else if let Some(ref key) = loc.registry_key {
        match registry.read_default_string(key) {
            Ok(Some(val)) => {
                let matches =
                    crate::nmh::registry_value_matches_manifest(Some(&val), &loc.manifest_path);
                if !matches {
                    issues.push(format!(
                        "registry key HKCU\\{key} points to {val:?}, expected {}",
                        loc.manifest_path.display()
                    ));
                }
                (Some(val), matches)
            }
            Ok(None) => {
                issues.push(format!("registry key HKCU\\{key} is missing"));
                (None, false)
            }
            Err(err) => {
                issues.push(format!("failed to read registry key HKCU\\{key}: {err}"));
                (None, false)
            }
        }
    } else {
        (None, true)
    };

    NmhRegistrationCheck {
        browser,
        manifest_path: loc.manifest_path,
        manifest_exists,
        manifest_valid,
        host_name_matches,
        binary_path_matches,
        origins_match,
        registry_key: loc.registry_key,
        registry_value,
        registry_matches,
        issues,
    }
}

fn check_runtime_dir(dir: &Path) -> RuntimeDirCheck {
    let meta = match std::fs::metadata(dir) {
        Ok(m) => m,
        Err(_) => {
            return RuntimeDirCheck {
                path: dir.to_path_buf(),
                exists: false,
                is_dir: false,
                private_permissions_ok: true,
                detail: Some("directory will be created on first native-host start".to_owned()),
            };
        }
    };
    if !meta.is_dir() {
        return RuntimeDirCheck {
            path: dir.to_path_buf(),
            exists: true,
            is_dir: false,
            private_permissions_ok: false,
            detail: Some("path exists but is not a directory".to_owned()),
        };
    }

    match verify_private_dir(dir) {
        Ok(()) => RuntimeDirCheck {
            path: dir.to_path_buf(),
            exists: true,
            is_dir: true,
            private_permissions_ok: true,
            detail: None,
        },
        Err(err) => RuntimeDirCheck {
            path: dir.to_path_buf(),
            exists: true,
            is_dir: true,
            private_permissions_ok: false,
            detail: Some(err.to_string()),
        },
    }
}
