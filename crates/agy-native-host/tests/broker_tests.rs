//! End-to-end integration tests for `agy-native-host` over real local IPC
//! (`agy_ipc::IpcStream` + mutual HMAC handshake) and in-memory NMH framing streams.

use agy_ipc::{
    InstanceDescriptor, IpcStream, compute_auth_proof, descriptor_file_name, ensure_private_dir,
    perform_client_handshake, write_descriptor_atomic,
};
use agy_native_host::{
    BrokerReady, NativeHostConfig, next_persisted_host_generation,
    run_native_host_with_io_and_ready,
};
use agy_protocol::{
    AttachmentGeneration, AuthResponseEnvelope, AutonomyMode, BridgeEvent, BrowserSessionId,
    CancelEnvelope, CommandRequest, CommandResponse, ConnectionId, ElementRef, Envelope, ErrorCode,
    EventEnvelope, HelloEnvelope, HostGeneration, InstanceId, LeaseGeneration,
    MAX_EXT_TO_NATIVE_BYTES, MAX_IPC_FRAME_BYTES, MAX_NATIVE_TO_EXT_BYTES, Outcome,
    PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, PingEnvelope, ProfileId, ProtocolError, RefTarget,
    RequestEnvelope, ResponseBody, ResponseEnvelope, ResumeCredentialClaim,
    ResumeSessionsResponseEnvelope, ResumedSessionInfo, SafeU64, SequenceNumber, SessionHandle,
    StageFilesBody, StageFilesRequestEnvelope, StagedFileEntry, StagingId, StatusInput,
    StatusOutput, UploadDispatchEnvelope, read_frame, read_frame_async, write_frame,
    write_frame_async,
};
use std::collections::VecDeque;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// In-memory blocking byte pipe simulating Chrome Native Messaging stdin/stdout
// ---------------------------------------------------------------------------

struct PipeState {
    bytes: VecDeque<u8>,
    closed: bool,
}

#[derive(Clone)]
struct PipeInner {
    state: Arc<(Mutex<PipeState>, Condvar)>,
}

impl PipeInner {
    fn new() -> Self {
        Self {
            state: Arc::new((
                Mutex::new(PipeState {
                    bytes: VecDeque::new(),
                    closed: false,
                }),
                Condvar::new(),
            )),
        }
    }

    fn close(&self) {
        let (lock, cond) = &*self.state;
        let mut guard = lock.lock().unwrap();
        guard.closed = true;
        cond.notify_all();
    }
}

struct PipeReader(PipeInner);
struct PipeWriter(PipeInner);

impl Read for PipeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let (lock, cond) = &*self.0.state;
        let mut guard = lock.lock().unwrap();
        while guard.bytes.is_empty() && !guard.closed {
            guard = cond.wait(guard).unwrap();
        }
        if guard.bytes.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(guard.bytes.len());
        for slot in buf.iter_mut().take(n) {
            *slot = guard.bytes.pop_front().unwrap();
        }
        Ok(n)
    }
}

impl Write for PipeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let (lock, cond) = &*self.0.state;
        let mut guard = lock.lock().unwrap();
        if guard.closed {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"));
        }
        guard.bytes.extend(buf);
        cond.notify_all();
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Drop for PipeWriter {
    fn drop(&mut self) {
        self.0.close();
    }
}

fn pipe_pair() -> (PipeReader, PipeWriter, PipeInner) {
    let inner = PipeInner::new();
    (PipeReader(inner.clone()), PipeWriter(inner.clone()), inner)
}

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

#[cfg(not(unix))]
fn test_temp_dir() -> PathBuf {
    std::env::var_os("CARGO_TARGET_TMPDIR")
        .or_else(|| std::env::var_os("TEMP"))
        .or_else(|| std::env::var_os("TMP"))
        .or_else(|| std::env::var_os("TMPDIR"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(_prefix: &str) -> Self {
        let short = &Uuid::new_v4().simple().to_string()[..8];
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/agy-{short}"));
        #[cfg(not(unix))]
        let dir = test_temp_dir().join(format!("agy-nh-{short}"));
        ensure_private_dir(&dir).expect("create private temp dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct TestHost {
    _temp_dir: TempDir,
    ext_to_host_tx: PipeWriter,
    ext_to_host_inner: PipeInner,
    host_to_ext_rx: PipeReader,
    ready: BrokerReady,
    descriptor: InstanceDescriptor,
    host_task: tokio::task::JoinHandle<Result<(), agy_native_host::NativeHostError>>,
}

impl TestHost {
    async fn start(mut config: NativeHostConfig) -> Self {
        let temp_dir = TempDir::new("test");
        config.runtime_dir_override = Some(temp_dir.0.clone());

        let (ext_to_host_rx, mut ext_to_host_tx, ext_to_host_inner) = pipe_pair();
        let (mut host_to_ext_rx, host_to_ext_tx, _host_to_ext_inner) = pipe_pair();

        let (ready_tx, ready_rx) = oneshot::channel();
        let host_task = tokio::spawn(run_native_host_with_io_and_ready(
            ext_to_host_rx,
            host_to_ext_tx,
            config.clone(),
            Some(ready_tx),
        ));

        let profile_id = ProfileId::new("prof_test_1").unwrap();
        let browser_session_id = BrowserSessionId::new("bsess_test_1").unwrap();
        let hello = Envelope::Hello(HelloEnvelope {
            v: PROTOCOL_VERSION_MAX,
            client_name: "agy-ext-test".to_owned(),
            client_version: "0.1.0".to_owned(),
            min_protocol_version: PROTOCOL_VERSION_MIN,
            max_protocol_version: PROTOCOL_VERSION_MAX,
            client_nonce: hex64(0x11),
            profile_id: Some(profile_id.clone()),
            browser_session_id: Some(browser_session_id.clone()),
            instance_id: Some(config.instance_id.clone()),
            host_generation: None,
            capabilities: vec!["tabs".to_owned()],
        });
        write_frame(&mut ext_to_host_tx, &hello, MAX_EXT_TO_NATIVE_BYTES)
            .expect("send extension hello");

        let (ack_env, host_to_ext_rx): (Envelope, PipeReader) =
            tokio::task::spawn_blocking(move || {
                read_frame::<_, Envelope>(&mut host_to_ext_rx, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read hello_ack")
                    .expect("hello_ack frame")
                    .pipe_back(host_to_ext_rx)
            })
            .await
            .unwrap();

        match ack_env {
            Envelope::HelloAck(hello_ack) => {
                assert_eq!(hello_ack.negotiated_version, 1);
                assert_eq!(hello_ack.profile_id, profile_id);
                assert_eq!(hello_ack.browser_session_id, browser_session_id);
                assert_eq!(hello_ack.host_generation, config.host_generation);
                assert_eq!(hello_ack.instance_id, config.instance_id);
                assert!(
                    hello_ack.staging_root.is_some(),
                    "NMH hello_ack must advertise staging_root"
                );
            }
            other => panic!("expected hello_ack, got {other:?}"),
        }

        let ready = tokio::time::timeout(Duration::from_secs(3), ready_rx)
            .await
            .expect("broker ready timeout")
            .expect("broker ready channel");

        let desc_bytes = std::fs::read(&ready.descriptor_path).expect("read instance descriptor");
        let descriptor: InstanceDescriptor =
            serde_json::from_slice(&desc_bytes).expect("parse instance descriptor");

        Self {
            _temp_dir: temp_dir,
            ext_to_host_tx,
            ext_to_host_inner,
            host_to_ext_rx,
            ready,
            descriptor,
            host_task,
        }
    }

    async fn connect_client(
        &self,
        client_session_id: &str,
        resume_claims: Vec<ResumeCredentialClaim>,
    ) -> (IpcStream, agy_ipc::ClientHandshakeResult) {
        let mut stream = IpcStream::connect(&self.ready.ipc_address, Some(std::process::id()))
            .await
            .expect("connect ipc client");
        let hs = perform_client_handshake(
            &mut stream,
            &self.descriptor.auth_secret,
            "test-client",
            "0.1.0",
            client_session_id,
            resume_claims,
        )
        .await
        .expect("client handshake");
        (stream, hs)
    }

    fn send_from_ext(&mut self, env: &Envelope) {
        write_frame(&mut self.ext_to_host_tx, env, MAX_EXT_TO_NATIVE_BYTES)
            .expect("write frame from extension");
    }

    async fn recv_at_ext(&mut self) -> Envelope {
        let mut rx = PipeReader(self.host_to_ext_rx.0.clone());
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || {
                read_frame::<_, Envelope>(&mut rx, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read frame at extension")
                    .expect("expected frame, got EOF")
            }),
        )
        .await
        .expect("timeout waiting for extension frame")
        .expect("join reader task")
    }

    fn close_stdin(&self) {
        self.ext_to_host_inner.close();
    }

    async fn finish(self) {
        self.close_stdin();
        tokio::time::timeout(Duration::from_secs(2), self.host_task)
            .await
            .expect("host failed to shut down within 2s")
            .expect("host task panicked")
            .expect("host returned error");
    }
}

trait PipeBack: Sized {
    fn pipe_back(self, rx: PipeReader) -> (Self, PipeReader);
}
impl PipeBack for Envelope {
    fn pipe_back(self, rx: PipeReader) -> (Self, PipeReader) {
        (self, rx)
    }
}

fn hex64(byte: u8) -> String {
    format!("{byte:02x}").repeat(32)
}

fn status_request(id: &str, client_session_id: &str, conn_id: Option<ConnectionId>) -> Envelope {
    Envelope::Request(RequestEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: id.to_owned(),
        client_session_id: client_session_id.to_owned(),
        connection_id: conn_id,
        profile_id: None,
        session: None,
        command: CommandRequest::BrowserStatus(StatusInput {}),
        deadline_ms: SafeU64::new(30_000).unwrap(),
        approval_continuation: None,
    })
}

fn sample_status_ok(id: String) -> Envelope {
    Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                connected: true,
                profiles: Vec::new(),
                active_profile_id: Some(ProfileId::new("prof_test_1").unwrap()),
                profile_id: Some(ProfileId::new("prof_test_1").unwrap()),
                profile_label: None,
                browser_session_id: Some(BrowserSessionId::new("bsess_test_1").unwrap()),
                host_generation: Some(HostGeneration::from_u64(1)),
                instance_id: None,
                paused: false,
                protocol_version: 1,
                autonomy_mode: AutonomyMode::ConfirmSensitive,
                controlled_tabs: Vec::new(),
                pending_approvals: Vec::new(),
                active_dialogs: Vec::new(),
            })),
        },
    })
}

async fn read_ipc(stream: &mut IpcStream) -> Envelope {
    tokio::time::timeout(
        Duration::from_secs(3),
        read_frame_async::<_, Envelope>(stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .expect("timeout waiting for IPC frame")
    .expect("read IPC frame")
    .expect("unexpected IPC EOF")
}

async fn write_ipc(stream: &mut IpcStream, env: &Envelope) {
    write_frame_async(stream, env, MAX_IPC_FRAME_BYTES)
        .await
        .expect("write IPC frame");
}

// ---------------------------------------------------------------------------
// Integration tests
// ---------------------------------------------------------------------------

#[tokio::test]
async fn concurrent_clients_with_identical_request_ids_stay_isolated() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client_a, hs_a) = host.connect_client("sess-a", Vec::new()).await;
    let (mut client_b, hs_b) = host.connect_client("sess-b", Vec::new()).await;

    // Both clients send request id "1" concurrently.
    write_ipc(&mut client_a, &status_request("1", "sess-a", None)).await;
    write_ipc(&mut client_b, &status_request("1", "sess-b", None)).await;

    let fwd_1 = match host.recv_at_ext().await {
        Envelope::Request(req) => req,
        other => panic!("expected forwarded request 1, got {other:?}"),
    };
    let fwd_2 = match host.recv_at_ext().await {
        Envelope::Request(req) => req,
        other => panic!("expected forwarded request 2, got {other:?}"),
    };

    assert_ne!(
        fwd_1.id, fwd_2.id,
        "host must assign distinct forwarding IDs"
    );
    assert!(
        fwd_1.id.starts_with("fwd-") && fwd_1.id.split('-').count() == 3,
        "expected fwd-<hex8>-<seq> format, got {}",
        fwd_1.id
    );
    assert!(fwd_1.connection_id.is_some());
    assert!(fwd_2.connection_id.is_some());
    assert_ne!(fwd_1.connection_id, fwd_2.connection_id);

    // Reply out of order (second first).
    let (fwd_a, fwd_b) = if fwd_1.connection_id == Some(hs_a.connection_id.clone()) {
        (fwd_1, fwd_2)
    } else {
        (fwd_2, fwd_1)
    };
    assert_eq!(fwd_a.client_session_id, "sess-a");
    assert_eq!(fwd_b.client_session_id, "sess-b");
    assert_eq!(fwd_b.connection_id, Some(hs_b.connection_id.clone()));

    host.send_from_ext(&Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: fwd_b.id,
        body: ResponseBody::Error {
            error: ProtocolError::new(ErrorCode::Timeout, "for-b", false, Outcome::Unknown),
        },
    }));
    host.send_from_ext(&sample_status_ok(fwd_a.id));

    match read_ipc(&mut client_b).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "1");
            match resp.body {
                ResponseBody::Error { error } => assert_eq!(error.message, "for-b"),
                other => panic!("expected error for client B, got {other:?}"),
            }
        }
        other => panic!("expected response for client B, got {other:?}"),
    }

    match read_ipc(&mut client_a).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "1");
            assert!(matches!(resp.body, ResponseBody::Ok { .. }));
        }
        other => panic!("expected response for client A, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn cancel_rewrites_request_id_to_forwarding_id() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-cancel", Vec::new()).await;

    write_ipc(&mut client, &status_request("req-99", "sess-cancel", None)).await;
    let fwd = match host.recv_at_ext().await {
        Envelope::Request(req) => req,
        other => panic!("expected forwarded request, got {other:?}"),
    };
    assert_ne!(fwd.id, "req-99");

    write_ipc(
        &mut client,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "req-99".to_owned(),
            client_session_id: "sess-cancel".to_owned(),
            reason: Some("user_abort".to_owned()),
        }),
    )
    .await;

    match host.recv_at_ext().await {
        Envelope::Cancel(cancel) => {
            assert_eq!(cancel.request_id, fwd.id);
            assert_eq!(cancel.client_session_id, "sess-cancel");
            assert_eq!(cancel.reason.as_deref(), Some("user_abort"));
        }
        other => panic!("expected rewritten cancel, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn late_response_after_disconnect_is_discarded_and_disconnect_fenced() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client_a, hs_a) = host.connect_client("sess-a", Vec::new()).await;
    let (mut client_b, _hs_b) = host.connect_client("sess-b", Vec::new()).await;

    write_ipc(&mut client_a, &status_request("1", "sess-a", None)).await;
    let fwd_a = match host.recv_at_ext().await {
        Envelope::Request(req) => req,
        other => panic!("expected request from A, got {other:?}"),
    };

    // Disconnect client A before extension answers.
    drop(client_a);

    match host.recv_at_ext().await {
        Envelope::ClientDisconnected(disc) => {
            assert_eq!(disc.connection_id, hs_a.connection_id);
            assert_eq!(disc.client_session_id, "sess-a");
        }
        other => panic!("expected client_disconnected, got {other:?}"),
    }

    // Late response for A must be silently discarded without hurting B.
    host.send_from_ext(&sample_status_ok(fwd_a.id));

    // Confirm host and client B remain healthy with ping/pong.
    write_ipc(
        &mut client_b,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-b".to_owned(),
            timestamp_ms: SafeU64::new(100).unwrap(),
        }),
    )
    .await;
    match read_ipc(&mut client_b).await {
        Envelope::Pong(pong) => assert_eq!(pong.id, "ping-b"),
        other => panic!("expected pong for B, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn resume_sessions_relay_succeeds_and_times_out_cleanly() {
    let config = NativeHostConfig {
        resume_timeout_ms: 150,
        ..NativeHostConfig::default()
    };
    let mut host = TestHost::start(config).await;

    // 1. Successful resume relay.
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_handle_1").unwrap(),
        resume_credential: hex64(0xaa),
    };
    let ipc_addr = host.ready.ipc_address.clone();
    let secret = host.descriptor.auth_secret.clone();
    let claim_clone = claim.clone();
    let client_ok = tokio::spawn(async move {
        let mut s = IpcStream::connect(&ipc_addr, Some(std::process::id()))
            .await
            .unwrap();
        let hs = perform_client_handshake(
            &mut s,
            &secret,
            "resume-client",
            "0.1.0",
            "cs-resume-ok",
            vec![claim_clone],
        )
        .await
        .unwrap();
        (s, hs)
    });

    let resume_req = match host.recv_at_ext().await {
        Envelope::ResumeSessionsRequest(req) => req,
        other => panic!("expected resume_sessions_request, got {other:?}"),
    };
    assert_eq!(resume_req.client_session_id, "cs-resume-ok");
    assert_eq!(resume_req.claims, vec![claim]);

    let rotated = ResumedSessionInfo {
        session: SessionHandle::new("sess_handle_1").unwrap(),
        lease_generation: LeaseGeneration::from_u64(2),
        resume_credential: hex64(0xbb),
    };
    host.send_from_ext(&Envelope::ResumeSessionsResponse(
        ResumeSessionsResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: resume_req.id,
            connection_id: resume_req.connection_id,
            resumed: vec![rotated.clone()],
        },
    ));

    let (_stream_ok, hs_ok) = client_ok.await.unwrap();
    assert_eq!(hs_ok.resumed_sessions, vec![rotated]);

    // 2. Timeout relay aborts handshake before hello_ack rather than returning empty resumedSessions.
    let claim2 = ResumeCredentialClaim {
        session: SessionHandle::new("sess_handle_2").unwrap(),
        resume_credential: hex64(0xcc),
    };
    let ipc_addr = host.ready.ipc_address.clone();
    let secret = host.descriptor.auth_secret.clone();
    let client_timeout = tokio::spawn(async move {
        let mut s = IpcStream::connect(&ipc_addr, Some(std::process::id()))
            .await
            .unwrap();
        perform_client_handshake(
            &mut s,
            &secret,
            "resume-timeout-client",
            "0.1.0",
            "cs-resume-timeout",
            vec![claim2],
        )
        .await
    });

    // Consume the request at the extension side, then intentionally do not reply.
    let _ignored = match host.recv_at_ext().await {
        Envelope::ResumeSessionsRequest(req) => req,
        other => panic!("expected second resume_sessions_request, got {other:?}"),
    };

    let timeout_res = tokio::time::timeout(Duration::from_secs(2), client_timeout)
        .await
        .expect("resume timeout client hung")
        .unwrap();
    let timeout_err = timeout_res.expect_err("resume timeout must abort handshake");
    assert!(
        matches!(timeout_err, agy_ipc::IpcError::Disconnected(_)),
        "expected Disconnected after aborted handshake, got {timeout_err:?}"
    );
    match host.recv_at_ext().await {
        Envelope::ClientDisconnected(disc) => {
            assert_eq!(disc.client_session_id, "cs-resume-timeout");
            assert!(
                disc.reason.contains("timed out"),
                "expected timeout reason, got {:?}",
                disc.reason
            );
        }
        other => panic!("expected client_disconnected after resume timeout, got {other:?}"),
    }

    // 3. Explicit empty rejection (`resumed: []`) still succeeds as a completed handshake.
    let claim3 = ResumeCredentialClaim {
        session: SessionHandle::new("sess_handle_3").unwrap(),
        resume_credential: hex64(0xdd),
    };
    let ipc_addr = host.ready.ipc_address.clone();
    let secret = host.descriptor.auth_secret.clone();
    let client_reject = tokio::spawn(async move {
        let mut s = IpcStream::connect(&ipc_addr, Some(std::process::id()))
            .await
            .unwrap();
        let hs = perform_client_handshake(
            &mut s,
            &secret,
            "resume-reject-client",
            "0.1.0",
            "cs-resume-reject",
            vec![claim3],
        )
        .await
        .unwrap();
        (s, hs)
    });

    let reject_req = match host.recv_at_ext().await {
        Envelope::ResumeSessionsRequest(req) => req,
        other => panic!("expected third resume_sessions_request, got {other:?}"),
    };
    host.send_from_ext(&Envelope::ResumeSessionsResponse(
        ResumeSessionsResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: reject_req.id,
            connection_id: reject_req.connection_id,
            resumed: Vec::new(),
        },
    ));

    let (_stream_reject, hs_reject) = tokio::time::timeout(Duration::from_secs(2), client_reject)
        .await
        .expect("resume explicit reject client hung")
        .unwrap();
    assert!(hs_reject.resumed_sessions.is_empty());

    host.finish().await;
}

#[tokio::test]
async fn resume_relay_distinguishes_all_error_and_empty_paths() {
    use agy_ipc::IpcError;
    use agy_native_host::broker::{create_broker_ingress, run_broker_loop};

    let claim = || {
        vec![ResumeCredentialClaim {
            session: SessionHandle::new("sess_err_paths").unwrap(),
            resume_credential: hex64(0xef),
        }]
    };

    // 1. Empty claims -> Ok([]), even after shutdown is cancelled.
    let channels_empty = create_broker_ingress::<tokio::io::DuplexStream>(80);
    channels_empty.shutdown.cancel();
    let empty_res = channels_empty
        .ingress
        .relay_resume(ConnectionId::generate(), "cs-empty".to_owned(), Vec::new())
        .await;
    assert_eq!(empty_res.unwrap(), Vec::new());

    // 2. Shutdown before send -> Err(Disconnected).
    let shut_err = channels_empty
        .ingress
        .relay_resume(ConnectionId::generate(), "cs-shut".to_owned(), claim())
        .await
        .unwrap_err();
    assert!(matches!(shut_err, IpcError::Disconnected(_)));

    // 3. Dropped resume_rx (resume_tx.send failure) -> Err(Disconnected).
    let channels_drop_rx = create_broker_ingress::<tokio::io::DuplexStream>(80);
    drop(channels_drop_rx.resume_rx);
    let send_err = channels_drop_rx
        .ingress
        .relay_resume(ConnectionId::generate(), "cs-drop-rx".to_owned(), claim())
        .await
        .unwrap_err();
    assert!(matches!(send_err, IpcError::Disconnected(_)));

    // 4. Dropped outer reply sender -> Err(Disconnected).
    let mut channels_drop_reply = create_broker_ingress::<tokio::io::DuplexStream>(80);
    let ingress_drop_reply = channels_drop_reply.ingress.clone();
    let responder = tokio::spawn(async move {
        let req = channels_drop_reply.resume_rx.recv().await.unwrap();
        drop(req.reply);
    });
    let reply_err = ingress_drop_reply
        .relay_resume(
            ConnectionId::generate(),
            "cs-drop-reply".to_owned(),
            claim(),
        )
        .await
        .unwrap_err();
    responder.await.unwrap();
    assert!(matches!(reply_err, IpcError::Disconnected(_)));

    // 5. Outer timeout (receiver keeps reply alive without answering) -> Err(Timeout).
    let mut channels_outer_to = create_broker_ingress::<tokio::io::DuplexStream>(60);
    let ingress_outer_to = channels_outer_to.ingress.clone();
    let holder = tokio::spawn(async move {
        let _req = channels_outer_to.resume_rx.recv().await.unwrap();
        tokio::time::sleep(Duration::from_millis(180)).await;
    });
    let outer_err = ingress_outer_to
        .relay_resume(ConnectionId::generate(), "cs-outer-to".to_owned(), claim())
        .await
        .unwrap_err();
    assert!(matches!(outer_err, IpcError::Timeout(_)));
    holder.await.unwrap();

    // 6. Inner NMH send failure + inner timeout + dropped correlation via run_broker_loop.
    let (nmh_tx, nmh_rx) = tokio::sync::mpsc::channel(8);
    let (nmh_writer, writer_handle) = agy_native_host::nmh_io::spawn_nmh_writer(Vec::<u8>::new());
    let channels_loop = create_broker_ingress::<tokio::io::DuplexStream>(80);
    let ingress_loop = channels_loop.ingress.clone();
    let shutdown_loop = channels_loop.shutdown.clone();
    let config = NativeHostConfig {
        resume_timeout_ms: 60,
        shutdown_budget_ms: 500,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_resume_err").unwrap();
    let writer_for_loop = nmh_writer.clone();
    let broker_task = tokio::spawn(async move {
        run_broker_loop(
            &config,
            &hgen,
            &prof,
            nmh_rx,
            writer_for_loop,
            channels_loop,
            || {},
        )
        .await
    });

    // 6a. Inner timeout (no extension reply).
    let inner_to_err = ingress_loop
        .relay_resume(ConnectionId::generate(), "cs-inner-to".to_owned(), claim())
        .await
        .unwrap_err();
    assert!(matches!(inner_to_err, IpcError::Timeout(_)));

    // 6b. NMH send_control failure (closed writer).
    nmh_writer.close();
    let nmh_err = ingress_loop
        .relay_resume(ConnectionId::generate(), "cs-nmh-err".to_owned(), claim())
        .await
        .unwrap_err();
    assert!(matches!(nmh_err, IpcError::Disconnected(_)));

    // 6c. Shutdown cleans up loop and writer.
    let _ = nmh_tx.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
    shutdown_loop.cancel();
    let _ = broker_task.await.unwrap();
    writer_handle.join().unwrap();

    // 7. Dropped inner correlation channel (broker drains correlations on shutdown mid-relay).
    let (nmh_tx2, nmh_rx2) = tokio::sync::mpsc::channel(8);
    let (nmh_writer2, writer_handle2) = agy_native_host::nmh_io::spawn_nmh_writer(Vec::<u8>::new());
    let channels_corr = create_broker_ingress::<tokio::io::DuplexStream>(500);
    let ingress_corr = channels_corr.ingress.clone();
    let shutdown_corr = channels_corr.shutdown.clone();
    let config_corr = NativeHostConfig {
        resume_timeout_ms: 500,
        shutdown_budget_ms: 500,
        ..NativeHostConfig::default()
    };
    let hgen2 = HostGeneration::from_u64(1);
    let prof2 = ProfileId::new("prof_resume_corr").unwrap();
    let writer_for_corr = nmh_writer2.clone();
    let broker_task2 = tokio::spawn(async move {
        run_broker_loop(
            &config_corr,
            &hgen2,
            &prof2,
            nmh_rx2,
            writer_for_corr,
            channels_corr,
            || {},
        )
        .await
    });
    let relay_fut = tokio::spawn({
        let ingress_corr = ingress_corr.clone();
        async move {
            ingress_corr
                .relay_resume(ConnectionId::generate(), "cs-corr-drop".to_owned(), claim())
                .await
        }
    });
    tokio::time::sleep(Duration::from_millis(25)).await;
    let _ = nmh_tx2.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
    shutdown_corr.cancel();
    let corr_err = relay_fut.await.unwrap().unwrap_err();
    assert!(matches!(corr_err, IpcError::Disconnected(_)));
    let _ = broker_task2.await.unwrap();
    nmh_writer2.close();
    writer_handle2.join().unwrap();
}

#[tokio::test]
async fn rejects_upload_dispatch_and_client_connection_id_and_stubs_staging() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-sec", Vec::new()).await;

    // 1. upload_dispatch over IPC must be rejected.
    let bad_upload = Envelope::UploadDispatch(UploadDispatchEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "up-1".to_owned(),
        client_session_id: "sess-sec".to_owned(),
        connection_id: None,
        profile_id: None,
        session: SessionHandle::new("sess_1").unwrap(),
        tab_id: 1,
        target: RefTarget::Ref {
            element_ref: ElementRef::from_index(1).unwrap(),
            frame_id: None,
            expected_attachment_generation: AttachmentGeneration::from_u64(1),
            expected_document_generation: None,
        },
        staging_ids: vec![StagingId::new("stg_1").unwrap()],
        resolved_files: vec![StagedFileEntry {
            staging_id: StagingId::new("stg_1").unwrap(),
            staged_path: "staged/file.txt".to_owned(),
            file_name: "file.txt".to_owned(),
            byte_size: SafeU64::new(10).unwrap(),
        }],
        dispatch_events: None,
        include_snapshot: None,
        deadline_ms: SafeU64::new(30_000).unwrap(),
        approval_continuation: None,
    });
    write_ipc(&mut client, &bad_upload).await;
    match read_ipc(&mut client).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "up-1");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected INVALID_PARAMS error, got {other:?}"),
            }
        }
        other => panic!("expected error response for upload_dispatch, got {other:?}"),
    }

    // 2. Client-supplied connectionId on IPC request must be rejected.
    let spoofed = status_request(
        "spoof-1",
        "sess-sec",
        Some(ConnectionId::new("conn_spoofed").unwrap()),
    );
    write_ipc(&mut client, &spoofed).await;
    match read_ipc(&mut client).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "spoof-1");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected INVALID_PARAMS error, got {other:?}"),
            }
        }
        other => panic!("expected error response for spoofed connectionId, got {other:?}"),
    }

    // 3. M4 stage_files_request waits for initial ProfileUpdated barrier, then denies when uploadAllowedRoots is empty.
    write_ipc(
        &mut client,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-req-1".to_owned(),
            client_session_id: "sess-sec".to_owned(),
            source_paths: vec!["example.txt".to_owned()],
        }),
    )
    .await;
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(1),
        timestamp_ms: SafeU64::new(1232).unwrap(),
        event: BridgeEvent::ProfileUpdated {
            profile_id: ProfileId::new("prof_test_1").unwrap(),
            profile_label: None,
            settings: agy_protocol::Settings::default(),
        },
    }));
    // Drain sanitized ProfileUpdated event first (if received before stage_files_response).
    let stage_resp = loop {
        match read_ipc(&mut client).await {
            Envelope::StageFilesResponse(resp) => break resp,
            Envelope::Event(ev) => {
                assert!(matches!(ev.event, BridgeEvent::ProfileUpdated { .. }));
            }
            other => panic!("expected stage_files_response, got {other:?}"),
        }
    };
    assert_eq!(stage_resp.id, "stg-req-1");
    match stage_resp.body {
        StageFilesBody::Error { error } => {
            assert_eq!(error.code, ErrorCode::FileAccessDenied);
            assert!(error.message.contains("uploadAllowedRoots"));
        }
        other => panic!("expected FILE_ACCESS_DENIED with empty roots, got {other:?}"),
    }

    // 4. host.draining sent from extension must be rejected and NOT fanned out to clients.
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(1),
        timestamp_ms: SafeU64::new(1233).unwrap(),
        event: BridgeEvent::HostDraining {
            host_generation: HostGeneration::from_u64(1),
            reason: "spoofed".to_owned(),
            deadline_ms: SafeU64::new(2000).unwrap(),
        },
    }));

    // 5. Extension browser event fans out cleanly to connected IPC client
    //    (proving the spoofed host.draining above was dropped).
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(2),
        timestamp_ms: SafeU64::new(1234).unwrap(),
        event: BridgeEvent::SessionPaused {
            profile_id: ProfileId::new("prof_test_1").unwrap(),
            browser_session_id: BrowserSessionId::new("bsess_test_1").unwrap(),
            reason: Some("user_pause".to_owned()),
        },
    }));
    match read_ipc(&mut client).await {
        Envelope::Event(ev) => {
            assert!(matches!(ev.event, BridgeEvent::SessionPaused { .. }));
        }
        other => panic!("expected fanned-out event, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn stdin_eof_tears_down_within_2s_even_with_stalled_client() {
    let config = NativeHostConfig {
        drain_notify_ms: 250,
        shutdown_budget_ms: 1_500,
        ..NativeHostConfig::default()
    };
    let mut host = TestHost::start(config).await;
    let desc_path = host.ready.descriptor_path.clone();
    let runtime_dir = host.ready.runtime_dir.clone();
    let instance_id = host.ready.instance_id.clone();

    // Ensure descriptor exists before EOF.
    assert!(desc_path.exists());

    // Write an unrelated descriptor to verify guarded removal leaves other instances untouched.
    let other_id = InstanceId::generate();
    let other_desc = InstanceDescriptor {
        instance_id: other_id.clone(),
        ..host.descriptor.clone()
    };
    let other_path = write_descriptor_atomic(&runtime_dir, &other_desc).unwrap();
    assert_eq!(
        other_path.file_name().unwrap().to_str().unwrap(),
        descriptor_file_name(&other_id).unwrap()
    );

    // Connect a client, submit a request, and then STOP READING completely.
    let (mut stalled_client, _hs) = host.connect_client("sess-stalled", Vec::new()).await;
    write_ipc(
        &mut stalled_client,
        &status_request("stalled-1", "sess-stalled", None),
    )
    .await;
    let _fwd = host.recv_at_ext().await;
    // Keep `stalled_client` alive without reading anything from it.

    let start = Instant::now();
    host.close_stdin();

    tokio::time::timeout(Duration::from_secs(2), host.host_task)
        .await
        .expect("native host exceeded 2s shutdown budget with stalled client")
        .expect("native host panicked")
        .expect("native host returned error");

    let elapsed = start.elapsed();
    assert!(
        elapsed <= Duration::from_secs(2),
        "shutdown took too long: {elapsed:?}"
    );
    assert!(!desc_path.exists(), "own descriptor must be removed on EOF");
    assert!(
        other_path.exists(),
        "guarded removal must not delete another instance's descriptor"
    );
    let _ = agy_ipc::remove_descriptor_guarded(&runtime_dir, &other_id);
    drop(stalled_client);
    let _ = instance_id;
}

#[tokio::test]
async fn handshake_drop_after_resume_emits_client_disconnected() {
    let config = NativeHostConfig {
        resume_timeout_ms: 1_000,
        ..NativeHostConfig::default()
    };
    let mut host = TestHost::start(config).await;

    let mut stream = IpcStream::connect(&host.ready.ipc_address, Some(std::process::id()))
        .await
        .expect("connect raw client");
    let client_nonce = hex64(0x55);
    write_ipc(
        &mut stream,
        &Envelope::Hello(HelloEnvelope {
            v: PROTOCOL_VERSION_MAX,
            client_name: "raw-resume".to_owned(),
            client_version: "0.1.0".to_owned(),
            min_protocol_version: PROTOCOL_VERSION_MIN,
            max_protocol_version: PROTOCOL_VERSION_MAX,
            client_nonce: client_nonce.clone(),
            profile_id: None,
            browser_session_id: None,
            instance_id: None,
            host_generation: None,
            capabilities: Vec::new(),
        }),
    )
    .await;

    let challenge = match read_ipc(&mut stream).await {
        Envelope::AuthChallenge(ch) => ch,
        other => panic!("expected auth_challenge, got {other:?}"),
    };
    let client_proof = compute_auth_proof(
        &host.descriptor.auth_secret,
        "client",
        challenge.connection_id.as_str(),
        &client_nonce,
        &challenge.server_nonce,
    )
    .unwrap();

    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_drop_after_resume").unwrap(),
        resume_credential: hex64(0xdd),
    };
    write_ipc(
        &mut stream,
        &Envelope::AuthResponse(AuthResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            connection_id: challenge.connection_id.clone(),
            client_session_id: "cs-drop-after-resume".to_owned(),
            client_proof,
            resume_credentials: Some(vec![claim]),
        }),
    )
    .await;

    let resume_req = match host.recv_at_ext().await {
        Envelope::ResumeSessionsRequest(req) => req,
        other => panic!("expected resume_sessions_request, got {other:?}"),
    };
    // Drop the IPC stream BEFORE the host finishes sending hello_ack / registering client.
    drop(stream);

    // Extension completes resume relay with a non-empty rotated session.
    host.send_from_ext(&Envelope::ResumeSessionsResponse(
        ResumeSessionsResponseEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: resume_req.id,
            connection_id: resume_req.connection_id.clone(),
            resumed: vec![ResumedSessionInfo {
                session: SessionHandle::new("sess_drop_after_resume").unwrap(),
                lease_generation: LeaseGeneration::from_u64(3),
                resume_credential: hex64(0xee),
            }],
        },
    ));

    // Host must emit client_disconnected so the resumed lease never stays stranded.
    match host.recv_at_ext().await {
        Envelope::ClientDisconnected(disc) => {
            assert_eq!(disc.connection_id, resume_req.connection_id);
            assert_eq!(disc.client_session_id, "cs-drop-after-resume");
        }
        other => panic!("expected client_disconnected after aborted handshake, got {other:?}"),
    }

    host.finish().await;
}

#[test]
fn persisted_host_generation_increments_monotonically() {
    let dir = TempDir::new("hgen");
    let floor = HostGeneration::from_u64(1);
    let g1 = next_persisted_host_generation(&dir.0, &floor).unwrap();
    let g2 = next_persisted_host_generation(&dir.0, &floor).unwrap();
    let g3 = next_persisted_host_generation(&dir.0, &floor).unwrap();
    assert_eq!(g1, HostGeneration::from_u64(1));
    assert_eq!(g2, HostGeneration::from_u64(2));
    assert_eq!(g3, HostGeneration::from_u64(3));
}

#[tokio::test]
async fn malformed_first_hello_fails_fast_and_emits_auth_error() {
    let temp_dir = TempDir::new("bad-hello");
    let config = NativeHostConfig {
        runtime_dir_override: Some(temp_dir.0.clone()),
        nmh_handshake_timeout_ms: 2_000,
        ..NativeHostConfig::default()
    };

    let (ext_to_host_rx, mut ext_to_host_tx, _ext_inner) = pipe_pair();
    let (mut host_to_ext_rx, host_to_ext_tx, _host_inner) = pipe_pair();

    let bad = b"{malformed-hello";
    let len = u32::try_from(bad.len()).unwrap();
    ext_to_host_tx.write_all(&len.to_le_bytes()).unwrap();
    ext_to_host_tx.write_all(bad).unwrap();

    let res = tokio::time::timeout(
        Duration::from_secs(2),
        run_native_host_with_io_and_ready(ext_to_host_rx, host_to_ext_tx, config, None),
    )
    .await
    .expect("host must fail fast on malformed first frame");
    assert!(res.is_err(), "expected handshake error on malformed hello");

    let env: Envelope = tokio::task::spawn_blocking(move || {
        read_frame::<_, Envelope>(&mut host_to_ext_rx, MAX_NATIVE_TO_EXT_BYTES)
            .expect("read auth_error")
            .expect("expected auth_error frame")
    })
    .await
    .unwrap();
    assert!(
        matches!(env, Envelope::AuthError(_)),
        "expected auth_error before closing, got {env:?}"
    );
}

#[tokio::test]
async fn shutdown_purges_unsent_normal_frames_before_not_started() {
    let (nmh_tx, nmh_rx) = tokio::sync::mpsc::channel(16);
    let (nmh_writer, writer_handle) = agy_native_host::nmh_io::spawn_nmh_writer(Vec::<u8>::new());
    nmh_writer.set_paused_for_test(true);

    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let shutdown = channels.shutdown.clone();
    let config = NativeHostConfig {
        drain_notify_ms: 250,
        shutdown_budget_ms: 1_000,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_test_1").unwrap();
    let writer_for_loop = nmh_writer.clone();
    let broker_task = tokio::spawn(async move {
        agy_native_host::broker::run_broker_loop(
            &config,
            &hgen,
            &prof,
            nmh_rx,
            writer_for_loop,
            channels,
            || {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(4096);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_purge").unwrap(),
            client_session_id: "sess-purge".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    // Send a request while NMH writer is paused so it remains strictly unsent.
    write_frame_async(
        &mut client_stream,
        &status_request("unsent-1", "sess-purge", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();

    let deadline = Instant::now() + Duration::from_secs(1);
    while nmh_writer.queued_normal_bytes() == 0 && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        nmh_writer.queued_normal_bytes() > 0,
        "request should be queued unsent while writer is paused"
    );

    // Trigger shutdown via EOF.
    let _ = nmh_tx.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
    shutdown.cancel();

    // Client receives host.draining followed by IPC_DISCONNECTED with outcome: not_started.
    let mut saw_not_started = false;
    for _ in 0..3 {
        match tokio::time::timeout(
            Duration::from_secs(1),
            read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        {
            Ok(Ok(Some(Envelope::Response(resp)))) if resp.id == "unsent-1" => match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::IpcDisconnected);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    saw_not_started = true;
                    break;
                }
                other => panic!("unexpected response body: {other:?}"),
            },
            Ok(Ok(Some(_))) => continue,
            _ => break,
        }
    }
    assert!(
        saw_not_started,
        "expected unsent queued request to fail with outcome=not_started on shutdown"
    );

    let _ = broker_task.await.unwrap();
    assert_eq!(nmh_writer.queued_normal_bytes(), 0);
    nmh_writer.set_paused_for_test(false);
    nmh_writer.close();
    writer_handle.join().unwrap();
}

#[tokio::test]
async fn mismatched_explicit_profile_id_rejected_with_profile_not_found() {
    let host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-prof", Vec::new()).await;

    let req = Envelope::Request(RequestEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "prof-mismatch-1".to_owned(),
        client_session_id: "sess-prof".to_owned(),
        connection_id: None,
        profile_id: Some(ProfileId::new("prof_wrong").unwrap()),
        session: None,
        command: CommandRequest::BrowserStatus(StatusInput {}),
        deadline_ms: SafeU64::new(30_000).unwrap(),
        approval_continuation: None,
    });
    write_ipc(&mut client, &req).await;

    match read_ipc(&mut client).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "prof-mismatch-1");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::ProfileNotFound);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected PROFILE_NOT_FOUND, got {other:?}"),
            }
        }
        other => panic!("expected error response, got {other:?}"),
    }

    // Confirm nothing was forwarded to the extension by sending a valid ping and reading pong.
    write_ipc(
        &mut client,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "after-mismatch".to_owned(),
            timestamp_ms: SafeU64::new(1).unwrap(),
        }),
    )
    .await;
    match read_ipc(&mut client).await {
        Envelope::Pong(p) => assert_eq!(p.id, "after-mismatch"),
        other => panic!("expected pong, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn dialog_events_delivered_on_control_lane() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-dlg", Vec::new()).await;

    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(1),
        timestamp_ms: SafeU64::new(100).unwrap(),
        event: BridgeEvent::DialogOpened {
            tab_id: 7,
            dialog: agy_protocol::DialogInfo {
                dialog_generation: agy_protocol::DialogGeneration::from_u64(1),
                dialog_type: agy_protocol::DialogType::Alert,
                message: agy_protocol::UntrustedPageContent {
                    origin: "https://example.test".to_owned(),
                    boundary: "bnd-1".to_owned(),
                    content: "hello".to_owned(),
                },
                url: "https://example.test/".to_owned(),
                default_prompt: None,
                has_browser_handler: false,
            },
        },
    }));
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(2),
        timestamp_ms: SafeU64::new(101).unwrap(),
        event: BridgeEvent::DialogClosed {
            tab_id: 7,
            dialog_generation: agy_protocol::DialogGeneration::from_u64(1),
            accepted: true,
        },
    }));

    match read_ipc(&mut client).await {
        Envelope::Event(ev) => assert!(matches!(ev.event, BridgeEvent::DialogOpened { .. })),
        other => panic!("expected DialogOpened, got {other:?}"),
    }
    match read_ipc(&mut client).await {
        Envelope::Event(ev) => assert!(matches!(ev.event, BridgeEvent::DialogClosed { .. })),
        other => panic!("expected DialogClosed, got {other:?}"),
    }

    host.finish().await;
}

// ---------------------------------------------------------------------------
// M4 R2 regression tests: settings sync barrier, async canonicalization,
// staging cancellation rollback, and blocking worker shutdown quiescence.
// ---------------------------------------------------------------------------

#[test]
fn parse_profile_sync_ping_seq_handles_valid_and_ordinary_ids() {
    use agy_native_host::broker::parse_profile_sync_ping_seq;

    assert_eq!(
        parse_profile_sync_ping_seq("ping_sync_profile_0_a"),
        Some(0)
    );
    assert_eq!(
        parse_profile_sync_ping_seq("ping_sync_profile_42_port2_seq9"),
        Some(42)
    );
    assert_eq!(parse_profile_sync_ping_seq("ping_sync_profile_7_"), Some(7));
    assert_eq!(parse_profile_sync_ping_seq("ping_sync_1_0"), None);
    assert_eq!(parse_profile_sync_ping_seq("ping_sync_profile_abc_1"), None);
    assert_eq!(parse_profile_sync_ping_seq("ping_sync_profile_1"), None);
    assert_eq!(parse_profile_sync_ping_seq("ping_sync_profile_+1_0"), None);
    assert_eq!(parse_profile_sync_ping_seq("ping-ordinary"), None);
}

#[tokio::test]
async fn dropped_profile_updated_never_receives_sync_pong() {
    let mut host = TestHost::start(NativeHostConfig::default()).await;

    // 1. Sync ping waiting for seq=5 before any ProfileUpdated arrives MUST NOT reply.
    host.send_from_ext(&Envelope::Ping(PingEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "ping_sync_profile_5_t0".to_owned(),
        timestamp_ms: SafeU64::new(1).unwrap(),
    }));

    // Ordinary ping sent afterwards MUST still reply immediately.
    host.send_from_ext(&Envelope::Ping(PingEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "ping_ordinary_1".to_owned(),
        timestamp_ms: SafeU64::new(2).unwrap(),
    }));
    match host.recv_at_ext().await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_ordinary_1"),
        other => panic!("expected immediate ordinary pong, got {other:?}"),
    }

    // 2. Emit ProfileUpdated seq=3 (< 5): satisfies seq=3 sync ping, NOT seq=5.
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(3),
        timestamp_ms: SafeU64::new(3).unwrap(),
        event: BridgeEvent::ProfileUpdated {
            profile_id: ProfileId::new("prof_test_1").unwrap(),
            profile_label: None,
            settings: agy_protocol::Settings::default(),
        },
    }));
    host.send_from_ext(&Envelope::Ping(PingEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "ping_sync_profile_3_t0".to_owned(),
        timestamp_ms: SafeU64::new(4).unwrap(),
    }));
    match host.recv_at_ext().await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_3_t0"),
        other => panic!("expected sync pong for seq=3, got {other:?}"),
    }

    // Confirm seq=5 pong is STILL held back while no ProfileUpdated(seq >= 5) arrived
    // using a FIFO ordinary sentinel ping (avoids leaking an orphaned blocking pipe read).
    host.send_from_ext(&Envelope::Ping(PingEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "ping_after_seq3".to_owned(),
        timestamp_ms: SafeU64::new(5).unwrap(),
    }));
    match host.recv_at_ext().await {
        Envelope::Pong(p) => assert_eq!(
            p.id, "ping_after_seq3",
            "ping_sync_profile_5_t0 must NOT receive a pong before ProfileUpdated(seq>=5)"
        ),
        other => panic!("expected ordinary sentinel pong ping_after_seq3, got {other:?}"),
    }

    // 3. Emit ProfileUpdated seq=5 -> releases the held pong.
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(5),
        timestamp_ms: SafeU64::new(5).unwrap(),
        event: BridgeEvent::ProfileUpdated {
            profile_id: ProfileId::new("prof_test_1").unwrap(),
            profile_label: None,
            settings: agy_protocol::Settings::default(),
        },
    }));
    match host.recv_at_ext().await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_5_t0"),
        other => panic!("expected held sync pong once seq=5 applied, got {other:?}"),
    }

    host.finish().await;
}

#[tokio::test]
async fn async_canonicalize_gates_sync_pong_and_ignores_stale_out_of_order_update() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use std::sync::atomic::{AtomicBool, Ordering};

    let rt_dir = TempDir::new("canon-rt");
    let root_a = TempDir::new("canon-a");
    let root_b = TempDir::new("canon-b");
    let file_a = root_a.0.join("a.txt");
    let file_b = root_b.0.join("b.txt");
    std::fs::write(&file_a, b"aaa").unwrap();
    std::fs::write(&file_b, b"bbb").unwrap();

    let root_a_str = root_a.0.to_string_lossy().into_owned();
    let root_b_str = root_b.0.to_string_lossy().into_owned();
    let root_a_match = root_a_str.clone();

    let (seq1_entered_tx, seq1_entered_rx) = oneshot::channel::<()>();
    let seq1_entered_tx = Arc::new(Mutex::new(Some(seq1_entered_tx)));
    let (seq1_release_tx, seq1_release_rx) = std::sync::mpsc::channel::<()>();
    let seq1_release_rx = Arc::new(Mutex::new(seq1_release_rx));
    let seq1_finished = Arc::new(AtomicBool::new(false));
    let seq1_finished_hook = Arc::clone(&seq1_finished);

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_a_match) {
                if let Some(tx) = seq1_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq1_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(3));
                let out = canonicalize_allowed_roots(raw);
                seq1_finished_hook.store(true, Ordering::SeqCst);
                Ok(out)
            } else {
                Ok(canonicalize_allowed_roots(raw))
            }
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (mut host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "1234567890abcdef",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_canon").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_canon").unwrap(),
            client_session_id: "sess-canon".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    let send_ext = |tx: &mut PipeWriter, env: &Envelope| {
        write_frame(tx, env, MAX_EXT_TO_NATIVE_BYTES).unwrap();
    };
    let read_ext = |rx: &mut PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };

    // 1. Send ProfileUpdated(seq=1, root_a) which blocks in spawn_blocking.
    send_ext(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(10).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
    );
    tokio::time::timeout(Duration::from_secs(2), seq1_entered_rx)
        .await
        .unwrap()
        .unwrap();

    // Send sync ping for seq=1 and an ordinary ping.
    send_ext(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(11).unwrap(),
        }),
    );
    send_ext(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_alive_during_block".to_owned(),
            timestamp_ms: SafeU64::new(12).unwrap(),
        }),
    );
    // Ordinary ping replies while seq=1 is STILL blocked!
    match read_ext(&mut host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_alive_during_block"),
        other => panic!("expected ordinary pong while canonicalizing, got {other:?}"),
    }
    assert!(
        !seq1_finished.load(Ordering::SeqCst),
        "seq=1 must still be blocked"
    );

    // 2. Send newer ProfileUpdated(seq=2, root_b) which finishes immediately.
    send_ext(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(2),
            timestamp_ms: SafeU64::new(13).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_b_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
    );
    send_ext(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_2_0".to_owned(),
            timestamp_ms: SafeU64::new(14).unwrap(),
        }),
    );

    let mut seen_pongs = Vec::new();
    for _ in 0..2 {
        match read_ext(&mut host_rx).await {
            Envelope::Pong(p) => seen_pongs.push(p.id),
            other => panic!("expected sync pong, got {other:?}"),
        }
    }
    seen_pongs.sort();
    assert_eq!(
        seen_pongs,
        vec![
            "ping_sync_profile_1_0".to_owned(),
            "ping_sync_profile_2_0".to_owned()
        ]
    );

    // 3. Now release stale seq=1 (root_a) so it completes AFTER seq=2 (root_b).
    let _ = seq1_release_tx.send(());
    let wait_done = Instant::now() + Duration::from_secs(2);
    while !seq1_finished.load(Ordering::SeqCst) && Instant::now() < wait_done {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(seq1_finished.load(Ordering::SeqCst));
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Confirm root_b is STILL active and root_a did NOT overwrite it.
    let canon_b = std::fs::canonicalize(&root_b.0).unwrap();
    let canon_a = std::fs::canonicalize(&root_a.0).unwrap();
    {
        let guard = store.lock().unwrap();
        assert_eq!(guard.allowed_roots(), std::slice::from_ref(&canon_b));
        assert!(!guard.allowed_roots().contains(&canon_a));
    }

    // Drain the two sanitized ProfileUpdated events on client_stream and verify staging.
    for _ in 0..2 {
        let _ = tokio::time::timeout(
            Duration::from_secs(1),
            read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    }
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-check-a".to_owned(),
            client_session_id: "sess-canon".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => match resp.body {
            StageFilesBody::Error { error } => assert_eq!(error.code, ErrorCode::FileAccessDenied),
            other => panic!("expected root_a denied, got {other:?}"),
        },
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }

    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-check-b".to_owned(),
            client_session_id: "sess-canon".to_owned(),
            source_paths: vec![file_b.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected StageFilesResponse Ok for root_b, got {other:?}"),
    }

    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn cancel_queued_and_active_stage_files_request_rolls_back_quota_and_files() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{
        StageWorkItem, StagingRootGuard, StagingStore, run_stage_files_blocking,
    };

    let rt_dir = TempDir::new("cancel-rt");
    let src_dir = TempDir::new("cancel-src");
    let src_file = src_dir.0.join("cancel-me.txt");
    std::fs::write(&src_file, b"bytes to roll back").unwrap();

    let (worker_entered_tx, worker_entered_rx) = oneshot::channel::<()>();
    let worker_entered_tx = Arc::new(Mutex::new(Some(worker_entered_tx)));
    let (worker_release_tx, worker_release_rx) = std::sync::mpsc::channel::<()>();
    let worker_release_rx = Arc::new(Mutex::new(worker_release_rx));
    let (worker_finished_tx, worker_finished_rx) = oneshot::channel::<()>();
    let worker_finished_tx = Arc::new(Mutex::new(Some(worker_finished_tx)));

    let hooks = BrokerHooks {
        stage_worker: Arc::new(move |mut item: StageWorkItem| {
            if let Some(tx) = worker_entered_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = worker_release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(3));
            // Simulate the worst-case race: worker commits with an uncancelled token
            // right as client cancel arrives, proving `handle_stage_completion` rolls it back.
            item.cancel = tokio_util::sync::CancellationToken::new();
            let res = run_stage_files_blocking(item);
            if let Some(tx) = worker_finished_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            res
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "abcdef1234567890",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let staging_root_path = staging_guard.root_dir().to_path_buf();
    let store = Arc::new(Mutex::new(StagingStore::new(staging_root_path.clone())));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_cancel").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_cancel_stg").unwrap(),
            client_session_id: "sess-cancel-stg".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    // 1. Queued StageFilesRequest before initial ProfileUpdated -> Cancel returns Cancelled.
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-queued".to_owned(),
            client_session_id: "sess-cancel-stg".to_owned(),
            source_paths: vec![src_file.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "stg-queued".to_owned(),
            client_session_id: "sess-cancel-stg".to_owned(),
            reason: Some("user_abort".to_owned()),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-queued");
            match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::Cancelled);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected Cancelled for queued stage, got {other:?}"),
            }
        }
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }

    // Apply initial ProfileUpdated and sync via ping_sync_profile_1_0.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![src_dir.0.to_string_lossy().into_owned()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    let _pong: Envelope = tokio::task::spawn_blocking(move || {
        let mut r = PipeReader(host_rx.0.clone());
        read_frame(&mut r, MAX_NATIVE_TO_EXT_BYTES)
            .unwrap()
            .unwrap()
    })
    .await
    .unwrap();
    // Drain sanitized ProfileUpdated event from client stream.
    let _ev = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // 2. Active StageFilesRequest -> Cancel while blocking worker is in flight.
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-active".to_owned(),
            client_session_id: "sess-cancel-stg".to_owned(),
            source_paths: vec![src_file.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), worker_entered_rx)
        .await
        .unwrap()
        .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "stg-active".to_owned(),
            client_session_id: "sess-cancel-stg".to_owned(),
            reason: Some("user_abort".to_owned()),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-active");
            match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::Cancelled);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected Cancelled for active stage, got {other:?}"),
            }
        }
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }

    // Release the worker (which commits entries under the race simulation) and verify
    // `handle_stage_completion` rolls back both quota and staged files on disk.
    let _ = worker_release_tx.send(());
    tokio::time::timeout(Duration::from_secs(2), worker_finished_rx)
        .await
        .unwrap()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline {
        if store.lock().unwrap().global_usage() == (0, 0) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        store.lock().unwrap().global_usage(),
        (0, 0),
        "cancelled active stage must roll back quota to zero"
    );
    let subdirs: Vec<_> = std::fs::read_dir(&staging_root_path)
        .unwrap()
        .flatten()
        .filter(|e| e.path().is_dir())
        .collect();
    assert!(
        subdirs.is_empty(),
        "cancelled active stage must leave no staged subdirectories on disk: {subdirs:?}"
    );

    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn blocking_staging_worker_past_shutdown_budget_finishes_before_cleanup() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore};
    use std::sync::atomic::{AtomicBool, Ordering};

    let rt_dir = TempDir::new("quiesce-rt");
    let src_dir = TempDir::new("quiesce-src");
    let src_file = src_dir.0.join("slow.bin");
    std::fs::write(&src_file, b"slow").unwrap();

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "fedcba0987654321",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let staging_root_path = staging_guard.root_dir().to_path_buf();
    let root_for_worker = staging_root_path.clone();

    let (worker_started_tx, worker_started_rx) = oneshot::channel::<()>();
    let worker_started_tx = Arc::new(Mutex::new(Some(worker_started_tx)));
    let (worker_release_tx, worker_release_rx) = std::sync::mpsc::channel::<()>();
    let worker_release_rx = Arc::new(Mutex::new(worker_release_rx));
    let root_existed_at_exit = Arc::new(AtomicBool::new(false));
    let root_existed_flag = Arc::clone(&root_existed_at_exit);

    let hooks = BrokerHooks {
        stage_worker: Arc::new(move |_item| {
            if let Some(tx) = worker_started_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = worker_release_rx
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(3));
            root_existed_flag.store(root_for_worker.exists(), Ordering::SeqCst);
            Err(ProtocolError::new(
                ErrorCode::Cancelled,
                "finished after shutdown",
                false,
                Outcome::NotStarted,
            ))
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let store = Arc::new(Mutex::new(StagingStore::new(staging_root_path.clone())));
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig {
        drain_notify_ms: 50,
        shutdown_budget_ms: 100,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_quiesce").unwrap();
    let prof_for_loop = prof.clone();

    let mut broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_q").unwrap(),
            client_session_id: "sess-q".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    // Send ProfileUpdated and StageFilesRequest so worker starts and blocks.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![src_dir.0.to_string_lossy().into_owned()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-slow".to_owned(),
            client_session_id: "sess-q".to_owned(),
            source_paths: vec![src_file.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();

    tokio::time::timeout(Duration::from_secs(2), worker_started_rx)
        .await
        .unwrap()
        .unwrap();

    // Trigger shutdown via EOF while the worker is held past `shutdown_budget_ms` (100 ms).
    ext_inner.close();
    let still_waiting = tokio::time::timeout(Duration::from_millis(220), &mut broker_task).await;
    assert!(
        still_waiting.is_err(),
        "broker must NOT return before blocking staging worker exits even past shutdown_budget_ms"
    );
    assert!(
        staging_root_path.exists(),
        "staging root must still exist while blocking worker is running"
    );

    // Release worker; now broker returns and cleanup removes staging root safely.
    let _ = worker_release_tx.send(());
    tokio::time::timeout(Duration::from_secs(2), broker_task)
        .await
        .unwrap()
        .unwrap();
    assert!(
        root_existed_at_exit.load(Ordering::SeqCst),
        "staging root must still exist until after blocking worker exited"
    );
    staging_guard.cleanup_now();
    assert!(
        !staging_root_path.exists(),
        "staging root must be deleted after worker quiescence"
    );
    drop(host_rx);
}

// ---------------------------------------------------------------------------
// M4 R3 regression tests: runtime policy update gating, latest-seq fencing,
// panic fail-closed clearing, and per-root canonicalization timeout.
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stage_and_upload_from_revoked_root_wait_during_canonicalization_and_fail_closed() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use agy_protocol::UploadFilesInput;

    let rt_dir = TempDir::new("r3-gate-rt");
    let root_a = TempDir::new("r3-gate-a");
    let root_b = TempDir::new("r3-gate-b");
    let file_a = root_a.0.join("secret-a.txt");
    let file_b = root_b.0.join("allowed-b.txt");
    std::fs::write(&file_a, b"secret-a").unwrap();
    std::fs::write(&file_b, b"allowed-b").unwrap();

    let root_a_str = root_a.0.to_string_lossy().into_owned();
    let root_b_str = root_b.0.to_string_lossy().into_owned();
    let root_b_match = root_b_str.clone();

    let (seq2_entered_tx, seq2_entered_rx) = oneshot::channel::<()>();
    let seq2_entered_tx = Arc::new(Mutex::new(Some(seq2_entered_tx)));
    let (seq2_release_tx, seq2_release_rx) = std::sync::mpsc::channel::<()>();
    let seq2_release_rx = Arc::new(Mutex::new(seq2_release_rx));

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_b_match) {
                if let Some(tx) = seq2_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq2_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            Ok(canonicalize_allowed_roots(raw))
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "1122334455667788",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r3_gate").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(32 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r3_gate").unwrap(),
            client_session_id: "sess-r3-gate".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();
    // Synchronize until broker has inserted the client before emitting ProfileUpdated.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-gate".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-gate"),
        other => panic!("expected ping-ready-gate pong, got {other:?}"),
    }

    // 1. Apply initial ProfileUpdated(seq=1, [root_a]) and confirm staging succeeds.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    let _ev1 = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-initial-a".to_owned(),
            client_session_id: "sess-r3-gate".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    let staged_a_id = match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => match resp.body {
            StageFilesBody::Ok { mut staged } => staged.pop().unwrap().staging_id,
            other => panic!("expected initial stage of file_a to succeed, got {other:?}"),
        },
        other => panic!("expected StageFilesResponse, got {other:?}"),
    };

    // 2. Send ProfileUpdated(seq=2, [root_b]) revoking root_a; hold canonicalization open.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(2),
            timestamp_ms: SafeU64::new(2).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_b_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), seq2_entered_rx)
        .await
        .unwrap()
        .unwrap();
    // Drain sanitized ProfileUpdated(seq=2).
    let _ev2 = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // 3. While seq=2 canonicalization is held open, send BOTH a StageFilesRequest
    //    and a BrowserUploadFiles request referencing revoked root_a, followed by a Ping.
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-revoked-a".to_owned(),
            client_session_id: "sess-r3-gate".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "upload-revoked-a".to_owned(),
            client_session_id: "sess-r3-gate".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(SessionHandle::new("sess_r3_gate").unwrap()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 1,
                target: RefTarget::Ref {
                    element_ref: ElementRef::from_index(1).unwrap(),
                    frame_id: None,
                    expected_attachment_generation: AttachmentGeneration::from_u64(1),
                    expected_document_generation: None,
                },
                staging_ids: vec![staged_a_id],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(30_000).unwrap(),
            approval_continuation: None,
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-during-seq2".to_owned(),
            timestamp_ms: SafeU64::new(3).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();

    // The ping MUST arrive BEFORE either stg-revoked-a or upload-revoked-a, proving both
    // are held behind the in-flight policy update barrier and not executed against root_a.
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-during-seq2"),
        other => panic!("expected ping-during-seq2 before held stage/upload, got {other:?}"),
    }

    // 4. Release seq=2 ([root_b]); both held requests must now fail closed (never succeed
    //    under revoked root_a, and no UploadDispatch may reach the extension).
    let _ = seq2_release_tx.send(());

    let mut saw_stage_denied = false;
    let mut saw_upload_denied = false;
    for _ in 0..2 {
        match tokio::time::timeout(
            Duration::from_secs(2),
            read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap()
        {
            Envelope::StageFilesResponse(resp) if resp.id == "stg-revoked-a" => match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::FileAccessDenied);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    saw_stage_denied = true;
                }
                other => {
                    panic!("revoked root staging must fail with FILE_ACCESS_DENIED, got {other:?}")
                }
            },
            Envelope::Response(resp) if resp.id == "upload-revoked-a" => match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    assert!(
                        matches!(
                            error.code,
                            ErrorCode::FileAccessDenied | ErrorCode::FileNotFound
                        ),
                        "unexpected upload error code: {:?}",
                        error.code
                    );
                    saw_upload_denied = true;
                }
                other => panic!("revoked root upload must fail closed, got {other:?}"),
            },
            other => panic!("unexpected envelope after seq=2 release: {other:?}"),
        }
    }
    assert!(
        saw_stage_denied,
        "expected FILE_ACCESS_DENIED for stg-revoked-a"
    );
    assert!(saw_upload_denied, "expected error for upload-revoked-a");

    // 5. Staging from newly active root_b must succeed.
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-allowed-b".to_owned(),
            client_session_id: "sess-r3-gate".to_owned(),
            source_paths: vec![file_b.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-allowed-b");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok staging response for root_b, got {other:?}"),
    }

    // Confirm extension never received any UploadDispatch.
    ext_inner.close();
    let _ = broker_task.await.unwrap();
    let mut rx_check = PipeReader(host_rx.0.clone());
    let maybe_ext_frame =
        read_frame::<_, Envelope>(&mut rx_check, MAX_NATIVE_TO_EXT_BYTES).unwrap();
    assert!(
        maybe_ext_frame.is_none(),
        "extension must not receive UploadDispatch for revoked root, got {maybe_ext_frame:?}"
    );
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn inverse_ordering_and_canonicalization_panic_clear_roots_and_fail_closed() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};

    let rt_dir = TempDir::new("r3-panic-rt");
    let root_a = TempDir::new("r3-panic-a");
    let root_b = TempDir::new("r3-panic-b");
    let root_c = TempDir::new("r3-panic-c");
    let root_d = TempDir::new("r3-panic-d");
    let file_a = root_a.0.join("a.txt");
    let file_b = root_b.0.join("b.txt");
    std::fs::write(&file_a, b"aaa").unwrap();
    std::fs::write(&file_b, b"bbb").unwrap();

    let root_a_str = root_a.0.to_string_lossy().into_owned();
    let root_b_str = root_b.0.to_string_lossy().into_owned();
    let root_c_str = root_c.0.to_string_lossy().into_owned();
    let root_d_str = root_d.0.to_string_lossy().into_owned();
    let canon_b = std::fs::canonicalize(&root_b.0).unwrap();
    let canon_c = std::fs::canonicalize(&root_c.0).unwrap();

    let root_b_match = root_b_str.clone();
    let root_c_match = root_c_str.clone();
    let root_d_match = root_d_str.clone();
    let (gate_entered_tx, gate_entered_rx) = oneshot::channel::<()>();
    let gate_entered_tx = Arc::new(Mutex::new(Some(gate_entered_tx)));
    let (seq2_release_tx, seq2_release_rx) = std::sync::mpsc::channel::<()>();
    let seq2_release_rx = Arc::new(Mutex::new(seq2_release_rx));
    let (seq4_entered_tx, seq4_entered_rx) = oneshot::channel::<()>();
    let seq4_entered_tx = Arc::new(Mutex::new(Some(seq4_entered_tx)));
    let (seq4_release_tx, seq4_release_rx) = std::sync::mpsc::channel::<()>();
    let seq4_release_rx = Arc::new(Mutex::new(seq4_release_rx));
    let seq3_panicked = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let seq3_panicked_hook = Arc::clone(&seq3_panicked);

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_b_match) {
                // Hold seq=2 (root_b) open until released after seq=3 panics.
                if let Some(tx) = gate_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq2_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
                Ok(canonicalize_allowed_roots(raw))
            } else if raw.iter().any(|r| r == &root_d_match) {
                // Stale panic (seq=4) held until newer seq=5 (root_c) succeeds.
                if let Some(tx) = seq4_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq4_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
                panic!("simulated stale canonicalizer panic");
            } else if raw.iter().any(|r| r == &root_c_match)
                && !seq3_panicked_hook.swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                // First root_c (seq=3) panics; second root_c (seq=5) succeeds.
                panic!("simulated canonicalizer panic for latest seq");
            } else {
                Ok(canonicalize_allowed_roots(raw))
            }
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "2233445566778899",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r3_panic").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(32 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r3_panic").unwrap(),
            client_session_id: "sess-r3-panic".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();
    // Synchronize until broker has inserted the client before emitting ProfileUpdated.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-panic".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-panic"),
        other => panic!("expected ping-ready-panic pong, got {other:?}"),
    }

    let read_ext = |rx: &PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };

    // 1. Apply seq=1 ([root_a]) successfully.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str.clone()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_1_0"),
        other => panic!("expected pong for seq=1, got {other:?}"),
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    assert_eq!(store.lock().unwrap().allowed_roots().len(), 1);

    // 2. Send seq=2 ([root_b]) held open on gate.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(2),
            timestamp_ms: SafeU64::new(3).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_b_str.clone()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), gate_entered_rx)
        .await
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();

    // 3. Send seq=3 ([root_c]) which panics immediately -> MUST clear allowed_roots (fail closed)
    //    and release pending stage request + sync pong for seq=3.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(3),
            timestamp_ms: SafeU64::new(4).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_c_str.clone()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_3_0".to_owned(),
            timestamp_ms: SafeU64::new(5).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_3_0"),
        other => panic!("expected pong after seq=3 panic fail-closed, got {other:?}"),
    }
    let _ = tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    assert!(
        store.lock().unwrap().allowed_roots().is_empty(),
        "canonicalization panic on latest seq must clear allowed_roots"
    );

    // 4. Release stale seq=2 ([root_b]) -> MUST be ignored and NOT restore root_b.
    let _ = seq2_release_tx.send(());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        store.lock().unwrap().allowed_roots().is_empty(),
        "stale seq=2 completion must NOT resurrect root_b after seq=3 panic"
    );
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-after-panic".to_owned(),
            client_session_id: "sess-r3-panic".to_owned(),
            source_paths: vec![file_b.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::StageFilesResponse(resp) => match resp.body {
            StageFilesBody::Error { error } => assert_eq!(error.code, ErrorCode::FileAccessDenied),
            other => panic!("expected FILE_ACCESS_DENIED after panic fail-closed, got {other:?}"),
        },
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }

    // 5. Inverse ordering: stale seq=4 (root_d) panics AFTER newer seq=5 ([root_c]) applies ->
    //    stale panic MUST be ignored, keeping [root_c] intact.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(4),
            timestamp_ms: SafeU64::new(6).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_d_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), seq4_entered_rx)
        .await
        .unwrap()
        .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(5),
            timestamp_ms: SafeU64::new(7).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_c_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_5_0".to_owned(),
            timestamp_ms: SafeU64::new(8).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_5_0"),
        other => panic!("expected pong for seq=5, got {other:?}"),
    }
    assert_eq!(
        store.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_c)
    );
    let _ = seq4_release_tx.send(());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        store.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_c),
        "stale panic on seq=4 must NOT clear roots established by seq=5"
    );

    // 6. Stale Ok finishing FIRST while a newer seq is STILL held open MUST be fenced out.
    let (seq6_entered_tx, seq6_entered_rx) = oneshot::channel::<()>();
    let seq6_entered_tx = Arc::new(Mutex::new(Some(seq6_entered_tx)));
    let (seq6_release_tx, seq6_release_rx) = std::sync::mpsc::channel::<()>();
    let seq6_release_rx = Arc::new(Mutex::new(seq6_release_rx));
    let (seq7_entered_tx, seq7_entered_rx) = oneshot::channel::<()>();
    let seq7_entered_tx = Arc::new(Mutex::new(Some(seq7_entered_tx)));
    let (seq7_release_tx, seq7_release_rx) = std::sync::mpsc::channel::<()>();
    let seq7_release_rx = Arc::new(Mutex::new(seq7_release_rx));

    // Close the first broker and spin up a tiny second broker run with a dedicated two-gate hook
    // to assert that seq=6 finishing BEFORE seq=7 does NOT apply root_a or unblock staging.
    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();

    let root_a_match = root_a_str.clone();
    let root_b_for_s7 = TempDir::new("r3-inv-b");
    let root_b_s7_str = root_b_for_s7.0.to_string_lossy().into_owned();
    let canon_b_s7 = std::fs::canonicalize(&root_b_for_s7.0).unwrap();
    let hooks2 = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_a_match) {
                if let Some(tx) = seq6_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq6_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            } else {
                if let Some(tx) = seq7_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = seq7_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            Ok(canonicalize_allowed_roots(raw))
        }),
        ..BrokerHooks::default()
    };
    let (ext_rx2, mut ext_tx2, ext_inner2) = pipe_pair();
    let (host_rx2, host_tx2, _host_inner2) = pipe_pair();
    let (nmh_rx2, _ctrl2, _rthread2) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx2);
    let (nmh_writer2, _wthread2) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx2);
    let mut staging_guard2 = StagingRootGuard::create(
        &rt_dir.0,
        "445566778899aabb",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store2 = Arc::new(Mutex::new(StagingStore::new(
        staging_guard2.root_dir().to_path_buf(),
    )));
    let store2_loop = Arc::clone(&store2);
    let channels2 = agy_native_host::broker::create_broker_ingress(500);
    let ingress2 = channels2.ingress.clone();
    let prof2 = ProfileId::new("prof_r3_inv2").unwrap();
    let prof2_loop = prof2.clone();
    let cfg2 = NativeHostConfig::default();
    let hg2 = HostGeneration::from_u64(1);
    let broker_task2 = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &cfg2,
            &hg2,
            &prof2_loop,
            nmh_rx2,
            nmh_writer2,
            channels2,
            Some(store2_loop),
            hooks2,
            || {},
            |_| {},
        )
        .await
    });
    let (bs2, mut cs2) = tokio::io::duplex(16 * 1024);
    ingress2
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r3_inv2").unwrap(),
            client_session_id: "sess-r3-inv2".to_owned(),
            stream: bs2,
        })
        .await
        .unwrap();
    // Synchronize until broker has inserted the client before emitting ProfileUpdated.
    write_frame_async(
        &mut cs2,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-inv2".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut cs2, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-inv2"),
        other => panic!("expected ping-ready-inv2 pong, got {other:?}"),
    }

    write_frame(
        &mut ext_tx2,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(6),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof2.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), seq6_entered_rx)
        .await
        .unwrap()
        .unwrap();
    write_frame(
        &mut ext_tx2,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(7),
            timestamp_ms: SafeU64::new(2).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof2,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_b_s7_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), seq7_entered_rx)
        .await
        .unwrap()
        .unwrap();
    let _ = read_frame_async::<_, Envelope>(&mut cs2, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    let _ = read_frame_async::<_, Envelope>(&mut cs2, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // Queue a StageFilesRequest for root_a, then release stale seq=6 BEFORE seq=7.
    write_frame_async(
        &mut cs2,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-fenced-seq6".to_owned(),
            client_session_id: "sess-r3-inv2".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    let _ = seq6_release_tx.send(());
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(
        store2.lock().unwrap().allowed_roots().is_empty(),
        "stale seq=6 completing while seq=7 is pending must be ignored"
    );

    // Release seq=7 -> applies root_b and denies stg-fenced-seq6 (file_a).
    let _ = seq7_release_tx.send(());
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut cs2, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-fenced-seq6");
            match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::FileAccessDenied);
                }
                other => panic!("expected FILE_ACCESS_DENIED for file_a, got {other:?}"),
            }
        }
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }
    assert_eq!(
        store2.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_b_s7)
    );
    let _ = (canon_b, host_rx2);

    ext_inner2.close();
    let _ = broker_task2.await.unwrap();
    staging_guard2.cleanup_now();
}

#[tokio::test]
async fn slow_hanging_single_root_times_out_individually_without_stalling_sync_pong() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{
        BrokerHooks, PER_ROOT_CANONICALIZE_TIMEOUT, canonicalize_roots_with_per_root_timeout,
        run_broker_loop_with_staging_and_hooks,
    };
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use std::sync::atomic::{AtomicBool, Ordering};

    let rt_dir = TempDir::new("r3-slow-rt");
    let good_root = TempDir::new("r3-slow-good");
    let good_file = good_root.0.join("good.txt");
    std::fs::write(&good_file, b"ok").unwrap();

    let good_root_str = good_root.0.to_string_lossy().into_owned();
    let hanging_root_str = r"\\unreachable.invalid\share\hang".to_owned();
    let hanging_match = hanging_root_str.clone();
    let canon_good = std::fs::canonicalize(&good_root.0).unwrap();

    let (hang_release_tx, hang_release_rx) = std::sync::mpsc::channel::<()>();
    let hang_release_rx = Arc::new(Mutex::new(hang_release_rx));
    let hang_finished = Arc::new(AtomicBool::new(false));
    let hang_finished_hook = Arc::clone(&hang_finished);

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            let hanging_match = hanging_match.clone();
            let hang_release_rx = Arc::clone(&hang_release_rx);
            let hang_finished_hook = Arc::clone(&hang_finished_hook);
            canonicalize_roots_with_per_root_timeout(
                raw,
                PER_ROOT_CANONICALIZE_TIMEOUT,
                move |single| {
                    if single.iter().any(|r| r == &hanging_match) {
                        // Simulate a network/UNC share hanging well past the 5 s sync timeout.
                        let _ = hang_release_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(10));
                        hang_finished_hook.store(true, Ordering::SeqCst);
                        Vec::new()
                    } else {
                        canonicalize_allowed_roots(single)
                    }
                },
            )
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "33445566778899aa",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r3_slow").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r3_slow").unwrap(),
            client_session_id: "sess-r3-slow".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();
    // Synchronize until broker has inserted the client before emitting ProfileUpdated.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-slow".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-slow"),
        other => panic!("expected ping-ready-slow pong, got {other:?}"),
    }

    let started = Instant::now();
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![hanging_root_str, good_root_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();

    // Sync Pong must arrive well before the 5 s extension timeout despite the hanging root.
    let pong: Envelope = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::task::spawn_blocking(move || {
            let mut r = PipeReader(host_rx.0.clone());
            read_frame(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                .unwrap()
                .unwrap()
        }),
    )
    .await
    .expect("sync pong stalled by hanging root")
    .unwrap();
    let elapsed = started.elapsed();
    match pong {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_1_0"),
        other => panic!("expected sync pong, got {other:?}"),
    }
    assert!(
        elapsed < Duration::from_secs(3),
        "sync pong took too long: {elapsed:?}"
    );
    assert!(
        !hang_finished.load(Ordering::SeqCst),
        "hanging root should have been skipped on per-root timeout while still blocked"
    );
    assert_eq!(
        store.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_good),
        "valid root must survive while hanging root is skipped"
    );

    // Drain sanitized ProfileUpdated and verify staging from good_root succeeds.
    let _ev = tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-good-after-slow".to_owned(),
            client_session_id: "sess-r3-slow".to_owned(),
            source_paths: vec![good_file.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-good-after-slow");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok staging response for good_root, got {other:?}"),
    }

    // Release the detached hanging thread so the test leaves no lingering thread behind.
    let _ = hang_release_tx.send(());
    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn six_plus_slow_roots_canonicalize_in_parallel_under_aggregate_deadline() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{
        AGGREGATE_CANONICALIZE_TIMEOUT, BrokerHooks, PER_ROOT_CANONICALIZE_TIMEOUT,
        canonicalize_roots_with_timeouts, run_broker_loop_with_staging_and_hooks,
    };
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use std::sync::atomic::{AtomicBool, Ordering};

    // 1. Unit check: aggregate deadline clamps per-root timeout and preserves valid roots.
    let good_unit = TempDir::new("r4-agg-unit");
    let canon_unit = std::fs::canonicalize(&good_unit.0).unwrap();
    let unit_roots = vec![
        r"\\slow-a.invalid\share\1".to_owned(),
        r"\\slow-b.invalid\share\2".to_owned(),
        good_unit.0.to_string_lossy().into_owned(),
    ];
    let (unit_release_tx, unit_release_rx) = std::sync::mpsc::channel::<()>();
    let unit_release_rx = Arc::new(Mutex::new(unit_release_rx));
    let unit_start = Instant::now();
    let unit_res = canonicalize_roots_with_timeouts(
        &unit_roots,
        Duration::from_secs(5),
        Duration::from_millis(250),
        {
            let unit_release_rx = Arc::clone(&unit_release_rx);
            move |single| {
                if single[0].starts_with(r"\\slow-") {
                    let _ = unit_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    Vec::new()
                } else {
                    canonicalize_allowed_roots(single)
                }
            }
        },
    )
    .expect("timeouts should skip slow roots, not fail closed");
    let unit_elapsed = unit_start.elapsed();
    let _ = unit_release_tx.send(());
    assert_eq!(unit_res, vec![canon_unit]);
    assert!(
        unit_elapsed < Duration::from_secs(1),
        "aggregate timeout should clamp slow roots promptly, took {unit_elapsed:?}"
    );

    // 2. End-to-end broker check: 7 slow/unreachable roots + 1 valid root resolve well under 5 s
    //    without stalling the settings-sync Pong.
    let rt_dir = TempDir::new("r4-6slow-rt");
    let good_root = TempDir::new("r4-6slow-good");
    let good_root_str = good_root.0.to_string_lossy().into_owned();
    let canon_good = std::fs::canonicalize(&good_root.0).unwrap();

    let mut raw_roots: Vec<String> = (0..7)
        .map(|i| format!(r"\\unreachable-{i}.invalid\share\hang"))
        .collect();
    raw_roots.push(good_root_str);

    let (hang_release_tx, hang_release_rx) = std::sync::mpsc::channel::<()>();
    let hang_release_rx = Arc::new(Mutex::new(hang_release_rx));
    let any_hang_finished = Arc::new(AtomicBool::new(false));
    let any_hang_finished_hook = Arc::clone(&any_hang_finished);

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            let hang_release_rx = Arc::clone(&hang_release_rx);
            let any_hang_finished_hook = Arc::clone(&any_hang_finished_hook);
            canonicalize_roots_with_timeouts(
                raw,
                PER_ROOT_CANONICALIZE_TIMEOUT,
                AGGREGATE_CANONICALIZE_TIMEOUT,
                move |single| {
                    if single[0].starts_with(r"\\unreachable-") {
                        let _ = hang_release_rx
                            .lock()
                            .unwrap()
                            .recv_timeout(Duration::from_secs(10));
                        any_hang_finished_hook.store(true, Ordering::SeqCst);
                        Vec::new()
                    } else {
                        canonicalize_allowed_roots(single)
                    }
                },
            )
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "5566778899aabbcc",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress::<tokio::io::DuplexStream>(500);
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r4_6slow").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let started = Instant::now();
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: raw_roots,
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();

    let pong: Envelope = tokio::time::timeout(
        Duration::from_secs(4),
        tokio::task::spawn_blocking(move || {
            let mut r = PipeReader(host_rx.0.clone());
            read_frame(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                .unwrap()
                .unwrap()
        }),
    )
    .await
    .expect("sync pong stalled with 7 slow roots")
    .unwrap();
    let elapsed = started.elapsed();
    match pong {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_1_0"),
        other => panic!("expected sync pong, got {other:?}"),
    }
    assert!(
        elapsed < Duration::from_secs(3),
        "7 slow roots must finish in parallel well under 5 s, took {elapsed:?}"
    );
    assert!(
        !any_hang_finished.load(Ordering::SeqCst),
        "slow roots should still be blocked when skipped"
    );
    assert_eq!(
        store.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_good),
        "valid root must survive when 7 slow roots time out"
    );

    let _ = hang_release_tx.send(());
    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn helper_thread_panic_inside_canonicalizer_fails_whole_profile_closed() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{
        AGGREGATE_CANONICALIZE_TIMEOUT, BrokerHooks, PER_ROOT_CANONICALIZE_TIMEOUT,
        canonicalize_roots_with_timeouts, run_broker_loop_with_staging_and_hooks,
    };
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};

    let rt_dir = TempDir::new("r4-hp-rt");
    let good_root = TempDir::new("r4-hp-good");
    let bad_root = TempDir::new("r4-hp-bad");
    let good_file = good_root.0.join("good.txt");
    std::fs::write(&good_file, b"ok").unwrap();

    let good_root_str = good_root.0.to_string_lossy().into_owned();
    let bad_root_str = bad_root.0.to_string_lossy().into_owned();
    let bad_match = bad_root_str.clone();
    let canon_good = std::fs::canonicalize(&good_root.0).unwrap();

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            let bad_match = bad_match.clone();
            canonicalize_roots_with_timeouts(
                raw,
                PER_ROOT_CANONICALIZE_TIMEOUT,
                AGGREGATE_CANONICALIZE_TIMEOUT,
                move |single| {
                    if single[0] == bad_match {
                        panic!("simulated inner helper-thread panic");
                    }
                    canonicalize_allowed_roots(single)
                },
            )
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "66778899aabbccdd",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r4_helper_panic").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r4_hp").unwrap(),
            client_session_id: "sess-r4-hp".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-hp".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-hp"),
        other => panic!("expected ping-ready-hp pong, got {other:?}"),
    }

    let read_ext = |rx: &PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };

    // 1. Establish [good_root] on seq=1.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![good_root_str.clone()],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_1_0"),
        other => panic!("expected seq=1 pong, got {other:?}"),
    }
    let _ = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        store.lock().unwrap().allowed_roots(),
        std::slice::from_ref(&canon_good)
    );

    // 2. seq=2 contains [good_root, bad_root] where bad_root panics inside its helper thread.
    //    MUST fail closed and clear allowed_roots (NOT keep good_root!).
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(2),
            timestamp_ms: SafeU64::new(3).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![good_root_str, bad_root_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_2_0".to_owned(),
            timestamp_ms: SafeU64::new(4).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_2_0"),
        other => panic!("expected seq=2 pong after helper panic, got {other:?}"),
    }
    let _ = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();
    assert!(
        store.lock().unwrap().allowed_roots().is_empty(),
        "inner helper-thread panic must fail closed and clear all allowed_roots"
    );

    // Staging from good_root must now be denied.
    write_frame_async(
        &mut client_stream,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-after-helper-panic".to_owned(),
            client_session_id: "sess-r4-hp".to_owned(),
            source_paths: vec![good_file.to_string_lossy().into_owned()],
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::StageFilesResponse(resp) => match resp.body {
            StageFilesBody::Error { error } => assert_eq!(error.code, ErrorCode::FileAccessDenied),
            other => panic!("expected FILE_ACCESS_DENIED after helper panic, got {other:?}"),
        },
        other => panic!("expected StageFilesResponse, got {other:?}"),
    }

    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn queued_upload_and_ordinary_request_ids_do_not_collide_in_either_order() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use agy_protocol::UploadFilesInput;

    let rt_dir = TempDir::new("r4-idcol-rt");
    let root_a = TempDir::new("r4-idcol-a");
    let root_a_str = root_a.0.to_string_lossy().into_owned();
    let root_a_match = root_a_str.clone();

    let (gate_entered_tx, gate_entered_rx) = oneshot::channel::<()>();
    let gate_entered_tx = Arc::new(Mutex::new(Some(gate_entered_tx)));
    let (gate_release_tx, gate_release_rx) = std::sync::mpsc::channel::<()>();
    let gate_release_rx = Arc::new(Mutex::new(gate_release_rx));

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_a_match) {
                if let Some(tx) = gate_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = gate_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            Ok(canonicalize_allowed_roots(raw))
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "778899aabbccddee",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r4_idcol").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(32 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r4_idcol").unwrap(),
            client_session_id: "sess-r4-idcol".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-idcol".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-idcol"),
        other => panic!("expected ping-ready-idcol pong, got {other:?}"),
    }

    let make_upload_req = |id: &str| {
        Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            client_session_id: "sess-r4-idcol".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(SessionHandle::new("sess_h_idcol").unwrap()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 1,
                target: RefTarget::Ref {
                    element_ref: ElementRef::from_index(1).unwrap(),
                    frame_id: None,
                    expected_attachment_generation: AttachmentGeneration::from_u64(1),
                    expected_document_generation: None,
                },
                staging_ids: vec![StagingId::new("stg_idcol_1").unwrap()],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(30_000).unwrap(),
            approval_continuation: None,
        })
    };

    let read_ext = |rx: &PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(2),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };

    // Hold initial ProfileUpdated open so uploads queue behind the policy barrier.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof.clone(),
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), gate_entered_rx)
        .await
        .unwrap()
        .unwrap();
    // Drain sanitized ProfileUpdated event.
    let _ = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // Order A: queued upload "col-a" first, then ordinary request "col-a" -> rejected.
    write_frame_async(
        &mut client_stream,
        &make_upload_req("col-a"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &status_request("col-a", "sess-r4-idcol", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "col-a");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    assert!(error.message.contains("duplicate"));
                }
                other => panic!("expected duplicate INVALID_PARAMS for col-a, got {other:?}"),
            }
        }
        other => panic!("expected Response for col-a collision, got {other:?}"),
    }

    // Cancelling "col-a" cancels ONLY the queued upload locally (does NOT forward cancel to ext).
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "col-a".to_owned(),
            client_session_id: "sess-r4-idcol".to_owned(),
            reason: Some("cancel_queued_upload".to_owned()),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "col-a");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::Cancelled);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    assert!(error.message.contains("policy update"));
                }
                other => panic!("expected Cancelled for queued upload col-a, got {other:?}"),
            }
        }
        other => panic!("expected Cancelled Response for col-a, got {other:?}"),
    }

    // After cancellation, "col-a" is released and can be reused by a new ordinary request.
    write_frame_async(
        &mut client_stream,
        &status_request("col-a", "sess-r4-idcol", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    let fwd_reused = match read_ext(&host_rx).await {
        Envelope::Request(req) => req,
        other => panic!(
            "expected forwarded reused col-a request (and NO spurious cancel), got {other:?}"
        ),
    };
    host_reply_ok_helper(&mut ext_tx, fwd_reused.id);
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "col-a");
            assert!(matches!(resp.body, ResponseBody::Ok { .. }));
        }
        other => panic!("expected Ok response for reused col-a, got {other:?}"),
    }

    // Order B: ordinary request "col-b" in flight first, then queued upload "col-b" -> rejected.
    write_frame_async(
        &mut client_stream,
        &status_request("col-b", "sess-r4-idcol", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    let fwd_b = match read_ext(&host_rx).await {
        Envelope::Request(req) => req,
        other => panic!("expected forwarded col-b request, got {other:?}"),
    };
    write_frame_async(
        &mut client_stream,
        &make_upload_req("col-b"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match tokio::time::timeout(
        Duration::from_secs(2),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
    {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "col-b");
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    assert!(error.message.contains("duplicate"));
                }
                other => {
                    panic!("expected duplicate INVALID_PARAMS for col-b upload, got {other:?}")
                }
            }
        }
        other => panic!("expected Response for col-b upload collision, got {other:?}"),
    }

    // Cancelling "col-b" forwards Cancel to the extension for the ordinary request's fwd_id.
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "col-b".to_owned(),
            client_session_id: "sess-r4-idcol".to_owned(),
            reason: Some("cancel_ordinary".to_owned()),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Cancel(cancel) => {
            assert_eq!(cancel.request_id, fwd_b.id);
            assert_eq!(cancel.reason.as_deref(), Some("cancel_ordinary"));
        }
        other => panic!("expected forwarded Cancel for ordinary col-b, got {other:?}"),
    }
    host_reply_ok_helper(&mut ext_tx, fwd_b.id);
    let _ = read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap();

    // Queue one more upload "col-drain", then shut down without releasing the policy gate.
    // Must receive exactly ONE IPC_DISCONNECTED response (not two from double-drain).
    write_frame_async(
        &mut client_stream,
        &make_upload_req("col-drain"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    // Ensure broker processed col-drain before closing stdin via a ping round-trip.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-before-drain".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .unwrap()
    {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-before-drain"),
        other => panic!("expected ping-before-drain pong, got {other:?}"),
    }

    ext_inner.close();
    let mut drain_errors = 0usize;
    while let Ok(Ok(Some(env))) = tokio::time::timeout(
        Duration::from_millis(500),
        read_frame_async::<_, Envelope>(&mut client_stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    {
        if let Envelope::Response(resp) = env
            && resp.id == "col-drain"
        {
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::IpcDisconnected);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                    drain_errors += 1;
                }
                other => panic!("expected IPC_DISCONNECTED for col-drain, got {other:?}"),
            }
        }
    }
    assert_eq!(
        drain_errors, 1,
        "shutdown drain must emit exactly one IPC_DISCONNECTED for queued upload"
    );

    let _ = gate_release_tx.send(());
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

fn host_reply_ok_helper(ext_tx: &mut PipeWriter, fwd_id: String) {
    write_frame(ext_tx, &sample_status_ok(fwd_id), MAX_EXT_TO_NATIVE_BYTES).unwrap();
}

// ---------------------------------------------------------------------------
// M4-R5 regression tests: canonicalization dedup/drain & shared request-ID
// namespace across StageFilesRequest, BrowserUploadFiles, and Request.
// ---------------------------------------------------------------------------

fn canon_test_mutex() -> &'static tokio::sync::Mutex<()> {
    static LOCK: std::sync::OnceLock<tokio::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[derive(Clone, Default)]
struct TestGate {
    state: Arc<(Mutex<bool>, Condvar)>,
}

impl TestGate {
    fn open(&self) {
        let (lock, cvar) = &*self.state;
        let mut open = lock.lock().unwrap();
        *open = true;
        cvar.notify_all();
    }

    fn wait_timeout(&self, timeout: Duration) -> bool {
        let (lock, cvar) = &*self.state;
        let guard = lock.lock().unwrap();
        let (guard, _) = cvar
            .wait_timeout_while(guard, timeout, |open| !*open)
            .unwrap();
        *guard
    }
}

#[test]
fn canonicalize_roots_dedups_large_duplicate_input_preserving_order() {
    let _canon_guard = canon_test_mutex().blocking_lock();
    use agy_native_host::broker::canonicalize_roots_with_timeouts;

    let mut raw_roots = Vec::with_capacity(5_010);
    raw_roots.push("  first-root  ".to_owned());
    for _ in 0..5_000 {
        raw_roots.push("dup-root".to_owned());
    }
    raw_roots.push("   ".to_owned());
    raw_roots.push("first-root".to_owned());
    raw_roots.push("second-root".to_owned());

    let seen_by_resolver: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_hook = Arc::clone(&seen_by_resolver);
    let started = Instant::now();
    let out = canonicalize_roots_with_timeouts(
        &raw_roots,
        Duration::from_millis(500),
        Duration::from_secs(2),
        move |single| {
            seen_hook.lock().unwrap().push(single[0].clone());
            // Return a duplicate output path for "second-root" to verify output dedup too.
            if single[0] == "second-root" {
                vec![PathBuf::from("dup-root"), PathBuf::from("second-root")]
            } else {
                vec![PathBuf::from(&single[0])]
            }
        },
    )
    .expect("dedup should succeed cleanly");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(1),
        "5,000 duplicate roots should deduplicate quickly, took {elapsed:?}"
    );
    let mut seen_sorted = seen_by_resolver.lock().unwrap().clone();
    seen_sorted.sort();
    assert_eq!(
        seen_sorted,
        vec![
            "dup-root".to_owned(),
            "first-root".to_owned(),
            "second-root".to_owned(),
        ]
    );
    assert_eq!(
        out,
        vec![
            PathBuf::from("first-root"),
            PathBuf::from("dup-root"),
            PathBuf::from("second-root"),
        ]
    );
}

#[test]
fn canonicalize_roots_preserves_ok_and_fails_on_panic_near_deadline() {
    let _canon_guard = canon_test_mutex().blocking_lock();
    use agy_native_host::broker::canonicalize_roots_with_timeouts;

    // 1. Worker finishing Ok alongside a slow worker is preserved and not discarded.
    let (slow_release_tx, slow_release_rx) = std::sync::mpsc::channel::<()>();
    let slow_release_rx = Arc::new(Mutex::new(slow_release_rx));
    let (slow_entered_tx, slow_entered_rx) = std::sync::mpsc::channel::<()>();
    let slow_entered_tx = Arc::new(Mutex::new(Some(slow_entered_tx)));
    let slow_entered_rx = Arc::new(Mutex::new(slow_entered_rx));
    let roots_ok = vec!["fast-ok".to_owned(), "slow-skip".to_owned()];
    let res_ok = canonicalize_roots_with_timeouts(
        &roots_ok,
        Duration::from_millis(200),
        Duration::from_secs(2),
        {
            let slow_release_rx = Arc::clone(&slow_release_rx);
            let slow_entered_tx = Arc::clone(&slow_entered_tx);
            let slow_entered_rx = Arc::clone(&slow_entered_rx);
            move |single| {
                if single[0] == "slow-skip" {
                    if let Some(tx) = slow_entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let _ = slow_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    Vec::new()
                } else {
                    let _ = slow_entered_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(1));
                    vec![PathBuf::from("fast-ok")]
                }
            }
        },
    )
    .expect("timeout should skip slow root without failing");
    let _ = slow_release_tx.send(());
    assert_eq!(res_ok, vec![PathBuf::from("fast-ok")]);

    // 2. Worker panicking right after another worker sends Ok fails closed with Err.
    let (panic_go_tx, panic_go_rx) = std::sync::mpsc::channel::<()>();
    let panic_go_rx = Arc::new(Mutex::new(panic_go_rx));
    let roots_panic = vec!["ok-first".to_owned(), "panic-second".to_owned()];
    let err = canonicalize_roots_with_timeouts(
        &roots_panic,
        Duration::from_millis(500),
        Duration::from_secs(2),
        move |single| {
            if single[0] == "ok-first" {
                let _ = panic_go_tx.send(());
                vec![PathBuf::from("ok-first")]
            } else {
                let _ = panic_go_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(2));
                panic!("simulated worker panic near deadline");
            }
        },
    )
    .unwrap_err();
    assert!(err.contains("panic-second"), "unexpected error: {err}");
}

#[test]
fn canonicalize_roots_beyond_thread_cap_completes_all_in_order() {
    let _canon_guard = canon_test_mutex().blocking_lock();
    use agy_native_host::broker::canonicalize_roots_with_timeouts;

    // MAX_INFLIGHT_CANON_THREADS (32) + 8 = 40 distinct fast roots.
    // Even if all 32 initial workers finish before the first drain pass,
    // all 40 roots must be scheduled and returned in exact input order.
    const ROOT_COUNT: usize = 32 + 8;
    let raw_roots: Vec<String> = (0..ROOT_COUNT).map(|i| format!("root-{i:02}")).collect();
    let expected: Vec<PathBuf> = raw_roots.iter().map(PathBuf::from).collect();

    let resolved = canonicalize_roots_with_timeouts(
        &raw_roots,
        Duration::from_secs(2),
        Duration::from_secs(5),
        |single| vec![PathBuf::from(&single[0])],
    )
    .expect("all 40 fast roots should canonicalize cleanly");

    assert_eq!(resolved.len(), ROOT_COUNT);
    assert_eq!(resolved, expected);
}

#[test]
fn canonicalize_roots_barrier_forces_thread_cap_refill_and_late_release() {
    use agy_native_host::broker::canonicalize_roots_with_timeouts;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let _canon_guard = canon_test_mutex().blocking_lock();

    // Hold all MAX_INFLIGHT_CANON_THREADS (32) workers in flight simultaneously
    // while 4 more roots (36 total) remain queued; release the first batch and
    // assert all 36 complete in exact input order.
    const CAP: usize = 32;
    const QUEUED: usize = 4;
    const TOTAL: usize = CAP + QUEUED;

    let raw_roots: Vec<String> = (0..TOTAL).map(|i| format!("root-{i:02}")).collect();
    let expected: Vec<PathBuf> = raw_roots.iter().map(PathBuf::from).collect();

    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<usize>();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<usize>();
    let batch1_gate = TestGate::default();
    let batch1_gate_worker = batch1_gate.clone();
    let in_flight = Arc::new(AtomicUsize::new(0));
    let in_flight_worker = Arc::clone(&in_flight);
    let peak_active = Arc::new(AtomicUsize::new(0));
    let peak_active_worker = Arc::clone(&peak_active);

    let raw_roots_worker = raw_roots.clone();
    let handle = std::thread::spawn(move || {
        canonicalize_roots_with_timeouts(
            &raw_roots_worker,
            Duration::from_secs(5),
            Duration::from_secs(10),
            move |single| {
                let idx: usize = single[0]
                    .strip_prefix("root-")
                    .expect("root prefix")
                    .parse()
                    .expect("numeric suffix");
                let active = in_flight_worker.fetch_add(1, Ordering::SeqCst) + 1;
                peak_active_worker.fetch_max(active, Ordering::SeqCst);
                let _ = entered_tx.send(idx);
                if idx < CAP {
                    assert!(
                        batch1_gate_worker.wait_timeout(Duration::from_secs(10)),
                        "M4-R7 batch1 gate timed out for worker {idx}"
                    );
                }
                in_flight_worker.fetch_sub(1, Ordering::SeqCst);
                let _ = done_tx.send(idx);
                vec![PathBuf::from(&single[0])]
            },
        )
    });

    // Wait until all 32 cap slots are simultaneously occupied.
    let mut initial_entered = Vec::with_capacity(CAP);
    for _ in 0..CAP {
        let idx = entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("M4-R7 timed out waiting for initial 32 workers to enter");
        initial_entered.push(idx);
    }
    assert_eq!(peak_active.load(Ordering::SeqCst), CAP);
    assert!(
        initial_entered.iter().all(|&idx| idx < CAP),
        "queued roots must not bypass thread cap: {initial_entered:?}"
    );
    assert!(
        entered_rx.recv_timeout(Duration::from_millis(50)).is_err(),
        "queued roots beyond cap must wait while all 32 slots are held"
    );

    // Release the first batch so the 4 queued roots refill the freed slots.
    batch1_gate.open();

    let mut queued_entered = Vec::with_capacity(QUEUED);
    for _ in 0..QUEUED {
        let idx = entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("M4-R7 timed out waiting for queued root after cap release");
        queued_entered.push(idx);
    }
    queued_entered.sort_unstable();
    assert_eq!(queued_entered, (CAP..TOTAL).collect::<Vec<_>>());

    let resolved = handle
        .join()
        .expect("coordinator thread panicked")
        .expect("all 36 roots should canonicalize cleanly");
    assert_eq!(resolved, expected);

    for _ in 0..TOTAL {
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("M4-R7 worker did not finish cleanly");
    }
    assert_eq!(in_flight.load(Ordering::SeqCst), 0);
}

#[test]
fn canonicalize_roots_late_release_unblocks_queued_root_while_other_pending() {
    use agy_native_host::broker::canonicalize_roots_with_timeouts;
    use std::sync::atomic::{AtomicBool, Ordering};

    let _canon_guard = canon_test_mutex().blocking_lock();

    // Deterministic M4-R7 timeline with 34 roots:
    // - Workers 0..31 fill all 32 slots initially (per-root timeout 600 ms).
    // - At t = 350 ms, donor worker 31 completes, spawning worker 32 with a fresh
    //   600 ms deadline (~t = 950 ms), while worker 33 stays queued beyond the cap.
    // - At t = 680 ms, workers 0..30 have timed out (removed from `pending`), while
    //   worker 32 is STILL pending (~270 ms remaining).
    // - Worker 0 (already timed out) completes and releases its slot while worker 32
    //   remains blocked; worker 33 must immediately run and succeed, and worker 0's
    //   late result must NOT appear in the output.
    const CAP: usize = 32;
    const TOTAL: usize = 34;

    let raw_roots: Vec<String> = (0..TOTAL).map(|i| format!("root-{i:02}")).collect();
    let (entered_tx, entered_rx) = std::sync::mpsc::channel::<usize>();
    let (done_tx, done_rx) = std::sync::mpsc::channel::<usize>();
    let late_zero_gate = TestGate::default();
    let others_gate = TestGate::default();
    let donor_gate = TestGate::default();
    let slow32_gate = TestGate::default();
    let slow32_active = Arc::new(AtomicBool::new(false));
    let queued33_saw_slow32_pending = Arc::new(AtomicBool::new(false));

    let late_zero_w = late_zero_gate.clone();
    let others_w = others_gate.clone();
    let donor_w = donor_gate.clone();
    let slow32_w = slow32_gate.clone();
    let slow32_active_w = Arc::clone(&slow32_active);
    let queued33_flag_w = Arc::clone(&queued33_saw_slow32_pending);

    let raw_roots_worker = raw_roots.clone();
    let handle = std::thread::spawn(move || {
        canonicalize_roots_with_timeouts(
            &raw_roots_worker,
            Duration::from_millis(600),
            Duration::from_secs(5),
            move |single| {
                let idx: usize = single[0]
                    .strip_prefix("root-")
                    .expect("root prefix")
                    .parse()
                    .expect("numeric suffix");
                if idx == 32 {
                    slow32_active_w.store(true, Ordering::SeqCst);
                }
                if idx == 33 {
                    // M4-R8: record slow-32 state before notifying entered_tx so the
                    // channel send establishes happens-before with the test thread read.
                    queued33_flag_w.store(slow32_active_w.load(Ordering::SeqCst), Ordering::SeqCst);
                }
                let _ = entered_tx.send(idx);
                let out = match idx {
                    0 => {
                        assert!(late_zero_w.wait_timeout(Duration::from_secs(10)));
                        vec![PathBuf::from("late-root-00")]
                    }
                    1..=30 => {
                        assert!(others_w.wait_timeout(Duration::from_secs(10)));
                        vec![PathBuf::from("expired-other")]
                    }
                    31 => {
                        assert!(donor_w.wait_timeout(Duration::from_secs(10)));
                        vec![PathBuf::from("donor-31")]
                    }
                    32 => {
                        assert!(slow32_w.wait_timeout(Duration::from_secs(10)));
                        slow32_active_w.store(false, Ordering::SeqCst);
                        vec![PathBuf::from("slow-32")]
                    }
                    33 => vec![PathBuf::from("queued-33")],
                    _ => unreachable!("unexpected root index {idx}"),
                };
                let _ = done_tx.send(idx);
                out
            },
        )
    });

    // Wait for all 32 initial workers to enter.
    for _ in 0..CAP {
        let idx = entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("M4-R7 timed out waiting for initial batch");
        assert!(idx < CAP, "unexpected worker before donor release: {idx}");
    }
    let batch1_entered_at = Instant::now();

    // Release donor worker 31 after 350 ms so worker 32 gets a staggered deadline
    // well beyond batch 1's expiry.
    let donor_at = batch1_entered_at + Duration::from_millis(350);
    if let Some(wait) = donor_at.checked_duration_since(Instant::now()) {
        std::thread::sleep(wait);
    }
    donor_gate.open();

    let spawned_32 = entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("M4-R7 timed out waiting for staggered worker 32");
    assert_eq!(spawned_32, 32);

    // Wait until workers 0..30 have timed out while worker 32 is still pending.
    let after_batch1_timeout = batch1_entered_at + Duration::from_millis(680);
    if let Some(wait) = after_batch1_timeout.checked_duration_since(Instant::now()) {
        std::thread::sleep(wait);
    }
    assert!(
        entered_rx.try_recv().is_err(),
        "queued worker 33 must stay blocked until a slot is released"
    );

    // Late completion of timed-out worker 0 must release a slot so worker 33 runs
    // immediately while worker 32 remains pending.
    late_zero_gate.open();
    let spawned_33 = entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("M4-R7 queued worker 33 did not run after timed-out worker 0 released its slot");
    assert_eq!(spawned_33, 33);
    assert!(
        queued33_saw_slow32_pending.load(Ordering::SeqCst),
        "worker 33 should have executed while worker 32 was still pending"
    );

    // Release remaining blocked workers so all thread slots drain cleanly.
    slow32_gate.open();
    others_gate.open();

    let resolved = handle
        .join()
        .expect("coordinator thread panicked")
        .expect("canonicalization should succeed without failing closed");

    let donor_pos = resolved
        .iter()
        .position(|p| p == &PathBuf::from("donor-31"))
        .expect("donor-31 must succeed");
    let slow32_pos = resolved
        .iter()
        .position(|p| p == &PathBuf::from("slow-32"))
        .expect("slow-32 must succeed while remaining pending");
    let queued_pos = resolved
        .iter()
        .position(|p| p == &PathBuf::from("queued-33"))
        .expect("queued-33 must succeed after late slot release");
    assert!(
        donor_pos < slow32_pos && slow32_pos < queued_pos,
        "output order must match input order: {resolved:?}"
    );
    assert!(
        !resolved.contains(&PathBuf::from("late-root-00")),
        "timed-out worker 0 late result must not be accepted: {resolved:?}"
    );
    assert!(
        !resolved.contains(&PathBuf::from("expired-other")),
        "expired workers 1..30 must not be accepted: {resolved:?}"
    );

    for _ in 0..TOTAL {
        done_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("M4-R7 worker did not finish cleanly");
    }
}

#[tokio::test]
async fn stage_upload_and_request_share_request_id_namespace_and_allow_reuse() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{
        StageWorkItem, StagingRootGuard, StagingStore, canonicalize_allowed_roots,
        run_stage_files_blocking,
    };
    use agy_protocol::UploadFilesInput;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let rt_dir = TempDir::new("r5-ns-rt");
    let root_a = TempDir::new("r5-ns-a");
    let file_a = root_a.0.join("sample.txt");
    std::fs::write(&file_a, b"m4-r5").unwrap();
    let root_a_str = root_a.0.to_string_lossy().into_owned();
    let root_a_match = root_a_str.clone();

    let (gate_entered_tx, gate_entered_rx) = oneshot::channel::<()>();
    let gate_entered_tx = Arc::new(Mutex::new(Some(gate_entered_tx)));
    let (gate_release_tx, gate_release_rx) = std::sync::mpsc::channel::<()>();
    let gate_release_rx = Arc::new(Mutex::new(gate_release_rx));

    // Now invoke counts:
    // call 1 = active stage held for duplicate check + cancel (releases AFTER live call 3 starts)
    // call 2 = reused ID active stage cancelled while call 1 is still running
    // call 3 = reused ID active stage kept alive while call 1 finishes (proves no double release)
    // call 4 = completes normally
    let worker_calls = Arc::new(AtomicUsize::new(0));
    let worker_calls_hook = Arc::clone(&worker_calls);
    let (w1_entered_tx, w1_entered_rx) = oneshot::channel::<()>();
    let w1_entered_tx = Arc::new(Mutex::new(Some(w1_entered_tx)));
    let (w1_release_tx, w1_release_rx) = std::sync::mpsc::channel::<()>();
    let w1_release_rx = Arc::new(Mutex::new(w1_release_rx));
    let (w1_done_tx, w1_done_rx) = oneshot::channel::<()>();
    let w1_done_tx = Arc::new(Mutex::new(Some(w1_done_tx)));
    let (w2_entered_tx, w2_entered_rx) = oneshot::channel::<()>();
    let w2_entered_tx = Arc::new(Mutex::new(Some(w2_entered_tx)));
    let (w2_release_tx, w2_release_rx) = std::sync::mpsc::channel::<()>();
    let w2_release_rx = Arc::new(Mutex::new(w2_release_rx));
    let (w3_entered_tx, w3_entered_rx) = oneshot::channel::<()>();
    let w3_entered_tx = Arc::new(Mutex::new(Some(w3_entered_tx)));
    let (w3_release_tx, w3_release_rx) = std::sync::mpsc::channel::<()>();
    let w3_release_rx = Arc::new(Mutex::new(w3_release_rx));

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(move |raw| {
            if raw.iter().any(|r| r == &root_a_match) {
                if let Some(tx) = gate_entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let _ = gate_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            Ok(canonicalize_allowed_roots(raw))
        }),
        stage_worker: Arc::new(move |item: StageWorkItem| {
            let n = worker_calls_hook.fetch_add(1, Ordering::SeqCst) + 1;
            match n {
                1 => {
                    if let Some(tx) = w1_entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let _ = w1_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    let res = run_stage_files_blocking(item);
                    if let Some(tx) = w1_done_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    res
                }
                2 => {
                    if let Some(tx) = w2_entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let _ = w2_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    run_stage_files_blocking(item)
                }
                3 => {
                    if let Some(tx) = w3_entered_tx.lock().unwrap().take() {
                        let _ = tx.send(());
                    }
                    let _ = w3_release_rx
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(5));
                    run_stage_files_blocking(item)
                }
                _ => run_stage_files_blocking(item),
            }
        }),
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "aabbccddeeff0011",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r5_ns").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(32 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r5_ns").unwrap(),
            client_session_id: "sess-r5-ns".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    let make_stage = |id: &str| {
        Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        })
    };
    let make_upload = |id: &str| {
        Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(SessionHandle::new("sess_r5_ns").unwrap()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 1,
                target: RefTarget::Ref {
                    element_ref: ElementRef::from_index(1).unwrap(),
                    frame_id: None,
                    expected_attachment_generation: AttachmentGeneration::from_u64(1),
                    expected_document_generation: None,
                },
                staging_ids: vec![StagingId::new("stg_r5_1").unwrap()],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(30_000).unwrap(),
            approval_continuation: None,
        })
    };
    async fn read_ipc_dup(stream: &mut tokio::io::DuplexStream) -> Envelope {
        tokio::time::timeout(
            Duration::from_secs(3),
            read_frame_async::<_, Envelope>(stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .expect("IPC read timeout")
        .unwrap()
        .unwrap()
    }
    let read_ext = |rx: &PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };
    let assert_dup_resp = |env: Envelope, expected_id: &str| match env {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, expected_id);
            match resp.body {
                ResponseBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected InvalidParams for {expected_id}, got {other:?}"),
            }
        }
        other => panic!("expected Response for {expected_id}, got {other:?}"),
    };
    let assert_dup_stage = |env: Envelope, expected_id: &str| match env {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, expected_id);
            match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::InvalidParams);
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected InvalidParams stage for {expected_id}, got {other:?}"),
            }
        }
        other => panic!("expected StageFilesResponse for {expected_id}, got {other:?}"),
    };

    // Sync client registration.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-r5".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert!(matches!(
        read_ipc_dup(&mut client_stream).await,
        Envelope::Pong(_)
    ));

    // 1. Queued StageFilesRequest first (before initial ProfileUpdated) ->
    //    duplicate Upload and duplicate ordinary Request rejected cleanly.
    write_frame_async(
        &mut client_stream,
        &make_stage("q-stg-first"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &make_upload("q-stg-first"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_resp(read_ipc_dup(&mut client_stream).await, "q-stg-first");
    write_frame_async(
        &mut client_stream,
        &status_request("q-stg-first", "sess-r5-ns", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_resp(read_ipc_dup(&mut client_stream).await, "q-stg-first");

    // Cancel queued stage -> releases ID -> ordinary Request with same ID succeeds.
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "q-stg-first".to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            reason: Some("cancel_q_stg".to_owned()),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "q-stg-first");
            assert!(matches!(
                resp.body,
                StageFilesBody::Error { ref error } if error.code == ErrorCode::Cancelled
            ));
        }
        other => panic!("expected Cancelled for q-stg-first, got {other:?}"),
    }
    write_frame_async(
        &mut client_stream,
        &status_request("q-stg-first", "sess-r5-ns", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    let fwd_reused = match read_ext(&host_rx).await {
        Envelope::Request(req) => req,
        other => panic!("expected forwarded reused q-stg-first, got {other:?}"),
    };
    // While ordinary request holds "q-stg-first", a StageFilesRequest with the same ID is rejected.
    write_frame_async(
        &mut client_stream,
        &make_stage("q-stg-first"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_stage(read_ipc_dup(&mut client_stream).await, "q-stg-first");
    host_reply_ok_helper(&mut ext_tx, fwd_reused.id);
    assert!(matches!(
        read_ipc_dup(&mut client_stream).await,
        Envelope::Response(ResponseEnvelope {
            body: ResponseBody::Ok { .. },
            ..
        })
    ));

    // 2. Queued Upload first -> duplicate StageFilesRequest rejected cleanly.
    write_frame_async(
        &mut client_stream,
        &make_upload("q-up-first"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    write_frame_async(
        &mut client_stream,
        &make_stage("q-up-first"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_stage(read_ipc_dup(&mut client_stream).await, "q-up-first");
    // Cancel queued upload.
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "q-up-first".to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            reason: None,
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "q-up-first");
            assert!(matches!(
                resp.body,
                ResponseBody::Error { ref error } if error.code == ErrorCode::Cancelled
            ));
        }
        other => panic!("expected Cancelled for q-up-first, got {other:?}"),
    }

    // Now apply initial ProfileUpdated(seq=1, [root_a]).
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), gate_entered_rx)
        .await
        .unwrap()
        .unwrap();
    let _ev = read_ipc_dup(&mut client_stream).await;
    let _ = gate_release_tx.send(());
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    assert!(matches!(read_ext(&host_rx).await, Envelope::Pong(_)));

    // 4. Active Stage (call 1) -> duplicate Upload and ordinary Request rejected ->
    //    cancel call 1 -> IMMEDIATELY reuse same ID for call 2 while call 1 is still exiting ->
    //    cancel call 2 (must NOT be shadowed by old cancelled call 1!) ->
    //    immediately reuse same ID for call 3 -> let call 1 finish ->
    //    duplicate Upload for call 3's ID must STILL be rejected (no double release!).
    write_frame_async(
        &mut client_stream,
        &make_stage("reuse-active"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), w1_entered_rx)
        .await
        .unwrap()
        .unwrap();
    write_frame_async(
        &mut client_stream,
        &make_upload("reuse-active"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_resp(read_ipc_dup(&mut client_stream).await, "reuse-active");
    write_frame_async(
        &mut client_stream,
        &status_request("reuse-active", "sess-r5-ns", None),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_resp(read_ipc_dup(&mut client_stream).await, "reuse-active");

    // Cancel call 1 (still blocked on w1_release_rx).
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "reuse-active".to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            reason: None,
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "reuse-active");
            assert!(matches!(
                resp.body,
                StageFilesBody::Error { ref error } if error.code == ErrorCode::Cancelled
            ));
        }
        other => panic!("expected Cancelled for active call 1, got {other:?}"),
    }

    // Reuse ID for call 2 while call 1 is STILL active/unwinding.
    write_frame_async(
        &mut client_stream,
        &make_stage("reuse-active"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), w2_entered_rx)
        .await
        .unwrap()
        .unwrap();
    // Cancel call 2; must hit call 2 (not old cancelled call 1).
    write_frame_async(
        &mut client_stream,
        &Envelope::Cancel(CancelEnvelope {
            v: PROTOCOL_VERSION_MAX,
            request_id: "reuse-active".to_owned(),
            client_session_id: "sess-r5-ns".to_owned(),
            reason: None,
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "reuse-active");
            assert!(matches!(
                resp.body,
                StageFilesBody::Error { ref error } if error.code == ErrorCode::Cancelled
            ));
        }
        other => panic!("expected Cancelled for reused active call 2, got {other:?}"),
    }
    let _ = w2_release_tx.send(());

    // Reuse ID for call 3 while call 1 is STILL running.
    write_frame_async(
        &mut client_stream,
        &make_stage("reuse-active"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), w3_entered_rx)
        .await
        .unwrap()
        .unwrap();
    // Now finish old cancelled call 1 and give the broker loop time to drain its completion.
    let _ = w1_release_tx.send(());
    tokio::time::timeout(Duration::from_secs(2), w1_done_rx)
        .await
        .unwrap()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(30)).await;
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-after-w1".to_owned(),
            timestamp_ms: SafeU64::new(3).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert!(matches!(
        read_ipc_dup(&mut client_stream).await,
        Envelope::Pong(_)
    ));

    // Call 3's ID MUST still be reserved (old call 1's completion must NOT have released it).
    write_frame_async(
        &mut client_stream,
        &make_upload("reuse-active"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    assert_dup_resp(read_ipc_dup(&mut client_stream).await, "reuse-active");

    // Release call 3 -> completes Ok.
    let _ = w3_release_tx.send(());
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "reuse-active");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok StageFilesResponse for call 3, got {other:?}"),
    }

    // 5. Normal completion (call 4) releases ID for reuse.
    write_frame_async(
        &mut client_stream,
        &make_stage("reuse-ok"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "reuse-ok");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok for call 4, got {other:?}"),
    }
    write_frame_async(
        &mut client_stream,
        &make_stage("reuse-ok"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_dup(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "reuse-ok");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok for reused reuse-ok, got {other:?}"),
    }

    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn stage_timeout_releases_request_id_for_reuse() {
    let _canon_guard = canon_test_mutex().lock().await;
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{
        StageWorkItem, StagingRootGuard, StagingStore, run_stage_files_blocking,
    };
    use std::sync::atomic::{AtomicUsize, Ordering};

    let rt_dir = TempDir::new("r5-to-rt");
    let root_a = TempDir::new("r5-to-a");
    let file_a = root_a.0.join("timeout.txt");
    std::fs::write(&file_a, b"timeout").unwrap();
    let root_a_str = root_a.0.to_string_lossy().into_owned();

    let worker_calls = Arc::new(AtomicUsize::new(0));
    let worker_calls_hook = Arc::clone(&worker_calls);
    let (slow_release_tx, slow_release_rx) = std::sync::mpsc::channel::<()>();
    let slow_release_rx = Arc::new(Mutex::new(slow_release_rx));

    let hooks = BrokerHooks {
        stage_worker: Arc::new(move |item: StageWorkItem| {
            let n = worker_calls_hook.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                let _ = slow_release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5));
            }
            run_stage_files_blocking(item)
        }),
        ..BrokerHooks::default()
    };

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "bbccddeeff001122",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig {
        staging_timeout_ms: 100,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_r5_to").unwrap();
    let prof_for_loop = prof.clone();

    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(16 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_r5_to").unwrap(),
            client_session_id: "sess-r5-to".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    let make_stage = |id: &str| {
        Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            client_session_id: "sess-r5-to".to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
        })
    };
    async fn read_msg(stream: &mut tokio::io::DuplexStream) -> Envelope {
        tokio::time::timeout(
            Duration::from_secs(3),
            read_frame_async::<_, Envelope>(stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .expect("timeout waiting for IPC frame")
        .unwrap()
        .unwrap()
    }

    // 1. Queued stage waiter times out -> ID is released and reusable.
    write_frame_async(
        &mut client_stream,
        &make_stage("stg-to-q"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_msg(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-to-q");
            assert!(matches!(
                resp.body,
                StageFilesBody::Error { ref error } if error.code == ErrorCode::Timeout
            ));
        }
        other => panic!("expected queued Timeout, got {other:?}"),
    }

    // Apply initial ProfileUpdated.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    let _pong: Envelope = tokio::task::spawn_blocking(move || {
        let mut r = PipeReader(host_rx.0.clone());
        read_frame(&mut r, MAX_NATIVE_TO_EXT_BYTES)
            .unwrap()
            .unwrap()
    })
    .await
    .unwrap();
    let _ev = read_msg(&mut client_stream).await;

    // 2. Active stage worker times out -> ID is released and immediately reusable.
    write_frame_async(
        &mut client_stream,
        &make_stage("stg-to-a"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_msg(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-to-a");
            assert!(matches!(
                resp.body,
                StageFilesBody::Error { ref error } if error.code == ErrorCode::Timeout
            ));
        }
        other => panic!("expected active Timeout, got {other:?}"),
    }
    write_frame_async(
        &mut client_stream,
        &make_stage("stg-to-a"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_msg(&mut client_stream).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-to-a");
            assert!(matches!(resp.body, StageFilesBody::Ok { .. }));
        }
        other => panic!("expected Ok reusing stg-to-a after timeout, got {other:?}"),
    }

    let _ = slow_release_tx.send(());
    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn upload_dispatch_forwards_include_snapshot_flag() {
    use agy_native_host::broker::{BrokerHooks, run_broker_loop_with_staging_and_hooks};
    use agy_native_host::staging::{StagingRootGuard, StagingStore, canonicalize_allowed_roots};
    use agy_protocol::UploadFilesInput;

    let rt_dir = TempDir::new("up_snap_rt");
    let root_a = TempDir::new("up_snap_root");
    let file_a = root_a.0.join("hello.txt");
    std::fs::write(&file_a, b"hello").unwrap();
    let root_a_str = root_a.0.to_string_lossy().into_owned();

    let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_rx, _ctrl, _rthread) = agy_native_host::nmh_io::spawn_nmh_reader(ext_rx);
    let (nmh_writer, _wthread) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);

    let mut staging_guard = StagingRootGuard::create(
        &rt_dir.0,
        "1122334455667788",
        &InstanceId::generate(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64,
    )
    .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        staging_guard.root_dir().to_path_buf(),
    )));
    let store_for_loop = Arc::clone(&store);
    let channels = agy_native_host::broker::create_broker_ingress(500);
    let ingress = channels.ingress.clone();
    let config = NativeHostConfig::default();
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_up_snap").unwrap();
    let prof_for_loop = prof.clone();

    let hooks = BrokerHooks {
        canonicalize_roots: Arc::new(|raw| Ok(canonicalize_allowed_roots(raw))),
        ..BrokerHooks::default()
    };
    let broker_task = tokio::spawn(async move {
        run_broker_loop_with_staging_and_hooks(
            &config,
            &hgen,
            &prof_for_loop,
            nmh_rx,
            nmh_writer,
            channels,
            Some(store_for_loop),
            hooks,
            || {},
            |_| {},
        )
        .await
    });

    let (broker_stream, mut client_stream) = tokio::io::duplex(32 * 1024);
    ingress
        .register_client(agy_native_host::broker::RegisteredClient {
            connection_id: ConnectionId::new("conn_up_snap").unwrap(),
            client_session_id: "sess-up-snap".to_owned(),
            stream: broker_stream,
        })
        .await
        .unwrap();

    let read_ext = |rx: &PipeReader| {
        let mut r = PipeReader(rx.0.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(3),
                tokio::task::spawn_blocking(move || {
                    read_frame::<_, Envelope>(&mut r, MAX_NATIVE_TO_EXT_BYTES)
                        .unwrap()
                        .unwrap()
                }),
            )
            .await
            .unwrap()
            .unwrap()
        }
    };
    async fn read_ipc_env(stream: &mut tokio::io::DuplexStream) -> Envelope {
        tokio::time::timeout(
            Duration::from_secs(3),
            read_frame_async::<_, Envelope>(stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .unwrap()
        .unwrap()
        .unwrap()
    }

    // Sync client registration before sending ProfileUpdated.
    write_frame_async(
        &mut client_stream,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-ready-up-snap".to_owned(),
            timestamp_ms: SafeU64::new(0).unwrap(),
        }),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .unwrap();
    match read_ipc_env(&mut client_stream).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-ready-up-snap"),
        other => panic!("expected ready pong, got {other:?}"),
    }

    // Apply initial ProfileUpdated with root_a.
    write_frame(
        &mut ext_tx,
        &Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(1),
            timestamp_ms: SafeU64::new(1).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: prof,
                profile_label: None,
                settings: agy_protocol::Settings {
                    upload_allowed_roots: vec![root_a_str],
                    ..agy_protocol::Settings::default()
                },
            },
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    write_frame(
        &mut ext_tx,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping_sync_profile_1_0".to_owned(),
            timestamp_ms: SafeU64::new(2).unwrap(),
        }),
        MAX_EXT_TO_NATIVE_BYTES,
    )
    .unwrap();
    match read_ext(&host_rx).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping_sync_profile_1_0"),
        other => panic!("expected sync pong, got {other:?}"),
    }
    let _ev = read_ipc_env(&mut client_stream).await;

    for (idx, include_snapshot) in [(1, Some(true)), (2, None)] {
        write_frame_async(
            &mut client_stream,
            &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: format!("stg-snap-{idx}"),
                client_session_id: "sess-up-snap".to_owned(),
                source_paths: vec![file_a.to_string_lossy().into_owned()],
            }),
            MAX_IPC_FRAME_BYTES,
        )
        .await
        .unwrap();
        let staging_id = match read_ipc_env(&mut client_stream).await {
            Envelope::StageFilesResponse(resp) => match resp.body {
                StageFilesBody::Ok { staged } => staged[0].staging_id.clone(),
                other => panic!("expected StageFilesBody::Ok, got {other:?}"),
            },
            other => panic!("expected StageFilesResponse, got {other:?}"),
        };

        write_frame_async(
            &mut client_stream,
            &Envelope::Request(RequestEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: format!("up-snap-{idx}"),
                client_session_id: "sess-up-snap".to_owned(),
                connection_id: None,
                profile_id: None,
                session: Some(SessionHandle::new("sess_up_snap").unwrap()),
                command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                    tab_id: 1,
                    target: RefTarget::Ref {
                        element_ref: ElementRef::from_index(1).unwrap(),
                        frame_id: None,
                        expected_attachment_generation: AttachmentGeneration::from_u64(1),
                        expected_document_generation: None,
                    },
                    staging_ids: vec![staging_id],
                    dispatch_events: None,
                    include_snapshot,
                }),
                deadline_ms: SafeU64::new(30_000).unwrap(),
                approval_continuation: None,
            }),
            MAX_IPC_FRAME_BYTES,
        )
        .await
        .unwrap();

        match read_ext(&host_rx).await {
            Envelope::UploadDispatch(disp) => {
                assert_eq!(disp.include_snapshot, include_snapshot);
                write_frame(
                    &mut ext_tx,
                    &Envelope::Response(ResponseEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        id: disp.id,
                        body: ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                                connected: true,
                                profiles: vec![],
                                active_profile_id: None,
                                profile_id: None,
                                profile_label: None,
                                browser_session_id: None,
                                host_generation: None,
                                instance_id: None,
                                paused: false,
                                protocol_version: PROTOCOL_VERSION_MAX,
                                autonomy_mode: AutonomyMode::ConfirmSensitive,
                                controlled_tabs: vec![],
                                pending_approvals: vec![],
                                active_dialogs: vec![],
                            })),
                        },
                    }),
                    MAX_EXT_TO_NATIVE_BYTES,
                )
                .unwrap();
            }
            other => panic!("expected UploadDispatchEnvelope, got {other:?}"),
        }
        let _resp = read_ipc_env(&mut client_stream).await;
    }

    ext_inner.close();
    let _ = broker_task.await.unwrap();
    staging_guard.cleanup_now();
}

#[tokio::test]
async fn handshake_abort_emits_client_disconnected_before_same_session_resume() {
    use agy_native_host::broker::{create_broker_ingress, run_broker_loop};

    for iter in 0..20 {
        let (_ext_rx, _ext_tx, ext_inner) = pipe_pair();
        let (host_rx, host_tx, _host_inner) = pipe_pair();
        let (nmh_tx, nmh_rx) = tokio::sync::mpsc::channel(8);
        let (nmh_writer, writer_handle) = agy_native_host::nmh_io::spawn_nmh_writer(host_tx);
        let channels = create_broker_ingress::<tokio::io::DuplexStream>(500);
        let ingress = channels.ingress.clone();
        let shutdown = channels.shutdown.clone();

        let aborted_conn_id = ConnectionId::generate();
        let retry_conn_id = ConnectionId::generate();
        let session_id = format!("cs-abort-order-{iter}");
        let claim = ResumeCredentialClaim {
            session: SessionHandle::new("sess_abort_order").unwrap(),
            resume_credential: hex64(0xab),
        };

        // Queue abort notice and immediate same-session resume request deterministically
        // onto both channels BEFORE starting the broker loop (no sleep).
        ingress.notify_handshake_aborted(
            aborted_conn_id.clone(),
            session_id.clone(),
            "handshake dropped after resume".to_owned(),
        );
        let resume_reply_rx = ingress.try_enqueue_resume_for_test(
            retry_conn_id.clone(),
            session_id.clone(),
            vec![claim],
        );

        let config = NativeHostConfig {
            resume_timeout_ms: 500,
            shutdown_budget_ms: 500,
            ..NativeHostConfig::default()
        };
        let hgen = HostGeneration::from_u64(1);
        let prof = ProfileId::new("prof_abort_order").unwrap();
        let broker_task = tokio::spawn(async move {
            run_broker_loop(&config, &hgen, &prof, nmh_rx, nmh_writer, channels, || {}).await
        });

        let mut rx_first = PipeReader(host_rx.0.clone());
        let first = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                read_frame::<_, Envelope>(&mut rx_first, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read first frame")
                    .expect("expected first frame")
            }),
        )
        .await
        .expect("timeout waiting for first frame")
        .unwrap();

        let mut rx_second = PipeReader(host_rx.0.clone());
        let second = tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                read_frame::<_, Envelope>(&mut rx_second, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read second frame")
                    .expect("expected second frame")
            }),
        )
        .await
        .expect("timeout waiting for second frame")
        .unwrap();

        match first {
            Envelope::ClientDisconnected(disc) => {
                assert_eq!(disc.connection_id, aborted_conn_id, "iter {iter}");
                assert_eq!(disc.client_session_id, session_id, "iter {iter}");
            }
            other => {
                panic!("iter {iter}: expected ClientDisconnected before resume, got {other:?}")
            }
        }
        match second {
            Envelope::ResumeSessionsRequest(req) => {
                assert_eq!(req.connection_id, retry_conn_id, "iter {iter}");
                assert_eq!(req.client_session_id, session_id, "iter {iter}");
            }
            other => {
                panic!("iter {iter}: expected ResumeSessionsRequest after abort, got {other:?}")
            }
        }

        let _ = nmh_tx.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
        shutdown.cancel();
        let _ = broker_task.await.unwrap();
        let _ = resume_reply_rx.await;
        ext_inner.close();
        writer_handle.join().unwrap();
    }
}

#[tokio::test]
async fn full_control_queue_prevents_resume_overtaking_undelivered_disconnect() {
    use agy_ipc::IpcError;
    use agy_native_host::broker::{create_broker_ingress, run_broker_loop};
    use agy_native_host::error::NativeHostError;
    use agy_native_host::nmh_io::{NMH_CONTROL_QUEUE_CAPACITY, spawn_nmh_writer};

    let (_ext_rx, _ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_tx, nmh_rx) = tokio::sync::mpsc::channel(8);
    let (nmh_writer, writer_handle) = spawn_nmh_writer(host_tx);
    let channels = create_broker_ingress::<tokio::io::DuplexStream>(500);
    let ingress = channels.ingress.clone();
    let shutdown = channels.shutdown.clone();

    // Pause the NMH writer thread and fill the control queue to exact capacity.
    nmh_writer.set_paused_for_test(true);
    for i in 0..NMH_CONTROL_QUEUE_CAPACITY {
        nmh_writer
            .send_control(Envelope::Ping(PingEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: format!("fill-{i}"),
                timestamp_ms: SafeU64::new(i as u64 + 1).unwrap(),
            }))
            .expect("control queue should accept up to capacity");
    }
    let overflow = nmh_writer.send_control(Envelope::Ping(PingEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: "fill-overflow".to_owned(),
        timestamp_ms: SafeU64::new(NMH_CONTROL_QUEUE_CAPACITY as u64 + 1).unwrap(),
    }));
    assert!(
        matches!(overflow, Err(NativeHostError::Backpressure(_))),
        "expected Backpressure once control queue is full, got {overflow:?}"
    );

    let aborted_conn_id = ConnectionId::generate();
    let blocked_resume_conn_id = ConnectionId::generate();
    let retry_resume_conn_id = ConnectionId::generate();
    let session_id = "cs-backpressure-order".to_owned();
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_bp_order").unwrap(),
        resume_credential: hex64(0xcd),
    };

    // Enqueue handshake abort and same-session resume BEFORE the broker loop starts.
    ingress.notify_handshake_aborted(
        aborted_conn_id.clone(),
        session_id.clone(),
        "handshake dropped during control saturation".to_owned(),
    );
    let blocked_reply_rx = ingress.try_enqueue_resume_for_test(
        blocked_resume_conn_id,
        session_id.clone(),
        vec![claim.clone()],
    );

    let config = NativeHostConfig {
        resume_timeout_ms: 500,
        shutdown_budget_ms: 500,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_bp_order").unwrap();
    let writer_for_loop = nmh_writer.clone();
    let broker_task = tokio::spawn(async move {
        run_broker_loop(
            &config,
            &hgen,
            &prof,
            nmh_rx,
            writer_for_loop,
            channels,
            || {},
        )
        .await
    });

    // Resume relay must fail cleanly with backpressure instead of overtaking client_disconnected.
    let blocked_res = tokio::time::timeout(Duration::from_secs(2), blocked_reply_rx)
        .await
        .expect("timeout waiting for blocked resume reply")
        .expect("blocked resume reply channel dropped");
    match blocked_res {
        Err(IpcError::Disconnected(msg)) => assert!(
            msg.contains("backpressure"),
            "expected backpressure reason in Disconnected error, got {msg:?}"
        ),
        other => panic!("expected Disconnected backpressure error, got {other:?}"),
    }

    // Drain all 1,024 queued filler pings so the control queue has capacity again.
    nmh_writer.set_paused_for_test(false);
    let mut rx_drain = PipeReader(host_rx.0.clone());
    tokio::time::timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || {
            for i in 0..NMH_CONTROL_QUEUE_CAPACITY {
                let env = read_frame::<_, Envelope>(&mut rx_drain, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read filler frame")
                    .expect("expected filler frame");
                match env {
                    Envelope::Ping(ping) => assert_eq!(ping.id, format!("fill-{i}")),
                    other => panic!("expected filler ping {i}, got {other:?}"),
                }
            }
        }),
    )
    .await
    .expect("timeout draining filler control frames")
    .expect("drain task panicked");

    // Enqueue a subsequent resume request and verify the retained client_disconnected
    // is emitted strictly BEFORE the new resume_sessions_request.
    let retry_reply_rx = ingress.try_enqueue_resume_for_test(
        retry_resume_conn_id.clone(),
        session_id.clone(),
        vec![claim],
    );

    let mut rx_first = PipeReader(host_rx.0.clone());
    let first = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::task::spawn_blocking(move || {
            read_frame::<_, Envelope>(&mut rx_first, MAX_NATIVE_TO_EXT_BYTES)
                .expect("read retained client_disconnected")
                .expect("expected retained client_disconnected")
        }),
    )
    .await
    .expect("timeout waiting for retained client_disconnected")
    .unwrap();

    let mut rx_second = PipeReader(host_rx.0.clone());
    let second = tokio::time::timeout(
        Duration::from_secs(2),
        tokio::task::spawn_blocking(move || {
            read_frame::<_, Envelope>(&mut rx_second, MAX_NATIVE_TO_EXT_BYTES)
                .expect("read subsequent resume_sessions_request")
                .expect("expected subsequent resume_sessions_request")
        }),
    )
    .await
    .expect("timeout waiting for subsequent resume_sessions_request")
    .unwrap();

    match first {
        Envelope::ClientDisconnected(disc) => {
            assert_eq!(disc.connection_id, aborted_conn_id);
            assert_eq!(disc.client_session_id, session_id);
        }
        other => panic!("expected retained ClientDisconnected first, got {other:?}"),
    }
    match second {
        Envelope::ResumeSessionsRequest(req) => {
            assert_eq!(req.connection_id, retry_resume_conn_id);
            assert_eq!(req.client_session_id, session_id);
        }
        other => panic!("expected ResumeSessionsRequest after ClientDisconnected, got {other:?}"),
    }

    let _ = nmh_tx.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
    shutdown.cancel();
    let _ = broker_task.await.unwrap();
    let _ = retry_reply_rx.await;
    ext_inner.close();
    writer_handle.join().unwrap();
}

#[tokio::test]
async fn pending_disconnect_overflow_blocks_subsequent_resume_even_after_drain() {
    use agy_ipc::IpcError;
    use agy_native_host::broker::{create_broker_ingress, run_broker_loop};
    use agy_native_host::nmh_io::{NMH_CONTROL_QUEUE_CAPACITY, spawn_nmh_writer};

    const MAX_PENDING_DISCONNECTS: usize = 4096;

    let (_ext_rx, _ext_tx, ext_inner) = pipe_pair();
    let (host_rx, host_tx, _host_inner) = pipe_pair();
    let (nmh_tx, nmh_rx) = tokio::sync::mpsc::channel(8);
    let (nmh_writer, writer_handle) = spawn_nmh_writer(host_tx);
    let channels = create_broker_ingress::<tokio::io::DuplexStream>(500);
    let ingress = channels.ingress.clone();
    let shutdown = channels.shutdown.clone();

    // Pause the NMH writer thread and fill all 1,024 control-queue slots.
    nmh_writer.set_paused_for_test(true);
    for i in 0..NMH_CONTROL_QUEUE_CAPACITY {
        nmh_writer
            .send_control(Envelope::Ping(PingEnvelope {
                v: PROTOCOL_VERSION_MAX,
                id: format!("ovf-fill-{i}"),
                timestamp_ms: SafeU64::new(i as u64 + 1).unwrap(),
            }))
            .expect("control queue should accept up to capacity");
    }

    let session_id = "cs-overflow-fence".to_owned();
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_ovf_fence").unwrap(),
        resume_credential: hex64(0xce),
    };

    // Enqueue 4,097 handshake aborts so the 4,097th overflows the pending disconnect queue.
    let mut abort_conn_ids = Vec::with_capacity(MAX_PENDING_DISCONNECTS + 1);
    for _ in 0..=MAX_PENDING_DISCONNECTS {
        let conn_id = ConnectionId::generate();
        ingress.notify_handshake_aborted(
            conn_id.clone(),
            session_id.clone(),
            "handshake dropped during overflow test".to_owned(),
        );
        abort_conn_ids.push(conn_id);
    }

    // Enqueue a resume relay while paused to guarantee all 4,097 aborts are processed before drain.
    let pre_drain_reply_rx = ingress.try_enqueue_resume_for_test(
        ConnectionId::generate(),
        session_id.clone(),
        vec![claim.clone()],
    );

    let config = NativeHostConfig {
        resume_timeout_ms: 500,
        shutdown_budget_ms: 500,
        ..NativeHostConfig::default()
    };
    let hgen = HostGeneration::from_u64(1);
    let prof = ProfileId::new("prof_ovf_fence").unwrap();
    let writer_for_loop = nmh_writer.clone();
    let broker_task = tokio::spawn(async move {
        run_broker_loop(
            &config,
            &hgen,
            &prof,
            nmh_rx,
            writer_for_loop,
            channels,
            || {},
        )
        .await
    });

    let pre_drain_res = tokio::time::timeout(Duration::from_secs(2), pre_drain_reply_rx)
        .await
        .expect("timeout waiting for pre-drain resume reply")
        .expect("pre-drain resume reply channel dropped");
    match pre_drain_res {
        Err(IpcError::Disconnected(msg)) => assert!(
            msg.contains("overflowed"),
            "expected overflowed reason before drain, got {msg:?}"
        ),
        other => panic!("expected Disconnected overflowed error before drain, got {other:?}"),
    }

    // Unpause writer and drain all 1,024 filler pings + all 4,096 retained disconnect notices.
    nmh_writer.set_paused_for_test(false);
    let mut rx_drain = PipeReader(host_rx.0.clone());
    let expected_session_id = session_id.clone();
    let expected_conn_ids = abort_conn_ids[..MAX_PENDING_DISCONNECTS].to_vec();
    tokio::time::timeout(
        Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            for i in 0..NMH_CONTROL_QUEUE_CAPACITY {
                let env = read_frame::<_, Envelope>(&mut rx_drain, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read filler frame")
                    .expect("expected filler frame");
                match env {
                    Envelope::Ping(ping) => assert_eq!(ping.id, format!("ovf-fill-{i}")),
                    other => panic!("expected filler ping {i}, got {other:?}"),
                }
            }
            for (i, expected_conn_id) in expected_conn_ids.iter().enumerate() {
                let env = read_frame::<_, Envelope>(&mut rx_drain, MAX_NATIVE_TO_EXT_BYTES)
                    .expect("read disconnect frame")
                    .expect("expected disconnect frame");
                match env {
                    Envelope::ClientDisconnected(disc) => {
                        assert_eq!(disc.connection_id, *expected_conn_id, "disconnect {i}");
                        assert_eq!(
                            disc.client_session_id, expected_session_id,
                            "disconnect {i}"
                        );
                    }
                    other => panic!("expected ClientDisconnected {i}, got {other:?}"),
                }
            }
        }),
    )
    .await
    .expect("timeout draining filler pings and disconnect notices")
    .expect("drain task panicked");

    // Even after notices drained completely empty, overflow remains sticky and blocks resume.
    let post_drain_reply_rx =
        ingress.try_enqueue_resume_for_test(ConnectionId::generate(), session_id, vec![claim]);
    let post_drain_res = tokio::time::timeout(Duration::from_secs(2), post_drain_reply_rx)
        .await
        .expect("timeout waiting for post-drain resume reply")
        .expect("post-drain resume reply channel dropped");
    match post_drain_res {
        Err(IpcError::Disconnected(msg)) => assert!(
            msg.contains("overflowed"),
            "expected overflowed reason after drain, got {msg:?}"
        ),
        other => panic!("expected Disconnected overflowed error after drain, got {other:?}"),
    }

    let _ = nmh_tx.send(agy_native_host::nmh_io::NmhInbound::Eof).await;
    shutdown.cancel();
    let _ = broker_task.await.unwrap();
    ext_inner.close();
    writer_handle.join().unwrap();
}
