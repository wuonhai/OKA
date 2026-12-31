use oka_governor::{
    AcceptMode, DecisionApplied, GovernorEngine, GovernorTx, IngestOutcome, MemGovernorStore,
    Policy, ReportKind, RouteDecision, SourcePolicy, TicketStage, TriggerInput,
};
use oka_store::ShortName;
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::smallvec;

fn policy() -> Policy {
    let mut allow = FxHashSet::default();
    allow.insert(ShortName::from("alice"));
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::from("feishu"),
        SourcePolicy {
            allowlist: allow,
            ..Default::default()
        },
    );
    Policy::new(AcceptMode::Auto, sources, vec![], 10_000)
}

#[test]
fn followup_burst_storm_routes_exclusively_to_owning_ticket_without_eval_noise() {
    let p = policy();
    let mut store = MemGovernorStore::new(p.clone());

    // Self-origin message is dropped silently.
    let self_res = GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: "chat".into(),
            external_id: "self-1".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: "bot".into(),
            actor_is_bot: true,
            addressed: false,
            is_self_origin: true,
            payload_text: "echo".into(),
            channel_key: "fs:t1".into(),
        },
        1,
    );
    assert_eq!(self_res, IngestOutcome::FilteredSelfOrigin);

    // Initial explicit request creates Ticket 1 subscribed to thread `t1`.
    GovernorEngine::receive_trigger(
        &mut store,
        TriggerInput {
            source_id: "feishu".into(),
            scope: "chat".into(),
            external_id: "m0".into(),
            thread_key: "t1".into(),
            secondary_threads: smallvec![],
            actor_id: "alice".into(),
            actor_is_bot: false,
            addressed: true,
            is_self_origin: false,
            payload_text: "Start task".into(),
            channel_key: "fs:t1".into(),
        },
        10,
    );
    let evals = GovernorEngine::evaluate_due(&mut store, 10);
    let DecisionApplied::Accepted { ticket_id, .. } = GovernorEngine::decide(
        &mut store,
        evals[0].id,
        p.version(),
        RouteDecision::Accept {
            title: "Task 1".into(),
            matched_rules: smallvec![],
            ack_message: None,
        },
        11,
    )
    .unwrap() else {
        panic!("expected accept");
    };

    // Burst storm of 50 human follow-ups on the same Thread: ALL go straight to Ticket 1!
    let mut last_trig = None;
    for i in 1..=50u32 {
        let out = GovernorEngine::receive_trigger(
            &mut store,
            TriggerInput {
                source_id: "feishu".into(),
                scope: "chat".into(),
                external_id: format!("m{i}").into(),
                thread_key: "t1".into(),
                secondary_threads: smallvec![],
                actor_id: "alice".into(),
                actor_is_bot: false,
                addressed: false,
                is_self_origin: false,
                payload_text: format!("follow up {i}"),
                channel_key: "fs:t1".into(),
            },
            100 + i as i64,
        );
        match out {
            IngestOutcome::DeliveredToTickets {
                trigger_id,
                tickets,
                queued_for_eval,
                ..
            } => {
                assert_eq!(tickets.as_slice(), &[ticket_id]);
                assert!(!queued_for_eval, "executor-owned human follow-up must NOT queue for Eval");
                last_trig = Some(trigger_id);
            }
            _ => panic!("expected DeliveredToTickets"),
        }
    }
    assert!(GovernorEngine::evaluate_due(&mut store, 200).is_empty());

    // Handback returns trigger to Track B Eval!
    let trig = last_trig.unwrap();
    assert!(GovernorEngine::handback(&mut store, ticket_id, trig, "out of scope", 250).unwrap());
    assert_eq!(GovernorEngine::evaluate_due(&mut store, 250).len(), 1);

    // Stage precedence check.
    GovernorEngine::report(&mut store, ticket_id, ReportKind::Ready, false, 260).unwrap();
    assert_eq!(store.get_ticket(ticket_id).unwrap().stage(), TicketStage::PersonReview);
    GovernorEngine::report(&mut store, ticket_id, ReportKind::Blocked, true, 270).unwrap();
    assert_eq!(store.get_ticket(ticket_id).unwrap().stage(), TicketStage::PersonAnswer);
}
