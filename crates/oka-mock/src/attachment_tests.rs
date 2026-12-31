use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode, header},
    response::Response,
};
use oka_protocol::ServerMode;
use serde_json::{Value, json};
use tower::ServiceExt;

use crate::{routes::build_router, state::AppState};

async fn request(app: &Router, req: Request<Body>) -> Response {
    app.clone().oneshot(req).await.unwrap()
}

async fn read_json(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 1024 * 1024).await.unwrap()).unwrap()
}

async fn upload(app: &Router, name: &str, bytes: &[u8]) -> Value {
    let mut multipart = format!(
        "--oka\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n"
    ).into_bytes();
    multipart.extend_from_slice(bytes);
    multipart.extend_from_slice(b"\r\n--oka--\r\n");
    let res = request(
        app,
        Request::post("/v1/uploads")
            .header(header::CONTENT_TYPE, "multipart/form-data; boundary=oka")
            .body(Body::from(multipart))
            .unwrap(),
    )
    .await;
    assert_eq!(res.status(), StatusCode::CREATED);
    let receipt = read_json(res).await;
    assert_eq!(receipt["name"], name);
    assert_eq!(receipt["size"], bytes.len());
    assert_eq!(
        receipt["url"],
        format!("/v1/uploads/{}", receipt["id"].as_str().unwrap())
    );
    receipt
}

async fn send(app: &Router, files: Value) -> Response {
    request(
        app,
        Request::post("/v1/chat/send")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                json!({"text": "留一份原件", "attachments": files, "mockReply":"已收到"})
                    .to_string(),
            ))
            .unwrap(),
    )
    .await
}

async fn get(app: &Router, url: &str) -> Response {
    request(app, Request::get(url).body(Body::empty()).unwrap()).await
}

#[tokio::test]
async fn only_sent_originals_and_their_source_messages_survive_restart() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("test.sqlite");
    let open = || build_router(AppState::open(ServerMode::Local, &db).unwrap());
    let app = open();
    let bytes = [0, 255, 127, 16, 37, 0, 10, 13, 42];
    let file = upload(&app, "原件 1.bin", &bytes).await;
    let same_name = upload(&app, "原件 1.bin", b"other").await;
    let pending = upload(&app, "temp.bin", b"not sent").await;
    let url = file["url"].as_str().unwrap();
    assert_eq!(get(&app, url).await.status(), StatusCode::NOT_FOUND);

    // A failed multi-file send cannot expose any original or consume valid receipts.
    let mut bad = same_name.clone();
    bad["size"] = json!(42);
    assert_eq!(
        send(&app, json!([file, bad])).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(get(&app, url).await.status(), StatusCode::NOT_FOUND);
    let mut untrusted = file.clone();
    untrusted["url"] = json!("https://example.invalid/foreign.bin");
    let sent = send(&app, json!([untrusted, same_name])).await;
    assert_eq!(sent.status(), StatusCode::ACCEPTED);
    let message_id = read_json(sent).await["messageId"].clone();
    assert_eq!(
        send(&app, json!([same_name])).await.status(),
        StatusCode::NOT_FOUND
    );
    let unrelated = send(&app, json!([])).await;
    assert_eq!(unrelated.status(), StatusCode::ACCEPTED);
    let unrelated_id = read_json(unrelated).await["messageId"].clone();
    drop(app);

    let app = open();
    let chat = read_json(get(&app, "/v1/chat/snapshot").await).await;
    let messages = chat["messages"].as_array().unwrap();
    let matching: Vec<_> = messages.iter().filter(|m| m["id"] == message_id).collect();
    assert_eq!(matching.len(), 1);
    assert!(!messages.iter().any(|m| m["id"] == unrelated_id));
    assert_eq!(matching[0]["blocks"][0]["markdown"], "留一份原件");
    assert_eq!(matching[0]["attachments"][0]["url"], url);
    assert_eq!(matching[0]["attachments"][1]["id"], same_name["id"]);
    for (receipt, expected) in [(&file, bytes.as_slice()), (&same_name, &b"other"[..])] {
        let result = get(&app, receipt["url"].as_str().unwrap()).await;
        assert_eq!(result.status(), StatusCode::OK);
        assert_eq!(
            result.headers()[header::CONTENT_TYPE],
            "application/octet-stream"
        );
        assert_eq!(result.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(
            result.headers()[header::CONTENT_DISPOSITION],
            "attachment; filename*=UTF-8''%E5%8E%9F%E4%BB%B6%201.bin"
        );
        assert_eq!(
            &to_bytes(result.into_body(), 1024).await.unwrap()[..],
            expected
        );
    }
    assert_eq!(
        send(&app, json!([pending])).await.status(),
        StatusCode::NOT_FOUND
    );
    let reset = request(
        &app,
        Request::post("/v1/chat/reset").body(Body::empty()).unwrap(),
    )
    .await;
    assert!(reset.status().is_success());
    drop(app);
    let app = open();
    assert_eq!(get(&app, url).await.status(), StatusCode::NOT_FOUND);
    let chat = read_json(get(&app, "/v1/chat/snapshot").await).await;
    assert!(
        !chat["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["id"] == message_id)
    );
}

#[tokio::test]
async fn cancellation_removes_staged_uploads_but_cannot_remove_sent_originals() {
    let app = build_router(AppState::new(ServerMode::Server));
    let file = upload(&app, "cancel.txt", b"cancel").await;
    let cancel = |receipt: &Value| {
        Request::delete(receipt["url"].as_str().unwrap())
            .body(Body::empty())
            .unwrap()
    };
    assert_eq!(
        request(&app, cancel(&file)).await.status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        send(&app, json!([file])).await.status(),
        StatusCode::NOT_FOUND
    );
    let sent = upload(&app, "sent.txt", b"sent").await;
    assert_eq!(
        send(&app, json!([sent])).await.status(),
        StatusCode::ACCEPTED
    );
    assert_eq!(
        request(&app, cancel(&sent)).await.status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        get(&app, sent["url"].as_str().unwrap()).await.status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn mock_library_only_serves_loopback_origins() {
    let app = build_router(AppState::new(ServerMode::Server));
    let file = upload(&app, "test.bin", b"test").await;
    assert_eq!(
        send(&app, json!([file])).await.status(),
        StatusCode::ACCEPTED
    );
    for (name, value, status) in [
        (header::ORIGIN, "http://127.0.0.1:3090", StatusCode::OK),
        (header::ORIGIN, "http://localhost:3000", StatusCode::OK),
        (header::HOST, "127.0.0.1:3090", StatusCode::OK),
        (
            header::ORIGIN,
            "https://example.invalid",
            StatusCode::FORBIDDEN,
        ),
        (header::HOST, "example.invalid", StatusCode::FORBIDDEN),
    ] {
        let res = request(
            &app,
            Request::get(file["url"].as_str().unwrap())
                .header(name, value)
                .body(Body::empty())
                .unwrap(),
        )
        .await;
        assert_eq!(res.status(), status);
    }
}

#[tokio::test]
async fn recovered_uploads_merge_by_timestamp_without_marking_live_turns_as_restored() {
    let dir = tempfile::tempdir().unwrap();
    let db = dir.path().join("restart.sqlite");
    let open = || build_router(AppState::open(ServerMode::Local, &db).unwrap());
    let app = open();
    let mut ids = Vec::new();
    for name in ["old.txt", "a.txt", "b.txt"] {
        let file = upload(&app, name, name.as_bytes()).await;
        let sent = send(&app, json!([file])).await;
        ids.push(read_json(sent).await["messageId"].clone());
    }
    drop(app);

    // Simulate one older upload, then two newer uploads sharing a timestamp.
    let recent = crate::state::now_ms();
    let conn = rusqlite::Connection::open(&db).unwrap();
    for (id, time) in ids.iter().zip([recent - 86_400_000, recent, recent]) {
        conn.execute(
            "UPDATE upload_messages SET message = json_set(message, '$.createdAt', ?) WHERE id = ?",
            rusqlite::params![time, id.as_str().unwrap()],
        )
        .unwrap();
    }
    drop(conn);

    let app = open();
    let snapshot = read_json(get(&app, "/v1/chat/snapshot").await).await;
    let messages = snapshot["messages"].as_array().unwrap();
    assert!(messages.windows(2).all(
        |pair| pair[0]["createdAt"].as_i64().unwrap() <= pair[1]["createdAt"].as_i64().unwrap()
    ));
    assert_eq!(messages[0]["id"], ids[0]);
    assert_eq!(messages[1]["id"], "msg_seed_1");
    assert_eq!(messages[2]["id"], "msg_seed_2");
    assert_eq!(messages[3]["id"], ids[1]);
    assert_eq!(messages[4]["id"], ids[2]);
    assert_eq!(snapshot["restoredMessageIds"], json!(ids));

    let file = upload(&app, "live.txt", b"live").await;
    assert_eq!(
        send(&app, json!([file])).await.status(),
        StatusCode::ACCEPTED
    );
    let live = read_json(get(&app, "/v1/chat/snapshot").await).await;
    assert_eq!(live["restoredMessageIds"], json!(ids));
    let reset = request(
        &app,
        Request::post("/v1/chat/reset").body(Body::empty()).unwrap(),
    )
    .await;
    assert!(reset.status().is_success());
    let cleared = read_json(get(&app, "/v1/chat/snapshot").await).await;
    assert!(cleared.get("restoredMessageIds").is_none());
}
