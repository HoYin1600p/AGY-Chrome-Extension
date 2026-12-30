//! Unit and temp-dir integration tests for `agy-install`.

use agy_install::{
    BrowserKind, DoctorOptions, HostEnv, InstallOptions, NATIVE_MESSAGING_HOST_NAME, Platform,
    UninstallOptions, build_nmh_manifest, check_sun_path_len, install_dev, manifest_filename_for,
    registry_value_matches_manifest, resolve_nmh_location, run_doctor, uninstall_dev,
    validate_binary_path, validate_extension_id,
};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

const VALID_EXT_ID_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const VALID_EXT_ID_B: &str = "abcdefghijklmnopabcdefghijklmnop";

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

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        let id = COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        #[cfg(unix)]
        let path = PathBuf::from(format!("/tmp/agy-inst-{pid}-{id}"));
        #[cfg(not(unix))]
        let path = test_temp_dir().join(format!("agy-install-test-{prefix}-{pid}-{id}"));
        #[cfg(unix)]
        let _ = prefix;
        let _ = std::fs::remove_dir_all(&path);
        std::fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_fake_binary(dir: &Path) -> PathBuf {
    let fake_bin = dir.join(if cfg!(windows) {
        "agy-chrome.exe"
    } else {
        "agy-chrome"
    });
    std::fs::write(&fake_bin, b"stub").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake_bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    fake_bin
}

#[test]
fn extension_id_validation() {
    assert!(validate_extension_id(VALID_EXT_ID_A).is_ok());
    assert!(validate_extension_id(VALID_EXT_ID_B).is_ok());

    for bad in [
        "",
        "aaa",
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",   // 31 chars
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", // 33 chars
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAa",  // uppercase
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0",  // digit
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaQ",  // out of range
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!",  // symbol
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_",  // underscore
    ] {
        assert!(
            validate_extension_id(bad).is_err(),
            "expected {bad:?} to be rejected"
        );
    }
}

#[test]
fn relative_and_missing_binary_paths_are_rejected() {
    let temp = TempDir::new("bad-bin");
    let dir_path = temp.path().to_path_buf();
    let missing_path = temp.path().join("does-not-exist.exe");

    assert!(validate_binary_path(Path::new("relative/agy-chrome")).is_err());
    assert!(validate_binary_path(Path::new("")).is_err());
    assert!(validate_binary_path(&dir_path).is_err());
    assert!(validate_binary_path(&missing_path).is_err());

    let err = install_dev(&InstallOptions {
        binary_path: PathBuf::from("relative/agy-chrome"),
        extension_ids: vec![VALID_EXT_ID_A.to_owned()],
        browsers: vec![BrowserKind::Chrome],
        user_data_dir: None,
        manifest_dir_override: Some(temp.path().join("nmh")),
        skip_registry: true,
    })
    .unwrap_err();
    assert!(matches!(
        err,
        agy_install::InstallError::InvalidBinaryPath { .. }
    ));
}

#[test]
fn manifest_json_format_and_deduplication() {
    let bin = PathBuf::from(if cfg!(windows) {
        r"C:\opt\agy-chrome\agy-chrome.exe"
    } else {
        "/opt/agy-chrome/agy-chrome"
    });
    let ids = vec![
        VALID_EXT_ID_B.to_owned(),
        VALID_EXT_ID_A.to_owned(),
        VALID_EXT_ID_A.to_owned(),
    ];
    let manifest = build_nmh_manifest(&bin, &ids).unwrap();
    assert_eq!(manifest.name, NATIVE_MESSAGING_HOST_NAME);
    assert_eq!(manifest.host_type, "stdio");
    assert_eq!(
        manifest.allowed_origins,
        vec![
            format!("chrome-extension://{VALID_EXT_ID_A}/"),
            format!("chrome-extension://{VALID_EXT_ID_B}/"),
        ]
    );

    let json: serde_json::Value = serde_json::to_value(&manifest).unwrap();
    assert_eq!(json["type"], "stdio");
    assert_eq!(json["name"], "io.github.hoyin1600p.agy_chrome");
    assert!(build_nmh_manifest(&bin, &[]).is_err());
}

#[test]
fn cross_platform_nmh_path_resolution_and_user_data_dir() {
    let env = HostEnv {
        home: Some(PathBuf::from("/home/tester")),
        local_app_data: Some(PathBuf::from(r"C:\LocalAppData")),
        xdg_config_home: Some(PathBuf::from("/xdg/config")),
    };

    for browser in BrowserKind::ALL {
        let win = resolve_nmh_location(Platform::Windows, &env, browser, None).unwrap();
        assert!(
            win.registry_key
                .as_deref()
                .unwrap()
                .ends_with(NATIVE_MESSAGING_HOST_NAME)
        );
        // Windows uses shared registry vendor namespace filenames.
        assert!(win.manifest_path.ends_with(format!(
            "{NATIVE_MESSAGING_HOST_NAME}.{}.json",
            browser.windows_manifest_namespace()
        )));

        let mac = resolve_nmh_location(Platform::MacOs, &env, browser, None).unwrap();
        assert!(mac.registry_key.is_none());
        assert!(
            mac.manifest_dir
                .to_string_lossy()
                .contains("NativeMessagingHosts")
        );
        assert!(
            mac.manifest_path
                .ends_with(format!("{NATIVE_MESSAGING_HOST_NAME}.json"))
        );

        let lin = resolve_nmh_location(Platform::Linux, &env, browser, None).unwrap();
        assert!(lin.registry_key.is_none());
        assert!(lin.manifest_dir.starts_with("/xdg/config"));

        // Custom --user-data-dir overrides manifest dir on macOS & Linux.
        let udd = Path::new("/custom/profile");
        let mac_udd = resolve_nmh_location(Platform::MacOs, &env, browser, Some(udd)).unwrap();
        assert!(mac_udd.custom_user_data_dir);
        assert_eq!(mac_udd.manifest_dir, udd.join("NativeMessagingHosts"));

        let lin_udd = resolve_nmh_location(Platform::Linux, &env, browser, Some(udd)).unwrap();
        assert!(lin_udd.custom_user_data_dir);
        assert_eq!(lin_udd.manifest_dir, udd.join("NativeMessagingHosts"));
    }

    // Specific browser path sanity checks.
    assert!(
        resolve_nmh_location(Platform::Linux, &env, BrowserKind::ChromeForTesting, None)
            .unwrap()
            .manifest_dir
            .ends_with("google-chrome-for-testing/NativeMessagingHosts")
    );
    assert!(
        resolve_nmh_location(Platform::MacOs, &env, BrowserKind::Brave, None)
            .unwrap()
            .manifest_dir
            .ends_with("BraveSoftware/Brave-Browser/NativeMessagingHosts")
    );
    assert!(
        resolve_nmh_location(Platform::Windows, &env, BrowserKind::Edge, None)
            .unwrap()
            .registry_key
            .unwrap()
            .contains(r"Microsoft\Edge\NativeMessagingHosts")
    );
}

#[test]
fn registry_value_match_preserves_mismatched_hkcu_key() {
    let manifest_a = Path::new(r"C:\Local\nmh\io.github.hoyin1600p.agy_chrome.chrome.json");
    let manifest_b =
        Path::new(r"C:\Local\nmh\io.github.hoyin1600p.agy_chrome.chrome_for_testing.json");

    assert!(registry_value_matches_manifest(
        Some(manifest_a.to_str().unwrap()),
        manifest_a
    ));
    assert!(!registry_value_matches_manifest(
        Some(manifest_b.to_str().unwrap()),
        manifest_a
    ));
    assert!(!registry_value_matches_manifest(None, manifest_a));
    #[cfg(windows)]
    assert!(registry_value_matches_manifest(
        Some(r"c:\local\nmh\IO.GITHUB.HOYIN1600P.AGY_CHROME.CHROME.JSON"),
        manifest_a
    ));
}

#[test]
fn sun_path_encoded_byte_limit_checks() {
    // Suffix appended by check_sun_path_len is "/0123456789abcdef.sock" (22 bytes).
    let mac_ok_dir = PathBuf::from(format!("/{}", "a".repeat(103 - 1 - 22)));
    let mac_ok = check_sun_path_len(&mac_ok_dir, Platform::MacOs);
    assert!(mac_ok.applicable);
    assert!(mac_ok.ok);
    assert_eq!(mac_ok.encoded_bytes, Some(103));
    assert_eq!(mac_ok.max_bytes, Some(103));

    let mac_bad_dir = PathBuf::from(format!("/{}", "a".repeat(104 - 1 - 22)));
    let mac_bad = check_sun_path_len(&mac_bad_dir, Platform::MacOs);
    assert!(mac_bad.applicable);
    assert!(!mac_bad.ok);
    assert_eq!(mac_bad.encoded_bytes, Some(104));

    let lin_ok_dir = PathBuf::from(format!("/{}", "b".repeat(107 - 1 - 22)));
    let lin_ok = check_sun_path_len(&lin_ok_dir, Platform::Linux);
    assert!(lin_ok.applicable);
    assert!(lin_ok.ok);
    assert_eq!(lin_ok.encoded_bytes, Some(107));

    let lin_bad_dir = PathBuf::from(format!("/{}", "b".repeat(108 - 1 - 22)));
    let lin_bad = check_sun_path_len(&lin_bad_dir, Platform::Linux);
    assert!(lin_bad.applicable);
    assert!(!lin_bad.ok);
    assert_eq!(lin_bad.encoded_bytes, Some(108));

    let win = check_sun_path_len(Path::new(r"C:\run"), Platform::Windows);
    assert!(!win.applicable);
    assert!(win.ok);
}

#[tokio::test]
async fn idempotent_install_doctor_and_per_browser_uninstall_in_temp_dir() {
    let temp = TempDir::new("lifecycle");
    let manifest_dir = temp.path().join("nmh");
    let runtime_dir = temp.path().join("run");
    agy_ipc::ensure_private_dir(&runtime_dir).expect("create private runtime dir");

    let fake_bin = make_fake_binary(temp.path());

    let install_opts = InstallOptions {
        binary_path: fake_bin.clone(),
        extension_ids: vec![VALID_EXT_ID_A.to_owned()],
        browsers: vec![BrowserKind::Chrome, BrowserKind::ChromeForTesting],
        user_data_dir: None,
        manifest_dir_override: Some(manifest_dir.clone()),
        skip_registry: true,
    };

    let first = install_dev(&install_opts).unwrap();
    assert_eq!(first.host_name, NATIVE_MESSAGING_HOST_NAME);
    assert_eq!(first.registrations.len(), 2);
    let chrome_manifest = first.registrations[0].manifest_path.clone();
    let cft_manifest = first.registrations[1].manifest_path.clone();
    assert!(chrome_manifest.is_file());
    assert!(cft_manifest.is_file());
    if cfg!(windows) {
        assert_eq!(
            chrome_manifest, cft_manifest,
            "Chrome and CfT share the google_chrome registry namespace on Windows"
        );
        assert!(chrome_manifest.ends_with(manifest_filename_for(
            Platform::Windows,
            BrowserKind::Chrome
        )));
    }

    // Idempotent second install produces identical manifest contents.
    let contents_1 = std::fs::read(&chrome_manifest).unwrap();
    let second = install_dev(&install_opts).unwrap();
    assert_eq!(second.allowed_origins, first.allowed_origins);
    let contents_2 = std::fs::read(&chrome_manifest).unwrap();
    assert_eq!(contents_1, contents_2);

    // Doctor reports ok against temp dirs (zero live profiles).
    let report = run_doctor(&DoctorOptions {
        binary_path: Some(fake_bin.clone()),
        expected_extension_ids: vec![VALID_EXT_ID_A.to_owned()],
        browsers: vec![BrowserKind::Chrome],
        user_data_dir: None,
        runtime_dirs_override: Some(vec![runtime_dir.clone()]),
        manifest_dir_override: Some(manifest_dir.clone()),
        skip_registry: true,
    })
    .await;
    assert!(
        report.ok,
        "expected doctor ok, got warnings: {:?}",
        report.warnings
    );
    assert!(report.binary.exists);
    assert!(report.binary.executable);
    assert_eq!(report.live_profiles.count, 0);
    assert!(report.nmh_registrations[0].origins_match);
    assert!(report.nmh_registrations[0].binary_path_matches);
    assert!(report.runtime_dirs[0].private_permissions_ok);

    // Invalid expected extension ID MUST fail doctor instead of being dropped silently.
    let bad_ext_report = run_doctor(&DoctorOptions {
        binary_path: Some(fake_bin.clone()),
        expected_extension_ids: vec!["not-a-valid-extension-id".to_owned()],
        browsers: vec![BrowserKind::Chrome],
        user_data_dir: None,
        runtime_dirs_override: Some(vec![runtime_dir]),
        manifest_dir_override: Some(manifest_dir.clone()),
        skip_registry: true,
    })
    .await;
    assert!(!bad_ext_report.ok);
    assert!(
        bad_ext_report
            .warnings
            .iter()
            .any(|w| w.contains("invalid Chrome extension ID"))
    );

    // Uninstall removing Chrome & CfT together removes the shared manifest cleanly.
    let uninstall_opts = UninstallOptions {
        browsers: vec![BrowserKind::Chrome, BrowserKind::ChromeForTesting],
        user_data_dir: None,
        manifest_dir_override: Some(manifest_dir),
        skip_registry: true,
    };
    let u1 = uninstall_dev(&uninstall_opts).unwrap();
    assert_eq!(u1.removed_manifests, vec![chrome_manifest.clone()]);
    assert!(!chrome_manifest.exists());
    assert!(!cft_manifest.exists());

    let u2 = uninstall_dev(&uninstall_opts).unwrap();
    assert!(u2.removed_manifests.is_empty());
}

#[derive(Default)]
struct MockRegistry {
    keys: std::collections::BTreeMap<String, String>,
}

impl agy_install::RegistryAccess for MockRegistry {
    fn read_default_string(
        &self,
        subkey: &str,
    ) -> Result<Option<String>, agy_install::InstallError> {
        Ok(self.keys.get(subkey).cloned())
    }

    fn write_default_string(
        &mut self,
        subkey: &str,
        value_path: &Path,
    ) -> Result<(), agy_install::InstallError> {
        self.keys
            .insert(subkey.to_owned(), value_path.to_string_lossy().into_owned());
        Ok(())
    }

    fn delete_tree(&mut self, subkey: &str) -> Result<bool, agy_install::InstallError> {
        Ok(self.keys.remove(subkey).is_some())
    }
}

#[tokio::test]
async fn windows_shared_chrome_namespace_and_isolated_edge_uninstall() {
    let temp = TempDir::new("win-ns");
    let manifest_dir = temp.path().join("nmh");
    let runtime_dir = temp.path().join("run");
    agy_ipc::ensure_private_dir(&runtime_dir).expect("create private runtime dir");
    let fake_bin = make_fake_binary(temp.path());
    let mut reg = MockRegistry::default();

    // Install Chrome + Beta + Canary + Edge under simulated Windows platform.
    let report = agy_install::install_dev_with_platform(
        &InstallOptions {
            binary_path: fake_bin.clone(),
            extension_ids: vec![VALID_EXT_ID_A.to_owned()],
            browsers: vec![
                BrowserKind::Chrome,
                BrowserKind::ChromeBeta,
                BrowserKind::ChromeCanary,
                BrowserKind::Edge,
            ],
            user_data_dir: None,
            manifest_dir_override: Some(manifest_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &mut reg,
    )
    .unwrap();
    assert_eq!(report.registrations.len(), 4);
    assert_eq!(
        reg.keys.len(),
        2,
        "only google_chrome and edge HKCU keys should exist"
    );

    // Doctor MUST pass across all 3 Google Chrome channels + Edge sharing google_chrome manifest.
    let doc = agy_install::run_doctor_with_platform(
        &DoctorOptions {
            binary_path: Some(fake_bin.clone()),
            expected_extension_ids: vec![VALID_EXT_ID_A.to_owned()],
            browsers: vec![
                BrowserKind::Chrome,
                BrowserKind::ChromeBeta,
                BrowserKind::ChromeCanary,
                BrowserKind::Edge,
            ],
            user_data_dir: None,
            runtime_dirs_override: Some(vec![runtime_dir.clone()]),
            manifest_dir_override: Some(manifest_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &reg,
    )
    .await;
    assert!(
        doc.ok,
        "doctor should pass for shared Chrome channels + Edge: {:?}",
        doc.warnings
    );

    // Uninstalling Edge leaves Google Chrome HKCU key and manifest completely intact.
    let edge_uninstall = agy_install::uninstall_dev_with_platform(
        &UninstallOptions {
            browsers: vec![BrowserKind::Edge],
            user_data_dir: None,
            manifest_dir_override: Some(manifest_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &mut reg,
    )
    .unwrap();
    assert_eq!(edge_uninstall.removed_registry_keys.len(), 1);
    assert_eq!(edge_uninstall.removed_manifests.len(), 1);
    assert!(
        reg.keys
            .contains_key(&BrowserKind::Chrome.windows_registry_subkey())
    );
    assert!(
        manifest_dir
            .join(manifest_filename_for(
                Platform::Windows,
                BrowserKind::Chrome
            ))
            .is_file()
    );

    // Mismatched HKCU key pointing to another manifest preserves BOTH the key and the manifest.
    let chrome_key = BrowserKind::Chrome.windows_registry_subkey();
    let other_manifest = temp.path().join("other-install.json");
    reg.keys.insert(
        chrome_key.clone(),
        other_manifest.to_string_lossy().into_owned(),
    );
    let preserved = agy_install::uninstall_dev_with_platform(
        &UninstallOptions {
            browsers: vec![BrowserKind::Chrome],
            user_data_dir: None,
            manifest_dir_override: Some(manifest_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &mut reg,
    )
    .unwrap();
    assert!(preserved.removed_registry_keys.is_empty());
    assert!(preserved.removed_manifests.is_empty());
    assert!(reg.keys.contains_key(&chrome_key));
    assert!(
        manifest_dir
            .join(manifest_filename_for(
                Platform::Windows,
                BrowserKind::Chrome
            ))
            .is_file()
    );

    // Restore CfT-only registration and verify uninstall-all leaves zero dangling keys/files.
    let mut reg2 = MockRegistry::default();
    let cft_dir = temp.path().join("nmh-cft");
    agy_install::install_dev_with_platform(
        &InstallOptions {
            binary_path: fake_bin,
            extension_ids: vec![VALID_EXT_ID_A.to_owned()],
            browsers: vec![BrowserKind::ChromeForTesting],
            user_data_dir: None,
            manifest_dir_override: Some(cft_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &mut reg2,
    )
    .unwrap();
    assert_eq!(reg2.keys.len(), 1);
    let u_all = agy_install::uninstall_dev_with_platform(
        &UninstallOptions {
            browsers: vec![],
            user_data_dir: None,
            manifest_dir_override: Some(cft_dir.clone()),
            skip_registry: false,
        },
        Platform::Windows,
        &mut reg2,
    )
    .unwrap();
    assert!(reg2.keys.is_empty(), "uninstall-all left dangling key(s)");
    assert_eq!(u_all.removed_manifests.len(), 1);
}
