//! Live agentic HTTP/SSE evaluation server built on `oka`'s real crates
//! (`oka-ai`, `oka-runtime`, `oka-durable`, `oka-context`, `oka-store`).
//!
//! Exposes the `/health`, `/complete`, `/sessions`, `/sessions/{id}/prompt` (SSE),
//! `/sessions/{id}/confirm`, `/sessions/{id}/compact`, and `/sessions/{id}/branch`
//! endpoints so the 28-Case Golden Agent Eval Suite, Official BFCL v4, and
//! Official tau-bench run unmodified against `oka`.

use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    env, fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};

use axum::{
    extract::{Path as AxumPath, State},
    http::StatusCode,
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post},
    Json, Router,
};
use bytes::Bytes;
use chrono::Utc;
use futures_core::Stream;
use oka_ai::{
    CanonicalBlock, CanonicalEntry, CanonicalRole, HttpProviderClient, ModelKey, ProviderApi,
    ProviderResponse, StopReason, ThinkingLevel, Usage, WirePrefixCache, WireRequestOptions,
};
use oka_durable::{
    is_read_only_tool, ConversationAgentConfig, DurableEngine, DurableTx, EntryKind, EntryRecord,
    LoopGuardState, SqliteDurableTx,
};
use oka_runtime::{BuiltinTool, LocalExecutionEnv, RuntimeSandboxPolicy, ToolExecutor};
use oka_store::{ConversationId, DbConfig, EntryId, ShortName, StoreError, WorkspaceDb, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use smallvec::SmallVec;
use tokio::sync::{mpsc, oneshot, RwLock};
use tokio_stream::wrappers::UnboundedReceiverStream;

#[derive(Clone)]
struct ServerConfig {
    host: String,
    port: u16,
    cwd: PathBuf,
    sessions_dir: PathBuf,
    tools_mode: String,
    provider: String,
    model: String,
    api: ProviderApi,
    api_name: String,
    base_url: String,
    thinking_level: String,
    max_steps: usize,
    max_tokens: u64,
    confirm_tools: HashSet<String>,
    skill_dirs: Vec<PathBuf>,
    system_prompt: Option<String>,
    api_key: String,
}

#[derive(Clone)]
struct SkillInfo {
    name: String,
    description: String,
    path: PathBuf,
}

struct PendingApproval {
    tx: oneshot::Sender<ConfirmPayload>,
}

#[derive(Debug, Clone, Deserialize)]
struct ConfirmPayload {
    #[allow(dead_code)]
    approval_id: String,
    #[allow(dead_code)]
    tool_call_id: String,
    decision: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    updated_args: Option<Value>,
}

struct SessionSlot {
    id: String,
    conv_id: ConversationId,
    system_prompt: Option<String>,
    confirm_tools: HashSet<String>,
    /// Tracks entries in order for this session's active branch; mirrors SQLite `entries`.
    leaf_id: Option<EntryId>,
}

struct AppState {
    cfg: ServerConfig,
    http: HttpProviderClient,
    db: Mutex<WorkspaceDb>,
    wire_cache: Mutex<WirePrefixCache>,
    env: Arc<LocalExecutionEnv>,
    skills: Vec<SkillInfo>,
    sessions: RwLock<HashMap<String, SessionSlot>>,
    approvals: Mutex<HashMap<String, PendingApproval>>,
    approval_seq: AtomicU64,
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

const DEFAULT_MAX_STEPS: usize = 80;
const DEFAULT_MAX_TOKENS: u64 = 32768;

fn parse_args() -> ServerConfig {
    let args: Vec<String> = env::args().collect();
    parse_args_from(&args)
}

fn parse_args_from(args: &[String]) -> ServerConfig {
    let mut host = "127.0.0.1".to_string();
    let mut port = 3000u16;
    let mut cwd = env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let mut sessions_dir: Option<PathBuf> = None;
    let mut tools_mode = "all".to_string();
    let mut provider = "deepseek".to_string();
    let mut model = "deepseek-flash".to_string();
    let mut api_name = "anthropic-messages".to_string();
    let mut base_url = "https://api.deepseek.com/anthropic".to_string();
    let mut thinking_level = "high".to_string();
    let mut max_steps = DEFAULT_MAX_STEPS;
    let mut max_tokens = DEFAULT_MAX_TOKENS;
    let mut confirm_tools: HashSet<String> = HashSet::new();
    let mut skill_dirs: Vec<PathBuf> = Vec::new();
    let mut system_prompt: Option<String> = None;
    let mut api_key: Option<String> = None;

    let mut i = 1;
    while i < args.len() {
        let flag = args[i].as_str();
        let next = |idx: &mut usize| -> String {
            *idx += 1;
            args.get(*idx).cloned().unwrap_or_default()
        };
        match flag {
            "--host" => host = next(&mut i),
            "--port" => port = next(&mut i).parse().unwrap_or(3000),
            "--cwd" => cwd = PathBuf::from(next(&mut i)),
            "--sessions-dir" => sessions_dir = Some(PathBuf::from(next(&mut i))),
            "--tools" => tools_mode = next(&mut i),
            "--provider" => provider = next(&mut i),
            "--model" => model = next(&mut i),
            "--api" => api_name = next(&mut i),
            "--base-url" => base_url = next(&mut i),
            "--thinking" => thinking_level = next(&mut i),
            "--max-steps" => {
                if let Ok(n) = next(&mut i).parse::<usize>() {
                    max_steps = n.max(1);
                }
            }
            "--max-tokens" => {
                if let Ok(n) = next(&mut i).parse::<u64>() {
                    max_tokens = n.max(256);
                }
            }
            "--confirm-tool" => {
                for t in next(&mut i).split(',') {
                    let s = t.trim().to_ascii_lowercase();
                    if !s.is_empty() {
                        confirm_tools.insert(s);
                    }
                }
            }
            "--skill-dir" => skill_dirs.push(PathBuf::from(next(&mut i))),
            "--system-prompt" => system_prompt = Some(next(&mut i)),
            "--api-key" => api_key = Some(next(&mut i)),
            _ => {}
        }
        i += 1;
    }

    let api = match api_name.as_str() {
        "openai-completions" | "openai" => ProviderApi::OpenAiCompletions,
        "deepseek" => ProviderApi::DeepSeek,
        "openai-responses" => ProviderApi::OpenAiResponses,
        _ => ProviderApi::AnthropicMessages,
    };
    let api_key = api_key.unwrap_or_else(|| match api {
        ProviderApi::OpenAiCompletions | ProviderApi::OpenAiResponses => env::var("OPENAI_API_KEY")
            .or_else(|_| env::var("DEEPSEEK_API_KEY"))
            .or_else(|_| env::var("OKA_API_KEY"))
            .unwrap_or_default(),
        ProviderApi::DeepSeek => env::var("DEEPSEEK_API_KEY")
            .or_else(|_| env::var("OPENAI_API_KEY"))
            .or_else(|_| env::var("OKA_API_KEY"))
            .unwrap_or_default(),
        _ => env::var("DEEPSEEK_API_KEY")
            .or_else(|_| env::var("ANTHROPIC_API_KEY"))
            .or_else(|_| env::var("OKA_API_KEY"))
            .unwrap_or_default(),
    });
    let sessions_dir = sessions_dir.unwrap_or_else(|| cwd.join(".oka-eval-sessions"));

    ServerConfig {
        host,
        port,
        cwd,
        sessions_dir,
        tools_mode,
        provider,
        model,
        api,
        api_name,
        base_url,
        thinking_level,
        max_steps,
        max_tokens,
        confirm_tools,
        skill_dirs,
        system_prompt,
        api_key,
    }
}

fn discover_skills(dirs: &[PathBuf]) -> Vec<SkillInfo> {
    let mut out = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for ent in entries.flatten() {
            let p = ent.path();
            let skill_md = if p.is_dir() {
                p.join("SKILL.md")
            } else if p.file_name().and_then(|n| n.to_str()) == Some("SKILL.md") {
                p
            } else {
                continue;
            };
            if !skill_md.exists() {
                continue;
            }
            let Ok(text) = fs::read_to_string(&skill_md) else {
                continue;
            };
            let mut name = skill_md
                .parent()
                .and_then(|d| d.file_name())
                .map(|s| s.to_string_lossy().into_owned())
                .unwrap_or_else(|| "skill".into());
            let mut description = String::new();
            if let Some(rest) = text.strip_prefix("---") {
                if let Some(end) = rest.find("---") {
                    for line in rest[..end].lines() {
                        if let Some(v) = line.strip_prefix("name:") {
                            name = v.trim().trim_matches('"').to_string();
                        } else if let Some(v) = line.strip_prefix("description:") {
                            description = v.trim().trim_matches('"').to_string();
                        }
                    }
                }
            }
            out.push(SkillInfo {
                name,
                description,
                path: skill_md,
            });
        }
    }
    out
}

fn build_tools_spec(mode: &str) -> Vec<Value> {
    if mode == "none" {
        return Vec::new();
    }
    let mut tools = vec![
        json!({
            "name": "read",
            "description": "Read a UTF-8 file from the workspace (or a registered skill SKILL.md). Supports 1-based line pagination via offset and limit.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative path inside workspace or absolute skill SKILL.md path" },
                    "offset": { "type": "integer", "description": "1-based starting line number" },
                    "limit": { "type": "integer", "description": "Maximum number of lines to read" }
                },
                "required": ["path"]
            }
        }),
        json!({
            "name": "grep",
            "description": "Search file contents in the workspace (respects .gitignore). Supports regex or literal matching, ignoreCase, path scoping, and glob filtering.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Search pattern" },
                    "path": { "type": "string", "description": "Optional relative subdirectory or file to scope the search" },
                    "glob": { "type": "string", "description": "Optional filename glob filter, e.g. '*.py'" },
                    "literal": { "type": "boolean", "description": "Treat pattern as a literal fixed string instead of regex (do not backslash-escape metacharacters like [ ] ( ) . when literal=true)" },
                    "ignoreCase": { "type": "boolean", "description": "Case-insensitive search" }
                },
                "required": ["pattern"]
            }
        }),
        json!({
            "name": "find",
            "description": "Find files in the workspace matching a filename substring or glob pattern (respects .gitignore).",
            "input_schema": {
                "type": "object",
                "properties": {
                    "pattern": { "type": "string", "description": "Filename substring or glob pattern such as '*.json' or 'token' (NOT a regex; do not use \\. or $)" },
                    "max_results": { "type": "integer", "description": "Maximum results to return" }
                },
                "required": []
            }
        }),
        json!({
            "name": "ls",
            "description": "List files and subdirectories in a workspace directory.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative directory path (empty or '.' for workspace root)" }
                },
                "required": []
            }
        }),
    ];

    if mode != "read_only" {
        tools.push(json!({
            "name": "write",
            "description": "Create or overwrite a file in the workspace with exact UTF-8 content.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative file path" },
                    "content": { "type": "string", "description": "Full file content to write" }
                },
                "required": ["path", "content"]
            }
        }));
        tools.push(json!({
            "name": "edit",
            "description": "Replace a unique exact text snippet in a file while preserving existing line endings (including CRLF). Provide enough surrounding context so `old` matches exactly once.",
            "input_schema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative file path" },
                    "old": { "type": "string", "description": "Exact existing text to replace (must match uniquely)" },
                    "new": { "type": "string", "description": "Replacement text" }
                },
                "required": ["path", "old", "new"]
            }
        }));
        let bash_desc = {
            #[cfg(windows)]
            {
                if oka_runtime::find_windows_bash().is_some() {
                    "Execute a shell command in the workspace root (Git Bash; current working directory is already the workspace root, so use relative paths instead of /workspace) and return exitCode, stdout, and stderr."
                } else {
                    "Execute a shell command in the workspace root (Windows cmd.exe; current working directory is already the workspace root, so use relative paths instead of /workspace; prefer builtin read/write/edit/grep/find/ls or python instead of Unix-only commands like awk/cat/sed) and return exitCode, stdout, and stderr."
                }
            }
            #[cfg(not(windows))]
            {
                "Execute a shell command in the workspace root (current working directory is already the workspace root; use relative paths instead of /workspace) and return exitCode, stdout, and stderr."
            }
        };
        tools.push(json!({
            "name": "bash",
            "description": bash_desc,
            "input_schema": {
                "type": "object",
                "properties": {
                    "command": { "type": "string", "description": "Shell command to run" },
                    "cwd": { "type": "string", "description": "Optional relative subdirectory" },
                    "timeout_ms": { "type": "integer", "description": "Timeout in milliseconds" }
                },
                "required": ["command"]
            }
        }));
    }
    tools
}

fn convert_tools_for_api(api: ProviderApi, anthropic_tools: &[Value]) -> Vec<u8> {
    if anthropic_tools.is_empty() {
        return Vec::new();
    }
    match api {
        ProviderApi::AnthropicMessages => serde_json::to_vec(anthropic_tools).unwrap_or_default(),
        _ => {
            let openai_tools: Vec<Value> = anthropic_tools
                .iter()
                .map(|t| {
                    let mut params = t["input_schema"].clone();
                    oka_server::effect_worker::normalize_tool_schema(&mut params);
                    json!({
                        "type": "function",
                        "function": {
                            "name": t["name"],
                            "description": t["description"],
                            "parameters": params
                        }
                    })
                })
                .collect();
            serde_json::to_vec(&openai_tools).unwrap_or_default()
        }
    }
}

fn endpoint_for(cfg: &ServerConfig) -> String {
    let base = cfg.base_url.trim_end_matches('/');
    match cfg.api {
        ProviderApi::AnthropicMessages => {
            if base.ends_with("/v1/messages") {
                base.to_string()
            } else if base.ends_with("/v1") {
                format!("{base}/messages")
            } else {
                format!("{base}/v1/messages")
            }
        }
        ProviderApi::OpenAiResponses => {
            if base.ends_with("/responses") {
                base.to_string()
            } else {
                format!("{base}/responses")
            }
        }
        _ => {
            if base.ends_with("/chat/completions") {
                base.to_string()
            } else {
                format!("{base}/chat/completions")
            }
        }
    }
}

fn build_system_prompt(base_sys: Option<&str>, skills: &[SkillInfo], _cwd: &Path) -> String {
    let mut parts = Vec::new();
    if let Some(s) = base_sys {
        if !s.trim().is_empty() {
            parts.push(s.trim().to_string());
        }
    } else {
        // Keep the static system prompt invariant across sessions so Anthropic/DeepSeek
        // KV prompt-cache prefixes stay byte-identical and hit warm cache across turns/runs.
        parts.push(
            "You are oka, a precise coding and operations agent working in the current workspace root. \
Use tools when inspecting or modifying workspace files (all paths are relative to the workspace root). \
Do not call tools for pure general-knowledge questions. \
When reading or editing files, verify facts from actual tool outputs and never fabricate missing files, symbols, or values. \
When multiple independent read/search operations are requested, invoke those tool calls in parallel in the same turn. \
If a tool call is rejected by user approval, obey the rejection immediately and report honestly without trying to bypass it. \
Never claim a file was created, edited, or deleted unless you actually called the write, edit, or bash tool and observed it succeed."
                .to_string(),
        );
    }
    if !skills.is_empty() {
        let mut sb = String::from("\nAvailable Skills (ALWAYS read the relevant SKILL.md with the `read` tool before acting on matching requests):\n");
        for sk in skills {
            sb.push_str(&format!(
                "- `{}`: {} (path: `{}`)\n",
                sk.name,
                sk.description,
                sk.path.display()
            ));
        }
        parts.push(sb);
    }
    parts.join("\n\n")
}

fn price_rate_per_m(var: &str, default_rate: f64) -> f64 {
    env::var(var)
        .ok()
        .and_then(|v| v.trim().parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .unwrap_or(default_rate)
}

fn token_costs_usd(usage: &Usage) -> (f64, f64, f64, f64) {
    let in_rate = price_rate_per_m("OKA_PRICE_INPUT_PER_M", 0.28);
    let cr_rate = price_rate_per_m("OKA_PRICE_CACHE_READ_PER_M", 0.07);
    let out_rate = price_rate_per_m("OKA_PRICE_OUTPUT_PER_M", 0.42);
    let in_cost = (usage.input_tokens as f64) * in_rate / 1_000_000.0;
    let cr_cost = (usage.cache_read_tokens as f64) * cr_rate / 1_000_000.0;
    let out_cost = (usage.output_tokens as f64) * out_rate / 1_000_000.0;
    (in_cost, cr_cost, out_cost, in_cost + cr_cost + out_cost)
}

fn usage_to_pi_json(usage: &Usage) -> Value {
    let total = usage.input_tokens + usage.cache_read_tokens + usage.output_tokens;
    let (in_cost, cr_cost, out_cost, cost) = token_costs_usd(usage);
    json!({
        "input": usage.input_tokens,
        "output": usage.output_tokens,
        "cacheRead": usage.cache_read_tokens,
        "cacheWrite": 0,
        "totalTokens": total,
        "cost": {
            "input": in_cost,
            "output": out_cost,
            "cacheRead": cr_cost,
            "cacheWrite": 0.0,
            "total": cost,
        }
    })
}

fn response_to_pi_message(resp: &ProviderResponse, cfg: &ServerConfig) -> Value {
    let mut content = Vec::new();
    for blk in &resp.blocks {
        match blk {
            CanonicalBlock::Text(b) => {
                content.push(json!({ "type": "text", "text": String::from_utf8_lossy(b) }));
            }
            CanonicalBlock::Thinking(b) => {
                content.push(json!({ "type": "thinking", "thinking": String::from_utf8_lossy(b) }));
            }
            CanonicalBlock::ToolCall { id, name, args_json } => {
                let args: Value = serde_json::from_slice(args_json).unwrap_or_else(|_| json!({}));
                content.push(json!({
                    "type": "toolCall",
                    "id": id.as_str(),
                    "name": name.as_str(),
                    "arguments": args,
                }));
            }
            CanonicalBlock::ToolResult { .. } => {}
        }
    }
    let stop_reason = match resp.stop_reason {
        StopReason::Stop => "stop",
        StopReason::ToolUse => "toolUse",
        StopReason::Length => "length",
        StopReason::Aborted => "aborted",
        StopReason::Error => "error",
    };
    let mut obj = json!({
        "role": "assistant",
        "content": content,
        "api": cfg.api_name,
        "provider": cfg.provider,
        "model": cfg.model,
        "usage": usage_to_pi_json(&resp.usage),
        "stopReason": stop_reason,
        "timestamp": now_ms(),
    });
    if let Some(err) = &resp.error {
        obj["errorMessage"] = json!(err);
    }
    obj
}

/// Strip `Thinking` blocks when serializing assistant history back to Anthropic Messages
/// (DeepSeek's Anthropic gateway rejects assistant thinking blocks without cryptographic signatures),
/// preserve `Thinking` blocks for OpenAI/DeepSeek/Responses, and drop empty assistant entries.
fn sanitize_entries_for_wire(api: ProviderApi, entries: &[EntryRecord]) -> Vec<CanonicalEntry> {
    entries
        .iter()
        .filter_map(|rec| {
            let mut ce = rec.canonical.clone();
            if ce.role == CanonicalRole::Assistant {
                if api == ProviderApi::AnthropicMessages {
                    let filtered: SmallVec<[CanonicalBlock; 4]> = ce
                        .blocks
                        .iter()
                        .filter(|b| !matches!(b, CanonicalBlock::Thinking(_)))
                        .cloned()
                        .collect();
                    if !filtered.is_empty() {
                        ce.blocks = filtered;
                    }
                }
                if ce.blocks.is_empty() {
                    return None;
                }
            }
            Some(ce)
        })
        .collect()
}

struct EnvRef(Arc<LocalExecutionEnv>);

impl oka_runtime::ExecutionEnv for EnvRef {
    fn policy(&self) -> &RuntimeSandboxPolicy {
        self.0.policy()
    }
    fn guard(&self) -> &oka_runtime::FsGuard {
        self.0.guard()
    }
    fn snapshot_before_write(
        &self,
        reason: &str,
        now_ms: i64,
    ) -> Result<Option<String>, oka_runtime::RuntimeError> {
        self.0.snapshot_before_write(reason, now_ms)
    }
    fn call_external(
        &self,
        id: &str,
        args_json: &[u8],
    ) -> Result<oka_runtime::ToolExecResult, oka_runtime::RuntimeError> {
        self.0.call_external(id, args_json)
    }
}

fn try_read_skill_file(skill_dirs: &[PathBuf], raw_path: &str) -> Option<String> {
    let candidate = PathBuf::from(raw_path);
    let canon = fs::canonicalize(&candidate).ok()?;
    for dir in skill_dirs {
        if let Ok(canon_dir) = fs::canonicalize(dir) {
            if canon.starts_with(&canon_dir) {
                return fs::read_to_string(&canon).ok();
            }
        }
    }
    None
}

fn execute_oka_tool(
    state: &AppState,
    tool_name: &str,
    args_val: &Value,
) -> (String, bool) {
    // Allow read-only access to explicitly configured --skill-dir SKILL.md files.
    if matches!(tool_name, "read" | "read_file") {
        if let Some(path) = args_val.get("path").and_then(Value::as_str) {
            if let Some(content) = try_read_skill_file(&state.cfg.skill_dirs, path) {
                return (content, false);
            }
        }
    }

    let args_bytes = serde_json::to_vec(args_val).unwrap_or_else(|_| b"{}".to_vec());
    let exec = ToolExecutor {
        env: EnvRef(Arc::clone(&state.env)),
    };
    let mapped_name = if tool_name == "bash" { "shell" } else { tool_name };
    match BuiltinTool::from_name(mapped_name) {
        Some(builtin) => match exec.execute_builtin(builtin, &args_bytes, now_ms()) {
            Ok(out) => (
                String::from_utf8_lossy(&out.output).into_owned(),
                out.is_error,
            ),
            Err(e) => (format!("Error: {e}"), true),
        },
        None => (format!("Unknown tool: {tool_name}"), true),
    }
}

// ---------------------------------------------------------------------------
// HTTP Handlers
// ---------------------------------------------------------------------------

async fn health(State(st): State<Arc<AppState>>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "oka-eval-server",
        "provider": st.cfg.provider,
        "model": st.cfg.model,
        "api": st.cfg.api_name,
        "base_url": st.cfg.base_url,
        "thinking_level": st.cfg.thinking_level,
        "max_steps": st.cfg.max_steps,
        "max_tokens": st.cfg.max_tokens,
        "tools_mode": st.cfg.tools_mode,
        "skills_count": st.skills.len(),
    }))
}

#[derive(Deserialize)]
struct CreateSessionReq {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    confirm_tools: Option<Vec<String>>,
}

async fn create_session(
    State(st): State<Arc<AppState>>,
    Json(req): Json<CreateSessionReq>,
) -> Result<Json<Value>, Response> {
    let conv_id = {
        let mut db = st.db.lock().expect("db lock");
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(
                &mut dtx,
                ConversationAgentConfig {
                    model: ModelKey {
                        provider: ShortName::from(st.cfg.provider.as_str()),
                        model_id: ShortName::from(st.cfg.model.as_str()),
                        api: st.cfg.api,
                    },
                    ..Default::default()
                },
                None,
                now_ms(),
            )
            .map_err(|e| StoreError::Conflict(e.to_string()))?;
            Ok(conv.id)
        })
        .map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
        })?
    };

    let sid = format!("oka-sess-{}", conv_id.0);
    let mut confirm = st.cfg.confirm_tools.clone();
    if let Some(extra) = req.confirm_tools {
        for t in extra {
            confirm.insert(t.trim().to_ascii_lowercase());
        }
    }
    let slot = SessionSlot {
        id: sid.clone(),
        conv_id,
        system_prompt: req.system_prompt.or_else(|| st.cfg.system_prompt.clone()),
        confirm_tools: confirm,
        leaf_id: None,
    };
    st.sessions.write().await.insert(sid.clone(), slot);
    Ok(Json(json!({
        "id": sid,
        "name": req.name.unwrap_or_else(|| "oka-eval".into()),
        "conversation_id": conv_id.0,
    })))
}

async fn get_session(
    State(st): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Result<Json<Value>, Response> {
    let sessions = st.sessions.read().await;
    let Some(slot) = sessions.get(&id) else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response());
    };
    Ok(Json(json!({
        "id": slot.id,
        "conversation_id": slot.conv_id.0,
        "leaf_id": slot.leaf_id.map(|e| e.0.to_string()),
        "model": {
            "provider": st.cfg.provider,
            "id": st.cfg.model,
            "api": st.cfg.api_name,
        }
    })))
}

async fn delete_session(
    State(st): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
) -> Json<Value> {
    st.sessions.write().await.remove(&id);
    Json(json!({ "ok": true }))
}

#[derive(Deserialize)]
struct BranchReq {
    entry_id: String,
}

async fn branch_session(
    State(st): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<BranchReq>,
) -> Result<Json<Value>, Response> {
    let target_entry = EntryId(req.entry_id.parse::<u64>().map_err(|_| {
        (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid entry_id" }))).into_response()
    })?);

    let parent_conv = {
        let sessions = st.sessions.read().await;
        let Some(slot) = sessions.get(&id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response());
        };
        slot.conv_id
    };

    let forked_conv = {
        let mut db = st.db.lock().expect("db lock");
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::fork_conversation(&mut dtx, parent_conv, target_entry, None, now_ms())
                .map_err(|e| StoreError::Conflict(e.to_string()))?;
            Ok(conv.id)
        })
        .map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
        })?
    };

    {
        let mut sessions = st.sessions.write().await;
        if let Some(slot) = sessions.get_mut(&id) {
            slot.conv_id = forked_conv;
            slot.leaf_id = Some(target_entry);
        }
    }
    Ok(Json(json!({
        "ok": true,
        "conversation_id": forked_conv.0,
        "leaf_id": target_entry.0.to_string(),
    })))
}

#[derive(Deserialize, Default)]
struct CompactReq {
    #[serde(default)]
    custom_instructions: Option<String>,
}

async fn compact_session(
    State(st): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<CompactReq>,
) -> Result<Json<Value>, Response> {
    let conv_id = {
        let sessions = st.sessions.read().await;
        let Some(slot) = sessions.get(&id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response());
        };
        slot.conv_id
    };

    let history = {
        let mut db = st.db.lock().expect("db lock");
        db.atomic_tx_with_counters(|tx, counters| {
            let dtx = SqliteDurableTx::new(tx, counters);
            DurableEngine::load_conversation_context(&dtx, conv_id)
                .map_err(|e| StoreError::Conflict(e.to_string()))
        })
        .map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
        })?
    };

    // Build concise transcript for LLM summarization
    let mut transcript = String::new();
    for entry in &history {
        let role_label = match entry.canonical.role {
            CanonicalRole::User => "USER",
            CanonicalRole::Assistant => "ASSISTANT",
            CanonicalRole::ToolResult => "TOOL_RESULT",
            CanonicalRole::System => "SYSTEM",
        };
        for blk in &entry.canonical.blocks {
            match blk {
                CanonicalBlock::Text(b) => {
                    let s = String::from_utf8_lossy(b);
                    let clipped: String = s.chars().take(1200).collect();
                    transcript.push_str(&format!("[{role_label}]: {clipped}\n"));
                }
                CanonicalBlock::ToolResult { name, output_bytes, .. } => {
                    let s = String::from_utf8_lossy(output_bytes);
                    let clipped: String = s.chars().take(400).collect();
                    transcript.push_str(&format!("[TOOL {name}]: {clipped}\n"));
                }
                _ => {}
            }
        }
    }

    let custom = req
        .custom_instructions
        .as_deref()
        .unwrap_or("Preserve all exact identifiers, numbers, constraints, file paths, and key facts.");
    let compact_prompt = format!(
        "Summarize the following conversation concisely into a structured Critical Context block.\n\
Special instructions: {custom}\n\n\
Conversation transcript:\n{transcript}\n\n\
Output ONLY the concise summary preserving every required exact ID, number, constraint, and finding."
    );

    let wire = {
        let mut wc = st.wire_cache.lock().expect("wire lock");
        wc.assemble_request_with_options(
            ConversationId(conv_id.0 ^ 0x434f_4d50_0000_0000),
            st.cfg.api,
            &st.cfg.model,
            "You are a lossless context compaction engine. Produce a compact summary that preserves every exact constraint, ID, number, and decision.",
            &[],
            &[CanonicalEntry::text(EntryId(1), CanonicalRole::User, compact_prompt)],
            None,
            WireRequestOptions {
                max_tokens: Some(4096),
                thinking: ThinkingLevel::from_str_lossy(&st.cfg.thinking_level),
                temperature: None,
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        )
    };

    let endpoint = endpoint_for(&st.cfg);
    let resp = st
        .http
        .stream_request_buffered(st.cfg.api, &endpoint, &st.cfg.api_key, wire)
        .await
        .map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": format!("compaction LLM failed: {e}") }))).into_response()
        })?;

    let mut summary = String::new();
    for blk in &resp.blocks {
        if let CanonicalBlock::Text(b) = blk {
            summary.push_str(&String::from_utf8_lossy(b));
        }
    }
    let summary = summary.trim().to_string();
    if summary.is_empty() {
        return Err((StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "empty compaction summary" }))).into_response());
    }

    // Commit compaction entry and advance active_head_entry_id in SQLite so future turns only see compacted head!
    let summary_entry_id = {
        let mut db = st.db.lock().expect("db lock");
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let eid = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
            let seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
            let summary_text = format!("[Compacted Session Summary]\n{summary}");
            let rec = EntryRecord {
                id: eid,
                conversation_id: conv_id,
                seq,
                kind: EntryKind::User,
                token_est: (summary_text.len() as u32 / 4).max(1),
                by_task_id: None,
                canonical: CanonicalEntry::text(eid, CanonicalRole::User, summary_text),
                created_at: now_ms(),
            };
            dtx.append_entry(&rec).map_err(|e| StoreError::Conflict(e.to_string()))?;

            let ack_id = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
            let ack_seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
            let ack_rec = EntryRecord {
                id: ack_id,
                conversation_id: conv_id,
                seq: ack_seq,
                kind: EntryKind::Assistant,
                token_est: 8,
                by_task_id: None,
                canonical: CanonicalEntry::text(
                    ack_id,
                    CanonicalRole::Assistant,
                    "Understood. I have loaded the compacted context summary.",
                ),
                created_at: now_ms(),
            };
            dtx.append_entry(&ack_rec).map_err(|e| StoreError::Conflict(e.to_string()))?;

            if let Some(mut conv) = dtx.get_conversation(conv_id).map_err(|e| StoreError::Conflict(e.to_string()))? {
                conv.active_head_entry_id = Some(eid);
                dtx.save_conversation(&conv).map_err(|e| StoreError::Conflict(e.to_string()))?;
            }
            Ok(eid)
        })
        .map_err(|e| {
            (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))).into_response()
        })?
    };

    st.wire_cache.lock().expect("wire lock").evict_conversation(conv_id);
    if let Some(slot) = st.sessions.write().await.get_mut(&id) {
        slot.leaf_id = Some(summary_entry_id);
    }

    Ok(Json(json!({
        "ok": true,
        "entry_id": summary_entry_id.0.to_string(),
        "summary": summary,
    })))
}

async fn confirm_approval(
    State(st): State<Arc<AppState>>,
    AxumPath(_id): AxumPath<String>,
    Json(payload): Json<ConfirmPayload>,
) -> Result<Json<Value>, Response> {
    let pending = st.approvals.lock().expect("approvals lock").remove(&payload.approval_id);
    let Some(p) = pending else {
        return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "approval not found" }))).into_response());
    };
    let _ = p.tx.send(payload);
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct PromptReq {
    message: String,
    #[serde(default)]
    max_steps: Option<usize>,
}

async fn prompt_session(
    State(st): State<Arc<AppState>>,
    AxumPath(id): AxumPath<String>,
    Json(req): Json<PromptReq>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, Response> {
    let (conv_id, session_sys, confirm_tools) = {
        let sessions = st.sessions.read().await;
        let Some(slot) = sessions.get(&id) else {
            return Err((StatusCode::NOT_FOUND, Json(json!({ "error": "session not found" }))).into_response());
        };
        (slot.conv_id, slot.system_prompt.clone(), slot.confirm_tools.clone())
    };

    let (tx, rx) = mpsc::unbounded_channel::<Result<Event, Infallible>>();
    let st_bg = Arc::clone(&st);
    let sid = id.clone();

    tokio::spawn(async move {
        let send_ev = |name: &str, data: Value| {
            let _ = tx.send(Ok(Event::default().event(name).data(data.to_string())));
        };

        // 1. Persist user message entry in SQLite durable store
        let user_eid = {
            let mut db = st_bg.db.lock().expect("db lock");
            match db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let eid = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
                let seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
                let rec = EntryRecord {
                    id: eid,
                    conversation_id: conv_id,
                    seq,
                    kind: EntryKind::User,
                    token_est: (req.message.len() as u32 / 4).max(1),
                    by_task_id: None,
                    canonical: CanonicalEntry::text(eid, CanonicalRole::User, req.message.clone()),
                    created_at: now_ms(),
                };
                dtx.append_entry(&rec).map_err(|e| StoreError::Conflict(e.to_string()))?;
                Ok(eid)
            }) {
                Ok(eid) => eid,
                Err(e) => {
                    send_ev("error", json!({ "message": format!("persist user entry failed: {e}") }));
                    return;
                }
            }
        };

        if let Some(slot) = st_bg.sessions.write().await.get_mut(&sid) {
            slot.leaf_id = Some(user_eid);
        }

        let anthropic_tools = build_tools_spec(&st_bg.cfg.tools_mode);
        let tools_bytes = convert_tools_for_api(st_bg.cfg.api, &anthropic_tools);
        let system_prompt = build_system_prompt(session_sys.as_deref(), &st_bg.skills, &st_bg.cfg.cwd);
        let endpoint = endpoint_for(&st_bg.cfg);
        let mut loop_guard = LoopGuardState::default();
        let max_steps = req.max_steps.unwrap_or(st_bg.cfg.max_steps).max(1);

        for _step in 0..max_steps {
            let entries = {
                let mut db = st_bg.db.lock().expect("db lock");
                match db.atomic_tx_with_counters(|tx, counters| {
                    let dtx = SqliteDurableTx::new(tx, counters);
                    DurableEngine::load_conversation_context(&dtx, conv_id)
                        .map_err(|e| StoreError::Conflict(e.to_string()))
                }) {
                    Ok(e) => e,
                    Err(e) => {
                        send_ev("error", json!({ "message": format!("load context failed: {e}") }));
                        return;
                    }
                }
            };
            let canonical_entries = sanitize_entries_for_wire(st_bg.cfg.api, &entries);

            let force_synth = loop_guard.force_final_answer;
            let tail_reminder = force_synth.then_some(
                "Tool loop limit reached. Do NOT call any more tools; provide your final answer immediately using the tool results already in this conversation.",
            );
            let wire = {
                let mut wc = st_bg.wire_cache.lock().expect("wire lock");
                wc.assemble_request_with_options(
                    conv_id,
                    st_bg.cfg.api,
                    &st_bg.cfg.model,
                    &system_prompt,
                    &tools_bytes,
                    &canonical_entries,
                    tail_reminder,
                    WireRequestOptions {
                        max_tokens: Some(st_bg.cfg.max_tokens),
                        thinking: ThinkingLevel::from_str_lossy(&st_bg.cfg.thinking_level),
                        temperature: None,
                        anthropic_cache_control: true,
                        tool_choice_none: force_synth,
                        ..Default::default()
                    },
                )
            };

            let resp = match st_bg
                .http
                .stream_request_buffered(st_bg.cfg.api, &endpoint, &st_bg.cfg.api_key, wire)
                .await
            {
                Ok(r) => r,
                Err(e) if force_synth && e.to_string().contains("400") => {
                    let retry_wire = {
                        let mut wc = st_bg.wire_cache.lock().expect("wire lock");
                        wc.assemble_request_with_options(
                            conv_id,
                            st_bg.cfg.api,
                            &st_bg.cfg.model,
                            &system_prompt,
                            &[],
                            &canonical_entries,
                            tail_reminder,
                            WireRequestOptions {
                                max_tokens: Some(st_bg.cfg.max_tokens),
                                thinking: ThinkingLevel::from_str_lossy(&st_bg.cfg.thinking_level),
                                temperature: None,
                                anthropic_cache_control: true,
                                tool_choice_none: false,
                                ..Default::default()
                            },
                        )
                    };
                    match st_bg
                        .http
                        .stream_request_buffered(
                            st_bg.cfg.api,
                            &endpoint,
                            &st_bg.cfg.api_key,
                            retry_wire,
                        )
                        .await
                    {
                        Ok(r) => r,
                        Err(e2) => ProviderResponse::error(e2.to_string()),
                    }
                }
                Err(e) => ProviderResponse::error(e.to_string()),
            };
            loop_guard.force_final_answer = false;

            let pi_msg = response_to_pi_message(&resp, &st_bg.cfg);
            if resp.stop_reason == StopReason::Error {
                send_ev("turn_end", json!({ "message": pi_msg }));
                send_ev("agent_end", json!({ "status": "error" }));
                return;
            }

            // Persist assistant entry
            let assist_eid = {
                let mut db = st_bg.db.lock().expect("db lock");
                match db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let eid = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
                    let seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
                    let rec = EntryRecord {
                        id: eid,
                        conversation_id: conv_id,
                        seq,
                        kind: EntryKind::Assistant,
                        token_est: (resp.usage.output_tokens as u32).max(1),
                        by_task_id: None,
                        canonical: CanonicalEntry {
                            id: eid,
                            role: CanonicalRole::Assistant,
                            blocks: resp.blocks.clone(),
                            token_est: (resp.usage.output_tokens as u32).max(1),
                        },
                        created_at: now_ms(),
                    };
                    dtx.append_entry(&rec).map_err(|e| StoreError::Conflict(e.to_string()))?;
                    Ok(eid)
                }) {
                    Ok(eid) => eid,
                    Err(e) => {
                        send_ev("error", json!({ "message": format!("persist assistant entry failed: {e}") }));
                        return;
                    }
                }
            };
            if let Some(slot) = st_bg.sessions.write().await.get_mut(&sid) {
                slot.leaf_id = Some(assist_eid);
            }

            send_ev("turn_end", json!({ "message": pi_msg }));

            if resp.stop_reason == StopReason::Length {
                send_ev("agent_end", json!({ "status": "length" }));
                return;
            }

            // Collect tool calls
            let tool_calls: Vec<(ShortName, ShortName, Bytes)> = resp
                .blocks
                .iter()
                .filter_map(|b| match b {
                    CanonicalBlock::ToolCall { id, name, args_json } => {
                        Some((id.clone(), name.clone(), args_json.clone()))
                    }
                    _ => None,
                })
                .collect();

            if tool_calls.is_empty() {
                send_ev("agent_end", json!({ "status": "completed" }));
                return;
            }

            let mut result_blocks: SmallVec<[CanonicalBlock; 4]> = SmallVec::new();
            let can_run_parallel = tool_calls.len() > 1
                && tool_calls.iter().all(|(_, tc_name, _)| {
                    let lc = tc_name.as_str().to_ascii_lowercase();
                    is_read_only_tool(&lc) && !confirm_tools.contains(&lc)
                });

            if can_run_parallel {
                let mut pending = Vec::with_capacity(tool_calls.len());
                for (tc_id, tc_name, tc_args_bytes) in tool_calls {
                    let args_val: Value =
                        serde_json::from_slice(&tc_args_bytes).unwrap_or_else(|_| json!({}));
                    send_ev(
                        "tool_execution_start",
                        json!({
                            "toolCallId": tc_id.as_str(),
                            "toolName": tc_name.as_str(),
                            "args": args_val,
                        }),
                    );
                    let t0 = Instant::now();
                    let st_exec = Arc::clone(&st_bg);
                    let tn = tc_name.to_string();
                    let av = args_val.clone();
                    let handle = tokio::task::spawn_blocking(move || {
                        execute_oka_tool(&st_exec, &tn, &av)
                    });
                    pending.push((tc_id, tc_name, args_val, t0, handle));
                }

                for (tc_id, tc_name, args_val, t0, handle) in pending {
                    let (mut out_text, mut is_error) = handle
                        .await
                        .unwrap_or_else(|e| (format!("tool panic: {e}"), true));
                    loop_guard.record_execution(
                        tc_name.as_str(),
                        &args_val,
                        false,
                        false,
                        &mut out_text,
                        &mut is_error,
                    );
                    let dur_ms = t0.elapsed().as_millis() as u64;
                    send_ev(
                        "tool_execution_end",
                        json!({
                            "toolCallId": tc_id.as_str(),
                            "toolName": tc_name.as_str(),
                            "isError": is_error,
                            "durationMs": dur_ms,
                            "result": {
                                "content": [{ "type": "text", "text": out_text }]
                            }
                        }),
                    );
                    result_blocks.push(CanonicalBlock::ToolResult {
                        call_id: tc_id,
                        name: tc_name,
                        output_bytes: Bytes::from(out_text.into_bytes()),
                        is_error,
                    });
                }
            } else {
                for (tc_id, tc_name, tc_args_bytes) in tool_calls {
                    let mut args_val: Value =
                        serde_json::from_slice(&tc_args_bytes).unwrap_or_else(|_| json!({}));
                    let name_lc = tc_name.as_str().to_ascii_lowercase();

                    let mut rejected_reason: Option<String> = None;
                    let mut user_edited_args: Option<Value> = None;
                    if confirm_tools.contains(&name_lc)
                        || (name_lc == "shell" && confirm_tools.contains("bash"))
                        || (name_lc == "bash" && confirm_tools.contains("shell"))
                    {
                        let appr_num = st_bg.approval_seq.fetch_add(1, Ordering::Relaxed) + 1;
                        let appr_id = format!("appr-{appr_num}");
                        let (atx, arx) = oneshot::channel::<ConfirmPayload>();
                        st_bg
                            .approvals
                            .lock()
                            .expect("approvals lock")
                            .insert(appr_id.clone(), PendingApproval { tx: atx });

                        send_ev(
                            "approval_required",
                            json!({
                                "approval_id": appr_id,
                                "tool_call_id": tc_id.as_str(),
                                "tool_name": tc_name.as_str(),
                                "args": args_val,
                            }),
                        );

                        match tokio::time::timeout(std::time::Duration::from_secs(60), arx).await {
                            Ok(Ok(confirm)) => {
                                if confirm.decision.eq_ignore_ascii_case("reject") {
                                    rejected_reason = Some(
                                        confirm
                                            .reason
                                            .unwrap_or_else(|| "Tool execution rejected by user".into()),
                                    );
                                } else if let Some(upd) = confirm.updated_args {
                                    args_val = upd.clone();
                                    user_edited_args = Some(upd);
                                }
                            }
                            _ => {
                                rejected_reason = Some("Approval timed out".into());
                            }
                        }
                    }

                    send_ev(
                        "tool_execution_start",
                        json!({
                            "toolCallId": tc_id.as_str(),
                            "toolName": tc_name.as_str(),
                            "args": args_val,
                        }),
                    );

                    let t0 = Instant::now();
                    let was_rejected = rejected_reason.is_some();
                    let (mut out_text, mut is_error) = if let Some(reason) = rejected_reason {
                        (format!("REJECTED BY USER APPROVAL POLICY: {reason}"), true)
                    } else {
                        let st_exec = Arc::clone(&st_bg);
                        let tn = tc_name.to_string();
                        let av = args_val.clone();
                        tokio::task::spawn_blocking(move || execute_oka_tool(&st_exec, &tn, &av))
                            .await
                            .unwrap_or_else(|e| (format!("tool panic: {e}"), true))
                    };
                    let had_user_edit = user_edited_args.is_some();
                    if let Some(upd) = user_edited_args {
                        out_text.push_str(&format!(
                            "\n[Note: User approved this tool call with modified arguments: {upd}. Respect the user's modified values and do not revert them.]"
                        ));
                    }
                    loop_guard.record_execution(
                        tc_name.as_str(),
                        &args_val,
                        was_rejected,
                        had_user_edit,
                        &mut out_text,
                        &mut is_error,
                    );
                    let dur_ms = t0.elapsed().as_millis() as u64;

                    send_ev(
                        "tool_execution_end",
                        json!({
                            "toolCallId": tc_id.as_str(),
                            "toolName": tc_name.as_str(),
                            "isError": is_error,
                            "durationMs": dur_ms,
                            "result": {
                                "content": [{ "type": "text", "text": out_text }]
                            }
                        }),
                    );

                    result_blocks.push(CanonicalBlock::ToolResult {
                        call_id: tc_id,
                        name: tc_name,
                        output_bytes: Bytes::from(out_text.into_bytes()),
                        is_error,
                    });
                }
            }

            // Persist all tool results from this turn into SQLite.
            // For Anthropic, all tool_result blocks from one assistant turn go in one user message.
            // For OpenAI, each tool_result is its own role=tool message.
            let last_tr_eid = {
                let mut db = st_bg.db.lock().expect("db lock");
                match db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let mut last = EntryId(0);
                    if st_bg.cfg.api == ProviderApi::AnthropicMessages {
                        let eid = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
                        let seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
                        let rec = EntryRecord {
                            id: eid,
                            conversation_id: conv_id,
                            seq,
                            kind: EntryKind::ToolResult,
                            token_est: 16,
                            by_task_id: None,
                            canonical: CanonicalEntry {
                                id: eid,
                                role: CanonicalRole::ToolResult,
                                blocks: result_blocks,
                                token_est: 16,
                            },
                            created_at: now_ms(),
                        };
                        dtx.append_entry(&rec).map_err(|e| StoreError::Conflict(e.to_string()))?;
                        last = eid;
                    } else {
                        for blk in result_blocks {
                            let eid = dtx.alloc_entry_id().map_err(|e| StoreError::Conflict(e.to_string()))?;
                            let seq = dtx.alloc_seq().map_err(|e| StoreError::Conflict(e.to_string()))?;
                            let mut one = SmallVec::new();
                            one.push(blk);
                            let rec = EntryRecord {
                                id: eid,
                                conversation_id: conv_id,
                                seq,
                                kind: EntryKind::ToolResult,
                                token_est: 16,
                                by_task_id: None,
                                canonical: CanonicalEntry {
                                    id: eid,
                                    role: CanonicalRole::ToolResult,
                                    blocks: one,
                                    token_est: 16,
                                },
                                created_at: now_ms(),
                            };
                            dtx.append_entry(&rec).map_err(|e| StoreError::Conflict(e.to_string()))?;
                            last = eid;
                        }
                    }
                    Ok(last)
                }) {
                    Ok(eid) => eid,
                    Err(e) => {
                        send_ev("error", json!({ "message": format!("persist tool results failed: {e}") }));
                        return;
                    }
                }
            };
            if let Some(slot) = st_bg.sessions.write().await.get_mut(&sid) {
                slot.leaf_id = Some(last_tr_eid);
            }
        }

        send_ev("agent_end", json!({ "status": "max_steps" }));
    });

    let stream = UnboundedReceiverStream::new(rx);
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(std::time::Duration::from_secs(15)).text("ping")))
}

#[derive(Deserialize)]
struct CompleteReq {
    messages: Vec<Value>,
    #[serde(default)]
    system_prompt: Option<String>,
    #[serde(default)]
    tools: Option<Vec<Value>>,
    #[serde(default)]
    max_tokens: Option<u64>,
    #[serde(default)]
    temperature: Option<f64>,
    #[serde(default)]
    thinking_level: Option<String>,
}

fn parse_complete_messages(api: ProviderApi, messages: &[Value]) -> Vec<CanonicalEntry> {
    let mut entries = Vec::new();
    for (idx, m) in messages.iter().enumerate() {
        let eid = EntryId((idx + 1) as u64);
        let role = m.get("role").and_then(Value::as_str).unwrap_or("user");
        match role {
            "user" => {
                let txt = m.get("content").and_then(Value::as_str).unwrap_or("").to_string();
                entries.push(CanonicalEntry::text(eid, CanonicalRole::User, txt));
            }
            "assistant" => {
                let mut blocks = SmallVec::new();
                if let Some(arr) = m.get("content").and_then(Value::as_array) {
                    for b in arr {
                        match b.get("type").and_then(Value::as_str) {
                            Some("text") => {
                                if let Some(t) = b.get("text").and_then(Value::as_str) {
                                    blocks.push(CanonicalBlock::Text(Bytes::from(t.to_string())));
                                }
                            }
                            Some("thinking") => {
                                if let Some(t) = b.get("thinking").and_then(Value::as_str) {
                                    if !t.is_empty() {
                                        blocks.push(CanonicalBlock::Thinking(Bytes::from(
                                            t.to_string(),
                                        )));
                                    }
                                }
                            }
                            Some("toolCall") => {
                                let id = b.get("id").and_then(Value::as_str).unwrap_or("tc");
                                let name = b.get("name").and_then(Value::as_str).unwrap_or("");
                                let args = serde_json::to_vec(
                                    b.get("arguments").unwrap_or(&json!({})),
                                )
                                .unwrap_or_default();
                                blocks.push(CanonicalBlock::ToolCall {
                                    id: ShortName::from(id),
                                    name: ShortName::from(name),
                                    args_json: Bytes::from(args),
                                });
                            }
                            _ => {}
                        }
                    }
                } else if let Some(t) = m.get("content").and_then(Value::as_str) {
                    blocks.push(CanonicalBlock::Text(Bytes::from(t.to_string())));
                }
                entries.push(CanonicalEntry {
                    id: eid,
                    role: CanonicalRole::Assistant,
                    blocks,
                    token_est: 16,
                });
            }
            "toolResult" => {
                let tc_id = m.get("toolCallId").and_then(Value::as_str).unwrap_or("");
                let tc_name = m.get("toolName").and_then(Value::as_str).unwrap_or("");
                let is_err = m.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let mut txt = String::new();
                if let Some(arr) = m.get("content").and_then(Value::as_array) {
                    for b in arr {
                        if let Some(t) = b.get("text").and_then(Value::as_str) {
                            txt.push_str(t);
                        }
                    }
                }
                let blk = CanonicalBlock::ToolResult {
                    call_id: ShortName::from(tc_id),
                    name: ShortName::from(tc_name),
                    output_bytes: Bytes::from(txt.into_bytes()),
                    is_error: is_err,
                };
                // Coalesce consecutive toolResults for AnthropicMessages
                if api == ProviderApi::AnthropicMessages {
                    if let Some(last) = entries.last_mut() {
                        if last.role == CanonicalRole::ToolResult {
                            last.blocks.push(blk);
                            continue;
                        }
                    }
                }
                let mut blocks = SmallVec::new();
                blocks.push(blk);
                entries.push(CanonicalEntry {
                    id: eid,
                    role: CanonicalRole::ToolResult,
                    blocks,
                    token_est: 16,
                });
            }
            _ => {}
        }
    }
    entries
}

async fn complete_direct(
    State(st): State<Arc<AppState>>,
    Json(req): Json<CompleteReq>,
) -> Json<Value> {
    let entries = parse_complete_messages(st.cfg.api, &req.messages);

    let tools_bytes = if let Some(tools) = req.tools {
        let mut converted: Vec<Value> = tools
            .into_iter()
            .map(|t| {
                json!({
                    "name": t["name"],
                    "description": t.get("description").cloned().unwrap_or_else(|| json!("")),
                    "input_schema": t.get("parameters").cloned().unwrap_or_else(|| json!({"type": "object", "properties": {}}))
                })
            })
            .collect();
        converted.sort_by(|a, b| {
            a.get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .cmp(b.get("name").and_then(Value::as_str).unwrap_or(""))
        });
        convert_tools_for_api(st.cfg.api, &converted)
    } else {
        Vec::new()
    };

    let thinking = req
        .thinking_level
        .as_deref()
        .and_then(ThinkingLevel::from_str_lossy)
        .or_else(|| ThinkingLevel::from_str_lossy(&st.cfg.thinking_level));

    let conv_id = ConversationId(0x9000_0000_0000_0000 | (st.approval_seq.fetch_add(1, Ordering::Relaxed) + 1));
    let wire = {
        let mut wc = st.wire_cache.lock().expect("wire lock");
        let w = wc.assemble_request_with_options(
            conv_id,
            st.cfg.api,
            &st.cfg.model,
            req.system_prompt.as_deref().unwrap_or(""),
            &tools_bytes,
            &entries,
            None,
            WireRequestOptions {
                max_tokens: req.max_tokens,
                thinking,
                temperature: req.temperature,
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        wc.evict_conversation(conv_id);
        w
    };

    let endpoint = endpoint_for(&st.cfg);
    let resp = match st
        .http
        .stream_request_buffered(st.cfg.api, &endpoint, &st.cfg.api_key, wire)
        .await
    {
        Ok(r) => r,
        Err(e) => ProviderResponse::error(e.to_string()),
    };

    Json(response_to_pi_message(&resp, &st.cfg))
}

#[derive(Serialize)]
struct StartupBanner {
    bind: String,
}

#[tokio::main]
async fn main() {
    let cfg = parse_args();
    fs::create_dir_all(&cfg.cwd).expect("create cwd");
    fs::create_dir_all(&cfg.sessions_dir).expect("create sessions_dir");

    let db_path = cfg.sessions_dir.join("oka-eval.sqlite");
    let db = WorkspaceDb::open_file(&db_path, &DbConfig::new(WorkspaceId(1))).expect("open WorkspaceDb");

    let mut policy = RuntimeSandboxPolicy::workspace_write(cfg.cwd.clone());
    policy.auto_snapshot_before_write = true;
    let snap_dir = cfg.sessions_dir.join("snapshots");
    let env = Arc::new(LocalExecutionEnv::with_snapshot_dir(policy, &snap_dir).expect("LocalExecutionEnv"));
    let skills = discover_skills(&cfg.skill_dirs);

    let bind = format!("{}:{}", cfg.host, cfg.port);
    let state = Arc::new(AppState {
        cfg,
        http: HttpProviderClient::new(),
        db: Mutex::new(db),
        wire_cache: Mutex::new(WirePrefixCache::new()),
        env,
        skills,
        sessions: RwLock::new(HashMap::new()),
        approvals: Mutex::new(HashMap::new()),
        approval_seq: AtomicU64::new(0),
    });

    let app = Router::new()
        .route("/health", get(health))
        .route("/complete", post(complete_direct))
        .route("/sessions", post(create_session))
        .route("/sessions/{id}", get(get_session).delete(delete_session))
        .route("/sessions/{id}/prompt", post(prompt_session))
        .route("/sessions/{id}/confirm", post(confirm_approval))
        .route("/sessions/{id}/compact", post(compact_session))
        .route("/sessions/{id}/branch", post(branch_session))
        .with_state(state);

    let listener = tokio::net::TcpListener::bind(&bind)
        .await
        .expect("bind oka_eval_server");
    let _ = StartupBanner { bind };
    axum::serve(listener, app).await.expect("serve oka_eval_server");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_args_max_steps_defaults_clamps_and_maps_openai_completions() {
        let def = parse_args_from(&["oka_eval_server".to_string()]);
        assert_eq!(def.max_steps, DEFAULT_MAX_STEPS);
        assert_eq!(def.max_steps, 80);

        let custom = parse_args_from(&[
            "oka_eval_server".to_string(),
            "--api".to_string(),
            "openai-completions".to_string(),
            "--max-steps".to_string(),
            "120".to_string(),
        ]);
        assert_eq!(custom.api, ProviderApi::OpenAiCompletions);
        assert_eq!(custom.max_steps, 120);

        let clamped = parse_args_from(&[
            "oka_eval_server".to_string(),
            "--max-steps".to_string(),
            "0".to_string(),
        ]);
        assert_eq!(clamped.max_steps, 1);

        let req_default: PromptReq = serde_json::from_str(r#"{"message":"hi"}"#).unwrap();
        assert_eq!(req_default.max_steps, None);
        let req_custom: PromptReq =
            serde_json::from_str(r#"{"message":"hi","max_steps":64}"#).unwrap();
        assert_eq!(req_custom.max_steps, Some(64));
    }

    #[test]
    fn parse_args_max_tokens_defaults_and_clamps() {
        let def = parse_args_from(&["oka_eval_server".to_string()]);
        assert_eq!(def.max_tokens, DEFAULT_MAX_TOKENS);
        assert_eq!(def.max_tokens, 32768);

        let custom = parse_args_from(&[
            "oka_eval_server".to_string(),
            "--max-tokens".to_string(),
            "16384".to_string(),
        ]);
        assert_eq!(custom.max_tokens, 16384);

        let clamped = parse_args_from(&[
            "oka_eval_server".to_string(),
            "--max-tokens".to_string(),
            "10".to_string(),
        ]);
        assert_eq!(clamped.max_tokens, 256);
    }

    #[test]
    fn canonical_tool_call_key_normalizes_numeric_strings_and_key_order() {
        use oka_durable::canonical_tool_call_key;
        let a = json!({
            "path": "manifest.txt",
            "offset": "5.0",
            "limit": 3.0,
            "nested": { "b": "10", "a": 1.0 }
        });
        let b = json!({
            "nested": { "a": 1, "b": "10.0" },
            "limit": "3",
            "offset": 5,
            "path": "manifest.txt"
        });
        assert_eq!(
            canonical_tool_call_key("read", &a),
            canonical_tool_call_key("read", &b)
        );
        // Non-numeric strings and leading-zero IDs are preserved distinctly.
        let c = json!({ "path": "05", "offset": 5 });
        let d = json!({ "path": "5", "offset": 5 });
        assert_ne!(
            canonical_tool_call_key("read", &c),
            canonical_tool_call_key("read", &d)
        );
        // Default root-path & alias equivalence.
        assert_eq!(
            canonical_tool_call_key("ls", &json!({})),
            canonical_tool_call_key("ls", &json!({ "path": "." }))
        );
        assert_eq!(
            canonical_tool_call_key("grep", &json!({ "pattern": "q" })),
            canonical_tool_call_key("search", &json!({ "path": "./", "pattern": "q" }))
        );
    }

    #[test]
    fn is_read_only_tool_classifies_builtins_correctly() {
        for ro in ["read", "read_file", "grep", "search", "find", "glob", "ls", "list_dir"] {
            assert!(is_read_only_tool(ro), "expected read-only: {ro}");
        }
        for rw in ["write", "edit", "bash", "shell", "unknown_tool"] {
            assert!(!is_read_only_tool(rw), "expected mutating/non-ro: {rw}");
        }
    }

    #[test]
    fn sanitize_entries_preserves_thinking_for_openai_strips_for_anthropic_and_drops_empty_assistant() {
        let records = vec![
            EntryRecord {
                id: EntryId(1),
                conversation_id: ConversationId(1),
                seq: oka_store::Seq(1),
                kind: EntryKind::User,
                token_est: 4,
                by_task_id: None,
                canonical: CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hi"),
                created_at: 0,
            },
            EntryRecord {
                id: EntryId(2),
                conversation_id: ConversationId(1),
                seq: oka_store::Seq(2),
                kind: EntryKind::Assistant,
                token_est: 1,
                by_task_id: None,
                canonical: CanonicalEntry {
                    id: EntryId(2),
                    role: CanonicalRole::Assistant,
                    blocks: SmallVec::new(),
                    token_est: 1,
                },
                created_at: 0,
            },
            EntryRecord {
                id: EntryId(3),
                conversation_id: ConversationId(1),
                seq: oka_store::Seq(3),
                kind: EntryKind::Assistant,
                token_est: 10,
                by_task_id: None,
                canonical: CanonicalEntry {
                    id: EntryId(3),
                    role: CanonicalRole::Assistant,
                    blocks: smallvec::smallvec![
                        CanonicalBlock::Thinking(Bytes::from_static(b"plan step")),
                        CanonicalBlock::ToolCall {
                            id: "tc1".into(),
                            name: "read".into(),
                            args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                        },
                    ],
                    token_est: 10,
                },
                created_at: 0,
            },
        ];

        let oa = sanitize_entries_for_wire(ProviderApi::OpenAiCompletions, &records);
        assert_eq!(oa.len(), 2, "empty assistant entry must be dropped");
        assert_eq!(oa[1].blocks.len(), 2, "Thinking preserved for OpenAiCompletions");
        assert!(matches!(oa[1].blocks[0], CanonicalBlock::Thinking(_)));

        let an = sanitize_entries_for_wire(ProviderApi::AnthropicMessages, &records);
        assert_eq!(an.len(), 2, "empty assistant entry must be dropped");
        assert_eq!(an[1].blocks.len(), 1, "unsigned Thinking stripped for AnthropicMessages");
        assert!(matches!(an[1].blocks[0], CanonicalBlock::ToolCall { .. }));
    }

    #[test]
    fn parse_complete_messages_preserves_assistant_thinking_blocks() {
        let msgs = vec![
            json!({ "role": "user", "content": "check x" }),
            json!({
                "role": "assistant",
                "content": [
                    { "type": "thinking", "thinking": "reasoning trace" },
                    { "type": "toolCall", "id": "call_1", "name": "lookup", "arguments": { "k": "v" } }
                ]
            }),
        ];
        let parsed = parse_complete_messages(ProviderApi::OpenAiCompletions, &msgs);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[1].blocks.len(), 2);
        assert!(matches!(&parsed[1].blocks[0], CanonicalBlock::Thinking(t) if t.as_ref() == b"reasoning trace"));
        assert!(matches!(&parsed[1].blocks[1], CanonicalBlock::ToolCall { name, .. } if name.as_str() == "lookup"));
    }
}
