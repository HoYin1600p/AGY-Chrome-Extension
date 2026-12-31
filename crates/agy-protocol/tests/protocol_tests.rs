//! Integration tests covering IDs, SafeU64 parity, numeric ordering, framing
//! edge cases, round-trips, golden fixtures, and must-reject invalid fixtures.

use agy_protocol::commands::*;
use agy_protocol::envelope::*;
use agy_protocol::errors::*;
use agy_protocol::framing::*;
use agy_protocol::ids::*;
use agy_protocol::limits::*;
use agy_protocol::settings::*;
use serde::Deserialize;
use std::collections::HashSet;
use std::io::{self, Cursor, Read, Write};
use std::path::PathBuf;

fn fixtures_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("protocol")
        .join("fixtures")
}

#[derive(Debug, Deserialize)]
struct CommandFixtureEntry {
    request: CommandRequest,
    response: CommandResponse,
}

#[derive(Debug, Deserialize)]
struct SettingsFixture {
    #[serde(rename = "autonomyModes")]
    autonomy_modes: Vec<AutonomyMode>,
    default: Settings,
    configured: Settings,
}

#[derive(Debug, Deserialize)]
struct InvalidFixtureEntry {
    id: String,
    schema: String,
    #[allow(dead_code)]
    reason: String,
    value: serde_json::Value,
}

#[test]
fn constants_match_frozen_v1_limits() {
    assert_eq!(PROTOCOL_VERSION_MIN, 1);
    assert_eq!(PROTOCOL_VERSION_MAX, 1);
    assert_eq!(MAX_NATIVE_TO_EXT_BYTES, 512 * 1024);
    assert_eq!(MAX_EXT_TO_NATIVE_BYTES, 32 * 1024 * 1024);
    assert_eq!(MAX_IPC_FRAME_BYTES, 32 * 1024 * 1024);
    assert_eq!(DEFAULT_MCP_OUTPUT_BUDGET_BYTES, 8 * 1024 * 1024);
    assert_eq!(DEFAULT_MAX_CONCURRENT_SCREENSHOTS, 2);
    assert_eq!(MAX_QUEUED_BYTES_PER_CLIENT, 32 * 1024 * 1024);
    assert_eq!(MAX_GLOBAL_QUEUED_BYTES, 96 * 1024 * 1024);
    assert_eq!(DEFAULT_COMMAND_DEADLINE_MS, 30_000);
}

#[test]
fn safe_u64_enforces_js_safe_int_bounds() {
    assert_eq!(SafeU64::new(0).unwrap().get(), 0);
    assert_eq!(SafeU64::new(MAX_SAFE_INT).unwrap().get(), MAX_SAFE_INT);
    assert!(matches!(
        SafeU64::new(MAX_SAFE_INT + 1),
        Err(IdError::SafeIntOverflow { .. })
    ));

    let ok: SafeU64 = serde_json::from_str("9007199254740991").unwrap();
    assert_eq!(ok.get(), MAX_SAFE_INT);
    assert_eq!(serde_json::to_string(&ok).unwrap(), "9007199254740991");
    assert!(serde_json::from_str::<SafeU64>("9007199254740992").is_err());
    assert!(serde_json::from_str::<SafeU64>("-1").is_err());
}

#[test]
fn ids_numeric_ord_and_exact_u64_bounds() {
    assert!(HostGeneration::from_u64(10) > HostGeneration::from_u64(2));
    assert!(LeaseGeneration::from_u64(10) > LeaseGeneration::from_u64(2));
    assert!(AttachmentGeneration::from_u64(10) > AttachmentGeneration::from_u64(2));
    assert!(DocumentGeneration::from_u64(10) > DocumentGeneration::from_u64(2));
    assert!(DialogGeneration::from_u64(10) > DialogGeneration::from_u64(2));
    assert!(SequenceNumber::from_u64(10) > SequenceNumber::from_u64(2));
    assert!(ElementRef::from_index(10).unwrap() > ElementRef::from_index(2).unwrap());
    assert!(ElementRef::from_index(100).unwrap() > ElementRef::from_index(99).unwrap());

    assert_eq!(
        HostGeneration::new("18446744073709551615")
            .unwrap()
            .to_u64()
            .unwrap(),
        u64::MAX
    );
    assert!(HostGeneration::new("18446744073709551616").is_err());
    assert!(SequenceNumber::new("18446744073709551615").is_ok());
    assert!(SequenceNumber::new("18446744073709551616").is_err());
    assert!(ElementRef::new("@e18446744073709551615").is_ok());
    assert!(ElementRef::new("@e18446744073709551616").is_err());

    let max_u64 = HostGeneration::from_u64(u64::MAX);
    let max_json = serde_json::to_string(&max_u64).unwrap();
    assert_eq!(max_json, format!("\"{}\"", u64::MAX));
    let decoded: HostGeneration = serde_json::from_str(&max_json).unwrap();
    assert_eq!(decoded.to_u64().unwrap(), u64::MAX);
    assert!(matches!(
        decoded.next(),
        Err(IdError::GenerationOverflow { .. })
    ));

    assert!(HostGeneration::new("0").is_ok());
    assert!(HostGeneration::new("01").is_err());
    assert!(HostGeneration::new("-1").is_err());
    assert!(HostGeneration::new("").is_err());
    assert!(HostGeneration::new("12a").is_err());

    assert_eq!(ElementRef::from_index(7).unwrap().as_str(), "@e7");
    assert_eq!(ElementRef::new("@e42").unwrap().index().unwrap(), 42);
    assert!(ElementRef::new("@e0").is_err());
    assert!(ElementRef::new("@e01").is_err());
    assert!(ElementRef::new("e1").is_err());

    assert!(ProfileId::new("work-profile.1").is_ok());
    assert!(ProfileId::new("../escape").is_err());
    assert!(ProfileId::new("").is_err());

    let _ = BrowserSessionId::generate();
    let _ = InstanceId::generate();
    let _ = ConnectionId::generate();
    let _ = OperationId::generate();
    let _ = ApprovalId::generate();
    let _ = SessionHandle::generate();
    let _ = StagingId::generate();
}

#[test]
fn all_38_error_codes_have_matching_as_str_and_serde() {
    assert_eq!(ErrorCode::ALL.len(), 38);
    let mut seen = HashSet::new();
    for code in ErrorCode::ALL {
        let s = code.as_str();
        assert!(seen.insert(s), "duplicate ErrorCode::as_str: {s}");
        assert_eq!(code.to_string(), s);
        let serialized = serde_json::to_value(code).unwrap();
        assert_eq!(serialized, serde_json::Value::String(s.to_owned()));
        let back: ErrorCode = serde_json::from_value(serialized).unwrap();
        assert_eq!(back, code);
    }

    let details = ApprovalPendingDetails {
        approval_id: ApprovalId::new("appr_1").unwrap(),
        operation_id: OperationId::new("op_1").unwrap(),
        expires_at_ms: SafeU64::new(1_767_000_120_000).unwrap(),
    };
    let json = serde_json::to_string(&details).unwrap();
    let back: ApprovalPendingDetails = serde_json::from_str(&json).unwrap();
    assert_eq!(back, details);
}

#[test]
fn fixtures_settings_match_defaults_and_configured() {
    let raw = std::fs::read_to_string(fixtures_dir().join("settings.json")).unwrap();
    let fixture: SettingsFixture = serde_json::from_str(&raw).unwrap();
    assert_eq!(fixture.autonomy_modes.len(), 3);
    assert_eq!(fixture.default, Settings::default());
    assert!(!fixture.default.onboarding_completed);
    assert!(!fixture.default.capture_response_bodies);
    assert_eq!(fixture.configured.autonomy_mode, AutonomyMode::Strict);
    assert_eq!(
        fixture.configured.screenshot_default_format,
        ScreenshotFormat::Webp
    );
}

#[test]
fn fixtures_errors_cover_all_outcomes() {
    let raw = std::fs::read_to_string(fixtures_dir().join("errors.json")).unwrap();
    let errors: Vec<ProtocolError> = serde_json::from_str(&raw).unwrap();
    let outcomes: HashSet<_> = errors.iter().map(|e| e.outcome).collect();
    assert!(outcomes.contains(&Outcome::NotStarted));
    assert!(outcomes.contains(&Outcome::Completed));
    assert!(outcomes.contains(&Outcome::Unknown));

    for err in errors {
        let json = serde_json::to_string(&err).unwrap();
        let back: ProtocolError = serde_json::from_str(&json).unwrap();
        assert_eq!(back, err);
    }
}

#[test]
fn fixtures_envelopes_cover_all_18_kinds_and_round_trip() {
    let raw = std::fs::read_to_string(fixtures_dir().join("envelopes.json")).unwrap();
    let envelopes: Vec<Envelope> = serde_json::from_str(&raw).unwrap();
    let kinds: HashSet<&str> = envelopes.iter().map(Envelope::kind).collect();
    let expected = [
        "hello",
        "hello_ack",
        "auth_challenge",
        "auth_response",
        "auth_error",
        "resume_sessions_request",
        "resume_sessions_response",
        "client_disconnected",
        "request",
        "stage_files_request",
        "stage_files_response",
        "upload_dispatch",
        "response",
        "event",
        "cancel",
        "session_closed",
        "ping",
        "pong",
    ];
    for kind in expected {
        assert!(kinds.contains(kind), "missing envelope kind: {kind}");
    }
    assert_eq!(kinds.len(), 18);

    for env in &envelopes {
        assert_eq!(env.version(), 1);
        env.validate_for_v1().unwrap();
        let json = serde_json::to_string(env).unwrap();
        let back: Envelope = serde_json::from_str(&json).unwrap();
        assert_eq!(&back, env);
    }

    // Verify sync framing round-trip over every envelope.
    let mut buf = Vec::new();
    for env in &envelopes {
        write_frame(&mut buf, env, MAX_NATIVE_TO_EXT_BYTES).unwrap();
    }
    let mut cursor = Cursor::new(buf);
    let mut decoded = Vec::new();
    while let Some(env) = read_frame::<_, Envelope>(&mut cursor, MAX_NATIVE_TO_EXT_BYTES).unwrap() {
        decoded.push(env);
    }
    assert_eq!(decoded, envelopes);
}

#[test]
fn fixtures_commands_cover_all_23_tools_and_round_trip() {
    let raw = std::fs::read_to_string(fixtures_dir().join("commands.json")).unwrap();
    let entries: Vec<CommandFixtureEntry> = serde_json::from_str(&raw).unwrap();
    assert!(entries.len() >= CommandName::ALL.len());

    let mut seen_req = HashSet::new();
    let mut seen_res = HashSet::new();
    for entry in &entries {
        assert_eq!(entry.request.name(), entry.response.name());
        seen_req.insert(entry.request.name());
        seen_res.insert(entry.response.name());

        let req_json = serde_json::to_string(&entry.request).unwrap();
        let req_back: CommandRequest = serde_json::from_str(&req_json).unwrap();
        assert_eq!(req_back, entry.request);

        let res_json = serde_json::to_string(&entry.response).unwrap();
        let res_back: CommandResponse = serde_json::from_str(&res_json).unwrap();
        assert_eq!(res_back, entry.response);
    }

    assert_eq!(CommandName::ALL.len(), 23);
    assert_eq!(seen_req.len(), CommandName::ALL.len());
    assert_eq!(seen_res.len(), CommandName::ALL.len());
    for name in CommandName::ALL {
        assert!(
            seen_req.contains(&name),
            "missing request fixture for {name:?}"
        );
        assert!(
            seen_res.contains(&name),
            "missing response fixture for {name:?}"
        );
    }

    // Guard v0.1.3 compact and inline-snapshot fixture variants against accidental removal.
    assert!(
        entries.iter().any(|e| matches!(
            &e.request,
            CommandRequest::BrowserSnapshot(inp) if inp.compact == Some(true)
        )),
        "commands.json must include a browser_snapshot fixture with compact: true"
    );
    assert!(
        entries.iter().any(|e| matches!(
            &e.request,
            CommandRequest::BrowserClick(inp) if inp.include_snapshot == Some(true)
        )),
        "commands.json must include an action fixture with includeSnapshot: true"
    );
    assert!(
        entries.iter().any(|e| matches!(
            &e.response,
            CommandResponse::BrowserClick(out) if out.delta.snapshot.is_some()
        )),
        "commands.json must include an ActionDelta fixture with snapshot present"
    );
    assert!(
        entries.iter().any(|e| matches!(
            &e.response,
            CommandResponse::BrowserClick(out) if out.delta.snapshot_skipped_reason.is_some()
        )),
        "commands.json must include an ActionDelta fixture with snapshotSkippedReason present"
    );

    // Ensure all DownloadAttributionConfidence values appear in fixtures.
    let dl_entry = entries
        .iter()
        .find_map(|e| match &e.response {
            CommandResponse::BrowserDownloads(out) => Some(out),
            _ => None,
        })
        .unwrap();
    let conf: HashSet<_> = dl_entry
        .downloads
        .iter()
        .map(|d| d.attribution_confidence)
        .collect();
    assert_eq!(conf.len(), 4);
}

#[test]
fn fixtures_invalid_are_all_rejected_by_rust() {
    let raw = std::fs::read_to_string(fixtures_dir().join("invalid.json")).unwrap();
    let cases: Vec<InvalidFixtureEntry> = serde_json::from_str(&raw).unwrap();
    assert!(cases.len() >= 25);

    for case in cases {
        let rejected = match case.schema.as_str() {
            "envelope.input" | "envelope.output" | "envelope.rust_only" => {
                match serde_json::from_value::<Envelope>(case.value) {
                    Ok(env) => env.validate_for_v1().is_err(),
                    Err(_) => true,
                }
            }
            "commands.input" => serde_json::from_value::<CommandRequest>(case.value).is_err(),
            "commands.output" => serde_json::from_value::<CommandResponse>(case.value).is_err(),
            "settings" => serde_json::from_value::<Settings>(case.value).is_err(),
            other => panic!("unknown schema target in invalid.json: {other}"),
        };
        assert!(rejected, "invalid fixture {:?} was accepted!", case.id);
    }
}

struct InterruptedReader {
    data: Vec<u8>,
    pos: usize,
    fail_next: bool,
}

impl Read for InterruptedReader {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.fail_next {
            self.fail_next = false;
            return Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"));
        }
        self.fail_next = true;
        if self.pos >= self.data.len() {
            return Ok(0);
        }
        let take = buf.len().min(1);
        buf[0] = self.data[self.pos];
        self.pos += take;
        Ok(take)
    }
}

struct InterruptedWriter {
    data: Vec<u8>,
    fail_next: bool,
}

impl Write for InterruptedWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.fail_next {
            self.fail_next = false;
            return Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"));
        }
        self.fail_next = true;
        let take = buf.len().min(1);
        self.data.extend_from_slice(&buf[..take]);
        Ok(take)
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.fail_next {
            self.fail_next = false;
            return Err(io::Error::new(io::ErrorKind::Interrupted, "EINTR"));
        }
        Ok(())
    }
}

#[test]
fn framing_edge_cases_sync() {
    let mut empty = Cursor::new(Vec::<u8>::new());
    assert!(
        read_frame::<_, Envelope>(&mut empty, 1024)
            .unwrap()
            .is_none()
    );

    let mut zero_len = Cursor::new(0u32.to_le_bytes().to_vec());
    assert!(matches!(
        read_frame::<_, Envelope>(&mut zero_len, 1024),
        Err(FramingError::EmptyFrame)
    ));
    assert!(matches!(
        decode_frame::<Envelope>(b"", 1024),
        Err(FramingError::EmptyFrame)
    ));

    let huge = u32::MAX.to_le_bytes().to_vec();
    let mut huge_reader = Cursor::new(huge);
    assert!(matches!(
        read_frame::<_, Envelope>(&mut huge_reader, 1024),
        Err(FramingError::FrameTooLarge {
            max_bytes: 1024,
            ..
        })
    ));

    let mut short_hdr = Cursor::new(vec![1u8, 2u8]);
    assert!(matches!(
        read_frame::<_, Envelope>(&mut short_hdr, 1024),
        Err(FramingError::TruncatedFrame {
            expected: 4,
            actual: 2
        })
    ));

    let mut short_payload = Vec::new();
    short_payload.extend_from_slice(&10u32.to_le_bytes());
    short_payload.extend_from_slice(b"{}");
    let mut short_reader = Cursor::new(short_payload);
    assert!(matches!(
        read_frame::<_, Envelope>(&mut short_reader, 1024),
        Err(FramingError::TruncatedFrame {
            expected: 10,
            actual: 2
        })
    ));

    let mut bom_payload = vec![0xEF, 0xBB, 0xBF];
    bom_payload.extend_from_slice(br#"{"v":1,"kind":"ping","id":"p1","timestampMs":42}"#);
    assert!(matches!(
        decode_frame::<Envelope>(&bom_payload, 1024),
        Err(FramingError::Utf8Bom)
    ));

    let invalid_utf8 = vec![0xFFu8, 0xFEu8, 0xFDu8];
    assert!(matches!(
        decode_frame::<Envelope>(&invalid_utf8, 1024),
        Err(FramingError::InvalidUtf8(_))
    ));

    let ping = Envelope::Ping(PingEnvelope {
        v: 1,
        id: "p1".to_owned(),
        timestamp_ms: SafeU64::new(42).unwrap(),
    });
    let payload_len = serde_json::to_vec(&ping).unwrap().len();
    let encoded = encode_frame(&ping, payload_len).unwrap();
    assert_eq!(encoded.len(), 4 + payload_len);
    assert!(matches!(
        encode_frame(&ping, payload_len - 1),
        Err(FramingError::FrameTooLarge { .. })
    ));

    let mut intr_writer = InterruptedWriter {
        data: Vec::new(),
        fail_next: true,
    };
    write_frame(&mut intr_writer, &ping, payload_len).unwrap();
    let mut intr_reader = InterruptedReader {
        data: intr_writer.data,
        pos: 0,
        fail_next: true,
    };
    assert_eq!(
        read_frame::<_, Envelope>(&mut intr_reader, payload_len)
            .unwrap()
            .unwrap(),
        ping
    );
}

#[tokio::test]
async fn framing_edge_cases_and_round_trip_async() {
    let ping = Envelope::Ping(PingEnvelope {
        v: 1,
        id: "p_async".to_owned(),
        timestamp_ms: SafeU64::new(99).unwrap(),
    });
    let pong = Envelope::Pong(PongEnvelope {
        v: 1,
        id: "p_async".to_owned(),
        timestamp_ms: SafeU64::new(100).unwrap(),
    });

    let mut wire = Vec::new();
    write_frame_async(&mut wire, &ping, MAX_NATIVE_TO_EXT_BYTES)
        .await
        .unwrap();
    write_frame_async(&mut wire, &pong, MAX_NATIVE_TO_EXT_BYTES)
        .await
        .unwrap();

    let mut reader = Cursor::new(wire);
    assert_eq!(
        read_frame_async::<_, Envelope>(&mut reader, MAX_NATIVE_TO_EXT_BYTES)
            .await
            .unwrap()
            .unwrap(),
        ping
    );
    assert_eq!(
        read_frame_async::<_, Envelope>(&mut reader, MAX_NATIVE_TO_EXT_BYTES)
            .await
            .unwrap()
            .unwrap(),
        pong
    );
    assert!(
        read_frame_async::<_, Envelope>(&mut reader, MAX_NATIVE_TO_EXT_BYTES)
            .await
            .unwrap()
            .is_none()
    );

    let mut huge = Cursor::new(u32::MAX.to_le_bytes().to_vec());
    assert!(matches!(
        read_frame_async::<_, Envelope>(&mut huge, 256).await,
        Err(FramingError::FrameTooLarge { max_bytes: 256, .. })
    ));

    let mut zero = Cursor::new(0u32.to_le_bytes().to_vec());
    assert!(matches!(
        read_frame_async::<_, Envelope>(&mut zero, 256).await,
        Err(FramingError::EmptyFrame)
    ));

    let mut short_payload = Vec::new();
    short_payload.extend_from_slice(&12u32.to_le_bytes());
    short_payload.extend_from_slice(b"{\"v\":");
    let mut truncated = Cursor::new(short_payload);
    assert!(matches!(
        read_frame_async::<_, Envelope>(&mut truncated, 256).await,
        Err(FramingError::TruncatedFrame {
            expected: 12,
            actual: 5
        })
    ));
}

#[test]
fn all_wait_condition_variants_round_trip() {
    let conditions = vec![
        WaitCondition::RefState {
            element_ref: ElementRef::new("@e1").unwrap(),
            state: ElementWaitState::Visible,
            expected_attachment_generation: AttachmentGeneration::from_u64(2),
        },
        WaitCondition::Text {
            text: "Saved".to_owned(),
            present: true,
        },
        WaitCondition::Url {
            pattern: "https://example.com/done".to_owned(),
            exact: Some(true),
        },
        WaitCondition::LoadState {
            state: LoadState::NetworkIdle,
        },
        WaitCondition::Dialog { active: true },
        WaitCondition::Download {
            state: DownloadState::Complete,
            filename_contains: Some(".csv".to_owned()),
        },
        WaitCondition::Approval {
            approval_id: ApprovalId::new("appr_1").unwrap(),
            target_status: Some(ApprovalStatus::Approved),
        },
    ];

    for cond in conditions {
        let json = serde_json::to_string(&cond).unwrap();
        let back: WaitCondition = serde_json::from_str(&json).unwrap();
        assert_eq!(back, cond);
    }
}

#[test]
fn envelope_validate_for_v1_checks_versions_and_ranges() {
    let bad_v = Envelope::Ping(PingEnvelope {
        v: 2,
        id: "p2".to_owned(),
        timestamp_ms: SafeU64::new(10).unwrap(),
    });
    assert_eq!(
        bad_v.validate_for_v1().unwrap_err().code,
        ErrorCode::ProtocolVersionMismatch
    );

    let inverted_hello = Envelope::Hello(HelloEnvelope {
        v: 1,
        client_name: "agy-mcp".to_owned(),
        client_version: "0.1.0".to_owned(),
        min_protocol_version: 2,
        max_protocol_version: 1,
        client_nonce: "0".repeat(64),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: vec![],
    });
    assert_eq!(
        inverted_hello.validate_for_v1().unwrap_err().code,
        ErrorCode::ProtocolVersionMismatch
    );

    let disjoint_hello = Envelope::Hello(HelloEnvelope {
        v: 1,
        client_name: "agy-mcp".to_owned(),
        client_version: "0.1.0".to_owned(),
        min_protocol_version: 2,
        max_protocol_version: 2,
        client_nonce: "0".repeat(64),
        profile_id: None,
        browser_session_id: None,
        instance_id: None,
        host_generation: None,
        capabilities: vec![],
    });
    assert_eq!(
        disjoint_hello.validate_for_v1().unwrap_err().code,
        ErrorCode::ProtocolVersionMismatch
    );

    let bad_ack = Envelope::HelloAck(HelloAckEnvelope {
        v: 1,
        negotiated_version: 2,
        connection_id: ConnectionId::new("conn_1").unwrap(),
        profile_id: ProfileId::new("default").unwrap(),
        browser_session_id: BrowserSessionId::new("bsess_1").unwrap(),
        host_generation: HostGeneration::from_u64(1),
        instance_id: InstanceId::new("inst_1").unwrap(),
        staging_root: None,
        resumed_sessions: vec![],
        capabilities: vec![],
    });
    assert_eq!(
        bad_ack.validate_for_v1().unwrap_err().code,
        ErrorCode::ProtocolVersionMismatch
    );
}

#[test]
fn truncate_metadata_handles_unicode_scalar_values() {
    let short = "hello world";
    let (s, trunc) = truncate_metadata(short);
    assert_eq!(s, short);
    assert!(!trunc);

    let exact_emoji = "😀".repeat(MAX_TAB_METADATA_LEN);
    let (s, trunc) = truncate_metadata(&exact_emoji);
    assert_eq!(s.chars().count(), MAX_TAB_METADATA_LEN);
    assert!(!trunc);

    let over_emoji = "😀".repeat(MAX_TAB_METADATA_LEN + 5);
    let (s, trunc) = truncate_metadata(&over_emoji);
    assert_eq!(s.chars().count(), MAX_TAB_METADATA_LEN);
    assert!(trunc);
}

#[test]
fn transport_direction_rules_enforce_channel_isolation() {
    let upload = Envelope::UploadDispatch(UploadDispatchEnvelope {
        v: 1,
        id: "u1".to_owned(),
        client_session_id: "c1".to_owned(),
        connection_id: Some(ConnectionId::new("conn_1").unwrap()),
        profile_id: Some(ProfileId::new("default").unwrap()),
        session: SessionHandle::new("sess_1").unwrap(),
        tab_id: 1,
        target: RefTarget::Ref {
            element_ref: ElementRef::new("@e1").unwrap(),
            frame_id: None,
            expected_attachment_generation: AttachmentGeneration::from_u64(1),
            expected_document_generation: None,
        },
        staging_ids: vec![StagingId::new("stg_1").unwrap()],
        resolved_files: vec![StagedFileEntry {
            staging_id: StagingId::new("stg_1").unwrap(),
            staged_path: "/var/lib/agy-chrome/staging/c1/stg_1".to_owned(),
            file_name: "a.txt".to_owned(),
            byte_size: SafeU64::new(5).unwrap(),
        }],
        dispatch_events: None,
        include_snapshot: None,
        deadline_ms: SafeU64::new(30_000).unwrap(),
        approval_continuation: None,
    });
    assert!(
        upload
            .validate_for_transport(TransportDirection::NmhHostToExt)
            .is_ok()
    );
    assert!(
        upload
            .validate_for_transport(TransportDirection::IpcClientToHost)
            .is_err()
    );
    assert!(
        upload
            .validate_for_transport(TransportDirection::IpcHostToClient)
            .is_err()
    );
    assert!(
        upload
            .validate_for_transport(TransportDirection::NmhExtToHost)
            .is_err()
    );

    let stage_req = Envelope::StageFilesRequest(StageFilesRequestEnvelope {
        v: 1,
        id: "s1".to_owned(),
        client_session_id: "c1".to_owned(),
        source_paths: vec!["/srv/uploads/a.txt".to_owned()],
    });
    assert!(
        stage_req
            .validate_for_transport(TransportDirection::IpcClientToHost)
            .is_ok()
    );
    assert!(
        stage_req
            .validate_for_transport(TransportDirection::NmhHostToExt)
            .is_err()
    );
    assert!(
        stage_req
            .validate_for_transport(TransportDirection::NmhExtToHost)
            .is_err()
    );

    let stage_res = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
        v: 1,
        id: "s1".to_owned(),
        body: StageFilesBody::Ok {
            staged: vec![StagedFileSummary {
                staging_id: StagingId::new("stg_1").unwrap(),
                file_name: "a.txt".to_owned(),
                byte_size: SafeU64::new(5).unwrap(),
            }],
        },
    });
    assert!(
        stage_res
            .validate_for_transport(TransportDirection::IpcHostToClient)
            .is_ok()
    );
    assert!(
        stage_res
            .validate_for_transport(TransportDirection::NmhHostToExt)
            .is_err()
    );

    let partial_nmh_hello = Envelope::Hello(HelloEnvelope {
        v: 1,
        client_name: "agy-ext".to_owned(),
        client_version: "0.1.0".to_owned(),
        min_protocol_version: 1,
        max_protocol_version: 1,
        client_nonce: "0".repeat(64),
        profile_id: Some(ProfileId::new("default").unwrap()),
        browser_session_id: None,
        instance_id: Some(InstanceId::new("inst_1").unwrap()),
        host_generation: None,
        capabilities: vec![],
    });
    assert!(
        partial_nmh_hello
            .validate_for_transport(TransportDirection::NmhExtToHost)
            .is_err()
    );
}

#[test]
fn rejected_hex64_errors_redact_secret_value() {
    let secret = "SECRET_SHOULD_NOT_LEAK_123456";
    let payload = serde_json::json!({
        "v": 1,
        "kind": "auth_response",
        "connectionId": "conn_1",
        "clientProof": secret,
    });
    let err = serde_json::from_value::<Envelope>(payload)
        .unwrap_err()
        .to_string();
    assert!(!err.contains(secret), "error leaked credential: {err}");
    assert!(err.contains("redacted"), "expected redaction note: {err}");
}

#[test]
fn exhaustive_18_by_4_transport_matrix() {
    use TransportDirection::*;
    let hex_a = "a".repeat(64);
    let hex_b = "b".repeat(64);
    let claim = ResumeCredentialClaim {
        session: SessionHandle::new("sess_1").unwrap(),
        resume_credential: hex_a.clone(),
    };
    let resumed = ResumedSessionInfo {
        session: SessionHandle::new("sess_1").unwrap(),
        lease_generation: LeaseGeneration::from_u64(1),
        resume_credential: hex_b.clone(),
    };
    let ref_target = RefTarget::Ref {
        element_ref: ElementRef::new("@e1").unwrap(),
        frame_id: None,
        expected_attachment_generation: AttachmentGeneration::from_u64(1),
        expected_document_generation: None,
    };

    let cases: Vec<(Envelope, [bool; 4])> = vec![
        // [IpcClientToHost, IpcHostToClient, NmhHostToExt, NmhExtToHost]
        (
            Envelope::Hello(HelloEnvelope {
                v: 1,
                client_name: "c".to_owned(),
                client_version: "0.1.0".to_owned(),
                min_protocol_version: 1,
                max_protocol_version: 1,
                client_nonce: hex_a.clone(),
                profile_id: Some(ProfileId::new("default").unwrap()),
                browser_session_id: Some(BrowserSessionId::new("bsess_1").unwrap()),
                instance_id: Some(InstanceId::new("inst_1").unwrap()),
                host_generation: None,
                capabilities: vec![],
            }),
            [true, false, false, true],
        ),
        (
            Envelope::HelloAck(HelloAckEnvelope {
                v: 1,
                negotiated_version: 1,
                connection_id: ConnectionId::new("conn_1").unwrap(),
                profile_id: ProfileId::new("default").unwrap(),
                browser_session_id: BrowserSessionId::new("bsess_1").unwrap(),
                host_generation: HostGeneration::from_u64(1),
                instance_id: InstanceId::new("inst_host").unwrap(),
                staging_root: None,
                resumed_sessions: vec![],
                capabilities: vec![],
            }),
            [false, true, true, false],
        ),
        (
            Envelope::AuthChallenge(AuthChallengeEnvelope {
                v: 1,
                connection_id: ConnectionId::new("conn_1").unwrap(),
                server_nonce: hex_a.clone(),
                server_proof: hex_b.clone(),
            }),
            [false, true, false, false],
        ),
        (
            Envelope::AuthResponse(AuthResponseEnvelope {
                v: 1,
                connection_id: ConnectionId::new("conn_1").unwrap(),
                client_session_id: "cs1".to_owned(),
                client_proof: hex_a.clone(),
                resume_credentials: None,
            }),
            [true, false, false, false],
        ),
        (
            Envelope::AuthError(AuthErrorEnvelope {
                v: 1,
                code: AuthErrorCode::AuthFailed,
                message: "nope".to_owned(),
            }),
            [false, true, true, false],
        ),
        (
            Envelope::ResumeSessionsRequest(ResumeSessionsRequestEnvelope {
                v: 1,
                id: "r1".to_owned(),
                client_session_id: "cs1".to_owned(),
                connection_id: ConnectionId::new("conn_1").unwrap(),
                claims: vec![claim],
            }),
            [false, false, true, false],
        ),
        (
            Envelope::ResumeSessionsResponse(ResumeSessionsResponseEnvelope {
                v: 1,
                id: "r1".to_owned(),
                connection_id: ConnectionId::new("conn_1").unwrap(),
                resumed: vec![resumed],
            }),
            [false, false, false, true],
        ),
        (
            Envelope::ClientDisconnected(ClientDisconnectedEnvelope {
                v: 1,
                client_session_id: "cs1".to_owned(),
                connection_id: ConnectionId::new("conn_1").unwrap(),
                reason: "eof".to_owned(),
            }),
            [false, false, true, false],
        ),
        (
            Envelope::Request(RequestEnvelope {
                v: 1,
                id: "q1".to_owned(),
                client_session_id: "cs1".to_owned(),
                connection_id: None,
                profile_id: None,
                session: None,
                command: CommandRequest::BrowserStatus(StatusInput {}),
                deadline_ms: SafeU64::new(1000).unwrap(),
                approval_continuation: None,
            }),
            [true, false, false, false],
        ),
        (
            Envelope::Request(RequestEnvelope {
                v: 1,
                id: "q2".to_owned(),
                client_session_id: "cs1".to_owned(),
                connection_id: Some(ConnectionId::new("conn_1").unwrap()),
                profile_id: None,
                session: None,
                command: CommandRequest::BrowserStatus(StatusInput {}),
                deadline_ms: SafeU64::new(1000).unwrap(),
                approval_continuation: None,
            }),
            [false, false, true, false],
        ),
        (
            Envelope::StageFilesRequest(StageFilesRequestEnvelope {
                v: 1,
                id: "sf1".to_owned(),
                client_session_id: "cs1".to_owned(),
                source_paths: vec!["/srv/a.txt".to_owned()],
            }),
            [true, false, false, false],
        ),
        (
            Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                v: 1,
                id: "sf1".to_owned(),
                body: StageFilesBody::Ok {
                    staged: vec![StagedFileSummary {
                        staging_id: StagingId::new("stg_1").unwrap(),
                        file_name: "a.txt".to_owned(),
                        byte_size: SafeU64::new(1).unwrap(),
                    }],
                },
            }),
            [false, true, false, false],
        ),
        (
            Envelope::UploadDispatch(UploadDispatchEnvelope {
                v: 1,
                id: "u1".to_owned(),
                client_session_id: "cs1".to_owned(),
                connection_id: Some(ConnectionId::new("conn_1").unwrap()),
                profile_id: None,
                session: SessionHandle::new("sess_1").unwrap(),
                tab_id: 1,
                target: ref_target.clone(),
                staging_ids: vec![StagingId::new("stg_1").unwrap()],
                resolved_files: vec![StagedFileEntry {
                    staging_id: StagingId::new("stg_1").unwrap(),
                    staged_path: "/var/lib/agy-chrome/staging/c1/stg_1".to_owned(),
                    file_name: "a.txt".to_owned(),
                    byte_size: SafeU64::new(1).unwrap(),
                }],
                dispatch_events: None,
                include_snapshot: None,
                deadline_ms: SafeU64::new(1000).unwrap(),
                approval_continuation: None,
            }),
            [false, false, true, false],
        ),
        (
            Envelope::Response(ResponseEnvelope {
                v: 1,
                id: "q1".to_owned(),
                body: ResponseBody::Ok {
                    result: Box::new(CommandResponse::BrowserTabRelease(TabReleaseOutput {
                        tab_id: 1,
                        released: true,
                        closed: false,
                    })),
                },
            }),
            [false, true, false, true],
        ),
        (
            Envelope::Event(EventEnvelope {
                v: 1,
                seq: SequenceNumber::from_u64(1),
                timestamp_ms: SafeU64::new(100).unwrap(),
                event: BridgeEvent::SessionResumed {
                    profile_id: ProfileId::new("default").unwrap(),
                    browser_session_id: BrowserSessionId::new("bsess_1").unwrap(),
                },
            }),
            [false, true, false, true],
        ),
        (
            Envelope::Cancel(CancelEnvelope {
                v: 1,
                request_id: "q1".to_owned(),
                client_session_id: "cs1".to_owned(),
                reason: None,
            }),
            [true, false, true, false],
        ),
        (
            Envelope::SessionClosed(SessionClosedEnvelope {
                v: 1,
                client_session_id: "cs1".to_owned(),
                session: None,
                tab_ids: vec![],
                lease_generation: None,
                reason: "closed".to_owned(),
            }),
            [false, true, true, true],
        ),
        (
            Envelope::Ping(PingEnvelope {
                v: 1,
                id: "p1".to_owned(),
                timestamp_ms: SafeU64::new(1).unwrap(),
            }),
            [true, true, true, true],
        ),
        (
            Envelope::Pong(PongEnvelope {
                v: 1,
                id: "p1".to_owned(),
                timestamp_ms: SafeU64::new(1).unwrap(),
            }),
            [true, true, true, true],
        ),
    ];

    let kinds: HashSet<_> = cases.iter().map(|(e, _)| e.kind()).collect();
    assert_eq!(kinds.len(), 18);

    let dirs = [IpcClientToHost, IpcHostToClient, NmhHostToExt, NmhExtToHost];
    for (env, expected) in &cases {
        for (dir, allow) in dirs.iter().zip(expected.iter()) {
            let ok = env.validate_for_transport(*dir).is_ok();
            assert_eq!(
                ok,
                *allow,
                "kind={} dir={dir:?}: expected {allow}, got {ok}",
                env.kind()
            );
        }
    }

    // HostDraining is allowed on NmhHostToExt & IpcHostToClient, rejected on NmhExtToHost.
    let draining = Envelope::Event(EventEnvelope {
        v: 1,
        seq: SequenceNumber::from_u64(2),
        timestamp_ms: SafeU64::new(100).unwrap(),
        event: BridgeEvent::HostDraining {
            host_generation: HostGeneration::from_u64(1),
            reason: "upgrade".to_owned(),
            deadline_ms: SafeU64::new(5000).unwrap(),
        },
    });
    assert!(draining.validate_for_transport(NmhHostToExt).is_ok());
    assert!(draining.validate_for_transport(IpcHostToClient).is_ok());
    assert!(draining.validate_for_transport(NmhExtToHost).is_err());
    assert!(draining.validate_for_transport(IpcClientToHost).is_err());

    // Generic BrowserUploadFiles request is allowed on IPC client->host, rejected on NMH host->ext.
    let generic_upload = Envelope::Request(RequestEnvelope {
        v: 1,
        id: "qu1".to_owned(),
        client_session_id: "cs1".to_owned(),
        connection_id: None,
        profile_id: None,
        session: None,
        command: CommandRequest::BrowserUploadFiles(UploadFilesInput {
            tab_id: 1,
            target: ref_target.clone(),
            staging_ids: vec![StagingId::new("stg_1").unwrap()],
            dispatch_events: None,
            include_snapshot: None,
        }),
        deadline_ms: SafeU64::new(1000).unwrap(),
        approval_continuation: None,
    });
    assert!(
        generic_upload
            .validate_for_transport(IpcClientToHost)
            .is_ok()
    );
    assert!(generic_upload.validate_for_transport(NmhHostToExt).is_err());

    // UploadDispatch with duplicate or mismatched stagingIds fails validate_for_v1.
    let dup_upload = Envelope::UploadDispatch(UploadDispatchEnvelope {
        v: 1,
        id: "u_dup".to_owned(),
        client_session_id: "cs1".to_owned(),
        connection_id: Some(ConnectionId::new("conn_1").unwrap()),
        profile_id: None,
        session: SessionHandle::new("sess_1").unwrap(),
        tab_id: 1,
        target: ref_target,
        staging_ids: vec![
            StagingId::new("stg_1").unwrap(),
            StagingId::new("stg_1").unwrap(),
        ],
        resolved_files: vec![
            StagedFileEntry {
                staging_id: StagingId::new("stg_1").unwrap(),
                staged_path: "/var/lib/agy-chrome/staging/c1/stg_1".to_owned(),
                file_name: "a.txt".to_owned(),
                byte_size: SafeU64::new(1).unwrap(),
            },
            StagedFileEntry {
                staging_id: StagingId::new("stg_1").unwrap(),
                staged_path: "/var/lib/agy-chrome/staging/c1/stg_1".to_owned(),
                file_name: "a.txt".to_owned(),
                byte_size: SafeU64::new(1).unwrap(),
            },
        ],
        dispatch_events: None,
        include_snapshot: None,
        deadline_ms: SafeU64::new(1000).unwrap(),
        approval_continuation: None,
    });
    assert!(dup_upload.validate_for_v1().is_err());

    // Directly constructed invalid APPROVAL_PENDING error fails outbound validate_for_v1.
    let bad_appr = Envelope::Response(ResponseEnvelope {
        v: 1,
        id: "bad_appr".to_owned(),
        body: ResponseBody::Error {
            error: ProtocolError::new(
                ErrorCode::ApprovalPending,
                "missing details",
                false,
                Outcome::NotStarted,
            ),
        },
    });
    assert!(bad_appr.validate_for_v1().is_err());

    let valid_appr = Envelope::Response(ResponseEnvelope {
        v: 1,
        id: "ok_appr".to_owned(),
        body: ResponseBody::Error {
            error: ProtocolError::approval_pending(
                "approval required",
                ApprovalPendingDetails {
                    approval_id: ApprovalId::new("appr_1").unwrap(),
                    operation_id: OperationId::new("op_1").unwrap(),
                    expires_at_ms: SafeU64::new(1_767_000_120_000).unwrap(),
                },
            ),
        },
    });
    assert!(valid_appr.validate_for_v1().is_ok());

    // Outbound empty/duplicate array checks fail validate_for_v1.
    let empty_stage_req = Envelope::StageFilesRequest(StageFilesRequestEnvelope {
        v: 1,
        id: "sf_empty".to_owned(),
        client_session_id: "cs1".to_owned(),
        source_paths: vec![],
    });
    assert!(empty_stage_req.validate_for_v1().is_err());

    let empty_resume = Envelope::ResumeSessionsRequest(ResumeSessionsRequestEnvelope {
        v: 1,
        id: "rs_empty".to_owned(),
        client_session_id: "cs1".to_owned(),
        connection_id: ConnectionId::new("conn_1").unwrap(),
        claims: vec![],
    });
    assert!(empty_resume.validate_for_v1().is_err());

    let empty_stage_resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
        v: 1,
        id: "sfr_empty".to_owned(),
        body: StageFilesBody::Ok { staged: vec![] },
    });
    assert!(empty_stage_resp.validate_for_v1().is_err());
}

#[test]
fn snapshot_skip_reason_inline_snapshot_and_compact_round_trip() {
    let reasons = [
        SnapshotSkipReason::DialogActive,
        SnapshotSkipReason::NavigationPending,
        SnapshotSkipReason::DeadlineInsufficient,
        SnapshotSkipReason::BlockedOrigin,
        SnapshotSkipReason::AuthorityChanged,
        SnapshotSkipReason::TabBusy,
        SnapshotSkipReason::OutputBudgetExceeded,
        SnapshotSkipReason::CaptureFailed,
    ];
    let mut seen = HashSet::new();
    for variant in reasons {
        // Exhaustive match guarantees new variants cannot bypass this test.
        let expected_wire = match variant {
            SnapshotSkipReason::DialogActive => "dialog_active",
            SnapshotSkipReason::NavigationPending => "navigation_pending",
            SnapshotSkipReason::DeadlineInsufficient => "deadline_insufficient",
            SnapshotSkipReason::BlockedOrigin => "blocked_origin",
            SnapshotSkipReason::AuthorityChanged => "authority_changed",
            SnapshotSkipReason::TabBusy => "tab_busy",
            SnapshotSkipReason::OutputBudgetExceeded => "output_budget_exceeded",
            SnapshotSkipReason::CaptureFailed => "capture_failed",
        };
        assert!(seen.insert(expected_wire));
        let val = serde_json::to_value(variant).unwrap();
        assert_eq!(val, serde_json::Value::String(expected_wire.to_owned()));
        let back: SnapshotSkipReason = serde_json::from_value(val).unwrap();
        assert_eq!(back, variant);
    }
    assert_eq!(seen.len(), 8);

    // Compact snapshot input omits field when None and round-trips when Some(true).
    let snap_in_default = SnapshotInput {
        tab_id: 1,
        include_hidden: None,
        max_depth: None,
        max_nodes: None,
        frame_id: None,
        interactive_only: None,
        compact: None,
    };
    let snap_json_default = serde_json::to_value(&snap_in_default).unwrap();
    assert!(snap_json_default.get("compact").is_none());

    let snap_in_compact = SnapshotInput {
        compact: Some(true),
        ..snap_in_default
    };
    let snap_json_compact = serde_json::to_string(&snap_in_compact).unwrap();
    assert_eq!(
        serde_json::from_str::<SnapshotInput>(&snap_json_compact).unwrap(),
        snap_in_compact
    );

    // includeSnapshot omits when None, serializes false when Some(false), and round-trips Some(true).
    let click_in_none = ClickInput {
        tab_id: 42,
        target: RefTarget::Ref {
            element_ref: ElementRef::new("@e1").unwrap(),
            frame_id: None,
            expected_attachment_generation: AttachmentGeneration::from_u64(1),
            expected_document_generation: None,
        },
        button: None,
        click_count: None,
        modifiers: None,
        force: None,
        include_snapshot: None,
    };
    let click_none_val = serde_json::to_value(&click_in_none).unwrap();
    assert!(click_none_val.get("includeSnapshot").is_none());

    let click_in_false = ClickInput {
        include_snapshot: Some(false),
        ..click_in_none.clone()
    };
    let click_false_val = serde_json::to_value(&click_in_false).unwrap();
    assert_eq!(click_false_val["includeSnapshot"], serde_json::json!(false));
    assert_eq!(
        serde_json::from_value::<ClickInput>(click_false_val).unwrap(),
        click_in_false
    );

    let click_in = ClickInput {
        include_snapshot: Some(true),
        ..click_in_none
    };
    let click_json = serde_json::to_string(&click_in).unwrap();
    assert_eq!(
        serde_json::from_str::<ClickInput>(&click_json).unwrap(),
        click_in
    );

    // Parameterized check: all 10 ActionDelta-returning inputs accept includeSnapshot: true.
    let ref_target_json = serde_json::json!({
        "type": "ref",
        "ref": "@e1",
        "expectedAttachmentGeneration": "1"
    });
    let action_inputs = [
        serde_json::json!({"tool": "browser_navigate", "params": {"tabId": 1, "action": "reload", "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_click", "params": {"tabId": 1, "target": ref_target_json, "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_type", "params": {"tabId": 1, "text": "hi", "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_press_key", "params": {"tabId": 1, "key": "Enter", "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_fill_form", "params": {"tabId": 1, "fields": [], "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_pointer", "params": {"tabId": 1, "action": "hover", "target": ref_target_json, "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_scroll", "params": {"tabId": 1, "deltaX": 0.0, "deltaY": 100.0, "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_dialog", "params": {"tabId": 1, "dialogGeneration": "1", "action": "accept", "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_upload_files", "params": {"tabId": 1, "target": ref_target_json, "stagingIds": ["stg_1"], "includeSnapshot": true}}),
        serde_json::json!({"tool": "browser_wait", "params": {"tabId": 1, "condition": {"kind": "dialog", "active": true}, "includeSnapshot": true}}),
    ];
    assert_eq!(action_inputs.len(), 10);
    for payload in action_inputs {
        let req: CommandRequest = serde_json::from_value(payload).unwrap();
        let re_val = serde_json::to_value(&req).unwrap();
        assert_eq!(re_val["params"]["includeSnapshot"], serde_json::json!(true));
    }
    let eval_with_include = serde_json::json!({
        "tool": "browser_eval",
        "params": {"tabId": 1, "expression": "1", "includeSnapshot": true}
    });
    assert!(serde_json::from_value::<CommandRequest>(eval_with_include).is_err());

    // ActionDelta with Option<Box<SnapshotOutput>> + snapshotSettled round-trips cleanly.
    let inline_snap = SnapshotOutput {
        tab_id: 42,
        document_generation: DocumentGeneration::from_u64(3),
        attachment_generation: AttachmentGeneration::from_u64(2),
        url: "https://example.com/".to_owned(),
        url_truncated: false,
        title: "Example".to_owned(),
        title_truncated: false,
        truncated: false,
        node_count: 1,
        content: UntrustedPageContent {
            origin: "https://example.com".to_owned(),
            boundary: "untrusted_rt_01".to_owned(),
            content: "[@e1] button \"Go\"".to_owned(),
        },
        refs: vec![],
    };
    let delta_with_snap = ActionDelta {
        url: "https://example.com/".to_owned(),
        url_truncated: false,
        title: "Example".to_owned(),
        title_truncated: false,
        document_generation: DocumentGeneration::from_u64(3),
        attachment_generation: Some(AttachmentGeneration::from_u64(2)),
        dialog: None,
        focused_ref: None,
        snapshot: Some(Box::new(inline_snap.clone())),
        snapshot_settled: Some(true),
        snapshot_skipped_reason: None,
        runtime_state: TabRuntimeState {
            attachment: AttachmentState::Attached,
            human_authority: HumanAuthorityState::Active,
            execution: ExecutionState::Idle,
            active_dialog_generation: None,
        },
        summary: "ok".to_owned(),
    };
    let delta_val = serde_json::to_value(&delta_with_snap).unwrap();
    assert!(delta_val.get("snapshotSkippedReason").is_none());
    assert_eq!(delta_val["snapshotSettled"], serde_json::json!(true));
    assert_eq!(delta_val["snapshot"]["refs"], serde_json::json!([]));
    let delta_back: ActionDelta = serde_json::from_value(delta_val).unwrap();
    assert_eq!(delta_back, delta_with_snap);

    // ActionDelta with snapshotSettled: false round-trips cleanly.
    let delta_unsettled = ActionDelta {
        snapshot: Some(Box::new(inline_snap)),
        snapshot_settled: Some(false),
        snapshot_skipped_reason: None,
        ..delta_with_snap.clone()
    };
    let unsettled_val = serde_json::to_value(&delta_unsettled).unwrap();
    assert_eq!(unsettled_val["snapshotSettled"], serde_json::json!(false));
    assert_eq!(
        serde_json::from_value::<ActionDelta>(unsettled_val).unwrap(),
        delta_unsettled
    );

    // ActionDelta with snapshotSkippedReason round-trips cleanly.
    let delta_skipped = ActionDelta {
        snapshot: None,
        snapshot_settled: None,
        snapshot_skipped_reason: Some(SnapshotSkipReason::DeadlineInsufficient),
        ..delta_with_snap.clone()
    };
    let skipped_val = serde_json::to_value(&delta_skipped).unwrap();
    assert!(skipped_val.get("snapshot").is_none());
    assert!(skipped_val.get("snapshotSettled").is_none());
    assert_eq!(
        skipped_val["snapshotSkippedReason"],
        serde_json::json!("deadline_insufficient")
    );
    assert_eq!(
        serde_json::from_value::<ActionDelta>(skipped_val).unwrap(),
        delta_skipped
    );

    // ActionDelta with None snapshot omits all three optional fields.
    let delta_plain = ActionDelta {
        snapshot: None,
        snapshot_settled: None,
        snapshot_skipped_reason: None,
        ..delta_with_snap
    };
    let plain_val = serde_json::to_value(&delta_plain).unwrap();
    assert!(plain_val.get("snapshot").is_none());
    assert!(plain_val.get("snapshotSettled").is_none());
    assert!(plain_val.get("snapshotSkippedReason").is_none());
    assert_eq!(
        serde_json::from_value::<ActionDelta>(plain_val).unwrap(),
        delta_plain
    );
}

#[test]
fn tab_open_inline_snapshot_and_three_state_output_round_trip() {
    assert_eq!(CommandName::ALL.len(), 23);

    // TabOpenInput omits includeSnapshot when None, preserves Some(false) and Some(true).
    let input_none = TabOpenInput {
        url: "https://example.com/start".to_owned(),
        active: None,
        claim: Some(true),
        window_id: None,
        include_snapshot: None,
    };
    let none_val = serde_json::to_value(&input_none).unwrap();
    assert!(none_val.get("includeSnapshot").is_none());
    assert_eq!(
        serde_json::from_value::<TabOpenInput>(none_val).unwrap(),
        input_none
    );

    let input_false = TabOpenInput {
        include_snapshot: Some(false),
        ..input_none.clone()
    };
    let false_val = serde_json::to_value(&input_false).unwrap();
    assert_eq!(false_val["includeSnapshot"], serde_json::json!(false));
    assert_eq!(
        serde_json::from_value::<TabOpenInput>(false_val).unwrap(),
        input_false
    );

    let input_true = TabOpenInput {
        include_snapshot: Some(true),
        ..input_none
    };
    let true_val = serde_json::to_value(&input_true).unwrap();
    assert_eq!(true_val["includeSnapshot"], serde_json::json!(true));
    assert_eq!(
        serde_json::from_value::<TabOpenInput>(true_val).unwrap(),
        input_true
    );

    let tab = TabSummary {
        tab_id: 43,
        window_id: 1,
        url: "https://example.com/start".to_owned(),
        url_truncated: false,
        title: "Start".to_owned(),
        title_truncated: false,
        active: true,
        controlled: true,
        runtime_state: TabRuntimeState {
            attachment: AttachmentState::Attached,
            human_authority: HumanAuthorityState::Active,
            execution: ExecutionState::Idle,
            active_dialog_generation: None,
        },
        lease_generation: Some(LeaseGeneration::from_u64(4)),
        group_id: None,
        fav_icon_url: None,
    };
    let lease = SessionLeaseInfo {
        session_handle: SessionHandle::new("sess_01").unwrap(),
        profile_id: ProfileId::new("default").unwrap(),
        browser_session_id: BrowserSessionId::new("bsess_01").unwrap(),
        lease_generation: LeaseGeneration::from_u64(4),
        attachment_generation: Some(AttachmentGeneration::from_u64(1)),
        document_generation: Some(DocumentGeneration::from_u64(1)),
        tab_id: 43,
        resume_credential: None,
    };
    let inline_snap = SnapshotOutput {
        tab_id: 43,
        document_generation: DocumentGeneration::from_u64(1),
        attachment_generation: AttachmentGeneration::from_u64(1),
        url: "https://example.com/start".to_owned(),
        url_truncated: false,
        title: "Start".to_owned(),
        title_truncated: false,
        truncated: false,
        node_count: 1,
        content: UntrustedPageContent {
            origin: "https://example.com".to_owned(),
            boundary: "untrusted_tab_open_01".to_owned(),
            content: "[@e1] button \"Begin\"".to_owned(),
        },
        refs: vec![],
    };

    // State 1: Unrequested (all three fields omitted).
    let out_plain = TabOpenOutput {
        tab: tab.clone(),
        lease: Some(lease.clone()),
        snapshot: None,
        snapshot_settled: None,
        snapshot_skipped_reason: None,
    };
    let plain_val = serde_json::to_value(&out_plain).unwrap();
    assert!(plain_val.get("snapshot").is_none());
    assert!(plain_val.get("snapshotSettled").is_none());
    assert!(plain_val.get("snapshotSkippedReason").is_none());
    assert_eq!(
        serde_json::from_value::<TabOpenOutput>(plain_val).unwrap(),
        out_plain
    );

    // State 2: Captured (snapshot + snapshotSettled present, reason omitted).
    let out_snap = TabOpenOutput {
        tab: tab.clone(),
        lease: Some(lease.clone()),
        snapshot: Some(Box::new(inline_snap)),
        snapshot_settled: Some(true),
        snapshot_skipped_reason: None,
    };
    let snap_val = serde_json::to_value(&out_snap).unwrap();
    assert_eq!(snap_val["snapshot"]["refs"], serde_json::json!([]));
    assert_eq!(snap_val["snapshotSettled"], serde_json::json!(true));
    assert!(snap_val.get("snapshotSkippedReason").is_none());
    assert_eq!(
        serde_json::from_value::<TabOpenOutput>(snap_val).unwrap(),
        out_snap
    );

    // State 3: Skipped (snapshotSkippedReason present, snapshot & snapshotSettled omitted).
    let out_skip = TabOpenOutput {
        tab,
        lease: Some(lease),
        snapshot: None,
        snapshot_settled: None,
        snapshot_skipped_reason: Some(SnapshotSkipReason::NavigationPending),
    };
    let skip_val = serde_json::to_value(&out_skip).unwrap();
    assert!(skip_val.get("snapshot").is_none());
    assert!(skip_val.get("snapshotSettled").is_none());
    assert_eq!(
        skip_val["snapshotSkippedReason"],
        serde_json::json!("navigation_pending")
    );
    assert_eq!(
        serde_json::from_value::<TabOpenOutput>(skip_val).unwrap(),
        out_skip
    );
}
