//! Unit and mock-IPC integration tests for `agy-mcp`.

use agy_ipc::{
    ServerIdentity, compute_auth_proof, generate_secret_hex64,
    perform_client_handshake_with_progress, perform_server_handshake, verify_auth_proof,
};
use agy_mcp::tools::{
    build_click_input, build_dialog_input, build_fill_form_input, build_pointer_input,
    build_press_key_input, build_read_text_input, build_screenshot_input, build_scroll_input,
    build_snapshot_input, build_type_input, build_wait_input, format_json_result,
    format_read_text_result, format_screenshot_result, format_snapshot_result, parse_ref_target,
    parse_viewport_rect, parse_wait_condition, resolve_wait_ipc_deadline_ms,
};
use agy_mcp::{
    BrowserClickParams, BrowserDialogParams, BrowserFillFormParams, BrowserNavigateParams,
    BrowserPointerParams, BrowserPressKeyParams, BrowserReadTextParams, BrowserScreenshotParams,
    BrowserScrollParams, BrowserSnapshotParams, BrowserStatusParams, BrowserTabClaimParams,
    BrowserTabListParams, BrowserTabOpenParams, BrowserTabReleaseParams, BrowserTypeParams,
    BrowserWaitParams, ClientPool, DEFAULT_WAIT_TIMEOUT_MS, DialogActionParam, DiscoveredProfile,
    FormFieldEntryParam, FormFieldKindParam, HandshakeOutput, LoadStateParam,
    MAX_ACTION_TEXT_BYTES, MAX_FILL_FORM_FIELDS, MAX_KEY_BYTES, MAX_POINTER_STEPS,
    MAX_READ_TEXT_BYTES, MAX_TYPE_DELAY_MS, MAX_WAIT_IPC_DEADLINE_MS, MAX_WAIT_TIMEOUT_MS,
    McpBridgeError, McpServer, NavigateActionParam, PointerActionParam, ProfileBackend,
    ProfileStream, RefTargetParam, ScreenshotFormatParam, ViewportRectParam, WaitConditionParam,
    WaitLoadStateParam, select_live_profile,
};
use agy_protocol::{
    ActionDelta, AttachmentGeneration, AttachmentState, AutonomyMode, BrowserSessionId,
    ClickOutput, CommandRequest, CommandResponse, CoordinatePoint, DialogGeneration, DialogOutput,
    DocumentGeneration, ElementRef, Envelope, ErrorCode, ExecutionState, FillFormOutput,
    HostGeneration, HumanAuthorityState, InstanceId, LeaseGeneration, LoadState,
    MAX_IPC_FRAME_BYTES, NavigateOutput, Outcome, PingEnvelope, PointerOutput, PressKeyOutput,
    ProfileId, ProfileSummary, ProtocolError, ReadTextOutput, RefTarget, ResponseBody,
    ResponseEnvelope, ResumeCredentialClaim, ResumedSessionInfo, SafeU64, ScreenshotFormat,
    ScreenshotOutput, ScrollOutput, SessionClosedEnvelope, SessionHandle, SessionLeaseInfo,
    SnapshotOutput, SnapshotRefMeta, StatusOutput, TabClaimOutput, TabListOutput, TabOpenOutput,
    TabReleaseOutput, TabRuntimeState, TabSummary, TypeOutput, UntrustedPageContent, ViewportRect,
    WaitCondition, WaitOutput, read_frame_async, write_frame_async,
};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tokio::sync::{Mutex, Notify};
use tokio_util::sync::CancellationToken;

fn make_profile_gen(
    profile_id: &str,
    browser_session_id: &str,
    instance_id: &str,
    host_generation: u64,
    pid: u32,
    label: Option<&str>,
) -> DiscoveredProfile {
    DiscoveredProfile::with_defaults(
        ProfileSummary {
            profile_id: ProfileId::new(profile_id).unwrap(),
            browser_session_id: BrowserSessionId::new(browser_session_id).unwrap(),
            host_generation: HostGeneration::from_u64(host_generation),
            profile_label: label.map(str::to_owned),
            browser_name: "Chrome".to_owned(),
            extension_version: "0.1.0".to_owned(),
            connected: true,
            is_default: false,
        },
        InstanceId::new(instance_id).unwrap(),
        format!("mock://{instance_id}"),
        "a".repeat(64),
        pid,
        1_700_000_000_000 + host_generation,
    )
}

fn make_profile(
    profile_id: &str,
    browser_session_id: &str,
    label: Option<&str>,
) -> DiscoveredProfile {
    make_profile_gen(
        profile_id,
        browser_session_id,
        &format!("inst_{browser_session_id}"),
        1,
        1234,
        label,
    )
}

fn make_tab_summary(tab_id: u32, url: &str) -> TabSummary {
    TabSummary {
        tab_id,
        window_id: 10,
        url: url.to_owned(),
        url_truncated: false,
        title: "Test Page".to_owned(),
        title_truncated: false,
        active: true,
        controlled: true,
        runtime_state: TabRuntimeState {
            attachment: AttachmentState::Attached,
            human_authority: HumanAuthorityState::Active,
            execution: ExecutionState::Idle,
            active_dialog_generation: None,
        },
        lease_generation: Some(LeaseGeneration::from_u64(1)),
        group_id: None,
        fav_icon_url: None,
    }
}

type MockHandler =
    Arc<dyn Fn(ProfileStream) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

type HandshakeHook = Arc<
    dyn Fn(
            Vec<ResumeCredentialClaim>,
            Duration,
        ) -> Pin<Box<dyn Future<Output = Vec<ResumedSessionInfo>> + Send>>
        + Send
        + Sync,
>;

struct MockBackend {
    profiles: Arc<Mutex<Vec<DiscoveredProfile>>>,
    handlers: Arc<Mutex<HashMap<String, MockHandler>>>,
    handshake_hook: Arc<Mutex<Option<HandshakeHook>>>,
    connect_count: Arc<AtomicUsize>,
    discover_count: Arc<AtomicUsize>,
    seen_claims: Arc<Mutex<Vec<Vec<ResumeCredentialClaim>>>>,
}

impl MockBackend {
    fn new(profiles: Vec<DiscoveredProfile>) -> Self {
        Self {
            profiles: Arc::new(Mutex::new(profiles)),
            handlers: Arc::new(Mutex::new(HashMap::new())),
            handshake_hook: Arc::new(Mutex::new(None)),
            connect_count: Arc::new(AtomicUsize::new(0)),
            discover_count: Arc::new(AtomicUsize::new(0)),
            seen_claims: Arc::new(Mutex::new(Vec::new())),
        }
    }

    async fn set_handler<F, Fut>(&self, key: &str, handler: F)
    where
        F: Fn(ProfileStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let wrapped: MockHandler = Arc::new(move |stream| Box::pin(handler(stream)));
        self.handlers.lock().await.insert(key.to_owned(), wrapped);
    }

    async fn set_handshake_hook<F, Fut>(&self, hook: F)
    where
        F: Fn(Vec<ResumeCredentialClaim>, Duration) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Vec<ResumedSessionInfo>> + Send + 'static,
    {
        *self.handshake_hook.lock().await = Some(Arc::new(move |claims, timeout| {
            Box::pin(hook(claims, timeout))
        }));
    }
}

impl ProfileBackend for MockBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        let profiles = Arc::clone(&self.profiles);
        let discover_count = Arc::clone(&self.discover_count);
        Box::pin(async move {
            discover_count.fetch_add(1, Ordering::SeqCst);
            Ok(profiles.lock().await.clone())
        })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        _client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        let handlers = Arc::clone(&self.handlers);
        let count = Arc::clone(&self.connect_count);
        let seen_claims = Arc::clone(&self.seen_claims);
        let hook = Arc::clone(&self.handshake_hook);
        let inst_id = profile.instance_id.as_str().to_owned();
        let pid = profile.summary.profile_id.as_str().to_owned();
        Box::pin(async move {
            count.fetch_add(1, Ordering::SeqCst);
            seen_claims.lock().await.push(resume_claims.clone());
            let resumed_sessions = if let Some(h) = hook.lock().await.clone() {
                h(resume_claims, connect_timeout).await
            } else {
                Vec::new()
            };
            let (client_end, server_end) = tokio::io::duplex(16 * 1024 * 1024);
            let handler = {
                let guard = handlers.lock().await;
                guard.get(&inst_id).or_else(|| guard.get(&pid)).cloned()
            };
            if let Some(h) = handler {
                tokio::spawn(async move {
                    h(Box::new(server_end)).await;
                });
            }
            Ok(HandshakeOutput {
                stream: Box::new(client_end) as ProfileStream,
                resumed_sessions,
            })
        })
    }
}

/// Minimal MCP JSON-RPC 2.0 line-framed test client speaking directly to `rmcp` server.
struct JsonRpcClient {
    reader: BufReader<tokio::io::ReadHalf<DuplexStream>>,
    writer: tokio::io::WriteHalf<DuplexStream>,
    next_id: u64,
}

impl JsonRpcClient {
    async fn connect(server: McpServer) -> (Self, tokio::task::JoinHandle<()>) {
        let (server_io, client_io) = tokio::io::duplex(1024 * 1024);
        let server_task = tokio::spawn(async move {
            let svc = rmcp::ServiceExt::serve(server, server_io).await.unwrap();
            let _ = svc.waiting().await;
        });

        let (read_half, write_half) = tokio::io::split(client_io);
        let mut client = Self {
            reader: BufReader::new(read_half),
            writer: write_half,
            next_id: 1,
        };

        let init = client
            .request(
                "initialize",
                serde_json::json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "test-client", "version": "0.1.0" }
                }),
            )
            .await;
        assert!(init.get("result").is_some(), "initialize failed: {init}");

        client
            .notify("notifications/initialized", serde_json::json!({}))
            .await;

        (client, server_task)
    }

    async fn send_json(&mut self, msg: &serde_json::Value) {
        let mut line = serde_json::to_vec(msg).unwrap();
        line.push(b'\n');
        self.writer.write_all(&line).await.unwrap();
        self.writer.flush().await.unwrap();
    }

    async fn notify(&mut self, method: &str, params: serde_json::Value) {
        self.send_json(&serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await;
    }

    async fn request(&mut self, method: &str, params: serde_json::Value) -> serde_json::Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send_json(&serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await;

        loop {
            let mut line = String::new();
            let n = tokio::time::timeout(Duration::from_secs(5), self.reader.read_line(&mut line))
                .await
                .expect("timed out waiting for MCP response")
                .expect("failed reading MCP response");
            assert!(n > 0, "MCP server closed stream unexpectedly");
            let msg: serde_json::Value = serde_json::from_str(line.trim()).unwrap();
            if msg.get("id").and_then(serde_json::Value::as_u64) == Some(id) {
                return msg;
            }
        }
    }

    async fn call_tool(&mut self, name: &str, arguments: serde_json::Value) -> serde_json::Value {
        let resp = self
            .request(
                "tools/call",
                serde_json::json!({ "name": name, "arguments": arguments }),
            )
            .await;
        resp.get("result")
            .unwrap_or_else(|| panic!("tool {name} returned JSON-RPC error: {resp}"))
            .clone()
    }

    async fn close(self, server_task: tokio::task::JoinHandle<()>) {
        drop(self.writer);
        drop(self.reader);
        let _ = tokio::time::timeout(Duration::from_secs(2), server_task).await;
    }
}

fn parse_first_text_json(result: &serde_json::Value) -> serde_json::Value {
    let text = result["content"]
        .as_array()
        .expect("content array")
        .iter()
        .find(|block| block["type"] == "text")
        .and_then(|block| block["text"].as_str())
        .expect("expected text content block");
    serde_json::from_str(text).expect("expected valid JSON text")
}

#[test]
fn discovered_profile_debug_redacts_auth_secret() {
    let secret = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    let mut profile = make_profile("prof_sec", "bsess_sec", None);
    profile.auth_secret = secret.to_owned();
    let rendered = format!("{profile:?}");
    assert!(
        !rendered.contains(secret),
        "Debug output leaked auth_secret!"
    );
    assert!(rendered.contains("<redacted>"));
}

#[tokio::test]
async fn browser_status_zero_profiles_returns_graceful_status_output() {
    let backend = Arc::new(MockBackend::new(vec![]));
    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);

    let (mut client, server_task) = JsonRpcClient::connect(server).await;

    let list_resp = client.request("tools/list", serde_json::json!({})).await;
    let tools = list_resp["result"]["tools"].as_array().unwrap();
    let mut names: Vec<_> = tools.iter().map(|t| t["name"].as_str().unwrap()).collect();
    names.sort_unstable();
    assert_eq!(
        names,
        vec![
            "browser_click",
            "browser_console",
            "browser_dialog",
            "browser_downloads",
            "browser_eval",
            "browser_fill_form",
            "browser_navigate",
            "browser_network",
            "browser_pointer",
            "browser_press_key",
            "browser_read_text",
            "browser_request_human",
            "browser_screenshot",
            "browser_scroll",
            "browser_snapshot",
            "browser_status",
            "browser_tab_claim",
            "browser_tab_list",
            "browser_tab_open",
            "browser_tab_release",
            "browser_type",
            "browser_upload_files",
            "browser_wait",
        ]
    );
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"].as_str(), Some("object"));
    }

    let result = client
        .call_tool("browser_status", serde_json::json!({}))
        .await;
    assert_eq!(result["isError"], false);
    let json = parse_first_text_json(&result);
    assert_eq!(json["connected"], false);
    assert_eq!(json["profiles"], serde_json::json!([]));
    assert_eq!(json["activeDialogs"], serde_json::json!([]));
    assert!(
        json.get("leases").is_none(),
        "must not emit invented leases field"
    );

    client.close(server_task).await;
}

#[tokio::test]
async fn all_nine_tools_round_trip_single_discover_and_strip_resume_credential() {
    let secret_open_cred = "f".repeat(64);
    let secret_claim_cred = "e".repeat(64);
    let profile = make_profile("prof_alpha", "bsess_alpha", Some("Work"));
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let discover_count = Arc::clone(&backend.discover_count);
    let seen_connection_id_none = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let seen_flag = Arc::clone(&seen_connection_id_none);
    let saw_pong = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let pong_flag = Arc::clone(&saw_pong);
    let open_cred_for_handler = secret_open_cred.clone();
    let claim_cred_for_handler = secret_claim_cred.clone();
    let saw_screenshot_m2_fields = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let screenshot_m2_flag = Arc::clone(&saw_screenshot_m2_fields);
    let captured_wait_deadline_ms = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let wait_deadline_capture = Arc::clone(&captured_wait_deadline_ms);

    backend
        .set_handler("prof_alpha", move |mut stream| {
            let seen_flag = Arc::clone(&seen_flag);
            let pong_flag = Arc::clone(&pong_flag);
            let open_cred = open_cred_for_handler.clone();
            let claim_cred = claim_cred_for_handler.clone();
            let screenshot_m2_flag = Arc::clone(&screenshot_m2_flag);
            let wait_deadline_capture = Arc::clone(&wait_deadline_capture);
            async move {
                let ping = Envelope::Ping(PingEnvelope {
                    v: 1,
                    id: "ping-1".to_owned(),
                    timestamp_ms: SafeU64::new(100).unwrap(),
                });
                write_frame_async(&mut stream, &ping, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();

                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::Pong(pong) if pong.id == "ping-1" => {
                            pong_flag.store(true, Ordering::SeqCst);
                        }
                        Envelope::Request(req) => {
                            if req.connection_id.is_some() {
                                seen_flag.store(false, Ordering::SeqCst);
                            }
                            let resp_data = match req.command {
                                CommandRequest::BrowserStatus(_) => {
                                    CommandResponse::BrowserStatus(StatusOutput {
                                        connected: true,
                                        profiles: vec![],
                                        active_profile_id: Some(
                                            ProfileId::new("prof_alpha").unwrap(),
                                        ),
                                        profile_id: Some(ProfileId::new("prof_alpha").unwrap()),
                                        profile_label: Some("Work".to_owned()),
                                        browser_session_id: Some(
                                            BrowserSessionId::new("bsess_alpha").unwrap(),
                                        ),
                                        host_generation: Some(HostGeneration::from_u64(1)),
                                        instance_id: None,
                                        paused: false,
                                        protocol_version: 1,
                                        autonomy_mode: AutonomyMode::ConfirmSensitive,
                                        controlled_tabs: vec![],
                                        pending_approvals: vec![],
                                        active_dialogs: vec![],
                                    })
                                }
                                CommandRequest::BrowserTabList(inp) => {
                                    let mut tabs =
                                        vec![make_tab_summary(42, "https://example.com")];
                                    if inp.include_all == Some(true) {
                                        let mut other =
                                            make_tab_summary(99, "https://other.example");
                                        other.controlled = false;
                                        tabs.push(other);
                                    }
                                    CommandResponse::BrowserTabList(TabListOutput { tabs })
                                }
                                CommandRequest::BrowserTabOpen(inp) => {
                                    CommandResponse::BrowserTabOpen(TabOpenOutput {
                                        tab: make_tab_summary(42, &inp.url),
                                        lease: Some(SessionLeaseInfo {
                                            session_handle: SessionHandle::new("sess_42").unwrap(),
                                            profile_id: ProfileId::new("prof_alpha").unwrap(),
                                            browser_session_id: BrowserSessionId::new(
                                                "bsess_alpha",
                                            )
                                            .unwrap(),
                                            lease_generation: LeaseGeneration::from_u64(1),
                                            attachment_generation: None,
                                            document_generation: None,
                                            tab_id: 42,
                                            resume_credential: Some(open_cred.clone()),
                                        }),
                                        snapshot: None,
                                        snapshot_settled: None,
                                        snapshot_skipped_reason: None,
                                    })
                                }
                                CommandRequest::BrowserTabClaim(inp) => {
                                    assert_eq!(inp.takeover, Some(true));
                                    assert_eq!(inp.reason.as_deref(), Some("take control"));
                                    CommandResponse::BrowserTabClaim(TabClaimOutput {
                                        tab: make_tab_summary(inp.tab_id, "https://example.com"),
                                        lease: SessionLeaseInfo {
                                            session_handle: SessionHandle::new("sess_claim_42")
                                                .unwrap(),
                                            profile_id: ProfileId::new("prof_alpha").unwrap(),
                                            browser_session_id: BrowserSessionId::new(
                                                "bsess_alpha",
                                            )
                                            .unwrap(),
                                            lease_generation: LeaseGeneration::from_u64(2),
                                            attachment_generation: Some(
                                                AttachmentGeneration::from_u64(1),
                                            ),
                                            document_generation: Some(
                                                DocumentGeneration::from_u64(1),
                                            ),
                                            tab_id: inp.tab_id,
                                            resume_credential: Some(claim_cred.clone()),
                                        },
                                    })
                                }
                                CommandRequest::BrowserTabRelease(inp) => {
                                    CommandResponse::BrowserTabRelease(TabReleaseOutput {
                                        tab_id: inp.tab_id,
                                        released: true,
                                        closed: inp.close_tab.unwrap_or(false),
                                    })
                                }
                                CommandRequest::BrowserSnapshot(inp) => {
                                    assert_eq!(inp.interactive_only, Some(true));
                                    assert_eq!(inp.max_depth, Some(5));
                                    assert_eq!(inp.max_nodes, Some(100));
                                    assert_eq!(inp.include_hidden, Some(false));
                                    CommandResponse::BrowserSnapshot(SnapshotOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: DocumentGeneration::from_u64(2),
                                        attachment_generation: AttachmentGeneration::from_u64(1),
                                        url: "https://example.org".to_owned(),
                                        url_truncated: false,
                                        title: "Example".to_owned(),
                                        title_truncated: false,
                                        truncated: false,
                                        node_count: 1,
                                        content: UntrustedPageContent {
                                            origin: "https://example.org".to_owned(),
                                            boundary: "agy-untrusted-0123456789abcdef".to_owned(),
                                            content: "@e1 button \"Submit\"".to_owned(),
                                        },
                                        refs: vec![SnapshotRefMeta {
                                            element_ref: ElementRef::new("@e1").unwrap(),
                                            role: "button".to_owned(),
                                            name: Some(UntrustedPageContent {
                                                origin: "https://example.org".to_owned(),
                                                boundary: "agy-untrusted-0123456789abcdef"
                                                    .to_owned(),
                                                content: "Submit".to_owned(),
                                            }),
                                            frame_id: None,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            origin: "https://example.org".to_owned(),
                                        }],
                                    })
                                }
                                CommandRequest::BrowserReadText(inp) => {
                                    let text = match inp.target {
                                        Some(RefTarget::Ref { element_ref, .. }) => {
                                            format!("ref:{element_ref}")
                                        }
                                        Some(RefTarget::Coords { x, y, .. }) => {
                                            format!("coords:{x},{y}")
                                        }
                                        None => "full page".to_owned(),
                                    };
                                    CommandResponse::BrowserReadText(ReadTextOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: DocumentGeneration::from_u64(2),
                                        truncated: false,
                                        byte_length: u32::try_from(text.len()).unwrap(),
                                        content: UntrustedPageContent {
                                            origin: "https://example.org".to_owned(),
                                            boundary: "agy-untrusted-fedcba9876543210".to_owned(),
                                            content: text,
                                        },
                                    })
                                }
                                CommandRequest::BrowserNavigate(inp) => {
                                    CommandResponse::BrowserNavigate(NavigateOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            url: inp.url.unwrap_or_else(|| {
                                                "https://example.com".to_owned()
                                            }),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "navigated".to_owned(),
                                        },
                                    })
                                }
                                CommandRequest::BrowserScreenshot(inp) => {
                                    if inp.full_page == Some(true)
                                        && inp.annotate == Some(true)
                                        && inp.clip
                                            == Some(ViewportRect {
                                                x: 10.0,
                                                y: 20.0,
                                                width: 300.0,
                                                height: 200.0,
                                            })
                                    {
                                        screenshot_m2_flag.store(true, Ordering::SeqCst);
                                    }
                                    CommandResponse::BrowserScreenshot(ScreenshotOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: DocumentGeneration::from_u64(2),
                                        format: ScreenshotFormat::Png,
                                        width: 1,
                                        height: 1,
                                        device_pixel_ratio: 1.0,
                                        mime_type: "image/png".to_owned(),
                                        data_base64: "iVBORw0KGgo=".to_owned(),
                                        annotated: inp.annotate.unwrap_or(false),
                                        byte_length: 8,
                                    })
                                }
                                CommandRequest::BrowserClick(inp) => {
                                    assert_eq!(inp.click_count, Some(2));
                                    CommandResponse::BrowserClick(ClickOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: Some(ElementRef::new("@e1").unwrap()),
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "clicked".to_owned(),
                                        },
                                        hit_point: CoordinatePoint { x: 10.0, y: 20.0 },
                                    })
                                }
                                CommandRequest::BrowserType(inp) => {
                                    assert_eq!(inp.text, "hello");
                                    CommandResponse::BrowserType(TypeOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: Some(ElementRef::new("@e1").unwrap()),
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "typed".to_owned(),
                                        },
                                        chars_typed: 5,
                                    })
                                }
                                CommandRequest::BrowserPressKey(inp) => {
                                    assert_eq!(inp.key, "Enter");
                                    CommandResponse::BrowserPressKey(PressKeyOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(2),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "pressed key".to_owned(),
                                        },
                                    })
                                }
                                CommandRequest::BrowserFillForm(inp) => {
                                    assert_eq!(inp.fields.len(), 2);
                                    CommandResponse::BrowserFillForm(FillFormOutput {
                                        tab_id: inp.tab_id,
                                        filled_count: 2,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(3),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "filled form".to_owned(),
                                        },
                                    })
                                }
                                CommandRequest::BrowserPointer(inp) => {
                                    assert_eq!(inp.steps, Some(4));
                                    assert!(inp.end_target.is_some());
                                    CommandResponse::BrowserPointer(PointerOutput {
                                        tab_id: inp.tab_id,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(3),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "dragged".to_owned(),
                                        },
                                        start_point: CoordinatePoint { x: 1.0, y: 2.0 },
                                        end_point: Some(CoordinatePoint { x: 30.0, y: 40.0 }),
                                    })
                                }
                                CommandRequest::BrowserScroll(inp) => {
                                    assert_eq!(inp.delta_y, 240.0);
                                    CommandResponse::BrowserScroll(ScrollOutput {
                                        tab_id: inp.tab_id,
                                        scroll_x: 0.0,
                                        scroll_y: 240.0,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(3),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "scrolled".to_owned(),
                                        },
                                    })
                                }
                                CommandRequest::BrowserDialog(inp) => {
                                    assert_eq!(
                                        inp.dialog_generation,
                                        DialogGeneration::from_u64(2)
                                    );
                                    CommandResponse::BrowserDialog(DialogOutput {
                                        tab_id: inp.tab_id,
                                        dialog_generation: inp.dialog_generation,
                                        handled: true,
                                        delta: ActionDelta {
                                            url: "https://example.org".to_owned(),
                                            url_truncated: false,
                                            title: "Example".to_owned(),
                                            title_truncated: false,
                                            document_generation: DocumentGeneration::from_u64(3),
                                            attachment_generation: None,
                                            dialog: None,
                                            focused_ref: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                            runtime_state: TabRuntimeState {
                                                attachment: AttachmentState::Attached,
                                                human_authority: HumanAuthorityState::Active,
                                                execution: ExecutionState::Idle,
                                                active_dialog_generation: None,
                                            },
                                            summary: "accepted dialog".to_owned(),
                                        },
                                    })
                                }
                                CommandRequest::BrowserWait(inp) => {
                                    assert_eq!(inp.timeout_ms, Some(SafeU64::new(60_000).unwrap()));
                                    assert_eq!(
                                        inp.condition,
                                        WaitCondition::LoadState {
                                            state: LoadState::NetworkIdle
                                        }
                                    );
                                    wait_deadline_capture
                                        .store(req.deadline_ms.get(), Ordering::SeqCst);
                                    CommandResponse::BrowserWait(WaitOutput {
                                        tab_id: inp.tab_id,
                                        satisfied: true,
                                        elapsed_ms: SafeU64::new(120).unwrap(),
                                        matched_value: None,
                                        delta: None,
                                    })
                                }
                                _ => panic!("unexpected command"),
                            };
                            let resp = Envelope::Response(ResponseEnvelope {
                                v: 1,
                                id: req.id,
                                body: ResponseBody::Ok {
                                    result: Box::new(resp_data),
                                },
                            });
                            write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                                .await
                                .unwrap();
                        }
                        _ => {}
                    }
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, server_task) = JsonRpcClient::connect(server).await;

    // 1. browser_status calls discover_profiles exactly once and omits invented `leases`.
    let res = client
        .call_tool("browser_status", serde_json::json!({}))
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(
        discover_count.load(Ordering::SeqCst),
        1,
        "browser_status must not call discover_profiles twice"
    );
    let status_json = parse_first_text_json(&res);
    assert_eq!(status_json["connected"], true);
    assert_eq!(status_json["profiles"][0]["profileId"], "prof_alpha");
    assert!(status_json.get("leases").is_none());

    // 2. browser_tab_list
    let res = client
        .call_tool(
            "browser_tab_list",
            serde_json::json!({
                "includeAll": true,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let list_json = parse_first_text_json(&res);
    assert_eq!(list_json["tabs"].as_array().unwrap().len(), 2);

    // 3. browser_tab_open strips resumeCredential from MCP JSON output.
    let res = client
        .call_tool(
            "browser_tab_open",
            serde_json::json!({
                "url": "https://example.com",
                "claim": true,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let open_json = parse_first_text_json(&res);
    assert_eq!(open_json["tab"]["tabId"], 42);
    assert!(
        open_json["lease"].get("resumeCredential").is_none(),
        "resumeCredential must never be exposed in MCP tool output"
    );
    assert!(!res.to_string().contains(&secret_open_cred));

    // 4. browser_tab_claim strips resumeCredential from MCP JSON output.
    let res = client
        .call_tool(
            "browser_tab_claim",
            serde_json::json!({
                "tabId": 42,
                "takeover": true,
                "reason": "take control",
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let claim_json = parse_first_text_json(&res);
    assert_eq!(claim_json["lease"]["sessionHandle"], "sess_claim_42");
    assert!(
        claim_json["lease"].get("resumeCredential").is_none(),
        "resumeCredential must never be exposed by browser_tab_claim"
    );
    assert!(!res.to_string().contains(&secret_claim_cred));

    // 5. browser_navigate
    let res = client
        .call_tool(
            "browser_navigate",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "action": "goto",
                "url": "https://example.org",
                "waitUntil": "load",
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let nav_json = parse_first_text_json(&res);
    assert_eq!(nav_json["delta"]["url"], "https://example.org");

    // 6. browser_snapshot
    let res = client
        .call_tool(
            "browser_snapshot",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "includeHidden": false,
                "maxDepth": 5,
                "maxNodes": 100,
                "interactiveOnly": true,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let snap_json = parse_first_text_json(&res);
    assert_eq!(snap_json["nodeCount"], 1);
    assert_eq!(snap_json["refs"][0]["ref"], "@e1");

    // 7. browser_read_text (both ref and coords targets)
    let res = client
        .call_tool(
            "browser_read_text",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "maxBytes": 4096,
                "target": {
                    "type": "ref",
                    "ref": "@e1",
                    "expectedAttachmentGeneration": "1",
                    "expectedDocumentGeneration": "2"
                },
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["content"]["content"], "ref:@e1");

    let res = client
        .call_tool(
            "browser_read_text",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "target": {
                    "type": "coords",
                    "x": 12.5,
                    "y": 34.0,
                    "expectedDocumentGeneration": "2"
                },
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(
        parse_first_text_json(&res)["content"]["content"],
        "coords:12.5,34"
    );

    // 8. browser_screenshot (including fullPage, annotate, clip)
    let res = client
        .call_tool(
            "browser_screenshot",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "format": "png",
                "fullPage": true,
                "annotate": true,
                "clip": { "x": 10.0, "y": 20.0, "width": 300.0, "height": 200.0 },
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let img = res["content"]
        .as_array()
        .unwrap()
        .iter()
        .find(|b| b["type"] == "image")
        .expect("expected image content block");
    assert_eq!(img["data"], "iVBORw0KGgo=");
    assert_eq!(img["mimeType"], "image/png");
    let meta = parse_first_text_json(&res);
    assert_eq!(meta["tabId"], 42);
    assert_eq!(meta["byteLength"], 8);
    assert_eq!(meta["annotated"], true);
    assert!(meta.get("dataBase64").is_none());
    assert!(saw_screenshot_m2_fields.load(Ordering::SeqCst));

    // 9. browser_click
    let res = client
        .call_tool(
            "browser_click",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "target": {
                    "type": "ref",
                    "ref": "@e1",
                    "expectedAttachmentGeneration": "1"
                },
                "button": "left",
                "clickCount": 2,
                "modifiers": ["shift"],
                "force": false,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["hitPoint"]["x"], 10.0);

    // 10. browser_type
    let res = client
        .call_tool(
            "browser_type",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "text": "hello",
                "clearFirst": true,
                "submit": false,
                "delayMs": 10,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["charsTyped"], 5);

    // 11. browser_press_key
    let res = client
        .call_tool(
            "browser_press_key",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "key": "Enter",
                "modifiers": ["control"],
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(
        parse_first_text_json(&res)["delta"]["summary"],
        "pressed key"
    );

    // 12. browser_fill_form
    let res = client
        .call_tool(
            "browser_fill_form",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "fields": [
                    {
                        "target": { "type": "ref", "ref": "@e2", "expectedAttachmentGeneration": "1" },
                        "kind": "text",
                        "value": "sample"
                    },
                    {
                        "target": { "type": "ref", "ref": "@e3", "expectedAttachmentGeneration": "1" },
                        "kind": "radio",
                        "value": "true"
                    }
                ],
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["filledCount"], 2);

    // 13. browser_pointer
    let res = client
        .call_tool(
            "browser_pointer",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "action": "drag",
                "target": { "type": "ref", "ref": "@e1", "expectedAttachmentGeneration": "1" },
                "endTarget": { "type": "coords", "x": 30.0, "y": 40.0, "expectedDocumentGeneration": "2" },
                "steps": 4,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["endPoint"]["y"], 40.0);

    // 14. browser_scroll
    let res = client
        .call_tool(
            "browser_scroll",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "deltaX": 0.0,
                "deltaY": 240.0,
                "behavior": "instant",
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["scrollY"], 240.0);

    // 15. browser_dialog
    let res = client
        .call_tool(
            "browser_dialog",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "dialogGeneration": "2",
                "action": "accept",
                "promptText": "yes",
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["handled"], true);

    // 16. browser_wait propagates timeoutMs + 5_000 grace to IPC RequestEnvelope.deadline_ms.
    let res = client
        .call_tool(
            "browser_wait",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "condition": { "kind": "load_state", "state": "network_idle" },
                "timeoutMs": 60000,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    assert_eq!(parse_first_text_json(&res)["satisfied"], true);
    let captured_deadline = captured_wait_deadline_ms.load(Ordering::SeqCst);
    assert!(
        captured_deadline > 60_000 && captured_deadline <= 65_000,
        "expected browser_wait IPC deadline in (60000, 65000], got {captured_deadline}"
    );

    // 17. browser_tab_release
    let res = client
        .call_tool(
            "browser_tab_release",
            serde_json::json!({
                "tabId": 42,
                "session": "sess_claim_42",
                "closeTab": false,
                "profileId": "prof_alpha"
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let rel_json = parse_first_text_json(&res);
    assert_eq!(rel_json["released"], true);
    assert_eq!(rel_json["closed"], false);

    assert!(seen_connection_id_none.load(Ordering::SeqCst));
    assert!(saw_pong.load(Ordering::SeqCst));

    client.close(server_task).await;
}

#[tokio::test]
async fn resume_credential_rotation_and_stale_pool_eviction_on_host_restart() {
    let cred_v1 = "1".repeat(64);
    let cred_v2 = "2".repeat(64);
    let cred_v3 = "3".repeat(64);
    let prof_gen1 = make_profile_gen("prof_r", "bsess_r", "inst_r1", 1, 1001, None);
    let prof_gen2 = make_profile_gen("prof_r", "bsess_r", "inst_r2", 2, 1002, None);
    let prof_gen3 = make_profile_gen("prof_r", "bsess_r", "inst_r3", 3, 1003, None);

    // Verify select_live_profile delegates to agy_ipc::select_profile hostGeneration tiebreak.
    let candidates = [prof_gen1.clone(), prof_gen2.clone()];
    let picked = select_live_profile(&candidates, None).unwrap();
    assert_eq!(picked.summary.host_generation, HostGeneration::from_u64(2));

    let backend = Arc::new(MockBackend::new(vec![prof_gen1.clone()]));
    let connect_count = Arc::clone(&backend.connect_count);
    let seen_claims = Arc::clone(&backend.seen_claims);

    let cred_v1_for_h = cred_v1.clone();
    backend
        .set_handler("inst_r1", move |mut stream| {
            let cred_v1 = cred_v1_for_h.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let resp = Envelope::Response(ResponseEnvelope {
                        v: 1,
                        id: req.id,
                        body: ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserTabOpen(TabOpenOutput {
                                tab: make_tab_summary(1, "https://example.com"),
                                lease: Some(SessionLeaseInfo {
                                    session_handle: SessionHandle::new("sess_r1").unwrap(),
                                    profile_id: ProfileId::new("prof_r").unwrap(),
                                    browser_session_id: BrowserSessionId::new("bsess_r").unwrap(),
                                    lease_generation: LeaseGeneration::from_u64(1),
                                    attachment_generation: None,
                                    document_generation: None,
                                    tab_id: 1,
                                    resume_credential: Some(cred_v1.clone()),
                                }),
                                snapshot: None,
                                snapshot_settled: None,
                                snapshot_skipped_reason: None,
                            })),
                        },
                    });
                    write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            }
        })
        .await;

    for (key, host_gen) in [("inst_r2", 2u64), ("inst_r3", 3u64)] {
        backend
            .set_handler(key, move |mut stream| async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let resp = Envelope::Response(ResponseEnvelope {
                        v: 1,
                        id: req.id,
                        body: ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                                connected: true,
                                profiles: vec![],
                                active_profile_id: None,
                                profile_id: Some(ProfileId::new("prof_r").unwrap()),
                                profile_label: None,
                                browser_session_id: Some(BrowserSessionId::new("bsess_r").unwrap()),
                                host_generation: Some(HostGeneration::from_u64(host_gen)),
                                instance_id: None,
                                paused: false,
                                protocol_version: 1,
                                autonomy_mode: AutonomyMode::ConfirmSensitive,
                                controlled_tabs: vec![],
                                pending_approvals: vec![],
                                active_dialogs: vec![],
                            })),
                        },
                    });
                    write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            })
            .await;
    }

    let c1 = cred_v1.clone();
    let c2 = cred_v2.clone();
    let c3 = cred_v3.clone();
    backend
        .set_handshake_hook(move |claims, _timeout| {
            let c1 = c1.clone();
            let c2 = c2.clone();
            let c3 = c3.clone();
            async move {
                if claims.is_empty() {
                    Vec::new()
                } else if claims[0].resume_credential == c1 {
                    vec![ResumedSessionInfo {
                        session: SessionHandle::new("sess_r1").unwrap(),
                        lease_generation: LeaseGeneration::from_u64(2),
                        resume_credential: c2,
                    }]
                } else if claims[0].resume_credential == c2 {
                    vec![ResumedSessionInfo {
                        session: SessionHandle::new("sess_r1").unwrap(),
                        lease_generation: LeaseGeneration::from_u64(3),
                        resume_credential: c3,
                    }]
                } else {
                    Vec::new()
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // 1. Cold connect to gen1 captures cred_v1 and strips it from returned lease.
    let out = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserTabOpen(agy_protocol::TabOpenInput {
                url: "https://example.com".to_owned(),
                active: None,
                claim: Some(true),
                window_id: None,
                include_snapshot: None,
            }),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    if let CommandResponse::BrowserTabOpen(tab_out) = out.response {
        assert_eq!(tab_out.lease.unwrap().resume_credential, None);
    } else {
        panic!("expected BrowserTabOpen");
    }

    // 2. Host restarts with gen2 / pid 1002 -> stale pooled connection evicted, cred_v1 presented, rotated to cred_v2.
    *backend.profiles.lock().await = vec![prof_gen2];
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    // 3. Host restarts with gen3 / pid 1003 -> presents ROTATED cred_v2 and rotates to cred_v3!
    *backend.profiles.lock().await = vec![prof_gen3];
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    assert_eq!(connect_count.load(Ordering::SeqCst), 3);
    let claims_log = seen_claims.lock().await;
    assert!(claims_log[0].is_empty());
    assert_eq!(claims_log[1].len(), 1);
    assert_eq!(claims_log[1][0].resume_credential, cred_v1);
    assert_eq!(claims_log[2].len(), 1);
    assert_eq!(claims_log[2][0].resume_credential, cred_v2);
}

#[tokio::test]
async fn cancel_mid_handshake_still_commits_rotated_credentials() {
    let cred_v1 = "4".repeat(64);
    let cred_v2 = "5".repeat(64);
    let prof_gen1 = make_profile_gen("prof_ch", "bsess_ch", "inst_ch1", 1, 2001, None);
    let prof_gen2 = make_profile_gen("prof_ch", "bsess_ch", "inst_ch2", 2, 2002, None);
    let prof_gen3 = make_profile_gen("prof_ch", "bsess_ch", "inst_ch3", 3, 2003, None);

    let backend = Arc::new(MockBackend::new(vec![prof_gen1]));
    let seen_claims = Arc::clone(&backend.seen_claims);
    let hs_started = Arc::new(Notify::new());
    let hs_started_tx = Arc::clone(&hs_started);
    let hs_release = Arc::new(Notify::new());
    let hs_release_rx = Arc::clone(&hs_release);

    let c1_h = cred_v1.clone();
    backend
        .set_handler("inst_ch1", move |mut stream| {
            let c1_h = c1_h.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let resp = Envelope::Response(ResponseEnvelope {
                        v: 1,
                        id: req.id,
                        body: ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserTabOpen(TabOpenOutput {
                                tab: make_tab_summary(9, "https://example.com"),
                                lease: Some(SessionLeaseInfo {
                                    session_handle: SessionHandle::new("sess_ch").unwrap(),
                                    profile_id: ProfileId::new("prof_ch").unwrap(),
                                    browser_session_id: BrowserSessionId::new("bsess_ch").unwrap(),
                                    lease_generation: LeaseGeneration::from_u64(1),
                                    attachment_generation: None,
                                    document_generation: None,
                                    tab_id: 9,
                                    resume_credential: Some(c1_h.clone()),
                                }),
                                snapshot: None,
                                snapshot_settled: None,
                                snapshot_skipped_reason: None,
                            })),
                        },
                    });
                    write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            }
        })
        .await;

    backend
        .set_handler("inst_ch3", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let resp = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: req.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                            connected: true,
                            profiles: vec![],
                            active_profile_id: None,
                            profile_id: Some(ProfileId::new("prof_ch").unwrap()),
                            profile_label: None,
                            browser_session_id: Some(BrowserSessionId::new("bsess_ch").unwrap()),
                            host_generation: Some(HostGeneration::from_u64(3)),
                            instance_id: None,
                            paused: false,
                            protocol_version: 1,
                            autonomy_mode: AutonomyMode::ConfirmSensitive,
                            controlled_tabs: vec![],
                            pending_approvals: vec![],
                            active_dialogs: vec![],
                        })),
                    },
                });
                write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let c1_hook = cred_v1.clone();
    let c2_hook = cred_v2.clone();
    backend
        .set_handshake_hook(move |claims, _timeout| {
            let c1 = c1_hook.clone();
            let c2 = c2_hook.clone();
            let started = Arc::clone(&hs_started_tx);
            let release = Arc::clone(&hs_release_rx);
            async move {
                if !claims.is_empty() && claims[0].resume_credential == c1 {
                    started.notify_one();
                    release.notified().await;
                    vec![ResumedSessionInfo {
                        session: SessionHandle::new("sess_ch").unwrap(),
                        lease_generation: LeaseGeneration::from_u64(2),
                        resume_credential: c2,
                    }]
                } else {
                    Vec::new()
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // Step 1: acquire cred_v1.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabOpen(agy_protocol::TabOpenInput {
            url: "https://example.com".to_owned(),
            active: None,
            claim: Some(true),
            window_id: None,
            include_snapshot: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    // Step 2: start reconnect to gen2, cancel caller mid-handshake, then let handshake finish.
    *backend.profiles.lock().await = vec![prof_gen2];
    let ct = CancellationToken::new();
    let ct_fire = ct.clone();
    let pool_clone = Arc::clone(&pool);
    let task2 = tokio::spawn(async move {
        pool_clone
            .call_command(
                None,
                None,
                CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
                ct,
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), hs_started.notified())
        .await
        .expect("handshake should start");
    ct_fire.cancel();
    let err = task2.await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);

    // Step 3: immediately start concurrent reconnect to gen3 WHILE gen2 handshake is STILL
    // settling (zero sleep!). The owned connect_lock guard MUST serialize gen3 behind gen2
    // so gen3 presents the rotated cred_v2 (NOT stale cred_v1)!
    *backend.profiles.lock().await = vec![prof_gen3];
    let pool_clone3 = Arc::clone(&pool);
    let task3 = tokio::spawn(async move {
        pool_clone3
            .call_command(
                None,
                None,
                CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
                CancellationToken::new(),
            )
            .await
    });

    // Release gen2 handshake only after gen3 reconnect has been spawned concurrently.
    tokio::task::yield_now().await;
    hs_release.notify_one();
    task3.await.unwrap().unwrap();

    let claims_log = seen_claims.lock().await;
    assert_eq!(claims_log[1][0].resume_credential, cred_v1);
    assert_eq!(claims_log[2][0].resume_credential, cred_v2);
}

/// Wrapper stream that pauses the very first `poll_write` until `release` is notified,
/// allowing deterministic testing of queued request cancellation before wire write.
struct GateFirstWriteStream {
    inner: DuplexStream,
    armed: bool,
    hit: Arc<Notify>,
    release: Arc<std::sync::atomic::AtomicBool>,
    release_notify: Arc<Notify>,
    waiter: Option<Pin<Box<tokio::sync::futures::OwnedNotified>>>,
}

impl tokio::io::AsyncRead for GateFirstWriteStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for GateFirstWriteStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.armed && !self.release.load(Ordering::Acquire) {
            if self.waiter.is_none() {
                self.waiter = Some(Box::pin(Arc::clone(&self.release_notify).notified_owned()));
            }
            self.hit.notify_one();
            if let Some(waiter) = self.waiter.as_mut()
                && std::future::Future::poll(waiter.as_mut(), cx).is_ready()
            {
                self.waiter = None;
            }
            if !self.release.load(Ordering::Acquire) {
                return std::task::Poll::Pending;
            }
            self.armed = false;
            self.waiter = None;
        }
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

struct GatedWriteBackend {
    profile: DiscoveredProfile,
    server_end: Mutex<Option<DuplexStream>>,
    first_write_hit: Arc<Notify>,
    release_flag: Arc<std::sync::atomic::AtomicBool>,
    release_notify: Arc<Notify>,
}

impl ProfileBackend for GatedWriteBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        let p = self.profile.clone();
        Box::pin(async move { Ok(vec![p]) })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        _profile: &'a DiscoveredProfile,
        _client_session_id: &'a str,
        _resume_claims: Vec<ResumeCredentialClaim>,
        _connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        let (client_end, server_end) = tokio::io::duplex(64 * 1024);
        let hit = Arc::clone(&self.first_write_hit);
        let release = Arc::clone(&self.release_flag);
        let release_notify = Arc::clone(&self.release_notify);
        let server_slot = self
            .server_end
            .try_lock()
            .ok()
            .map(|mut g| *g = Some(server_end));
        let _ = server_slot;
        Box::pin(async move {
            Ok(HandshakeOutput {
                stream: Box::new(GateFirstWriteStream {
                    inner: client_end,
                    armed: true,
                    hit,
                    release,
                    release_notify,
                    waiter: None,
                }) as ProfileStream,
                resumed_sessions: Vec::new(),
            })
        })
    }
}

#[tokio::test]
async fn cancelled_queued_request_is_suppressed_before_write() {
    let profile = make_profile("prof_gw", "bsess_gw", None);
    let first_write_hit = Arc::new(Notify::new());
    let release_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let release_notify = Arc::new(Notify::new());

    let backend = Arc::new(GatedWriteBackend {
        profile,
        server_end: Mutex::new(None),
        first_write_hit: Arc::clone(&first_write_hit),
        release_flag: Arc::clone(&release_flag),
        release_notify: Arc::clone(&release_notify),
    });
    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // Request #1 connects and pauses inside the writer's very first poll_write.
    let p1 = Arc::clone(&pool);
    let t1 = tokio::spawn(async move {
        p1.call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(2), first_write_hit.notified())
        .await
        .expect("writer should block on first request write");

    // Request #2 queues behind Request #1 inside `rx`, then gets cancelled BEFORE writer pops it.
    let ct2 = CancellationToken::new();
    let ct2_fire = ct2.clone();
    let p2 = Arc::clone(&pool);
    let t2 = tokio::spawn(async move {
        p2.call_command(
            None,
            None,
            CommandRequest::BrowserTabOpen(agy_protocol::TabOpenInput {
                url: "https://must-not-be-sent.example".to_owned(),
                active: None,
                claim: Some(true),
                window_id: None,
                include_snapshot: None,
            }),
            ct2,
        )
        .await
    });
    // Explicitly wait until Request #2 has entered the outbound mpsc channel behind the blocked writer.
    let prof_id = ProfileId::new("prof_gw").unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while pool.outbound_queue_len(&prof_id).await < 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("request #2 should enqueue into outbound channel behind blocked writer");
    // Cancel the token directly and release the writer immediately WITHOUT awaiting t2
    // completion first — proves zero scheduling race via writer-side token check.
    ct2_fire.cancel();
    release_flag.store(true, Ordering::Release);
    release_notify.notify_waiters();

    let err2 = t2.await.unwrap().unwrap_err();
    assert_eq!(err2.code, ErrorCode::Cancelled);
    assert_eq!(err2.outcome, Outcome::NotStarted);

    let mut server_stream = backend
        .server_end
        .lock()
        .await
        .take()
        .expect("server stream");
    let first = read_frame_async::<_, Envelope>(&mut server_stream, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap()
        .expect("first request should arrive");
    let Envelope::Request(req1) = first else {
        panic!("expected Request #1, got {first:?}");
    };
    assert!(matches!(req1.command, CommandRequest::BrowserStatus(_)));

    // Reply to Request #1 and ensure Request #2 (BrowserTabOpen) NEVER appears on the wire!
    let resp1 = Envelope::Response(ResponseEnvelope {
        v: 1,
        id: req1.id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                connected: true,
                profiles: vec![],
                active_profile_id: None,
                profile_id: Some(ProfileId::new("prof_gw").unwrap()),
                profile_label: None,
                browser_session_id: Some(BrowserSessionId::new("bsess_gw").unwrap()),
                host_generation: Some(HostGeneration::from_u64(1)),
                instance_id: None,
                paused: false,
                protocol_version: 1,
                autonomy_mode: AutonomyMode::ConfirmSensitive,
                controlled_tabs: vec![],
                pending_approvals: vec![],
                active_dialogs: vec![],
            })),
        },
    });
    write_frame_async(&mut server_stream, &resp1, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap();
    t1.await.unwrap().unwrap();

    // Send a sentinel BrowserStatus request; because the writer emits strictly in FIFO order,
    // observing the sentinel on the wire without any intervening BrowserTabOpen deterministically
    // proves cancelled Request #2 was suppressed before write.
    let p3 = Arc::clone(&pool);
    let t3 = tokio::spawn(async move {
        p3.call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
    });

    let sentinel_req = loop {
        let frame = tokio::time::timeout(
            Duration::from_secs(2),
            read_frame_async::<_, Envelope>(&mut server_stream, MAX_IPC_FRAME_BYTES),
        )
        .await
        .expect("timed out waiting for sentinel request")
        .unwrap()
        .expect("stream closed before sentinel request");
        match frame {
            Envelope::Request(r) if matches!(r.command, CommandRequest::BrowserTabOpen(_)) => {
                panic!("cancelled queued BrowserTabOpen MUST NOT be written to IPC stream!");
            }
            Envelope::Request(r) if matches!(r.command, CommandRequest::BrowserStatus(_)) => {
                break r;
            }
            // Ignore control frames (e.g. CancelEnvelope) if any were emitted.
            _ => {}
        }
    };
    let resp3 = Envelope::Response(ResponseEnvelope {
        v: 1,
        id: sentinel_req.id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                connected: true,
                profiles: vec![],
                active_profile_id: None,
                profile_id: Some(ProfileId::new("prof_gw").unwrap()),
                profile_label: None,
                browser_session_id: Some(BrowserSessionId::new("bsess_gw").unwrap()),
                host_generation: Some(HostGeneration::from_u64(1)),
                instance_id: None,
                paused: false,
                protocol_version: 1,
                autonomy_mode: AutonomyMode::ConfirmSensitive,
                controlled_tabs: vec![],
                pending_approvals: vec![],
                active_dialogs: vec![],
            })),
        },
    });
    write_frame_async(&mut server_stream, &resp3, MAX_IPC_FRAME_BYTES)
        .await
        .unwrap();
    t3.await.unwrap().unwrap();
}

#[tokio::test]
async fn single_monotonic_deadline_covers_slow_handshake() {
    let profile = make_profile("prof_slow_hs", "bsess_slow_hs", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    backend
        .set_handshake_hook(|_claims, timeout| async move {
            assert!(
                timeout <= Duration::from_millis(120),
                "expected bounded remaining connect_timeout, got {timeout:?}"
            );
            tokio::time::sleep(Duration::from_millis(300)).await;
            Vec::new()
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let err = pool
        .call_command_with_deadline(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            80,
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Timeout);
    assert_eq!(err.outcome, Outcome::NotStarted);
}

#[tokio::test]
async fn scoped_session_closed_does_not_fail_other_session() {
    let profile = make_profile("prof_sc", "bsess_sc", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let both_seen = Arc::new(Notify::new());
    let both_seen_tx = Arc::clone(&both_seen);

    backend
        .set_handler("prof_sc", move |mut stream| {
            let both_seen_tx = Arc::clone(&both_seen_tx);
            async move {
                let mut reqs = Vec::new();
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    reqs.push(req);
                    if reqs.len() == 2 {
                        break;
                    }
                }
                both_seen_tx.notify_one();

                // Close only sess_1; sess_2 must complete normally.
                let closed = Envelope::SessionClosed(SessionClosedEnvelope {
                    v: 1,
                    client_session_id: "cs-fixed".to_owned(),
                    session: Some(SessionHandle::new("sess_1").unwrap()),
                    tab_ids: vec![1],
                    lease_generation: Some(LeaseGeneration::from_u64(1)),
                    reason: "tab_closed".to_owned(),
                });
                write_frame_async(&mut stream, &closed, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();

                let req2 = reqs
                    .into_iter()
                    .find(|r| r.session.as_ref().map(SessionHandle::as_str) == Some("sess_2"))
                    .unwrap();
                let resp2 = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: req2.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserNavigate(NavigateOutput {
                            tab_id: 2,
                            delta: ActionDelta {
                                url: "https://two.example".to_owned(),
                                url_truncated: false,
                                title: "Two".to_owned(),
                                title_truncated: false,
                                document_generation: DocumentGeneration::from_u64(1),
                                attachment_generation: None,
                                dialog: None,
                                focused_ref: None,
                                snapshot: None,
                                snapshot_settled: None,
                                snapshot_skipped_reason: None,
                                runtime_state: TabRuntimeState {
                                    attachment: AttachmentState::Attached,
                                    human_authority: HumanAuthorityState::Active,
                                    execution: ExecutionState::Idle,
                                    active_dialog_generation: None,
                                },
                                summary: "ok".to_owned(),
                            },
                        })),
                    },
                });
                write_frame_async(&mut stream, &resp2, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::with_client_session_id(backend, "cs-fixed"));
    let p1 = Arc::clone(&pool);
    let p2 = Arc::clone(&pool);

    let t1 = tokio::spawn(async move {
        p1.call_command(
            None,
            Some(SessionHandle::new("sess_1").unwrap()),
            CommandRequest::BrowserNavigate(agy_protocol::NavigateInput {
                tab_id: 1,
                action: agy_protocol::NavigateAction::Reload,
                url: None,
                wait_until: None,
                include_snapshot: None,
            }),
            CancellationToken::new(),
        )
        .await
    });
    let t2 = tokio::spawn(async move {
        p2.call_command(
            None,
            Some(SessionHandle::new("sess_2").unwrap()),
            CommandRequest::BrowserNavigate(agy_protocol::NavigateInput {
                tab_id: 2,
                action: agy_protocol::NavigateAction::Reload,
                url: None,
                wait_until: None,
                include_snapshot: None,
            }),
            CancellationToken::new(),
        )
        .await
    });

    let r1 = t1.await.unwrap();
    let r2 = t2.await.unwrap();
    assert_eq!(r1.unwrap_err().code, ErrorCode::IpcDisconnected);
    assert!(r2.is_ok(), "sess_2 must not be failed by sess_1 close");
}

#[tokio::test]
async fn ambiguous_profile_lists_candidates() {
    let backend = Arc::new(MockBackend::new(vec![
        make_profile("prof_a", "bsess_1", Some("Personal")),
        make_profile("prof_b", "bsess_2", Some("Work")),
    ]));
    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);

    let (mut client, server_task) = JsonRpcClient::connect(server).await;

    let res = client
        .call_tool("browser_status", serde_json::json!({}))
        .await;
    assert_eq!(res["isError"], true);
    let err = parse_first_text_json(&res);
    assert_eq!(err["code"], "AMBIGUOUS_PROFILE");
    assert_eq!(err["outcome"], "not_started");
    assert_eq!(err["details"]["candidates"].as_array().unwrap().len(), 2);

    client.close(server_task).await;
}

#[tokio::test]
async fn duplicate_profile_id_is_rejected() {
    let backend = Arc::new(MockBackend::new(vec![
        make_profile("prof_dup", "bsess_1", None),
        make_profile("prof_dup", "bsess_2", None),
    ]));
    let pool = Arc::new(ClientPool::new(backend));
    let err = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::DuplicateProfileId);
}

#[tokio::test]
async fn cancellation_token_emits_cancel_envelope() {
    let profile = make_profile("prof_c", "bsess_c", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let got_cancel = Arc::new(Notify::new());
    let got_cancel_tx = Arc::clone(&got_cancel);
    let req_seen = Arc::new(Notify::new());
    let req_seen_tx = Arc::clone(&req_seen);

    backend
        .set_handler("prof_c", move |mut stream| {
            let got_cancel_tx = Arc::clone(&got_cancel_tx);
            let req_seen_tx = Arc::clone(&req_seen_tx);
            async move {
                let mut seen_req_id = None;
                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::Request(req) => {
                            seen_req_id = Some(req.id);
                            req_seen_tx.notify_one();
                        }
                        Envelope::Cancel(cancel) => {
                            if Some(cancel.request_id.as_str()) == seen_req_id.as_deref() {
                                got_cancel_tx.notify_one();
                            }
                            break;
                        }
                        _ => {}
                    }
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let ct = CancellationToken::new();
    let ct_fire = ct.clone();
    let call_task = tokio::spawn(async move {
        pool.call_command(
            Some(&ProfileId::new("prof_c").unwrap()),
            None,
            CommandRequest::BrowserTabOpen(agy_protocol::TabOpenInput {
                url: "https://slow.example".to_owned(),
                active: None,
                claim: None,
                window_id: None,
                include_snapshot: None,
            }),
            ct,
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(2), req_seen.notified())
        .await
        .expect("server should receive request");
    ct_fire.cancel();

    let err = call_task.await.unwrap().unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    assert_eq!(err.outcome, Outcome::Unknown);
    assert!(!err.retryable);

    tokio::time::timeout(Duration::from_secs(2), got_cancel.notified())
        .await
        .expect("server should receive CancelEnvelope");
}

#[tokio::test]
async fn mutating_command_never_auto_retries_and_preserves_unknown_outcome() {
    let profile = make_profile("prof_drop", "bsess_drop", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let connect_count = Arc::clone(&backend.connect_count);

    backend
        .set_handler("prof_drop", |mut stream| async move {
            let _ = read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await;
            drop(stream);
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let err = pool
        .call_command(
            Some(&ProfileId::new("prof_drop").unwrap()),
            None,
            CommandRequest::BrowserTabOpen(agy_protocol::TabOpenInput {
                url: "https://example.com".to_owned(),
                active: None,
                claim: Some(true),
                window_id: None,
                include_snapshot: None,
            }),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();

    assert_eq!(connect_count.load(Ordering::SeqCst), 1);
    assert_eq!(err.code, ErrorCode::IpcDisconnected);
    assert_eq!(err.outcome, Outcome::Unknown);
    assert!(!err.retryable);

    let call_result = McpBridgeError::protocol_error_to_call_result(&err);
    assert_eq!(call_result.is_error, Some(true));
    let json: serde_json::Value =
        serde_json::from_str(call_result.content[0].as_text().unwrap().text.as_str()).unwrap();
    assert_eq!(json["code"], "IPC_DISCONNECTED");
    assert_eq!(json["outcome"], "unknown");
    assert_eq!(json["retryable"], false);
}

#[test]
fn screenshot_output_budget_includes_metadata_text() {
    let sample = ScreenshotOutput {
        tab_id: 7,
        document_generation: DocumentGeneration::from_u64(1),
        format: ScreenshotFormat::Png,
        width: 100,
        height: 100,
        device_pixel_ratio: 1.0,
        mime_type: "image/png".to_owned(),
        data_base64: "A".repeat(100),
        annotated: false,
        byte_length: 75,
    };

    // Fits base64 alone (100 <= 120) but exceeds budget once metadata text is added!
    let err = format_screenshot_result(sample.clone(), 120).unwrap_err();
    assert_eq!(err.code, ErrorCode::PayloadTooLarge);
    assert_eq!(err.outcome, Outcome::Completed);
    assert!(!err.retryable);
    let details = err.details.unwrap();
    assert!(details["metadataLength"].as_u64().unwrap() > 0);
    assert!(
        details["overheadBytes"].as_u64().unwrap() > 0,
        "serialized MCP content-block overhead must be accounted for"
    );
    let combined_raw =
        details["base64Length"].as_u64().unwrap() + details["metadataLength"].as_u64().unwrap();
    assert!(details["totalOutputBytes"].as_u64().unwrap() > combined_raw);
    assert!(details["totalOutputBytes"].as_u64().unwrap() > 120);

    // Fits cleanly at exact totalOutputBytes boundary and fails 1 byte below it.
    let exact_budget = details["totalOutputBytes"].as_u64().unwrap() as usize;
    assert!(format_screenshot_result(sample.clone(), exact_budget).is_ok());
    assert!(format_screenshot_result(sample, exact_budget - 1).is_err());
}

#[test]
fn snapshot_and_read_text_enforce_serialized_mcp_output_budget() {
    let snap = SnapshotOutput {
        tab_id: 5,
        document_generation: DocumentGeneration::from_u64(1),
        attachment_generation: AttachmentGeneration::from_u64(1),
        url: "https://example.com".to_owned(),
        url_truncated: false,
        title: "Example".to_owned(),
        title_truncated: false,
        truncated: false,
        node_count: 1,
        content: UntrustedPageContent {
            origin: "https://example.com".to_owned(),
            boundary: "agy-untrusted-0123456789abcdef".to_owned(),
            content: "x".repeat(256),
        },
        refs: vec![],
    };
    let snap_err = format_snapshot_result(snap.clone(), 200).unwrap_err();
    assert_eq!(snap_err.code, ErrorCode::PayloadTooLarge);
    assert_eq!(snap_err.outcome, Outcome::Completed);
    assert!(!snap_err.retryable);
    let snap_exact = snap_err.details.unwrap()["totalOutputBytes"]
        .as_u64()
        .unwrap() as usize;
    assert!(format_snapshot_result(snap.clone(), snap_exact).is_ok());
    assert!(format_snapshot_result(snap, snap_exact - 1).is_err());

    let read = ReadTextOutput {
        tab_id: 5,
        document_generation: DocumentGeneration::from_u64(1),
        truncated: false,
        byte_length: 256,
        content: UntrustedPageContent {
            origin: "https://example.com".to_owned(),
            boundary: "agy-untrusted-fedcba9876543210".to_owned(),
            content: "y".repeat(256),
        },
    };
    let read_err = format_read_text_result(read.clone(), 200).unwrap_err();
    assert_eq!(read_err.code, ErrorCode::PayloadTooLarge);
    assert_eq!(read_err.outcome, Outcome::Completed);
    assert!(!read_err.retryable);
    let read_exact = read_err.details.unwrap()["totalOutputBytes"]
        .as_u64()
        .unwrap() as usize;
    assert!(format_read_text_result(read.clone(), read_exact).is_ok());
    assert!(format_read_text_result(read, read_exact - 1).is_err());
}

#[test]
fn snapshot_max_nodes_zero_and_read_text_max_bytes_cap_are_rejected() {
    let snap_zero = BrowserSnapshotParams {
        tab_id: 1,
        session: None,
        include_hidden: None,
        max_depth: None,
        max_nodes: Some(0),
        frame_id: None,
        interactive_only: None,
        compact: None,
        profile_id: None,
    };
    assert_eq!(
        build_snapshot_input(&snap_zero).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    let snap_one = BrowserSnapshotParams {
        max_nodes: Some(1),
        ..snap_zero
    };
    assert_eq!(build_snapshot_input(&snap_one).unwrap().max_nodes, Some(1));

    let read_over = BrowserReadTextParams {
        tab_id: 1,
        session: None,
        target: None,
        max_bytes: Some(MAX_READ_TEXT_BYTES + 1),
        frame_id: None,
        profile_id: None,
    };
    assert_eq!(
        build_read_text_input(&read_over).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    let read_exact = BrowserReadTextParams {
        max_bytes: Some(MAX_READ_TEXT_BYTES),
        ..read_over
    };
    assert_eq!(
        build_read_text_input(&read_exact).unwrap().max_bytes,
        Some(MAX_READ_TEXT_BYTES)
    );
}

#[tokio::test]
async fn delayed_tab_claim_response_does_not_reinstall_closed_session_credential() {
    let dead_cred = "d".repeat(64);
    let prof_gen1 = make_profile_gen("prof_dt", "bsess_dt", "inst_dt1", 1, 4001, None);
    let prof_gen2 = make_profile_gen("prof_dt", "bsess_dt", "inst_dt2", 2, 4002, None);

    let backend = Arc::new(MockBackend::new(vec![prof_gen1]));
    let seen_claims = Arc::clone(&backend.seen_claims);
    let claim_seen = Arc::new(Notify::new());
    let claim_seen_tx = Arc::clone(&claim_seen);
    let release_delayed = Arc::new(Notify::new());
    let release_delayed_rx = Arc::clone(&release_delayed);
    let dead_cred_h = dead_cred.clone();

    backend
        .set_handler("inst_dt1", move |mut stream| {
            let claim_seen_tx = Arc::clone(&claim_seen_tx);
            let release_delayed_rx = Arc::clone(&release_delayed_rx);
            let dead_cred = dead_cred_h.clone();
            async move {
                let Some(Envelope::Request(claim_req)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap()
                else {
                    panic!("expected BrowserTabClaim request");
                };
                assert!(matches!(
                    claim_req.command,
                    CommandRequest::BrowserTabClaim(_)
                ));

                // Emit SessionClosed for sess_dead followed by >1,024 subsequent session closures
                // so sess_dead's individual tombstone is evicted before the delayed claim response.
                let closed = Envelope::SessionClosed(SessionClosedEnvelope {
                    v: 1,
                    client_session_id: "cs-delayed".to_owned(),
                    session: Some(SessionHandle::new("sess_dead").unwrap()),
                    tab_ids: vec![77],
                    lease_generation: Some(LeaseGeneration::from_u64(1)),
                    reason: "tab_closed".to_owned(),
                });
                write_frame_async(&mut stream, &closed, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
                for i in 0..1030usize {
                    let other_closed = Envelope::SessionClosed(SessionClosedEnvelope {
                        v: 1,
                        client_session_id: "cs-delayed".to_owned(),
                        session: Some(SessionHandle::new(format!("sess_other_{i}")).unwrap()),
                        tab_ids: vec![],
                        lease_generation: Some(LeaseGeneration::from_u64(1)),
                        reason: "evict_tombstone".to_owned(),
                    });
                    write_frame_async(&mut stream, &other_closed, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
                claim_seen_tx.notify_one();

                // Serve barrier BrowserStatus so the client reader is guaranteed to have processed
                // SessionClosed before we emit the delayed BrowserTabClaim response.
                let Some(Envelope::Request(barrier_req)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap()
                else {
                    panic!("expected barrier BrowserStatus request");
                };
                assert!(matches!(
                    barrier_req.command,
                    CommandRequest::BrowserStatus(_)
                ));
                let barrier_resp = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: barrier_req.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                            connected: true,
                            profiles: vec![],
                            active_profile_id: None,
                            profile_id: Some(ProfileId::new("prof_dt").unwrap()),
                            profile_label: None,
                            browser_session_id: Some(BrowserSessionId::new("bsess_dt").unwrap()),
                            host_generation: Some(HostGeneration::from_u64(1)),
                            instance_id: None,
                            paused: false,
                            protocol_version: 1,
                            autonomy_mode: AutonomyMode::ConfirmSensitive,
                            controlled_tabs: vec![],
                            pending_approvals: vec![],
                            active_dialogs: vec![],
                        })),
                    },
                });
                write_frame_async(&mut stream, &barrier_resp, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();

                release_delayed_rx.notified().await;
                let delayed_claim_resp = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: claim_req.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserTabClaim(TabClaimOutput {
                            tab: make_tab_summary(77, "https://example.com"),
                            lease: SessionLeaseInfo {
                                session_handle: SessionHandle::new("sess_dead").unwrap(),
                                profile_id: ProfileId::new("prof_dt").unwrap(),
                                browser_session_id: BrowserSessionId::new("bsess_dt").unwrap(),
                                lease_generation: LeaseGeneration::from_u64(1),
                                attachment_generation: None,
                                document_generation: None,
                                tab_id: 77,
                                resume_credential: Some(dead_cred),
                            },
                        })),
                    },
                });
                write_frame_async(&mut stream, &delayed_claim_resp, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    backend
        .set_handler("inst_dt2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let resp = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: req.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                            connected: true,
                            profiles: vec![],
                            active_profile_id: None,
                            profile_id: Some(ProfileId::new("prof_dt").unwrap()),
                            profile_label: None,
                            browser_session_id: Some(BrowserSessionId::new("bsess_dt").unwrap()),
                            host_generation: Some(HostGeneration::from_u64(2)),
                            instance_id: None,
                            paused: false,
                            protocol_version: 1,
                            autonomy_mode: AutonomyMode::ConfirmSensitive,
                            controlled_tabs: vec![],
                            pending_approvals: vec![],
                            active_dialogs: vec![],
                        })),
                    },
                });
                write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::with_client_session_id(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>,
        "cs-delayed",
    ));
    let pool_claim = Arc::clone(&pool);
    let claim_task = tokio::spawn(async move {
        pool_claim
            .call_command(
                None,
                None,
                CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
                    tab_id: 77,
                    takeover: None,
                    reason: None,
                }),
                CancellationToken::new(),
            )
            .await
    });

    tokio::time::timeout(Duration::from_secs(2), claim_seen.notified())
        .await
        .expect("server should receive BrowserTabClaim and emit SessionClosed");

    // Barrier call ensures the client reader task has handled SessionClosed before releasing
    // the delayed BrowserTabClaim response.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    release_delayed.notify_one();
    let claim_out = claim_task.await.unwrap().unwrap();
    let CommandResponse::BrowserTabClaim(out) = claim_out.response else {
        panic!("expected BrowserTabClaim");
    };
    assert_eq!(out.lease.resume_credential, None);

    // Host restarts to gen 2: dead sess_dead credential MUST NOT be resurrected or presented.
    *backend.profiles.lock().await = vec![prof_gen2];
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let claims_log = seen_claims.lock().await;
    assert_eq!(claims_log.len(), 2);
    assert!(
        claims_log[1].is_empty(),
        "delayed BrowserTabClaim response must not reinstall closed session credential, got {:?}",
        claims_log[1]
    );
}

#[test]
fn param_structs_reject_unimplemented_m1_fields() {
    let _s: BrowserStatusParams = serde_json::from_str(r#"{"profileId":"prof_1"}"#).unwrap();
    let t: BrowserTabOpenParams =
        serde_json::from_str(r#"{"url":"about:blank","active":true,"claim":true}"#).unwrap();
    assert_eq!(t.url, "about:blank");
    assert!(
        serde_json::from_str::<BrowserTabOpenParams>(
            r#"{"url":"about:blank","windowMode":"group"}"#
        )
        .is_err()
    );
    assert!(
        serde_json::from_str::<BrowserTabOpenParams>(r#"{"url":"about:blank","groupName":"AGY"}"#)
            .is_err()
    );

    let n: BrowserNavigateParams =
        serde_json::from_str(r#"{"tabId":1,"action":"reload","waitUntil":"load"}"#).unwrap();
    assert_eq!(n.action, NavigateActionParam::Reload);
    assert_eq!(n.wait_until, Some(LoadStateParam::Load));
    assert!(
        serde_json::from_str::<BrowserNavigateParams>(
            r#"{"tabId":1,"action":"reload","waitUntil":"network_idle"}"#
        )
        .is_err()
    );

    let sc: BrowserScreenshotParams = serde_json::from_str(
        r#"{"tabId":1,"format":"webp","quality":80,"maxDimension":1280,"fullPage":true,"annotate":true,"clip":{"x":0,"y":10,"width":200,"height":150}}"#,
    )
    .unwrap();
    assert_eq!(sc.format, Some(ScreenshotFormatParam::Webp));
    assert_eq!(sc.full_page, Some(true));
    assert_eq!(sc.annotate, Some(true));
    assert!(sc.clip.is_some());
    assert!(
        serde_json::from_str::<BrowserScreenshotParams>(r#"{"tabId":1,"bogusField":true}"#)
            .is_err()
    );
    let _tl: BrowserTabListParams = serde_json::from_str(r#"{"includeAll":true}"#).unwrap();
    let _tc: BrowserTabClaimParams =
        serde_json::from_str(r#"{"tabId":7,"takeover":true,"reason":"debug"}"#).unwrap();
    let _tr: BrowserTabReleaseParams =
        serde_json::from_str(r#"{"tabId":7,"session":"sess_7","closeTab":false}"#).unwrap();
    let _sn: BrowserSnapshotParams = serde_json::from_str(
        r#"{"tabId":7,"session":"sess_7","includeHidden":false,"maxDepth":4,"maxNodes":250,"frameId":"f1","interactiveOnly":true}"#,
    )
    .unwrap();
}

#[tokio::test]
async fn tab_claim_captures_and_release_evicts_resume_credential() {
    let cred_1 = "a".repeat(64);
    let cred_2 = "b".repeat(64);
    let prof_gen1 = make_profile_gen("prof_cr", "bsess_cr", "inst_cr1", 1, 3001, None);
    let prof_gen2 = make_profile_gen("prof_cr", "bsess_cr", "inst_cr2", 2, 3002, None);

    let backend = Arc::new(MockBackend::new(vec![prof_gen1]));
    let seen_claims = Arc::clone(&backend.seen_claims);
    let c1_h = cred_1.clone();
    let c2_h = cred_2.clone();

    backend
        .set_handler("inst_cr1", move |mut stream| {
            let c1 = c1_h.clone();
            let c2 = c2_h.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let resp_data = match req.command {
                        CommandRequest::BrowserTabClaim(inp) => {
                            let (sess, cred) = if inp.tab_id == 1 {
                                ("sess_c1", c1.clone())
                            } else {
                                ("sess_c2", c2.clone())
                            };
                            CommandResponse::BrowserTabClaim(TabClaimOutput {
                                tab: make_tab_summary(inp.tab_id, "https://example.com"),
                                lease: SessionLeaseInfo {
                                    session_handle: SessionHandle::new(sess).unwrap(),
                                    profile_id: ProfileId::new("prof_cr").unwrap(),
                                    browser_session_id: BrowserSessionId::new("bsess_cr").unwrap(),
                                    lease_generation: LeaseGeneration::from_u64(1),
                                    attachment_generation: Some(AttachmentGeneration::from_u64(1)),
                                    document_generation: Some(DocumentGeneration::from_u64(1)),
                                    tab_id: inp.tab_id,
                                    resume_credential: Some(cred),
                                },
                            })
                        }
                        CommandRequest::BrowserTabRelease(inp) => {
                            // Only tab 1 succeeds; tab 2 returns released: false so its credential must stay.
                            CommandResponse::BrowserTabRelease(TabReleaseOutput {
                                tab_id: inp.tab_id,
                                released: inp.tab_id == 1,
                                closed: false,
                            })
                        }
                        other => panic!("unexpected command on inst_cr1: {other:?}"),
                    };
                    let resp = Envelope::Response(ResponseEnvelope {
                        v: 1,
                        id: req.id,
                        body: ResponseBody::Ok {
                            result: Box::new(resp_data),
                        },
                    });
                    write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            }
        })
        .await;

    backend
        .set_handler("inst_cr2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let resp = Envelope::Response(ResponseEnvelope {
                    v: 1,
                    id: req.id,
                    body: ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                            connected: true,
                            profiles: vec![],
                            active_profile_id: None,
                            profile_id: Some(ProfileId::new("prof_cr").unwrap()),
                            profile_label: None,
                            browser_session_id: Some(BrowserSessionId::new("bsess_cr").unwrap()),
                            host_generation: Some(HostGeneration::from_u64(2)),
                            instance_id: None,
                            paused: false,
                            protocol_version: 1,
                            autonomy_mode: AutonomyMode::ConfirmSensitive,
                            controlled_tabs: vec![],
                            pending_approvals: vec![],
                            active_dialogs: vec![],
                        })),
                    },
                });
                write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // Claim tab 1 and tab 2 via ClientPool; both credentials must be stripped from output.
    for tab_id in [1u32, 2u32] {
        let out = pool
            .call_command(
                None,
                None,
                CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
                    tab_id,
                    takeover: None,
                    reason: None,
                }),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let CommandResponse::BrowserTabClaim(claim_out) = out.response else {
            panic!("expected BrowserTabClaim");
        };
        assert_eq!(claim_out.lease.resume_credential, None);
    }

    // Release tab 1 (released: true -> evict sess_c1) and attempt tab 2 (released: false -> keep sess_c2).
    pool.call_command(
        None,
        Some(SessionHandle::new("sess_c1").unwrap()),
        CommandRequest::BrowserTabRelease(agy_protocol::TabReleaseInput {
            tab_id: 1,
            close_tab: Some(false),
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    pool.call_command(
        None,
        Some(SessionHandle::new("sess_c2").unwrap()),
        CommandRequest::BrowserTabRelease(agy_protocol::TabReleaseInput {
            tab_id: 2,
            close_tab: Some(false),
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    // Restart host to gen 2; reconnect must present ONLY sess_c2's credential.
    *backend.profiles.lock().await = vec![prof_gen2];
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let claims_log = seen_claims.lock().await;
    assert_eq!(claims_log.len(), 2);
    assert_eq!(claims_log[1].len(), 1);
    assert_eq!(claims_log[1][0].session.as_str(), "sess_c2");
    assert_eq!(claims_log[1][0].resume_credential, cred_2);
}

#[test]
fn ref_target_param_parses_ref_and_coords_and_rejects_invalid() {
    let ref_params: BrowserReadTextParams = serde_json::from_str(
        r#"{"tabId":3,"target":{"type":"ref","ref":"@e12","frameId":"frame-1","expectedAttachmentGeneration":"4","expectedDocumentGeneration":"9"}}"#,
    )
    .unwrap();
    let ref_input = build_read_text_input(&ref_params).unwrap();
    assert_eq!(
        ref_input.target,
        Some(RefTarget::Ref {
            element_ref: ElementRef::new("@e12").unwrap(),
            frame_id: Some("frame-1".to_owned()),
            expected_attachment_generation: AttachmentGeneration::from_u64(4),
            expected_document_generation: Some(DocumentGeneration::from_u64(9)),
        })
    );

    let coords_params: BrowserReadTextParams = serde_json::from_str(
        r#"{"tabId":3,"target":{"type":"coords","x":120.5,"y":-4.25,"expectedDocumentGeneration":"7"}}"#,
    )
    .unwrap();
    let coords_input = build_read_text_input(&coords_params).unwrap();
    assert_eq!(
        coords_input.target,
        Some(RefTarget::Coords {
            x: 120.5,
            y: -4.25,
            expected_document_generation: DocumentGeneration::from_u64(7),
        })
    );

    // Invalid ref syntax and non-finite coords must fail cleanly with INVALID_PARAMS.
    let bad_ref = RefTargetParam::Ref {
        element_ref: "button1".to_owned(),
        frame_id: None,
        expected_attachment_generation: "1".to_owned(),
        expected_document_generation: None,
    };
    assert_eq!(
        parse_ref_target(&bad_ref).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    let bad_coords = RefTargetParam::Coords {
        x: f64::NAN,
        y: 1.0,
        expected_document_generation: "1".to_owned(),
    };
    assert_eq!(
        parse_ref_target(&bad_coords).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    // Unknown tag or extra field rejected by serde.
    assert!(serde_json::from_str::<RefTargetParam>(r#"{"type":"css","selector":".btn"}"#).is_err());
    assert!(
        serde_json::from_str::<RefTargetParam>(
            r#"{"type":"coords","x":1,"y":2,"expectedDocumentGeneration":"1","extra":true}"#
        )
        .is_err()
    );
}

#[test]
fn viewport_rect_param_validates_finite_and_positive_dimensions() {
    let valid = ViewportRectParam {
        x: 0.0,
        y: -12.5,
        width: 100.0,
        height: 0.5,
    };
    assert_eq!(
        parse_viewport_rect(&valid).unwrap(),
        ViewportRect {
            x: 0.0,
            y: -12.5,
            width: 100.0,
            height: 0.5,
        }
    );

    for bad in [
        ViewportRectParam {
            x: f64::NAN,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: f64::INFINITY,
            width: 10.0,
            height: 10.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 10.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: -5.0,
            height: 10.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: f64::INFINITY,
            height: 10.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 0.0,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: f64::NEG_INFINITY,
        },
        ViewportRectParam {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: f64::NAN,
        },
    ] {
        assert_eq!(
            parse_viewport_rect(&bad).unwrap_err().code,
            ErrorCode::InvalidParams,
            "expected invalid rect to fail: {bad:?}"
        );
        let sc = BrowserScreenshotParams {
            tab_id: 1,
            session: None,
            format: None,
            quality: None,
            full_page: None,
            max_dimension: None,
            annotate: None,
            clip: Some(bad),
            profile_id: None,
        };
        assert_eq!(
            build_screenshot_input(&sc).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }
}

fn sample_ref_param() -> RefTargetParam {
    RefTargetParam::Ref {
        element_ref: "@e1".to_owned(),
        frame_id: None,
        expected_attachment_generation: "1".to_owned(),
        expected_document_generation: None,
    }
}

#[test]
fn m3_param_validators_enforce_strict_ranges_and_radio_policy() {
    // browser_click: clickCount 1..=3
    for bad_count in [0, 4] {
        let params = BrowserClickParams {
            tab_id: 1,
            target: sample_ref_param(),
            button: None,
            click_count: Some(bad_count),
            modifiers: None,
            force: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_click_input(&params).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }
    let ok_click = BrowserClickParams {
        tab_id: 1,
        target: sample_ref_param(),
        button: None,
        click_count: Some(3),
        modifiers: None,
        force: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(build_click_input(&ok_click).unwrap().click_count, Some(3));

    // browser_type: text max length and delayMs 0..=2000
    let too_long_text = BrowserTypeParams {
        tab_id: 1,
        target: None,
        text: "a".repeat(MAX_ACTION_TEXT_BYTES + 1),
        clear_first: None,
        submit: None,
        delay_ms: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_type_input(&too_long_text).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let bad_delay = BrowserTypeParams {
        tab_id: 1,
        target: None,
        text: "ok".to_owned(),
        clear_first: None,
        submit: None,
        delay_ms: Some(MAX_TYPE_DELAY_MS + 1),
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_type_input(&bad_delay).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    // browser_press_key: non-empty, spacebar allowed, bounded
    let empty_key = BrowserPressKeyParams {
        tab_id: 1,
        key: String::new(),
        modifiers: None,
        target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_press_key_input(&empty_key).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let too_long_key = BrowserPressKeyParams {
        tab_id: 1,
        key: "k".repeat(MAX_KEY_BYTES + 1),
        modifiers: None,
        target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_press_key_input(&too_long_key).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let space_key = BrowserPressKeyParams {
        tab_id: 1,
        key: " ".to_owned(),
        modifiers: None,
        target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(build_press_key_input(&space_key).unwrap().key, " ");

    // browser_fill_form: 1..=64 and radio "false" rejection
    let empty_form = BrowserFillFormParams {
        tab_id: 1,
        fields: vec![],
        submit_target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_fill_form_input(&empty_form).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let oversized_form = BrowserFillFormParams {
        tab_id: 1,
        fields: (0..=MAX_FILL_FORM_FIELDS)
            .map(|_| FormFieldEntryParam {
                target: sample_ref_param(),
                kind: FormFieldKindParam::Text,
                value: "x".to_owned(),
            })
            .collect(),
        submit_target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_fill_form_input(&oversized_form).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let radio_false = BrowserFillFormParams {
        tab_id: 1,
        fields: vec![FormFieldEntryParam {
            target: sample_ref_param(),
            kind: FormFieldKindParam::Radio,
            value: "false".to_owned(),
        }],
        submit_target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    let radio_err = build_fill_form_input(&radio_false).unwrap_err();
    assert_eq!(radio_err.code, ErrorCode::InvalidParams);
    assert!(
        radio_err.message.contains("cannot be unchecked"),
        "expected explanation in error message, got: {}",
        radio_err.message
    );

    // browser_pointer: endTarget required for drag, rejected otherwise; steps 1..=50
    let drag_missing_end = BrowserPointerParams {
        tab_id: 1,
        action: PointerActionParam::Drag,
        target: sample_ref_param(),
        end_target: None,
        steps: None,
        modifiers: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_pointer_input(&drag_missing_end).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let hover_with_end = BrowserPointerParams {
        tab_id: 1,
        action: PointerActionParam::Hover,
        target: sample_ref_param(),
        end_target: Some(sample_ref_param()),
        steps: None,
        modifiers: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_pointer_input(&hover_with_end).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let move_with_end = BrowserPointerParams {
        tab_id: 1,
        action: PointerActionParam::Move,
        target: sample_ref_param(),
        end_target: Some(sample_ref_param()),
        steps: None,
        modifiers: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_pointer_input(&move_with_end).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    for bad_steps in [0, MAX_POINTER_STEPS + 1] {
        let p = BrowserPointerParams {
            tab_id: 1,
            action: PointerActionParam::Drag,
            target: sample_ref_param(),
            end_target: Some(sample_ref_param()),
            steps: Some(bad_steps),
            modifiers: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_pointer_input(&p).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }

    // browser_scroll: finite deltas
    for (dx, dy) in [
        (f64::NAN, 0.0),
        (0.0, f64::INFINITY),
        (f64::NEG_INFINITY, 1.0),
    ] {
        let s = BrowserScrollParams {
            tab_id: 1,
            delta_x: dx,
            delta_y: dy,
            target: None,
            behavior: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_scroll_input(&s).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }

    // browser_dialog: canonical decimal dialogGeneration and bounded promptText
    for bad_gen in ["", "01", "-1", "abc"] {
        let d = BrowserDialogParams {
            tab_id: 1,
            dialog_generation: bad_gen.to_owned(),
            action: DialogActionParam::Accept,
            prompt_text: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_dialog_input(&d).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }
    let long_prompt = BrowserDialogParams {
        tab_id: 1,
        dialog_generation: "5".to_owned(),
        action: DialogActionParam::Accept,
        prompt_text: Some("p".repeat(MAX_ACTION_TEXT_BYTES + 1)),
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_dialog_input(&long_prompt).unwrap_err().code,
        ErrorCode::InvalidParams
    );

    // browser_wait: timeoutMs 1..=300_000 and default 30_000
    for bad_timeout in [0, MAX_WAIT_TIMEOUT_MS + 1] {
        let w = BrowserWaitParams {
            tab_id: 1,
            condition: WaitConditionParam::Dialog { active: true },
            timeout_ms: Some(bad_timeout),
            include_snapshot: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_wait_input(&w).unwrap_err().code,
            ErrorCode::InvalidParams
        );
    }
    let default_wait = BrowserWaitParams {
        tab_id: 1,
        condition: WaitConditionParam::Dialog { active: false },
        timeout_ms: None,
        include_snapshot: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_wait_input(&default_wait).unwrap().timeout_ms,
        Some(SafeU64::new(DEFAULT_WAIT_TIMEOUT_MS).unwrap())
    );
}

#[test]
fn wait_load_state_maps_all_four_variants_and_deadline_clamps() {
    for (param, expected) in [
        (WaitLoadStateParam::Commit, LoadState::Commit),
        (
            WaitLoadStateParam::DomContentLoaded,
            LoadState::DomContentLoaded,
        ),
        (WaitLoadStateParam::Load, LoadState::Load),
        (WaitLoadStateParam::NetworkIdle, LoadState::NetworkIdle),
    ] {
        assert_eq!(
            parse_wait_condition(&WaitConditionParam::LoadState { state: param }).unwrap(),
            WaitCondition::LoadState { state: expected }
        );
    }

    assert_eq!(resolve_wait_ipc_deadline_ms(1), 5_001);
    assert_eq!(resolve_wait_ipc_deadline_ms(30_000), 35_000);
    assert_eq!(resolve_wait_ipc_deadline_ms(300_000), 305_000);
    assert_eq!(
        resolve_wait_ipc_deadline_ms(u64::MAX),
        MAX_WAIT_IPC_DEADLINE_MS
    );

    // Ensure WaitLoadStateParam schema advertises all 4 variants while LoadStateParam stays 2.
    let wait_schema =
        serde_json::to_value(rmcp::schemars::schema_for!(WaitLoadStateParam)).unwrap();
    assert_eq!(
        wait_schema["enum"],
        serde_json::json!(["commit", "dom_content_loaded", "load", "network_idle"])
    );
    let nav_schema = serde_json::to_value(rmcp::schemars::schema_for!(LoadStateParam)).unwrap();
    assert_eq!(nav_schema["enum"], serde_json::json!(["commit", "load"]));
}

#[test]
fn format_json_result_enforces_output_budget_and_m3_schemas_are_objects() {
    let payload = serde_json::json!({ "ok": true, "msg": "x".repeat(256) });
    let err = format_json_result(&payload, 100).unwrap_err();
    assert_eq!(err.code, ErrorCode::PayloadTooLarge);
    assert_eq!(err.outcome, Outcome::Completed);
    assert!(!err.retryable);
    let details = err.details.expect("details");
    assert_eq!(details["budgetBytes"], 100);
    assert!(details["totalOutputBytes"].as_u64().unwrap() > 100);

    let schemas = [
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserClickParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserTypeParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserPressKeyParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserFillFormParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserPointerParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserScrollParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserDialogParams)).unwrap(),
        serde_json::to_value(rmcp::schemars::schema_for!(BrowserWaitParams)).unwrap(),
    ];
    for schema in schemas {
        assert_eq!(schema["type"], "object");
        assert_eq!(schema["additionalProperties"], false);
    }
}

#[test]
fn fill_form_enforces_strict_checkbox_and_radio_values() {
    for ok_val in ["true", "false"] {
        let params = BrowserFillFormParams {
            tab_id: 1,
            fields: vec![FormFieldEntryParam {
                target: sample_ref_param(),
                kind: FormFieldKindParam::Checkbox,
                value: ok_val.to_owned(),
            }],
            submit_target: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_fill_form_input(&params).unwrap().fields[0].value,
            ok_val
        );
    }

    for bad_checkbox in [
        "",
        "TRUE",
        "False",
        "1",
        "yes",
        " true",
        "secret-checkbox-val",
    ] {
        let params = BrowserFillFormParams {
            tab_id: 1,
            fields: vec![FormFieldEntryParam {
                target: sample_ref_param(),
                kind: FormFieldKindParam::Checkbox,
                value: bad_checkbox.to_owned(),
            }],
            submit_target: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        let err = build_fill_form_input(&params).unwrap_err();
        assert_eq!(
            err.code,
            ErrorCode::InvalidParams,
            "expected checkbox value {bad_checkbox:?} to be rejected"
        );
        if !bad_checkbox.is_empty() {
            assert!(
                !err.message.contains(bad_checkbox),
                "checkbox error message must not echo untrusted value: {}",
                err.message
            );
        }
    }

    let ok_radio = BrowserFillFormParams {
        tab_id: 1,
        fields: vec![FormFieldEntryParam {
            target: sample_ref_param(),
            kind: FormFieldKindParam::Radio,
            value: "true".to_owned(),
        }],
        submit_target: None,
        include_snapshot: None,
        approval_continuation: None,
        profile_id: None,
        session: None,
    };
    assert_eq!(
        build_fill_form_input(&ok_radio).unwrap().fields[0].value,
        "true"
    );

    for bad_radio in [
        "false",
        "",
        "TRUE",
        "False",
        "option-a",
        " true",
        "secret-radio-val",
    ] {
        let params = BrowserFillFormParams {
            tab_id: 1,
            fields: vec![FormFieldEntryParam {
                target: sample_ref_param(),
                kind: FormFieldKindParam::Radio,
                value: bad_radio.to_owned(),
            }],
            submit_target: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        let err = build_fill_form_input(&params).unwrap_err();
        assert_eq!(
            err.code,
            ErrorCode::InvalidParams,
            "expected radio value {bad_radio:?} to be rejected"
        );
        if bad_radio == "false" {
            assert!(err.message.contains("cannot be unchecked"));
        } else if !bad_radio.is_empty() {
            assert!(
                !err.message.contains(bad_radio),
                "radio error message must not echo untrusted value: {}",
                err.message
            );
        }
    }

    // Length validation must run before checkbox/radio enum validation.
    let oversized = "z".repeat(MAX_ACTION_TEXT_BYTES + 1);
    for kind in [FormFieldKindParam::Checkbox, FormFieldKindParam::Radio] {
        let params = BrowserFillFormParams {
            tab_id: 1,
            fields: vec![FormFieldEntryParam {
                target: sample_ref_param(),
                kind,
                value: oversized.clone(),
            }],
            submit_target: None,
            include_snapshot: None,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        let err = build_fill_form_input(&params).unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidParams);
        assert!(
            err.message.contains("exceeds maximum length"),
            "expected length validation before enum check for {kind:?}, got: {}",
            err.message
        );
        assert!(!err.message.contains(&oversized));
    }
}

#[test]
fn format_json_result_returns_internal_error_on_serialization_failure() {
    struct AlwaysFailSerialize;

    impl serde::Serialize for AlwaysFailSerialize {
        fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
        where
            S: serde::Serializer,
        {
            Err(serde::ser::Error::custom("boom"))
        }
    }

    let err = format_json_result(&AlwaysFailSerialize, 1024).unwrap_err();
    assert_eq!(err.code, ErrorCode::InternalError);
    assert_eq!(err.outcome, Outcome::Completed);
    assert!(!err.retryable);
    assert!(
        err.message.contains("boom"),
        "expected underlying serde error in message, got: {}",
        err.message
    );
}

#[test]
fn compact_and_include_snapshot_flags_canonicalize_across_builders() {
    use agy_mcp::tools::build_navigate_input;

    for (raw, expected) in [(None, None), (Some(false), None), (Some(true), Some(true))] {
        let snap = BrowserSnapshotParams {
            tab_id: 1,
            session: None,
            include_hidden: None,
            max_depth: None,
            max_nodes: None,
            frame_id: None,
            interactive_only: None,
            compact: raw,
            profile_id: None,
        };
        assert_eq!(build_snapshot_input(&snap).unwrap().compact, expected);

        let nav = BrowserNavigateParams {
            tab_id: 1,
            session: None,
            action: NavigateActionParam::Reload,
            url: None,
            wait_until: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
        };
        assert_eq!(
            build_navigate_input(&nav).unwrap().include_snapshot,
            expected
        );

        let click = BrowserClickParams {
            tab_id: 1,
            target: sample_ref_param(),
            button: None,
            click_count: None,
            modifiers: None,
            force: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_click_input(&click).unwrap().include_snapshot,
            expected
        );

        let ty = BrowserTypeParams {
            tab_id: 1,
            target: None,
            text: "hi".to_owned(),
            clear_first: None,
            submit: None,
            delay_ms: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(build_type_input(&ty).unwrap().include_snapshot, expected);

        let pk = BrowserPressKeyParams {
            tab_id: 1,
            key: "Enter".to_owned(),
            modifiers: None,
            target: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_press_key_input(&pk).unwrap().include_snapshot,
            expected
        );

        let form = BrowserFillFormParams {
            tab_id: 1,
            fields: vec![FormFieldEntryParam {
                target: sample_ref_param(),
                kind: FormFieldKindParam::Text,
                value: "v".to_owned(),
            }],
            submit_target: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_fill_form_input(&form).unwrap().include_snapshot,
            expected
        );

        let ptr = BrowserPointerParams {
            tab_id: 1,
            action: PointerActionParam::Hover,
            target: sample_ref_param(),
            end_target: None,
            steps: None,
            modifiers: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_pointer_input(&ptr).unwrap().include_snapshot,
            expected
        );

        let scroll = BrowserScrollParams {
            tab_id: 1,
            delta_x: 0.0,
            delta_y: 100.0,
            target: None,
            behavior: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(
            build_scroll_input(&scroll).unwrap().include_snapshot,
            expected
        );

        let dlg = BrowserDialogParams {
            tab_id: 1,
            dialog_generation: "1".to_owned(),
            action: DialogActionParam::Accept,
            prompt_text: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
            session: None,
        };
        assert_eq!(build_dialog_input(&dlg).unwrap().include_snapshot, expected);

        let wait = BrowserWaitParams {
            tab_id: 1,
            condition: WaitConditionParam::Dialog { active: true },
            timeout_ms: None,
            include_snapshot: raw,
            profile_id: None,
            session: None,
        };
        assert_eq!(build_wait_input(&wait).unwrap().include_snapshot, expected);
    }
}

#[tokio::test]
async fn browser_navigate_enforces_8mib_mcp_output_budget() {
    let profile = make_profile("prof_nav_big", "bsess_nav_big", Some("BigNav"));
    let backend = Arc::new(MockBackend::new(vec![profile]));
    backend
        .set_handler("prof_nav_big", |mut stream| async move {
            while let Ok(Some(env)) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                if let Envelope::Request(req) = env {
                    let body = ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserNavigate(NavigateOutput {
                            tab_id: 1,
                            delta: ActionDelta {
                                url: "https://example.com".to_owned(),
                                url_truncated: false,
                                title: "Big".to_owned(),
                                title_truncated: false,
                                document_generation: DocumentGeneration::from_u64(1),
                                attachment_generation: None,
                                dialog: None,
                                focused_ref: None,
                                snapshot: Some(Box::new(SnapshotOutput {
                                    tab_id: 1,
                                    document_generation: DocumentGeneration::from_u64(1),
                                    attachment_generation: AttachmentGeneration::from_u64(1),
                                    url: "https://example.com".to_owned(),
                                    url_truncated: false,
                                    title: "Big".to_owned(),
                                    title_truncated: false,
                                    truncated: false,
                                    node_count: 1,
                                    content: UntrustedPageContent {
                                        origin: "https://example.com".to_owned(),
                                        boundary: "agy-untrusted-0123456789abcdef".to_owned(),
                                        content: "n".repeat(9 * 1024 * 1024),
                                    },
                                    refs: vec![],
                                })),
                                snapshot_settled: Some(true),
                                snapshot_skipped_reason: None,
                                runtime_state: TabRuntimeState {
                                    attachment: AttachmentState::Attached,
                                    human_authority: HumanAuthorityState::Active,
                                    execution: ExecutionState::Idle,
                                    active_dialog_generation: None,
                                },
                                summary: "navigated".to_owned(),
                            },
                        })),
                    };
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body,
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    let res = client
        .call_tool(
            "browser_navigate",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "action": "reload",
                "includeSnapshot": true
            }),
        )
        .await;
    assert_eq!(res["isError"], true);
    let err = parse_first_text_json(&res);
    assert_eq!(err["code"], "PAYLOAD_TOO_LARGE");
    assert_eq!(err["outcome"], "completed");

    client.close(task).await;
}

#[test]
fn build_tab_open_input_normalizes_include_snapshot_and_rejects_unclaimed_snapshot() {
    use agy_mcp::tools::{BrowserTabOpenParams, build_tab_open_input};

    let omitted = BrowserTabOpenParams {
        url: "https://example.com".to_owned(),
        profile_id: None,
        active: None,
        claim: None,
        window_id: None,
        include_snapshot: None,
        approval_continuation: None,
    };
    assert_eq!(
        build_tab_open_input(&omitted).unwrap().include_snapshot,
        None
    );

    let false_flag = BrowserTabOpenParams {
        include_snapshot: Some(false),
        ..omitted.clone()
    };
    assert_eq!(
        build_tab_open_input(&false_flag).unwrap().include_snapshot,
        None
    );

    let true_flag = BrowserTabOpenParams {
        include_snapshot: Some(true),
        ..omitted.clone()
    };
    assert_eq!(
        build_tab_open_input(&true_flag).unwrap().include_snapshot,
        Some(true)
    );

    let rejected = BrowserTabOpenParams {
        claim: Some(false),
        include_snapshot: Some(true),
        ..omitted
    };
    let err = build_tab_open_input(&rejected).unwrap_err();
    assert_eq!(err.code, ErrorCode::InvalidParams);
    assert!(err.message.contains("includeSnapshot=true"));
    assert!(err.message.contains("claim=false"));
}

#[tokio::test]
async fn browser_tab_open_drops_oversized_snapshot_to_preserve_tab_and_lease() {
    let profile = make_profile("prof_open_big", "bsess_open_big", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    backend
        .set_handler("prof_open_big", |mut stream| async move {
            while let Ok(Some(env)) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                if let Envelope::Request(req) = env {
                    let body = ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserTabOpen(TabOpenOutput {
                            tab: make_tab_summary(55, "https://example.com"),
                            lease: Some(SessionLeaseInfo {
                                session_handle: SessionHandle::new("sess_55").unwrap(),
                                profile_id: ProfileId::new("prof_open_big").unwrap(),
                                browser_session_id: BrowserSessionId::new("bsess_open_big")
                                    .unwrap(),
                                lease_generation: LeaseGeneration::from_u64(1),
                                attachment_generation: Some(AttachmentGeneration::from_u64(1)),
                                document_generation: Some(DocumentGeneration::from_u64(1)),
                                tab_id: 55,
                                resume_credential: Some("a".repeat(64)),
                            }),
                            snapshot: Some(Box::new(SnapshotOutput {
                                tab_id: 55,
                                document_generation: DocumentGeneration::from_u64(1),
                                attachment_generation: AttachmentGeneration::from_u64(1),
                                url: "https://example.com".to_owned(),
                                url_truncated: false,
                                title: "Big".to_owned(),
                                title_truncated: false,
                                truncated: false,
                                node_count: 1,
                                content: UntrustedPageContent {
                                    origin: "https://example.com".to_owned(),
                                    boundary: "agy-untrusted-0123456789abcdef".to_owned(),
                                    content: "x".repeat(9 * 1024 * 1024),
                                },
                                refs: vec![],
                            })),
                            snapshot_settled: Some(true),
                            snapshot_skipped_reason: None,
                        })),
                    };
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body,
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    let res = client
        .call_tool(
            "browser_tab_open",
            serde_json::json!({
                "url": "https://example.com",
                "includeSnapshot": true
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let out = parse_first_text_json(&res);
    assert_eq!(out["tab"]["tabId"], 55);
    assert_eq!(out["lease"]["sessionHandle"], "sess_55");
    assert!(out["lease"].get("resumeCredential").is_none());
    assert!(out.get("snapshot").is_none_or(serde_json::Value::is_null));
    assert!(
        out.get("snapshotSettled")
            .is_none_or(serde_json::Value::is_null)
    );
    assert_eq!(out["snapshotSkippedReason"], "output_budget_exceeded");

    client.close(task).await;
}

#[tokio::test]
async fn browser_tab_open_enforces_mcp_output_budget_with_completed_outcome() {
    let profile = make_profile("prof_open_huge_meta", "bsess_open_huge_meta", None);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    backend
        .set_handler("prof_open_huge_meta", |mut stream| async move {
            while let Ok(Some(env)) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                if let Envelope::Request(req) = env {
                    let mut tab = make_tab_summary(56, "https://example.com");
                    tab.fav_icon_url = Some(format!(
                        "data:image/png;base64,{}",
                        "A".repeat(9 * 1024 * 1024)
                    ));
                    let body = ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserTabOpen(TabOpenOutput {
                            tab,
                            lease: None,
                            snapshot: None,
                            snapshot_settled: None,
                            snapshot_skipped_reason: None,
                        })),
                    };
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body,
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    let res = client
        .call_tool(
            "browser_tab_open",
            serde_json::json!({
                "url": "https://example.com",
                "claim": false
            }),
        )
        .await;
    assert_eq!(res["isError"], true);
    let err = parse_first_text_json(&res);
    assert_eq!(err["code"], "PAYLOAD_TOO_LARGE");
    assert_eq!(err["outcome"], "completed");

    client.close(task).await;
}

#[tokio::test]
async fn browser_tab_open_include_snapshot_captures_strips_and_resumes_credential() {
    let cred_1 = "c".repeat(64);
    let rotated_cred = "d".repeat(64);
    let prof_gen1 = make_profile_gen("prof_opt5_res", "bsess_opt5_res", "inst_o1", 1, 3101, None);
    let prof_gen2 = make_profile_gen("prof_opt5_res", "bsess_opt5_res", "inst_o2", 2, 3102, None);

    let backend = Arc::new(MockBackend::new(vec![prof_gen1]));
    let seen_claims = Arc::clone(&backend.seen_claims);
    let cred_h = cred_1.clone();
    let rotated_h = rotated_cred.clone();

    backend
        .set_handshake_hook(move |claims, _| {
            let rotated = rotated_h.clone();
            async move {
                claims
                    .into_iter()
                    .map(|c| ResumedSessionInfo {
                        session: c.session,
                        lease_generation: LeaseGeneration::from_u64(1),
                        resume_credential: rotated.clone(),
                    })
                    .collect()
            }
        })
        .await;

    backend
        .set_handler("inst_o1", move |mut stream| {
            let cred = cred_h.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let resp_data = match req.command {
                        CommandRequest::BrowserTabOpen(inp) => {
                            assert_eq!(inp.include_snapshot, Some(true));
                            CommandResponse::BrowserTabOpen(TabOpenOutput {
                                tab: make_tab_summary(88, &inp.url),
                                lease: Some(SessionLeaseInfo {
                                    session_handle: SessionHandle::new("sess_opt5_open").unwrap(),
                                    profile_id: ProfileId::new("prof_opt5_res").unwrap(),
                                    browser_session_id: BrowserSessionId::new("bsess_opt5_res")
                                        .unwrap(),
                                    lease_generation: LeaseGeneration::from_u64(1),
                                    attachment_generation: Some(AttachmentGeneration::from_u64(7)),
                                    document_generation: Some(DocumentGeneration::from_u64(2)),
                                    tab_id: 88,
                                    resume_credential: Some(cred.clone()),
                                }),
                                snapshot: Some(Box::new(SnapshotOutput {
                                    tab_id: 88,
                                    document_generation: DocumentGeneration::from_u64(2),
                                    attachment_generation: AttachmentGeneration::from_u64(7),
                                    url: inp.url.clone(),
                                    url_truncated: false,
                                    title: "Opened".to_owned(),
                                    title_truncated: false,
                                    truncated: false,
                                    node_count: 1,
                                    content: UntrustedPageContent {
                                        origin: inp.url,
                                        boundary: "agy-untrusted-0123456789abcdef".to_owned(),
                                        content: "[@e1] button \"Go\"".to_owned(),
                                    },
                                    refs: vec![],
                                })),
                                snapshot_settled: Some(true),
                                snapshot_skipped_reason: None,
                            })
                        }
                        other => panic!("unexpected command on inst_o1: {other:?}"),
                    };
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body: ResponseBody::Ok {
                                result: Box::new(resp_data),
                            },
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;

    backend
        .set_handler("inst_o2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                write_frame_async(
                    &mut stream,
                    &Envelope::Response(ResponseEnvelope {
                        v: 1,
                        id: req.id,
                        body: ResponseBody::Ok {
                            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                                connected: true,
                                profiles: vec![],
                                active_profile_id: None,
                                profile_id: Some(ProfileId::new("prof_opt5_res").unwrap()),
                                profile_label: None,
                                browser_session_id: Some(
                                    BrowserSessionId::new("bsess_opt5_res").unwrap(),
                                ),
                                host_generation: Some(HostGeneration::from_u64(2)),
                                instance_id: None,
                                paused: false,
                                protocol_version: 1,
                                autonomy_mode: AutonomyMode::ConfirmSensitive,
                                controlled_tabs: vec![],
                                pending_approvals: vec![],
                                active_dialogs: vec![],
                            })),
                        },
                    }),
                    MAX_IPC_FRAME_BYTES,
                )
                .await
                .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    let res = client
        .call_tool(
            "browser_tab_open",
            serde_json::json!({
                "url": "https://example.com",
                "includeSnapshot": true
            }),
        )
        .await;
    assert_eq!(res["isError"], false);
    let out = parse_first_text_json(&res);
    assert_eq!(out["tab"]["tabId"], 88);
    assert_eq!(out["lease"]["sessionHandle"], "sess_opt5_open");
    assert!(
        out["lease"].get("resumeCredential").is_none(),
        "MCP-visible output must strip resumeCredential"
    );
    assert_eq!(out["snapshot"]["title"], "Opened");
    assert_eq!(out["snapshotSettled"], true);

    // Simulate host restart / reconnect and verify captured credential is presented.
    *backend.profiles.lock().await = vec![prof_gen2];
    let status_res = client
        .call_tool("browser_status", serde_json::json!({}))
        .await;
    assert_eq!(status_res["isError"], false);

    let claims_log = seen_claims.lock().await;
    assert_eq!(claims_log.len(), 2);
    assert!(claims_log[0].is_empty());
    assert_eq!(claims_log[1].len(), 1);
    assert_eq!(claims_log[1][0].session.as_str(), "sess_opt5_open");
    assert_eq!(claims_log[1][0].resume_credential, cred_1);

    client.close(task).await;
}

type FallibleHandshakeHook = Arc<
    dyn Fn(
            Vec<ResumeCredentialClaim>,
            Duration,
        )
            -> Pin<Box<dyn Future<Output = Result<Vec<ResumedSessionInfo>, ProtocolError>> + Send>>
        + Send
        + Sync,
>;

struct FallibleMockBackend {
    profiles: Arc<Mutex<Vec<DiscoveredProfile>>>,
    handlers: Arc<Mutex<HashMap<String, MockHandler>>>,
    handshake_hook: Arc<Mutex<Option<FallibleHandshakeHook>>>,
    connect_count: Arc<AtomicUsize>,
    seen_claims: Arc<Mutex<Vec<Vec<ResumeCredentialClaim>>>>,
}

impl FallibleMockBackend {
    fn new(profiles: Vec<DiscoveredProfile>) -> Self {
        Self {
            profiles: Arc::new(Mutex::new(profiles)),
            handlers: Arc::new(Mutex::new(HashMap::new())),
            handshake_hook: Arc::new(Mutex::new(None)),
            connect_count: Arc::new(AtomicUsize::new(0)),
            seen_claims: Arc::new(Mutex::new(Vec::new())),
        }
    }

    async fn set_handler<F, Fut>(&self, key: &str, handler: F)
    where
        F: Fn(ProfileStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let wrapped: MockHandler = Arc::new(move |stream| Box::pin(handler(stream)));
        self.handlers.lock().await.insert(key.to_owned(), wrapped);
    }

    async fn set_handshake_hook<F, Fut>(&self, hook: F)
    where
        F: Fn(Vec<ResumeCredentialClaim>, Duration) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Vec<ResumedSessionInfo>, ProtocolError>> + Send + 'static,
    {
        *self.handshake_hook.lock().await = Some(Arc::new(move |claims, timeout| {
            Box::pin(hook(claims, timeout))
        }));
    }
}

impl ProfileBackend for FallibleMockBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        let profiles = Arc::clone(&self.profiles);
        Box::pin(async move { Ok(profiles.lock().await.clone()) })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        self.connect_and_handshake_with_progress(
            profile,
            client_session_id,
            resume_claims,
            connect_timeout,
            Arc::new(AtomicBool::new(false)),
        )
    }

    fn connect_and_handshake_with_progress<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        _client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
        credentials_sent: Arc<AtomicBool>,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        let handlers = Arc::clone(&self.handlers);
        let count = Arc::clone(&self.connect_count);
        let seen_claims = Arc::clone(&self.seen_claims);
        let hook = Arc::clone(&self.handshake_hook);
        let inst_id = profile.instance_id.as_str().to_owned();
        let pid = profile.summary.profile_id.as_str().to_owned();
        Box::pin(async move {
            count.fetch_add(1, Ordering::SeqCst);
            seen_claims.lock().await.push(resume_claims.clone());
            if !resume_claims.is_empty() {
                credentials_sent.store(true, Ordering::Release);
            }
            let resumed_sessions = if let Some(h) = hook.lock().await.clone() {
                h(resume_claims, connect_timeout).await?
            } else {
                Vec::new()
            };
            let (client_end, server_end) = tokio::io::duplex(1024 * 1024);
            let handler = {
                let guard = handlers.lock().await;
                guard.get(&inst_id).or_else(|| guard.get(&pid)).cloned()
            };
            if let Some(h) = handler {
                tokio::spawn(async move {
                    h(Box::new(server_end)).await;
                });
            }
            Ok(HandshakeOutput {
                stream: Box::new(client_end) as ProfileStream,
                resumed_sessions,
            })
        })
    }
}

fn status_ok_envelope(id: String, profile_id: &str, bsess: &str, host_gen: u64) -> Envelope {
    Envelope::Response(ResponseEnvelope {
        v: 1,
        id,
        body: ResponseBody::Ok {
            result: Box::new(CommandResponse::BrowserStatus(StatusOutput {
                connected: true,
                profiles: vec![],
                active_profile_id: None,
                profile_id: Some(ProfileId::new(profile_id).unwrap()),
                profile_label: None,
                browser_session_id: Some(BrowserSessionId::new(bsess).unwrap()),
                host_generation: Some(HostGeneration::from_u64(host_gen)),
                instance_id: None,
                paused: false,
                protocol_version: 1,
                autonomy_mode: AutonomyMode::ConfirmSensitive,
                controlled_tabs: vec![],
                pending_approvals: vec![],
                active_dialogs: vec![],
            })),
        },
    })
}

async fn seed_resume_credential(
    backend: &Arc<FallibleMockBackend>,
    inst_id: &str,
    profile_id: &str,
    bsess: &str,
    session_id: &str,
    cred: &str,
) {
    let p = profile_id.to_owned();
    let b = bsess.to_owned();
    let s = session_id.to_owned();
    let c = cred.to_owned();
    backend
        .set_handler(inst_id, move |mut stream| {
            let p = p.clone();
            let b = b.clone();
            let s = s.clone();
            let c = c.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let out = CommandResponse::BrowserTabClaim(TabClaimOutput {
                        tab: make_tab_summary(55, "https://example.com"),
                        lease: SessionLeaseInfo {
                            session_handle: SessionHandle::new(&s).unwrap(),
                            profile_id: ProfileId::new(&p).unwrap(),
                            browser_session_id: BrowserSessionId::new(&b).unwrap(),
                            lease_generation: LeaseGeneration::from_u64(1),
                            attachment_generation: None,
                            document_generation: None,
                            tab_id: 55,
                            resume_credential: Some(c.clone()),
                        },
                    });
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body: ResponseBody::Ok {
                                result: Box::new(out),
                            },
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;
}

#[tokio::test]
async fn resume_timeout_preserves_credentials_and_falls_back_after_two_failures() {
    let cred = "a".repeat(64);
    let cred_rotated = "b".repeat(64);
    let cred_fresh = "c".repeat(64);
    let cred_rotated_final = "d".repeat(64);
    let cred_fresh_rotated = "e".repeat(64);
    let profile_id = ProfileId::new("prof_rfb").unwrap();
    let prof_gen1 = make_profile_gen("prof_rfb", "bsess_rfb", "inst_rfb1", 1, 5001, None);
    let prof_gen2 = make_profile_gen("prof_rfb", "bsess_rfb", "inst_rfb2", 2, 5002, None);
    let prof_gen3 = make_profile_gen("prof_rfb", "bsess_rfb", "inst_rfb3", 3, 5003, None);
    let prof_gen4 = make_profile_gen("prof_rfb", "bsess_rfb", "inst_rfb4", 4, 5004, None);

    let backend = Arc::new(FallibleMockBackend::new(vec![prof_gen1]));
    seed_resume_credential(
        &backend,
        "inst_rfb1",
        "prof_rfb",
        "bsess_rfb",
        "sess_rfb",
        &cred,
    )
    .await;
    backend
        .set_handler("inst_rfb2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let env = status_ok_envelope(req.id, "prof_rfb", "bsess_rfb", 2);
                write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;
    let cred_fresh_for_gen3 = cred_fresh.clone();
    backend
        .set_handler("inst_rfb3", move |mut stream| {
            let cred_fresh_for_gen3 = cred_fresh_for_gen3.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let env = match req.command {
                        CommandRequest::BrowserTabClaim(_) => {
                            Envelope::Response(ResponseEnvelope {
                                v: 1,
                                id: req.id,
                                body: ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserTabClaim(
                                        TabClaimOutput {
                                            tab: make_tab_summary(56, "https://example.com/fresh"),
                                            lease: SessionLeaseInfo {
                                                session_handle: SessionHandle::new(
                                                    "sess_rfb_fresh",
                                                )
                                                .unwrap(),
                                                profile_id: ProfileId::new("prof_rfb").unwrap(),
                                                browser_session_id: BrowserSessionId::new(
                                                    "bsess_rfb",
                                                )
                                                .unwrap(),
                                                lease_generation: LeaseGeneration::from_u64(1),
                                                attachment_generation: None,
                                                document_generation: None,
                                                tab_id: 56,
                                                resume_credential: Some(
                                                    cred_fresh_for_gen3.clone(),
                                                ),
                                            },
                                        },
                                    )),
                                },
                            })
                        }
                        _ => status_ok_envelope(req.id, "prof_rfb", "bsess_rfb", 3),
                    };
                    write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            }
        })
        .await;
    backend
        .set_handler("inst_rfb4", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let env = status_ok_envelope(req.id, "prof_rfb", "bsess_rfb", 4);
                write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // Seed credential on gen 1.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 55,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    // Switch to gen 2 where credential-bearing handshakes fail with Timeout.
    *backend.profiles.lock().await = vec![prof_gen2];
    backend
        .set_handshake_hook(|claims, timeout| async move {
            if !claims.is_empty() {
                assert!(
                    timeout >= Duration::from_secs(10),
                    "credential-bearing handshake must use >= 10s timeout, got {timeout:?}"
                );
                return Err(ProtocolError::new(
                    ErrorCode::Timeout,
                    "simulated resume timeout",
                    false,
                    Outcome::NotStarted,
                ));
            }
            Ok(Vec::new())
        })
        .await;

    // Failure #1: returns Timeout, preserves ResumeStore credential.
    let err1 = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(err1.code, ErrorCode::Timeout);
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    // Failure #2: still presents credential, returns Timeout, preserves ResumeStore credential.
    let err2 = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(err2.code, ErrorCode::Timeout);
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    // Attempt #3: falls back to empty claims so browser_status succeeds without wiping store.
    let ok = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await;
    assert!(ok.is_ok(), "fallback empty-claims connect must succeed");
    assert_eq!(
        pool.resume_claim_count(&profile_id).await,
        1,
        "fallback must keep stored resume credentials intact"
    );

    // Reconnect #4 (gen 3): fallback was one-shot, so preserved credential MUST be presented and rotated.
    *backend.profiles.lock().await = vec![prof_gen3];
    let rotated_for_hook = cred_rotated.clone();
    backend
        .set_handshake_hook(move |claims, _timeout| {
            let rotated_for_hook = rotated_for_hook.clone();
            async move {
                Ok(claims
                    .into_iter()
                    .map(|c| ResumedSessionInfo {
                        session: c.session,
                        lease_generation: LeaseGeneration::from_u64(2),
                        resume_credential: rotated_for_hook.clone(),
                    })
                    .collect())
            }
        })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    // Claim a fresh lease while connected on gen 3.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 56,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(pool.resume_claim_count(&profile_id).await, 2);

    // Reconnect #5 (gen 4): both rotated cred and newly claimed fresh cred MUST be presented and rotated.
    *backend.profiles.lock().await = vec![prof_gen4];
    let rot_a = cred_rotated_final.clone();
    let rot_b = cred_fresh_rotated.clone();
    backend
        .set_handshake_hook(move |claims, _timeout| {
            let rot_a = rot_a.clone();
            let rot_b = rot_b.clone();
            async move {
                Ok(claims
                    .into_iter()
                    .map(|c| {
                        let next_cred = if c.session.as_str() == "sess_rfb" {
                            rot_a.clone()
                        } else {
                            rot_b.clone()
                        };
                        ResumedSessionInfo {
                            session: c.session,
                            lease_generation: LeaseGeneration::from_u64(3),
                            resume_credential: next_cred,
                        }
                    })
                    .collect())
            }
        })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let claims_log = backend.seen_claims.lock().await;
    assert_eq!(claims_log.len(), 6);
    assert!(claims_log[0].is_empty());
    assert_eq!(claims_log[1].len(), 1);
    assert_eq!(claims_log[1][0].resume_credential, cred);
    assert_eq!(claims_log[2].len(), 1);
    assert_eq!(claims_log[2][0].resume_credential, cred);
    assert!(claims_log[3].is_empty());
    assert_eq!(
        claims_log[4].len(),
        1,
        "4th reconnect after fallback must present preserved credential again"
    );
    assert_eq!(claims_log[4][0].resume_credential, cred);

    let mut gen4_pairs: Vec<(&str, &str)> = claims_log[5]
        .iter()
        .map(|c| (c.session.as_str(), c.resume_credential.as_str()))
        .collect();
    gen4_pairs.sort_unstable();
    assert_eq!(
        gen4_pairs,
        vec![
            ("sess_rfb", cred_rotated.as_str()),
            ("sess_rfb_fresh", cred_fresh.as_str()),
        ]
    );
}

enum DuplexHandshakeBehavior {
    Accept {
        rotated_cred: Option<String>,
    },
    EofDuringHello,
    TruncatedFrameBeforeChallenge,
    EofBeforeChallenge,
    StallBeforeChallenge {
        release: Arc<Notify>,
        dropped: Arc<Notify>,
    },
    DropAfterAuthResponse,
}

struct DropNotifyGuard {
    dropped: Option<Arc<Notify>>,
    credentials_sent: Arc<AtomicBool>,
    log: Arc<Mutex<Vec<bool>>>,
}

impl Drop for DropNotifyGuard {
    fn drop(&mut self) {
        let sent = self.credentials_sent.load(Ordering::Acquire);
        if let Ok(mut guard) = self.log.try_lock() {
            guard.push(sent);
        }
        if let Some(notify) = self.dropped.take() {
            notify.notify_waiters();
        }
    }
}

struct DuplexHandshakeBackend {
    profiles: Arc<Mutex<Vec<DiscoveredProfile>>>,
    handlers: Arc<Mutex<HashMap<String, MockHandler>>>,
    behaviors: Arc<Mutex<VecDeque<DuplexHandshakeBehavior>>>,
    server_claims_log: Arc<Mutex<Vec<Option<Vec<ResumeCredentialClaim>>>>>,
    credentials_sent_log: Arc<Mutex<Vec<bool>>>,
}

impl DuplexHandshakeBackend {
    fn new(profiles: Vec<DiscoveredProfile>) -> Self {
        Self {
            profiles: Arc::new(Mutex::new(profiles)),
            handlers: Arc::new(Mutex::new(HashMap::new())),
            behaviors: Arc::new(Mutex::new(VecDeque::new())),
            server_claims_log: Arc::new(Mutex::new(Vec::new())),
            credentials_sent_log: Arc::new(Mutex::new(Vec::new())),
        }
    }

    async fn set_handler<F, Fut>(&self, key: &str, handler: F)
    where
        F: Fn(ProfileStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        let wrapped: MockHandler = Arc::new(move |stream| Box::pin(handler(stream)));
        self.handlers.lock().await.insert(key.to_owned(), wrapped);
    }

    async fn push_behavior(&self, behavior: DuplexHandshakeBehavior) {
        self.behaviors.lock().await.push_back(behavior);
    }
}

impl ProfileBackend for DuplexHandshakeBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        let profiles = Arc::clone(&self.profiles);
        Box::pin(async move { Ok(profiles.lock().await.clone()) })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        self.connect_and_handshake_with_progress(
            profile,
            client_session_id,
            resume_claims,
            connect_timeout,
            Arc::new(AtomicBool::new(false)),
        )
    }

    fn connect_and_handshake_with_progress<'a>(
        &'a self,
        profile: &'a DiscoveredProfile,
        client_session_id: &'a str,
        resume_claims: Vec<ResumeCredentialClaim>,
        _connect_timeout: Duration,
        credentials_sent: Arc<AtomicBool>,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        let handlers = Arc::clone(&self.handlers);
        let behaviors = Arc::clone(&self.behaviors);
        let server_claims_log = Arc::clone(&self.server_claims_log);
        let credentials_sent_log = Arc::clone(&self.credentials_sent_log);
        let profile = profile.clone();
        let client_session_id = client_session_id.to_owned();
        Box::pin(async move {
            let behavior = behaviors
                .lock()
                .await
                .pop_front()
                .unwrap_or(DuplexHandshakeBehavior::Accept { rotated_cred: None });
            let dropped_notify = match &behavior {
                DuplexHandshakeBehavior::StallBeforeChallenge { dropped, .. } => {
                    Some(Arc::clone(dropped))
                }
                _ => None,
            };
            let _drop_guard = DropNotifyGuard {
                dropped: dropped_notify,
                credentials_sent: Arc::clone(&credentials_sent),
                log: credentials_sent_log,
            };

            let (mut client_end, mut server_end) = tokio::io::duplex(1024 * 1024);
            let identity = ServerIdentity {
                profile_id: profile.summary.profile_id.clone(),
                browser_session_id: profile.summary.browser_session_id.clone(),
                host_generation: profile.summary.host_generation.clone(),
                instance_id: profile.instance_id.clone(),
                staging_root: None,
                capabilities: Vec::new(),
            };
            let secret = profile.auth_secret.clone();
            let inst_id = profile.instance_id.as_str().to_owned();
            let pid = profile.summary.profile_id.as_str().to_owned();

            tokio::spawn(async move {
                match behavior {
                    DuplexHandshakeBehavior::Accept { rotated_cred } => {
                        let saw_nonempty = Arc::new(AtomicBool::new(false));
                        let saw_flag = Arc::clone(&saw_nonempty);
                        let claims_for_cb = Arc::clone(&server_claims_log);
                        let server_res = perform_server_handshake(
                            &mut server_end,
                            &secret,
                            &identity,
                            |_conn_id, _client_sid, claims| async move {
                                saw_flag.store(true, Ordering::SeqCst);
                                claims_for_cb.lock().await.push(Some(claims.clone()));
                                match rotated_cred {
                                    Some(next_cred) => claims
                                        .into_iter()
                                        .map(|c| ResumedSessionInfo {
                                            session: c.session,
                                            lease_generation: LeaseGeneration::from_u64(2),
                                            resume_credential: next_cred.clone(),
                                        })
                                        .collect(),
                                    None => Vec::new(),
                                }
                            },
                        )
                        .await;
                        if server_res.is_ok() && !saw_nonempty.load(Ordering::SeqCst) {
                            server_claims_log.lock().await.push(Some(Vec::new()));
                        }
                        if server_res.is_ok() {
                            let handler = {
                                let guard = handlers.lock().await;
                                guard.get(&inst_id).or_else(|| guard.get(&pid)).cloned()
                            };
                            if let Some(h) = handler {
                                h(Box::new(server_end)).await;
                            }
                        }
                    }
                    DuplexHandshakeBehavior::EofDuringHello => {
                        server_claims_log.lock().await.push(None);
                        drop(server_end);
                    }
                    DuplexHandshakeBehavior::TruncatedFrameBeforeChallenge => {
                        let _ =
                            read_frame_async::<_, Envelope>(&mut server_end, MAX_IPC_FRAME_BYTES)
                                .await;
                        server_claims_log.lock().await.push(None);
                        let _ = server_end.write_all(&[0x00, 0x01]).await;
                        drop(server_end);
                    }
                    DuplexHandshakeBehavior::EofBeforeChallenge => {
                        let _ =
                            read_frame_async::<_, Envelope>(&mut server_end, MAX_IPC_FRAME_BYTES)
                                .await;
                        server_claims_log.lock().await.push(None);
                        drop(server_end);
                    }
                    DuplexHandshakeBehavior::StallBeforeChallenge { release, .. } => {
                        let _ =
                            read_frame_async::<_, Envelope>(&mut server_end, MAX_IPC_FRAME_BYTES)
                                .await;
                        server_claims_log.lock().await.push(None);
                        release.notified().await;
                        drop(server_end);
                    }
                    DuplexHandshakeBehavior::DropAfterAuthResponse => {
                        let hello_env: Envelope =
                            read_frame_async(&mut server_end, MAX_IPC_FRAME_BYTES)
                                .await
                                .expect("read hello")
                                .expect("client closed before hello");
                        let Envelope::Hello(hello) = hello_env else {
                            panic!("expected hello, got {}", hello_env.kind());
                        };
                        let connection_id = agy_protocol::ConnectionId::generate();
                        let server_nonce = generate_secret_hex64();
                        let server_proof = compute_auth_proof(
                            &secret,
                            "server",
                            connection_id.as_str(),
                            &hello.client_nonce,
                            &server_nonce,
                        )
                        .expect("compute server proof");
                        let challenge =
                            Envelope::AuthChallenge(agy_protocol::AuthChallengeEnvelope {
                                v: agy_protocol::PROTOCOL_VERSION_MAX,
                                connection_id: connection_id.clone(),
                                server_nonce: server_nonce.clone(),
                                server_proof,
                            });
                        challenge
                            .validate_for_transport(
                                agy_protocol::TransportDirection::IpcHostToClient,
                            )
                            .expect("valid challenge");
                        write_frame_async(&mut server_end, &challenge, MAX_IPC_FRAME_BYTES)
                            .await
                            .expect("write auth_challenge");

                        let resp_env: Envelope =
                            read_frame_async(&mut server_end, MAX_IPC_FRAME_BYTES)
                                .await
                                .expect("read auth_response")
                                .expect("client closed before auth_response");
                        resp_env
                            .validate_for_transport(
                                agy_protocol::TransportDirection::IpcClientToHost,
                            )
                            .expect("valid auth_response");
                        let Envelope::AuthResponse(resp) = resp_env else {
                            panic!("expected auth_response, got {}", resp_env.kind());
                        };
                        assert!(verify_auth_proof(
                            &secret,
                            "client",
                            connection_id.as_str(),
                            &hello.client_nonce,
                            &server_nonce,
                            &resp.client_proof,
                        ));
                        server_claims_log
                            .lock()
                            .await
                            .push(Some(resp.resume_credentials.unwrap_or_default()));
                        drop(server_end);
                    }
                }
            });

            let handshake = perform_client_handshake_with_progress(
                &mut client_end,
                &profile.auth_secret,
                agy_mcp::MCP_CLIENT_NAME,
                agy_mcp::MCP_CLIENT_VERSION,
                &client_session_id,
                resume_claims,
                Some(&credentials_sent),
            )
            .await
            .map_err(|err| err.to_protocol_error(Outcome::NotStarted))?;

            Ok(HandshakeOutput {
                stream: Box::new(client_end) as ProfileStream,
                resumed_sessions: handshake.resumed_sessions,
            })
        })
    }
}

async fn seed_duplex_resume_credential(
    backend: &Arc<DuplexHandshakeBackend>,
    inst_id: &str,
    profile_id: &str,
    bsess: &str,
    session_id: &str,
    cred: &str,
) {
    let p = profile_id.to_owned();
    let b = bsess.to_owned();
    let s = session_id.to_owned();
    let c = cred.to_owned();
    backend
        .set_handler(inst_id, move |mut stream| {
            let p = p.clone();
            let b = b.clone();
            let s = s.clone();
            let c = c.clone();
            async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let out = CommandResponse::BrowserTabClaim(TabClaimOutput {
                        tab: make_tab_summary(55, "https://example.com"),
                        lease: SessionLeaseInfo {
                            session_handle: SessionHandle::new(&s).unwrap(),
                            profile_id: ProfileId::new(&p).unwrap(),
                            browser_session_id: BrowserSessionId::new(&b).unwrap(),
                            lease_generation: LeaseGeneration::from_u64(1),
                            attachment_generation: None,
                            document_generation: None,
                            tab_id: 55,
                            resume_credential: Some(c.clone()),
                        },
                    });
                    write_frame_async(
                        &mut stream,
                        &Envelope::Response(ResponseEnvelope {
                            v: 1,
                            id: req.id,
                            body: ResponseBody::Ok {
                                result: Box::new(out),
                            },
                        }),
                        MAX_IPC_FRAME_BYTES,
                    )
                    .await
                    .unwrap();
                }
            }
        })
        .await;
}

#[tokio::test]
async fn pre_auth_connect_failure_does_not_trip_resume_fallback() {
    let cred = "f".repeat(64);
    let prof_gen1 = make_profile_gen("prof_pa", "bsess_pa", "inst_pa1", 1, 5101, None);
    let prof_gen2 = make_profile_gen("prof_pa", "bsess_pa", "inst_pa2", 2, 5102, None);
    let backend = Arc::new(DuplexHandshakeBackend::new(vec![prof_gen1]));
    seed_duplex_resume_credential(
        &backend, "inst_pa1", "prof_pa", "bsess_pa", "sess_pa", &cred,
    )
    .await;
    backend
        .set_handler("inst_pa2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let env = status_ok_envelope(req.id, "prof_pa", "bsess_pa", 2);
                write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 55,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    *backend.profiles.lock().await = vec![prof_gen2];
    backend
        .push_behavior(DuplexHandshakeBehavior::EofDuringHello)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::TruncatedFrameBeforeChallenge)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::EofBeforeChallenge)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;

    for expected_code in [
        ErrorCode::IpcDisconnected,
        ErrorCode::InvalidParams,
        ErrorCode::IpcDisconnected,
    ] {
        let err = pool
            .call_command(
                None,
                None,
                CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, expected_code);
    }

    // 4th attempt succeeds and must STILL present `cred` (pre-challenge failures never consumed strikes).
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let sent_log = backend.credentials_sent_log.lock().await;
    assert_eq!(*sent_log, vec![false, false, false, false, true]);
    drop(sent_log);

    let claims_log = backend.server_claims_log.lock().await;
    assert_eq!(claims_log.len(), 5);
    assert_eq!(claims_log[0].as_deref(), Some([].as_slice()));
    assert!(claims_log[1].is_none());
    assert!(claims_log[2].is_none());
    assert!(claims_log[3].is_none());
    let final_claims = claims_log[4].as_ref().expect("final handshake claims");
    assert_eq!(final_claims.len(), 1);
    assert_eq!(final_claims[0].resume_credential, cred);
}

#[tokio::test]
async fn pre_challenge_outer_handshake_timeout_does_not_trip_resume_fallback() {
    let cred = "e".repeat(64);
    let profile_id = ProfileId::new("prof_pato").unwrap();
    let prof_gen1 = make_profile_gen("prof_pato", "bsess_pato", "inst_pato1", 1, 5201, None);
    let prof_gen2 = make_profile_gen("prof_pato", "bsess_pato", "inst_pato2", 2, 5202, None);
    let backend = Arc::new(DuplexHandshakeBackend::new(vec![prof_gen1]));
    seed_duplex_resume_credential(
        &backend,
        "inst_pato1",
        "prof_pato",
        "bsess_pato",
        "sess_pato",
        &cred,
    )
    .await;
    backend
        .set_handler("inst_pato2", |mut stream| async move {
            while let Ok(Some(Envelope::Request(req))) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                let env = status_ok_envelope(req.id, "prof_pato", "bsess_pato", 2);
                write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                    .await
                    .unwrap();
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 55,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    *backend.profiles.lock().await = vec![prof_gen2];
    for _ in 0..2 {
        let release = Arc::new(Notify::new());
        let dropped = Arc::new(Notify::new());
        backend
            .push_behavior(DuplexHandshakeBehavior::StallBeforeChallenge {
                release: Arc::clone(&release),
                dropped: Arc::clone(&dropped),
            })
            .await;

        let err = pool
            .call_command_with_deadline(
                None,
                None,
                CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
                500,
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Timeout);

        // Wait for the detached outer 10s credential handshake timeout to drop the future
        // and finish recording the (non-)strike before starting the next attempt.
        tokio::time::timeout(Duration::from_secs(15), dropped.notified())
            .await
            .expect("outer handshake timeout should cancel stalled pre-challenge handshake");
        release.notify_one();
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    backend
        .push_behavior(DuplexHandshakeBehavior::Accept {
            rotated_cred: Some("f".repeat(64)),
        })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    let sent_log = backend.credentials_sent_log.lock().await;
    assert_eq!(*sent_log, vec![false, false, false, true]);
    drop(sent_log);

    let claims_log = backend.server_claims_log.lock().await;
    assert_eq!(claims_log.len(), 4);
    assert!(claims_log[1].is_none());
    assert!(claims_log[2].is_none());
    let final_claims = claims_log[3].as_ref().expect("final handshake claims");
    assert_eq!(final_claims.len(), 1);
    assert_eq!(final_claims[0].resume_credential, cred);
}

#[tokio::test]
async fn post_auth_response_failures_trigger_persistent_fallback_and_reset_strikes() {
    let cred = "d".repeat(64);
    let profile_id = ProfileId::new("prof_post").unwrap();
    let prof_gen1 = make_profile_gen("prof_post", "bsess_post", "inst_post1", 1, 5301, None);
    let prof_gen2 = make_profile_gen("prof_post", "bsess_post", "inst_post2", 2, 5302, None);
    let prof_gen3 = make_profile_gen("prof_post", "bsess_post", "inst_post3", 3, 5303, None);
    let backend = Arc::new(DuplexHandshakeBackend::new(vec![prof_gen1]));
    seed_duplex_resume_credential(
        &backend,
        "inst_post1",
        "prof_post",
        "bsess_post",
        "sess_post",
        &cred,
    )
    .await;
    for (inst, host_gen) in [("inst_post2", 2u64), ("inst_post3", 3u64)] {
        backend
            .set_handler(inst, move |mut stream| async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let env = status_ok_envelope(req.id, "prof_post", "bsess_post", host_gen);
                    write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            })
            .await;
    }

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 55,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    *backend.profiles.lock().await = vec![prof_gen2];
    backend
        .push_behavior(DuplexHandshakeBehavior::DropAfterAuthResponse)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::DropAfterAuthResponse)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::DropAfterAuthResponse)
        .await;
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;

    // Two failures AFTER auth_response credential presentation count as strikes.
    for _ in 0..2 {
        let err = pool
            .call_command(
                None,
                None,
                CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
                CancellationToken::new(),
            )
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::IpcDisconnected);
        assert_eq!(pool.resume_claim_count(&profile_id).await, 1);
    }

    // Attempt #3 falls back to empty claims and fails; fallback persists while creds stay intact.
    let err = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::IpcDisconnected);
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    // Attempt #4 keeps using empty claims until handshake succeeds, resetting strikes.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();
    assert_eq!(pool.resume_claim_count(&profile_id).await, 1);

    // Reconnect #5 (gen 3): success reset strikes, so stored credential is presented again.
    *backend.profiles.lock().await = vec![prof_gen3];
    backend
        .push_behavior(DuplexHandshakeBehavior::Accept { rotated_cred: None })
        .await;
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let sent_log = backend.credentials_sent_log.lock().await;
    assert_eq!(*sent_log, vec![false, true, true, false, false, true]);
    drop(sent_log);

    let claims_log = backend.server_claims_log.lock().await;
    assert_eq!(claims_log.len(), 6);
    assert_eq!(claims_log[0].as_deref(), Some([].as_slice()));
    assert_eq!(claims_log[1].as_ref().unwrap()[0].resume_credential, cred);
    assert_eq!(claims_log[2].as_ref().unwrap()[0].resume_credential, cred);
    assert_eq!(claims_log[3].as_deref(), Some([].as_slice()));
    assert_eq!(claims_log[4].as_deref(), Some([].as_slice()));
    assert_eq!(claims_log[5].as_ref().unwrap()[0].resume_credential, cred);
}

#[tokio::test]
async fn credential_bearing_detached_handshake_survives_short_caller_deadline() {
    let cred1 = "1".repeat(64);
    let cred2 = "2".repeat(64);
    let prof_gen1 = make_profile_gen("prof_det", "bsess_det", "inst_det1", 1, 6001, None);
    let prof_gen2 = make_profile_gen("prof_det", "bsess_det", "inst_det2", 2, 6002, None);
    let prof_gen3 = make_profile_gen("prof_det", "bsess_det", "inst_det3", 3, 6003, None);

    let backend = Arc::new(FallibleMockBackend::new(vec![prof_gen1]));
    seed_resume_credential(
        &backend,
        "inst_det1",
        "prof_det",
        "bsess_det",
        "sess_det",
        &cred1,
    )
    .await;
    for (inst, host_gen) in [("inst_det2", 2u64), ("inst_det3", 3u64)] {
        backend
            .set_handler(inst, move |mut stream| async move {
                while let Ok(Some(Envelope::Request(req))) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    let env = status_ok_envelope(req.id, "prof_det", "bsess_det", host_gen);
                    write_frame_async(&mut stream, &env, MAX_IPC_FRAME_BYTES)
                        .await
                        .unwrap();
                }
            })
            .await;
    }

    let pool = Arc::new(ClientPool::new(
        Arc::clone(&backend) as Arc<dyn ProfileBackend>
    ));

    // Seed cred1 on gen 1.
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserTabClaim(agy_protocol::TabClaimInput {
            tab_id: 55,
            takeover: None,
            reason: None,
        }),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    // Gen 2 handshake takes 700ms (> 500ms caller deadline) and rotates cred1 -> cred2.
    *backend.profiles.lock().await = vec![prof_gen2];
    let cred2_hook = cred2.clone();
    let hs_finished = Arc::new(Notify::new());
    let hs_finished_tx = Arc::clone(&hs_finished);
    backend
        .set_handshake_hook(move |claims, timeout| {
            let cred2_hook = cred2_hook.clone();
            let hs_finished_tx = Arc::clone(&hs_finished_tx);
            async move {
                if !claims.is_empty() {
                    assert!(
                        timeout >= Duration::from_secs(10),
                        "expected >= 10s credential handshake timeout, got {timeout:?}"
                    );
                    tokio::time::sleep(Duration::from_millis(700)).await;
                    hs_finished_tx.notify_waiters();
                    return Ok(vec![ResumedSessionInfo {
                        session: SessionHandle::new("sess_det").unwrap(),
                        lease_generation: LeaseGeneration::from_u64(2),
                        resume_credential: cred2_hook,
                    }]);
                }
                Ok(Vec::new())
            }
        })
        .await;

    let caller_err = pool
        .call_command_with_deadline(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            500,
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(caller_err.code, ErrorCode::Timeout);

    // Wait for the detached credential-bearing handshake to finish rotating & registering conn.
    tokio::time::timeout(Duration::from_secs(2), hs_finished.notified())
        .await
        .expect("detached handshake should complete despite 500ms caller deadline");
    tokio::time::sleep(Duration::from_millis(50)).await;

    // Next call reuses the pooled gen-2 connection without spawning another handshake.
    let gen2_ok = pool
        .call_command(
            None,
            None,
            CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
            CancellationToken::new(),
        )
        .await;
    assert!(gen2_ok.is_ok());
    assert_eq!(backend.connect_count.load(Ordering::SeqCst), 2);

    // Reconnect on gen 3 must present rotated cred2 (proving atomic commit succeeded).
    backend
        .set_handshake_hook(|_claims, _timeout| async { Ok(Vec::new()) })
        .await;
    *backend.profiles.lock().await = vec![prof_gen3];
    pool.call_command(
        None,
        None,
        CommandRequest::BrowserStatus(agy_protocol::StatusInput {}),
        CancellationToken::new(),
    )
    .await
    .unwrap();

    let claims_log = backend.seen_claims.lock().await;
    assert_eq!(claims_log.len(), 3);
    assert_eq!(claims_log[1][0].resume_credential, cred1);
    assert_eq!(claims_log[2][0].resume_credential, cred2);
}
