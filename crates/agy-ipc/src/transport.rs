//! Unified cross-platform OS-private local IPC listener and stream types.

use crate::error::IpcError;
use crate::paths::{ensure_private_dir, pipe_or_socket_path_in_dir};
use std::io;
use std::path::Path;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

#[cfg(unix)]
use crate::transport_unix as platform;
#[cfg(windows)]
use crate::transport_win as platform;

/// Default bounded retry deadline for IPC client connects (e.g. `ERROR_PIPE_BUSY`).
pub const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_millis(2_000);

/// Cross-platform OS-private IPC server listener.
pub struct IpcListener {
    inner: platform::PlatformListener,
    address: String,
}

impl IpcListener {
    /// Bind an OS-private IPC listener at `address`.
    pub fn bind(address: &str) -> Result<Self, IpcError> {
        let inner = platform::PlatformListener::bind(address)?;
        Ok(Self {
            inner,
            address: address.to_owned(),
        })
    }

    /// Ensure `dir` is private and bind an instance-scoped listener inside it (on Unix) or
    /// under the SID-scoped Named Pipe namespace (on Windows).
    pub fn bind_in_dir(dir: &Path, instance_hex16: &str) -> Result<(Self, String), IpcError> {
        ensure_private_dir(dir)?;
        let address = pipe_or_socket_path_in_dir(dir, instance_hex16)?;
        let listener = Self::bind(&address)?;
        Ok((listener, address))
    }

    /// Return the bound pipe name or Unix socket path.
    #[must_use]
    pub fn address(&self) -> &str {
        &self.address
    }

    /// Accept the next connected client stream.
    ///
    /// On Windows, the next listening pipe instance is created with the same protected DACL
    /// *before* returning the connected stream.
    pub async fn accept(&mut self) -> Result<IpcStream, IpcError> {
        let (inner, peer_pid) = self.inner.accept().await?;
        Ok(IpcStream { inner, peer_pid })
    }
}

/// Cross-platform connected IPC byte stream implementing `AsyncRead + AsyncWrite`.
pub struct IpcStream {
    inner: platform::PlatformStream,
    peer_pid: Option<u32>,
}

impl IpcStream {
    /// Connect to `address` using [`DEFAULT_CONNECT_TIMEOUT`], optionally verifying the server PID.
    pub async fn connect(address: &str, expected_pid: Option<u32>) -> Result<Self, IpcError> {
        Self::connect_with_timeout(address, expected_pid, DEFAULT_CONNECT_TIMEOUT).await
    }

    /// Connect to `address` with an explicit retry timeout, optionally verifying the server PID.
    pub async fn connect_with_timeout(
        address: &str,
        expected_pid: Option<u32>,
        timeout: Duration,
    ) -> Result<Self, IpcError> {
        let (inner, peer_pid) =
            platform::PlatformStream::connect_with_timeout(address, expected_pid, timeout).await?;
        Ok(Self { inner, peer_pid })
    }

    /// Return the verified peer process ID when available from the OS transport.
    #[must_use]
    pub fn peer_pid(&self) -> Option<u32> {
        self.peer_pid
    }
}

impl AsyncRead for IpcStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl AsyncWrite for IpcStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}
