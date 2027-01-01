use agy_ipc::{
    AUTH_TRANSCRIPT_PREFIX, DiscoveryReport, InstanceDescriptor, IpcListener, IpcStream,
    LINUX_SUN_PATH_MAX_BYTES, LiveProfile, MACOS_SUN_PATH_MAX_BYTES, ProbeStatus, ServerIdentity,
    compute_auth_proof, descriptor_file_name, discover_profiles_with_probe, ensure_private_dir,
    generate_instance_hex16, generate_secret_hex64, perform_client_handshake,
    perform_server_handshake, perform_server_handshake_fallible, pipe_or_socket_path_in_dir,
    remove_descriptor_guarded, select_profile, should_unlink_socket, sid_hash12,
    validate_instance_hex16, validate_unix_socket_path_for_limit, verify_auth_proof,
    write_descriptor_atomic,
};
use agy_protocol::{
    AuthChallengeEnvelope, AuthErrorCode, BrowserSessionId, ConnectionId, Envelope, ErrorCode,
    HelloEnvelope, HostGeneration, InstanceId, LeaseGeneration, MAX_IPC_FRAME_BYTES, Outcome,
    PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, ProfileId, ResumeCredentialClaim,
    ResumedSessionInfo, SessionHandle, read_frame_async, write_frame_async,
};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use uuid::Uuid;

#[cfg(not(unix))]
fn test_temp_base_dir() -> PathBuf {
    std::env::var_os("CARGO_TARGET_TMPDIR")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("TEMP").filter(|v| !v.is_empty()))
        .or_else(|| std::env::var_os("TMP").filter(|v| !v.is_empty()))
        .or_else(|| std::env::var_os("TMPDIR").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn test_temp_dir(label: &str) -> TempDir {
    #[cfg(unix)]
    let dir = {
        let _ = label;
        let short = &Uuid::new_v4().simple().to_string()[..8];
        PathBuf::from(format!("/tmp/agy-{short}"))
    };
    #[cfg(not(unix))]
    let dir =
        test_temp_base_dir().join(format!("agy-ipc-test-{label}-{}", Uuid::new_v4().simple()));
    ensure_private_dir(&dir).expect("create private temp dir");
    TempDir(dir)
}

struct TempDir(PathBuf);

impl TempDir {
    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn sample_identity() -> ServerIdentity {
    ServerIdentity {
        profile_id: ProfileId::new("prof_main").expect("profile id"),
        browser_session_id: BrowserSessionId::new("bsess_one").expect("browser session id"),
        host_generation: HostGeneration::from_u64(1),
        instance_id: InstanceId::new("inst_test_1").expect("instance id"),
        staging_root: None,
        capabilities: vec!["tabs".to_owned()],
    }
}

fn sample_descriptor(
    instance_id: &str,
    profile_id: &str,
    browser_session_id: &str,
    host_generation: u64,
    ipc_address: &str,
    secret: &str,
) -> InstanceDescriptor {
    InstanceDescriptor {
        instance_id: InstanceId::new(instance_id).expect("instance id"),
        profile_id: ProfileId::new(profile_id).expect("profile id"),
        browser_session_id: BrowserSessionId::new(browser_session_id).expect("browser session id"),
        host_generation: HostGeneration::from_u64(host_generation),
        profile_label: Some(format!("Label {profile_id}")),
        browser_name: "Chromium".to_owned(),
        extension_version: "0.1.0".to_owned(),
        pid: std::process::id(),
        ipc_address: ipc_address.to_owned(),
        auth_secret: secret.to_owned(),
        protocol_min: PROTOCOL_VERSION_MIN,
        protocol_max: PROTOCOL_VERSION_MAX,
        started_at_ms: 1_700_000_000_000 + host_generation,
    }
}

#[test]
fn auth_proof_matches_exact_hmac_transcript_and_constant_time_verify() {
    let secret = generate_secret_hex64();
    let conn_id = "conn_abc123";
    let c_nonce = generate_secret_hex64();
    let s_nonce = generate_secret_hex64();

    let proof =
        compute_auth_proof(&secret, "server", conn_id, &c_nonce, &s_nonce).expect("compute proof");
    assert_eq!(proof.len(), 64);

    // Independently compute expected HMAC-SHA256.
    let key = hex::decode(&secret).expect("decode secret");
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).expect("hmac");
    mac.update(
        format!("{AUTH_TRANSCRIPT_PREFIX}\0server\0{conn_id}\0{c_nonce}\0{s_nonce}").as_bytes(),
    );
    let expected = hex::encode(mac.finalize().into_bytes());
    assert_eq!(proof, expected);

    assert!(verify_auth_proof(
        &secret, "server", conn_id, &c_nonce, &s_nonce, &proof
    ));
    assert!(!verify_auth_proof(
        &secret, "client", conn_id, &c_nonce, &s_nonce, &proof
    ));
    let mut tampered = proof.clone();
    tampered.replace_range(0..1, if proof.starts_with('0') { "1" } else { "0" });
    assert!(!verify_auth_proof(
        &secret, "server", conn_id, &c_nonce, &s_nonce, &tampered
    ));
    assert!(!verify_auth_proof(
        &secret,
        "server",
        conn_id,
        &c_nonce,
        &s_nonce,
        &proof.to_ascii_uppercase()
    ));
}

#[tokio::test]
async fn handshake_mutual_pass_and_resume_skips_when_empty() {
    let secret = generate_secret_hex64();
    let identity = sample_identity();
    let resume_called = Arc::new(AtomicBool::new(false));
    let resume_called_srv = Arc::clone(&resume_called);

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);
    let server_secret = secret.clone();
    let server_id = identity.clone();

    let server_task = tokio::spawn(async move {
        perform_server_handshake(
            &mut server_io,
            &server_secret,
            &server_id,
            |_, _, _| async move {
                resume_called_srv.store(true, Ordering::SeqCst);
                Vec::new()
            },
        )
        .await
    });

    let client_res = perform_client_handshake(
        &mut client_io,
        &secret,
        "mcp-test",
        "0.1.0",
        "cs_1",
        Vec::new(),
    )
    .await
    .expect("client handshake");
    let server_res = server_task.await.expect("join").expect("server handshake");

    assert!(!resume_called.load(Ordering::SeqCst));
    assert_eq!(client_res.connection_id, server_res.connection_id);
    assert_eq!(client_res.negotiated_version, PROTOCOL_VERSION_MAX);
    assert_eq!(client_res.profile_id, identity.profile_id);
    assert_eq!(client_res.instance_id, identity.instance_id);
    assert!(client_res.resumed_sessions.is_empty());
    assert_eq!(server_res.client_session_id, "cs_1");
}

#[tokio::test]
async fn handshake_forwards_non_empty_resume_claims_after_auth() {
    let secret = generate_secret_hex64();
    let identity = sample_identity();
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_alpha").expect("session"),
        resume_credential: generate_secret_hex64(),
    };
    let rotated = generate_secret_hex64();
    let expected_rotated = rotated.clone();
    let expected_claim = claim.clone();

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);
    let server_secret = secret.clone();

    let server_task = tokio::spawn(async move {
        perform_server_handshake(
            &mut server_io,
            &server_secret,
            &identity,
            move |_conn_id, csid, claims| async move {
                assert_eq!(csid, "cs_resume");
                assert_eq!(claims, vec![expected_claim]);
                vec![ResumedSessionInfo {
                    session: SessionHandle::new("sess_alpha").expect("session"),
                    lease_generation: LeaseGeneration::from_u64(3),
                    resume_credential: expected_rotated,
                }]
            },
        )
        .await
    });

    let client_res = perform_client_handshake(
        &mut client_io,
        &secret,
        "mcp-test",
        "0.1.0",
        "cs_resume",
        vec![claim],
    )
    .await
    .expect("client handshake");
    let server_res = server_task.await.expect("join").expect("server handshake");

    assert_eq!(client_res.resumed_sessions.len(), 1);
    assert_eq!(client_res.resumed_sessions[0].resume_credential, rotated);
    assert_eq!(
        client_res.resumed_sessions[0].lease_generation,
        LeaseGeneration::from_u64(3)
    );
    assert_eq!(server_res.resumed_sessions, client_res.resumed_sessions);
}

#[tokio::test]
async fn handshake_fallible_aborts_before_hello_ack_when_on_resume_errors() {
    let secret = generate_secret_hex64();
    let identity = sample_identity();
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_abort").expect("session"),
        resume_credential: generate_secret_hex64(),
    };

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);
    let server_secret = secret.clone();

    let server_task = tokio::spawn(async move {
        let res = perform_server_handshake_fallible(
            &mut server_io,
            &server_secret,
            &identity,
            |_conn_id, _csid, _claims| async move {
                Err(agy_ipc::IpcError::Timeout(
                    "simulated resume relay timeout".to_owned(),
                ))
            },
        )
        .await;
        drop(server_io);
        res
    });

    let hello = Envelope::Hello(HelloEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_name: "mcp-test".to_owned(),
        client_version: "0.1.0".to_owned(),
        min_protocol_version: PROTOCOL_VERSION_MIN,
        max_protocol_version: PROTOCOL_VERSION_MAX,
        client_nonce: generate_secret_hex64(),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: Vec::new(),
    });
    let client_nonce = match &hello {
        Envelope::Hello(h) => h.client_nonce.clone(),
        _ => unreachable!(),
    };
    write_frame_async(&mut client_io, &hello, MAX_IPC_FRAME_BYTES)
        .await
        .expect("send hello");

    let ch = match read_frame_async::<_, Envelope>(&mut client_io, MAX_IPC_FRAME_BYTES)
        .await
        .expect("read challenge")
        .expect("challenge frame")
    {
        Envelope::AuthChallenge(c) => c,
        other => panic!("expected auth_challenge, got {}", other.kind()),
    };
    let client_proof = compute_auth_proof(
        &secret,
        "client",
        ch.connection_id.as_str(),
        &client_nonce,
        &ch.server_nonce,
    )
    .expect("client proof");
    let resp = Envelope::AuthResponse(agy_protocol::AuthResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        connection_id: ch.connection_id,
        client_session_id: "cs_fallible".to_owned(),
        client_proof,
        resume_credentials: Some(vec![claim]),
    });
    write_frame_async(&mut client_io, &resp, MAX_IPC_FRAME_BYTES)
        .await
        .expect("send auth_response");

    // Server must close the stream without writing HelloAck (or any other frame).
    let trailing = read_frame_async::<_, Envelope>(&mut client_io, MAX_IPC_FRAME_BYTES)
        .await
        .expect("read trailing EOF");
    assert!(
        trailing.is_none(),
        "server must not emit hello_ack or any frame on resume error, got {:?}",
        trailing.map(|e| e.kind())
    );

    let srv_err = server_task
        .await
        .expect("join")
        .expect_err("server handshake must fail");
    assert!(matches!(srv_err, agy_ipc::IpcError::Timeout(_)));
}

#[tokio::test]
async fn handshake_tampered_server_proof_rejected_before_sending_resume_credentials() {
    let secret = generate_secret_hex64();
    let resume_secret = generate_secret_hex64();
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_sensitive").expect("session"),
        resume_credential: resume_secret,
    };

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);

    let fake_server = tokio::spawn(async move {
        let hello: Envelope = read_frame_async(&mut server_io, MAX_IPC_FRAME_BYTES)
            .await
            .expect("read hello")
            .expect("hello frame");
        assert_eq!(hello.kind(), "hello");

        let bad_challenge = Envelope::AuthChallenge(AuthChallengeEnvelope {
            v: PROTOCOL_VERSION_MAX,
            connection_id: ConnectionId::generate(),
            server_nonce: generate_secret_hex64(),
            server_proof: "0".repeat(64),
        });
        write_frame_async(&mut server_io, &bad_challenge, MAX_IPC_FRAME_BYTES)
            .await
            .expect("send bad challenge");

        // Client MUST abort before sending auth_response / resumeCredentials.
        let mut buf = [0u8; 16];
        let n = server_io.read(&mut buf).await.expect("read after abort");
        assert_eq!(n, 0, "client leaked {n} bytes after invalid serverProof");
    });

    let err = perform_client_handshake(
        &mut client_io,
        &secret,
        "mcp-test",
        "0.1.0",
        "cs_1",
        vec![claim],
    )
    .await
    .expect_err("client must reject tampered serverProof");
    drop(client_io);

    assert_eq!(err.error_code(), ErrorCode::AuthFailed);
    fake_server.await.expect("fake server");
}

#[tokio::test]
async fn handshake_tampered_client_proof_returns_auth_failed() {
    let secret = generate_secret_hex64();
    let identity = sample_identity();
    let resume_called = Arc::new(AtomicBool::new(false));
    let resume_called_srv = Arc::clone(&resume_called);

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);
    let server_secret = secret.clone();

    let server_task = tokio::spawn(async move {
        perform_server_handshake(
            &mut server_io,
            &server_secret,
            &identity,
            |_, _, _| async move {
                resume_called_srv.store(true, Ordering::SeqCst);
                Vec::new()
            },
        )
        .await
    });

    let hello = Envelope::Hello(HelloEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_name: "attacker".to_owned(),
        client_version: "0.0.1".to_owned(),
        min_protocol_version: PROTOCOL_VERSION_MIN,
        max_protocol_version: PROTOCOL_VERSION_MAX,
        client_nonce: generate_secret_hex64(),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: Vec::new(),
    });
    write_frame_async(&mut client_io, &hello, MAX_IPC_FRAME_BYTES)
        .await
        .expect("send hello");

    let ch = match read_frame_async::<_, Envelope>(&mut client_io, MAX_IPC_FRAME_BYTES)
        .await
        .expect("read")
        .expect("challenge")
    {
        Envelope::AuthChallenge(c) => c,
        other => panic!("expected auth_challenge, got {}", other.kind()),
    };

    let bad_resp = Envelope::AuthResponse(agy_protocol::AuthResponseEnvelope {
        v: PROTOCOL_VERSION_MAX,
        connection_id: ch.connection_id,
        client_session_id: "cs_bad".to_owned(),
        client_proof: "f".repeat(64),
        resume_credentials: Some(vec![ResumeCredentialClaim {
            session: SessionHandle::new("sess_x").expect("session"),
            resume_credential: generate_secret_hex64(),
        }]),
    });
    write_frame_async(&mut client_io, &bad_resp, MAX_IPC_FRAME_BYTES)
        .await
        .expect("send bad auth_response");

    let reply = read_frame_async::<_, Envelope>(&mut client_io, MAX_IPC_FRAME_BYTES)
        .await
        .expect("read auth_error")
        .expect("auth_error frame");
    match reply {
        Envelope::AuthError(err) => assert_eq!(err.code, AuthErrorCode::AuthFailed),
        other => panic!("expected auth_error, got {}", other.kind()),
    }

    let srv_err = server_task
        .await
        .expect("join")
        .expect_err("server must fail");
    assert_eq!(srv_err.error_code(), ErrorCode::AuthFailed);
    assert!(!resume_called.load(Ordering::SeqCst));
}

#[tokio::test]
async fn handshake_version_mismatch_returns_protocol_version_mismatch() {
    let secret = generate_secret_hex64();
    let identity = sample_identity();

    let (mut client_io, mut server_io) = tokio::io::duplex(64 * 1024);
    let server_task = tokio::spawn(async move {
        perform_server_handshake(&mut server_io, &secret, &identity, |_, _, _| async {
            Vec::new()
        })
        .await
    });

    let hello = Envelope::Hello(HelloEnvelope {
        v: 2,
        client_name: "future".to_owned(),
        client_version: "2.0.0".to_owned(),
        min_protocol_version: 2,
        max_protocol_version: 3,
        client_nonce: generate_secret_hex64(),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: Vec::new(),
    });
    write_frame_async(&mut client_io, &hello, MAX_IPC_FRAME_BYTES)
        .await
        .expect("send hello");

    let reply = read_frame_async::<_, Envelope>(&mut client_io, MAX_IPC_FRAME_BYTES)
        .await
        .expect("read")
        .expect("auth_error");
    match reply {
        Envelope::AuthError(err) => assert_eq!(err.code, AuthErrorCode::ProtocolVersionMismatch),
        other => panic!("expected auth_error, got {}", other.kind()),
    }

    let srv_err = server_task.await.expect("join").expect_err("must fail");
    assert_eq!(srv_err.error_code(), ErrorCode::ProtocolVersionMismatch);
}

#[tokio::test]
async fn registry_atomic_write_guarded_remove_and_probe_pruning_rules() {
    let dir = test_temp_dir("registry");
    let secret = generate_secret_hex64();

    let desc1 = sample_descriptor("inst_one", "prof_a", "bsess_1", 1, r"\\.\pipe\a", &secret);
    assert!(!format!("{desc1:?}").contains(&secret));

    let path1 = write_descriptor_atomic(dir.path(), &desc1).expect("atomic write");
    assert!(path1.ends_with(descriptor_file_name(&desc1.instance_id).expect("name")));

    // Ensure no temp files remain.
    let files: Vec<String> = std::fs::read_dir(dir.path())
        .expect("read_dir")
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    assert_eq!(files, vec!["instance-inst_one.json".to_owned()]);

    // Guarded remove must refuse a file whose internal instanceId mismatches its filename.
    let spoofed_id = InstanceId::new("inst_spoof").expect("id");
    let spoofed_path = dir
        .path()
        .join(descriptor_file_name(&spoofed_id).expect("name"));
    let spoofed_bytes = serde_json::to_vec(&desc1).expect("json");
    std::fs::write(&spoofed_path, spoofed_bytes).expect("write spoofed");
    let removed_spoof =
        remove_descriptor_guarded(dir.path(), &spoofed_id).expect("guarded remove spoof");
    assert!(!removed_spoof);
    assert!(spoofed_path.exists());
    let _ = std::fs::remove_file(&spoofed_path);

    // Add uncertain, protocol-mismatched, and confirmed-dead descriptors.
    let desc_uncertain = sample_descriptor(
        "inst_uncertain",
        "prof_u",
        "bsess_u",
        1,
        r"\\.\pipe\u",
        &secret,
    );
    let desc_dead = sample_descriptor("inst_dead", "prof_d", "bsess_d", 1, r"\\.\pipe\d", &secret);
    let desc_dead_nolist = sample_descriptor(
        "inst_nolist",
        "prof_n",
        "bsess_n",
        1,
        r"\\.\pipe\n",
        &secret,
    );
    let mut desc_mismatch = sample_descriptor(
        "inst_mismatch",
        "prof_m",
        "bsess_m",
        1,
        r"\\.\pipe\m",
        &secret,
    );
    desc_mismatch.protocol_min = 9;
    desc_mismatch.protocol_max = 10;

    let path_uncertain = write_descriptor_atomic(dir.path(), &desc_uncertain).expect("write u");
    let path_dead = write_descriptor_atomic(dir.path(), &desc_dead).expect("write d");
    let path_dead_nolist = write_descriptor_atomic(dir.path(), &desc_dead_nolist).expect("write n");
    let path_mismatch = write_descriptor_atomic(dir.path(), &desc_mismatch).expect("write m");

    assert!(!should_unlink_socket(ProbeStatus::Live));
    assert!(!should_unlink_socket(ProbeStatus::KeepUncertain));
    assert!(!should_unlink_socket(ProbeStatus::DeadConfirmed));
    assert!(should_unlink_socket(ProbeStatus::DeadNoListener));

    let report: DiscoveryReport =
        discover_profiles_with_probe(&[dir.path().to_path_buf()], |desc| async move {
            match desc.instance_id.as_str() {
                "inst_one" => ProbeStatus::Live,
                "inst_uncertain" => ProbeStatus::KeepUncertain,
                "inst_dead" => ProbeStatus::DeadConfirmed,
                "inst_nolist" => ProbeStatus::DeadNoListener,
                _ => panic!("protocol mismatch should not be probed as dead"),
            }
        })
        .await;

    assert_eq!(report.live.len(), 1);
    assert_eq!(report.live[0].descriptor.instance_id, desc1.instance_id);
    assert!(report.pruned.contains(&path_dead));
    assert!(report.pruned.contains(&path_dead_nolist));
    assert!(!path_dead.exists());
    assert!(!path_dead_nolist.exists());
    assert!(path_uncertain.exists());
    assert!(path_mismatch.exists());
    assert_eq!(report.protocol_mismatches.len(), 1);

    // Matching guarded remove succeeds.
    assert!(remove_descriptor_guarded(dir.path(), &desc1.instance_id).expect("remove"));
    assert!(!path1.exists());
    assert!(!remove_descriptor_guarded(dir.path(), &desc1.instance_id).expect("remove again"));
}

#[test]
fn select_profile_handles_empty_missing_ambiguous_duplicate_and_generation_tiebreak() {
    let secret = generate_secret_hex64();
    let mk = |inst: &str, prof: &str, bsess: &str, host_gen: u64| LiveProfile {
        descriptor: sample_descriptor(inst, prof, bsess, host_gen, "addr", &secret),
        descriptor_path: PathBuf::from(format!("instance-{inst}.json")),
    };

    // Empty -> NO_CONNECTED_PROFILE
    let err = select_profile(&[], None).expect_err("empty");
    assert_eq!(err.error_code(), ErrorCode::NoConnectedProfile);

    // Single profile -> selected
    let p1 = mk("inst_1", "prof_work", "bsess_1", 1);
    let selected = select_profile(std::slice::from_ref(&p1), None).expect("single");
    assert_eq!(selected.descriptor.instance_id.as_str(), "inst_1");

    // Requested missing profile -> PROFILE_NOT_FOUND
    let missing = ProfileId::new("prof_missing").expect("id");
    let err = select_profile(std::slice::from_ref(&p1), Some(&missing)).expect_err("missing");
    assert_eq!(err.error_code(), ErrorCode::ProfileNotFound);

    // Two different profileIds without selector -> AMBIGUOUS_PROFILE with non-secret candidates
    let p2 = mk("inst_2", "prof_personal", "bsess_2", 1);
    let err = select_profile(&[p1.clone(), p2], None).expect_err("ambiguous");
    assert_eq!(err.error_code(), ErrorCode::AmbiguousProfile);
    let proto_err = err.to_protocol_error(Outcome::NotStarted);
    let details_json = serde_json::to_string(&proto_err).expect("json");
    assert!(details_json.contains("prof_work"));
    assert!(details_json.contains("prof_personal"));
    assert!(!details_json.contains(&secret));

    // Same profileId with two distinct browserSessionIds -> DUPLICATE_PROFILE_ID
    let p1_dup = mk("inst_3", "prof_work", "bsess_other", 2);
    let err = select_profile(&[p1.clone(), p1_dup], None).expect_err("duplicate");
    assert_eq!(err.error_code(), ErrorCode::DuplicateProfileId);
    let err_explicit = select_profile(
        &[p1.clone(), mk("inst_3", "prof_work", "bsess_other", 2)],
        Some(&p1.descriptor.profile_id),
    )
    .expect_err("duplicate explicit");
    assert_eq!(err_explicit.error_code(), ErrorCode::DuplicateProfileId);

    // Same (profileId, browserSessionId) across host restart -> highest hostGeneration wins
    let p1_newer = mk("inst_4", "prof_work", "bsess_1", 5);
    let restart_pair = [p1, p1_newer];
    let chosen = select_profile(&restart_pair, None).expect("newest gen");
    assert_eq!(chosen.descriptor.instance_id.as_str(), "inst_4");
}

#[test]
fn path_validation_enforces_sun_path_encoded_byte_limits_and_hex16() {
    let hex16 = generate_instance_hex16();
    validate_instance_hex16(&hex16).expect("valid hex16");
    assert!(validate_instance_hex16("short").is_err());
    assert!(validate_instance_hex16(&hex16.to_ascii_uppercase()).is_err());
    assert!(validate_instance_hex16("../0123456789abc").is_err());

    let h = sid_hash12("S-1-5-21-123456789-987654321-111111111-1001");
    assert_eq!(h.len(), 12);
    assert_eq!(h, sid_hash12("S-1-5-21-123456789-987654321-111111111-1001"));

    // Exact encoded-byte boundaries for macOS (103) and Linux (107).
    let mac_ok = PathBuf::from(format!("/{}", "a".repeat(MACOS_SUN_PATH_MAX_BYTES - 1)));
    let mac_bad = PathBuf::from(format!("/{}", "a".repeat(MACOS_SUN_PATH_MAX_BYTES)));
    assert!(validate_unix_socket_path_for_limit(&mac_ok, MACOS_SUN_PATH_MAX_BYTES).is_ok());
    assert!(validate_unix_socket_path_for_limit(&mac_bad, MACOS_SUN_PATH_MAX_BYTES).is_err());

    let linux_ok = PathBuf::from(format!("/{}", "b".repeat(LINUX_SUN_PATH_MAX_BYTES - 1)));
    let linux_bad = PathBuf::from(format!("/{}", "b".repeat(LINUX_SUN_PATH_MAX_BYTES)));
    assert!(validate_unix_socket_path_for_limit(&linux_ok, LINUX_SUN_PATH_MAX_BYTES).is_ok());
    assert!(validate_unix_socket_path_for_limit(&linux_bad, LINUX_SUN_PATH_MAX_BYTES).is_err());

    // Multi-byte UTF-8 chars count by encoded bytes, not scalar chars.
    let utf8_path = PathBuf::from(format!("/{}", "é".repeat(52))); // 1 + 104 = 105 bytes
    assert!(validate_unix_socket_path_for_limit(&utf8_path, MACOS_SUN_PATH_MAX_BYTES).is_err());
    assert!(validate_unix_socket_path_for_limit(&utf8_path, LINUX_SUN_PATH_MAX_BYTES).is_ok());

    #[cfg(windows)]
    {
        let sid = agy_ipc::current_user_sid_string().expect("current user SID");
        assert!(sid.starts_with("S-1-"));
        let addr = agy_ipc::pipe_or_socket_path(&hex16).expect("pipe path");
        assert!(addr.starts_with(r"\\.\pipe\agy-chrome-"));
        assert!(addr.ends_with(&hex16));
    }
}

#[cfg(windows)]
#[test]
fn windows_runtime_dir_applies_and_verifies_protected_dacl() {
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

    let apply_sddl = |path: &Path, sddl: &str| {
        let sddl_w: Vec<u16> = std::ffi::OsStr::new(sddl)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut sd: *mut c_void = ptr::null_mut();
        // SAFETY: `sddl_w` is NUL-terminated UTF-16 SDDL; returned descriptor is freed below.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl_w.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                ptr::null_mut(),
            )
        };
        assert_ne!(ok, 0, "parse test SDDL {sddl}");
        let mut present = 0;
        let mut defaulted = 0;
        let mut dacl: *mut ACL = ptr::null_mut();
        // SAFETY: `sd` is a valid security descriptor allocated above.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        let ok = unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) };
        assert_ne!(ok, 0);
        let path_w: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: `path_w` is NUL-terminated UTF-16 and `dacl` points inside live `sd`.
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
        // SAFETY: `sd` was allocated by ConvertStringSecurityDescriptorToSecurityDescriptorW.
        // nosemgrep: rust.lang.security.unsafe-usage.unsafe-usage
        unsafe {
            LocalFree(sd);
        }
        assert_eq!(err, ERROR_SUCCESS, "apply test SDDL {sddl}");
    };

    let private = test_temp_dir("win-dacl-ok");
    agy_ipc::verify_private_dir(private.path()).expect("private dir passes protected DACL check");

    let unprotected =
        test_temp_base_dir().join(format!("agy-ipc-unprotected-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&unprotected).expect("create unprotected dir");
    let err = agy_ipc::verify_private_dir(&unprotected)
        .expect_err("unprotected inherited dir must be rejected");
    assert_eq!(err.error_code(), ErrorCode::AuthFailed);

    // ensure_private_dir repairs an existing empty user-owned directory missing the protected DACL.
    ensure_private_dir(&unprotected).expect("ensure_private_dir repairs user-owned dir");
    agy_ipc::verify_private_dir(&unprotected).expect("repaired dir passes verify_private_dir");

    // Non-empty unrelated user-owned directory must be rejected without rewriting its ACLs.
    let unrelated =
        test_temp_base_dir().join(format!("agy-ipc-unrelated-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&unrelated).expect("create unrelated dir");
    let marker = unrelated.join("unrelated.txt");
    std::fs::write(&marker, b"keep").expect("write marker file");
    let err = ensure_private_dir(&unrelated)
        .expect_err("unrelated non-empty dir must not have its ACLs rewritten");
    assert_eq!(err.error_code(), ErrorCode::AuthFailed);
    assert!(
        err.to_string().contains(&unrelated.display().to_string()),
        "error should name the rejected directory: {err}"
    );
    // ACLs must still be unprotected (unchanged) and marker untouched.
    assert_eq!(
        agy_ipc::verify_private_dir(&unrelated)
            .expect_err("unrelated dir must remain untouched")
            .error_code(),
        ErrorCode::AuthFailed
    );
    assert_eq!(std::fs::read(&marker).expect("read marker"), b"keep");
    let _ = std::fs::remove_dir_all(&unrelated);

    // Non-canonical *.json, *.sock, and *.tmp files must also be rejected untouched.
    for fake_name in [
        "settings.json",
        "foo.sock",
        ".instance-notes.tmp",
        ".host-gen-backup.tmp",
    ] {
        let dir = test_temp_base_dir().join(format!("agy-ipc-fake-{}", Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).expect("create fake artifact dir");
        let fake_file = dir.join(fake_name);
        std::fs::write(&fake_file, b"{}").expect("write fake file");
        let err = ensure_private_dir(&dir)
            .expect_err("non-canonical artifact dir must not have its ACLs rewritten");
        assert_eq!(err.error_code(), ErrorCode::AuthFailed);
        assert_eq!(
            agy_ipc::verify_private_dir(&dir)
                .expect_err("non-canonical artifact dir must remain unprotected")
                .error_code(),
            ErrorCode::AuthFailed
        );
        assert_eq!(std::fs::read(&fake_file).expect("read fake file"), b"{}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // A directory containing only canonical AGY runtime artifacts may be repaired safely.
    let canonical =
        test_temp_base_dir().join(format!("agy-ipc-canonical-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&canonical).expect("create canonical artifact dir");
    std::fs::write(canonical.join("instance-inst_1.json"), b"{}").expect("write desc");
    std::fs::write(canonical.join("host-generation.state"), b"1").expect("write gen");
    std::fs::write(canonical.join("host-generation.lock"), b"").expect("write lock");
    std::fs::write(canonical.join("0123456789abcdef.sock"), b"").expect("write sock");
    std::fs::write(
        canonical.join(".instance-inst_1-0123456789abcdef0123456789abcdef.tmp"),
        b"",
    )
    .expect("write instance tmp");
    std::fs::write(
        canonical.join(".host-gen-fedcba9876543210fedcba9876543210.tmp"),
        b"",
    )
    .expect("write host-gen tmp");
    ensure_private_dir(&canonical).expect("canonical artifact dir repaired cleanly");
    agy_ipc::verify_private_dir(&canonical).expect("repaired canonical dir passes check");
    let _ = std::fs::remove_dir_all(&canonical);

    let sid = agy_ipc::current_user_sid_string().expect("current user SID");

    // Non-owner grant alongside owner must be rejected.
    apply_sddl(
        &unprotected,
        &format!("D:P(A;OICI;GA;;;{sid})(A;OICI;GR;;;WD)"),
    );
    assert_eq!(
        agy_ipc::verify_private_dir(&unprotected)
            .expect_err("non-owner ACE must be rejected")
            .error_code(),
        ErrorCode::AuthFailed
    );

    // Unexpected inheritance flags (INHERIT_ONLY_ACE without direct owner ACE, and
    // NO_PROPAGATE_INHERIT_ACE) must be rejected.
    apply_sddl(&unprotected, &format!("D:P(A;OICIIO;GA;;;{sid})"));
    assert_eq!(
        agy_ipc::verify_private_dir(&unprotected)
            .expect_err("inherit-only DACL without direct owner ACE must be rejected")
            .error_code(),
        ErrorCode::AuthFailed
    );
    apply_sddl(
        &unprotected,
        &format!("D:P(A;OICI;GA;;;{sid})(A;CINP;GA;;;{sid})"),
    );
    assert_eq!(
        agy_ipc::verify_private_dir(&unprotected)
            .expect_err("unexpected NO_PROPAGATE_INHERIT_ACE flag must be rejected")
            .error_code(),
        ErrorCode::AuthFailed
    );

    // Unexpected access mask (read-only instead of full access) must be rejected.
    apply_sddl(&unprotected, &format!("D:P(A;OICI;GR;;;{sid})"));
    assert_eq!(
        agy_ipc::verify_private_dir(&unprotected)
            .expect_err("non-full access mask must be rejected")
            .error_code(),
        ErrorCode::AuthFailed
    );

    // Restore full access before deleting test directory.
    apply_sddl(&unprotected, &format!("D:P(A;OICI;GA;;;{sid})"));
    let _ = std::fs::remove_dir_all(&unprotected);
}

#[cfg(unix)]
#[tokio::test]
async fn unix_dead_confirmed_keeps_socket_while_dead_no_listener_unlinks_it() {
    let dir = test_temp_dir("sock-prune");
    let secret = generate_secret_hex64();

    let hex_keep = generate_instance_hex16();
    let hex_drop = generate_instance_hex16();
    let sock_keep = dir.path().join(format!("{hex_keep}.sock"));
    let sock_drop = dir.path().join(format!("{hex_drop}.sock"));

    let _listener_keep =
        std::os::unix::net::UnixListener::bind(&sock_keep).expect("bind keep socket");
    let _listener_drop =
        std::os::unix::net::UnixListener::bind(&sock_drop).expect("bind drop socket");

    let desc_keep = sample_descriptor(
        "inst_keep",
        "prof_k",
        "bsess_k",
        1,
        sock_keep.to_str().expect("utf8"),
        &secret,
    );
    let desc_drop = sample_descriptor(
        "inst_drop",
        "prof_x",
        "bsess_x",
        1,
        sock_drop.to_str().expect("utf8"),
        &secret,
    );
    write_descriptor_atomic(dir.path(), &desc_keep).expect("write keep");
    write_descriptor_atomic(dir.path(), &desc_drop).expect("write drop");

    let _ = discover_profiles_with_probe(&[dir.path().to_path_buf()], |desc| async move {
        match desc.instance_id.as_str() {
            "inst_keep" => ProbeStatus::DeadConfirmed,
            "inst_drop" => ProbeStatus::DeadNoListener,
            _ => ProbeStatus::KeepUncertain,
        }
    })
    .await;

    assert!(sock_keep.exists(), "DeadConfirmed must NOT unlink socket");
    assert!(!sock_drop.exists(), "DeadNoListener must unlink socket");
}

#[tokio::test]
async fn real_ipc_multi_client_auth_pid_check_and_stalled_reader_shutdown() {
    let dir = test_temp_dir("transport");
    let hex16 = generate_instance_hex16();
    let address = pipe_or_socket_path_in_dir(dir.path(), &hex16).expect("ipc address");
    let mut listener = IpcListener::bind(&address).expect("bind listener");
    let secret = generate_secret_hex64();
    let identity = sample_identity();

    let server_secret = secret.clone();
    let server_task = tokio::spawn(async move {
        let mut handles = Vec::new();
        for _ in 0..4 {
            let mut stream = listener.accept().await.expect("accept client");
            assert_eq!(stream.peer_pid(), Some(std::process::id()));
            let sec = server_secret.clone();
            let id = identity.clone();
            handles.push(tokio::spawn(async move {
                let res = perform_server_handshake(&mut stream, &sec, &id, |_, _, _| async {
                    Vec::new()
                })
                .await
                .expect("server handshake");
                // Read a ping byte and echo back.
                let mut byte = [0u8; 1];
                let n = stream.read(&mut byte).await.expect("read byte");
                if n == 1 {
                    let _ = stream.write_all(&byte).await;
                }
                res.client_session_id
            }));
        }
        let mut seen = Vec::new();
        for h in handles {
            seen.push(h.await.expect("client task"));
        }
        seen
    });

    // Connect 4 concurrent clients.
    let mut client_tasks = Vec::new();
    for i in 0..4 {
        let addr = address.clone();
        let sec = secret.clone();
        client_tasks.push(tokio::spawn(async move {
            let mut stream = IpcStream::connect(&addr, Some(std::process::id()))
                .await
                .expect("connect");
            assert_eq!(stream.peer_pid(), Some(std::process::id()));
            let csid = format!("cs_{i}");
            let res =
                perform_client_handshake(&mut stream, &sec, "client", "0.1.0", &csid, Vec::new())
                    .await
                    .expect("client handshake");
            stream.write_all(&[i as u8]).await.expect("write byte");
            let mut echo = [0u8; 1];
            stream.read_exact(&mut echo).await.expect("read echo");
            assert_eq!(echo[0], i as u8);
            res.connection_id
        }));
    }

    let mut conn_ids = std::collections::HashSet::new();
    for task in client_tasks {
        let cid = task.await.expect("join client");
        assert!(conn_ids.insert(cid));
    }
    let seen = server_task.await.expect("join server");
    assert_eq!(seen.len(), 4);

    // Wrong expected_pid must fail with AuthFailed.
    let dir2 = test_temp_dir("pid-mismatch");
    let addr2 = pipe_or_socket_path_in_dir(dir2.path(), &generate_instance_hex16()).expect("addr");
    let mut listener2 = IpcListener::bind(&addr2).expect("bind 2");
    let srv2 = tokio::spawn(async move {
        let _ = listener2.accept().await;
    });
    let wrong_pid = std::process::id().wrapping_add(99_999);
    let err = match IpcStream::connect(&addr2, Some(wrong_pid)).await {
        Ok(_) => panic!("wrong expected_pid must fail"),
        Err(e) => e,
    };
    assert_eq!(err.error_code(), ErrorCode::AuthFailed);
    let _ = srv2.await;

    // Stalled reader: server writes payload and drops stream; drop MUST return immediately
    // without blocking on FlushFileBuffers.
    let dir3 = test_temp_dir("stalled");
    let addr3 = pipe_or_socket_path_in_dir(dir3.path(), &generate_instance_hex16()).expect("addr");
    let mut listener3 = IpcListener::bind(&addr3).expect("bind 3");
    let addr3_client = addr3.clone();
    let stalled_client = tokio::spawn(async move {
        let _stream = IpcStream::connect(&addr3_client, Some(std::process::id()))
            .await
            .expect("stalled connect");
        tokio::time::sleep(Duration::from_secs(2)).await;
    });

    let mut server_stream = listener3.accept().await.expect("accept stalled");
    let payload = vec![0xABu8; 32 * 1024];
    let _ = server_stream.write_all(&payload).await;
    let drop_start = Instant::now();
    drop(server_stream);
    drop(listener3);
    assert!(
        drop_start.elapsed() < Duration::from_millis(500),
        "dropping server stream with stalled reader blocked for {:?}",
        drop_start.elapsed()
    );
    stalled_client.abort();
}

#[cfg(windows)]
#[tokio::test]
async fn windows_client_retries_pipe_busy_until_server_accepts() {
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;

    // Create a single-instance named pipe that is immediately occupied so a second client
    // observes ERROR_PIPE_BUSY until the first drops, and verify connect_with_timeout retries.
    let hex16 = generate_instance_hex16();
    let addr = agy_ipc::pipe_or_socket_path(&hex16).expect("pipe path");

    let server = tokio::net::windows::named_pipe::ServerOptions::new()
        .first_pipe_instance(true)
        .max_instances(1)
        .reject_remote_clients(true)
        .create(&addr)
        .expect("create single-instance pipe");

    let first_client = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(&addr)
        .expect("first client connects");
    server.connect().await.expect("server accepts first");

    // Verify immediate open sees ERROR_PIPE_BUSY.
    let busy_err = tokio::net::windows::named_pipe::ClientOptions::new()
        .open(&addr)
        .expect_err("expected ERROR_PIPE_BUSY");
    assert_eq!(busy_err.raw_os_error(), Some(ERROR_PIPE_BUSY as i32));

    // Verify IpcStream::connect_with_timeout times out cleanly when pipe stays busy.
    let timeout_err = match IpcStream::connect_with_timeout(
        &addr,
        Some(std::process::id()),
        Duration::from_millis(60),
    )
    .await
    {
        Ok(_) => panic!("expected timeout while pipe stays busy"),
        Err(e) => e,
    };
    assert_eq!(timeout_err.error_code(), ErrorCode::Timeout);

    // Now release the first client and re-listen after a brief delay while client retries.
    let addr_retry = addr.clone();
    let retry_task = tokio::spawn(async move {
        IpcStream::connect_with_timeout(
            &addr_retry,
            Some(std::process::id()),
            Duration::from_millis(1_000),
        )
        .await
    });

    tokio::time::sleep(Duration::from_millis(40)).await;
    drop(first_client);
    let _ = server.disconnect();
    server
        .connect()
        .await
        .expect("server accepts retried client");
    let retried = retry_task
        .await
        .expect("join retry")
        .expect("retry succeeded");
    assert_eq!(retried.peer_pid(), Some(std::process::id()));
}
