//! Real multi-process crash fixture invoked by `tests/process_kill.rs`.
//! Writes side-effect receipts to `<dir>/effects.log` and sleeps after printing
//! `READY` so the parent test can hard-kill it with `TerminateProcess` / `SIGKILL`.

use std::{
    env,
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    thread,
    time::Duration,
};

use bytes::Bytes;
use oka_ai::{ModelKey, ProviderResponse};
use oka_durable::{
    ConversationAgentConfig, DecisionAnswer, DurableEngine, DurableTx, LlmCompletion,
    MemoDispatchResult, ReplayPolicy, SqliteDurableTx, SubmitDraft, SubmitResult, TaskKind,
    ToolCompletion,
};
use oka_store::{DbConfig, ShortName, WorkspaceDb, WorkspaceId};
use smallvec::SmallVec;

fn record_effect(dir: &Path, name: &str) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("effects.log"))
        .expect("open effects log");
    writeln!(f, "{name}").expect("write effect");
    f.sync_all().expect("sync effect");
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let dir = Path::new(&args[1]);
    let phase = args[2].as_str();
    let db_path = dir.join("ws.sqlite");
    let ws = WorkspaceId(0xDEAD_BEEF);
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).expect("open db");

    match phase {
        "phase1_park" => {
            // Create conversation, run safe step `p` to completion via CallMemo,
            // spawn approval-gated step `a` (parked), then hang until killed.
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let conv = DurableEngine::create_conversation(
                    &mut dtx,
                    ConversationAgentConfig {
                        model: ModelKey::faux(),
                        ..Default::default()
                    },
                    None,
                    1000,
                )
                .unwrap();
                let mut actions = SmallVec::new();
                let SubmitResult::Started { task_id: gen_id, epoch, .. } =
                    DurableEngine::submit_input(
                        &mut dtx,
                        SubmitDraft {
                            conversation_id: conv.id,
                            content: Bytes::from_static(b"kill test"),
                            idempotency_key: Some("kill-1".into()),
                            priority: oka_durable::InboxPriority::FollowUp,
                            keep_on_abort: false,
                        },
                        1000,
                        &mut actions,
                    )
                    .unwrap()
                else {
                    panic!("expected started");
                };
                // Save conv/gen ids.
                fs::write(dir.join("ids.txt"), format!("{}:{}", conv.id.0, gen_id.0)).unwrap();

                // Step `p` (Safe, completes once).
                let MemoDispatchResult::Spawned { child_task_id: p_id, .. } =
                    DurableEngine::memo_lookup_or_spawn_tool(
                        &mut dtx,
                        gen_id,
                        conv.id,
                        "step_p",
                        ShortName::const_new("cp"),
                        ShortName::const_new("safe_p"),
                        Bytes::from_static(b"{}"),
                        ReplayPolicy::Safe,
                        false,
                        false,
                        false,
                        1001,
                        &mut actions,
                    )
                    .unwrap()
                else {
                    panic!("expected spawned p");
                };
                record_effect(dir, "p");
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    p_id,
                    1,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(b"fast p"),
                        is_error: false,
                    },
                    1002,
                    &mut actions,
                )
                .unwrap();

                // Step `a` (Approval-gated: parks with zero memory!).
                let _ = DurableEngine::memo_lookup_or_spawn_tool(
                    &mut dtx,
                    gen_id,
                    conv.id,
                    "step_a",
                    ShortName::const_new("ca"),
                    ShortName::const_new("gated_a"),
                    Bytes::from_static(b"{}"),
                    ReplayPolicy::Safe,
                    false,
                    false,
                    true,
                    1003,
                    &mut actions,
                )
                .unwrap();
                let _ = (epoch, TaskKind::Tool);
                Ok(())
            })
            .unwrap();
            println!("READY:phase1_park");
            std::io::stdout().flush().unwrap();
            thread::sleep(Duration::from_secs(60));
        }
        "phase2_approve_and_crash_unsafe" => {
            // Reopen DB: verify `p` replays from memo without re-running!
            // Approve `a`, execute `a` once, then start UnsafeExternal `w` and hang
            // right after IntentCommitted so parent kills mid-execution!
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let ids = fs::read_to_string(dir.join("ids.txt")).unwrap();
                let parts: Vec<u64> = ids.split(':').map(|s| s.parse().unwrap()).collect();
                let conv_id = oka_store::ConversationId(parts[0]);
                let gen_id = oka_store::TaskId(parts[1]);

                let mut actions = SmallVec::new();
                // Re-running memo lookup for `p` MUST return Replayed!
                let p_res = DurableEngine::memo_lookup_or_spawn_tool(
                    &mut dtx,
                    gen_id,
                    conv_id,
                    "step_p",
                    ShortName::const_new("cp"),
                    ShortName::const_new("safe_p"),
                    Bytes::from_static(b"{}"),
                    ReplayPolicy::Safe,
                    false,
                    false,
                    false,
                    2000,
                    &mut actions,
                )
                .unwrap();
                assert!(matches!(p_res, MemoDispatchResult::Replayed(_)));

                // Approve `a`.
                let pending = dtx.pending_decisions().unwrap();
                assert_eq!(pending.len(), 1);
                let a_dec = pending[0].id;
                let a_task = pending[0].task_id.unwrap();
                DurableEngine::resolve_decision(
                    &mut dtx,
                    a_dec,
                    DecisionAnswer::approve(),
                    2001,
                    &mut actions,
                )
                .unwrap();
                record_effect(dir, "a");
                let a_epoch = dtx.get_task(a_task).unwrap().unwrap().epoch;
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    a_task,
                    a_epoch,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(b"gated a"),
                        is_error: false,
                    },
                    2002,
                    &mut actions,
                )
                .unwrap();

                // Spawn UnsafeExternal step `w` — commits IntentCommitted then crashes before result!
                let _ = DurableEngine::memo_lookup_or_spawn_tool(
                    &mut dtx,
                    gen_id,
                    conv_id,
                    "step_w",
                    ShortName::const_new("cw"),
                    ShortName::const_new("unsafe_write"),
                    Bytes::from_static(br#"{"amount":100}"#),
                    ReplayPolicy::UnsafeExternal,
                    false,
                    false,
                    false,
                    2003,
                    &mut actions,
                )
                .unwrap();
                record_effect(dir, "w_intent");
                Ok(())
            })
            .unwrap();
            println!("READY:phase2_crash");
            std::io::stdout().flush().unwrap();
            thread::sleep(Duration::from_secs(60));
        }
        "phase3_recover_and_finish" => {
            // Reopen DB: recover_on_open MUST turn `w` into NeedsReview (never auto-rerun!).
            // Resolve NeedsReview as completed, finish LLM turn cleanly!
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let mut actions = SmallVec::new();
                let rep = DurableEngine::recover_on_open(&mut dtx, 3000, &mut actions).unwrap();
                assert_eq!(rep.needs_review, 1, "unsafe write must enter NeedsReview");
                assert_eq!(rep.auto_resumed, 1, "gen task should auto-resume");

                let pending = dtx.pending_decisions().unwrap();
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0].kind, oka_protocol::DecisionKind::NeedsReview);

                DurableEngine::resolve_decision(
                    &mut dtx,
                    pending[0].id,
                    DecisionAnswer::review_completed("ledger_tx_42"),
                    3001,
                    &mut actions,
                )
                .unwrap();

                // Finish generation task cleanly.
                let ids = fs::read_to_string(dir.join("ids.txt")).unwrap();
                let parts: Vec<u64> = ids.split(':').map(|s| s.parse().unwrap()).collect();
                let gen_id = oka_store::TaskId(parts[1]);
                let gen_epoch = dtx.get_task(gen_id).unwrap().unwrap().epoch;
                DurableEngine::on_llm_completed(
                    &mut dtx,
                    gen_id,
                    gen_epoch,
                    LlmCompletion::Response(ProviderResponse::text("all done")),
                    |_| (ReplayPolicy::Safe, false),
                    3002,
                    &mut actions,
                )
                .unwrap();
                assert_eq!(dtx.live_tasks().unwrap().len(), 0);
                Ok(())
            })
            .unwrap();
            println!("DONE:phase3");
        }
        other => panic!("unknown phase {other}"),
    }
}
