//! OS-private runtime directories, socket/pipe addressing, and owner verification.

use crate::error::IpcError;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

/// Maximum encoded byte length for a macOS Unix domain socket path (`sun_path` 104 - NUL).
pub const MACOS_SUN_PATH_MAX_BYTES: usize = 103;

/// Maximum encoded byte length for a Linux Unix domain socket path (`sun_path` 108 - NUL).
pub const LINUX_SUN_PATH_MAX_BYTES: usize = 107;

/// Private directory permission bits on Unix.
pub const UNIX_PRIVATE_DIR_MODE: u32 = 0o700;

/// Private file/socket permission bits on Unix.
pub const UNIX_PRIVATE_FILE_MODE: u32 = 0o600;

/// Return the maximum allowed encoded byte length for Unix domain socket paths on this OS.
#[must_use]
pub const fn unix_sun_path_max_bytes() -> usize {
    if cfg!(target_os = "macos") {
        MACOS_SUN_PATH_MAX_BYTES
    } else {
        LINUX_SUN_PATH_MAX_BYTES
    }
}

/// Validate that `instance_hex16` is exactly 16 lowercase ASCII hexadecimal characters.
pub fn validate_instance_hex16(instance_hex16: &str) -> Result<(), IpcError> {
    if instance_hex16.len() != 16
        || !instance_hex16
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(IpcError::InvalidParams(
            "instance_hex16 must be exactly 16 lowercase hexadecimal characters".to_owned(),
        ));
    }
    Ok(())
}

/// Compute a deterministic 12-character lowercase hex SHA-256 prefix for a user SID string.
#[must_use]
pub fn sid_hash12(sid: &str) -> String {
    let digest = Sha256::digest(sid.as_bytes());
    hex::encode(&digest[..6])
}

/// Validate a Unix domain socket path against an explicit encoded-byte limit.
pub fn validate_unix_socket_path_for_limit(path: &Path, max_bytes: usize) -> Result<(), IpcError> {
    #[cfg(unix)]
    let byte_len = {
        use std::os::unix::ffi::OsStrExt;
        path.as_os_str().as_bytes().len()
    };
    #[cfg(not(unix))]
    let byte_len = path.as_os_str().as_encoded_bytes().len();

    if byte_len == 0 {
        return Err(IpcError::InvalidParams(
            "Unix socket path must not be empty".to_owned(),
        ));
    }
    if byte_len > max_bytes {
        return Err(IpcError::InvalidParams(format!(
            "Unix socket path length ({byte_len} bytes) exceeds sun_path limit ({max_bytes} bytes)"
        )));
    }
    if path.as_os_str().as_encoded_bytes().contains(&0) {
        return Err(IpcError::InvalidParams(
            "Unix socket path must not contain NUL bytes".to_owned(),
        ));
    }
    Ok(())
}

/// Validate a Unix domain socket path against the current platform's `sun_path` limit minus NUL.
pub fn validate_unix_socket_path(path: &Path) -> Result<(), IpcError> {
    validate_unix_socket_path_for_limit(path, unix_sun_path_max_bytes())
}

/// Return all candidate OS-private runtime directories in preference order.
#[must_use]
pub fn candidate_runtime_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();

    #[cfg(windows)]
    {
        if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA")
            && !local_app_data.is_empty()
        {
            let dir = PathBuf::from(local_app_data).join("agy-chrome").join("run");
            push_unique(&mut dirs, dir);
        }
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join(".agy-chrome").join("run"));
            }
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
            && !xdg.is_empty()
        {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join("agy-chrome"));
            }
        }

        // SAFETY: geteuid() has no preconditions and never fails.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let uid = unsafe { libc::geteuid() };
        push_unique(
            &mut dirs,
            PathBuf::from(format!("/run/user/{uid}/agy-chrome")),
        );

        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                push_unique(&mut dirs, p.join(".agy-chrome").join("run"));
            }
        }
    }

    dirs
}

/// Return the primary OS-private runtime directory for this user.
pub fn primary_runtime_dir() -> Result<PathBuf, IpcError> {
    let candidates = candidate_runtime_dirs();

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = candidates;
        // Prefer XDG_RUNTIME_DIR if set; otherwise prefer /run/user/<uid>/agy-chrome
        // when its parent exists, else fall back to ~/.agy-chrome/run.
        if let Some(xdg) = std::env::var_os("XDG_RUNTIME_DIR")
            && !xdg.is_empty()
        {
            let p = PathBuf::from(xdg);
            if p.is_absolute() {
                return Ok(p.join("agy-chrome"));
            }
        }
        // SAFETY: geteuid() has no preconditions and never fails.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let uid = unsafe { libc::geteuid() };
        let run_user = PathBuf::from(format!("/run/user/{uid}"));
        if run_user.is_dir() {
            return Ok(run_user.join("agy-chrome"));
        }
        if let Some(home) = std::env::var_os("HOME")
            && !home.is_empty()
        {
            let p = PathBuf::from(home);
            if p.is_absolute() {
                return Ok(p.join(".agy-chrome").join("run"));
            }
        }
        Err(IpcError::InvalidParams(
            "unable to determine private runtime directory (set XDG_RUNTIME_DIR or HOME)"
                .to_owned(),
        ))
    }

    #[cfg(not(all(unix, not(target_os = "macos"))))]
    {
        candidates.into_iter().next().ok_or_else(|| {
            if cfg!(windows) {
                IpcError::InvalidParams(
                    "LOCALAPPDATA environment variable is missing or empty".to_owned(),
                )
            } else {
                IpcError::InvalidParams("HOME environment variable is missing or empty".to_owned())
            }
        })
    }
}

/// Construct the canonical Windows Named Pipe or Unix domain socket address for an instance.
pub fn pipe_or_socket_path(instance_hex16: &str) -> Result<String, IpcError> {
    validate_instance_hex16(instance_hex16)?;

    #[cfg(windows)]
    {
        let sid = current_user_sid_string()?;
        let hash = sid_hash12(&sid);
        Ok(format!(r"\\.\pipe\agy-chrome-{hash}-{instance_hex16}"))
    }

    #[cfg(unix)]
    {
        let dir = primary_runtime_dir()?;
        let sock = dir.join(format!("{instance_hex16}.sock"));
        validate_unix_socket_path(&sock)?;
        sock.into_os_string()
            .into_string()
            .map_err(|_| IpcError::InvalidParams("Unix socket path is not valid UTF-8".to_owned()))
    }
}

/// Construct the IPC endpoint address scoped to `dir` (Unix uses `dir/<hex16>.sock`;
/// Windows always uses the SID-scoped Named Pipe namespace).
pub fn pipe_or_socket_path_in_dir(dir: &Path, instance_hex16: &str) -> Result<String, IpcError> {
    validate_instance_hex16(instance_hex16)?;

    #[cfg(windows)]
    {
        let _ = dir;
        pipe_or_socket_path(instance_hex16)
    }

    #[cfg(unix)]
    {
        let sock = dir.join(format!("{instance_hex16}.sock"));
        validate_unix_socket_path(&sock)?;
        sock.into_os_string()
            .into_string()
            .map_err(|_| IpcError::InvalidParams("Unix socket path is not valid UTF-8".to_owned()))
    }
}

/// Create `path` if absent and verify it is a non-symlink private directory owned by the
/// current user (`0700` with no group/other bits on Unix).
pub fn ensure_private_dir(path: &Path) -> Result<(), IpcError> {
    if path.as_os_str().is_empty() {
        return Err(IpcError::InvalidParams(
            "runtime directory path must not be empty".to_owned(),
        ));
    }

    let existed = match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            reject_symlink_or_reparse(path, &meta)?;
            if !meta.is_dir() {
                return Err(IpcError::InvalidParams(format!(
                    "runtime path exists and is not a directory: {}",
                    path.display()
                )));
            }
            true
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
        Err(err) => return Err(IpcError::Io(err)),
    };

    if !existed {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(UNIX_PRIVATE_DIR_MODE);
            builder.create(path)?;
            // Explicitly apply 0700 to defeat restrictive/permissive umask edge cases.
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(UNIX_PRIVATE_DIR_MODE))?;
        }
        #[cfg(windows)]
        {
            std::fs::create_dir_all(path)?;
            apply_windows_private_dir_dacl(path)?;
        }
        #[cfg(not(any(unix, windows)))]
        {
            std::fs::create_dir_all(path)?;
        }
    } else {
        #[cfg(windows)]
        {
            // Repair an existing user-owned directory missing the protected DACL ONLY if it is
            // the canonical primary runtime directory, empty, or contains strictly our own
            // runtime artifacts. Foreign-owned and unrelated non-empty dirs are never mutated.
            verify_windows_dir_owner(path)?;
            if verify_windows_private_dir_dacl(path).is_err() {
                if is_safe_to_repair_windows_dir(path)? {
                    apply_windows_private_dir_dacl(path)?;
                } else {
                    return Err(IpcError::AuthFailed(format!(
                        "runtime directory {} lacks a protected current-user-only DACL and contains unrelated entries; refusing to rewrite its ACLs",
                        path.display()
                    )));
                }
            }
        }
    }

    verify_private_dir(path)
}

fn reject_symlink_or_reparse(path: &Path, meta: &std::fs::Metadata) -> Result<(), IpcError> {
    if meta.file_type().is_symlink() {
        return Err(IpcError::InvalidParams(format!(
            "runtime directory must not be a symlink: {}",
            path.display()
        )));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(IpcError::InvalidParams(format!(
                "runtime directory must not be a reparse point or junction: {}",
                path.display()
            )));
        }
    }
    Ok(())
}

/// Verify an existing directory is not a symlink and is owned by the current user with a
/// private ACL (`0700` with no group/other bits on Unix; protected current-user-only DACL
/// on Windows).
pub fn verify_private_dir(path: &Path) -> Result<(), IpcError> {
    let meta = std::fs::symlink_metadata(path)?;
    reject_symlink_or_reparse(path, &meta)?;
    if !meta.is_dir() {
        return Err(IpcError::InvalidParams(format!(
            "runtime path is not a directory: {}",
            path.display()
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid() has no preconditions and never fails.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} is owned by uid {}, expected {euid}",
                path.display(),
                meta.uid()
            )));
        }
        let mode = meta.mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} has overly permissive mode {:04o} (must have no group/other bits)",
                path.display(),
                mode
            )));
        }
    }

    #[cfg(windows)]
    {
        verify_windows_private_dir_dacl(path)?;
    }

    Ok(())
}

#[cfg(windows)]
fn apply_windows_private_dir_dacl(path: &Path) -> Result<(), IpcError> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, LocalFree};
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1, SE_FILE_OBJECT,
        SetNamedSecurityInfoW,
    };
    use windows_sys::Win32::Security::{
        ACL, DACL_SECURITY_INFORMATION, GetSecurityDescriptorDacl,
        PROTECTED_DACL_SECURITY_INFORMATION,
    };

    struct LocalSdGuard(*mut c_void);
    impl Drop for LocalSdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: Exclusively owns security descriptor allocated by Windows.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    let sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;OICI;GA;;;{sid})");
    let sddl_w: Vec<u16> = std::ffi::OsStr::new(&sddl)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut sd_ptr: *mut c_void = ptr::null_mut();
    // SAFETY: `sddl_w` is NUL-terminated UTF-16 SDDL; returned descriptor freed by LocalFree.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl_w.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            ptr::null_mut(),
        )
    };
    if ok == 0 || sd_ptr.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _sd_guard = LocalSdGuard(sd_ptr);

    let mut dacl_present: i32 = 0;
    let mut dacl_defaulted: i32 = 0;
    let mut dacl: *mut ACL = ptr::null_mut();
    // SAFETY: `sd_ptr` is a valid security descriptor owned by `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe {
        GetSecurityDescriptorDacl(sd_ptr, &mut dacl_present, &mut dacl, &mut dacl_defaulted)
    };
    if ok == 0 || dacl_present == 0 || dacl.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }

    let path_w: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `path_w` is NUL-terminated UTF-16; `dacl` points inside live `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let err = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            dacl,
            ptr::null(),
        )
    };
    if err != ERROR_SUCCESS {
        return Err(IpcError::Io(std::io::Error::from_raw_os_error(err as i32)));
    }
    Ok(())
}

#[cfg(windows)]
fn normalize_windows_path_key(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let raw = resolved.to_string_lossy().replace('/', "\\");
    let stripped = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    stripped.trim_end_matches('\\').to_lowercase()
}

#[cfg(windows)]
fn is_lower_hex32(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(windows)]
fn is_canonical_runtime_artifact(name: &str) -> bool {
    if name == "host-generation.state" || name == "host-generation.lock" {
        return true;
    }
    if let Some(stem) = name.strip_suffix(".json")
        && let Some(raw_id) = stem.strip_prefix("instance-")
        && let Ok(id) = agy_protocol::InstanceId::new(raw_id)
        && crate::registry::descriptor_file_name(&id).ok().as_deref() == Some(name)
    {
        return true;
    }
    if let Some(hex16) = name.strip_suffix(".sock")
        && validate_instance_hex16(hex16).is_ok()
    {
        return true;
    }
    if let Some(inner) = name
        .strip_prefix(".instance-")
        .and_then(|s| s.strip_suffix(".tmp"))
        && let Some((raw_id, hex32)) = inner.rsplit_once('-')
        && is_lower_hex32(hex32)
        && agy_protocol::InstanceId::new(raw_id).is_ok()
    {
        return true;
    }
    if let Some(hex32) = name
        .strip_prefix(".host-gen-")
        .and_then(|s| s.strip_suffix(".tmp"))
        && is_lower_hex32(hex32)
    {
        return true;
    }
    false
}

#[cfg(windows)]
fn is_safe_to_repair_windows_dir(path: &Path) -> Result<bool, IpcError> {
    if let Ok(primary) = primary_runtime_dir()
        && normalize_windows_path_key(path) == normalize_windows_path_key(&primary)
    {
        return Ok(true);
    }

    let entries = std::fs::read_dir(path)?;
    for entry in entries {
        let entry = entry?;
        let entry_path = entry.path();
        let meta = std::fs::symlink_metadata(&entry_path)?;
        if reject_symlink_or_reparse(&entry_path, &meta).is_err() || !meta.is_file() {
            return Ok(false);
        }
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            return Ok(false);
        };
        if !is_canonical_runtime_artifact(name) {
            return Ok(false);
        }
    }
    Ok(true)
}

#[cfg(windows)]
fn verify_windows_dir_owner(path: &Path) -> Result<(), IpcError> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        EqualSid, GetTokenInformation, OWNER_SECURITY_INFORMATION, PSID, TOKEN_OWNER, TOKEN_QUERY,
        TOKEN_USER, TokenOwner, TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: HandleGuard exclusively owns a valid Win32 handle.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalSdGuard(*mut c_void);
    impl Drop for LocalSdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: LocalSdGuard exclusively owns memory allocated by GetNamedSecurityInfoW.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: OpenProcessToken queries the current process pseudo-handle.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _token_guard = HandleGuard(token);

    let read_token_info = |class: i32| -> Result<Vec<u64>, IpcError> {
        let mut needed: u32 = 0;
        // SAFETY: Null buffer call queries required byte size.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe {
            GetTokenInformation(token, class, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            return Err(IpcError::Io(std::io::Error::last_os_error()));
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; words];
        // SAFETY: `buf` is u64-aligned and sized to at least `needed` bytes.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe {
            GetTokenInformation(
                token,
                class,
                buf.as_mut_ptr() as *mut c_void,
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err(IpcError::Io(std::io::Error::last_os_error()));
        }
        Ok(buf)
    };

    let user_buf = read_token_info(TokenUser)?;
    // SAFETY: TokenUser buffer contains valid TOKEN_USER pointing into `user_buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let user_sid = unsafe { (*(user_buf.as_ptr() as *const TOKEN_USER)).User.Sid };
    let owner_buf = read_token_info(TokenOwner)?;
    // SAFETY: TokenOwner buffer contains valid TOKEN_OWNER pointing into `owner_buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let token_owner_sid = unsafe { (*(owner_buf.as_ptr() as *const TOKEN_OWNER)).Owner };

    let path_w: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut dir_owner: PSID = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    // SAFETY: `path_w` is NUL-terminated UTF-16; returned `sd` is freed by `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut dir_owner,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(IpcError::Io(std::io::Error::from_raw_os_error(err as i32)));
    }
    let _sd_guard = LocalSdGuard(sd);

    // SAFETY: All SID pointers remain valid while buffers and `_sd_guard` are alive.
    let owner_ok = !dir_owner.is_null()
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        && unsafe {
            EqualSid(dir_owner, user_sid) != 0 || EqualSid(dir_owner, token_owner_sid) != 0
        };
    if !owner_ok {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} is owned by a different user; refusing to modify or trust it",
            path.display()
        )));
    }
    Ok(())
}

#[cfg(windows)]
fn verify_windows_private_dir_dacl(path: &Path) -> Result<(), IpcError> {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::{GetNamedSecurityInfoW, SE_FILE_OBJECT};
    use windows_sys::Win32::Security::{
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
        DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation,
        GetSecurityDescriptorControl, GetTokenInformation, OWNER_SECURITY_INFORMATION, PSID,
        SE_DACL_PROTECTED, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER, TokenOwner, TokenUser,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
    const OBJECT_INHERIT_ACE: u8 = 0x01;
    const CONTAINER_INHERIT_ACE: u8 = 0x02;
    const INHERIT_ONLY_ACE: u8 = 0x08;
    const ALLOWED_ACE_FLAGS: u8 = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE | INHERIT_ONLY_ACE;
    const GENERIC_ALL_MASK: u32 = 0x1000_0000;
    const FILE_ALL_ACCESS_MASK: u32 = 0x001F_01FF;

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: HandleGuard exclusively owns a valid Win32 handle.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalSdGuard(*mut c_void);
    impl Drop for LocalSdGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: LocalSdGuard exclusively owns memory allocated by GetNamedSecurityInfoW.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    LocalFree(self.0);
                }
            }
        }
    }

    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: OpenProcessToken queries the current process pseudo-handle.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _token_guard = HandleGuard(token);

    let read_token_info = |class: i32| -> Result<Vec<u64>, IpcError> {
        let mut needed: u32 = 0;
        // SAFETY: Null buffer call queries required byte size.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe {
            GetTokenInformation(token, class, ptr::null_mut(), 0, &mut needed);
        }
        if needed == 0 {
            return Err(IpcError::Io(std::io::Error::last_os_error()));
        }
        let words = (needed as usize).div_ceil(std::mem::size_of::<u64>());
        let mut buf = vec![0u64; words];
        // SAFETY: `buf` is u64-aligned and sized to at least `needed` bytes.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe {
            GetTokenInformation(
                token,
                class,
                buf.as_mut_ptr() as *mut c_void,
                needed,
                &mut needed,
            )
        };
        if ok == 0 {
            return Err(IpcError::Io(std::io::Error::last_os_error()));
        }
        Ok(buf)
    };

    let user_buf = read_token_info(TokenUser)?;
    // SAFETY: TokenUser buffer contains valid TOKEN_USER pointing into `user_buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let user_sid = unsafe { (*(user_buf.as_ptr() as *const TOKEN_USER)).User.Sid };
    let owner_buf = read_token_info(TokenOwner)?;
    // SAFETY: TokenOwner buffer contains valid TOKEN_OWNER pointing into `owner_buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let token_owner_sid = unsafe { (*(owner_buf.as_ptr() as *const TOKEN_OWNER)).Owner };

    let path_w: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut dir_owner: PSID = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    // SAFETY: `path_w` is NUL-terminated UTF-16; returned `sd` is freed by `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut dir_owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(IpcError::Io(std::io::Error::from_raw_os_error(err as i32)));
    }
    let _sd_guard = LocalSdGuard(sd);

    // Verify owner matches current user (or elevated process default token owner).
    // SAFETY: All SID pointers remain valid while buffers and `_sd_guard` are alive.
    let owner_ok = !dir_owner.is_null()
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        && unsafe {
            EqualSid(dir_owner, user_sid) != 0 || EqualSid(dir_owner, token_owner_sid) != 0
        };
    if !owner_ok {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} is not owned by the current user",
            path.display()
        )));
    }

    let mut control: u16 = 0;
    let mut revision: u32 = 0;
    // SAFETY: `sd` is valid and owned by `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { GetSecurityDescriptorControl(sd, &mut control, &mut revision) };
    if ok == 0 {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    if (control & SE_DACL_PROTECTED) == 0 {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} DACL is not protected against inherited permissions",
            path.display()
        )));
    }

    if dacl.is_null() {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} has a NULL DACL (grants universal access)",
            path.display()
        )));
    }

    let mut size_info = ACL_SIZE_INFORMATION {
        AceCount: 0,
        AclBytesInUse: 0,
        AclBytesFree: 0,
    };
    // SAFETY: `dacl` points inside live `_sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe {
        GetAclInformation(
            dacl,
            (&mut size_info as *mut ACL_SIZE_INFORMATION).cast(),
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        )
    };
    if ok == 0 {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    if size_info.AceCount == 0 {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} has an empty DACL",
            path.display()
        )));
    }

    let mut has_direct_owner_ace = false;
    for idx in 0..size_info.AceCount {
        let mut ace_ptr: *mut c_void = ptr::null_mut();
        // SAFETY: `idx < size_info.AceCount` and `dacl` is valid.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe { GetAce(dacl, idx, &mut ace_ptr) };
        if ok == 0 || ace_ptr.is_null() {
            return Err(IpcError::Io(std::io::Error::last_os_error()));
        }
        // SAFETY: Every ACE starts with an ACE_HEADER.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let header = unsafe { &*(ace_ptr as *const ACE_HEADER) };
        if header.AceType != ACCESS_ALLOWED_ACE_TYPE {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} DACL contains unexpected ACE type {}",
                path.display(),
                header.AceType
            )));
        }
        if (header.AceFlags & !ALLOWED_ACE_FLAGS) != 0 {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} DACL contains unexpected ACE flags {:#04x}",
                path.display(),
                header.AceFlags
            )));
        }
        // SAFETY: ACCESS_ALLOWED_ACE_TYPE confirms layout starts with ACCESS_ALLOWED_ACE.
        let ace = ace_ptr as *const ACCESS_ALLOWED_ACE;
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let mask = unsafe { (*ace).Mask };
        if mask != GENERIC_ALL_MASK && mask != FILE_ALL_ACCESS_MASK {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} DACL contains unexpected access mask {mask:#010x}",
                path.display()
            )));
        }
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ace_sid = unsafe { ptr::addr_of!((*ace).SidStart) as PSID };
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let same_user = unsafe { EqualSid(ace_sid, user_sid) != 0 };
        if !same_user {
            return Err(IpcError::AuthFailed(format!(
                "runtime directory {} DACL grants access to a principal other than the current user",
                path.display()
            )));
        }
        if (header.AceFlags & INHERIT_ONLY_ACE) == 0 {
            has_direct_owner_ace = true;
        }
    }

    if !has_direct_owner_ace {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} DACL lacks a direct owner access ACE",
            path.display()
        )));
    }

    Ok(())
}

#[cfg(any(windows, unix))]
fn push_unique(list: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !list.iter().any(|existing| existing == &candidate) {
        list.push(candidate);
    }
}

/// Retrieve the current process user's Windows SID string (e.g. `S-1-5-21-...`).
#[cfg(windows)]
pub fn current_user_sid_string() -> Result<String, IpcError> {
    use std::ffi::c_void;
    use std::ptr;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, LocalFree};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    struct HandleGuard(HANDLE);
    impl Drop for HandleGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: HandleGuard exclusively owns a valid Win32 handle.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    struct LocalMemGuard(*mut u16);
    impl Drop for LocalMemGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: LocalMemGuard exclusively owns memory allocated by ConvertSidToStringSidW.
                // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
                unsafe {
                    LocalFree(self.0 as *mut c_void);
                }
            }
        }
    }

    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: OpenProcessToken queries the pseudo-handle of the current process.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _token_guard = HandleGuard(token);

    let mut required_len: u32 = 0;
    // SAFETY: First call with null buffer queries required byte count.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        GetTokenInformation(token, TokenUser, ptr::null_mut(), 0, &mut required_len);
    }
    if required_len == 0 {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }

    // Allocate as u64 words so alignment >= align_of::<TOKEN_USER>().
    let word_count = (required_len as usize).div_ceil(std::mem::size_of::<u64>());
    let mut buffer = vec![0u64; word_count];
    // SAFETY: buffer is aligned for TOKEN_USER and large enough for required_len bytes.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenUser,
            buffer.as_mut_ptr() as *mut c_void,
            required_len,
            &mut required_len,
        )
    };
    if ok == 0 {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }

    // SAFETY: GetTokenInformation(TokenUser) populated a valid TOKEN_USER at the buffer start.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let token_user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
    let mut sid_str_ptr: *mut u16 = ptr::null_mut();
    // SAFETY: token_user.User.Sid points into `buffer`, which remains live through conversion.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { ConvertSidToStringSidW(token_user.User.Sid, &mut sid_str_ptr) };
    if ok == 0 || sid_str_ptr.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _sid_guard = LocalMemGuard(sid_str_ptr);

    let mut len = 0usize;
    // SAFETY: ConvertSidToStringSidW returns a NUL-terminated UTF-16 string.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        while *sid_str_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(sid_str_ptr, len);
        String::from_utf16(slice).map_err(|_| {
            IpcError::InvalidParams("Windows SID string was invalid UTF-16".to_owned())
        })
    }
}

/// Best-effort check whether a process ID is currently alive.
///
/// Returns `Some(true)` if alive, `Some(false)` if definitively exited/absent,
/// or `None` if status could not be determined (e.g. permission denied).
#[cfg(windows)]
pub fn is_process_alive(pid: u32) -> Option<bool> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, STILL_ACTIVE,
    };
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    if pid == 0 {
        return Some(false);
    }
    // SAFETY: Standard Win32 query for process liveness; handle closed immediately.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        let code = std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
        return if code == ERROR_ACCESS_DENIED {
            Some(true)
        } else if code == ERROR_INVALID_PARAMETER {
            Some(false)
        } else {
            None
        };
    }
    let mut exit_code: u32 = 0;
    // SAFETY: `handle` is valid and owned by this function.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { GetExitCodeProcess(handle, &mut exit_code) };
    // SAFETY: `handle` is valid and not used after closing.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        CloseHandle(handle);
    }
    if ok == 0 {
        None
    } else {
        Some(exit_code == STILL_ACTIVE as u32)
    }
}

/// Best-effort check whether a process ID is currently alive.
#[cfg(unix)]
pub fn is_process_alive(pid: u32) -> Option<bool> {
    if pid == 0 {
        return Some(false);
    }
    let Ok(raw_pid) = i32::try_from(pid) else {
        return None;
    };
    // SAFETY: Signal 0 performs existence/permission check without delivering a signal.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let rc = unsafe { libc::kill(raw_pid, 0) };
    if rc == 0 {
        return Some(true);
    }
    match std::io::Error::last_os_error().raw_os_error() {
        Some(libc::ESRCH) => Some(false),
        Some(libc::EPERM) => Some(true),
        _ => None,
    }
}
