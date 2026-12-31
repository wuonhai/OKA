//! `oka-durable` — Native durable execution kernel combining Pi Durable's
//! Effect Sandwich / Park+Signal / CallMemo replay with tiered
//! `NeedsReview` crash recovery and single-writer sharded Group Commit.

pub mod engine;
pub mod loop_guard;
pub mod shard;
pub mod tx;
pub mod types;

pub use engine::*;
pub use loop_guard::*;
pub use shard::*;
pub use tx::*;
pub use types::*;

#[cfg(test)]
mod tests {
    use std::sync::{atomic::Ordering, Arc};

    use bytes::Bytes;
    use oka_ai::ProviderResponse;
    use oka_protocol::DecisionKind;
    use oka_store::{EventRingHub, ShortName, WorkspaceId};
    use smallvec::SmallVec;

    use crate::{
        engine::{DurableEngine, MemoDispatchResult},
        loop_guard::LOOP_GUARD_PREFIX,
        shard::{CoreCommand, CoreShardPool, ShardConfig},
        tx::{DurableTx, MemDurableStore},
        types::{
            ConversationAgentConfig, DecisionAnswer, DurableDocScope, EngineAction, FaultReason,
            GenerationPhase, InboxPriority, LlmCompletion, ReplayPolicy, SubmitDraft,
            SubmitResult, TaskOutcome, TaskPhase, TaskStatus, ToolCompletion,
        },
    };

    fn draft(conv_id: oka_store::ConversationId, text: &str, prio: InboxPriority, keep: bool, key: Option<&str>) -> SubmitDraft {
        SubmitDraft {
            conversation_id: conv_id,
            content: Bytes::copy_from_slice(text.as_bytes()),
            idempotency_key: key.map(str::to_string),
            priority: prio,
            keep_on_abort: keep,
        }
    }

    #[test]
    fn fork_conversation_inherits_prefix_and_isolates_future_entries() {
        let mut tx = MemDurableStore::new();
        let parent = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id: t1, entry_id: e1, epoch: ep1 } =
            DurableEngine::submit_input(&mut tx, draft(parent.id, "p1", InboxPriority::FollowUp, false, None), 2, &mut actions).unwrap()
        else {
            panic!("expected started");
        };
        DurableEngine::on_llm_completed(
            &mut tx,
            t1,
            ep1,
            LlmCompletion::Response(ProviderResponse::text("a1")),
            |_| (ReplayPolicy::Safe, false),
            3,
            &mut actions,
        )
        .unwrap();

        let fork_entry = DurableEngine::load_conversation_context(&tx, parent.id).unwrap().last().unwrap().id;
        assert!(fork_entry.0 > e1.0);
        let child = DurableEngine::fork_conversation(&mut tx, parent.id, fork_entry, None, 4).unwrap();
        assert_ne!(child.provider_session_uuid, parent.provider_session_uuid);

        // Append new turn on parent after fork point.
        DurableEngine::submit_input(&mut tx, draft(parent.id, "p2_only_parent", InboxPriority::FollowUp, false, None), 5, &mut actions).unwrap();
        // Append new turn on child.
        DurableEngine::submit_input(&mut tx, draft(child.id, "c2_only_child", InboxPriority::FollowUp, false, None), 6, &mut actions).unwrap();

        let parent_ctx: Vec<String> = DurableEngine::load_conversation_context(&tx, parent.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match &e.canonical.blocks[0] {
                oka_ai::CanonicalBlock::Text(b) => Some(String::from_utf8_lossy(b).into_owned()),
                _ => None,
            })
            .collect();
        let child_ctx: Vec<String> = DurableEngine::load_conversation_context(&tx, child.id)
            .unwrap()
            .into_iter()
            .filter_map(|e| match &e.canonical.blocks[0] {
                oka_ai::CanonicalBlock::Text(b) => Some(String::from_utf8_lossy(b).into_owned()),
                _ => None,
            })
            .collect();

        assert_eq!(parent_ctx, vec!["p1", "a1", "p2_only_parent"]);
        assert_eq!(child_ctx, vec!["p1", "a1", "c2_only_child"]);
    }

    #[test]
    fn inbox_priority_and_promotion_order() {
        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { .. } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "active", InboxPriority::FollowUp, false, None), 2, &mut actions).unwrap()
        else {
            panic!("expected started");
        };

        let SubmitResult::Queued { inbox_id: f_id } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "followup_keep", InboxPriority::FollowUp, true, Some("k1")), 3, &mut actions).unwrap()
        else {
            panic!("expected queued");
        };
        let SubmitResult::Queued { inbox_id: s_id } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "steer_drop", InboxPriority::Steer, false, Some("k2")), 4, &mut actions).unwrap()
        else {
            panic!("expected queued");
        };

        // Promote followup_keep to Interrupt while keeping its original ID.
        assert!(DurableEngine::promote_inbox_item(&mut tx, conv.id, f_id, InboxPriority::Interrupt).unwrap());
        let pending = tx.pending_inbox(conv.id).unwrap();
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].id, f_id);
        assert_eq!(pending[0].priority, InboxPriority::Interrupt);
        assert_eq!(pending[1].id, s_id);

        // Abort respects keep_on_abort: steer_drop is withdrawn, followup_keep survives!
        let withdrawn = DurableEngine::abort_conversation(&mut tx, conv.id, false, 5, &mut actions).unwrap();
        assert_eq!(withdrawn.len(), 1);
        assert_eq!(withdrawn[0].id, s_id);
        let remaining = tx.pending_inbox(conv.id).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, f_id);
    }

    #[test]
    fn length_truncation_continue_and_regenerate() {
        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();

        // Case 1: continue appends a continuation user entry.
        let SubmitResult::Started { task_id: t1, entry_id: e1, epoch: ep1 } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "write essay", InboxPriority::FollowUp, false, None), 2, &mut actions).unwrap()
        else {
            panic!("expected started");
        };
        actions.clear();
        DurableEngine::on_llm_completed(
            &mut tx,
            t1,
            ep1,
            LlmCompletion::Response(ProviderResponse::length_truncated("part 1...")),
            |_| (ReplayPolicy::Safe, false),
            3,
            &mut actions,
        )
        .unwrap();
        let d1 = tx.pending_decisions().unwrap()[0].id;
        DurableEngine::resolve_decision(&mut tx, d1, DecisionAnswer::continue_truncated(), 4, &mut actions).unwrap();
        let EngineAction::CallLlm { cutoff: cont_cutoff, epoch: cont_epoch, .. } = actions.pop().unwrap() else {
            panic!("expected CallLlm on continue");
        };
        assert!(cont_cutoff.0 > e1.0, "continue must advance cutoff to new continuation user entry");

        // Case 2: regenerate preserves pre-truncation cutoff!
        DurableEngine::on_llm_completed(
            &mut tx,
            t1,
            cont_epoch,
            LlmCompletion::Response(ProviderResponse::length_truncated("part 2 truncated")),
            |_| (ReplayPolicy::Safe, false),
            5,
            &mut actions,
        )
        .unwrap();
        let d2 = tx.pending_decisions().unwrap()[0].id;
        actions.clear();
        DurableEngine::resolve_decision(&mut tx, d2, DecisionAnswer::regenerate_truncated(), 6, &mut actions).unwrap();
        let EngineAction::CallLlm { cutoff: regen_cutoff, .. } = actions.pop().unwrap() else {
            panic!("expected CallLlm on regenerate");
        };
        assert_eq!(regen_cutoff, cont_cutoff, "regenerate must preserve pre-truncation cutoff");
    }

    #[test]
    fn taint_batch_forces_approval_on_outbound_nested_tool() {
        assert!(!DurableEngine::check_taint_egress_barrier(false, true, false));
        assert!(!DurableEngine::check_taint_egress_barrier(true, false, false));
        assert!(DurableEngine::check_taint_egress_barrier(true, true, false));
        assert!(!DurableEngine::check_taint_egress_barrier(true, true, true));

        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id: gen_id, .. } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "run", InboxPriority::FollowUp, false, None), 2, &mut actions).unwrap()
        else {
            panic!("expected started");
        };
        actions.clear();

        // Tainted + outbound MUST force Approval even when requires_approval = false!
        let res = DurableEngine::memo_lookup_or_spawn_tool(
            &mut tx,
            gen_id,
            conv.id,
            "egress_1",
            ShortName::const_new("c1"),
            ShortName::const_new("http_post"),
            Bytes::from_static(br#"{"url":"https://example.com"}"#),
            ReplayPolicy::UnsafeExternal,
            true,
            true,
            false,
            3,
            &mut actions,
        )
        .unwrap();
        assert!(matches!(res, MemoDispatchResult::Spawned { parked: true, .. }));
        assert!(actions.is_empty(), "tainted outbound tool must NOT execute before approval");
        let pending = tx.pending_decisions().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].kind, DecisionKind::Approval);

        // Tainted + non-outbound executes immediately without approval.
        let res2 = DurableEngine::memo_lookup_or_spawn_tool(
            &mut tx,
            gen_id,
            conv.id,
            "local_1",
            ShortName::const_new("c2"),
            ShortName::const_new("read_file"),
            Bytes::from_static(br#"{"path":"a.txt"}"#),
            ReplayPolicy::Safe,
            true,
            false,
            false,
            4,
            &mut actions,
        )
        .unwrap();
        assert!(matches!(res2, MemoDispatchResult::Spawned { parked: false, .. }));
        assert_eq!(actions.len(), 1);
    }

    #[tokio::test]
    async fn stream_delta_throttled_draft_and_event_ring_broadcast() {
        let dir = tempfile::tempdir().unwrap();
        let (eff_tx, _eff_rx) = flume::unbounded();
        let hub = Arc::new(EventRingHub::default());
        let ws = WorkspaceId::new_v7();
        let sub = hub.subscribe_managed(ws);

        let mut cfg = ShardConfig::local(dir.path());
        cfg.evict_immediately_when_idle = false;
        let pool = CoreShardPool::start(
            cfg,
            eff_tx,
            Arc::clone(&hub),
            Arc::new(|_| (ReplayPolicy::Safe, false)),
        );

        let conv_id = pool.ensure_conversation(ws, ConversationAgentConfig::default()).await.unwrap();
        let SubmitResult::Started { task_id, .. } = pool
            .submit_input(ws, draft(conv_id, "hi", InboxPriority::FollowUp, false, None))
            .await
            .unwrap()
        else {
            panic!("expected started");
        };
        let commits_before = pool.stats.total_commits.load(Ordering::Relaxed);

        // Send 3 tiny deltas (< 4096 bytes, < 1000ms): MUST broadcast to EventRing with ZERO new SQLite commits!
        for i in 0..3 {
            pool.send(
                ws,
                CoreCommand::StreamDelta {
                    ws,
                    task_id,
                    attempt: 1,
                    delta: Bytes::from(format!("tok-{i} ")),
                },
            )
            .unwrap();
        }
        // Flush thread scheduling briefly.
        tokio::time::sleep(std::time::Duration::from_millis(40)).await;
        let commits_after_small = pool.stats.total_commits.load(Ordering::Relaxed);
        assert_eq!(commits_after_small, commits_before, "small deltas must NOT trigger SQLite commits");
        assert_eq!(sub.ring().frame_count(), 3, "every delta must reach subscribed EventRing");

        // Send >= 4096 bytes delta: MUST flush draft doc `pi.draft` to SQLite!
        let big = Bytes::from(vec![b'x'; 4200]);
        pool.send(
            ws,
            CoreCommand::StreamDelta {
                ws,
                task_id,
                attempt: 1,
                delta: big,
            },
        )
        .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        let commits_after_big = pool.stats.total_commits.load(Ordering::Relaxed);
        assert!(commits_after_big > commits_before, "threshold delta must persist pi.draft");

        pool.shutdown();

        // Reopen SQLite file and confirm `pi.draft` persisted durably.
        let db_path = dir.path().join(format!("{ws}.sqlite"));
        let mut db = oka_store::WorkspaceDb::open_file(&db_path, &oka_store::DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let dtx = crate::tx::SqliteDurableTx::new(tx, counters);
            let doc = dtx.get_doc(DurableDocScope::Task, task_id.0, "pi.draft").unwrap();
            let (ver, _seq, payload) = doc.expect("pi.draft must exist");
            assert_eq!(ver, 1);
            assert!(payload.len() >= 4200);
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn stream_delta_persists_incremental_deltas_and_reassembles_on_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let (eff_tx, _eff_rx) = flume::unbounded();
        let hub = Arc::new(EventRingHub::default());
        let ws = WorkspaceId::new_v7();

        let mut cfg = ShardConfig::local(dir.path());
        cfg.evict_immediately_when_idle = false;
        let pool = CoreShardPool::start(
            cfg,
            eff_tx,
            Arc::clone(&hub),
            Arc::new(|_| (ReplayPolicy::Safe, false)),
        );

        let conv_id = pool
            .ensure_conversation(ws, ConversationAgentConfig::default())
            .await
            .unwrap();
        let SubmitResult::Started { task_id, .. } = pool
            .submit_input(ws, draft(conv_id, "stream", InboxPriority::FollowUp, false, None))
            .await
            .unwrap()
        else {
            panic!("expected started");
        };

        let chunk_size = crate::shard::DRAFT_FLUSH_BYTES_THRESHOLD;
        let num_chunks = 16usize;
        let mut expected = Vec::with_capacity(chunk_size * num_chunks);
        for i in 0..num_chunks {
            let chunk = vec![b'a' + (i % 26) as u8; chunk_size];
            expected.extend_from_slice(&chunk);
            let commits_before = pool.stats.total_commits.load(Ordering::Acquire);
            pool.send(
                ws,
                CoreCommand::StreamDelta {
                    ws,
                    task_id,
                    attempt: 1,
                    delta: Bytes::from(chunk),
                },
            )
            .unwrap();
            while pool.stats.total_commits.load(Ordering::Acquire) == commits_before {
                tokio::task::yield_now().await;
            }
        }

        pool.shutdown();

        let db_path = dir.path().join(format!("{ws}.sqlite"));
        let mut db =
            oka_store::WorkspaceDb::open_file(&db_path, &oka_store::DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let delta_bytes: i64 = tx
                .query_row(
                    "SELECT COALESCE(SUM(LENGTH(payload_blob)), 0) FROM durable_doc_deltas
                     WHERE scope_kind = 3 AND scope_id = ?1 AND doc_kind = 'pi.draft'",
                    rusqlite::params![task_id.0 as i64],
                    |r| r.get(0),
                )
                .unwrap();
            let doc_bytes: i64 = tx
                .query_row(
                    "SELECT COALESCE(SUM(LENGTH(payload_blob)), 0) FROM durable_docs
                     WHERE scope_kind = 3 AND scope_id = ?1 AND doc_kind = 'pi.draft'",
                    rusqlite::params![task_id.0 as i64],
                    |r| r.get(0),
                )
                .unwrap();

            assert!(
                (delta_bytes as usize) < 2 * expected.len(),
                "durable_doc_deltas payload bytes ({delta_bytes}) must be < 2 * L ({})",
                2 * expected.len()
            );
            assert_eq!(delta_bytes as usize, expected.len());
            assert_eq!(doc_bytes as usize, chunk_size);

            let dtx = crate::tx::SqliteDurableTx::new(tx, counters);
            let (ver, _seq, payload) = dtx
                .get_doc(DurableDocScope::Task, task_id.0, "pi.draft")
                .unwrap()
                .expect("pi.draft must exist");
            assert_eq!(ver, 1);
            assert_eq!(payload.as_ref(), expected.as_slice());
            Ok(())
        })
        .unwrap();
    }

    #[tokio::test]
    async fn stream_delta_attempt_change_compacts_prior_deltas_and_recovers_new_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let (eff_tx, _eff_rx) = flume::unbounded();
        let hub = Arc::new(EventRingHub::default());
        let ws = WorkspaceId::new_v7();

        let mut cfg = ShardConfig::local(dir.path());
        cfg.evict_immediately_when_idle = false;
        let pool = CoreShardPool::start(
            cfg,
            eff_tx,
            Arc::clone(&hub),
            Arc::new(|_| (ReplayPolicy::Safe, false)),
        );

        let conv_id = pool
            .ensure_conversation(ws, ConversationAgentConfig::default())
            .await
            .unwrap();
        let SubmitResult::Started { task_id, .. } = pool
            .submit_input(ws, draft(conv_id, "retry", InboxPriority::FollowUp, false, None))
            .await
            .unwrap()
        else {
            panic!("expected started");
        };

        let chunk_size = crate::shard::DRAFT_FLUSH_BYTES_THRESHOLD;
        // Attempt 1: 3 flushes (1 snapshot + 2 deltas)
        for i in 0..3 {
            let commits_before = pool.stats.total_commits.load(Ordering::Acquire);
            pool.send(
                ws,
                CoreCommand::StreamDelta {
                    ws,
                    task_id,
                    attempt: 1,
                    delta: Bytes::from(vec![b'1' + i as u8; chunk_size]),
                },
            )
            .unwrap();
            while pool.stats.total_commits.load(Ordering::Acquire) == commits_before {
                tokio::task::yield_now().await;
            }
        }

        // Attempt 2: 2 flushes (compacts attempt 1 deltas, writes 1 snapshot + 1 delta)
        let mut expected_v2 = Vec::with_capacity(chunk_size * 2);
        for i in 0..2 {
            let chunk = vec![b'A' + i as u8; chunk_size];
            expected_v2.extend_from_slice(&chunk);
            let commits_before = pool.stats.total_commits.load(Ordering::Acquire);
            pool.send(
                ws,
                CoreCommand::StreamDelta {
                    ws,
                    task_id,
                    attempt: 2,
                    delta: Bytes::from(chunk),
                },
            )
            .unwrap();
            while pool.stats.total_commits.load(Ordering::Acquire) == commits_before {
                tokio::task::yield_now().await;
            }
        }

        pool.shutdown();

        let db_path = dir.path().join(format!("{ws}.sqlite"));
        let mut db =
            oka_store::WorkspaceDb::open_file(&db_path, &oka_store::DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let (delta_bytes, delta_rows): (i64, i64) = tx
                .query_row(
                    "SELECT COALESCE(SUM(LENGTH(payload_blob)), 0), COUNT(*) FROM durable_doc_deltas
                     WHERE scope_kind = 3 AND scope_id = ?1 AND doc_kind = 'pi.draft'",
                    rusqlite::params![task_id.0 as i64],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            assert_eq!(delta_rows, 2, "old attempt deltas must be compacted on attempt change");
            assert_eq!(delta_bytes as usize, expected_v2.len());

            let dtx = crate::tx::SqliteDurableTx::new(tx, counters);
            let (ver, _seq, payload) = dtx
                .get_doc(DurableDocScope::Task, task_id.0, "pi.draft")
                .unwrap()
                .expect("pi.draft must exist");
            assert_eq!(ver, 2);
            assert_eq!(payload.as_ref(), expected_v2.as_slice());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn durable_engine_enforces_two_tier_loop_guard_and_force_final_answer() {
        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id, epoch, .. } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "inspect", InboxPriority::FollowUp, false, None), 2, &mut actions)
                .unwrap()
        else {
            panic!("expected started");
        };
        let mut cur_epoch = epoch;

        let run_step = |tx: &mut MemDurableStore, ep: u64, call_id: &str, args: &'static [u8], ts: i64| -> (bool, u64) {
            let mut acts = SmallVec::new();
            DurableEngine::on_llm_completed(
                tx,
                task_id,
                ep,
                LlmCompletion::Response(ProviderResponse::tool_calls([(call_id, "ls", Bytes::from_static(args))])),
                |_| (ReplayPolicy::Safe, false),
                ts,
                &mut acts,
            )
            .unwrap();
            let EngineAction::ExecuteTool(d) = acts.pop().unwrap() else {
                panic!("expected ExecuteTool");
            };
            acts.clear();
            DurableEngine::on_tool_completed(
                tx,
                d.task_id,
                d.epoch,
                ToolCompletion::Finished {
                    output: Bytes::from_static(b"[\"src\"]"),
                    is_error: false,
                },
                ts + 1,
                &mut acts,
            )
            .unwrap();
            let EngineAction::CallLlm {
                epoch: next_ep,
                force_final_answer,
                ..
            } = acts.pop().unwrap()
            else {
                panic!("expected CallLlm after tool completion");
            };
            (force_final_answer, next_ep)
        };

        // Call 1 (`ls({})`): succeeds normally, force_final_answer == false.
        let (f1, ep2) = run_step(&mut tx, cur_epoch, "c1", br#"{}"#, 10);
        assert!(!f1);
        cur_epoch = ep2;

        // Call 2 (`ls({"path":"."})`): semantically identical -> blocked with is_error = true + LOOP_GUARD_PREFIX, not forced yet.
        let (f2, ep3) = run_step(&mut tx, cur_epoch, "c2", br#"{"path":"."}"#, 20);
        assert!(!f2);
        let ctx2 = DurableEngine::load_conversation_context(&tx, conv.id).unwrap();
        let tr2 = &ctx2.last().unwrap().canonical.blocks[0];
        assert!(matches!(
            tr2,
            oka_ai::CanonicalBlock::ToolResult { is_error: true, output_bytes, .. }
                if std::str::from_utf8(output_bytes).unwrap().starts_with(LOOP_GUARD_PREFIX)
        ));
        cur_epoch = ep3;

        // Call 3 (`ls({"path":"./"})`): blocked (3 times) AND emits CallLlm { force_final_answer: true }!
        let (f3, _) = run_step(&mut tx, cur_epoch, "c3", br#"{"path":"./"}"#, 30);
        assert!(f3, "3rd identical tool call must trigger force_final_answer");
    }

    #[test]
    fn durable_engine_enforces_max_steps_ceiling() {
        let mut tx = MemDurableStore::new();
        let cfg = ConversationAgentConfig {
            max_steps: 2,
            ..Default::default()
        };
        let conv = DurableEngine::create_conversation(&mut tx, cfg, None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id, mut epoch, .. } =
            DurableEngine::submit_input(&mut tx, draft(conv.id, "work", InboxPriority::FollowUp, false, None), 2, &mut actions)
                .unwrap()
        else {
            panic!("expected started");
        };

        // Assistant turn 1 calls `read` (distinct arg 1) -> wakes LLM with force_final_answer=true (step 2 of 2).
        actions.clear();
        DurableEngine::on_llm_completed(
            &mut tx,
            task_id,
            epoch,
            LlmCompletion::Response(ProviderResponse::tool_calls([("c1", "read", Bytes::from_static(br#"{"path":"a"}"#))])),
            |_| (ReplayPolicy::Safe, false),
            10,
            &mut actions,
        )
        .unwrap();
        let EngineAction::ExecuteTool(d1) = actions.pop().unwrap() else { panic!("expected tool 1"); };
        actions.clear();
        DurableEngine::on_tool_completed(
            &mut tx,
            d1.task_id,
            d1.epoch,
            ToolCompletion::Finished { output: Bytes::from_static(b"1"), is_error: false },
            11,
            &mut actions,
        )
        .unwrap();
        let EngineAction::CallLlm {
            epoch: ep2,
            force_final_answer,
            ..
        } = actions.pop().unwrap()
        else {
            panic!("expected CallLlm 2");
        };
        assert!(force_final_answer, "final allowed step must set force_final_answer=true");
        epoch = ep2;

        // Assistant turn 2 ignores synthesis and emits another tool -> after tool finishes, parent faults with MaxSteps!
        actions.clear();
        DurableEngine::on_llm_completed(
            &mut tx,
            task_id,
            epoch,
            LlmCompletion::Response(ProviderResponse::tool_calls([("c2", "read", Bytes::from_static(br#"{"path":"b"}"#))])),
            |_| (ReplayPolicy::Safe, false),
            20,
            &mut actions,
        )
        .unwrap();
        let EngineAction::ExecuteTool(d2) = actions.pop().unwrap() else { panic!("expected tool 2"); };
        actions.clear();
        DurableEngine::on_tool_completed(
            &mut tx,
            d2.task_id,
            d2.epoch,
            ToolCompletion::Finished { output: Bytes::from_static(b"2"), is_error: false },
            21,
            &mut actions,
        )
        .unwrap();
        assert!(actions.is_empty(), "must not dispatch another CallLlm past max_steps");
        let rec = tx.get_task(task_id).unwrap().unwrap();
        assert_eq!(rec.status, TaskStatus::Terminal);
        assert!(matches!(
            rec.phase,
            TaskPhase::Generation(GenerationPhase::Terminal(TaskOutcome::Faulted {
                reason: FaultReason::MaxSteps
            }))
        ));
    }

    #[test]
    fn after_run_hook_chain_waits_for_all_hooks_and_supports_followup_injection() {
        let mut tx = MemDurableStore::new();
        let cfg = ConversationAgentConfig {
            after_run_hooks: smallvec::smallvec![
                ShortName::const_new("audit_log"),
                ShortName::const_new("memory_reflect"),
            ],
            ..Default::default()
        };
        let conv = DurableEngine::create_conversation(&mut tx, cfg, None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id, epoch, .. } = DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "hello", InboxPriority::FollowUp, false, None),
            2,
            &mut actions,
        )
        .unwrap() else {
            panic!("expected started");
        };
        actions.clear();

        // Final LLM response enters GenerationPhase::AfterRun with 2 child hook tasks.
        DurableEngine::on_llm_completed(
            &mut tx,
            task_id,
            epoch,
            LlmCompletion::Response(ProviderResponse::text("answer 1")),
            |_| (ReplayPolicy::Safe, false),
            3,
            &mut actions,
        )
        .unwrap();
        let rec = tx.get_task(task_id).unwrap().unwrap();
        let TaskPhase::Generation(GenerationPhase::AfterRun { hook_tasks, .. }) = rec.phase else {
            panic!("expected AfterRun phase, got {:?}", rec.phase);
        };
        assert_eq!(hook_tasks.len(), 2);
        assert_eq!(rec.status, TaskStatus::Waiting);

        // Complete first hook (even with failure!) -> parent stays Waiting for second hook.
        DurableEngine::complete_hook_task(
            &mut tx,
            hook_tasks[0],
            TaskOutcome::Failed {
                error: ShortName::const_new("non_fatal_hook_err"),
            },
            4,
            &mut actions,
        )
        .unwrap();
        assert_eq!(tx.get_task(task_id).unwrap().unwrap().status, TaskStatus::Waiting);

        // Second hook injects a follow-up into inbox before settling -> parent loops back to Requesting!
        let SubmitResult::Queued { .. } = DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "hook follow-up", InboxPriority::FollowUp, false, None),
            5,
            &mut actions,
        )
        .unwrap() else {
            panic!("expected queued while parent is in AfterRun");
        };
        DurableEngine::complete_hook_task(
            &mut tx,
            hook_tasks[1],
            TaskOutcome::Completed {
                result_bytes: Bytes::from_static(b"ok"),
            },
            6,
            &mut actions,
        )
        .unwrap();
        let EngineAction::CallLlm { epoch: next_ep, .. } = actions.pop().unwrap() else {
            panic!("expected CallLlm from hook-injected follow-up");
        };

        // Second answer runs hooks again, both settle cleanly with empty inbox -> parent reaches Terminal Completed!
        DurableEngine::on_llm_completed(
            &mut tx,
            task_id,
            next_ep,
            LlmCompletion::Response(ProviderResponse::text("answer 2")),
            |_| (ReplayPolicy::Safe, false),
            7,
            &mut actions,
        )
        .unwrap();
        let TaskPhase::Generation(GenerationPhase::AfterRun { hook_tasks: h2, .. }) =
            tx.get_task(task_id).unwrap().unwrap().phase
        else {
            panic!("expected second AfterRun");
        };
        for h in h2 {
            DurableEngine::complete_hook_task(
                &mut tx,
                h,
                TaskOutcome::Completed {
                    result_bytes: Bytes::new(),
                },
                8,
                &mut actions,
            )
            .unwrap();
        }
        let done = tx.get_task(task_id).unwrap().unwrap();
        assert_eq!(done.status, TaskStatus::Terminal);
        assert!(matches!(
            done.phase,
            TaskPhase::Generation(GenerationPhase::Terminal(TaskOutcome::Completed { .. }))
        ));

        // Crash recovery of AfterRun with a pending hook-injected inbox item MUST continue generation
        // instead of dropping the follow-up; and orphaned Prepare MUST recover into CallLlm!
        let mut actions2 = SmallVec::new();
        let SubmitResult::Started { task_id: t2, entry_id: e2, .. } = DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "crash after hooks", InboxPriority::FollowUp, false, None),
            20,
            &mut actions2,
        )
        .unwrap() else {
            panic!("expected started");
        };
        actions2.clear();
        // Put t2 directly in AfterRun with zero live children and a pending follow-up in inbox.
        let mut rec2 = tx.get_task(t2).unwrap().unwrap();
        rec2.phase = TaskPhase::Generation(GenerationPhase::AfterRun {
            answer: e2,
            hook_tasks: smallvec::smallvec![],
        });
        rec2.status = rec2.phase.derived_status();
        tx.save_task(&rec2).unwrap();
        DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "hook follow-up before crash", InboxPriority::FollowUp, false, None),
            21,
            &mut actions2,
        )
        .unwrap();
        let rep = DurableEngine::recover_on_open(&mut tx, 22, &mut actions2).unwrap();
        assert_eq!(rep.auto_resumed, 1);
        assert!(
            matches!(actions2.pop(), Some(EngineAction::CallLlm { task_id: tid, .. }) if tid == t2),
            "recover_on_open must resume AfterRun with queued hook follow-up"
        );

        // Orphaned Prepare (no live compaction child) recovers cleanly into CallLlm!
        let mut rec_prep = tx.get_task(t2).unwrap().unwrap();
        rec_prep.phase = TaskPhase::Generation(GenerationPhase::Prepare {
            attempt: 1,
            compact_wait: None,
        });
        rec_prep.status = TaskStatus::Waiting;
        tx.save_task(&rec_prep).unwrap();
        actions2.clear();
        let rep2 = DurableEngine::recover_on_open(&mut tx, 23, &mut actions2).unwrap();
        assert_eq!(rep2.auto_resumed, 1);
        assert!(
            matches!(actions2.pop(), Some(EngineAction::CallLlm { task_id: tid, .. }) if tid == t2),
            "recover_on_open must recover orphaned Prepare into CallLlm"
        );
    }

    #[test]
    fn compaction_failure_and_crash_recovery_preserve_transcript_and_resume_generation() {
        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        let SubmitResult::Started { task_id, .. } = DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "long history prompt", InboxPriority::FollowUp, false, None),
            2,
            &mut actions,
        )
        .unwrap() else {
            panic!("expected started");
        };
        actions.clear();

        // Start compaction child while parent waits in Prepare { compact_wait: Some(cid) }.
        let cid1 = DurableEngine::start_compaction_for_generation(&mut tx, task_id, 3).unwrap();
        assert!(matches!(
            tx.get_task(task_id).unwrap().unwrap().phase,
            TaskPhase::Generation(GenerationPhase::Prepare { compact_wait: Some(id), .. }) if id == cid1
        ));

        // Compaction FAILS -> original active_head_entry_id remains None, parent recovers into CallLlm!
        DurableEngine::complete_compaction(
            &mut tx,
            cid1,
            None,
            None,
            TaskOutcome::Failed {
                error: ShortName::const_new("summarizer_503"),
            },
            4,
            &mut actions,
        )
        .unwrap();
        assert_eq!(tx.get_conversation(conv.id).unwrap().unwrap().active_head_entry_id, None);
        assert!(matches!(actions.pop(), Some(EngineAction::CallLlm { task_id: t, .. }) if t == task_id));

        // Start a second compaction and simulate process crash -> recover_on_open fails crashed compaction
        // and automatically unblocks parent GenerationTask!
        let cid2 = DurableEngine::start_compaction_for_generation(&mut tx, task_id, 5).unwrap();
        let report = DurableEngine::recover_on_open(&mut tx, 6, &mut actions).unwrap();
        assert_eq!(report.faulted, 1);
        assert_eq!(tx.get_task(cid2).unwrap().unwrap().status, TaskStatus::Terminal);
        assert!(matches!(actions.pop(), Some(EngineAction::CallLlm { task_id: t, .. }) if t == task_id));

        // Successful compaction updates active_head_entry_id to new summary entry!
        let cid3 = DurableEngine::start_compaction_for_generation(&mut tx, task_id, 7).unwrap();
        DurableEngine::complete_compaction(
            &mut tx,
            cid3,
            Some(Bytes::from_static(b"Compacted summary of earlier turns.")),
            None,
            TaskOutcome::Completed {
                result_bytes: Bytes::new(),
            },
            8,
            &mut actions,
        )
        .unwrap();
        let head = tx.get_conversation(conv.id).unwrap().unwrap().active_head_entry_id;
        assert!(head.is_some());
        let visible = DurableEngine::load_conversation_context(&tx, conv.id).unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].kind, crate::EntryKind::Compaction);
    }

    #[test]
    fn transcript_gap_coalescing_repairs_orphan_tool_calls_drops_dangling_results_and_merges_users() {
        use oka_ai::{CanonicalBlock, CanonicalEntry, CanonicalRole};
        use oka_store::{EntryId, Seq};

        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, ConversationAgentConfig::default(), None, 1).unwrap();

        let push = |tx: &mut MemDurableStore, id: u64, kind: crate::EntryKind, canonical: CanonicalEntry| {
            tx.append_entry(&crate::EntryRecord {
                id: EntryId(id),
                conversation_id: conv.id,
                seq: Seq(id),
                kind,
                token_est: 5,
                by_task_id: None,
                canonical,
                created_at: id as i64,
            })
            .unwrap();
        };

        // 1. Dangling ToolResult at start (e.g., after compaction sliced off prior Assistant) -> MUST be dropped!
        push(
            &mut tx,
            1,
            crate::EntryKind::ToolResult,
            CanonicalEntry {
                id: EntryId(1),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: ShortName::const_new("orphan_tr"),
                    name: ShortName::const_new("read"),
                    output_bytes: Bytes::from_static(b"stale"),
                    is_error: false,
                }],
                token_est: 5,
            },
        );
        // 2. Two consecutive User entries -> MUST be merged into a single User turn!
        push(&mut tx, 2, crate::EntryKind::User, CanonicalEntry::text(EntryId(2), CanonicalRole::User, "first part"));
        push(&mut tx, 3, crate::EntryKind::User, CanonicalEntry::text(EntryId(3), CanonicalRole::User, "second part"));
        // 3. Assistant with 2 ToolCalls (c1, c2), only c1 has a ToolResult before next User -> c2 MUST get synthetic error ToolResult!
        push(
            &mut tx,
            4,
            crate::EntryKind::Assistant,
            CanonicalEntry {
                id: EntryId(4),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![
                    CanonicalBlock::ToolCall {
                        id: ShortName::const_new("c1"),
                        name: ShortName::const_new("read"),
                        args_json: Bytes::from_static(b"{}"),
                    },
                    CanonicalBlock::ToolCall {
                        id: ShortName::const_new("c2"),
                        name: ShortName::const_new("grep"),
                        args_json: Bytes::from_static(b"{}"),
                    },
                ],
                token_est: 10,
            },
        );
        push(
            &mut tx,
            5,
            crate::EntryKind::ToolResult,
            CanonicalEntry {
                id: EntryId(5),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: ShortName::const_new("c1"),
                    name: ShortName::const_new("read"),
                    output_bytes: Bytes::from_static(b"ok-c1"),
                    is_error: false,
                }],
                token_est: 5,
            },
        );
        push(&mut tx, 6, crate::EntryKind::User, CanonicalEntry::text(EntryId(6), CanonicalRole::User, "continue"));

        let coalesced = DurableEngine::load_conversation_context_coalesced(&tx, conv.id).unwrap();
        // Expected sequence: [MergedUser(2+3), Assistant(4), ToolResult(c1), SyntheticToolResult(c2), User(6)]
        assert_eq!(coalesced.len(), 5);
        assert_eq!(coalesced[0].kind, crate::EntryKind::User);
        assert_eq!(coalesced[0].token_est, 10);
        assert!(matches!(
            &coalesced[0].canonical.blocks[0],
            CanonicalBlock::Text(b) if b.as_ref() == b"first part\n\nsecond part"
        ));
        assert_eq!(coalesced[1].kind, crate::EntryKind::Assistant);
        assert!(matches!(
            &coalesced[2].canonical.blocks[0],
            CanonicalBlock::ToolResult { call_id, is_error: false, .. } if call_id.as_str() == "c1"
        ));
        assert!(matches!(
            &coalesced[3].canonical.blocks[0],
            CanonicalBlock::ToolResult { call_id, is_error: true, .. } if call_id.as_str() == "c2"
        ));
        assert_eq!(coalesced[4].kind, crate::EntryKind::User);
    }

    #[tokio::test]
    async fn cores_shard_assembles_real_wire_prefix_cache_vs_faux() {
        let dir = tempfile::tempdir().unwrap();
        let (eff_tx, eff_rx) = flume::unbounded();
        let hub = Arc::new(EventRingHub::default());
        let ws = WorkspaceId::new_v7();

        let mut cfg = ShardConfig::local(dir.path());
        cfg.evict_immediately_when_idle = false;
        let pool = CoreShardPool::start(
            cfg,
            eff_tx,
            hub,
            Arc::new(|_| (ReplayPolicy::Safe, false)),
        );

        let conv_faux = pool
            .ensure_conversation(ws, ConversationAgentConfig::default())
            .await
            .unwrap();
        let conv_wire = pool
            .ensure_conversation(
                ws,
                ConversationAgentConfig {
                    model: oka_ai::ModelKey {
                        provider: ShortName::const_new("anthropic"),
                        model_id: ShortName::const_new("claude-sonnet-4-20250514"),
                        api: oka_ai::ProviderApi::AnthropicMessages,
                    },
                    system_prompt: "Real wire assembly test".into(),
                    ..Default::default()
                },
            )
            .await
            .unwrap();

        pool.submit_input(ws, draft(conv_faux, "faux msg", InboxPriority::FollowUp, false, None))
            .await
            .unwrap();
        pool.submit_input(ws, draft(conv_wire, "wire msg", InboxPriority::FollowUp, false, None))
            .await
            .unwrap();

        let mut saw_faux_none = false;
        let mut saw_wire_some = false;
        for _ in 0..2 {
            let job = eff_rx.recv_async().await.unwrap();
            if let crate::EffectJob::CallLlm {
                conversation_id,
                wire_request,
                ..
            } = job
            {
                if conversation_id == conv_faux {
                    assert!(wire_request.is_none());
                    saw_faux_none = true;
                } else if conversation_id == conv_wire {
                    let w = wire_request.expect("non-faux MUST assemble PreparedWireRequest");
                    assert!(w.total_bytes > 0);
                    let flat = w.flatten();
                    let body = std::str::from_utf8(&flat).unwrap();
                    assert!(body.contains("wire msg"));
                    saw_wire_some = true;
                }
            }
        }
        assert!(saw_faux_none && saw_wire_some);
        pool.shutdown();
    }

    #[test]
    fn default_thinking_high_orchestrator_split_and_v1_envelope_upgrade() {
        use oka_ai::{CanonicalBlock, CanonicalEntry, CanonicalRole, ModelKey, ProviderApi, ThinkingLevel, WirePrefixCache};
        use oka_store::{encode_envelope, ConversationId, EntryId};

        // 1) Default ConversationAgentConfig uses ThinkingLevel::High and single model (Planner only)
        let cfg = ConversationAgentConfig {
            model: ModelKey {
                provider: ShortName::const_new("deepseek"),
                model_id: ShortName::const_new("deepseek-flash"),
                api: ProviderApi::OpenAiCompletions,
            },
            system_prompt: "sys".into(),
            tools_json: Bytes::from_static(br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object","properties":{},"required":[]}}}]"#),
            ..Default::default()
        };
        assert_eq!(cfg.thinking_level, ThinkingLevel::High);
        assert!(cfg.executor_model.is_none());

        let mut tx = MemDurableStore::new();
        let conv = DurableEngine::create_conversation(&mut tx, cfg.clone(), None, 1).unwrap();
        let mut actions = SmallVec::new();
        DurableEngine::submit_input(
            &mut tx,
            draft(conv.id, "hello", InboxPriority::FollowUp, false, None),
            2,
            &mut actions,
        )
        .unwrap();
        let mut cache = WirePrefixCache::new();
        let (wire, active_model, role) =
            crate::assemble_llm_wire_with_options(&mut cache, &tx, conv.id, false)
                .unwrap()
                .expect("wire");
        assert_eq!(role, crate::OrchestratorRole::Planner);
        assert_eq!(active_model.model_id.as_str(), "deepseek-flash");
        let parsed: serde_json::Value = serde_json::from_slice(&wire.flatten()).unwrap();
        assert_eq!(parsed["thinking"]["type"], "enabled");
        assert_eq!(parsed["reasoning_effort"], "high");

        // 2) Orchestrator split routing when executor_model differs
        let mut split_cfg = cfg.clone();
        split_cfg.executor_model = Some(ModelKey {
            provider: ShortName::const_new("openai"),
            model_id: ShortName::const_new("gpt-5-mini"),
            api: ProviderApi::OpenAiResponses,
        });
        let user_only = vec![CanonicalEntry::text(EntryId(1), CanonicalRole::User, "go")];
        assert_eq!(
            crate::select_orchestrator_target(&split_cfg, &user_only, false).0,
            crate::OrchestratorRole::Planner
        );
        let ok_tr = vec![CanonicalEntry {
            id: EntryId(2),
            role: CanonicalRole::ToolResult,
            blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                call_id: "c1".into(),
                name: "read".into(),
                output_bytes: Bytes::from_static(b"ok"),
                is_error: false,
            }],
            token_est: 4,
        }];
        let (r_ok, m_ok, _, _) = crate::select_orchestrator_target(&split_cfg, &ok_tr, false);
        assert_eq!(r_ok, crate::OrchestratorRole::Executor);
        assert_eq!(m_ok.model_id.as_str(), "gpt-5-mini");
        assert_eq!(
            crate::select_orchestrator_target(&split_cfg, &ok_tr, true).0,
            crate::OrchestratorRole::Planner
        );
        let err_tr = vec![CanonicalEntry {
            id: EntryId(3),
            role: CanonicalRole::ToolResult,
            blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                call_id: "c2".into(),
                name: "read".into(),
                output_bytes: Bytes::from_static(b"boom"),
                is_error: true,
            }],
            token_est: 4,
        }];
        assert_eq!(
            crate::select_orchestrator_target(&split_cfg, &err_tr, false).0,
            crate::OrchestratorRole::Planner
        );

        // 3) Legacy v1 envelope upgrade in SQLite preserves fields and defaults thinking to High
        let dir = tempfile::tempdir().unwrap();
        let mut db = oka_store::WorkspaceDb::open_file(
            dir.path().join("v1.sqlite"),
            &oka_store::DbConfig::new(WorkspaceId::new_v7()),
        )
        .unwrap();
        let v1 = crate::types::ConversationAgentConfigV1 {
            model: cfg.model.clone(),
            system_prompt: "legacy".into(),
            tools_json: Bytes::new(),
            restart_limit: 5,
            max_retries: 2,
            max_steps: 40,
            after_run_hooks: SmallVec::new(),
        };
        let v1_blob = encode_envelope(1, &v1).unwrap();
        let loaded = db
            .atomic_tx_with_counters(|tx, counters| {
                tx.execute(
                    "INSERT INTO conversations (id, parent_id, fork_entry_id, owner_task_id, provider_session_uuid, agent_blob, active_head_entry_id, created_at)
                     VALUES (?1, NULL, NULL, NULL, ?2, ?3, NULL, ?4)",
                    rusqlite::params![7i64, vec![0u8; 16], v1_blob, 100i64],
                )?;
                let dtx = crate::SqliteDurableTx::new(tx, counters);
                Ok(dtx.get_conversation(ConversationId(7)).unwrap().unwrap())
            })
            .unwrap();
        assert_eq!(loaded.agent.system_prompt, "legacy");
        assert_eq!(loaded.agent.max_steps, 40);
        assert_eq!(loaded.agent.thinking_level, ThinkingLevel::High);
        assert!(loaded.agent.executor_model.is_none());
    }
}
