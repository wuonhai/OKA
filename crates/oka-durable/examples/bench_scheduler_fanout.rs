//! Layer 1 Benchmark: `bench_scheduler_fanout` (mirrors Pi Durable `scheduler-fanout-bench.ts`).
//! Verifies strict linear O(N) scaling across 250 / 500 / 1000 / 2000 / 4000 parallel nested calls.

use std::time::Instant;

use bytes::Bytes;
use oka_ai::ProviderResponse;
use oka_durable::{
    ConversationAgentConfig, DurableEngine, DurableTx, InboxPriority, LlmCompletion, ReplayPolicy,
    SqliteDurableTx, SubmitDraft, SubmitResult, ToolCompletion,
};
use oka_store::{DbConfig, WorkspaceDb, WorkspaceId};
use smallvec::SmallVec;
use tempfile::tempdir;

fn run_fanout(calls: usize) -> (f64, usize) {
    let dir = tempdir().unwrap();
    let mut db = WorkspaceDb::open_file(dir.path().join("fanout.sqlite"), &DbConfig::new(WorkspaceId::new_v7())).unwrap();
    let mut commits = 0usize;
    let start = Instant::now();

    let (gen_id, child_ids) = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0).unwrap();
            let mut actions = SmallVec::new();
            let SubmitResult::Started { task_id, epoch, .. } = DurableEngine::submit_input(
                &mut dtx,
                SubmitDraft {
                    conversation_id: conv.id,
                    content: Bytes::from_static(b"fanout"),
                    idempotency_key: None,
                    priority: oka_durable::InboxPriority::FollowUp,
                    keep_on_abort: false,
                },
                0,
                &mut actions,
            )
            .unwrap() else {
                panic!("expected started");
            };
            actions.clear();
            let tc = (0..calls).map(|i| (format!("c{i}"), "leaf", Bytes::from_static(b"{}")));
            DurableEngine::on_llm_completed(
                &mut dtx,
                task_id,
                epoch,
                LlmCompletion::Response(ProviderResponse::tool_calls(tc)),
                |_| (ReplayPolicy::Safe, false),
                1,
                &mut actions,
            )
            .unwrap();
            let children: Vec<(oka_store::TaskId, u64)> = actions
                .into_iter()
                .filter_map(|a| match a {
                    oka_durable::EngineAction::ExecuteTool(d) => Some((d.task_id, d.epoch)),
                    _ => None,
                })
                .collect();
            Ok((task_id, children))
        })
        .unwrap();
    commits += 1;
    assert_eq!(child_ids.len(), calls);

    // Complete children in batches of 64 (Group Commit style) to mirror CoreShard behavior.
    for chunk in child_ids.chunks(64) {
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let mut actions = SmallVec::new();
            for &(cid, epoch) in chunk {
                DurableEngine::on_tool_completed(
                    &mut dtx,
                    cid,
                    epoch,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(b"ok"),
                        is_error: false,
                    },
                    2,
                    &mut actions,
                )
                .unwrap();
            }
            Ok(())
        })
        .unwrap();
        commits += 1;
    }

    // Verify parent cleanly woke up and zero children remain live.
    db.atomic_tx_with_counters(|tx, counters| {
        let dtx = SqliteDurableTx::new(tx, counters);
        assert!(!dtx.has_live_owned_child(gen_id).unwrap());
        Ok(())
    })
    .unwrap();

    let _ = InboxPriority::FollowUp;
    (start.elapsed().as_secs_f64() * 1000.0, commits)
}

fn main() {
    println!("=== bench_scheduler_fanout (release, SQLite + O(1) owner index) ===");
    println!("calls | ms       | commits | ms/call | doubling ratio");
    let mut prev: Option<(usize, f64)> = None;
    let mut ms_2000: Option<f64> = None;
    let mut ms_4000: Option<f64> = None;
    for calls in [250usize, 500, 1000, 2000, 4000] {
        let (ms, commits) = run_fanout(calls);
        if calls == 2000 {
            ms_2000 = Some(ms);
        } else if calls == 4000 {
            ms_4000 = Some(ms);
        }
        let ratio = match prev {
            Some((pc, pms)) if calls == pc * 2 => {
                let r = ms / pms.max(0.001);
                format!("{r:.2}x")
            }
            _ => "-".into(),
        };
        println!("{calls:<5} | {ms:>8.2} | {commits:<7} | {:>7.4} | {ratio}", ms / calls as f64);
        prev = Some((calls, ms));
    }
    let ms_2000 = ms_2000.expect("2000-call row recorded");
    let ms_4000 = ms_4000.expect("4000-call row recorded");
    let ratio_4k = ms_4000 / ms_2000.max(0.001);
    assert!(
        ratio_4k <= 2.5,
        "non-linear O(N^2) fanout at 4000 calls: {ratio_4k:.2}x ({ms_2000:.2}ms -> {ms_4000:.2}ms)"
    );
    assert!(ms_4000 < 150.0, "4000-call fanout too slow: {ms_4000:.2} ms");
}
