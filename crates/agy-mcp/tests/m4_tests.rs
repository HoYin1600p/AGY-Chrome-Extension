//! M4 integration and unit tests for `agy-mcp`.

use agy_mcp::tools::{
    ApprovalContinuationParam, BrowserConsoleParams, BrowserDownloadsParams, BrowserEvalParams,
    BrowserNetworkParams, BrowserRequestHumanParams, ConsoleLevelParam, DEFAULT_CONSOLE_LIMIT,
    DEFAULT_DOWNLOADS_LIMIT, DEFAULT_NETWORK_LIMIT, DEFAULT_REQUEST_HUMAN_TIMEOUT_MS,
    MAX_CONSOLE_LIMIT, MAX_DOWNLOADS_LIMIT, MAX_NETWORK_LIMIT, MAX_REQUEST_HUMAN_TIMEOUT_MS,
    MAX_UPLOAD_CACHE_ENTRIES, MIN_REQUEST_HUMAN_TIMEOUT_MS, REQUEST_HUMAN_IPC_GRACE_MS,
    UploadCacheKey, UploadCacheLookup, UploadStagingCache, build_console_input,
    build_downloads_input, build_eval_input, build_network_input, build_request_human_input,
    hash_upload_paths, parse_approval_continuation, validate_upload_paths,
};
use agy_mcp::{
    ClientPool, DiscoveredProfile, HandshakeOutput, McpServer, ProfileBackend, ProfileStream,
};
use agy_protocol::{
    ActionDelta, ApprovalContinuation, ApprovalId, ApprovalPendingDetails, AttachmentGeneration,
    AttachmentState, BrowserSessionId, ClickOutput, CommandRequest, CommandResponse, ConsoleEntry,
    ConsoleLevel, ConsoleOutput, CoordinatePoint, DialogOutput, DocumentGeneration,
    DownloadAttributionConfidence, DownloadEntry, DownloadState, DownloadsOutput, Envelope,
    ErrorCode, EvalOutput, ExecutionState, FillFormOutput, HostGeneration, HumanAuthorityState,
    HumanRequestStatus, InstanceId, LeaseGeneration, MAX_IPC_FRAME_BYTES, MAX_SAFE_INT,
    MAX_UPLOAD_FILES_PER_REQUEST, NavigateOutput, NetworkEntry, NetworkOutput, OperationId,
    Outcome, PointerOutput, PressKeyOutput, ProfileId, ProfileSummary, ProtocolError,
    RequestHumanOutput, ResponseBody, ResponseEnvelope, ResumeCredentialClaim, SafeU64,
    ScrollOutput, SequenceNumber, SessionHandle, SessionLeaseInfo, StageFilesBody,
    StageFilesResponseEnvelope, StagedFileSummary, StagingId, TabClaimOutput, TabOpenOutput,
    TabReleaseOutput, TabRuntimeState, TabSummary, TypeOutput, UntrustedPageContent,
    UploadFilesOutput, read_frame_async, write_frame_async,
};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream};
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(MAX_SAFE_INT))
}

fn make_profile(profile_id: &str, host_generation: u64) -> DiscoveredProfile {
    DiscoveredProfile::with_defaults(
        ProfileSummary {
            profile_id: ProfileId::new(profile_id).unwrap(),
            browser_session_id: BrowserSessionId::new("bsess_m4").unwrap(),
            host_generation: HostGeneration::from_u64(host_generation),
            profile_label: Some("M4".to_owned()),
            browser_name: "Chrome".to_owned(),
            extension_version: "0.1.0".to_owned(),
            connected: true,
            is_default: true,
        },
        InstanceId::new(format!("inst_{profile_id}_{host_generation}")).unwrap(),
        format!("mock://{profile_id}/{host_generation}"),
        "a".repeat(64),
        4242,
        1_700_000_000_000 + host_generation,
    )
}

fn make_tab(tab_id: u32) -> TabSummary {
    TabSummary {
        tab_id,
        window_id: 1,
        url: "https://example.com".to_owned(),
        url_truncated: false,
        title: "M4".to_owned(),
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

fn make_delta() -> ActionDelta {
    ActionDelta {
        url: "https://example.com".to_owned(),
        url_truncated: false,
        title: "M4".to_owned(),
        title_truncated: false,
        document_generation: DocumentGeneration::from_u64(1),
        attachment_generation: Some(AttachmentGeneration::from_u64(1)),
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
    }
}

fn make_untrusted(text: &str) -> UntrustedPageContent {
    UntrustedPageContent {
        origin: "https://example.com".to_owned(),
        boundary: "agy-untrusted-m4".to_owned(),
        content: text.to_owned(),
    }
}

type MockHandler =
    Arc<dyn Fn(ProfileStream) -> Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync>;

struct MockBackend {
    profiles: Arc<Mutex<Vec<DiscoveredProfile>>>,
    handler: Arc<Mutex<Option<MockHandler>>>,
}

impl MockBackend {
    fn new(profiles: Vec<DiscoveredProfile>) -> Self {
        Self {
            profiles: Arc::new(Mutex::new(profiles)),
            handler: Arc::new(Mutex::new(None)),
        }
    }

    async fn set_handler<F, Fut>(&self, handler: F)
    where
        F: Fn(ProfileStream) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = ()> + Send + 'static,
    {
        *self.handler.lock().await = Some(Arc::new(move |s| Box::pin(handler(s))));
    }
}

impl ProfileBackend for MockBackend {
    fn discover_profiles<'a>(
        &'a self,
    ) -> Pin<Box<dyn Future<Output = Result<Vec<DiscoveredProfile>, ProtocolError>> + Send + 'a>>
    {
        let profiles = Arc::clone(&self.profiles);
        Box::pin(async move { Ok(profiles.lock().await.clone()) })
    }

    fn connect_and_handshake<'a>(
        &'a self,
        _profile: &'a DiscoveredProfile,
        _client_session_id: &'a str,
        _resume_claims: Vec<ResumeCredentialClaim>,
        _connect_timeout: Duration,
    ) -> Pin<Box<dyn Future<Output = Result<HandshakeOutput, ProtocolError>> + Send + 'a>> {
        let handler = Arc::clone(&self.handler);
        Box::pin(async move {
            let (client_end, server_end) = tokio::io::duplex(16 * 1024 * 1024);
            if let Some(h) = handler.lock().await.clone() {
                tokio::spawn(async move {
                    h(Box::new(server_end)).await;
                });
            }
            Ok(HandshakeOutput {
                stream: Box::new(client_end) as ProfileStream,
                resumed_sessions: Vec::new(),
            })
        })
    }
}

struct JsonRpcClient {
    reader: BufReader<tokio::io::ReadHalf<DuplexStream>>,
    writer: tokio::io::WriteHalf<DuplexStream>,
    next_id: u64,
}

impl JsonRpcClient {
    async fn connect(server: McpServer) -> (Self, tokio::task::JoinHandle<()>) {
        let (server_io, client_io) = tokio::io::duplex(16 * 1024 * 1024);
        let server_task = tokio::spawn(async move {
            let svc = rmcp::ServiceExt::serve(server, server_io).await.unwrap();
            let _ = svc.waiting().await;
        });
        let (r, w) = tokio::io::split(client_io);
        let mut client = Self {
            reader: BufReader::new(r),
            writer: w,
            next_id: 1,
        };
        let init = client
            .request(
                "initialize",
                serde_json::json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "m4-test", "version": "0.1.0" }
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
                .expect("MCP read timed out")
                .expect("MCP read failed");
            assert!(n > 0, "MCP closed unexpectedly");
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
        resp["result"].clone()
    }

    async fn close(self, task: tokio::task::JoinHandle<()>) {
        drop(self.writer);
        drop(self.reader);
        let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
    }
}

fn parse_first_json(result: &serde_json::Value) -> serde_json::Value {
    let text = result["content"][0]["text"].as_str().unwrap();
    serde_json::from_str(text).unwrap()
}

fn sample_ref_json() -> serde_json::Value {
    serde_json::json!({
        "type": "ref",
        "ref": "@e1",
        "expectedAttachmentGeneration": "1"
    })
}

#[test]
fn m4_param_validators_and_bounds() {
    // Console defaults & caps
    let c_def = build_console_input(&BrowserConsoleParams {
        tab_id: 1,
        session: None,
        level: Some(ConsoleLevelParam::Warn),
        limit: None,
        clear: Some(true),
        since_seq: Some("42".to_owned()),
        profile_id: None,
    })
    .unwrap();
    assert_eq!(c_def.limit, Some(DEFAULT_CONSOLE_LIMIT));
    assert_eq!(c_def.level, Some(ConsoleLevel::Warn));
    assert_eq!(c_def.since_seq, Some(SequenceNumber::from_u64(42)));
    for bad in [0, MAX_CONSOLE_LIMIT + 1] {
        let err = build_console_input(&BrowserConsoleParams {
            tab_id: 1,
            session: None,
            level: None,
            limit: Some(bad),
            clear: None,
            since_seq: None,
            profile_id: None,
        })
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidParams);
    }

    // Network defaults, caps, status bounds
    let n_def = build_network_input(&BrowserNetworkParams {
        tab_id: 1,
        session: None,
        url_pattern: Some("/api".to_owned()),
        status_min: Some(400),
        status_max: Some(599),
        limit: None,
        include_bodies: Some(true),
        clear: None,
        since_seq: None,
        profile_id: None,
    })
    .unwrap();
    assert_eq!(n_def.limit, Some(DEFAULT_NETWORK_LIMIT));
    for bad in [0, MAX_NETWORK_LIMIT + 1] {
        let err = build_network_input(&BrowserNetworkParams {
            tab_id: 1,
            session: None,
            url_pattern: None,
            status_min: None,
            status_max: None,
            limit: Some(bad),
            include_bodies: None,
            clear: None,
            since_seq: None,
            profile_id: None,
        })
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::InvalidParams);
    }
    let bad_status_range = build_network_input(&BrowserNetworkParams {
        tab_id: 1,
        session: None,
        url_pattern: None,
        status_min: Some(500),
        status_max: Some(400),
        limit: None,
        include_bodies: None,
        clear: None,
        since_seq: None,
        profile_id: None,
    })
    .unwrap_err();
    assert_eq!(bad_status_range.code, ErrorCode::InvalidParams);

    // Downloads defaults & caps
    let d_def = build_downloads_input(&BrowserDownloadsParams::default()).unwrap();
    assert_eq!(d_def.limit, Some(DEFAULT_DOWNLOADS_LIMIT));
    assert_eq!(
        build_downloads_input(&BrowserDownloadsParams {
            limit: Some(MAX_DOWNLOADS_LIMIT + 1),
            ..Default::default()
        })
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        build_downloads_input(&BrowserDownloadsParams {
            since_ms: Some(MAX_SAFE_INT + 1),
            ..Default::default()
        })
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );

    // Eval rejects empty/whitespace expression
    for bad_expr in ["", "   \n\t "] {
        assert_eq!(
            build_eval_input(&BrowserEvalParams {
                tab_id: 1,
                session: None,
                expression: bad_expr.to_owned(),
                frame_id: None,
                await_promise: None,
                return_by_value: None,
                approval_continuation: None,
                profile_id: None,
            })
            .unwrap_err()
            .code,
            ErrorCode::InvalidParams
        );
    }

    // Request human rejects empty reason/prompt and clamps timeoutMs
    assert_eq!(
        build_request_human_input(&BrowserRequestHumanParams {
            tab_id: 1,
            session: None,
            reason: " ".to_owned(),
            prompt: "Do login".to_owned(),
            timeout_ms: None,
            require_approval: None,
            profile_id: None,
        })
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        build_request_human_input(&BrowserRequestHumanParams {
            tab_id: 1,
            session: None,
            reason: "login".to_owned(),
            prompt: "".to_owned(),
            timeout_ms: None,
            require_approval: None,
            profile_id: None,
        })
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
    let (rh_def, rh_def_deadline) = build_request_human_input(&BrowserRequestHumanParams {
        tab_id: 1,
        session: None,
        reason: "login".to_owned(),
        prompt: "Please sign in".to_owned(),
        timeout_ms: None,
        require_approval: Some(true),
        profile_id: None,
    })
    .unwrap();
    assert_eq!(
        rh_def.timeout_ms,
        Some(SafeU64::new(DEFAULT_REQUEST_HUMAN_TIMEOUT_MS).unwrap())
    );
    assert_eq!(
        rh_def_deadline,
        DEFAULT_REQUEST_HUMAN_TIMEOUT_MS + REQUEST_HUMAN_IPC_GRACE_MS
    );

    let (rh_low, rh_low_deadline) = build_request_human_input(&BrowserRequestHumanParams {
        tab_id: 1,
        session: None,
        reason: "login".to_owned(),
        prompt: "Sign in".to_owned(),
        timeout_ms: Some(10),
        require_approval: None,
        profile_id: None,
    })
    .unwrap();
    assert_eq!(
        rh_low.timeout_ms,
        Some(SafeU64::new(MIN_REQUEST_HUMAN_TIMEOUT_MS).unwrap())
    );
    assert_eq!(
        rh_low_deadline,
        MIN_REQUEST_HUMAN_TIMEOUT_MS + REQUEST_HUMAN_IPC_GRACE_MS
    );

    let (rh_high, rh_high_deadline) = build_request_human_input(&BrowserRequestHumanParams {
        tab_id: 1,
        session: None,
        reason: "login".to_owned(),
        prompt: "Sign in".to_owned(),
        timeout_ms: Some(9_999_999),
        require_approval: None,
        profile_id: None,
    })
    .unwrap();
    assert_eq!(
        rh_high.timeout_ms,
        Some(SafeU64::new(MAX_REQUEST_HUMAN_TIMEOUT_MS).unwrap())
    );
    assert_eq!(
        rh_high_deadline,
        MAX_REQUEST_HUMAN_TIMEOUT_MS + REQUEST_HUMAN_IPC_GRACE_MS
    );

    // Upload paths validation
    assert_eq!(
        validate_upload_paths(&[]).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    let too_many: Vec<String> = (0..=MAX_UPLOAD_FILES_PER_REQUEST)
        .map(|i| format!("file_{i}.txt"))
        .collect();
    assert_eq!(
        validate_upload_paths(&too_many).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        validate_upload_paths(&["".to_owned()]).unwrap_err().code,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        validate_upload_paths(&["bad\0path.txt".to_owned()])
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams
    );
    assert!(validate_upload_paths(&["report.pdf".to_owned()]).is_ok());

    // Approval continuation parser
    assert!(parse_approval_continuation(None).unwrap().is_none());
    let parsed = parse_approval_continuation(Some(&ApprovalContinuationParam {
        approval_id: "appr_1".to_owned(),
        operation_id: "op_1".to_owned(),
    }))
    .unwrap()
    .unwrap();
    assert_eq!(parsed.approval_id.as_str(), "appr_1");
    assert_eq!(parsed.operation_id.as_str(), "op_1");
    assert_eq!(
        parse_approval_continuation(Some(&ApprovalContinuationParam {
            approval_id: "".to_owned(),
            operation_id: "op_1".to_owned(),
        }))
        .unwrap_err()
        .code,
        ErrorCode::InvalidParams
    );
}

#[test]
fn upload_staging_cache_enforces_hash_ttl_lru_and_host_gen_invalidation() {
    // Order & delimiter sensitivity
    let h1 = hash_upload_paths(&["a".to_owned(), "b".to_owned()]);
    let h2 = hash_upload_paths(&["b".to_owned(), "a".to_owned()]);
    let h3 = hash_upload_paths(&["a,b".to_owned()]);
    assert_eq!(h1.len(), 64);
    assert_ne!(h1, h2);
    assert_ne!(h1, h3);

    let profile = ProfileId::new("prof_c").unwrap();
    let gen1 = HostGeneration::from_u64(1);
    let gen2 = HostGeneration::from_u64(2);
    let stg = vec![StagingId::new("stg_1").unwrap()];

    let mut cache = UploadStagingCache::new(MAX_UPLOAD_CACHE_ENTRIES);
    for i in 0..=MAX_UPLOAD_CACHE_ENTRIES {
        let key = UploadCacheKey {
            profile_id: profile.clone(),
            host_generation: gen1.clone(),
            approval_id: ApprovalId::new(format!("appr_{i}")).unwrap(),
        };
        cache.insert(key, h1.clone(), stg.clone(), 10_000, 1_000);
    }
    assert_eq!(cache.len(), MAX_UPLOAD_CACHE_ENTRIES);
    // Entry 0 should have been evicted by LRU.
    let evicted_key = UploadCacheKey {
        profile_id: profile.clone(),
        host_generation: gen1.clone(),
        approval_id: ApprovalId::new("appr_0").unwrap(),
    };
    assert_eq!(
        cache.lookup_for_retry(&evicted_key, &h1, 1_000),
        UploadCacheLookup::MissOrExpired
    );

    // Hash mismatch evicts entry.
    let key1 = UploadCacheKey {
        profile_id: profile.clone(),
        host_generation: gen1.clone(),
        approval_id: ApprovalId::new("appr_1").unwrap(),
    };
    assert_eq!(
        cache.lookup_for_retry(&key1, &h2, 1_000),
        UploadCacheLookup::HashMismatch
    );
    assert_eq!(
        cache.lookup_for_retry(&key1, &h1, 1_000),
        UploadCacheLookup::MissOrExpired
    );

    // Host generation bump invalidates old entries for that profile.
    let key2 = UploadCacheKey {
        profile_id: profile.clone(),
        host_generation: gen1.clone(),
        approval_id: ApprovalId::new("appr_2").unwrap(),
    };
    assert_eq!(
        cache.lookup_for_retry(&key2, &h1, 1_000),
        UploadCacheLookup::Hit(stg.clone())
    );
    cache.prune_and_invalidate_profile(&profile, &gen2, 1_000);
    assert_eq!(cache.len(), 0);

    // TTL expiration.
    let key_ttl = UploadCacheKey {
        profile_id: profile,
        host_generation: gen2,
        approval_id: ApprovalId::new("appr_ttl").unwrap(),
    };
    cache.insert(key_ttl.clone(), h1.clone(), stg, 5_000, 1_000);
    assert_eq!(
        cache.lookup_for_retry(&key_ttl, &h1, 5_000),
        UploadCacheLookup::MissOrExpired
    );
}

#[tokio::test]
async fn m4_tools_schemas_descriptions_and_all_13_approval_continuations() {
    let profile = make_profile("prof_m4", 1);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let recorded_continuations: Arc<Mutex<HashMap<String, Option<ApprovalContinuation>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let recorded_rh_deadline: Arc<Mutex<Option<u64>>> = Arc::new(Mutex::new(None));
    let recorded_for_handler = Arc::clone(&recorded_continuations);
    let deadline_for_handler = Arc::clone(&recorded_rh_deadline);
    let stage_calls = Arc::new(AtomicUsize::new(0));
    let stage_calls_handler = Arc::clone(&stage_calls);

    backend
        .set_handler(move |mut stream| {
            let recorded = Arc::clone(&recorded_for_handler);
            let rh_deadline = Arc::clone(&deadline_for_handler);
            let stage_calls_h = Arc::clone(&stage_calls_handler);
            async move {
                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::StageFilesRequest(sreq) => {
                            stage_calls_h.fetch_add(1, Ordering::SeqCst);
                            let staged = sreq
                                .source_paths
                                .iter()
                                .enumerate()
                                .map(|(idx, p)| StagedFileSummary {
                                    staging_id: StagingId::new(format!("stg_init_{idx}")).unwrap(),
                                    file_name: p.clone(),
                                    byte_size: SafeU64::new(12).unwrap(),
                                })
                                .collect();
                            let resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                                v: 1,
                                id: sreq.id,
                                body: StageFilesBody::Ok { staged },
                            });
                            write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                                .await
                                .unwrap();
                        }
                        Envelope::Request(req) => {
                            let tool_name = serde_json::to_value(req.command.name()).unwrap();
                            let tool_key = tool_name.as_str().unwrap().to_owned();
                            recorded
                                .lock()
                                .await
                                .insert(tool_key, req.approval_continuation.clone());

                            let body = match req.command {
                                CommandRequest::BrowserTabOpen(_) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserTabOpen(
                                        TabOpenOutput {
                                            tab: make_tab(10),
                                            lease: None,
                                            snapshot: None,
                                            snapshot_settled: None,
                                            snapshot_skipped_reason: None,
                                        },
                                    )),
                                },
                                CommandRequest::BrowserTabClaim(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserTabClaim(
                                        TabClaimOutput {
                                            tab: make_tab(inp.tab_id),
                                            lease: SessionLeaseInfo {
                                                session_handle: SessionHandle::new("sess_10")
                                                    .unwrap(),
                                                profile_id: ProfileId::new("prof_m4").unwrap(),
                                                browser_session_id: BrowserSessionId::new(
                                                    "bsess_m4",
                                                )
                                                .unwrap(),
                                                lease_generation: LeaseGeneration::from_u64(1),
                                                attachment_generation: None,
                                                document_generation: None,
                                                tab_id: inp.tab_id,
                                                resume_credential: None,
                                            },
                                        },
                                    )),
                                },
                                CommandRequest::BrowserTabRelease(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserTabRelease(
                                        TabReleaseOutput {
                                            tab_id: inp.tab_id,
                                            released: true,
                                            closed: false,
                                        },
                                    )),
                                },
                                CommandRequest::BrowserNavigate(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserNavigate(
                                        NavigateOutput {
                                            tab_id: inp.tab_id,
                                            delta: make_delta(),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserClick(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserClick(ClickOutput {
                                        tab_id: inp.tab_id,
                                        delta: make_delta(),
                                        hit_point: CoordinatePoint { x: 1.0, y: 2.0 },
                                    })),
                                },
                                CommandRequest::BrowserType(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserType(TypeOutput {
                                        tab_id: inp.tab_id,
                                        delta: make_delta(),
                                        chars_typed: inp.text.len() as u32,
                                    })),
                                },
                                CommandRequest::BrowserPressKey(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserPressKey(
                                        PressKeyOutput {
                                            tab_id: inp.tab_id,
                                            delta: make_delta(),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserFillForm(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserFillForm(
                                        FillFormOutput {
                                            tab_id: inp.tab_id,
                                            filled_count: inp.fields.len() as u32,
                                            delta: make_delta(),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserPointer(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserPointer(
                                        PointerOutput {
                                            tab_id: inp.tab_id,
                                            delta: make_delta(),
                                            start_point: CoordinatePoint { x: 1.0, y: 2.0 },
                                            end_point: None,
                                        },
                                    )),
                                },
                                CommandRequest::BrowserScroll(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserScroll(
                                        ScrollOutput {
                                            tab_id: inp.tab_id,
                                            scroll_x: 0.0,
                                            scroll_y: inp.delta_y,
                                            delta: make_delta(),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserDialog(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserDialog(
                                        DialogOutput {
                                            tab_id: inp.tab_id,
                                            dialog_generation: inp.dialog_generation,
                                            handled: true,
                                            delta: make_delta(),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserConsole(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserConsole(
                                        ConsoleOutput {
                                            tab_id: inp.tab_id,
                                            entries: vec![ConsoleEntry {
                                                seq: SequenceNumber::from_u64(1),
                                                timestamp_ms: SafeU64::new(1000).unwrap(),
                                                level: ConsoleLevel::Info,
                                                text: make_untrusted("hello console"),
                                                url: None,
                                                line_number: None,
                                            }],
                                            truncated: false,
                                            next_seq: SequenceNumber::from_u64(2),
                                        },
                                    )),
                                },
                                CommandRequest::BrowserNetwork(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserNetwork(
                                        NetworkOutput {
                                            tab_id: inp.tab_id,
                                            entries: vec![NetworkEntry {
                                                seq: SequenceNumber::from_u64(1),
                                                request_id: "net-1".to_owned(),
                                                timestamp_ms: SafeU64::new(1000).unwrap(),
                                                method: "GET".to_owned(),
                                                url: "https://example.com/api".to_owned(),
                                                status: Some(200),
                                                resource_type: Some("Fetch".to_owned()),
                                                mime_type: Some("application/json".to_owned()),
                                                error_text: None,
                                                response_body: None,
                                            }],
                                            truncated: false,
                                            next_seq: SequenceNumber::from_u64(2),
                                            bodies_enabled: false,
                                        },
                                    )),
                                },
                                CommandRequest::BrowserDownloads(_) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserDownloads(
                                        DownloadsOutput {
                                            downloads: vec![DownloadEntry {
                                                id: "dl-1".to_owned(),
                                                filename: make_untrusted("report.pdf"),
                                                url: "https://example.com/report.pdf".to_owned(),
                                                mime_type: Some("application/pdf".to_owned()),
                                                state: DownloadState::Complete,
                                                bytes_received: SafeU64::new(1024).unwrap(),
                                                total_bytes: Some(SafeU64::new(1024).unwrap()),
                                                tab_id: Some(10),
                                                attribution_confidence:
                                                    DownloadAttributionConfidence::High,
                                                started_at_ms: SafeU64::new(1000).unwrap(),
                                                ended_at_ms: Some(SafeU64::new(1500).unwrap()),
                                                danger: None,
                                            }],
                                        },
                                    )),
                                },
                                CommandRequest::BrowserEval(inp) => ResponseBody::Ok {
                                    result: Box::new(CommandResponse::BrowserEval(EvalOutput {
                                        tab_id: inp.tab_id,
                                        document_generation: DocumentGeneration::from_u64(1),
                                        result: Some(make_untrusted("42")),
                                        exception_message: None,
                                    })),
                                },
                                CommandRequest::BrowserRequestHuman(inp) => {
                                    *rh_deadline.lock().await = Some(req.deadline_ms.get());
                                    ResponseBody::Ok {
                                        result: Box::new(CommandResponse::BrowserRequestHuman(
                                            RequestHumanOutput {
                                                tab_id: inp.tab_id,
                                                approval_id: None,
                                                status: HumanRequestStatus::Completed,
                                                note: None,
                                                elapsed_ms: SafeU64::new(25).unwrap(),
                                            },
                                        )),
                                    }
                                }
                                CommandRequest::BrowserUploadFiles(inp) => {
                                    if req.approval_continuation.is_none() {
                                        ResponseBody::Error {
                                            error: ProtocolError::approval_pending(
                                                "approval required",
                                                ApprovalPendingDetails {
                                                    approval_id: ApprovalId::new("appr_upload_13")
                                                        .unwrap(),
                                                    operation_id: OperationId::new("op_upload_13")
                                                        .unwrap(),
                                                    expires_at_ms: SafeU64::new(now_ms() + 120_000)
                                                        .unwrap(),
                                                },
                                            ),
                                        }
                                    } else {
                                        ResponseBody::Ok {
                                            result: Box::new(CommandResponse::BrowserUploadFiles(
                                                UploadFilesOutput {
                                                    tab_id: inp.tab_id,
                                                    file_count: inp.staging_ids.len() as u32,
                                                    delta: make_delta(),
                                                },
                                            )),
                                        }
                                    }
                                }
                                other => ResponseBody::Error {
                                    error: ProtocolError::new(
                                        ErrorCode::InvalidParams,
                                        format!("unexpected {:?}", other.name()),
                                        false,
                                        Outcome::NotStarted,
                                    ),
                                },
                            };
                            let resp = Envelope::Response(ResponseEnvelope {
                                v: 1,
                                id: req.id,
                                body,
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
    let (mut client, task) = JsonRpcClient::connect(server).await;

    // 1. Verify exact 23-tool list, lazy-capture description, and approvalContinuation schema placement.
    let list = client.request("tools/list", serde_json::json!({})).await;
    let tools = list["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 23);

    let gated: HashSet<&str> = [
        "browser_tab_open",
        "browser_tab_claim",
        "browser_tab_release",
        "browser_navigate",
        "browser_click",
        "browser_type",
        "browser_press_key",
        "browser_fill_form",
        "browser_pointer",
        "browser_scroll",
        "browser_dialog",
        "browser_upload_files",
        "browser_eval",
    ]
    .into_iter()
    .collect();

    for tool in tools {
        let name = tool["name"].as_str().unwrap();
        let props = tool["inputSchema"]["properties"].as_object().unwrap();
        if gated.contains(name) {
            assert!(
                props.contains_key("approvalContinuation"),
                "gated tool {name} missing approvalContinuation in schema"
            );
        } else {
            assert!(
                !props.contains_key("approvalContinuation"),
                "non-gated tool {name} must not expose approvalContinuation"
            );
        }
        if name == "browser_network" {
            let desc = tool["description"].as_str().unwrap();
            assert!(
                desc.contains(
                    "First call enables capture and does not replay prior network history"
                ),
                "missing lazy-capture guidance in browser_network description: {desc}"
            );
        }
        if name == "browser_wait" {
            let desc = tool["description"].as_str().unwrap();
            assert!(
                !desc.contains("reserved for M4"),
                "stale M4 reservation text in browser_wait description: {desc}"
            );
        }
    }

    // 2. Round-trip console, network (no invented `note` field), downloads, request_human.
    let console_res = client
        .call_tool(
            "browser_console",
            serde_json::json!({ "tabId": 10, "session": "sess_10" }),
        )
        .await;
    assert_ne!(console_res["isError"], true);
    assert_eq!(
        parse_first_json(&console_res)["entries"][0]["level"],
        "info"
    );

    let net_res = client
        .call_tool(
            "browser_network",
            serde_json::json!({ "tabId": 10, "session": "sess_10" }),
        )
        .await;
    assert_ne!(net_res["isError"], true);
    let net_json = parse_first_json(&net_res);
    assert!(
        net_json.get("note").is_none(),
        "must not invent NetworkOutput.note"
    );
    assert_eq!(net_json["bodiesEnabled"], false);

    let dl_res = client
        .call_tool("browser_downloads", serde_json::json!({ "tabId": 10 }))
        .await;
    assert_ne!(dl_res["isError"], true);
    assert_eq!(parse_first_json(&dl_res)["downloads"][0]["id"], "dl-1");

    let rh_res = client
        .call_tool(
            "browser_request_human",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "reason": "captcha",
                "prompt": "Solve challenge",
                "timeoutMs": 500
            }),
        )
        .await;
    assert_ne!(rh_res["isError"], true);
    let captured_deadline = recorded_rh_deadline.lock().await.unwrap();
    // Clamped 500 -> 1000, IPC deadline = 1000 + 5000 = 6000 (minus minor dispatch overhead).
    assert!(
        (5_000..=6_000).contains(&captured_deadline),
        "expected clamped browser_request_human IPC deadline near 6000ms, got {captured_deadline}"
    );

    // 3. Call all 13 gated tools with approvalContinuation and verify forwarding on the wire.
    let cont = |appr: &str, op: &str| serde_json::json!({ "approvalId": appr, "operationId": op });
    let calls: Vec<(&str, serde_json::Value, &str, &str)> = vec![
        (
            "browser_tab_open",
            serde_json::json!({ "url": "https://example.com", "approvalContinuation": cont("appr_1", "op_1") }),
            "appr_1",
            "op_1",
        ),
        (
            "browser_tab_claim",
            serde_json::json!({ "tabId": 10, "takeover": true, "approvalContinuation": cont("appr_2", "op_2") }),
            "appr_2",
            "op_2",
        ),
        (
            "browser_tab_release",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "closeTab": true, "approvalContinuation": cont("appr_3", "op_3") }),
            "appr_3",
            "op_3",
        ),
        (
            "browser_navigate",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "action": "goto", "url": "https://example.com", "approvalContinuation": cont("appr_4", "op_4") }),
            "appr_4",
            "op_4",
        ),
        (
            "browser_click",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "target": sample_ref_json(), "approvalContinuation": cont("appr_5", "op_5") }),
            "appr_5",
            "op_5",
        ),
        (
            "browser_type",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "text": "abc", "approvalContinuation": cont("appr_6", "op_6") }),
            "appr_6",
            "op_6",
        ),
        (
            "browser_press_key",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "key": "a", "approvalContinuation": cont("appr_7", "op_7") }),
            "appr_7",
            "op_7",
        ),
        (
            "browser_fill_form",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "fields": [{ "target": sample_ref_json(), "kind": "text", "value": "x" }], "approvalContinuation": cont("appr_8", "op_8") }),
            "appr_8",
            "op_8",
        ),
        (
            "browser_pointer",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "action": "hover", "target": sample_ref_json(), "approvalContinuation": cont("appr_9", "op_9") }),
            "appr_9",
            "op_9",
        ),
        (
            "browser_scroll",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "deltaX": 0.0, "deltaY": 100.0, "approvalContinuation": cont("appr_10", "op_10") }),
            "appr_10",
            "op_10",
        ),
        (
            "browser_dialog",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "dialogGeneration": "1", "action": "accept", "approvalContinuation": cont("appr_11", "op_11") }),
            "appr_11",
            "op_11",
        ),
        (
            "browser_eval",
            serde_json::json!({ "tabId": 10, "session": "sess_10", "expression": "1+1", "approvalContinuation": cont("appr_12", "op_12") }),
            "appr_12",
            "op_12",
        ),
    ];

    for (name, args, appr, op) in calls {
        let res = client.call_tool(name, args).await;
        assert_ne!(res["isError"], true, "tool {name} failed: {res}");
        let seen = recorded_continuations
            .lock()
            .await
            .get(name)
            .cloned()
            .flatten();
        assert_eq!(
            seen,
            Some(ApprovalContinuation {
                approval_id: ApprovalId::new(appr).unwrap(),
                operation_id: OperationId::new(op).unwrap(),
            }),
            "approvalContinuation not forwarded for {name}"
        );
    }

    // 13th gated tool: browser_upload_files (first call stages + APPROVAL_PENDING, retry hits cache with 0 extra stages).
    let pending_res = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/doc.pdf"]
            }),
        )
        .await;
    assert_eq!(pending_res["isError"], true);
    let pending_json = parse_first_json(&pending_res);
    assert_eq!(pending_json["code"], "APPROVAL_PENDING");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 1);

    let ok_upload = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/doc.pdf"],
                "approvalContinuation": cont("appr_upload_13", "op_upload_13")
            }),
        )
        .await;
    assert_ne!(
        ok_upload["isError"], true,
        "upload retry failed: {ok_upload}"
    );
    assert_eq!(
        stage_calls.load(Ordering::SeqCst),
        1,
        "retry must NOT re-stage!"
    );
    assert_eq!(
        recorded_continuations
            .lock()
            .await
            .get("browser_upload_files")
            .cloned()
            .flatten(),
        Some(ApprovalContinuation {
            approval_id: ApprovalId::new("appr_upload_13").unwrap(),
            operation_id: OperationId::new("op_upload_13").unwrap(),
        })
    );

    client.close(task).await;
}

#[tokio::test]
async fn upload_rejects_missing_session_before_staging_and_enforces_cache_failures() {
    let profile = make_profile("prof_up", 1);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let profiles_ref = Arc::clone(&backend.profiles);
    let stage_calls = Arc::new(AtomicUsize::new(0));
    let stage_calls_h = Arc::clone(&stage_calls);
    let fail_unknown_staging = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let fail_flag_h = Arc::clone(&fail_unknown_staging);
    let approval_counter = Arc::new(AtomicUsize::new(0));
    let appr_counter_h = Arc::clone(&approval_counter);

    backend
        .set_handler(move |mut stream| {
            let stage_calls_h = Arc::clone(&stage_calls_h);
            let fail_flag_h = Arc::clone(&fail_flag_h);
            let appr_counter_h = Arc::clone(&appr_counter_h);
            async move {
                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::StageFilesRequest(sreq) => {
                            let n = stage_calls_h.fetch_add(1, Ordering::SeqCst);
                            let staged = sreq
                                .source_paths
                                .iter()
                                .enumerate()
                                .map(|(idx, p)| StagedFileSummary {
                                    staging_id: StagingId::new(format!("stg_{n}_{idx}")).unwrap(),
                                    file_name: p.clone(),
                                    byte_size: SafeU64::new(10).unwrap(),
                                })
                                .collect();
                            write_frame_async(
                                &mut stream,
                                &Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                                    v: 1,
                                    id: sreq.id,
                                    body: StageFilesBody::Ok { staged },
                                }),
                                MAX_IPC_FRAME_BYTES,
                            )
                            .await
                            .unwrap();
                        }
                        Envelope::Request(req) => {
                            let body = if fail_flag_h.load(Ordering::SeqCst) {
                                ResponseBody::Error {
                                    error: ProtocolError::new(
                                        ErrorCode::InvalidParams,
                                        "unknown stagingId stg_0_0",
                                        false,
                                        Outcome::NotStarted,
                                    ),
                                }
                            } else {
                                let seq = appr_counter_h.fetch_add(1, Ordering::SeqCst);
                                ResponseBody::Error {
                                    error: ProtocolError::approval_pending(
                                        "approval required",
                                        ApprovalPendingDetails {
                                            approval_id: ApprovalId::new(format!("appr_u_{seq}"))
                                                .unwrap(),
                                            operation_id: OperationId::new(format!("op_u_{seq}"))
                                                .unwrap(),
                                            expires_at_ms: SafeU64::new(now_ms() + 120_000)
                                                .unwrap(),
                                        },
                                    ),
                                }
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
                        _ => {}
                    }
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    // 1. Missing session rejected BEFORE staging.
    let no_sess = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "target": sample_ref_json(),
                "paths": ["/allowed/a.txt"]
            }),
        )
        .await;
    assert_eq!(no_sess["isError"], true);
    assert_eq!(parse_first_json(&no_sess)["code"], "INVALID_PARAMS");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 0);

    // 2. Cache miss never re-stages.
    let miss = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/a.txt"],
                "approvalContinuation": { "approvalId": "appr_missing", "operationId": "op_missing" }
            }),
        )
        .await;
    assert_eq!(miss["isError"], true);
    assert_eq!(parse_first_json(&miss)["code"], "APPROVAL_INVALIDATED");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 0);

    // 3. Stage -> APPROVAL_PENDING (appr_u_0), then retry with DIFFERENT paths -> hash mismatch + evict.
    let pend0 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/a.txt"]
            }),
        )
        .await;
    assert_eq!(parse_first_json(&pend0)["code"], "APPROVAL_PENDING");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 1);

    let mismatch = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/evil.txt"],
                "approvalContinuation": { "approvalId": "appr_u_0", "operationId": "op_u_0" }
            }),
        )
        .await;
    assert_eq!(mismatch["isError"], true);
    assert_eq!(parse_first_json(&mismatch)["code"], "APPROVAL_INVALIDATED");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 1);

    // Original paths now miss because mismatch evicted the entry.
    let evicted = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/a.txt"],
                "approvalContinuation": { "approvalId": "appr_u_0", "operationId": "op_u_0" }
            }),
        )
        .await;
    assert_eq!(parse_first_json(&evicted)["code"], "APPROVAL_INVALIDATED");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 1);

    // 4. Unknown stagingId on retry evicts entry and advises fresh upload + approval.
    let pend1 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/b.txt"]
            }),
        )
        .await;
    assert_eq!(parse_first_json(&pend1)["code"], "APPROVAL_PENDING");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 2);

    fail_unknown_staging.store(true, Ordering::SeqCst);
    let unk = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/b.txt"],
                "approvalContinuation": { "approvalId": "appr_u_1", "operationId": "op_u_1" }
            }),
        )
        .await;
    assert_eq!(unk["isError"], true);
    let unk_json = parse_first_json(&unk);
    assert!(
        unk_json["message"]
            .as_str()
            .unwrap()
            .contains("fresh upload"),
        "expected fresh-upload guidance, got {unk_json}"
    );
    // Entry was evicted, so next retry fails with APPROVAL_INVALIDATED.
    let after_unk = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/b.txt"],
                "approvalContinuation": { "approvalId": "appr_u_1", "operationId": "op_u_1" }
            }),
        )
        .await;
    assert_eq!(parse_first_json(&after_unk)["code"], "APPROVAL_INVALIDATED");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 2);

    // 5. hostGeneration change invalidates cached staging entry.
    fail_unknown_staging.store(false, Ordering::SeqCst);
    let pend2 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/c.txt"]
            }),
        )
        .await;
    assert_eq!(parse_first_json(&pend2)["code"], "APPROVAL_PENDING");
    assert_eq!(stage_calls.load(Ordering::SeqCst), 3);

    *profiles_ref.lock().await = vec![make_profile("prof_up", 2)];
    let gen_changed = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 10,
                "session": "sess_10",
                "target": sample_ref_json(),
                "paths": ["/allowed/c.txt"],
                "approvalContinuation": { "approvalId": "appr_u_2", "operationId": "op_u_2" }
            }),
        )
        .await;
    assert_eq!(
        parse_first_json(&gen_changed)["code"],
        "APPROVAL_INVALIDATED"
    );
    assert_eq!(stage_calls.load(Ordering::SeqCst), 3);

    client.close(task).await;
}

#[tokio::test]
async fn unified_request_id_namespace_and_stage_files_cancel_plus_host_gen_pin() {
    let profile = make_profile("prof_ns", 7);
    let backend = Arc::new(MockBackend::new(vec![profile.clone()]));
    let seen_ids: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_cancel_id: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let seen_ids_h = Arc::clone(&seen_ids);
    let seen_cancel_h = Arc::clone(&seen_cancel_id);

    backend
        .set_handler(move |mut stream| {
            let seen_ids_h = Arc::clone(&seen_ids_h);
            let seen_cancel_h = Arc::clone(&seen_cancel_h);
            async move {
                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::StageFilesRequest(sreq) => {
                            let is_hang = sreq.source_paths.iter().any(|p| p == "/hang");
                            seen_ids_h.lock().await.push(sreq.id.clone());
                            if is_hang {
                                continue;
                            }
                            write_frame_async(
                                &mut stream,
                                &Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                                    v: 1,
                                    id: sreq.id,
                                    body: StageFilesBody::Ok {
                                        staged: vec![StagedFileSummary {
                                            staging_id: StagingId::new("stg_ns_0").unwrap(),
                                            file_name: "a.txt".to_owned(),
                                            byte_size: SafeU64::new(4).unwrap(),
                                        }],
                                    },
                                }),
                                MAX_IPC_FRAME_BYTES,
                            )
                            .await
                            .unwrap();
                        }
                        Envelope::Cancel(cancel) => {
                            *seen_cancel_h.lock().await = Some(cancel.request_id);
                        }
                        Envelope::Request(req) => {
                            seen_ids_h.lock().await.push(req.id.clone());
                            write_frame_async(
                                &mut stream,
                                &Envelope::Response(ResponseEnvelope {
                                    v: 1,
                                    id: req.id,
                                    body: ResponseBody::Ok {
                                        result: Box::new(CommandResponse::BrowserTabRelease(
                                            TabReleaseOutput {
                                                tab_id: 1,
                                                released: true,
                                                closed: false,
                                            },
                                        )),
                                    },
                                }),
                                MAX_IPC_FRAME_BYTES,
                            )
                            .await
                            .unwrap();
                        }
                        _ => {}
                    }
                }
            }
        })
        .await;

    let pool = ClientPool::new(backend);
    let discovered = vec![profile];
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);

    // 1. Stage + normal request share one unique ID namespace.
    let staged = pool
        .stage_files_until(
            &discovered,
            None,
            Some(&HostGeneration::from_u64(7)),
            vec!["/ok/a.txt".to_owned()],
            deadline,
            5_000,
            CancellationToken::new(),
        )
        .await
        .unwrap();
    assert_eq!(staged.profile.host_generation, HostGeneration::from_u64(7));
    assert_eq!(staged.staged.len(), 1);

    let _ = pool
        .call_command_with_approval_until(
            &discovered,
            None,
            Some(&HostGeneration::from_u64(7)),
            None,
            CommandRequest::BrowserTabRelease(agy_protocol::TabReleaseInput {
                tab_id: 1,
                close_tab: None,
            }),
            None,
            deadline,
            5_000,
            CancellationToken::new(),
        )
        .await
        .unwrap();

    let ids = seen_ids.lock().await.clone();
    assert_eq!(ids.len(), 2);
    assert_ne!(
        ids[0], ids[1],
        "stage and command must not share request ID"
    );

    // 2. Host generation mismatch fails closed before dispatch.
    let mismatch = pool
        .call_command_with_approval_until(
            &discovered,
            None,
            Some(&HostGeneration::from_u64(99)),
            None,
            CommandRequest::BrowserTabRelease(agy_protocol::TabReleaseInput {
                tab_id: 1,
                close_tab: None,
            }),
            None,
            deadline,
            5_000,
            CancellationToken::new(),
        )
        .await
        .unwrap_err();
    assert_eq!(mismatch.code, ErrorCode::IpcDisconnected);
    assert_eq!(mismatch.outcome, Outcome::NotStarted);

    // 3. Cancelling an in-flight stage_files_request emits CancelEnvelope with its exact ID.
    let ct = CancellationToken::new();
    let ct_cancel = ct.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        ct_cancel.cancel();
    });
    let cancelled = pool
        .stage_files_until(
            &discovered,
            None,
            Some(&HostGeneration::from_u64(7)),
            vec!["/hang".to_owned()],
            deadline,
            5_000,
            ct,
        )
        .await
        .unwrap_err();
    assert_eq!(cancelled.code, ErrorCode::Cancelled);
    assert_eq!(cancelled.outcome, Outcome::Unknown);
    let expected_hang_id = seen_ids.lock().await.last().cloned().unwrap();
    let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        if let Some(ref cid) = *seen_cancel_id.lock().await {
            assert_eq!(cid, &expected_hang_id);
            break;
        }
        assert!(
            tokio::time::Instant::now() < wait_deadline,
            "timed out waiting for CancelEnvelope for stage_files_request"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
}

#[tokio::test]
async fn m4_tools_enforce_8mib_mcp_output_budget() {
    let profile = make_profile("prof_big", 1);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    backend
        .set_handler(|mut stream| async move {
            while let Ok(Some(env)) =
                read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
            {
                if let Envelope::Request(req) = env {
                    let body = ResponseBody::Ok {
                        result: Box::new(CommandResponse::BrowserEval(EvalOutput {
                            tab_id: 1,
                            document_generation: DocumentGeneration::from_u64(1),
                            result: Some(make_untrusted(&"x".repeat(9 * 1024 * 1024))),
                            exception_message: None,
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
            "browser_eval",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "expression": "'x'.repeat(9*1024*1024)"
            }),
        )
        .await;
    assert_eq!(res["isError"], true);
    assert_eq!(parse_first_json(&res)["code"], "PAYLOAD_TOO_LARGE");

    client.close(task).await;
}

#[tokio::test]
async fn upload_files_include_snapshot_canonicalizes_and_has_approval_retry_parity() {
    use agy_mcp::RefTargetParam;
    use agy_mcp::tools::{BrowserUploadFilesParams, build_upload_files_input};

    for (raw, expected) in [(None, None), (Some(false), None), (Some(true), Some(true))] {
        let params = BrowserUploadFilesParams {
            tab_id: 1,
            session: Some("sess_1".to_owned()),
            target: RefTargetParam::Ref {
                element_ref: "@e1".to_owned(),
                frame_id: None,
                expected_attachment_generation: "1".to_owned(),
                expected_document_generation: None,
            },
            paths: vec!["doc.txt".to_owned()],
            dispatch_events: None,
            include_snapshot: raw,
            approval_continuation: None,
            profile_id: None,
        };
        let input =
            build_upload_files_input(&params, vec![StagingId::new("stg_1").unwrap()]).unwrap();
        assert_eq!(input.include_snapshot, expected);
    }

    type SeenUploadFlags = Vec<(Option<bool>, Vec<String>, bool)>;

    let profile = make_profile("prof_up_snap", 1);
    let backend = Arc::new(MockBackend::new(vec![profile]));
    let stage_calls = Arc::new(AtomicUsize::new(0));
    let seen_flags: Arc<Mutex<SeenUploadFlags>> = Arc::new(Mutex::new(Vec::new()));
    let stage_calls_h = Arc::clone(&stage_calls);
    let seen_flags_h = Arc::clone(&seen_flags);
    let appr_counter = Arc::new(AtomicUsize::new(0));
    let appr_counter_h = Arc::clone(&appr_counter);

    backend
        .set_handler(move |mut stream| {
            let stage_calls_h = Arc::clone(&stage_calls_h);
            let seen_flags_h = Arc::clone(&seen_flags_h);
            let appr_counter_h = Arc::clone(&appr_counter_h);
            async move {
                while let Ok(Some(env)) =
                    read_frame_async::<_, Envelope>(&mut stream, MAX_IPC_FRAME_BYTES).await
                {
                    match env {
                        Envelope::StageFilesRequest(sreq) => {
                            let idx = stage_calls_h.fetch_add(1, Ordering::SeqCst) + 1;
                            let staged = sreq
                                .source_paths
                                .iter()
                                .map(|p| StagedFileSummary {
                                    staging_id: StagingId::new(format!("stg_par_{idx}")).unwrap(),
                                    file_name: p.clone(),
                                    byte_size: SafeU64::new(4).unwrap(),
                                })
                                .collect();
                            let resp = Envelope::StageFilesResponse(StageFilesResponseEnvelope {
                                v: 1,
                                id: sreq.id,
                                body: StageFilesBody::Ok { staged },
                            });
                            write_frame_async(&mut stream, &resp, MAX_IPC_FRAME_BYTES)
                                .await
                                .unwrap();
                        }
                        Envelope::Request(req) => {
                            let body = match req.command {
                                CommandRequest::BrowserUploadFiles(inp) => {
                                    let has_cont = req.approval_continuation.is_some();
                                    let stg_strs: Vec<String> = inp
                                        .staging_ids
                                        .iter()
                                        .map(|s| s.as_str().to_owned())
                                        .collect();
                                    seen_flags_h.lock().await.push((
                                        inp.include_snapshot,
                                        stg_strs,
                                        has_cont,
                                    ));
                                    if !has_cont {
                                        let n = appr_counter_h.fetch_add(1, Ordering::SeqCst) + 1;
                                        let details = ApprovalPendingDetails {
                                            approval_id: ApprovalId::new(format!("appr_par_{n}"))
                                                .unwrap(),
                                            operation_id: OperationId::new(format!("op_par_{n}"))
                                                .unwrap(),
                                            expires_at_ms: SafeU64::new(now_ms() + 60_000).unwrap(),
                                        };
                                        ResponseBody::Error {
                                            error: ProtocolError::new(
                                                ErrorCode::ApprovalPending,
                                                "approval required",
                                                false,
                                                Outcome::NotStarted,
                                            )
                                            .with_details(serde_json::to_value(details).unwrap()),
                                        }
                                    } else {
                                        ResponseBody::Ok {
                                            result: Box::new(CommandResponse::BrowserUploadFiles(
                                                UploadFilesOutput {
                                                    tab_id: inp.tab_id,
                                                    file_count: inp.staging_ids.len() as u32,
                                                    delta: make_delta(),
                                                },
                                            )),
                                        }
                                    }
                                }
                                _ => panic!("unexpected command"),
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
                        _ => {}
                    }
                }
            }
        })
        .await;

    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;

    // Case 1: initial includeSnapshot: true -> APPROVAL_PENDING, retry with includeSnapshot: false
    // must hit UploadStagingCache without re-staging and forward include_snapshot: None.
    let pending1 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "target": sample_ref_json(),
                "paths": ["a.txt"],
                "includeSnapshot": true
            }),
        )
        .await;
    assert_eq!(pending1["isError"], true);
    let d1 = parse_first_json(&pending1)["details"].clone();
    let ok1 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "target": sample_ref_json(),
                "paths": ["a.txt"],
                "includeSnapshot": false,
                "approvalContinuation": {
                    "approvalId": d1["approvalId"],
                    "operationId": d1["operationId"]
                }
            }),
        )
        .await;
    assert_eq!(ok1["isError"], false);

    // Case 2: initial omitted -> APPROVAL_PENDING, retry with includeSnapshot: true
    // must hit UploadStagingCache without re-staging and forward include_snapshot: Some(true).
    let pending2 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "target": sample_ref_json(),
                "paths": ["b.txt"]
            }),
        )
        .await;
    assert_eq!(pending2["isError"], true);
    let d2 = parse_first_json(&pending2)["details"].clone();
    let ok2 = client
        .call_tool(
            "browser_upload_files",
            serde_json::json!({
                "tabId": 1,
                "session": "sess_1",
                "target": sample_ref_json(),
                "paths": ["b.txt"],
                "includeSnapshot": true,
                "approvalContinuation": {
                    "approvalId": d2["approvalId"],
                    "operationId": d2["operationId"]
                }
            }),
        )
        .await;
    assert_eq!(ok2["isError"], false);

    assert_eq!(stage_calls.load(Ordering::SeqCst), 2);
    let seen = seen_flags.lock().await.clone();
    assert_eq!(
        seen,
        vec![
            (Some(true), vec!["stg_par_1".to_owned()], false),
            (None, vec!["stg_par_1".to_owned()], true),
            (None, vec!["stg_par_2".to_owned()], false),
            (Some(true), vec!["stg_par_2".to_owned()], true),
        ]
    );

    client.close(task).await;
}

#[tokio::test]
async fn all_23_tools_expose_explicit_mcp_annotations() {
    let backend = Arc::new(MockBackend::new(vec![]));
    let pool = Arc::new(ClientPool::new(backend));
    let server = McpServer::new(pool);
    let (mut client, task) = JsonRpcClient::connect(server).await;
    let tools_list = client.request("tools/list", serde_json::json!({})).await;
    let tools = tools_list["result"]["tools"]
        .as_array()
        .expect("tools/list must return a tools array");
    assert_eq!(tools.len(), 23, "expected exactly 23 MCP tools");

    // (name, readOnlyHint, destructiveHint, idempotentHint, openWorldHint)
    let expected: [(&str, bool, bool, bool, bool); 23] = [
        ("browser_status", true, false, true, true), // exposes site-controlled titles/URLs
        ("browser_tab_list", true, false, true, true), // exposes site-controlled titles/URLs
        ("browser_tab_open", false, false, false, true),
        ("browser_tab_claim", false, true, false, true), // takeover displaces lease; exposes site-controlled title/URL
        ("browser_tab_release", false, true, true, false), // closeTab is destructive; fenced repeat is safe
        ("browser_snapshot", true, false, true, true),
        ("browser_read_text", true, false, true, true),
        ("browser_navigate", false, true, false, true),
        ("browser_screenshot", true, false, true, true),
        ("browser_click", false, true, false, true),
        ("browser_type", false, true, false, true),
        ("browser_press_key", false, true, false, true),
        ("browser_fill_form", false, true, false, true),
        ("browser_pointer", false, true, false, true),
        ("browser_scroll", false, false, false, true), // wheel events can trigger handlers/loads
        ("browser_dialog", false, true, false, true),
        ("browser_wait", true, false, true, true),
        ("browser_console", false, true, false, true), // clear:true deletes buffered entries
        ("browser_network", false, true, false, true), // clear:true deletes buffered entries
        ("browser_downloads", true, false, true, true), // exposes site-controlled filenames
        ("browser_eval", false, true, false, true),
        ("browser_request_human", false, true, false, false), // handoff aborts ops & invalidates approvals
        ("browser_upload_files", false, true, false, true),
    ];

    for (name, read_only, destructive, idempotent, open_world) in expected {
        let tool = tools
            .iter()
            .find(|t| t["name"].as_str() == Some(name))
            .unwrap_or_else(|| panic!("missing tool {name} in tools/list"));
        let ann = tool
            .get("annotations")
            .and_then(|v| v.as_object())
            .unwrap_or_else(|| panic!("tool {name} missing annotations object"));
        let title = ann
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| panic!("tool {name} missing annotations.title"));
        assert!(
            !title.trim().is_empty(),
            "tool {name} annotations.title must be non-empty"
        );
        assert_eq!(
            ann.get("readOnlyHint").and_then(|v| v.as_bool()),
            Some(read_only),
            "tool {name} readOnlyHint mismatch"
        );
        assert_eq!(
            ann.get("destructiveHint").and_then(|v| v.as_bool()),
            Some(destructive),
            "tool {name} destructiveHint mismatch"
        );
        assert_eq!(
            ann.get("idempotentHint").and_then(|v| v.as_bool()),
            Some(idempotent),
            "tool {name} idempotentHint mismatch"
        );
        assert_eq!(
            ann.get("openWorldHint").and_then(|v| v.as_bool()),
            Some(open_world),
            "tool {name} openWorldHint mismatch"
        );
    }

    client.close(task).await;
}
