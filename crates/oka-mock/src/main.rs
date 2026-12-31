#[cfg(test)]
mod attachment_tests;
mod goal_clock;
mod routes;
mod scenarios;
mod state;
mod uploads;

use std::net::SocketAddr;

use oka_protocol::ServerMode;
use tower_http::services::ServeDir;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() {
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with(tracing_subscriber::fmt::layer())
        .init();

    let mode = match std::env::var("OKA_MODE").as_deref() {
        Ok("local") => ServerMode::Local,
        _ => ServerMode::Server,
    };
    let port: u16 = std::env::var("OKA_PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3090);

    let data = uploads::directory(port).expect("resolve mock storage directory");
    std::fs::create_dir_all(&data).expect("create mock storage directory");
    let app_state = state::AppState::open(mode, &data.join("attachments.sqlite"))
        .expect("open mock upload storage");
    tokio::spawn(goal_clock::run(app_state.clone()));
    let mut router = routes::build_router(app_state);
    let addr = SocketAddr::from(([127, 0, 0, 1], port));

    // Support both a portable package and `cargo run` from the workspace.
    let portable = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("web/oka")));
    let site = portable
        .into_iter()
        .chain([std::path::PathBuf::from("dist/web/oka")])
        .find(|dir| dir.join("index.html").is_file());
    if let Some(site) = site {
        router = router.fallback_service(ServeDir::new(site).precompressed_br().precompressed_gzip());
        tracing::info!("Web preview at http://{addr}/");
    }

    tracing::info!("oka-mock listening on http://{addr} (mode={mode:?})");
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind oka-mock listener");
    axum::serve(listener, router).await.expect("serve oka-mock");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Body, to_bytes};
    use axum::http::{Request, StatusCode, header};
    use oka_protocol::{DocumentPreviewPayload, MessageStatus, TaskState};
    use tower::ServiceExt;

    #[tokio::test]
    async fn bootstrap_and_speech_placeholder_work() {
        let app_state = state::AppState::new(ServerMode::Server);
        let app = routes::build_router(app_state);

        // 1. Bootstrap endpoint
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/v1/bootstrap")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);

        // 2. Speech placeholder returns 501
        let res = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/audio/transcribe")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_IMPLEMENTED);
    }

    #[tokio::test]
    async fn mock_chat_replies_with_the_same_goal_prompt_as_the_local_client() {
        use oka_protocol::{MessageBlock, ServerEvent};
        let state = state::AppState::new(ServerMode::Server);
        let mut events = state.events.subscribe();
        let app = routes::build_router(state);
        let question = "想把「每日早报」改成什么名字？";
        let body = serde_json::json!({"text":"把目标“每日早报”改名为","mockReply":question});
        let res = app
            .oneshot(
                Request::post("/v1/chat/send")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(body.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(res.status().is_success());
        let ServerEvent::MessageUpsert { message: user } = events.recv().await.unwrap() else {
            panic!("expected user message");
        };
        for status in [MessageStatus::Streaming, MessageStatus::Complete] {
            let event = tokio::time::timeout(std::time::Duration::from_secs(4), events.recv())
                .await
                .unwrap()
                .unwrap();
            let ServerEvent::MessageUpsert { message } = event else {
                panic!("expected assistant message");
            };
            assert_eq!(message.status, status);
            assert_eq!(message.reply_to_id.as_ref(), Some(&user.id));
            if status == MessageStatus::Complete {
                assert!(matches!(&message.blocks[..], [MessageBlock::Text { markdown }] if markdown == question));
            }
        }
    }

    #[tokio::test]
    async fn web_upload_and_reply_round_trip() {
        let state = state::AppState::new(ServerMode::Server);
        let app = routes::build_router(state.clone());
        let preflight = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri("/v1/chat/send")
                    .header(header::ORIGIN, "http://localhost:3000")
                    .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
                    .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "content-type")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(preflight.status().is_success());
        assert!(
            preflight
                .headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN)
        );

        let file = format!(
            "--oka\r\nContent-Disposition: form-data; name=\"file\"; filename=\"test.txt\"\r\nContent-Type: text/plain\r\n\r\n{}\r\n--oka--\r\n",
            "a".repeat(3 * 1024 * 1024)
        );
        let upload = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/uploads")
                    .header(header::CONTENT_TYPE, "multipart/form-data; boundary=oka")
                    .body(Body::from(file))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(upload.status(), StatusCode::CREATED);
        let receipt: oka_protocol::UploadReceipt =
            serde_json::from_slice(&to_bytes(upload.into_body(), 1024).await.unwrap()).unwrap();
        assert_eq!(receipt.size, 3 * 1024 * 1024);
        let request = serde_json::json!({
            "text": "", "attachments": [receipt], "replyToId": "msg_seed_2"
        });
        let sent = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/chat/send")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(request.to_string()))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sent.status(), StatusCode::ACCEPTED);
        let data = state.inner.read().await;
        let message = data
            .messages
            .iter()
            .find(|m| !m.attachments.is_empty())
            .unwrap();
        assert_eq!(message.attachments[0].name, "test.txt");
        assert_eq!(message.reply_to_id.as_deref(), Some("msg_seed_2"));
        assert!(message.blocks.is_empty());
    }

    #[tokio::test]
    async fn goal_completion_is_shared_across_reads_and_cleared_on_reopening() {
        use serde_json::{Value, json};
        let state = state::AppState::new(ServerMode::Server);
        let reader = routes::build_router(state.clone());
        let writer = routes::build_router(state);
        for (path, id, finished, reopen) in [
            ("/v1/todos", "todo_1", "done", "open"),
            ("/v1/schedules", "sch_morning", "completed", "paused"),
        ] {
            let patch = |status| {
                let app = writer.clone();
                async move {
                    let req = Request::patch(format!("{path}/{id}"))
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(json!({ "status": status }).to_string()))
                        .unwrap();
                    let res = app.oneshot(req).await.unwrap();
                    assert_eq!(res.status(), StatusCode::OK);
                    serde_json::from_slice::<Value>(&to_bytes(res.into_body(), 8192).await.unwrap()).unwrap()
                }
            };
            let read = || {
                let app = reader.clone();
                async move {
                    let res = app.oneshot(Request::get(path).body(Body::empty()).unwrap()).await.unwrap();
                    let rows: Vec<Value> = serde_json::from_slice(&to_bytes(res.into_body(), 8192).await.unwrap()).unwrap();
                    rows.into_iter().find(|row| row["id"] == id).unwrap()
                }
            };
            let start = state::now_ms();
            let at = patch(finished).await["completedAt"].as_i64().unwrap();
            assert!((start..=state::now_ms()).contains(&at));
            assert_eq!(read().await["completedAt"], at);
            assert_eq!(patch(finished).await["completedAt"], at);
            assert!(patch(reopen).await.get("completedAt").is_none());
            assert!(read().await.get("completedAt").is_none());
        }
    }

    #[tokio::test]
    async fn new_todos_preserve_optional_goal_details() {
        let state = state::AppState::new(ServerMode::Server);
        state.inner.write().await.todos[0].category = Some("健康".into());
        let app = routes::build_router(state);
        for input in [
            serde_json::json!({ "title": "普通待办" }),
            serde_json::json!({ "title": "跑步", "parentId": "todo_1" }),
            serde_json::json!({
                "title": "核对间距", "category": "职业", "note": "逐页核对", "parentId": "todo_1"
            }),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/v1/todos")
                        .header(header::CONTENT_TYPE, "application/json")
                        .body(Body::from(input.to_string()))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::CREATED);
            let list = app.clone().oneshot(Request::get("/v1/todos").body(Body::empty()).unwrap())
                .await.unwrap();
            let todos: serde_json::Value =
                serde_json::from_slice(&to_bytes(list.into_body(), 8192).await.unwrap()).unwrap();
            for key in ["title", "note", "parentId"] {
                assert_eq!(todos[0].get(key), input.get(key));
            }
            let category = input.get("category").and_then(|c| c.as_str())
                .or_else(|| input.get("parentId").map(|_| "健康"));
            assert_eq!(todos[0]["category"].as_str(), category);
        }
    }

    #[tokio::test]
    async fn ok_only_reply_streams_once_without_reactions() {
        use oka_protocol::{MessageBlock, MessageRole, ServerEvent};
        use tokio::time::{Duration, Instant, timeout};

        let state = state::AppState::new(ServerMode::Server);
        let mut events = state.events.subscribe();
        let app = routes::build_router(state.clone());
        let start = Instant::now();
        let sent = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/chat/send")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(Body::from(r#"{"text":"只回复 OK"}"#))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(sent.status(), StatusCode::ACCEPTED);
        let user: oka_protocol::SendMessageResponse =
            serde_json::from_slice(&to_bytes(sent.into_body(), 1024).await.unwrap()).unwrap();
        let mut pending = None;
        let reply = timeout(Duration::from_secs(3), async {
            loop {
                if let ServerEvent::MessageUpsert { message } = events.recv().await.unwrap() {
                    if message.role != MessageRole::Assistant {
                        continue;
                    }
                    if message.status == MessageStatus::Complete {
                        break message;
                    }
                    assert_eq!(message.status, MessageStatus::Streaming);
                    assert!(message.blocks.is_empty());
                    pending = Some(message.id);
                }
            }
        })
        .await
        .unwrap();
        assert!(start.elapsed() >= Duration::from_millis(800));
        assert_eq!(pending.as_ref(), Some(&reply.id));
        assert_eq!(reply.reply_to_id.as_ref(), Some(&user.message_id));
        assert!(reply.thinking.is_none());
        assert!(matches!(reply.blocks.as_slice(), [MessageBlock::Text { markdown }] if markdown == "OK"));
        let data = state.inner.read().await;
        let original = data.messages.iter().find(|m| m.id == user.message_id).unwrap();
        assert!(original.reactions.is_empty());
    }

    #[tokio::test]
    async fn stop_does_not_publish_a_late_artifact() {
        let state = state::AppState::new(ServerMode::Server);
        let app = routes::build_router(state.clone());
        let mut events = state.events.subscribe();
        let initial = state.inner.read().await.artifacts.len();
        scenarios::spawn_mock_turn(state.clone(), "msg_seed_1".into(), "生成报告".into());
        tokio::time::timeout(std::time::Duration::from_secs(1), async {
            loop {
                if let oka_protocol::ServerEvent::MessageUpsert { message } =
                    events.recv().await.unwrap()
                {
                    if message.status == MessageStatus::Streaming {
                        break;
                    }
                }
            }
        })
        .await
        .unwrap();
        let stopped = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/v1/chat/stop")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stopped.status(), StatusCode::OK);
        tokio::time::sleep(std::time::Duration::from_millis(720)).await;
        let data = state.inner.read().await;
        assert_eq!(data.messages.last().unwrap().status, MessageStatus::Stopped);
        assert_eq!(data.tasks.first().unwrap().state, TaskState::Canceled);
        assert_eq!(data.artifacts.len(), initial);
    }

    #[tokio::test]
    async fn document_previews_and_downloads_have_matching_content() {
        let app = routes::build_router(state::AppState::new(ServerMode::Server));
        for (id, ext) in [("art_q4_report", "md"), ("art_q4_sheet", "tsv")] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("/v1/artifacts/{id}/preview"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            let payload: DocumentPreviewPayload =
                serde_json::from_slice(&to_bytes(response.into_body(), 16_384).await.unwrap())
                    .unwrap();
            let expected = if let Some(sheet) = payload.sheet {
                sheet.headers.join("\t")
            } else {
                let text = payload.text.unwrap();
                assert_eq!(
                    text.split('\u{c}').count(),
                    payload.page_count.unwrap() as usize
                );
                text.replace('\u{c}', "\n\n---\n\n")
            };
            let download = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(format!("/v1/artifacts/{id}/download"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                download.headers()[header::CONTENT_DISPOSITION],
                format!("attachment; filename=\"{id}.{ext}\"")
            );
            let body = to_bytes(download.into_body(), 16_384).await.unwrap();
            assert!(std::str::from_utf8(&body).unwrap().contains(&expected));
        }
    }
}
