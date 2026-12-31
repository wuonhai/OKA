use std::{
    fs,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use tempfile::tempdir;

fn build_kill_worker() -> PathBuf {
    let out = Command::new(env!("CARGO"))
        .args([
            "build",
            "-p",
            "oka-durable",
            "--example",
            "kill_worker",
            "--message-format=json",
        ])
        .output()
        .expect("build kill_worker");
    assert!(
        out.status.success(),
        "failed to build kill_worker: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(line) {
            if v.get("target")
                .and_then(|t| t.get("name"))
                .and_then(|n| n.as_str())
                == Some("kill_worker")
            {
                if let Some(exe) = v.get("executable").and_then(|e| e.as_str()) {
                    return PathBuf::from(exe);
                }
            }
        }
    }
    panic!("could not locate kill_worker executable in cargo JSON output");
}

fn spawn_wait_ready_and_kill(bin: &Path, dir: &Path, phase: &str, expected: &str) {
    let mut child = Command::new(bin)
        .arg(dir)
        .arg(phase)
        .stdout(Stdio::piped())
        .spawn()
        .unwrap_or_else(|e| panic!("failed to spawn {}: {e}", bin.display()));
    let stdout = child.stdout.take().expect("stdout");
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    reader.read_line(&mut line).expect("read ready line");
    assert_eq!(line.trim(), expected);
    // Hard OS kill: TerminateProcess on Windows / SIGKILL on Unix.
    child.kill().expect("kill child");
    let _ = child.wait();
}

#[test]
fn real_multiprocess_kill_preserves_exact_once_and_needs_review() {
    let dir = tempdir().unwrap();
    let bin = build_kill_worker();

    spawn_wait_ready_and_kill(&bin, dir.path(), "phase1_park", "READY:phase1_park");
    spawn_wait_ready_and_kill(
        &bin,
        dir.path(),
        "phase2_approve_and_crash_unsafe",
        "READY:phase2_crash",
    );

    let out = Command::new(&bin)
        .arg(dir.path())
        .arg("phase3_recover_and_finish")
        .output()
        .expect("run phase3");
    assert!(
        out.status.success(),
        "phase3 failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "DONE:phase3");

    let log = fs::read_to_string(dir.path().join("effects.log")).unwrap();
    let effects: Vec<&str> = log.lines().collect();
    // Exact-once proof across 3 real OS processes and 2 hard kills!
    assert_eq!(effects, vec!["p", "a", "w_intent"]);
}
