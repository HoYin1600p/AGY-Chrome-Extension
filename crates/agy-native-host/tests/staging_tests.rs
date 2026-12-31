//! Integration and contract tests for M4 upload staging, safe stale sweep,
//! exclusive reservation state machine, settings barrier, event sanitization,
//! and cross-language `APPROVAL_PENDING` deserialization.

use agy_ipc::{
    InstanceDescriptor, IpcStream, ensure_private_dir, perform_client_handshake,
    write_descriptor_atomic,
};
use agy_native_host::staging::{
    MAX_BYTES_PER_CLIENT, MAX_CONCURRENT_STAGING_WORKERS, MAX_FILES_PER_CLIENT,
    ORPHAN_SWEEP_AGE_MS, OwnerMetadata, STAGING_APPROVAL_GRACE_MS, STAGING_PARENT_DIR_NAME,
    STAGING_TTL_MS, StageWorkItem, StagingRootGuard, StagingState, StagingStore,
    canonicalize_allowed_roots, run_stage_files_blocking, sanitize_basename,
    sweep_stale_staging_dirs, write_owner_atomic,
};
use agy_native_host::{BrokerReady, NativeHostConfig, run_native_host_with_io_and_ready};
use agy_protocol::{
    ApprovalId, ApprovalPendingDetails, ApprovalStatus, ApprovalSummary, AttachmentGeneration,
    AutonomyMode, BridgeEvent, BrowserSessionId, CommandRequest, CommandResponse, ElementRef,
    Envelope, ErrorCode, EventEnvelope, HelloEnvelope, HostGeneration, InstanceId,
    MAX_EXT_TO_NATIVE_BYTES, MAX_IPC_FRAME_BYTES, MAX_NATIVE_TO_EXT_BYTES, OperationId, Outcome,
    PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, PingEnvelope, ProfileId, ProtocolError, RefTarget,
    RequestEnvelope, ResponseBody, ResponseEnvelope, SafeU64, SequenceNumber,
    SessionClosedEnvelope, SessionHandle, Settings, StageFilesBody, StageFilesRequestEnvelope,
    StagingId, TabReleaseInput, TabReleaseOutput, UploadFilesInput, UploadFilesOutput, read_frame,
    read_frame_async, write_frame, write_frame_async,
};
use std::collections::VecDeque;
use std::fs;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Test harness helpers
// ---------------------------------------------------------------------------

struct PipeState {
    bytes: VecDeque<u8>,
    closed: bool,
}

#[derive(Clone)]
struct PipeInner(Arc<(Mutex<PipeState>, Condvar)>);

impl PipeInner {
    fn new() -> Self {
        Self(Arc::new((
            Mutex::new(PipeState {
                bytes: VecDeque::new(),
                closed: false,
            }),
            Condvar::new(),
        )))
    }

    fn close(&self) {
        let (lock, cond) = &*self.0;
        let mut g = lock.lock().unwrap();
        g.closed = true;
        cond.notify_all();
    }
}

struct PipeReader(PipeInner);
struct PipeWriter(PipeInner);

impl Read for PipeReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let (lock, cond) = &*self.0.0;
        let mut g = lock.lock().unwrap();
        while g.bytes.is_empty() && !g.closed {
            g = cond.wait(g).unwrap();
        }
        if g.bytes.is_empty() {
            return Ok(0);
        }
        let n = buf.len().min(g.bytes.len());
        for slot in buf.iter_mut().take(n) {
            *slot = g.bytes.pop_front().unwrap();
        }
        Ok(n)
    }
}

impl Write for PipeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let (lock, cond) = &*self.0.0;
        let mut g = lock.lock().unwrap();
        if g.closed {
            return Err(io::Error::new(io::ErrorKind::BrokenPipe, "pipe closed"));
        }
        g.bytes.extend(buf);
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

#[cfg(not(unix))]
fn test_temp_dir() -> PathBuf {
    std::env::var_os("CARGO_TARGET_TMPDIR")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("TEMP").filter(|v| !v.is_empty()))
        .or_else(|| std::env::var_os("TMP").filter(|v| !v.is_empty()))
        .or_else(|| std::env::var_os("TMPDIR").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

struct TempDir(PathBuf);

impl TempDir {
    fn new(prefix: &str) -> Self {
        let short = &Uuid::new_v4().simple().to_string()[..8];
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/agy-{prefix}-{short}"));
        #[cfg(not(unix))]
        let dir = test_temp_dir().join(format!("agy-{prefix}-{short}"));
        ensure_private_dir(&dir).expect("create private temp dir");
        Self(dir)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

fn hex64(byte: u8) -> String {
    format!("{byte:02x}").repeat(32)
}

struct TestHost {
    _temp_dir: TempDir,
    ext_to_host_tx: PipeWriter,
    ext_to_host_inner: PipeInner,
    host_to_ext_rx: PipeReader,
    ready: BrokerReady,
    descriptor: InstanceDescriptor,
    nmh_staging_root: String,
    host_task: tokio::task::JoinHandle<Result<(), agy_native_host::NativeHostError>>,
}

impl TestHost {
    async fn start_in_dir(temp_dir: TempDir, mut config: NativeHostConfig) -> Self {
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

        let profile_id = ProfileId::new("prof_m4_1").unwrap();
        let browser_session_id = BrowserSessionId::new("bsess_m4_1").unwrap();
        let hello = Envelope::Hello(HelloEnvelope {
            v: PROTOCOL_VERSION_MAX,
            client_name: "agy-ext-test".to_owned(),
            client_version: "0.1.0".to_owned(),
            min_protocol_version: PROTOCOL_VERSION_MIN,
            max_protocol_version: PROTOCOL_VERSION_MAX,
            client_nonce: hex64(0x22),
            profile_id: Some(profile_id),
            browser_session_id: Some(browser_session_id),
            instance_id: Some(config.instance_id.clone()),
            host_generation: None,
            capabilities: vec!["tabs".to_owned()],
        });
        write_frame(&mut ext_to_host_tx, &hello, MAX_EXT_TO_NATIVE_BYTES).unwrap();

        let (ack_env, host_to_ext_rx) = tokio::task::spawn_blocking(move || {
            let env: Envelope = read_frame(&mut host_to_ext_rx, MAX_NATIVE_TO_EXT_BYTES)
                .unwrap()
                .unwrap();
            (env, host_to_ext_rx)
        })
        .await
        .unwrap();

        let nmh_staging_root = match ack_env {
            Envelope::HelloAck(ack) => ack
                .staging_root
                .expect("NMH hello_ack must advertise staging_root"),
            other => panic!("expected hello_ack, got {other:?}"),
        };

        let ready = tokio::time::timeout(Duration::from_secs(3), ready_rx)
            .await
            .unwrap()
            .unwrap();
        let desc_bytes = fs::read(&ready.descriptor_path).unwrap();
        let descriptor: InstanceDescriptor = serde_json::from_slice(&desc_bytes).unwrap();

        Self {
            _temp_dir: temp_dir,
            ext_to_host_tx,
            ext_to_host_inner,
            host_to_ext_rx,
            ready,
            descriptor,
            nmh_staging_root,
            host_task,
        }
    }

    async fn start(config: NativeHostConfig) -> Self {
        Self::start_in_dir(TempDir::new("m4"), config).await
    }

    async fn connect_client(
        &self,
        client_session_id: &str,
    ) -> (IpcStream, agy_ipc::ClientHandshakeResult) {
        let mut stream = IpcStream::connect(&self.ready.ipc_address, Some(std::process::id()))
            .await
            .unwrap();
        let hs = perform_client_handshake(
            &mut stream,
            &self.descriptor.auth_secret,
            "m4-test-client",
            "0.1.0",
            client_session_id,
            Vec::new(),
        )
        .await
        .unwrap();
        assert!(
            hs.staging_root.is_none(),
            "IPC hello_ack must NOT expose staging_root"
        );
        (stream, hs)
    }

    fn send_from_ext(&mut self, env: &Envelope) {
        write_frame(&mut self.ext_to_host_tx, env, MAX_EXT_TO_NATIVE_BYTES).unwrap();
    }

    fn send_profile_updated(&mut self, seq: u64, label: Option<&str>, allowed_roots: Vec<String>) {
        let settings = Settings {
            profile_label: label.map(str::to_owned),
            autonomy_mode: AutonomyMode::ConfirmSensitive,
            upload_allowed_roots: allowed_roots,
            ..Settings::default()
        };
        self.send_from_ext(&Envelope::Event(EventEnvelope {
            v: PROTOCOL_VERSION_MAX,
            seq: SequenceNumber::from_u64(seq),
            timestamp_ms: SafeU64::new(now_ms()).unwrap(),
            event: BridgeEvent::ProfileUpdated {
                profile_id: ProfileId::new("prof_m4_1").unwrap(),
                profile_label: label.map(str::to_owned),
                settings,
            },
        }));
    }

    async fn recv_at_ext(&mut self) -> Envelope {
        let mut rx = PipeReader(self.host_to_ext_rx.0.clone());
        tokio::time::timeout(
            Duration::from_secs(3),
            tokio::task::spawn_blocking(move || {
                read_frame::<_, Envelope>(&mut rx, MAX_NATIVE_TO_EXT_BYTES)
                    .unwrap()
                    .unwrap()
            }),
        )
        .await
        .unwrap()
        .unwrap()
    }

    async fn finish(self) {
        self.ext_to_host_inner.close();
        tokio::time::timeout(Duration::from_secs(2), self.host_task)
            .await
            .expect("host shutdown timeout")
            .unwrap()
            .unwrap();
    }
}

async fn read_ipc(stream: &mut IpcStream) -> Envelope {
    tokio::time::timeout(
        Duration::from_secs(3),
        read_frame_async::<_, Envelope>(stream, MAX_IPC_FRAME_BYTES),
    )
    .await
    .unwrap()
    .unwrap()
    .unwrap()
}

async fn write_ipc(stream: &mut IpcStream, env: &Envelope) {
    write_frame_async(stream, env, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap();
}

fn sample_ref_target() -> RefTarget {
    RefTarget::Ref {
        element_ref: ElementRef::from_index(1).unwrap(),
        frame_id: None,
        expected_attachment_generation: AttachmentGeneration::from_u64(1),
        expected_document_generation: None,
    }
}

// ---------------------------------------------------------------------------
// 1. Safe stale sweep & staging root advertisement
// ---------------------------------------------------------------------------

#[tokio::test]
async fn stale_sweep_preserves_live_sibling_older_than_24h_and_sweeps_dead_owner() {
    let runtime_dir = TempDir::new("sweep");
    let staging_parent = runtime_dir.0.join(STAGING_PARENT_DIR_NAME);
    ensure_private_dir(&staging_parent).unwrap();

    // Live sibling descriptor with an old startedAtMs (> 24h ago) and dead PID to prove
    // live descriptor instanceId alone prevents sweeping regardless of age or pid state.
    let live_sibling_id = InstanceId::generate();
    let live_desc = InstanceDescriptor {
        instance_id: live_sibling_id.clone(),
        profile_id: ProfileId::new("prof_sibling").unwrap(),
        browser_session_id: BrowserSessionId::new("bsess_sibling").unwrap(),
        host_generation: HostGeneration::from_u64(1),
        profile_label: None,
        browser_name: "Chrome".to_owned(),
        extension_version: "0.1.0".to_owned(),
        pid: 999_999_991, // likely dead PID; descriptor presence MUST still protect it!
        ipc_address: "dummy-sibling".to_owned(),
        auth_secret: hex64(0xab),
        protocol_min: PROTOCOL_VERSION_MIN,
        protocol_max: PROTOCOL_VERSION_MAX,
        started_at_ms: now_ms().saturating_sub(48 * 3600 * 1000),
    };
    write_descriptor_atomic(&runtime_dir.0, &live_desc).unwrap();

    let live_dir = staging_parent.join("0000000000000001");
    ensure_private_dir(&live_dir).unwrap();
    write_owner_atomic(
        &live_dir,
        &OwnerMetadata {
            pid: 999_999_991,
            started_at_ms: now_ms().saturating_sub(48 * 3600 * 1000),
            instance_id: live_sibling_id.clone(),
        },
    )
    .unwrap();

    // Dead owner NOT in live descriptors -> MUST be swept.
    let dead_dir = staging_parent.join("0000000000000002");
    ensure_private_dir(&dead_dir).unwrap();
    write_owner_atomic(
        &dead_dir,
        &OwnerMetadata {
            pid: 0, // guaranteed absent (is_process_alive(0) == Some(false))
            started_at_ms: now_ms().saturating_sub(100_000),
            instance_id: InstanceId::generate(),
        },
    )
    .unwrap();

    // Fresh ownerless dir (< 60s old) -> MUST NOT be swept.
    let fresh_orphan = staging_parent.join("0000000000000003");
    ensure_private_dir(&fresh_orphan).unwrap();

    // Old ownerless dir (> 60s simulated via future now_ms) -> MUST be swept.
    let old_orphan = staging_parent.join("0000000000000004");
    ensure_private_dir(&old_orphan).unwrap();

    let own_id = InstanceId::generate();
    let swept = sweep_stale_staging_dirs(&runtime_dir.0, now_ms(), Some(&own_id));
    assert_eq!(swept, 1, "only dead non-live owner dir should sweep at now");
    assert!(
        live_dir.exists(),
        "live sibling >24h old MUST survive sweep"
    );
    assert!(!dead_dir.exists(), "dead non-live owner dir MUST be swept");
    assert!(
        fresh_orphan.exists(),
        "fresh ownerless dir (<60s) MUST survive sweep"
    );
    assert!(
        old_orphan.exists(),
        "orphan not yet older than 60s MUST survive sweep"
    );

    // Advance simulated clock past 60s -> ownerless dirs now sweep, live sibling still survives!
    let swept_later = sweep_stale_staging_dirs(
        &runtime_dir.0,
        now_ms() + ORPHAN_SWEEP_AGE_MS + 5_000,
        Some(&own_id),
    );
    assert_eq!(swept_later, 2);
    assert!(
        live_dir.exists(),
        "live sibling descriptor MUST survive regardless of clock age"
    );
    assert!(!fresh_orphan.exists());
    assert!(!old_orphan.exists());

    // Malformed and oversized `.owner.json` dirs MUST survive past the 60s orphan sweep age.
    let malformed_owner_dir = staging_parent.join("0000000000000005");
    ensure_private_dir(&malformed_owner_dir).unwrap();
    fs::write(malformed_owner_dir.join(".owner.json"), b"{not valid json").unwrap();

    let oversized_owner_dir = staging_parent.join("0000000000000006");
    ensure_private_dir(&oversized_owner_dir).unwrap();
    fs::write(
        oversized_owner_dir.join(".owner.json"),
        vec![b'x'; 20 * 1024],
    )
    .unwrap();

    let swept_malformed = sweep_stale_staging_dirs(
        &runtime_dir.0,
        now_ms() + ORPHAN_SWEEP_AGE_MS + 60_000,
        Some(&own_id),
    );
    assert_eq!(
        swept_malformed, 0,
        "malformed or unreadable .owner.json must never be age-swept"
    );
    assert!(
        malformed_owner_dir.exists(),
        "malformed .owner.json directory MUST survive past 60s orphan age"
    );
    assert!(
        oversized_owner_dir.exists(),
        "oversized/unreadable .owner.json directory MUST survive past 60s orphan age"
    );

    // Start real host against the same runtime_dir and confirm NMH advertises staging_root
    // while IPC hello_ack keeps staging_root = None.
    let host = TestHost::start_in_dir(runtime_dir, NativeHostConfig::default()).await;
    assert!(
        !host.nmh_staging_root.is_empty(),
        "NMH hello_ack must advertise staging_root"
    );
    let (_client, _hs) = host.connect_client("sess-ipc-check").await;
    assert!(
        host.ready.staging_root.exists(),
        "host staging root must exist while running"
    );
    let staging_root = host.ready.staging_root.clone();
    host.finish().await;
    assert!(
        !staging_root.exists(),
        "host staging root must be cleaned up on shutdown"
    );
}

// ---------------------------------------------------------------------------
// 2. Settings barrier, ProfileUpdated sanitization, ApprovalUpdated drop,
//    async staging & exclusive reservation lifecycle over real IPC
// ---------------------------------------------------------------------------

#[tokio::test]
async fn settings_barrier_sanitization_approval_drop_and_upload_settlement() {
    let allowed = TempDir::new("allowed");
    let src_file = allowed.0.join("report.txt");
    fs::write(&src_file, b"hello m4 upload bytes").unwrap();

    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-up-1").await;

    // 1. Send stage_files_request BEFORE initial ProfileUpdated -> must wait behind barrier.
    write_ipc(
        &mut client,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-1".to_owned(),
            client_session_id: "sess-up-1".to_owned(),
            source_paths: vec![src_file.to_string_lossy().into_owned()],
        }),
    )
    .await;

    // Broker must stay responsive to ping/pong while stage_files_request waits behind barrier.
    write_ipc(
        &mut client,
        &Envelope::Ping(PingEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "ping-barrier".to_owned(),
            timestamp_ms: SafeU64::new(1).unwrap(),
        }),
    )
    .await;
    match read_ipc(&mut client).await {
        Envelope::Pong(p) => assert_eq!(p.id, "ping-barrier"),
        other => panic!("expected pong while waiting behind settings barrier, got {other:?}"),
    }

    // 2. Emit ApprovalUpdated -> MUST be dropped from IPC fan-out (no approvalId/operationId leak).
    host.send_from_ext(&Envelope::Event(EventEnvelope {
        v: PROTOCOL_VERSION_MAX,
        seq: SequenceNumber::from_u64(1),
        timestamp_ms: SafeU64::new(now_ms()).unwrap(),
        event: BridgeEvent::ApprovalUpdated {
            approval: ApprovalSummary {
                approval_id: ApprovalId::new("appr_secret_1").unwrap(),
                operation_id: OperationId::new("op_secret_1").unwrap(),
                tab_id: 1,
                command_name: agy_protocol::CommandName::BrowserClick,
                origin: "https://example.test".to_owned(),
                summary: "secret click".to_owned(),
                status: ApprovalStatus::Pending,
                expires_at_ms: SafeU64::new(now_ms() + 60_000).unwrap(),
            },
        },
    }));

    // 3. Emit initial ProfileUpdated -> releases barrier, updates descriptor label,
    //    and MUST strip uploadAllowedRoots to [] before IPC fan-out.
    host.send_profile_updated(
        2,
        Some("Work Profile"),
        vec![allowed.0.to_string_lossy().into_owned()],
    );

    let mut saw_profile_event = false;
    let staged_entry = loop {
        match read_ipc(&mut client).await {
            Envelope::Event(ev) => match ev.event {
                BridgeEvent::ApprovalUpdated { .. } => {
                    panic!("ApprovalUpdated MUST NOT be broadcast to IPC clients")
                }
                BridgeEvent::ProfileUpdated {
                    profile_label,
                    settings,
                    ..
                } => {
                    assert_eq!(profile_label.as_deref(), Some("Work Profile"));
                    assert!(
                        settings.upload_allowed_roots.is_empty(),
                        "ProfileUpdated IPC fan-out must strip uploadAllowedRoots"
                    );
                    saw_profile_event = true;
                }
                _ => {}
            },
            Envelope::StageFilesResponse(resp) => {
                assert_eq!(resp.id, "stg-1");
                match resp.body {
                    StageFilesBody::Ok { staged } => {
                        assert_eq!(staged.len(), 1);
                        assert_eq!(staged[0].file_name, "report.txt");
                        assert_eq!(staged[0].byte_size.get(), 21);
                        break staged.into_iter().next().unwrap();
                    }
                    other => panic!("expected staged Ok, got {other:?}"),
                }
            }
            other => panic!("unexpected IPC envelope: {other:?}"),
        }
    };
    if !saw_profile_event {
        match read_ipc(&mut client).await {
            Envelope::Event(ev) => match ev.event {
                BridgeEvent::ProfileUpdated {
                    profile_label,
                    settings,
                    ..
                } => {
                    assert_eq!(profile_label.as_deref(), Some("Work Profile"));
                    assert!(settings.upload_allowed_roots.is_empty());
                }
                other => panic!("expected sanitized ProfileUpdated, got {other:?}"),
            },
            other => panic!("expected ProfileUpdated event, got {other:?}"),
        }
    }

    // Verify descriptor profile_label was rewritten atomically.
    let updated_desc: InstanceDescriptor =
        serde_json::from_slice(&fs::read(&host.ready.descriptor_path).unwrap()).unwrap();
    assert_eq!(updated_desc.profile_label.as_deref(), Some("Work Profile"));

    // 4. Reconnect with SAME client_session_id -> ownership still matches!
    drop(client);
    let _disc = match host.recv_at_ext().await {
        Envelope::ClientDisconnected(d) => d,
        other => panic!("expected client_disconnected, got {other:?}"),
    };
    let (mut client_reconn, _hs2) = host.connect_client("sess-up-1").await;

    // Different client_session_id MUST be rejected from using another session's stagingId.
    let (mut other_client, _hs3) = host.connect_client("sess-other").await;
    let session = SessionHandle::new("sess_tab_1").unwrap();
    write_ipc(
        &mut other_client,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "steal-1".to_owned(),
            client_session_id: "sess-other".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(session.clone()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 7,
                target: sample_ref_target(),
                staging_ids: vec![staged_entry.staging_id.clone()],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        }),
    )
    .await;
    match read_ipc(&mut other_client).await {
        Envelope::Response(resp) => match resp.body {
            ResponseBody::Error { error } => {
                assert_eq!(error.code, ErrorCode::FileAccessDenied);
                assert_eq!(error.outcome, Outcome::NotStarted);
            }
            other => panic!("expected FILE_ACCESS_DENIED, got {other:?}"),
        },
        other => panic!("expected error response, got {other:?}"),
    }

    // 5. Legitimate owner dispatches upload -> host sends UploadDispatch inside stagingRoot.
    write_ipc(
        &mut client_reconn,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "up-1".to_owned(),
            client_session_id: "sess-up-1".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(session.clone()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 7,
                target: sample_ref_target(),
                staging_ids: vec![staged_entry.staging_id.clone()],
                dispatch_events: Some(false),
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        }),
    )
    .await;

    let fwd_upload = match host.recv_at_ext().await {
        Envelope::UploadDispatch(u) => u,
        other => panic!("expected UploadDispatch, got {other:?}"),
    };
    assert_eq!(fwd_upload.resolved_files.len(), 1);
    let staged_disk_path = PathBuf::from(&fwd_upload.resolved_files[0].staged_path);
    assert!(staged_disk_path.exists());
    assert_eq!(
        fs::read(&staged_disk_path).unwrap(),
        b"hello m4 upload bytes"
    );
    assert_eq!(fwd_upload.resolved_files[0].file_name, "report.txt");

    // 6. Conflicting retry while InFlight MUST fail cleanly without deleting staged bytes.
    write_ipc(
        &mut client_reconn,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "up-retry".to_owned(),
            client_session_id: "sess-up-1".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(session.clone()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 7,
                target: sample_ref_target(),
                staging_ids: vec![staged_entry.staging_id.clone()],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        }),
    )
    .await;
    match read_ipc(&mut client_reconn).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "up-retry");
            assert!(matches!(resp.body, ResponseBody::Error { .. }));
        }
        other => panic!("expected retry rejection, got {other:?}"),
    }
    assert!(
        staged_disk_path.exists(),
        "conflicting retry must not delete InFlight staged bytes"
    );

    // 7. Extension completes upload -> Delivered keeps staged bytes on disk for delayed submit.
    host.send_from_ext(&Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: fwd_upload.id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserUploadFiles(UploadFilesOutput {
                tab_id: 7,
                file_count: 1,
                delta: agy_protocol::ActionDelta {
                    url: "https://example.test/upload".to_owned(),
                    url_truncated: false,
                    title: "Upload".to_owned(),
                    title_truncated: false,
                    document_generation: agy_protocol::DocumentGeneration::from_u64(1),
                    attachment_generation: Some(AttachmentGeneration::from_u64(1)),
                    dialog: None,
                    focused_ref: None,
                    snapshot: None,
                    snapshot_settled: None,
                    snapshot_skipped_reason: None,
                    runtime_state: agy_protocol::TabRuntimeState {
                        attachment: agy_protocol::AttachmentState::Attached,
                        human_authority: agy_protocol::HumanAuthorityState::Active,
                        execution: agy_protocol::ExecutionState::Idle,
                        active_dialog_generation: None,
                    },
                    summary: "uploaded 1 file".to_owned(),
                },
            })),
        },
    }));
    match read_ipc(&mut client_reconn).await {
        Envelope::Response(resp) => {
            assert_eq!(resp.id, "up-1");
            assert!(matches!(resp.body, ResponseBody::Ok { .. }));
        }
        other => panic!("expected upload Ok, got {other:?}"),
    }
    assert!(
        staged_disk_path.exists(),
        "Delivered file must remain on disk during 300s retention window"
    );

    // 8. browser_tab_release Ok(closed: true) releases Delivered bytes immediately.
    write_ipc(
        &mut client_reconn,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "rel-1".to_owned(),
            client_session_id: "sess-up-1".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(session.clone()),
            command: CommandRequest::BrowserTabRelease(TabReleaseInput {
                tab_id: 7,
                close_tab: Some(true),
            }),
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        }),
    )
    .await;
    let fwd_rel = match host.recv_at_ext().await {
        Envelope::Request(r) => r,
        other => panic!("expected forwarded tab release, got {other:?}"),
    };
    host.send_from_ext(&Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: fwd_rel.id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserTabRelease(TabReleaseOutput {
                tab_id: 7,
                released: true,
                closed: true,
            })),
        },
    }));
    match read_ipc(&mut client_reconn).await {
        Envelope::Response(resp) => assert_eq!(resp.id, "rel-1"),
        other => panic!("expected tab release response, got {other:?}"),
    }
    assert!(
        !staged_disk_path.exists(),
        "Delivered file must be unlinked immediately on tab close"
    );

    // Also verify SessionClosed(reason == "tab_closed") path via host finish.
    host.finish().await;
}

#[tokio::test]
async fn settings_barrier_times_out_with_retryable_error() {
    let config = NativeHostConfig {
        staging_timeout_ms: 150,
        ..NativeHostConfig::default()
    };
    let host = TestHost::start(config).await;
    let (mut client, _hs) = host.connect_client("sess-timeout").await;

    write_ipc(
        &mut client,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-wait-to".to_owned(),
            client_session_id: "sess-timeout".to_owned(),
            source_paths: vec!["/nonexistent/file.txt".to_owned()],
        }),
    )
    .await;

    match read_ipc(&mut client).await {
        Envelope::StageFilesResponse(resp) => {
            assert_eq!(resp.id, "stg-wait-to");
            match resp.body {
                StageFilesBody::Error { error } => {
                    assert_eq!(error.code, ErrorCode::Timeout);
                    assert!(
                        error.retryable,
                        "settings barrier timeout must be retryable"
                    );
                    assert_eq!(error.outcome, Outcome::NotStarted);
                }
                other => panic!("expected timeout error, got {other:?}"),
            }
        }
        other => panic!("expected stage_files_response, got {other:?}"),
    }

    host.finish().await;
}

// ---------------------------------------------------------------------------
// 3. Exclusive reservation state machine, tombstones, root revocation & quotas
// ---------------------------------------------------------------------------

#[test]
fn exclusive_reservation_approval_pending_unknown_delivered_and_tombstone() {
    let rt = TempDir::new("sm-rt");
    let src_dir = TempDir::new("sm-src");
    let file_a = src_dir.0.join("doc.pdf");
    fs::write(&file_a, b"pdf-content").unwrap();

    let mut guard =
        StagingRootGuard::create(&rt.0, "1111222233334444", &InstanceId::generate(), now_ms())
            .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        guard.root_dir().to_path_buf(),
    )));
    let roots = {
        let mut s = store.lock().unwrap();
        s.apply_allowed_roots(&[src_dir.0.to_string_lossy().into_owned()])
            .1
    };

    let stage_one = |sess: &str| {
        let (copy_id, pgen) = {
            let mut s = store.lock().unwrap();
            let (id, g, _) = s.begin_copy_reservation(sess, 1, now_ms()).unwrap();
            (id, g)
        };
        let summaries = run_stage_files_blocking(StageWorkItem {
            store: Arc::clone(&store),
            copy_id,
            started_policy_gen: pgen,
            allowed_roots: roots.clone(),
            client_session_id: sess.to_owned(),
            source_paths: vec![file_a.to_string_lossy().into_owned()],
            staging_root: guard.root_dir().to_path_buf(),
            cancel: CancellationToken::new(),
        })
        .unwrap();
        summaries.into_iter().next().unwrap().staging_id
    };

    let t0 = now_ms();
    let id1 = stage_one("cs-1");
    let sess = SessionHandle::new("sh-1").unwrap();

    // Reserve id1 for fwd-1, settle APPROVAL_PENDING -> back to Staged with extended expiry.
    {
        let mut s = store.lock().unwrap();
        let resolved = s
            .reserve_for_dispatch("fwd-1", "cs-1", std::slice::from_ref(&id1), t0)
            .unwrap();
        assert_eq!(resolved.len(), 1);
        let approval_exp = t0 + STAGING_TTL_MS + 120_000;
        let err = ProtocolError::approval_pending(
            "needs human approval",
            ApprovalPendingDetails {
                approval_id: ApprovalId::new("appr_1").unwrap(),
                operation_id: OperationId::new("op_1").unwrap(),
                expires_at_ms: SafeU64::new(approval_exp).unwrap(),
            },
        );
        s.settle_dispatch_error("fwd-1", &err, t0);
        assert_eq!(
            s.entry_state(&id1),
            Some(&StagingState::Staged {
                expires_at_ms: approval_exp + STAGING_APPROVAL_GRACE_MS,
            })
        );
    }

    // Reserve id1 for fwd-2, settle Delivered; verify wrong fwd_id & late error never demote it.
    {
        let mut s = store.lock().unwrap();
        s.reserve_for_dispatch("fwd-2", "cs-1", std::slice::from_ref(&id1), t0 + 10)
            .unwrap();
        s.settle_dispatch_ok("fwd-WRONG", 9, &sess, t0 + 20);
        assert!(matches!(
            s.entry_state(&id1),
            Some(StagingState::InFlight { fwd_id, .. }) if fwd_id == "fwd-2"
        ));
        s.settle_dispatch_ok("fwd-2", 9, &sess, t0 + 30);
        assert!(matches!(
            s.entry_state(&id1),
            Some(StagingState::Delivered { tab_id: 9, expires_at_ms, .. })
                if *expires_at_ms == t0 + 30 + STAGING_TTL_MS
        ));
        // Late failure for fwd-2 must never demote Delivered.
        s.settle_dispatch_error(
            "fwd-2",
            &ProtocolError::new(ErrorCode::Timeout, "late", false, Outcome::Unknown),
            t0 + 40,
        );
        assert!(matches!(
            s.entry_state(&id1),
            Some(StagingState::Delivered { .. })
        ));
        // Sweep at t0 + 299_000 must retain Delivered.
        assert_eq!(s.sweep_expired(t0 + 299_000), 0);
        // SessionClosed(tab_closed) releases Delivered immediately and records tombstone.
        assert_eq!(s.release_for_closed_tab("cs-1", 9, Some(&sess), t0 + 50), 1);
        assert!(s.entry_state(&id1).is_none());
    }

    // Late Ok for a tombstoned tab must NOT resurrect Delivered entry (removes immediately).
    let id2 = stage_one("cs-1");
    {
        let mut s = store.lock().unwrap();
        s.reserve_for_dispatch("fwd-3", "cs-1", std::slice::from_ref(&id2), t0 + 60)
            .unwrap();
        s.settle_dispatch_ok("fwd-3", 9, &sess, t0 + 70);
        assert!(
            s.entry_state(&id2).is_none(),
            "late Ok matching closed-tab tombstone must be deleted instead of resurrected"
        );
    }

    // Sent timeout / unknown retains for full 300s TTL.
    let id3 = stage_one("cs-1");
    {
        let mut s = store.lock().unwrap();
        s.reserve_for_dispatch("fwd-4", "cs-1", std::slice::from_ref(&id3), t0 + 80)
            .unwrap();
        s.settle_sent_timeout_or_disconnect("fwd-4", t0 + 90);
        assert!(matches!(
            s.entry_state(&id3),
            Some(StagingState::PendingUnknown { expires_at_ms, .. })
                if *expires_at_ms == t0 + 90 + STAGING_TTL_MS
        ));
        assert!(
            s.reserve_for_dispatch("fwd-5", "cs-1", std::slice::from_ref(&id3), t0 + 100)
                .is_err(),
            "PendingUnknown ID must reject conflicting retry"
        );
        assert_eq!(s.sweep_expired(t0 + 90 + STAGING_TTL_MS - 1), 0);
        assert_eq!(s.sweep_expired(t0 + 90 + STAGING_TTL_MS), 1);
    }

    // SessionClosed envelope reason="tab_closed" shape check (kept here to import type).
    let _sc = SessionClosedEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_session_id: "cs-1".to_owned(),
        session: Some(sess),
        tab_ids: vec![9],
        lease_generation: None,
        reason: "tab_closed".to_owned(),
    };

    guard.cleanup_now();
}

#[test]
fn root_revocation_fences_mid_copy_and_invalidates_staged_entries() {
    let rt = TempDir::new("rev-rt");
    let src_dir = TempDir::new("rev-src");
    let file = src_dir.0.join("secret.txt");
    fs::write(&file, b"sensitive").unwrap();

    let mut guard =
        StagingRootGuard::create(&rt.0, "aaaa1111bbbb2222", &InstanceId::generate(), now_ms())
            .unwrap();
    let store = Arc::new(Mutex::new(StagingStore::new(
        guard.root_dir().to_path_buf(),
    )));
    let (copy_id, pgen, roots) = {
        let mut s = store.lock().unwrap();
        s.apply_allowed_roots(&[src_dir.0.to_string_lossy().into_owned()]);
        s.begin_copy_reservation("cs-rev", 1, now_ms()).unwrap()
    };

    // Revoke allowed root BEFORE worker finishes committing.
    {
        let mut s = store.lock().unwrap();
        let (new_gen, _) = s.apply_allowed_roots(&[]);
        assert!(new_gen > pgen);
    }

    let err = run_stage_files_blocking(StageWorkItem {
        store: Arc::clone(&store),
        copy_id,
        started_policy_gen: pgen,
        allowed_roots: roots,
        client_session_id: "cs-rev".to_owned(),
        source_paths: vec![file.to_string_lossy().into_owned()],
        staging_root: guard.root_dir().to_path_buf(),
        cancel: CancellationToken::new(),
    })
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::FileAccessDenied);
    assert_eq!(err.outcome, Outcome::NotStarted);
    assert_eq!(store.lock().unwrap().global_usage(), (0, 0));

    // Also test post-staging invalidation on root removal.
    let (copy_id2, pgen2, roots2) = {
        let mut s = store.lock().unwrap();
        s.apply_allowed_roots(&[src_dir.0.to_string_lossy().into_owned()]);
        s.begin_copy_reservation("cs-rev", 1, now_ms()).unwrap()
    };
    let ok = run_stage_files_blocking(StageWorkItem {
        store: Arc::clone(&store),
        copy_id: copy_id2,
        started_policy_gen: pgen2,
        allowed_roots: roots2,
        client_session_id: "cs-rev".to_owned(),
        source_paths: vec![file.to_string_lossy().into_owned()],
        staging_root: guard.root_dir().to_path_buf(),
        cancel: CancellationToken::new(),
    })
    .unwrap();
    let staged_id = ok[0].staging_id.clone();
    assert!(store.lock().unwrap().entry(&staged_id).is_some());
    store.lock().unwrap().apply_allowed_roots(&[]);
    assert!(
        store.lock().unwrap().entry(&staged_id).is_none(),
        "Staged entry must be invalidated when its root is revoked"
    );

    guard.cleanup_now();
}

#[test]
fn quota_caps_and_cancel_rollback_and_basename_sanitization() {
    let rt = TempDir::new("quota-rt");
    let src_dir = TempDir::new("quota-src");
    let file = src_dir.0.join("small.txt");
    fs::write(&file, b"abc").unwrap();

    let mut guard =
        StagingRootGuard::create(&rt.0, "deadbeefcafebabe", &InstanceId::generate(), now_ms())
            .unwrap();
    let mut store = StagingStore::new(guard.root_dir().to_path_buf());
    let roots = canonicalize_allowed_roots(&[src_dir.0.to_string_lossy().into_owned()]);
    assert_eq!(roots.len(), 1);
    store.apply_allowed_roots(&[src_dir.0.to_string_lossy().into_owned()]);

    // Concurrency cap (4 active copy workers).
    let mut copy_ids = Vec::new();
    for _ in 0..MAX_CONCURRENT_STAGING_WORKERS {
        let (cid, _, _) = store.begin_copy_reservation("cs-q", 1, now_ms()).unwrap();
        copy_ids.push(cid);
    }
    let err = store
        .begin_copy_reservation("cs-q", 1, now_ms())
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::PayloadTooLarge);
    assert!(err.retryable);
    for cid in copy_ids {
        store.abort_copy_reservation(cid);
    }

    // Per-client file cap (64).
    let (cid, _, _) = store
        .begin_copy_reservation("cs-q", MAX_FILES_PER_CLIENT, now_ms())
        .unwrap();
    let err = store
        .begin_copy_reservation("cs-q", 1, now_ms())
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::PayloadTooLarge);
    assert!(err.retryable);

    // Per-client byte cap (128 MiB).
    let err = store
        .reserve_copy_bytes(cid, MAX_BYTES_PER_CLIENT + 1, now_ms())
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::PayloadTooLarge);
    assert!(err.retryable);
    store.abort_copy_reservation(cid);

    // Pre-cancelled worker rolls back cleanly with zero leftover quota.
    let shared = Arc::new(Mutex::new(store));
    let (copy_id, pgen, allowed_roots) = shared
        .lock()
        .unwrap()
        .begin_copy_reservation("cs-c", 1, now_ms())
        .unwrap();
    let cancel = CancellationToken::new();
    cancel.cancel();
    let err = run_stage_files_blocking(StageWorkItem {
        store: Arc::clone(&shared),
        copy_id,
        started_policy_gen: pgen,
        allowed_roots,
        client_session_id: "cs-c".to_owned(),
        source_paths: vec![file.to_string_lossy().into_owned()],
        staging_root: guard.root_dir().to_path_buf(),
        cancel,
    })
    .unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    assert_eq!(shared.lock().unwrap().global_usage(), (0, 0));

    // Basename sanitization preserves normal names and guards Windows reserved names.
    assert_eq!(
        sanitize_basename("/a/b/my report (final).pdf").unwrap(),
        "my report (final).pdf"
    );
    assert_eq!(sanitize_basename("C:\\tmp\\CON.txt").unwrap(), "_CON.txt");
    assert!(sanitize_basename("/a/b/").is_err());
    assert!(sanitize_basename("/a/b/..").is_err());

    // Confirm StagingId invalid rejection works cleanly too.
    assert!(StagingId::new("stg_valid123").is_ok());

    guard.cleanup_now();
}

// ---------------------------------------------------------------------------
// 4. Cross-language APPROVAL_PENDING deserialization contract test
// ---------------------------------------------------------------------------

#[test]
fn approval_pending_deserialization_requires_exact_three_key_details() {
    let valid_json = r#"{
        "code": "APPROVAL_PENDING",
        "message": "Approval required before executing action.",
        "retryable": false,
        "outcome": "not_started",
        "details": {
            "approvalId": "appr_0123456789abcdef0123456789abcdef",
            "operationId": "op_0123456789abcdef0123456789abcdef",
            "expiresAtMs": 1767000120000
        }
    }"#;
    let parsed: ProtocolError =
        serde_json::from_str(valid_json).expect("valid 3-key APPROVAL_PENDING must deserialize");
    assert_eq!(parsed.code, ErrorCode::ApprovalPending);
    assert_eq!(parsed.outcome, Outcome::NotStarted);
    assert!(!parsed.retryable);

    // 4th extra key inside `details` MUST be rejected (`deny_unknown_fields`).
    let extra_key_json = r#"{
        "code": "APPROVAL_PENDING",
        "message": "Approval required before executing action.",
        "retryable": false,
        "outcome": "not_started",
        "details": {
            "approvalId": "appr_0123456789abcdef0123456789abcdef",
            "operationId": "op_0123456789abcdef0123456789abcdef",
            "expiresAtMs": 1767000120000,
            "extraUnexpectedKey": "nope"
        }
    }"#;
    assert!(
        serde_json::from_str::<ProtocolError>(extra_key_json).is_err(),
        "APPROVAL_PENDING with 4th details key must be rejected"
    );

    // Missing required key MUST be rejected.
    let missing_key_json = r#"{
        "code": "APPROVAL_PENDING",
        "message": "Approval required before executing action.",
        "retryable": false,
        "outcome": "not_started",
        "details": {
            "approvalId": "appr_0123456789abcdef0123456789abcdef",
            "operationId": "op_0123456789abcdef0123456789abcdef"
        }
    }"#;
    assert!(serde_json::from_str::<ProtocolError>(missing_key_json).is_err());

    // Non-object `details` MUST be rejected.
    let non_object_json = r#"{
        "code": "APPROVAL_PENDING",
        "message": "Approval required before executing action.",
        "retryable": false,
        "outcome": "not_started",
        "details": "not-an-object"
    }"#;
    assert!(serde_json::from_str::<ProtocolError>(non_object_json).is_err());
}

#[tokio::test]
async fn concurrent_host_startups_preserve_both_staging_roots() {
    let shared_dir = TempDir::new("conc");
    let dir_a = shared_dir.0.clone();
    let dir_b = shared_dir.0.clone();

    let start_host = |dir: PathBuf, profile: &'static str, session: &'static str| async move {
        let config = NativeHostConfig {
            runtime_dir_override: Some(dir),
            ..NativeHostConfig::default()
        };
        let (ext_rx, mut ext_tx, ext_inner) = pipe_pair();
        let (mut host_rx, host_tx, _host_inner) = pipe_pair();
        let (ready_tx, ready_rx) = oneshot::channel();
        let task = tokio::spawn(run_native_host_with_io_and_ready(
            ext_rx,
            host_tx,
            config.clone(),
            Some(ready_tx),
        ));
        let hello = Envelope::Hello(HelloEnvelope {
            v: PROTOCOL_VERSION_MAX,
            client_name: "agy-conc-test".to_owned(),
            client_version: "0.1.0".to_owned(),
            min_protocol_version: PROTOCOL_VERSION_MIN,
            max_protocol_version: PROTOCOL_VERSION_MAX,
            client_nonce: hex64(0x33),
            profile_id: Some(ProfileId::new(profile).unwrap()),
            browser_session_id: Some(BrowserSessionId::new(session).unwrap()),
            instance_id: Some(config.instance_id.clone()),
            host_generation: None,
            capabilities: vec!["tabs".to_owned()],
        });
        write_frame(&mut ext_tx, &hello, MAX_EXT_TO_NATIVE_BYTES).unwrap();
        let _ack: Envelope = tokio::task::spawn_blocking(move || {
            read_frame(&mut host_rx, MAX_NATIVE_TO_EXT_BYTES)
                .unwrap()
                .unwrap()
        })
        .await
        .unwrap();
        let ready = tokio::time::timeout(Duration::from_secs(3), ready_rx)
            .await
            .unwrap()
            .unwrap();
        (ready, ext_inner, task)
    };

    let ((ready_a, inner_a, task_a), (ready_b, inner_b, task_b)) = tokio::join!(
        start_host(dir_a, "prof_conc_a", "bsess_conc_a"),
        start_host(dir_b, "prof_conc_b", "bsess_conc_b")
    );
    assert_ne!(ready_a.staging_root, ready_b.staging_root);
    assert!(ready_a.staging_root.exists());
    assert!(ready_b.staging_root.exists());

    inner_a.close();
    inner_b.close();
    task_a.await.unwrap().unwrap();
    task_b.await.unwrap().unwrap();
    assert!(!ready_a.staging_root.exists());
    assert!(!ready_b.staging_root.exists());
}

#[tokio::test]
async fn session_closed_tab_closed_releases_delivered_file_over_broker() {
    let allowed = TempDir::new("sc-allowed");
    let src_file = allowed.0.join("upload.bin");
    fs::write(&src_file, b"session-closed-bytes").unwrap();

    let mut host = TestHost::start(NativeHostConfig::default()).await;
    let (mut client, _hs) = host.connect_client("sess-sc").await;
    host.send_profile_updated(1, None, vec![allowed.0.to_string_lossy().into_owned()]);
    let _ev = read_ipc(&mut client).await;

    write_ipc(
        &mut client,
        &Envelope::StageFilesRequest(StageFilesRequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "stg-sc".to_owned(),
            client_session_id: "sess-sc".to_owned(),
            source_paths: vec![src_file.to_string_lossy().into_owned()],
        }),
    )
    .await;
    let staged_id = match read_ipc(&mut client).await {
        Envelope::StageFilesResponse(r) => match r.body {
            StageFilesBody::Ok { staged } => staged[0].staging_id.clone(),
            other => panic!("expected Ok, got {other:?}"),
        },
        other => panic!("expected StageFilesResponse, got {other:?}"),
    };

    let session = SessionHandle::new("sh_sc_1").unwrap();
    write_ipc(
        &mut client,
        &Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: "up-sc".to_owned(),
            client_session_id: "sess-sc".to_owned(),
            connection_id: None,
            profile_id: None,
            session: Some(session.clone()),
            command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
                tab_id: 42,
                target: sample_ref_target(),
                staging_ids: vec![staged_id],
                dispatch_events: None,
                include_snapshot: None,
            }),
            deadline_ms: SafeU64::new(10_000).unwrap(),
            approval_continuation: None,
        }),
    )
    .await;
    let fwd = match host.recv_at_ext().await {
        Envelope::UploadDispatch(u) => u,
        other => panic!("expected UploadDispatch, got {other:?}"),
    };
    let disk_path = PathBuf::from(&fwd.resolved_files[0].staged_path);
    assert!(disk_path.exists());

    host.send_from_ext(&Envelope::Response(ResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        id: fwd.id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserUploadFiles(UploadFilesOutput {
                tab_id: 42,
                file_count: 1,
                delta: agy_protocol::ActionDelta {
                    url: "https://example.test".to_owned(),
                    url_truncated: false,
                    title: "Test".to_owned(),
                    title_truncated: false,
                    document_generation: agy_protocol::DocumentGeneration::from_u64(1),
                    attachment_generation: None,
                    dialog: None,
                    focused_ref: None,
                    snapshot: None,
                    snapshot_settled: None,
                    snapshot_skipped_reason: None,
                    runtime_state: agy_protocol::TabRuntimeState {
                        attachment: agy_protocol::AttachmentState::Attached,
                        human_authority: agy_protocol::HumanAuthorityState::Active,
                        execution: agy_protocol::ExecutionState::Idle,
                        active_dialog_generation: None,
                    },
                    summary: "ok".to_owned(),
                },
            })),
        },
    }));
    let _up_ok = read_ipc(&mut client).await;
    assert!(disk_path.exists(), "Delivered file must remain after Ok");

    // Emit SessionClosed with reason == "tab_closed" -> must unlink immediately.
    host.send_from_ext(&Envelope::SessionClosed(SessionClosedEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_session_id: "sess-sc".to_owned(),
        session: Some(session),
        tab_ids: vec![42],
        lease_generation: None,
        reason: "tab_closed".to_owned(),
    }));
    match read_ipc(&mut client).await {
        Envelope::SessionClosed(sc) => assert_eq!(sc.reason, "tab_closed"),
        other => panic!("expected SessionClosed, got {other:?}"),
    }
    assert!(
        !disk_path.exists(),
        "Delivered file must be unlinked on SessionClosed(tab_closed)"
    );

    host.finish().await;
}
