//! Layer 1 Benchmark: `bench_group_commit` (mirrors Pi Durable `docs/group-commit.md`).
//! Runs a concurrency x simulated flush latency matrix across `CoreShardPool`:
//! latencies: 0, 1, 4, 20 ms  x  concurrency: 1, 8, 32, 64, 128.
//! Each conversation runs `runs_per_conv` sequential runs in parallel with all other
//! conversations; every single run performs: submit -> LLM -> 1 tool -> LLM(Ack) -> commit.
//!
//! Unlike non-blocking dispatch benchmarks, timing on the final LLM completion stops
//! strictly AFTER `CoreShardPool::complete_llm_and_wait` receives SQLite commit confirmation,
//! and asserts `cmds == total_runs * 4` for every cell.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use oka_ai::{ModelKey, ProviderApi, ProviderResponse};
use oka_durable::{
    ConversationAgentConfig, CoreCommand, CoreShardPool, EffectJob, InboxPriority, LlmCompletion,
    ReplayPolicy, ShardConfig, SubmitDraft, SubmitResult, ToolCompletion,
};
use oka_store::{ConversationId, EventRingHub, ShortName, TaskId, WorkspaceId};
use tempfile::tempdir;
use tokio::sync::oneshot;

const BENCH_TOOLS_JSON: &[u8] = br#"[{"name":"echo","description":"Echo tool","input_schema":{"type":"object","properties":{"v":{"type":"string"}},"required":[]}}]"#;

async fn run_cell(flush_ms: u64, convs: usize, strict_sync: bool, assemble_wire: bool) {
    let runs_per_conv = if flush_ms >= 20 { 2 } else { 4 };
    let total_runs = convs * runs_per_conv;
    let dir = tempdir().unwrap();
    let mut cfg = ShardConfig::local(dir.path());
    cfg.strict_sync = strict_sync;
    cfg.simulated_flush_delay = Duration::from_millis(flush_ms);
    cfg.evict_immediately_when_idle = false;

    let (eff_tx, eff_rx) = flume::unbounded::<EffectJob>();
    let hub = Arc::new(EventRingHub::default());
    let pool = Arc::new(CoreShardPool::start(
        cfg,
        eff_tx,
        hub,
        Arc::new(|_| (ReplayPolicy::Safe, false)),
    ));

    let pool_w = Arc::clone(&pool);
    let done_map = Arc::new(Mutex::new(HashMap::<(WorkspaceId, TaskId), bool>::new()));
    let waiters = Arc::new(Mutex::new(HashMap::<ConversationId, oneshot::Sender<Instant>>::new()));
    let wire_calls = Arc::new(AtomicU64::new(0));
    let wire_bytes = Arc::new(AtomicU64::new(0));
    let done_map_w = Arc::clone(&done_map);
    let waiters_w = Arc::clone(&waiters);
    let wire_calls_w = Arc::clone(&wire_calls);
    let wire_bytes_w = Arc::clone(&wire_bytes);

    let worker = tokio::spawn(async move {
        while let Ok(job) = eff_rx.recv_async().await {
            match job {
                EffectJob::CallLlm {
                    ws,
                    conversation_id,
                    task_id,
                    epoch,
                    wire_request,
                    ..
                } => {
                    if assemble_wire {
                        let wire = wire_request
                            .as_ref()
                            .expect("real context assembly path MUST produce PreparedWireRequest");
                        let len = wire.total_bytes as u64;
                        assert!(len > 0, "assembled wire body must be non-empty");
                        wire_calls_w.fetch_add(1, Ordering::Relaxed);
                        wire_bytes_w.fetch_add(len, Ordering::Relaxed);
                    } else {
                        assert!(
                            wire_request.is_none(),
                            "faux-skip baseline should bypass wire assembly"
                        );
                    }
                    let second = {
                        let mut m = done_map_w.lock().unwrap();
                        let entry = m.entry((ws, task_id)).or_insert(false);
                        let prev = *entry;
                        *entry = true;
                        prev
                    };
                    if !second {
                        let resp = ProviderResponse::tool_calls([("c1", "echo", Bytes::from_static(b"{}"))]);
                        let _ = pool_w.send(
                            ws,
                            CoreCommand::LlmDone {
                                ws,
                                task_id,
                                epoch,
                                completion: LlmCompletion::Response(resp),
                            },
                        );
                    } else {
                        let pool_ack = Arc::clone(&pool_w);
                        let waiters_ack = Arc::clone(&waiters_w);
                        tokio::spawn(async move {
                            let resp = ProviderResponse::text("done");
                            let _ = pool_ack
                                .complete_llm_and_wait(
                                    ws,
                                    task_id,
                                    epoch,
                                    LlmCompletion::Response(resp),
                                )
                                .await;
                            if let Some(tx) = waiters_ack.lock().unwrap().remove(&conversation_id) {
                                let _ = tx.send(Instant::now());
                            }
                        });
                    }
                }
                EffectJob::ExecuteTool { ws, dispatch } => {
                    let _ = pool_w.send(
                        ws,
                        CoreCommand::ToolDone {
                            ws,
                            task_id: dispatch.task_id,
                            epoch: dispatch.epoch,
                            completion: ToolCompletion::Finished {
                                output: Bytes::from_static(b"ok"),
                                is_error: false,
                            },
                        },
                    );
                }
                EffectJob::RunCodeMode { .. } => {}
            }
        }
    });

    let ws = WorkspaceId::new_v7();
    let agent_cfg = if assemble_wire {
        ConversationAgentConfig {
            model: ModelKey {
                provider: ShortName::const_new("anthropic"),
                model_id: ShortName::const_new("claude-sonnet-4-20250514"),
                api: ProviderApi::AnthropicMessages,
            },
            system_prompt: "You are oka benchmark agent with real WirePrefixCache context assembly.".into(),
            tools_json: Bytes::from_static(BENCH_TOOLS_JSON),
            ..Default::default()
        }
    } else {
        ConversationAgentConfig::default()
    };
    let mut conv_ids = Vec::with_capacity(convs);
    for _ in 0..convs {
        conv_ids.push(
            pool.ensure_conversation(ws, agent_cfg.clone())
                .await
                .unwrap(),
        );
    }

    let c_before = pool.stats.total_commits.load(std::sync::atomic::Ordering::Relaxed);
    let cmd_before = pool.stats.total_commands.load(std::sync::atomic::Ordering::Relaxed);
    let started = Instant::now();

    let mut join_set = tokio::task::JoinSet::new();
    for (i, &cid) in conv_ids.iter().enumerate() {
        let p = Arc::clone(&pool);
        let w = Arc::clone(&waiters);
        join_set.spawn(async move {
            let mut lats = Vec::with_capacity(runs_per_conv);
            for round in 0..runs_per_conv {
                let (tx, rx) = oneshot::channel();
                w.lock().unwrap().insert(cid, tx);
                let s = Instant::now();
                let res = p
                    .submit_input(
                        ws,
                        SubmitDraft {
                            conversation_id: cid,
                            content: Bytes::from(format!("c{i}-r{round}")),
                            idempotency_key: None,
                            priority: InboxPriority::FollowUp,
                            keep_on_abort: false,
                        },
                    )
                    .await
                    .unwrap();
                assert!(matches!(res, SubmitResult::Started { .. }));
                let end = rx.await.unwrap();
                lats.push(end.saturating_duration_since(s).as_secs_f64() * 1000.0);
            }
            lats
        });
    }

    let mut latencies = Vec::with_capacity(total_runs);
    while let Some(res) = join_set.join_next().await {
        latencies.extend(res.unwrap());
    }

    let total_s = started.elapsed().as_secs_f64();
    let commits = pool.stats.total_commits.load(std::sync::atomic::Ordering::Relaxed) - c_before;
    let cmds = pool.stats.total_commands.load(std::sync::atomic::Ordering::Relaxed) - cmd_before;
    assert_eq!(
        cmds,
        (total_runs * 4) as u64,
        "all SubmitInput + LlmDone + ToolDone + LlmDoneAck commands must be committed"
    );
    if assemble_wire {
        assert_eq!(
            wire_calls.load(Ordering::Relaxed),
            (total_runs * 2) as u64,
            "every LLM call in wire-cache mode must assemble PreparedWireRequest"
        );
    }
    latencies.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let p50 = latencies[latencies.len() / 2];
    let p95 = latencies[(latencies.len() * 95 / 100).min(latencies.len() - 1)];
    let runs_per_s = total_runs as f64 / total_s.max(0.000_001);
    let avg_batch = cmds as f64 / commits.max(1) as f64;
    let sync_lbl = if strict_sync { "FULL  " } else { "NORMAL" };
    let mode_lbl = if assemble_wire { "wire-cache" } else { "faux-skip " };
    let avg_wire_b = if assemble_wire {
        wire_bytes.load(Ordering::Relaxed) / wire_calls.load(Ordering::Relaxed).max(1)
    } else {
        0
    };

    println!(
        "{mode_lbl} | {sync_lbl} | {flush_ms:>8} | {convs:>5} | {runs_per_s:>9.1} | {p50:>7.2} | {p95:>7.2} | {avg_batch:>9.2} | {commits:>7} | {cmds:>5} | {avg_wire_b}"
    );

    worker.abort();
    let _ = worker.await;
    if let Ok(p) = Arc::try_unwrap(pool) {
        p.shutdown();
    }
}

#[tokio::main]
async fn main() {
    println!("=== bench_group_commit (release, commit-synchronized CoreShard Group Commit) ===");
    println!("mode       | sync   | flush_ms | convs | runs/s    | p50_ms  | p95_ms  | avg_batch | commits |  cmds | avg_wire_B");

    for &flush_ms in &[0u64, 1, 4, 20] {
        for &convs in &[1usize, 8, 32, 64, 128] {
            run_cell(flush_ms, convs, false, false).await;
        }
    }

    println!("--- real context assembly (load_conversation_context + WirePrefixCache) comparison ---");
    for &(flush_ms, convs) in &[(0u64, 1usize), (0, 32), (4, 32), (4, 128)] {
        run_cell(flush_ms, convs, false, false).await;
        run_cell(flush_ms, convs, false, true).await;
    }

    println!("--- strict_sync=true (WAL synchronous=FULL) spot matrix ---");
    for &(flush_ms, convs) in &[(0u64, 32usize), (4, 32), (4, 128)] {
        run_cell(flush_ms, convs, true, true).await;
    }
}
