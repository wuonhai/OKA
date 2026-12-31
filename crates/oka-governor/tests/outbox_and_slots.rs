use oka_governor::{
    AcceptMode, GovernorEngine, GovernorError, GovernorTx, MemGovernorStore, ModelSurfaceBudgets,
    OutboxStatus, Policy, WorkerSlots,
};
use oka_store::{ShortName, TicketId};
use rustc_hash::FxHashMap;

#[test]
fn outbox_fifo_backoff_and_gone_drop() {
    let mut store = MemGovernorStore::new(Policy::new(AcceptMode::Off, FxHashMap::default(), vec![], 10_000));
    let ch = ShortName::from("fs:chat-1");
    let t1 = Some(TicketId(1));

    let id1 = GovernorEngine::enqueue_outbox(&mut store, "k1".into(), t1, ch.clone(), "ack".into(), 0);
    let id2 = GovernorEngine::enqueue_outbox(&mut store, "k2".into(), t1, ch.clone(), "result".into(), 0);
    // Dedupe returns original ID.
    assert_eq!(GovernorEngine::enqueue_outbox(&mut store, "k1".into(), t1, ch.clone(), "dup".into(), 0), id1);

    // Strict FIFO: only id1 is polled first.
    let due = GovernorEngine::outbox_poll_due(&store, 0);
    assert_eq!(due.iter().map(|r| r.id).collect::<Vec<_>>(), vec![id1]);

    // First transient failure backs off 5s and still blocks id2.
    GovernorEngine::outbox_mark_failed(&mut store, id1, "503".into(), false, 0).unwrap();
    assert!(GovernorEngine::outbox_poll_due(&store, 4_000).is_empty());
    assert_eq!(GovernorEngine::outbox_poll_due(&store, 5_000).iter().map(|r| r.id).collect::<Vec<_>>(), vec![id1]);

    // After 3 failures, id1 unblocks id2 so later messages are not starved forever.
    GovernorEngine::outbox_mark_failed(&mut store, id1, "503".into(), false, 5_000).unwrap();
    GovernorEngine::outbox_mark_failed(&mut store, id1, "503".into(), false, 15_000).unwrap();
    assert_eq!(GovernorEngine::outbox_poll_due(&store, 15_000).iter().map(|r| r.id).collect::<Vec<_>>(), vec![id2]);

    // Permanent Gone marks dropped_gone.
    GovernorEngine::outbox_mark_failed(&mut store, id2, "deleted".into(), true, 16_000).unwrap();
    assert_eq!(store.get_outbox(id2).unwrap().status, OutboxStatus::DroppedGone);
}

#[test]
fn worker_slots_reserve_human_priority_slot() {
    let mut slots = WorkerSlots::new(2);
    assert!(slots.try_acquire(TicketId(1), false));
    assert!(slots.try_acquire(TicketId(2), false));
    // Background worker is blocked at max_workers=2.
    assert!(!slots.try_acquire(TicketId(3), false));
    // Human wake gets the +1 reserved slot immediately!
    assert!(slots.try_acquire(TicketId(4), true));
    assert!(slots.human_bonus_in_use());
    // Second human wake waits until bonus slot clears.
    assert!(!slots.try_acquire(TicketId(5), true));
    slots.release(TicketId(4));
    assert!(!slots.human_bonus_in_use());
    assert!(slots.try_acquire(TicketId(5), true));
}

#[test]
fn model_surface_budget_guard_rejects_oversized_payloads() {
    let b = ModelSurfaceBudgets::default();
    assert!(GovernorEngine::check_model_surface_budgets(&b, "short", "ok", 100, 100, 100).is_ok());
    let long_card = "x".repeat(b.max_card_chars + 1);
    assert_eq!(
        GovernorEngine::check_model_surface_budgets(&b, &long_card, "ok", 100, 100, 100),
        Err(GovernorError::SurfaceBudgetExceeded("card_chars"))
    );
}
