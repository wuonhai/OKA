use std::{
    collections::VecDeque,
    io::Read,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    thread,
    time::{Duration, Instant},
};

use bytes::Bytes;
use serde::{Deserialize, Serialize};

use crate::error::RuntimeError;

pub const DEFAULT_MAX_OUTPUT_BYTES: usize = 256 * 1024;
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const DEFAULT_MAX_MEMORY_BYTES: usize = 512 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode {
    Off,
    WorkspaceWrite,
    Restricted,
    OciEphemeral,
    OciSticky,
}

impl SandboxMode {
    pub fn from_backend_str(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "off" | "none" => Self::Off,
            "restricted" | "strict" => Self::Restricted,
            "oci" | "oci_ephemeral" | "docker" | "ephemeral" => Self::OciEphemeral,
            "oci_sticky" | "sticky" => Self::OciSticky,
            _ => Self::WorkspaceWrite,
        }
    }

    pub fn as_backend_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::WorkspaceWrite => "workspace_write",
            Self::Restricted => "restricted",
            Self::OciEphemeral => "oci_ephemeral",
            Self::OciSticky => "oci_sticky",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeSandboxPolicy {
    pub mode: SandboxMode,
    pub workspace_root: PathBuf,
    pub deny_network: bool,
    pub auto_snapshot_before_write: bool,
    pub max_output_bytes: usize,
    pub default_timeout_ms: u64,
    pub max_memory_bytes: usize,
    pub denied_rel_prefixes: Vec<String>,
    pub approval_mode: String,
}

impl RuntimeSandboxPolicy {
    pub fn workspace_write(root: PathBuf) -> Self {
        Self {
            mode: SandboxMode::WorkspaceWrite,
            workspace_root: root,
            deny_network: true,
            auto_snapshot_before_write: true,
            max_output_bytes: DEFAULT_MAX_OUTPUT_BYTES,
            default_timeout_ms: DEFAULT_TIMEOUT_MS,
            max_memory_bytes: DEFAULT_MAX_MEMORY_BYTES,
            denied_rel_prefixes: vec![".git/hooks".into(), ".oka/vault".into()],
            approval_mode: "ask_unsafe".into(),
        }
    }

    pub fn from_protocol(root: PathBuf, p: &oka_protocol::SandboxPolicy) -> Self {
        let mut out = Self::workspace_write(root);
        out.mode = SandboxMode::from_backend_str(&p.backend);
        out.deny_network = p.deny_network;
        out.auto_snapshot_before_write = p.auto_snapshot_before_write;
        out.approval_mode = p.approval_mode.clone();
        out
    }

    pub fn to_protocol(&self) -> oka_protocol::SandboxPolicy {
        oka_protocol::SandboxPolicy {
            backend: self.mode.as_backend_str().into(),
            deny_network: self.deny_network,
            auto_snapshot_before_write: self.auto_snapshot_before_write,
            approval_mode: self.approval_mode.clone(),
        }
    }
}

/// Normalizes a path returned by `canonicalize` on Windows so prefix comparisons
/// match consistently without `\\?\` mismatches.
pub(crate) fn canonical_clean(path: &Path) -> Result<PathBuf, RuntimeError> {
    let c = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        let s = c.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(stripped));
        }
    }
    Ok(c)
}

/// Strict workspace filesystem guard blocking `..` escapes, absolute escapes,
/// symlink escapes, NUL bytes, and denied relative prefixes.
#[derive(Debug, Clone)]
pub struct FsGuard {
    canonical_root: PathBuf,
    denied_rel_prefixes: Vec<String>,
}

impl FsGuard {
    pub fn new(workspace_root: &Path, denied_rel_prefixes: Vec<String>) -> Result<Self, RuntimeError> {
        let canonical_root = canonical_clean(workspace_root)?;
        let normalized = denied_rel_prefixes
            .into_iter()
            .map(|p| p.replace('\\', "/").trim_matches('/').to_ascii_lowercase())
            .filter(|p| !p.is_empty())
            .collect();
        Ok(Self {
            canonical_root,
            denied_rel_prefixes: normalized,
        })
    }

    pub fn from_policy(policy: &RuntimeSandboxPolicy) -> Result<Self, RuntimeError> {
        Self::new(&policy.workspace_root, policy.denied_rel_prefixes.clone())
    }

    #[inline]
    pub fn root(&self) -> &Path {
        &self.canonical_root
    }

    pub fn is_denied_rel(&self, rel: &str) -> bool {
        let norm = rel.replace('\\', "/").trim_start_matches("./").trim_matches('/').to_ascii_lowercase();
        self.denied_rel_prefixes.iter().any(|pref| {
            norm == *pref
                || (norm.len() > pref.len()
                    && norm.starts_with(pref.as_str())
                    && norm.as_bytes()[pref.len()] == b'/')
        })
    }

    /// Validates a relative (or workspace-contained absolute) path and returns a
    /// canonicalized path guaranteed to reside inside `self.canonical_root`.
    pub fn validate_path(&self, raw: &str, _for_write: bool) -> Result<PathBuf, RuntimeError> {
        if raw.is_empty() || raw.contains('\0') {
            return Err(RuntimeError::PathEscape(format!("invalid path: `{raw}`")));
        }
        let input_path = Path::new(raw);
        let candidate = if input_path.is_absolute() {
            // Strip \\?\ if present on Windows before checking prefix.
            #[cfg(windows)]
            let cleaned_input = {
                let s = input_path.to_string_lossy();
                if let Some(stripped) = s.strip_prefix(r"\\?\") {
                    PathBuf::from(stripped)
                } else {
                    input_path.to_path_buf()
                }
            };
            #[cfg(not(windows))]
            let cleaned_input = input_path.to_path_buf();

            if !cleaned_input.starts_with(&self.canonical_root) {
                return Err(RuntimeError::PathEscape(format!(
                    "absolute path outside workspace: `{raw}`"
                )));
            }
            cleaned_input
        } else {
            // Reject parent traversal that would climb out of root before filesystem checks.
            let mut depth: isize = 0;
            for comp in input_path.components() {
                match comp {
                    Component::Normal(_) => depth += 1,
                    Component::CurDir => {}
                    Component::ParentDir => {
                        depth -= 1;
                        if depth < 0 {
                            return Err(RuntimeError::PathEscape(format!(
                                "traversal outside workspace: `{raw}`"
                            )));
                        }
                    }
                    Component::RootDir | Component::Prefix(_) => {
                        return Err(RuntimeError::PathEscape(format!(
                            "unexpected root/prefix component in `{raw}`"
                        )));
                    }
                }
            }
            self.canonical_root.join(input_path)
        };

        // Walk upward to the deepest existing ancestor to catch symlink escapes even for new files.
        let mut probe = candidate.as_path();
        let mut tail: Vec<std::ffi::OsString> = Vec::new();
        while !probe.exists() && probe.symlink_metadata().is_err() {
            let Some(name) = probe.file_name() else {
                return Err(RuntimeError::PathEscape(format!("cannot resolve `{raw}`")));
            };
            tail.push(name.to_os_string());
            let Some(parent) = probe.parent() else {
                return Err(RuntimeError::PathEscape(format!("cannot resolve parent of `{raw}`")));
            };
            probe = parent;
        }

        let resolved_base = canonical_clean(probe)?;
        if !resolved_base.starts_with(&self.canonical_root) {
            return Err(RuntimeError::PathEscape(format!(
                "symlink escape outside workspace: `{raw}`"
            )));
        }

        let mut resolved = resolved_base;
        for part in tail.into_iter().rev() {
            resolved.push(part);
        }

        // Re-check relative form against denied prefixes.
        let rel = resolved
            .strip_prefix(&self.canonical_root)
            .map_err(|_| RuntimeError::PathEscape(format!("path escaped workspace: `{raw}`")))?;
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if self.is_denied_rel(&rel_str) {
            return Err(RuntimeError::PolicyDenied(format!(
                "access to `{rel_str}` is denied by sandbox policy"
            )));
        }
        Ok(resolved)
    }

    /// Opens a validated workspace file for incremental reading.
    /// On Windows, opens with `FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE`
    /// so concurrent renames or replacements at the original path allow continuing
    /// to read from the original open file handle cleanly.
    pub fn open_read_file(&self, rel: &str) -> Result<std::fs::File, RuntimeError> {
        let path = self.validate_path(rel, false)?;
        let mut opts = std::fs::OpenOptions::new();
        opts.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) | FILE_SHARE_DELETE (4) = 7
            opts.share_mode(0x1 | 0x2 | 0x4);
        }
        let file = opts.open(&path)?;
        let meta = file.metadata()?;
        if meta.is_dir() {
            return Err(RuntimeError::Io(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "path is a directory",
            )));
        }
        Ok(file)
    }

    pub fn read_file(&self, rel: &str, max_bytes: usize) -> Result<Bytes, RuntimeError> {
        let file = self.open_read_file(rel)?;
        let meta = file.metadata()?;
        let cap = (meta.len() as usize).min(max_bytes);
        let mut buf = Vec::with_capacity(cap);
        let mut limited = file.take(max_bytes as u64);
        limited.read_to_end(&mut buf)?;
        Ok(Bytes::from(buf))
    }

    /// Atomically writes `data` via a sibling temp file + rename inside workspace root.
    pub fn write_file(&self, rel: &str, data: &[u8]) -> Result<usize, RuntimeError> {
        let target = self.validate_path(rel, true)?;
        let parent = target.parent().ok_or_else(|| {
            RuntimeError::PathEscape(format!("no parent directory for `{rel}`"))
        })?;
        if !parent.exists() {
            std::fs::create_dir_all(parent)?;
        }
        let tmp_name = format!(
            ".{}.oka-tmp-{}",
            target
                .file_name()
                .map(|s| s.to_string_lossy())
                .unwrap_or_default(),
            oka_store::new_uuid_v7_bytes()
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
        let tmp_path = parent.join(tmp_name);
        if let Err(err) = std::fs::write(&tmp_path, data) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(RuntimeError::Io(err));
        }
        if let Err(err) = std::fs::rename(&tmp_path, &target) {
            // On Windows, rename over an existing file might fail on older paths; try removing first only on error.
            let _ = std::fs::remove_file(&target);
            if let Err(err2) = std::fs::rename(&tmp_path, &target) {
                let _ = std::fs::remove_file(&tmp_path);
                let _ = err;
                return Err(RuntimeError::Io(err2));
            }
        }
        Ok(data.len())
    }
}

const SAFE_ENV_KEYS: &[&str] = &[
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "LANG",
    "LC_ALL",
    "TERM",
    "SHELL",
    "USER",
    "USERNAME",
    "MSYS_NO_PATHCONV",
];

const SECRET_PREFIXES: &[&str] = &[
    "AWS_",
    "OPENAI_",
    "ANTHROPIC_",
    "DEEPSEEK_",
    "GEMINI_",
    "AZURE_OPENAI_",
    "GOOGLE_API_",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITLAB_TOKEN",
    "OKA_VAULT",
    "DATABASE_URL",
];

const SECRET_SUFFIXES: &[&str] = &[
    "_KEY",
    "_API_KEY",
    "_SECRET",
    "_TOKEN",
    "_PASSWORD",
    "_PASSWD",
    "_CREDENTIAL",
    "_CREDENTIALS",
];

/// Strips credentials/secrets from environment variables before spawning child processes.
pub fn sanitize_env(
    vars: impl IntoIterator<Item = (String, String)>,
    mode: SandboxMode,
) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for (k, v) in vars {
        let upper = k.to_ascii_uppercase();
        if mode == SandboxMode::Off {
            out.push((k, v));
            continue;
        }
        let is_secret = SECRET_PREFIXES.iter().any(|p| upper.starts_with(p))
            || SECRET_SUFFIXES.iter().any(|s| upper.ends_with(s));
        if is_secret {
            continue;
        }
        if mode == SandboxMode::Restricted {
            if !SAFE_ENV_KEYS.iter().any(|s| *s == upper) {
                continue;
            }
        }
        out.push((k, v));
    }
    out
}

#[derive(Debug, Clone)]
pub struct CommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub rel_cwd: Option<String>,
    pub policy: RuntimeSandboxPolicy,
    pub timeout_ms: Option<u64>,
    pub extra_env: Vec<(String, String)>,
    pub abort: Option<Arc<AtomicBool>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub exit_code: i32,
    pub stdout: Bytes,
    pub stderr: Bytes,
    pub truncated: bool,
    pub stdout_truncated_bytes: usize,
    pub stderr_truncated_bytes: usize,
}

#[cfg(windows)]
struct JobObjectGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(windows)]
impl JobObjectGuard {
    fn create_kill_on_close() -> Option<Self> {
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let handle = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if handle.is_null() {
                return None;
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const std::ffi::c_void,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                windows_sys::Win32::Foundation::CloseHandle(handle);
                return None;
            }
            Some(Self(handle))
        }
    }

    fn assign_process(&self, child: &std::process::Child) {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
            let _ = AssignProcessToJobObject(self.0, proc_handle);
        }
    }
}

#[cfg(windows)]
impl Drop for JobObjectGuard {
    fn drop(&mut self) {
        unsafe {
            windows_sys::Win32::Foundation::CloseHandle(self.0);
        }
    }
}

/// Locates Git Bash on Windows while explicitly avoiding WSL's `System32\bash.exe`.
#[cfg(windows)]
pub fn find_windows_bash() -> Option<PathBuf> {
    if let Some(custom) = std::env::var_os("OKA_BASH_PATH") {
        let p = PathBuf::from(custom);
        if p.is_file() {
            return Some(p);
        }
    }
    const CANDIDATES: &[&str] = &[
        r"C:\Program Files\Git\bin\bash.exe",
        r"C:\Program Files\Git\usr\bin\bash.exe",
        r"C:\Program Files (x86)\Git\bin\bash.exe",
        r"C:\Program Files (x86)\Git\usr\bin\bash.exe",
    ];
    for c in CANDIDATES {
        let p = PathBuf::from(c);
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

#[cfg(windows)]
fn is_windows_cmd_exe(program: &str) -> bool {
    let fname = Path::new(program)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(program);
    fname.eq_ignore_ascii_case("cmd.exe") || fname.eq_ignore_ascii_case("cmd")
}

/// Runs a command under workspace cwd validation, sanitized env, timeout enforcement,
/// bounded output capture, and Windows JobObject kill-on-close process-tree isolation.
pub fn run_sandboxed_command(spec: &CommandSpec) -> Result<CommandOutput, RuntimeError> {
    let guard = FsGuard::from_policy(&spec.policy)?;
    let cwd = match spec.rel_cwd.as_deref() {
        Some(rel) if !rel.is_empty() => guard.validate_path(rel, false)?,
        _ => guard.root().to_path_buf(),
    };
    let timeout_ms = spec.timeout_ms.unwrap_or(spec.policy.default_timeout_ms);
    let max_bytes = spec.policy.max_output_bytes.max(1);

    let mut env = sanitize_env(std::env::vars(), spec.policy.mode);
    env.extend(sanitize_env(spec.extra_env.clone(), spec.policy.mode));

    let mut cmd = Command::new(&spec.program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if is_windows_cmd_exe(&spec.program)
            && spec.args.len() >= 2
            && spec.args[spec.args.len() - 2].eq_ignore_ascii_case("/c")
        {
            let flags = &spec.args[..spec.args.len() - 2];
            let has_s = flags.iter().any(|f| f.eq_ignore_ascii_case("/s"));
            cmd.args(flags);
            if !has_s {
                cmd.arg("/s");
            }
            cmd.arg("/c");
            // `cmd.exe /s /c "..."` strips only the outermost quotes and executes the
            // inner command verbatim; using `raw_arg` avoids MSVCRT `\"` escaping which
            // `cmd.exe` does not unescape.
            let raw_cmd = &spec.args[spec.args.len() - 1];
            cmd.raw_arg(format!("\"{raw_cmd}\""));
        } else {
            cmd.args(&spec.args);
        }
    }
    #[cfg(not(windows))]
    {
        cmd.args(&spec.args);
    }
    cmd.current_dir(&cwd)
        .env_clear()
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| RuntimeError::Sandbox(e.to_string()))?;

    #[cfg(windows)]
    let _job = JobObjectGuard::create_kill_on_close().inspect(|j| j.assign_process(&child));

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_reader = thread::spawn(move || read_bounded(stdout_pipe, max_bytes));
    let err_reader = thread::spawn(move || read_bounded(stderr_pipe, max_bytes));

    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let status = loop {
        if spec.abort.as_ref().is_some_and(|a| a.load(Ordering::Relaxed)) {
            let _ = child.kill();
            let _ = child.wait();
            #[cfg(windows)]
            drop(_job);
            let _ = out_reader.join();
            let _ = err_reader.join();
            return Err(RuntimeError::Aborted);
        }
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    #[cfg(windows)]
                    drop(_job);
                    let _ = out_reader.join();
                    let _ = err_reader.join();
                    return Err(RuntimeError::Timeout(timeout_ms));
                }
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = out_reader.join();
                let _ = err_reader.join();
                return Err(RuntimeError::Sandbox(e.to_string()));
            }
        }
    };

    let (stdout, stdout_truncated_bytes) = out_reader.join().unwrap_or_default();
    let (stderr, stderr_truncated_bytes) = err_reader.join().unwrap_or_default();

    Ok(CommandOutput {
        exit_code: status.code().unwrap_or(-1),
        stdout: Bytes::from(stdout),
        stderr: Bytes::from(stderr),
        truncated: stdout_truncated_bytes > 0 || stderr_truncated_bytes > 0,
        stdout_truncated_bytes,
        stderr_truncated_bytes,
    })
}

fn read_bounded<R: Read>(pipe: Option<R>, max_bytes: usize) -> (Vec<u8>, usize) {
    let Some(mut reader) = pipe else {
        return (Vec::new(), 0);
    };
    let mut tail = VecDeque::with_capacity(max_bytes.min(8192));
    let mut tmp = [0u8; 4096];
    let mut skipped = 0usize;
    loop {
        match reader.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                let chunk = &tmp[..n];
                if chunk.len() >= max_bytes {
                    skipped += tail.len() + (chunk.len() - max_bytes);
                    tail.clear();
                    tail.extend(&chunk[chunk.len() - max_bytes..]);
                } else {
                    let excess = (tail.len() + chunk.len()).saturating_sub(max_bytes);
                    if excess > 0 {
                        tail.drain(..excess);
                        skipped += excess;
                    }
                    tail.extend(chunk);
                }
            }
            Err(_) => break,
        }
    }
    (tail.into(), skipped)
}

/// Builds deterministic `docker` CLI argv for OCI ephemeral or sticky sandbox execution.
pub fn build_oci_command(
    spec: &CommandSpec,
    image: &str,
    sticky_container: Option<&str>,
) -> Vec<String> {
    let mut argv = Vec::new();
    if let Some(container) = sticky_container {
        argv.push("exec".into());
        for (k, v) in sanitize_env(spec.extra_env.clone(), SandboxMode::Restricted) {
            argv.push("-e".into());
            argv.push(format!("{k}={v}"));
        }
        argv.push("-w".into());
        let wd = match spec.rel_cwd.as_deref() {
            Some(rel) if !rel.is_empty() => format!("/workspace/{}", rel.trim_matches('/')),
            _ => "/workspace".into(),
        };
        argv.push(wd);
        argv.push(container.into());
    } else {
        argv.push("run".into());
        argv.push("--rm".into());
        if spec.policy.deny_network {
            argv.push("--network=none".into());
        }
        let mem_mb = (spec.policy.max_memory_bytes / (1024 * 1024)).max(64);
        argv.push(format!("--memory={mem_mb}m"));
        argv.push("--pids-limit=256".into());
        argv.push("-v".into());
        argv.push(format!("{}:/workspace:rw", spec.policy.workspace_root.display()));
        argv.push("-w".into());
        let wd = match spec.rel_cwd.as_deref() {
            Some(rel) if !rel.is_empty() => format!("/workspace/{}", rel.trim_matches('/')),
            _ => "/workspace".into(),
        };
        argv.push(wd);
        for (k, v) in sanitize_env(spec.extra_env.clone(), SandboxMode::Restricted) {
            argv.push("-e".into());
            argv.push(format!("{k}={v}"));
        }
        argv.push(image.into());
    }
    argv.push(spec.program.clone());
    argv.extend(spec.args.clone());
    argv
}
