//! Layer 1 Benchmark: `bench_zero_ram_park` (mirrors & upgrades Pi Durable `scheduler-memory-bench.ts`).
//! Creates 10,000 parked tasks + 500 subagent cycles AND exercises a real Tokio `CoreShardPool`:
//! loads the workspace, parks an additional live timer conversation, explicitly evicts idle workspace
//! handles via `flush_and_evict_idle()`, checks OS RSS delta (< 10 MB), and verifies the parked
//! timer task wakes up automatically from SQLite via `wake_heap` AFTER eviction!

use std::{
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use oka_ai::ProviderResponse;
use oka_durable::{
    current_process_rss_bytes, ConversationAgentConfig, CoreCommand, CoreShardPool, DurableEngine,
    DurableTx, EffectJob, InboxPriority, LlmCompletion, ParkCondition, ReplayPolicy, ShardConfig,
    SignalKind, SignalWaitKey, SqliteDurableTx, SubmitDraft, SubmitResult, TaskOutcome,
    ToolCompletion,
};
use oka_store::{DbConfig, EventRingHub, ShortName, WorkspaceDb, WorkspaceId};
use smallvec::smallvec;
use tempfile::tempdir;
use tokio::sync::{oneshot, Notify};

fn real_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[tokio::main]
async fn main() {
    println!("=== bench_zero_ram_park (release, real CoreShardPool + Tokio, 10,000 parked + wake verify) ===");
    let dir = tempdir().unwrap();
    let ws = WorkspaceId::new_v7();
    let db_path = dir.path().join(format!("{ws}.sqlite"));

    let mut cfg = ShardConfig::local(dir.path());
    cfg.evict_immediately_when_idle = false;
    let (eff_tx, eff_rx) = flume::unbounded::<EffectJob>();
    let hub = Arc::new(EventRingHub::default());
    let pool = Arc::new(CoreShardPool::start(
        cfg,
        eff_tx,
        hub,
        Arc::new(|_| (ReplayPolicy::Safe, false)),
    ));

    let rss_baseline = current_process_rss_bytes();
    let t0 = Instant::now();

    // Seed 10,000 parked tasks + 500 subagent create/finalize cycles into the workspace DB.
    let conv_id = {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        let conv_id = db
            .atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                Ok(DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0)
                    .unwrap()
                    .id)
            })
            .unwrap();

        for chunk in (0..10_000usize).collect::<Vec<_>>().chunks(250) {
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                for &i in chunk {
                    let wait = if i % 2 == 0 {
                        ParkCondition::Timer {
                            until_ms: 9_999_999_999 + i as i64,
                        }
                    } else {
                        ParkCondition::Signal {
                            keys: smallvec![SignalWaitKey {
                                kind: SignalKind::DecisionResolved,
                                key: ShortName::from(format!("dec_{i}")),
                            }],
                            deadline_ms: Some(9_999_999_999 + i as i64),
                        }
                    };
                    DurableEngine::spawn_parked_task(&mut dtx, conv_id, None, wait, false, i as i64)
                        .unwrap();
                }
                Ok(())
            })
            .unwrap();
        }

        let parent_id = db
            .atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                Ok(DurableEngine::spawn_parked_task(
                    &mut dtx,
                    conv_id,
                    None,
                    ParkCondition::Timer {
                        until_ms: 9_999_999_999,
                    },
                    false,
                    0,
                )
                .unwrap())
            })
            .unwrap();

        for i in 0..500usize {
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let child = DurableEngine::spawn_parked_task(
                    &mut dtx,
                    conv_id,
                    Some(parent_id),
                    ParkCondition::Timer {
                        until_ms: 9_999_999_999,
                    },
                    false,
                    i as i64,
                )
                .unwrap();
                let mut crec = dtx.get_task(child).unwrap().unwrap();
                let mut acts = smallvec::SmallVec::new();
                DurableEngine::finalize_task(
                    &mut dtx,
                    &mut crec,
                    TaskOutcome::Completed {
                        result_bytes: Bytes::from_static(b"ok"),
                    },
                    i as i64,
                    &mut acts,
                )
                .unwrap();
                assert!(!dtx.has_live_owned_child(parent_id).unwrap());
                Ok(())
            })
            .unwrap();
        }
        conv_id
    };

    // Start live effect worker and load the 10k-task workspace inside CoreShardPool.
    let pool_w = Arc::clone(&pool);
    let parked_notify = Arc::new(Notify::new());
    let parked_notify_w = Arc::clone(&parked_notify);
    let (resumed_tx, resumed_rx) = oneshot::channel::<Instant>();
    let resumed_tx_w = Arc::new(std::sync::Mutex::new(Some(resumed_tx)));
    let llm_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let llm_calls_w = Arc::clone(&llm_calls);

    let worker = tokio::spawn(async move {
        while let Ok(job) = eff_rx.recv_async().await {
            match job {
                EffectJob::CallLlm {
                    ws,
                    task_id,
                    epoch,
                    ..
                } => {
                    let n = llm_calls_w.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    if n == 0 {
                        let resp = ProviderResponse::tool_calls([("t1", "timer", Bytes::from_static(b"{}"))]);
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
                        let _ = pool_w
                            .complete_llm_and_wait(
                                ws,
                                task_id,
                                epoch,
                                LlmCompletion::Response(ProviderResponse::text("woke_after_eviction")),
                            )
                            .await;
                        if let Some(tx) = resumed_tx_w.lock().unwrap().take() {
                            let _ = tx.send(Instant::now());
                        }
                    }
                }
                EffectJob::ExecuteTool { ws, dispatch } => {
                    let _ = pool_w.send(
                        ws,
                        CoreCommand::ToolDone {
                            ws,
                            task_id: dispatch.task_id,
                            epoch: dispatch.epoch,
                            completion: ToolCompletion::Park {
                                wait: ParkCondition::Timer {
                                    until_ms: real_now_ms() + 180,
                                },
                            },
                        },
                    );
                    parked_notify_w.notify_one();
                }
                EffectJob::RunCodeMode { .. } => {}
            }
        }
    });

    // Submit a live conversation whose tool parks for 180ms on top of the 10k parked DB.
    let res = pool
        .submit_input(
            ws,
            SubmitDraft {
                conversation_id: conv_id,
                content: Bytes::from_static(b"park and wake"),
                idempotency_key: None,
                priority: InboxPriority::FollowUp,
                keep_on_abort: false,
            },
        )
        .await
        .unwrap();
    assert!(matches!(res, SubmitResult::Started { .. }));
    parked_notify.notified().await;

    // Wait briefly until the ToolDone(Park) commit clears in_flight_effects, then evict idle workspace!
    let mut evicted = 0usize;
    for _ in 0..20 {
        evicted = pool.flush_and_evict_idle().await;
        if evicted >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
    assert!(
        evicted >= 1,
        "CoreShardPool must have loaded and evicted the 10k-parked workspace"
    );

    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let rss_after_evict = current_process_rss_bytes();
    let delta_mb = (rss_after_evict as f64 - rss_baseline as f64) / (1024.0 * 1024.0);
    let db_size_mb = std::fs::metadata(&db_path)
        .map(|m| m.len() as f64 / (1024.0 * 1024.0))
        .unwrap_or(0.0);

    // Verify that AFTER full workspace eviction, CoreShard wake_heap automatically reloads the workspace and finishes!
    let wake_start = Instant::now();
    let woke_at = tokio::time::timeout(Duration::from_secs(3), resumed_rx)
        .await
        .expect("timed out waiting for evicted workspace timer wake-up")
        .expect("wake waiter dropped");
    let wake_ms = woke_at.saturating_duration_since(wake_start).as_secs_f64() * 1000.0;

    println!("setup + 10k park + 500 subagent + shard evict: {elapsed_ms:.2} ms (evicted={evicted})");
    println!("sqlite file size: {db_size_mb:.2} MB");
    println!(
        "RSS baseline={:.2} MB, after_evict={:.2} MB, delta={delta_mb:.2} MB (red line: < 10.0 MB)",
        rss_baseline as f64 / (1024.0 * 1024.0),
        rss_after_evict as f64 / (1024.0 * 1024.0),
    );
    println!("post-eviction automatic wake_heap timer wake latency: {wake_ms:.2} ms");
    assert!(
        delta_mb < 10.0,
        "10k parked RSS delta {delta_mb:.2} MB exceeded 10 MB red line"
    );

    worker.abort();
    let _ = worker.await;
    if let Ok(p) = Arc::try_unwrap(pool) {
        p.shutdown();
    }
}
