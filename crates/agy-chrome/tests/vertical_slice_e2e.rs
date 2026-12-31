//! End-to-end vertical slice test spawning the real `agy-chrome` binary in
//! both auto-dispatched Native Messaging host mode and `mcp` stdio mode.

use agy_ipc::{IpcStream, discover_profiles, perform_client_handshake};
use agy_protocol::{
    ActionDelta, AttachmentGeneration, AttachmentState, AutonomyMode, BrowserSessionId,
    CommandRequest, CommandResponse, DocumentGeneration, ElementRef, Envelope, ErrorCode,
    ExecutionState, HelloEnvelope, HumanAuthorityState, InstanceId, LeaseGeneration,
    MAX_IPC_FRAME_BYTES, MAX_NATIVE_TO_EXT_BYTES, NavigateOutput, Outcome, PROTOCOL_VERSION_MAX,
    PROTOCOL_VERSION_MIN, ProfileId, ProtocolError, ReadTextOutput, RequestEnvelope, ResponseBody,
    ResponseEnvelope, SafeU64, ScreenshotFormat, ScreenshotOutput, SessionHandle, SessionLeaseInfo,
    SnapshotOutput, SnapshotRefMeta, StatusInput, StatusOutput, TabClaimOutput, TabListOutput,
    TabOpenOutput, TabReleaseOutput, TabRuntimeState, TabSummary, UntrustedPageContent,
    read_frame_async, write_frame_async,
};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::Mutex;

const TEST_EXT_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_EXT_ORIGIN: &str = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/";
const TINY_PNG_BASE64: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ZkAAAAASUVORK5CYII=";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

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
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos());
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let suffix = format!("{:08x}", (nanos as u32) ^ std::process::id() ^ (seq as u32));
        #[cfg(unix)]
        let dir = PathBuf::from(format!("/tmp/agy-{prefix}-{suffix}"));
        #[cfg(not(unix))]
        let dir = test_temp_dir().join(format!("agy-e2e-{prefix}-{suffix}"));
        agy_ipc::ensure_private_dir(&dir).expect("create private temp runtime dir");
        Self(dir)
    }

    fn path(&self) -> &PathBuf {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn make_tab_summary(tab_id: u32, url: &str) -> TabSummary {
    TabSummary {
        tab_id,
        window_id: 10,
        url: url.to_owned(),
        url_truncated: false,
        title: "E2E Page".to_owned(),
        title_truncated: false,
        active: true,
        controlled: true,
        runtime_state: TabRuntimeState {
            attachment: AttachmentState::Detached,
            human_authority: HumanAuthorityState::Active,
            execution: ExecutionState::Idle,
            active_dialog_generation: None,
        },
        lease_generation: Some(LeaseGeneration::from_u64(1)),
        group_id: Some(7),
        fav_icon_url: None,
    }
}

async fn wait_for_descriptor(runtime_dir: &PathBuf) -> agy_ipc::LiveProfile {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let live = discover_profiles(std::slice::from_ref(runtime_dir)).await;
        if let Some(first) = live.into_iter().next() {
            return first;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for native-host descriptor in {}",
            runtime_dir.display()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

async fn read_json_rpc_line(
    lines: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
) -> Value {
    let line = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
        .await
        .expect("MCP stdout read timed out")
        .expect("MCP stdout read failed")
        .expect("MCP stdout closed unexpectedly");
    serde_json::from_str(&line).unwrap_or_else(|err| {
        panic!("expected valid JSON-RPC line on MCP stdout, got {line:?}: {err}")
    })
}

async fn write_json_rpc_line(stdin: &mut tokio::process::ChildStdin, msg: &Value) {
    let mut text = serde_json::to_string(msg).expect("serialize JSON-RPC");
    text.push('\n');
    stdin
        .write_all(text.as_bytes())
        .await
        .expect("write JSON-RPC to MCP stdin");
    stdin.flush().await.expect("flush MCP stdin");
}

#[tokio::test]
async fn vertical_slice_native_host_and_mcp_e2e() {
    let bin = env!("CARGO_BIN_EXE_agy-chrome");
    let runtime_dir = TempDir::new("vs");

    // 1. Spawn real agy-chrome in Chrome's auto-dispatched Native Messaging host mode.
    let mut host = Command::new(bin)
        .arg(TEST_EXT_ORIGIN)
        .arg("--parent-window=0")
        .env("AGY_CHROME_RUNTIME_DIR", runtime_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn agy-chrome native-host");

    let mut host_stdin = host.stdin.take().expect("host stdin");
    let mut host_stdout = host.stdout.take().expect("host stdout");

    // Perform NMH hello -> hello_ack.
    let profile_id = ProfileId::new("prof_e2e_1").unwrap();
    let browser_session_id = BrowserSessionId::new("bs_e2e_1").unwrap();
    let instance_id = InstanceId::new("inst_e2e_1").unwrap();
    let hello = Envelope::Hello(HelloEnvelope {
        v: PROTOCOL_VERSION_MAX,
        client_name: "agy-chrome-extension".to_owned(),
        client_version: "0.1.0".to_owned(),
        min_protocol_version: PROTOCOL_VERSION_MIN,
        max_protocol_version: PROTOCOL_VERSION_MAX,
        client_nonce: "b".repeat(64),
        profile_id: Some(profile_id.clone()),
        browser_session_id: Some(browser_session_id.clone()),
        instance_id: Some(instance_id.clone()),
        host_generation: None,
        capabilities: vec!["tabs".to_owned()],
    });
    write_frame_async(
        &mut host_stdin,
        &hello,
        agy_protocol::MAX_EXT_TO_NATIVE_BYTES,
    )
    .await
    .expect("send NMH hello");

    let hello_ack: Envelope = read_frame_async(&mut host_stdout, MAX_NATIVE_TO_EXT_BYTES)
        .await
        .expect("read NMH hello_ack")
        .expect("expected hello_ack frame");
    let host_generation = match hello_ack {
        Envelope::HelloAck(ack) => {
            assert_eq!(ack.negotiated_version, PROTOCOL_VERSION_MAX);
            ack.host_generation
        }
        other => panic!("expected hello_ack, got {other:?}"),
    };

    // Wait for descriptor written by the real native-host process.
    let live_profile = wait_for_descriptor(runtime_dir.path()).await;
    assert_eq!(live_profile.descriptor.profile_id, profile_id);
    assert_eq!(
        live_profile.descriptor.browser_session_id,
        browser_session_id
    );

    // Spawn simulated extension responder loop over NMH stdio.
    let seen_forward_ids = Arc::new(Mutex::new(Vec::<String>::new()));
    let seen_forward_ids_bg = Arc::clone(&seen_forward_ids);
    let profile_id_bg = profile_id.clone();
    let browser_session_id_bg = browser_session_id.clone();
    let instance_id_bg = instance_id.clone();
    let host_gen_bg = host_generation.clone();
    let current_url = Arc::new(Mutex::new("http://127.0.0.1:8080/start".to_owned()));
    let current_url_bg = Arc::clone(&current_url);

    let ext_task = tokio::spawn(async move {
        let own_prefix = format!("chrome-extension://{TEST_EXT_ID}");
        while let Ok(Some(env)) =
            read_frame_async::<_, Envelope>(&mut host_stdout, MAX_NATIVE_TO_EXT_BYTES).await
        {
            match env {
                Envelope::Request(req) => {
                    seen_forward_ids_bg.lock().await.push(req.id.clone());
                    let body = match req.command {
                        CommandRequest::BrowserStatus(_) => ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                                connected: true,
                                protocol_version: PROTOCOL_VERSION_MAX,
                                profile_id: Some(profile_id_bg.clone()),
                                profile_label: Some("E2E".to_owned()),
                                browser_session_id: Some(browser_session_id_bg.clone()),
                                instance_id: Some(instance_id_bg.clone()),
                                host_generation: Some(host_gen_bg.clone()),
                                active_profile_id: Some(profile_id_bg.clone()),
                                autonomy_mode: AutonomyMode::ConfirmSensitive,
                                paused: false,
                                profiles: vec![],
                                controlled_tabs: vec![],
                                active_dialogs: vec![],
                                pending_approvals: vec![],
                            })),
                        },
                        CommandRequest::BrowserTabOpen(inp) => {
                            if inp.url.starts_with(&own_prefix) {
                                ResponseBody::Error {
                                    error: ProtocolError::new(
                                        ErrorCode::OwnOriginBlocked,
                                        "Navigation to extension's own origin is forbidden.",
                                        false,
                                        Outcome::NotStarted,
                                    ),
                                }
                            } else {
                                *current_url_bg.lock().await = inp.url.clone();
                                let session_handle = SessionHandle::new("sess_e2e_1").unwrap();
                                ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserTabOpen(
                                        TabOpenOutput {
                                            tab: make_tab_summary(42, &inp.url),
                                            lease: Some(SessionLeaseInfo {
                                                session_handle,
                                                profile_id: profile_id_bg.clone(),
                                                browser_session_id: browser_session_id_bg.clone(),
                                                tab_id: 42,
                                                lease_generation: LeaseGeneration::from_u64(1),
                                                document_generation: Some(
                                                    DocumentGeneration::from_u64(1),
                                                ),
                                                attachment_generation: None,
                                                resume_credential: Some("c".repeat(64)),
                                            }),
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                        },
                                    )),
                                }
                            }
                        }
                        CommandRequest::BrowserNavigate(inp) => {
                            let target_url = inp.url.unwrap_or_else(|| "about:blank".to_owned());
                            *current_url_bg.lock().await = target_url.clone();
                            ResponseBody::Ok {
                                result: Box::new(CommandResponse::BrowserNavigate(
                                    NavigateOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            attachment_generation: None,
                                            dialog: None,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Detached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "navigated".to_owned(),
                                            title: "Navigated".to_owned(),
                                            title_truncated: false,
                                            url: target_url,
                                            url_truncated: false,
                                        },
                                    },
                                )),
                            }
                        }
                        CommandRequest::BrowserTabList(inp) => {
                            let url = current_url_bg.lock().await.clone();
                            let mut tabs = vec![make_tab_summary(42, &url)];
                            if inp.include_all.unwrap_or(false) {
                                let mut uncontrolled =
                                    make_tab_summary(99, "http://127.0.0.1:8080/uncontrolled");
                                uncontrolled.controlled = false;
                                uncontrolled.active = false;
                                uncontrolled.lease_generation = None;
                                uncontrolled.group_id = None;
                                tabs.push(uncontrolled);
                            }
                            ResponseBody::Ok {
                                result: Box::new(CommandResponse::BrowserTabList(TabListOutput {
                                    tabs,
                                })),
                            }
                        }
                        CommandRequest::BrowserTabClaim(inp) => {
                            let url = current_url_bg.lock().await.clone();
                            let session_handle = SessionHandle::new("sess_e2e_claim_1").unwrap();
                            let mut tab = make_tab_summary(inp.tab_id, &url);
                            tab.lease_generation = Some(LeaseGeneration::from_u64(2));
                            ResponseBody::Ok {
                                result: Box::new(CommandResponse::BrowserTabClaim(
                                    TabClaimOutput {
                                        tab,
                                        lease: SessionLeaseInfo {
                                            session_handle,
                                            profile_id: profile_id_bg.clone(),
                                            browser_session_id: browser_session_id_bg.clone(),
                                            tab_id: inp.tab_id,
                                            lease_generation: LeaseGeneration::from_u64(2),
                                            document_generation: Some(
                                                DocumentGeneration::from_u64(2),
                                            ),
                                            attachment_generation: Some(
                                                AttachmentGeneration::from_u64(1),
                                            ),
                                            resume_credential: Some("d".repeat(64)),
                                        },
                                    },
                                )),
                            }
                        }
                        CommandRequest::BrowserTabRelease(inp) => ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserTabRelease(
                                TabReleaseOutput {
                                    tab_id: inp.tab_id,
                                    released: true,
                                    closed: inp.close_tab.unwrap_or(false),
                                },
                            )),
                        },
                        CommandRequest::BrowserSnapshot(inp) => {
                            let url = current_url_bg.lock().await.clone();
                            let doc_gen = DocumentGeneration::from_u64(2);
                            let att_gen = AttachmentGeneration::from_u64(1);
                            ResponseBody::Ok {
                                result: Box::new(CommandResponse::BrowserSnapshot(
                                    SnapshotOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: doc_gen.clone(),
                                        attachment_generation: att_gen,
                                        url,
                                        url_truncated: false,
                                        title: "Navigated".to_owned(),
                                        title_truncated: false,
                                        truncated: false,
                                        node_count: 1,
                                        content: UntrustedPageContent {
                                            origin: "http://127.0.0.1:8080".to_owned(),
                                            boundary: "agy-untrusted-e2e".to_owned(),
                                            content: "- button \"Trigger Alert\" [@e1]".to_owned(),
                                        },
                                        refs: vec![SnapshotRefMeta {
                                            element_ref: ElementRef::new("@e1").unwrap(),
                                            role: "button".to_owned(),
                                            name: Some(UntrustedPageContent {
                                                origin: "http://127.0.0.1:8080".to_owned(),
                                                boundary: "agy-untrusted-e2e".to_owned(),
                                                content: "Trigger Alert".to_owned(),
                                            }),
                                            frame_id: None,
                                            document_generation: doc_gen,
                                            origin: "http://127.0.0.1:8080".to_owned(),
                                        }],
                                    },
                                )),
                            }
                        }
                        CommandRequest::BrowserReadText(inp) => {
                            let text = if inp.target.is_some() {
                                "Trigger Alert"
                            } else {
                                "Dialogs Fixture Trigger Alert"
                            };
                            ResponseBody::Ok {
                                result: Box::new(CommandResponse::BrowserReadText(
                                    ReadTextOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: DocumentGeneration::from_u64(2),
                                        truncated: false,
                                        byte_length: text.len() as u32,
                                        content: UntrustedPageContent {
                                            origin: "http://127.0.0.1:8080".to_owned(),
                                            boundary: "agy-untrusted-e2e".to_owned(),
                                            content: text.to_owned(),
                                        },
                                    },
                                )),
                            }
                        }
                        CommandRequest::BrowserScreenshot(inp) => ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserScreenshot(
                                ScreenshotOutput {
                                    tab_id: inp.tab_id,
                                    format: ScreenshotFormat::Png,
                                    mime_type: "image/png".to_owned(),
                                    width: 1,
                                    height: 1,
                                    device_pixel_ratio: 1.0,
                                    byte_length: 68,
                                    annotated: inp.annotate.unwrap_or(false),
                                    document_generation: DocumentGeneration::from_u64(2),
                                    data_base64: TINY_PNG_BASE64.to_owned(),
                                },
                            )),
                        },
                        other => ResponseBody::Error {
                            error: ProtocolError::new(
                                ErrorCode::InvalidParams,
                                format!("unexpected command in M2 E2E: {:?}", other.name()),
                                false,
                                Outcome::NotStarted,
                            ),
                        },
                    };
                    let resp = Envelope::Response(ResponseEnvelope {
                        v: PROTOCOL_VERSION_MAX,
                        id: req.id,
                        body,
                    });
                    if write_frame_async(
                        &mut host_stdin,
                        &resp,
                        agy_protocol::MAX_EXT_TO_NATIVE_BYTES,
                    )
                    .await
                    .is_err()
                    {
                        break;
                    }
                }
                Envelope::ClientDisconnected(_) | Envelope::SessionClosed(_) => {}
                _ => {}
            }
        }
        host_stdin
    });

    // 2. Prove 2 concurrent IPC clients with identical request IDs are isolated by host fwd-<seq>.
    let mut c1 = IpcStream::connect(
        &live_profile.descriptor.ipc_address,
        Some(live_profile.descriptor.pid),
    )
    .await
    .expect("connect client 1");
    perform_client_handshake(
        &mut c1,
        &live_profile.descriptor.auth_secret,
        "test-c1",
        "0.1.0",
        "cs_concurrent_1",
        Vec::new(),
    )
    .await
    .expect("handshake client 1");

    let mut c2 = IpcStream::connect(
        &live_profile.descriptor.ipc_address,
        Some(live_profile.descriptor.pid),
    )
    .await
    .expect("connect client 2");
    perform_client_handshake(
        &mut c2,
        &live_profile.descriptor.auth_secret,
        "test-c2",
        "0.1.0",
        "cs_concurrent_2",
        Vec::new(),
    )
    .await
    .expect("handshake client 2");

    let shared_req_id = "dup-req-id-1".to_owned();
    let req_template = |id: &str, csid: &str| {
        Envelope::Request(RequestEnvelope {
            v: PROTOCOL_VERSION_MAX,
            id: id.to_owned(),
            client_session_id: csid.to_owned(),
            connection_id: None,
            profile_id: None,
            session: None,
            command: CommandRequest::BrowserStatus(StatusInput {}),
            deadline_ms: SafeU64::new(5_000).unwrap(),
            approval_continuation: None,
        })
    };
    write_frame_async(
        &mut c1,
        &req_template(&shared_req_id, "cs_concurrent_1"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .expect("send c1 req");
    write_frame_async(
        &mut c2,
        &req_template(&shared_req_id, "cs_concurrent_2"),
        MAX_IPC_FRAME_BYTES,
    )
    .await
    .expect("send c2 req");

    let (r1, r2) = tokio::join!(
        read_frame_async::<_, Envelope>(&mut c1, MAX_IPC_FRAME_BYTES),
        read_frame_async::<_, Envelope>(&mut c2, MAX_IPC_FRAME_BYTES),
    );
    match (
        r1.expect("c1 resp").expect("c1 frame"),
        r2.expect("c2 resp").expect("c2 frame"),
    ) {
        (Envelope::Response(a), Envelope::Response(b)) => {
            assert_eq!(a.id, shared_req_id);
            assert_eq!(b.id, shared_req_id);
            assert!(matches!(a.body, ResponseBody::Ok { .. }));
            assert!(matches!(b.body, ResponseBody::Ok { .. }));
        }
        other => panic!("expected two ok responses, got {other:?}"),
    }
    drop(c1);
    drop(c2);

    // Confirm host assigned distinct forwarded request IDs with random host prefix.
    {
        let ids = seen_forward_ids.lock().await;
        assert_eq!(ids.len(), 2);
        let unique: HashSet<&String> = ids.iter().collect();
        assert_eq!(unique.len(), 2, "forwarded IDs must be distinct: {ids:?}");
        for id in ids.iter() {
            let parts: Vec<&str> = id.split('-').collect();
            assert_eq!(parts.len(), 3, "expected fwd-<hex8>-<seq>, got {id}");
            assert_eq!(parts[0], "fwd");
            assert_eq!(parts[1].len(), 8);
        }
    }

    // 3. Spawn real `agy-chrome mcp` and exercise stdio JSON-RPC across all 9 live M2 tools.
    let mut mcp = Command::new(bin)
        .arg("mcp")
        .arg("--runtime-dir")
        .arg(runtime_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn agy-chrome mcp");

    let mut mcp_stdin = mcp.stdin.take().expect("mcp stdin");
    let mcp_stdout = mcp.stdout.take().expect("mcp stdout");
    let mut mcp_lines = BufReader::new(mcp_stdout).lines();

    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "e2e-test", "version": "0.1.0" }
            }
        }),
    )
    .await;
    let init_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_eq!(init_resp["id"], 1);
    assert_eq!(init_resp["result"]["serverInfo"]["name"], "agy-chrome");

    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }),
    )
    .await;

    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/list",
            "params": {}
        }),
    )
    .await;
    let list_resp = read_json_rpc_line(&mut mcp_lines).await;
    let tool_names: HashSet<String> = list_resp["result"]["tools"]
        .as_array()
        .expect("tools array")
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect();
    let expected: HashSet<String> = [
        "browser_status",
        "browser_tab_list",
        "browser_tab_open",
        "browser_tab_claim",
        "browser_tab_release",
        "browser_snapshot",
        "browser_read_text",
        "browser_screenshot",
        "browser_console",
        "browser_network",
        "browser_navigate",
        "browser_click",
        "browser_type",
        "browser_press_key",
        "browser_fill_form",
        "browser_pointer",
        "browser_scroll",
        "browser_dialog",
        "browser_upload_files",
        "browser_downloads",
        "browser_eval",
        "browser_wait",
        "browser_request_human",
    ]
    .into_iter()
    .map(str::to_owned)
    .collect();
    assert_eq!(tool_names.len(), 23);
    assert_eq!(tool_names, expected);

    // browser_status
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "browser_status", "arguments": {} }
        }),
    )
    .await;
    let status_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(status_resp["result"]["isError"], true);
    let status_text = status_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("status text");
    let status_json: Value = serde_json::from_str(status_text).expect("status json");
    assert_eq!(status_json["connected"], true);
    assert_eq!(status_json["profileId"], "prof_e2e_1");

    // browser_tab_open (own origin -> OWN_ORIGIN_BLOCKED)
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_open",
                "arguments": {
                    "url": format!("chrome-extension://{TEST_EXT_ID}/popup.html")
                }
            }
        }),
    )
    .await;
    let blocked_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_eq!(blocked_resp["result"]["isError"], true);
    let blocked_text = blocked_resp["result"]["content"][0]["text"]
        .as_str()
        .expect("blocked text");
    assert!(
        blocked_text.contains("OWN_ORIGIN_BLOCKED"),
        "expected OWN_ORIGIN_BLOCKED, got {blocked_text}"
    );

    // browser_tab_open (allowed URL)
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_open",
                "arguments": { "url": "http://127.0.0.1:8080/canvas-check.html" }
            }
        }),
    )
    .await;
    let open_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(open_resp["result"]["isError"], true);
    let open_json: Value =
        serde_json::from_str(open_resp["result"]["content"][0]["text"].as_str().unwrap())
            .expect("open json");
    assert_eq!(open_json["tab"]["tabId"], 42);
    assert_eq!(open_json["lease"]["sessionHandle"], "sess_e2e_1");
    assert!(
        open_json["lease"].get("resumeCredential").is_none(),
        "resumeCredential must be stripped from MCP tool output: {open_json}"
    );

    // browser_navigate
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "browser_navigate",
                "arguments": {
                    "tabId": 42,
                    "session": "sess_e2e_1",
                    "action": "goto",
                    "url": "http://127.0.0.1:8080/dialogs.html"
                }
            }
        }),
    )
    .await;
    let nav_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(nav_resp["result"]["isError"], true);
    let nav_json: Value =
        serde_json::from_str(nav_resp["result"]["content"][0]["text"].as_str().unwrap())
            .expect("nav json");
    assert_eq!(
        nav_json["delta"]["url"],
        "http://127.0.0.1:8080/dialogs.html"
    );

    // browser_screenshot
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": {
                "name": "browser_screenshot",
                "arguments": {
                    "tabId": 42,
                    "session": "sess_e2e_1",
                    "format": "png",
                    "annotate": true
                }
            }
        }),
    )
    .await;
    let shot_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(shot_resp["result"]["isError"], true);
    let content = shot_resp["result"]["content"]
        .as_array()
        .expect("content array");
    let img_block = content
        .iter()
        .find(|c| c["type"] == "image")
        .expect("image content block");
    assert_eq!(img_block["mimeType"], "image/png");
    assert_eq!(img_block["data"], TINY_PNG_BASE64);
    let shot_meta: Value = serde_json::from_str(
        content
            .iter()
            .find(|c| c["type"] == "text")
            .expect("screenshot metadata block")["text"]
            .as_str()
            .unwrap(),
    )
    .expect("screenshot meta json");
    assert_eq!(shot_meta["annotated"], true);

    // browser_tab_list (includeAll: false & true)
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 8,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_list",
                "arguments": { "includeAll": false }
            }
        }),
    )
    .await;
    let list_ctrl_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(list_ctrl_resp["result"]["isError"], true);
    let list_ctrl_json: Value = serde_json::from_str(
        list_ctrl_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .expect("tab list json");
    assert_eq!(list_ctrl_json["tabs"].as_array().unwrap().len(), 1);
    assert_eq!(list_ctrl_json["tabs"][0]["tabId"], 42);

    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 9,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_list",
                "arguments": { "includeAll": true }
            }
        }),
    )
    .await;
    let list_all_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(list_all_resp["result"]["isError"], true);
    let list_all_json: Value = serde_json::from_str(
        list_all_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .expect("tab list all json");
    assert_eq!(list_all_json["tabs"].as_array().unwrap().len(), 2);

    // browser_tab_claim (verify resumeCredential is stripped!)
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_claim",
                "arguments": {
                    "tabId": 99,
                    "takeover": true,
                    "reason": "vertical slice claim check"
                }
            }
        }),
    )
    .await;
    let claim_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(claim_resp["result"]["isError"], true);
    let claim_json: Value =
        serde_json::from_str(claim_resp["result"]["content"][0]["text"].as_str().unwrap())
            .expect("claim json");
    assert_eq!(claim_json["tab"]["tabId"], 99);
    assert_eq!(claim_json["lease"]["sessionHandle"], "sess_e2e_claim_1");
    assert!(
        claim_json["lease"].get("resumeCredential").is_none(),
        "resumeCredential must be stripped from browser_tab_claim output: {claim_json}"
    );

    // browser_snapshot
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "tools/call",
            "params": {
                "name": "browser_snapshot",
                "arguments": {
                    "tabId": 42,
                    "session": "sess_e2e_1"
                }
            }
        }),
    )
    .await;
    let snap_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(snap_resp["result"]["isError"], true);
    let snap_json: Value =
        serde_json::from_str(snap_resp["result"]["content"][0]["text"].as_str().unwrap())
            .expect("snapshot json");
    assert_eq!(snap_json["refs"][0]["ref"], "@e1");
    assert_eq!(snap_json["content"]["origin"], "http://127.0.0.1:8080");
    assert_eq!(snap_json["content"]["boundary"], "agy-untrusted-e2e");

    // browser_read_text (page + targeted @e1 ref)
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 12,
            "method": "tools/call",
            "params": {
                "name": "browser_read_text",
                "arguments": {
                    "tabId": 42,
                    "session": "sess_e2e_1",
                    "target": {
                        "type": "ref",
                        "ref": "@e1",
                        "expectedAttachmentGeneration": "1",
                        "expectedDocumentGeneration": "2"
                    }
                }
            }
        }),
    )
    .await;
    let read_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(read_resp["result"]["isError"], true);
    let read_json: Value =
        serde_json::from_str(read_resp["result"]["content"][0]["text"].as_str().unwrap())
            .expect("read_text json");
    assert_eq!(read_json["content"]["content"], "Trigger Alert");
    assert_eq!(read_json["content"]["origin"], "http://127.0.0.1:8080");
    assert_eq!(read_json["content"]["boundary"], "agy-untrusted-e2e");

    // browser_tab_release
    write_json_rpc_line(
        &mut mcp_stdin,
        &json!({
            "jsonrpc": "2.0",
            "id": 13,
            "method": "tools/call",
            "params": {
                "name": "browser_tab_release",
                "arguments": {
                    "tabId": 99,
                    "session": "sess_e2e_claim_1",
                    "closeTab": true
                }
            }
        }),
    )
    .await;
    let release_resp = read_json_rpc_line(&mut mcp_lines).await;
    assert_ne!(release_resp["result"]["isError"], true);
    let release_json: Value = serde_json::from_str(
        release_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .expect("release json");
    assert_eq!(release_json["tabId"], 99);
    assert_eq!(release_json["released"], true);
    assert_eq!(release_json["closed"], true);

    // Shutdown MCP server cleanly.
    drop(mcp_stdin);
    let mcp_status = tokio::time::timeout(Duration::from_secs(5), mcp.wait())
        .await
        .expect("mcp exit timed out")
        .expect("mcp wait failed");
    assert!(
        mcp_status.success(),
        "mcp exited unsuccessfully: {mcp_status:?}"
    );

    // 4. Close NMH stdin on real native-host and assert exit <= 2.5s + descriptor cleaned up.
    let descriptor_path = live_profile.descriptor_path.clone();
    host_exit_check(ext_task, host, descriptor_path).await;
}

async fn host_exit_check(
    ext_task: tokio::task::JoinHandle<tokio::process::ChildStdin>,
    mut host: tokio::process::Child,
    descriptor_path: PathBuf,
) {
    let started = Instant::now();
    ext_task.abort();
    let _ = ext_task.await;
    let status = tokio::time::timeout(Duration::from_millis(2000), host.wait())
        .await
        .expect("native-host must exit within bounded 2s shutdown budget on stdin EOF")
        .expect("wait on native-host failed");
    let elapsed = started.elapsed();
    assert!(
        status.success(),
        "native-host exited with non-zero status {status:?} after {elapsed:?}"
    );
    assert!(
        !descriptor_path.exists(),
        "descriptor file should be removed on clean shutdown: {}",
        descriptor_path.display()
    );
}

#[tokio::test]
async fn cli_rejects_relative_runtime_dir_and_malformed_origin() {
    let bin = env!("CARGO_BIN_EXE_agy-chrome");

    let rel_status = Command::new(bin)
        .arg("profiles")
        .arg("--runtime-dir")
        .arg("relative/runtime/dir")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .expect("run profiles with relative runtime dir");
    assert!(!rel_status.status.success());
    let stderr = String::from_utf8_lossy(&rel_status.stderr);
    assert!(
        stderr.contains("absolute path"),
        "expected absolute path error, got: {stderr}"
    );

    let bad_origin = Command::new(bin)
        .arg("chrome-extension://not-a-valid-id/")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .expect("run native-host with malformed origin");
    assert!(!bad_origin.status.success());
    let stderr2 = String::from_utf8_lossy(&bad_origin.stderr);
    assert!(
        stderr2.contains("invalid extension origin"),
        "expected invalid extension origin error, got: {stderr2}"
    );
}
