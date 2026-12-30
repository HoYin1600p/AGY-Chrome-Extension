//! Windows-specific runtime directory discovery, Named Pipe addressing, DACL enforcement,
//! SID lookup, and process liveness probing.

use crate::error::IpcError;
use std::ffi::{OsStr, c_void};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr;
use windows_sys::Win32::Foundation::{
    CloseHandle, ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER, ERROR_SUCCESS, HANDLE, LocalFree,
    STILL_ACTIVE,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT, SetNamedSecurityInfoW,
};
use windows_sys::Win32::Security::{
    ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
    DACL_SECURITY_INFORMATION, EqualSid, GetAce, GetAclInformation, GetSecurityDescriptorControl,
    GetSecurityDescriptorDacl, GetTokenInformation, OWNER_SECURITY_INFORMATION,
    PROTECTED_DACL_SECURITY_INFORMATION, PSID, SE_DACL_PROTECTED, TOKEN_OWNER, TOKEN_QUERY,
    TOKEN_USER, TokenOwner, TokenUser,
};
use windows_sys::Win32::System::Threading::{
    GetCurrentProcess, GetExitCodeProcess, OpenProcess, OpenProcessToken,
    PROCESS_QUERY_LIMITED_INFORMATION,
};

use super::{push_unique, reject_symlink_or_reparse, sid_hash12, validate_instance_hex16};

const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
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
            // SAFETY: LocalSdGuard exclusively owns memory allocated by Windows.
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

struct NamedSecurityInfo {
    owner: PSID,
    dacl: *mut ACL,
    sd_guard: LocalSdGuard,
}

fn encode_wide_nul(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain(std::iter::once(0)).collect()
}

fn open_current_process_token() -> Result<HandleGuard, IpcError> {
    let mut token: HANDLE = ptr::null_mut();
    // SAFETY: OpenProcessToken queries the current process pseudo-handle.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) };
    if ok == 0 || token.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    Ok(HandleGuard(token))
}

fn read_token_info(token: HANDLE, class: i32) -> Result<Vec<u64>, IpcError> {
    let mut needed: u32 = 0;
    // SAFETY: Null buffer call queries required byte size.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe {
        GetTokenInformation(token, class, ptr::null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    // Allocate as u64 words so alignment >= align_of::<TOKEN_USER>().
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
}

fn token_user_sid(buf: &[u64]) -> PSID {
    // SAFETY: TokenUser buffer contains valid TOKEN_USER pointing into `buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid }
}

fn token_owner_sid(buf: &[u64]) -> PSID {
    // SAFETY: TokenOwner buffer contains valid TOKEN_OWNER pointing into `buf`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { (*(buf.as_ptr() as *const TOKEN_OWNER)).Owner }
}

fn query_named_security_info(path: &Path, info_flags: u32) -> Result<NamedSecurityInfo, IpcError> {
    let path_w = encode_wide_nul(path.as_os_str());
    let mut owner: PSID = ptr::null_mut();
    let mut dacl: *mut ACL = ptr::null_mut();
    let mut sd: *mut c_void = ptr::null_mut();
    let dacl_out = if (info_flags & DACL_SECURITY_INFORMATION) != 0 {
        &mut dacl
    } else {
        ptr::null_mut()
    };
    // SAFETY: `path_w` is NUL-terminated UTF-16; returned `sd` is freed by `sd_guard`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            info_flags,
            &mut owner,
            ptr::null_mut(),
            dacl_out,
            ptr::null_mut(),
            &mut sd,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(IpcError::Io(std::io::Error::from_raw_os_error(err as i32)));
    }
    Ok(NamedSecurityInfo {
        owner,
        dacl,
        sd_guard: LocalSdGuard(sd),
    })
}

fn owner_matches_current_user(dir_owner: PSID, user_sid: PSID, token_owner: PSID) -> bool {
    if dir_owner.is_null() {
        return false;
    }
    // SAFETY: All SID pointers remain valid while token buffers and `sd_guard` are alive.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    unsafe { EqualSid(dir_owner, user_sid) != 0 || EqualSid(dir_owner, token_owner) != 0 }
}

pub(super) fn candidate_runtime_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA")
        && !local_app_data.is_empty()
    {
        let dir = PathBuf::from(local_app_data).join("agy-chrome").join("run");
        push_unique(&mut dirs, dir);
    }
    dirs
}

pub(super) fn primary_runtime_dir() -> Result<PathBuf, IpcError> {
    candidate_runtime_dirs().into_iter().next().ok_or_else(|| {
        IpcError::InvalidParams("LOCALAPPDATA environment variable is missing or empty".to_owned())
    })
}

pub(super) fn pipe_or_socket_path(instance_hex16: &str) -> Result<String, IpcError> {
    let sid = current_user_sid_string()?;
    let hash = sid_hash12(&sid);
    Ok(format!(r"\\.\pipe\agy-chrome-{hash}-{instance_hex16}"))
}

pub(super) fn create_private_dir(path: &Path) -> Result<(), IpcError> {
    std::fs::create_dir_all(path)?;
    apply_windows_private_dir_dacl(path)
}

pub(super) fn repair_private_dir_if_needed(path: &Path) -> Result<(), IpcError> {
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
    Ok(())
}

pub(super) fn reject_reparse_point(path: &Path, meta: &std::fs::Metadata) -> Result<(), IpcError> {
    use std::os::windows::fs::MetadataExt;
    if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(IpcError::InvalidParams(format!(
            "runtime directory must not be a reparse point or junction: {}",
            path.display()
        )));
    }
    Ok(())
}

pub(super) fn verify_private_dir_security(path: &Path) -> Result<(), IpcError> {
    verify_windows_private_dir_dacl(path)
}

fn apply_windows_private_dir_dacl(path: &Path) -> Result<(), IpcError> {
    let sid = current_user_sid_string()?;
    let sddl = format!("D:P(A;OICI;GA;;;{sid})");
    let sddl_w = encode_wide_nul(OsStr::new(&sddl));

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

    let path_w = encode_wide_nul(path.as_os_str());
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

fn canonical_path_string(path: &Path) -> String {
    let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    resolved.to_string_lossy().replace('/', "\\")
}

fn strip_extended_length_prefix(raw: &str) -> &str {
    raw.strip_prefix("\\\\?\\").unwrap_or(raw)
}

fn normalize_windows_path_key(path: &Path) -> String {
    let raw = canonical_path_string(path);
    strip_extended_length_prefix(&raw)
        .trim_end_matches('\\')
        .to_lowercase()
}

fn is_lower_hex32(s: &str) -> bool {
    s.len() == 32
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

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

fn is_safe_to_repair_windows_dir(path: &Path) -> Result<bool, IpcError> {
    if let Ok(primary) = primary_runtime_dir()
        && normalize_windows_path_key(path) == normalize_windows_path_key(&primary)
    {
        return Ok(true);
    }

    for entry in std::fs::read_dir(path)? {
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

fn verify_windows_dir_owner(path: &Path) -> Result<(), IpcError> {
    let token = open_current_process_token()?;
    let user_buf = read_token_info(token.0, TokenUser)?;
    let owner_buf = read_token_info(token.0, TokenOwner)?;
    let info = query_named_security_info(path, OWNER_SECURITY_INFORMATION)?;

    if !owner_matches_current_user(
        info.owner,
        token_user_sid(&user_buf),
        token_owner_sid(&owner_buf),
    ) {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} is owned by a different user; refusing to modify or trust it",
            path.display()
        )));
    }
    Ok(())
}

fn verify_dacl_is_protected(path: &Path, sd: *mut c_void) -> Result<(), IpcError> {
    let mut control: u16 = 0;
    let mut revision: u32 = 0;
    // SAFETY: `sd` is valid and owned by caller's `LocalSdGuard`.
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
    Ok(())
}

fn read_dacl_ace_count(path: &Path, dacl: *mut ACL) -> Result<u32, IpcError> {
    let mut size_info = ACL_SIZE_INFORMATION {
        AceCount: 0,
        AclBytesInUse: 0,
        AclBytesFree: 0,
    };
    // SAFETY: `dacl` points inside caller's live `LocalSdGuard`.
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
    Ok(size_info.AceCount)
}

fn validate_single_ace(
    path: &Path,
    dacl: *mut ACL,
    idx: u32,
    user_sid: PSID,
) -> Result<bool, IpcError> {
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
    // SAFETY: `ace_sid` points inside the live ACE buffer and `user_sid` inside live token buffer.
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
    Ok((header.AceFlags & INHERIT_ONLY_ACE) == 0)
}

fn verify_windows_private_dir_dacl(path: &Path) -> Result<(), IpcError> {
    let token = open_current_process_token()?;
    let user_buf = read_token_info(token.0, TokenUser)?;
    let owner_buf = read_token_info(token.0, TokenOwner)?;
    let user_sid = token_user_sid(&user_buf);
    let info =
        query_named_security_info(path, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION)?;

    // Verify owner matches current user (or elevated process default token owner).
    if !owner_matches_current_user(info.owner, user_sid, token_owner_sid(&owner_buf)) {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} is not owned by the current user",
            path.display()
        )));
    }

    verify_dacl_is_protected(path, info.sd_guard.0)?;
    if info.dacl.is_null() {
        return Err(IpcError::AuthFailed(format!(
            "runtime directory {} has a NULL DACL (grants universal access)",
            path.display()
        )));
    }

    let ace_count = read_dacl_ace_count(path, info.dacl)?;
    let mut has_direct_owner_ace = false;
    for idx in 0..ace_count {
        if validate_single_ace(path, info.dacl, idx, user_sid)? {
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

/// Retrieve the current process user's Windows SID string (e.g. `S-1-5-21-...`).
pub fn current_user_sid_string() -> Result<String, IpcError> {
    let token = open_current_process_token()?;
    let buffer = read_token_info(token.0, TokenUser)?;
    let user_sid = token_user_sid(&buffer);

    let mut sid_str_ptr: *mut u16 = ptr::null_mut();
    // SAFETY: `user_sid` points into `buffer`, which remains live through conversion.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe { ConvertSidToStringSidW(user_sid, &mut sid_str_ptr) };
    if ok == 0 || sid_str_ptr.is_null() {
        return Err(IpcError::Io(std::io::Error::last_os_error()));
    }
    let _sid_guard = LocalSdGuard(sid_str_ptr as *mut c_void);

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
pub fn is_process_alive(pid: u32) -> Option<bool> {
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
