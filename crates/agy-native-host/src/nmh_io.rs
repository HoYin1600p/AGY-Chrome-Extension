//! Dedicated-thread framing I/O for Chrome Native Messaging (`stdin`/`stdout`).
//!
//! Reads run on a dedicated OS thread reading 4-byte LE length headers,
//! validating length bounds before allocating, and decoding UTF-8 JSON frames.
//! Malformed JSON/UTF-8 payloads are **fatal** before the initial `hello`
//! handshake completes; after `hello` completes they are logged and skipped
//! while length errors, truncation, I/O failures, and EOF remain fatal.
//!
//! Writes run on a dedicated OS thread calling [`agy_protocol::write_frame`]
//! with a strict priority control lane ahead of a byte-bounded normal lane.
//! Normal-lane requests carry `(forwarding_id, connection_id, sent_flag, deadline)`
//! metadata so unsent queued requests can be removed on `cancel`, disconnect,
//! shutdown, or expiry, and remaining `deadline_ms` is recomputed right before
//! writing to the extension.

use crate::error::NativeHostError;
use agy_protocol::{
    ConnectionId, Envelope, FramingError, MAX_EXT_TO_NATIVE_BYTES, MAX_GLOBAL_QUEUED_BYTES,
    MAX_NATIVE_TO_EXT_BYTES, MAX_SAFE_INT, SafeU64, TransportDirection, decode_frame,
    validate_frame_len, write_frame,
};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tracing::{debug, warn};

/// Maximum number of decoded inbound extension frames buffered before backpressure.
pub const NMH_INBOUND_CHANNEL_CAPACITY: usize = 256;

/// Maximum number of queued control frames in the outbound priority lane.
pub const NMH_CONTROL_QUEUE_CAPACITY: usize = 1024;

/// Events delivered from the dedicated Native Messaging reader thread.
#[derive(Debug)]
pub enum NmhInbound {
    /// Validated wire frame received from the Chrome extension.
    Frame(Box<Envelope>),
    /// Clean EOF on `stdin` (or broken pipe when Chrome closes the port).
    Eof,
    /// Fatal framing error (or malformed JSON/UTF-8 before `hello` completed).
    FatalError(String),
}

/// Handle allowing the broker to switch the reader from strict startup mode
/// (malformed first frame fatal) to steady-state skip mode once `hello` succeeds.
#[derive(Clone)]
pub struct NmhReaderControl {
    handshake_complete: Arc<AtomicBool>,
}

impl NmhReaderControl {
    /// Allow malformed JSON/UTF-8 frames after the initial `hello` succeeds.
    pub fn mark_handshake_complete(&self) {
        self.handshake_complete.store(true, Ordering::Release);
    }
}

/// Spawn a dedicated blocking reader thread over `reader`.
pub fn spawn_nmh_reader<R>(
    mut reader: R,
) -> (mpsc::Receiver<NmhInbound>, NmhReaderControl, JoinHandle<()>)
where
    R: Read + Send + 'static,
{
    let (tx, rx) = mpsc::channel(NMH_INBOUND_CHANNEL_CAPACITY);
    let handshake_complete = Arc::new(AtomicBool::new(false));
    let hs_flag = Arc::clone(&handshake_complete);
    let handle = thread::Builder::new()
        .name("agy-nmh-reader".to_owned())
        .spawn(move || {
            loop {
                match read_next_nmh_frame(&mut reader, MAX_EXT_TO_NATIVE_BYTES) {
                    Ok(ReadOutcome::Frame(env)) => {
                        if tx.blocking_send(NmhInbound::Frame(env)).is_err() {
                            debug!("nmh reader stopping because broker receiver dropped");
                            break;
                        }
                    }
                    Ok(ReadOutcome::SkippedMalformed(reason)) => {
                        if !hs_flag.load(Ordering::Acquire) {
                            warn!(error = %reason, "malformed frame received before hello; aborting");
                            let _ = tx.blocking_send(NmhInbound::FatalError(format!(
                                "malformed initial hello frame: {reason}"
                            )));
                            break;
                        }
                        warn!(error = %reason, "skipping malformed JSON/UTF-8 frame from extension");
                    }
                    Ok(ReadOutcome::Eof) => {
                        let _ = tx.blocking_send(NmhInbound::Eof);
                        break;
                    }
                    Err(FramingError::Io(err))
                        if matches!(
                            err.kind(),
                            io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
                        ) =>
                    {
                        debug!(error = %err, "nmh reader treating pipe close as EOF");
                        let _ = tx.blocking_send(NmhInbound::Eof);
                        break;
                    }
                    Err(err) => {
                        warn!(error = %err, "nmh reader fatal framing error");
                        let _ = tx.blocking_send(NmhInbound::FatalError(err.to_string()));
                        break;
                    }
                }
            }
        })
        .expect("spawn agy-nmh-reader thread");

    (rx, NmhReaderControl { handshake_complete }, handle)
}

enum ReadOutcome {
    Frame(Box<Envelope>),
    SkippedMalformed(FramingError),
    Eof,
}

fn read_next_nmh_frame<R: Read>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<ReadOutcome, FramingError> {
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
                return Ok(ReadOutcome::Eof);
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

    match decode_frame::<Envelope>(&payload, max_bytes) {
        Ok(env) => Ok(ReadOutcome::Frame(Box::new(env))),
        Err(
            err @ (FramingError::Json(_) | FramingError::InvalidUtf8(_) | FramingError::Utf8Bom),
        ) => Ok(ReadOutcome::SkippedMalformed(err)),
        Err(err) => Err(err),
    }
}

struct QueuedEnvelope {
    envelope: Envelope,
    encoded_bytes: usize,
    forwarding_id: Option<String>,
    connection_id: Option<ConnectionId>,
    sent_flag: Option<Arc<AtomicBool>>,
    deadline: Option<Instant>,
}

struct WriterQueueState {
    control: VecDeque<QueuedEnvelope>,
    normal: VecDeque<QueuedEnvelope>,
    normal_bytes: usize,
    in_flight_write: bool,
    closed: bool,
    write_failed: bool,
    paused_for_test: bool,
}

struct WriterShared {
    state: Mutex<WriterQueueState>,
    cond: Condvar,
    max_normal_bytes: usize,
}

/// Cloneable handle to the dedicated Native Messaging writer thread.
#[derive(Clone)]
pub struct NmhWriter {
    shared: Arc<WriterShared>,
}

impl NmhWriter {
    /// Enqueue a high-priority control frame (`hello_ack`, `auth_error`, `cancel`,
    /// `client_disconnected`, `host.draining`, `ping`/`pong`, `resume_sessions_request`).
    pub fn send_control(&self, envelope: Envelope) -> Result<(), NativeHostError> {
        let encoded_bytes = validate_outbound_nmh(&envelope)?;
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed || guard.write_failed {
            return Err(NativeHostError::WriterClosed);
        }
        if guard.control.len() >= NMH_CONTROL_QUEUE_CAPACITY {
            warn!("nmh control queue full; rejecting frame");
            return Err(NativeHostError::Backpressure(
                "native messaging control queue is full".to_owned(),
            ));
        }
        guard.control.push_back(QueuedEnvelope {
            envelope,
            encoded_bytes,
            forwarding_id: None,
            connection_id: None,
            sent_flag: None,
            deadline: None,
        });
        self.shared.cond.notify_one();
        Ok(())
    }

    /// Try to enqueue a tracked normal-priority frame (`request`) within `MAX_GLOBAL_QUEUED_BYTES`.
    ///
    /// `sent_flag` stays `false` until the writer thread checks `deadline` and
    /// dequeues the frame to write. Remaining `deadline_ms` is recomputed right
    /// before transmission.
    pub fn try_send_normal_tracked(
        &self,
        envelope: Envelope,
        forwarding_id: String,
        connection_id: ConnectionId,
        sent_flag: Arc<AtomicBool>,
        deadline: Instant,
    ) -> Result<(), NativeHostError> {
        let encoded_bytes = validate_outbound_nmh(&envelope)?;
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if guard.closed || guard.write_failed {
            return Err(NativeHostError::WriterClosed);
        }
        if guard.normal_bytes.saturating_add(encoded_bytes) > self.shared.max_normal_bytes {
            return Err(NativeHostError::Backpressure(
                "native messaging normal outbound queue budget exceeded".to_owned(),
            ));
        }
        guard.normal_bytes = guard.normal_bytes.saturating_add(encoded_bytes);
        guard.normal.push_back(QueuedEnvelope {
            envelope,
            encoded_bytes,
            forwarding_id: Some(forwarding_id),
            connection_id: Some(connection_id),
            sent_flag: Some(sent_flag),
            deadline: Some(deadline),
        });
        self.shared.cond.notify_one();
        Ok(())
    }

    /// Remove an unsent normal-lane request matching `forwarding_id`.
    pub fn cancel_normal_by_forwarding_id(&self, forwarding_id: &str) -> bool {
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = guard
            .normal
            .iter()
            .position(|item| item.forwarding_id.as_deref() == Some(forwarding_id))
            && let Some(removed) = guard.normal.remove(pos)
        {
            guard.normal_bytes = guard.normal_bytes.saturating_sub(removed.encoded_bytes);
            return true;
        }
        false
    }

    /// Remove all unsent normal-lane requests belonging to `connection_id`.
    pub fn cancel_normal_by_connection_id(&self, connection_id: &ConnectionId) -> usize {
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let mut removed_count = 0usize;
        let mut removed_bytes = 0usize;
        guard.normal.retain(|item| {
            if item.connection_id.as_ref() == Some(connection_id) {
                removed_count += 1;
                removed_bytes = removed_bytes.saturating_add(item.encoded_bytes);
                false
            } else {
                true
            }
        });
        guard.normal_bytes = guard.normal_bytes.saturating_sub(removed_bytes);
        removed_count
    }

    /// Atomically purge all unsent normal-lane frames (run on shutdown BEFORE
    /// draining correlations so unsent requests classify strictly as `not_started`).
    pub fn purge_all_normal(&self) -> usize {
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        let count = guard.normal.len();
        guard.normal.clear();
        guard.normal_bytes = 0;
        self.shared.cond.notify_all();
        count
    }

    /// Current queued normal-lane byte count.
    #[must_use]
    pub fn queued_normal_bytes(&self) -> usize {
        self.shared
            .state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .normal_bytes
    }

    /// Signal the writer thread to drain remaining queued frames and exit.
    pub fn close(&self) {
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.closed = true;
        self.shared.cond.notify_all();
    }

    /// Wait up to `timeout` for all queued frames AND any active `write_frame`
    /// call to finish.
    pub fn wait_empty_timeout(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        while !(guard.write_failed
            || (!guard.in_flight_write && guard.control.is_empty() && guard.normal.is_empty()))
        {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            let (next_guard, wait_res) = self
                .shared
                .cond
                .wait_timeout(guard, remaining)
                .unwrap_or_else(|e| e.into_inner());
            guard = next_guard;
            if wait_res.timed_out() {
                break;
            }
        }
    }

    /// Pause or resume dequeuing (available for unit/integration tests).
    #[doc(hidden)]
    pub fn set_paused_for_test(&self, paused: bool) {
        let mut guard = self.shared.state.lock().unwrap_or_else(|e| e.into_inner());
        guard.paused_for_test = paused;
        self.shared.cond.notify_all();
    }
}

/// Spawn a dedicated blocking writer thread over `writer`.
pub fn spawn_nmh_writer<W>(mut writer: W) -> (NmhWriter, JoinHandle<()>)
where
    W: Write + Send + 'static,
{
    let shared = Arc::new(WriterShared {
        state: Mutex::new(WriterQueueState {
            control: VecDeque::new(),
            normal: VecDeque::new(),
            normal_bytes: 0,
            in_flight_write: false,
            closed: false,
            write_failed: false,
            paused_for_test: false,
        }),
        cond: Condvar::new(),
        max_normal_bytes: MAX_GLOBAL_QUEUED_BYTES,
    });
    let thread_shared = Arc::clone(&shared);
    let handle = thread::Builder::new()
        .name("agy-nmh-writer".to_owned())
        .spawn(move || {
            loop {
                let next_item = {
                    let mut guard = thread_shared
                        .state
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    loop {
                        if guard.paused_for_test && !guard.closed {
                            guard = thread_shared
                                .cond
                                .wait(guard)
                                .unwrap_or_else(|e| e.into_inner());
                            continue;
                        }
                        // Strict priority: always drain control frames before normal frames.
                        if let Some(item) = guard.control.pop_front() {
                            guard.in_flight_write = true;
                            break Some(item);
                        }
                        if let Some(mut item) = guard.normal.pop_front() {
                            guard.normal_bytes =
                                guard.normal_bytes.saturating_sub(item.encoded_bytes);
                            if let Some(deadline) = item.deadline {
                                let now = Instant::now();
                                if deadline <= now {
                                    // Drop expired unsent request; leave sent_flag = false so
                                    // deadline sweep classifies it cleanly as TIMEOUT/not_started.
                                    debug!(
                                        fwd_id = item.forwarding_id.as_deref().unwrap_or(""),
                                        "dropping expired unsent NMH request before write"
                                    );
                                    continue;
                                }
                                let rem = deadline
                                    .saturating_duration_since(now)
                                    .as_millis()
                                    .clamp(1, u128::from(MAX_SAFE_INT))
                                    as u64;
                                match item.envelope {
                                    Envelope::Request(ref mut req) => {
                                        req.deadline_ms =
                                            SafeU64::new(rem).unwrap_or(req.deadline_ms);
                                    }
                                    Envelope::UploadDispatch(ref mut upload) => {
                                        upload.deadline_ms =
                                            SafeU64::new(rem).unwrap_or(upload.deadline_ms);
                                    }
                                    _ => {}
                                }
                            }
                            if let Some(ref sent) = item.sent_flag {
                                sent.store(true, Ordering::Release);
                            }
                            guard.in_flight_write = true;
                            break Some(item);
                        }
                        if guard.closed {
                            thread_shared.cond.notify_all();
                            break None;
                        }
                        thread_shared.cond.notify_all();
                        guard = thread_shared
                            .cond
                            .wait(guard)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                };

                let Some(item) = next_item else {
                    break;
                };

                let res = write_frame(&mut writer, &item.envelope, MAX_NATIVE_TO_EXT_BYTES);

                let mut guard = thread_shared
                    .state
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.in_flight_write = false;
                if let Err(err) = res {
                    warn!(error = %err, kind = item.envelope.kind(), "nmh writer failed");
                    guard.write_failed = true;
                    guard.closed = true;
                    guard.control.clear();
                    guard.normal.clear();
                    guard.normal_bytes = 0;
                    thread_shared.cond.notify_all();
                    break;
                }
                thread_shared.cond.notify_all();
            }
        })
        .expect("spawn agy-nmh-writer thread");

    (NmhWriter { shared }, handle)
}

fn validate_outbound_nmh(envelope: &Envelope) -> Result<usize, NativeHostError> {
    envelope.validate_for_transport(TransportDirection::NmhHostToExt)?;
    let bytes = serde_json::to_vec(envelope).map_err(FramingError::Json)?;
    let total = bytes.len();
    if total == 0 {
        return Err(FramingError::EmptyFrame.into());
    }
    if total > MAX_NATIVE_TO_EXT_BYTES {
        return Err(FramingError::FrameTooLarge {
            len: total,
            max_bytes: MAX_NATIVE_TO_EXT_BYTES,
        }
        .into());
    }
    Ok(total.saturating_add(4))
}

#[cfg(test)]
mod tests {
    use super::*;
    use agy_protocol::{CommandRequest, PROTOCOL_VERSION_MAX, RequestEnvelope, StatusInput};
    use std::io::Cursor;

    fn frame_bytes(payload: &[u8]) -> Vec<u8> {
        let len = u32::try_from(payload.len()).unwrap();
        let mut out = Vec::with_capacity(4 + payload.len());
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(payload);
        out
    }

    #[tokio::test]
    async fn malformed_first_frame_is_fatal_before_hello() {
        let mut stream = Vec::new();
        stream.extend_from_slice(&frame_bytes(b"{not valid json"));
        let (mut rx, _ctrl, handle) = spawn_nmh_reader(Cursor::new(stream));
        match rx.recv().await.unwrap() {
            NmhInbound::FatalError(msg) => assert!(msg.contains("malformed initial hello")),
            other => panic!("expected fatal error before hello, got {other:?}"),
        }
        handle.join().unwrap();
    }

    #[tokio::test]
    async fn skips_malformed_json_and_utf8_after_handshake() {
        let valid_ping = serde_json::to_vec(&Envelope::Ping(agy_protocol::PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "after-bad".to_owned(),
            timestamp_ms: SafeU64::new(1).unwrap(),
        }))
        .unwrap();

        let mut stream = Vec::new();
        stream.extend_from_slice(&frame_bytes(b"{not valid json"));
        stream.extend_from_slice(&frame_bytes(&[0xFF, 0xFE, 0xFD]));
        stream.extend_from_slice(&frame_bytes(&valid_ping));

        let (mut rx, ctrl, handle) = spawn_nmh_reader(Cursor::new(stream));
        ctrl.mark_handshake_complete();
        match rx.recv().await.unwrap() {
            NmhInbound::Frame(env) => assert_eq!(env.kind(), "ping"),
            other => panic!("expected ping after skipping malformed frames, got {other:?}"),
        }
        assert!(matches!(rx.recv().await, Some(NmhInbound::Eof)));
        handle.join().unwrap();
    }

    #[test]
    fn cancels_unsent_normal_request_and_drops_expired_before_write() {
        let (writer, handle) = spawn_nmh_writer(Vec::<u8>::new());
        writer.set_paused_for_test(true);

        let conn_id = ConnectionId::new("conn_q1").unwrap();
        let sent_flag = Arc::new(AtomicBool::new(false));
        let req = Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "fwd-deadbeef-1".to_owned(),
            client_session_id: "sess-1".to_owned(),
            connection_id: Some(conn_id.clone()),
            profile_id: None,
            session: None,
            command: CommandRequest::BrowserStatus(StatusInput {}),
            deadline_ms: SafeU64::new(5000).unwrap(),
            approval_continuation: None,
        });
        writer
            .try_send_normal_tracked(
                req.clone(),
                "fwd-deadbeef-1".to_owned(),
                conn_id.clone(),
                Arc::clone(&sent_flag),
                Instant::now() + Duration::from_secs(5),
            )
            .unwrap();
        assert!(!sent_flag.load(Ordering::Acquire));
        assert!(writer.cancel_normal_by_forwarding_id("fwd-deadbeef-1"));
        assert!(!sent_flag.load(Ordering::Acquire));
        assert_eq!(writer.queued_normal_bytes(), 0);

        // Enqueue an already-expired request and confirm writer drops it without marking sent.
        let expired_flag = Arc::new(AtomicBool::new(false));
        writer
            .try_send_normal_tracked(
                req,
                "fwd-deadbeef-2".to_owned(),
                conn_id,
                Arc::clone(&expired_flag),
                Instant::now() - Duration::from_millis(10),
            )
            .unwrap();
        writer.set_paused_for_test(false);
        writer.wait_empty_timeout(Duration::from_millis(500));
        assert!(!expired_flag.load(Ordering::Acquire));

        writer.close();
        handle.join().unwrap();
    }

    struct SlowWriter {
        delay: Duration,
        finished: Arc<AtomicBool>,
    }

    impl Write for SlowWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            std::thread::sleep(self.delay);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            self.finished.store(true, Ordering::Release);
            Ok(())
        }
    }

    #[test]
    fn wait_empty_timeout_waits_for_in_flight_write() {
        let finished = Arc::new(AtomicBool::new(false));
        let (writer, handle) = spawn_nmh_writer(SlowWriter {
            delay: Duration::from_millis(80),
            finished: Arc::clone(&finished),
        });
        writer
            .send_control(Envelope::Ping(agy_protocol::PingEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: "slow-ping".to_owned(),
                timestamp_ms: SafeU64::new(1).unwrap(),
            }))
            .unwrap();
        writer.wait_empty_timeout(Duration::from_secs(1));
        assert!(finished.load(Ordering::Acquire));
        writer.close();
        handle.join().unwrap();
    }

    #[test]
    fn recomputes_remaining_deadline_ms_for_upload_dispatch() {
        let written: Arc<Mutex<Vec<u8>>> = Arc::new(Mutex::new(Vec::new()));
        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let (writer, handle) = spawn_nmh_writer(SharedBuf(Arc::clone(&written)));
        writer.set_paused_for_test(true);

        let conn_id = ConnectionId::new("conn_up_dl").unwrap();
        let sent_flag = Arc::new(AtomicBool::new(false));
        let upload = Envelope::UploadDispatch(agy_protocol::UploadDispatchEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "fwd-deadbeef-7".to_owned(),
            client_session_id: "sess-up".to_owned(),
            connection_id: Some(conn_id.clone()),
            profile_id: None,
            session: agy_protocol::SessionHandle::new("sess_h1").unwrap(),
            tab_id: 3,
            target: agy_protocol::RefTarget::Ref {
                element_ref: agy_protocol::ElementRef::from_index(1).unwrap(),
                frame_id: None,
                expected_attachment_generation: agy_protocol::AttachmentGeneration::from_u64(1),
                expected_document_generation: None,
            },
            staging_ids: vec![agy_protocol::StagingId::new("stg_1").unwrap()],
            resolved_files: vec![agy_protocol::StagedFileEntry {
                staging_id: agy_protocol::StagingId::new("stg_1").unwrap(),
                staged_path: "staged/file.txt".to_owned(),
                file_name: "file.txt".to_owned(),
                byte_size: SafeU64::new(5).unwrap(),
            }],
            dispatch_events: None,
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        });

        writer
            .try_send_normal_tracked(
                upload,
                "fwd-deadbeef-7".to_owned(),
                conn_id,
                Arc::clone(&sent_flag),
                Instant::now() + Duration::from_millis(250),
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(60));
        writer.set_paused_for_test(false);
        writer.wait_empty_timeout(Duration::from_secs(1));
        writer.close();
        handle.join().unwrap();

        assert!(sent_flag.load(Ordering::Acquire));
        let bytes = written.lock().unwrap();
        let len = u32::from_le_bytes(bytes[..4].try_into().unwrap()) as usize;
        let decoded: Envelope = decode_frame(&bytes[4..4 + len], MAX_NATIVE_TO_EXT_BYTES).unwrap();
        match decoded {
            Envelope::UploadDispatch(u) => {
                assert!(
                    u.deadline_ms.get() >= 1 && u.deadline_ms.get() <= 210,
                    "expected recomputed remaining deadline_ms, got {}",
                    u.deadline_ms.get()
                );
            }
            other => panic!("expected UploadDispatch, got {other:?}"),
        }
    }
}
