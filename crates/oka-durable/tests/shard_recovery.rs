use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use oka_ai::ProviderResponse;
use oka_durable::{
    ConversationAgentConfig, CoreCommand, CoreShardPool, DurableEngine, DurableTx, EffectJob,
    LlmCompletion, ParkCondition, ReplayPolicy, ShardConfig, SqliteDurableTx, TaskKind,
    TaskPhase, TaskRecord, TaskStatus, ToolCompletion, ToolPhase,
};
use oka_store::{DbConfig, EventRingHub, ShortName, WorkspaceDb, WorkspaceId};
use tempfile::tempdir;

fn real_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[tokio::test]
async fn cores_shard_cold_reopen_runs_recover_on_open_and_restores_timer_wakeup() {
    let dir = tempdir().unwrap();
    let ws = WorkspaceId::new_v7();
    let db_path = dir.path().join(format!("{ws}.sqlite"));

    let (safe_task_id, unsafe_task_id, timer_task_id) = {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(
                &mut dtx,
                ConversationAgentConfig::default(),
                None,
                1_000,
            )
            .unwrap();

            // (a) Crashed Safe tool in IntentCommitted -> must auto-resume on CoreShard open.
            let safe_tid = dtx.alloc_task_id().unwrap();
            let safe_phase = TaskPhase::Tool(ToolPhase::IntentCommitted {
                call_id: ShortName::const_new("call_safe"),
                name: ShortName::const_new("read"),
                args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                args_hash: [1u8; 32],
                replay: ReplayPolicy::Safe,
                taint_batch: false,
            });
            dtx.save_task(&TaskRecord {
                id: safe_tid,
                conversation_id: conv.id,
                owner_task_id: None,
                kind: TaskKind::Tool,
                version: 1,
                background: false,
                abort_requested: false,
                status: safe_phase.derived_status(),
                epoch: 1,
                wake_at: None,
                restarts: 0,
                phase: safe_phase,
                started_at: Some(1_000),
                ended_at: None,
            })
            .unwrap();

            // (b) Crashed UnsafeExternal tool in IntentCommitted -> must move to NeedsReview, NEVER auto-execute!
            let unsafe_tid = dtx.alloc_task_id().unwrap();
            let unsafe_phase = TaskPhase::Tool(ToolPhase::IntentCommitted {
                call_id: ShortName::const_new("call_unsafe"),
                name: ShortName::const_new("write"),
                args_json: Bytes::from_static(br#"{"path":"b.txt"}"#),
                args_hash: [2u8; 32],
                replay: ReplayPolicy::UnsafeExternal,
                taint_batch: false,
            });
            dtx.save_task(&TaskRecord {
                id: unsafe_tid,
                conversation_id: conv.id,
                owner_task_id: None,
                kind: TaskKind::Tool,
                version: 1,
                background: false,
                abort_requested: false,
                status: unsafe_phase.derived_status(),
                epoch: 1,
                wake_at: None,
                restarts: 0,
                phase: unsafe_phase,
                started_at: Some(1_000),
                ended_at: None,
            })
            .unwrap();

            // (c) Parked Timer task firing automatically ~80ms after reopen (zero manual ticks).
            let deadline = real_now_ms() + 80;
            let timer_tid = DurableEngine::spawn_parked_task(
                &mut dtx,
                conv.id,
                None,
                ParkCondition::Timer { until_ms: deadline },
                false,
                1_000,
            )
            .unwrap();

            Ok((safe_tid, unsafe_tid, timer_tid))
        })
        .unwrap()
    };

    // Start CoreShardPool with local config (aggressive eviction enabled) on existing DB.
    let cfg = ShardConfig::local(dir.path());
    let (eff_tx, eff_rx) = flume::unbounded::<EffectJob>();
    let hub = Arc::new(EventRingHub::default());
    let pool = Arc::new(CoreShardPool::start(
        cfg,
        eff_tx,
        hub,
        Arc::new(|name| {
            if name == "write" {
                (ReplayPolicy::UnsafeExternal, false)
            } else {
                (ReplayPolicy::Safe, false)
            }
        }),
    ));

    let seen_tools = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let seen_tools_w = Arc::clone(&seen_tools);
    let pool_w = Arc::clone(&pool);
    let worker = tokio::spawn(async move {
        while let Ok(job) = eff_rx.recv_async().await {
            match job {
                EffectJob::ExecuteTool { ws, dispatch } => {
                    seen_tools_w.lock().unwrap().push(dispatch.name.to_string());
                    let _ = pool_w.send(
                        ws,
                        CoreCommand::ToolDone {
                            ws,
                            task_id: dispatch.task_id,
                            epoch: dispatch.epoch,
                            completion: ToolCompletion::Finished {
                                output: Bytes::from_static(b"recovered-ok"),
                                is_error: false,
                            },
                        },
                    );
                }
                EffectJob::CallLlm {
                    ws,
                    task_id,
                    epoch,
                    ..
                } => {
                    let _ = pool_w.complete_llm_and_wait(
                        ws,
                        task_id,
                        epoch,
                        LlmCompletion::Response(ProviderResponse::text("done")),
                    ).await;
                }
                EffectJob::RunCodeMode { .. } => {}
            }
        }
    });

    // Opening the workspace with `ensure_conversation` triggers `recover_on_open()` and restores `earliest_wake_at()`.
    let _conv_id = pool
        .ensure_conversation(ws, ConversationAgentConfig::default())
        .await
        .unwrap();

    // Give wake_heap + worker enough time for both Safe tool recovery AND the 80ms timer fire without manual ticks!
    tokio::time::sleep(Duration::from_millis(350)).await;

    let tools = seen_tools.lock().unwrap().clone();
    assert_eq!(tools, vec!["read".to_string()], "only Safe tool `read` may auto-resume; `write` must NOT auto-execute");

    // Shut down pool and inspect persisted SQLite state directly.
    drop(worker);
    if let Ok(p) = Arc::try_unwrap(pool) {
        p.shutdown();
    }

    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db.atomic_tx_with_counters(|tx, counters| {
        let dtx = SqliteDurableTx::new(tx, counters);
        let safe_rec = dtx.get_task(safe_task_id).unwrap().unwrap();
        assert_eq!(safe_rec.status, TaskStatus::Terminal);
        assert_eq!(safe_rec.restarts, 1);

        let unsafe_rec = dtx.get_task(unsafe_task_id).unwrap().unwrap();
        assert!(matches!(
            unsafe_rec.phase,
            TaskPhase::Tool(ToolPhase::NeedsReview { .. })
        ));
        assert_eq!(unsafe_rec.restarts, 0);

        let timer_rec = dtx.get_task(timer_task_id).unwrap().unwrap();
        assert_eq!(
            timer_rec.status,
            TaskStatus::Terminal,
            "Parked timer MUST have woken and completed automatically via CoreShard wake_heap!"
        );
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn cores_shard_cross_eviction_wake_heap_dedup_prevents_duplicate_ticks() {
    use std::sync::atomic::Ordering;

    let dir = tempdir().unwrap();
    let ws = WorkspaceId::new_v7();
    let db_path = dir.path().join(format!("{ws}.sqlite"));

    // Use a generous window so 15 cold SQLite open/evict cycles finish before expiry on slower Windows NTFS runners.
    let deadline = real_now_ms() + 3_000;
    let timer_task_id = {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(
                &mut dtx,
                ConversationAgentConfig::default(),
                None,
                1_000,
            )
            .unwrap();
            let tid = DurableEngine::spawn_parked_task(
                &mut dtx,
                conv.id,
                None,
                ParkCondition::Timer { until_ms: deadline },
                false,
                1_000,
            )
            .unwrap();
            Ok(tid)
        })
        .unwrap()
    };

    // Aggressive idle eviction enabled: every command reloads and immediately evicts workspace.
    let cfg = ShardConfig::local(dir.path());
    assert!(cfg.evict_immediately_when_idle);
    let (eff_tx, _eff_rx) = flume::unbounded::<EffectJob>();
    let hub = Arc::new(EventRingHub::default());
    let pool = CoreShardPool::start(
        cfg,
        eff_tx,
        hub,
        Arc::new(|_| (ReplayPolicy::Safe, false)),
    );

    // Reload and evict the same workspace 15 times before the timer expires.
    for _ in 0..15 {
        let _ = pool
            .ensure_conversation(ws, ConversationAgentConfig::default())
            .await
            .unwrap();
    }

    assert_eq!(
        pool.stats.wake_heap_pushes.load(Ordering::Relaxed),
        1,
        "repeated evict/reload of the same timer must deduplicate via outer scheduled_wakes"
    );

    // Wait for timer to fire once (past deadline + buffer to catch any duplicate ticks).
    let wait_ms = (deadline - real_now_ms()).max(0) as u64 + 350;
    tokio::time::sleep(Duration::from_millis(wait_ms)).await;

    let ticks = pool.stats.total_ticks.load(Ordering::Relaxed);
    assert_eq!(
        ticks, 1,
        "expected exactly 1 wake tick commit (zero duplicate empty ticks), got {ticks}"
    );

    pool.shutdown();

    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db.atomic_tx_with_counters(|tx, counters| {
        let dtx = SqliteDurableTx::new(tx, counters);
        let timer_rec = dtx.get_task(timer_task_id).unwrap().unwrap();
        assert_eq!(timer_rec.status, TaskStatus::Terminal);
        Ok(())
    })
    .unwrap();
}

#[tokio::test]
async fn cores_shard_run_custom_tx_schedules_timer_and_skips_unrelated_workspace_ticks() {
    use std::sync::atomic::Ordering;

    let dir = tempdir().unwrap();
    let ws_due = WorkspaceId::new_v7();
    let ws_future = WorkspaceId::new_v7();

    let mut cfg = ShardConfig::local(dir.path());
    cfg.evict_immediately_when_idle = false;
    let (eff_tx, _eff_rx) = flume::unbounded::<EffectJob>();
    let hub = Arc::new(EventRingHub::default());
    let pool = CoreShardPool::start(
        cfg,
        eff_tx,
        hub,
        Arc::new(|_| (ReplayPolicy::Safe, false)),
    );

    let c_due = pool
        .ensure_conversation(ws_due, ConversationAgentConfig::default())
        .await
        .unwrap();
    let c_future = pool
        .ensure_conversation(ws_future, ConversationAgentConfig::default())
        .await
        .unwrap();

    // Schedule a far-future timer on ws_future and a short 80ms timer on ws_due via RunCustomTx (0 EngineActions!).
    let now = real_now_ms();
    pool.run_in_tx(ws_future, move |tx, counters, _actions| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        DurableEngine::spawn_parked_task(
            &mut dtx,
            c_future,
            None,
            ParkCondition::Timer {
                until_ms: now + 60_000,
            },
            false,
            now,
        )
        .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
        Ok(())
    })
    .await
    .unwrap();

    let due_tid = pool
        .run_in_tx(ws_due, move |tx, counters, _actions| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            DurableEngine::spawn_parked_task(
                &mut dtx,
                c_due,
                None,
                ParkCondition::Timer {
                    until_ms: now + 80,
                },
                false,
                now,
            )
            .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))
        })
        .await
        .unwrap();

    tokio::time::sleep(Duration::from_millis(220)).await;

    // ws_due timer created inside RunCustomTx MUST have fired automatically!
    let status = pool
        .run_in_tx(ws_due, move |tx, counters, _actions| {
            let dtx = SqliteDurableTx::new(tx, counters);
            Ok(dtx.get_task(due_tid).unwrap().unwrap().status)
        })
        .await
        .unwrap();
    assert_eq!(status, TaskStatus::Terminal);

    // Exactly 1 tick ran (only for ws_due, NOT spurious empty ticks for ws_future!).
    assert_eq!(pool.stats.total_ticks.load(Ordering::Relaxed), 1);
    pool.shutdown();
}
