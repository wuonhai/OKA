//! Real multi-process `rquickjs` Durable Code Mode kill-test worker.
//! Runs an ACTUAL JS script inside `rquickjs` across 3 OS processes and 2 hard kills
//! on real SQLite WAL, proving:
//!   - `safe_p` executes once and replays from `call_memos` in processes 2 & 3
//!   - `gated_a` parks with 0 JS RAM awaiting `DecisionKind::Approval`
//!   - `unsafe_write` (`UnsafeExternal`) past `IntentCommitted` lands in `DecisionKind::NeedsReview`
//!   - Final JS `inspect({r1, r2, r3})` completes with exact-once effects `["p", "a", "w_intent"]`

use std::{
    env,
    fs::{self, OpenOptions},
    io::Write,
    path::Path,
    thread,
    time::Duration,
};

use bytes::Bytes;
use oka_durable::{
    CodeModePhase, ConversationAgentConfig, DecisionAnswer, DurableEngine, DurableTx,
    SqliteDurableTx, TaskKind, TaskOutcome, TaskPhase, TaskRecord, ToolCompletion,
};
use oka_protocol::DecisionKind;
use oka_runtime::{step_codemode_in_tx, CodeModeConfig, CodeModeRunOutcome};
use oka_store::{DbConfig, WorkspaceDb, WorkspaceId};
use smallvec::SmallVec;

const SCRIPT: &str = r#"
const r1 = await tools.safe_p({});
const r2 = await tools.gated_a({});
const r3 = await tools.unsafe_write({ amount: 100 });
inspect({ r1, r2, r3 });
"#;

fn record_effect(dir: &Path, line: &str) {
    let mut f = OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("effects.log"))
        .unwrap();
    writeln!(f, "{line}").unwrap();
    f.sync_all().unwrap();
}

fn load_ids(dir: &Path) -> (oka_store::ConversationId, oka_store::TaskId) {
    let s = fs::read_to_string(dir.join("ids.txt")).unwrap();
    let parts: Vec<u64> = s.trim().split(':').map(|x| x.parse().unwrap()).collect();
    (oka_store::ConversationId(parts[0]), oka_store::TaskId(parts[1]))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let dir = Path::new(&args[1]);
    let phase = args[2].as_str();

    let ws_id = WorkspaceId(0x0011_2233_4455_6677_8899_aabb_ccdd_eeff);
    let db_path = dir.join("codemode_kill.sqlite");
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws_id)).unwrap();
    let cfg = CodeModeConfig::default();

    match phase {
        "phase1_park" => {
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let conv = DurableEngine::create_conversation(
                    &mut dtx,
                    ConversationAgentConfig::default(),
                    None,
                    1000,
                )
                .unwrap();
                let cm_id = dtx.alloc_task_id().unwrap();
                let cm_phase = TaskPhase::CodeMode(CodeModePhase::Running {
                    script: Bytes::from_static(SCRIPT.as_bytes()),
                    seed: 42,
                    virtual_now_ms: 1_700_000_000_000,
                });
                let cm_task = TaskRecord {
                    id: cm_id,
                    conversation_id: conv.id,
                    owner_task_id: None,
                    kind: TaskKind::CodeMode,
                    version: 1,
                    background: false,
                    abort_requested: false,
                    status: cm_phase.derived_status(),
                    epoch: 1,
                    wake_at: None,
                    restarts: 0,
                    phase: cm_phase,
                    started_at: Some(1000),
                    ended_at: None,
                };
                dtx.save_task(&cm_task).unwrap();
                fs::write(dir.join("ids.txt"), format!("{}:{}", conv.id.0, cm_id.0)).unwrap();

                let tool_approval = |name: &str| name == "gated_a";
                let mut actions = SmallVec::new();

                // Wave 1: rquickjs suspends on `safe_p`.
                let out1 = step_codemode_in_tx(
                    &mut dtx,
                    cm_id,
                    1,
                    conv.id,
                    SCRIPT,
                    42,
                    1_700_000_000_000,
                    &cfg,
                    tool_approval,
                    1001,
                    &mut actions,
                )
                .unwrap();
                let CodeModeRunOutcome::Suspend { pending_calls, .. } = out1 else {
                    panic!("expected suspend on safe_p, got {out1:?}");
                };
                assert_eq!(pending_calls[0].tool_name.as_str(), "safe_p");

                // Execute `safe_p` once and complete it (wakes parent CodeMode task!).
                let p_memo = dtx.get_memo(cm_id, pending_calls[0].memo_key.as_str()).unwrap().unwrap();
                let p_task = p_memo.child_task_id.unwrap();
                record_effect(dir, "p");
                actions.clear();
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    p_task,
                    1,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(br#"{"val":"fast_p"}"#),
                        is_error: false,
                    },
                    1002,
                    &mut actions,
                )
                .unwrap();

                // Wave 2: replay rquickjs from SQLite call_memos -> suspends on `gated_a` (Approval)!
                let cm_epoch = dtx.get_task(cm_id).unwrap().unwrap().epoch;
                actions.clear();
                let out2 = step_codemode_in_tx(
                    &mut dtx,
                    cm_id,
                    cm_epoch,
                    conv.id,
                    SCRIPT,
                    42,
                    1_700_000_000_000,
                    &cfg,
                    tool_approval,
                    1003,
                    &mut actions,
                )
                .unwrap();
                let CodeModeRunOutcome::Suspend { pending_calls: pc2, .. } = out2 else {
                    panic!("expected suspend on gated_a, got {out2:?}");
                };
                assert_eq!(pc2[0].tool_name.as_str(), "gated_a");
                let pending_decs = dtx.pending_decisions().unwrap();
                assert_eq!(pending_decs.len(), 1);
                assert_eq!(pending_decs[0].kind, DecisionKind::Approval);
                Ok(())
            })
            .unwrap();
            println!("READY:phase1_park");
            std::io::stdout().flush().unwrap();
            thread::sleep(Duration::from_secs(60));
        }
        "phase2_approve_and_crash_unsafe" => {
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let (conv_id, cm_id) = load_ids(dir);
                let tool_approval = |name: &str| name == "gated_a";
                let mut actions = SmallVec::new();

                // Approve `gated_a`.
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
                actions.clear();
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    a_task,
                    a_epoch,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(br#"{"val":"gated_ok"}"#),
                        is_error: false,
                    },
                    2002,
                    &mut actions,
                )
                .unwrap();

                // Wave 3: replay rquickjs (safe_p & gated_a BOTH replayed, 0 re-exec!) -> spawns `unsafe_write`!
                let cm_epoch = dtx.get_task(cm_id).unwrap().unwrap().epoch;
                actions.clear();
                let out3 = step_codemode_in_tx(
                    &mut dtx,
                    cm_id,
                    cm_epoch,
                    conv_id,
                    SCRIPT,
                    42,
                    1_700_000_000_000,
                    &cfg,
                    tool_approval,
                    2003,
                    &mut actions,
                )
                .unwrap();
                let CodeModeRunOutcome::Suspend { pending_calls: pc3, .. } = out3 else {
                    panic!("expected suspend on unsafe_write, got {out3:?}");
                };
                assert_eq!(pc3[0].tool_name.as_str(), "unsafe_write");
                record_effect(dir, "w_intent");
                Ok(())
            })
            .unwrap();
            println!("READY:phase2_crash");
            std::io::stdout().flush().unwrap();
            thread::sleep(Duration::from_secs(60));
        }
        "phase3_recover_and_finish" => {
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let (conv_id, cm_id) = load_ids(dir);
                let tool_approval = |name: &str| name == "gated_a";
                let mut actions = SmallVec::new();

                // Recovery MUST put `unsafe_write` into DecisionKind::NeedsReview!
                let report = DurableEngine::recover_on_open(&mut dtx, 3000, &mut actions).unwrap();
                assert_eq!(report.needs_review, 1, "expected 1 NeedsReview task, got {report:?}");

                let pending = dtx.pending_decisions().unwrap();
                assert_eq!(pending.len(), 1);
                assert_eq!(pending[0].kind, DecisionKind::NeedsReview);

                actions.clear();
                DurableEngine::resolve_decision(
                    &mut dtx,
                    pending[0].id,
                    DecisionAnswer::review_completed(Bytes::from_static(br#"{"tx":"tx_99"}"#)),
                    3001,
                    &mut actions,
                )
                .unwrap();

                // Wave 4: replay rquickjs from SQLite call_memos to completion!
                let cm_epoch = dtx.get_task(cm_id).unwrap().unwrap().epoch;
                actions.clear();
                let out4 = step_codemode_in_tx(
                    &mut dtx,
                    cm_id,
                    cm_epoch,
                    conv_id,
                    SCRIPT,
                    42,
                    1_700_000_000_000,
                    &cfg,
                    tool_approval,
                    3002,
                    &mut actions,
                )
                .unwrap();
                let CodeModeRunOutcome::Completed { output, .. } = out4 else {
                    panic!("expected Completed, got {out4:?}");
                };
                let parsed: serde_json::Value = serde_json::from_slice(&output).unwrap();
                assert_eq!(parsed["r1"]["val"], "fast_p");
                assert_eq!(parsed["r2"]["val"], "gated_ok");
                assert_eq!(parsed["r3"]["tx"], "tx_99");

                let final_task = dtx.get_task(cm_id).unwrap().unwrap();
                assert!(matches!(
                    final_task.phase,
                    TaskPhase::CodeMode(CodeModePhase::Terminal(TaskOutcome::Completed { .. }))
                ));
                Ok(())
            })
            .unwrap();
            println!("DONE:phase3");
        }
        other => panic!("unknown phase: {other}"),
    }
}
