use std::{sync::Arc, time::Duration};

use oka_governor::{
    AcceptMode, AdmissionChoice, AdmissionRow, AdmissionTable, GovernorEngine, GovernorTx, Policy,
    RuleDef, SourcePolicy, TriggerInput,
};
use oka_protocol::*;
use oka_server::{
    build_router, spawn_effect_worker, CspConfig, EmbedTokenClaims, EmbedTokenSigner, HostPool,
    SqliteGovernorTx, TenantQuota,
};
use oka_store::{DbConfig, ShortName, WorkspaceDb, WorkspaceId};
use rustc_hash::{FxHashMap, FxHashSet};
use tempfile::tempdir;

#[test]
fn sqlite_governor_tx_roundtrip_and_crash_reopen() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("gov.sqlite");
    let ws = WorkspaceId::new_v7();

    // Open 1: set policy, ingest trigger, evaluate & accept ticket, enqueue outbox.
    {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        let mut allow = FxHashSet::default();
        allow.insert(ShortName::const_new("alice"));
        let mut sources = FxHashMap::default();
        sources.insert(
            ShortName::const_new("feishu"),
            SourcePolicy {
                allowlist: allow,
                bot_allowlist: FxHashSet::default(),
                admission: AdmissionTable {
                    rows: FxHashMap::default(),
                    default_row: AdmissionRow {
                        listed_unaddressed: AdmissionChoice::Inferred,
                        unlisted_addressed: AdmissionChoice::Ignore,
                        unlisted_unaddressed: AdmissionChoice::Ignore,
                    },
                },
                receive_all_scopes: FxHashSet::default(),
                ..Default::default()
            },
        );
        let policy = Policy::new(
            AcceptMode::Auto,
            sources,
            vec![RuleDef {
                name: ShortName::const_new("ci_fix"),
                enabled: true,
                instructions: "fix failing CI".into(),
            }],
            30_000,
        );

        db.atomic_tx_with_counters(|tx, counters| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            gtx.set_policy(policy);
            let out = GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: ShortName::const_new("feishu"),
                    scope: ShortName::const_new("eng"),
                    external_id: ShortName::const_new("evt-1"),
                    thread_key: ShortName::const_new("th-1"),
                    secondary_threads: smallvec::SmallVec::new(),
                    actor_id: ShortName::const_new("alice"),
                    actor_is_bot: false,
                    addressed: true,
                    is_self_origin: false,
                    payload_text: "fix bug".into(),
                    channel_key: ShortName::const_new("feishu:eng"),
                },
                1000,
            );
            assert!(matches!(out, oka_governor::IngestOutcome::QueuedForEval { .. }));
            let evals = GovernorEngine::evaluate_due(&mut gtx, 1001);
            assert_eq!(evals.len(), 1);
            let applied = GovernorEngine::decide(
                &mut gtx,
                evals[0].id,
                evals[0].policy_version,
                oka_governor::RouteDecision::Accept {
                    title: "Fix bug".into(),
                    matched_rules: smallvec::smallvec![ShortName::const_new("ci_fix")],
                    ack_message: Some("On it".into()),
                },
                1002,
            )
            .unwrap();
            assert!(matches!(applied, oka_governor::DecisionApplied::Accepted { .. }));
            Ok(())
        })
        .unwrap();
    }

    // Reopen SQLite: verify policy, ticket, and outbox persisted durably!
    {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            assert_eq!(gtx.policy().accept_mode, AcceptMode::Auto);
            assert_eq!(gtx.all_tickets().len(), 1);
            assert_eq!(gtx.pending_outbox().len(), 1);
            Ok(())
        })
        .unwrap();
    }
}

#[tokio::test]
async fn http_e2e_full_route_parity_and_sse_after_seq_replay() {
    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"test-secret-key-32-bytes-minimum!");
    let csp = CspConfig {
        frame_ancestors: vec!["'self'".into(), "https://app.example.com".into()],
    };
    let (pool, eff_rx) = HostPool::new(ServerMode::Local, dir.path().to_path_buf(), TenantQuota::default(), csp, signer);
    let _worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // Health + CSP header
    let h = client.get(format!("{base}/health")).send().await.unwrap();
    assert_eq!(h.status(), 200);
    let csp_val = h
        .headers()
        .get("content-security-policy")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(csp_val.contains("frame-ancestors 'self' https://app.example.com"));
    let h_json: serde_json::Value = h.json().await.unwrap();
    assert_eq!(h_json["service"], "oka-server");

    // Bootstrap (is_mock: false!)
    let bs: BootstrapResponse = client
        .get(format!("{base}/v1/bootstrap"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!bs.is_mock);

    // Send chat through real CoreShardPool + wait for effect worker completion.
    let send_res: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "text": "hello oka server" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(send_res.action, "started");
    tokio::time::sleep(Duration::from_millis(100)).await;

    let snap: ChatSnapshotResponse = client
        .get(format!("{base}/v1/chat/snapshot"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(snap.messages.len() >= 2, "expected user + assistant messages");

    // Memory nested path write/read/search/snapshot/rollback.
    let mem_put: MemoryDocDetail = client
        .put(format!("{base}/v1/memory/docs/rules/core.md"))
        .json(&WriteMemoryDocRequest {
            content: "# Core Rule\nAlways preserve KV cache prefix stability.".into(),
        })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mem_put.summary.path, "rules/core.md");

    let hits: Vec<MemorySearchHit> = client
        .get(format!("{base}/v1/memory/search?q=KV+cache"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);

    // Schedules & Watcher dry-run & Triage policy & Governor trigger.
    let sched: Schedule = client
        .post(format!("{base}/v1/schedules"))
        .json(&serde_json::json!({
            "title": "Morning Brief",
            "prompt": "Summarize today",
            "kind": "daily",
            "expression": "09:00"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sched.status, ScheduleStatus::Active);

    let dry: WatcherDryRunResult = client
        .post(format!("{base}/v1/watchers/dry-run"))
        .json(&serde_json::json!({
            "name": "Local FS",
            "sourceKind": "filesystem",
            "target": ".",
            "conditionSummary": "any change"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(dry.ok);

    let trig: serde_json::Value = client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "web",
            "scope": "local",
            "externalId": "t-1",
            "threadKey": "th-1",
            "actorId": "alice",
            "addressed": true,
            "payloadText": "ping"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trig["ok"], true);

    // Verify SSE `?after_seq=1` replays prior events without missing frame 2!
    let mut sse_resp = client
        .get(format!("{base}/v1/events?after_seq=1"))
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut collected = String::new();
    for _ in 0..4 {
        if let Ok(Some(chunk)) = tokio::time::timeout(Duration::from_millis(200), sse_resp.chunk()).await.unwrap_or(Ok(None)) {
            collected.push_str(&String::from_utf8_lossy(&chunk));
            if collected.contains("id: 2") {
                break;
            }
        }
    }
    assert!(collected.contains("event: hello"), "SSE must start with hello");
    assert!(collected.contains("id: 2"), "SSE ?after_seq=1 must replay event seq 2, got: {collected}");

    server.abort();
}

#[tokio::test]
async fn multitenant_hostpool_isolation_quotas_and_embed_tokens() {
    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"multi-tenant-signing-secret-key!");
    let tight_quota = TenantQuota {
        max_requests_per_min: 2,
        max_concurrent_tasks: 2,
        max_daily_tokens: 1000,
    };
    let (pool, _eff_rx) = HostPool::new(
        ServerMode::Server,
        dir.path().to_path_buf(),
        tight_quota,
        CspConfig::default(),
        signer.clone(),
    );
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // Verify embed token tamper & expiry rejection.
    let ws_a = WorkspaceId::new_v7();
    let ws_b = WorkspaceId::new_v7();
    let good_tok = signer.sign(&EmbedTokenClaims {
        workspace_id: ws_a.to_string(),
        subject: "user-a".into(),
        expires_at_ms: oka_server::now_ms() + 60_000,
        scopes: vec!["chat".into()],
    });
    let bad_tok = format!("{good_tok}00");
    let unauth = client
        .get(format!("{base}/v1/bootstrap"))
        .header("authorization", format!("Bearer {bad_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(unauth.status(), 401);

    let expired_tok = signer.sign(&EmbedTokenClaims {
        workspace_id: ws_a.to_string(),
        subject: "user-a".into(),
        expires_at_ms: oka_server::now_ms() - 1000,
        scopes: vec!["chat".into()],
    });
    let exp_resp = client
        .get(format!("{base}/v1/bootstrap"))
        .header("authorization", format!("Bearer {expired_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(exp_resp.status(), 401);

    // Tenant A uses its 2-request quota; 3rd returns 429 while Tenant B still succeeds!
    for _ in 0..2 {
        let r = client
            .get(format!("{base}/v1/profile"))
            .header("authorization", format!("Bearer {good_tok}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
    }
    let limited = client
        .get(format!("{base}/v1/profile"))
        .header("authorization", format!("Bearer {good_tok}"))
        .send()
        .await
        .unwrap();
    assert_eq!(limited.status(), 429);

    // Unauthenticated x-oka-workspace MUST be rejected with 401 in ServerMode::Server.
    let b_unauth = client
        .get(format!("{base}/v1/profile"))
        .header("x-oka-workspace", ws_b.to_string())
        .send()
        .await
        .unwrap();
    assert_eq!(b_unauth.status(), 401);

    // Tenant B authenticated via its own signed embed token is completely isolated!
    let good_tok_b = signer.sign(&EmbedTokenClaims {
        workspace_id: ws_b.to_string(),
        subject: "user-b".into(),
        expires_at_ms: oka_server::now_ms() + 60_000,
        scopes: vec!["chat".into()],
    });
    let b_ok = client
        .get(format!("{base}/v1/profile"))
        .header("authorization", format!("Bearer {good_tok_b}"))
        .send()
        .await
        .unwrap();
    assert_eq!(b_ok.status(), 200);

    assert_eq!(pool.tenant_count().await, 2);
    let evicted = pool.evict_idle_tenants(oka_server::now_ms() + 10_000, 1000).await;
    assert_eq!(evicted, 2);
    assert_eq!(pool.tenant_count().await, 0);

    server.abort();
}

#[test]
fn resolve_active_provider_handles_faux_and_anthropic_endpoints() {
    let faux_routing = ModelRoutingConfig::new_single(ModelRef {
        provider_id: "faux".into(),
        model_id: "faux-1".into(),
    });
    let providers = vec![
        ModelProviderConfig {
            id: "faux".into(),
            name: "Faux".into(),
            api: "faux".into(),
            base_url: "".into(),
            has_key: true,
            enabled: true,
            models: Vec::new(),
        },
        ModelProviderConfig {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            api: "anthropic-messages".into(),
            base_url: "https://api.deepseek.com/anthropic".into(),
            has_key: true,
            enabled: true,
            models: Vec::new(),
        },
    ];
    assert!(oka_server::resolve_active_provider(&faux_routing, &providers).is_none());

    // When DEEPSEEK_API_KEY or OKA_API_KEY is present in env, anthropic endpoint resolves cleanly
    let ds_routing = ModelRoutingConfig {
        primary: ModelRef {
            provider_id: "deepseek".into(),
            model_id: "deepseek-flash".into(),
        },
        ..faux_routing
    };
    if std::env::var("DEEPSEEK_API_KEY").is_ok() || std::env::var("OKA_API_KEY").is_ok() {
        let ep = oka_server::resolve_active_provider(&ds_routing, &providers).unwrap();
        assert_eq!(ep.api, oka_ai::ProviderApi::AnthropicMessages);
        assert_eq!(ep.endpoint, "https://api.deepseek.com/anthropic/v1/messages");
    }
}

#[tokio::test]
async fn offline_local_http_sse_e2e_streaming_and_tool_use_roundtrip() {
    use axum::{
        body::Bytes as AxumBytes,
        extract::State as AxumState,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::post,
        Router,
    };
    use std::sync::Mutex;

    #[derive(Clone, Debug)]
    struct CapturedReq {
        api_key: Option<String>,
        anthropic_version: Option<String>,
        accept: Option<String>,
        content_length: Option<String>,
        transfer_encoding: Option<String>,
        body: serde_json::Value,
    }

    let captured: Arc<Mutex<Vec<CapturedReq>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_state = Arc::clone(&captured);

    let mock_app = Router::new()
        .route(
            "/v1/messages",
            post(
                |AxumState(cap): AxumState<Arc<Mutex<Vec<CapturedReq>>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let parsed: serde_json::Value =
                        serde_json::from_slice(&body).expect("valid wire json");
                    let turn_idx = {
                        let mut g = cap.lock().expect("cap lock");
                        let idx = g.len();
                        g.push(CapturedReq {
                            api_key: headers
                                .get("x-api-key")
                                .and_then(|v| v.to_str().ok())
                                .map(String::from),
                            anthropic_version: headers
                                .get("anthropic-version")
                                .and_then(|v| v.to_str().ok())
                                .map(String::from),
                            accept: headers
                                .get("accept")
                                .and_then(|v| v.to_str().ok())
                                .map(String::from),
                            content_length: headers
                                .get("content-length")
                                .and_then(|v| v.to_str().ok())
                                .map(String::from),
                            transfer_encoding: headers
                                .get("transfer-encoding")
                                .and_then(|v| v.to_str().ok())
                                .map(String::from),
                            body: parsed,
                        });
                        idx
                    };

                    let sse_body = if turn_idx == 0 {
                        concat!(
                            "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":120,\"cache_read_input_tokens\":64}}}\n\n",
                            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
                            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"Need to read hello.txt\"}}\n\n",
                            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_e2e_1\",\"name\":\"read\"}}\n\n",
                            "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\"}}\n\n",
                            "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"hello.txt\\\"}\"}}\n\n",
                            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":18}}\n\n",
                            "event: message_stop\ndata: {}\n\n",
                        )
                    } else {
                        concat!(
                            "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":40,\"cache_read_input_tokens\":180}}}\n\n",
                            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Found \"}}\n\n",
                            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"SECRET_VALUE=4242\"}}\n\n",
                            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n",
                            "event: message_stop\ndata: {}\n\n",
                        )
                    };

                    (
                        StatusCode::OK,
                        [("content-type", "text/event-stream")],
                        sse_body,
                    )
                        .into_response()
                },
            ),
        )
        .with_state(cap_state);

    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_server = tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    // Spin up real oka-server + effect_worker pointing at local mock Anthropic SSE server
    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"offline-http-sse-test-secret-32b!");
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let _worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let ws_id = WorkspaceId::new_v7();
    let tenant = pool.get_or_open_tenant(ws_id).await.unwrap();
    std::fs::write(tenant.workspace_dir.join("hello.txt"), "SECRET_VALUE=4242\n").unwrap();

    // Register local mock Anthropic provider & per-tenant key (no global env mutation!)
    {
        let mut dom = tenant.domain.write().await;
        dom.providers.push(ModelProviderConfig {
            id: "local-anthropic".into(),
            name: "Local Mock Anthropic".into(),
            api: "anthropic-messages".into(),
            base_url: format!("http://{mock_addr}"),
            has_key: true,
            enabled: true,
            models: vec![ModelOption {
                id: "mock-flash".into(),
                label: "Mock Flash".into(),
                context_window: 128_000,
                supports_vision: false,
            }],
        });
        dom.provider_keys
            .insert("local-anthropic".into(), "local-offline-test-key".into());
    }

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // Route tenant to local mock Anthropic provider via real HTTP route (syncs CoreShardPool!)
    let put_r = client
        .put(format!("{base}/v1/models/routing"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "local-anthropic".into(),
            model_id: "mock-flash".into(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_r.status(), 200);

    // Send chat message -> triggers real HttpProviderClient -> mock SSE turn 1 (tool_use: read) ->
    // real oka-runtime ToolExecutor reads hello.txt -> mock SSE turn 2 (text: Found SECRET_VALUE=4242)
    let send_res: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&serde_json::json!({ "text": "Read hello.txt and report the secret" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(send_res.action, "started");

    // Wait for both LLM turns + local tool execution to finish
    let mut final_snap: Option<ChatSnapshotResponse> = None;
    for _ in 0..50 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let snap: ChatSnapshotResponse = client
            .get(format!("{base}/v1/chat/snapshot"))
            .header("x-oka-workspace", ws_id.to_string())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let has_final = snap.messages.iter().any(|m| {
            m.blocks.iter().any(|b| {
                matches!(b, MessageBlock::Text { markdown } if markdown.contains("SECRET_VALUE=4242"))
            })
        });
        if has_final {
            final_snap = Some(snap);
            break;
        }
    }

    let snap = final_snap.expect("expected final assistant message with SECRET_VALUE=4242");
    assert!(
        snap.messages.iter().any(|m| {
            m.thinking.as_deref() == Some("Need to read hello.txt")
                && m.blocks
                    .iter()
                    .any(|b| matches!(b, MessageBlock::ToolCapsule { tool_name, .. } if tool_name == "read"))
        }),
        "expected turn-1 thinking + tool capsule for `read`"
    );

    let tasks: Vec<TaskSummary> = client
        .get(format!("{base}/v1/tasks"))
        .header("x-oka-workspace", ws_id.to_string())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        tasks.iter().any(|t| t.state == TaskState::Done),
        "expected completed task in /v1/tasks, got: {tasks:?}"
    );

    let usage: UsageReport = client
        .get(format!("{base}/v1/usage/report"))
        .header("x-oka-workspace", ws_id.to_string())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(usage.total_input_tokens, 160);
    assert_eq!(usage.total_output_tokens, 30);
    assert_eq!(usage.total_cache_read_tokens, 244);

    // Verify wire headers, zero-chunked Content-Length, tool_result roundtrip, and dynamic cache_control!
    let reqs = captured.lock().expect("cap lock").clone();
    assert_eq!(reqs.len(), 2, "expected 2 HTTP SSE turns (tool_use -> final answer)");
    for (i, r) in reqs.iter().enumerate() {
        assert_eq!(r.api_key.as_deref(), Some("local-offline-test-key"), "turn {i} api key");
        assert_eq!(r.anthropic_version.as_deref(), Some("2023-06-01"), "turn {i} anthropic-version");
        assert_eq!(r.accept.as_deref(), Some("text/event-stream"), "turn {i} accept header");
        assert!(r.content_length.is_some(), "turn {i} must send explicit Content-Length");
        assert!(r.transfer_encoding.is_none(), "turn {i} must NOT send Transfer-Encoding: chunked");
        assert_eq!(r.body["stream"], true);
        assert_eq!(r.body["system"][0]["cache_control"]["type"], "ephemeral");
        let tools = r.body["tools"].as_array().expect("builtin tools must be sent to real LLM");
        assert!(tools.len() >= 7, "expected all 7 builtin tools, got {}", tools.len());
        assert!(tools.iter().any(|t| t["name"] == "read"), "builtin read tool missing");
        assert_eq!(
            tools.last().unwrap()["cache_control"]["type"],
            "ephemeral",
            "last builtin tool must carry Anthropic ephemeral cache_control"
        );
    }

    // Turn 2 must omit unsigned Thinking blocks from assistant history while keeping tool_use,
    // AND carry the actual disk file output from oka-runtime `read` tool + dynamic cache_control!
    let turn2_msgs = reqs[1].body["messages"].as_array().unwrap();
    assert_eq!(turn2_msgs.len(), 3, "expected [user, assistant(tool_use), user(tool_result)]");
    let turn1_assistant_blocks = turn2_msgs[1]["content"].as_array().unwrap();
    assert!(
        turn1_assistant_blocks.iter().all(|b| b["type"] != "thinking"),
        "unsigned thinking blocks must be omitted from Anthropic history: {turn1_assistant_blocks:?}"
    );
    assert!(
        turn1_assistant_blocks.iter().any(|b| b["type"] == "tool_use" && b["name"] == "read"),
        "tool_use block must be preserved in assistant history"
    );
    let tr_block = &turn2_msgs[2]["content"][0];
    assert_eq!(tr_block["type"], "tool_result");
    assert_eq!(tr_block["tool_use_id"], "toolu_e2e_1");
    assert!(
        tr_block["content"]
            .as_str()
            .unwrap_or("")
            .contains("SECRET_VALUE=4242"),
        "expected tool_result content to contain file text, got: {tr_block}"
    );
    assert_eq!(tr_block["cache_control"]["type"], "ephemeral");

    server.abort();
    mock_server.abort();
}

#[tokio::test]
async fn http_provider_client_fault_injection_retries_failfast_midstream_and_idle_timeout() {
    use oka_ai::{CanonicalEntry, CanonicalRole, HttpProviderClient, LlmStreamDelta, ProviderApi, WirePrefixCache};
    use oka_store::{ConversationId, EntryId};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_http_request(stream: &mut tokio::net::TcpStream) {
        let mut buf = vec![0u8; 4096];
        let mut acc = Vec::new();
        let mut content_len = 0usize;
        let mut header_end = None;
        loop {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            acc.extend_from_slice(&buf[..n]);
            if header_end.is_none() {
                if let Some(pos) = acc.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let hdr = String::from_utf8_lossy(&acc[..pos]);
                    for line in hdr.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(he) = header_end {
                if acc.len() >= he + content_len {
                    break;
                }
            }
        }
    }

    let ok_sse = concat!(
        "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"recovered\"}}\n\n",
        "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":3}}\n\n",
    );

    let make_wire = || {
        let mut cache = WirePrefixCache::new();
        cache.assemble_request(
            ConversationId(777),
            ProviderApi::AnthropicMessages,
            "mock-model",
            "sys",
            &[],
            &[CanonicalEntry::text(EntryId(1), CanonicalRole::User, "ping")],
            None,
        )
    };

    let client = HttpProviderClient::with_retry_config(
        Duration::from_millis(200),
        Duration::from_millis(10),
    );

    // 1) HTTP 429 -> HTTP 503 -> HTTP 200 SSE succeeds on 3rd attempt
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_http_request(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                let resp = match n {
                    0 => "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 9\r\nConnection: close\r\n\r\nrate_lim!".to_string(),
                    1 => "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 10\r\nConnection: close\r\n\r\noverloaded".to_string(),
                    _ => format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_sse.len(),
                        ok_sse
                    ),
                };
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        let resp = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .expect("should recover after 429 and 503");
        assert_eq!(attempts.load(Ordering::SeqCst), 3);
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));
        srv.abort();
    }

    // 2) HTTP 401 fails fast with 0 retries (1 attempt total)
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            read_http_request(&mut s).await;
            att_srv.fetch_add(1, Ordering::SeqCst);
            let _ = s
                .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 15\r\nConnection: close\r\n\r\ninvalid_api_key")
                .await;
        });
        let err = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "bad",
                make_wire(),
                |_| {},
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("401"), "unexpected err: {err}");
        assert_eq!(attempts.load(Ordering::SeqCst), 1, "401 must NOT retry");
        srv.abort();
    }

    // 3) Mid-stream drop AFTER visible text delta MUST NOT retry and MUST NOT double-emit deltas
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            read_http_request(&mut s).await;
            att_srv.fetch_add(1, Ordering::SeqCst);
            let partial = concat!(
                "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n",
            );
            // Send valid chunked start, flush partial delta, then drop socket without terminating `0\r\n\r\n`!
            let hdr = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n",
                partial.len(),
                partial
            );
            let _ = s.write_all(hdr.as_bytes()).await;
            let _ = s.flush().await;
            tokio::time::sleep(Duration::from_millis(20)).await;
            drop(s);
        });
        let mut seen = Vec::new();
        let res = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |d| {
                    if let LlmStreamDelta::TextDelta(b) = d {
                        seen.push(String::from_utf8_lossy(&b).into_owned());
                    }
                },
            )
            .await;
        assert!(res.is_err(), "truncated chunked stream must return Err");
        assert_eq!(attempts.load(Ordering::SeqCst), 1, "must NOT retry after visible delta");
        assert_eq!(seen, vec!["partial"], "delta must be emitted exactly once");
        srv.abort();
    }

    // 4) SSE idle timeout before any delta retries and succeeds on attempt 2
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_http_request(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    // Send headers then stall longer than 200ms idle timeout
                    let _ = s
                        .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
                        .await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(450)).await;
                } else {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_sse.len(),
                        ok_sse
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                }
            }
        });
        let resp = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .expect("should recover from pre-delta SSE idle timeout");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));
        srv.abort();
    }

    // 5) HTTP 200 SSE `event: error` (overloaded_error) retries before delta; invalid_request_error fails fast
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_http_request(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                let body = match n {
                    0 => "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}\n\n",
                    1 => ok_sse,
                    _ => "event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"bad field\"}}\n\n",
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        let resp = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .expect("overloaded_error before delta should retry and succeed");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));

        let err = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .unwrap_err();
        assert!(err.to_string().contains("invalid_request_error"), "unexpected err: {err}");
        assert_eq!(attempts.load(Ordering::SeqCst), 3, "invalid_request_error must NOT retry");
        srv.abort();
    }

    // 6) HTTP 429 honors Retry-After header and retries up to 5 times (succeeding on 5th attempt)
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..5 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_http_request(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                let resp = if n == 0 {
                    "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0.25\r\nContent-Length: 9\r\nConnection: close\r\n\r\nrate_lim!".to_string()
                } else if n < 4 {
                    "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 9\r\nConnection: close\r\n\r\nrate_lim!".to_string()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_sse.len(),
                        ok_sse
                    )
                };
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        let t0 = std::time::Instant::now();
        let resp = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .expect("should recover across 4 consecutive 429s with Retry-After");
        let elapsed = t0.elapsed();
        assert_eq!(attempts.load(Ordering::SeqCst), 5);
        assert!(
            elapsed >= Duration::from_millis(200),
            "expected Retry-After delay >= 200ms, got {elapsed:?}"
        );
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));
        srv.abort();
    }
}

#[tokio::test]
async fn http_provider_client_buffered_retries_midstream_drop_and_empty_stream() {
    use oka_ai::{CanonicalEntry, CanonicalRole, HttpProviderClient, ProviderApi, WirePrefixCache};
    use oka_store::{ConversationId, EntryId};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn read_req(stream: &mut tokio::net::TcpStream) {
        let mut buf = vec![0u8; 4096];
        let mut acc = Vec::new();
        let mut content_len = 0usize;
        let mut header_end = None;
        loop {
            let n = stream.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            acc.extend_from_slice(&buf[..n]);
            if header_end.is_none() {
                if let Some(pos) = acc.windows(4).position(|w| w == b"\r\n\r\n") {
                    header_end = Some(pos + 4);
                    let hdr = String::from_utf8_lossy(&acc[..pos]);
                    for line in hdr.lines() {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
            }
            if let Some(he) = header_end {
                if acc.len() >= he + content_len {
                    break;
                }
            }
        }
    }

    let ok_sse = concat!(
        "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"recovered\"}}\n\n",
        "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":3}}\n\n",
    );

    let make_wire = || {
        let mut cache = WirePrefixCache::new();
        cache.assemble_request(
            ConversationId(778),
            ProviderApi::AnthropicMessages,
            "mock-model",
            "sys",
            &[],
            &[CanonicalEntry::text(EntryId(1), CanonicalRole::User, "ping")],
            None,
        )
    };

    let client = HttpProviderClient::with_retry_config(
        Duration::from_millis(200),
        Duration::from_millis(10),
    );

    // 1) stream_request_buffered retries mid-stream drop after partial delta and succeeds on attempt 2
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_req(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                if n == 0 {
                    let partial = concat!(
                        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\"}}\n\n",
                    );
                    let hdr = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{}\r\n",
                        partial.len(),
                        partial
                    );
                    let _ = s.write_all(hdr.as_bytes()).await;
                    let _ = s.flush().await;
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    drop(s);
                } else {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_sse.len(),
                        ok_sse
                    );
                    let _ = s.write_all(resp.as_bytes()).await;
                }
            }
        });
        let resp = client
            .stream_request_buffered(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
            )
            .await
            .expect("buffered stream should retry mid-stream drop");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));
        srv.abort();
    }

    // 2) stream_request retries empty HTTP 200 stream (0 deltas, 0 output tokens) and succeeds on attempt 2
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let att_srv = Arc::clone(&attempts);
        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut s, _) = listener.accept().await.unwrap();
                read_req(&mut s).await;
                let n = att_srv.fetch_add(1, Ordering::SeqCst);
                let resp = if n == 0 {
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        ok_sse.len(),
                        ok_sse
                    )
                };
                let _ = s.write_all(resp.as_bytes()).await;
            }
        });
        let resp = client
            .stream_request(
                ProviderApi::AnthropicMessages,
                &format!("http://{addr}/v1/messages"),
                "k",
                make_wire(),
                |_| {},
            )
            .await
            .expect("empty HTTP 200 stream should retry and succeed");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        assert!(resp.blocks.iter().any(|b| matches!(b, oka_ai::CanonicalBlock::Text(t) if t.as_ref() == b"recovered")));
        srv.abort();
    }
}

#[tokio::test]
async fn default_routing_uses_high_thinking_auto_web_search_and_single_orchestrator() {
    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"default-routing-test-secret-32by!");
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let _worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let ws_id = WorkspaceId::new_v7();
    let client = reqwest::Client::new();
    let routing: ModelRoutingConfig = client
        .get(format!("http://{addr}/v1/models/routing"))
        .header("x-oka-workspace", ws_id.to_string())
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(routing.thinking_level, ThinkingLevelConfig::High);
    assert_eq!(routing.web_search, WebSearchMode::Auto);
    assert_eq!(routing.effective_planner(), routing.effective_executor());
    assert!(!routing.is_split_orchestrator());

    // Legacy payloads omitting planner/executor/thinkingLevel/webSearch default cleanly
    let legacy: ModelRoutingConfig = serde_json::from_str(
        r#"{"primary":{"providerId":"faux","modelId":"faux-1"},"fast":{"providerId":"x","modelId":"y"},"fallbacks":[]}"#,
    )
    .unwrap();
    assert_eq!(legacy.thinking_level, ThinkingLevelConfig::High);
    assert_eq!(legacy.web_search, WebSearchMode::Auto);
    assert_eq!(legacy.effective_planner(), legacy.effective_executor());

    server.abort();
}

#[tokio::test]
async fn split_orchestrator_routes_planner_and_executor_to_distinct_servers() {
    use axum::{
        body::Bytes as AxumBytes,
        extract::State as AxumState,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::post,
        Router,
    };
    use std::sync::Mutex;

    let planner_hits: Arc<Mutex<Vec<(Option<String>, serde_json::Value)>>> =
        Arc::new(Mutex::new(Vec::new()));
    let executor_hits: Arc<Mutex<Vec<(Option<String>, serde_json::Value)>>> =
        Arc::new(Mutex::new(Vec::new()));

    let p_state = Arc::clone(&planner_hits);
    let planner_app = Router::new()
        .route(
            "/chat/completions",
            post(
                |AxumState(hits): AxumState<Arc<Mutex<Vec<(Option<String>, serde_json::Value)>>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let auth = headers
                        .get("authorization")
                        .and_then(|x| x.to_str().ok())
                        .map(String::from);
                    hits.lock().unwrap().push((auth, v));
                    let sse = concat!(
                        "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_orch_1\",\"type\":\"function\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\\\"note.txt\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                        "data: [DONE]\n\n",
                    );
                    (StatusCode::OK, [("content-type", "text/event-stream")], sse).into_response()
                },
            ),
        )
        .with_state(p_state);

    let e_state = Arc::clone(&executor_hits);
    let executor_app = Router::new()
        .route(
            "/chat/completions",
            post(
                |AxumState(hits): AxumState<Arc<Mutex<Vec<(Option<String>, serde_json::Value)>>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let auth = headers
                        .get("authorization")
                        .and_then(|x| x.to_str().ok())
                        .map(String::from);
                    hits.lock().unwrap().push((auth, v));
                    let sse = concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"ORCH_OK=777\"},\"finish_reason\":\"stop\"}]}\n\n",
                        "data: [DONE]\n\n",
                    );
                    (StatusCode::OK, [("content-type", "text/event-stream")], sse).into_response()
                },
            ),
        )
        .with_state(e_state);

    let pl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let p_addr = pl.local_addr().unwrap();
    let p_srv = tokio::spawn(async move {
        let _ = axum::serve(pl, planner_app).await;
    });

    let el = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let e_addr = el.local_addr().unwrap();
    let e_srv = tokio::spawn(async move {
        let _ = axum::serve(el, executor_app).await;
    });

    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"split-orchestrator-test-secret!!");
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let _worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let ws_id = WorkspaceId::new_v7();
    let tenant = pool.get_or_open_tenant(ws_id).await.unwrap();
    std::fs::write(tenant.workspace_dir.join("note.txt"), "ORCH_DATA=777").unwrap();

    {
        let mut dom = tenant.domain.write().await;
        dom.providers.push(ModelProviderConfig {
            id: "planner-prov".into(),
            name: "Planner".into(),
            api: "openai-completions".into(),
            base_url: format!("http://{p_addr}"),
            has_key: true,
            enabled: true,
            models: vec![ModelOption {
                id: "planner-model".into(),
                label: "Planner Model".into(),
                context_window: 128_000,
                supports_vision: false,
            }],
        });
        dom.providers.push(ModelProviderConfig {
            id: "executor-prov".into(),
            name: "Executor".into(),
            api: "openai-completions".into(),
            base_url: format!("http://{e_addr}"),
            has_key: true,
            enabled: true,
            models: vec![ModelOption {
                id: "executor-model".into(),
                label: "Executor Model".into(),
                context_window: 128_000,
                supports_vision: false,
            }],
        });
        dom.provider_keys
            .insert("planner-prov".into(), "planner-secret".into());
        dom.provider_keys
            .insert("executor-prov".into(), "executor-secret".into());
    }

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    let put_r = client
        .put(format!("{base}/v1/models/routing"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&ModelRoutingConfig {
            primary: ModelRef {
                provider_id: "planner-prov".into(),
                model_id: "planner-model".into(),
            },
            planner: Some(ModelRef {
                provider_id: "planner-prov".into(),
                model_id: "planner-model".into(),
            }),
            executor: Some(ModelRef {
                provider_id: "executor-prov".into(),
                model_id: "executor-model".into(),
            }),
            thinking_level: ThinkingLevelConfig::High,
            web_search: WebSearchMode::Auto,
        })
        .send()
        .await
        .unwrap();
    assert_eq!(put_r.status(), 200);

    client
        .post(format!("{base}/v1/chat/send"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&serde_json::json!({ "text": "Read note.txt" }))
        .send()
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let snap: serde_json::Value = client
            .get(format!("{base}/v1/chat/snapshot"))
            .header("x-oka-workspace", ws_id.to_string())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let text = snap.to_string();
        if text.contains("ORCH_OK=777") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "split orchestrator timed out: {text}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    let ph = planner_hits.lock().unwrap();
    let eh = executor_hits.lock().unwrap();
    assert_eq!(ph.len(), 1, "turn 1 (user prompt) must hit planner");
    assert_eq!(ph[0].0.as_deref(), Some("Bearer planner-secret"));
    assert_eq!(ph[0].1["model"], "planner-model");
    assert_eq!(eh.len(), 1, "turn 2 (healthy tool result) must hit executor");
    assert_eq!(eh[0].0.as_deref(), Some("Bearer executor-secret"));
    assert_eq!(eh[0].1["model"], "executor-model");

    server.abort();
    p_srv.abort();
    e_srv.abort();
}

#[tokio::test]
async fn deepseek_web_search_reuses_byok_key_even_when_sandbox_denies_network() {
    use axum::{
        body::Bytes as AxumBytes,
        extract::State as AxumState,
        http::{HeaderMap, StatusCode},
        response::IntoResponse,
        routing::post,
        Router,
    };
    use std::sync::Mutex;

    #[derive(Default)]
    struct MockDsState {
        chat_reqs: Vec<(Option<String>, serde_json::Value)>,
        search_reqs: Vec<(Option<String>, serde_json::Value)>,
        fetch_reqs: Vec<(Option<String>, serde_json::Value)>,
    }

    let ds_state = Arc::new(Mutex::new(MockDsState::default()));
    let ds_app = Router::new()
        .route(
            "/v1/chat/completions",
            post(
                |AxumState(st): AxumState<Arc<Mutex<MockDsState>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let auth = headers
                        .get("authorization")
                        .and_then(|x| x.to_str().ok())
                        .map(String::from);
                    let turn = {
                        let mut g = st.lock().unwrap();
                        let idx = g.chat_reqs.len();
                        g.chat_reqs.push((auth, v));
                        idx
                    };
                    let sse = if turn == 0 {
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Searching docs\",\"tool_calls\":[{\"index\":0,\"id\":\"call_ws_1\",\"type\":\"function\",\"function\":{\"name\":\"web_search\",\"arguments\":\"{\\\"query\\\":\\\"rust durable\\\",\\\"count\\\":3}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                    } else if turn == 1 {
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"Fetching page\",\"tool_calls\":[{\"index\":0,\"id\":\"call_wf_1\",\"type\":\"function\",\"function\":{\"name\":\"web_fetch\",\"arguments\":\"{\\\"url\\\":\\\"https://example.com/ds\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                    } else {
                        concat!(
                            "data: {\"choices\":[{\"delta\":{\"content\":\"DS_SEARCH_OK=999\"},\"finish_reason\":\"stop\"}]}\n\n",
                            "data: [DONE]\n\n",
                        )
                    };
                    (StatusCode::OK, [("content-type", "text/event-stream")], sse).into_response()
                },
            ),
        )
        .route(
            "/v1/tools/search",
            post(
                |AxumState(st): AxumState<Arc<Mutex<MockDsState>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let auth = headers
                        .get("authorization")
                        .and_then(|x| x.to_str().ok())
                        .map(String::from);
                    st.lock().unwrap().search_reqs.push((auth, v));
                    (
                        StatusCode::OK,
                        [("content-type", "application/json")],
                        r#"{"results":[{"title":"Rust Durable","url":"https://example.com/ds","snippet":"ok"}]}"#,
                    )
                        .into_response()
                },
            ),
        )
        .route(
            "/v1/tools/fetch",
            post(
                |AxumState(st): AxumState<Arc<Mutex<MockDsState>>>,
                 headers: HeaderMap,
                 body: AxumBytes| async move {
                    let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    let auth = headers
                        .get("authorization")
                        .and_then(|x| x.to_str().ok())
                        .map(String::from);
                    st.lock().unwrap().fetch_reqs.push((auth, v));
                    (
                        StatusCode::OK,
                        [("content-type", "application/json")],
                        r#"{"title":"Rust Durable","content":"fetched page body"}"#,
                    )
                        .into_response()
                },
            ),
        )
        .with_state(Arc::clone(&ds_state));

    let dl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let d_addr = dl.local_addr().unwrap();
    let d_srv = tokio::spawn(async move {
        let _ = axum::serve(dl, ds_app).await;
    });

    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"deepseek-tools-api-test-secret!!");
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let _worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let ws_id = WorkspaceId::new_v7();
    let tenant = pool.get_or_open_tenant(ws_id).await.unwrap();
    assert!(tenant.domain.read().await.sandbox.deny_network, "default deny_network must stay true");

    {
        let mut dom = tenant.domain.write().await;
        dom.providers.push(ModelProviderConfig {
            id: "deepseek".into(),
            name: "DeepSeek".into(),
            api: "openai-completions".into(),
            base_url: format!("http://{d_addr}/v1"),
            has_key: true,
            enabled: true,
            models: vec![ModelOption {
                id: "deepseek-chat".into(),
                label: "DeepSeek Chat".into(),
                context_window: 128_000,
                supports_vision: false,
            }],
        });
        dom.provider_keys
            .insert("deepseek".into(), "ds-byok-key-xyz".into());
    }

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();
    let put_r = client
        .put(format!("{base}/v1/models/routing"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "deepseek".into(),
            model_id: "deepseek-chat".into(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_r.status(), 200);

    client
        .post(format!("{base}/v1/chat/send"))
        .header("x-oka-workspace", ws_id.to_string())
        .json(&serde_json::json!({ "text": "Search and fetch rust durable" }))
        .send()
        .await
        .unwrap();

    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let snap: serde_json::Value = client
            .get(format!("{base}/v1/chat/snapshot"))
            .header("x-oka-workspace", ws_id.to_string())
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let text = snap.to_string();
        if text.contains("DS_SEARCH_OK=999") {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "deepseek web_search test timed out: {text}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }

    let st = ds_state.lock().unwrap();
    assert_eq!(st.chat_reqs.len(), 3);
    // Verify high thinking effort + no mixed deepseek_web_search server tool with custom tools
    assert_eq!(st.chat_reqs[0].1["thinking"]["type"], "enabled");
    assert_eq!(st.chat_reqs[0].1["reasoning_effort"], "high");
    let tool_names: Vec<&str> = st.chat_reqs[0].1["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"web_search"));
    assert!(tool_names.contains(&"web_fetch"));
    assert!(!tool_names.contains(&"deepseek_web_search"));
    // Verify reasoning_content echoed on assistant tool-call turn
    let turn1_msgs = st.chat_reqs[1].1["messages"].as_array().unwrap();
    assert!(turn1_msgs.iter().any(|m| m["role"] == "assistant" && m["reasoning_content"] == "Searching docs"));
    // Verify standalone /v1/tools/search & /v1/tools/fetch reused exact BYOK key despite deny_network=true
    assert_eq!(st.search_reqs.len(), 1);
    assert_eq!(st.search_reqs[0].0.as_deref(), Some("Bearer ds-byok-key-xyz"));
    assert_eq!(st.search_reqs[0].1["query"], "rust durable");
    assert_eq!(st.search_reqs[0].1["count"], 3);
    assert_eq!(st.search_reqs[0].1["need_content"], true);
    assert_eq!(st.fetch_reqs.len(), 1);
    assert_eq!(st.fetch_reqs[0].0.as_deref(), Some("Bearer ds-byok-key-xyz"));
    assert_eq!(st.fetch_reqs[0].1["url"], "https://example.com/ds");

    server.abort();
    d_srv.abort();
}
