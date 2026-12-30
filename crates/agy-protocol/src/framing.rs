//! 4-byte little-endian length-prefixed UTF-8 JSON frame codec.
//!
//! Frame lengths are validated (`> 0 && <= max_bytes`) before any payload
//! buffer allocation occurs. UTF-8 BOM prefixes are rejected explicitly for
//! strict parity with `serde_json` and the TypeScript framing codec.

use serde::Serialize;
use serde::de::DeserializeOwned;
use std::io::{self, Read, Write};
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

const UTF8_BOM: [u8; 3] = [0xEF, 0xBB, 0xBF];

/// Errors produced while encoding or decoding length-prefixed wire frames.
#[derive(Debug, Error)]
pub enum FramingError {
    #[error("frame length must be greater than zero")]
    EmptyFrame,
    #[error("frame length {len} exceeds maximum allowed size of {max_bytes} bytes")]
    FrameTooLarge { len: usize, max_bytes: usize },
    #[error("truncated frame: expected {expected} bytes, got {actual}")]
    TruncatedFrame { expected: usize, actual: usize },
    #[error("frame payload must not start with a UTF-8 BOM")]
    Utf8Bom,
    #[error("frame payload is not valid UTF-8: {0}")]
    InvalidUtf8(#[from] std::str::Utf8Error),
    #[error("frame JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("frame I/O error: {0}")]
    Io(#[from] io::Error),
}

/// Validate a frame payload length against `(0, max_bytes]` and `u32::MAX`.
pub fn validate_frame_len(len: usize, max_bytes: usize) -> Result<u32, FramingError> {
    if len == 0 {
        return Err(FramingError::EmptyFrame);
    }
    if len > max_bytes {
        return Err(FramingError::FrameTooLarge { len, max_bytes });
    }
    u32::try_from(len).map_err(|_| FramingError::FrameTooLarge { len, max_bytes })
}

/// Encode a value as a 4-byte LE length prefix followed by UTF-8 JSON bytes.
pub fn encode_frame<T: Serialize>(value: &T, max_bytes: usize) -> Result<Vec<u8>, FramingError> {
    let payload = serde_json::to_vec(value)?;
    let prefix_len = validate_frame_len(payload.len(), max_bytes)?;
    let mut frame = Vec::with_capacity(4 + payload.len());
    frame.extend_from_slice(&prefix_len.to_le_bytes());
    frame.extend_from_slice(&payload);
    Ok(frame)
}

/// Validate and decode a raw UTF-8 JSON frame payload (without the 4-byte prefix).
pub fn decode_frame<T: DeserializeOwned>(
    payload: &[u8],
    max_bytes: usize,
) -> Result<T, FramingError> {
    let _ = validate_frame_len(payload.len(), max_bytes)?;
    if payload.starts_with(&UTF8_BOM) {
        return Err(FramingError::Utf8Bom);
    }
    let text = std::str::from_utf8(payload)?;
    let value = serde_json::from_str(text)?;
    Ok(value)
}

/// Read one length-prefixed JSON frame synchronously.
///
/// Returns `Ok(None)` on clean EOF at a frame boundary. Retries transparently
/// on [`io::ErrorKind::Interrupted`]. Length is validated before allocating the
/// payload buffer.
pub fn read_frame<R: Read, T: DeserializeOwned>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<T>, FramingError> {
    let mut len_buf = [0u8; 4];
    let mut read = 0usize;
    while read < 4 {
        let n = match reader.read(&mut len_buf[read..]) {
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(FramingError::Io(err)),
        };
        if n == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(FramingError::TruncatedFrame {
                expected: 4,
                actual: read,
            });
        }
        read += n;
    }

    let raw_len = u32::from_le_bytes(len_buf);
    let len = usize::try_from(raw_len).map_err(|_| FramingError::FrameTooLarge {
        len: usize::MAX,
        max_bytes,
    })?;
    let _ = validate_frame_len(len, max_bytes)?;

    let mut payload = vec![0u8; len];
    let mut payload_read = 0usize;
    while payload_read < len {
        let n = match reader.read(&mut payload[payload_read..]) {
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(FramingError::Io(err)),
        };
        if n == 0 {
            return Err(FramingError::TruncatedFrame {
                expected: len,
                actual: payload_read,
            });
        }
        payload_read += n;
    }

    decode_frame(&payload, max_bytes).map(Some)
}

/// Encode and write one length-prefixed JSON frame synchronously, then flush.
///
/// Retries transparently on [`io::ErrorKind::Interrupted`].
pub fn write_frame<W: Write, T: Serialize>(
    writer: &mut W,
    value: &T,
    max_bytes: usize,
) -> Result<(), FramingError> {
    let frame = encode_frame(value, max_bytes)?;
    let mut written = 0usize;
    while written < frame.len() {
        let n = match writer.write(&frame[written..]) {
            Ok(0) => {
                return Err(FramingError::Io(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "failed to write frame bytes",
                )));
            }
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(FramingError::Io(err)),
        };
        written += n;
    }
    loop {
        match writer.flush() {
            Ok(()) => break,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(FramingError::Io(err)),
        }
    }
    Ok(())
}

/// Read one length-prefixed JSON frame asynchronously.
///
/// Returns `Ok(None)` on clean EOF at a frame boundary. Length is validated
/// before allocating the payload buffer.
///
/// # Cancellation safety
///
/// This function is **not cancel-safe**. If the future is dropped after reading
/// part of the header or payload, those bytes are lost and the stream becomes
/// permanently desynchronized. Callers must drive it inside a dedicated reader
/// task rather than directly inside `tokio::select!`.
pub async fn read_frame_async<R: AsyncRead + Unpin, T: DeserializeOwned>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<T>, FramingError> {
    let mut len_buf = [0u8; 4];
    let mut read = 0usize;
    while read < 4 {
        let n = reader.read(&mut len_buf[read..]).await?;
        if n == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(FramingError::TruncatedFrame {
                expected: 4,
                actual: read,
            });
        }
        read += n;
    }

    let raw_len = u32::from_le_bytes(len_buf);
    let len = usize::try_from(raw_len).map_err(|_| FramingError::FrameTooLarge {
        len: usize::MAX,
        max_bytes,
    })?;
    let _ = validate_frame_len(len, max_bytes)?;

    let mut payload = vec![0u8; len];
    let mut payload_read = 0usize;
    while payload_read < len {
        let n = reader.read(&mut payload[payload_read..]).await?;
        if n == 0 {
            return Err(FramingError::TruncatedFrame {
                expected: len,
                actual: payload_read,
            });
        }
        payload_read += n;
    }

    decode_frame(&payload, max_bytes).map(Some)
}

/// Encode and write one length-prefixed JSON frame asynchronously, then flush.
pub async fn write_frame_async<W: AsyncWrite + Unpin, T: Serialize>(
    writer: &mut W,
    value: &T,
    max_bytes: usize,
) -> Result<(), FramingError> {
    let frame = encode_frame(value, max_bytes)?;
    writer.write_all(&frame).await?;
    writer.flush().await?;
    Ok(())
}
