#![allow(clippy::field_reassign_with_default)]

use std::{sync::Arc, time::Duration};

use oka_protocol::*;
use oka_server::{
    build_router, build_router_with_static, now_ms, open_account_store, spawn_effect_worker,
    AppConfig, CspConfig, EmbedTokenSigner, HostPool, SqliteAccountStore, TenantQuota,
    DEFAULT_LOCAL_WORKSPACE_ID,
};
use reqwest::StatusCode;
use tempfile::tempdir;

async fn spawn_hosted_test_server(
    cfg: AppConfig,
) -> (
    String,
    Arc<HostPool>,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    let store = open_account_store(&cfg.data_dir, cfg.account_db_url.as_deref())
        .await
        .unwrap();
    if let Some(owner) = &cfg.owner {
        store
            .sync_preset_owner(&owner.username, &owner.password, now_ms())
            .await
            .unwrap();
    }
    let secret = cfg
        .embed_secret
        .as_deref()
        .unwrap_or("test-hosted-master-secret-32-bytes!")
        .as_bytes()
        .to_vec();
    let (pool, eff_rx) = HostPool::from_app_config(&cfg, Some(store), &secret);
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router_with_static(Arc::clone(&pool), cfg.static_dir.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), pool, srv, worker)
}

async fn login(
    client: &reqwest::Client,
    base: &str,
    username: &str,
    password: &str,
) -> (StatusCode, serde_json::Value) {
    let resp = client
        .post(format!("{base}/v1/auth/login"))
        .json(&serde_json::json!({ "username": username, "password": password }))
        .send()
        .await
        .unwrap();
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.unwrap();
    (status, body)
}

#[tokio::test]
async fn server_mode_enforces_401_safe_bootstrap_login_logout_and_revocation() {
    let dir = tempdir().unwrap();
    let mut cfg = AppConfig::default();
    cfg.mode = ServerMode::Server;
    cfg.data_dir = dir.path().to_path_buf();
    cfg.embed_secret = Some("hosted-secret-0123456789abcdef01234".into());
    cfg.owner = Some(oka_server::OwnerConfig {
        username: "preset_owner".into(),
        password: "owner_strong_password".into(),
    });

    let (base, _pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();

    // 1. Unauthenticated GET /v1/bootstrap returns safe hosted metadata without tenant data
    let bs_resp = client.get(format!("{base}/v1/bootstrap")).send().await.unwrap();
    assert_eq!(bs_resp.status(), StatusCode::OK);
    let bs: BootstrapResponse = bs_resp.json().await.unwrap();
    assert_eq!(bs.server_mode, ServerMode::Server);
    assert!(!bs.is_mock);
    assert!(bs.capabilities.multi_user);
    assert_eq!(bs.auth_mode, Some(AuthMode::AccountHosted));
    assert!(bs.account_id.is_none());
    assert!(bs.workspace_id.is_none());
    assert!(bs.model_config_locked);
    assert!(bs.embed_enabled);

    // 2. Unauthenticated requests to ALL protected/tenant routes MUST return 401 (never fallback to local workspace!)
    for (method, path) in [
        ("GET", "/v1/auth/me"),
        ("GET", "/v1/chat/snapshot"),
        ("POST", "/v1/chat/send"),
        ("GET", "/v1/profile"),
        ("GET", "/v1/todos"),
        ("GET", "/v1/artifacts"),
        ("GET", "/v1/models/providers"),
        ("GET", "/v1/admin/users"),
        ("GET", "/v1/governor/tickets"),
        ("POST", "/v1/auth/embed-token"),
    ] {
        let req = match method {
            "POST" => client
                .post(format!("{base}{path}"))
                .json(&serde_json::json!({"text":"hi"})),
            _ => client.get(format!("{base}{path}")),
        };
        let r = req
            .header("x-oka-workspace", DEFAULT_LOCAL_WORKSPACE_ID.to_string())
            .send()
            .await
            .unwrap();
        assert_eq!(
            r.status(),
            StatusCode::UNAUTHORIZED,
            "{method} {path} must reject unauthenticated requests in ServerMode::Server"
        );
    }

    // Malformed / forged bearer tokens MUST fail with 401 even on /v1/bootstrap
    for bad in ["Bearer oka_tok_fake", "Bearer oka_s1.dead.beef", "Basic abc"] {
        let r = client
            .get(format!("{base}/v1/bootstrap"))
            .header("authorization", bad)
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED, "bad auth `{bad}`");
    }

    // 3. Invalid login rejected, valid owner login succeeds
    let (st_empty, _) = login(&client, &base, "", "pw").await;
    assert_eq!(st_empty, StatusCode::BAD_REQUEST);
    let (st_wrong, _) = login(&client, &base, "preset_owner", "wrong").await;
    assert_eq!(st_wrong, StatusCode::UNAUTHORIZED);

    let (st_ok, body) = login(&client, &base, "preset_owner", "owner_strong_password").await;
    assert_eq!(st_ok, StatusCode::OK);
    let login_res: LoginResponse = serde_json::from_value(body).unwrap();
    assert_eq!(login_res.role, "owner");
    assert!(!login_res.model_config_locked);
    assert!(login_res.account_id.is_some());
    assert!(login_res.workspace_id.is_some());
    assert!(login_res.expires_at_ms.is_some());

    // 4. GET /v1/auth/me and authenticated /v1/bootstrap succeed
    let me: AuthMeResponse = client
        .get(format!("{base}/v1/auth/me"))
        .bearer_auth(&login_res.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(me.authenticated);
    assert_eq!(me.role, Some(AccountRole::Owner));
    assert_eq!(me.auth_mode, AuthMode::AccountHosted);

    let bs_authed: BootstrapResponse = client
        .get(format!("{base}/v1/bootstrap"))
        .bearer_auth(&login_res.token)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bs_authed.role, Some(AccountRole::Owner));
    assert_eq!(bs_authed.account_id, login_res.account_id);
    assert_eq!(bs_authed.workspace_id, login_res.workspace_id);
    assert!(!bs_authed.model_config_locked);

    // 5. POST /v1/auth/logout genuinely revokes session token
    let logout_resp = client
        .post(format!("{base}/v1/auth/logout"))
        .bearer_auth(&login_res.token)
        .send()
        .await
        .unwrap();
    assert_eq!(logout_resp.status(), StatusCode::OK);

    let me_after = client
        .get(format!("{base}/v1/auth/me"))
        .bearer_auth(&login_res.token)
        .send()
        .await
        .unwrap();
    assert_eq!(me_after.status(), StatusCode::UNAUTHORIZED);

    srv.abort();
    worker.abort();
}

#[tokio::test]
async fn rbac_three_tier_hierarchy_and_workspace_isolation() {
    let dir = tempdir().unwrap();
    let mut cfg = AppConfig::default();
    cfg.mode = ServerMode::Server;
    cfg.data_dir = dir.path().to_path_buf();
    cfg.embed_secret = Some("rbac-test-secret-0123456789abcdef".into());
    cfg.owner = Some(oka_server::OwnerConfig {
        username: "root_owner".into(),
        password: "owner_pw".into(),
    });

    let (base, _pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();

    let (_, owner_json) = login(&client, &base, "root_owner", "owner_pw").await;
    let owner_tok = owner_json["token"].as_str().unwrap().to_string();
    let owner_id = owner_json["accountId"].as_str().unwrap().to_string();

    // Owner cannot create another owner
    let mk_owner = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "second_owner",
            "password": "pw",
            "role": "owner"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(mk_owner.status(), StatusCode::FORBIDDEN);

    // Owner creates admin1 and user1 + user2
    let admin1: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "admin1",
            "password": "admin1_pw",
            "role": "admin"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin1.role, AccountRole::Admin);

    let user1: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "user1",
            "password": "user1_pw",
            "role": "user",
            "tokenLimit": 500,
            "unlimited": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(user1.role, AccountRole::User);
    assert_eq!(user1.quota.token_limit, Some(500));

    // Owner cannot mutate/delete preset owner account via admin users API
    let touch_owner = client
        .delete(format!("{base}/v1/admin/users/{owner_id}"))
        .bearer_auth(&owner_tok)
        .send()
        .await
        .unwrap();
    assert_eq!(touch_owner.status(), StatusCode::FORBIDDEN);

    // Owner can manage admin1 (reset password + disable/re-enable)
    let rst_admin = client
        .post(format!("{base}/v1/admin/users/{}/password", admin1.id))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({ "password": "admin1_new_pw" }))
        .send()
        .await
        .unwrap();
    assert_eq!(rst_admin.status(), StatusCode::OK);

    // Owner creates admin2 so we can test admin1 cannot touch another admin
    let admin2: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "admin2",
            "password": "admin2_pw",
            "role": "admin"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let (_, admin_json) = login(&client, &base, "admin1", "admin1_new_pw").await;
    let admin_tok = admin_json["token"].as_str().unwrap().to_string();

    // Admin CANNOT touch another admin (403)
    assert_eq!(
        client
            .patch(format!("{base}/v1/admin/users/{}", admin2.id))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({ "enabled": false }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .delete(format!("{base}/v1/admin/users/{}", admin2.id))
            .bearer_auth(&admin_tok)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // Admin sees ONLY user accounts in list
    let admin_list: Vec<AccountView> = client
        .get(format!("{base}/v1/admin/users"))
        .bearer_auth(&admin_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin_list.len(), 1);
    assert_eq!(admin_list[0].id, user1.id);

    // Admin creates user2, but CANNOT create admin or owner
    let user2: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&admin_tok)
        .json(&serde_json::json!({
            "username": "user2",
            "password": "user2_pw"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(user2.role, AccountRole::User);

    for bad_role in ["admin", "owner"] {
        let r = client
            .post(format!("{base}/v1/admin/users"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({
                "username": format!("esc_{bad_role}"),
                "password": "pw",
                "role": bad_role
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::FORBIDDEN);
    }

    // Admin CANNOT touch owner or escalate user1 -> admin
    assert_eq!(
        client
            .patch(format!("{base}/v1/admin/users/{owner_id}"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({ "enabled": false }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .patch(format!("{base}/v1/admin/users/{}", user1.id))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({ "role": "admin" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // Admin CAN update user1 quota
    let updated_u1: AccountView = client
        .patch(format!("{base}/v1/admin/users/{}/quota", user1.id))
        .bearer_auth(&admin_tok)
        .json(&serde_json::json!({ "tokenLimit": 900, "unlimited": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(updated_u1.quota.token_limit, Some(900));

    // User1 logs in and checks workspace isolation & 403 locks
    let (_, u1_json) = login(&client, &base, "user1", "user1_pw").await;
    let u1_tok = u1_json["token"].as_str().unwrap().to_string();
    assert_eq!(u1_json["modelConfigLocked"], true);
    let (_, u2_json) = login(&client, &base, "user2", "user2_pw").await;
    let u2_tok = u2_json["token"].as_str().unwrap().to_string();

    // User1 gets 403 on ALL admin, governor, embed-token, and model mutation routes
    for (method, path, payload) in [
        ("GET", "/v1/admin/users", serde_json::json!(null)),
        ("POST", "/v1/admin/users", serde_json::json!({"username":"x","password":"y"})),
        ("GET", "/v1/governor/tickets", serde_json::json!(null)),
        ("GET", "/v1/governor/evals", serde_json::json!(null)),
        ("GET", "/v1/governor/policy", serde_json::json!(null)),
        ("POST", "/v1/governor/pause", serde_json::json!({"paused":true})),
        ("POST", "/v1/auth/embed-token", serde_json::json!({"workspaceId":"1","subject":"s"})),
        (
            "POST",
            "/v1/models/providers",
            serde_json::json!({"id":"custom","name":"Custom","api":"openai-completions","baseUrl":"https://api.example.com","apiKey":"sk-1"}),
        ),
        (
            "PUT",
            "/v1/models/routing",
            serde_json::json!({"primary":{"providerId":"faux","modelId":"faux-1"}}),
        ),
    ] {
        let req = match method {
            "POST" => client.post(format!("{base}{path}")).json(&payload),
            "PUT" => client.put(format!("{base}{path}")).json(&payload),
            _ => client.get(format!("{base}{path}")),
        };
        let r = req.bearer_auth(&u1_tok).send().await.unwrap();
        assert_eq!(
            r.status(),
            StatusCode::FORBIDDEN,
            "user role must get 403 on {method} {path}"
        );
    }

    // Workspace isolation: user1 todo is invisible to user2
    let t_u1 = client
        .post(format!("{base}/v1/todos"))
        .bearer_auth(&u1_tok)
        .json(&serde_json::json!({ "title": "user1 private goal" }))
        .send()
        .await
        .unwrap();
    assert_eq!(t_u1.status(), StatusCode::OK);

    let list_u2: Vec<TodoItem> = client
        .get(format!("{base}/v1/todos"))
        .bearer_auth(&u2_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(list_u2.is_empty());

    // Disabling user2 revokes active session immediately and blocks login
    let disable_u2 = client
        .patch(format!("{base}/v1/admin/users/{}", user2.id))
        .bearer_auth(&admin_tok)
        .json(&serde_json::json!({ "enabled": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(disable_u2.status(), StatusCode::OK);
    assert_eq!(
        client
            .get(format!("{base}/v1/auth/me"))
            .bearer_auth(&u2_tok)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let (st_disabled, dis_body) = login(&client, &base, "user2", "user2_pw").await;
    assert_eq!(st_disabled, StatusCode::FORBIDDEN);
    assert_eq!(dis_body["code"], "ACCOUNT_DISABLED");

    // Admin deletes user2
    assert_eq!(
        client
            .delete(format!("{base}/v1/admin/users/{}", user2.id))
            .bearer_auth(&admin_tok)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    // Embed token issuance: requires owner/admin OR X-Oka-Embed-Secret
    let secret_embed = client
        .post(format!("{base}/v1/auth/embed-token"))
        .header("x-oka-embed-secret", "rbac-test-secret-0123456789abcdef")
        .json(&serde_json::json!({
            "workspaceId": user1.workspace_id,
            "subject": "embed-sub",
            "ttlSec": 120
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(secret_embed.status(), StatusCode::OK);

    srv.abort();
    worker.abort();
}

#[tokio::test]
async fn quota_enforcement_deducts_llm_tokens_and_returns_402_quota_exceeded() {
    use axum::{http::StatusCode as AxumStatus, response::IntoResponse, routing::post, Router};

    // Mock Anthropic SSE endpoint reporting 140 input + 80 output = 220 tokens
    let mock_llm = Router::new().route(
        "/v1/messages",
        post(|| async {
            let sse = concat!(
                "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":140}}}\n\n",
                "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
                "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Quota tracked reply\"}}\n\n",
                "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":80}}\n\n",
                "event: message_stop\ndata: {}\n\n",
            );
            (
                AxumStatus::OK,
                [("content-type", "text/event-stream")],
                sse,
            )
                .into_response()
        }),
    );
    let llm_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_addr = llm_listener.local_addr().unwrap();
    let llm_srv = tokio::spawn(async move {
        let _ = axum::serve(llm_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let cfg = AppConfig::from_toml_str(&format!(
        r#"
mode = "server"
data_dir = {:?}
embed_secret = "quota-test-secret-0123456789abcdef"

[owner]
username = "owner"
password = "owner_password"

[[providers]]
id = "mock-ant"
name = "Mock Anthropic"
api = "anthropic-messages"
base_url = "http://{llm_addr}"
api_key = "sk-test-quota"
model_name = "claude-mock"
"#,
        dir.path().to_string_lossy()
    ))
    .unwrap();

    let (base, _pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();

    let (_, owner_json) = login(&client, &base, "owner", "owner_password").await;
    let owner_tok = owner_json["token"].as_str().unwrap().to_string();

    let user_q: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "quota_user",
            "password": "quota_user_pw",
            "role": "user",
            "tokenLimit": 200,
            "unlimited": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let (_, uq_json) = login(&client, &base, "quota_user", "quota_user_pw").await;
    let uq_tok = uq_json["token"].as_str().unwrap().to_string();

    // First send succeeds and consumes 220 tokens (> 200 limit)
    let s1 = client
        .post(format!("{base}/v1/chat/send"))
        .bearer_auth(&uq_tok)
        .json(&serde_json::json!({ "text": "hello quota" }))
        .send()
        .await
        .unwrap();
    assert_eq!(s1.status(), StatusCode::OK);

    // Wait for EffectWorker to finish LLM call and persist usage
    let mut observed_used = 0u64;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let me: AuthMeResponse = client
            .get(format!("{base}/v1/auth/me"))
            .bearer_auth(&uq_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        observed_used = me.quota.as_ref().map(|q| q.token_used).unwrap_or(0);
        if observed_used >= 220 {
            break;
        }
    }
    assert_eq!(observed_used, 220);

    // Second send MUST fail with 402 + code: "QUOTA_EXCEEDED"
    let s2 = client
        .post(format!("{base}/v1/chat/send"))
        .bearer_auth(&uq_tok)
        .json(&serde_json::json!({ "text": "blocked by quota" }))
        .send()
        .await
        .unwrap();
    assert_eq!(s2.status(), StatusCode::PAYMENT_REQUIRED);
    let err_json: serde_json::Value = s2.json().await.unwrap();
    assert_eq!(err_json["code"], "QUOTA_EXCEEDED");

    // Owner raises quota -> user can send again
    let raised = client
        .patch(format!("{base}/v1/admin/users/{}/quota", user_q.id))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({ "tokenLimit": 500, "unlimited": false }))
        .send()
        .await
        .unwrap();
    assert_eq!(raised.status(), StatusCode::OK);

    let s3 = client
        .post(format!("{base}/v1/chat/send"))
        .bearer_auth(&uq_tok)
        .json(&serde_json::json!({ "text": "allowed after top-up" }))
        .send()
        .await
        .unwrap();
    assert_eq!(s3.status(), StatusCode::OK);

    srv.abort();
    worker.abort();
    llm_srv.abort();
}

#[tokio::test]
async fn local_byok_vault_encryption_non_leakage_restart_persistence_and_static_csp() {
    let dir = tempdir().unwrap();
    let data_dir = dir.path().join("data");
    let static_dir = dir.path().join("web_oka");
    std::fs::create_dir_all(&static_dir).unwrap();
    std::fs::write(static_dir.join("index.html"), "<html><body>oka-web</body></html>").unwrap();

    // Use inline synthetic legacy config so tests never depend on local gitignored config.toml
    let raw_root_toml = r#"
[benchmark]
base_url = "https://bench.example.com/"
key = "sk-example-bench-000"
model_name = "demo-flash"

[compat]
base_url = "https://compat.example.com/v1"
key = "sk-example-compat-000"
model_name = "demo/model-free"
"#;
    let mut cfg = AppConfig::from_toml_str(raw_root_toml).unwrap();
    cfg.mode = ServerMode::Local;
    cfg.data_dir = data_dir.clone();
    cfg.frame_ancestors = vec!["'self'".into(), "https://sidebar.host.example".into()];
    cfg.static_dir = Some(static_dir.clone());
    let master_secret = b"local-byok-vault-test-master-secret-32b!";

    // Boot 1: upsert custom BYOK provider with API key & verify encryption + non-leakage
    {
        let store = Arc::new(SqliteAccountStore::open(&data_dir.join("accounts.sqlite")).unwrap());
        let (pool, eff_rx) = HostPool::from_app_config(&cfg, Some(store), master_secret);
        let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
        let app = build_router_with_static(Arc::clone(&pool), cfg.static_dir.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        // Static ServeDir serves index.html with configured CSP frame-ancestors
        let html_resp = client.get(format!("{base}/")).send().await.unwrap();
        assert_eq!(html_resp.status(), StatusCode::OK);
        let csp = html_resp
            .headers()
            .get("content-security-policy")
            .unwrap()
            .to_str()
            .unwrap();
        assert_eq!(csp, "frame-ancestors 'self' https://sidebar.host.example");
        assert!(html_resp.text().await.unwrap().contains("oka-web"));

        // Unknown /v1/* route returns JSON 404 (not ServeDir HTML)
        let nf = client
            .get(format!("{base}/v1/does-not-exist"))
            .send()
            .await
            .unwrap();
        assert_eq!(nf.status(), StatusCode::NOT_FOUND);
        let nf_json: serde_json::Value = nf.json().await.unwrap();
        assert_eq!(nf_json["code"], "NOT_FOUND");

        // Legacy root config.toml providers are loaded and keys are NEVER leaked
        let initial_providers_raw = client
            .get(format!("{base}/v1/models/providers"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(initial_providers_raw.contains("benchmark"));
        assert!(initial_providers_raw.contains("compat"));
        assert!(!initial_providers_raw.contains("sk-example-bench-000"));
        assert!(!initial_providers_raw.contains("sk-example-compat-000"));

        // Local BYOK upsert custom provider (no login required!)
        let secret_key = "sk-byok-super-secret-value-999";
        let upsert_resp = client
            .post(format!("{base}/v1/models/providers"))
            .json(&UpsertProviderRequest {
                id: "my-openai".into(),
                name: "My OpenAI".into(),
                api: "openai-responses".into(),
                base_url: "https://api.openai.com/v1".into(),
                api_key: Some(secret_key.into()),
                enabled: true,
                models: vec![ModelOption {
                    id: "gpt-4.1".into(),
                    label: "GPT-4.1".into(),
                    context_window: 1_000_000,
                    supports_vision: true,
                }],
            })
            .send()
            .await
            .unwrap();
        assert_eq!(upsert_resp.status(), StatusCode::OK);
        let upsert_body = upsert_resp.text().await.unwrap();
        assert!(!upsert_body.contains(secret_key), "POST must never echo raw key");
        let saved: ModelProviderConfig = serde_json::from_str(&upsert_body).unwrap();
        assert!(saved.has_key);

        let route_resp = client
            .put(format!("{base}/v1/models/routing"))
            .json(&ModelRoutingConfig::new_single(ModelRef {
                provider_id: "my-openai".into(),
                model_id: "gpt-4.1".into(),
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(route_resp.status(), StatusCode::OK);

        // Verify SQLite vault_credentials stores encrypted ciphertext (NOT plaintext secret_key)
        let db_path = data_dir.join(format!("{DEFAULT_LOCAL_WORKSPACE_ID}.sqlite"));
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        let (nonce, ct): (Vec<u8>, Vec<u8>) = conn
            .query_row(
                "SELECT nonce, ciphertext FROM vault_credentials WHERE name = 'provider_key:my-openai'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(nonce.len(), 12);
        assert!(!String::from_utf8_lossy(&ct).contains(secret_key));

        srv.abort();
        worker.abort();
    }

    // Boot 2: fresh HostPool reopens same data_dir and decrypts vaulted BYOK key + routing!
    {
        let store = Arc::new(SqliteAccountStore::open(&data_dir.join("accounts.sqlite")).unwrap());
        let (pool, eff_rx) = HostPool::from_app_config(&cfg, Some(store), master_secret);
        let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
        let app = build_router(Arc::clone(&pool));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        let providers_raw = client
            .get(format!("{base}/v1/models/providers"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(!providers_raw.contains("sk-byok-super-secret-value-999"));
        let providers: Vec<ModelProviderConfig> = serde_json::from_str(&providers_raw).unwrap();
        let custom = providers.iter().find(|p| p.id == "my-openai").unwrap();
        assert!(custom.has_key);

        let routing: ModelRoutingConfig = client
            .get(format!("{base}/v1/models/routing"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert_eq!(routing.primary.provider_id, "my-openai");
        assert_eq!(routing.primary.model_id, "gpt-4.1");

        // Verify decrypted key is loaded into TenantDomainView for runtime LLM calls
        let tenant = pool
            .get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID)
            .await
            .unwrap();
        let dom = tenant.domain.read().await;
        assert_eq!(
            dom.provider_keys.get("my-openai").map(String::as_str),
            Some("sk-byok-super-secret-value-999")
        );
        drop(dom);

        // Updating baseUrl via PUT /v1/models/providers without apiKey preserves existing Vault key!
        let put_no_key = client
            .put(format!("{base}/v1/models/providers"))
            .json(&UpsertProviderRequest {
                id: "my-openai".into(),
                name: "My OpenAI Updated".into(),
                api: "openai-responses".into(),
                base_url: "https://proxy.example.com/v1".into(),
                api_key: None,
                enabled: true,
                models: Vec::new(),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(put_no_key.status(), StatusCode::OK);
        let updated: ModelProviderConfig = put_no_key.json().await.unwrap();
        assert!(updated.has_key);
        assert_eq!(updated.base_url, "https://proxy.example.com/v1");
        assert_eq!(updated.models.len(), 1);
        assert_eq!(
            tenant.domain.read().await.provider_keys.get("my-openai").map(String::as_str),
            Some("sk-byok-super-secret-value-999")
        );

        // Delete config-seeded `compat` provider and verify `/v1` exact path + unknown test 404
        assert_eq!(
            client
                .get(format!("{base}/v1"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .post(format!("{base}/v1/models/providers/nonexistent/test"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            client
                .delete(format!("{base}/v1/models/providers/compat"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::OK
        );
        assert_eq!(
            client
                .post(format!("{base}/v1/models/providers/compat/test"))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::NOT_FOUND
        );

        srv.abort();
        worker.abort();
    }

    // Boot 3: deleted config-seeded `compat` provider & its key MUST NOT resurrect across restart!
    {
        let store = Arc::new(SqliteAccountStore::open(&data_dir.join("accounts.sqlite")).unwrap());
        let (pool, eff_rx) = HostPool::from_app_config(&cfg, Some(store), master_secret);
        let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
        let app = build_router(Arc::clone(&pool));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base = format!("http://{addr}");
        let client = reqwest::Client::new();

        let providers: Vec<ModelProviderConfig> = client
            .get(format!("{base}/v1/models/providers"))
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(providers.iter().all(|p| p.id != "compat"), "deleted compat must stay deleted");
        assert!(providers.iter().any(|p| p.id == "benchmark"));
        assert!(providers.iter().any(|p| p.id == "my-openai"));

        let tenant = pool
            .get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID)
            .await
            .unwrap();
        assert!(
            !tenant.domain.read().await.provider_keys.contains_key("compat"),
            "deleted config key must not be reloaded"
        );

        srv.abort();
        worker.abort();
    }
}

#[tokio::test]
async fn hostpool_new_server_mode_rejects_unauthenticated_even_without_account_store() {
    let dir = tempdir().unwrap();
    let signer = EmbedTokenSigner::from_secret(b"no-accounts-server-mode-secret-32");
    let (pool, _rx) = HostPool::new(
        ServerMode::Server,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
    );
    let app = build_router(pool);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let client = reqwest::Client::new();
    let resp = client
        .get(format!("http://{addr}/v1/chat/snapshot"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
    srv.abort();
}

#[tokio::test]
async fn security_and_quota_hardening_workspace_collision_embed_scope_empty_chat_and_tool_loop_halt() {
    use axum::{http::StatusCode as AxumStatus, response::IntoResponse, routing::post, Router};
    use std::sync::atomic::{AtomicUsize, Ordering};

    let llm_calls = Arc::new(AtomicUsize::new(0));
    let calls_srv = Arc::clone(&llm_calls);
    let mock_llm = Router::new().route(
        "/v1/messages",
        post(move || {
            let calls = Arc::clone(&calls_srv);
            async move {
                calls.fetch_add(1, Ordering::SeqCst);
                // Turn 1 uses 250 tokens (> 200 quota) and requests tool_use `ls`.
                let sse = concat!(
                    "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":180}}}\n\n",
                    "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_q1\",\"name\":\"ls\"}}\n\n",
                    "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{}\"}}\n\n",
                    "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":70}}\n\n",
                    "event: message_stop\ndata: {}\n\n",
                );
                (
                    AxumStatus::OK,
                    [("content-type", "text/event-stream")],
                    sse,
                )
                    .into_response()
            }
        }),
    );
    let llm_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let llm_addr = llm_listener.local_addr().unwrap();
    let llm_srv = tokio::spawn(async move {
        let _ = axum::serve(llm_listener, mock_llm).await;
    });

    let dir = tempdir().unwrap();
    let cfg = AppConfig::from_toml_str(&format!(
        r#"
mode = "server"
data_dir = {:?}
embed_secret = "hardening-test-secret-0123456789abc"

[owner]
username = "owner"
password = "owner_password"

[[providers]]
id = "mock-ant"
name = "Mock Anthropic"
api = "anthropic-messages"
base_url = "http://{llm_addr}"
api_key = "sk-test-hardening"
model_name = "claude-mock"
"#,
        dir.path().to_string_lossy()
    ))
    .unwrap();

    let (base, _pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();

    let (_, owner_json) = login(&client, &base, "owner", "owner_password").await;
    let owner_tok = owner_json["token"].as_str().unwrap().to_string();
    let owner_ws = owner_json["workspaceId"].as_str().unwrap().to_string();

    let admin: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "sec_admin",
            "password": "sec_admin_pw",
            "role": "admin"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let (_, admin_json) = login(&client, &base, "sec_admin", "sec_admin_pw").await;
    let admin_tok = admin_json["token"].as_str().unwrap().to_string();

    // 1. Reject duplicate workspaceId and oversized tokenLimit
    assert_eq!(
        client
            .post(format!("{base}/v1/admin/users"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({
                "username": "hijacker",
                "password": "pw",
                "workspaceId": owner_ws
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/admin/users"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({
                "username": "overflow_u",
                "password": "pw",
                "tokenLimit": u64::MAX,
                "unlimited": false
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // 2. Admin CANNOT mint embed-token for owner's workspace or with `admin` scope
    assert_eq!(
        client
            .post(format!("{base}/v1/auth/embed-token"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({
                "workspaceId": owner_ws,
                "subject": "evil"
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .post(format!("{base}/v1/auth/embed-token"))
            .bearer_auth(&admin_tok)
            .json(&serde_json::json!({
                "workspaceId": "00000000000000000000000000000099",
                "subject": "evil",
                "scopes": ["admin"]
            }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    // Reject empty workspaceId/subject
    assert_eq!(
        client
            .post(format!("{base}/v1/auth/embed-token"))
            .bearer_auth(&owner_tok)
            .json(&serde_json::json!({ "workspaceId": "", "subject": "s" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // 3. Create limited user (limit = 200); empty send_chat returns 400
    let _u: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&admin_tok)
        .json(&serde_json::json!({
            "username": "loop_u",
            "password": "loop_u_pw",
            "tokenLimit": 200,
            "unlimited": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(admin.role, AccountRole::Admin);
    let (_, u_json) = login(&client, &base, "loop_u", "loop_u_pw").await;
    let u_tok = u_json["token"].as_str().unwrap().to_string();

    assert_eq!(
        client
            .post(format!("{base}/v1/chat/send"))
            .bearer_auth(&u_tok)
            .json(&serde_json::json!({ "text": "   " }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::BAD_REQUEST
    );

    // 4. Multi-turn ToolUse halts on Turn 2 once Turn 1 exhausts quota (only 1 upstream LLM call!)
    assert_eq!(
        client
            .post(format!("{base}/v1/chat/send"))
            .bearer_auth(&u_tok)
            .json(&serde_json::json!({ "text": "list files" }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );

    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(50)).await;
        let snap: ChatSnapshotResponse = client
            .get(format!("{base}/v1/chat/snapshot"))
            .bearer_auth(&u_tok)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if snap.tasks.iter().any(|t| t.state == TaskState::Failed) {
            break;
        }
    }
    assert_eq!(
        llm_calls.load(Ordering::SeqCst),
        1,
        "Turn 2 must NOT call upstream LLM once Turn 1 exhausted quota"
    );

    srv.abort();
    worker.abort();
    llm_srv.abort();
}

#[tokio::test]
async fn scoped_download_tickets_and_thread_default_title_consistency() {
    use oka_server::{DownloadTicketClaims, DownloadTicketSigner};

    let dir = tempdir().unwrap();
    let mut cfg = AppConfig::default();
    cfg.mode = ServerMode::Server;
    cfg.data_dir = dir.path().to_path_buf();
    cfg.embed_secret = Some("download-ticket-test-secret-01234567".into());
    cfg.owner = Some(oka_server::OwnerConfig {
        username: "owner".into(),
        password: "owner_pw".into(),
    });

    let (base, pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();

    let (_, owner_json) = login(&client, &base, "owner", "owner_pw").await;
    let owner_tok = owner_json["token"].as_str().unwrap().to_string();

    let u1: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({ "username": "dl_u1", "password": "pw1" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let u2: AccountView = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({ "username": "dl_u2", "password": "pw2" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let (_, u1_json) = login(&client, &base, "dl_u1", "pw1").await;
    let u1_tok = u1_json["token"].as_str().unwrap().to_string();
    let (_, u2_json) = login(&client, &base, "dl_u2", "pw2").await;
    let u2_tok = u2_json["token"].as_str().unwrap().to_string();

    // Thread default title consistency: omitted or empty title -> "新旁聊"
    let thr_omitted: ChatThread = client
        .post(format!("{base}/v1/threads"))
        .bearer_auth(&u1_tok)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(thr_omitted.title, "新旁聊");

    let thr_blank: ChatThread = client
        .post(format!("{base}/v1/threads"))
        .bearer_auth(&u1_tok)
        .json(&serde_json::json!({ "title": "   " }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(thr_blank.title, "新旁聊");

    // Upload two files in u1 and one artifact in u1
    let boundary = "----dlTicketBoundary123";
    let make_multipart = |name: &str, bytes: &[u8]| {
        let mut body = Vec::new();
        body.extend_from_slice(
            format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
        );
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        body
    };
    let rec_a: UploadReceipt = client
        .post(format!("{base}/v1/uploads"))
        .bearer_auth(&u1_tok)
        .header("content-type", format!("multipart/form-data; boundary={boundary}"))
        .body(make_multipart("alpha.bin", b"ALPHA_PAYLOAD_DATA"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let rec_b: UploadReceipt = client
        .post(format!("{base}/v1/uploads"))
        .bearer_auth(&u1_tok)
        .header("content-type", format!("multipart/form-data; boundary={boundary}"))
        .body(make_multipart("beta.bin", b"BETA_PAYLOAD_DATA"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Seed an artifact in u1 workspace
    let ws1 = oka_store::WorkspaceId(u128::from_str_radix(&u1.workspace_id, 16).unwrap());
    let tenant1 = pool.get_or_open_tenant(ws1).await.unwrap();
    let art = Artifact {
        id: "art_dl_test".into(),
        task_id: "task_1".into(),
        task_title: "t".into(),
        kind: ArtifactKind::File,
        title: "report.bin".into(),
        rel_path: "report.bin".into(),
        mime: "application/octet-stream".into(),
        size: 16,
        preview_mode: ArtifactPreviewMode::DownloadOnly,
        download_url: "/v1/artifacts/art_dl_test/download".into(),
        thumbnail_url: None,
        page_count: None,
        snapshot_id: None,
        thread_id: Some("main".into()),
        message_id: None,
        created_at: now_ms(),
    };
    std::fs::write(tenant1.artifact_file_path(&art.id), b"ARTIFACT_BODY_16").unwrap();
    let art_db = art.clone();
    pool.tenant_tx(&tenant1, move |tx, _, _| {
        oka_server::workspace_db::save_artifact(tx, &art_db)
    })
    .await
    .unwrap();
    tenant1.domain.write().await.artifacts.push(art);

    // 1. Unauthenticated ticket mint -> 401
    assert_eq!(
        client
            .post(format!("{base}/v1/auth/download-ticket"))
            .json(&serde_json::json!({ "path": format!("/v1/uploads/{}", rec_a.id) }))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // 2. Invalid path rejected with 400
    for bad_path in [
        "",
        "/v1/admin/users",
        "/v1/uploads/../etc/passwd",
        "/v1/uploads/upl_1?extra=1",
        "/v1/artifacts/art_1",
    ] {
        assert_eq!(
            client
                .post(format!("{base}/v1/auth/download-ticket"))
                .bearer_auth(&u1_tok)
                .json(&serde_json::json!({ "path": bad_path }))
                .send()
                .await
                .unwrap()
                .status(),
            StatusCode::BAD_REQUEST,
            "bad path `{bad_path}` must be 400"
        );
    }

    // 3. Mint ticket for upload A -> downloads WITHOUT Bearer header
    let upl_ticket_res: serde_json::Value = client
        .post(format!("{base}/v1/auth/download-ticket"))
        .bearer_auth(&u1_tok)
        .json(&serde_json::json!({ "path": format!("/v1/uploads/{}", rec_a.id) }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let upl_ticket = upl_ticket_res["ticket"].as_str().unwrap().to_string();

    let dl_a = client
        .get(format!("{base}/v1/uploads/{}?ticket={}", rec_a.id, upl_ticket))
        .send()
        .await
        .unwrap();
    assert_eq!(dl_a.status(), StatusCode::OK);
    assert_eq!(dl_a.bytes().await.unwrap().as_ref(), b"ALPHA_PAYLOAD_DATA");

    // 4. Scoped binding: upload A ticket CANNOT download upload B or artifact (403)
    assert_eq!(
        client
            .get(format!("{base}/v1/uploads/{}?ticket={}", rec_b.id, upl_ticket))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        client
            .get(format!("{base}/v1/artifacts/art_dl_test/download?ticket={}", upl_ticket))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );

    // 5. Mint ticket for artifact -> downloads WITHOUT Bearer header
    let art_ticket_res: serde_json::Value = client
        .post(format!("{base}/v1/auth/download-ticket"))
        .bearer_auth(&u1_tok)
        .json(&serde_json::json!({ "path": "/v1/artifacts/art_dl_test/download" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let art_ticket = art_ticket_res["ticket"].as_str().unwrap().to_string();

    let dl_art = client
        .get(format!("{base}/v1/artifacts/art_dl_test/download?ticket={}", art_ticket))
        .send()
        .await
        .unwrap();
    assert_eq!(dl_art.status(), StatusCode::OK);
    assert_eq!(dl_art.bytes().await.unwrap().as_ref(), b"ARTIFACT_BODY_16");

    // 6. Cross-workspace isolation: u2 ticket for u1's upload ID -> bound to u2's workspace -> 404
    let u2_ticket_res: serde_json::Value = client
        .post(format!("{base}/v1/auth/download-ticket"))
        .bearer_auth(&u2_tok)
        .json(&serde_json::json!({ "path": format!("/v1/uploads/{}", rec_a.id) }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let u2_ticket = u2_ticket_res["ticket"].as_str().unwrap().to_string();
    assert_eq!(
        client
            .get(format!("{base}/v1/uploads/{}?ticket={}", rec_a.id, u2_ticket))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    let _ = u2.id;

    // 7. Tampered / empty / expired ticket -> 401
    assert_eq!(
        client
            .get(format!("{base}/v1/uploads/{}?ticket={}00", rec_a.id, upl_ticket))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .get(format!("{base}/v1/uploads/{}?ticket=", rec_a.id))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let signer = DownloadTicketSigner::from_master_secret(b"download-ticket-test-secret-01234567");
    let expired_ticket = signer.sign(&DownloadTicketClaims {
        jti: "dt_exp".into(),
        workspace_id: u1.workspace_id.clone(),
        path: format!("/v1/uploads/{}", rec_a.id),
        expires_at_ms: now_ms() - 1000,
    });
    assert_eq!(
        client
            .get(format!("{base}/v1/uploads/{}?ticket={}", rec_a.id, expired_ticket))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );

    srv.abort();
    worker.abort();
}

#[tokio::test]
async fn example_configs_parse_and_ticket_supports_head_requests() {
    let local_toml = include_str!("../../../deploy/config.example.toml");
    let local_cfg = AppConfig::from_toml_str(local_toml).expect("config.example.toml must parse");
    assert_eq!(local_cfg.mode, ServerMode::Local);
    assert!(local_cfg.owner.is_none());
    assert!(local_cfg.embed_secret.is_none());
    assert!(!local_cfg.frame_ancestors.is_empty());

    let cloud_toml = include_str!("../../../deploy/cloud-config.example.toml");
    let cloud_cfg = AppConfig::from_toml_str(cloud_toml).expect("cloud-config.example.toml must parse");
    assert_eq!(cloud_cfg.mode, ServerMode::Server);
    assert!(cloud_cfg.owner.is_some());
    assert!(cloud_cfg.embed_secret.is_some());
    assert!(!cloud_cfg.frame_ancestors.is_empty());
    assert!(!cloud_cfg.providers.is_empty());

    let dir = tempdir().unwrap();
    let mut cfg = AppConfig::default();
    cfg.mode = ServerMode::Server;
    cfg.data_dir = dir.path().to_path_buf();
    cfg.embed_secret = Some("head-ticket-test-secret-01234567".into());
    cfg.owner = Some(oka_server::OwnerConfig {
        username: "owner".into(),
        password: "test-owner-pass".into(),
    });
    let (base, pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();
    let (_, login_json) = login(&client, &base, "owner", "test-owner-pass").await;
    let tok = login_json["token"].as_str().unwrap().to_string();

    let boundary = "----headTicketBoundary123";
    let mut body = Vec::new();
    body.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"head.bin\"\r\nContent-Type: application/octet-stream\r\n\r\n").as_bytes(),
    );
    body.extend_from_slice(b"HEAD_BYTES_12");
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    let upl: serde_json::Value = client
        .post(format!("{base}/v1/uploads"))
        .bearer_auth(&tok)
        .header(reqwest::header::CONTENT_TYPE, format!("multipart/form-data; boundary={boundary}"))
        .body(body)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let upl_id = upl["id"].as_str().unwrap().to_string();

    let ticket_res: serde_json::Value = client
        .post(format!("{base}/v1/auth/download-ticket"))
        .bearer_auth(&tok)
        .json(&serde_json::json!({ "path": format!("/v1/uploads/{upl_id}") }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ticket = ticket_res["ticket"].as_str().unwrap();

    let head_res = client
        .head(format!("{base}/v1/uploads/{upl_id}?ticket={ticket}"))
        .send()
        .await
        .unwrap();
    assert_eq!(head_res.status(), StatusCode::OK);
    assert_eq!(
        head_res.headers().get(reqwest::header::CONTENT_LENGTH).and_then(|v| v.to_str().ok()),
        Some("13")
    );
    assert!(head_res.bytes().await.unwrap().is_empty());

    drop(pool);
    srv.abort();
    worker.abort();
}

#[tokio::test]
async fn models_discover_supports_direct_key_vault_key_and_locks_users() {
    use axum::{routing::get, Json, Router};
    use std::sync::Arc;
    use tokio::sync::Mutex;

    let last_auth = Arc::new(Mutex::new(None::<String>));
    let auth_cap = last_auth.clone();
    let mock_app = Router::new().route(
        "/v1/models",
        get(move |headers: axum::http::HeaderMap| {
            let auth_cap = auth_cap.clone();
            async move {
                let auth = headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                *auth_cap.lock().await = auth;
                Json(serde_json::json!({
                    "data": [
                        { "id": "deepseek-chat", "display_name": "DeepSeek Chat", "context_window": 64000 },
                        { "id": "gpt-4.1" },
                        { "id": "deepseek-chat" }
                    ]
                }))
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = listener.local_addr().unwrap();
    let mock_srv = tokio::spawn(async move {
        let _ = axum::serve(listener, mock_app).await;
    });
    let mock_base = format!("http://{mock_addr}");

    let dir = tempdir().unwrap();
    let mut cfg = AppConfig::default();
    cfg.mode = ServerMode::Server;
    cfg.data_dir = dir.path().to_path_buf();
    cfg.owner = Some(oka_server::OwnerConfig {
        username: "owner".into(),
        password: "test-owner-pass".into(),
    });
    let (base, pool, srv, worker) = spawn_hosted_test_server(cfg).await;
    let client = reqwest::Client::new();
    let (_, owner_json) = login(&client, &base, "owner", "test-owner-pass").await;
    let owner_tok = owner_json["token"].as_str().unwrap().to_string();

    // 1. Direct API key discovery against mock /v1/models (deduped + display_name preserved)
    let disc: serde_json::Value = client
        .post(format!("{base}/v1/models/discover"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "api": "openai-completions",
            "baseUrl": mock_base,
            "apiKey": "sk-direct-discover"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(disc["ok"], true);
    let models = disc["models"].as_array().unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0]["id"], "deepseek-chat");
    assert_eq!(models[0]["label"], "DeepSeek Chat");
    assert_eq!(models[0]["contextWindow"], 64000);
    assert_eq!(models[1]["id"], "gpt-4.1");
    assert_eq!(last_auth.lock().await.as_deref(), Some("Bearer sk-direct-discover"));

    // 2. Save provider with Vault key, then discover with providerId and NO apiKey
    let up = client
        .post(format!("{base}/v1/models/providers"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "id": "vault-prov",
            "name": "Vault Provider",
            "api": "openai-completions",
            "baseUrl": format!("{mock_base}/v1"),
            "apiKey": "sk-vault-secret-999",
            "enabled": true,
            "models": [{ "id": "gpt-4.1", "label": "gpt-4.1", "contextWindow": 128000, "supportsVision": true }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(up.status(), StatusCode::OK);
    *last_auth.lock().await = None;

    let disc_vault: serde_json::Value = client
        .post(format!("{base}/v1/models/discover"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "api": "openai-completions",
            "baseUrl": format!("{mock_base}/v1"),
            "providerId": "vault-prov"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(disc_vault["ok"], true);
    assert_eq!(last_auth.lock().await.as_deref(), Some("Bearer sk-vault-secret-999"));

    // 3. Regular user with modelConfigLocked MUST receive 403 FORBIDDEN
    let _u = client
        .post(format!("{base}/v1/admin/users"))
        .bearer_auth(&owner_tok)
        .json(&serde_json::json!({
            "username": "member",
            "password": "member-pass-123",
            "role": "user",
            "unlimited": true
        }))
        .send()
        .await
        .unwrap();
    let (_, user_json) = login(&client, &base, "member", "member-pass-123").await;
    let user_tok = user_json["token"].as_str().unwrap().to_string();
    let locked_res = client
        .post(format!("{base}/v1/models/discover"))
        .bearer_auth(&user_tok)
        .json(&serde_json::json!({
            "api": "openai-completions",
            "baseUrl": mock_base,
            "apiKey": "sk-forbidden"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(locked_res.status(), StatusCode::FORBIDDEN);

    mock_srv.abort();
    drop(pool);
    srv.abort();
    worker.abort();
}
