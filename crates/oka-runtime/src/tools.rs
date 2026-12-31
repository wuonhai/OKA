use std::sync::Mutex;

use bytes::Bytes;
use oka_durable::ReplayPolicy;
use oka_store::ShortName;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

use crate::{
    error::RuntimeError,
    sandbox::{run_sandboxed_command, CommandSpec, FsGuard, RuntimeSandboxPolicy},
    search::{find_files, grep_workspace, list_dir, GrepRequest},
    snapshot::WorkspaceSnapshotter,
};

/// Closed enum for zero-vtable static dispatch of all built-in tools.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BuiltinTool {
    Read,
    Write,
    Edit,
    Grep,
    Find,
    Ls,
    Shell,
    WebSearch,
    WebFetch,
    CodeMode,
    AskUser,
    Pdf,
    Video,
    Ssh,
    Cua,
}

impl BuiltinTool {
    pub fn from_name(name: &str) -> Option<Self> {
        match name.trim().to_ascii_lowercase().as_str() {
            "read" | "read_file" => Some(Self::Read),
            "write" | "write_file" => Some(Self::Write),
            "edit" | "edit_file" => Some(Self::Edit),
            "grep" | "search" => Some(Self::Grep),
            "find" | "glob" => Some(Self::Find),
            "ls" | "list_dir" => Some(Self::Ls),
            "shell" | "bash" | "exec" => Some(Self::Shell),
            "web_search" | "search_web" => Some(Self::WebSearch),
            "web_fetch" | "http_get" | "fetch" => Some(Self::WebFetch),
            "code_mode" | "codemode" => Some(Self::CodeMode),
            "ask_user" => Some(Self::AskUser),
            "pdf" => Some(Self::Pdf),
            "video" => Some(Self::Video),
            "ssh" => Some(Self::Ssh),
            "cua" => Some(Self::Cua),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Edit => "edit",
            Self::Grep => "grep",
            Self::Find => "find",
            Self::Ls => "ls",
            Self::Shell => "shell",
            Self::WebSearch => "web_search",
            Self::WebFetch => "web_fetch",
            Self::CodeMode => "code_mode",
            Self::AskUser => "ask_user",
            Self::Pdf => "pdf",
            Self::Video => "video",
            Self::Ssh => "ssh",
            Self::Cua => "cua",
        }
    }

    pub fn replay_policy(self) -> ReplayPolicy {
        match self {
            Self::Read
            | Self::Grep
            | Self::Find
            | Self::Ls
            | Self::WebSearch
            | Self::WebFetch
            | Self::Pdf
            | Self::Video => ReplayPolicy::Safe,
            Self::Write
            | Self::Edit
            | Self::Shell
            | Self::CodeMode
            | Self::AskUser
            | Self::Ssh
            | Self::Cua => ReplayPolicy::UnsafeExternal,
        }
    }

    pub fn is_outbound(self) -> bool {
        matches!(self, Self::WebSearch | Self::WebFetch | Self::Ssh | Self::Cua)
    }

    pub fn is_sensitive_path(path: &str) -> bool {
        let p = path.replace('\\', "/").to_ascii_lowercase();
        let file = p.rsplit('/').next().unwrap_or(&p);
        file == ".env"
            || file.starts_with(".env.")
            || file.contains("secret")
            || file.contains("credential")
            || file.contains("id_rsa")
            || file.contains("id_ed25519")
            || p.contains(".oka/vault")
            || p.contains("vault/")
            || p.ends_with(".pem")
            || p.ends_with(".key")
    }
}

/// Checks whether a tool name + JSON args represents an outbound egress call.
pub fn is_outbound_tool_name(name: &str) -> bool {
    let lc = name.to_ascii_lowercase();
    if let Some(b) = BuiltinTool::from_name(&lc) {
        return b.is_outbound();
    }
    lc.contains("http")
        || lc.contains("fetch")
        || lc.contains("email")
        || lc.contains("webhook")
        || lc.contains("post")
        || lc.contains("send")
        || lc.contains("upload")
        || lc.contains("egress")
}

/// Checks whether a tool name + JSON args reads sensitive/protected data.
pub fn is_sensitive_read(name: &str, args_json: &[u8]) -> bool {
    let lc = name.to_ascii_lowercase();
    if lc.contains("secret") || lc.contains("vault") || lc.contains("credential") {
        return true;
    }
    if matches!(lc.as_str(), "read" | "read_file")
        && let Ok(v) = serde_json::from_slice::<serde_json::Value>(args_json)
            && let Some(path) = v.get("path").and_then(|x| x.as_str()) {
                return BuiltinTool::is_sensitive_path(path);
            }
    false
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct McpToolId(pub ShortName);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolExecResult {
    pub output: Bytes,
    pub is_error: bool,
    pub tainted: bool,
    pub snapshot_id: Option<String>,
}

/// Dynamic boundary strictly reserved for external MCP / plugin tools.
pub trait ExternalToolHandler: Send + Sync {
    fn replay_policy(&self) -> ReplayPolicy;
    fn is_outbound(&self) -> bool;
    fn call(&self, args_json: &[u8]) -> Result<ToolExecResult, RuntimeError>;
}

/// Workspace execution environment contract.
pub trait ExecutionEnv: Send + Sync {
    fn policy(&self) -> &RuntimeSandboxPolicy;
    fn guard(&self) -> &FsGuard;
    fn snapshot_before_write(&self, reason: &str, now_ms: i64) -> Result<Option<String>, RuntimeError>;
    fn call_external(&self, id: &str, args_json: &[u8]) -> Result<ToolExecResult, RuntimeError>;
    fn watch(
        &self,
        rel_path: &str,
        opts: crate::watch::WatchOptions,
    ) -> Result<crate::watch::WatchHandle, RuntimeError> {
        crate::watch::watch_path(self.guard(), rel_path, opts)
    }
}

pub struct LocalExecutionEnv {
    policy: RuntimeSandboxPolicy,
    guard: FsGuard,
    snapshotter: Mutex<WorkspaceSnapshotter>,
    externals: FxHashMap<ShortName, Box<dyn ExternalToolHandler>>,
}

impl LocalExecutionEnv {
    pub fn new(policy: RuntimeSandboxPolicy) -> Result<Self, RuntimeError> {
        let guard = FsGuard::from_policy(&policy)?;
        let store_dir = guard.root().join(".oka").join("snapshots");
        let snapshotter = WorkspaceSnapshotter::new(guard.root(), &store_dir)?;
        Ok(Self {
            policy,
            guard,
            snapshotter: Mutex::new(snapshotter),
            externals: FxHashMap::default(),
        })
    }

    pub fn with_snapshot_dir(
        policy: RuntimeSandboxPolicy,
        snapshot_dir: &std::path::Path,
    ) -> Result<Self, RuntimeError> {
        let guard = FsGuard::from_policy(&policy)?;
        let snapshotter = WorkspaceSnapshotter::new(guard.root(), snapshot_dir)?;
        Ok(Self {
            policy,
            guard,
            snapshotter: Mutex::new(snapshotter),
            externals: FxHashMap::default(),
        })
    }

    pub fn register_external(&mut self, name: impl Into<ShortName>, handler: Box<dyn ExternalToolHandler>) {
        self.externals.insert(name.into(), handler);
    }

    pub fn restore_snapshot(&self, id: &str) -> Result<crate::snapshot::RestoreStats, RuntimeError> {
        self.snapshotter
            .lock()
            .expect("snapshotter lock")
            .restore_snapshot(id)
    }

    pub fn list_snapshots(&self) -> Result<Vec<crate::snapshot::SnapshotManifest>, RuntimeError> {
        self.snapshotter
            .lock()
            .expect("snapshotter lock")
            .list_snapshots()
    }
}

impl ExecutionEnv for LocalExecutionEnv {
    fn policy(&self) -> &RuntimeSandboxPolicy {
        &self.policy
    }

    fn guard(&self) -> &FsGuard {
        &self.guard
    }

    fn snapshot_before_write(&self, reason: &str, now_ms: i64) -> Result<Option<String>, RuntimeError> {
        if !self.policy.auto_snapshot_before_write {
            return Ok(None);
        }
        let (manifest, _) = self
            .snapshotter
            .lock()
            .expect("snapshotter lock")
            .create_snapshot(reason, now_ms)?;
        Ok(Some(manifest.id))
    }

    fn call_external(&self, id: &str, args_json: &[u8]) -> Result<ToolExecResult, RuntimeError> {
        let Some(handler) = self.externals.get(id) else {
            return Err(RuntimeError::ToolNotFound(id.to_string()));
        };
        handler.call(args_json)
    }
}

fn looks_like_regex_pattern(s: &str) -> bool {
    s.contains("\\.")
        || s.contains("\\d")
        || s.contains("\\w")
        || s.contains("\\s")
        || s.contains('^')
        || s.contains('$')
        || s.contains(".*")
        || s.contains(".+")
        || s.contains('(')
        || s.contains(')')
}

/// Parses a non-negative integer from JSON int, whole non-negative float (e.g. `5.0`),
/// or numeric string (e.g. `"5"`, `"5.0"`). Rejects negative, fractional, or non-numeric values.
fn parse_lenient_u64(v: &Value) -> Result<u64, String> {
    match v {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                return Ok(u);
            }
            if let Some(i) = n.as_i64() {
                return u64::try_from(i).map_err(|_| format!("negative integer {i} not allowed"));
            }
            if let Some(f) = n.as_f64()
                && f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
                    return Ok(f as u64);
                }
            Err(format!("expected non-negative integer, got {n}"))
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if let Ok(u) = trimmed.parse::<u64>() {
                return Ok(u);
            }
            if let Ok(f) = trimmed.parse::<f64>()
                && f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
                    return Ok(f as u64);
                }
            Err(format!("expected non-negative integer string, got {s:?}"))
        }
        other => Err(format!("expected non-negative integer, got {other}")),
    }
}

pub(crate) fn de_lenient_opt_usize<'de, D>(de: D) -> Result<Option<usize>, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<Value>::deserialize(de)?;
    match opt {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(ref s)) if s.trim().is_empty() => Ok(None),
        Some(v) => {
            let u = parse_lenient_u64(&v).map_err(serde::de::Error::custom)?;
            usize::try_from(u)
                .map(Some)
                .map_err(|_| serde::de::Error::custom("integer out of usize range"))
        }
    }
}

pub(crate) fn de_lenient_usize<'de, D>(de: D) -> Result<usize, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Value::deserialize(de)?;
    let u = parse_lenient_u64(&v).map_err(serde::de::Error::custom)?;
    usize::try_from(u).map_err(|_| serde::de::Error::custom("integer out of usize range"))
}

pub(crate) fn de_lenient_opt_u64<'de, D>(de: D) -> Result<Option<u64>, D::Error>
where
    D: Deserializer<'de>,
{
    let opt = Option::<Value>::deserialize(de)?;
    match opt {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(ref s)) if s.trim().is_empty() => Ok(None),
        Some(v) => parse_lenient_u64(&v)
            .map(Some)
            .map_err(serde::de::Error::custom),
    }
}

pub(crate) fn de_lenient_bool<'de, D>(de: D) -> Result<bool, D::Error>
where
    D: Deserializer<'de>,
{
    let v = Value::deserialize(de)?;
    match v {
        Value::Bool(b) => Ok(b),
        Value::Null => Ok(false),
        Value::Number(n) => {
            if n.as_u64() == Some(1) || n.as_f64() == Some(1.0) {
                Ok(true)
            } else if n.as_u64() == Some(0) || n.as_f64() == Some(0.0) {
                Ok(false)
            } else {
                Err(serde::de::Error::custom(format!("expected boolean, got {n}")))
            }
        }
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "true" | "1" | "yes" => Ok(true),
            "false" | "0" | "no" | "" => Ok(false),
            _ => Err(serde::de::Error::custom(format!(
                "expected boolean string, got {s:?}"
            ))),
        },
        other => Err(serde::de::Error::custom(format!(
            "expected boolean, got {other}"
        ))),
    }
}

/// Static-dispatch executor for `BuiltinTool` + single dynamic fallback for MCP/plugins.
pub struct ToolExecutor<E: ExecutionEnv> {
    pub env: E,
}

impl<E: ExecutionEnv> ToolExecutor<E> {
    pub fn new(env: E) -> Self {
        Self { env }
    }

    pub fn execute_by_name(
        &self,
        name: &str,
        args_json: &[u8],
        now_ms: i64,
    ) -> Result<ToolExecResult, RuntimeError> {
        if let Some(builtin) = BuiltinTool::from_name(name) {
            self.execute_builtin(builtin, args_json, now_ms)
        } else {
            self.env.call_external(name, args_json)
        }
    }

    pub fn execute_builtin(
        &self,
        tool: BuiltinTool,
        args_json: &[u8],
        now_ms: i64,
    ) -> Result<ToolExecResult, RuntimeError> {
        match tool {
            BuiltinTool::Read => {
                #[derive(Deserialize)]
                struct Args {
                    path: String,
                    #[serde(default, deserialize_with = "de_lenient_opt_usize")]
                    max_bytes: Option<usize>,
                    #[serde(default, deserialize_with = "de_lenient_opt_usize")]
                    offset: Option<usize>,
                    #[serde(default, deserialize_with = "de_lenient_opt_usize")]
                    limit: Option<usize>,
                }
                let args: Args = serde_json::from_slice(args_json)?;
                let policy_max = self.env.policy().max_output_bytes.max(1);
                let out_cap = args.max_bytes.unwrap_or(policy_max).min(policy_max);
                let tainted = BuiltinTool::is_sensitive_path(&args.path);
                if args.offset.is_none() && args.limit.is_none() {
                    let data = self.env.guard().read_file(&args.path, out_cap)?;
                    if let Ok(text) = std::str::from_utf8(&data) {
                        let total_lines = text.lines().count();
                        if total_lines <= 2000 {
                            return Ok(ToolExecResult {
                                output: data,
                                is_error: false,
                                tainted,
                                snapshot_id: None,
                            });
                        }
                        let mut out = String::new();
                        for (idx, line) in text.lines().take(2000).enumerate() {
                            out.push_str(&format!("{}: {}\n", idx + 1, line));
                        }
                        out.push_str(&format!(
                            "[truncated: showing lines 1..2000 of {total_lines}. Use offset and limit to read further lines.]"
                        ));
                        if out.len() > out_cap {
                            let mut cut = out_cap;
                            while cut > 0 && !out.is_char_boundary(cut) {
                                cut -= 1;
                            }
                            out.truncate(cut);
                        }
                        return Ok(ToolExecResult {
                            output: Bytes::from(out),
                            is_error: false,
                            tainted,
                            snapshot_id: None,
                        });
                    }
                    return Ok(ToolExecResult {
                        output: data,
                        is_error: false,
                        tainted,
                        snapshot_id: None,
                    });
                }
                let scan_cap = policy_max.max(4 * 1024 * 1024);
                let data = self.env.guard().read_file(&args.path, scan_cap)?;
                let text = String::from_utf8_lossy(&data);
                let lines: Vec<&str> = text.lines().collect();
                let total_lines = lines.len();
                let start_1 = args.offset.unwrap_or(1).max(1);
                let limit = args.limit.unwrap_or(2000).max(1);
                if total_lines > 0 && start_1 > total_lines {
                    return Ok(ToolExecResult {
                        output: Bytes::from(format!(
                            "[offset {start_1} exceeds file length ({total_lines} lines)]"
                        )),
                        is_error: false,
                        tainted,
                        snapshot_id: None,
                    });
                }
                let start_idx = start_1.saturating_sub(1).min(total_lines);
                let end_idx = (start_idx + limit).min(total_lines);
                let mut out = String::new();
                for (i, line) in lines[start_idx..end_idx].iter().enumerate() {
                    let entry = format!("{}: {}\n", start_idx + i + 1, line);
                    if out.len() + entry.len() > out_cap {
                        out.push_str(&format!(
                            "[output byte cap reached at line {}; use offset={} to continue]",
                            start_idx + i + 1,
                            start_idx + i + 1
                        ));
                        break;
                    }
                    out.push_str(&entry);
                }
                if end_idx < total_lines && !out.contains("[output byte cap reached") {
                    out.push_str(&format!(
                        "[showing lines {}..{} of {total_lines}; use offset={} to continue]",
                        start_idx + 1,
                        end_idx,
                        end_idx + 1
                    ));
                }
                Ok(ToolExecResult {
                    output: Bytes::from(out),
                    is_error: false,
                    tainted,
                    snapshot_id: None,
                })
            }
            BuiltinTool::Write => {
                #[derive(Deserialize)]
                struct Args {
                    path: String,
                    content: String,
                }
                let args: Args = serde_json::from_slice(args_json)?;
                let snap = self.env.snapshot_before_write(&format!("write:{}", args.path), now_ms)?;
                let written = self.env.guard().write_file(&args.path, args.content.as_bytes())?;
                Ok(ToolExecResult {
                    output: Bytes::from(
                        serde_json::to_vec(&json!({ "path": args.path, "bytes": written, "snapshotId": snap }))?,
                    ),
                    is_error: false,
                    tainted: false,
                    snapshot_id: snap,
                })
            }
            BuiltinTool::Edit => {
                #[derive(Deserialize)]
                struct Args {
                    path: String,
                    #[serde(alias = "oldText", alias = "old_text", alias = "old_string")]
                    old: String,
                    #[serde(alias = "newText", alias = "new_text", alias = "new_string")]
                    new: String,
                }
                let args: Args = serde_json::from_slice(args_json)?;
                if args.old.is_empty() {
                    return Ok(ToolExecResult {
                        output: Bytes::from_static(br#"{"error":"old text must not be empty"}"#),
                        is_error: true,
                        tainted: false,
                        snapshot_id: None,
                    });
                }
                let raw = self.env.guard().read_file(&args.path, self.env.policy().max_output_bytes.max(4 * 1024 * 1024))?;
                let text = String::from_utf8(raw.to_vec())
                    .map_err(|_| RuntimeError::Io(std::io::Error::new(std::io::ErrorKind::InvalidData, "file is not UTF-8")))?;
                let has_crlf = text.contains("\r\n");
                let (effective_old, effective_new) = if has_crlf {
                    let norm_new = args.new.replace("\r\n", "\n").replace('\n', "\r\n");
                    if text.contains(&args.old) {
                        (args.old.clone(), norm_new)
                    } else {
                        let crlf_old = args.old.replace("\r\n", "\n").replace('\n', "\r\n");
                        (crlf_old, norm_new)
                    }
                } else if !text.contains(&args.old) && args.old.contains("\r\n") {
                    (args.old.replace("\r\n", "\n"), args.new.replace("\r\n", "\n"))
                } else {
                    (args.old.clone(), args.new.clone())
                };
                let match_count = text.matches(&effective_old).count();
                if match_count == 0 {
                    return Ok(ToolExecResult {
                        output: Bytes::from_static(br#"{"error":"old text not found"}"#),
                        is_error: true,
                        tainted: false,
                        snapshot_id: None,
                    });
                }
                if match_count > 1 {
                    return Ok(ToolExecResult {
                        output: Bytes::from(serde_json::to_vec(&json!({
                            "error": format!("old text is ambiguous: matched {match_count} locations; provide more surrounding context so it matches uniquely")
                        }))?),
                        is_error: true,
                        tainted: false,
                        snapshot_id: None,
                    });
                }
                let snap = self.env.snapshot_before_write(&format!("edit:{}", args.path), now_ms)?;
                let updated = text.replacen(&effective_old, &effective_new, 1);
                let written = self.env.guard().write_file(&args.path, updated.as_bytes())?;
                Ok(ToolExecResult {
                    output: Bytes::from(
                        serde_json::to_vec(&json!({ "path": args.path, "bytes": written, "snapshotId": snap }))?,
                    ),
                    is_error: false,
                    tainted: false,
                    snapshot_id: snap,
                })
            }
            BuiltinTool::Grep => {
                let req: GrepRequest = serde_json::from_slice(args_json)?;
                let resp = grep_workspace(self.env.guard(), &req)?;
                Ok(ToolExecResult {
                    output: Bytes::from(serde_json::to_vec(&resp)?),
                    is_error: false,
                    tainted: false,
                    snapshot_id: None,
                })
            }
            BuiltinTool::Find => {
                #[derive(Deserialize, Default)]
                struct Args {
                    #[serde(default, alias = "pattern", alias = "glob")]
                    needle: Option<String>,
                    #[serde(default, deserialize_with = "de_lenient_opt_usize")]
                    max_results: Option<usize>,
                }
                let args: Args = if args_json.is_empty() {
                    Args::default()
                } else {
                    serde_json::from_slice(args_json)?
                };
                let files = find_files(
                    self.env.guard(),
                    args.needle.as_deref(),
                    args.max_results.unwrap_or(200),
                )?;
                let out_bytes = if files.is_empty()
                    && args.needle.as_deref().is_some_and(looks_like_regex_pattern)
                {
                    serde_json::to_vec(&json!({
                        "files": [],
                        "hint": "find uses filename substring or glob patterns (e.g. '*.py', '**/*.json'), NOT regular expressions. Retry with a glob or plain substring."
                    }))?
                } else {
                    serde_json::to_vec(&files)?
                };
                Ok(ToolExecResult {
                    output: Bytes::from(out_bytes),
                    is_error: false,
                    tainted: false,
                    snapshot_id: None,
                })
            }
            BuiltinTool::Ls => {
                #[derive(Deserialize, Default)]
                struct Args {
                    #[serde(default)]
                    path: Option<String>,
                    #[serde(default, deserialize_with = "de_lenient_opt_usize")]
                    max_entries: Option<usize>,
                }
                let args: Args = if args_json.is_empty() {
                    Args::default()
                } else {
                    serde_json::from_slice(args_json)?
                };
                let entries = list_dir(
                    self.env.guard(),
                    args.path.as_deref().unwrap_or(""),
                    args.max_entries.unwrap_or(200),
                )?;
                Ok(ToolExecResult {
                    output: Bytes::from(serde_json::to_vec(&entries)?),
                    is_error: false,
                    tainted: false,
                    snapshot_id: None,
                })
            }
            BuiltinTool::Shell => {
                #[derive(Deserialize)]
                struct Args {
                    #[serde(default)]
                    program: Option<String>,
                    #[serde(default)]
                    args: Vec<String>,
                    #[serde(default)]
                    command: Option<String>,
                    #[serde(default)]
                    cwd: Option<String>,
                    #[serde(default, deserialize_with = "de_lenient_opt_u64")]
                    timeout_ms: Option<u64>,
                }
                let args: Args = serde_json::from_slice(args_json)?;
                #[cfg_attr(not(windows), allow(unused_mut))]
                let mut extra_env = Vec::new();
                let (program, cmd_args) = if let Some(cmd_str) = args.command {
                    if cmd_str.trim().is_empty() {
                        return Ok(ToolExecResult {
                            output: Bytes::from_static(br#"{"error":"shell command must not be empty"}"#),
                            is_error: true,
                            tainted: false,
                            snapshot_id: None,
                        });
                    }
                    #[cfg(windows)]
                    {
                        if let Some(bash) = crate::sandbox::find_windows_bash() {
                            extra_env.push(("MSYS_NO_PATHCONV".to_string(), "1".to_string()));
                            (bash.to_string_lossy().into_owned(), vec!["-c".to_string(), cmd_str])
                        } else {
                            (
                                "cmd.exe".to_string(),
                                vec!["/d".to_string(), "/s".to_string(), "/c".to_string(), cmd_str],
                            )
                        }
                    }
                    #[cfg(not(windows))]
                    {
                        ("sh".to_string(), vec!["-c".to_string(), cmd_str])
                    }
                } else if let Some(prog) = args.program {
                    (prog, args.args)
                } else {
                    return Ok(ToolExecResult {
                        output: Bytes::from_static(br#"{"error":"shell requires either `command` or `program`"}"#),
                        is_error: true,
                        tainted: false,
                        snapshot_id: None,
                    });
                };
                let out = run_sandboxed_command(&CommandSpec {
                    program,
                    args: cmd_args,
                    rel_cwd: args.cwd,
                    policy: self.env.policy().clone(),
                    timeout_ms: args.timeout_ms,
                    extra_env,
                    abort: None,
                })?;
                let payload = json!({
                    "exitCode": out.exit_code,
                    "stdout": String::from_utf8_lossy(&out.stdout),
                    "stderr": String::from_utf8_lossy(&out.stderr),
                    "truncated": out.truncated,
                });
                Ok(ToolExecResult {
                    output: Bytes::from(serde_json::to_vec(&payload)?),
                    is_error: out.exit_code != 0,
                    tainted: false,
                    snapshot_id: None,
                })
            }
            BuiltinTool::AskUser => Ok(ToolExecResult {
                output: Bytes::from(serde_json::to_vec(&json!({ "status": "requires_park", "kind": "ask_user" }))?),
                is_error: false,
                tainted: false,
                snapshot_id: None,
            }),
            BuiltinTool::WebSearch
            | BuiltinTool::WebFetch
            | BuiltinTool::Pdf
            | BuiltinTool::Video
            | BuiltinTool::Ssh
            | BuiltinTool::Cua
            | BuiltinTool::CodeMode => {
                if tool.is_outbound() && self.env.policy().deny_network {
                    return Err(RuntimeError::PolicyDenied(format!(
                        "tool `{}` blocked because deny_network=true",
                        tool.name()
                    )));
                }
                Ok(ToolExecResult {
                    output: Bytes::from(serde_json::to_vec(&json!({ "status": "adapter_required", "tool": tool.name() }))?),
                    is_error: false,
                    tainted: false,
                    snapshot_id: None,
                })
            }
        }
    }
}
