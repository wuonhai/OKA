use std::{convert::Infallible, sync::Arc, time::{Duration, Instant}};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, FromRequestParts, Multipart, Path, Query, Request, State},
    http::{header, request::Parts, HeaderMap, HeaderValue, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{delete, get, patch, post, put},
    Json, Router,
};
use bytes::Bytes;
use futures_core::Stream;
use oka_durable::{
    CoreCommand, DecisionAnswer, DurableEngine, DurableTx, InboxPriority, SignalDeliveryResult,
    SqliteDurableTx, SubmitDraft, SubmitResult,
};
use oka_governor::{
    EndCause, GovernorEngine, GovernorError, GovernorTx, Policy, ReportKind, RouteDecision,
    TriggerInput,
};
use oka_protocol::*;
use oka_runtime::{ExecutionEnv, RuntimeSandboxPolicy};
use oka_store::{DecisionId, EvalId, ReplayResult, ShortName, TicketId, TriggerId, WorkspaceId};
use serde::Deserialize;
use serde_json::json;
use tokio_stream::{wrappers::ReceiverStream, StreamExt};
use tower_http::{
    cors::{Any, CorsLayer},
    services::ServeDir,
};

use crate::{
    accounts::{
        authorize_create_account, authorize_list_accounts, authorize_target_account_mutation,
        AccountError, SessionTokenClaims, DEFAULT_SESSION_TTL_MS,
    },
    alwayson::{
        apply_governor_decision, compute_next_run_at_tz, dispatch_ticket_followup, dry_run_watcher,
        ApplyDecisionError,
    },
    docs_engine,
    governor_store::{
        delete_schedule, delete_watcher, list_schedules, list_watchers, save_schedule, save_watcher,
        SqliteGovernorTx,
    },
    host_pool::{
        build_agent_config_with_sandbox, now_ms, short_id, DownloadTicketClaims, EmbedTokenClaims,
        HostPool, TenantState, DEFAULT_LOCAL_WORKSPACE_ID, DOWNLOAD_TICKET_TTL_MS,
    },
    workspace_db::{self, MAIN_THREAD_ID},
};

#[derive(Debug, Clone)]
pub struct AuthContext {
    pub authenticated: bool,
    pub account_id: Option<String>,
    pub username: Option<String>,
    pub role: AccountRole,
    pub auth_mode: AuthMode,
    pub workspace_id: WorkspaceId,
    pub model_config_locked: bool,
    pub quota: Option<AccountQuotaView>,
    pub expires_at_ms: Option<i64>,
    pub session_jti: Option<String>,
    pub is_embed: bool,
    pub embed_scopes: Vec<String>,
}

pub fn resolve_static_web_dir(configured: Option<&std::path::Path>) -> Option<std::path::PathBuf> {
    let exe_rel = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join("web/oka")));
    configured
        .map(std::path::Path::to_path_buf)
        .into_iter()
        .chain(exe_rel)
        .chain([
            std::path::PathBuf::from("web/oka"),
            std::path::PathBuf::from("dist/oka-release/web/oka"),
            std::path::PathBuf::from("dist/web/oka"),
        ])
        .find(|dir| dir.join("index.html").is_file())
}

async fn api_not_found() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "endpoint not found", "code": "NOT_FOUND" })),
    )
}

pub fn build_router(pool: Arc<HostPool>) -> Router {
    build_router_with_static(pool, None)
}

pub fn build_router_with_static(
    pool: Arc<HostPool>,
    static_dir: Option<std::path::PathBuf>,
) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(Any)
        .allow_methods(Any)
        .allow_headers(Any);
    let csp_header = pool.csp.header_value();

    let mut router = Router::new()
        // Health & Bootstrap & Auth
        .route("/health", get(health))
        .route("/v1/bootstrap", get(get_bootstrap))
        .route("/v1/events", get(sse_events))
        .route("/v1/auth/login", post(auth_login))
        .route("/v1/auth/logout", post(auth_logout))
        .route("/v1/auth/me", get(auth_me))
        .route("/v1/auth/embed-token", post(issue_embed_token))
        .route("/v1/auth/download-ticket", post(issue_download_ticket))
        // Admin Account Management (RBAC: owner > admin; user -> 403)
        .route("/v1/admin/users", get(admin_list_users).post(admin_create_user))
        .route("/v1/admin/users/{id}", patch(admin_update_user).delete(admin_delete_user))
        .route("/v1/admin/users/{id}/password", post(admin_reset_user_password))
        .route("/v1/admin/users/{id}/quota", patch(admin_set_user_quota).post(admin_set_user_quota))
        .route("/v1/profile", get(get_profile).patch(patch_profile))
        // Chat, Threads, Search, Reactions, Decisions, Tasks, Snapshots
        .route("/v1/chat/snapshot", get(get_chat_snapshot))
        .route("/v1/chat/search", get(search_chat))
        .route("/v1/chat/send", post(send_chat))
        .route("/v1/chat/stop", post(stop_chat))
        .route("/v1/chat/compact", post(compact_chat))
        .route("/v1/chat/reset", post(reset_chat))
        .route("/v1/threads", get(list_threads_route).post(create_thread_route))
        .route("/v1/threads/{id}", patch(update_thread_route).delete(delete_thread_route))
        .route("/v1/threads/{id}/messages", get(list_thread_messages_route))
        .route("/v1/search", get(search_workspace_route))
        .route("/v1/messages/{id}/reactions", post(toggle_reaction))
        .route("/v1/messages/{id}/reactions/me", put(set_my_reaction))
        .route("/v1/tasks", get(list_tasks))
        .route("/v1/tasks/{id}/inbox/{inbox_id}/promote", post(promote_inbox))
        .route("/v1/decisions/{id}/resolve", post(resolve_decision))
        .route("/v1/snapshots", get(list_snapshots))
        .route("/v1/snapshots/{id}/restore", post(restore_snapshot))
        // Uploads & Artifacts & Preview
        .route(
            "/v1/uploads",
            post(upload_file).layer(DefaultBodyLimit::max(docs_engine::MAX_UPLOAD_BODY_BYTES)),
        )
        .route("/v1/uploads/{id}", get(get_upload).delete(delete_upload))
        .route("/v1/artifacts", get(list_artifacts))
        .route("/v1/artifacts/batch-delete", post(batch_delete_artifacts))
        .route("/v1/artifacts/{id}", delete(delete_artifact))
        .route("/v1/artifacts/{id}/preview", get(preview_artifact))
        .route("/v1/artifacts/{id}/download", get(download_artifact))
        // Schedules, Todos, Live Watchers
        .route("/v1/schedules", get(list_schedules_route).post(create_schedule))
        .route("/v1/schedules/{id}", patch(update_schedule).delete(delete_schedule_route))
        .route("/v1/schedules/{id}/runs", get(list_schedule_runs))
        .route("/v1/todos", get(list_todos).post(create_todo))
        .route("/v1/todos/{id}", patch(update_todo).delete(delete_todo))
        .route("/v1/watchers", get(list_watchers_route).post(create_watcher))
        .route("/v1/watchers/dry-run", post(dry_run_watcher_route))
        .route("/v1/watchers/{id}", patch(update_watcher).delete(delete_watcher_route))
        .route("/v1/watchers/{id}/history", get(list_watcher_history))
        // Transparent Memory (nested path support)
        .route("/v1/memory/docs", get(list_memory_docs))
        .route(
            "/v1/memory/docs/{*path}",
            get(read_memory_doc).put(write_memory_doc).delete(delete_memory_doc),
        )
        .route("/v1/memory/search", get(search_memory))
        .route("/v1/memory/reflect", post(reflect_memory))
        .route("/v1/memory/snapshots", get(list_memory_snapshots))
        .route("/v1/memory/snapshots/{id}/rollback", post(rollback_memory))
        // Models, Usage, MCP, Skills, Sandbox, Triage, Channels, Remote, Speech
        .route(
            "/v1/models/providers",
            get(list_providers).post(upsert_provider).put(upsert_provider),
        )
        .route(
            "/v1/models/providers/{id}",
            axum::routing::put(upsert_provider_by_id).delete(delete_provider),
        )
        .route("/v1/models/providers/{id}/test", post(test_provider))
        .route("/v1/models/discover", post(discover_provider_models))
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
        // Governor Trigger Ingestion & Full Governance Management Surface
        .route("/v1/governor/trigger", post(ingest_governor_trigger))
        .route("/v1/governor/decide", post(governor_decide))
        .route("/v1/governor/handback", post(governor_handback))
        .route("/v1/governor/report", post(governor_report))
        .route("/v1/governor/policy", get(get_governor_policy).put(put_governor_policy))
        .route("/v1/governor/pause", post(set_governor_pause))
        .route("/v1/governor/tickets", get(list_governor_tickets))
        .route("/v1/governor/evals", get(list_governor_evals))
        .route("/v1", axum::routing::any(api_not_found))
        .route("/v1/{*rest}", axum::routing::any(api_not_found));

    if let Some(site) = static_dir.filter(|p| p.join("index.html").is_file()) {
        router = router.fallback_service(ServeDir::new(site).precompressed_br().precompressed_gzip());
    }

    router
        .layer(middleware::from_fn(move |req: Request<Body>, next: Next| {
            let csp = csp_header.clone();
            async move {
                let mut resp = next.run(req).await;
                if let Ok(val) = HeaderValue::from_str(&csp) {
                    resp.headers_mut().insert(header::CONTENT_SECURITY_POLICY, val);
                }
                resp
            }
        }))
        .layer(cors)
        .with_state(pool)
}

fn parse_workspace_id(s: &str) -> Option<WorkspaceId> {
    let cleaned = s.trim().replace('-', "");
    if cleaned.is_empty() {
        return None;
    }
    u128::from_str_radix(&cleaned, 16).ok().map(WorkspaceId)
}

fn workspace_id_from_raw(raw: &str) -> WorkspaceId {
    parse_workspace_id(raw).unwrap_or_else(|| {
        let h = blake3::hash(raw.as_bytes());
        let mut arr = [0u8; 16];
        arr.copy_from_slice(&h.as_bytes()[..16]);
        WorkspaceId::from_bytes(arr)
    })
}

fn extract_bearer_token(headers: &HeaderMap) -> Result<Option<&str>, Response> {
    let Some(raw_val) = headers.get(header::AUTHORIZATION) else {
        return Ok(None);
    };
    let Ok(s) = raw_val.to_str() else {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid authorization header", "code": "UNAUTHORIZED" })),
        )
            .into_response());
    };
    let trimmed = s.trim();
    if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
        let tok = trimmed[7..].trim();
        if !tok.is_empty() {
            return Ok(Some(tok));
        }
    }
    Err((
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "invalid bearer authorization header", "code": "UNAUTHORIZED" })),
    )
        .into_response())
}

fn account_error_response(err: AccountError) -> Response {
    match err {
        AccountError::InvalidCredentials => (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid username or password", "code": "INVALID_CREDENTIALS" })),
        )
            .into_response(),
        AccountError::AccountDisabled => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "account is disabled", "code": "ACCOUNT_DISABLED" })),
        )
            .into_response(),
        AccountError::DuplicateUsername => (
            StatusCode::CONFLICT,
            Json(json!({ "error": "username already exists", "code": "DUPLICATE_USERNAME" })),
        )
            .into_response(),
        AccountError::WorkspaceConflict => (
            StatusCode::CONFLICT,
            Json(json!({ "error": "workspaceId is already assigned to another account", "code": "WORKSPACE_CONFLICT" })),
        )
            .into_response(),
        AccountError::NotFound => (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "account not found", "code": "NOT_FOUND" })),
        )
            .into_response(),
        AccountError::Forbidden { code, message } => (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": message, "code": code })),
        )
            .into_response(),
        AccountError::Validation(msg) => (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": msg, "code": "VALIDATION_ERROR" })),
        )
            .into_response(),
        AccountError::QuotaExceeded(quota) => (
            StatusCode::PAYMENT_REQUIRED,
            Json(json!({
                "error": "account token quota exceeded",
                "code": "QUOTA_EXCEEDED",
                "quota": quota
            })),
        )
            .into_response(),
        AccountError::Backend(msg) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": msg, "code": "INTERNAL_ERROR" })),
        )
            .into_response(),
    }
}

async fn resolve_auth(pool: &HostPool, headers: &HeaderMap) -> Result<AuthContext, Response> {
    let ts = now_ms();
    let default_auth_mode = match pool.server_mode {
        ServerMode::Server => AuthMode::AccountHosted,
        ServerMode::Local => AuthMode::LocalByok,
    };

    if let Some(tok) = extract_bearer_token(headers)? {
        if tok.starts_with("oka_s1.") {
            let Some(claims) = pool.session_signer.verify(tok, ts) else {
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "invalid or expired session token", "code": "UNAUTHORIZED" })),
                )
                    .into_response());
            };
            let Some(store) = pool.account_store() else {
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "account store unavailable", "code": "UNAUTHORIZED" })),
                )
                    .into_response());
            };
            let validated = store
                .validate_session(&claims.jti, ts)
                .await
                .map_err(account_error_response)?;
            let Some((account, expires_at_ms)) = validated else {
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "session revoked or expired", "code": "SESSION_REVOKED" })),
                )
                    .into_response());
            };
            let ws_id = parse_workspace_id(&account.workspace_id).ok_or_else(|| {
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "corrupt account workspace id" })),
                )
                    .into_response()
            })?;
            let model_config_locked =
                pool.server_mode == ServerMode::Server && account.role == AccountRole::User;
            return Ok(AuthContext {
                authenticated: true,
                account_id: Some(account.id),
                username: Some(account.username),
                role: account.role,
                auth_mode: default_auth_mode,
                workspace_id: ws_id,
                model_config_locked,
                quota: Some(account.quota),
                expires_at_ms: Some(expires_at_ms),
                session_jti: Some(claims.jti),
                is_embed: false,
                embed_scopes: Vec::new(),
            });
        }

        if tok.contains('.') {
            let Some(claims) = pool.signer.verify(tok, ts) else {
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "invalid or expired embed token", "code": "UNAUTHORIZED" })),
                )
                    .into_response());
            };
            if claims.workspace_id.trim().is_empty() {
                return Err((
                    StatusCode::UNAUTHORIZED,
                    Json(json!({ "error": "embed token missing workspaceId", "code": "UNAUTHORIZED" })),
                )
                    .into_response());
            }
            let ws_id = workspace_id_from_raw(&claims.workspace_id);
            let role = if claims.scopes.iter().any(|s| s == "admin") {
                AccountRole::Admin
            } else {
                AccountRole::User
            };
            let model_config_locked =
                pool.server_mode == ServerMode::Server && role == AccountRole::User;
            return Ok(AuthContext {
                authenticated: true,
                account_id: None,
                username: Some(claims.subject),
                role,
                auth_mode: default_auth_mode,
                workspace_id: ws_id,
                model_config_locked,
                quota: None,
                expires_at_ms: Some(claims.expires_at_ms),
                session_jti: None,
                is_embed: true,
                embed_scopes: claims.scopes,
            });
        }

        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid or unsupported bearer token", "code": "UNAUTHORIZED" })),
        )
            .into_response());
    }

    if pool.server_mode == ServerMode::Server {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "authentication required", "code": "UNAUTHORIZED" })),
        )
            .into_response());
    }

    let ws_id = headers
        .get("x-oka-workspace")
        .and_then(|v| v.to_str().ok())
        .filter(|s| !s.trim().is_empty())
        .map(workspace_id_from_raw)
        .unwrap_or(DEFAULT_LOCAL_WORKSPACE_ID);

    Ok(AuthContext {
        authenticated: true,
        account_id: None,
        username: Some("local".into()),
        role: AccountRole::Owner,
        auth_mode: AuthMode::LocalByok,
        workspace_id: ws_id,
        model_config_locked: false,
        quota: None,
        expires_at_ms: None,
        session_jti: None,
        is_embed: false,
        embed_scopes: Vec::new(),
    })
}

async fn resolve_tenant_with_auth(
    pool: &HostPool,
    headers: &HeaderMap,
) -> Result<(Arc<TenantState>, AuthContext), Response> {
    let ts = now_ms();
    let auth = resolve_auth(pool, headers).await?;
    let tenant = pool.get_or_open_tenant(auth.workspace_id).await.map_err(|e| {
        (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
    })?;
    if let Some(ref aid) = auth.account_id {
        tenant.set_bound_account_id(aid);
    }
    if !tenant.quota.lock().expect("quota lock").check_and_record_request(ts) {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": "tenant request rate quota exceeded", "code": "RATE_LIMITED" })),
        )
            .into_response());
    }
    Ok((tenant, auth))
}

async fn resolve_tenant(
    pool: &HostPool,
    headers: &HeaderMap,
) -> Result<Arc<TenantState>, Response> {
    let (tenant, _) = resolve_tenant_with_auth(pool, headers).await?;
    Ok(tenant)
}

async fn require_governor_access(
    pool: &HostPool,
    headers: &HeaderMap,
) -> Result<Arc<TenantState>, Response> {
    let (tenant, auth) = resolve_tenant_with_auth(pool, headers).await?;
    if pool.server_mode == ServerMode::Server
        && auth.role == AccountRole::User
        && !auth
            .embed_scopes
            .iter()
            .any(|s| s == "governor" || s == "admin")
    {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "governor management requires admin or owner role",
                "code": "FORBIDDEN"
            })),
        )
            .into_response());
    }
    Ok(tenant)
}

fn require_model_config_unlocked(auth: &AuthContext) -> Result<(), Response> {
    if auth.model_config_locked {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": "model configuration is locked for user accounts in hosted mode",
                "code": "MODEL_CONFIG_LOCKED"
            })),
        )
            .into_response());
    }
    Ok(())
}

pub struct AuthenticatedTenant(pub Arc<TenantState>, pub AuthContext);

impl FromRequestParts<Arc<HostPool>> for AuthenticatedTenant {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<HostPool>,
    ) -> Result<Self, Self::Rejection> {
        let (tenant, auth) = resolve_tenant_with_auth(state, &parts.headers).await?;
        Ok(Self(tenant, auth))
    }
}

pub struct RequireAdmin(pub AuthContext);

impl FromRequestParts<Arc<HostPool>> for RequireAdmin {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<HostPool>,
    ) -> Result<Self, Self::Rejection> {
        let (_, auth) = resolve_tenant_with_auth(state, &parts.headers).await?;
        require_admin_or_owner_session(&auth)?;
        Ok(Self(auth))
    }
}

pub struct RequireGovernor(pub Arc<TenantState>);

impl FromRequestParts<Arc<HostPool>> for RequireGovernor {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<HostPool>,
    ) -> Result<Self, Self::Rejection> {
        let tenant = require_governor_access(state, &parts.headers).await?;
        Ok(Self(tenant))
    }
}

pub struct RequireModelUnlocked(pub Arc<TenantState>);

impl FromRequestParts<Arc<HostPool>> for RequireModelUnlocked {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<HostPool>,
    ) -> Result<Self, Self::Rejection> {
        let (tenant, auth) = resolve_tenant_with_auth(state, &parts.headers).await?;
        require_model_config_unlocked(&auth)?;
        Ok(Self(tenant))
    }
}

pub struct RequireEmbedIssuer(pub Option<AuthContext>);

impl FromRequestParts<Arc<HostPool>> for RequireEmbedIssuer {
    type Rejection = Response;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &Arc<HostPool>,
    ) -> Result<Self, Self::Rejection> {
        if state.server_mode == ServerMode::Server {
            let secret_ok = parts
                .headers
                .get("x-oka-embed-secret")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|s| state.verify_embed_secret(s));
            if !secret_ok {
                let auth = resolve_auth(state, &parts.headers).await?;
                if auth.is_embed || auth.role == AccountRole::User {
                    return Err((
                        StatusCode::FORBIDDEN,
                        Json(json!({ "error": "forbidden: issuing embed tokens requires admin or owner", "code": "FORBIDDEN" })),
                    )
                        .into_response());
                }
                return Ok(Self(Some(auth)));
            }
        }
        Ok(Self(None))
    }
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({
        "status": "ok",
        "service": "oka-server",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn get_bootstrap(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<BootstrapResponse>, Response> {
    let has_auth_hdr = headers.contains_key(header::AUTHORIZATION);
    if pool.server_mode == ServerMode::Server && !has_auth_hdr {
        return Ok(Json(BootstrapResponse {
            version: env!("CARGO_PKG_VERSION").into(),
            server_mode: ServerMode::Server,
            is_mock: false,
            capabilities: ServerCapabilities {
                multi_user: true,
                e2ee_remote: true,
                local_cua: false,
                local_fs_watcher: false,
                speech_transcribe_ready: false,
            },
            profile: UserProfile {
                user_name: String::new(),
                assistant_name: "oka".into(),
                communication_style: "concise".into(),
                onboarding_completed: false,
            },
            remote_status: RemoteStatusView {
                enabled: false,
                relay_url: String::new(),
                relay_connected: false,
                lan_addresses: Vec::new(),
                online_devices: 0,
                pending_pairings: 0,
                devices: Vec::new(),
            },
            account_id: None,
            workspace_id: None,
            role: None,
            auth_mode: Some(AuthMode::AccountHosted),
            model_config_locked: true,
            quota: None,
            embed_enabled: pool.embed_enabled,
        }));
    }

    let (tenant, auth) = resolve_tenant_with_auth(&pool, &headers).await?;
    let dom = tenant.domain.read().await;
    Ok(Json(BootstrapResponse {
        version: env!("CARGO_PKG_VERSION").into(),
        server_mode: pool.server_mode,
        is_mock: false,
        capabilities: dom.capabilities(pool.server_mode),
        profile: dom.profile.clone(),
        remote_status: dom.remote.clone(),
        account_id: auth.account_id,
        workspace_id: Some(auth.workspace_id.to_string()),
        role: Some(auth.role),
        auth_mode: Some(auth.auth_mode),
        model_config_locked: auth.model_config_locked,
        quota: auth.quota,
        embed_enabled: pool.embed_enabled,
    }))
}

#[derive(Deserialize, Default)]
struct EventsQuery {
    #[serde(default)]
    after_seq: Option<u64>,
}

async fn sse_events(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<EventsQuery>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let sub = pool.hub.subscribe_managed(tenant.ws_id);
    let after_seq = q.after_seq.unwrap_or(0);

    let mut replay_frames: Vec<(u64, String)> = Vec::new();
    let mut resync_required = false;
    let mut cursor = after_seq;

    if after_seq > 0 {
        match sub.ring().replay_after(after_seq) {
            ReplayResult::Frames(frames) => {
                for f in frames {
                    cursor = cursor.max(f.seq);
                    if let Some(data) = extract_sse_data(&f.bytes) {
                        replay_frames.push((f.seq, data));
                    }
                }
            }
            ReplayResult::GapDetected { .. } => {
                let db_events = tenant.read_events_after(after_seq, 2000);
                if let Some((first_seq, _)) = db_events.first() {
                    if *first_seq > after_seq + 1 {
                        resync_required = true;
                    }
                } else if sub.ring().latest_seq() > after_seq {
                    resync_required = true;
                }
                for (seq, bytes) in db_events {
                    cursor = cursor.max(seq);
                    replay_frames.push((seq, String::from_utf8_lossy(&bytes).into_owned()));
                }
            }
        }
    } else {
        cursor = sub.ring().latest_seq();
    }

    let hello_json = {
        let dom = tenant.domain.read().await;
        let hello = ServerEvent::Hello {
            server_mode: pool.server_mode,
            is_mock: false,
            capabilities: dom.capabilities(pool.server_mode),
            active_task_ids: dom
                .tasks
                .iter()
                .filter(|t| matches!(t.state, TaskState::Running | TaskState::WaitingDecision))
                .map(|t| t.task_id.clone())
                .collect(),
        };
        let mut v = serde_json::to_value(hello).unwrap_or_else(|_| json!({}));
        if resync_required {
            if let Some(obj) = v.get_mut("payload").and_then(|p| p.as_object_mut()) {
                obj.insert("resyncRequired".into(), json!(true));
            }
        }
        v.to_string()
    };

    let initial = tokio_stream::once(Ok(Event::default().event("hello").data(hello_json)));
    let replays = tokio_stream::iter(
        replay_frames
            .into_iter()
            .map(|(seq, data)| Ok(Event::default().event("oka").id(seq.to_string()).data(data))),
    );

    let live_stream = tokio_stream::wrappers::UnboundedReceiverStream::new({
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<Result<Event, Infallible>>();
        let ring = Arc::clone(sub.ring());
        let mut last = cursor;
        tokio::spawn(async move {
            let _hold_sub = sub;
            loop {
                ring.notified().await;
                if let ReplayResult::Frames(frames) = ring.replay_after(last) {
                    for f in frames {
                        last = last.max(f.seq);
                        if let Some(data) = extract_sse_data(&f.bytes) {
                            if tx
                                .send(Ok(Event::default()
                                    .event("oka")
                                    .id(f.seq.to_string())
                                    .data(data)))
                                .is_err()
                            {
                                return;
                            }
                        }
                    }
                }
            }
        });
        rx
    });

    Ok(Sse::new(initial.chain(replays).chain(live_stream)).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("ping"),
    ))
}

fn extract_sse_data(frame: &Bytes) -> Option<String> {
    let s = std::str::from_utf8(frame).ok()?;
    for line in s.lines() {
        if let Some(rest) = line.strip_prefix("data: ") {
            return Some(rest.to_string());
        }
    }
    None
}

async fn auth_login(
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<LoginRequest>,
) -> Response {
    if req.username.trim().is_empty() || req.password.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "username and password required", "code": "VALIDATION_ERROR" })),
        )
            .into_response();
    }
    let Some(store) = pool.account_store() else {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "account store not configured", "code": "AUTH_UNAVAILABLE" })),
        )
            .into_response();
    };
    let ts = now_ms();
    let acc = match store.authenticate(&req.username, &req.password, ts).await {
        Ok(a) => a,
        Err(e) => return account_error_response(e),
    };
    let jti = short_id("jti");
    let expires_at_ms = ts + DEFAULT_SESSION_TTL_MS;
    if let Err(e) = store.create_session(&jti, &acc.id, expires_at_ms, ts).await {
        return account_error_response(e);
    }
    let claims = SessionTokenClaims {
        jti,
        account_id: acc.id.clone(),
        username: acc.username.clone(),
        role: acc.role,
        workspace_id: acc.workspace_id.clone(),
        expires_at_ms,
    };
    let token = pool.session_signer.sign(&claims);
    let model_config_locked =
        pool.server_mode == ServerMode::Server && acc.role == AccountRole::User;
    Json(LoginResponse {
        token,
        username: acc.username,
        role: acc.role.as_str().to_string(),
        account_id: Some(acc.id),
        workspace_id: Some(acc.workspace_id),
        expires_at_ms: Some(expires_at_ms),
        quota: Some(acc.quota),
        model_config_locked,
    })
    .into_response()
}

async fn auth_logout(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let auth = resolve_auth(&pool, &headers).await?;
    if let (Some(store), Some(jti)) = (pool.account_store(), auth.session_jti.as_deref()) {
        store
            .revoke_session(jti, now_ms())
            .await
            .map_err(account_error_response)?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn auth_me(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<AuthMeResponse>, Response> {
    let (_tenant, auth) = resolve_tenant_with_auth(&pool, &headers).await?;
    Ok(Json(AuthMeResponse {
        authenticated: auth.authenticated,
        account_id: auth.account_id,
        username: auth.username,
        role: Some(auth.role),
        workspace_id: auth.workspace_id.to_string(),
        auth_mode: auth.auth_mode,
        model_config_locked: auth.model_config_locked,
        quota: auth.quota,
        expires_at_ms: auth.expires_at_ms,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssueEmbedTokenRequest {
    workspace_id: String,
    subject: String,
    #[serde(default = "default_embed_ttl")]
    ttl_sec: i64,
    #[serde(default)]
    scopes: Vec<String>,
}

fn default_embed_ttl() -> i64 {
    3600
}

async fn issue_embed_token(
    RequireEmbedIssuer(issuer_auth): RequireEmbedIssuer,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<IssueEmbedTokenRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    if req.workspace_id.trim().is_empty() || req.subject.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "workspaceId and subject are required", "code": "VALIDATION_ERROR" })),
        )
            .into_response());
    }
    if pool.server_mode == ServerMode::Server {
        if let Some(auth) = issuer_auth {
            if auth.role == AccountRole::Admin {
                if req.scopes.iter().any(|s| s == "admin") {
                    return Err((
                        StatusCode::FORBIDDEN,
                        Json(json!({ "error": "admin cannot mint admin-scoped embed tokens", "code": "ROLE_ESCALATION_FORBIDDEN" })),
                    )
                        .into_response());
                }
                if let Some(store) = pool.account_store() {
                    let target_ws = workspace_id_from_raw(&req.workspace_id).to_string();
                    if let Some(target_acc) = store
                        .get_account_by_workspace(&target_ws)
                        .await
                        .map_err(account_error_response)?
                    {
                        if target_acc.role != AccountRole::User {
                            return Err((
                                StatusCode::FORBIDDEN,
                                Json(json!({ "error": "admin cannot issue embed tokens for owner or admin workspaces", "code": "FORBIDDEN" })),
                            )
                                .into_response());
                        }
                    }
                }
            }
        }
    }
    let expires_at_ms = now_ms() + req.ttl_sec.max(10) * 1000;
    let claims = EmbedTokenClaims {
        workspace_id: req.workspace_id,
        subject: req.subject,
        expires_at_ms,
        scopes: req.scopes,
    };
    let token = pool.signer.sign(&claims);
    Ok(Json(json!({ "token": token, "expiresAtMs": expires_at_ms })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssueDownloadTicketRequest {
    path: String,
}

#[derive(Deserialize, Default)]
struct DownloadTicketQuery {
    #[serde(default)]
    ticket: Option<String>,
}

fn canonicalize_download_ticket_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains("..")
        || trimmed.contains('\\')
    {
        return None;
    }
    if let Some(id) = trimmed.strip_prefix("/v1/uploads/") {
        if docs_engine::is_safe_id(id) {
            return Some(format!("/v1/uploads/{id}"));
        }
    } else if let Some(rest) = trimmed.strip_prefix("/v1/artifacts/") {
        if let Some(id) = rest.strip_suffix("/download") {
            if docs_engine::is_safe_id(id) {
                return Some(format!("/v1/artifacts/{id}/download"));
            }
        }
    }
    None
}

async fn issue_download_ticket(
    AuthenticatedTenant(_tenant, auth): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<IssueDownloadTicketRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let Some(canonical_path) = canonicalize_download_ticket_path(&req.path) else {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "path must be /v1/uploads/{id} or /v1/artifacts/{id}/download",
                "code": "VALIDATION_ERROR"
            })),
        )
            .into_response());
    };
    let ts = now_ms();
    let expires_at_ms = ts + DOWNLOAD_TICKET_TTL_MS;
    let claims = DownloadTicketClaims {
        jti: short_id("dt"),
        workspace_id: auth.workspace_id.to_string(),
        path: canonical_path.clone(),
        expires_at_ms,
    };
    let ticket = pool.download_ticket_signer.sign(&claims);
    Ok(Json(json!({
        "ticket": ticket,
        "expiresAtMs": expires_at_ms,
        "path": canonical_path
    })))
}

async fn resolve_tenant_for_download(
    pool: &HostPool,
    headers: &HeaderMap,
    ticket: Option<&str>,
    expected_path: &str,
) -> Result<Arc<TenantState>, Response> {
    if let Some(raw_ticket) = ticket {
        let trimmed = raw_ticket.trim();
        let ts = now_ms();
        let Some(claims) = (!trimmed.is_empty())
            .then(|| pool.download_ticket_signer.verify(trimmed, ts))
            .flatten()
        else {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid or expired download ticket", "code": "UNAUTHORIZED" })),
            )
                .into_response());
        };
        if claims.path != expected_path {
            return Err((
                StatusCode::FORBIDDEN,
                Json(json!({ "error": "download ticket is not scoped to this resource", "code": "TICKET_SCOPE_MISMATCH" })),
            )
                .into_response());
        }
        let Some(ws_id) = parse_workspace_id(&claims.workspace_id) else {
            return Err((
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "invalid download ticket workspace", "code": "UNAUTHORIZED" })),
            )
                .into_response());
        };
        let tenant = pool.get_or_open_tenant(ws_id).await.map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
        })?;
        if !tenant.quota.lock().expect("quota lock").check_and_record_request(ts) {
            return Err((
                StatusCode::TOO_MANY_REQUESTS,
                Json(json!({ "error": "tenant request rate quota exceeded", "code": "RATE_LIMITED" })),
            )
                .into_response());
        }
        return Ok(tenant);
    }
    resolve_tenant(pool, headers).await
}

fn require_account_store(pool: &HostPool) -> Result<&Arc<dyn crate::accounts::AccountStore>, Response> {
    pool.account_store().ok_or_else(|| {
        (
            StatusCode::NOT_IMPLEMENTED,
            Json(json!({ "error": "account store not configured", "code": "AUTH_UNAVAILABLE" })),
        )
            .into_response()
    })
}

fn require_admin_or_owner_session(auth: &AuthContext) -> Result<(), Response> {
    if auth.is_embed || auth.role == AccountRole::User {
        return Err((
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "admin or owner account required", "code": "FORBIDDEN" })),
        )
            .into_response());
    }
    Ok(())
}

async fn admin_list_users(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
) -> Result<Json<Vec<AccountView>>, Response> {
    let store = require_account_store(&pool)?;
    let all = store.list_accounts().await.map_err(account_error_response)?;
    let filtered = authorize_list_accounts(auth.role, all).map_err(account_error_response)?;
    Ok(Json(filtered))
}

async fn admin_create_user(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<CreateAccountRequest>,
) -> Result<(StatusCode, Json<AccountView>), Response> {
    let requested_role = req.role.unwrap_or(AccountRole::User);
    authorize_create_account(auth.role, requested_role).map_err(account_error_response)?;
    let store = require_account_store(&pool)?;
    let created = store
        .create_account(req, now_ms())
        .await
        .map_err(account_error_response)?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn admin_update_user(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateAccountRequest>,
) -> Result<Json<AccountView>, Response> {
    let store = require_account_store(&pool)?;
    let target = store
        .get_account(&id)
        .await
        .map_err(account_error_response)?
        .ok_or_else(|| account_error_response(AccountError::NotFound))?;
    authorize_target_account_mutation(auth.role, auth.account_id.as_deref(), &target, req.role)
        .map_err(account_error_response)?;
    let updated = store
        .update_account(&id, req, now_ms())
        .await
        .map_err(account_error_response)?;
    Ok(Json(updated))
}

async fn admin_delete_user(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let store = require_account_store(&pool)?;
    let target = store
        .get_account(&id)
        .await
        .map_err(account_error_response)?
        .ok_or_else(|| account_error_response(AccountError::NotFound))?;
    authorize_target_account_mutation(auth.role, auth.account_id.as_deref(), &target, None)
        .map_err(account_error_response)?;
    let deleted = store
        .delete_account(&id)
        .await
        .map_err(account_error_response)?;
    Ok(Json(json!({ "ok": deleted })))
}

async fn admin_reset_user_password(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<ResetPasswordRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let store = require_account_store(&pool)?;
    let target = store
        .get_account(&id)
        .await
        .map_err(account_error_response)?
        .ok_or_else(|| account_error_response(AccountError::NotFound))?;
    authorize_target_account_mutation(auth.role, auth.account_id.as_deref(), &target, None)
        .map_err(account_error_response)?;
    store
        .reset_password(&id, &req.password, now_ms())
        .await
        .map_err(account_error_response)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateQuotaRequest {
    #[serde(default)]
    token_limit: Option<u64>,
    #[serde(default)]
    unlimited: Option<bool>,
}

async fn admin_set_user_quota(
    RequireAdmin(auth): RequireAdmin,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateQuotaRequest>,
) -> Result<Json<AccountView>, Response> {
    let store = require_account_store(&pool)?;
    let target = store
        .get_account(&id)
        .await
        .map_err(account_error_response)?
        .ok_or_else(|| account_error_response(AccountError::NotFound))?;
    authorize_target_account_mutation(auth.role, auth.account_id.as_deref(), &target, None)
        .map_err(account_error_response)?;
    let updated = store
        .update_account(
            &id,
            UpdateAccountRequest {
                enabled: None,
                role: None,
                token_limit: req.token_limit,
                unlimited: req.unlimited,
            },
            now_ms(),
        )
        .await
        .map_err(account_error_response)?;
    Ok(Json(updated))
}

async fn get_profile(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<UserProfile>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.profile.clone()))
}

async fn patch_profile(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<UpdateProfileRequest>,
) -> Result<Json<UserProfile>, Response> {
    let profile = {
        let mut dom = tenant.domain.write().await;
        if let Some(v) = req.user_name {
            dom.profile.user_name = v;
        }
        if let Some(v) = req.assistant_name {
            dom.profile.assistant_name = v;
        }
        if let Some(v) = req.communication_style {
            dom.profile.communication_style = v;
        }
        if let Some(v) = req.onboarding_completed {
            dom.profile.onboarding_completed = v;
        }
        dom.profile.clone()
    };
    let p_db = profile.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_profile(tx, &p_db))
        .await;
    Ok(Json(profile))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SnapshotQuery {
    #[serde(default, alias = "thread_id")]
    thread_id: Option<String>,
}

async fn get_chat_snapshot(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<SnapshotQuery>,
) -> Result<Json<ChatSnapshotResponse>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let thread_id = q
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(MAIN_THREAD_ID)
        .to_string();
    let dom = tenant.domain.read().await;
    if !dom.threads.iter().any(|t| t.id == thread_id) {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "thread not found", "code": "NOT_FOUND" })),
        )
            .into_response());
    }
    let mut messages: Vec<ChatMessage> = dom
        .messages
        .iter()
        .filter(|m| m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
        .cloned()
        .collect();
    messages.sort_by(|a, b| {
        a.created_at.cmp(&b.created_at).then_with(|| {
            let ra = if a.role == MessageRole::User { 0u8 } else { 1u8 };
            let rb = if b.role == MessageRole::User { 0u8 } else { 1u8 };
            ra.cmp(&rb)
        })
    });
    let tasks: Vec<TaskSummary> = dom
        .tasks
        .iter()
        .filter(|t| {
            dom.task_threads
                .get(&t.task_id)
                .map(String::as_str)
                .unwrap_or(MAIN_THREAD_ID)
                == thread_id
        })
        .cloned()
        .collect();
    let decisions: Vec<DecisionCard> = dom
        .decisions
        .iter()
        .filter(|d| d.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
        .cloned()
        .collect();
    let inbox: Vec<InboxItem> = dom
        .inbox
        .iter()
        .filter(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
        .cloned()
        .collect();
    Ok(Json(ChatSnapshotResponse {
        messages,
        tasks,
        decisions,
        inbox,
        context_stats: dom.context_stats_for_thread(&thread_id),
        snapshot_seq: Some(tenant.event_seq.load(std::sync::atomic::Ordering::Acquire)),
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    q: Option<String>,
    #[serde(default, alias = "thread_id")]
    thread_id: Option<String>,
}

async fn search_chat(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Vec<ChatMessage>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let needle = q.q.unwrap_or_default().to_ascii_lowercase();
    let tid_filter = q
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let dom = tenant.domain.read().await;
    let hits = dom
        .messages
        .iter()
        .filter(|m| {
            if let Some(ref req_tid) = tid_filter {
                if m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != req_tid.as_str() {
                    return false;
                }
            }
            needle.is_empty()
                || m.blocks.iter().any(|b| match b {
                    MessageBlock::Text { markdown } => markdown.to_ascii_lowercase().contains(&needle),
                    _ => false,
                })
        })
        .cloned()
        .collect();
    Ok(Json(hits))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ThreadsQuery {
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn list_threads_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<ThreadsQuery>,
) -> Result<Json<ThreadsListResponse>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let archived = q.archived;
    let q_str = q.q.clone();
    let offset = q
        .cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = q.limit.unwrap_or(50).clamp(1, 200);
    let all = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::list_threads(tx, archived, q_str.as_deref())
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let total = all.len();
    let items: Vec<ChatThread> = all.into_iter().skip(offset).take(limit).collect();
    let next_cursor = if offset + items.len() < total {
        Some((offset + items.len()).to_string())
    } else {
        None
    };
    Ok(Json(ThreadsListResponse { items, next_cursor }))
}

async fn create_thread_route(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    body: Bytes,
) -> Result<Json<ChatThread>, Response> {
    let req: CreateThreadRequest = if body.is_empty() {
        CreateThreadRequest { title: None }
    } else {
        serde_json::from_slice(&body).map_err(|e| {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string(), "code": "VALIDATION_ERROR" }))).into_response()
        })?
    };
    let ts = now_ms();
    let id = short_id("thr");
    let title = req
        .title
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "新旁聊".to_string());
    let agent_cfg = tenant.governor_agent_config();
    let conv_id = pool
        .core
        .ensure_conversation(tenant.ws_id, agent_cfg)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let thread = ChatThread {
        id: id.clone(),
        title,
        updated_at: ts,
        pinned: false,
        archived: false,
        unread_count: None,
    };
    let thr_db = thread.clone();
    pool.tenant_tx(&tenant, move |tx, _, _| {
        workspace_db::save_thread(tx, &thr_db, Some(conv_id))
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    {
        let mut dom = tenant.domain.write().await;
        dom.threads.push(thread.clone());
        dom.thread_convs.insert(id.clone(), conv_id);
    }
    pool.publish_event(
        &tenant,
        &ServerEvent::ThreadChanged {
            thread_id: id,
            action: "created".into(),
            thread: Some(thread.clone()),
        },
    ).await;
    Ok(Json(thread))
}

async fn update_thread_route(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateThreadRequest>,
) -> Result<Json<ChatThread>, Response> {
    let ts = now_ms();
    let updated = {
        let mut dom = tenant.domain.write().await;
        let Some(thr) = dom.threads.iter_mut().find(|t| t.id == id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "thread not found" }))).into_response());
        };
        if let Some(title) = req.title {
            let trimmed = title.trim();
            if !trimmed.is_empty() {
                thr.title = trimmed.to_string();
            }
        }
        if let Some(pinned) = req.pinned {
            thr.pinned = pinned;
        }
        if let Some(archived) = req.archived {
            thr.archived = archived;
        }
        thr.updated_at = ts;
        (thr.clone(), dom.thread_convs.get(&id).copied())
    };
    let (thr_db, cid) = updated.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_thread(tx, &thr_db, cid))
        .await;
    pool.publish_event(
        &tenant,
        &ServerEvent::ThreadChanged {
            thread_id: id,
            action: "updated".into(),
            thread: Some(updated.0.clone()),
        },
    ).await;
    Ok(Json(updated.0))
}

async fn delete_thread_route(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<StatusCode, Response> {
    if id == MAIN_THREAD_ID {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "cannot delete main thread", "code": "FORBIDDEN_MAIN_THREAD" })),
        )
            .into_response());
    }
    let conv_opt = tenant.domain.read().await.thread_convs.get(&id).copied();
    if let Some(conv_id) = conv_opt {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let _ = pool.core.send(
            tenant.ws_id,
            CoreCommand::AbortConversation {
                ws: tenant.ws_id,
                conv_id,
                reply: tx,
            },
        );
        let _ = rx.await;
    }
    let tid = id.clone();
    let deleted_opt = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::delete_thread(tx, &tid))
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let Some(removed_uploads) = deleted_opt else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "thread not found" }))).into_response());
    };
    for uid in &removed_uploads {
        let _ = tokio::fs::remove_file(tenant.upload_file_path(uid)).await;
    }
    {
        let mut dom = tenant.domain.write().await;
        dom.threads.retain(|t| t.id != id);
        dom.thread_convs.remove(&id);
        dom.messages
            .retain(|m| m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != id);
        let remove_tasks: Vec<String> = dom
            .task_threads
            .iter()
            .filter(|(_, tid_val)| tid_val.as_str() == id)
            .map(|(k, _)| k.clone())
            .collect();
        for tk in &remove_tasks {
            dom.task_threads.remove(tk);
            if let Some(dt) = dom.msg_to_task.remove(tk) {
                dom.canceled_tasks.insert(dt.0);
                tenant.release_quota_task(dt);
                let _ = tenant.take_account_for_task(dt);
                if let Some(ticket_id) = tenant.take_ticket_for_task(dt) {
                    tenant.release_worker_slot(ticket_id);
                }
            }
        }
        if let Some(cid) = conv_opt {
            dom.pending_conv_origins.remove(&cid.0);
        }
        dom.tasks.retain(|t| !remove_tasks.contains(&t.task_id));
        dom.decisions
            .retain(|d| d.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != id);
        dom.inbox
            .retain(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != id);
        dom.uploads
            .retain(|u| !removed_uploads.iter().any(|r| r == &u.id));
    }
    pool.publish_event(
        &tenant,
        &ServerEvent::ThreadChanged {
            thread_id: id,
            action: "deleted".into(),
            thread: None,
        },
    ).await;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ThreadMessagesQuery {
    #[serde(default)]
    before: Option<String>,
    #[serde(default)]
    after: Option<String>,
    #[serde(default)]
    around: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn list_thread_messages_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<ThreadMessagesQuery>,
) -> Result<Json<ThreadMessagesResponse>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let tid = id.clone();
    let res = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            if !workspace_db::thread_exists(tx, &tid)? {
                return Ok(None);
            }
            let r = workspace_db::list_thread_messages_paged(
                tx,
                &tid,
                q.before.as_deref(),
                q.after.as_deref(),
                q.around.as_deref(),
                q.limit.unwrap_or(50),
            )?;
            Ok(Some(r))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let Some(page) = res else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "thread not found" }))).into_response());
    };
    Ok(Json(page))
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct GlobalSearchQuery {
    #[serde(default)]
    q: String,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default, alias = "thread_id")]
    thread_id: Option<String>,
    #[serde(default)]
    archived: Option<bool>,
    #[serde(default)]
    cursor: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn search_workspace_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<GlobalSearchQuery>,
) -> Result<Json<SearchResponse>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let offset = q
        .cursor
        .as_deref()
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(0);
    let limit = q.limit.unwrap_or(20).clamp(1, 100);
    let query_text = q.q.clone();
    let scope = q.scope.clone();
    let thread_id = q.thread_id.clone();
    let archived = q.archived;
    let hits = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::search_workspace(
                tx,
                &query_text,
                scope.as_deref(),
                thread_id.as_deref(),
                archived,
            )
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let total = hits.len();
    let items: Vec<SearchHit> = hits.into_iter().skip(offset).take(limit).collect();
    let next_cursor = if offset + items.len() < total {
        Some((offset + items.len()).to_string())
    } else {
        None
    };
    Ok(Json(SearchResponse { items, next_cursor }))
}

fn compute_send_payload_hash(thread_id: &str, req: &SendMessageRequest) -> String {
    let att_ids: Vec<&str> = req.attachments.iter().map(|a| a.id.as_str()).collect();
    let payload = serde_json::json!({
        "threadId": thread_id,
        "text": req.text,
        "attachments": att_ids,
        "replyToId": req.reply_to_id,
        "mode": req.mode,
        "targetTaskId": req.target_task_id,
        "contextRefs": req.context_refs,
    });
    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
    blake3::hash(&bytes).to_hex().to_string()
}

fn format_context_refs_prompt(refs: &[ContextRef]) -> String {
    if refs.is_empty() {
        return String::new();
    }
    let mut out = String::from("\n\n[Context References]\n");
    for r in refs {
        out.push_str(&format!("- {}: {}", r.kind, r.id));
        if let Some(ref lbl) = r.label {
            out.push_str(&format!(" ({lbl})"));
        }
        if let Some(v) = r.version {
            out.push_str(&format!(" v{v}"));
        }
        if let Some(p) = r.page {
            out.push_str(&format!(" page={p}"));
        }
        if let Some(ref sh) = r.sheet_name {
            out.push_str(&format!(" sheet={sh}"));
        }
        if let Some(ref cr) = r.cell_range {
            out.push_str(&format!(" range={cr}"));
        }
        if let Some(ref ex) = r.excerpt {
            out.push_str(&format!("\n  excerpt: {ex}"));
        }
        out.push('\n');
    }
    out
}

async fn send_chat(
    AuthenticatedTenant(tenant, auth): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<SendMessageRequest>,
) -> Result<Json<SendMessageResponse>, Response> {
    if req.text.trim().is_empty() && req.attachments.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "text or attachments required", "code": "VALIDATION_ERROR" })),
        )
            .into_response());
    }
    let thread_id = req
        .thread_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(MAIN_THREAD_ID)
        .to_string();

    {
        let dom = tenant.domain.read().await;
        if !dom.threads.iter().any(|t| t.id == thread_id) {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "thread not found", "code": "NOT_FOUND" })),
            )
                .into_response());
        }
    }

    let payload_hash = compute_send_payload_hash(&thread_id, &req);
    if let Some(ref idem_key) = req.idempotency_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let key_c = idem_key.to_string();
        let existing = pool
            .tenant_tx(&tenant, move |tx, _, _| {
                workspace_db::lookup_idempotency_key(tx, &key_c)
            })
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
        if let Some((saved_hash, resp_json)) = existing {
            if saved_hash != payload_hash {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({
                        "error": "idempotencyKey already used with a different payload",
                        "code": "IDEMPOTENCY_CONFLICT"
                    })),
                )
                    .into_response());
            }
            if let Ok(mut prev) = serde_json::from_str::<SendMessageResponse>(&resp_json) {
                prev.action = "duplicate".into();
                return Ok(Json(prev));
            }
        }
    }

    for att in &req.attachments {
        if !docs_engine::is_safe_id(&att.id) {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("invalid attachment id `{}`", att.id), "code": "VALIDATION_ERROR" })),
            )
                .into_response());
        }
    }
    let att_ids: Vec<String> = req.attachments.iter().map(|a| a.id.clone()).collect();
    let att_ids_q = att_ids.clone();
    let upload_rows = if att_ids.is_empty() {
        Vec::new()
    } else {
        let rows = pool
            .tenant_tx(&tenant, move |tx, _, _| {
                let mut found = Vec::with_capacity(att_ids_q.len());
                for uid in &att_ids_q {
                    found.push((uid.clone(), workspace_db::get_upload(tx, uid)?));
                }
                Ok(found)
            })
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
        let mut resolved = Vec::with_capacity(rows.len());
        for (uid, row_opt) in rows {
            let Some(row) = row_opt else {
                return Err((
                    StatusCode::NOT_FOUND,
                    Json(json!({ "error": format!("attachment `{uid}` not found"), "code": "UPLOAD_NOT_FOUND" })),
                )
                    .into_response());
            };
            resolved.push(row.receipt);
        }
        resolved
    };

    if pool.server_mode == ServerMode::Server {
        if let (Some(store), Some(aid)) = (pool.account_store(), auth.account_id.as_deref()) {
            store
                .check_quota(aid)
                .await
                .map_err(account_error_response)?;
        }
    }

    let conv_id = pool
        .ensure_thread_conversation(&tenant, &thread_id)
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response())?;

    // Assemble LLM input context: quoted replyToId, staged workspace attachments + summaries, contextRefs.
    let reply_quote = if let Some(ref rid) = req.reply_to_id {
        let dom = tenant.domain.read().await;
        dom.messages
            .iter()
            .find(|m| m.id == *rid && m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
            .map(|m| {
                m.blocks
                    .iter()
                    .filter_map(|b| match b {
                        MessageBlock::Text { markdown } => Some(markdown.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            })
    } else {
        None
    };

    let attachment_context = if upload_rows.is_empty() {
        String::new()
    } else {
        let uploads_dir = tenant.uploads_dir.clone();
        let env = Arc::clone(&tenant.env);
        let receipts_c = upload_rows.clone();
        tokio::task::spawn_blocking(move || {
            let mut buf = String::from("\n\n[Attached Files]");
            for rec in &receipts_c {
                let src_path = uploads_dir.join(&rec.id);
                let safe_name = docs_engine::sanitize_filename(&rec.name);
                let rel_dest = format!("uploads/{safe_name}");
                let mut copied_rel = rel_dest.clone();
                if let Ok(bytes) = std::fs::read(&src_path) {
                    if let Ok(dest_abs) = env.guard().validate_path(&rel_dest, true) {
                        if let Some(parent) = dest_abs.parent() {
                            let _ = std::fs::create_dir_all(parent);
                        }
                        let already_exists = dest_abs.exists();
                        let wrote_primary = !already_exists && std::fs::write(&dest_abs, &bytes).is_ok();
                        if !wrote_primary {
                            copied_rel = format!("uploads/{}_{}", rec.id, safe_name);
                            if let Ok(alt) = env.guard().validate_path(&copied_rel, true) {
                                let _ = std::fs::write(alt, &bytes);
                            }
                        }
                    }
                    let summary =
                        docs_engine::summarize_document_for_context(&rec.name, &rec.mime, &bytes);
                    buf.push_str(&format!(
                        "\n- `{}` (workspace path: `{}`, mime: `{}`, size: {} bytes)\n{}",
                        rec.name, copied_rel, rec.mime, rec.size, summary
                    ));
                }
            }
            buf
        })
        .await
        .unwrap_or_default()
    };

    let mut assembled_prompt = String::new();
    if let Some(ref quote) = reply_quote {
        if !quote.trim().is_empty() {
            assembled_prompt.push_str(&format!(
                "[Replying to message {}]\n{}\n\n",
                req.reply_to_id.as_deref().unwrap_or(""),
                quote.trim()
            ));
        }
    }
    assembled_prompt.push_str(&req.text);
    assembled_prompt.push_str(&attachment_context);
    assembled_prompt.push_str(&format_context_refs_prompt(&req.context_refs));

    let resolved_attachments: Vec<ChatAttachmentRef> = upload_rows
        .into_iter()
        .map(|u| ChatAttachmentRef {
            id: u.id.clone(),
            name: u.name,
            mime: u.mime,
            size: u.size,
            url: Some(format!("/v1/uploads/{}", u.id)),
        })
        .collect();

    if !tenant.quota.lock().expect("quota lock").try_acquire_task() {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": "tenant concurrent task quota exceeded" })),
        )
            .into_response());
    }

    let prio = match req.mode {
        DispatchMode::Interrupt => InboxPriority::Interrupt,
        DispatchMode::Steer => InboxPriority::Steer,
        _ => InboxPriority::FollowUp,
    };

    let msg_id = short_id("msg");
    let ts = now_ms();
    {
        let mut dom = tenant.domain.write().await;
        dom.pending_conv_origins
            .entry(conv_id.0)
            .or_default()
            .push_back((thread_id.clone(), msg_id.clone(), ts));
    }

    let submit_res = match pool
        .core
        .submit_input(
            tenant.ws_id,
            SubmitDraft {
                conversation_id: conv_id,
                content: Bytes::from(assembled_prompt.into_bytes()),
                idempotency_key: req.idempotency_key.clone(),
                priority: prio,
                keep_on_abort: false,
            },
        )
        .await
    {
        Ok(res) => res,
        Err(e) => {
            let mut dom = tenant.domain.write().await;
            if let Some(q) = dom.pending_conv_origins.get_mut(&conv_id.0) {
                q.retain(|(_, mid, _)| mid != &msg_id);
            }
            drop(dom);
            tenant.quota.lock().expect("quota lock").release_task();
            return Err((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response());
        }
    };

    let user_blocks = if req.text.is_empty() {
        Vec::new()
    } else {
        vec![MessageBlock::Text {
            markdown: req.text.clone(),
        }]
    };

    let resp = match submit_res {
        SubmitResult::Started { task_id, .. } => {
            tenant.bind_quota_task(task_id);
            if let Some(ref aid) = auth.account_id {
                tenant.bind_task_to_account(task_id, aid.clone());
            }
            let tid_str = format!("task_{}", task_id.0);
            let user_msg = ChatMessage {
                id: msg_id.clone(),
                role: MessageRole::User,
                status: MessageStatus::Complete,
                created_at: ts,
                thinking: None,
                blocks: user_blocks,
                attachments: resolved_attachments,
                reactions: Vec::new(),
                task_id: Some(tid_str.clone()),
                reply_to_id: req.reply_to_id.clone(),
                source_channel: Some("web".into()),
                thread_id: Some(thread_id.clone()),
                reaction_version: None,
            };
            let task = TaskSummary {
                task_id: tid_str.clone(),
                title: "处理请求".into(),
                state: TaskState::Running,
                step_label: "thinking".into(),
                tool_capsule: None,
                snapshot_id: None,
                updated_at: ts,
            };
            let tctx = workspace_db::TurnContextRow {
                durable_task_id: task_id.0,
                thread_id: thread_id.clone(),
                origin_message_id: Some(msg_id.clone()),
                assistant_msg_id: None,
                source_channel: Some("web".into()),
            };
            let thr_snap = {
                let mut dom = tenant.domain.write().await;
                if let Some(q) = dom.pending_conv_origins.get_mut(&conv_id.0) {
                    q.retain(|(_, mid, _)| mid != &msg_id);
                }
                dom.messages.push(user_msg.clone());
                dom.tasks.push(task.clone());
                dom.task_threads.insert(tid_str.clone(), thread_id.clone());
                dom.msg_to_task.insert(tid_str.clone(), task_id);
                dom.turn_contexts.insert(task_id.0, tctx.clone());
                for u in &mut dom.uploads {
                    if att_ids.iter().any(|aid| aid == &u.id) {
                        u.status = "committed".into();
                    }
                }
                if let Some(thr) = dom.threads.iter_mut().find(|t| t.id == thread_id) {
                    thr.updated_at = ts;
                    Some((thr.clone(), dom.thread_convs.get(&thread_id).copied()))
                } else {
                    None
                }
            };

            let resp_out = SendMessageResponse {
                action: "started".into(),
                message_id: msg_id.clone(),
                thread_id: Some(thread_id.clone()),
                task_id: Some(tid_str),
                inbox_id: None,
                decision_id: None,
            };

            let umsg_db = user_msg.clone();
            let task_db = task.clone();
            let tid_db = thread_id.clone();
            let att_ids_db = att_ids.clone();
            let msg_id_db = msg_id.clone();
            let tctx_db = tctx;
            let idem_pair = req
                .idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|k| {
                    (
                        k.to_string(),
                        payload_hash.clone(),
                        serde_json::to_string(&resp_out).unwrap_or_default(),
                    )
                });
            let _ = pool
                .tenant_tx(&tenant, move |tx, _, _| {
                    if !att_ids_db.is_empty() {
                        workspace_db::commit_uploads(tx, &att_ids_db, &msg_id_db, &tid_db)?;
                    }
                    workspace_db::upsert_message(tx, &umsg_db)?;
                    workspace_db::save_chat_task(tx, &task_db, &tid_db, Some(task_id.0))?;
                    workspace_db::save_turn_context(tx, &tctx_db)?;
                    if let Some((thr, cid)) = thr_snap {
                        workspace_db::save_thread(tx, &thr, cid)?;
                    }
                    if let Some((k, h, rj)) = idem_pair {
                        workspace_db::save_idempotency_key(tx, &k, &h, &rj, ts)?;
                    }
                    Ok(())
                })
                .await;

            pool.publish_event(&tenant, &ServerEvent::MessageUpsert { message: user_msg }).await;
            pool.publish_event(&tenant, &ServerEvent::TaskProgress { task }).await;
            resp_out
        }
        SubmitResult::Queued { inbox_id } => {
            tenant.quota.lock().expect("quota lock").release_task();
            let iid = format!("inbox_{inbox_id}");
            let target_task = req.target_task_id.unwrap_or_default();
            let user_msg = ChatMessage {
                id: msg_id.clone(),
                role: MessageRole::User,
                status: MessageStatus::Complete,
                created_at: ts,
                thinking: None,
                blocks: user_blocks,
                attachments: resolved_attachments,
                reactions: Vec::new(),
                task_id: if target_task.is_empty() {
                    None
                } else {
                    Some(target_task.clone())
                },
                reply_to_id: req.reply_to_id.clone(),
                source_channel: Some("web".into()),
                thread_id: Some(thread_id.clone()),
                reaction_version: None,
            };
            let (item, items_for_thread, thr_snap) = {
                let mut dom = tenant.domain.write().await;
                if let Some(q) = dom.pending_conv_origins.get_mut(&conv_id.0) {
                    q.retain(|(_, mid, _)| mid != &msg_id);
                }
                let pos = dom
                    .inbox
                    .iter()
                    .filter(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
                    .count() as u32
                    + 1;
                let item = InboxItem {
                    id: iid.clone(),
                    task_id: target_task.clone(),
                    text: req.text.clone(),
                    kind: match req.mode {
                        DispatchMode::Interrupt => InboxKind::Interrupt,
                        DispatchMode::Steer => InboxKind::Steer,
                        _ => InboxKind::Queue,
                    },
                    position: pos,
                    created_at: ts,
                    thread_id: Some(thread_id.clone()),
                };
                dom.messages.push(user_msg.clone());
                dom.inbox.push(item.clone());
                for u in &mut dom.uploads {
                    if att_ids.iter().any(|aid| aid == &u.id) {
                        u.status = "committed".into();
                    }
                }
                let thr_snap = if let Some(thr) = dom.threads.iter_mut().find(|t| t.id == thread_id) {
                    thr.updated_at = ts;
                    Some((thr.clone(), dom.thread_convs.get(&thread_id).copied()))
                } else {
                    None
                };
                let thread_items: Vec<InboxItem> = dom
                    .inbox
                    .iter()
                    .filter(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
                    .cloned()
                    .collect();
                (item, thread_items, thr_snap)
            };

            let resp_out = SendMessageResponse {
                action: "queued".into(),
                message_id: msg_id.clone(),
                thread_id: Some(thread_id.clone()),
                task_id: None,
                inbox_id: Some(iid),
                decision_id: None,
            };

            let umsg_db = user_msg.clone();
            let item_db = item;
            let tid_db = thread_id.clone();
            let att_ids_db = att_ids.clone();
            let msg_id_db = msg_id.clone();
            let idem_pair = req
                .idempotency_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|k| {
                    (
                        k.to_string(),
                        payload_hash.clone(),
                        serde_json::to_string(&resp_out).unwrap_or_default(),
                    )
                });
            let _ = pool
                .tenant_tx(&tenant, move |tx, _, _| {
                    if !att_ids_db.is_empty() {
                        workspace_db::commit_uploads(tx, &att_ids_db, &msg_id_db, &tid_db)?;
                    }
                    workspace_db::upsert_message(tx, &umsg_db)?;
                    workspace_db::save_inbox_item_with_origin(tx, &item_db, Some(&msg_id_db))?;
                    if let Some((thr, cid)) = thr_snap {
                        workspace_db::save_thread(tx, &thr, cid)?;
                    }
                    if let Some((k, h, rj)) = idem_pair {
                        workspace_db::save_idempotency_key(tx, &k, &h, &rj, ts)?;
                    }
                    Ok(())
                })
                .await;

            pool.publish_event(&tenant, &ServerEvent::MessageUpsert { message: user_msg }).await;
            pool.publish_event(
                &tenant,
                &ServerEvent::InboxUpdated {
                    task_id: target_task,
                    thread_id: Some(thread_id.clone()),
                    items: items_for_thread,
                },
            ).await;
            resp_out
        }
        SubmitResult::Duplicate { task_id, inbox_id } => {
            {
                let mut dom = tenant.domain.write().await;
                if let Some(q) = dom.pending_conv_origins.get_mut(&conv_id.0) {
                    q.retain(|(_, mid, _)| mid != &msg_id);
                }
            }
            tenant.quota.lock().expect("quota lock").release_task();
            SendMessageResponse {
                action: "duplicate".into(),
                message_id: msg_id,
                thread_id: Some(thread_id.clone()),
                task_id: task_id.map(|t| format!("task_{}", t.0)),
                inbox_id: inbox_id.map(|i| format!("inbox_{i}")),
                decision_id: None,
            }
        }
    };

    Ok(Json(resp))
}

async fn stop_chat(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let req: StopChatRequest = if body.is_empty() {
        StopChatRequest::default()
    } else {
        serde_json::from_slice(&body).map_err(|e| {
            (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string(), "code": "VALIDATION_ERROR" }))).into_response()
        })?
    };

    let (thread_id, conv_id, filter_task_id) = {
        let dom = tenant.domain.read().await;
        let resolved_tid = if let Some(ref tid) = req.thread_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            if !dom.threads.iter().any(|t| t.id == *tid) {
                return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "thread not found" }))).into_response());
            }
            if let Some(ref task_id) = req.task_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if dom.task_threads.get(*task_id).map(String::as_str) != Some(*tid) {
                    return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "task not found in thread" }))).into_response());
                }
            }
            tid.to_string()
        } else if let Some(ref task_id) = req.task_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            dom.task_threads
                .get(*task_id)
                .cloned()
                .ok_or_else(|| (StatusCode::NOT_FOUND, Json(json!({ "error": "task not found" }))).into_response())?
        } else {
            MAIN_THREAD_ID.to_string()
        };
        let conv_id = dom
            .thread_convs
            .get(&resolved_tid)
            .copied()
            .unwrap_or(tenant.default_conv_id);
        (resolved_tid, conv_id, req.task_id)
    };

    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = pool.core.send(
        tenant.ws_id,
        CoreCommand::AbortConversation {
            ws: tenant.ws_id,
            conv_id,
            reply: tx,
        },
    );
    let aborted = rx.await.ok().and_then(Result::ok).unwrap_or(0);

    let withdrawn_inbox_ids = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::delete_withdrawn_inbox_for_conv(tx, conv_id)
        })
        .await
        .unwrap_or_default();

    let ts = now_ms();
    let (stopped_msgs, canceled_tasks_snap, expired_decisions_snap, remaining_inbox_for_thread) = {
        let mut dom = tenant.domain.write().await;
        dom.pending_conv_origins.remove(&conv_id.0);

        let matching_task_ids: Vec<String> = dom
            .tasks
            .iter()
            .filter(|t| {
                let in_thread = dom
                    .task_threads
                    .get(&t.task_id)
                    .map(String::as_str)
                    .unwrap_or(MAIN_THREAD_ID)
                    == thread_id;
                let matches_filter = filter_task_id
                    .as_deref()
                    .is_none_or(|ft| t.task_id == ft);
                in_thread
                    && matches_filter
                    && matches!(t.state, TaskState::Running | TaskState::WaitingDecision)
            })
            .map(|t| t.task_id.clone())
            .collect();

        for tid_str in &matching_task_ids {
            let durable_opt = dom
                .msg_to_task
                .get(tid_str)
                .copied()
                .or_else(|| {
                    tid_str
                        .strip_prefix("task_")
                        .and_then(|s| s.parse::<u64>().ok())
                        .map(oka_store::TaskId)
                });
            if let Some(dt) = durable_opt {
                dom.canceled_tasks.insert(dt.0);
                tenant.release_quota_task(dt);
                let _ = tenant.take_account_for_task(dt);
                if let Some(ticket_id) = tenant.take_ticket_for_task(dt) {
                    tenant.release_worker_slot(ticket_id);
                }
            }
        }
        if let Some(ref ft) = filter_task_id {
            if let Some(num) = ft.strip_prefix("task_").and_then(|s| s.parse::<u64>().ok()) {
                let dt = oka_store::TaskId(num);
                dom.canceled_tasks.insert(num);
                tenant.release_quota_task(dt);
                let _ = tenant.take_account_for_task(dt);
                if let Some(ticket_id) = tenant.take_ticket_for_task(dt) {
                    tenant.release_worker_slot(ticket_id);
                }
            }
        }

        let mut c_tasks = Vec::new();
        for t in &mut dom.tasks {
            if matching_task_ids.contains(&t.task_id) {
                t.state = TaskState::Canceled;
                t.step_label = "canceled".into();
                t.updated_at = ts;
                c_tasks.push(t.clone());
            }
        }

        let mut exp_decs = Vec::new();
        for d in &mut dom.decisions {
            let in_thread = d.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id;
            let matches_task = d
                .task_id
                .as_ref()
                .is_some_and(|tid| matching_task_ids.contains(tid));
            if d.status == DecisionStatus::Pending && in_thread && (matches_task || filter_task_id.is_none()) {
                d.status = DecisionStatus::Expired;
                exp_decs.push(d.clone());
            }
        }

        if !withdrawn_inbox_ids.is_empty() {
            dom.inbox.retain(|i| !withdrawn_inbox_ids.contains(&i.id));
        }
        let rem_inbox = if withdrawn_inbox_ids.is_empty() {
            None
        } else {
            Some(
                dom.inbox
                    .iter()
                    .filter(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id)
                    .cloned()
                    .collect::<Vec<_>>(),
            )
        };

        let mut s_msgs = Vec::new();
        for m in &mut dom.messages {
            let in_thread = m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == thread_id;
            let matches_task = filter_task_id
                .as_deref()
                .is_none_or(|ft| m.task_id.as_deref() == Some(ft));
            if in_thread && matches_task && m.status == MessageStatus::Streaming {
                m.status = MessageStatus::Stopped;
                s_msgs.push(m.clone());
            }
        }
        (s_msgs, c_tasks, exp_decs, rem_inbox)
    };

    if !stopped_msgs.is_empty() || !canceled_tasks_snap.is_empty() || !expired_decisions_snap.is_empty() {
        let msgs_db = stopped_msgs.clone();
        let tasks_db = canceled_tasks_snap.clone();
        let decs_db = expired_decisions_snap.clone();
        let tid_db = thread_id.clone();
        let _ = pool
            .tenant_tx(&tenant, move |tx, _, _| {
                for m in &msgs_db {
                    workspace_db::upsert_message(tx, m)?;
                }
                for t in &tasks_db {
                    let durable = t
                        .task_id
                        .strip_prefix("task_")
                        .and_then(|s| s.parse::<u64>().ok());
                    workspace_db::save_chat_task(tx, t, &tid_db, durable)?;
                }
                for d in &decs_db {
                    workspace_db::save_chat_decision(tx, d)?;
                }
                Ok(())
            })
            .await;
    }

    for m in stopped_msgs {
        pool.publish_event(&tenant, &ServerEvent::MessageUpsert { message: m }).await;
    }
    for t in canceled_tasks_snap {
        pool.publish_event(&tenant, &ServerEvent::TaskProgress { task: t }).await;
    }
    for d in expired_decisions_snap {
        pool.publish_event(&tenant, &ServerEvent::DecisionResolved { decision: d }).await;
    }
    if let Some(items) = remaining_inbox_for_thread {
        pool.publish_event(
            &tenant,
            &ServerEvent::InboxUpdated {
                task_id: filter_task_id.unwrap_or_default(),
                thread_id: Some(thread_id.clone()),
                items,
            },
        ).await;
    }

    Ok(Json(json!({ "ok": true, "threadId": thread_id, "abortedInbox": aborted })))
}

async fn compact_chat(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let stats = tenant.domain.read().await.context_stats();
    Ok(Json(json!({ "ok": true, "contextStats": stats })))
}

async fn reset_chat(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let main_conv_id = tenant
        .domain
        .read()
        .await
        .thread_convs
        .get(MAIN_THREAD_ID)
        .copied()
        .unwrap_or(tenant.default_conv_id);
    let (tx, rx) = tokio::sync::oneshot::channel();
    let _ = pool.core.send(
        tenant.ws_id,
        CoreCommand::AbortConversation {
            ws: tenant.ws_id,
            conv_id: main_conv_id,
            reply: tx,
        },
    );
    let _ = rx.await;

    let removed_uploads = pool
        .tenant_tx(&tenant, move |tx, counters, _| {
            {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                if let Ok(Some(mut conv)) = dtx.get_conversation(main_conv_id) {
                    if let Ok(Some(latest)) = dtx.latest_entry_id(main_conv_id) {
                        conv.active_head_entry_id = Some(oka_store::EntryId(latest.0 + 1));
                        let _ = dtx.save_conversation(&conv);
                    }
                }
            }
            workspace_db::clear_thread_chat(tx, MAIN_THREAD_ID)
        })
        .await
        .unwrap_or_default();
    for uid in &removed_uploads {
        let _ = tokio::fs::remove_file(tenant.upload_file_path(uid)).await;
    }
    let mut dom = tenant.domain.write().await;
    dom.pending_conv_origins.remove(&main_conv_id.0);
    dom.messages
        .retain(|m| m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != MAIN_THREAD_ID);
    let main_tasks: Vec<String> = dom
        .task_threads
        .iter()
        .filter(|(_, v)| v.as_str() == MAIN_THREAD_ID)
        .map(|(k, _)| k.clone())
        .collect();
    for tk in &main_tasks {
        dom.task_threads.remove(tk);
        if let Some(dt) = dom.msg_to_task.remove(tk) {
            dom.canceled_tasks.insert(dt.0);
            tenant.release_quota_task(dt);
            let _ = tenant.take_account_for_task(dt);
            if let Some(ticket_id) = tenant.take_ticket_for_task(dt) {
                tenant.release_worker_slot(ticket_id);
            }
        }
    }
    dom.tasks.retain(|t| !main_tasks.contains(&t.task_id));
    dom.inbox
        .retain(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != MAIN_THREAD_ID);
    dom.decisions
        .retain(|d| d.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) != MAIN_THREAD_ID);
    dom.uploads
        .retain(|u| !removed_uploads.iter().any(|r| r == &u.id));
    Ok(Json(json!({ "ok": true })))
}

async fn toggle_reaction(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<ToggleReactionRequest>,
) -> Result<Json<ReactionUpdateResponse>, Response> {
    let emoji = docs_engine::validate_single_emoji(&req.emoji).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e, "code": "INVALID_EMOJI" })),
        )
            .into_response()
    })?;
    let msg_id_c = id.clone();
    let emoji_c = emoji.clone();
    let res = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::mutate_message_reaction(
                tx,
                &msg_id_c,
                &emoji_c,
                workspace_db::ReactionMutation::ToggleUser,
            )
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let Some(mut_res) = res else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "message not found" }))).into_response());
    };
    {
        let mut dom = tenant.domain.write().await;
        if let Some(msg) = dom.messages.iter_mut().find(|m| m.id == id) {
            msg.reactions = mut_res.reactions.clone();
            msg.reaction_version = Some(mut_res.reaction_version);
        }
    }
    pool.publish_event(
        &tenant,
        &ServerEvent::MessageReaction {
            message_id: id.clone(),
            thread_id: Some(mut_res.thread_id.clone()),
            reaction_version: Some(mut_res.reaction_version),
            reactions: mut_res.reactions.clone(),
        },
    ).await;
    Ok(Json(ReactionUpdateResponse {
        message_id: id,
        thread_id: Some(mut_res.thread_id),
        reaction_version: mut_res.reaction_version,
        reactions: mut_res.reactions,
    }))
}

async fn set_my_reaction(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<SetMyReactionRequest>,
) -> Result<Json<ReactionUpdateResponse>, Response> {
    let emoji = docs_engine::validate_single_emoji(&req.emoji).map_err(|e| {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": e, "code": "INVALID_EMOJI" })),
        )
            .into_response()
    })?;
    let msg_id_c = id.clone();
    let emoji_c = emoji.clone();
    let active = req.active;
    let res = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::mutate_message_reaction(
                tx,
                &msg_id_c,
                &emoji_c,
                workspace_db::ReactionMutation::SetUser(active),
            )
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let Some(mut_res) = res else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "message not found" }))).into_response());
    };
    {
        let mut dom = tenant.domain.write().await;
        if let Some(msg) = dom.messages.iter_mut().find(|m| m.id == id) {
            msg.reactions = mut_res.reactions.clone();
            msg.reaction_version = Some(mut_res.reaction_version);
        }
    }
    if mut_res.changed {
        pool.publish_event(
            &tenant,
            &ServerEvent::MessageReaction {
                message_id: id.clone(),
                thread_id: Some(mut_res.thread_id.clone()),
                reaction_version: Some(mut_res.reaction_version),
                reactions: mut_res.reactions.clone(),
            },
        ).await;
    }
    Ok(Json(ReactionUpdateResponse {
        message_id: id,
        thread_id: Some(mut_res.thread_id),
        reaction_version: mut_res.reaction_version,
        reactions: mut_res.reactions,
    }))
}

async fn list_tasks(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<TaskSummary>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.tasks.clone()))
}

async fn promote_inbox(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path((task_id, inbox_id)): Path<(String, String)>,
    Json(req): Json<PromoteInboxRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let (thread_id, conv_id, items, updated_item) = {
        let mut dom = tenant.domain.write().await;
        let Some(item) = dom.inbox.iter_mut().find(|i| i.id == inbox_id) else {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "error": "inbox item not found", "code": "NOT_FOUND" })),
            )
                .into_response());
        };
        item.kind = match req.mode {
            PromoteMode::Interrupt => InboxKind::Interrupt,
            PromoteMode::Steer => InboxKind::Steer,
        };
        let tid = item.thread_id.clone();
        let upd = item.clone();
        let target_tid = tid.clone().unwrap_or_else(|| MAIN_THREAD_ID.to_string());
        let cid = dom
            .thread_convs
            .get(&target_tid)
            .copied()
            .unwrap_or(tenant.default_conv_id);
        let items: Vec<InboxItem> = dom
            .inbox
            .iter()
            .filter(|i| i.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID) == target_tid)
            .cloned()
            .collect();
        (tid, cid, items, upd)
    };
    let numeric_inbox_id = inbox_id
        .strip_prefix("inbox_")
        .unwrap_or(&inbox_id)
        .parse::<u64>()
        .ok();
    let new_prio = match req.mode {
        PromoteMode::Interrupt => InboxPriority::Interrupt,
        PromoteMode::Steer => InboxPriority::Steer,
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, counters, _| {
            workspace_db::save_inbox_item(tx, &updated_item)?;
            if let Some(nid) = numeric_inbox_id {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let _ = DurableEngine::promote_inbox_item(&mut dtx, conv_id, nid, new_prio);
            }
            Ok(())
        })
        .await;
    pool.publish_event(
        &tenant,
        &ServerEvent::InboxUpdated {
            task_id,
            thread_id,
            items,
        },
    ).await;
    Ok(Json(json!({ "ok": true })))
}

async fn resolve_decision(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<ResolveDecisionRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let ts = now_ms();
    let card_snap = {
        let dom = tenant.domain.read().await;
        dom.decisions.iter().find(|d| d.decision_id == id).cloned()
    };
    let Some(mut card) = card_snap else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "decision not found", "code": "NOT_FOUND" })),
        )
            .into_response());
    };
    match card.status {
        DecisionStatus::Resolved => {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({ "error": "decision already resolved", "code": "ALREADY_RESOLVED" })),
            )
                .into_response());
        }
        DecisionStatus::Expired => {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({ "error": "decision expired", "code": "EXPIRED" })),
            )
                .into_response());
        }
        DecisionStatus::Pending => {
            if card.expires_at.is_some_and(|exp| ts >= exp) {
                card.status = DecisionStatus::Expired;
                let c_db = card.clone();
                let _ = pool
                    .tenant_tx(&tenant, move |tx, _, _| {
                        workspace_db::save_chat_decision(tx, &c_db)
                    })
                    .await;
                let mut dom = tenant.domain.write().await;
                if let Some(d) = dom.decisions.iter_mut().find(|d| d.decision_id == id) {
                    d.status = DecisionStatus::Expired;
                }
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "decision expired", "code": "EXPIRED" })),
                )
                    .into_response());
            }
        }
    }

    let opt_id = req
        .option_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let custom_text = req
        .custom_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let resolution_label = if req.skip {
        "跳过".to_string()
    } else {
        if custom_text.is_some() && !card.allow_custom_input {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "customText is not allowed for this decision", "code": "VALIDATION_ERROR" })),
            )
                .into_response());
        }
        if let Some(ref oid) = opt_id {
            if !card.options.iter().any(|o| &o.id == oid) {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": format!("unknown optionId `{oid}`"), "code": "INVALID_OPTION" })),
                )
                    .into_response());
            }
        }
        if opt_id.is_none() && custom_text.is_none() {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "optionId or customText is required", "code": "VALIDATION_ERROR" })),
            )
                .into_response());
        }
        if let Some(ref txt) = custom_text {
            txt.clone()
        } else if let Some(ref oid) = opt_id {
            card.options
                .iter()
                .find(|o| &o.id == oid)
                .map(|o| o.label.clone())
                .unwrap_or_else(|| oid.clone())
        } else {
            String::new()
        }
    };

    let answer = DecisionAnswer {
        option_id: opt_id.as_deref().map(ShortName::from),
        custom_text: custom_text.clone(),
        skip: req.skip,
        review: match opt_id.as_deref() {
            Some("completed") => Some(oka_durable::NeedsReviewResolution::Completed),
            Some("not_executed") => Some(oka_durable::NeedsReviewResolution::NotExecuted),
            Some("failed") => Some(oka_durable::NeedsReviewResolution::Failed),
            _ => None,
        },
        verified_result: None,
    };
    let clean_hex = id.strip_prefix("dec_").unwrap_or(&id);
    let result = if let Some(did) = DecisionId::from_hex(clean_hex) {
        let delivery = pool
            .core
            .resolve_decision(tenant.ws_id, did, answer)
            .await
            .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
        match delivery {
            SignalDeliveryResult::Expired => {
                card.status = DecisionStatus::Expired;
                let c_db = card.clone();
                let _ = pool
                    .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_chat_decision(tx, &c_db))
                    .await;
                let mut dom = tenant.domain.write().await;
                if let Some(d) = dom.decisions.iter_mut().find(|d| d.decision_id == id) {
                    d.status = DecisionStatus::Expired;
                }
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "decision expired", "code": "EXPIRED" })),
                )
                    .into_response());
            }
            SignalDeliveryResult::Closed => {
                card.status = DecisionStatus::Expired;
                let c_db = card.clone();
                let _ = pool
                    .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_chat_decision(tx, &c_db))
                    .await;
                let mut dom = tenant.domain.write().await;
                if let Some(d) = dom.decisions.iter_mut().find(|d| d.decision_id == id) {
                    d.status = DecisionStatus::Expired;
                }
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "decision task is already closed", "code": "TASK_CLOSED" })),
                )
                    .into_response());
            }
            SignalDeliveryResult::Duplicate => {
                return Err((
                    StatusCode::CONFLICT,
                    Json(json!({ "error": "decision already resolved", "code": "ALREADY_RESOLVED" })),
                )
                    .into_response());
            }
            SignalDeliveryResult::Delivered => "Delivered".to_string(),
            SignalDeliveryResult::NotFound => "ResolvedLocal".to_string(),
        }
    } else {
        "ResolvedLocal".into()
    };

    card.status = DecisionStatus::Resolved;
    card.resolution_label = Some(resolution_label.clone());
    let thread_id = card
        .thread_id
        .clone()
        .unwrap_or_else(|| MAIN_THREAD_ID.to_string());
    let reply_msg = if !req.skip && !resolution_label.is_empty() {
        Some(ChatMessage {
            id: short_id("msg"),
            role: MessageRole::User,
            status: MessageStatus::Complete,
            created_at: ts,
            thinking: None,
            blocks: vec![MessageBlock::Text {
                markdown: resolution_label,
            }],
            attachments: Vec::new(),
            reactions: Vec::new(),
            task_id: card.task_id.clone(),
            reply_to_id: None,
            source_channel: Some("web".into()),
            thread_id: Some(thread_id.clone()),
            reaction_version: None,
        })
    } else {
        None
    };

    let resumed_task_snap = {
        let mut dom = tenant.domain.write().await;
        if let Some(d) = dom.decisions.iter_mut().find(|d| d.decision_id == id) {
            *d = card.clone();
        }
        if let Some(ref rm) = reply_msg {
            dom.messages.push(rm.clone());
        }
        if let Some(ref task_key) = card.task_id {
            if let Some(t) = dom.tasks.iter_mut().find(|t| &t.task_id == task_key) {
                if t.state == TaskState::WaitingDecision {
                    t.state = TaskState::Running;
                    t.step_label = "resuming".into();
                    t.updated_at = ts;
                    Some(t.clone())
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };
    let c_db = card.clone();
    let rm_db = reply_msg.clone();
    let t_db = resumed_task_snap.clone();
    let tid_db = thread_id.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::save_chat_decision(tx, &c_db)?;
            if let Some(ref m) = rm_db {
                workspace_db::upsert_message(tx, m)?;
            }
            if let Some(ref tsum) = t_db {
                let durable = tsum
                    .task_id
                    .strip_prefix("task_")
                    .and_then(|s| s.parse::<u64>().ok());
                workspace_db::save_chat_task(tx, tsum, &tid_db, durable)?;
            }
            Ok(())
        })
        .await;

    pool.publish_event(&tenant, &ServerEvent::DecisionResolved { decision: card }).await;
    if let Some(rm) = reply_msg {
        pool.publish_event(&tenant, &ServerEvent::MessageUpsert { message: rm }).await;
    }
    if let Some(t_snap) = resumed_task_snap {
        pool.publish_event(&tenant, &ServerEvent::TaskProgress { task: t_snap }).await;
    }
    Ok(Json(json!({ "ok": true, "delivery": result })))
}

async fn list_snapshots(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<WorkspaceSnapshot>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let list = tenant.env.list_snapshots().unwrap_or_default();
    Ok(Json(
        list.into_iter()
            .map(|m| WorkspaceSnapshot {
                id: m.id,
                label: m.reason,
                auto_pre_write: true,
                files_changed: m.file_count,
                created_at: m.created_at,
            })
            .collect(),
    ))
}

async fn restore_snapshot(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let stats = tenant.env.restore_snapshot(&id).map_err(|e| {
        (StatusCode::NOT_FOUND, Json(json!({ "error": e.to_string() }))).into_response()
    })?;
    Ok(Json(json!({
        "ok": true,
        "restoredFiles": stats.restored_files,
        "deletedExtraFiles": stats.deleted_extra_files,
    })))
}

async fn multipart_err_response(err_msg: &str, is_too_large: bool) -> Response {
    if is_too_large
        || err_msg.to_ascii_lowercase().contains("length limit")
        || err_msg.to_ascii_lowercase().contains("payload too large")
    {
        (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({
                "error": format!("upload exceeds {} byte limit", docs_engine::MAX_UPLOAD_BYTES),
                "code": "PAYLOAD_TOO_LARGE",
                "maxBytes": docs_engine::MAX_UPLOAD_BYTES
            })),
        )
            .into_response()
    } else {
        (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": err_msg, "code": "UPLOAD_ERROR" })),
        )
            .into_response()
    }
}

async fn upload_file(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    mut multipart: Multipart,
) -> Result<Json<UploadReceipt>, Response> {
    let mut field = loop {
        match multipart.next_field().await {
            Ok(Some(f)) => {
                let is_file = f.file_name().is_some()
                    || matches!(f.name(), Some("file" | "attachment"));
                if is_file {
                    break f;
                }
            }
            Ok(None) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "no file uploaded", "code": "VALIDATION_ERROR" })),
                )
                    .into_response());
            }
            Err(e) => {
                let too_big = e.status() == StatusCode::PAYLOAD_TOO_LARGE;
                return Err(multipart_err_response(&e.to_string(), too_big).await);
            }
        }
    };

    let raw_name = field.file_name().unwrap_or("upload.bin").to_string();
    let name = docs_engine::sanitize_filename(&raw_name);
    let mime = field
        .content_type()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("application/octet-stream")
        .to_string();
    let id = short_id("upl");
    let dest_path = tenant.upload_file_path(&id);
    if let Some(parent) = dest_path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }

    let mut file = tokio::fs::File::create(&dest_path).await.map_err(|e| {
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("failed to allocate upload file: {e}") })),
        )
            .into_response()
    })?;

    use tokio::io::AsyncWriteExt;
    let mut total_bytes: usize = 0;
    loop {
        match field.chunk().await {
            Ok(Some(chunk)) => {
                total_bytes = total_bytes.saturating_add(chunk.len());
                if total_bytes > docs_engine::MAX_UPLOAD_BYTES {
                    drop(file);
                    let _ = tokio::fs::remove_file(&dest_path).await;
                    return Err(multipart_err_response("upload exceeds 50 MiB limit", true).await);
                }
                if let Err(e) = file.write_all(&chunk).await {
                    drop(file);
                    let _ = tokio::fs::remove_file(&dest_path).await;
                    return Err((
                        StatusCode::INTERNAL_SERVER_ERROR,
                        Json(json!({ "error": format!("upload write failed: {e}") })),
                    )
                        .into_response());
                }
            }
            Ok(None) => break,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&dest_path).await;
                let too_big = e.status() == StatusCode::PAYLOAD_TOO_LARGE;
                return Err(multipart_err_response(&e.to_string(), too_big).await);
            }
        }
    }
    if let Err(e) = file.flush().await {
        let _ = tokio::fs::remove_file(&dest_path).await;
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": format!("upload flush failed: {e}") })),
        )
            .into_response());
    }
    drop(file);

    let receipt = UploadReceipt {
        id: id.clone(),
        name,
        mime,
        size: total_bytes as u64,
        status: "staged".into(),
        url: Some(format!("/v1/uploads/{id}")),
    };
    let ts = now_ms();
    let rec_db = receipt.clone();
    if let Err(e) = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::insert_staged_upload(tx, &rec_db, ts)
        })
        .await
    {
        let _ = tokio::fs::remove_file(&dest_path).await;
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": e.to_string() })),
        )
            .into_response());
    }
    tenant.domain.write().await.uploads.push(receipt.clone());
    Ok(Json(receipt))
}

async fn get_upload(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<DownloadTicketQuery>,
) -> Response {
    let expected_path = format!("/v1/uploads/{id}");
    let tenant = match resolve_tenant_for_download(&pool, &headers, q.ticket.as_deref(), &expected_path).await {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    if !docs_engine::is_safe_id(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let id_q = id.clone();
    let row_opt = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::get_upload(tx, &id_q))
        .await
        .ok()
        .flatten();
    let Some(row) = row_opt else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let path = tenant.upload_file_path(&id);
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return StatusCode::NOT_FOUND.into_response();
    };

    let (tx, rx) = tokio::sync::mpsc::channel::<Result<Bytes, std::io::Error>>(4);
    tokio::spawn(async move {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            match file.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    if tx.send(Ok(Bytes::copy_from_slice(&buf[..n]))).await.is_err() {
                        break;
                    }
                }
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    break;
                }
            }
        }
    });

    let safe_mime = docs_engine::safe_download_mime(&row.receipt.mime);
    let disp = docs_engine::content_disposition_attachment(&row.receipt.name);
    let body = Body::from_stream(ReceiverStream::new(rx));
    let mut resp = Response::new(body);
    let hdrs = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&safe_mime) {
        hdrs.insert(header::CONTENT_TYPE, v);
    }
    hdrs.insert(
        header::HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(v) = HeaderValue::from_str(&disp) {
        hdrs.insert(header::CONTENT_DISPOSITION, v);
    }
    if let Ok(v) = HeaderValue::from_str(&row.receipt.size.to_string()) {
        hdrs.insert(header::CONTENT_LENGTH, v);
    }
    resp
}

async fn delete_upload(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    if !docs_engine::is_safe_id(&id) {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "upload not found" }))).into_response());
    }
    let id_c = id.clone();
    let outcome = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::delete_staged_upload(tx, &id_c)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    match outcome {
        workspace_db::DeleteUploadOutcome::NotFound => Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "upload not found", "code": "NOT_FOUND" })),
        )
            .into_response()),
        workspace_db::DeleteUploadOutcome::AlreadyCommitted => Err((
            StatusCode::CONFLICT,
            Json(json!({
                "error": "upload is already committed to a message",
                "code": "UPLOAD_COMMITTED"
            })),
        )
            .into_response()),
        workspace_db::DeleteUploadOutcome::Deleted => {
            let _ = tokio::fs::remove_file(tenant.upload_file_path(&id)).await;
            tenant.domain.write().await.uploads.retain(|u| u.id != id);
            Ok(Json(json!({ "ok": true })))
        }
    }
}

async fn list_artifacts(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<Artifact>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.artifacts.clone()))
}

async fn batch_delete_artifacts(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<BatchDeleteArtifactsRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let ids = req.ids.clone();
    let removed = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            let mut out = Vec::new();
            for aid in &ids {
                if let Some(thr_id) = workspace_db::delete_artifact_row(tx, aid)? {
                    out.push((aid.clone(), thr_id));
                }
            }
            Ok(out)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    {
        let mut dom = tenant.domain.write().await;
        for (aid, _) in &removed {
            dom.artifacts.retain(|a| &a.id != aid);
            dom.artifact_bytes.remove(aid);
        }
    }
    for (aid, thr_id) in &removed {
        let _ = tokio::fs::remove_file(tenant.artifact_file_path(aid)).await;
        pool.publish_event(
            &tenant,
            &ServerEvent::ArtifactRemoved {
                artifact_id: aid.clone(),
                thread_id: thr_id.clone(),
            },
        ).await;
    }
    Ok(Json(json!({ "ok": true, "deleted": removed.len() })))
}

async fn delete_artifact(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let id_c = id.clone();
    let removed = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::delete_artifact_row(tx, &id_c)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    let Some(thr_id) = removed else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "artifact not found" }))).into_response());
    };
    let _ = tokio::fs::remove_file(tenant.artifact_file_path(&id)).await;
    {
        let mut dom = tenant.domain.write().await;
        dom.artifacts.retain(|a| a.id != id);
        dom.artifact_bytes.remove(&id);
    }
    pool.publish_event(
        &tenant,
        &ServerEvent::ArtifactRemoved {
            artifact_id: id,
            thread_id: thr_id,
        },
    ).await;
    Ok(Json(json!({ "ok": true, "deleted": 1 })))
}

async fn load_artifact_raw_bytes(tenant: &TenantState, id: &str) -> Option<Bytes> {
    if let Some(b) = tenant.domain.read().await.artifact_bytes.get(id).cloned() {
        return Some(b);
    }
    tokio::fs::read(tenant.artifact_file_path(id))
        .await
        .ok()
        .map(Bytes::from)
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PreviewArtifactQuery {
    #[serde(default, alias = "sheet_index")]
    sheet_index: Option<usize>,
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
}

async fn preview_artifact(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<PreviewArtifactQuery>,
) -> Result<Json<DocumentPreviewPayload>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let art = {
        let dom = tenant.domain.read().await;
        dom.artifacts.iter().find(|a| a.id == id).cloned()
    };
    let Some(art) = art else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "artifact not found" }))).into_response());
    };
    let bytes = load_artifact_raw_bytes(&tenant, &id).await.unwrap_or_default();
    let sheet_index = q.sheet_index.unwrap_or(0);
    let offset = q.offset.unwrap_or(0);
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    let art_id = art.id.clone();
    let rel = art.rel_path.clone();
    let mime = art.mime.clone();
    let mode = art.preview_mode;
    let _ = mode;
    let payload = tokio::task::spawn_blocking(move || {
        docs_engine::preview_document_bytes(&art_id, &rel, &mime, &bytes, sheet_index, offset, limit)
    })
    .await
    .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    Ok(Json(payload))
}

async fn download_artifact(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<DownloadTicketQuery>,
) -> Response {
    let expected_path = format!("/v1/artifacts/{id}/download");
    let tenant = match resolve_tenant_for_download(&pool, &headers, q.ticket.as_deref(), &expected_path).await {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    if !docs_engine::is_safe_id(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let art_opt = {
        let dom = tenant.domain.read().await;
        dom.artifacts.iter().find(|a| a.id == id).cloned()
    };
    let Some(art) = art_opt else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Some(bytes) = load_artifact_raw_bytes(&tenant, &id).await else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let safe_mime = docs_engine::safe_download_mime(&art.mime);
    let filename = art
        .rel_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(&art.title);
    let disp = docs_engine::content_disposition_attachment(filename);
    let byte_len = bytes.len();
    let mut resp = Response::new(Body::from(bytes));
    let hdrs = resp.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&safe_mime) {
        hdrs.insert(header::CONTENT_TYPE, v);
    }
    hdrs.insert(
        header::HeaderName::from_static("x-content-type-options"),
        HeaderValue::from_static("nosniff"),
    );
    if let Ok(v) = HeaderValue::from_str(&disp) {
        hdrs.insert(header::CONTENT_DISPOSITION, v);
    }
    if let Ok(v) = HeaderValue::from_str(&byte_len.to_string()) {
        hdrs.insert(header::CONTENT_LENGTH, v);
    }
    resp
}

async fn list_schedules_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<Schedule>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let list = pool
        .tenant_tx(&tenant, |tx, _counters, _actions| list_schedules(tx))
        .await
        .unwrap_or_default();
    Ok(Json(list))
}

async fn create_schedule(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<CreateScheduleRequest>,
) -> Result<Json<Schedule>, Response> {
    let ts = now_ms();
    let next_run_at = compute_next_run_at_tz(req.kind, &req.expression, &req.timezone, ts)
        .map_err(|e| {
            (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": e, "code": "INVALID_SCHEDULE" })),
            )
                .into_response()
        })?;
    let sched = Schedule {
        id: short_id("sched"),
        title: req.title,
        prompt: req.prompt,
        kind: req.kind,
        next_run_at,
        expression: req.expression,
        timezone: req.timezone,
        status: ScheduleStatus::Active,
        completed_at: None,
        last_run_at: None,
        delivery_target: req.delivery_target,
        created_at: ts,
    };
    let sched_db = sched.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| save_schedule(tx, &sched_db))
        .await;
    pool.publish_event(
        &tenant,
        &ServerEvent::ScheduleChanged {
            schedule_id: sched.id.clone(),
            action: "created".into(),
        },
    ).await;
    Ok(Json(sched))
}

async fn update_schedule(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateScheduleRequest>,
) -> Result<Json<Schedule>, Response> {
    let ts = now_ms();
    let id_c = id.clone();
    let res = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| {
            let mut list = list_schedules(tx)?;
            let Some(s) = list.iter_mut().find(|x| x.id == id_c) else {
                return Ok(Ok(None));
            };
            let prev_status = s.status;
            if let Some(k) = req.kind {
                s.kind = k;
            }
            if let Some(t) = req.title {
                s.title = t;
            }
            if let Some(p) = req.prompt {
                s.prompt = p;
            }
            if let Some(ex) = req.expression {
                s.expression = ex;
            }
            if let Some(st) = req.status {
                if st == ScheduleStatus::Completed {
                    s.status = ScheduleStatus::Completed;
                    s.completed_at = Some(s.completed_at.unwrap_or(ts));
                    s.next_run_at = None;
                } else if prev_status == ScheduleStatus::Completed {
                    s.completed_at = None;
                    s.status = if s.kind == ScheduleKind::Once {
                        st
                    } else {
                        ScheduleStatus::Paused
                    };
                } else {
                    s.status = st;
                }
            }
            if s.status != ScheduleStatus::Completed {
                match compute_next_run_at_tz(s.kind, &s.expression, &s.timezone, ts) {
                    Ok(next) => s.next_run_at = next,
                    Err(e) => return Ok(Err(e)),
                }
            }
            save_schedule(tx, s)?;
            Ok(Ok(Some(s.clone())))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    let s = match res {
        Ok(Some(s)) => s,
        Ok(None) => {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "schedule not found" }))).into_response());
        }
        Err(msg) => {
            return Err((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({ "error": msg, "code": "INVALID_SCHEDULE" })),
            )
                .into_response());
        }
    };
    pool.publish_event(
        &tenant,
        &ServerEvent::ScheduleChanged {
            schedule_id: id,
            action: "updated".into(),
        },
    ).await;
    Ok(Json(s))
}

async fn delete_schedule_route(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let id_c = id.clone();
    let deleted = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| delete_schedule(tx, &id_c))
        .await
        .unwrap_or(false);
    if deleted {
        pool.publish_event(
            &tenant,
            &ServerEvent::ScheduleChanged {
                schedule_id: id,
                action: "deleted".into(),
            },
        ).await;
    }
    Ok(Json(json!({ "ok": deleted })))
}

async fn list_schedule_runs(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<ScheduleRunRecord>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let id_q = id.clone();
    let runs = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            workspace_db::list_schedule_runs_for(tx, &id_q)
        })
        .await
        .unwrap_or_default();
    Ok(Json(runs))
}

async fn list_todos(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<TodoItem>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.todos.clone()))
}

async fn create_todo(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<CreateTodoRequest>,
) -> Result<Json<TodoItem>, Response> {
    if req.title.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "title must not be empty", "code": "VALIDATION_ERROR" })),
        )
            .into_response());
    }
    let ts = now_ms();
    let id = short_id("todo");
    let parent_id = req.parent_id.filter(|s| !s.trim().is_empty());
    let category_in = req.category;
    let res = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            let mut category = category_in;
            if let Some(ref pid) = parent_id {
                match workspace_db::check_todo_parent(tx, Some(&id), pid)? {
                    workspace_db::TodoParentCheck::Valid { inherited_category } => {
                        if category.is_none() {
                            category = inherited_category;
                        }
                    }
                    workspace_db::TodoParentCheck::ParentNotFound => {
                        return Ok(Err("parentId does not exist in workspace"));
                    }
                    workspace_db::TodoParentCheck::Cyclic => {
                        return Ok(Err("cyclic parentId is not allowed"));
                    }
                }
            }
            let item = TodoItem {
                id,
                title: req.title,
                note: req.note,
                category,
                parent_id,
                status: TodoStatus::Open,
                completed_at: None,
                due_at: req.due_at,
                snoozed_until: None,
                created_at: ts,
            };
            workspace_db::save_todo(tx, &item)?;
            Ok(Ok(item))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    let item = match res {
        Ok(item) => item,
        Err(msg) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": msg, "code": "VALIDATION_ERROR" })),
            )
                .into_response());
        }
    };
    tenant.domain.write().await.todos.push(item.clone());
    pool.publish_event(
        &tenant,
        &ServerEvent::TodoChanged {
            todo_id: item.id.clone(),
            action: "created".into(),
        },
    ).await;
    Ok(Json(item))
}

async fn update_todo(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateTodoRequest>,
) -> Result<Json<TodoItem>, Response> {
    let ts = now_ms();
    let existing = {
        let dom = tenant.domain.read().await;
        dom.todos.iter().find(|t| t.id == id).cloned()
    };
    let Some(mut item) = existing else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "todo not found" }))).into_response());
    };
    if let Some(t) = req.title {
        item.title = t;
    }
    if let Some(n) = req.note {
        item.note = Some(n);
    }
    if let Some(c) = req.category {
        item.category = Some(c);
    }
    if let Some(d) = req.due_at {
        item.due_at = Some(d);
    }
    if let Some(s) = req.status {
        if s == TodoStatus::Done && item.status != TodoStatus::Done {
            item.completed_at = Some(item.completed_at.unwrap_or(ts));
        } else if s != TodoStatus::Done {
            item.completed_at = None;
        }
        item.status = s;
    }
    if let Some(u) = req.snoozed_until {
        item.snoozed_until = Some(u);
    }
    let parent_opt = req.parent_id;
    let item_in = item.clone();
    let res = pool
        .tenant_tx(&tenant, move |tx, _, _| {
            let mut next = item_in;
            if let Some(ref pid) = parent_opt {
                if pid.trim().is_empty() {
                    next.parent_id = None;
                } else {
                    match workspace_db::check_todo_parent(tx, Some(&next.id), pid)? {
                        workspace_db::TodoParentCheck::Valid { .. } => {
                            next.parent_id = Some(pid.clone());
                        }
                        workspace_db::TodoParentCheck::ParentNotFound => {
                            return Ok(Err("parentId does not exist in workspace"));
                        }
                        workspace_db::TodoParentCheck::Cyclic => {
                            return Ok(Err("cyclic parentId is not allowed"));
                        }
                    }
                }
            }
            workspace_db::save_todo(tx, &next)?;
            Ok(Ok(next))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    let updated = match res {
        Ok(u) => u,
        Err(msg) => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": msg, "code": "VALIDATION_ERROR" })),
            )
                .into_response());
        }
    };
    {
        let mut dom = tenant.domain.write().await;
        if let Some(slot) = dom.todos.iter_mut().find(|t| t.id == id) {
            *slot = updated.clone();
        }
    }
    pool.publish_event(
        &tenant,
        &ServerEvent::TodoChanged {
            todo_id: id,
            action: "updated".into(),
        },
    ).await;
    Ok(Json(updated))
}

async fn delete_todo(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let id_c = id.clone();
    let deleted = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::delete_todo_row(tx, &id_c))
        .await
        .unwrap_or(false);
    {
        let mut dom = tenant.domain.write().await;
        dom.todos.retain(|t| t.id != id);
        for t in &mut dom.todos {
            if t.parent_id.as_deref() == Some(id.as_str()) {
                t.parent_id = None;
            }
        }
    }
    if deleted {
        pool.publish_event(
            &tenant,
            &ServerEvent::TodoChanged {
                todo_id: id,
                action: "deleted".into(),
            },
        ).await;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn list_watchers_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<Watcher>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let list = pool
        .tenant_tx(&tenant, |tx, _counters, _actions| list_watchers(tx))
        .await
        .unwrap_or_default();
    Ok(Json(list))
}

async fn create_watcher(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<CreateWatcherRequest>,
) -> Result<Json<Watcher>, Response> {
    let w = Watcher {
        id: short_id("watch"),
        name: req.name,
        source_kind: req.source_kind,
        target: req.target,
        condition_summary: req.condition_summary,
        status: WatcherStatus::Active,
        cooldown_sec: req.cooldown_sec,
        active_window: req.active_window,
        silence_timeout_sec: req.silence_timeout_sec,
        last_checked_at: None,
        last_triggered_at: None,
        consecutive_errors: 0,
    };
    let w_db = w.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| save_watcher(tx, &w_db))
        .await;
    Ok(Json(w))
}

async fn dry_run_watcher_route(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    Json(req): Json<CreateWatcherRequest>,
) -> Result<Json<WatcherDryRunResult>, Response> {
    let probe = Watcher {
        id: "dry_run".into(),
        name: req.name,
        source_kind: req.source_kind,
        target: req.target,
        condition_summary: req.condition_summary,
        status: WatcherStatus::Active,
        cooldown_sec: req.cooldown_sec,
        active_window: req.active_window,
        silence_timeout_sec: req.silence_timeout_sec,
        last_checked_at: None,
        last_triggered_at: None,
        consecutive_errors: 0,
    };
    Ok(Json(dry_run_watcher(tenant.env.as_ref(), &probe)))
}

async fn update_watcher(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(req): Json<UpdateWatcherRequest>,
) -> Result<Json<Watcher>, Response> {
    let updated = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| {
            let mut list = list_watchers(tx)?;
            let Some(w) = list.iter_mut().find(|x| x.id == id) else {
                return Ok(None);
            };
            if let Some(sk) = req.source_kind { w.source_kind = sk; }
            if let Some(t) = req.target { w.target = t; }
            if let Some(c) = req.cooldown_sec { w.cooldown_sec = c; }
            if let Some(n) = req.name { w.name = n; }
            if let Some(st) = req.status { w.status = st; }
            if let Some(cs) = req.condition_summary { w.condition_summary = cs; }
            save_watcher(tx, w)?;
            Ok(Some(w.clone()))
        })
        .await
        .unwrap_or(None);
    let Some(w) = updated else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "watcher not found" }))).into_response());
    };
    Ok(Json(w))
}

async fn delete_watcher_route(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let deleted = pool
        .tenant_tx(&tenant, move |tx, _counters, _actions| delete_watcher(tx, &id))
        .await
        .unwrap_or(false);
    Ok(Json(json!({ "ok": deleted })))
}

async fn list_watcher_history(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<Vec<WatcherHistoryRecord>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let hist = tenant
        .domain
        .read()
        .await
        .watcher_history
        .iter()
        .filter(|h| h.watcher_id == id)
        .cloned()
        .collect();
    Ok(Json(hist))
}

fn infer_memory_category(path: &str) -> MemoryDocCategory {
    let p = path.to_ascii_lowercase();
    if p.starts_with("rules/") { MemoryDocCategory::Rules }
    else if p.starts_with("playbooks/") { MemoryDocCategory::Playbook }
    else if p.starts_with("user/") { MemoryDocCategory::User }
    else if p.starts_with("daily/") { MemoryDocCategory::Daily }
    else { MemoryDocCategory::Topic }
}

async fn list_memory_docs(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<MemoryDocSummary>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.memory.lock().expect("memory lock").list_active_summaries()))
}

async fn read_memory_doc(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(path): Path<String>,
) -> Result<Json<MemoryDocDetail>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let doc = tenant
        .memory
        .lock()
        .expect("memory lock")
        .read_doc(&path, now_ms());
    let Some(doc) = doc else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "memory doc not found" }))).into_response());
    };
    Ok(Json(doc))
}

async fn write_memory_doc(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(path): Path<String>,
    Json(req): Json<WriteMemoryDocRequest>,
) -> Result<Json<MemoryDocDetail>, Response> {
    let title = req
        .content
        .lines()
        .find(|l| !l.trim().is_empty())
        .map(|l| l.trim().trim_start_matches('#').trim().to_string())
        .unwrap_or_else(|| path.clone());
    let cat = infer_memory_category(&path);
    let (doc, mem_snap) = {
        let mut mem = tenant.memory.lock().expect("memory lock");
        let doc = mem
            .write_doc(&path, cat, title, req.content, cat == MemoryDocCategory::Rules, true, now_ms())
            .map_err(|e| (StatusCode::CONFLICT, Json(json!({ "error": e.to_string() }))).into_response())?;
        (doc, mem.clone())
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_memory_store(tx, &mem_snap))
        .await;
    pool.publish_event(
        &tenant,
        &ServerEvent::MemoryChanged {
            path: doc.summary.path.clone(),
            revision: doc.summary.revision,
            source: "api".into(),
        },
    ).await;
    Ok(Json(doc))
}

async fn delete_memory_doc(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(path): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let (ok, mem_snap) = {
        let mut mem = tenant.memory.lock().expect("memory lock");
        let ok = mem.delete_doc(&path, now_ms());
        (ok, ok.then(|| mem.clone()))
    };
    if let Some(snap) = mem_snap {
        let _ = pool
            .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_memory_store(tx, &snap))
            .await;
        pool.publish_event(
            &tenant,
            &ServerEvent::MemoryChanged {
                path,
                revision: 0,
                source: "api".into(),
            },
        ).await;
    }
    Ok(Json(json!({ "ok": ok })))
}

async fn search_memory(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Vec<MemorySearchHit>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let query = q.q.unwrap_or_default();
    Ok(Json(tenant.memory.lock().expect("memory lock").search(&query, 20)))
}

async fn reflect_memory(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<MemoryReflectionResult>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let (res, mem_snap) = {
        let mut mem = tenant.memory.lock().expect("memory lock");
        let drained = mem.drain_signals();
        let res = mem.record_reflection(Vec::new(), format!("Processed {} signal(s)", drained.len()), now_ms());
        (res, mem.clone())
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_memory_store(tx, &mem_snap))
        .await;
    Ok(Json(res))
}

async fn list_memory_snapshots(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<MemorySnapshot>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.memory.lock().expect("memory lock").list_snapshots()))
}

async fn rollback_memory(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let mem_snap = {
        let mut mem = tenant.memory.lock().expect("memory lock");
        mem.rollback_to(&id)
            .map_err(|e| (StatusCode::NOT_FOUND, Json(json!({ "error": e.to_string() }))).into_response())?;
        mem.clone()
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_memory_store(tx, &mem_snap))
        .await;
    Ok(Json(json!({ "ok": true })))
}

async fn list_providers(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<ModelProviderConfig>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.providers.clone()))
}

async fn upsert_provider(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<UpsertProviderRequest>,
) -> Result<Json<ModelProviderConfig>, Response> {
    let saved = pool
        .upsert_tenant_provider(&tenant, req)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response())?;
    Ok(Json(saved))
}

async fn upsert_provider_by_id(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
    Json(mut req): Json<UpsertProviderRequest>,
) -> Result<Json<ModelProviderConfig>, Response> {
    req.id = id;
    let saved = pool
        .upsert_tenant_provider(&tenant, req)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response())?;
    Ok(Json(saved))
}

async fn delete_provider(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let deleted = pool
        .delete_tenant_provider(&tenant, &id)
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response())?;
    if !deleted {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "provider not found" })),
        )
            .into_response());
    }
    Ok(Json(json!({ "ok": true })))
}

async fn test_provider(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    let (prov_opt, stored_key) = {
        let dom = tenant.domain.read().await;
        (
            dom.providers.iter().find(|p| p.id == id).cloned(),
            dom.provider_keys.get(&id).cloned(),
        )
    };
    let Some(prov) = prov_opt else {
        return Err((
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "provider not found", "code": "NOT_FOUND" })),
        )
            .into_response());
    };
    let api_lc = prov.api.trim().to_ascii_lowercase();
    if api_lc.is_empty() || api_lc == "faux" {
        return Ok(Json(json!({
            "ok": true,
            "providerId": id,
            "latencyMs": 1,
            "message": "Faux local provider ready"
        })));
    }

    let id_lc = prov.id.trim().to_ascii_lowercase();
    let candidates: &[&str] = if id_lc.contains("deepseek") || api_lc == "deepseek" {
        &["DEEPSEEK_API_KEY", "OKA_API_KEY"]
    } else if id_lc.contains("anthropic") || api_lc.contains("anthropic") {
        &["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OKA_API_KEY"]
    } else {
        &["OPENAI_API_KEY", "OKA_API_KEY"]
    };
    let api_key = stored_key
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            candidates
                .iter()
                .find_map(|var| std::env::var(var).ok().filter(|v| !v.trim().is_empty()))
        });
    let base = prov.base_url.trim().trim_end_matches('/');
    if base.is_empty() || api_key.is_none() {
        return Ok(Json(json!({
            "ok": false,
            "providerId": id,
            "status": 401,
            "latencyMs": 0,
            "error": "missing baseUrl or API key",
            "message": "Provider missing baseUrl or API key"
        })));
    }
    let key = api_key.unwrap_or_default();
    let is_anthropic = api_lc.contains("anthropic");
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap_or_default();

    let models_url = {
        let root = base
            .strip_suffix("/chat/completions")
            .or_else(|| base.strip_suffix("/responses"))
            .or_else(|| base.strip_suffix("/messages"))
            .unwrap_or(base);
        if root.ends_with("/v1") || !is_anthropic {
            format!("{root}/models")
        } else {
            format!("{root}/v1/models")
        }
    };

    let started = Instant::now();
    let mut req_builder = client.get(&models_url);
    if is_anthropic {
        req_builder = req_builder
            .header("x-api-key", &key)
            .header("anthropic-version", "2023-06-01");
    } else {
        req_builder = req_builder.bearer_auth(&key);
    }

    let first_resp = req_builder.send().await;
    let probe_resp = match first_resp {
        Ok(r) if matches!(r.status(), StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED) => {
            let default_model = if is_anthropic {
                "claude-3-5-haiku-latest"
            } else if api_lc == "deepseek" {
                "deepseek-chat"
            } else {
                "gpt-4o-mini"
            };
            let model = prov
                .models
                .first()
                .map(|m| m.id.as_str())
                .unwrap_or(default_model);
            let post_url = if is_anthropic {
                if base.ends_with("/v1/messages") {
                    base.to_string()
                } else if base.ends_with("/v1") {
                    format!("{base}/messages")
                } else {
                    format!("{base}/v1/messages")
                }
            } else if api_lc == "openai-responses" {
                if base.ends_with("/responses") {
                    base.to_string()
                } else {
                    format!("{base}/responses")
                }
            } else if base.ends_with("/chat/completions") {
                base.to_string()
            } else {
                format!("{base}/chat/completions")
            };
            if is_anthropic {
                client
                    .post(&post_url)
                    .header("x-api-key", &key)
                    .header("anthropic-version", "2023-06-01")
                    .json(&json!({
                        "model": model,
                        "max_tokens": 1,
                        "stream": false,
                        "messages": [{ "role": "user", "content": "ping" }]
                    }))
                    .send()
                    .await
            } else if api_lc == "openai-responses" {
                client
                    .post(&post_url)
                    .bearer_auth(&key)
                    .json(&json!({
                        "model": model,
                        "max_output_tokens": 16,
                        "stream": false,
                        "input": "ping"
                    }))
                    .send()
                    .await
            } else {
                client
                    .post(&post_url)
                    .bearer_auth(&key)
                    .json(&json!({
                        "model": model,
                        "max_tokens": 1,
                        "stream": false,
                        "messages": [{ "role": "user", "content": "ping" }]
                    }))
                    .send()
                    .await
            }
        }
        other => other,
    };

    let latency_ms = started.elapsed().as_millis() as u64;
    match probe_resp {
        Ok(resp) => {
            let status = resp.status();
            if status.is_success() {
                Ok(Json(json!({
                    "ok": true,
                    "providerId": id,
                    "status": status.as_u16(),
                    "latencyMs": latency_ms,
                    "message": "ok"
                })))
            } else {
                let body_snippet = resp.text().await.unwrap_or_default();
                let snippet: String = body_snippet.chars().take(240).collect();
                Ok(Json(json!({
                    "ok": false,
                    "providerId": id,
                    "status": status.as_u16(),
                    "latencyMs": latency_ms,
                    "error": format!("HTTP {}", status.as_u16()),
                    "message": if snippet.is_empty() { status.to_string() } else { snippet }
                })))
            }
        }
        Err(e) => Ok(Json(json!({
            "ok": false,
            "providerId": id,
            "status": null,
            "latencyMs": latency_ms,
            "error": e.to_string(),
            "message": e.to_string()
        }))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoverModelsRequest {
    api: String,
    base_url: String,
    #[serde(default)]
    api_key: Option<String>,
    #[serde(default)]
    provider_id: Option<String>,
}

fn parse_discovered_models_json(payload: &serde_json::Value) -> Vec<serde_json::Value> {
    let items: &[serde_json::Value] = if let Some(arr) = payload.as_array() {
        arr.as_slice()
    } else if let Some(arr) = payload.get("data").and_then(|v| v.as_array()) {
        arr.as_slice()
    } else if let Some(arr) = payload.get("models").and_then(|v| v.as_array()) {
        arr.as_slice()
    } else {
        &[]
    };
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let (raw_id, label, ctx_raw) = if let Some(s) = item.as_str() {
            (s.to_string(), s.to_string(), 0u64)
        } else if let Some(obj) = item.as_object() {
            let id_str = obj
                .get("id")
                .and_then(|v| v.as_str())
                .or_else(|| obj.get("name").and_then(|v| v.as_str()))
                .unwrap_or("");
            let trimmed_id = id_str.trim().trim_start_matches("models/").to_string();
            let lbl = obj
                .get("display_name")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    obj.get("label")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                })
                .or_else(|| {
                    obj.get("name")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && s.trim_start_matches("models/") != trimmed_id)
                })
                .unwrap_or(&trimmed_id)
                .to_string();
            let ctx = obj
                .get("context_window")
                .or_else(|| obj.get("context_length"))
                .or_else(|| obj.get("max_context_length"))
                .or_else(|| obj.get("contextWindow"))
                .and_then(|v| v.as_u64())
                .unwrap_or(0);
            (trimmed_id, lbl, ctx)
        } else {
            continue;
        };
        let id = raw_id.trim().trim_start_matches("models/");
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        let context_window: u32 = if ctx_raw > 0 && ctx_raw <= u32::MAX as u64 {
            ctx_raw as u32
        } else {
            128_000
        };
        out.push(json!({
            "id": id,
            "label": if label.trim().is_empty() { id } else { label.trim() },
            "contextWindow": context_window,
            "supportsVision": true
        }));
    }
    out
}

async fn discover_provider_models(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    Json(req): Json<DiscoverModelsRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let api_lc = req.api.trim().to_ascii_lowercase();
    let base = req.base_url.trim().trim_end_matches('/');
    if !(base.starts_with("http://") || base.starts_with("https://")) {
        return Ok(Json(json!({
            "ok": false,
            "status": 400,
            "models": [],
            "error": "请输入有效的 Base URL（需以 http:// 或 https:// 开头）"
        })));
    }
    let stored_key = if let Some(pid) = req.provider_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let dom = tenant.domain.read().await;
        dom.provider_keys.get(pid).cloned()
    } else {
        None
    };
    let explicit_key = req
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let pid_lc = req
        .provider_id
        .as_deref()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let env_candidates: &[&str] = if pid_lc.contains("deepseek") || api_lc == "deepseek" {
        &["DEEPSEEK_API_KEY", "OKA_API_KEY"]
    } else if pid_lc.contains("anthropic") || api_lc.contains("anthropic") {
        &["ANTHROPIC_API_KEY", "DEEPSEEK_API_KEY", "OKA_API_KEY"]
    } else {
        &["OPENAI_API_KEY", "OKA_API_KEY"]
    };
    let api_key = explicit_key
        .or_else(|| stored_key.filter(|v| !v.trim().is_empty()))
        .or_else(|| {
            env_candidates
                .iter()
                .find_map(|var| std::env::var(var).ok().filter(|v| !v.trim().is_empty()))
        });
    let Some(key) = api_key else {
        return Ok(Json(json!({
            "ok": false,
            "status": 401,
            "models": [],
            "error": "请先输入 API Key 再拉取模型列表"
        })));
    };

    let is_anthropic = api_lc.contains("anthropic");
    let stripped_root = base
        .strip_suffix("/chat/completions")
        .or_else(|| base.strip_suffix("/responses"))
        .or_else(|| base.strip_suffix("/messages"))
        .or_else(|| base.strip_suffix("/models"))
        .unwrap_or(base)
        .trim_end_matches('/');
    let root_lc = stripped_root.to_ascii_lowercase();
    let has_ver_suffix = root_lc.ends_with("/v1") || root_lc.contains("/v1beta/openai");
    let primary_url = if has_ver_suffix {
        format!("{stripped_root}/models")
    } else {
        format!("{stripped_root}/v1/models")
    };
    let alt_url = format!("{stripped_root}/models");
    let candidates = if alt_url != primary_url {
        vec![primary_url, alt_url]
    } else {
        vec![primary_url]
    };

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_default();
    let started = Instant::now();
    let mut last_resp: Option<Result<reqwest::Response, reqwest::Error>> = None;
    for (i, url) in candidates.iter().enumerate() {
        let mut rb = client.get(url);
        if is_anthropic {
            rb = rb
                .header("x-api-key", &key)
                .header("anthropic-version", "2023-06-01");
        } else {
            rb = rb.bearer_auth(&key);
        }
        let res = rb.send().await;
        match res {
            Ok(r) if i + 1 < candidates.len() && matches!(r.status(), StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED) => {
                let _ = r.bytes().await;
                last_resp = None;
                continue;
            }
            other => {
                last_resp = Some(other);
                break;
            }
        }
    }
    let latency_ms = started.elapsed().as_millis() as u64;
    match last_resp {
        Some(Ok(resp)) => {
            let status = resp.status();
            let content_type = resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_ascii_lowercase();
            let body = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                let snippet: String = body.trim().chars().take(220).collect();
                return Ok(Json(json!({
                    "ok": false,
                    "status": status.as_u16(),
                    "latencyMs": latency_ms,
                    "models": [],
                    "error": if snippet.is_empty() { format!("拉取失败 (HTTP {})", status.as_u16()) } else { format!("拉取失败 ({})：{}", status.as_u16(), snippet) }
                })));
            }
            let body_trim = body.trim_start();
            if content_type.contains("text/html")
                || body_trim.to_ascii_lowercase().starts_with("<!doctype html")
                || body_trim.to_ascii_lowercase().starts_with("<html")
            {
                return Ok(Json(json!({
                    "ok": false,
                    "status": status.as_u16(),
                    "latencyMs": latency_ms,
                    "models": [],
                    "error": "接口返回了网页而非模型列表 JSON，请检查 Base URL"
                })));
            }
            let parsed: serde_json::Value = match serde_json::from_str(&body) {
                Ok(v) => v,
                Err(_) => {
                    return Ok(Json(json!({
                        "ok": false,
                        "status": status.as_u16(),
                        "latencyMs": latency_ms,
                        "models": [],
                        "error": "接口返回的内容不是有效的 JSON，请检查 Base URL"
                    })));
                }
            };
            let models = parse_discovered_models_json(&parsed);
            if models.is_empty() {
                return Ok(Json(json!({
                    "ok": false,
                    "status": status.as_u16(),
                    "latencyMs": latency_ms,
                    "models": [],
                    "error": "接口未返回任何可用模型，可手动输入模型 ID"
                })));
            }
            Ok(Json(json!({
                "ok": true,
                "status": status.as_u16(),
                "latencyMs": latency_ms,
                "models": models
            })))
        }
        Some(Err(e)) => Ok(Json(json!({
            "ok": false,
            "status": null,
            "latencyMs": latency_ms,
            "models": [],
            "error": format!("无法连接模型列表接口：{}", e)
        }))),
        None => Ok(Json(json!({
            "ok": false,
            "status": null,
            "latencyMs": latency_ms,
            "models": [],
            "error": "无法连接模型列表接口"
        }))),
    }
}

async fn get_routing(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<ModelRoutingConfig>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.routing.clone()))
}

async fn put_routing(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    State(pool): State<Arc<HostPool>>,
    Json(cfg): Json<ModelRoutingConfig>,
) -> Result<Json<ModelRoutingConfig>, Response> {
    let cfg = cfg.normalized();
    let agent_cfg = {
        let dom = tenant.domain.read().await;
        build_agent_config_with_sandbox(&cfg, &dom.providers, dom.sandbox.deny_network)
    };
    pool.persist_tenant_routing(&tenant, &cfg)
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e.to_string(), "code": "INTERNAL_ERROR" })),
            )
                .into_response()
        })?;
    tenant.domain.write().await.routing = cfg.clone();
    tenant.set_active_agent_config(agent_cfg.clone());
    pool.sync_agent_to_all_thread_convs(&tenant, agent_cfg).await;
    Ok(Json(cfg))
}

async fn get_compaction(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<CompactionConfig>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.compaction.clone()))
}

async fn put_compaction(
    RequireModelUnlocked(tenant): RequireModelUnlocked,
    State(pool): State<Arc<HostPool>>,
    Json(cfg): Json<CompactionConfig>,
) -> Result<Json<CompactionConfig>, Response> {
    let cfg_db = cfg.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_compaction(tx, &cfg_db))
        .await;
    tenant.domain.write().await.compaction = cfg.clone();
    Ok(Json(cfg))
}

async fn get_usage_report(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<UsageReport>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.usage.clone()))
}

async fn list_mcp_servers(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<McpServerView>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.mcp_servers.clone()))
}

async fn toggle_mcp_server(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(name): Path<String>,
) -> Result<Json<McpServerView>, Response> {
    let (view, all) = {
        let mut dom = tenant.domain.write().await;
        let Some(pos) = dom.mcp_servers.iter().position(|s| s.name == name) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "mcp server not found" }))).into_response());
        };
        dom.mcp_servers[pos].enabled = !dom.mcp_servers[pos].enabled;
        (dom.mcp_servers[pos].clone(), dom.mcp_servers.clone())
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_mcp_servers(tx, &all))
        .await;
    Ok(Json(view))
}

async fn test_mcp_server(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
    Path(name): Path<String>,
) -> Result<Json<serde_json::Value>, Response> {
    let _ = resolve_tenant(&pool, &headers).await?;
    Ok(Json(json!({ "ok": true, "name": name })))
}

async fn list_skills(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<SkillView>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.skills.clone()))
}

async fn toggle_skill(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<SkillView>, Response> {
    let (view, all) = {
        let mut dom = tenant.domain.write().await;
        let Some(pos) = dom.skills.iter().position(|s| s.id == id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "skill not found" }))).into_response());
        };
        dom.skills[pos].enabled = !dom.skills[pos].enabled;
        (dom.skills[pos].clone(), dom.skills.clone())
    };
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_skills(tx, &all))
        .await;
    Ok(Json(view))
}

async fn get_sandbox(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<SandboxPolicy>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.sandbox.clone()))
}

async fn put_sandbox(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(cfg): Json<SandboxPolicy>,
) -> Result<Json<SandboxPolicy>, Response> {
    let _rt_pol = RuntimeSandboxPolicy::from_protocol(tenant.workspace_dir.clone(), &cfg);
    let cfg_db = cfg.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_sandbox(tx, &cfg_db))
        .await;
    let agent_cfg = {
        let mut dom = tenant.domain.write().await;
        let deny_changed = dom.sandbox.deny_network != cfg.deny_network;
        dom.sandbox = cfg.clone();
        if deny_changed {
            Some(build_agent_config_with_sandbox(
                &dom.routing,
                &dom.providers,
                cfg.deny_network,
            ))
        } else {
            None
        }
    };
    if let Some(next_agent) = agent_cfg {
        tenant.set_active_agent_config(next_agent.clone());
        pool.sync_agent_to_all_thread_convs(&tenant, next_agent).await;
    }
    Ok(Json(cfg))
}

async fn get_triage(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<TriagePolicy>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.triage.clone()))
}

async fn put_triage(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Json(cfg): Json<TriagePolicy>,
) -> Result<Json<TriagePolicy>, Response> {
    let cfg_db = cfg.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_triage(tx, &cfg_db))
        .await;
    tenant.domain.write().await.triage = cfg.clone();
    Ok(Json(cfg))
}

async fn list_channels(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<Vec<ChannelView>>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.channels.clone()))
}

async fn toggle_channel(
    AuthenticatedTenant(tenant, _): AuthenticatedTenant,
    State(pool): State<Arc<HostPool>>,
    Path(id): Path<String>,
) -> Result<Json<ChannelView>, Response> {
    let (view, all, remote) = {
        let mut dom = tenant.domain.write().await;
        let Some(pos) = dom.channels.iter().position(|c| c.id == id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "channel not found" }))).into_response());
        };
        dom.channels[pos].enabled = !dom.channels[pos].enabled;
        (dom.channels[pos].clone(), dom.channels.clone(), dom.remote.clone())
    };
    let all_db = all.clone();
    let _ = pool
        .tenant_tx(&tenant, move |tx, _, _| workspace_db::save_channels(tx, &all_db))
        .await;
    pool.publish_event(
        &tenant,
        &ServerEvent::SystemStatus {
            channels: all,
            remote,
        },
    ).await;
    Ok(Json(view))
}

async fn get_remote_status(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<RemoteStatusView>, Response> {
    let tenant = resolve_tenant(&pool, &headers).await?;
    Ok(Json(tenant.domain.read().await.remote.clone()))
}

async fn create_remote_pairing(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<RemotePairingSession>, Response> {
    let _ = resolve_tenant(&pool, &headers).await?;
    Ok(Json(RemotePairingSession {
        session_id: short_id("pair"),
        manual_code: "123-456".into(),
        qr_uri: "oka://pair/placeholder".into(),
        expires_at: now_ms() + 300_000,
    }))
}

async fn transcribe_placeholder(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<(StatusCode, Json<serde_json::Value>), Response> {
    let _ = resolve_tenant(&pool, &headers).await?;
    Ok((
        StatusCode::NOT_IMPLEMENTED,
        Json(json!({ "error": "speech transcription adapter not configured" })),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernorTriggerRequest {
    source_id: String,
    scope: String,
    external_id: String,
    thread_key: String,
    #[serde(default)]
    secondary_threads: Vec<String>,
    actor_id: String,
    #[serde(default)]
    actor_is_bot: bool,
    #[serde(default)]
    addressed: bool,
    #[serde(default)]
    is_self_origin: bool,
    payload_text: String,
    #[serde(default = "default_channel_key")]
    channel_key: String,
}

fn default_channel_key() -> String {
    "web".into()
}

async fn ingest_governor_trigger(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<GovernorTriggerRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let is_human = !req.actor_is_bot;
    let payload_for_dispatch = req.payload_text.clone();
    let ts = now_ms();
    let sec_threads: smallvec::SmallVec<[ShortName; 2]> = req
        .secondary_threads
        .into_iter()
        .map(ShortName::from)
        .collect();
    let outcome = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let out = GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: ShortName::from(req.source_id),
                    scope: ShortName::from(req.scope),
                    external_id: ShortName::from(req.external_id),
                    thread_key: ShortName::from(req.thread_key),
                    secondary_threads: sec_threads,
                    actor_id: ShortName::from(req.actor_id),
                    actor_is_bot: req.actor_is_bot,
                    addressed: req.addressed,
                    is_self_origin: req.is_self_origin,
                    payload_text: req.payload_text,
                    channel_key: ShortName::from(req.channel_key),
                },
                ts,
            );
            gtx.finish()?;
            Ok(out)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    let mut slot_acquired = true;
    let mut dispatched_tasks: Vec<u64> = Vec::new();
    if let oka_governor::IngestOutcome::DeliveredToTickets {
        trigger_id,
        ref tickets,
        ..
    } = outcome
    {
        for &tid in tickets {
            match dispatch_ticket_followup(
                &pool,
                &tenant,
                tid,
                trigger_id,
                payload_for_dispatch.clone(),
                is_human,
                ts,
            )
            .await
            {
                Ok((task_opt, acquired)) => {
                    if !acquired {
                        slot_acquired = false;
                    }
                    if let Some(task_id) = task_opt {
                        dispatched_tasks.push(task_id.0);
                    }
                }
                Err(_) => {
                    slot_acquired = false;
                }
            }
        }
    }
    Ok(Json(json!({
        "ok": true,
        "outcome": format!("{outcome:?}"),
        "slotAcquired": slot_acquired,
        "dispatchedTasks": dispatched_tasks,
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernorDecideRequest {
    eval_id: u64,
    policy_version: u64,
    /// One of `"accept"`, `"attach"`, `"stop"`, `"ignore"`.
    action: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    matched_rules: Vec<String>,
    #[serde(default)]
    ack_message: Option<String>,
    #[serde(default)]
    ticket_id: Option<u64>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    would_accept: bool,
}

async fn governor_decide(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<GovernorDecideRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let decision = match req.action.trim().to_ascii_lowercase().as_str() {
        "accept" => RouteDecision::Accept {
            title: req.title.unwrap_or_else(|| "Governed task".into()),
            matched_rules: req.matched_rules.into_iter().map(ShortName::from).collect(),
            ack_message: req.ack_message,
        },
        "attach" => {
            let Some(tid) = req.ticket_id else {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "attach requires ticketId" })),
                )
                    .into_response());
            };
            RouteDecision::Attach {
                ticket_id: TicketId(tid),
                reason: req.reason.unwrap_or_default(),
                ack_message: req.ack_message,
            }
        }
        "stop" => {
            let Some(tid) = req.ticket_id else {
                return Err((
                    StatusCode::BAD_REQUEST,
                    Json(json!({ "error": "stop requires ticketId" })),
                )
                    .into_response());
            };
            RouteDecision::Stop {
                ticket_id: TicketId(tid),
                reason: req.reason.unwrap_or_else(|| "stopped".into()),
            }
        }
        "ignore" => RouteDecision::Ignore {
            reason: req.reason.unwrap_or_else(|| "ignored".into()),
            would_accept: req.would_accept,
        },
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("unknown decision action `{other}`") })),
            )
                .into_response());
        }
    };

    match apply_governor_decision(
        &pool,
        &tenant,
        EvalId(req.eval_id),
        req.policy_version,
        decision,
        now_ms(),
    )
    .await
    {
        Ok(out) => Ok(Json(json!({
            "ok": true,
            "applied": format!("{:?}", out.applied),
            "ticketId": out.ticket_id.map(|t| t.0),
            "conversationId": out.conversation_id.map(|c| c.0),
            "taskId": out.task_id.map(|t| t.0),
            "slotAcquired": out.slot_acquired,
        }))),
        Err(ApplyDecisionError::Governor(ge)) => {
            let status = match ge {
                GovernorError::EvalNotFound
                | GovernorError::TicketNotFound
                | GovernorError::TriggerNotFound => StatusCode::NOT_FOUND,
                GovernorError::StalePolicyVersion { .. }
                | GovernorError::EvalAlreadyDecided
                | GovernorError::EvalSuperseded
                | GovernorError::AttachHandedBackTicket
                | GovernorError::TicketStoppedByPerson
                | GovernorError::FollowupOwnedByExecutor => StatusCode::CONFLICT,
                _ => StatusCode::BAD_REQUEST,
            };
            Err((status, Json(json!({ "error": ge.to_string() }))).into_response())
        }
        Err(ApplyDecisionError::Store(se)) => {
            Err((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": se.to_string() }))).into_response())
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernorHandbackRequest {
    ticket_id: u64,
    trigger_id: u64,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    release_slot: bool,
}

async fn governor_handback(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<GovernorHandbackRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let ts = now_ms();
    let tid = TicketId(req.ticket_id);
    let trig_id = TriggerId(req.trigger_id);
    let reason = req.reason;
    let res = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let out = GovernorEngine::handback(&mut gtx, tid, trig_id, &reason, ts)
                .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
            let has_unread = gtx
                .get_ticket(tid)
                .is_some_and(|t| !t.unread_followups.is_empty() || t.assignment_running);
            gtx.finish()?;
            Ok((out, has_unread))
        })
        .await
        .map_err(|e| (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response())?;

    if req.release_slot || !res.1 {
        tenant.release_worker_slot(tid);
    }
    Ok(Json(json!({
        "ok": true,
        "requeuedForEval": res.0,
        "activeWorkerSlots": tenant.active_worker_slots(),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernorReportRequest {
    ticket_id: u64,
    /// One of `"progress"`, `"waiting"`, `"ready"`, `"blocked"`, `"failed"`, `"dropped"`.
    kind: String,
    #[serde(default)]
    has_attention: bool,
    #[serde(default)]
    complete_on_ready: bool,
    #[serde(default)]
    end_cause: Option<String>,
}

async fn governor_report(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<GovernorReportRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let kind = match req.kind.trim().to_ascii_lowercase().as_str() {
        "progress" => ReportKind::Progress,
        "waiting" => ReportKind::Waiting,
        "ready" => ReportKind::Ready,
        "blocked" => ReportKind::Blocked,
        "failed" => ReportKind::Failed,
        "dropped" => ReportKind::Dropped,
        other => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": format!("unknown report kind `{other}`") })),
            )
                .into_response());
        }
    };
    let explicit_end = req.end_cause.as_deref().map(|s| match s.trim().to_ascii_lowercase().as_str() {
        "stopped_by_person" | "stopped" => EndCause::StoppedByPerson,
        "dropped" => EndCause::Dropped,
        "merged_or_closed" | "closed" => EndCause::MergedOrClosed,
        _ => EndCause::Completed,
    });
    let tid = TicketId(req.ticket_id);
    let ts = now_ms();
    let complete_on_ready = req.complete_on_ready;
    let has_attention = req.has_attention;

    let gov_err: Arc<std::sync::Mutex<Option<GovernorError>>> =
        Arc::new(std::sync::Mutex::new(None));
    let gov_err_w = Arc::clone(&gov_err);
    let ticket = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            if let Err(e) = GovernorEngine::report_with_completion(
                &mut gtx,
                tid,
                kind,
                has_attention,
                complete_on_ready,
                ts,
            ) {
                *gov_err_w.lock().expect("gov err lock") = Some(e);
                return Err(oka_store::StoreError::Conflict("governor_report_error".into()));
            }
            if let Some(cause) = explicit_end {
                if let Err(e) = GovernorEngine::complete_ticket(&mut gtx, tid, cause, ts) {
                    *gov_err_w.lock().expect("gov err lock") = Some(e);
                    return Err(oka_store::StoreError::Conflict("governor_complete_error".into()));
                }
            }
            let snap = gtx.get_ticket(tid);
            gtx.finish()?;
            Ok(snap)
        })
        .await
        .map_err(|se| {
            if let Some(ge) = gov_err.lock().expect("gov err lock").take() {
                let status = match ge {
                    GovernorError::TicketNotFound => StatusCode::NOT_FOUND,
                    GovernorError::TicketStoppedByPerson => StatusCode::CONFLICT,
                    _ => StatusCode::BAD_REQUEST,
                };
                (status, Json(json!({ "error": ge.to_string() }))).into_response()
            } else {
                (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": se.to_string() }))).into_response()
            }
        })?;

    let should_release = explicit_end.is_some()
        || matches!(
            kind,
            ReportKind::Ready | ReportKind::Failed | ReportKind::Dropped | ReportKind::Waiting
        );
    if should_release {
        tenant.release_worker_slot(tid);
    }
    Ok(Json(json!({
        "ok": true,
        "ticket": ticket,
        "stage": ticket.as_ref().map(|t| format!("{:?}", t.stage())),
        "slotReleased": should_release,
        "activeWorkerSlots": tenant.active_worker_slots(),
    })))
}

async fn get_governor_policy(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = require_governor_access(&pool, &headers).await?;
    let policy = pool
        .tenant_tx(&tenant, |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let p = gtx.policy().clone();
            gtx.finish()?;
            Ok(p)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    Ok(Json(json!({
        "policy": policy,
        "policyVersion": policy.version(),
        "paused": policy.paused,
    })))
}

async fn put_governor_policy(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(mut policy): Json<Policy>,
) -> Result<Json<serde_json::Value>, Response> {
    policy.recompute_version();
    if let Err(err) = policy.validate() {
        return Err((StatusCode::BAD_REQUEST, Json(json!({ "error": err }))).into_response());
    }
    let ts = now_ms();
    let (new_ver, paused, notified) = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let notified = GovernorEngine::update_policy(&mut gtx, policy, ts);
            let ver = gtx.policy().version();
            let paused = gtx.policy().paused;
            gtx.finish()?;
            Ok((ver, paused, notified))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    Ok(Json(json!({
        "ok": true,
        "policyVersion": new_ver,
        "paused": paused,
        "notifiedTickets": notified.into_iter().map(|t| t.0).collect::<Vec<_>>(),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernorPauseRequest {
    paused: bool,
}

async fn set_governor_pause(
    RequireGovernor(tenant): RequireGovernor,
    State(pool): State<Arc<HostPool>>,
    Json(req): Json<GovernorPauseRequest>,
) -> Result<Json<serde_json::Value>, Response> {
    let paused_flag = req.paused;
    let (ver, paused) = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            GovernorEngine::set_paused(&mut gtx, paused_flag);
            let ver = gtx.policy().version();
            let paused = gtx.policy().paused;
            gtx.finish()?;
            Ok((ver, paused))
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;

    Ok(Json(json!({
        "ok": true,
        "paused": paused,
        "policyVersion": ver,
    })))
}

async fn list_governor_tickets(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = require_governor_access(&pool, &headers).await?;
    let tickets = pool
        .tenant_tx(&tenant, |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let list = gtx.all_tickets();
            gtx.finish()?;
            Ok(list)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    Ok(Json(json!({
        "tickets": tickets,
        "activeWorkerSlots": tenant.active_worker_slots(),
    })))
}

async fn list_governor_evals(
    State(pool): State<Arc<HostPool>>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, Response> {
    let tenant = require_governor_access(&pool, &headers).await?;
    let evals = pool
        .tenant_tx(&tenant, |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let list = gtx.active_evals();
            gtx.finish()?;
            Ok(list)
        })
        .await
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response())?;
    Ok(Json(json!({ "evals": evals })))
}
