//! Built-in cross-platform denylist protecting OS directories, browser
//! profile stores, credential directories, and key/secret/password files even
//! when a user configures a broad `uploadAllowedRoots` entry (such as a drive
//! root).

use agy_protocol::{ErrorCode, Outcome, ProtocolError};
use std::path::Path;

const WINDOWS_PROTECTED_ROOTS: &[&str] = &[
    "/windows",
    "/program files",
    "/program files (x86)",
    "/programdata",
    "/recovery",
    "/$recycle.bin",
    "/system volume information",
];

const UNIX_PROTECTED_ROOTS: &[&str] = &[
    "/etc",
    "/private/etc",
    "/system",
    "/library/keychains",
    "/proc",
    "/sys",
    "/dev",
    "/var/db",
];

const BLOCKED_DIR_SEGMENTS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".kube",
    ".docker",
    ".azure",
    ".gcloud",
    ".claude",
    ".gemini",
    ".codex",
    "keychains",
    "gnupg",
];

const BLOCKED_SUBPATHS: &[&str] = &[
    "/google/chrome/user data",
    "/microsoft/edge/user data",
    "/bravesoftware/brave-browser/user data",
    "/chromium/user data",
    "/mozilla/firefox/profiles",
    "/application support/google/chrome",
    "/.config/google-chrome",
    "/.config/chromium",
    "/.config/gh",
    "/microsoft/protect",
    "/microsoft/credentials",
];

const BLOCKED_FILENAMES: &[&str] = &[
    ".env",
    ".npmrc",
    ".pypirc",
    ".netrc",
    "_netrc",
    ".git-credentials",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
    "authorized_keys",
    "known_hosts",
    "credentials.json",
    "token.json",
    "secrets.json",
    "shadow",
    "passwd",
    "ntds.dit",
    "login data",
    "cookies",
    "web data",
    "local state",
    "key4.db",
    "logins.json",
];

const BLOCKED_EXTENSIONS: &[&str] = &[
    ".pem",
    ".key",
    ".p12",
    ".pfx",
    ".jks",
    ".keystore",
    ".kdbx",
    ".kdb",
    ".ppk",
    ".ovpn",
    ".age",
    ".gpg",
];

fn normalize_for_denylist(path: &Path) -> String {
    let raw = path.to_string_lossy().replace('\\', "/");
    let stripped = if let Some(rest) = raw.strip_prefix("//?/UNC/") {
        format!("//{rest}")
    } else if let Some(rest) = raw.strip_prefix("//?/") {
        rest.to_owned()
    } else {
        raw
    };
    stripped.to_lowercase()
}

fn matches_root_prefix(candidate: &str, root: &str) -> bool {
    candidate == root
        || candidate
            .strip_prefix(root)
            .is_some_and(|rest| rest.starts_with('/'))
}

fn matches_subpath(normalized: &str, subpath: &str) -> bool {
    let Some(idx) = normalized.find(subpath) else {
        return false;
    };
    let end = idx + subpath.len();
    end == normalized.len() || normalized.as_bytes()[end] == b'/'
}

fn classify_protected_path(normalized: &str) -> Option<&'static str> {
    let bytes = normalized.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/' {
        let after_drive = &normalized[2..];
        if WINDOWS_PROTECTED_ROOTS
            .iter()
            .any(|root| matches_root_prefix(after_drive, root))
        {
            return Some("protected OS directory");
        }
    } else if normalized.starts_with('/')
        && UNIX_PROTECTED_ROOTS
            .iter()
            .any(|root| matches_root_prefix(normalized, root))
    {
        return Some("protected OS directory");
    }

    if BLOCKED_SUBPATHS
        .iter()
        .any(|sub| matches_subpath(normalized, sub))
    {
        return Some("protected browser or credential store");
    }

    let trimmed = normalized.trim_end_matches('/');
    let mut parts = trimmed.split('/').peekable();
    let mut filename = "";
    while let Some(seg) = parts.next() {
        if parts.peek().is_none() {
            filename = seg;
            break;
        }
        if BLOCKED_DIR_SEGMENTS.contains(&seg) {
            return Some("protected credential directory");
        }
    }

    if filename.is_empty() {
        return None;
    }
    if BLOCKED_FILENAMES.contains(&filename) || filename.starts_with(".env.") {
        return Some("protected secret or credential file");
    }
    if BLOCKED_EXTENSIONS.iter().any(|ext| filename.ends_with(ext)) {
        return Some("protected key or password file extension");
    }

    None
}

/// Rejects OS directories, browser profile stores, credential directories,
/// and sensitive key/secret/password files even when contained within a broad
/// `uploadAllowedRoots` entry.
pub(super) fn check_not_protected_upload_path(canonical_path: &Path) -> Result<(), ProtocolError> {
    let normalized = normalize_for_denylist(canonical_path);
    if let Some(reason) = classify_protected_path(&normalized) {
        return Err(ProtocolError::new(
            ErrorCode::FileAccessDenied,
            format!("refusing to stage protected system or credential file ({reason})"),
            false,
            Outcome::NotStarted,
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_regular_project_and_screenshot_files() {
        let allowed = [
            r"E:\Git Repo's\Codex Workspaces\AGY-Chrome-Extension\scratch\cf-test-upload.png",
            r"\\?\E:\Git Repo's\MyMod\screenshots\hammer-preview.png",
            r"H:\Repos\MyMod\build\libs\mod-1.0.jar",
            "/home/user/projects/mod/screenshots/demo.webp",
            "/Users/dev/Pictures/release-notes.jpg",
        ];
        for p in allowed {
            assert!(
                check_not_protected_upload_path(Path::new(p)).is_ok(),
                "expected allowed: {p}"
            );
        }
    }

    #[test]
    fn blocks_os_and_browser_profile_directories() {
        let blocked = [
            r"C:\Windows\System32\drivers\etc\hosts",
            r"\\?\C:\Program Files\App\config.txt",
            r"C:\ProgramData\Vendor\data.bin",
            r"C:\Users\dev\AppData\Local\Google\Chrome\User Data\Default\Bookmarks",
            r"C:\Users\dev\AppData\Roaming\Microsoft\Credentials\abc",
            "/etc/shadow",
            "/private/etc/hosts",
            "/System/Library/CoreServices/foo",
            "/Users/dev/Library/Keychains/login.keychain-db",
            "/home/dev/.config/google-chrome/Default/Login Data",
            "/home/dev/.config/gh/hosts.yml",
        ];
        for p in blocked {
            assert!(
                check_not_protected_upload_path(Path::new(p)).is_err(),
                "expected blocked: {p}"
            );
        }
    }

    #[test]
    fn blocks_credential_dirs_and_sensitive_files() {
        let blocked = [
            r"C:\Users\dev\.ssh\config",
            r"C:\Users\dev\.claude\private-identity.txt",
            r"C:\Users\dev\.gemini\settings.json",
            r"E:\secrets\extension-release-private.pem",
            r"H:\Repos\app\.env",
            r"H:\Repos\app\.env.local",
            r"H:\Repos\app\credentials.json",
            r"H:\Repos\app\vault.kdbx",
            r"H:\Repos\app\signing.keystore",
            r"H:\Repos\app\server.key",
            r"H:\Repos\app\cert.pfx",
            "/home/dev/.aws/config",
            "/home/dev/.gnupg/pubring.kbx",
            "/home/dev/work/id_ed25519",
            "/home/dev/work/token.json",
        ];
        for p in blocked {
            assert!(
                check_not_protected_upload_path(Path::new(p)).is_err(),
                "expected blocked: {p}"
            );
        }
    }
}
