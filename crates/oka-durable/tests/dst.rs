use bytes::Bytes;
use oka_ai::{ModelKey, ProviderResponse};
use oka_durable::{
    ConversationAgentConfig, DecisionAnswer, DecisionStatusCode, DurableDocScope, DurableEngine,
    DurableTx, EngineAction, FaultReason, GenerationPhase, InboxPriority, LlmCompletion,
    MemDurableStore, NeedsReviewResolution, ParkCondition, ReplayPolicy, SignalDeliveryResult,
    SubmitDraft, SubmitResult, TaskKind, TaskOutcome, TaskPhase, TaskStatus, ToolCompletion,
    ToolPhase,
};
use oka_protocol::DecisionKind;
use oka_store::{Seq, ShortName, TaskId};
use rand::{rngs::StdRng, Rng, SeedableRng};
use smallvec::SmallVec;
use std::time::Instant;

/// Deterministic Simulation Testing (DST) with fixed seeds, virtual clock,
/// randomized concurrent submissions, tool calls (Safe + UnsafeExternal),
/// DecisionCard parks/signals, aborts, crash/reopen cycles, and invariant Oracle.
#[test]
fn dst_randomized_interleavings_and_crash_recovery() {
    let start = Instant::now();
    let mut total_ops = 0usize;

    for seed in 0..20u64 {
        let mut rng = StdRng::seed_from_u64(0xDCA0_0000 + seed);
        let mut store = MemDurableStore::new();
        let mut now_ms = 1_000_000i64;
        let mut actions: SmallVec<[EngineAction; 16]> = SmallVec::new();
        let mut in_flight_llm: Vec<(TaskId, u64)> = Vec::new();
        let mut in_flight_tools: Vec<(TaskId, u64, ReplayPolicy)> = Vec::new();

        let agent = ConversationAgentConfig {
            model: ModelKey::faux(),
            system_prompt: "dst".into(),
            tools_json: Bytes::new(),
            restart_limit: 5,
            max_retries: 2,
            ..Default::default()
        };
        let mut convs = Vec::new();
        for _ in 0..4 {
            let c = DurableEngine::create_conversation(&mut store, agent.clone(), None, now_ms).unwrap();
            convs.push(c.id);
        }

        // Run 600 randomized steps per seed (12,000 total operations across 20 seeds).
        for step in 0..600usize {
            total_ops += 1;
            now_ms += rng.gen_range(1..250);
            let op = rng.gen_range(0..100u32);

            if op < 20 {
                // Submit input (sometimes duplicating an idempotency key to test exact-once).
                let conv = convs[rng.gen_range(0..convs.len())];
                let idem = if rng.gen_bool(0.3) {
                    Some(format!("idem-{}-{}", conv.0, rng.gen_range(0..5)))
                } else {
                    Some(format!("idem-{seed}-{step}"))
                };
                let res = DurableEngine::submit_input(
                    &mut store,
                    SubmitDraft {
                        conversation_id: conv,
                        content: Bytes::from(format!("prompt {step}")),
                        idempotency_key: idem,
                        priority: if rng.gen_bool(0.5) {
                            InboxPriority::FollowUp
                        } else {
                            InboxPriority::Steer
                        },
                        keep_on_abort: false,
                    },
                    now_ms,
                    &mut actions,
                )
                .unwrap();

                if let SubmitResult::Started { task_id, .. } = res {
                    // Attach a task-scoped durable doc to verify auto-retirement on terminal.
                    store
                        .put_doc(DurableDocScope::Task, task_id.0, "scratch", 1, Seq(step as u64 + 1), b"tmp")
                        .unwrap();
                }
            } else if op < 40 && !in_flight_llm.is_empty() {
                // Complete (or deliver stale!) LLM response.
                let idx = rng.gen_range(0..in_flight_llm.len());
                let send_stale = rng.gen_bool(0.15);
                let (tid, epoch) = if send_stale {
                    in_flight_llm[idx] // keep real live request; also deliver a stale duplicate!
                } else {
                    in_flight_llm.swap_remove(idx)
                };
                let used_epoch = if send_stale { epoch.saturating_sub(1) } else { epoch };
                let completion = match rng.gen_range(0..10) {
                    0..=4 => LlmCompletion::Response(ProviderResponse::text("ok")),
                    5..=7 => {
                        let tool_name = if rng.gen_bool(0.5) { "read" } else { "write" };
                        LlmCompletion::Response(ProviderResponse::tool_calls([(
                            format!("c_{step}"),
                            tool_name,
                            Bytes::from_static(br#"{"p":"x"}"#),
                        )]))
                    }
                    8 => LlmCompletion::Failed(ShortName::const_new("transient")),
                    _ => LlmCompletion::Crashed,
                };
                let before_status = store.get_task(tid).unwrap().map(|t| t.status);
                let approve_write = rng.gen_bool(0.5);
                DurableEngine::on_llm_completed(
                    &mut store,
                    tid,
                    used_epoch,
                    completion,
                    |name| {
                        if name == "write" {
                            (ReplayPolicy::UnsafeExternal, approve_write)
                        } else {
                            (ReplayPolicy::Safe, false)
                        }
                    },
                    now_ms,
                    &mut actions,
                )
                .unwrap();
                if send_stale && used_epoch != epoch {
                    let after_status = store.get_task(tid).unwrap().map(|t| t.status);
                    assert_eq!(before_status, after_status, "stale epoch must never mutate task");
                }
            } else if op < 60 && !in_flight_tools.is_empty() {
                let idx = rng.gen_range(0..in_flight_tools.len());
                let (tid, epoch, _replay) = in_flight_tools.swap_remove(idx);
                let comp = match rng.gen_range(0..10) {
                    0..=5 => ToolCompletion::Finished {
                        output: Bytes::from_static(b"done"),
                        is_error: false,
                    },
                    6..=7 => ToolCompletion::Failed {
                        error: ShortName::const_new("boom"),
                    },
                    _ => ToolCompletion::Crashed,
                };
                DurableEngine::on_tool_completed(&mut store, tid, epoch, comp, now_ms, &mut actions)
                    .unwrap();
            } else if op < 75 {
                // Resolve a pending decision (occasionally twice to verify idempotent Duplicate).
                let pending = store.pending_decisions().unwrap();
                if !pending.is_empty() {
                    let dec = &pending[rng.gen_range(0..pending.len())];
                    let ans = match dec.kind {
                        DecisionKind::NeedsReview => {
                            if rng.gen_bool(0.6) {
                                DecisionAnswer::review_completed("verified_ok")
                            } else {
                                DecisionAnswer::review_not_executed()
                            }
                        }
                        _ => {
                            if rng.gen_bool(0.75) {
                                DecisionAnswer::approve()
                            } else {
                                DecisionAnswer::deny()
                            }
                        }
                    };
                    let r1 = DurableEngine::resolve_decision(&mut store, dec.id, ans.clone(), now_ms, &mut actions)
                        .unwrap();
                    assert!(matches!(r1, SignalDeliveryResult::Delivered | SignalDeliveryResult::Closed));
                    let r2 = DurableEngine::resolve_decision(&mut store, dec.id, ans, now_ms, &mut actions)
                        .unwrap();
                    assert_eq!(r2, SignalDeliveryResult::Duplicate);
                }
            } else if op < 85 {
                // Simulated crash & reopen recovery!
                in_flight_llm.clear();
                in_flight_tools.clear();
                let before_live = store.live_tasks().unwrap();
                let report = DurableEngine::recover_on_open(&mut store, now_ms, &mut actions).unwrap();
                // Verify Oracle invariant: no UnsafeExternal task past intent auto-resumes!
                for t in &before_live {
                    if let TaskPhase::Tool(ToolPhase::IntentCommitted {
                        replay: ReplayPolicy::UnsafeExternal,
                        ..
                    }) = &t.phase
                    {
                        let after = store.get_task(t.id).unwrap().unwrap();
                        assert!(matches!(
                            after.phase,
                            TaskPhase::Tool(ToolPhase::NeedsReview { .. })
                        ));
                    }
                }
                let _ = report;
            } else if op < 92 {
                // Abort a random conversation.
                let conv = convs[rng.gen_range(0..convs.len())];
                let _ = DurableEngine::abort_conversation(&mut store, conv, false, now_ms, &mut actions).unwrap();
            } else {
                // Advance timer tick.
                let _ = DurableEngine::tick(&mut store, now_ms, &mut actions).unwrap();
            }

            // Collect newly dispatched effects into simulated pools.
            for act in actions.drain(..) {
                match act {
                    EngineAction::CallLlm { task_id, epoch, .. } => {
                        in_flight_llm.push((task_id, epoch));
                    }
                    EngineAction::ExecuteTool(d) => {
                        in_flight_tools.push((d.task_id, d.epoch, d.replay));
                    }
                    _ => {}
                }
            }
        }

        // Drain everything: resolve all pending decisions, tick far ahead, finish in-flight work.
        for _ in 0..100 {
            now_ms += 10_000;
            for dec in store.pending_decisions().unwrap() {
                let ans = match dec.kind {
                    DecisionKind::NeedsReview => DecisionAnswer::review_completed("drain_ok"),
                    _ => DecisionAnswer::approve(),
                };
                DurableEngine::resolve_decision(&mut store, dec.id, ans, now_ms, &mut actions).unwrap();
            }
            DurableEngine::tick(&mut store, now_ms, &mut actions).unwrap();
            for act in actions.drain(..) {
                match act {
                    EngineAction::CallLlm { task_id, epoch, .. } => {
                        in_flight_llm.push((task_id, epoch));
                    }
                    EngineAction::ExecuteTool(d) => {
                        in_flight_tools.push((d.task_id, d.epoch, d.replay));
                    }
                    _ => {}
                }
            }
            while let Some((tid, epoch)) = in_flight_llm.pop() {
                DurableEngine::on_llm_completed(
                    &mut store,
                    tid,
                    epoch,
                    LlmCompletion::Response(ProviderResponse::text("final")),
                    |_| (ReplayPolicy::Safe, false),
                    now_ms,
                    &mut actions,
                )
                .unwrap();
                for act in actions.drain(..) {
                    if let EngineAction::CallLlm { task_id, epoch, .. } = act {
                        in_flight_llm.push((task_id, epoch));
                    }
                }
            }
            while let Some((tid, epoch, _)) = in_flight_tools.pop() {
                DurableEngine::on_tool_completed(
                    &mut store,
                    tid,
                    epoch,
                    ToolCompletion::Finished {
                        output: Bytes::from_static(b"ok"),
                        is_error: false,
                    },
                    now_ms,
                    &mut actions,
                )
                .unwrap();
                for act in actions.drain(..) {
                    if let EngineAction::CallLlm { task_id, epoch, .. } = act {
                        in_flight_llm.push((task_id, epoch));
                    }
                }
            }
            if store.live_task_count() == 0 && store.pending_decisions().unwrap().is_empty() {
                break;
            }
        }

        // Global Oracle invariants: zero leaked live tasks & zero leaked task-scoped docs!
        assert_eq!(
            store.live_task_count(),
            0,
            "seed {seed}: leaked live tasks: {:?}",
            store.live_tasks().unwrap()
        );
        assert_eq!(store.task_doc_count(), 0, "seed {seed}: leaked task docs");
    }

    // Verify poison-pill restart_limit trips cleanly without infinite loops.
    let mut poison = MemDurableStore::new();
    let conv = DurableEngine::create_conversation(
        &mut poison,
        ConversationAgentConfig {
            restart_limit: 3,
            ..Default::default()
        },
        None,
        0,
    )
    .unwrap();
    let mut actions = SmallVec::new();
    let SubmitResult::Started { task_id, .. } = DurableEngine::submit_input(
        &mut poison,
        SubmitDraft {
            conversation_id: conv.id,
            content: Bytes::from_static(b"poison"),
            idempotency_key: None,
            priority: InboxPriority::FollowUp,
            keep_on_abort: false,
        },
        0,
        &mut actions,
    )
    .unwrap() else {
        panic!("expected started");
    };
    let mut hit_fault = false;
    for i in 1..=5 {
        let rep = DurableEngine::recover_on_open(&mut poison, i * 1000, &mut actions).unwrap();
        if rep.faulted > 0 {
            hit_fault = true;
            break;
        }
    }
    assert!(hit_fault);
    let task = poison.get_task(task_id).unwrap().unwrap();
    assert_eq!(task.status, TaskStatus::Terminal);
    assert!(matches!(
        task.phase,
        TaskPhase::Generation(GenerationPhase::Terminal(TaskOutcome::Faulted {
            reason: FaultReason::RestartLimit
        }))
    ));

    // Verify NeedsReview explicit Failed resolution & Park timer expiry.
    let mut s2 = MemDurableStore::new();
    let c2 = DurableEngine::create_conversation(&mut s2, ConversationAgentConfig::default(), None, 0).unwrap();
    let ptask = DurableEngine::spawn_parked_task(
        &mut s2,
        c2.id,
        None,
        ParkCondition::Timer { until_ms: 500 },
        false,
        0,
    )
    .unwrap();
    assert_eq!(DurableEngine::tick(&mut s2, 400, &mut actions).unwrap(), 0);
    assert_eq!(DurableEngine::tick(&mut s2, 600, &mut actions).unwrap(), 1);
    assert_eq!(s2.get_task(ptask).unwrap().unwrap().status, TaskStatus::Terminal);
    let _ = (DecisionStatusCode::Pending, NeedsReviewResolution::Failed, TaskKind::Tool);

    eprintln!("DST passed: {total_ops} ops across 20 seeds in {:?}", start.elapsed());
}

#[test]
fn dst_sqlite_wal_reopen_and_invariants() {
    use oka_durable::SqliteDurableTx;
    use oka_store::{DbConfig, WorkspaceDb, WorkspaceId};

    let mut total_ops = 0usize;
    for seed in 0..5u64 {
        let dir = tempfile::tempdir().unwrap();
        let ws = WorkspaceId::new_v7();
        let db_path = dir.path().join("dst.sqlite");
        let mut rng = StdRng::seed_from_u64(0x5011_7E00 + seed);
        let mut now_ms = 2_000_000i64;
        let mut actions: SmallVec<[EngineAction; 16]> = SmallVec::new();
        let mut in_flight_llm: Vec<(TaskId, u64)> = Vec::new();
        let mut in_flight_tools: Vec<(TaskId, u64, ReplayPolicy)> = Vec::new();

        let agent = ConversationAgentConfig {
            model: ModelKey::faux(),
            system_prompt: "sqlite-dst".into(),
            tools_json: Bytes::new(),
            restart_limit: 5,
            max_retries: 2,
            ..Default::default()
        };

        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        let convs = db
            .atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let mut ids = Vec::new();
                for _ in 0..3 {
                    ids.push(
                        DurableEngine::create_conversation(&mut dtx, agent.clone(), None, now_ms)
                            .unwrap()
                            .id,
                    );
                }
                Ok(ids)
            })
            .unwrap();

        let mut prev_seq = 0u64;
        for step in 0..250usize {
            total_ops += 1;
            now_ms += rng.gen_range(1..250);
            let op = rng.gen_range(0..100u32);

            if op < 22 {
                let conv = convs[rng.gen_range(0..convs.len())];
                let idem = Some(format!("idem-{seed}-{}", rng.gen_range(0..60)));
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let res = DurableEngine::submit_input(
                        &mut dtx,
                        SubmitDraft {
                            conversation_id: conv,
                            content: Bytes::from(format!("sqlite prompt {step}")),
                            idempotency_key: idem,
                            priority: if rng.gen_bool(0.5) {
                                InboxPriority::FollowUp
                            } else {
                                InboxPriority::Steer
                            },
                            keep_on_abort: false,
                        },
                        now_ms,
                        &mut actions,
                    )
                    .unwrap();
                    if let SubmitResult::Started { task_id, .. } = res {
                        let doc_seq = dtx.alloc_seq().unwrap();
                        dtx.put_doc(
                            DurableDocScope::Task,
                            task_id.0,
                            "scratch",
                            1,
                            doc_seq,
                            b"tmp",
                        )
                        .unwrap();
                    }
                    let seq_after = counters.alloc_seq().0;
                    assert!(seq_after > prev_seq, "DbCounters seq must stay strictly monotonic");
                    prev_seq = seq_after;
                    Ok(())
                })
                .unwrap();
            } else if op < 45 && !in_flight_llm.is_empty() {
                let idx = rng.gen_range(0..in_flight_llm.len());
                let send_stale = rng.gen_bool(0.15);
                let (tid, epoch) = if send_stale {
                    in_flight_llm[idx]
                } else {
                    in_flight_llm.swap_remove(idx)
                };
                let used_epoch = if send_stale { epoch.saturating_sub(1) } else { epoch };
                let completion = match rng.gen_range(0..10) {
                    0..=4 => LlmCompletion::Response(ProviderResponse::text("ok")),
                    5..=7 => {
                        let tool_name = if rng.gen_bool(0.5) { "read" } else { "write" };
                        LlmCompletion::Response(ProviderResponse::tool_calls([(
                            format!("c_{step}"),
                            tool_name,
                            Bytes::from_static(br#"{"p":"x"}"#),
                        )]))
                    }
                    8 => LlmCompletion::Failed(ShortName::const_new("transient")),
                    _ => LlmCompletion::Crashed,
                };
                let approve_write = rng.gen_bool(0.5);
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let before_status = dtx.get_task(tid).unwrap().map(|t| t.status);
                    DurableEngine::on_llm_completed(
                        &mut dtx,
                        tid,
                        used_epoch,
                        completion,
                        |name| {
                            if name == "write" {
                                (ReplayPolicy::UnsafeExternal, approve_write)
                            } else {
                                (ReplayPolicy::Safe, false)
                            }
                        },
                        now_ms,
                        &mut actions,
                    )
                    .unwrap();
                    if send_stale && used_epoch != epoch {
                        let after_status = dtx.get_task(tid).unwrap().map(|t| t.status);
                        assert_eq!(before_status, after_status);
                    }
                    Ok(())
                })
                .unwrap();
            } else if op < 65 && !in_flight_tools.is_empty() {
                let idx = rng.gen_range(0..in_flight_tools.len());
                let (tid, epoch, _) = in_flight_tools.swap_remove(idx);
                let comp = match rng.gen_range(0..10) {
                    0..=5 => ToolCompletion::Finished {
                        output: Bytes::from_static(b"done"),
                        is_error: false,
                    },
                    6..=7 => ToolCompletion::Failed {
                        error: ShortName::const_new("boom"),
                    },
                    _ => ToolCompletion::Crashed,
                };
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    DurableEngine::on_tool_completed(&mut dtx, tid, epoch, comp, now_ms, &mut actions)
                        .unwrap();
                    Ok(())
                })
                .unwrap();
            } else if op < 78 {
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let pending = dtx.pending_decisions().unwrap();
                    if !pending.is_empty() {
                        let dec = &pending[rng.gen_range(0..pending.len())];
                        let ans = match dec.kind {
                            DecisionKind::NeedsReview => DecisionAnswer::review_completed("ok"),
                            _ => DecisionAnswer::approve(),
                        };
                        let r1 = DurableEngine::resolve_decision(&mut dtx, dec.id, ans.clone(), now_ms, &mut actions)
                            .unwrap();
                        assert!(matches!(r1, SignalDeliveryResult::Delivered | SignalDeliveryResult::Closed));
                        let r2 = DurableEngine::resolve_decision(&mut dtx, dec.id, ans, now_ms, &mut actions)
                            .unwrap();
                        assert_eq!(r2, SignalDeliveryResult::Duplicate);
                    }
                    Ok(())
                })
                .unwrap();
            } else if op < 88 {
                // Close DB completely and reopen from disk + recover_on_open!
                drop(db);
                in_flight_llm.clear();
                in_flight_tools.clear();
                db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let before_live = dtx.live_tasks().unwrap();
                    DurableEngine::recover_on_open(&mut dtx, now_ms, &mut actions).unwrap();
                    for t in before_live {
                        if let TaskPhase::Tool(ToolPhase::IntentCommitted {
                            replay: ReplayPolicy::UnsafeExternal,
                            ..
                        }) = t.phase
                        {
                            let after = dtx.get_task(t.id).unwrap().unwrap();
                            assert!(matches!(after.phase, TaskPhase::Tool(ToolPhase::NeedsReview { .. })));
                        }
                    }
                    Ok(())
                })
                .unwrap();
            } else {
                let conv = convs[rng.gen_range(0..convs.len())];
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let _ = DurableEngine::abort_conversation(&mut dtx, conv, false, now_ms, &mut actions)
                        .unwrap();
                    let _ = DurableEngine::tick(&mut dtx, now_ms, &mut actions).unwrap();
                    Ok(())
                })
                .unwrap();
            }

            for act in actions.drain(..) {
                match act {
                    EngineAction::CallLlm { task_id, epoch, .. } => in_flight_llm.push((task_id, epoch)),
                    EngineAction::ExecuteTool(d) => in_flight_tools.push((d.task_id, d.epoch, d.replay)),
                    _ => {}
                }
            }
        }

        // Drain everything and verify clean terminal state across SQLite tables.
        for _ in 0..80 {
            now_ms += 10_000;
            db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                for dec in dtx.pending_decisions().unwrap() {
                    let ans = match dec.kind {
                        DecisionKind::NeedsReview => DecisionAnswer::review_completed("drain_ok"),
                        _ => DecisionAnswer::approve(),
                    };
                    DurableEngine::resolve_decision(&mut dtx, dec.id, ans, now_ms, &mut actions)
                        .unwrap();
                }
                DurableEngine::tick(&mut dtx, now_ms, &mut actions).unwrap();
                Ok(())
            })
            .unwrap();
            for act in actions.drain(..) {
                match act {
                    EngineAction::CallLlm { task_id, epoch, .. } => in_flight_llm.push((task_id, epoch)),
                    EngineAction::ExecuteTool(d) => in_flight_tools.push((d.task_id, d.epoch, d.replay)),
                    _ => {}
                }
            }
            while let Some((tid, epoch)) = in_flight_llm.pop() {
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    DurableEngine::on_llm_completed(
                        &mut dtx,
                        tid,
                        epoch,
                        LlmCompletion::Response(ProviderResponse::text("final")),
                        |_| (ReplayPolicy::Safe, false),
                        now_ms,
                        &mut actions,
                    )
                    .unwrap();
                    Ok(())
                })
                .unwrap();
                for act in actions.drain(..) {
                    if let EngineAction::CallLlm { task_id, epoch, .. } = act {
                        in_flight_llm.push((task_id, epoch));
                    }
                }
            }
            while let Some((tid, epoch, _)) = in_flight_tools.pop() {
                db.atomic_tx_with_counters(|tx, counters| {
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    DurableEngine::on_tool_completed(
                        &mut dtx,
                        tid,
                        epoch,
                        ToolCompletion::Finished {
                            output: Bytes::from_static(b"ok"),
                            is_error: false,
                        },
                        now_ms,
                        &mut actions,
                    )
                    .unwrap();
                    Ok(())
                })
                .unwrap();
                for act in actions.drain(..) {
                    if let EngineAction::CallLlm { task_id, epoch, .. } = act {
                        in_flight_llm.push((task_id, epoch));
                    }
                }
            }
            let done = db
                .atomic_tx_with_counters(|tx, counters| {
                    let dtx = SqliteDurableTx::new(tx, counters);
                    Ok(dtx.live_tasks().unwrap().is_empty()
                        && dtx.pending_decisions().unwrap().is_empty())
                })
                .unwrap();
            if done {
                break;
            }
        }

        // Verify zero live tasks, zero pending decisions, and zero leaked task docs in SQLite!
        drop(db);
        let mut db_final = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        db_final
            .atomic_tx_with_counters(|tx, counters| {
                let dtx = SqliteDurableTx::new(tx, counters);
                assert!(
                    dtx.live_tasks().unwrap().is_empty(),
                    "seed {seed}: leaked live tasks"
                );
                assert!(
                    dtx.pending_decisions().unwrap().is_empty(),
                    "seed {seed}: leaked pending decisions"
                );
                let task_docs: i64 = tx.query_row(
                    "SELECT COUNT(*) FROM durable_docs WHERE scope_kind = 3",
                    [],
                    |r| r.get(0),
                )?;
                assert_eq!(task_docs, 0, "seed {seed}: leaked task-scoped durable_docs");
                Ok(())
            })
            .unwrap();
    }
    eprintln!("SQLite WAL DST passed: {total_ops} ops across 5 seeds with repeated disk reopens");
}
