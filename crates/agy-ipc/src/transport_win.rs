//! Windows Named Pipe transport with protected current-user SDDL DACL and PID checks.

use crate::error::IpcError;
use crate::paths::current_user_sid_string;
use std::ffi::c_void;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::AsRawHandle;
use std::pin::Pin;
use std::ptr;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::windows::named_pipe::{
    ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
};
use windows_sys::Win32::Foundation::{ERROR_PIPE_BUSY, HANDLE, LocalFree};
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};

const PIPE_PREFIX: &str = r"\\.\pipe\";
const PIPE_BUFFER_BYTES: u32 = 64 * 1024;
const MAX_RETRY_BACKOFF: Duration = Duration::from_millis(50);
const SECURITY_ANONYMOUS: u32 = 0x0000_0000;
const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;

struct SecurityDescriptorGuard(*mut c_void);

impl Drop for SecurityDescriptorGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: Exclusively owns security descriptor allocated by
            // ConvertStringSecurityDescriptorToSecurityDescriptorW.
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

fn build_protected_user_sd() -> Result<SecurityDescriptorGuard, IpcError> {
    let sid = current_user_sid_string()?;
    // Protected DACL granting full access strictly to the current user SID (no SYSTEM/Admins/Everyone inheritance).
    let sddl = format!("D:P(A;;GA;;;{sid})");
    let wide: Vec<u16> = std::ffi::OsStr::new(&sddl)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();

    let mut sd_ptr: *mut c_void = ptr::null_mut();
    // SAFETY: `wide` is NUL-terminated UTF-16 SDDL; returned descriptor is freed by LocalFree.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd_ptr,
            ptr::null_mut(),
        )
    };
    if ok == 0 || sd_ptr.is_null() {
        return Err(IpcError::Io(io::Error::last_os_error()));
    }
    Ok(SecurityDescriptorGuard(sd_ptr))
}

fn create_pipe_instance(address: &str, is_first: bool) -> Result<NamedPipeServer, IpcError> {
    if !address.starts_with(PIPE_PREFIX) {
        return Err(IpcError::InvalidParams(format!(
            "Windows pipe address must start with {PIPE_PREFIX}"
        )));
    }
    let sd = build_protected_user_sd()?;
    let mut sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    };

    // SAFETY: `sa` and `sd` remain live for the duration of `create_with_security_attributes_raw`.
    // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
    let server = unsafe {
        ServerOptions::new()
            .first_pipe_instance(is_first)
            .reject_remote_clients(true)
            .in_buffer_size(PIPE_BUFFER_BYTES)
            .out_buffer_size(PIPE_BUFFER_BYTES)
            .create_with_security_attributes_raw(
                address,
                (&mut sa as *mut SECURITY_ATTRIBUTES).cast(),
            )
    }?;
    Ok(server)
}

pub struct PlatformListener {
    address: String,
    current: NamedPipeServer,
    next: Option<NamedPipeServer>,
}

impl PlatformListener {
    pub fn bind(address: &str) -> Result<Self, IpcError> {
        let current = create_pipe_instance(address, true)?;
        Ok(Self {
            address: address.to_owned(),
            current,
            next: None,
        })
    }

    pub async fn accept(&mut self) -> Result<(PlatformStream, Option<u32>), IpcError> {
        // Create the next listening pipe instance BEFORE awaiting connect() so a
        // creation failure leaves `self.current` cleanly listening rather than
        // connected, and concurrent clients never observe a transient pipe gap.
        if self.next.is_none() {
            self.next = Some(create_pipe_instance(&self.address, false)?);
        }

        self.current.connect().await?;

        let next = self
            .next
            .take()
            .expect("backup listening pipe instance created before connect()");
        let connected = std::mem::replace(&mut self.current, next);

        let mut pid: u32 = 0;
        // SAFETY: `connected` holds a valid connected server pipe handle.
        let ok =
            // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
            unsafe { GetNamedPipeClientProcessId(connected.as_raw_handle() as HANDLE, &mut pid) };
        let peer_pid = if ok != 0 && pid != 0 { Some(pid) } else { None };

        Ok((PlatformStream::Server(connected), peer_pid))
    }
}

pub enum PlatformStream {
    Server(NamedPipeServer),
    Client(NamedPipeClient),
}

impl PlatformStream {
    pub async fn connect_with_timeout(
        address: &str,
        expected_pid: Option<u32>,
        timeout: Duration,
    ) -> Result<(Self, Option<u32>), IpcError> {
        if !address.starts_with(PIPE_PREFIX) {
            return Err(IpcError::InvalidParams(format!(
                "Windows pipe address must start with {PIPE_PREFIX}"
            )));
        }

        let deadline = Instant::now() + timeout;
        let mut backoff = Duration::from_millis(5);

        let client = loop {
            match ClientOptions::new()
                .security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS)
                .open(address)
            {
                Ok(client) => break client,
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(IpcError::Timeout(format!(
                            "named pipe remained busy past {timeout:?}"
                        )));
                    }
                    let sleep_for = backoff.min(deadline - now);
                    tokio::time::sleep(sleep_for).await;
                    backoff = (backoff * 2).min(MAX_RETRY_BACKOFF);
                }
                Err(err) => return Err(IpcError::Io(err)),
            }
        };

        let mut server_pid: u32 = 0;
        // SAFETY: `client` holds a valid connected client pipe handle.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe {
            GetNamedPipeServerProcessId(client.as_raw_handle() as HANDLE, &mut server_pid)
        };
        let peer_pid = if ok != 0 && server_pid != 0 {
            Some(server_pid)
        } else {
            None
        };

        if let Some(expected) = expected_pid {
            match peer_pid {
                Some(actual) if actual == expected => {}
                Some(actual) => {
                    return Err(IpcError::AuthFailed(format!(
                        "named pipe server PID mismatch: expected {expected}, got {actual}"
                    )));
                }
                None => {
                    return Err(IpcError::AuthFailed(
                        "unable to verify named pipe server PID".to_owned(),
                    ));
                }
            }
        }

        Ok((PlatformStream::Client(client), peer_pid))
    }
}

// Note: Intentionally NO FlushFileBuffers on drop/close so stalled readers cannot block shutdown.
impl AsyncRead for PlatformStream {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(s) => Pin::new(s).poll_read(cx, buf),
            Self::Client(c) => Pin::new(c).poll_read(cx, buf),
        }
    }
}

impl AsyncWrite for PlatformStream {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        match self.get_mut() {
            Self::Server(s) => Pin::new(s).poll_write(cx, buf),
            Self::Client(c) => Pin::new(c).poll_write(cx, buf),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(s) => Pin::new(s).poll_flush(cx),
            Self::Client(c) => Pin::new(c).poll_flush(cx),
        }
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        match self.get_mut() {
            Self::Server(s) => Pin::new(s).poll_shutdown(cx),
            Self::Client(c) => Pin::new(c).poll_shutdown(cx),
        }
    }
}
