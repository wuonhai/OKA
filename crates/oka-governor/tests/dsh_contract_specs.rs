use oka_governor::{
    policy_effects, AcceptMode, AdmissionCellKind, AdmissionChoice, AdmissionRow, AdmissionTable,
    DecisionApplied, EndCause, EvalOutcome, GateStrength, GovernorEngine, GovernorError, GovernorTx,
    IngestOutcome, Mandate, MandateBasis, MemGovernorStore, Policy, PolicyEffect, RelayNoticeKind,
    ReportKind, RouteDecision, RuleDef, SourcePolicy, TicketRecord, TicketStage, TriggerInput,
    WorkerSlots,
};
use oka_store::{ConversationId, ShortName, ThreadId, TicketId, TriggerId};
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::smallvec;

const CHAT: &str = "oc_team";
const OBSERVED: &str = "oc_observed";
const DIRECT: &str = "direct";
const ALICE: &str = "ou_alice";
const STRANGER: &str = "ou_stranger";
const GUEST: &str = "ou_guest";

fn make_policy(
    mode: AcceptMode,
    allowed: &[&str],
    observed: &[&str],
    listened: Option<&[&str]>,
    direct: &[&str],
    admission_rows: Vec<(&str, AdmissionRow)>,
    rules: Vec<RuleDef>,
) -> Policy {
    let mut rows = FxHashMap::default();
    for (k, r) in admission_rows {
        rows.insert(ShortName::from(k), r);
    }
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::from("feishu"),
        SourcePolicy {
            allowlist: allowed.iter().map(|s| ShortName::from(*s)).collect(),
            bot_allowlist: FxHashSet::default(),
            admission: AdmissionTable {
                rows,
                default_row: AdmissionRow::default(),
            },
            receive_all_scopes: observed.iter().map(|s| ShortName::from(*s)).collect(),
            listened_scopes: listened
                .map(|ls| ls.iter().map(|s| ShortName::from(*s)).collect()),
            direct_scopes: direct.iter().map(|s| ShortName::from(*s)).collect(),
        },
    );
    Policy::new(mode, sources, rules, 60_000)
}

#[test]
fn dsh_policy_revalidate_full_288_case_matrix() {
    let sender = "ou_sender";
    let origins = [
        (AdmissionCellKind::ListedUnaddressed, GateStrength::Inferred),
        (AdmissionCellKind::UnlistedAddressed, GateStrength::Explicit),
        (AdmissionCellKind::UnlistedAddressed, GateStrength::Inferred),
        (AdmissionCellKind::UnlistedUnaddressed, GateStrength::Inferred),
    ];

    let mut count = 0usize;
    for (cell, strength) in origins {
        for listed in [true, false] {
            for mode in [AcceptMode::Off, AcceptMode::Observe, AcceptMode::Auto] {
                for rule_on in [true, false] {
                    for scope_kind in ["all", "mentions", "none"] {
                        for holds in [true, false] {
                            count += 1;
                            let grant = |target_cell: AdmissionCellKind| -> AdmissionChoice {
                                if !holds {
                                    AdmissionChoice::Ignore
                                } else if target_cell == AdmissionCellKind::UnlistedAddressed {
                                    if strength == GateStrength::Explicit {
                                        AdmissionChoice::Explicit
                                    } else {
                                        AdmissionChoice::Inferred
                                    }
                                } else {
                                    AdmissionChoice::Inferred
                                }
                            };
                            let row = AdmissionRow {
                                listed_unaddressed: grant(AdmissionCellKind::ListedUnaddressed),
                                unlisted_addressed: grant(AdmissionCellKind::UnlistedAddressed),
                                unlisted_unaddressed: grant(AdmissionCellKind::UnlistedUnaddressed),
                            };
                            let (observed, listened): (&[&str], Option<&[&str]>) = match scope_kind {
                                "all" => (&[CHAT], Some(&[CHAT])),
                                "mentions" => (&[], Some(&[CHAT])),
                                "none" => (&[], Some(&[])),
                                _ => unreachable!(),
                            };
                            let allowed_arr: &[&str] = if listed { &[sender] } else { &[] };
                            let policy = make_policy(
                                mode,
                                allowed_arr,
                                observed,
                                listened,
                                &[],
                                vec![(CHAT, row)],
                                vec![RuleDef {
                                    name: ShortName::from("copy"),
                                    enabled: rule_on,
                                    instructions: "x".into(),
                                }],
                            );
                            let addressed = cell == AdmissionCellKind::UnlistedAddressed;
                            let matched_rules = if strength == GateStrength::Inferred {
                                smallvec![ShortName::from("copy")]
                            } else {
                                smallvec![]
                            };
                            let mandate = Mandate {
                                policy_version: 1,
                                strength,
                                source_id: ShortName::from("feishu"),
                                scope: ShortName::from(CHAT),
                                actor_id: ShortName::from(sender),
                                addressed,
                                matched_rules,
                                basis: MandateBasis::AdmissionCell {
                                    cell,
                                    observed: strength == GateStrength::Inferred,
                                },
                            };

                            // Exact oracle from dsh-superagent policy.spec.ts:171-178
                            let expected = if scope_kind == "none" {
                                false
                            } else if cell == AdmissionCellKind::UnlistedAddressed && listed {
                                true
                            } else {
                                let effective =
                                    if cell == AdmissionCellKind::UnlistedUnaddressed && listed {
                                        AdmissionCellKind::ListedUnaddressed
                                    } else {
                                        cell
                                    };
                                if (effective == AdmissionCellKind::ListedUnaddressed && !listed)
                                    || !holds
                                {
                                    false
                                } else {
                                    strength == GateStrength::Explicit
                                        || (mode == AcceptMode::Auto && rule_on)
                                }
                            };

                            let actual = policy.revalidate(&mandate).is_ok();
                            assert_eq!(
                                actual, expected,
                                "mismatch for cell={cell:?} strength={strength:?} listed={listed} mode={mode:?} rule_on={rule_on} scope={scope_kind} holds={holds}: got {:?}",
                                policy.revalidate(&mandate)
                            );
                        }
                    }
                }
            }
        }
    }
    assert_eq!(count, 288);
}

#[test]
fn dsh_policy_gate_at_only_direct_validate_and_effects() {
    // 1. Unaddressed cells cannot be Explicit in admission table.
    for bad_row in [
        AdmissionRow {
            listed_unaddressed: AdmissionChoice::Explicit,
            unlisted_addressed: AdmissionChoice::Ignore,
            unlisted_unaddressed: AdmissionChoice::Ignore,
        },
        AdmissionRow {
            listed_unaddressed: AdmissionChoice::Ignore,
            unlisted_addressed: AdmissionChoice::Ignore,
            unlisted_unaddressed: AdmissionChoice::Explicit,
        },
    ] {
        let p = make_policy(
            AcceptMode::Auto,
            &[],
            &[OBSERVED],
            None,
            &[],
            vec![(OBSERVED, bad_row)],
            vec![],
        );
        assert!(p.validate().is_err());
    }

    // 2. @-only chat ignores unaddressed human messages even when admission cell is Inferred;
    //    observed chat admits listedUnaddressed as Inferred; unlisted direct followup is rejected.
    let p = make_policy(
        AcceptMode::Auto,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED, DIRECT]),
        &[DIRECT],
        vec![
            (
                CHAT,
                AdmissionRow {
                    listed_unaddressed: AdmissionChoice::Inferred,
                    unlisted_addressed: AdmissionChoice::Ignore,
                    unlisted_unaddressed: AdmissionChoice::Inferred,
                },
            ),
            (
                OBSERVED,
                AdmissionRow {
                    listed_unaddressed: AdmissionChoice::Inferred,
                    unlisted_addressed: AdmissionChoice::Ignore,
                    unlisted_unaddressed: AdmissionChoice::Ignore,
                },
            ),
        ],
        vec![RuleDef {
            name: ShortName::from("copy"),
            enabled: true,
            instructions: "Fix copy".into(),
        }],
    );
    assert!(p.validate().is_ok());

    // @-only rejects unaddressed messages from listed AND unlisted senders:
    assert_eq!(
        p.gate("feishu", CHAT, ALICE, false, false, false).strength,
        GateStrength::NotAdmitted
    );
    assert_eq!(
        p.gate("feishu", CHAT, STRANGER, false, false, false).strength,
        GateStrength::NotAdmitted
    );
    // Observed chat admits listed unaddressed:
    assert_eq!(
        p.gate("feishu", OBSERVED, ALICE, false, false, false).strength,
        GateStrength::Inferred
    );
    // Direct message from unlisted sender is NEVER admitted as a thread follow-up:
    assert_eq!(
        p.gate("feishu", DIRECT, GUEST, false, true, true).strength,
        GateStrength::NotAdmitted
    );

    // 3. policy_effects: auto -> observe reports ProactiveDisabled only (not RequesterRevoked).
    let p_obs = make_policy(
        AcceptMode::Observe,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED, DIRECT]),
        &[DIRECT],
        vec![(
            OBSERVED,
            AdmissionRow {
                listed_unaddressed: AdmissionChoice::Inferred,
                unlisted_addressed: AdmissionChoice::Ignore,
                unlisted_unaddressed: AdmissionChoice::Ignore,
            },
        )],
        vec![RuleDef {
            name: ShortName::from("copy"),
            enabled: true,
            instructions: "Fix copy".into(),
        }],
    );
    let m_obs = Mandate {
        policy_version: p.version(),
        strength: GateStrength::Inferred,
        source_id: ShortName::from("feishu"),
        scope: ShortName::from(OBSERVED),
        actor_id: ShortName::from(ALICE),
        addressed: false,
        matched_rules: smallvec![ShortName::from("copy")],
        basis: MandateBasis::AdmissionCell {
            cell: AdmissionCellKind::ListedUnaddressed,
            observed: true,
        },
    };
    let eff = policy_effects(&p, &p_obs, &m_obs);
    assert_eq!(eff.as_slice(), &[PolicyEffect::ProactiveDisabled]);

    // 4. update_policy updating receive_all_scopes / eval_timeout_ms keeps version AND persists!
    let mut p_ext = p.clone();
    p_ext.eval_timeout_ms = 300_000;
    p_ext
        .sources
        .get_mut("feishu")
        .unwrap()
        .receive_all_scopes
        .insert(ShortName::from(CHAT));
    p_ext.recompute_version();
    assert_eq!(p_ext.version(), p.version());

    let mut store = MemGovernorStore::new(p.clone());
    let notified = GovernorEngine::update_policy(&mut store, p_ext, 500);
    assert!(notified.is_empty());
    assert_eq!(store.policy().eval_timeout_ms, 300_000);
    assert!(store.policy().sources["feishu"].is_observed(CHAT));
}

#[test]
fn dsh_ticket_stage_17_rows_and_can_retry_14_cases() {
    let base_ticket = || TicketRecord {
        id: TicketId(1),
        title: "x".into(),
        origin_thread_id: ThreadId(1),
        origin_trigger_id: TriggerId(1),
        conversation_id: Some(ConversationId(1)),
        mandate: Mandate {
            policy_version: 1,
            strength: GateStrength::Explicit,
            source_id: ShortName::from("feishu"),
            scope: ShortName::from(CHAT),
            actor_id: ShortName::from(ALICE),
            addressed: true,
            matched_rules: smallvec![],
            basis: MandateBasis::Addressed,
        },
        open: true,
        end_cause: None,
        assignment_running: true,
        assignment_pending: false,
        has_assignment: true,
        delivery_failed: false,
        has_attention: false,
        latest_report: None,
        human_message_since_block: false,
        channels: smallvec![],
        received_inputs: vec![],
        context_only_inputs: FxHashSet::default(),
        handed_back: FxHashSet::default(),
        acked_triggers: FxHashSet::default(),
        unread_followups: FxHashSet::default(),
        policy_notices: vec![],
        relay_notices: vec![],
        updated_at: 0,
    };

    let stage_cases = [
        ("undelivered Input", { let mut t = base_ticket(); t.delivery_failed = true; t }, TicketStage::PersonDelivery),
        ("delivery before answer and review", { let mut t = base_ticket(); t.delivery_failed = true; t.has_attention = true; t.latest_report = Some(ReportKind::Ready); t }, TicketStage::PersonDelivery),
        ("Attention", { let mut t = base_ticket(); t.has_attention = true; t }, TicketStage::PersonAnswer),
        ("answer before review", { let mut t = base_ticket(); t.has_attention = true; t.latest_report = Some(ReportKind::Ready); t }, TicketStage::PersonAnswer),
        ("answer before failure", { let mut t = base_ticket(); t.has_attention = true; t.latest_report = Some(ReportKind::Failed); t }, TicketStage::PersonAnswer),
        ("ready Report", { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Ready); t }, TicketStage::PersonReview),
        ("ready Report of ended Assignment", { let mut t = base_ticket(); t.assignment_running = false; t.latest_report = Some(ReportKind::Ready); t }, TicketStage::PersonReview),
        ("blocked Report", { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Blocked); t }, TicketStage::PersonBlocked),
        ("failed Report", { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Failed); t }, TicketStage::PersonFailed),
        ("blocked Report person answered since", { let mut t = base_ticket(); t.human_message_since_block = true; t.latest_report = Some(ReportKind::Blocked); t }, TicketStage::Working),
        ("no Assignment", { let mut t = base_ticket(); t.assignment_running = false; t.has_assignment = false; t }, TicketStage::WorkingQueued),
        ("pending Assignment after failed report", { let mut t = base_ticket(); t.assignment_running = false; t.assignment_pending = true; t.latest_report = Some(ReportKind::Failed); t }, TicketStage::WorkingQueued),
        ("waiting Report", { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Waiting); t }, TicketStage::Idle),
        ("ended Assignment", { let mut t = base_ticket(); t.assignment_running = false; t }, TicketStage::Idle),
        ("running Assignment", base_ticket(), TicketStage::Working),
        ("progress Report", { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Progress); t }, TicketStage::Working),
        ("ended Ticket overrides attention & failed", { let mut t = base_ticket(); t.open = false; t.end_cause = Some(EndCause::StoppedByPerson); t.has_attention = true; t.latest_report = Some(ReportKind::Failed); t }, TicketStage::Ended),
    ];
    for (label, t, expected) in stage_cases {
        assert_eq!(t.stage(), expected, "stage failed for: {label}");
    }

    let retry_cases = [
        ("failed open", true, { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Failed); t }),
        ("blocked open", true, { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Blocked); t }),
        ("failed + attention", true, { let mut t = base_ticket(); t.has_attention = true; t.latest_report = Some(ReportKind::Failed); t }),
        ("blocked + undelivered", true, { let mut t = base_ticket(); t.delivery_failed = true; t.latest_report = Some(ReportKind::Blocked); t }),
        ("failed ended", false, { let mut t = base_ticket(); t.open = false; t.latest_report = Some(ReportKind::Failed); t }),
        ("retried already (pending)", false, { let mut t = base_ticket(); t.assignment_running = false; t.assignment_pending = true; t.latest_report = Some(ReportKind::Failed); t }),
        ("ready", false, { let mut t = base_ticket(); t.latest_report = Some(ReportKind::Ready); t }),
        ("running", false, base_ticket()),
        ("no Assignment", false, { let mut t = base_ticket(); t.assignment_running = false; t.has_assignment = false; t }),
        ("failed answered since", false, { let mut t = base_ticket(); t.human_message_since_block = true; t.latest_report = Some(ReportKind::Failed); t }),
        ("failed answered since + delivery failed", true, { let mut t = base_ticket(); t.human_message_since_block = true; t.delivery_failed = true; t.latest_report = Some(ReportKind::Failed); t }),
        ("working + delivery failed", true, { let mut t = base_ticket(); t.delivery_failed = true; t }),
        ("ended + delivery failed", false, { let mut t = base_ticket(); t.open = false; t.delivery_failed = true; t }),
        ("delivery failed stage + retryable", true, { let mut t = base_ticket(); t.human_message_since_block = true; t.delivery_failed = true; t.latest_report = Some(ReportKind::Failed); assert_eq!(t.stage(), TicketStage::PersonDelivery); t }),
    ];
    for (label, expected, t) in retry_cases {
        assert_eq!(t.can_retry(), expected, "can_retry failed for: {label}");
    }
}

#[test]
fn dsh_core_engine_and_followup_guards() {
    let p = make_policy(
        AcceptMode::Auto,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED]),
        &[],
        vec![],
        vec![],
    );
    let mut store = MemGovernorStore::new(p.clone());

    // Batch 2 triggers before evaluate_due -> both must enter received_inputs on Accept!
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "m1".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "first".into(),
            channel_key: "fs:t1".into(),
        },
        100,
    );
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "m2".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "second".into(),
            channel_key: "fs:t1".into(),
        },
        105,
    );

    let evals = GovernorEngine::evaluate_due(&mut store, 110);
    assert_eq!(evals.len(), 1);
    let ev1 = &evals[0];
    assert!(ev1.delivered_at.is_none());

    // Timeout MUST NOT expire while candidate is not yet delivered!
    let next_evals = GovernorEngine::evaluate_due(&mut store, 1_000_000);
    assert!(next_evals.is_empty());

    // Deliver candidate -> now after 2 expires, 3rd expires to Unavailable.
    GovernorEngine::candidate_delivered(&mut store, ev1.id, 1_000_000).unwrap();
    assert!(GovernorEngine::evaluate_due(&mut store, 1_059_999).is_empty());
    let retry1 = GovernorEngine::evaluate_due(&mut store, 1_060_000);
    assert_eq!(retry1.len(), 1);
    let DecisionApplied::Accepted { ticket_id, .. } = GovernorEngine::decide(
        &mut store,
        retry1[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Task".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        1_060_001,
    )
    .unwrap() else {
        panic!("expected accepted");
    };

    // Full batch preserved in received_inputs!
    let ticket = store.get_ticket(ticket_id).unwrap();
    assert_eq!(ticket.received_inputs.len(), 2);

    // Double decide -> EvalAlreadyDecided!
    assert_eq!(
        GovernorEngine::decide(
            &mut store,
            retry1[0].id,
            p.version(),
            RouteDecision::Ignore {
                reason: "dup".into(),
                would_accept: false,
            },
            1_060_002,
        ),
        Err(GovernorError::EvalAlreadyDecided)
    );

    // Guest follow-up is Inferred -> RouteDecision::Stop MUST fail with StopRequiresExplicit!
    let guest_out = GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "g1".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: GUEST.into(),
            actor_is_bot: false,
            addressed: false,
            is_self_origin: false,
            payload_text: "stop please".into(),
            channel_key: "fs:t1".into(),
        },
        1_060_010,
    );
    let IngestOutcome::DeliveredToTickets { trigger_id: guest_tid, .. } = guest_out else {
        panic!("expected delivered");
    };
    GovernorEngine::handback(&mut store, ticket_id, guest_tid, "scope", 1_060_011).unwrap();
    let guest_evals = GovernorEngine::evaluate_due(&mut store, 1_060_012);
    assert_eq!(guest_evals.len(), 1);
    assert_eq!(guest_evals[0].strength, GateStrength::Inferred);
    assert_eq!(
        GovernorEngine::decide(
            &mut store,
            guest_evals[0].id,
            p.version(),
            RouteDecision::Stop {
                ticket_id,
                reason: "guest stop".into(),
            },
            1_060_013,
        ),
        Err(GovernorError::StopRequiresExplicit)
    );
    // Clean up guest eval cleanly
    GovernorEngine::decide(
        &mut store,
        guest_evals[0].id,
        p.version(),
        RouteDecision::Ignore {
            reason: "ignore guest".into(),
            would_accept: false,
        },
        1_060_014,
    )
    .unwrap();

    // Complete ticket cleanly -> human follow-up resumes it when Mandate still valid!
    GovernorEngine::report_with_completion(&mut store, ticket_id, ReportKind::Ready, false, true, 1_060_020)
        .unwrap();
    assert_eq!(store.get_ticket(ticket_id).unwrap().stage(), TicketStage::Ended);

    let resume_out = GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "m3".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: false,
            is_self_origin: false,
            payload_text: "also fix header".into(),
            channel_key: "fs:t1".into(),
        },
        1_060_030,
    );
    assert!(matches!(
        resume_out,
        IngestOutcome::DeliveredToTickets { resumed_tickets, .. } if resumed_tickets.as_slice() == &[ticket_id]
    ));
    assert_eq!(
        store.get_ticket(ticket_id).unwrap().stage(),
        TicketStage::WorkingQueued
    );
}

#[test]
fn dsh_route_attach_rejects_handed_back_and_stopped_and_subscribes_thread() {
    let p = make_policy(
        AcceptMode::Auto,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED]),
        &[],
        vec![],
        vec![],
    );
    let mut store = MemGovernorStore::new(p.clone());

    // Create Ticket 1 on thread t1.
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "a1".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Build auth".into(),
            channel_key: "fs:t1".into(),
        },
        10,
    );
    let ev1 = GovernorEngine::evaluate_due(&mut store, 10);
    let DecisionApplied::Accepted { ticket_id: t1, .. } = GovernorEngine::decide(
        &mut store,
        ev1[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Auth".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        11,
    )
    .unwrap() else {
        panic!("expected accepted");
    };

    // New message on thread t2 -> Attach to Ticket 1!
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "a2".into(),
            thread_key: "t2".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Also include OAuth on t2".into(),
            channel_key: "fs:t2".into(),
        },
        20,
    );
    let ev2 = GovernorEngine::evaluate_due(&mut store, 20);
    assert_eq!(ev2.len(), 1);
    let applied = GovernorEngine::decide(
        &mut store,
        ev2[0].id,
        p.version(),
        RouteDecision::Attach {
            ticket_id: t1,
            reason: "same auth scope".into(),
            ack_message: Some("Attached to Auth".into()),
        },
        21,
    )
    .unwrap();
    assert_eq!(
        applied,
        DecisionApplied::Attached {
            ticket_id: t1,
            eval_id: ev2[0].id
        }
    );
    assert_eq!(store.get_eval(ev2[0].id).unwrap().outcome, Some(EvalOutcome::Attach));
    assert_eq!(GovernorEngine::outbox_poll_due(&store, 21).len(), 1);

    // Future human follow-up on t2 now fans out directly to Ticket 1!
    let follow_out = GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "a3".into(),
            thread_key: "t2".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: false,
            is_self_origin: false,
            payload_text: "Actually this is a billing question".into(),
            channel_key: "fs:t2".into(),
        },
        30,
    );
    let IngestOutcome::DeliveredToTickets {
        trigger_id: handback_trig,
        tickets,
        queued_for_eval,
        ..
    } = follow_out
    else {
        panic!("expected delivered to t1 on attached thread t2");
    };
    assert_eq!(tickets.as_slice(), &[t1]);
    assert!(!queued_for_eval);

    // Ticket 1 hands back the trigger -> re-enters Eval on t2!
    assert!(GovernorEngine::handback(&mut store, t1, handback_trig, "not auth", 31).unwrap());
    let ev3 = GovernorEngine::evaluate_due(&mut store, 32);
    assert_eq!(ev3.len(), 1);

    // Router MUST be rejected if it tries to Attach back to t1 (the ticket that handed it back)!
    let err = GovernorEngine::decide(
        &mut store,
        ev3[0].id,
        p.version(),
        RouteDecision::Attach {
            ticket_id: t1,
            reason: "retry attach".into(),
            ack_message: None,
        },
        33,
    )
    .unwrap_err();
    assert_eq!(err, GovernorError::AttachHandedBackTicket);

    // Router can Accept as a new Ticket 2 instead.
    let DecisionApplied::Accepted { ticket_id: t2, .. } = GovernorEngine::decide(
        &mut store,
        ev3[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Billing".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        34,
    )
    .unwrap() else {
        panic!("expected accept t2");
    };
    assert_ne!(t1, t2);

    // Stop t2 by person -> Attach to stopped ticket MUST fail with TicketStoppedByPerson!
    GovernorEngine::complete_ticket(&mut store, t2, EndCause::StoppedByPerson, 40).unwrap();
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "a4".into(),
            thread_key: "t3".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Try attach stopped".into(),
            channel_key: "fs:t3".into(),
        },
        41,
    );
    let ev4 = GovernorEngine::evaluate_due(&mut store, 41);
    assert_eq!(
        GovernorEngine::decide(
            &mut store,
            ev4[0].id,
            p.version(),
            RouteDecision::Attach {
                ticket_id: t2,
                reason: "stopped".into(),
                ack_message: None,
            },
            42,
        ),
        Err(GovernorError::TicketStoppedByPerson)
    );
}

#[test]
fn dsh_global_paused_preserves_policy_version_and_freezes_eval_and_outbox() {
    let p = make_policy(
        AcceptMode::Auto,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED]),
        &[],
        vec![],
        vec![],
    );
    let v_before = p.version();
    let mut store = MemGovernorStore::new(p);

    GovernorEngine::enqueue_outbox(
        &mut store,
        "k_pause".into(),
        Some(TicketId(1)),
        ShortName::from("fs:t1"),
        "pending delivery".into(),
        10,
    );
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "p1".into(),
            thread_key: "t_pause".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Need help".into(),
            channel_key: "fs:t_pause".into(),
        },
        10,
    );

    // Pause globally: policy_version MUST NOT change, Eval & Outbox MUST freeze!
    GovernorEngine::set_paused(&mut store, true);
    assert!(GovernorEngine::is_paused(&store));
    assert_eq!(store.policy().version(), v_before);
    assert!(GovernorEngine::evaluate_due(&mut store, 20).is_empty());
    assert!(GovernorEngine::outbox_poll_due(&store, 20).is_empty());

    // Unpause: policy_version still identical, queued Eval & Outbox immediately release!
    GovernorEngine::set_paused(&mut store, false);
    assert!(!GovernorEngine::is_paused(&store));
    assert_eq!(store.policy().version(), v_before);
    let evals = GovernorEngine::evaluate_due(&mut store, 30);
    assert_eq!(evals.len(), 1);
    let due = GovernorEngine::outbox_poll_due(&store, 30);
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].payload, "pending delivery");
}

#[test]
fn dsh_secondary_threads_correlated_index_relay_notices_and_multi_worker_host() {
    let p = make_policy(
        AcceptMode::Auto,
        &[ALICE],
        &[OBSERVED],
        Some(&[CHAT, OBSERVED]),
        &[],
        vec![],
        vec![],
    );
    let mut store = MemGovernorStore::new(p.clone());
    let mut slots = WorkerSlots::new(2);

    // Worker 1 owns Ticket 1 on thread `issue-101`.
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "c1".into(),
            thread_key: "issue-101".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Investigate prod issue 101".into(),
            channel_key: "fs:issue-101".into(),
        },
        100,
    );
    let ev1 = GovernorEngine::evaluate_due(&mut store, 100);
    let DecisionApplied::Accepted { ticket_id: w1_ticket, .. } = GovernorEngine::decide(
        &mut store,
        ev1[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Issue 101".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        101,
    )
    .unwrap() else {
        panic!("expected w1 ticket");
    };
    assert!(slots.try_acquire(w1_ticket, false));

    // Trigger on `pr-202` references secondary thread `issue-101`:
    // 1. Bidirectional `correlated` edge is created between `pr-202` and `issue-101`.
    // 2. Ticket 1 on `issue-101` receives a `CorrelatedThreadTrigger` relay notice!
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "c2".into(),
            thread_key: "pr-202".into(),
            secondary_threads: smallvec!["issue-101".into()],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "PR 202 fixes root cause for issue 101".into(),
            channel_key: "fs:pr-202".into(),
        },
        110,
    );
    let t_issue = store.find_thread("feishu", "issue-101").unwrap();
    let t_pr = store.find_thread("feishu", "pr-202").unwrap();
    assert!(t_issue.correlated.contains(&t_pr.id));
    assert!(t_pr.correlated.contains(&t_issue.id));
    assert_eq!(
        GovernorEngine::correlated_threads(&store, t_pr.id)
            .iter()
            .map(|t| t.id)
            .collect::<Vec<_>>(),
        vec![t_issue.id]
    );
    assert_eq!(
        GovernorEngine::correlated_tickets(&store, t_pr.id),
        vec![w1_ticket]
    );

    let w1_notices = GovernorEngine::drain_relay_notices(&mut store, w1_ticket, 111).unwrap();
    assert_eq!(w1_notices.len(), 1);
    assert_eq!(w1_notices[0].kind, RelayNoticeKind::CorrelatedThreadTrigger);
    assert_eq!(w1_notices[0].from_thread_id, t_pr.id);
    assert!(GovernorEngine::drain_relay_notices(&mut store, w1_ticket, 112)
        .unwrap()
        .is_empty());

    // Worker 2 accepts `pr-202` and is ALSO attached to `issue-101` so both workers collaborate.
    let ev2 = GovernorEngine::evaluate_due(&mut store, 115);
    let DecisionApplied::Accepted { ticket_id: w2_ticket, .. } = GovernorEngine::decide(
        &mut store,
        ev2[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "PR 202".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        116,
    )
    .unwrap() else {
        panic!("expected w2 ticket");
    };
    assert!(slots.try_acquire(w2_ticket, false));

    // Subscribe w2_ticket to issue-101 to test multi-worker co-ownership & PeerHandback relay.
    let mut t_issue_mut = store.get_thread(t_issue.id).unwrap();
    t_issue_mut.subscriptions.insert(w2_ticket);
    store.save_thread(t_issue_mut);

    let shared_out = GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "c3".into(),
            thread_key: "issue-101".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: false,
            is_self_origin: false,
            payload_text: "Update PR 202 tests too".into(),
            channel_key: "fs:issue-101".into(),
        },
        120,
    );
    let IngestOutcome::DeliveredToTickets {
        trigger_id: shared_trig,
        tickets,
        queued_for_eval,
        ..
    } = shared_out
    else {
        panic!("expected shared delivery");
    };
    assert_eq!(tickets.as_slice(), &[w1_ticket, w2_ticket]);
    assert!(!queued_for_eval);

    // Both workers received FollowupRelay notice of co-ownership.
    assert_eq!(
        GovernorEngine::drain_relay_notices(&mut store, w1_ticket, 121).unwrap().len(),
        1
    );
    assert_eq!(
        GovernorEngine::drain_relay_notices(&mut store, w2_ticket, 121).unwrap().len(),
        1
    );

    // Worker 1 hands back `shared_trig`: since Worker 2 still owns it, it does NOT re-enter Eval,
    // and Worker 2 receives a `PeerHandback` relay notice!
    let requeued = GovernorEngine::handback(&mut store, w1_ticket, shared_trig, "belongs to PR worker", 125).unwrap();
    assert!(!requeued);
    assert!(GovernorEngine::evaluate_due(&mut store, 126).is_empty());

    let w2_relays = GovernorEngine::drain_relay_notices(&mut store, w2_ticket, 127).unwrap();
    assert_eq!(w2_relays.len(), 1);
    assert_eq!(
        w2_relays[0].kind,
        RelayNoticeKind::PeerHandback {
            from_ticket: w1_ticket,
            reason: "belongs to PR worker".into()
        }
    );

    // Worker 1 completes & releases slot; Worker 2 completes & releases slot.
    GovernorEngine::report_with_completion(&mut store, w1_ticket, ReportKind::Ready, false, true, 130).unwrap();
    slots.release(w1_ticket);
    GovernorEngine::report_with_completion(&mut store, w2_ticket, ReportKind::Ready, false, true, 131).unwrap();
    slots.release(w2_ticket);
    assert_eq!(slots.active_count(), 0);

    // StoppedByPerson is irreversible: report_with_completion and complete_ticket(Completed) MUST fail!
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: CHAT.into(),
            external_id: "c4".into(),
            thread_key: "t_stop_guard".into(),
            secondary_threads: smallvec![],
            actor_id: ALICE.into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Work that will be stopped".into(),
            channel_key: "fs:t_stop_guard".into(),
        },
        140,
    );
    let ev_s = GovernorEngine::evaluate_due(&mut store, 140);
    let DecisionApplied::Accepted { ticket_id: stopped_tid, .. } = GovernorEngine::decide(
        &mut store,
        ev_s[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Stoppable".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        141,
    )
    .unwrap() else {
        panic!("expected accept");
    };
    GovernorEngine::complete_ticket(&mut store, stopped_tid, EndCause::StoppedByPerson, 142).unwrap();
    assert_eq!(
        GovernorEngine::report_with_completion(&mut store, stopped_tid, ReportKind::Ready, false, true, 143),
        Err(GovernorError::TicketStoppedByPerson)
    );
    assert_eq!(
        GovernorEngine::complete_ticket(&mut store, stopped_tid, EndCause::Completed, 144),
        Err(GovernorError::TicketStoppedByPerson)
    );
    assert_eq!(
        store.get_ticket(stopped_tid).unwrap().end_cause,
        Some(EndCause::StoppedByPerson)
    );
}
