use oka_ai::ProviderApi;
use oka_governor::{
    AcceptMode, AdmissionCellKind, AdmissionChoice, AdmissionRow, AdmissionTable, DecisionApplied,
    GateStrength, GovernorEngine, GovernorError, GovernorTx, IngestOutcome, Mandate, MandateBasis,
    ModelSurfaceBudgets, Policy, RouteDecision, RuleDef, SourcePolicy, TriggerInput,
};
use oka_protocol::{Watcher, WatcherSourceKind, WatcherStatus};
use oka_server::{
    builtin_tools_json_for_api, drain_due_outbox, ingest_watcher_event, tick_governor_evals,
    CspConfig, EmbedTokenSigner, HostPool, SqliteGovernorTx, TenantQuota,
};
use oka_store::{DbConfig, ShortName, TicketId, WorkspaceDb, WorkspaceId};
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::smallvec;
use tempfile::tempdir;

#[test]
fn sqlite_governor_outbox_fifo_head_of_line_blocking_persists_across_tx() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("fifo.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    let ch = ShortName::from("feishu:chat-1");
    let t1 = Some(TicketId(42));

    let (id1, id2) = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let a = GovernorEngine::enqueue_outbox(&mut gtx, "k1".into(), t1, ch.clone(), "ack".into(), 0);
            let b = GovernorEngine::enqueue_outbox(&mut gtx, "k2".into(), t1, ch.clone(), "result".into(), 0);
            assert_eq!(
                GovernorEngine::outbox_poll_due(&gtx, 0)
                    .iter()
                    .map(|r| r.id)
                    .collect::<Vec<_>>(),
                vec![a]
            );
            GovernorEngine::outbox_mark_failed(&mut gtx, a, "503".into(), false, 0).unwrap();
            gtx.finish()?;
            Ok((a, b))
        })
        .unwrap();

    // Separate transaction reload: item 1 has next_due_at=5000 while item 2 has next_due_at=0.
    // SQLite MUST sort by `id ASC` so item 1 continues blocking item 2 until 5000 or 3 failures.
    db.atomic_tx_with_counters(|tx, counters| {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        assert!(
            GovernorEngine::outbox_poll_due(&gtx, 4_000).is_empty(),
            "id2 must stay blocked while id1 is backing off!"
        );
        assert_eq!(
            GovernorEngine::outbox_poll_due(&gtx, 5_000)
                .iter()
                .map(|r| r.id)
                .collect::<Vec<_>>(),
            vec![id1]
        );
        GovernorEngine::outbox_mark_failed(&mut gtx, id1, "503".into(), false, 5_000).unwrap();
        GovernorEngine::outbox_mark_failed(&mut gtx, id1, "503".into(), false, 15_000).unwrap();
        assert_eq!(
            GovernorEngine::outbox_poll_due(&gtx, 15_000)
                .iter()
                .map(|r| r.id)
                .collect::<Vec<_>>(),
            vec![id2]
        );
        gtx.finish()?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn sqlite_governor_roundtrip_update_policy_revalidate_and_guards() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("contract.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    let mut rows = FxHashMap::default();
    rows.insert(
        ShortName::from("oc_team"),
        AdmissionRow {
            listed_unaddressed: AdmissionChoice::Inferred,
            unlisted_addressed: AdmissionChoice::Inferred,
            unlisted_unaddressed: AdmissionChoice::Ignore,
        },
    );
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::from("feishu"),
        SourcePolicy {
            allowlist: [ShortName::from("ou_alice")].into_iter().collect(),
            bot_allowlist: FxHashSet::default(),
            admission: AdmissionTable {
                rows,
                default_row: AdmissionRow::default(),
            },
            receive_all_scopes: FxHashSet::default(),
            listened_scopes: Some([ShortName::from("oc_team")].into_iter().collect()),
            direct_scopes: FxHashSet::default(),
        },
    );
    let p1 = Policy::new(
        AcceptMode::Auto,
        sources,
        vec![RuleDef {
            name: ShortName::from("copy"),
            enabled: true,
            instructions: "fix".into(),
        }],
        60_000,
    );

    let (ev1_id, ticket_id, v1) = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            gtx.set_policy(p1.clone());
            // Update non-versioned fields: MUST persist across tx despite same policy.version()!
            let mut p1_ext = p1.clone();
            p1_ext.eval_timeout_ms = 120_000;
            p1_ext
                .sources
                .get_mut("feishu")
                .unwrap()
                .receive_all_scopes
                .insert(ShortName::from("oc_team"));
            p1_ext.recompute_version();
            assert_eq!(p1_ext.version(), p1.version());
            GovernorEngine::update_policy(&mut gtx, p1_ext.clone(), 10);

            GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: "feishu".into(),
                    scope: "oc_team".into(),
                    external_id: "m1".into(),
                    thread_key: "t1".into(),
                    secondary_threads: smallvec![],
                    actor_id: "ou_alice".into(),
                    actor_is_bot: false,
                    addressed: true,
                    is_self_origin: false,
                    payload_text: "fix regression".into(),
                    channel_key: "fs:t1".into(),
                },
                20,
            );
            let evals = GovernorEngine::evaluate_due(&mut gtx, 21);
            assert_eq!(evals.len(), 1);
            assert!(evals[0].delivered_at.is_none());
            // Undelivered eval MUST NOT expire even after 1_000_000ms.
            assert!(GovernorEngine::evaluate_due(&mut gtx, 1_000_000).is_empty());
            GovernorEngine::candidate_delivered(&mut gtx, evals[0].id, 1_000_000).unwrap();

            let DecisionApplied::Accepted { ticket_id, .. } = GovernorEngine::decide(
                &mut gtx,
                evals[0].id,
                p1.version(),
                RouteDecision::Accept {
                    title: "Fix regression".into(),
                    matched_rules: smallvec![],
                    ack_message: None,
                },
                1_000_005,
            )
            .unwrap() else {
                panic!("expected accept");
            };
            gtx.finish()?;
            Ok((evals[0].id, ticket_id, p1.version()))
        })
        .unwrap();

    // Reload from SQLite and verify persisted non-versioned config, double-decide, guest stop, and 288 revalidate.
    drop(db);
    let mut db2 = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db2.atomic_tx_with_counters(|tx, counters| {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        assert_eq!(gtx.policy().eval_timeout_ms, 120_000);
        assert!(gtx.policy().sources["feishu"].is_observed("oc_team"));

        assert_eq!(
            GovernorEngine::decide(
                &mut gtx,
                ev1_id,
                v1,
                RouteDecision::Ignore {
                    reason: "dup".into(),
                    would_accept: false,
                },
                1_000_010,
            ),
            Err(GovernorError::EvalAlreadyDecided)
        );

        let guest = GovernorEngine::receive_trigger(
            &mut gtx,
            TriggerInput {
                source_id: "feishu".into(),
                scope: "oc_team".into(),
                external_id: "m2".into(),
                thread_key: "t1".into(),
                secondary_threads: smallvec![],
                actor_id: "ou_guest".into(),
                actor_is_bot: false,
                addressed: false,
                is_self_origin: false,
                payload_text: "stop now".into(),
                channel_key: "fs:t1".into(),
            },
            1_000_020,
        );
        let IngestOutcome::DeliveredToTickets { trigger_id, .. } = guest else {
            panic!("expected delivery");
        };
        assert!(GovernorEngine::handback(&mut gtx, ticket_id, trigger_id, "other", 1_000_021).unwrap());
        let g_evals = GovernorEngine::evaluate_due(&mut gtx, 1_000_022);
        assert_eq!(g_evals[0].strength, GateStrength::Inferred);
        assert_eq!(
            GovernorEngine::decide(
                &mut gtx,
                g_evals[0].id,
                v1,
                RouteDecision::Stop {
                    ticket_id,
                    reason: "guest cannot stop".into(),
                },
                1_000_023,
            ),
            Err(GovernorError::StopRequiresExplicit)
        );

        // Promoted unlistedAddressed mandate stays valid after allowlist promotion even under Observe + disabled rule!
        let mut p_observe_disabled = gtx.policy().clone();
        p_observe_disabled.accept_mode = AcceptMode::Observe;
        p_observe_disabled.rules[0].enabled = false;
        p_observe_disabled
            .sources
            .get_mut("feishu")
            .unwrap()
            .allowlist
            .insert(ShortName::from("ou_promoted"));
        p_observe_disabled.recompute_version();
        let promoted_mandate = Mandate {
            policy_version: v1,
            strength: GateStrength::Inferred,
            source_id: ShortName::from("feishu"),
            scope: ShortName::from("oc_team"),
            actor_id: ShortName::from("ou_promoted"),
            addressed: true,
            matched_rules: smallvec![ShortName::from("copy")],
            basis: MandateBasis::AdmissionCell {
                cell: AdmissionCellKind::UnlistedAddressed,
                observed: true,
            },
        };
        assert!(p_observe_disabled.revalidate(&promoted_mandate).is_ok());

        gtx.finish()?;
        Ok(())
    })
    .unwrap();
}

#[test]
fn real_model_surface_budgets_and_schema_integrity() {
    let budgets = ModelSurfaceBudgets::default();
    let openai_tools = builtin_tools_json_for_api(ProviderApi::OpenAiCompletions);
    let anthropic_tools = builtin_tools_json_for_api(ProviderApi::AnthropicMessages);

    let oai_str = std::str::from_utf8(&openai_tools).unwrap();
    let ant_str = std::str::from_utf8(&anthropic_tools).unwrap();

    // Verify JSON parses cleanly, names are alphabetically sorted (KV cache stability),
    // and schemas contain zero leaked internal prototype identifiers.
    let oai_arr: Vec<serde_json::Value> = serde_json::from_slice(&openai_tools).unwrap();
    let ant_arr: Vec<serde_json::Value> = serde_json::from_slice(&anthropic_tools).unwrap();
    let oai_names: Vec<&str> = oai_arr
        .iter()
        .map(|v| v["function"]["name"].as_str().unwrap())
        .collect();
    let ant_names: Vec<&str> = ant_arr
        .iter()
        .map(|v| v["name"].as_str().unwrap())
        .collect();
    let mut sorted_oai = oai_names.clone();
    sorted_oai.sort();
    assert_eq!(oai_names, sorted_oai, "tool schemas must stay deterministically sorted");
    assert_eq!(oai_names, ant_names);

    for leaked in ["dsh-superagent", "TODO", "FIXME", "pi-durable"] {
        assert!(!oai_str.contains(leaked), "leaked `{leaked}` in OpenAI schemas");
        assert!(!ant_str.contains(leaked), "leaked `{leaked}` in Anthropic schemas");
    }

    let router_prompt = "Route or handle incoming workspace triggers concisely.";
    let executor_prompt = "You are oka, a helpful personal agent.";
    let card_summary = "Inspect failing test and fix root cause.";
    let ack_text = "On it, checking the failing test now.";

    GovernorEngine::check_model_surface_budgets(
        &budgets,
        card_summary,
        ack_text,
        openai_tools.len().max(anthropic_tools.len()),
        router_prompt.len(),
        executor_prompt.len(),
    )
    .expect("real builtin tool schemas and prompts must fit ModelSurfaceBudgets::default()");
}

#[tokio::test]
async fn alwayson_watcher_default_policy_eval_outbox_and_worker_slots_work_end_to_end() {
    let dir = tempdir().unwrap();
    let (pool, _eff_rx) = HostPool::new(
        oka_protocol::ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );
    let tenant = pool
        .get_or_open_tenant(oka_server::DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();

    // 1. WorkerSlots +1 human priority reservation via TenantState helpers:
    for i in 1..=4u64 {
        assert!(tenant.try_acquire_worker_slot(TicketId(i), false));
    }
    assert!(!tenant.try_acquire_worker_slot(TicketId(5), false));
    assert!(tenant.try_acquire_worker_slot(TicketId(6), true));
    tenant.release_worker_slot(TicketId(6));

    // 2. Default policy accepts watcher events into Track B Eval without `unknown_source` drops.
    let watcher = Watcher {
        id: "w_fs".into(),
        name: "Repo watch".into(),
        source_kind: WatcherSourceKind::Filesystem,
        target: "src".into(),
        condition_summary: "any change".into(),
        status: WatcherStatus::Active,
        cooldown_sec: 60,
        active_window: None,
        silence_timeout_sec: None,
        last_checked_at: None,
        last_triggered_at: None,
        consecutive_errors: 0,
    };
    let out = ingest_watcher_event(&pool, &tenant, watcher, "w-evt-1", "src changed", 1000).await;
    assert!(matches!(out, IngestOutcome::QueuedForEval { .. }));

    // Enable Auto + a rule, tick evals, enqueue an outbox item, and drain it to EventRing/event_log.
    pool.tenant_tx(&tenant, |tx, counters, _actions| {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        let mut p = gtx.policy().clone();
        p.accept_mode = AcceptMode::Auto;
        p.recompute_version();
        GovernorEngine::update_policy(&mut gtx, p, 1001);
        GovernorEngine::enqueue_outbox(
            &mut gtx,
            "out-1".into(),
            None,
            ShortName::const_new("web"),
            "watcher summary".into(),
            1001,
        );
        gtx.finish()?;
        Ok(())
    })
    .await
    .unwrap();

    let started = tick_governor_evals(&pool, &tenant, 1002);
    assert_eq!(started, 1);

    let sent = drain_due_outbox(&pool, &tenant, 1002);
    assert_eq!(sent, 1);
    assert!(!tenant.read_events_after(0, 10).is_empty());
}

#[tokio::test]
async fn single_sqlite_file_enforces_cross_entity_durable_and_governor_atomicity() {
    use bytes::Bytes;
    use oka_durable::{
        ConversationAgentConfig, DurableEngine, DurableTx, InboxPriority, SqliteDurableTx,
        SubmitDraft,
    };

    let dir = tempdir().unwrap();
    let (pool, _eff_rx) = HostPool::new(
        oka_protocol::ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );
    let ws = oka_server::DEFAULT_LOCAL_WORKSPACE_ID;
    let tenant = pool.get_or_open_tenant(ws).await.unwrap();

    // 1. Verify strictly ONE SQLite file `{ws}.sqlite` exists and NO `{ws}.aux.sqlite`!
    assert!(dir.path().join(format!("{ws}.sqlite")).exists());
    assert!(
        !dir.path().join(format!("{ws}.aux.sqlite")).exists(),
        "must not create legacy .aux.sqlite file"
    );

    // 2. Atomic cross-entity rollback: write BOTH a Governor Trigger AND a Durable Conversation + Task,
    //    then return Err -> BOTH Governor AND Durable writes + counters MUST roll back!
    let rollback_res: Result<(), oka_store::StoreError> = pool
        .tenant_tx(&tenant, |tx, counters, actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: "schedule".into(),
                    scope: "local".into(),
                    external_id: "rollback-ext-1".into(),
                    thread_key: "t_rb".into(),
                    secondary_threads: smallvec![],
                    actor_id: "system".into(),
                    actor_is_bot: true,
                    addressed: true,
                    is_self_origin: false,
                    payload_text: "must roll back".into(),
                    channel_key: "web".into(),
                },
                100,
            );
            gtx.finish()?;

            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(
                &mut dtx,
                ConversationAgentConfig::default(),
                None,
                100,
            )
            .unwrap();
            let _ = DurableEngine::submit_input(
                &mut dtx,
                SubmitDraft {
                    conversation_id: conv.id,
                    content: Bytes::from_static(b"must roll back"),
                    idempotency_key: None,
                    priority: InboxPriority::FollowUp,
                    keep_on_abort: false,
                },
                100,
                actions,
            )
            .unwrap();
            Err(oka_store::StoreError::Conflict("simulated cross-entity failure".into()))
        })
        .await;
    assert!(rollback_res.is_err());

    // Confirm ZERO governor triggers and ZERO new durable tasks leaked!
    pool.tenant_tx(&tenant, |tx, counters, _actions| {
        let gtx = SqliteGovernorTx::load(tx, counters)?;
        assert!(gtx.find_trigger_by_external("schedule", "rollback-ext-1").is_none());
        let dtx = SqliteDurableTx::new(tx, counters);
        assert!(dtx.live_tasks().unwrap().is_empty());
        Ok(())
    })
    .await
    .unwrap();

    // 3. Atomic cross-entity commit: write Governor Trigger + Durable Task in ONE transaction -> both persist!
    let (trig_id, task_id) = pool
        .tenant_tx(&tenant, |tx, counters, actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let out = GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: "schedule".into(),
                    scope: "local".into(),
                    external_id: "commit-ext-1".into(),
                    thread_key: "t_ok".into(),
                    secondary_threads: smallvec![],
                    actor_id: "system".into(),
                    actor_is_bot: true,
                    addressed: true,
                    is_self_origin: false,
                    payload_text: "atomic commit".into(),
                    channel_key: "web".into(),
                },
                200,
            );
            let IngestOutcome::QueuedForEval { trigger_id, .. } = out else {
                panic!("expected queued");
            };
            gtx.finish()?;

            let mut dtx = SqliteDurableTx::new(tx, counters);
            let conv = DurableEngine::create_conversation(
                &mut dtx,
                ConversationAgentConfig::default(),
                None,
                200,
            )
            .unwrap();
            let oka_durable::SubmitResult::Started { task_id, .. } = DurableEngine::submit_input(
                &mut dtx,
                SubmitDraft {
                    conversation_id: conv.id,
                    content: Bytes::from_static(b"atomic commit"),
                    idempotency_key: None,
                    priority: InboxPriority::FollowUp,
                    keep_on_abort: false,
                },
                200,
                actions,
            )
            .unwrap() else {
                panic!("expected started");
            };
            Ok((trigger_id, task_id))
        })
        .await
        .unwrap();

    pool.tenant_tx(&tenant, move |tx, counters, _actions| {
        let gtx = SqliteGovernorTx::load(tx, counters)?;
        assert_eq!(
            gtx.find_trigger_by_external("schedule", "commit-ext-1"),
            Some(trig_id)
        );
        let dtx = SqliteDurableTx::new(tx, counters);
        assert!(dtx.get_task(task_id).unwrap().is_some());
        Ok(())
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn governor_full_production_closed_loop_eval_router_shard_report_slot_and_outbox() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };
    use oka_governor::{OutboxReceipt, OutboxStatus, ReportKind, TicketStage};
    use oka_server::{
        spawn_effect_worker, OutboxChannelAdapter, OutboxDeliveryResult, TenantState,
    };

    struct FlakyFeishuAdapter {
        attempts: AtomicUsize,
        delivered: Mutex<Vec<String>>,
    }
    impl OutboxChannelAdapter for FlakyFeishuAdapter {
        fn deliver(&self, _tenant: &TenantState, receipt: &OutboxReceipt) -> OutboxDeliveryResult {
            if receipt.channel_key.as_str() == "feishu:deleted" {
                return OutboxDeliveryResult::PermanentGone("410 channel deleted".into());
            }
            let n = self.attempts.fetch_add(1, Ordering::AcqRel);
            if n == 0 {
                OutboxDeliveryResult::RetryableError("503 rate limited".into())
            } else {
                self.delivered.lock().unwrap().push(receipt.payload.clone());
                OutboxDeliveryResult::Delivered
            }
        }
    }

    let dir = tempdir().unwrap();
    let (pool, eff_rx) = HostPool::new(
        oka_protocol::ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );
    let adapter = Arc::new(FlakyFeishuAdapter {
        attempts: AtomicUsize::new(0),
        delivered: Mutex::new(Vec::new()),
    });
    pool.register_outbox_adapter("feishu", adapter.clone());
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);

    let tenant = pool
        .get_or_open_tenant(oka_server::DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();

    // Configure policy admitting explicit human messages from `alice` on `feishu`.
    pool.tenant_tx(&tenant, |tx, counters, _actions| {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        let mut p = gtx.policy().clone();
        p.accept_mode = AcceptMode::Auto;
        p.sources.insert(
            ShortName::from("feishu"),
            SourcePolicy {
                allowlist: [ShortName::from("alice")].into_iter().collect(),
                ..Default::default()
            },
        );
        p.recompute_version();
        GovernorEngine::update_policy(&mut gtx, p, 1_000);
        GovernorEngine::receive_trigger(
            &mut gtx,
            TriggerInput {
                source_id: "feishu".into(),
                scope: "team".into(),
                external_id: "loop-msg-1".into(),
                thread_key: "t_loop".into(),
                secondary_threads: smallvec![],
                actor_id: "alice".into(),
                actor_is_bot: false,
                addressed: true,
                is_self_origin: false,
                payload_text: "Summarize release notes".into(),
                channel_key: "feishu:t_loop".into(),
            },
            1_010,
        );
        gtx.finish()?;
        Ok(())
    })
    .await
    .unwrap();

    // 1. tick_governor_evals -> candidate_delivered -> DefaultPolicyRouter -> Accept -> CoreShard durable execution!
    let started = tick_governor_evals(&pool, &tenant, 1_020);
    assert_eq!(started, 1);

    // 2. Wait for effect_worker to finish the LLM turn and automatically invoke
    //    GovernorEngine::report_with_completion() + Outbox enqueue + release_worker_slot()!
    let mut completed_ticket = None;
    for _ in 0..40 {
        let tickets = pool
            .tenant_tx(&tenant, |tx, counters, _actions| {
                let gtx = SqliteGovernorTx::load(tx, counters)?;
                let all = gtx.all_tickets();
                gtx.finish()?;
                Ok(all)
            })
            .await
            .unwrap();
        if let Some(t) = tickets.first() {
            if t.stage() == TicketStage::Ended && tenant.active_worker_slots() == 0 {
                completed_ticket = Some(t.clone());
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let ticket = completed_ticket.expect("ticket must reach Ended with worker slot released");
    assert_eq!(ticket.latest_report, Some(ReportKind::Ready));
    assert!(ticket.conversation_id.is_some());
    assert_eq!(tenant.active_worker_slots(), 0);

    // 3. Outbox closed loop: first drain gets RetryableError (backs off 5000ms), second at +5000ms succeeds!
    let now_base = oka_server::now_ms() + 1_000;
    assert_eq!(drain_due_outbox(&pool, &tenant, now_base), 0);
    assert_eq!(adapter.attempts.load(Ordering::Acquire), 1);
    // Still in backoff at +4000ms
    assert_eq!(drain_due_outbox(&pool, &tenant, now_base + 4_000), 0);
    // Due at +5000ms -> Delivered!
    assert_eq!(drain_due_outbox(&pool, &tenant, now_base + 5_000), 1);
    assert_eq!(adapter.delivered.lock().unwrap().len(), 1);
    assert!(adapter.delivered.lock().unwrap()[0].contains("已完成处理"));

    // 4. PermanentGone channel marks receipt DroppedGone and flags open ticket `delivery_failed`!
    let (gone_outbox_id, open_tid) = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let mut t = gtx.get_ticket(ticket.id).unwrap();
            t.open = true;
            t.end_cause = None;
            gtx.save_ticket(t.clone());
            let oid = GovernorEngine::enqueue_outbox(
                &mut gtx,
                "gone-key".into(),
                Some(t.id),
                ShortName::from("feishu:deleted"),
                "hello deleted chat".into(),
                now_base + 6_000,
            );
            gtx.finish()?;
            Ok((oid, t.id))
        })
        .await
        .unwrap();

    assert_eq!(drain_due_outbox(&pool, &tenant, now_base + 6_000), 0);
    pool.tenant_tx(&tenant, move |tx, counters, _actions| {
        let gtx = SqliteGovernorTx::load(tx, counters)?;
        let rec = gtx.get_outbox(gone_outbox_id).unwrap();
        assert_eq!(rec.status, OutboxStatus::DroppedGone);
        let t = gtx.get_ticket(open_tid).unwrap();
        assert!(t.delivery_failed);
        assert_eq!(t.stage(), TicketStage::PersonDelivery);
        gtx.finish()?;
        Ok(())
    })
    .await
    .unwrap();

    worker.abort();
}

#[tokio::test]
async fn governor_http_management_surface_policy_pause_decide_attach_handback_report_and_slots() {
    use std::sync::Arc;
    use oka_server::{build_router, spawn_effect_worker, EvalRoutingContext, GovernorRouter};

    // Manual router leaves Evals open so HTTP `/v1/governor/decide` drives decisions explicitly.
    struct ManualOnlyRouter;
    impl GovernorRouter for ManualOnlyRouter {
        fn route(&self, _ctx: &EvalRoutingContext) -> Option<RouteDecision> {
            None
        }
    }

    let dir = tempdir().unwrap();
    let (pool, eff_rx) = HostPool::new(
        oka_protocol::ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );
    pool.set_governor_router(Arc::new(ManualOnlyRouter));
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    // 1. PUT /v1/governor/policy
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::from("feishu"),
        SourcePolicy {
            allowlist: [ShortName::from("alice")].into_iter().collect(),
            ..Default::default()
        },
    );
    let pol = Policy::new(AcceptMode::Auto, sources, vec![], 60_000);
    let put_pol: serde_json::Value = client
        .put(format!("{base}/v1/governor/policy"))
        .json(&pol)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(put_pol["ok"], true);
    let pol_ver = put_pol["policyVersion"].as_u64().unwrap();

    // 2. POST /v1/governor/pause freezes Eval without changing policyVersion
    let pause_on: serde_json::Value = client
        .post(format!("{base}/v1/governor/pause"))
        .json(&serde_json::json!({ "paused": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pause_on["paused"], true);
    assert_eq!(pause_on["policyVersion"].as_u64().unwrap(), pol_ver);

    // Trigger ingested while paused
    let trig1: serde_json::Value = client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "feishu",
            "scope": "team",
            "externalId": "http-m1",
            "threadKey": "t_http",
            "actorId": "alice",
            "addressed": true,
            "payloadText": "Fix billing bug",
            "channelKey": "web"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trig1["ok"], true);

    let tenant = pool
        .get_or_open_tenant(oka_server::DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();
    assert_eq!(tick_governor_evals(&pool, &tenant, 2_000), 0, "paused must freeze Eval");

    // Unpause -> tick starts Eval -> GET /v1/governor/evals lists it
    let pause_off: serde_json::Value = client
        .post(format!("{base}/v1/governor/pause"))
        .json(&serde_json::json!({ "paused": false }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pause_off["paused"], false);
    assert_eq!(pause_off["policyVersion"].as_u64().unwrap(), pol_ver);
    assert_eq!(tick_governor_evals(&pool, &tenant, 2_010), 1);

    let evals_resp: serde_json::Value = client
        .get(format!("{base}/v1/governor/evals"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let eval_id = evals_resp["evals"][0]["id"].as_u64().unwrap();

    // 3. POST /v1/governor/decide (Accept) launches durable task -> finishes & releases worker slot!
    let decide_resp: serde_json::Value = client
        .post(format!("{base}/v1/governor/decide"))
        .json(&serde_json::json!({
            "evalId": eval_id,
            "policyVersion": pol_ver,
            "action": "accept",
            "title": "Billing fix"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(decide_resp["ok"], true);
    let ticket_id = decide_resp["ticketId"].as_u64().unwrap();
    assert!(decide_resp["taskId"].as_u64().is_some());

    for _ in 0..40 {
        if tenant.active_worker_slots() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(tenant.active_worker_slots(), 0);

    // 4. Human follow-up via POST /v1/governor/trigger resumes ticket, executes, and releases slot!
    let trig2: serde_json::Value = client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "feishu",
            "scope": "team",
            "externalId": "http-m2",
            "threadKey": "t_http",
            "actorId": "alice",
            "addressed": false,
            "payloadText": "Actually check infra alert",
            "channelKey": "web"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(trig2["ok"], true);
    assert_eq!(trig2["slotAcquired"], true);
    for _ in 0..40 {
        if tenant.active_worker_slots() == 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(tenant.active_worker_slots(), 0);

    // 5. Handback trigger 2 -> re-enters Eval -> Attach back to handed-back ticket MUST return 409 Conflict!
    let hb_resp: serde_json::Value = client
        .post(format!("{base}/v1/governor/handback"))
        .json(&serde_json::json!({
            "ticketId": ticket_id,
            "triggerId": 2,
            "reason": "infra not billing",
            "releaseSlot": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(hb_resp["requeuedForEval"], true);
    assert_eq!(tick_governor_evals(&pool, &tenant, 3_000), 1);

    let evals2: serde_json::Value = client
        .get(format!("{base}/v1/governor/evals"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let eval2_id = evals2["evals"][0]["id"].as_u64().unwrap();

    let attach_err = client
        .post(format!("{base}/v1/governor/decide"))
        .json(&serde_json::json!({
            "evalId": eval2_id,
            "policyVersion": pol_ver,
            "action": "attach",
            "ticketId": ticket_id,
            "reason": "try attach back"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(attach_err.status(), reqwest::StatusCode::CONFLICT);

    // 6. POST /v1/governor/report marks ticket Blocked then Ready + Completed and releases slot!
    let rep_resp: serde_json::Value = client
        .post(format!("{base}/v1/governor/report"))
        .json(&serde_json::json!({
            "ticketId": ticket_id,
            "kind": "ready",
            "completeOnReady": true
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(rep_resp["ok"], true);
    assert_eq!(rep_resp["stage"], "Ended");
    assert_eq!(rep_resp["slotReleased"], true);
    assert_eq!(rep_resp["activeWorkerSlots"], 0);

    srv.abort();
    worker.abort();
}

#[tokio::test]
async fn governor_stop_race_queued_followup_slot_preservation_and_real_provider_inheritance() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    };
    use axum::{body::Bytes as AxumBytes, http::StatusCode, response::IntoResponse, routing::post, Router};
    use oka_governor::{EndCause, OutboxReceipt, TicketStage};
    use oka_protocol::{ModelOption, ModelProviderConfig, ModelRef, ModelRoutingConfig};
    use oka_server::{
        apply_governor_decision, build_router, drain_due_outbox_async, spawn_effect_worker,
        tick_governor_evals_async, OutboxChannelAdapter, OutboxDeliveryResult, TenantState,
    };
    use tokio::sync::Notify;

    struct CaptureAdapter(Mutex<Vec<(Option<TicketId>, String)>>);
    impl OutboxChannelAdapter for CaptureAdapter {
        fn deliver(&self, _tenant: &TenantState, receipt: &OutboxReceipt) -> OutboxDeliveryResult {
            self.0
                .lock()
                .unwrap()
                .push((receipt.ticket_id, receipt.payload.clone()));
            OutboxDeliveryResult::Delivered
        }
    }

    // Deterministic mock Anthropic SSE server with explicit synchronization gates for requests 1 & 2.
    let call_count = Arc::new(AtomicUsize::new(0));
    let seen_bodies = Arc::new(Mutex::new(Vec::<String>::new()));
    let req1_started = Arc::new(Notify::new());
    let release_req1 = Arc::new(Notify::new());
    let req2_started = Arc::new(Notify::new());
    let release_req2 = Arc::new(Notify::new());

    let cc = Arc::clone(&call_count);
    let sb = Arc::clone(&seen_bodies);
    let r1s = Arc::clone(&req1_started);
    let r1r = Arc::clone(&release_req1);
    let r2s = Arc::clone(&req2_started);
    let r2r = Arc::clone(&release_req2);

    let mock_app = Router::new().route(
        "/v1/messages",
        post(move |body: AxumBytes| {
            let cc = Arc::clone(&cc);
            let sb = Arc::clone(&sb);
            let r1s = Arc::clone(&r1s);
            let r1r = Arc::clone(&r1r);
            let r2s = Arc::clone(&r2s);
            let r2r = Arc::clone(&r2r);
            async move {
                let idx = cc.fetch_add(1, Ordering::AcqRel);
                sb.lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&body).into_owned());
                let reply = match idx {
                    0 => {
                        r1s.notify_one();
                        r1r.notified().await;
                        "STALE_STOPPED_REPLY"
                    }
                    1 => {
                        r2s.notify_one();
                        r2r.notified().await;
                        "TURN1_INTERMEDIATE"
                    }
                    _ => "TURN2_FINAL_ANSWER",
                };
                let sse_body = format!(
                    "event: message_start\ndata: {{\"message\":{{\"usage\":{{\"input_tokens\":10,\"cache_read_input_tokens\":0}}}}}}\n\n\
                     event: content_block_start\ndata: {{\"index\":0,\"content_block\":{{\"type\":\"text\",\"text\":\"\"}}}}\n\n\
                     event: content_block_delta\ndata: {{\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":\"{reply}\"}}}}\n\n\
                     event: message_delta\ndata: {{\"delta\":{{\"stop_reason\":\"end_turn\"}},\"usage\":{{\"output_tokens\":5}}}}\n\n\
                     event: message_stop\ndata: {{}}\n\n"
                );
                (
                    StatusCode::OK,
                    [("content-type", "text/event-stream")],
                    sse_body,
                )
                    .into_response()
            }
        }),
    );
    let mock_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mock_addr = mock_listener.local_addr().unwrap();
    let mock_srv = tokio::spawn(async move {
        let _ = axum::serve(mock_listener, mock_app).await;
    });

    let dir = tempdir().unwrap();
    let (pool, eff_rx) = HostPool::new(
        oka_protocol::ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );
    let capture = Arc::new(CaptureAdapter(Mutex::new(Vec::new())));
    pool.register_outbox_adapter("feishu", capture.clone());
    let worker = spawn_effect_worker(Arc::clone(&pool), eff_rx);
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let tenant = pool
        .get_or_open_tenant(oka_server::DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();

    // Register local mock Anthropic provider and switch routing via HTTP PUT /v1/models/routing.
    {
        let mut dom = tenant.domain.write().await;
        dom.providers.push(ModelProviderConfig {
            id: "local-anthropic".into(),
            name: "Local Anthropic".into(),
            api: "anthropic-messages".into(),
            base_url: format!("http://{mock_addr}"),
            has_key: true,
            enabled: true,
            models: vec![ModelOption {
                id: "mock-sonnet".into(),
                label: "Mock Sonnet".into(),
                context_window: 128_000,
                supports_vision: false,
            }],
        });
        dom.provider_keys
            .insert("local-anthropic".into(), "test-key".into());
    }
    let put_r = client
        .put(format!("{base}/v1/models/routing"))
        .json(&ModelRoutingConfig::new_single(ModelRef {
            provider_id: "local-anthropic".into(),
            model_id: "mock-sonnet".into(),
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(put_r.status(), 200);

    // Configure Governor policy admitting explicit human triggers from alice on feishu.
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::from("feishu"),
        SourcePolicy {
            allowlist: [ShortName::from("alice")].into_iter().collect(),
            ..Default::default()
        },
    );
    let pol = Policy::new(AcceptMode::Auto, sources, vec![], 60_000);
    let pol_ver = pol.version();
    client
        .put(format!("{base}/v1/governor/policy"))
        .json(&pol)
        .send()
        .await
        .unwrap();

    // === Part 1: Stop vs in-flight effect_worker race + Real provider inheritance ===
    client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "feishu",
            "scope": "team",
            "externalId": "race-m1",
            "threadKey": "t_race",
            "actorId": "alice",
            "addressed": true,
            "payloadText": "Stop me mid-flight",
            "channelKey": "feishu:t_race"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(tick_governor_evals_async(&pool, &tenant, 10_000).await, 1);

    // Wait until effect_worker actually hits the real HTTP mock Anthropic endpoint!
    tokio::time::timeout(std::time::Duration::from_secs(3), req1_started.notified())
        .await
        .expect("governed ticket must route through tenant's configured real Anthropic provider");
    assert_eq!(tenant.active_worker_slots(), 1);
    {
        let bodies = seen_bodies.lock().unwrap();
        assert!(bodies[0].contains("Stop me mid-flight"));
        assert!(
            bodies[0].contains("\"tools\""),
            "governed ticket conversation must inherit builtin_tools_json_for_api"
        );
    }

    // While LLM call #1 is in-flight, find Ticket 1 and stop it via Governor Stop!
    let t1_id = pool
        .tenant_tx(&tenant, |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let id = gtx.all_tickets()[0].id;
            gtx.finish()?;
            Ok(id)
        })
        .await
        .unwrap();

    // Create an explicit stop eval on `t_race` and apply RouteDecision::Stop while call #1 is in-flight!
    let stop_eval_id = pool
        .tenant_tx(&tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let mut th = gtx.find_thread("feishu", "t_race").unwrap();
            let trig_id = gtx.next_trigger_id();
            gtx.save_trigger(oka_governor::TriggerRecord {
                id: trig_id,
                source_id: "feishu".into(),
                scope: "team".into(),
                external_id: "race-stop".into(),
                thread_key: "t_race".into(),
                secondary_threads: smallvec![],
                actor_id: "alice".into(),
                actor_is_bot: false,
                addressed: true,
                is_self_origin: false,
                occurred_at: 10_005,
                payload_text: "stop now".into(),
                channel_key: "feishu:t_race".into(),
            });
            th.queued_triggers.push(trig_id);
            gtx.save_thread(th);
            let evals = GovernorEngine::evaluate_due(&mut gtx, 10_006);
            gtx.finish()?;
            Ok(evals[0].id)
        })
        .await
        .unwrap();

    apply_governor_decision(
        &pool,
        &tenant,
        stop_eval_id,
        pol_ver,
        RouteDecision::Stop {
            ticket_id: t1_id,
            reason: "user cancelled".into(),
        },
        10_007,
    )
    .await
    .unwrap();
    assert_eq!(tenant.active_worker_slots(), 0);

    // Release slow HTTP response #1 so effect_worker finishes AFTER Stop!
    release_req1.notify_one();
    tokio::time::sleep(std::time::Duration::from_millis(120)).await;

    // Verify Stop invariant held: still StoppedByPerson, ZERO outbox reply, 0 slots, report returns 409!
    pool.tenant_tx(&tenant, move |tx, counters, _actions| {
        let gtx = SqliteGovernorTx::load(tx, counters)?;
        let t1 = gtx.get_ticket(t1_id).unwrap();
        assert_eq!(t1.end_cause, Some(EndCause::StoppedByPerson));
        assert!(t1.is_stopped_by_person());
        assert!(
            gtx.pending_outbox().is_empty(),
            "stopped ticket must never enqueue stale outbox reply"
        );
        gtx.finish()?;
        Ok(())
    })
    .await
    .unwrap();
    assert_eq!(tenant.active_worker_slots(), 0);

    let rep_stopped = client
        .post(format!("{base}/v1/governor/report"))
        .json(&serde_json::json!({
            "ticketId": t1_id.0,
            "kind": "ready",
            "completeOnReady": true
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(rep_stopped.status(), reqwest::StatusCode::CONFLICT);

    // === Part 2: Queued follow-up while running preserves WorkerSlot & waits for Turn 2 ===
    client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "feishu",
            "scope": "team",
            "externalId": "q-m1",
            "threadKey": "t_queue",
            "actorId": "alice",
            "addressed": true,
            "payloadText": "Start long task",
            "channelKey": "feishu:t_queue"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(tick_governor_evals_async(&pool, &tenant, 20_000).await, 1);

    // Wait until turn 1 is in-flight at mock Anthropic server.
    tokio::time::timeout(std::time::Duration::from_secs(3), req2_started.notified())
        .await
        .expect("turn 1 must reach mock server");
    assert_eq!(tenant.active_worker_slots(), 1);

    // Send human follow-up on the SAME thread while turn 1 is actively running!
    let follow_resp: serde_json::Value = client
        .post(format!("{base}/v1/governor/trigger"))
        .json(&serde_json::json!({
            "sourceId": "feishu",
            "scope": "team",
            "externalId": "q-m2",
            "threadKey": "t_queue",
            "actorId": "alice",
            "addressed": false,
            "payloadText": "Follow-up detail for turn 2",
            "channelKey": "feishu:t_queue"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(follow_resp["ok"], true);
    assert_eq!(follow_resp["slotAcquired"], true);
    assert_eq!(follow_resp["dispatchedTasks"].as_array().unwrap().len(), 0);
    // CRITICAL INVARIANT: queuing a follow-up behind an active task MUST NOT release its worker slot!
    assert_eq!(
        tenant.active_worker_slots(),
        1,
        "worker slot must stay held while turn 1 is still executing"
    );

    // Release turn 1 -> CoreShard pops follow-up from inbox -> dispatches turn 2 -> completes!
    release_req2.notify_one();

    let mut t2_done = None;
    for _ in 0..60 {
        let t2 = pool
            .tenant_tx(&tenant, |tx, counters, _actions| {
                let gtx = SqliteGovernorTx::load(tx, counters)?;
                let all = gtx.all_tickets();
                gtx.finish()?;
                Ok(all.into_iter().nth(1))
            })
            .await
            .unwrap();
        if let Some(t) = t2 {
            if t.stage() == TicketStage::Ended && tenant.active_worker_slots() == 0 {
                t2_done = Some(t);
                break;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    let t2 = t2_done.expect("ticket 2 must finish after turn 2 completes and release slot");
    assert_eq!(t2.end_cause, Some(EndCause::Completed));
    assert_eq!(call_count.load(Ordering::Acquire), 3, "expected 1 stopped call + turn 1 + turn 2");
    assert!(
        seen_bodies.lock().unwrap()[2].contains("Follow-up detail for turn 2"),
        "turn 2 must carry queued follow-up payload"
    );

    // Drain outbox via async path: MUST deliver TURN2_FINAL_ANSWER (not TURN1_INTERMEDIATE)!
    let drained = drain_due_outbox_async(&pool, &tenant, oka_server::now_ms() + 1_000).await;
    assert_eq!(drained, 1);
    let captured = capture.0.lock().unwrap();
    assert_eq!(captured.len(), 1);
    assert_eq!(captured[0].0, Some(t2.id));
    assert!(
        captured[0].1.contains("TURN2_FINAL_ANSWER"),
        "outbox must contain final turn 2 reply, got: {:?}",
        captured[0]
    );

    mock_srv.abort();
    srv.abort();
    worker.abort();
}
