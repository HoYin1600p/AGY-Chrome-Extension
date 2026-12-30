//! Supported browser detection and cross-platform Native Messaging host paths.

use crate::error::InstallError;
use crate::nmh::NATIVE_MESSAGING_HOST_NAME;
use serde::{Deserialize, Serialize};
use std::fmt;
use std::path::{Path, PathBuf};
use std::str::FromStr;

/// Target operating system for path resolution and doctor checks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Windows,
    MacOs,
    Linux,
}

impl Platform {
    /// Return the compile-time target platform.
    #[must_use]
    pub const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOs
        } else {
            Self::Linux
        }
    }

    /// Maximum usable byte length for a Unix domain socket `sun_path` (excluding NUL).
    #[must_use]
    pub const fn max_sun_path_bytes(self) -> Option<usize> {
        match self {
            Self::Windows => None,
            Self::MacOs => Some(103),
            Self::Linux => Some(107),
        }
    }
}

/// Supported Chromium-family browsers in v1.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BrowserKind {
    Chrome,
    ChromeBeta,
    ChromeCanary,
    ChromeForTesting,
    Chromium,
    Brave,
    Edge,
}

impl BrowserKind {
    /// All supported browsers in deterministic order.
    pub const ALL: [BrowserKind; 7] = [
        BrowserKind::Chrome,
        BrowserKind::ChromeBeta,
        BrowserKind::ChromeCanary,
        BrowserKind::ChromeForTesting,
        BrowserKind::Chromium,
        BrowserKind::Brave,
        BrowserKind::Edge,
    ];

    /// Canonical CLI/wire identifier.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Chrome => "chrome",
            Self::ChromeBeta => "chrome_beta",
            Self::ChromeCanary => "chrome_canary",
            Self::ChromeForTesting => "chrome_for_testing",
            Self::Chromium => "chromium",
            Self::Brave => "brave",
            Self::Edge => "edge",
        }
    }

    /// Human-readable browser name.
    #[must_use]
    pub const fn display_name(self) -> &'static str {
        match self {
            Self::Chrome => "Google Chrome",
            Self::ChromeBeta => "Google Chrome Beta",
            Self::ChromeCanary => "Google Chrome Canary",
            Self::ChromeForTesting => "Chrome for Testing",
            Self::Chromium => "Chromium",
            Self::Brave => "Brave",
            Self::Edge => "Microsoft Edge",
        }
    }

    /// Windows `HKCU\` vendor namespace suffix for manifest filenames.
    ///
    /// All four Google Chrome channels share `HKCU\Software\Google\Chrome\NativeMessagingHosts\...`,
    /// so they share the `google_chrome` manifest namespace while remaining isolated from
    /// Chromium, Brave, and Edge.
    #[must_use]
    pub const fn windows_manifest_namespace(self) -> &'static str {
        match self {
            Self::Chrome | Self::ChromeBeta | Self::ChromeCanary | Self::ChromeForTesting => {
                "google_chrome"
            }
            Self::Chromium => "chromium",
            Self::Brave => "brave",
            Self::Edge => "edge",
        }
    }

    /// Windows `HKCU\` subkey path for this browser's Native Messaging host entry.
    #[must_use]
    pub fn windows_registry_subkey(self) -> String {
        let base = match self {
            Self::Chrome | Self::ChromeBeta | Self::ChromeCanary | Self::ChromeForTesting => {
                r"Software\Google\Chrome\NativeMessagingHosts"
            }
            Self::Chromium => r"Software\Chromium\NativeMessagingHosts",
            Self::Brave => r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts",
            Self::Edge => r"Software\Microsoft\Edge\NativeMessagingHosts",
        };
        format!(r"{base}\{NATIVE_MESSAGING_HOST_NAME}")
    }
}

impl fmt::Display for BrowserKind {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for BrowserKind {
    type Err = InstallError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().replace('-', "_").as_str() {
            "chrome" | "google_chrome" => Ok(Self::Chrome),
            "chrome_beta" | "beta" => Ok(Self::ChromeBeta),
            "chrome_canary" | "canary" | "chrome_unstable" => Ok(Self::ChromeCanary),
            "chrome_for_testing" | "cft" => Ok(Self::ChromeForTesting),
            "chromium" => Ok(Self::Chromium),
            "brave" => Ok(Self::Brave),
            "edge" | "microsoft_edge" | "msedge" => Ok(Self::Edge),
            _ => Err(InstallError::UnknownBrowser { name: s.to_owned() }),
        }
    }
}

/// Resolved Native Messaging host manifest location for one browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeMessagingLocation {
    pub browser: BrowserKind,
    pub manifest_dir: PathBuf,
    pub manifest_path: PathBuf,
    /// `HKCU\` subkey (Windows only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub registry_key: Option<String>,
    pub custom_user_data_dir: bool,
}

/// Well-known base environment directories used for cross-platform path resolution.
#[derive(Debug, Clone, Default)]
pub struct HostEnv {
    pub home: Option<PathBuf>,
    pub local_app_data: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
}

impl HostEnv {
    /// Capture standard directories from the current process environment.
    #[must_use]
    pub fn from_process() -> Self {
        let home = std::env::var_os("HOME")
            .or_else(|| std::env::var_os("USERPROFILE"))
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let local_app_data = std::env::var_os("LOCALAPPDATA")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let xdg_config_home = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        Self {
            home,
            local_app_data,
            xdg_config_home,
        }
    }
}

/// Resolve the manifest filename for a target platform and browser.
///
/// On Windows, uses the shared registry vendor namespace (`<host>.google_chrome.json`,
/// `<host>.chromium.json`, `<host>.brave.json`, `<host>.edge.json`) so Chrome channels
/// stay consistent with their shared HKCU key while remaining isolated from other browsers.
#[must_use]
pub fn manifest_filename_for(platform: Platform, browser: BrowserKind) -> String {
    match platform {
        Platform::Windows => format!(
            "{NATIVE_MESSAGING_HOST_NAME}.{}.json",
            browser.windows_manifest_namespace()
        ),
        Platform::MacOs | Platform::Linux => format!("{NATIVE_MESSAGING_HOST_NAME}.json"),
    }
}

/// Resolve the Native Messaging manifest directory, file path, and optional Windows registry key.
///
/// On macOS and Linux, when `user_data_dir` is provided, Chrome resolves manifests from
/// `<user-data-dir>/NativeMessagingHosts`. On Windows, Chrome reads the manifest path from
/// `HKCU\Software\<Vendor>\...\NativeMessagingHosts\<host>`, so the manifest file lives under
/// `%LOCALAPPDATA%\agy-chrome\nmh\<host>.<browser>.json` (or `<user-data-dir>\NativeMessagingHosts`
/// if specified).
#[must_use]
pub fn resolve_nmh_location(
    platform: Platform,
    env: &HostEnv,
    browser: BrowserKind,
    user_data_dir: Option<&Path>,
) -> Option<NativeMessagingLocation> {
    let manifest_filename = manifest_filename_for(platform, browser);
    let custom_user_data_dir = user_data_dir.is_some();

    let (manifest_dir, registry_key) = match platform {
        Platform::Windows => {
            let dir = if let Some(udd) = user_data_dir {
                udd.join("NativeMessagingHosts")
            } else {
                env.local_app_data.as_ref()?.join("agy-chrome").join("nmh")
            };
            (dir, Some(browser.windows_registry_subkey()))
        }
        Platform::MacOs => {
            let dir = if let Some(udd) = user_data_dir {
                udd.join("NativeMessagingHosts")
            } else {
                let rel = match browser {
                    BrowserKind::Chrome => "Google/Chrome/NativeMessagingHosts",
                    BrowserKind::ChromeBeta => "Google/Chrome Beta/NativeMessagingHosts",
                    BrowserKind::ChromeCanary => "Google/Chrome Canary/NativeMessagingHosts",
                    BrowserKind::ChromeForTesting => {
                        "Google/Chrome for Testing/NativeMessagingHosts"
                    }
                    BrowserKind::Chromium => "Chromium/NativeMessagingHosts",
                    BrowserKind::Brave => "BraveSoftware/Brave-Browser/NativeMessagingHosts",
                    BrowserKind::Edge => "Microsoft Edge/NativeMessagingHosts",
                };
                env.home
                    .as_ref()?
                    .join("Library")
                    .join("Application Support")
                    .join(rel)
            };
            (dir, None)
        }
        Platform::Linux => {
            let dir = if let Some(udd) = user_data_dir {
                udd.join("NativeMessagingHosts")
            } else {
                let config_root = env
                    .xdg_config_home
                    .clone()
                    .or_else(|| env.home.as_ref().map(|h| h.join(".config")))?;
                let rel = match browser {
                    BrowserKind::Chrome => "google-chrome/NativeMessagingHosts",
                    BrowserKind::ChromeBeta => "google-chrome-beta/NativeMessagingHosts",
                    BrowserKind::ChromeCanary => "google-chrome-unstable/NativeMessagingHosts",
                    BrowserKind::ChromeForTesting => {
                        "google-chrome-for-testing/NativeMessagingHosts"
                    }
                    BrowserKind::Chromium => "chromium/NativeMessagingHosts",
                    BrowserKind::Brave => "BraveSoftware/Brave-Browser/NativeMessagingHosts",
                    BrowserKind::Edge => "microsoft-edge/NativeMessagingHosts",
                };
                config_root.join(rel)
            };
            (dir, None)
        }
    };

    let manifest_path = manifest_dir.join(manifest_filename);
    Some(NativeMessagingLocation {
        browser,
        manifest_dir,
        manifest_path,
        registry_key,
        custom_user_data_dir,
    })
}

/// Detect browsers that appear to be installed on the current system.
#[must_use]
pub fn detect_installed_browsers() -> Vec<BrowserKind> {
    let env = HostEnv::from_process();
    let platform = Platform::current();
    let mut found = Vec::new();
    for browser in BrowserKind::ALL {
        if is_browser_detected(platform, &env, browser) {
            found.push(browser);
        }
    }
    found
}

fn is_browser_detected(platform: Platform, env: &HostEnv, browser: BrowserKind) -> bool {
    match platform {
        Platform::Windows => {
            let mut roots = Vec::new();
            for var in ["PROGRAMFILES", "PROGRAMFILES(X86)"] {
                if let Some(v) = std::env::var_os(var).filter(|v| !v.is_empty()) {
                    roots.push(PathBuf::from(v));
                }
            }
            if let Some(ref local) = env.local_app_data {
                roots.push(local.clone());
            }
            let rel_candidates: &[&str] = match browser {
                BrowserKind::Chrome => &[r"Google\Chrome\Application\chrome.exe"],
                BrowserKind::ChromeBeta => &[r"Google\Chrome Beta\Application\chrome.exe"],
                BrowserKind::ChromeCanary => &[r"Google\Chrome SxS\Application\chrome.exe"],
                BrowserKind::ChromeForTesting => &[],
                BrowserKind::Chromium => &[r"Chromium\Application\chrome.exe"],
                BrowserKind::Brave => &[r"BraveSoftware\Brave-Browser\Application\brave.exe"],
                BrowserKind::Edge => &[r"Microsoft\Edge\Application\msedge.exe"],
            };
            for root in &roots {
                for rel in rel_candidates {
                    if root.join(rel).is_file() {
                        return true;
                    }
                }
            }
            false
        }
        Platform::MacOs => {
            let app_rel = match browser {
                BrowserKind::Chrome => "Google Chrome.app",
                BrowserKind::ChromeBeta => "Google Chrome Beta.app",
                BrowserKind::ChromeCanary => "Google Chrome Canary.app",
                BrowserKind::ChromeForTesting => "Google Chrome for Testing.app",
                BrowserKind::Chromium => "Chromium.app",
                BrowserKind::Brave => "Brave Browser.app",
                BrowserKind::Edge => "Microsoft Edge.app",
            };
            if Path::new("/Applications").join(app_rel).is_dir() {
                return true;
            }
            env.home
                .as_ref()
                .is_some_and(|h| h.join("Applications").join(app_rel).is_dir())
        }
        Platform::Linux => {
            let bin_names: &[&str] = match browser {
                BrowserKind::Chrome => &["google-chrome", "google-chrome-stable"],
                BrowserKind::ChromeBeta => &["google-chrome-beta"],
                BrowserKind::ChromeCanary => &["google-chrome-unstable"],
                BrowserKind::ChromeForTesting => &["chrome-for-testing"],
                BrowserKind::Chromium => &["chromium", "chromium-browser"],
                BrowserKind::Brave => &["brave-browser", "brave"],
                BrowserKind::Edge => &["microsoft-edge", "microsoft-edge-stable"],
            };
            let path_var = std::env::var_os("PATH").unwrap_or_default();
            for dir in std::env::split_paths(&path_var) {
                for name in bin_names {
                    let candidate = dir.join(name);
                    if candidate.is_file() {
                        return true;
                    }
                }
            }
            false
        }
    }
}

/// Detect unsupported Linux packaging (Snap, Flatpak) or WSL environments and return actionable hints.
#[must_use]
pub fn detect_unsupported_hints() -> Vec<String> {
    let mut hints = Vec::new();
    let is_wsl = std::env::var_os("WSL_DISTRO_NAME").is_some_and(|v| !v.is_empty())
        || std::env::var_os("WSL_INTEROP").is_some_and(|v| !v.is_empty());
    if is_wsl {
        hints.push(
            "WSL environment detected: WSL-to-Windows cross-environment bridging is unsupported in v1. Run Chrome, agy-chrome, and your MCP client inside the same OS environment."
                .to_owned(),
        );
    }

    if cfg!(target_os = "linux") {
        let env = HostEnv::from_process();
        if Path::new("/snap/bin/chromium").exists()
            || Path::new("/snap/bin/brave").exists()
            || env
                .home
                .as_ref()
                .is_some_and(|h| h.join("snap/chromium").is_dir())
        {
            hints.push(
                "Snap browser package detected: Snap sandboxing blocks native messaging host execution outside confinement in v1. Install a standard .deb/.rpm, tarball, or Chrome for Testing build."
                    .to_owned(),
            );
        }

        let flatpak_ids = [
            "com.google.Chrome",
            "org.chromium.Chromium",
            "com.brave.Browser",
            "com.microsoft.Edge",
        ];
        let mut flatpak_roots = vec![PathBuf::from("/var/lib/flatpak/app")];
        if let Some(ref home) = env.home {
            flatpak_roots.push(home.join(".local/share/flatpak/app"));
        }
        'flatpak: for root in flatpak_roots {
            for id in flatpak_ids {
                if root.join(id).is_dir() {
                    hints.push(
                        "Flatpak browser package detected: Flatpak sandboxing blocks direct native messaging host access in v1. Install a standard distro package or Chrome for Testing build."
                            .to_owned(),
                    );
                    break 'flatpak;
                }
            }
        }
    }

    hints
}
