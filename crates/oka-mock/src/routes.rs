use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    extract::{DefaultBodyLimit, Multipart, Path, Query, State},
    http::{StatusCode, header},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse,
    },
    routing::{delete, get, patch, post},
    Json, Router,
};
use futures_core::Stream;
use oka_protocol::*;
use serde::Deserialize;
use serde_json::json;
use tokio_stream::{wrappers::BroadcastStream, StreamExt};
use tower_http::cors::{Any, CorsLayer};

use crate::{
    scenarios::{finish_after_decision, spawn_mock_turn},
    state::{new_id, now_ms, AppState},
    uploads::{UploadError, MAX_FILE_BYTES},
};

pub fn build_router(state: Arc<AppState>) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);

    Router::new()
        // Health & Bootstrap & Auth
        .route("/health", get(health))
        .route("/v1/bootstrap", get(get_bootstrap))
        .route("/v1/events", get(sse_events))
        .route("/v1/auth/login", post(auth_login))
        .route("/v1/profile", get(get_profile).patch(patch_profile))
        // Chat, Reactions, Decisions, Tasks, Snapshots
        .route("/v1/chat/snapshot", get(get_chat_snapshot))
        .route("/v1/chat/search", get(search_chat))
        .route("/v1/chat/send", post(send_chat))
        .route("/v1/chat/stop", post(stop_chat))
        .route("/v1/chat/compact", post(compact_chat))
        .route("/v1/chat/reset", post(reset_chat))
        .route("/v1/messages/{id}/reactions", post(toggle_reaction))
        .route("/v1/tasks", get(list_tasks))
        .route("/v1/tasks/{id}/inbox/{inbox_id}/promote", post(promote_inbox))
        .route("/v1/decisions/{id}/resolve", post(resolve_decision))
        .route("/v1/snapshots", get(list_snapshots))
        .route("/v1/snapshots/{id}/restore", post(restore_snapshot))
        // Uploads & Artifacts & Preview
        .route("/v1/uploads", post(upload_file).layer(DefaultBodyLimit::max(MAX_FILE_BYTES + 1024 * 1024)))
        .route("/v1/uploads/{id}", get(download_upload).delete(delete_upload))
        .route("/v1/artifacts", get(list_artifacts))
        .route("/v1/artifacts/batch-delete", post(batch_delete_artifacts))
        .route("/v1/artifacts/{id}", delete(delete_artifact))
        .route("/v1/artifacts/{id}/preview", get(preview_artifact))
        .route("/v1/artifacts/{id}/download", get(download_artifact))
        // Schedules, Todos, Live Watchers
        .route("/v1/schedules", get(list_schedules).post(create_schedule))
        .route("/v1/schedules/{id}", patch(update_schedule).delete(delete_schedule))
        .route("/v1/schedules/{id}/runs", get(list_schedule_runs))
        .route("/v1/todos", get(list_todos).post(create_todo))
        .route("/v1/todos/{id}", patch(update_todo).delete(delete_todo))
        .route("/v1/watchers", get(list_watchers).post(create_watcher))
        .route("/v1/watchers/dry-run", post(dry_run_watcher))
        .route("/v1/watchers/{id}", patch(update_watcher).delete(delete_watcher))
        .route("/v1/watchers/{id}/history", get(list_watcher_history))
        // Transparent Memory
        .route("/v1/memory/docs", get(list_memory_docs))
        .route("/v1/memory/docs/{path}", get(read_memory_doc).put(write_memory_doc).delete(delete_memory_doc))
        .route("/v1/memory/search", get(search_memory))
        .route("/v1/memory/reflect", post(reflect_memory))
        .route("/v1/memory/snapshots", get(list_memory_snapshots))
        .route("/v1/memory/snapshots/{id}/rollback", post(rollback_memory))
        // Models, Usage, MCP, Skills, Sandbox, Triage, Channels, Remote, Speech placeholder
        .route("/v1/models/providers", get(list_providers))
        .route("/v1/models/providers/{id}/test", post(test_provider))
        .route("/v1/models/routing", get(get_routing).put(put_routing))
        .route("/v1/models/compaction", get(get_compaction).put(put_compaction))
        .route("/v1/usage/report", get(get_usage_report))
        .route("/v1/mcp/servers", get(list_mcp_servers))
        .route("/v1/mcp/servers/{name}/toggle", post(toggle_mcp_server))
        .route("/v1/mcp/servers/{name}/test", post(test_mcp_server))
        .route("/v1/skills", get(list_skills))
        .route("/v1/skills/{id}/toggle", post(toggle_skill))
        .route("/v1/sandbox/policy", get(get_sandbox).put(put_sandbox))
        .route("/v1/triage/policy", get(get_triage).put(put_triage))
        .route("/v1/channels", get(list_channels))
        .route("/v1/channels/{id}/toggle", post(toggle_channel))
        .route("/v1/remote/status", get(get_remote_status))
        .route("/v1/remote/pairing", post(create_remote_pairing))
        .route("/v1/audio/transcribe", post(transcribe_placeholder))
        .layer(cors)
        .layer(axum::middleware::from_fn(local_request))
        .with_state(state)
}

// The mock listens only on loopback. Do not expose stored files to unrelated
// browser origins, including through a foreign Host header. Native clients
// have no Origin, while the local web dev server can use a different port.
async fn local_request(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let local = |host: &str| matches!(host, "127.0.0.1" | "localhost" | "[::1]");
    let headers = request.headers();
    if let Some(origin) = headers.get(header::ORIGIN) {
        let uri = origin.to_str().ok().and_then(|s| s.parse::<axum::http::Uri>().ok());
        if !uri.as_ref().is_some_and(|u| {
            matches!(u.scheme_str(), Some("http" | "https")) && u.host().is_some_and(local)
        }) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    if let Some(host) = headers.get(header::HOST) {
        let authority = host.to_str().ok().and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
        if !authority.is_some_and(|a| local(a.host())) {
            return StatusCode::FORBIDDEN.into_response();
        }
    }
    next.run(request).await
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok", "service": "oka-mock", "version": env!("CARGO_PKG_VERSION") }))
}

async fn get_bootstrap(State(state): State<Arc<AppState>>) -> Json<BootstrapResponse> {
    let guard = state.inner.read().await;
    Json(guard.bootstrap())
}

async fn sse_events(
    State(state): State<Arc<AppState>>,
) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    let rx = state.events.subscribe();
    let hello = {
        let guard = state.inner.read().await;
        ServerEvent::Hello {
            server_mode: guard.server_mode,
            is_mock: true,
            capabilities: guard.capabilities(),
            active_task_ids: guard
                .tasks
                .iter()
                .filter(|t| matches!(t.state, TaskState::Running | TaskState::WaitingDecision))
                .map(|t| t.task_id.clone())
                .collect(),
        }
    };

    let initial = tokio_stream::once(Ok(Event::default()
        .event("hello")
        .data(serde_json::to_string(&hello).unwrap_or_default())));

    let live = BroadcastStream::new(rx).filter_map(|msg| match msg {
        Ok(ev) => {
            let data = serde_json::to_string(&ev).ok()?;
            Some(Ok(Event::default().event("oka").data(data)))
        }
        Err(_) => None,
    });

    Sse::new(initial.chain(live)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    )
}

async fn auth_login(Json(req): Json<LoginRequest>) -> impl IntoResponse {
    if req.username.trim().is_empty() || req.password.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "username and password required" })),
        )
            .into_response();
    }
    Json(LoginResponse {
        token: new_id("oka_tok"),
        username: req.username,
        role: "admin".into(),
        account_id: None,
        workspace_id: None,
        expires_at_ms: None,
        quota: None,
        model_config_locked: false,
    })
    .into_response()
}

async fn get_profile(State(state): State<Arc<AppState>>) -> Json<UserProfile> {
    Json(state.inner.read().await.profile.clone())
}

async fn patch_profile(
    State(state): State<Arc<AppState>>,
    Json(req): Json<UpdateProfileRequest>,
) -> Json<UserProfile> {
    let mut guard = state.inner.write().await;
    if let Some(v) = req.user_name {
        guard.profile.user_name = v;
    }
    if let Some(v) = req.assistant_name {
        guard.profile.assistant_name = v;
    }
    if let Some(v) = req.communication_style {
        guard.profile.communication_style = v;
    }
    if let Some(v) = req.onboarding_completed {
        guard.profile.onboarding_completed = v;
    }
    Json(guard.profile.clone())
}

// A restored upload can be the last message without a pending reply. This
// mock-only hint keeps clients from polling indefinitely after a restart.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct MockChatSnapshot {
    #[serde(flatten)]
    chat: ChatSnapshotResponse,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    restored_message_ids: Vec<String>,
}

async fn get_chat_snapshot(State(state): State<Arc<AppState>>) -> Json<MockChatSnapshot> {
    let guard = state.inner.read().await;
    Json(MockChatSnapshot {
        chat: ChatSnapshotResponse {
            messages: guard.messages.clone(),
            tasks: guard.tasks.clone(),
            decisions: guard.decisions.clone(),
            inbox: guard.inbox.clone(),
            context_stats: guard.context_stats(),
            snapshot_seq: None,
        },
        restored_message_ids: guard.restored_message_ids.clone(),
    })
}

#[derive(Deserialize)]
struct SearchQuery {
    q: Option<String>,
}

async fn search_chat(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Json<Vec<ChatMessage>> {
    let q = query.q.unwrap_or_default().to_lowercase();
    let guard = state.inner.read().await;
    if q.is_empty() {
        return Json(guard.messages.clone());
    }
    let hits = guard
        .messages
        .iter()
        .filter(|m| {
            m.blocks.iter().any(|b| match b {
                MessageBlock::Text { markdown } => markdown.to_lowercase().contains(&q),
                MessageBlock::Artifact { title, .. } => title.to_lowercase().contains(&q),
                _ => false,
            })
        })
        .cloned()
        .collect();
    Json(hits)
}

// NSH's conversational previews need the same follow-up in the connected
// mock as in a local chat. This field never enters the service protocol.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MockChatRequest {
    #[serde(flatten)]
    message: SendMessageRequest,
    mock_reply: Option<String>,
}

async fn send_chat(
    State(state): State<Arc<AppState>>,
    Json(MockChatRequest { message: req, mock_reply }): Json<MockChatRequest>,
) -> impl IntoResponse {
    if req.text.trim().is_empty() && req.attachments.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "text or attachments required" })),
        )
            .into_response();
    }

    // The mock inbox only holds text, so never acknowledge an upload there.
    if req.mode == DispatchMode::Queue && req.target_task_id.is_some() && !req.attachments.is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "queue accepts text only" }))).into_response();
    }

    // If explicitly queued against a running task, push to inbox.
    if req.mode == DispatchMode::Queue {
        if let Some(task_id) = req.target_task_id.clone() {
            let mut guard = state.inner.write().await;
            let pos = guard
                .inbox
                .iter()
                .filter(|i| i.task_id == task_id)
                .count() as u32
                + 1;
            let item = InboxItem {
                id: new_id("inb"),
                task_id: task_id.clone(),
                text: req.text,
                kind: InboxKind::Queue,
                position: pos,
                created_at: now_ms(),
                thread_id: None,
            };
            let inbox_id = item.id.clone();
            guard.inbox.push(item);
            let items: Vec<_> = guard
                .inbox
                .iter()
                .filter(|i| i.task_id == task_id)
                .cloned()
                .collect();
            state.emit(ServerEvent::InboxUpdated {
                task_id: task_id.clone(),
                thread_id: None,
                items,
            });
            return (
                StatusCode::ACCEPTED,
                Json(SendMessageResponse {
                    action: "queued".into(),
                    message_id: inbox_id.clone(),
                    thread_id: None,
                    task_id: Some(task_id),
                    inbox_id: Some(inbox_id),
                    decision_id: None,
                }),
            )
                .into_response();
        }
    }

    let msg_id = new_id("msg");
    let mut user_msg = ChatMessage {
        id: msg_id.clone(),
        role: MessageRole::User,
        status: MessageStatus::Complete,
        created_at: now_ms(),
        thinking: None,
        blocks: if req.text.is_empty() {
            vec![]
        } else {
            vec![MessageBlock::Text { markdown: req.text.clone() }]
        },
        attachments: req.attachments,
        reactions: vec![],
        task_id: req.target_task_id,
        reply_to_id: req.reply_to_id,
        source_channel: None,
        thread_id: None,
        reaction_version: None,
    };

    {
        let mut guard = state.inner.write().await;
        if !user_msg.attachments.is_empty() {
            // Derive the local link ourselves; never persist a client URL.
            for file in &mut user_msg.attachments {
                file.url = Some(format!("/v1/uploads/{}", file.id));
            }
            if let Err(err) = state.uploads.commit(&user_msg).await {
                return upload_failure(err);
            }
        }
        guard.messages.push(user_msg.clone());
    }
    state.emit(ServerEvent::MessageUpsert { message: user_msg });

    let prompt = if req.text.is_empty() { "查看附件".to_string() } else { req.text };
    if let Some(reply) = mock_reply.filter(|reply| !reply.trim().is_empty()) {
        crate::scenarios::spawn_text_reply(state.clone(), msg_id.clone(), reply);
    } else {
        spawn_mock_turn(state.clone(), msg_id.clone(), prompt);
    }

    (
        StatusCode::ACCEPTED,
        Json(SendMessageResponse {
            action: "started".into(),
            message_id: msg_id,
            thread_id: None,
            task_id: None,
            inbox_id: None,
            decision_id: None,
        }),
    )
        .into_response()
}

async fn stop_chat(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let mut guard = state.inner.write().await;
    let mut canceled = 0u32;
    for task in &mut guard.tasks {
        if task.state == TaskState::Running {
            task.state = TaskState::Canceled;
            task.step_label = "已手动停止".into();
            task.updated_at = now_ms();
            canceled += 1;
            state.emit(ServerEvent::TaskProgress { task: task.clone() });
        }
    }
    for message in &mut guard.messages {
        if message.status == MessageStatus::Streaming {
            message.status = MessageStatus::Stopped;
            for block in &mut message.blocks {
                if let MessageBlock::ToolCapsule { label, state: stage, .. } = block {
                    *label = "已手动停止".into();
                    *stage = ToolCapsuleState::Failed;
                }
            }
            state.emit(ServerEvent::MessageUpsert { message: message.clone() });
        }
    }
    Json(json!({ "ok": true, "canceled": canceled }))
}

async fn compact_chat(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let guard = state.inner.read().await;
    Json(json!({ "ok": true, "contextStats": guard.context_stats() }))
}

async fn reset_chat(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    if let Err(err) = state.uploads.reset().await {
        return upload_failure(err);
    }
    guard.messages.clear();
    guard.restored_message_ids.clear();
    guard.decisions.clear();
    guard.inbox.clear();
    Json(json!({ "ok": true })).into_response()
}

async fn toggle_reaction(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<ToggleReactionRequest>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(msg) = guard.messages.iter_mut().find(|m| m.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "message not found" }))).into_response();
    };

    if let Some(existing) = msg.reactions.iter_mut().find(|r| r.emoji == req.emoji) {
        if existing.reacted_by_me {
            existing.reacted_by_me = false;
            existing.count = existing.count.saturating_sub(1);
            existing.actors.retain(|a| a != "user");
        } else {
            existing.reacted_by_me = true;
            existing.count += 1;
            if !existing.actors.iter().any(|a| a == "user") {
                existing.actors.push("user".into());
            }
        }
        msg.reactions.retain(|r| r.count > 0);
    } else {
        msg.reactions.push(MessageReaction {
            emoji: req.emoji,
            count: 1,
            reacted_by_me: true,
            actors: vec!["user".into()],
        });
    }

    let reactions = msg.reactions.clone();
    state.emit(ServerEvent::MessageReaction {
        message_id: id,
        thread_id: None,
        reaction_version: None,
        reactions: reactions.clone(),
    });
    Json(reactions).into_response()
}

async fn list_tasks(State(state): State<Arc<AppState>>) -> Json<Vec<TaskSummary>> {
    Json(state.inner.read().await.tasks.clone())
}

async fn promote_inbox(
    State(state): State<Arc<AppState>>,
    Path((task_id, inbox_id)): Path<(String, String)>,
    Json(req): Json<PromoteInboxRequest>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(item) = guard
        .inbox
        .iter_mut()
        .find(|i| i.task_id == task_id && i.id == inbox_id)
    else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "inbox item not found" }))).into_response();
    };
    item.kind = match req.mode {
        PromoteMode::Steer => InboxKind::Steer,
        PromoteMode::Interrupt => InboxKind::Interrupt,
    };
    let updated = item.clone();
    let items: Vec<_> = guard
        .inbox
        .iter()
        .filter(|i| i.task_id == task_id)
        .cloned()
        .collect();
    state.emit(ServerEvent::InboxUpdated {
        task_id,
        thread_id: None,
        items,
    });
    Json(updated).into_response()
}

async fn resolve_decision(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<ResolveDecisionRequest>,
) -> impl IntoResponse {
    let resolved = {
        let mut guard = state.inner.write().await;
        let Some(card) = guard.decisions.iter_mut().find(|d| d.decision_id == id) else {
            return (StatusCode::NOT_FOUND, Json(json!({ "error": "decision not found" }))).into_response();
        };
        if card.status != DecisionStatus::Pending {
            return (StatusCode::CONFLICT, Json(json!({ "error": "decision closed" }))).into_response();
        }
        let label = if req.skip {
            "已跳过".into()
        } else if let Some(text) = req.custom_text.filter(|s| !s.trim().is_empty()) {
            text
        } else if let Some(opt_id) = req.option_id.as_deref() {
            card.options
                .iter()
                .find(|o| o.id == opt_id)
                .map(|o| o.label.clone())
                .unwrap_or_else(|| opt_id.to_string())
        } else {
            "已确认".into()
        };
        card.status = DecisionStatus::Resolved;
        card.resolution_label = Some(label.clone());
        (card.clone(), label)
    };

    state.emit(ServerEvent::DecisionResolved {
        decision: resolved.0.clone(),
    });
    let st = state.clone();
    let card_for_followup = resolved.0.clone();
    let label_for_followup = resolved.1;
    tokio::spawn(async move {
        finish_after_decision(st, card_for_followup, label_for_followup).await;
    });

    Json(resolved.0).into_response()
}

async fn list_snapshots(State(state): State<Arc<AppState>>) -> Json<Vec<WorkspaceSnapshot>> {
    Json(state.inner.read().await.snapshots.clone())
}

async fn restore_snapshot(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    if !guard.snapshots.iter().any(|s| s.id == id) {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "snapshot not found" }))).into_response();
    }
    let safety = WorkspaceSnapshot {
        id: new_id("snap"),
        label: format!("pre-restore:{id}"),
        auto_pre_write: true,
        files_changed: 1,
        created_at: now_ms(),
    };
    guard.snapshots.insert(0, safety.clone());
    Json(json!({ "ok": true, "restored": id, "safetyPoint": safety })).into_response()
}

fn upload_failure(err: UploadError) -> axum::response::Response {
    let status = match err {
        UploadError::Missing => StatusCode::NOT_FOUND,
        UploadError::Full => StatusCode::INSUFFICIENT_STORAGE,
        _ => {
            tracing::error!(?err, "mock attachment storage failed");
            StatusCode::INTERNAL_SERVER_ERROR
        }
    };
    (status, Json(json!({ "error": err.to_string() }))).into_response()
}

async fn upload_file(
    State(state): State<Arc<AppState>>,
    mut multipart: Multipart,
) -> impl IntoResponse {
    let field = match multipart.next_field().await {
        Ok(Some(field)) if field.name() == Some("file") => field,
        Err(err) => return err.into_response(),
        _ => return (StatusCode::BAD_REQUEST, Json(json!({ "error": "missing file field" }))).into_response(),
    };
    let name = field.file_name()
        .and_then(|s| s.rsplit(['/', '\\']).next())
        .filter(|s| !s.is_empty() && *s != "." && *s != ".." && !s.contains(char::is_control))
        .unwrap_or("attachment.bin")
        .to_string();
    let mime = field.content_type().unwrap_or("application/octet-stream").to_string();
    let bytes = match field.bytes().await {
        Ok(bytes) if bytes.len() <= MAX_FILE_BYTES => bytes,
        Ok(_) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
        Err(err) => return err.into_response(),
    };
    let receipt = UploadReceipt {
        id: format!("upl_{}", uuid::Uuid::new_v4().simple()),
        name,
        mime,
        size: bytes.len() as u64,
        status: "staged".into(),
        url: None,
    };
    let url = format!("/v1/uploads/{}", receipt.id);
    let mut response = json!(receipt);
    response["url"] = json!(url);
    if let Err(err) = state.uploads.stage(receipt, bytes).await {
        return upload_failure(err);
    }
    (StatusCode::CREATED, Json(response)).into_response()
}

async fn download_upload(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    use std::fmt::Write;
    let (name, bytes) = match state.uploads.download(id).await {
        Ok(file) => file,
        Err(err) => return upload_failure(err),
    };
    // A downloaded HTML/SVG file must not become active content on the
    // application's origin. The client has the original MIME in its receipt.
    let mut disposition = String::from("attachment; filename*=UTF-8''");
    for byte in name.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_') {
            disposition.push(char::from(byte));
        } else {
            let _ = write!(disposition, "%{byte:02X}");
        }
    }
    ([
        (header::CONTENT_TYPE, "application/octet-stream"),
        (header::CONTENT_DISPOSITION, &disposition),
        (header::CACHE_CONTROL, "private, no-store"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ], bytes).into_response()
}

async fn delete_upload(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> impl IntoResponse {
    match state.uploads.discard(id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => upload_failure(err),
    }
}

async fn list_artifacts(State(state): State<Arc<AppState>>) -> Json<Vec<Artifact>> {
    Json(state.inner.read().await.artifacts.clone())
}

async fn delete_artifact(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> StatusCode {
    state.inner.write().await.artifacts.retain(|a| a.id != id);
    StatusCode::NO_CONTENT
}

async fn batch_delete_artifacts(
    State(state): State<Arc<AppState>>,
    Json(req): Json<BatchDeleteArtifactsRequest>,
) -> Json<serde_json::Value> {
    let mut guard = state.inner.write().await;
    let before = guard.artifacts.len();
    guard.artifacts.retain(|a| !req.ids.contains(&a.id));
    let deleted = before - guard.artifacts.len();
    Json(json!({ "deleted": deleted }))
}

async fn preview_artifact(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let guard = state.inner.read().await;
    let Some(art) = guard.artifacts.iter().find(|a| a.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "artifact not found" }))).into_response();
    };

    Json(preview_data(art)).into_response()
}

fn report_pages(art: &Artifact) -> String {
    let pages = [
        (art.title.as_str(), "本季度自然搜索转化率同比提升 18.4%，付费投放 ROI 为 3.42。自然搜索成本最低，内容社区带来了更稳定的新增客户。\n\n下一步优先验证搜索和内容渠道的增量收益，并收紧低回报广告的预算。"),
        ("渠道表现", "自然搜索的获客成本为 12.40 元，转化率 6.8%，ROI 为 5.90。\n\n内容社区的获客成本为 24.10 元，转化率 4.9%，ROI 为 3.85。\n\n信息流广告的获客成本为 48.60 元，转化率 2.7%，ROI 为 2.14。"),
        ("自然搜索", "重点完善高意向关键词对应的落地页，补齐产品对比、常见问题和案例。\n\n按周观察新增客户与留存率，将品牌搜索和非品牌搜索分开评估，区分自然增长和广告带来的回访。"),
        ("内容社区", "优先保留能带来有效咨询的教程与案例。复用已验证的选题，并为不同社区分别记录转化路径。\n\n每两周汇总内容带来的注册、激活和留存，检查访问高峰是否带来了长期价值。"),
        ("信息流广告", "信息流广告成本高于另外两个渠道，先筛出转化率偏低的受众组合，再逐步压缩投放。\n\n保留对照组，分开检验受众、素材和落地页效果，避免同时调整多个变量。"),
        ("下一季度行动", "第一周　统一三类渠道的归因周期，核对报表字段和数据源。\n\n第二周　上线搜索落地页实验，建立内容社区选题清单。\n\n第四周　复盘广告成本、有效转化与回收周期，决定下一轮预算。"),
    ];
    pages.iter()
        .take(art.page_count.unwrap_or(1) as usize)
        .map(|(title, text)| format!("# {title}\n\n{text}"))
        .collect::<Vec<_>>()
        .join("\u{c}")
}

fn preview_data(art: &Artifact) -> DocumentPreviewPayload {
    match art.preview_mode {
        ArtifactPreviewMode::SheetTable => DocumentPreviewPayload {
            artifact_id: art.id.clone(),
            mode: ArtifactPreviewMode::SheetTable,
            text: None,
            page_count: None,
            page_urls: vec![],
            sheet: Some(SheetPreviewPage {
                artifact_id: art.id.clone(),
                sheet_names: vec!["渠道总览".into(), "月度明细".into()],
                sheet_index: 0,
                headers: vec!["月份".into(), "渠道".into(), "花费(元)".into(), "新增客户".into(), "ROI".into()],
                rows: vec![
                    vec!["2026-10".into(), "自然搜索".into(), "12,400.00".into(), "1,020".into(), "5.82".into()],
                    vec!["2026-11".into(), "内容社区".into(), "28,600.00".into(), "1,190".into(), "3.91".into()],
                    vec!["2026-12".into(), "信息流广告".into(), "44,200.00".into(), "910".into(), "2.18".into()],
                ],
                offset: 0,
                total_rows: 3,
            }),
            reason: None,
        },
        ArtifactPreviewMode::PdfPages => DocumentPreviewPayload {
            artifact_id: art.id.clone(),
            mode: ArtifactPreviewMode::PdfPages,
            text: Some(report_pages(art)),
            page_count: art.page_count,
            page_urls: vec![],
            sheet: None,
            reason: None,
        },
        ArtifactPreviewMode::Image | ArtifactPreviewMode::Video => DocumentPreviewPayload {
            artifact_id: art.id.clone(),
            mode: art.preview_mode,
            text: None,
            page_count: None,
            page_urls: vec![],
            sheet: None,
            reason: None,
        },
        _ => DocumentPreviewPayload {
            artifact_id: art.id.clone(),
            mode: ArtifactPreviewMode::Markdown,
            text: Some(format!(
                "# {}\n\n- 确认 oka 四端工作台视觉规范\n- 完成 `oka-mock` 全接口联调\n- 下一阶段接入 Rust 真内核（`rquickjs` + `rusqlite`）",
                art.title
            )),
            page_count: None,
            page_urls: vec![],
            sheet: None,
            reason: None,
        },
    }
}

async fn download_artifact(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let guard = state.inner.read().await;
    let Some(art) = guard.artifacts.iter().find(|a| a.id == id) else {
        return (StatusCode::NOT_FOUND, "artifact not found").into_response();
    };
    // Mock documents have preview content but no binary original. Export in the
    // matching text format so that a .pdf or .xlsx never contains plain text.
    let preview = preview_data(art);
    let (mime, extension, contents) = if let Some(sheet) = preview.sheet {
        let mut tsv = format!("\u{feff}{}\r\n", sheet.headers.join("\t"));
        for row in sheet.rows {
            tsv.push_str(&row.join("\t"));
            tsv.push_str("\r\n");
        }
        ("text/tab-separated-values", "tsv", tsv)
    } else if let Some(text) = preview.text {
        ("text/markdown", "md", text.replace('\u{c}', "\n\n---\n\n"))
    } else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let headers = [
        (header::CONTENT_TYPE, format!("{mime}; charset=utf-8")),
        (header::CONTENT_DISPOSITION, format!("attachment; filename=\"{}.{extension}\"", art.id)),
    ];
    (headers, contents).into_response()
}

async fn list_schedules(State(state): State<Arc<AppState>>) -> Json<Vec<Schedule>> {
    Json(state.inner.read().await.schedules.clone())
}

async fn create_schedule(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateScheduleRequest>,
) -> (StatusCode, Json<Schedule>) {
    let mut sch = Schedule {
        id: new_id("sch"),
        title: req.title,
        prompt: req.prompt,
        kind: req.kind,
        expression: req.expression,
        timezone: req.timezone,
        status: ScheduleStatus::Active,
        completed_at: None,
        next_run_at: None,
        last_run_at: None,
        delivery_target: req.delivery_target,
        created_at: now_ms(),
    };
    sch.next_run_at = crate::goal_clock::next_run(&sch, sch.created_at);
    state.inner.write().await.schedules.insert(0, sch.clone());
    state.emit(ServerEvent::ScheduleChanged {
        schedule_id: sch.id.clone(),
        action: "created".into(),
    });
    (StatusCode::CREATED, Json(sch))
}

async fn update_schedule(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateScheduleRequest>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(sch) = guard.schedules.iter_mut().find(|s| s.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "schedule not found" }))).into_response();
    };
    let reschedule = req.kind.is_some() || req.expression.is_some() || req.status.is_some();
    if let Some(v) = req.title {
        sch.title = v;
    }
    if let Some(v) = req.prompt {
        sch.prompt = v;
    }
    if let Some(v) = req.status.filter(|status| *status != sch.status) {
        sch.completed_at = (v == ScheduleStatus::Completed).then(now_ms);
        sch.status = v;
    }
    if let Some(v) = req.expression {
        sch.expression = v;
    }
    if let Some(value) = req.kind {
        sch.kind = value;
    }
    if reschedule {
        sch.next_run_at = crate::goal_clock::next_run(sch, now_ms());
    }
    let updated = sch.clone();
    state.emit(ServerEvent::ScheduleChanged {
        schedule_id: id,
        action: "updated".into(),
    });
    Json(updated).into_response()
}

async fn delete_schedule(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> StatusCode {
    state.inner.write().await.schedules.retain(|s| s.id != id);
    state.emit(ServerEvent::ScheduleChanged {
        schedule_id: id,
        action: "deleted".into(),
    });
    StatusCode::NO_CONTENT
}

async fn list_schedule_runs(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Json<Vec<ScheduleRunRecord>> {
    let runs = state
        .inner
        .read()
        .await
        .schedule_runs
        .iter()
        .filter(|r| r.schedule_id == id)
        .cloned()
        .collect();
    Json(runs)
}

async fn list_todos(State(state): State<Arc<AppState>>) -> Json<Vec<TodoItem>> {
    Json(state.inner.read().await.todos.clone())
}

async fn create_todo(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateTodoRequest>,
) -> (StatusCode, Json<TodoItem>) {
    let mut data = state.inner.write().await;
    let category = req.category.or_else(|| {
        let parent_id = req.parent_id.as_ref()?;
        data.todos.iter().find(|todo| &todo.id == parent_id)?.category.clone()
    });
    let todo = TodoItem {
        id: new_id("todo"),
        title: req.title,
        note: req.note,
        category,
        parent_id: req.parent_id,
        status: TodoStatus::Open,
        completed_at: None,
        due_at: req.due_at,
        snoozed_until: None,
        created_at: now_ms(),
    };
    data.todos.insert(0, todo.clone());
    (StatusCode::CREATED, Json(todo))
}

async fn update_todo(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateTodoRequest>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(t) = guard.todos.iter_mut().find(|t| t.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "todo not found" }))).into_response();
    };
    if let Some(v) = req.title {
        t.title = v;
    }
    if let Some(v) = req.status.filter(|status| *status != t.status) {
        t.completed_at = (v == TodoStatus::Done).then(now_ms);
        t.status = v;
    }
    if let Some(v) = req.snoozed_until {
        t.snoozed_until = Some(v);
    }
    Json(t.clone()).into_response()
}

async fn delete_todo(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> StatusCode {
    state.inner.write().await.todos.retain(|t| t.id != id);
    StatusCode::NO_CONTENT
}

async fn list_watchers(State(state): State<Arc<AppState>>) -> Json<Vec<Watcher>> {
    Json(state.inner.read().await.watchers.clone())
}

async fn create_watcher(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CreateWatcherRequest>,
) -> (StatusCode, Json<Watcher>) {
    let w = Watcher {
        id: new_id("wat"),
        name: req.name,
        source_kind: req.source_kind,
        target: req.target,
        condition_summary: req.condition_summary,
        status: WatcherStatus::Active,
        cooldown_sec: req.cooldown_sec,
        active_window: req.active_window,
        silence_timeout_sec: req.silence_timeout_sec,
        last_checked_at: Some(now_ms()),
        last_triggered_at: None,
        consecutive_errors: 0,
    };
    state.inner.write().await.watchers.insert(0, w.clone());
    state.emit(ServerEvent::WatcherEvent {
        watcher_id: w.id.clone(),
        kind: "created".into(),
        summary: format!("已启用实时监听：{}", w.name),
    });
    (StatusCode::CREATED, Json(w))
}

async fn update_watcher(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateWatcherRequest>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(w) = guard.watchers.iter_mut().find(|w| w.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "watcher not found" }))).into_response();
    };
    if let Some(v) = req.name {
        w.name = v;
    }
    if let Some(v) = req.status {
        w.status = v;
    }
    if let Some(v) = req.condition_summary {
        w.condition_summary = v;
    }
    if let Some(value) = req.source_kind {
        w.source_kind = value;
    }
    if let Some(value) = req.target {
        w.target = value;
    }
    if let Some(value) = req.cooldown_sec {
        w.cooldown_sec = value;
    }
    Json(w.clone()).into_response()
}

async fn delete_watcher(State(state): State<Arc<AppState>>, Path(id): Path<String>) -> StatusCode {
    state.inner.write().await.watchers.retain(|w| w.id != id);
    StatusCode::NO_CONTENT
}

async fn dry_run_watcher(Json(req): Json<CreateWatcherRequest>) -> Json<WatcherDryRunResult> {
    Json(WatcherDryRunResult {
        ok: true,
        matched: false,
        sample_preview: format!("模拟试运行 · {} 暂无匹配事件", req.name),
        latency_ms: 84,
    })
}

async fn list_watcher_history(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Json<Vec<WatcherHistoryRecord>> {
    let items = state
        .inner
        .read()
        .await
        .watcher_history
        .iter()
        .filter(|h| h.watcher_id == id)
        .cloned()
        .collect();
    Json(items)
}

async fn list_memory_docs(State(state): State<Arc<AppState>>) -> Json<Vec<MemoryDocSummary>> {
    let docs = state
        .inner
        .read()
        .await
        .memory_docs
        .iter()
        .map(|d| d.summary.clone())
        .collect();
    Json(docs)
}

async fn read_memory_doc(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
) -> impl IntoResponse {
    let guard = state.inner.read().await;
    match guard.memory_docs.iter().find(|d| d.summary.path == path) {
        Some(doc) => Json(doc.clone()).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "memory doc not found" }))).into_response(),
    }
}

async fn write_memory_doc(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
    Json(req): Json<WriteMemoryDocRequest>,
) -> Json<MemoryDocDetail> {
    let mut guard = state.inner.write().await;
    let doc = if let Some(existing) = guard.memory_docs.iter_mut().find(|d| d.summary.path == path) {
        existing.content = req.content;
        existing.summary.chars = existing.content.chars().count();
        existing.summary.revision += 1;
        existing.summary.updated_at = now_ms();
        existing.clone()
    } else {
        let created = MemoryDocDetail {
            summary: MemoryDocSummary {
                path: path.clone(),
                title: path.clone(),
                category: MemoryDocCategory::Topic,
                chars: req.content.chars().count(),
                revision: 1,
                updated_at: now_ms(),
            },
            content: req.content,
        };
        guard.memory_docs.push(created.clone());
        created
    };
    let rev = doc.summary.revision;
    let doc_count = guard.memory_docs.len() as u32;
    guard.memory_snapshots.insert(
        0,
        MemorySnapshot {
            id: new_id("msnap"),
            reason: format!("手动编辑 {path}"),
            doc_count,
            created_at: now_ms(),
        },
    );
    state.emit(ServerEvent::MemoryChanged {
        path,
        revision: rev,
        source: "user".into(),
    });
    Json(doc)
}

async fn delete_memory_doc(
    State(state): State<Arc<AppState>>,
    Path(path): Path<String>,
) -> StatusCode {
    state
        .inner
        .write()
        .await
        .memory_docs
        .retain(|d| d.summary.path != path);
    StatusCode::NO_CONTENT
}

async fn search_memory(
    State(state): State<Arc<AppState>>,
    Query(query): Query<SearchQuery>,
) -> Json<Vec<MemorySearchHit>> {
    let q = query.q.unwrap_or_default().to_lowercase();
    let guard = state.inner.read().await;
    let hits = guard
        .memory_docs
        .iter()
        .filter(|d| q.is_empty() || d.content.to_lowercase().contains(&q))
        .map(|d| MemorySearchHit {
            path: d.summary.path.clone(),
            title: d.summary.title.clone(),
            snippet: d.content.chars().take(120).collect(),
            score: 100,
        })
        .collect();
    Json(hits)
}

async fn reflect_memory(State(state): State<Arc<AppState>>) -> Json<MemoryReflectionResult> {
    let mut guard = state.inner.write().await;
    let updated_paths = vec!["PLAYBOOK.md".to_string()];
    if let Some(pb) = guard
        .memory_docs
        .iter_mut()
        .find(|d| d.summary.path == "PLAYBOOK.md")
    {
        if !pb.content.contains("oka-mock 反思验证") {
            pb.content
                .push_str("\n- 反思沉淀（oka-mock 反思验证）：优先将中间脚本留在沙箱内，最终成品走 publish_artifact\n");
            pb.summary.chars = pb.content.chars().count();
            pb.summary.revision += 1;
            pb.summary.updated_at = now_ms();
        }
        let rev = pb.summary.revision;
        state.emit(ServerEvent::MemoryChanged {
            path: "PLAYBOOK.md".into(),
            revision: rev,
            source: "reflector".into(),
        });
    }
    Json(MemoryReflectionResult {
        run_id: new_id("refl"),
        updated_paths,
        summary: "已整合最近交互与纠偏信号，增量更新 PLAYBOOK.md".into(),
        created_at: now_ms(),
    })
}

async fn list_memory_snapshots(State(state): State<Arc<AppState>>) -> Json<Vec<MemorySnapshot>> {
    Json(state.inner.read().await.memory_snapshots.clone())
}

async fn rollback_memory(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let guard = state.inner.read().await;
    if !guard.memory_snapshots.iter().any(|s| s.id == id) {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "memory snapshot not found" }))).into_response();
    }
    Json(json!({ "ok": true, "rolledBackTo": id })).into_response()
}

async fn list_providers(State(state): State<Arc<AppState>>) -> Json<Vec<ModelProviderConfig>> {
    Json(state.inner.read().await.providers.clone())
}

async fn test_provider(Path(id): Path<String>) -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "providerId": id, "latencyMs": 118, "message": "模拟连通性测试通过" }))
}

async fn get_routing(State(state): State<Arc<AppState>>) -> Json<ModelRoutingConfig> {
    Json(state.inner.read().await.routing.clone())
}

async fn put_routing(
    State(state): State<Arc<AppState>>,
    Json(req): Json<ModelRoutingConfig>,
) -> Json<ModelRoutingConfig> {
    state.inner.write().await.routing = req.clone();
    Json(req)
}

async fn get_compaction(State(state): State<Arc<AppState>>) -> Json<CompactionConfig> {
    Json(state.inner.read().await.compaction.clone())
}

async fn put_compaction(
    State(state): State<Arc<AppState>>,
    Json(req): Json<CompactionConfig>,
) -> Json<CompactionConfig> {
    state.inner.write().await.compaction = req.clone();
    Json(req)
}

async fn get_usage_report(State(state): State<Arc<AppState>>) -> Json<UsageReport> {
    Json(state.inner.read().await.usage.clone())
}

async fn list_mcp_servers(State(state): State<Arc<AppState>>) -> Json<Vec<McpServerView>> {
    Json(state.inner.read().await.mcp_servers.clone())
}

async fn toggle_mcp_server(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(s) = guard.mcp_servers.iter_mut().find(|s| s.name == name) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "mcp server not found" }))).into_response();
    };
    s.enabled = !s.enabled;
    s.connected = s.enabled;
    Json(s.clone()).into_response()
}

async fn test_mcp_server(Path(name): Path<String>) -> Json<serde_json::Value> {
    Json(json!({ "ok": true, "server": name, "toolsDiscovered": 2 }))
}

async fn list_skills(State(state): State<Arc<AppState>>) -> Json<Vec<SkillView>> {
    Json(state.inner.read().await.skills.clone())
}

async fn toggle_skill(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(s) = guard.skills.iter_mut().find(|s| s.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "skill not found" }))).into_response();
    };
    s.enabled = !s.enabled;
    Json(s.clone()).into_response()
}

async fn get_sandbox(State(state): State<Arc<AppState>>) -> Json<SandboxPolicy> {
    Json(state.inner.read().await.sandbox.clone())
}

async fn put_sandbox(
    State(state): State<Arc<AppState>>,
    Json(req): Json<SandboxPolicy>,
) -> Json<SandboxPolicy> {
    state.inner.write().await.sandbox = req.clone();
    Json(req)
}

async fn get_triage(State(state): State<Arc<AppState>>) -> Json<TriagePolicy> {
    Json(state.inner.read().await.triage.clone())
}

async fn put_triage(
    State(state): State<Arc<AppState>>,
    Json(req): Json<TriagePolicy>,
) -> Json<TriagePolicy> {
    state.inner.write().await.triage = req.clone();
    Json(req)
}

async fn list_channels(State(state): State<Arc<AppState>>) -> Json<Vec<ChannelView>> {
    Json(state.inner.read().await.channels.clone())
}

async fn toggle_channel(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let mut guard = state.inner.write().await;
    let Some(c) = guard.channels.iter_mut().find(|c| c.id == id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "channel not found" }))).into_response();
    };
    c.enabled = !c.enabled;
    c.connected = c.enabled;
    let updated = c.clone();
    let channels = guard.channels.clone();
    let remote = guard.remote.clone();
    state.emit(ServerEvent::SystemStatus { channels, remote });
    Json(updated).into_response()
}

async fn get_remote_status(State(state): State<Arc<AppState>>) -> Json<RemoteStatusView> {
    Json(state.inner.read().await.remote.clone())
}

async fn create_remote_pairing() -> Json<RemotePairingSession> {
    let session_id = new_id("pair");
    Json(RemotePairingSession {
        session_id: session_id.clone(),
        manual_code: "OKA-7492-3810".into(),
        qr_uri: format!("oka://pair?session={session_id}&mode=e2ee"),
        expires_at: now_ms() + 300_000,
    })
}

async fn transcribe_placeholder() -> impl IntoResponse {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({
            "error": "speech transcription provider not configured (interface reserved)",
            "code": "SPEECH_NOT_CONFIGURED"
        })),
    )
}
