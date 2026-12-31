use std::{sync::Arc, time::Duration};

use axum::{
    body::Bytes as AxumBytes,
    extract::State as AxumState,
    http::{HeaderMap, StatusCode as AxumStatus},
    response::IntoResponse,
    routing::{get, post},
    Router,
};
use chrono::TimeZone;
use oka_protocol::*;
use oka_server::{
    build_router, compute_next_run_at_tz, is_windows_app_exec_alias, now_ms, probe_python,
    run_due_schedules, spawn_effect_worker, CspConfig, EmbedTokenSigner, HostPool, TenantQuota,
    DEFAULT_LOCAL_WORKSPACE_ID, MAX_UPLOAD_BYTES,
};
use reqwest::StatusCode;
use tempfile::tempdir;

async fn spawn_local_server(
    data_dir: &std::path::Path,
) -> (
    String,
    Arc<HostPool>,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    let signer = EmbedTokenSigner::from_secret(b"milestone2-local-test-secret-32b");
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        data_dir.to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), pool, srv, worker)
}

async fn shutdown_pool(
    pool: Arc<HostPool>,
    srv: tokio::task::JoinHandle<()>,
    worker: tokio::task::JoinHandle<()>,
) {
    srv.abort();
    worker.abort();
    let _ = pool.evict_idle_tenants(now_ms() + 10_000_000, 0).await;
    let _ = pool.core.flush_and_evict_idle().await;
    tokio::time::sleep(Duration::from_millis(40)).await;
    drop(pool);
}

async fn upload_bytes(
    client: &reqwest::Client,
    base: &str,
    ws: Option<&str>,
    filename: &str,
    mime: &str,
    bytes: Vec<u8>,
) -> reqwest::Response {
    let boundary = "----okaTestBoundary7f9a3e2c";
    let header = format!(
        "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n"
    );
    let footer = format!("\r\n--{boundary}--\r\n");
    let mut body = Vec::with_capacity(header.len() + bytes.len() + footer.len());
    body.extend_from_slice(header.as_bytes());
    body.extend_from_slice(&bytes);
    body.extend_from_slice(footer.as_bytes());
    let mut req = client
        .post(format!("{base}/v1/uploads"))
        .header("content-type", format!("multipart/form-data; boundary={boundary}"))
        .body(body);
    if let Some(w) = ws {
        req = req.header("x-oka-workspace", w);
    }
    req.send().await.unwrap()
}

async fn collect_sse_events_for(
    url: &str,
    ws: &str,
    duration: Duration,
) -> Vec<ServerEvent> {
    let client = reqwest::Client::new();
    let mut resp = client
        .get(url)
        .header("x-oka-workspace", ws)
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    let mut buf = String::new();
    let mut events = Vec::new();
    let deadline = tokio::time::Instant::now() + duration;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            break;
        }
        match tokio::time::timeout(rem, resp.chunk()).await {
            Ok(Ok(Some(chunk))) => {
                buf.push_str(&String::from_utf8_lossy(&chunk));
                while let Some(pos) = buf.find("\n\n").or_else(|| buf.find("\r\n\r\n")) {
                    let frame = buf[..pos].to_string();
                    let drain_len = if buf[pos..].starts_with("\r\n\r\n") { pos + 4 } else { pos + 2 };
                    buf.drain(..drain_len);
                    for line in frame.lines() {
                        if let Some(data) = line.strip_prefix("data:").or_else(|| line.strip_prefix("data: ")) {
                            let trimmed = data.trim();
                            if let Ok(ev) = serde_json::from_str::<ServerEvent>(trimmed) {
                                events.push(ev);
                            }
                        }
                    }
                }
            }
            _ => break,
        }
    }
    events
}

async fn wait_for_task_done(
    client: &reqwest::Client,
    base: &str,
    ws: Option<&str>,
    task_id: &str,
    target_states: &[TaskState],
) -> TaskSummary {
    for _ in 0..80 {
        let mut req = client.get(format!("{base}/v1/tasks"));
        if let Some(w) = ws {
            req = req.header("x-oka-workspace", w);
        }
        let tasks: Vec<TaskSummary> = req.send().await.unwrap().json().await.unwrap();
        if let Some(t) = tasks.into_iter().find(|t| t.task_id == task_id) {
            if target_states.contains(&t.state) {
                return t;
            }
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for task {task_id}");
}

#[tokio::test]
async fn cold_restart_persists_full_workspace_domain_across_hostpool_reopen() {
    let dir = tempdir().unwrap();
    let ws = DEFAULT_LOCAL_WORKSPACE_ID.to_string();
    let client = reqwest::Client::new();

    let (custom_thread_id, staged_id, user_msg_id, todo_id, sched_id, snap_id);
    // Boot 1: mutate every persisted workspace entity
    {
        let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;

        // Settings & profile
        let prof: UserProfile = client
            .patch(format!("{base}/v1/profile"))
            .json(&serde_json::json!({ "userName": "Alice", "assistantName": "OkaPro", "communicationStyle": "direct" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(prof.user_name, "Alice");

        let _: CompactionConfig = client
            .put(format!("{base}/v1/models/compaction"))
            .json(&CompactionConfig { auto_compact_percent: 72, keep_recent_turns: 9 })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let _: SandboxPolicy = client
            .put(format!("{base}/v1/sandbox/policy"))
            .json(&SandboxPolicy {
                backend: "restricted".into(),
                deny_network: true,
                auto_snapshot_before_write: false,
                approval_mode: "always".into(),
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let _: TriagePolicy = client
            .put(format!("{base}/v1/triage/policy"))
            .json(&TriagePolicy { drop_self_origin: false, dedupe_window_sec: 90, thread_key_passthrough: false })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        let toggled_ch: ChannelView = client
            .post(format!("{base}/v1/channels/web/toggle"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!toggled_ch.enabled);

        let toggled_sk: SkillView = client
            .post(format!("{base}/v1/skills/workspace-search/toggle"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!toggled_sk.enabled);

        // Memory write & snapshot
        let mem_resp = client
            .put(format!("{base}/v1/memory/docs/rules/style.md"))
            .json(&serde_json::json!({ "content": "# Style\nAlways respond clearly." }))
            .send()
            .await
            .unwrap();
        assert_eq!(mem_resp.status(), StatusCode::OK);
        let refl_resp: MemoryReflectionResult = client
            .post(format!("{base}/v1/memory/reflect"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(!refl_resp.run_id.is_empty());

        // Create & pin thread
        let thr: ChatThread = client
            .post(format!("{base}/v1/threads"))
            .json(&serde_json::json!({ "title": "季度数据分析" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        custom_thread_id = thr.id.clone();

        let pinned_thr: ChatThread = client
            .patch(format!("{base}/v1/threads/{custom_thread_id}"))
            .json(&serde_json::json!({ "pinned": true }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(pinned_thr.pinned);

        // Upload staged file and attach it to a thread message with idempotencyKey
        let upl_resp = upload_bytes(
            &client,
            &base,
            None,
            "渠道明细.txt",
            "text/plain",
            b"channel=search conversions=68".to_vec(),
        )
        .await;
        assert_eq!(upl_resp.status(), StatusCode::OK);
        let receipt: UploadReceipt = upl_resp.json().await.unwrap();
        staged_id = receipt.id.clone();
        assert_eq!(receipt.status, "staged");

        let send_resp: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({
                "threadId": custom_thread_id,
                "text": "请保存这条分析记录",
                "attachments": [receipt],
                "idempotencyKey": "idem-restart-1",
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(send_resp.action, "started");
        user_msg_id = send_resp.message_id.clone();
        let task_id = send_resp.task_id.clone().unwrap();
        wait_for_task_done(&client, &base, None, &task_id, &[TaskState::Done]).await;

        // Add user reaction
        let react_resp: ReactionUpdateResponse = client
            .put(format!("{base}/v1/messages/{user_msg_id}/reactions/me"))
            .json(&serde_json::json!({ "emoji": "📌", "active": true }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(react_resp.reaction_version, 1);

        // Publish an artifact directly into workspace & DB via tenant helper
        let tenant = pool.get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID).await.unwrap();
        let art = Artifact {
            id: "art_restart_1".into(),
            task_id: task_id.clone(),
            task_title: "测试产出".into(),
            kind: ArtifactKind::File,
            title: "复盘报告.txt".into(),
            rel_path: "复盘报告.txt".into(),
            mime: "text/plain".into(),
            size: 15,
            preview_mode: ArtifactPreviewMode::Text,
            download_url: "/v1/artifacts/art_restart_1/download".into(),
            thumbnail_url: None,
            page_count: None,
            snapshot_id: None,
            thread_id: Some(custom_thread_id.clone()),
            message_id: None,
            created_at: now_ms(),
        };
        std::fs::write(tenant.artifact_file_path(&art.id), b"PersistedBody42").unwrap();
        let art_db = art.clone();
        pool.tenant_tx(&tenant, move |tx, _, _| {
            oka_server::workspace_db::save_artifact(tx, &art_db)
        })
        .await
        .unwrap();
        tenant.domain.write().await.artifacts.push(art);

        // Todo + done
        let todo: TodoItem = client
            .post(format!("{base}/v1/todos"))
            .json(&serde_json::json!({ "title": "提交周报", "category": "ops" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        todo_id = todo.id.clone();
        let done_todo: TodoItem = client
            .patch(format!("{base}/v1/todos/{todo_id}"))
            .json(&serde_json::json!({ "status": "done" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(done_todo.completed_at.is_some());

        // Schedule + due firing -> persisted schedule_run
        let sched: Schedule = client
            .post(format!("{base}/v1/schedules"))
            .json(&serde_json::json!({
                "title": "日报提醒",
                "prompt": "生成今日简报",
                "kind": "once",
                "expression": (now_ms() - 5000).to_string(),
                "timezone": "Asia/Shanghai",
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        sched_id = sched.id.clone();
        let fired = run_due_schedules(&pool, &tenant, now_ms()).await;
        assert_eq!(fired, 1);

        // Read snapshot ID count for memory read-only verification
        snap_id = {
            let mem = tenant.memory.lock().unwrap();
            mem.list_snapshots().len()
        };
        let _ = snap_id;

        shutdown_pool(pool, srv, worker).await;
    }

    // Boot 2: Cold restart from same data_dir
    {
        let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;

        let prof: UserProfile = client.get(format!("{base}/v1/profile")).send().await.unwrap().json().await.unwrap();
        assert_eq!(prof.user_name, "Alice");
        assert_eq!(prof.assistant_name, "OkaPro");

        let comp: CompactionConfig = client.get(format!("{base}/v1/models/compaction")).send().await.unwrap().json().await.unwrap();
        assert_eq!(comp.auto_compact_percent, 72);
        assert_eq!(comp.keep_recent_turns, 9);

        let sb: SandboxPolicy = client.get(format!("{base}/v1/sandbox/policy")).send().await.unwrap().json().await.unwrap();
        assert_eq!(sb.backend, "restricted");
        let tr: TriagePolicy = client.get(format!("{base}/v1/triage/policy")).send().await.unwrap().json().await.unwrap();
        assert_eq!(tr.dedupe_window_sec, 90);

        let chs: Vec<ChannelView> = client.get(format!("{base}/v1/channels")).send().await.unwrap().json().await.unwrap();
        assert!(!chs.iter().find(|c| c.id == "web").unwrap().enabled);
        let sks: Vec<SkillView> = client.get(format!("{base}/v1/skills")).send().await.unwrap().json().await.unwrap();
        assert!(!sks.iter().find(|s| s.id == "workspace-search").unwrap().enabled);

        let mem_doc: MemoryDocDetail = client
            .get(format!("{base}/v1/memory/docs/rules/style.md"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(mem_doc.content.contains("Always respond clearly"));

        let thrs: ThreadsListResponse = client.get(format!("{base}/v1/threads")).send().await.unwrap().json().await.unwrap();
        assert!(thrs.items.iter().any(|t| t.id == "main"));
        let restored_thr = thrs.items.iter().find(|t| t.id == custom_thread_id).unwrap();
        assert_eq!(restored_thr.title, "季度数据分析");
        assert!(restored_thr.pinned);

        let snap: ChatSnapshotResponse = client
            .get(format!("{base}/v1/chat/snapshot?threadId={custom_thread_id}"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let restored_user = snap.messages.iter().find(|m| m.id == user_msg_id).unwrap();
        assert_eq!(restored_user.reaction_version, Some(1));
        assert!(restored_user.reactions.iter().any(|r| r.emoji == "📌" && r.reacted_by_me));
        assert!(snap.messages.iter().any(|m| m.reply_to_id.as_deref() == Some(&user_msg_id)));

        // Uploaded bytes survive on disk + committed status
        let dl_upl = client
            .get(format!("{base}/v1/uploads/{staged_id}"))
            .header("x-oka-workspace", &ws)
            .send()
            .await
            .unwrap();
        assert_eq!(dl_upl.status(), StatusCode::OK);
        assert_eq!(dl_upl.text().await.unwrap(), "channel=search conversions=68");

        // Artifact metadata + bytes survive restart
        let arts: Vec<Artifact> = client.get(format!("{base}/v1/artifacts")).send().await.unwrap().json().await.unwrap();
        assert!(arts.iter().any(|a| a.id == "art_restart_1"));
        let art_dl = client.get(format!("{base}/v1/artifacts/art_restart_1/download")).send().await.unwrap();
        assert_eq!(art_dl.text().await.unwrap(), "PersistedBody42");

        // Todo & schedule_runs survive restart
        let todos: Vec<TodoItem> = client.get(format!("{base}/v1/todos")).send().await.unwrap().json().await.unwrap();
        assert!(todos.iter().any(|t| t.id == todo_id && t.status == TodoStatus::Done && t.completed_at.is_some()));

        let runs: Vec<ScheduleRunRecord> = client
            .get(format!("{base}/v1/schedules/{sched_id}/runs"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(runs.len(), 1);

        // Idempotency key survives cold restart
        let dup: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({
                "threadId": custom_thread_id,
                "text": "请保存这条分析记录",
                "attachments": [{ "id": staged_id, "name": "渠道明细.txt", "mime": "text/plain", "size": 29 }],
                "idempotencyKey": "idem-restart-1",
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(dup.action, "duplicate");
        assert_eq!(dup.message_id, user_msg_id);

        shutdown_pool(pool, srv, worker).await;
    }
}

#[tokio::test]
async fn upload_lifecycle_50mib_limit_rfc5987_nosniff_cross_tenant_404_and_stale_sweep() {
    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    // 1. Upload with CJK filename & XSS-prone text/html MIME -> staged, safe mime & nosniff & RFC 5987
    let resp = upload_bytes(
        &client,
        &base,
        Some("ws-alpha"),
        "渠道报表 (2026).html",
        "text/html",
        b"<h1>hello</h1>".to_vec(),
    )
    .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let rec: UploadReceipt = resp.json().await.unwrap();
    assert_eq!(rec.status, "staged");
    assert_eq!(rec.url.as_deref(), Some(format!("/v1/uploads/{}", rec.id).as_str()));

    let get_resp = client
        .get(format!("{base}/v1/uploads/{}", rec.id))
        .header("x-oka-workspace", "ws-alpha")
        .send()
        .await
        .unwrap();
    assert_eq!(get_resp.status(), StatusCode::OK);
    assert_eq!(
        get_resp.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()),
        Some("nosniff")
    );
    assert_eq!(
        get_resp.headers().get("content-type").and_then(|v| v.to_str().ok()),
        Some("application/octet-stream")
    );
    let disp = get_resp
        .headers()
        .get("content-disposition")
        .and_then(|v| v.to_str().ok())
        .unwrap()
        .to_string();
    assert!(disp.starts_with("attachment; "), "unexpected disposition: {disp}");
    assert!(disp.contains("filename*=UTF-8''"), "missing RFC 5987 filename*: {disp}");
    assert_eq!(get_resp.bytes().await.unwrap().as_ref(), b"<h1>hello</h1>");

    // 2. Cross-tenant GET returns 404
    let xtenant = client
        .get(format!("{base}/v1/uploads/{}", rec.id))
        .header("x-oka-workspace", "ws-beta")
        .send()
        .await
        .unwrap();
    assert_eq!(xtenant.status(), StatusCode::NOT_FOUND);

    // 3. Staged DELETE succeeds -> subsequent GET returns 404
    let del_ok = client
        .delete(format!("{base}/v1/uploads/{}", rec.id))
        .header("x-oka-workspace", "ws-alpha")
        .send()
        .await
        .unwrap();
    assert_eq!(del_ok.status(), StatusCode::OK);
    let after_del = client
        .get(format!("{base}/v1/uploads/{}", rec.id))
        .header("x-oka-workspace", "ws-alpha")
        .send()
        .await
        .unwrap();
    assert_eq!(after_del.status(), StatusCode::NOT_FOUND);

    // 4. Exact 50 MiB upload succeeds, 50 MiB + 1 byte returns 413 Payload Too Large!
    let exact_50_mib = vec![b'A'; MAX_UPLOAD_BYTES];
    let ok_50 = upload_bytes(
        &client,
        &base,
        Some("ws-alpha"),
        "fifty.bin",
        "application/octet-stream",
        exact_50_mib,
    )
    .await;
    assert_eq!(ok_50.status(), StatusCode::OK);
    let rec_50: UploadReceipt = ok_50.json().await.unwrap();
    assert_eq!(rec_50.size, MAX_UPLOAD_BYTES as u64);

    let over_50_mib = vec![b'B'; MAX_UPLOAD_BYTES + 1];
    let reject_50 = upload_bytes(
        &client,
        &base,
        Some("ws-alpha"),
        "over.bin",
        "application/octet-stream",
        over_50_mib,
    )
    .await;
    assert_eq!(reject_50.status(), StatusCode::PAYLOAD_TOO_LARGE);

    // 5. Commit upload to message -> DELETE must return 409 Conflict
    let staged_commit: UploadReceipt = upload_bytes(
        &client,
        &base,
        Some("ws-alpha"),
        "attached.txt",
        "text/plain",
        b"important".to_vec(),
    )
    .await
    .json()
    .await
    .unwrap();
    let send_res: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .header("x-oka-workspace", "ws-alpha")
        .json(&serde_json::json!({
            "text": "process attached file",
            "attachments": [staged_commit],
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, Some("ws-alpha"), &send_res.task_id.unwrap(), &[TaskState::Done]).await;

    let del_committed = client
        .delete(format!("{base}/v1/uploads/{}", staged_commit.id))
        .header("x-oka-workspace", "ws-alpha")
        .send()
        .await
        .unwrap();
    assert_eq!(del_committed.status(), StatusCode::CONFLICT);

    // 6. Stale unattached upload (>24h) sweep cleans DB + disk while leaving attached upload intact
    let tenant_ws = {
        let tenants = pool.loaded_tenants().await;
        tenants.into_iter().find(|t| std::fs::read(t.upload_file_path(&rec_50.id)).is_ok()).unwrap()
    };
    let future_ts = now_ms() + 25 * 3600 * 1000;
    let swept = pool.sweep_stale_uploads(&tenant_ws, future_ts).await;
    assert!(swept >= 1, "expected 50MiB staged upload to be swept after 24h");
    assert!(!tenant_ws.upload_file_path(&rec_50.id).exists());
    assert!(tenant_ws.upload_file_path(&staged_commit.id).exists());

    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn contract_fixes_toggles_memory_readonly_and_provider_connectivity() {
    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    // Seed an MCP server so we verify full McpServerView toggle contract
    {
        let tenant = pool.get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID).await.unwrap();
        let mcp = McpServerView {
            name: "postgres".into(),
            description: "Postgres MCP".into(),
            transport: "stdio".into(),
            enabled: false,
            connected: false,
            auto_approve_all: false,
            category: "database".into(),
            tools: Vec::new(),
        };
        let mut dom = tenant.domain.write().await;
        dom.mcp_servers.push(mcp);
        let list_db = dom.mcp_servers.clone();
        drop(dom);
        pool.tenant_tx(&tenant, move |tx, _, _| {
            oka_server::workspace_db::save_mcp_servers(tx, &list_db)
        })
        .await
        .unwrap();
    }

    // 1. Toggles return full view objects (not { ok, enabled })
    let mcp_view: McpServerView = client
        .post(format!("{base}/v1/mcp/servers/postgres/toggle"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(mcp_view.name, "postgres");
    assert!(mcp_view.enabled);

    let skill_view: SkillView = client
        .post(format!("{base}/v1/skills/workspace-search/toggle"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(skill_view.id, "workspace-search");
    assert!(!skill_view.enabled);

    let ws = DEFAULT_LOCAL_WORKSPACE_ID.to_string();
    let base_sse = base.clone();
    let ws_sse = ws.clone();
    let sse_task = tokio::spawn(async move {
        collect_sse_events_for(&format!("{base_sse}/v1/events"), &ws_sse, Duration::from_millis(500)).await
    });
    tokio::time::sleep(Duration::from_millis(40)).await;
    let chan_view: ChannelView = client
        .post(format!("{base}/v1/channels/web/toggle"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(chan_view.id, "web");
    assert!(!chan_view.enabled);
    let sse_evts = sse_task.await.unwrap();
    assert!(sse_evts.iter().any(|e| matches!(e, ServerEvent::SystemStatus { .. })));

    // 2. GET /v1/memory/snapshots is strictly read-only (never generates synthetic snapshots)
    let snaps_1: Vec<MemorySnapshot> = client
        .get(format!("{base}/v1/memory/snapshots"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let snaps_2: Vec<MemorySnapshot> = client
        .get(format!("{base}/v1/memory/snapshots"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(snaps_1, snaps_2);
    assert!(snaps_1.is_empty(), "empty workspace must not synthesize snapshots on GET");

    // 3. POST /v1/models/providers/{id}/test real connectivity probe
    let faux_res: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/faux/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(faux_res["ok"], true);

    // Mock upstream HTTP server (200 on valid key, 401 on bad key)
    let mock_http = Router::new().route(
        "/v1/models",
        get(|headers: HeaderMap| async move {
            let auth = headers.get("authorization").and_then(|v| v.to_str().ok()).unwrap_or("");
            if auth == "Bearer good-key" {
                (AxumStatus::OK, "{\"data\":[]}").into_response()
            } else {
                (AxumStatus::UNAUTHORIZED, "{\"error\":\"invalid key\"}").into_response()
            }
        }),
    );
    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_http).await;
    });

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "live-openai",
            "name": "Live OpenAI",
            "api": "openai-completions",
            "baseUrl": format!("http://{m_addr}/v1"),
            "apiKey": "good-key",
            "enabled": true,
            "models": [{ "id": "gpt-test", "label": "GPT Test", "contextWindow": 128000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    let good_probe: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/live-openai/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(good_probe["ok"], true);
    assert!(good_probe["latencyMs"].as_u64().is_some());

    // Bad key -> ok: false, status: 401
    client
        .put(format!("{base}/v1/models/providers/live-openai"))
        .json(&serde_json::json!({
            "id": "live-openai",
            "name": "Live OpenAI",
            "api": "openai-completions",
            "baseUrl": format!("http://{m_addr}/v1"),
            "apiKey": "bad-key",
            "enabled": true,
            "models": []
        }))
        .send()
        .await
        .unwrap();
    let bad_probe: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/live-openai/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bad_probe["ok"], false);
    assert_eq!(bad_probe["status"], 401);

    // Dead port -> ok: false with error message
    let dead_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let dead_port = dead_listener.local_addr().unwrap().port();
    drop(dead_listener);
    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "dead-provider",
            "name": "Dead",
            "api": "openai-completions",
            "baseUrl": format!("http://127.0.0.1:{dead_port}/v1"),
            "apiKey": "k",
            "enabled": true,
            "models": []
        }))
        .send()
        .await
        .unwrap();
    let dead_probe: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/dead-provider/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dead_probe["ok"], false);
    assert!(dead_probe["error"].as_str().is_some_and(|s| !s.is_empty()));

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn streaming_upsert_reply_to_id_idempotency_queue_context_injection_and_thread_stop() {
    use tokio::sync::Mutex;

    let captured_bodies: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let cap_c = Arc::clone(&captured_bodies);

    let mock_llm = Router::new()
        .route(
            "/v1/messages",
            post(move |AxumState(cap): AxumState<Arc<Mutex<Vec<serde_json::Value>>>>, body: AxumBytes| async move {
                let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let is_slow = body_contains(&parsed, "SLOW_STREAM_TURN");
                cap.lock().await.push(parsed);

                let (tx, rx) = tokio::sync::mpsc::channel::<Result<AxumBytes, std::io::Error>>(8);
                tokio::spawn(async move {
                    if is_slow {
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\nevent: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        ))).await;
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Part1 \"}}\n\n",
                        ))).await;
                        tokio::time::sleep(Duration::from_millis(280)).await;
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"LATE_AFTER_STOP\"}}\n\nevent: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":5}}\n\nevent: message_stop\ndata: {}\n\n",
                        ))).await;
                    } else {
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\nevent: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        ))).await;
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ChunkA \"}}\n\n",
                        ))).await;
                        tokio::time::sleep(Duration::from_millis(75)).await;
                        let _ = tx.send(Ok(AxumBytes::from_static(
                            b"event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"ChunkB\"}}\n\nevent: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":8}}\n\nevent: message_stop\ndata: {}\n\n",
                        ))).await;
                    }
                });
                (
                    AxumStatus::OK,
                    [("content-type", "text/event-stream")],
                    axum::body::Body::from_stream(tokio_stream::wrappers::ReceiverStream::new(rx)),
                )
                    .into_response()
            }),
        )
        .with_state(cap_c);

    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();
    let ws = DEFAULT_LOCAL_WORKSPACE_ID.to_string();

    // Configure Anthropic mock provider + routing
    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-stream",
            "name": "Anthropic Stream",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "k-stream",
            "enabled": true,
            "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "anth-stream".into(),
            model_id: "claude-test".into(),
        }))
        .send()
        .await
        .unwrap();

    // Create two threads
    let thr_a: ChatThread = client.post(format!("{base}/v1/threads")).json(&serde_json::json!({ "title": "Thread A" })).send().await.unwrap().json().await.unwrap();
    let thr_b: ChatThread = client.post(format!("{base}/v1/threads")).json(&serde_json::json!({ "title": "Thread B" })).send().await.unwrap().json().await.unwrap();

    // 1. Streaming MessageUpsert + replyToId + contextRefs + attachment summary
    let att_csv: UploadReceipt = upload_bytes(
        &client,
        &base,
        None,
        "metrics.csv",
        "text/csv",
        b"channel,clicks\nSearch,4200\nFeed,1900\n".to_vec(),
    )
    .await
    .json()
    .await
    .unwrap();

    let sse_handle = {
        let base_s = base.clone();
        let ws_s = ws.clone();
        tokio::spawn(async move {
            collect_sse_events_for(&format!("{base_s}/v1/events"), &ws_s, Duration::from_millis(900)).await
        })
    };
    tokio::time::sleep(Duration::from_millis(40)).await;

    let msg1: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_a.id,
            "text": "请分析 metrics.csv",
            "attachments": [att_csv],
            "idempotencyKey": "k-ctx-1",
            "contextRefs": [{
                "resourceType": "artifact",
                "resourceId": "art_prev_9",
                "version": 2,
                "sheetName": "Summary",
                "cellRange": "A1:D4",
                "excerpt": "Previous conversion rate was 5.2%"
            }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(msg1.action, "started");
    assert_eq!(msg1.thread_id.as_deref(), Some(thr_a.id.as_str()));
    let task1 = msg1.task_id.clone().unwrap();
    wait_for_task_done(&client, &base, None, &task1, &[TaskState::Done]).await;

    let events = sse_handle.await.unwrap();
    let streaming_seen = events.iter().any(|e| matches!(
        e,
        ServerEvent::MessageUpsert { message }
            if message.role == MessageRole::Assistant
                && message.status == MessageStatus::Streaming
                && message.reply_to_id.as_deref() == Some(msg1.message_id.as_str())
                && message.thread_id.as_deref() == Some(thr_a.id.as_str())
    ));
    let complete_seen = events.iter().any(|e| matches!(
        e,
        ServerEvent::MessageUpsert { message }
            if message.role == MessageRole::Assistant
                && message.status == MessageStatus::Complete
                && message.reply_to_id.as_deref() == Some(msg1.message_id.as_str())
    ));
    assert!(streaming_seen, "expected at least one Streaming MessageUpsert, events: {events:?}");
    assert!(complete_seen, "expected final Complete MessageUpsert");

    // Verify wire request contained attachment summary + workspace path + contextRefs
    let wire_reqs = captured_bodies.lock().await.clone();
    let user_wire = serde_json::to_string(&wire_reqs[0]["messages"]).unwrap();
    assert!(user_wire.contains("uploads/metrics.csv"), "wire missing workspace path: {user_wire}");
    assert!(user_wire.contains("4200"), "wire missing CSV content summary: {user_wire}");
    assert!(user_wire.contains("art_prev_9"), "wire missing contextRef id: {user_wire}");
    assert!(user_wire.contains("Previous conversion rate was 5.2%"), "wire missing excerpt");

    // 2. Idempotency replay & 409 conflict
    let dup: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_a.id,
            "text": "请分析 metrics.csv",
            "attachments": [{ "id": att_csv.id, "name": "metrics.csv", "mime": "text/csv", "size": att_csv.size }],
            "idempotencyKey": "k-ctx-1",
            "contextRefs": [{
                "resourceType": "artifact",
                "resourceId": "art_prev_9",
                "version": 2,
                "sheetName": "Summary",
                "cellRange": "A1:D4",
                "excerpt": "Previous conversion rate was 5.2%"
            }]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(dup.action, "duplicate");
    assert_eq!(dup.message_id, msg1.message_id);

    let conflict = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_a.id,
            "text": "DIFFERENT PAYLOAD",
            "idempotencyKey": "k-ctx-1"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(conflict.status(), StatusCode::CONFLICT);

    // 3. Quoted replyToId + queued follow-up persists user ChatMessage + isolated thread stop
    let slow_a: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_a.id,
            "text": "SLOW_STREAM_TURN on A",
            "replyToId": msg1.message_id
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(slow_a.action, "started");

    // While A is streaming slowly, queue a follow-up message on A -> verify persisted immediately!
    let queued_a: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_a.id,
            "text": "queued follow-up question",
            "mode": "queue",
            "targetTaskId": slow_a.task_id
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(queued_a.action, "queued");
    assert!(queued_a.inbox_id.is_some());

    // Start independent turn on Thread B
    let turn_b: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_b.id,
            "text": "Normal turn on B"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(turn_b.action, "started");

    // Stop ONLY Thread A while slow stream is mid-flight!
    tokio::time::sleep(Duration::from_millis(80)).await;
    let stop_resp = client
        .post(format!("{base}/v1/chat/stop"))
        .json(&serde_json::json!({ "threadId": thr_a.id }))
        .send()
        .await
        .unwrap();
    assert_eq!(stop_resp.status(), StatusCode::OK);

    // Wait past late delta arrival (280ms) & verify B finished normally
    wait_for_task_done(&client, &base, None, &turn_b.task_id.unwrap(), &[TaskState::Done]).await;
    tokio::time::sleep(Duration::from_millis(320)).await;

    let snap_a: ChatSnapshotResponse = client
        .get(format!("{base}/v1/chat/snapshot?threadId={}", thr_a.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(
        snap_a.messages.iter().any(|m| m.id == queued_a.message_id && m.role == MessageRole::User),
        "queued follow-up user message must be persisted immediately"
    );
    let stopped_reply = snap_a
        .messages
        .iter()
        .find(|m| m.reply_to_id.as_deref() == Some(slow_a.message_id.as_str()))
        .expect("stopped partial assistant reply should exist");
    assert_eq!(stopped_reply.status, MessageStatus::Stopped);
    let stopped_txt: String = stopped_reply
        .blocks
        .iter()
        .filter_map(|b| match b { MessageBlock::Text { markdown } => Some(markdown.as_str()), _ => None })
        .collect();
    assert!(
        !stopped_txt.contains("LATE_AFTER_STOP"),
        "late deltas after stop MUST NOT overwrite Stopped state: {stopped_txt}"
    );

    let snap_b: ChatSnapshotResponse = client
        .get(format!("{base}/v1/chat/snapshot?threadId={}", thr_b.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(snap_b.messages.iter().any(|m| m.role == MessageRole::Assistant && m.status == MessageStatus::Complete));

    // Also verify replyToId quote appeared on slow_a wire request
    let all_wires = captured_bodies.lock().await.clone();
    assert!(
        all_wires.iter().any(|w| serde_json::to_string(w).unwrap().contains("[Replying to message")),
        "expected replyToId quote in wire request"
    );

    // Empty body POST /v1/chat/stop remains accepted for backward compatibility
    let empty_stop = client.post(format!("{base}/v1/chat/stop")).send().await.unwrap();
    assert_eq!(empty_stop.status(), StatusCode::OK);

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

fn body_contains(v: &serde_json::Value, needle: &str) -> bool {
    serde_json::to_string(v).unwrap_or_default().contains(needle)
}

#[tokio::test]
async fn autonomous_agent_reactions_and_independent_user_reactions() {
    let turn_counter = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let tc = Arc::clone(&turn_counter);

    let mock_llm = Router::new()
        .route(
            "/v1/messages",
            post(move |AxumState(cnt): AxumState<Arc<std::sync::atomic::AtomicUsize>>| async move {
                let n = cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let sse = match n {
                    0 => concat!(
                        "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
                        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_react_1\",\"name\":\"react_message\"}}\n\n",
                        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"emoji\\\":\\\"👍🏽\\\"}\"}}\n\n",
                        "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":5}}\n\n",
                        "event: message_stop\ndata: {}\n\n"
                    ),
                    1 => concat!(
                        "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
                        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu_react_2\",\"name\":\"react_message\"}}\n\n",
                        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"emoji\\\":\\\"👀\\\"}\"}}\n\n",
                        "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":5}}\n\n",
                        "event: message_stop\ndata: {}\n\n"
                    ),
                    _ => concat!(
                        "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":10}}}\n\n",
                        "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                        "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"收到，我已记录。\"}}\n\n",
                        "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":6}}\n\n",
                        "event: message_stop\ndata: {}\n\n"
                    ),
                };
                (AxumStatus::OK, [("content-type", "text/event-stream")], sse).into_response()
            }),
        )
        .with_state(tc);

    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-react",
            "name": "React",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "k-react",
            "enabled": true,
            "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "anth-react".into(),
            model_id: "claude-test".into(),
        }))
        .send()
        .await
        .unwrap();

    let send_resp: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "text": "帮我盯一下这个问题" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let msg_id = send_resp.message_id.clone();
    wait_for_task_done(&client, &base, None, &send_resp.task_id.unwrap(), &[TaskState::Done]).await;

    let snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    let user_msg = snap.messages.iter().find(|m| m.id == msg_id).unwrap();
    // Agent replaced 👍🏽 with 👀 cleanly!
    assert_eq!(user_msg.reactions.len(), 1);
    assert_eq!(user_msg.reactions[0].emoji, "👀");
    assert_eq!(user_msg.reactions[0].count, 1);
    assert!(!user_msg.reactions[0].reacted_by_me, "reactedByMe must be false when only oka reacted");
    assert_eq!(user_msg.reactions[0].actors, vec!["oka"]);
    let ver_after_agent = user_msg.reaction_version.unwrap();
    assert!(ver_after_agent >= 2);

    // Invalid emojis return 400
    for bad in ["hello", "", "👍👎"] {
        let r = client
            .post(format!("{base}/v1/messages/{msg_id}/reactions"))
            .json(&serde_json::json!({ "emoji": bad }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::BAD_REQUEST, "should reject `{bad}`");
    }

    // User joins "👀" via idempotent PUT (repeated twice -> still count 2!)
    let put1: ReactionUpdateResponse = client
        .put(format!("{base}/v1/messages/{msg_id}/reactions/me"))
        .json(&serde_json::json!({ "emoji": "👀", "active": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put1.reactions[0].count, 2);
    assert!(put1.reactions[0].reacted_by_me);
    assert!(put1.reactions[0].actors.contains(&"oka".to_string()));
    assert!(put1.reactions[0].actors.contains(&"user".to_string()));

    let put2: ReactionUpdateResponse = client
        .put(format!("{base}/v1/messages/{msg_id}/reactions/me"))
        .json(&serde_json::json!({ "emoji": "👀", "active": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put2.reactions[0].count, 2);
    assert_eq!(put2.reaction_version, put1.reaction_version, "idempotent no-op keeps version");

    // User removes "👀" -> oka's "👀" remains intact!
    let toggle_off: ReactionUpdateResponse = client
        .post(format!("{base}/v1/messages/{msg_id}/reactions"))
        .json(&serde_json::json!({ "emoji": "👀" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(toggle_off.reactions[0].count, 1);
    assert!(!toggle_off.reactions[0].reacted_by_me);
    assert_eq!(toggle_off.reactions[0].actors, vec!["oka"]);

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn hybrid_office_docs_tools_xlsx_formulas_docx_pdf_preview_and_artifact_delete() {
    // Prepare real multi-sheet 渠道.xlsx upload
    let src_doc = oka_server::docs_engine::create_office_doc_bytes(&oka_server::docs_engine::CreateOfficeDocSpec {
        path: "渠道.xlsx".into(),
        format: Some("xlsx".into()),
        title: Some("渠道源表".into()),
        sheets: vec![
            oka_server::docs_engine::OfficeSheetSpec {
                name: "投流渠道".into(),
                headers: vec!["渠道".into(), "点击".into(), "转化".into()],
                rows: vec![
                    vec![serde_json::json!("自然搜索"), serde_json::json!(1000), serde_json::json!(68)],
                    vec![serde_json::json!("信息流"), serde_json::json!(2000), serde_json::json!(54)],
                ],
            },
            oka_server::docs_engine::OfficeSheetSpec {
                name: "说明".into(),
                headers: vec!["项".into(), "内容".into()],
                rows: vec![vec![serde_json::json!("周期"), serde_json::json!("2026Q4")]],
            },
        ],
        sections: Vec::new(),
        content: None,
    })
    .unwrap();

    // Verify WindowsApps stub filtering never treats Store alias as real Python
    assert!(is_windows_app_exec_alias(std::path::Path::new(
        r"C:\Users\demo\AppData\Local\Microsoft\WindowsApps\python3.exe"
    )));
    let py_probe = probe_python();
    if let Some(ref p) = py_probe.python_path {
        assert!(!is_windows_app_exec_alias(std::path::Path::new(p)));
    }

    let step = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let step_c = Arc::clone(&step);
    let captured_tool_results: Arc<tokio::sync::Mutex<Vec<serde_json::Value>>> =
        Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let cap_tr = Arc::clone(&captured_tool_results);

    let mock_llm = Router::new()
        .route(
            "/v1/messages",
            post(move |body: AxumBytes| {
                let cnt = Arc::clone(&step_c);
                let tr_cap = Arc::clone(&cap_tr);
                async move {
                    let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    tr_cap.lock().await.push(parsed);
                    let n = cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    let sse = match n {
                        0 => tool_sse(
                            "tu_insp",
                            "inspect_document",
                            &serde_json::json!({ "path": "uploads/渠道.xlsx", "sheet_index": 0 }),
                        ),
                        1 => tool_sse(
                            "tu_xlsx",
                            "create_office_doc",
                            &serde_json::json!({
                                "path": "out/channel_analysis.xlsx",
                                "format": "xlsx",
                                "sheets": [
                                    {
                                        "name": "汇总分析",
                                        "headers": ["渠道", "点击", "转化", "转化率"],
                                        "rows": [
                                            ["自然搜索", 1000, 68, "=C2/B2"],
                                            ["信息流", 2000, 54, "=C3/B3"]
                                        ]
                                    },
                                    {
                                        "name": "明细表",
                                        "headers": ["说明", "口径"],
                                        "rows": [["范围", "2026年第四季度"]]
                                    }
                                ]
                            }),
                        ),
                        2 => tool_sse(
                            "tu_docx",
                            "create_office_doc",
                            &serde_json::json!({
                                "path": "out/channel_report.docx",
                                "format": "docx",
                                "title": "渠道分析报告",
                                "sections": [
                                    { "type": "heading", "level": 1, "text": "季度复盘" },
                                    { "type": "paragraph", "text": "自然搜索转化率领先信息流。" },
                                    { "type": "table", "headers": ["渠道", "转化率"], "rows": [["自然搜索", "6.8%"]] }
                                ]
                            }),
                        ),
                        3 => {
                            let mut secs = vec![serde_json::json!({ "type": "heading", "level": 1, "text": "渠道多页PDF报告" })];
                            for i in 1..=65 {
                                secs.push(serde_json::json!({
                                    "type": "paragraph",
                                    "text": format!("第{i}条分析明细：自然搜索转化稳定在 6.8%，继续优化落地页体验。")
                                }));
                            }
                            tool_sse(
                                "tu_pdf",
                                "create_office_doc",
                                &serde_json::json!({
                                    "path": "out/channel_report.pdf",
                                    "format": "pdf",
                                    "title": "渠道PDF报告",
                                    "sections": secs
                                }),
                            )
                        }
                        4 => tool_sse("tu_pub1", "publish_artifact", &serde_json::json!({ "path": "out/channel_analysis.xlsx", "title": "渠道汇总表.xlsx" })),
                        5 => tool_sse("tu_pub2", "publish_artifact", &serde_json::json!({ "path": "out/channel_report.docx", "title": "渠道复盘.docx" })),
                        6 => tool_sse("tu_pub3", "publish_artifact", &serde_json::json!({ "path": "out/channel_report.pdf", "title": "渠道报告.pdf" })),
                        _ => text_sse("已完成 Excel、Word 与 PDF 三份产出文件并附于本回复。"),
                    };
                    (AxumStatus::OK, [("content-type", "text/event-stream")], sse).into_response()
                }
            }),
        );

    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();
    let ws = DEFAULT_LOCAL_WORKSPACE_ID.to_string();

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-docs",
            "name": "Docs",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "k-docs",
            "enabled": true,
            "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "anth-docs".into(),
            model_id: "claude-test".into(),
        }))
        .send()
        .await
        .unwrap();

    let rec: UploadReceipt = upload_bytes(
        &client,
        &base,
        None,
        "渠道.xlsx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        src_doc.bytes,
    )
    .await
    .json()
    .await
    .unwrap();

    let send_res: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "text": "请检查渠道.xlsx 并输出 xlsx/docx/pdf 报告",
            "attachments": [rec]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let task_done = wait_for_task_done(&client, &base, None, &send_res.task_id.unwrap(), &[TaskState::Done]).await;
    assert!(task_done.snapshot_id.is_some(), "expected auto snapshot on office write");

    // Verify inspect_document tool_result received parsed sheet data
    let trs = captured_tool_results.lock().await.clone();
    assert!(
        serde_json::to_string(&trs[1]).unwrap().contains("投流渠道"),
        "inspect_document should return parsed sheet name to LLM"
    );

    // Verify final assistant message has 3 Artifact blocks
    let snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    let final_msg = snap.messages.last().unwrap();
    let art_blocks: Vec<&str> = final_msg
        .blocks
        .iter()
        .filter_map(|b| match b { MessageBlock::Artifact { artifact_id, .. } => Some(artifact_id.as_str()), _ => None })
        .collect();
    assert_eq!(art_blocks.len(), 3, "expected 3 published artifact blocks");

    let arts: Vec<Artifact> = client.get(format!("{base}/v1/artifacts")).send().await.unwrap().json().await.unwrap();
    let xlsx_art = arts.iter().find(|a| a.title.ends_with(".xlsx")).unwrap();
    let docx_art = arts.iter().find(|a| a.title.ends_with(".docx")).unwrap();
    let pdf_art = arts.iter().find(|a| a.title.ends_with(".pdf")).unwrap();

    // Multi-sheet preview switch: sheetIndex=0 vs sheetIndex=1
    let p0: DocumentPreviewPayload = client
        .get(format!("{base}/v1/artifacts/{}/preview?sheetIndex=0", xlsx_art.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p0.mode, ArtifactPreviewMode::SheetTable);
    let s0 = p0.sheet.unwrap();
    assert_eq!(s0.sheet_names, vec!["汇总分析", "明细表"]);
    assert_eq!(s0.rows[0][3], "0.068");

    let p1: DocumentPreviewPayload = client
        .get(format!("{base}/v1/artifacts/{}/preview?sheetIndex=1", xlsx_art.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p1.sheet.unwrap().rows[0], vec!["范围", "2026年第四季度"]);

    // DOCX preview & download
    let dp: DocumentPreviewPayload = client
        .get(format!("{base}/v1/artifacts/{}/preview", docx_art.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(dp.text.unwrap().contains("自然搜索转化率领先信息流"));

    // PDF preview (multi-page CJK readback) & download
    let pp: DocumentPreviewPayload = client
        .get(format!("{base}/v1/artifacts/{}/preview", pdf_art.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(pp.page_count.unwrap_or(0) >= 2, "expected multi-page PDF, got {:?}", pp.page_count);
    let pdf_txt = pp.text.unwrap();
    assert!(pdf_txt.contains("渠道多页PDF报告"), "PDF missing CJK text: {pdf_txt}");

    let pdf_bytes = client
        .get(format!("{base}{}", pdf_art.download_url))
        .send()
        .await
        .unwrap()
        .bytes()
        .await
        .unwrap();
    let (pc, pages) = oka_server::docs_engine::extract_pdf_pages(&pdf_bytes).unwrap();
    assert!(pc >= 2);
    assert!(pages[0].contains("第1条分析明细"));

    // Delete & batch-delete emit ArtifactRemoved and remove disk bytes
    let sse_del = {
        let b = base.clone();
        let w = ws.clone();
        tokio::spawn(async move {
            collect_sse_events_for(&format!("{b}/v1/events"), &w, Duration::from_millis(450)).await
        })
    };
    tokio::time::sleep(Duration::from_millis(30)).await;
    let del1 = client
        .delete(format!("{base}/v1/artifacts/{}", xlsx_art.id))
        .send()
        .await
        .unwrap();
    assert_eq!(del1.status(), StatusCode::OK);
    let batch_del: serde_json::Value = client
        .post(format!("{base}/v1/artifacts/batch-delete"))
        .json(&BatchDeleteArtifactsRequest { ids: vec![docx_art.id.clone(), pdf_art.id.clone(), "missing_art".into()] })
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(batch_del["deleted"], 2);
    let del_evts = sse_del.await.unwrap();
    let removed_ids: Vec<String> = del_evts
        .into_iter()
        .filter_map(|e| match e { ServerEvent::ArtifactRemoved { artifact_id, .. } => Some(artifact_id), _ => None })
        .collect();
    assert_eq!(removed_ids.len(), 3);

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

fn tool_sse(id: &str, name: &str, args: &serde_json::Value) -> String {
    let args_str = serde_json::to_string(args).unwrap();
    let start = serde_json::json!({ "index": 0, "content_block": { "type": "tool_use", "id": id, "name": name } });
    let delta = serde_json::json!({ "index": 0, "delta": { "type": "input_json_delta", "partial_json": args_str } });
    format!(
        "event: message_start\ndata: {{\"message\":{{\"usage\":{{\"input_tokens\":10}}}}}}\n\n\
         event: content_block_start\ndata: {start}\n\n\
         event: content_block_delta\ndata: {delta}\n\n\
         event: message_delta\ndata: {{\"delta\":{{\"stop_reason\":\"tool_use\"}},\"usage\":{{\"output_tokens\":8}}}}\n\n\
         event: message_stop\ndata: {{}}\n\n"
    )
}

fn text_sse(text: &str) -> String {
    let delta = serde_json::json!({ "index": 0, "delta": { "type": "text_delta", "text": text } });
    format!(
        "event: message_start\ndata: {{\"message\":{{\"usage\":{{\"input_tokens\":10}}}}}}\n\n\
         event: content_block_start\ndata: {{\"index\":0,\"content_block\":{{\"type\":\"text\",\"text\":\"\"}}}}\n\n\
         event: content_block_delta\ndata: {delta}\n\n\
         event: message_delta\ndata: {{\"delta\":{{\"stop_reason\":\"end_turn\"}},\"usage\":{{\"output_tokens\":8}}}}\n\n\
         event: message_stop\ndata: {{}}\n\n"
    )
}

#[tokio::test]
async fn todos_schedules_timezone_dedup_and_ask_user_decision_resolution() {
    let turn = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let turn_c = Arc::clone(&turn);
    let captured_after_decision: Arc<tokio::sync::Mutex<Vec<serde_json::Value>>> =
        Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let cap_c = Arc::clone(&captured_after_decision);

    let mock_llm = Router::new().route(
        "/v1/messages",
        post(move |body: AxumBytes| {
            let cnt = Arc::clone(&turn_c);
            let cap = Arc::clone(&cap_c);
            async move {
                let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                cap.lock().await.push(parsed);
                let n = cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let sse = match n {
                    0 => tool_sse(
                        "tu_todo",
                        "manage_todo",
                        &serde_json::json!({ "action": "create", "title": "Agent创建的待办", "category": "growth" }),
                    ),
                    1 => tool_sse(
                        "tu_sched",
                        "manage_schedule",
                        &serde_json::json!({
                            "action": "create",
                            "title": "每周三同步",
                            "prompt": "汇总进展",
                            "kind": "weekly",
                            "expression": "每周三 09:30",
                            "timezone": "Asia/Shanghai"
                        }),
                    ),
                    2 => tool_sse(
                        "tu_ask",
                        "ask_user",
                        &serde_json::json!({
                            "title": "请选择发布环境",
                            "body": "确认将报告发布到哪个环境？",
                            "kind": "ask_user",
                            "allow_custom_input": false,
                            "options": [
                                { "id": "staging", "label": "预发环境", "tone": "default" },
                                { "id": "prod", "label": "生产环境", "tone": "primary" }
                            ]
                        }),
                    ),
                    _ => text_sse("好的，已按照您的选择完成执行。"),
                };
                (AxumStatus::OK, [("content-type", "text/event-stream")], sse).into_response()
            }
        }),
    );
    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    // Real IANA timezone computation checks
    let base_utc_ms = chrono::Utc.with_ymd_and_hms(2026, 2, 1, 10, 0, 0).unwrap().timestamp_millis();
    let sh_next = compute_next_run_at_tz(ScheduleKind::Monthly, "31日 08:00", "Asia/Shanghai", base_utc_ms).unwrap().unwrap();
    let ny_next = compute_next_run_at_tz(ScheduleKind::Monthly, "31日 08:00", "America/New_York", base_utc_ms).unwrap().unwrap();
    // Asia/Shanghai skips Feb (28 days) to March 31 08:00 UTC+8 = 00:00Z, New York skips to March 31 08:00 EDT (-4) = 12:00Z (difference 12h)
    assert_eq!(ny_next - sh_next, 12 * 3600 * 1000);
    assert!(compute_next_run_at_tz(ScheduleKind::Weekdays, "09:15", "Asia/Shanghai", base_utc_ms).unwrap().is_some());
    assert!(compute_next_run_at_tz(ScheduleKind::Cron, "0 9 * * 1-5", "Asia/Shanghai", base_utc_ms).unwrap().is_some());
    assert!(compute_next_run_at_tz(ScheduleKind::Daily, "invalid", "Asia/Shanghai", base_utc_ms).is_err());
    assert!(compute_next_run_at_tz(ScheduleKind::Daily, "09:00", "Mars/Olympus", base_utc_ms).is_err());

    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    // 422 on invalid schedule timezone / expression
    let bad_tz = client
        .post(format!("{base}/v1/schedules"))
        .json(&serde_json::json!({
            "title": "bad",
            "prompt": "p",
            "kind": "daily",
            "expression": "09:00",
            "timezone": "Invalid/Zone"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_tz.status(), StatusCode::UNPROCESSABLE_ENTITY);

    let bad_expr = client
        .post(format!("{base}/v1/schedules"))
        .json(&serde_json::json!({
            "title": "bad2",
            "prompt": "p",
            "kind": "cron",
            "expression": "not-a-cron",
            "timezone": "Asia/Shanghai"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_expr.status(), StatusCode::UNPROCESSABLE_ENTITY);

    // Reopening Completed recurring schedule -> clears completedAt and transitions to Paused
    let rec_sched: Schedule = client
        .post(format!("{base}/v1/schedules"))
        .json(&serde_json::json!({
            "title": "每日复盘",
            "prompt": "检查待办",
            "kind": "daily",
            "expression": "09:00",
            "timezone": "Asia/Shanghai"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let completed_sched: Schedule = client
        .patch(format!("{base}/v1/schedules/{}", rec_sched.id))
        .json(&serde_json::json!({ "status": "completed" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(completed_sched.status, ScheduleStatus::Completed);
    assert!(completed_sched.completed_at.is_some());
    let reopened_sched: Schedule = client
        .patch(format!("{base}/v1/schedules/{}", rec_sched.id))
        .json(&serde_json::json!({ "status": "active" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(reopened_sched.status, ScheduleStatus::Paused);
    assert!(reopened_sched.completed_at.is_none());

    // Due schedule dedup firing in schedule_runs
    let tenant = pool.get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID).await.unwrap();
    let due_once: Schedule = client
        .post(format!("{base}/v1/schedules"))
        .json(&serde_json::json!({
            "title": "单次触发",
            "prompt": "执行一次",
            "kind": "once",
            "expression": (base_utc_ms + 1000).to_string(),
            "timezone": "UTC"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    // Firing twice at exact same timestamp triggers ONCE via schedule_runs unique dedup
    let fire_ts = base_utc_ms + 2000;
    assert_eq!(run_due_schedules(&pool, &tenant, fire_ts).await, 1);
    assert_eq!(run_due_schedules(&pool, &tenant, fire_ts).await, 0);
    let runs: Vec<ScheduleRunRecord> = client
        .get(format!("{base}/v1/schedules/{}/runs", due_once.id))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(runs.len(), 1);

    // Todo cyclic / missing parent validation & completedAt lifecycle
    let parent_t: TodoItem = client
        .post(format!("{base}/v1/todos"))
        .json(&serde_json::json!({ "title": "父任务", "category": "product" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let child_t: TodoItem = client
        .post(format!("{base}/v1/todos"))
        .json(&serde_json::json!({ "title": "子任务", "parentId": parent_t.id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(child_t.category.as_deref(), Some("product"));

    let cyc = client
        .patch(format!("{base}/v1/todos/{}", parent_t.id))
        .json(&serde_json::json!({ "parentId": child_t.id }))
        .send()
        .await
        .unwrap();
    assert_eq!(cyc.status(), StatusCode::BAD_REQUEST);

    let missing_p = client
        .post(format!("{base}/v1/todos"))
        .json(&serde_json::json!({ "title": "orphan", "parentId": "todo_nonexistent" }))
        .send()
        .await
        .unwrap();
    assert_eq!(missing_p.status(), StatusCode::BAD_REQUEST);

    let t_done: TodoItem = client
        .patch(format!("{base}/v1/todos/{}", child_t.id))
        .json(&serde_json::json!({ "status": "done" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(t_done.completed_at.is_some());
    let t_reopen: TodoItem = client
        .patch(format!("{base}/v1/todos/{}", child_t.id))
        .json(&serde_json::json!({ "status": "open" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(t_reopen.completed_at.is_none());

    // Configure Anthropic mock for manage_todo + manage_schedule + ask_user HITL loop!
    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-hitl",
            "name": "HITL",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "k-hitl",
            "enabled": true,
            "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "anth-hitl".into(),
            model_id: "claude-test".into(),
        }))
        .send()
        .await
        .unwrap();

    let send_res: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "text": "创建待办与排程并询问我环境" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let tid = send_res.task_id.unwrap();
    wait_for_task_done(&client, &base, None, &tid, &[TaskState::WaitingDecision]).await;

    let snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    let dec = snap.decisions.iter().find(|d| d.status == DecisionStatus::Pending).expect("pending decision");
    assert_eq!(dec.title, "请选择发布环境");

    // Validation checks on /v1/decisions/{id}/resolve
    assert_eq!(
        client
            .post(format!("{base}/v1/decisions/dec_unknown/resolve"))
            .json(&serde_json::json!({ "optionId": "prod" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/decisions/{}/resolve", dec.decision_id))
            .json(&serde_json::json!({ "customText": "not allowed here" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/decisions/{}/resolve", dec.decision_id))
            .json(&serde_json::json!({ "optionId": "nonexistent_opt" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // Valid resolve -> creates role=user message AND wakes CoreShardPool to complete turn!
    let resolve_ok = client
        .post(format!("{base}/v1/decisions/{}/resolve", dec.decision_id))
        .json(&serde_json::json!({ "optionId": "prod" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resolve_ok.status(), StatusCode::OK);

    // Re-resolving returns 409 Conflict
    let resolve_dup = client
        .post(format!("{base}/v1/decisions/{}/resolve", dec.decision_id))
        .json(&serde_json::json!({ "optionId": "prod" }))
        .send()
        .await
        .unwrap();
    assert_eq!(resolve_dup.status(), StatusCode::CONFLICT);

    wait_for_task_done(&client, &base, None, &tid, &[TaskState::Done]).await;

    let final_snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    assert!(
        final_snap.messages.iter().any(|m| {
            m.role == MessageRole::User
                && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown == "生产环境"))
        }),
        "visible user reply message missing after decision resolve"
    );
    assert!(
        final_snap.messages.iter().any(|m| {
            m.role == MessageRole::Assistant
                && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown.contains("已按照您的选择")))
        }),
        "LLM should resume after ask_user decision resolved"
    );

    let all_todos: Vec<TodoItem> = client.get(format!("{base}/v1/todos")).send().await.unwrap().json().await.unwrap();
    assert!(all_todos.iter().any(|t| t.title == "Agent创建的待办"));
    let all_scheds: Vec<Schedule> = client.get(format!("{base}/v1/schedules")).send().await.unwrap().json().await.unwrap();
    assert!(all_scheds.iter().any(|s| s.title == "每周三同步"));

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn p1_multithread_lifecycle_pagination_around_and_global_search() {
    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    // 1. Delete main forbidden
    let del_main = client.delete(format!("{base}/v1/threads/main")).send().await.unwrap();
    assert_eq!(del_main.status(), StatusCode::BAD_REQUEST);

    // 2. Create threads B & C, pin/archive C, filter via GET /v1/threads
    let thr_b: ChatThread = client
        .post(format!("{base}/v1/threads"))
        .json(&serde_json::json!({ "title": "项目Beta" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let thr_c: ChatThread = client
        .post(format!("{base}/v1/threads"))
        .json(&serde_json::json!({ "title": "归档Gamma" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    client
        .patch(format!("{base}/v1/threads/{}", thr_c.id))
        .json(&serde_json::json!({ "archived": true }))
        .send()
        .await
        .unwrap();

    let active_list: ThreadsListResponse = client
        .get(format!("{base}/v1/threads?archived=false"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(active_list.items.iter().any(|t| t.id == thr_b.id));
    assert!(!active_list.items.iter().any(|t| t.id == thr_c.id));

    let archived_list: ThreadsListResponse = client
        .get(format!("{base}/v1/threads?archived=true&q=Gamma"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(archived_list.items.len(), 1);
    assert_eq!(archived_list.items[0].id, thr_c.id);

    // 3. Pagination & around=<msg_id> on /v1/threads/{id}/messages
    let mut msg_ids = Vec::new();
    for i in 1..=6 {
        let res: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({
                "threadId": thr_b.id,
                "text": format!("PaginationMessage-{i}")
            }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        msg_ids.push(res.message_id);
        wait_for_task_done(&client, &base, None, &res.task_id.unwrap(), &[TaskState::Done]).await;
    }

    let around_mid: ThreadMessagesResponse = client
        .get(format!("{base}/v1/threads/{}/messages?around={}&limit=3", thr_b.id, msg_ids[2]))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(around_mid.items.len(), 3);
    assert!(around_mid.items.iter().any(|m| m.id == msg_ids[2]));
    assert!(around_mid.prev_cursor.is_some());
    assert!(around_mid.next_cursor.is_some());
    // Chronological ascending check
    for w in around_mid.items.windows(2) {
        assert!(w[0].created_at <= w[1].created_at);
    }

    let before_page: ThreadMessagesResponse = client
        .get(format!("{base}/v1/threads/{}/messages?before={}&limit=2", thr_b.id, around_mid.prev_cursor.unwrap()))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(!before_page.items.is_empty());

    // 4. Global search across threads, messages, uploads + scope & archived filters
    let shared_upl: UploadReceipt = upload_bytes(
        &client,
        &base,
        None,
        "shared_blueprint.txt",
        "text/plain",
        b"shared across threads".to_vec(),
    )
    .await
    .json()
    .await
    .unwrap();
    let exclusive_upl: UploadReceipt = upload_bytes(
        &client,
        &base,
        None,
        "exclusive_to_b.txt",
        "text/plain",
        b"only in B".to_vec(),
    )
    .await
    .json()
    .await
    .unwrap();

    // Attach shared + exclusive to thr_b, AND also attach shared to main thread!
    let sb1: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "threadId": thr_b.id,
            "text": "FindUniqueNeedleAlpha",
            "attachments": [shared_upl, exclusive_upl]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, None, &sb1.task_id.unwrap(), &[TaskState::Done]).await;

    let sm1: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "text": "Main thread also references shared",
            "attachments": [shared_upl]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, None, &sm1.task_id.unwrap(), &[TaskState::Done]).await;

    let search_all: SearchResponse = client
        .get(format!("{base}/v1/search?q=FindUniqueNeedleAlpha"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(search_all.items.iter().any(|h| h.kind == "message" && h.thread_id == thr_b.id));

    let search_upl: SearchResponse = client
        .get(format!("{base}/v1/search?q=shared_blueprint&scope=upload"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(search_upl.items.iter().any(|h| h.kind == "upload"));

    // 5. Delete Thread B -> 204; exclusive_upl removed from disk, shared_upl PROTECTED because main still references it!
    let del_b = client
        .delete(format!("{base}/v1/threads/{}", thr_b.id))
        .send()
        .await
        .unwrap();
    assert_eq!(del_b.status(), StatusCode::NO_CONTENT);

    assert_eq!(
        client.get(format!("{base}/v1/uploads/{}", shared_upl.id)).send().await.unwrap().status(),
        StatusCode::OK,
        "shared attachment referenced by main thread must stay protected when Thread B is deleted"
    );
    assert_eq!(
        client.get(format!("{base}/v1/uploads/{}", exclusive_upl.id)).send().await.unwrap().status(),
        StatusCode::NOT_FOUND,
        "exclusive attachment of deleted thread B must be removed"
    );

    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn queued_followup_execution_promote_order_reply_to_id_and_stop_quota_cleanup() {
    use tokio::sync::Notify;

    let gate = Arc::new(Notify::new());
    let first_started = Arc::new(Notify::new());
    let call_idx = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen_prompts: Arc<tokio::sync::Mutex<Vec<String>>> = Arc::new(tokio::sync::Mutex::new(Vec::new()));

    let gate_c = Arc::clone(&gate);
    let started_c = Arc::clone(&first_started);
    let idx_c = Arc::clone(&call_idx);
    let prompts_c = Arc::clone(&seen_prompts);

    let mock_llm = Router::new().route(
        "/v1/messages",
        post(move |body: AxumBytes| {
            let g = Arc::clone(&gate_c);
            let s = Arc::clone(&started_c);
            let idx = Arc::clone(&idx_c);
            let pr = Arc::clone(&prompts_c);
            async move {
                let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
                let last_msg = parsed["messages"]
                    .as_array()
                    .and_then(|a| a.last())
                    .map(|v| serde_json::to_string(v).unwrap_or_default())
                    .unwrap_or_default();
                pr.lock().await.push(last_msg.clone());
                let n = idx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let sse = if n == 0 {
                    s.notify_one();
                    g.notified().await;
                    text_sse("REPLY_TURN_1")
                } else if last_msg.contains("FRESH_AFTER_STOPS") {
                    text_sse("REPLY_FRESH")
                } else if last_msg.contains("QUEUED_PRIORITY_HIGH") {
                    text_sse("REPLY_QUEUED_HIGH")
                } else if last_msg.contains("QUEUED_NORMAL") {
                    text_sse("REPLY_QUEUED_NORMAL")
                } else if last_msg.contains("SLOW_CANCEL_TEST") {
                    s.notify_one();
                    tokio::time::sleep(Duration::from_millis(220)).await;
                    text_sse("SHOULD_BE_CANCELED")
                } else {
                    text_sse("REPLY_OTHER")
                };
                (AxumStatus::OK, [("content-type", "text/event-stream")], sse).into_response()
            }
        }),
    );
    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    // Tight max_concurrent_tasks = 2 to prove zero quota leaks across repeated stop_chat calls!
    let signer = EmbedTokenSigner::from_secret(b"tight-quota-test-secret-32bytes!");
    let tight = TenantQuota {
        max_requests_per_min: 600,
        max_concurrent_tasks: 2,
        max_daily_tokens: 10_000_000,
    };
    let (pool, eff_rx) = HostPool::new(
        ServerMode::Local,
        dir.path().to_path_buf(),
        tight,
        CspConfig::default(),
        signer,
    );
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-q",
            "name": "QueueTest",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "k-q",
            "enabled": true,
            "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
        }))
        .send()
        .await
        .unwrap();
    client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "anth-q".into(),
            model_id: "claude-test".into(),
        }))
        .send()
        .await
        .unwrap();

    // 1. Start Turn 1, wait until in-flight at mock LLM
    let m1: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "text": "FIRST_TURN" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(m1.action, "started");
    let t1 = m1.task_id.clone().unwrap();
    tokio::time::timeout(Duration::from_secs(2), first_started.notified()).await.unwrap();

    // 2. Queue two follow-up messages behind Turn 1, promote the second one to `interrupt`!
    let q2: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "text": "QUEUED_NORMAL",
            "mode": "queue",
            "targetTaskId": t1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q2.action, "queued");

    let q3: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "text": "QUEUED_PRIORITY_HIGH",
            "mode": "queue",
            "targetTaskId": t1
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(q3.action, "queued");
    let q3_inbox_id = q3.inbox_id.clone().unwrap();

    // Unknown inbox_id returns 404
    let promote_404 = client
        .post(format!("{base}/v1/tasks/{t1}/inbox/inbox_999999/promote"))
        .json(&serde_json::json!({ "mode": "interrupt" }))
        .send()
        .await
        .unwrap();
    assert_eq!(promote_404.status(), StatusCode::NOT_FOUND);

    // Promote q3 -> interrupt (runs BEFORE q2!)
    let promote_ok = client
        .post(format!("{base}/v1/tasks/{t1}/inbox/{q3_inbox_id}/promote"))
        .json(&serde_json::json!({ "mode": "interrupt" }))
        .send()
        .await
        .unwrap();
    assert_eq!(promote_ok.status(), StatusCode::OK);

    // 3. Release Turn 1 -> DurableEngine executes q3 then q2!
    gate.notify_one();
    wait_for_task_done(&client, &base, None, &t1, &[TaskState::Done]).await;

    let snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    assert!(snap.inbox.is_empty(), "consumed inbox items must be drained: {:?}", snap.inbox);

    let find_reply_text = |user_msg_id: &str| -> String {
        snap.messages
            .iter()
            .find(|m| m.role == MessageRole::Assistant && m.reply_to_id.as_deref() == Some(user_msg_id))
            .map(|m| {
                m.blocks
                    .iter()
                    .filter_map(|b| match b { MessageBlock::Text { markdown } => Some(markdown.as_str()), _ => None })
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default()
    };
    assert_eq!(find_reply_text(&m1.message_id), "REPLY_TURN_1");
    assert_eq!(find_reply_text(&q3.message_id), "REPLY_QUEUED_HIGH");
    assert_eq!(find_reply_text(&q2.message_id), "REPLY_QUEUED_NORMAL");

    // Verify q3 ran strictly BEFORE q2 in wire calls
    let prompts = seen_prompts.lock().await.clone();
    let idx_high = prompts.iter().position(|p| p.contains("QUEUED_PRIORITY_HIGH")).unwrap();
    let idx_norm = prompts.iter().position(|p| p.contains("QUEUED_NORMAL")).unwrap();
    assert!(idx_high < idx_norm, "promoted interrupt must execute before regular queue");

    // 4. Repeated stop_chat (4 times > max_concurrent_tasks=2) + queued-then-stopped must NOT leak quota or poison next replyToId!
    for round in 0..4 {
        let s_res: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({ "text": format!("SLOW_CANCEL_TEST {round}") }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(s_res.action, "started", "round {round} must not hit 429 quota leak");
        if round == 0 {
            let _ = client
                .post(format!("{base}/v1/chat/send"))
                .json(&serde_json::json!({ "text": "STALE_QUEUED_ABORTED", "mode": "queue" }))
                .send()
                .await
                .unwrap();
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(client.post(format!("{base}/v1/chat/stop")).send().await.unwrap().status(), StatusCode::OK);
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    // Wait past slow mock delay so any late effects settle
    tokio::time::sleep(Duration::from_millis(260)).await;

    // Now send a brand-new message -> must start (no quota leak) & replyToId must point to `fresh.message_id` (not STALE_QUEUED_ABORTED!)
    let fresh: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "text": "FRESH_AFTER_STOPS" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(fresh.action, "started");
    wait_for_task_done(&client, &base, None, &fresh.task_id.unwrap(), &[TaskState::Done]).await;

    let snap2: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
    assert!(snap2.inbox.is_empty(), "aborted inbox item must be cleared on stop");
    assert!(
        snap2.messages.iter().any(|m| {
            m.role == MessageRole::Assistant
                && m.reply_to_id.as_deref() == Some(fresh.message_id.as_str())
                && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown == "REPLY_FRESH"))
        }),
        "fresh message after stops must bind its own replyToId"
    );

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}

#[tokio::test]
async fn cold_restart_pending_decision_custom_text_skip_and_expired_handling() {
    let step = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let step_c = Arc::clone(&step);

    let mock_llm = Router::new().route(
        "/v1/messages",
        post(move |body: AxumBytes| {
            let cnt = Arc::clone(&step_c);
            async move {
                let body_s = String::from_utf8_lossy(&body).into_owned();
                let n = cnt.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let sse = match n {
                    0 => tool_sse(
                        "tu_ask_custom",
                        "ask_user",
                        &serde_json::json!({
                            "title": "请输入目标城市",
                            "body": "支持自由输入城市名称",
                            "kind": "ask_user",
                            "allow_custom_input": true,
                            "options": []
                        }),
                    ),
                    1 => {
                        if body_s.contains("杭州") {
                            text_sse("已为您查询杭州天气。")
                        } else {
                            text_sse("未收到城市。")
                        }
                    }
                    2 => tool_sse(
                        "tu_ask_skip",
                        "ask_user",
                        &serde_json::json!({
                            "title": "可选补充信息",
                            "kind": "ask_user",
                            "allow_custom_input": true,
                            "options": [
                                { "id": "opt_a", "label": "选项A" }
                            ]
                        }),
                    ),
                    _ => text_sse("您已跳过，已按默认方案处理。"),
                };
                (AxumStatus::OK, [("content-type", "text/event-stream")], sse).into_response()
            }
        }),
    );
    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let client = reqwest::Client::new();
    let (tid_boot1, dec_id_boot1);

    // Boot 1: Trigger ask_user and shut down while Pending!
    {
        let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
        client
            .post(format!("{base}/v1/models/providers"))
            .json(&serde_json::json!({
                "id": "anth-dec",
                "name": "DecTest",
                "api": "anthropic-messages",
                "baseUrl": format!("http://{m_addr}"),
                "apiKey": "k-dec",
                "enabled": true,
                "models": [{ "id": "claude-test", "label": "Claude", "contextWindow": 200000, "supportsVision": false }]
            }))
            .send()
            .await
            .unwrap();
        client
            .put(format!("{base}/v1/models/routing"))
            .json(&ModelRoutingConfig::new_single(ModelRef {
                provider_id: "anth-dec".into(),
                model_id: "claude-test".into(),
            }))
            .send()
            .await
            .unwrap();

        let send_res: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({ "text": "查一下天气" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        tid_boot1 = send_res.task_id.unwrap();
        wait_for_task_done(&client, &base, None, &tid_boot1, &[TaskState::WaitingDecision]).await;

        let snap: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
        dec_id_boot1 = snap.decisions.iter().find(|d| d.status == DecisionStatus::Pending).unwrap().decision_id.clone();

        shutdown_pool(pool, srv, worker).await;
    }

    // Boot 2: Reopen from disk, verify pending decision survived, test bogus optionId=400, resolve with customText!
    {
        let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
        let snap_pre: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
        assert!(snap_pre.decisions.iter().any(|d| d.decision_id == dec_id_boot1 && d.status == DecisionStatus::Pending));

        // Bogus optionId when card.options is empty -> 400
        let bogus_opt = client
            .post(format!("{base}/v1/decisions/{dec_id_boot1}/resolve"))
            .json(&serde_json::json!({ "optionId": "nonexistent" }))
            .send()
            .await
            .unwrap();
        assert_eq!(bogus_opt.status(), StatusCode::BAD_REQUEST);

        // Resolve with customText -> creates role=user reply "杭州" and resumes CoreShardPool!
        let ok_custom = client
            .post(format!("{base}/v1/decisions/{dec_id_boot1}/resolve"))
            .json(&serde_json::json!({ "customText": "杭州" }))
            .send()
            .await
            .unwrap();
        assert_eq!(ok_custom.status(), StatusCode::OK);

        wait_for_task_done(&client, &base, None, &tid_boot1, &[TaskState::Done]).await;
        let snap_post: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
        assert!(snap_post.messages.iter().any(|m| {
            m.role == MessageRole::User && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown == "杭州"))
        }));
        assert!(snap_post.messages.iter().any(|m| {
            m.role == MessageRole::Assistant && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown.contains("杭州天气")))
        }));

        // Now test `skip: true` -> NO user message created, task moves WaitingDecision -> Running -> Done!
        let skip_turn: SendMessageResponse = client
            .post(format!("{base}/v1/chat/send"))
            .json(&serde_json::json!({ "text": "发起可跳过追问" }))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        let tid2 = skip_turn.task_id.unwrap();
        wait_for_task_done(&client, &base, None, &tid2, &[TaskState::WaitingDecision]).await;

        let snap_before_skip: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
        let dec2 = snap_before_skip.decisions.iter().find(|d| d.status == DecisionStatus::Pending).unwrap().decision_id.clone();
        let user_count_before = snap_before_skip.messages.iter().filter(|m| m.role == MessageRole::User).count();

        let skip_res = client
            .post(format!("{base}/v1/decisions/{dec2}/resolve"))
            .json(&serde_json::json!({ "skip": true }))
            .send()
            .await
            .unwrap();
        assert_eq!(skip_res.status(), StatusCode::OK);

        wait_for_task_done(&client, &base, None, &tid2, &[TaskState::Done]).await;
        let snap_after_skip: ChatSnapshotResponse = client.get(format!("{base}/v1/chat/snapshot")).send().await.unwrap().json().await.unwrap();
        let user_count_after = snap_after_skip.messages.iter().filter(|m| m.role == MessageRole::User).count();
        assert_eq!(user_count_before, user_count_after, "skip=true must NOT inject a user chat message");
        assert!(snap_after_skip.messages.iter().any(|m| {
            m.role == MessageRole::Assistant && m.blocks.iter().any(|b| matches!(b, MessageBlock::Text { markdown } if markdown.contains("您已跳过")))
        }));

        // Test expired decision returns 409 Conflict
        let tenant = pool.get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID).await.unwrap();
        let exp_card = DecisionCard {
            decision_id: "dec_expired_test".into(),
            task_id: None,
            kind: DecisionKind::AskUser,
            status: DecisionStatus::Pending,
            title: "已过期卡片".into(),
            body: String::new(),
            risk: None,
            screenshot_url: None,
            qr_payload: None,
            allow_custom_input: true,
            options: Vec::new(),
            resolution_label: None,
            created_at: now_ms() - 10_000,
            expires_at: Some(now_ms() - 1_000),
            thread_id: Some("main".into()),
        };
        tenant.domain.write().await.decisions.push(exp_card);
        let exp_resp = client
            .post(format!("{base}/v1/decisions/dec_expired_test/resolve"))
            .json(&serde_json::json!({ "customText": "too late" }))
            .send()
            .await
            .unwrap();
        assert_eq!(exp_resp.status(), StatusCode::CONFLICT);

        shutdown_pool(pool, srv, worker).await;
    }

    m_srv.abort();
}

#[tokio::test]
async fn edge_cases_52mib_body_limit_multipart_order_dup_filenames_symmetric_delete_and_anthropic_probe() {
    let dir = tempdir().unwrap();
    let (base, pool, srv, worker) = spawn_local_server(dir.path()).await;
    let client = reqwest::Client::new();

    // 1. Multipart form with metadata field BEFORE file field
    let boundary = "----okaOrderBoundary1234";
    let mut ordered_body = Vec::new();
    ordered_body.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"threadId\"\r\n\r\nmain\r\n").as_bytes(),
    );
    ordered_body.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"ordered.txt\"\r\nContent-Type: text/plain\r\n\r\nORDERED_PAYLOAD\r\n--{boundary}--\r\n").as_bytes(),
    );
    let ordered_resp = client
        .post(format!("{base}/v1/uploads"))
        .header("content-type", format!("multipart/form-data; boundary={boundary}"))
        .body(ordered_body)
        .send()
        .await
        .unwrap();
    assert_eq!(ordered_resp.status(), StatusCode::OK);
    let ordered_rec: UploadReceipt = ordered_resp.json().await.unwrap();
    assert_eq!(ordered_rec.name, "ordered.txt");
    let ordered_dl = client.get(format!("{base}/v1/uploads/{}", ordered_rec.id)).send().await.unwrap().text().await.unwrap();
    assert_eq!(ordered_dl, "ORDERED_PAYLOAD");

    // 2. Hard > 52 MiB body limit returns 413 Payload Too Large (via Axum DefaultBodyLimit)
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let host_port = base.strip_prefix("http://").unwrap();
        let stream = tokio::net::TcpStream::connect(host_port).await.unwrap();
        let (mut rd, mut wr) = tokio::io::split(stream);
        let payload_len = (52 * 1024 * 1024) + 1024;
        let preamble = format!(
            "------b52\r\nContent-Disposition: form-data; name=\"file\"; filename=\"huge52.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n"
        );
        let epilogue = "\r\n------b52--\r\n";
        let total_len = preamble.len() + payload_len + epilogue.len();
        let hdr = format!(
            "POST /v1/uploads HTTP/1.1\r\nHost: {host_port}\r\nContent-Type: multipart/form-data; boundary=----b52\r\nContent-Length: {total_len}\r\nConnection: close\r\n\r\n"
        );
        let writer_task = tokio::spawn(async move {
            if wr.write_all(hdr.as_bytes()).await.is_err() {
                return;
            }
            if wr.write_all(preamble.as_bytes()).await.is_err() {
                return;
            }
            let chunk = vec![b'Z'; 64 * 1024];
            let mut rem = payload_len;
            while rem > 0 {
                let n = rem.min(chunk.len());
                if wr.write_all(&chunk[..n]).await.is_err() {
                    return;
                }
                rem -= n;
            }
            let _ = wr.write_all(epilogue.as_bytes()).await;
        });
        let mut resp_buf = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(10), rd.read_to_end(&mut resp_buf)).await;
        writer_task.abort();
        let resp_str = String::from_utf8_lossy(&resp_buf);
        assert!(
            resp_str.starts_with("HTTP/1.1 413 "),
            "expected 413 Payload Too Large for >52MiB body, got: {resp_str}"
        );
    }

    // 3. Duplicate attachment filename collision protection
    let d1: UploadReceipt = upload_bytes(&client, &base, None, "dup.txt", "text/plain", b"FILE_ONE".to_vec())
        .await
        .json()
        .await
        .unwrap();
    let d2: UploadReceipt = upload_bytes(&client, &base, None, "dup.txt", "text/plain", b"FILE_TWO".to_vec())
        .await
        .json()
        .await
        .unwrap();
    let send_dup: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({
            "text": "check two dup.txt attachments",
            "attachments": [d1, d2]
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, None, &send_dup.task_id.unwrap(), &[TaskState::Done]).await;
    let tenant = pool.get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID).await.unwrap();
    let first_ws_file = std::fs::read_to_string(tenant.workspace_dir.join("uploads/dup.txt")).unwrap();
    let second_ws_file = std::fs::read_to_string(
        tenant.workspace_dir.join(format!("uploads/{}_dup.txt", d2.id)),
    )
    .unwrap();
    assert_eq!(first_ws_file, "FILE_ONE");
    assert_eq!(second_ws_file, "FILE_TWO");

    // 4. Symmetric multi-thread shared attachment deletion
    let thr_a: ChatThread = client.post(format!("{base}/v1/threads")).json(&serde_json::json!({ "title": "A" })).send().await.unwrap().json().await.unwrap();
    let thr_b: ChatThread = client.post(format!("{base}/v1/threads")).json(&serde_json::json!({ "title": "B" })).send().await.unwrap().json().await.unwrap();
    let shared: UploadReceipt = upload_bytes(&client, &base, None, "sym.txt", "text/plain", b"SYMMETRIC".to_vec())
        .await
        .json()
        .await
        .unwrap();
    let sa: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "threadId": thr_a.id, "text": "in A", "attachments": [shared] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, None, &sa.task_id.unwrap(), &[TaskState::Done]).await;
    let sb: SendMessageResponse = client
        .post(format!("{base}/v1/chat/send"))
        .json(&serde_json::json!({ "threadId": thr_b.id, "text": "in B", "attachments": [shared] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    wait_for_task_done(&client, &base, None, &sb.task_id.unwrap(), &[TaskState::Done]).await;

    // Delete A first -> shared still protected by B
    assert_eq!(client.delete(format!("{base}/v1/threads/{}", thr_a.id)).send().await.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(client.get(format!("{base}/v1/uploads/{}", shared.id)).send().await.unwrap().status(), StatusCode::OK);
    // Now delete B -> shared has ZERO remaining references -> cleaned up!
    assert_eq!(client.delete(format!("{base}/v1/threads/{}", thr_b.id)).send().await.unwrap().status(), StatusCode::NO_CONTENT);
    assert_eq!(client.get(format!("{base}/v1/uploads/{}", shared.id)).send().await.unwrap().status(), StatusCode::NOT_FOUND);

    // 5. Anthropic /v1/models 404 fallback -> POST /v1/messages & openai-responses fallback -> POST /responses
    let anth_only_post = Router::new()
        .route("/v1/models", get(|| async { AxumStatus::NOT_FOUND }))
        .route(
            "/v1/messages",
            post(|headers: HeaderMap| async move {
                if headers.get("x-api-key").and_then(|v| v.to_str().ok()) == Some("anth-good") {
                    (AxumStatus::OK, "{\"id\":\"msg_ping\"}").into_response()
                } else {
                    (AxumStatus::UNAUTHORIZED, "{\"error\":\"bad x-api-key\"}").into_response()
                }
            }),
        )
        .route(
            "/responses",
            post(|headers: HeaderMap| async move {
                if headers.get("authorization").and_then(|v| v.to_str().ok()) == Some("Bearer resp-good") {
                    (AxumStatus::OK, "{\"id\":\"resp_ping\"}").into_response()
                } else {
                    (AxumStatus::UNAUTHORIZED, "{\"error\":\"bad bearer\"}").into_response()
                }
            }),
        );
    let m_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let m_addr = m_listener.local_addr().unwrap();
    let m_srv = tokio::spawn(async move {
        let _ = axum::serve(m_listener, anth_only_post).await;
    });

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "anth-fallback",
            "name": "Anth Fallback",
            "api": "anthropic-messages",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "anth-good",
            "enabled": true,
            "models": []
        }))
        .send()
        .await
        .unwrap();
    let anth_probe: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/anth-fallback/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(anth_probe["ok"], true, "expected anthropic fallback probe ok: {anth_probe}");

    client
        .post(format!("{base}/v1/models/providers"))
        .json(&serde_json::json!({
            "id": "resp-fallback",
            "name": "Responses Fallback",
            "api": "openai-responses",
            "baseUrl": format!("http://{m_addr}"),
            "apiKey": "resp-good",
            "enabled": true,
            "models": []
        }))
        .send()
        .await
        .unwrap();
    let resp_probe: serde_json::Value = client
        .post(format!("{base}/v1/models/providers/resp-fallback/test"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(resp_probe["ok"], true, "expected openai-responses fallback probe ok: {resp_probe}");

    m_srv.abort();
    shutdown_pool(pool, srv, worker).await;
}
