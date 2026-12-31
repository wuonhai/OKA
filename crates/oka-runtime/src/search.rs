use std::{
    fs,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
};

use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, SearcherBuilder, sinks::UTF8};
use ignore::{WalkBuilder, WalkState};
use serde::{Deserialize, Serialize};

use crate::{
    error::RuntimeError,
    sandbox::FsGuard,
    tools::{de_lenient_bool, de_lenient_usize},
};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrepRequest {
    pub pattern: String,
    #[serde(default, alias = "ignoreCase", deserialize_with = "de_lenient_bool")]
    pub case_insensitive: bool,
    #[serde(default, alias = "literal", deserialize_with = "de_lenient_bool")]
    pub fixed_strings: bool,
    #[serde(default, alias = "path")]
    pub rel_path: Option<String>,
    #[serde(default)]
    pub glob: Option<String>,
    #[serde(default = "default_max_matches", deserialize_with = "de_lenient_usize")]
    pub max_matches: usize,
    #[serde(default = "default_max_output_bytes", deserialize_with = "de_lenient_usize")]
    pub max_output_bytes: usize,
}

/// Segment-aware glob matcher supporting `*` (within a path segment), `?` (single
/// non-slash char), and `**` (zero or more path segments) against POSIX relative paths.
pub fn glob_matches(pattern: &str, rel_path: &str) -> bool {
    let raw_pat = pattern.trim().replace('\\', "/");
    let pat = raw_pat.strip_prefix("./").unwrap_or(&raw_pat);
    if pat.is_empty() || pat == "*" || pat == "**" || pat == "**/*" {
        return true;
    }
    let raw_path = rel_path.replace('\\', "/");
    let path = raw_path.strip_prefix("./").unwrap_or(&raw_path);
    if !pat.contains('/') {
        let fname = path.rsplit('/').next().unwrap_or(path);
        return seg_wildcard_match(pat, fname);
    }
    let pat_segs: Vec<&str> = pat.split('/').filter(|s| !s.is_empty()).collect();
    let path_segs: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    glob_segments_match(&pat_segs, &path_segs)
}

fn glob_segments_match(pat: &[&str], path: &[&str]) -> bool {
    let (m, n) = (pat.len(), path.len());
    // DP over path segments: dp[j] == whether pat[0..i] matches path[0..j]
    let mut dp = vec![false; n + 1];
    dp[0] = true;
    for &pseg in pat.iter().take(m) {
        let mut next = vec![false; n + 1];
        if pseg == "**" {
            // `**` matches 0 or more segments
            let mut seen = false;
            for j in 0..=n {
                if dp[j] {
                    seen = true;
                }
                next[j] = seen;
            }
        } else {
            for j in 1..=n {
                if dp[j - 1] && seg_wildcard_match(pseg, path[j - 1]) {
                    next[j] = true;
                }
            }
        }
        dp = next;
    }
    dp[n]
}

fn seg_wildcard_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_pi, mut star_ti) = (None, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi].eq_ignore_ascii_case(&t[ti])) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_pi = Some(pi);
            star_ti = ti;
            pi += 1;
        } else if let Some(sp) = star_pi {
            pi = sp + 1;
            star_ti += 1;
            ti = star_ti;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn default_max_matches() -> usize {
    200
}

fn default_max_output_bytes() -> usize {
    128 * 1024
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrepMatch {
    pub rel_path: String,
    pub line_number: u64,
    pub line_text: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrepResponse {
    pub matches: Vec<GrepMatch>,
    pub truncated: bool,
    pub files_searched: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirEntryInfo {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

struct LocalMatches {
    items: Vec<GrepMatch>,
    shared: Arc<Mutex<Vec<GrepMatch>>>,
}

impl Drop for LocalMatches {
    fn drop(&mut self) {
        if !self.items.is_empty() {
            self.shared
                .lock()
                .expect("grep matches lock")
                .append(&mut self.items);
        }
    }
}

/// Parallel in-process native Rust search (`ignore` + `grep-searcher` + `grep-regex`).
/// Respects `.gitignore`, skips binaries, and enforces match/byte limits with zero subprocess forks.
pub fn grep_workspace(guard: &FsGuard, req: &GrepRequest) -> Result<GrepResponse, RuntimeError> {
    let base = match req.rel_path.as_deref() {
        Some(rel) if !rel.is_empty() => guard.validate_path(rel, false)?,
        _ => guard.root().to_path_buf(),
    };

    let matcher = Arc::new(
        RegexMatcherBuilder::new()
            .case_insensitive(req.case_insensitive)
            .fixed_strings(req.fixed_strings)
            .build(&req.pattern)
            .map_err(|e| RuntimeError::Search(e.to_string()))?,
    );

    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4);
    let max_matches = req.max_matches.max(1);
    let max_bytes = req.max_output_bytes.max(1);

    let truncated = Arc::new(AtomicBool::new(false));
    let match_count = Arc::new(AtomicUsize::new(0));
    let out_bytes = Arc::new(AtomicUsize::new(0));
    let files_searched = Arc::new(AtomicUsize::new(0));
    let shared_matches = Arc::new(Mutex::new(Vec::<GrepMatch>::new()));
    let guard_arc = Arc::new(guard.clone());
    let glob_filter = Arc::new(req.glob.clone().filter(|g| !g.trim().is_empty()));

    WalkBuilder::new(&base)
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_exclude(true)
        .threads(threads)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(name.as_ref(), ".git" | "target" | "node_modules")
        })
        .build_parallel()
        .run(|| {
            let matcher = Arc::clone(&matcher);
            let truncated = Arc::clone(&truncated);
            let match_count = Arc::clone(&match_count);
            let out_bytes = Arc::clone(&out_bytes);
            let files_searched = Arc::clone(&files_searched);
            let guard = Arc::clone(&guard_arc);
            let glob_filter = Arc::clone(&glob_filter);
            let mut searcher = SearcherBuilder::new()
                .binary_detection(BinaryDetection::quit(0))
                .line_number(true)
                .build();
            let mut local = LocalMatches {
                items: Vec::new(),
                shared: Arc::clone(&shared_matches),
            };
            Box::new(move |item| {
                if truncated.load(Ordering::Relaxed) {
                    return WalkState::Quit;
                }
                let Ok(entry) = item else {
                    return WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    return WalkState::Continue;
                }
                let path = entry.path();
                let rel = path
                    .strip_prefix(guard.root())
                    .unwrap_or(path)
                    .to_string_lossy()
                    .replace('\\', "/");
                if guard.is_denied_rel(&rel) {
                    return WalkState::Continue;
                }
                if let Some(g) = glob_filter.as_deref() {
                    if !glob_matches(g, &rel) {
                        return WalkState::Continue;
                    }
                }
                files_searched.fetch_add(1, Ordering::Relaxed);

                let _ = searcher.search_path(
                    matcher.as_ref(),
                    path,
                    UTF8(|line_num, line| {
                        let text = line.trim_end_matches(['\r', '\n']);
                        let cost = rel.len() + text.len() + 16;
                        let prev_n = match_count.fetch_add(1, Ordering::Relaxed);
                        let prev_b = out_bytes.fetch_add(cost, Ordering::Relaxed);
                        if prev_n >= max_matches || prev_b + cost > max_bytes {
                            truncated.store(true, Ordering::Relaxed);
                            return Ok(false);
                        }
                        local.items.push(GrepMatch {
                            rel_path: rel.clone(),
                            line_number: line_num,
                            line_text: text.to_string(),
                        });
                        Ok(true)
                    }),
                );
                if truncated.load(Ordering::Relaxed) {
                    WalkState::Quit
                } else {
                    WalkState::Continue
                }
            })
        });

    let mut matches = Arc::try_unwrap(shared_matches)
        .expect("grep arc")
        .into_inner()
        .expect("grep mutex");
    matches.sort_by(|a, b| a.rel_path.cmp(&b.rel_path).then_with(|| a.line_number.cmp(&b.line_number)));
    matches.truncate(max_matches);

    let hint = if req.fixed_strings && matches.is_empty() && req.pattern.contains('\\') {
        Some(
            "literal=true matches backslashes verbatim; omit regex backslash escapes (e.g. use `[0]` instead of `\\[0\\]`) when literal=true."
                .to_string(),
        )
    } else {
        None
    };

    Ok(GrepResponse {
        matches,
        truncated: truncated.load(Ordering::Relaxed),
        files_searched: files_searched.load(Ordering::Relaxed),
        hint,
    })
}

pub fn find_files(
    guard: &FsGuard,
    needle: Option<&str>,
    max_results: usize,
) -> Result<Vec<String>, RuntimeError> {
    if max_results == 0 {
        return Ok(Vec::new());
    }
    let needle_lc = Arc::new(needle.map(|s| s.to_ascii_lowercase()));
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 8))
        .unwrap_or(4);
    let count = Arc::new(AtomicUsize::new(0));
    let shared = Arc::new(Mutex::new(Vec::<String>::new()));
    let guard_arc = Arc::new(guard.clone());

    WalkBuilder::new(guard.root())
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_exclude(true)
        .threads(threads)
        .filter_entry(|ent| {
            let name = ent.file_name().to_string_lossy();
            !matches!(name.as_ref(), ".git" | "target" | "node_modules")
        })
        .build_parallel()
        .run(|| {
            let needle_lc = Arc::clone(&needle_lc);
            let count = Arc::clone(&count);
            let shared = Arc::clone(&shared);
            let guard = Arc::clone(&guard_arc);
            Box::new(move |item| {
                if count.load(Ordering::Relaxed) >= max_results {
                    return WalkState::Quit;
                }
                let Ok(entry) = item else {
                    return WalkState::Continue;
                };
                if !entry.file_type().is_some_and(|ft| ft.is_file()) {
                    return WalkState::Continue;
                }
                let rel = entry
                    .path()
                    .strip_prefix(guard.root())
                    .unwrap_or(entry.path())
                    .to_string_lossy()
                    .replace('\\', "/");
                if guard.is_denied_rel(&rel) {
                    return WalkState::Continue;
                }
                if let Some(n) = needle_lc.as_deref() {
                    let matched = if n.contains('*') || n.contains('?') {
                        glob_matches(n, &rel)
                    } else {
                        rel.to_ascii_lowercase().contains(n)
                    };
                    if !matched {
                        return WalkState::Continue;
                    }
                }
                if count.fetch_add(1, Ordering::Relaxed) >= max_results {
                    return WalkState::Quit;
                }
                shared.lock().expect("find lock").push(rel);
                WalkState::Continue
            })
        });

    let mut results = Arc::try_unwrap(shared)
        .expect("find arc")
        .into_inner()
        .expect("find mutex");
    results.sort();
    results.truncate(max_results);
    Ok(results)
}

pub fn list_dir(
    guard: &FsGuard,
    rel: &str,
    max_entries: usize,
) -> Result<Vec<DirEntryInfo>, RuntimeError> {
    let dir = if rel.is_empty() || rel == "." {
        guard.root().to_path_buf()
    } else {
        guard.validate_path(rel, false)?
    };
    let mut out = Vec::new();
    for entry in fs::read_dir(dir)? {
        if out.len() >= max_entries {
            break;
        }
        let entry = entry?;
        let meta = entry.metadata()?;
        out.push(DirEntryInfo {
            name: entry.file_name().to_string_lossy().into_owned(),
            is_dir: meta.is_dir(),
            size: if meta.is_file() { meta.len() } else { 0 },
        });
    }
    out.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sandbox::RuntimeSandboxPolicy;
    use tempfile::tempdir;

    #[test]
    fn grep_literal_with_backslash_escapes_emits_hint() {
        let ws = tempdir().unwrap();
        fs::create_dir_all(ws.path().join("src")).unwrap();
        fs::write(
            ws.path().join("src/app.py"),
            b"a = price[0] # 42\nb = PRICE[0] # 99\n",
        )
        .unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let guard = FsGuard::from_policy(&policy).unwrap();

        // 1) fixed_strings=true with regex-escaped pattern `price\[0\]` returns 0 matches + hint
        let escaped_lit_req = GrepRequest {
            pattern: r"price\[0\]".to_string(),
            case_insensitive: true,
            fixed_strings: true,
            rel_path: None,
            glob: Some("*.py".to_string()),
            max_matches: 200,
            max_output_bytes: 128 * 1024,
        };
        let r1 = grep_workspace(&guard, &escaped_lit_req).unwrap();
        assert!(r1.matches.is_empty());
        assert!(r1.hint.is_some());
        let s1 = serde_json::to_string(&r1).unwrap();
        assert!(s1.contains("\"hint\""), "expected hint field in JSON: {s1}");

        // 2) fixed_strings=true with unescaped `price[0]` matches cleanly and omits hint
        let raw_lit_req = GrepRequest {
            pattern: "price[0]".to_string(),
            ..escaped_lit_req.clone()
        };
        let r2 = grep_workspace(&guard, &raw_lit_req).unwrap();
        assert_eq!(r2.matches.len(), 2);
        assert!(r2.hint.is_none());
        let s2 = serde_json::to_string(&r2).unwrap();
        assert!(!s2.contains("\"hint\""), "hint must be omitted when None: {s2}");

        // 3) fixed_strings=false with regex-escaped `price\[0\]` matches and omits hint
        let regex_req = GrepRequest {
            fixed_strings: false,
            ..escaped_lit_req
        };
        let r3 = grep_workspace(&guard, &regex_req).unwrap();
        assert_eq!(r3.matches.len(), 2);
        assert!(r3.hint.is_none());
    }
}
