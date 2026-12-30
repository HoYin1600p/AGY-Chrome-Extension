//! Unix domain socket transport with `0700` dir / `0600` socket permissions and peer UID checks.

use crate::error::IpcError;
use crate::paths::{UNIX_PRIVATE_FILE_MODE, validate_unix_socket_path, verify_private_dir};
use std::io;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{UnixListener, UnixStream};

pub struct PlatformListener {
    listener: UnixListener,
    path: PathBuf,
}

impl PlatformListener {
    pub fn bind(address: &str) -> Result<Self, IpcError> {
        let path = PathBuf::from(address);
        validate_unix_socket_path(&path)?;
        if let Some(parent) = path.parent() {
            verify_private_dir(parent)?;
        }
        let listener = UnixListener::bind(&path)?;
        if let Err(err) = std::fs::set_permissions(
            &path,
            std::fs::Permissions::from_mode(UNIX_PRIVATE_FILE_MODE),
        ) {
            if let Ok(meta) = std::fs::symlink_metadata(&path)
                && meta.file_type().is_socket()
            {
                let _ = std::fs::remove_file(&path);
            }
            return Err(IpcError::Io(err));
        }
        Ok(Self { listener, path })
    }

    pub async fn accept(&mut self) -> Result<(PlatformStream, Option<u32>), IpcError> {
        let (stream, _addr) = self.listener.accept().await?;
        let (peer_uid, peer_pid) = peer_credentials(&stream)?;
        // SAFETY: geteuid() has no preconditions and never fails.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let euid = unsafe { libc::geteuid() };
        if peer_uid != euid {
            return Err(IpcError::AuthFailed(format!(
                "Unix socket peer UID mismatch: expected {euid}, got {peer_uid}"
            )));
        }
        Ok((PlatformStream(stream), peer_pid))
    }
}

impl Drop for PlatformListener {
    fn drop(&mut self) {
        if let Ok(meta) = std::fs::symlink_metadata(&self.path)
            && meta.file_type().is_socket()
        {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

pub struct PlatformStream(UnixStream);

impl PlatformStream {
    pub async fn connect_with_timeout(
        address: &str,
        expected_pid: Option<u32>,
        timeout: Duration,
    ) -> Result<(Self, Option<u32>), IpcError> {
        let path = Path::new(address);
        validate_unix_socket_path(path)?;

        let stream = tokio::time::timeout(timeout, UnixStream::connect(path))
            .await
            .map_err(|_| {
                IpcError::Timeout(format!("Unix socket connect timed out after {timeout:?}"))
            })??;

        let (peer_uid, peer_pid) = peer_credentials(&stream)?;
        // SAFETY: geteuid() has no preconditions and never fails.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let euid = unsafe { libc::geteuid() };
        if peer_uid != euid {
            return Err(IpcError::AuthFailed(format!(
                "Unix socket server UID mismatch: expected {euid}, got {peer_uid}"
            )));
        }
        if let Some(expected) = expected_pid {
            match peer_pid {
                Some(actual) if actual == expected => {}
                Some(actual) => {
                    return Err(IpcError::AuthFailed(format!(
                        "Unix socket server PID mismatch: expected {expected}, got {actual}"
                    )));
                }
                None => {
                    return Err(IpcError::AuthFailed(
                        "unable to verify Unix socket server PID".to_owned(),
                    ));
                }
            }
        }
        Ok((PlatformStream(stream), peer_pid))
    }
}

fn peer_credentials(stream: &UnixStream) -> Result<(libc::uid_t, Option<u32>), IpcError> {
    let cred = stream.peer_cred()?;
    let pid = cred.pid().and_then(|p| u32::try_from(p).ok());
    Ok((cred.uid(), pid))
}

impl AsyncRead for PlatformStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl AsyncWrite for PlatformStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}
