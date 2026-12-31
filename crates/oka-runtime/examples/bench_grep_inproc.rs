//! Stage A Release Benchmark: `bench_grep_inproc`
//! Measures in-process `ignore` + `grep-searcher` over a 1,000-file workspace (~4 MB)
//! vs external subprocess spawn overhead baseline.

use std::{fs, process::Command, time::Instant};

use oka_runtime::{grep_workspace, FsGuard, GrepRequest, RuntimeSandboxPolicy};
use tempfile::tempdir;

fn main() {
    let ws = tempdir().unwrap();
    let file_count = 1_000usize;
    let body = "fn helper_work(x: usize) -> usize { x + 1 }\n".repeat(90);

    for i in 0..file_count {
        let sub = ws.path().join(format!("mod_{:02}", i / 50));
        let _ = fs::create_dir_all(&sub);
        let extra = if i % 50 == 7 {
            "pub const NEEDLE_TARGET_TOKEN: &str = \"oka\";\n"
        } else {
            ""
        };
        fs::write(sub.join(format!("f_{i:04}.rs")), format!("{body}{extra}")).unwrap();
    }

    let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
    let guard = FsGuard::from_policy(&policy).unwrap();
    let req = GrepRequest {
        pattern: "NEEDLE_TARGET_TOKEN".into(),
        case_insensitive: false,
        fixed_strings: true,
        rel_path: None,
        glob: None,
        max_matches: 100,
        max_output_bytes: 64 * 1024,
    };

    // Cold in-process search.
    let cold_start = Instant::now();
    let cold_resp = grep_workspace(&guard, &req).unwrap();
    let cold_ms = cold_start.elapsed().as_secs_f64() * 1000.0;

    // Warm in-process average over 20 iterations.
    let iters = 20usize;
    let warm_start = Instant::now();
    let mut total_matches = 0usize;
    for _ in 0..iters {
        let r = grep_workspace(&guard, &req).unwrap();
        total_matches += r.matches.len();
    }
    let warm_avg_ms = (warm_start.elapsed().as_secs_f64() * 1000.0) / iters as f64;

    // Subprocess spawn baseline (findstr / grep or cmd echo).
    let sub_iters = 10usize;
    let sub_start = Instant::now();
    for _ in 0..sub_iters {
        #[cfg(windows)]
        let _ = Command::new("cmd.exe").args(["/d", "/c", "echo ok"]).output().unwrap();
        #[cfg(not(windows))]
        let _ = Command::new("sh").args(["-c", "echo ok"]).output().unwrap();
    }
    let sub_spawn_avg_ms = (sub_start.elapsed().as_secs_f64() * 1000.0) / sub_iters as f64;

    println!("=== bench_grep_inproc (release, {file_count} files) ===");
    println!("cold in-proc grep     : {cold_ms:7.2} ms (files={}, matches={})", cold_resp.files_searched, cold_resp.matches.len());
    println!("warm in-proc avg ({iters}): {warm_avg_ms:7.2} ms (total_matches={total_matches})");
    println!("bare subprocess spawn : {sub_spawn_avg_ms:7.2} ms (no search at all!)");
}
