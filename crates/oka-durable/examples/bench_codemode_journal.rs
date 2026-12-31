//! Layer 1 Benchmark: `bench_codemode_journal` (mirrors Pi Durable `codemode-bench.ts`).
//! A/B compares CallMemo-journaled nested calls vs plain nested calls across N = 10, 50, 200.

use std::time::Instant;

use bytes::Bytes;
use oka_durable::{
    ConversationAgentConfig, DurableEngine, MemoDispatchResult, ReplayPolicy, SqliteDurableTx,
    ToolCompletion,
};
use oka_store::{DbConfig, ShortName, WorkspaceDb, WorkspaceId};
use smallvec::SmallVec;
use tempfile::tempdir;

fn run_ab(use_memo: bool, n: usize) -> (f64, usize) {
    let dir = tempdir().unwrap();
    let mut db = WorkspaceDb::open_file(dir.path().join("cm.sqlite"), &DbConfig::new(WorkspaceId::new_v7())).unwrap();
    let mut commits = 0usize;
    let start = Instant::now();

    let (conv_id, owner_id) = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0).unwrap();
            let owner = DurableEngine::spawn_parked_task(
                &mut dtx,
                conv.id,
                None,
                oka_durable::ParkCondition::Timer { until_ms: i64::MAX },
                false,
                0,
            )
            .unwrap();
            Ok((conv.id, owner))
        })
        .unwrap();
    commits += 1;

    for i in 0..n {
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let mut actions = SmallVec::new();
            if use_memo {
                let MemoDispatchResult::Spawned { child_task_id, .. } =
                    DurableEngine::memo_lookup_or_spawn_tool(
                        &mut dtx,
                        owner_id,
                        conv_id,
                        &format!("echo_{i}"),
                        ShortName::from(format!("c{i}")),
                        ShortName::const_new("echo"),
                        Bytes::from_static(b"{}"),
                        ReplayPolicy::Safe,
                        false,
                        false,
                        false,
                        i as i64,
                        &mut actions,
                    )
                    .unwrap()
                else {
                    panic!("expected spawned");
                };
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    child_task_id,
                    1,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(b"ok"),
                        is_error: false,
                    },
                    i as i64,
                    &mut actions,
                )
                .unwrap();
            } else {
                let tid = DurableEngine::spawn_parked_task(
                    &mut dtx,
                    conv_id,
                    None,
                    oka_durable::ParkCondition::Timer { until_ms: i64::MAX },
                    false,
                    i as i64,
                )
                .unwrap();
                let mut rec = oka_durable::DurableTx::get_task(&dtx, tid).unwrap().unwrap();
                DurableEngine::finalize_task(
                    &mut dtx,
                    &mut rec,
                    oka_durable::TaskOutcome::Completed {
                        result_bytes: Bytes::from_static(b"ok"),
                    },
                    i as i64,
                    &mut actions,
                )
                .unwrap();
            }
            Ok(())
        })
        .unwrap();
        commits += 1;
    }

    (start.elapsed().as_secs_f64() * 1000.0, commits)
}

fn main() {
    println!("=== bench_codemode_journal (release, SQLite A/B) ===");
    println!("N   | mode     | ms       | commits | us/call");
    for n in [10usize, 50, 200] {
        let (ms_memo, c_memo) = run_ab(true, n);
        let (ms_plain, c_plain) = run_ab(false, n);
        println!("{n:<3} | memo     | {ms_memo:>8.2} | {c_memo:<7} | {:>7.1}", ms_memo * 1000.0 / n as f64);
        println!("{n:<3} | plain    | {ms_plain:>8.2} | {c_plain:<7} | {:>7.1}", ms_plain * 1000.0 / n as f64);
    }
}
