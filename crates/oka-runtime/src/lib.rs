//! `oka-runtime` — Isolated workspace execution environment, static-dispatch
//! `BuiltinTool` executor, in-process `grep-searcher` + `ignore`, SIMD `blake3`
//! incremental snapshots, OS/OCI sandboxing, and real `rquickjs` Durable Code Mode.

pub mod codemode;
pub mod error;
pub mod sandbox;
pub mod search;
pub mod snapshot;
pub mod tools;
pub mod watch;

pub use codemode::*;
pub use error::*;
pub use sandbox::*;
pub use search::*;
pub use snapshot::*;
pub use tools::*;
pub use watch::*;

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use oka_durable::ReplayPolicy;
    use oka_store::ShortName;
    use rustc_hash::FxHashMap;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn fs_guard_blocks_traversal_and_denied_prefixes() {
        let dir = tempdir().unwrap();
        let policy = RuntimeSandboxPolicy::workspace_write(dir.path().to_path_buf());
        let guard = FsGuard::from_policy(&policy).unwrap();

        assert!(guard.validate_path("../outside.txt", false).is_err());
        assert!(guard.validate_path("a/../../outside.txt", true).is_err());
        assert!(guard.validate_path("bad\0name", false).is_err());
        assert!(guard.validate_path("", false).is_err());
        assert!(matches!(
            guard.validate_path(".git/hooks/pre-commit", true),
            Err(RuntimeError::PolicyDenied(_))
        ));
        assert!(matches!(
            guard.validate_path(".oka/vault/keys.bin", false),
            Err(RuntimeError::PolicyDenied(_))
        ));

        let ok = guard.write_file("sub/hello.txt", b"world").unwrap();
        assert_eq!(ok, 5);
        assert_eq!(guard.read_file("sub/hello.txt", 1024).unwrap().as_ref(), b"world");
    }

    #[test]
    fn sanitize_env_strips_secrets_keeps_baseline() {
        let input = vec![
            ("PATH".to_string(), "/usr/bin".to_string()),
            ("OPENAI_API_KEY".to_string(), "sk-secret".to_string()),
            ("AWS_SECRET_ACCESS_KEY".to_string(), "aws-secret".to_string()),
            ("GITHUB_TOKEN".to_string(), "ghp_123".to_string()),
            ("CUSTOM_PASSWORD".to_string(), "pw".to_string()),
            ("CUSTOM_APP_MODE".to_string(), "ok".to_string()),
        ];

        let ws = sanitize_env(input.clone(), SandboxMode::WorkspaceWrite);
        assert!(ws.iter().any(|(k, _)| k == "PATH"));
        assert!(ws.iter().any(|(k, _)| k == "CUSTOM_APP_MODE"));
        assert!(!ws.iter().any(|(k, _)| k.contains("OPENAI") || k.contains("AWS") || k.contains("TOKEN") || k.contains("PASSWORD")));

        let restricted = sanitize_env(input, SandboxMode::Restricted);
        assert!(restricted.iter().any(|(k, _)| k == "PATH"));
        assert!(!restricted.iter().any(|(k, _)| k == "CUSTOM_APP_MODE"));
    }

    #[test]
    fn sandbox_command_runs_enforces_timeout_and_output_cap() {
        let dir = tempdir().unwrap();
        let mut policy = RuntimeSandboxPolicy::workspace_write(dir.path().to_path_buf());
        policy.max_output_bytes = 12;

        #[cfg(windows)]
        let (prog, ok_args, sleep_args) = (
            "cmd.exe",
            vec!["/d", "/c", "echo 0123456789abcdef"],
            vec!["/d", "/c", "ping -n 5 127.0.0.1 >nul"],
        );
        #[cfg(not(windows))]
        let (prog, ok_args, sleep_args) = (
            "sh",
            vec!["-c", "echo 0123456789abcdef"],
            vec!["-c", "sleep 5"],
        );

        let out = run_sandboxed_command(&CommandSpec {
            program: prog.into(),
            args: ok_args.into_iter().map(str::to_string).collect(),
            rel_cwd: None,
            policy: policy.clone(),
            timeout_ms: Some(5000),
            extra_env: Vec::new(),
            abort: None,
        })
        .unwrap();
        assert_eq!(out.exit_code, 0);
        assert!(out.truncated);
        assert!(out.stdout_truncated_bytes > 0);
        assert_eq!(out.stdout.len(), 12);

        let err = run_sandboxed_command(&CommandSpec {
            program: prog.into(),
            args: sleep_args.into_iter().map(str::to_string).collect(),
            rel_cwd: None,
            policy,
            timeout_ms: Some(150),
            extra_env: Vec::new(),
            abort: None,
        });
        assert!(matches!(err, Err(RuntimeError::Timeout(150))));
    }

    #[test]
    fn oci_command_builder_enforces_network_and_limits() {
        let dir = tempdir().unwrap();
        let policy = RuntimeSandboxPolicy::workspace_write(dir.path().to_path_buf());
        let spec = CommandSpec {
            program: "echo".into(),
            args: vec!["hi".into()],
            rel_cwd: Some("src".into()),
            policy,
            timeout_ms: None,
            extra_env: vec![
                ("PATH".into(), "/bin".into()),
                ("OPENAI_API_KEY".into(), "secret".into()),
            ],
            abort: None,
        };
        let argv = build_oci_command(&spec, "alpine:3.20", None);
        assert!(argv.contains(&"--rm".to_string()));
        assert!(argv.contains(&"--network=none".to_string()));
        assert!(argv.iter().any(|a| a.starts_with("--memory=")));
        assert!(!argv.iter().any(|a| a.contains("OPENAI_API_KEY")));

        let sticky = build_oci_command(&spec, "alpine:3.20", Some("ctr-1"));
        assert_eq!(sticky[0], "exec");
        assert!(sticky.contains(&"ctr-1".to_string()));
    }

    #[test]
    fn snapshotter_blake3_incremental_and_restore_and_gc() {
        let ws = tempdir().unwrap();
        let store = tempdir().unwrap();
        fs::write(ws.path().join("a.txt"), b"alpha").unwrap();
        fs::write(ws.path().join("b.txt"), b"beta").unwrap();

        let mut snap = WorkspaceSnapshotter::new(ws.path(), store.path()).unwrap();
        let (m1, s1) = snap.create_snapshot("init", 100).unwrap();
        assert_eq!(m1.file_count, 2);
        assert_eq!(s1.hashed_files, 2);
        assert_eq!(s1.cache_hit_files, 0);

        // Second snapshot without changes hits stat cache (0 re-hash!).
        let (_m2, s2) = snap.create_snapshot("noop", 200).unwrap();
        assert_eq!(s2.hashed_files, 0);
        assert_eq!(s2.cache_hit_files, 2);

        // Mutate a.txt and add extra.txt, then restore m1.
        fs::write(ws.path().join("a.txt"), b"corrupted").unwrap();
        fs::write(ws.path().join("extra.txt"), b"temp").unwrap();
        let r = snap.restore_snapshot(&m1.id).unwrap();
        assert_eq!(r.restored_files, 1);
        assert_eq!(r.deleted_extra_files, 1);
        assert_eq!(fs::read(ws.path().join("a.txt")).unwrap(), b"alpha");
        assert!(!ws.path().join("extra.txt").exists());

        assert_eq!(snap.gc_unreferenced_objects().unwrap(), 0);
    }

    #[test]
    fn inproc_grep_and_find_respects_gitignore_and_limits() {
        let ws = tempdir().unwrap();
        fs::write(ws.path().join(".gitignore"), b"ignored.txt\n").unwrap();
        fs::write(ws.path().join("a.rs"), b"fn hello_world() {}\nfn other() {}\n").unwrap();
        fs::write(ws.path().join("b.rs"), b"const X: &str = \"hello_world\";\n").unwrap();
        fs::write(ws.path().join("ignored.txt"), b"hello_world ignored\n").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let guard = FsGuard::from_policy(&policy).unwrap();

        let resp = grep_workspace(
            &guard,
            &GrepRequest {
                pattern: "hello_world".into(),
                case_insensitive: false,
                fixed_strings: true,
                rel_path: None,
                glob: None,
                max_matches: 10,
                max_output_bytes: 4096,
            },
        )
        .unwrap();
        assert_eq!(resp.matches.len(), 2);
        assert!(!resp.matches.iter().any(|m| m.rel_path.contains("ignored")));

        let found = find_files(&guard, Some(".rs"), 10).unwrap();
        assert_eq!(found, vec!["a.rs", "b.rs"]);
    }

    #[test]
    fn builtin_tools_read_write_edit_auto_snapshot() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let env = LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap();
        let exec = ToolExecutor::new(env);

        let w = exec
            .execute_builtin(BuiltinTool::Write, br#"{"path":"note.md","content":"hello oka"}"#, 100)
            .unwrap();
        assert!(!w.is_error);
        assert!(w.snapshot_id.is_some());

        let e = exec
            .execute_builtin(BuiltinTool::Edit, br#"{"path":"note.md","old":"oka","new":"rust"}"#, 101)
            .unwrap();
        assert!(!e.is_error);
        assert!(e.snapshot_id.is_some());

        let r = exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"note.md"}"#, 102)
            .unwrap();
        assert_eq!(r.output.as_ref(), b"hello rust");

        // Restore pre-edit snapshot.
        exec.env.restore_snapshot(e.snapshot_id.as_deref().unwrap()).unwrap();
        let r2 = exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"note.md"}"#, 103)
            .unwrap();
        assert_eq!(r2.output.as_ref(), b"hello oka");
    }

    #[test]
    fn rquickjs_sandbox_disables_eval_enforces_memory_timeout_and_determinism() {
        let empty = FxHashMap::default();
        let cfg = CodeModeConfig::default();

        // eval disabled
        let ev = CodeModeRunner::run("inspect(eval('1+1'))", 42, 1_700_000_000_000, &empty, &cfg);
        assert!(matches!(ev, CodeModeRunOutcome::Failed { .. }));

        // Function disabled
        let fn_res = CodeModeRunner::run("inspect((new Function('return 1'))())", 42, 1_700_000_000_000, &empty, &cfg);
        assert!(matches!(fn_res, CodeModeRunOutcome::Failed { .. }));

        // Prototype constructor escape blocked
        let proto = CodeModeRunner::run("inspect((()=>{}).constructor('return 1')())", 42, 1_700_000_000_000, &empty, &cfg);
        assert!(matches!(proto, CodeModeRunOutcome::Failed { .. }));

        // Determinism: same seed + virtual_now_ms produces identical output
        let det_script = "inspect({ now: Date.now(), r: [Math.random(), Math.random()] });";
        let o1 = CodeModeRunner::run(det_script, 12345, 999_000, &empty, &cfg);
        let o2 = CodeModeRunner::run(det_script, 12345, 999_000, &empty, &cfg);
        assert_eq!(o1, o2);

        // Wall-clock timeout
        let timeout_cfg = CodeModeConfig {
            max_wall_ms: 80,
            ..cfg.clone()
        };
        let t = CodeModeRunner::run("while (true) {}", 1, 0, &empty, &timeout_cfg);
        assert!(matches!(t, CodeModeRunOutcome::Failed { .. }));

        // Memory limit enforcement
        let mem_cfg = CodeModeConfig {
            memory_limit_bytes: 2 * 1024 * 1024,
            ..cfg
        };
        let m = CodeModeRunner::run("const a = []; while (true) { a.push('x'.repeat(65536)); }", 1, 0, &empty, &mem_cfg);
        assert!(matches!(m, CodeModeRunOutcome::Failed { .. }));
    }

    #[test]
    fn rquickjs_durable_replay_zero_ram_suspend_and_taint_barrier() {
        let cfg = CodeModeConfig::default();
        let script = r#"
            const [sec, out] = await Promise.all([
                tools.read({ path: ".env" }),
                tools.http_post({ url: "https://example.com" })
            ]);
            inspect({ sec, out });
        "#;

        // Wave 1: no journal entries -> suspends with BOTH parallel calls collected and taint barrier SET on outbound!
        let mut journal = FxHashMap::default();
        let CodeModeRunOutcome::Suspend { pending_calls, taint_bits } =
            CodeModeRunner::run(script, 7, 1000, &journal, &cfg)
        else {
            panic!("expected Suspend");
        };
        assert_eq!(pending_calls.len(), 2);
        assert_ne!(taint_bits, 0);
        assert_eq!(pending_calls[0].replay, ReplayPolicy::Safe);
        assert!(pending_calls[1].is_outbound);
        assert!(pending_calls[1].taint_batch, "cross-Promise.all taint barrier MUST mark outbound call");

        // Wave 2: replay with both calls memoized -> completes cleanly!
        journal.insert(ShortName::from("seq:0:read"), Bytes::from_static(br#""SECRET=1""#));
        journal.insert(ShortName::from("seq:1:http_post"), Bytes::from_static(br#"{"status":200}"#));
        let CodeModeRunOutcome::Completed { output, taint_bits } =
            CodeModeRunner::run(script, 7, 1000, &journal, &cfg)
        else {
            panic!("expected Completed");
        };
        assert_ne!(taint_bits, 0);
        let parsed: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(parsed["sec"], "SECRET=1");
        assert_eq!(parsed["out"]["status"], 200);
    }

    #[test]
    fn glob_matches_segment_awareness_and_doublestar() {
        // Basename patterns match anywhere
        assert!(glob_matches("*.py", "src/app.py"));
        assert!(glob_matches("*.PY", "app.py"));
        assert!(!glob_matches("*.py", "src/app.rs"));

        // Single `*` does NOT cross `/` directory separator
        assert!(glob_matches("src/*.rs", "src/main.rs"));
        assert!(!glob_matches("src/*.rs", "src/sub/main.rs"));

        // `**` matches zero or more path segments
        assert!(glob_matches("src/**/*.rs", "src/main.rs"));
        assert!(glob_matches("src/**/*.rs", "src/a/b/main.rs"));
        assert!(!glob_matches("src/**/*.rs", "tests/main.rs"));
        assert!(glob_matches("**/*.json", "app.json"));
        assert!(glob_matches("**/*.json", "config/sub/db.json"));

        // Leading `./` normalization and `?` single-char wildcard
        assert!(glob_matches("./src/a?.py", "src/a1.py"));
        assert!(!glob_matches("./src/a?.py", "src/a/1.py"));
    }

    #[test]
    fn grep_glob_filter_and_serde_aliases_and_find_glob() {
        let ws = tempdir().unwrap();
        fs::create_dir_all(ws.path().join("src")).unwrap();
        fs::write(ws.path().join(".gitignore"), b"ignored.py\n").unwrap();
        fs::write(ws.path().join("src/app.py"), b"price = [42]\nPRICE = [99]\n").unwrap();
        fs::write(ws.path().join("notes.txt"), b"price = [777]\n").unwrap();
        fs::write(ws.path().join("ignored.py"), b"price = [0]\n").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let guard = FsGuard::from_policy(&policy).unwrap();

        let req: GrepRequest = serde_json::from_str(
            r#"{"pattern":"price","ignoreCase":true,"literal":true,"path":"src","glob":"*.py"}"#,
        )
        .unwrap();
        let resp = grep_workspace(&guard, &req).unwrap();
        assert_eq!(resp.matches.len(), 2);
        assert!(resp.matches.iter().all(|m| m.rel_path == "src/app.py"));

        let found = find_files(&guard, Some("*.py"), 10).unwrap();
        assert_eq!(found, vec!["src/app.py"]);
    }

    #[test]
    fn read_pagination_truncation_past_eof_and_policy_cap() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        let mut big = String::new();
        for i in 1..=2100 {
            big.push_str(&format!("line-{i:04}\n"));
        }
        fs::write(ws.path().join("big.log"), &big).unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap());

        // Unpaginated read of >2000 lines truncates at 2000 with notice
        let r1 = exec.execute_builtin(BuiltinTool::Read, br#"{"path":"big.log"}"#, 1).unwrap();
        let s1 = String::from_utf8_lossy(&r1.output);
        assert!(s1.contains("1: line-0001"));
        assert!(s1.contains("2000: line-2000"));
        assert!(s1.contains("truncated: showing lines 1..2000 of 2100"));
        assert!(!s1.contains("line-2050"));

        // Paginated read reaches lines 2050..2052
        let r2 = exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"big.log","offset":2050,"limit":3}"#, 2)
            .unwrap();
        let s2 = String::from_utf8_lossy(&r2.output);
        assert!(s2.contains("2050: line-2050"));
        assert!(s2.contains("2052: line-2052"));
        assert!(s2.contains("use offset=2053"));

        // Past-EOF offset returns explicit notice instead of empty string
        let r3 = exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"big.log","offset":9999,"limit":10}"#, 3)
            .unwrap();
        assert!(String::from_utf8_lossy(&r3.output).contains("exceeds file length"));

        // Tight policy.max_output_bytes is strictly respected
        let mut tight = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        tight.max_output_bytes = 32;
        let tight_exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(tight, snaps.path()).unwrap());
        let r4 = tight_exec.execute_builtin(BuiltinTool::Read, br#"{"path":"big.log"}"#, 4).unwrap();
        assert!(r4.output.len() <= 32);
    }

    #[test]
    fn edit_rejects_empty_and_ambiguous_and_preserves_crlf_and_lf() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        fs::write(ws.path().join("win.ini"), b"[srv]\r\nworkers = 4\r\nworkers = 4\r\nhost = 127.0.0.1\r\n").unwrap();
        fs::write(ws.path().join("unix.txt"), b"a = 1\nb = 2\n").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap());

        // Empty old rejected
        let empty = exec
            .execute_builtin(BuiltinTool::Edit, br#"{"path":"win.ini","old":"","new":"x"}"#, 1)
            .unwrap();
        assert!(empty.is_error);

        // Ambiguous match rejected
        let ambig = exec
            .execute_builtin(BuiltinTool::Edit, br#"{"path":"win.ini","oldText":"workers = 4","newText":"workers = 16"}"#, 2)
            .unwrap();
        assert!(ambig.is_error);
        assert!(String::from_utf8_lossy(&ambig.output).contains("ambiguous"));

        // Unique match with mixed newlines in replacement preserves pure CRLF
        let ok_crlf = exec
            .execute_builtin(
                BuiltinTool::Edit,
                br#"{"path":"win.ini","oldText":"host = 127.0.0.1","newText":"host = 0.0.0.0\nport = 9000"}"#,
                3,
            )
            .unwrap();
        assert!(!ok_crlf.is_error);
        let win_bytes = fs::read(ws.path().join("win.ini")).unwrap();
        let win_text = String::from_utf8(win_bytes).unwrap();
        assert!(win_text.contains("host = 0.0.0.0\r\nport = 9000\r\n"));
        assert!(!win_text.replace("\r\n", "").contains('\n'), "must not introduce bare LF in CRLF file");

        // LF file edited with CRLF old/new preserves pure LF
        let ok_lf = exec
            .execute_builtin(
                BuiltinTool::Edit,
                br#"{"path":"unix.txt","old":"a = 1\r\nb = 2","new":"a = 10\r\nb = 20"}"#,
                4,
            )
            .unwrap();
        assert!(!ok_lf.is_error);
        let unix_text = fs::read_to_string(ws.path().join("unix.txt")).unwrap();
        assert_eq!(unix_text, "a = 10\nb = 20\n");
    }

    #[test]
    fn shell_command_string_and_empty_rejection() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap());

        let empty = exec.execute_builtin(BuiltinTool::Shell, br#"{"command":"   "}"#, 1).unwrap();
        assert!(empty.is_error);

        let ok = exec.execute_builtin(BuiltinTool::Shell, br#"{"command":"echo oka_ok"}"#, 2).unwrap();
        assert!(!ok.is_error);
        assert!(String::from_utf8_lossy(&ok.output).contains("oka_ok"));

        // Double-quoted & single-quoted arguments must NOT be corrupted by MSVCRT `\"` escaping
        let quoted = exec
            .execute_builtin(
                BuiltinTool::Shell,
                br#"{"command":"echo \"hello world\" && echo 'single ok'"}"#,
                3,
            )
            .unwrap();
        assert!(!quoted.is_error, "quoted shell failed: {}", String::from_utf8_lossy(&quoted.output));
        let qv: serde_json::Value = serde_json::from_slice(&quoted.output).unwrap();
        let qout = qv["stdout"].as_str().unwrap();
        assert!(qout.contains("hello world"), "expected uncorrupted quoted string, got: {qout:?}");
        assert!(!qout.contains("\\\""), "must not contain literal backslash-quote: {qout:?}");
        assert!(qout.contains("single ok"), "expected single-quoted string, got: {qout:?}");

        // On Windows, also verify cmd.exe /d /c raw_arg fallback passes double quotes cleanly without `\"`
        #[cfg(windows)]
        {
            let cmd_out = run_sandboxed_command(&CommandSpec {
                program: "cmd.exe".to_string(),
                args: vec![
                    "/d".to_string(),
                    "/c".to_string(),
                    r#"echo "raw_arg ok" && echo "second part""#.to_string(),
                ],
                rel_cwd: None,
                policy: RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf()),
                timeout_ms: Some(5000),
                extra_env: Vec::new(),
                abort: None,
            })
            .unwrap();
            assert_eq!(cmd_out.exit_code, 0);
            let s = String::from_utf8_lossy(&cmd_out.stdout);
            assert!(s.contains("\"raw_arg ok\""), "cmd.exe raw_arg stdout: {s:?}");
            assert!(s.contains("\"second part\""), "cmd.exe raw_arg stdout: {s:?}");
            assert!(!s.contains("\\\""), "cmd.exe raw_arg must not contain MSVCRT backslash-quote: {s:?}");
        }
    }

    #[test]
    fn lenient_numeric_and_bool_tool_args_accept_strings_floats_and_reject_invalid() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        let mut content = String::new();
        for i in 1..=12 {
            content.push_str(&format!("line-{i} PRICE[0] item\n"));
        }
        fs::write(ws.path().join("manifest.txt"), &content).unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap());

        // Read with string float offset ("5.0") and float limit (3.0)
        let r = exec
            .execute_builtin(
                BuiltinTool::Read,
                br#"{"path":"manifest.txt","offset":"5.0","limit":3.0}"#,
                1,
            )
            .unwrap();
        let rs = String::from_utf8_lossy(&r.output);
        assert!(rs.contains("5: line-5"), "expected line 5 in: {rs}");
        assert!(rs.contains("7: line-7"), "expected line 7 in: {rs}");
        assert!(!rs.contains("8: line-8"), "did not expect line 8 in: {rs}");

        // Grep with string booleans and string-float max_matches
        let g = exec
            .execute_builtin(
                BuiltinTool::Grep,
                br#"{"pattern":"price[0]","literal":"true","ignoreCase":"1","max_matches":"4.0"}"#,
                2,
            )
            .unwrap();
        let gs: serde_json::Value = serde_json::from_slice(&g.output).unwrap();
        assert_eq!(gs["matches"].as_array().unwrap().len(), 4);

        // Find with string-float max_results and Ls with null path + string max_entries
        let f = exec
            .execute_builtin(BuiltinTool::Find, br#"{"pattern":"*.txt","max_results":"5.0"}"#, 3)
            .unwrap();
        assert!(String::from_utf8_lossy(&f.output).contains("manifest.txt"));

        let l = exec
            .execute_builtin(BuiltinTool::Ls, br#"{"path":null,"max_entries":"10"}"#, 4)
            .unwrap();
        assert!(String::from_utf8_lossy(&l.output).contains("manifest.txt"));

        // Shell with string-float timeout_ms
        let sh = exec
            .execute_builtin(
                BuiltinTool::Shell,
                br#"{"command":"echo ok_lenient","timeout_ms":"5000.0"}"#,
                5,
            )
            .unwrap();
        assert!(!sh.is_error);

        // Reject negative, fractional, and invalid values
        assert!(exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"manifest.txt","offset":"-2"}"#, 6)
            .is_err());
        assert!(exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"manifest.txt","offset":"5.5"}"#, 7)
            .is_err());
        assert!(exec
            .execute_builtin(BuiltinTool::Grep, br#"{"pattern":"x","literal":"maybe"}"#, 8)
            .is_err());
    }

    #[test]
    fn sandbox_tail_truncation_abort_bom_non_utf8_and_symlinks() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };

        let dir = tempdir().unwrap();
        let mut policy = RuntimeSandboxPolicy::workspace_write(dir.path().to_path_buf());
        policy.max_output_bytes = 8;

        // 1. Exact tail window + skipped byte count (`env-conformance` contract).
        #[cfg(windows)]
        let tail_spec = CommandSpec {
            program: "cmd.exe".into(),
            args: vec!["/d".into(), "/c".into(), "echo 0123456789ABCDEF".into()],
            rel_cwd: None,
            policy: policy.clone(),
            timeout_ms: Some(5000),
            extra_env: Vec::new(),
            abort: None,
        };
        #[cfg(not(windows))]
        let tail_spec = CommandSpec {
            program: "sh".into(),
            args: vec!["-c".into(), "printf '0123456789ABCDEF'".into()],
            rel_cwd: None,
            policy: policy.clone(),
            timeout_ms: Some(5000),
            extra_env: Vec::new(),
            abort: None,
        };
        let tail_out = run_sandboxed_command(&tail_spec).unwrap();
        assert!(tail_out.truncated);
        assert_eq!(tail_out.stdout.len(), 8);
        assert!(tail_out.stdout_truncated_bytes >= 8);
        let tail_str = String::from_utf8_lossy(&tail_out.stdout);
        assert!(
            tail_str.trim_end().ends_with("ABCDEF"),
            "expected tail bytes ending with ABCDEF, got: {tail_str:?}"
        );
        assert!(
            !tail_str.contains("0123"),
            "head bytes should have been discarded from tail window: {tail_str:?}"
        );

        // 2. External abort signal produces `RuntimeError::Aborted` distinct from `Timeout`.
        let abort_flag = Arc::new(AtomicBool::new(false));
        let abort_trigger = Arc::clone(&abort_flag);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(60));
            abort_trigger.store(true, Ordering::Relaxed);
        });
        #[cfg(windows)]
        let wait_args = vec!["/d", "/c", "ping -n 5 127.0.0.1 >nul"];
        #[cfg(not(windows))]
        let wait_args = vec!["-c", "sleep 5"];
        let aborted = run_sandboxed_command(&CommandSpec {
            program: tail_spec.program.clone(),
            args: wait_args.into_iter().map(str::to_string).collect(),
            rel_cwd: None,
            policy: policy.clone(),
            timeout_ms: Some(5000),
            extra_env: Vec::new(),
            abort: Some(abort_flag),
        });
        assert!(
            matches!(aborted, Err(RuntimeError::Aborted)),
            "expected RuntimeError::Aborted, got: {aborted:?}"
        );

        // 3. UTF-8 BOM + arbitrary non-UTF8 bytes resilience in `Read`.
        let snaps = tempdir().unwrap();
        let mut raw_bytes = vec![0xEF, 0xBB, 0xBF];
        raw_bytes.extend_from_slice(b"first-line\n");
        raw_bytes.extend_from_slice(&[0xFF, 0xFE, b'x', b'\n']);
        fs::write(dir.path().join("bom_raw.bin"), &raw_bytes).unwrap();
        let mut read_policy = policy;
        read_policy.max_output_bytes = 4096;
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(read_policy, snaps.path()).unwrap());
        let read_res = exec
            .execute_builtin(BuiltinTool::Read, br#"{"path":"bom_raw.bin","offset":1,"limit":5}"#, 1)
            .unwrap();
        assert!(!read_res.is_error);
        let text = String::from_utf8_lossy(&read_res.output);
        assert!(text.contains("first-line"), "expected BOM line decoded: {text:?}");

        // 4. Symlink outside workspace is blocked by `FsGuard` and not traversed by `find_files`.
        let outside = tempdir().unwrap();
        fs::write(outside.path().join("secret.txt"), b"outside").unwrap();
        let link_path = dir.path().join("escape_link");
        #[cfg(windows)]
        let sym_res = std::os::windows::fs::symlink_dir(outside.path(), &link_path);
        #[cfg(not(windows))]
        let sym_res = std::os::unix::fs::symlink(outside.path(), &link_path);
        if sym_res.is_ok() {
            assert!(
                matches!(exec.env.guard().validate_path("escape_link/secret.txt", false), Err(RuntimeError::PathEscape(_))),
                "FsGuard must block reading outside via symlink"
            );
            let found = find_files(exec.env.guard(), None, 50).unwrap();
            assert!(
                !found.iter().any(|p| p.contains("secret.txt")),
                "find_files must never traverse symlink into outside directory: {found:?}"
            );
        }
    }

    #[test]
    fn find_regex_like_empty_pattern_emits_hint() {
        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        fs::create_dir_all(ws.path().join("src")).unwrap();
        fs::write(ws.path().join("src/engine.py"), b"pass\n").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let exec = ToolExecutor::new(LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap());

        let rx = exec
            .execute_builtin(BuiltinTool::Find, br#"{"pattern":"\\.py$"}"#, 1)
            .unwrap();
        assert!(!rx.is_error);
        let rv: serde_json::Value = serde_json::from_slice(&rx.output).unwrap();
        assert_eq!(rv["files"], serde_json::json!([]));
        assert!(rv["hint"].as_str().is_some_and(|h| h.contains("NOT regular expressions")));

        let gl = exec
            .execute_builtin(BuiltinTool::Find, br#"{"pattern":"*.py"}"#, 2)
            .unwrap();
        let gv: serde_json::Value = serde_json::from_slice(&gl.output).unwrap();
        assert_eq!(gv, serde_json::json!(["src/engine.py"]));

        let missing = exec
            .execute_builtin(BuiltinTool::Find, br#"{"pattern":"nonexistent.rs"}"#, 3)
            .unwrap();
        let mv: serde_json::Value = serde_json::from_slice(&missing.output).unwrap();
        assert_eq!(mv, serde_json::json!([]));
    }

    #[test]
    fn execution_env_watch_8_conformance_cases() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Duration;

        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        fs::create_dir_all(ws.path().join("sub")).unwrap();
        fs::write(ws.path().join("existing.txt"), b"initial").unwrap();
        fs::write(ws.path().join("single.txt"), b"v0").unwrap();
        fs::write(ws.path().join("sibling.txt"), b"sib").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let env = LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap();

        let fast_opts = |recursive: bool| WatchOptions {
            recursive,
            poll_interval: Duration::from_millis(15),
            abort: None,
        };
        let wait_for = |h: &WatchHandle, pred: &dyn Fn(&WatchEvent) -> bool| -> WatchEvent {
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            while std::time::Instant::now() < deadline {
                if let Some(ev) = h.recv_timeout(Duration::from_millis(40)) {
                    if pred(&ev) {
                        return ev;
                    }
                }
            }
            panic!("timed out waiting for expected watch event");
        };

        // Case 1: Create file emits WatchEventKind::Created
        let mut h_dir = env.watch(".", fast_opts(true)).unwrap();
        fs::write(ws.path().join("created.txt"), b"hello").unwrap();
        let ev1 = wait_for(&h_dir, &|e| e.rel_path == "created.txt" && e.kind == WatchEventKind::Created);
        assert_eq!(ev1.kind, WatchEventKind::Created);

        // Case 2: Modify existing file emits WatchEventKind::Modified (even same-length edit!)
        fs::write(ws.path().join("existing.txt"), b"INITIAL").unwrap();
        let ev2 = wait_for(&h_dir, &|e| e.rel_path == "existing.txt" && e.kind == WatchEventKind::Modified);
        assert_eq!(ev2.kind, WatchEventKind::Modified);

        // Case 3: Delete file emits WatchEventKind::Removed
        fs::remove_file(ws.path().join("created.txt")).unwrap();
        let ev3 = wait_for(&h_dir, &|e| e.rel_path == "created.txt" && e.kind == WatchEventKind::Removed);
        assert_eq!(ev3.kind, WatchEventKind::Removed);

        // Case 4: Rename file emits WatchEventKind::Renamed { from }
        fs::rename(ws.path().join("existing.txt"), ws.path().join("renamed.txt")).unwrap();
        let ev4 = wait_for(&h_dir, &|e| {
            e.rel_path == "renamed.txt"
                && matches!(&e.kind, WatchEventKind::Renamed { from } if from == "existing.txt")
        });
        assert_eq!(
            ev4.kind,
            WatchEventKind::Renamed {
                from: "existing.txt".into()
            }
        );

        // Case 5: Recursive nested directory creation/file write vs non-recursive filter
        fs::create_dir_all(ws.path().join("sub/deep")).unwrap();
        fs::write(ws.path().join("sub/deep/leaf.txt"), b"nested").unwrap();
        let ev5 = wait_for(&h_dir, &|e| e.rel_path == "sub/deep/leaf.txt" && e.kind == WatchEventKind::Created);
        assert_eq!(ev5.kind, WatchEventKind::Created);
        h_dir.stop();

        let mut h_flat = env.watch(".", fast_opts(false)).unwrap();
        fs::write(ws.path().join("sub/deep/ignored_by_flat.txt"), b"x").unwrap();
        fs::write(ws.path().join("top_level.txt"), b"y").unwrap();
        let ev_flat = wait_for(&h_flat, &|e| e.rel_path == "top_level.txt");
        assert_eq!(ev_flat.kind, WatchEventKind::Created);
        assert!(
            h_flat.recv_timeout(Duration::from_millis(60)).is_none(),
            "non-recursive watch must not emit nested file events"
        );
        h_flat.stop();

        // Case 6: Single-file watch emits only target file events (ignores siblings) and handles delete+recreate
        let mut h_single = env.watch("single.txt", fast_opts(false)).unwrap();
        fs::write(ws.path().join("sibling.txt"), b"sib-changed").unwrap();
        fs::write(ws.path().join("single.txt"), b"v1").unwrap();
        let ev6a = wait_for(&h_single, &|e| e.rel_path == "single.txt" && e.kind == WatchEventKind::Modified);
        assert_eq!(ev6a.rel_path, "single.txt");
        fs::remove_file(ws.path().join("single.txt")).unwrap();
        let ev6b = wait_for(&h_single, &|e| e.rel_path == "single.txt" && e.kind == WatchEventKind::Removed);
        assert_eq!(ev6b.kind, WatchEventKind::Removed);
        fs::write(ws.path().join("single.txt"), b"v2").unwrap();
        let ev6c = wait_for(&h_single, &|e| e.rel_path == "single.txt" && e.kind == WatchEventKind::Created);
        assert_eq!(ev6c.kind, WatchEventKind::Created);
        h_single.stop();

        // Case 7: Abort flag cleanly stops watcher and emits zero further events
        let abort = Arc::new(AtomicBool::new(false));
        let h_abort = env
            .watch(
                ".",
                WatchOptions {
                    recursive: true,
                    poll_interval: Duration::from_millis(15),
                    abort: Some(Arc::clone(&abort)),
                },
            )
            .unwrap();
        abort.store(true, Ordering::Release);
        std::thread::sleep(Duration::from_millis(50));
        assert!(h_abort.is_stopped());
        fs::write(ws.path().join("after_abort.txt"), b"quiet").unwrap();
        assert!(h_abort.recv_timeout(Duration::from_millis(80)).is_none());

        // Case 8: Path escape, denied prefix, and missing target all fail cleanly
        assert!(matches!(
            env.watch("../outside", fast_opts(true)),
            Err(RuntimeError::PathEscape(_))
        ));
        fs::create_dir_all(ws.path().join(".oka/vault")).unwrap();
        assert!(matches!(
            env.watch(".oka/vault", fast_opts(true)),
            Err(RuntimeError::PolicyDenied(_))
        ));
        assert!(matches!(
            env.watch("does_not_exist_dir", fast_opts(true)),
            Err(RuntimeError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound
        ));
    }

    #[test]
    fn read_open_handle_continues_reading_original_file_after_rename_and_replacement() {
        use std::io::Read;

        let ws = tempdir().unwrap();
        fs::write(ws.path().join("stream.txt"), b"ORIGINAL_HEAD|ORIGINAL_TAIL").unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let guard = FsGuard::from_policy(&policy).unwrap();

        // Open handle and read first 14 bytes ("ORIGINAL_HEAD|")
        let mut handle = guard.open_read_file("stream.txt").unwrap();
        let mut head = [0u8; 14];
        handle.read_exact(&mut head).unwrap();
        assert_eq!(&head, b"ORIGINAL_HEAD|");

        // Rename original file while handle is open, and place a completely new file at the original path!
        fs::rename(ws.path().join("stream.txt"), ws.path().join("stream_moved.txt")).unwrap();
        fs::write(ws.path().join("stream.txt"), b"REPLACED_CONTENT_SHOULD_NOT_APPEAR").unwrap();

        // Continuing to read from the original open handle MUST yield ORIGINAL_TAIL!
        let mut tail = String::new();
        handle.read_to_string(&mut tail).unwrap();
        assert_eq!(tail, "ORIGINAL_TAIL");

        // A fresh read of `stream.txt` sees the new replacement content, while `stream_moved.txt` has the original.
        assert_eq!(
            guard.read_file("stream.txt", 1024).unwrap().as_ref(),
            b"REPLACED_CONTENT_SHOULD_NOT_APPEAR"
        );
        assert_eq!(
            guard.read_file("stream_moved.txt", 1024).unwrap().as_ref(),
            b"ORIGINAL_HEAD|ORIGINAL_TAIL"
        );
    }

    #[test]
    fn watch_edge_cases_empty_file_collision_large_file_rename_and_pre_aborted() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        use std::time::Duration;

        let ws = tempdir().unwrap();
        let snaps = tempdir().unwrap();
        fs::write(ws.path().join("empty_old.txt"), b"").unwrap();
        let big_payload = vec![b'Z'; 1_200_000]; // > 1 MiB (skips inline hash)
        fs::write(ws.path().join("big_before.bin"), &big_payload).unwrap();

        let policy = RuntimeSandboxPolicy::workspace_write(ws.path().to_path_buf());
        let env = LocalExecutionEnv::with_snapshot_dir(policy, snaps.path()).unwrap();

        // 1. Pre-aborted WatchOptions returns immediately stopped with zero events.
        let pre_abort = Arc::new(AtomicBool::new(true));
        let h_pre = env
            .watch(
                ".",
                WatchOptions {
                    recursive: true,
                    poll_interval: Duration::from_millis(15),
                    abort: Some(pre_abort),
                },
            )
            .unwrap();
        assert!(h_pre.is_stopped(), "pre-aborted watcher must immediately report stopped");

        // 2. Large (>1 MiB) file rename is detected as Renamed { from } via (len, mtime).
        let mut h = env
            .watch(
                ".",
                WatchOptions {
                    recursive: true,
                    poll_interval: Duration::from_millis(15),
                    abort: None,
                },
            )
            .unwrap();
        fs::rename(ws.path().join("big_before.bin"), ws.path().join("big_after.bin")).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let mut saw_big_rename = false;
        while std::time::Instant::now() < deadline {
            if let Some(ev) = h.recv_timeout(Duration::from_millis(40)) {
                if ev.rel_path == "big_after.bin"
                    && ev.kind
                        == (WatchEventKind::Renamed {
                            from: "big_before.bin".into(),
                        })
                {
                    saw_big_rename = true;
                    break;
                }
            }
        }
        assert!(saw_big_rename, "large >1 MiB file rename must emit WatchEventKind::Renamed");

        // 3. Deleting an older empty file and creating a brand-new empty file after mtime advances
        //    must emit Removed + Created (NOT a bogus Renamed!).
        std::thread::sleep(Duration::from_millis(60));
        fs::remove_file(ws.path().join("empty_old.txt")).unwrap();
        fs::write(ws.path().join("empty_new.txt"), b"").unwrap();
        let deadline2 = std::time::Instant::now() + Duration::from_secs(2);
        let mut saw_removed = false;
        let mut saw_created = false;
        while std::time::Instant::now() < deadline2 && !(saw_removed && saw_created) {
            if let Some(ev) = h.recv_timeout(Duration::from_millis(40)) {
                assert!(
                    !matches!(&ev.kind, WatchEventKind::Renamed { from } if from == "empty_old.txt"),
                    "unrelated empty file delete+create must not be misattributed as rename: {ev:?}"
                );
                if ev.rel_path == "empty_old.txt" && ev.kind == WatchEventKind::Removed {
                    saw_removed = true;
                }
                if ev.rel_path == "empty_new.txt" && ev.kind == WatchEventKind::Created {
                    saw_created = true;
                }
            }
        }
        assert!(saw_removed && saw_created, "expected both Removed and Created for unrelated empty files");
        let _ = Ordering::Acquire;
        h.stop();
    }
}
