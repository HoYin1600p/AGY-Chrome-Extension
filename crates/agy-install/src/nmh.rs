//! Native Messaging host manifest generation, atomic writes, and OS registration.

use crate::browsers::{
    BrowserKind, HostEnv, NativeMessagingLocation, Platform, manifest_filename_for,
    resolve_nmh_location,
};
use crate::error::InstallError;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use tracing::debug;

static TEMP_FILE_SEQ: AtomicU64 = AtomicU64::new(1);

/// Reverse-DNS Native Messaging host name registered with Chromium browsers.
pub const NATIVE_MESSAGING_HOST_NAME: &str = "io.github.hoyin1600p.agy_chrome";

/// Human-readable description included in the Native Messaging manifest.
pub const NATIVE_MESSAGING_DESCRIPTION: &str = "AGY Chrome Extension Native Messaging Host";

/// Chrome Native Messaging host manifest JSON payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NmhManifest {
    pub name: String,
    pub description: String,
    pub path: String,
    #[serde(rename = "type")]
    pub host_type: String,
    pub allowed_origins: Vec<String>,
}

/// Validate a Chrome extension ID (exactly 32 lowercase ASCII letters in `'a'..='p'`).
pub fn validate_extension_id(id: &str) -> Result<(), InstallError> {
    if id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b)) {
        return Ok(());
    }
    Err(InstallError::InvalidExtensionId { id: id.to_owned() })
}

/// Build a validated Native Messaging manifest JSON struct.
pub fn build_nmh_manifest(
    binary_path: &Path,
    extension_ids: &[String],
) -> Result<NmhManifest, InstallError> {
    if extension_ids.is_empty() {
        return Err(InstallError::NoExtensionIds);
    }

    let path_str = binary_path
        .to_str()
        .ok_or_else(|| InstallError::NonUtf8Path {
            path: binary_path.to_path_buf(),
        })?
        .to_owned();

    let mut origins = BTreeSet::new();
    for id in extension_ids {
        validate_extension_id(id)?;
        origins.insert(format!("chrome-extension://{id}/"));
    }

    Ok(NmhManifest {
        name: NATIVE_MESSAGING_HOST_NAME.to_owned(),
        description: NATIVE_MESSAGING_DESCRIPTION.to_owned(),
        path: path_str,
        host_type: "stdio".to_owned(),
        allowed_origins: origins.into_iter().collect(),
    })
}

/// Atomically write bytes to `target` using a temp file in the same directory and rename.
pub fn write_file_atomic(target: &Path, contents: &[u8]) -> Result<(), InstallError> {
    let parent = target.parent().ok_or_else(|| InstallError::Io {
        path: target.to_path_buf(),
        source: std::io::Error::new(std::io::ErrorKind::InvalidInput, "path has no parent dir"),
    })?;

    std::fs::create_dir_all(parent).map_err(|source| InstallError::Io {
        path: parent.to_path_buf(),
        source,
    })?;

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("manifest.json");
    let pid = std::process::id();
    let seq = TEMP_FILE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp_path = parent.join(format!(".{file_name}.{pid}.{seq}.tmp"));

    let write_res = (|| -> Result<(), InstallError> {
        let mut file = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)
            .map_err(|source| InstallError::Io {
                path: temp_path.clone(),
                source,
            })?;

        file.write_all(contents)
            .map_err(|source| InstallError::Io {
                path: temp_path.clone(),
                source,
            })?;
        file.sync_all().map_err(|source| InstallError::Io {
            path: temp_path.clone(),
            source,
        })?;
        drop(file);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let perms = std::fs::Permissions::from_mode(0o644);
            std::fs::set_permissions(&temp_path, perms).map_err(|source| InstallError::Io {
                path: temp_path.clone(),
                source,
            })?;
        }

        std::fs::rename(&temp_path, target).map_err(|source| InstallError::Io {
            path: target.to_path_buf(),
            source,
        })?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }
    write_res
}

/// Options for idempotent dev/local Native Messaging registration.
#[derive(Debug, Clone)]
pub struct InstallOptions {
    pub binary_path: PathBuf,
    pub extension_ids: Vec<String>,
    pub browsers: Vec<BrowserKind>,
    pub user_data_dir: Option<PathBuf>,
    /// Override manifest output directory (used by tests and custom layouts).
    pub manifest_dir_override: Option<PathBuf>,
    /// Skip modifying the Windows Registry (used by tests).
    pub skip_registry: bool,
}

/// Record of one browser registration performed by [`install_dev`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledRegistration {
    pub browser: BrowserKind,
    pub manifest_path: PathBuf,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_key: Option<String>,
}

/// Outcome returned by [`install_dev`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallReport {
    pub host_name: String,
    pub binary_path: PathBuf,
    pub allowed_origins: Vec<String>,
    pub registrations: Vec<InstalledRegistration>,
}

/// Options for idempotent removal of Native Messaging registrations.
#[derive(Debug, Clone)]
pub struct UninstallOptions {
    pub browsers: Vec<BrowserKind>,
    pub user_data_dir: Option<PathBuf>,
    /// Override manifest directory (used by tests and custom layouts).
    pub manifest_dir_override: Option<PathBuf>,
    /// Skip modifying the Windows Registry (used by tests).
    pub skip_registry: bool,
}

/// Outcome returned by [`uninstall_dev`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallReport {
    pub removed_manifests: Vec<PathBuf>,
    pub removed_registry_keys: Vec<String>,
}

fn resolve_target_location(
    platform: Platform,
    env: &HostEnv,
    browser: BrowserKind,
    user_data_dir: Option<&Path>,
    manifest_dir_override: Option<&Path>,
) -> Result<NativeMessagingLocation, InstallError> {
    if let Some(dir) = manifest_dir_override {
        let filename = manifest_filename_for(platform, browser);
        let registry_key =
            matches!(platform, Platform::Windows).then(|| browser.windows_registry_subkey());
        return Ok(NativeMessagingLocation {
            browser,
            manifest_dir: dir.to_path_buf(),
            manifest_path: dir.join(filename),
            registry_key,
            custom_user_data_dir: user_data_dir.is_some(),
        });
    }
    resolve_nmh_location(platform, env, browser, user_data_dir).ok_or_else(|| {
        InstallError::UnsupportedLocation {
            browser: browser.display_name().to_owned(),
        }
    })
}

/// Validate that `binary_path` is absolute, exists, and is a regular file.
pub fn validate_binary_path(binary_path: &Path) -> Result<PathBuf, InstallError> {
    if binary_path.as_os_str().is_empty() || !binary_path.is_absolute() {
        return Err(InstallError::InvalidBinaryPath {
            path: binary_path.to_path_buf(),
        });
    }
    let meta = std::fs::metadata(binary_path).map_err(|_| InstallError::InvalidBinaryPath {
        path: binary_path.to_path_buf(),
    })?;
    if !meta.is_file() {
        return Err(InstallError::InvalidBinaryPath {
            path: binary_path.to_path_buf(),
        });
    }
    Ok(binary_path.to_path_buf())
}

/// Return true if a Windows HKCU registry key's default value matches `manifest_path`.
#[must_use]
pub fn registry_value_matches_manifest(current_value: Option<&str>, manifest_path: &Path) -> bool {
    let Some(val) = current_value else {
        return false;
    };
    if cfg!(windows) {
        val.eq_ignore_ascii_case(&manifest_path.to_string_lossy())
    } else {
        Path::new(val) == manifest_path
    }
}

/// Abstraction over Windows HKCU Native Messaging registry entries so tests can verify
/// multi-browser and multi-channel behavior without mutating the real registry.
pub trait RegistryAccess {
    fn read_default_string(&self, subkey: &str) -> Result<Option<String>, InstallError>;
    fn write_default_string(&mut self, subkey: &str, value_path: &Path)
    -> Result<(), InstallError>;
    fn delete_tree(&mut self, subkey: &str) -> Result<bool, InstallError>;
}

/// Default OS registry backend targeting `HKEY_CURRENT_USER` on Windows.
#[derive(Debug, Default)]
pub struct SystemRegistry;

impl RegistryAccess for SystemRegistry {
    fn read_default_string(&self, subkey: &str) -> Result<Option<String>, InstallError> {
        #[cfg(windows)]
        {
            read_hkcu_default_string(subkey)
        }
        #[cfg(not(windows))]
        {
            let _ = subkey;
            Ok(None)
        }
    }

    fn write_default_string(
        &mut self,
        subkey: &str,
        value_path: &Path,
    ) -> Result<(), InstallError> {
        #[cfg(windows)]
        {
            write_hkcu_default_string(subkey, value_path)
        }
        #[cfg(not(windows))]
        {
            let _ = (subkey, value_path);
            Ok(())
        }
    }

    fn delete_tree(&mut self, subkey: &str) -> Result<bool, InstallError> {
        #[cfg(windows)]
        {
            delete_hkcu_tree(subkey)
        }
        #[cfg(not(windows))]
        {
            let _ = subkey;
            Ok(false)
        }
    }
}

/// Idempotently write Native Messaging manifest files and (on Windows) register HKCU keys.
pub fn install_dev(opts: &InstallOptions) -> Result<InstallReport, InstallError> {
    let mut reg = SystemRegistry;
    install_dev_with_platform(opts, Platform::current(), &mut reg)
}

/// Same as [`install_dev`] with injectable `platform` and `registry` for deterministic testing.
pub fn install_dev_with_platform(
    opts: &InstallOptions,
    platform: Platform,
    registry: &mut dyn RegistryAccess,
) -> Result<InstallReport, InstallError> {
    let validated_binary = validate_binary_path(&opts.binary_path)?;

    let manifest = build_nmh_manifest(&validated_binary, &opts.extension_ids)?;
    let mut json_bytes = serde_json::to_vec_pretty(&manifest)?;
    json_bytes.push(b'\n');

    let env = HostEnv::from_process();
    let browsers: Vec<BrowserKind> = if opts.browsers.is_empty() {
        let detected = crate::browsers::detect_installed_browsers();
        if detected.is_empty() {
            vec![BrowserKind::Chrome]
        } else {
            detected
        }
    } else {
        opts.browsers.clone()
    };

    let mut written_paths = BTreeSet::new();
    let mut written_reg_keys: BTreeSet<String> = BTreeSet::new();
    let mut registrations = Vec::with_capacity(browsers.len());

    for browser in browsers {
        let loc = resolve_target_location(
            platform,
            &env,
            browser,
            opts.user_data_dir.as_deref(),
            opts.manifest_dir_override.as_deref(),
        )?;

        if written_paths.insert(loc.manifest_path.clone()) {
            write_file_atomic(&loc.manifest_path, &json_bytes)?;
            debug!(
                path = %loc.manifest_path.display(),
                browser = %browser,
                "wrote Native Messaging host manifest"
            );
        }

        let mut registered_key = None;
        if !opts.skip_registry
            && let Some(ref key) = loc.registry_key
        {
            if written_reg_keys.insert(key.clone()) {
                registry.write_default_string(key, &loc.manifest_path)?;
                debug!(key = %key, "registered HKCU Native Messaging host key");
            }
            registered_key = Some(key.clone());
        }

        registrations.push(InstalledRegistration {
            browser,
            manifest_path: loc.manifest_path,
            registry_key: registered_key,
        });
    }

    Ok(InstallReport {
        host_name: NATIVE_MESSAGING_HOST_NAME.to_owned(),
        binary_path: validated_binary,
        allowed_origins: manifest.allowed_origins,
        registrations,
    })
}

/// Idempotently remove Native Messaging manifest files and (on Windows) HKCU registry keys.
///
/// On Windows, an HKCU registry key is only deleted when its current default value points to
/// the manifest file being removed, and manifest files are only removed when no remaining
/// referencing registry key blocks removal.
pub fn uninstall_dev(opts: &UninstallOptions) -> Result<UninstallReport, InstallError> {
    let mut reg = SystemRegistry;
    uninstall_dev_with_platform(opts, Platform::current(), &mut reg)
}

/// Same as [`uninstall_dev`] with injectable `platform` and `registry` for deterministic testing.
pub fn uninstall_dev_with_platform(
    opts: &UninstallOptions,
    platform: Platform,
    registry: &mut dyn RegistryAccess,
) -> Result<UninstallReport, InstallError> {
    let env = HostEnv::from_process();
    let browsers: Vec<BrowserKind> = if opts.browsers.is_empty() {
        BrowserKind::ALL.to_vec()
    } else {
        opts.browsers.clone()
    };

    // Deduplicate targets by (manifest_path, registry_key).
    let mut targets: BTreeSet<(PathBuf, Option<String>)> = BTreeSet::new();
    for browser in browsers {
        let Some(loc) = (if let Some(ref dir) = opts.manifest_dir_override {
            let filename = manifest_filename_for(platform, browser);
            let registry_key =
                matches!(platform, Platform::Windows).then(|| browser.windows_registry_subkey());
            Some(NativeMessagingLocation {
                browser,
                manifest_dir: dir.clone(),
                manifest_path: dir.join(filename),
                registry_key,
                custom_user_data_dir: opts.user_data_dir.is_some(),
            })
        } else {
            resolve_nmh_location(platform, &env, browser, opts.user_data_dir.as_deref())
        }) else {
            continue;
        };
        targets.insert((loc.manifest_path, loc.registry_key));
    }

    let mut blocked_manifests: BTreeSet<PathBuf> = BTreeSet::new();
    let mut removed_registry_keys = Vec::new();
    let mut candidate_manifests: BTreeSet<PathBuf> = BTreeSet::new();

    for (manifest_path, registry_key) in targets {
        candidate_manifests.insert(manifest_path.clone());
        if !opts.skip_registry
            && let Some(ref key) = registry_key
        {
            let current = registry.read_default_string(key)?;
            if registry_value_matches_manifest(current.as_deref(), &manifest_path) {
                if registry.delete_tree(key)? {
                    removed_registry_keys.push(key.clone());
                }
            } else if current.is_some() {
                // Registry points at a different manifest path; leave both intact.
                blocked_manifests.insert(manifest_path);
            }
        }
    }

    let mut removed_manifests = Vec::new();
    for manifest_path in candidate_manifests {
        if blocked_manifests.contains(&manifest_path) {
            continue;
        }
        if manifest_path.exists() {
            match std::fs::remove_file(&manifest_path) {
                Ok(()) => removed_manifests.push(manifest_path),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
                Err(source) => {
                    return Err(InstallError::Io {
                        path: manifest_path,
                        source,
                    });
                }
            }
        }
    }

    Ok(UninstallReport {
        removed_manifests,
        removed_registry_keys,
    })
}

/// Read a Windows HKCU Native Messaging key's default string value (returns `Ok(None)` if missing).
#[cfg(windows)]
pub fn read_hkcu_default_string(subkey: &str) -> Result<Option<String>, InstallError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_READ, KEY_WOW64_64KEY, REG_SZ, RegCloseKey, RegOpenKeyExW,
        RegQueryValueExW,
    };

    let wide_key: Vec<u16> = std::ffi::OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: valid NUL-terminated UTF-16 subkey and out-pointer.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            wide_key.as_ptr(),
            0,
            KEY_READ | KEY_WOW64_64KEY,
            &mut hkey,
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }

    struct KeyGuard(HKEY);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            // SAFETY: hkey was successfully opened above.
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
    let _guard = KeyGuard(hkey);

    let mut value_type: u32 = 0;
    let mut byte_len: u32 = 0;
    // SAFETY: querying required buffer length for the default value (null name).
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            std::ptr::null(),
            std::ptr::null_mut(),
            &mut value_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(None);
    }
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }
    if value_type != REG_SZ || byte_len == 0 {
        return Ok(None);
    }

    let u16_len = (byte_len as usize).div_ceil(2);
    let mut buf = vec![0u16; u16_len];
    let mut actual_len = (u16_len * 2) as u32;
    // SAFETY: buf has capacity for actual_len bytes.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            std::ptr::null(),
            std::ptr::null_mut(),
            &mut value_type,
            buf.as_mut_ptr().cast::<u8>(),
            &mut actual_len,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }

    let units = (actual_len as usize) / 2;
    let slice = &buf[..units.min(buf.len())];
    let trimmed = match slice.iter().position(|&c| c == 0) {
        Some(idx) => &slice[..idx],
        None => slice,
    };
    Ok(Some(String::from_utf16_lossy(trimmed)))
}

#[cfg(windows)]
fn write_hkcu_default_string(subkey: &str, value_path: &Path) -> Result<(), InstallError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{
        HKEY, HKEY_CURRENT_USER, KEY_WOW64_64KEY, KEY_WRITE, REG_OPTION_NON_VOLATILE, REG_SZ,
        RegCloseKey, RegCreateKeyExW, RegSetValueExW,
    };

    let wide_key: Vec<u16> = std::ffi::OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let wide_value: Vec<u16> = value_path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut hkey: HKEY = std::ptr::null_mut();
    // SAFETY: valid NUL-terminated UTF-16 subkey and out-pointer.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe {
        RegCreateKeyExW(
            HKEY_CURRENT_USER,
            wide_key.as_ptr(),
            0,
            std::ptr::null(),
            REG_OPTION_NON_VOLATILE,
            KEY_WRITE | KEY_WOW64_64KEY,
            std::ptr::null(),
            &mut hkey,
            std::ptr::null_mut(),
        )
    };
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }

    struct KeyGuard(HKEY);
    impl Drop for KeyGuard {
        fn drop(&mut self) {
            // SAFETY: hkey was created/opened above.
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            unsafe {
                let _ = RegCloseKey(self.0);
            }
        }
    }
    let _guard = KeyGuard(hkey);

    let byte_len = u32::try_from(wide_value.len() * 2).map_err(|_| InstallError::NonUtf8Path {
        path: value_path.to_path_buf(),
    })?;
    // SAFETY: wide_value is NUL-terminated UTF-16 of byte_len bytes.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe {
        RegSetValueExW(
            hkey,
            std::ptr::null(),
            0,
            REG_SZ,
            wide_value.as_ptr().cast::<u8>(),
            byte_len,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }
    Ok(())
}

#[cfg(windows)]
fn delete_hkcu_tree(subkey: &str) -> Result<bool, InstallError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteTreeW};

    let wide_key: Vec<u16> = std::ffi::OsStr::new(subkey)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    // SAFETY: valid NUL-terminated UTF-16 subkey under HKCU.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, wide_key.as_ptr()) };
    if status == ERROR_FILE_NOT_FOUND {
        return Ok(false);
    }
    if status != ERROR_SUCCESS {
        return Err(InstallError::Registry {
            key: subkey.to_owned(),
            code: status,
        });
    }
    Ok(true)
}
