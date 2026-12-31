use oka_store::{EvalId, ShortName, ThreadId, TicketId, TriggerId};
use rustc_hash::FxHashSet;
use smallvec::SmallVec;
use thiserror::Error;

use crate::{
    model::{
        EndCause, EvalOutcome, EvalRecord, ModelSurfaceBudgets, OutboxReceipt, OutboxStatus,
        RelayNotice, RelayNoticeKind, ReportKind, ThreadRecord, TicketRecord, TriggerRecord,
    },
    policy::{policy_effects, GateStrength, Mandate, MandateBasis, Policy, PolicyEffect},
    tx::GovernorTx,
};

pub const OUTBOX_INITIAL_BACKOFF_MS: i64 = 5_000;
pub const OUTBOX_MAX_BACKOFF_MS: i64 = 300_000;
pub const MAX_EVAL_EXPIRE_RETRIES: u8 = 2;

#[derive(Debug, Error, PartialEq, Eq)]
pub enum GovernorError {
    #[error("trigger not found")]
    TriggerNotFound,
    #[error("ticket not found")]
    TicketNotFound,
    #[error("eval not found")]
    EvalNotFound,
    #[error("eval already decided")]
    EvalAlreadyDecided,
    #[error("eval was superseded by a newer evaluation")]
    EvalSuperseded,
    #[error("stopping a ticket requires an explicit request")]
    StopRequiresExplicit,
    #[error("ticket does not belong to the evaluated thread")]
    TicketWrongThread,
    #[error("cannot attach trigger back to a ticket that handed it back")]
    AttachHandedBackTicket,
    #[error("ticket was stopped by person")]
    TicketStoppedByPerson,
    #[error("outbox receipt not found")]
    OutboxNotFound,
    #[error("forbidden while executor owns human follow-up: router may only stop")]
    FollowupOwnedByExecutor,
    #[error("stale policy version: expected {expected}, got {got}")]
    StalePolicyVersion { expected: u64, got: u64 },
    #[error("inferred accept disallowed in current accept mode or rule set")]
    InferredAcceptDisallowed,
    #[error("mandate revalidation failed: {0}")]
    MandateInvalid(&'static str),
    #[error("model surface budget exceeded: {0}")]
    SurfaceBudgetExceeded(&'static str),
}

#[derive(Debug, Clone)]
pub struct TriggerInput {
    pub source_id: ShortName,
    pub scope: ShortName,
    pub external_id: ShortName,
    pub thread_key: ShortName,
    pub secondary_threads: SmallVec<[ShortName; 2]>,
    pub actor_id: ShortName,
    pub actor_is_bot: bool,
    pub addressed: bool,
    pub is_self_origin: bool,
    pub payload_text: String,
    pub channel_key: ShortName,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IngestOutcome {
    Duplicate(TriggerId),
    FilteredSelfOrigin,
    DeliveredToTickets {
        trigger_id: TriggerId,
        tickets: SmallVec<[TicketId; 4]>,
        queued_for_eval: bool,
        resumed_tickets: SmallVec<[TicketId; 2]>,
    },
    QueuedForEval {
        trigger_id: TriggerId,
        thread_id: ThreadId,
    },
}

#[derive(Debug, Clone)]
pub enum RouteDecision {
    Accept {
        title: String,
        matched_rules: SmallVec<[ShortName; 4]>,
        ack_message: Option<String>,
    },
    Attach {
        ticket_id: TicketId,
        reason: String,
        ack_message: Option<String>,
    },
    Stop {
        ticket_id: TicketId,
        reason: String,
    },
    Ignore {
        reason: String,
        would_accept: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecisionApplied {
    Accepted { ticket_id: TicketId, eval_id: EvalId },
    Attached { ticket_id: TicketId, eval_id: EvalId },
    WouldAcceptRecorded { eval_id: EvalId },
    Stopped { ticket_id: TicketId, eval_id: EvalId },
    Ignored { eval_id: EvalId },
}

/// Pure synchronous zero-I/O governance engine (dsh-superagent architecture).
pub struct GovernorEngine;

impl GovernorEngine {
    /// Ingests an external event into Track A (Subscription fan-out) and/or Track B (Eval).
    pub fn receive_trigger<T: GovernorTx>(
        tx: &mut T,
        input: TriggerInput,
        now_ms: i64,
    ) -> IngestOutcome {
        if input.is_self_origin {
            return IngestOutcome::FilteredSelfOrigin;
        }
        if let Some(existing) = tx.find_trigger_by_external(&input.source_id, &input.external_id) {
            return IngestOutcome::Duplicate(existing);
        }

        let trigger_id = tx.next_trigger_id();
        let rec = TriggerRecord {
            id: trigger_id,
            source_id: input.source_id.clone(),
            scope: input.scope.clone(),
            external_id: input.external_id,
            thread_key: input.thread_key.clone(),
            secondary_threads: input.secondary_threads,
            actor_id: input.actor_id,
            actor_is_bot: input.actor_is_bot,
            addressed: input.addressed,
            is_self_origin: false,
            occurred_at: now_ms,
            payload_text: input.payload_text,
            channel_key: input.channel_key,
        };
        tx.save_trigger(rec.clone());

        let mut thread = tx
            .find_thread(&input.source_id, &input.thread_key)
            .unwrap_or_else(|| {
                let id = tx.next_thread_id();
                ThreadRecord {
                    id,
                    source_id: input.source_id.clone(),
                    thread_key: input.thread_key.clone(),
                    subscriptions: FxHashSet::default(),
                    context_only: FxHashSet::default(),
                    correlated: FxHashSet::default(),
                    queued_triggers: SmallVec::new(),
                    active_eval: None,
                    expired_count: 0,
                    last_eval_policy_version: None,
                }
            });

        // Establish bidirectional correlation edges for secondary_threads.
        for sec_key in &rec.secondary_threads {
            if sec_key.is_empty() || sec_key == &rec.thread_key {
                continue;
            }
            let mut sec_thread = tx
                .find_thread(&rec.source_id, sec_key)
                .unwrap_or_else(|| {
                    let id = tx.next_thread_id();
                    ThreadRecord {
                        id,
                        source_id: rec.source_id.clone(),
                        thread_key: sec_key.clone(),
                        subscriptions: FxHashSet::default(),
                        context_only: FxHashSet::default(),
                        correlated: FxHashSet::default(),
                        queued_triggers: SmallVec::new(),
                        active_eval: None,
                        expired_count: 0,
                        last_eval_policy_version: None,
                    }
                });
            thread.correlated.insert(sec_thread.id);
            sec_thread.correlated.insert(thread.id);
            tx.save_thread(sec_thread);
        }

        // Track A: Subscription fan-out (grants NO new authority, bypasses Gate).
        let mut delivered: SmallVec<[TicketId; 4]> = SmallVec::new();
        let mut resumed: SmallVec<[TicketId; 2]> = SmallVec::new();
        let mut human_owned_by_ticket = false;
        let is_human = !rec.actor_is_bot;

        let mut sub_ids: Vec<TicketId> = thread.subscriptions.iter().copied().collect();
        sub_ids.sort();
        for tid in sub_ids {
            let Some(mut ticket) = tx.get_ticket(tid) else {
                continue;
            };
            if ticket.is_stopped_by_person() {
                continue;
            }
            if !ticket.open {
                // Only human messages attempt to resume an ended Ticket, gated by Mandate revalidation.
                if !is_human {
                    continue;
                }
                if tx.policy().revalidate(&ticket.mandate).is_ok() {
                    ticket.open = true;
                    ticket.end_cause = None;
                    ticket.human_message_since_block = true;
                    ticket.assignment_pending = true;
                    ticket.received_inputs.push(trigger_id);
                    ticket.unread_followups.insert(trigger_id);
                    ticket.updated_at = now_ms;
                    tx.save_ticket(ticket);
                    delivered.push(tid);
                    resumed.push(tid);
                    human_owned_by_ticket = true;
                }
                // If revalidation fails, do NOT deliver to ticket; trigger falls through to Track B!
                continue;
            }
            ticket.received_inputs.push(trigger_id);
            if is_human {
                ticket.human_message_since_block = true;
                ticket.unread_followups.insert(trigger_id);
                human_owned_by_ticket = true;
            }
            ticket.updated_at = now_ms;
            tx.save_ticket(ticket);
            delivered.push(tid);
        }

        // If multiple open tickets co-own a human follow-up, record a FollowupRelay notice on each
        // so collaborating workers know a peer also received it.
        if is_human && delivered.len() > 1 {
            for &tid in &delivered {
                if let Some(mut ticket) = tx.get_ticket(tid) {
                    ticket.relay_notices.push(RelayNotice {
                        trigger_id,
                        from_thread_id: thread.id,
                        kind: RelayNoticeKind::FollowupRelay { from_ticket: None },
                        payload_text: rec.payload_text.clone(),
                        created_at: now_ms,
                    });
                    tx.save_ticket(ticket);
                }
            }
        }

        // Context-only subscriptions receive payloads without ownership or resume authority.
        let mut ctx_ids: Vec<TicketId> = thread.context_only.iter().copied().collect();
        ctx_ids.sort();
        for tid in ctx_ids {
            if delivered.contains(&tid) {
                continue;
            }
            if let Some(mut ticket) = tx.get_ticket(tid) {
                if ticket.open {
                    ticket.received_inputs.push(trigger_id);
                    ticket.context_only_inputs.insert(trigger_id);
                    ticket.updated_at = now_ms;
                    tx.save_ticket(ticket);
                }
            }
        }

        // Relay cross-thread context notices to open tickets subscribed on correlated threads.
        if !thread.correlated.is_empty() {
            let mut corr_ids: Vec<ThreadId> = thread.correlated.iter().copied().collect();
            corr_ids.sort();
            let mut relayed_tickets: FxHashSet<TicketId> = delivered.iter().copied().collect();
            for c_tid in corr_ids {
                let Some(corr_thread) = tx.get_thread(c_tid) else {
                    continue;
                };
                let mut c_subs: Vec<TicketId> = corr_thread.subscriptions.iter().copied().collect();
                c_subs.sort();
                for other_tid in c_subs {
                    if !relayed_tickets.insert(other_tid) {
                        continue;
                    }
                    if let Some(mut ticket) = tx.get_ticket(other_tid) {
                        if ticket.open {
                            if !ticket.received_inputs.contains(&trigger_id) {
                                ticket.received_inputs.push(trigger_id);
                                ticket.context_only_inputs.insert(trigger_id);
                            }
                            ticket.relay_notices.push(RelayNotice {
                                trigger_id,
                                from_thread_id: thread.id,
                                kind: RelayNoticeKind::CorrelatedThreadTrigger,
                                payload_text: rec.payload_text.clone(),
                                created_at: now_ms,
                            });
                            ticket.updated_at = now_ms;
                            tx.save_ticket(ticket);
                        }
                    }
                }
            }
        }

        // Human messages owned by an Executor do NOT enter Track B Eval.
        let queue_for_eval = !(is_human && human_owned_by_ticket);
        if queue_for_eval {
            thread.queued_triggers.push(trigger_id);
        }
        let thread_id = thread.id;
        tx.save_thread(thread);

        if delivered.is_empty() {
            IngestOutcome::QueuedForEval {
                trigger_id,
                thread_id,
            }
        } else {
            IngestOutcome::DeliveredToTickets {
                trigger_id,
                tickets: delivered,
                queued_for_eval: queue_for_eval,
                resumed_tickets: resumed,
            }
        }
    }

    /// Returns all Tickets currently owning a human follow-up trigger.
    pub fn followup_owners<T: GovernorTx>(tx: &T, trigger_id: TriggerId) -> SmallVec<[TicketId; 4]> {
        tx.all_tickets()
            .into_iter()
            .filter(|t| t.owns_followup(trigger_id))
            .map(|t| t.id)
            .collect()
    }

    /// Toggles the global pause switch without modifying `policy_version`.
    /// While paused, `evaluate_due` will not start Evals and `outbox_poll_due`
    /// will not release Outbox deliveries.
    pub fn set_paused<T: GovernorTx>(tx: &mut T, paused: bool) {
        let mut policy = tx.policy().clone();
        policy.paused = paused;
        tx.set_policy(policy);
    }

    pub fn is_paused<T: GovernorTx>(tx: &T) -> bool {
        tx.policy().paused
    }

    /// Returns all bidirectionally correlated threads for `thread_id`.
    pub fn correlated_threads<T: GovernorTx>(tx: &T, thread_id: ThreadId) -> Vec<ThreadRecord> {
        let Some(thread) = tx.get_thread(thread_id) else {
            return Vec::new();
        };
        let mut ids: Vec<ThreadId> = thread.correlated.iter().copied().collect();
        ids.sort();
        ids.into_iter().filter_map(|id| tx.get_thread(id)).collect()
    }

    /// Returns open TicketIds subscribed on threads correlated with `thread_id`.
    pub fn correlated_tickets<T: GovernorTx>(tx: &T, thread_id: ThreadId) -> Vec<TicketId> {
        let mut seen = FxHashSet::default();
        let mut out = Vec::new();
        for ct in Self::correlated_threads(tx, thread_id) {
            let mut subs: Vec<TicketId> = ct.subscriptions.iter().copied().collect();
            subs.sort();
            for tid in subs {
                if seen.insert(tid) && tx.get_ticket(tid).is_some_and(|t| t.open) {
                    out.push(tid);
                }
            }
        }
        out
    }

    /// Appends a follow-up relay notice to a Ticket's relay queue.
    pub fn enqueue_relay_notice<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        notice: RelayNotice,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
        ticket.relay_notices.push(notice);
        ticket.updated_at = now_ms;
        tx.save_ticket(ticket);
        Ok(())
    }

    /// Drains and returns all pending relay notices for a Ticket.
    pub fn drain_relay_notices<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        now_ms: i64,
    ) -> Result<Vec<RelayNotice>, GovernorError> {
        let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
        let drained = std::mem::take(&mut ticket.relay_notices);
        if !drained.is_empty() {
            ticket.updated_at = now_ms;
            tx.save_ticket(ticket);
        }
        Ok(drained)
    }

    /// Executor hands back an out-of-scope follow-up. It re-enters Eval only once
    /// NO ticket still owns it; if peer tickets still own it, they receive a
    /// `PeerHandback` relay notice.
    pub fn handback<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        trigger_id: TriggerId,
        reason: &str,
        now_ms: i64,
    ) -> Result<bool, GovernorError> {
        let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
        let was_owned = ticket.owns_followup(trigger_id);
        if !was_owned {
            return Ok(false);
        }
        ticket.handed_back.insert(trigger_id);
        ticket.unread_followups.remove(&trigger_id);
        ticket.updated_at = now_ms;
        tx.save_ticket(ticket.clone());

        let trig = tx.get_trigger(trigger_id);
        let source_thread_id = trig
            .as_ref()
            .and_then(|tr| tx.find_thread(&tr.source_id, &tr.thread_key))
            .map(|th| th.id)
            .unwrap_or(ticket.origin_thread_id);

        let remaining = Self::followup_owners(tx, trigger_id);
        if remaining.is_empty() {
            if let Some(mut thread) = tx.get_thread(source_thread_id) {
                if !thread.queued_triggers.contains(&trigger_id) {
                    thread.queued_triggers.push(trigger_id);
                    tx.save_thread(thread);
                }
            }
            return Ok(true);
        }

        let payload_text = trig.map(|t| t.payload_text).unwrap_or_default();
        for owner_tid in remaining {
            if let Some(mut peer) = tx.get_ticket(owner_tid) {
                peer.relay_notices.push(RelayNotice {
                    trigger_id,
                    from_thread_id: source_thread_id,
                    kind: RelayNoticeKind::PeerHandback {
                        from_ticket: ticket_id,
                        reason: reason.to_string(),
                    },
                    payload_text: payload_text.clone(),
                    created_at: now_ms,
                });
                peer.updated_at = now_ms;
                tx.save_ticket(peer);
            }
        }
        Ok(false)
    }

    /// Starts serial per-Thread Evals and handles expired Eval retries (3-strike -> Unavailable).
    pub fn evaluate_due<T: GovernorTx>(tx: &mut T, now_ms: i64) -> Vec<EvalRecord> {
        let policy = tx.policy().clone();
        if policy.paused {
            return Vec::new();
        }
        let mut started = Vec::new();

        // 1. Check active eval timeouts.
        for mut eval in tx.active_evals() {
            if let Some(delivered_at) = eval.delivered_at {
                if now_ms - delivered_at >= policy.eval_timeout_ms {
                    let Some(mut thread) = tx.get_thread(eval.thread_id) else {
                        continue;
                    };
                    if eval.policy_version != policy.version() {
                        eval.outcome = Some(EvalOutcome::Unavailable);
                        eval.reason = "policy_changed".into();
                        tx.save_eval(eval.clone());
                        for tid in eval.batch.iter().rev() {
                            if !thread.queued_triggers.contains(tid) {
                                thread.queued_triggers.insert(0, *tid);
                            }
                        }
                        thread.active_eval = None;
                        tx.save_thread(thread);
                        continue;
                    }
                    if thread.expired_count < MAX_EVAL_EXPIRE_RETRIES {
                        thread.expired_count += 1;
                        let requeue = eval.batch.clone();
                        eval.outcome = Some(EvalOutcome::Unavailable);
                        eval.reason = "timeout_requeued".into();
                        tx.save_eval(eval);
                        thread.active_eval = None;
                        for tid in requeue.iter().rev() {
                            if !thread.queued_triggers.contains(tid) {
                                thread.queued_triggers.insert(0, *tid);
                            }
                        }
                        tx.save_thread(thread);
                    } else {
                        eval.outcome = Some(EvalOutcome::Unavailable);
                        eval.reason = "timeout_exhausted".into();
                        tx.save_eval(eval);
                        thread.active_eval = None;
                        thread.expired_count = 0;
                        tx.save_thread(thread);
                    }
                }
            }
        }

        // 2. Start one Eval per active Thread with queued triggers.
        for mut thread in tx.active_threads() {
            if thread.active_eval.is_some() || thread.queued_triggers.is_empty() {
                continue;
            }
            let batch = std::mem::take(&mut thread.queued_triggers);
            let has_tickets = !thread.subscriptions.is_empty();
            let mut best: Option<(TriggerId, GateStrength, ShortName)> = None;
            for &tid in &batch {
                if let Some(trig) = tx.get_trigger(tid) {
                    let v = policy.gate(
                        &trig.source_id,
                        &trig.scope,
                        &trig.actor_id,
                        trig.actor_is_bot,
                        trig.addressed,
                        has_tickets && !trig.actor_is_bot,
                    );
                    if v.strength > GateStrength::NotAdmitted {
                        let replace = best
                            .as_ref()
                            .map(|(_, s, _)| v.strength > *s)
                            .unwrap_or(true);
                        if replace {
                            best = Some((tid, v.strength, trig.actor_id));
                        }
                    }
                }
            }
            let Some((primary_id, strength, actor_id)) = best else {
                // Entire batch failed deterministic Gate -> record ignored without waking LLM.
                let eval_id = tx.next_eval_id();
                tx.save_eval(EvalRecord {
                    id: eval_id,
                    thread_id: thread.id,
                    primary_trigger_id: batch[0],
                    batch,
                    strength: GateStrength::NotAdmitted,
                    actor_id: ShortName::const_new("filtered"),
                    policy_version: policy.version(),
                    delivered_at: None,
                    outcome: Some(EvalOutcome::Ignore),
                    reason: "gate_not_admitted".into(),
                    created_at: now_ms,
                });
                tx.save_thread(thread);
                continue;
            };

            let eval_id = tx.next_eval_id();
            let eval = EvalRecord {
                id: eval_id,
                thread_id: thread.id,
                batch,
                primary_trigger_id: primary_id,
                strength,
                actor_id,
                policy_version: policy.version(),
                delivered_at: None,
                outcome: None,
                reason: String::new(),
                created_at: now_ms,
            };
            thread.active_eval = Some(eval_id);
            thread.last_eval_policy_version = Some(policy.version());
            tx.save_eval(eval.clone());
            tx.save_thread(thread);
            started.push(eval);
        }
        started
    }

    /// Marks an active Eval candidate as delivered to the router session, starting its deadline timer.
    pub fn candidate_delivered<T: GovernorTx>(
        tx: &mut T,
        eval_id: EvalId,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        let mut eval = tx.get_eval(eval_id).ok_or(GovernorError::EvalNotFound)?;
        if eval.outcome.is_some() {
            return Err(GovernorError::EvalAlreadyDecided);
        }
        if eval.delivered_at.is_none() {
            eval.delivered_at = Some(now_ms);
            tx.save_eval(eval);
        }
        Ok(())
    }

    /// Applies a routing decision enforcing follow-up ownership, Policy version, and AcceptMode.
    pub fn decide<T: GovernorTx>(
        tx: &mut T,
        eval_id: EvalId,
        expected_policy_version: u64,
        decision: RouteDecision,
        now_ms: i64,
    ) -> Result<DecisionApplied, GovernorError> {
        let policy = tx.policy().clone();
        if expected_policy_version != policy.version() {
            return Err(GovernorError::StalePolicyVersion {
                expected: policy.version(),
                got: expected_policy_version,
            });
        }
        let mut eval = tx.get_eval(eval_id).ok_or(GovernorError::EvalNotFound)?;
        if eval.outcome.is_some() {
            return Err(GovernorError::EvalAlreadyDecided);
        }
        if eval.policy_version != policy.version() {
            return Err(GovernorError::StalePolicyVersion {
                expected: policy.version(),
                got: eval.policy_version,
            });
        }
        let mut thread = tx
            .get_thread(eval.thread_id)
            .ok_or(GovernorError::EvalNotFound)?;
        if thread.active_eval != Some(eval_id) {
            return Err(GovernorError::EvalSuperseded);
        }
        let primary = tx
            .get_trigger(eval.primary_trigger_id)
            .ok_or(GovernorError::TriggerNotFound)?;

        // Ownership guard: while an Executor owns a human follow-up, router may ONLY stop.
        let owned = thread.subscriptions.iter().any(|&tid| {
            tx.get_ticket(tid)
                .is_some_and(|t| t.owns_followup(primary.id))
        });
        if owned && !matches!(decision, RouteDecision::Stop { .. }) {
            return Err(GovernorError::FollowupOwnedByExecutor);
        }

        let out = match decision {
            RouteDecision::Stop { ticket_id, reason } => {
                if eval.strength != GateStrength::Explicit {
                    return Err(GovernorError::StopRequiresExplicit);
                }
                let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
                if ticket.origin_thread_id != eval.thread_id
                    && !thread.subscriptions.contains(&ticket_id)
                {
                    return Err(GovernorError::TicketWrongThread);
                }
                ticket.open = false;
                ticket.end_cause = Some(EndCause::StoppedByPerson);
                ticket.assignment_running = false;
                ticket.assignment_pending = false;
                ticket.updated_at = now_ms;
                tx.save_ticket(ticket);
                eval.outcome = Some(EvalOutcome::Stop);
                eval.reason = reason;
                DecisionApplied::Stopped { ticket_id, eval_id }
            }
            RouteDecision::Ignore { reason, would_accept } => {
                eval.outcome = Some(if would_accept {
                    EvalOutcome::WouldAccept
                } else {
                    EvalOutcome::Ignore
                });
                eval.reason = reason;
                if would_accept {
                    DecisionApplied::WouldAcceptRecorded { eval_id }
                } else {
                    DecisionApplied::Ignored { eval_id }
                }
            }
            RouteDecision::Attach {
                ticket_id,
                reason,
                ack_message,
            } => {
                let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
                if eval.batch.iter().any(|tid| ticket.handed_back.contains(tid)) {
                    return Err(GovernorError::AttachHandedBackTicket);
                }
                if ticket.is_stopped_by_person() {
                    return Err(GovernorError::TicketStoppedByPerson);
                }
                if eval.strength == GateStrength::Inferred {
                    if policy.accept_mode == crate::policy::AcceptMode::Observe {
                        eval.outcome = Some(EvalOutcome::WouldAccept);
                        eval.reason = "observe_mode_would_accept".into();
                        tx.save_eval(eval);
                        thread.active_eval = None;
                        thread.expired_count = 0;
                        tx.save_thread(thread);
                        return Ok(DecisionApplied::WouldAcceptRecorded { eval_id });
                    }
                    if policy.accept_mode == crate::policy::AcceptMode::Off {
                        return Err(GovernorError::InferredAcceptDisallowed);
                    }
                }
                if !ticket.open {
                    policy
                        .revalidate(&ticket.mandate)
                        .map_err(GovernorError::MandateInvalid)?;
                    ticket.open = true;
                    ticket.end_cause = None;
                }
                for &tid in &eval.batch {
                    if !ticket.received_inputs.contains(&tid) {
                        ticket.received_inputs.push(tid);
                    }
                    ticket.context_only_inputs.remove(&tid);
                    if tx.get_trigger(tid).is_some_and(|tr| !tr.actor_is_bot) {
                        ticket.unread_followups.insert(tid);
                        ticket.human_message_since_block = true;
                    }
                }
                if !ticket.channels.contains(&primary.channel_key) {
                    ticket.channels.push(primary.channel_key.clone());
                }
                ticket.assignment_pending = true;
                ticket.updated_at = now_ms;
                tx.save_ticket(ticket);
                thread.subscriptions.insert(ticket_id);
                if let Some(ack) = ack_message {
                    let dedupe = format!("ack:{}:{}", ticket_id.0, primary.id.0);
                    Self::enqueue_outbox(tx, dedupe, Some(ticket_id), primary.channel_key, ack, now_ms);
                }
                eval.outcome = Some(EvalOutcome::Attach);
                eval.reason = if reason.is_empty() {
                    format!("attach:{}", ticket_id.0)
                } else {
                    reason
                };
                DecisionApplied::Attached { ticket_id, eval_id }
            }
            RouteDecision::Accept {
                title,
                matched_rules,
                ack_message,
            } => {
                if eval.strength == GateStrength::Inferred {
                    if policy.accept_mode == crate::policy::AcceptMode::Observe {
                        eval.outcome = Some(EvalOutcome::WouldAccept);
                        eval.reason = "observe_mode_would_accept".into();
                        tx.save_eval(eval);
                        thread.active_eval = None;
                        thread.expired_count = 0;
                        tx.save_thread(thread);
                        return Ok(DecisionApplied::WouldAcceptRecorded { eval_id });
                    }
                    if !policy.admits_inferred(&matched_rules) {
                        return Err(GovernorError::InferredAcceptDisallowed);
                    }
                }
                let gate = policy.gate(
                    &primary.source_id,
                    &primary.scope,
                    &primary.actor_id,
                    primary.actor_is_bot,
                    primary.addressed,
                    !thread.subscriptions.is_empty() && !primary.actor_is_bot,
                );
                let ticket_id = tx.next_ticket_id();
                let mut channels = SmallVec::new();
                channels.push(primary.channel_key.clone());
                let ticket = TicketRecord {
                    id: ticket_id,
                    title,
                    origin_thread_id: thread.id,
                    origin_trigger_id: primary.id,
                    conversation_id: None,
                    mandate: Mandate {
                        policy_version: policy.version(),
                        strength: eval.strength,
                        source_id: primary.source_id.clone(),
                        scope: primary.scope.clone(),
                        actor_id: primary.actor_id.clone(),
                        addressed: primary.addressed,
                        matched_rules,
                        basis: if gate.strength > GateStrength::NotAdmitted {
                            gate.basis
                        } else {
                            MandateBasis::Addressed
                        },
                    },
                    open: true,
                    end_cause: None,
                    assignment_running: false,
                    assignment_pending: true,
                    has_assignment: false,
                    delivery_failed: false,
                    has_attention: false,
                    latest_report: None,
                    human_message_since_block: false,
                    channels,
                    received_inputs: eval.batch.iter().copied().collect(),
                    context_only_inputs: FxHashSet::default(),
                    handed_back: FxHashSet::default(),
                    acked_triggers: FxHashSet::default(),
                    unread_followups: FxHashSet::default(),
                    policy_notices: Vec::new(),
                    relay_notices: Vec::new(),
                    updated_at: now_ms,
                };
                tx.save_ticket(ticket);
                thread.subscriptions.insert(ticket_id);
                if let Some(ack) = ack_message {
                    let dedupe = format!("ack:{}:{}", ticket_id.0, primary.id.0);
                    Self::enqueue_outbox(tx, dedupe, Some(ticket_id), primary.channel_key, ack, now_ms);
                }
                eval.outcome = Some(EvalOutcome::Accept);
                eval.reason = format!("ticket:{}", ticket_id.0);
                DecisionApplied::Accepted { ticket_id, eval_id }
            }
        };

        tx.save_eval(eval);
        thread.active_eval = None;
        thread.expired_count = 0;
        tx.save_thread(thread);
        Ok(out)
    }

    /// Updates Policy, requeues active Evals against the new version, and notifies impacted live Tickets.
    pub fn update_policy<T: GovernorTx>(tx: &mut T, new_policy: Policy, now_ms: i64) -> Vec<TicketId> {
        let old_policy = tx.policy().clone();
        // Always persist non-versioned settings (`receive_all_scopes`, `listened_scopes`, `direct_scopes`, `eval_timeout_ms`).
        tx.set_policy(new_policy.clone());
        if old_policy.version() == new_policy.version() {
            return Vec::new();
        }

        // Requeue running Evals.
        for mut eval in tx.active_evals() {
            eval.outcome = Some(EvalOutcome::Unavailable);
            eval.reason = "policy_changed".into();
            if let Some(mut thread) = tx.get_thread(eval.thread_id) {
                for tid in eval.batch.iter().rev() {
                    if !thread.queued_triggers.contains(tid) {
                        thread.queued_triggers.insert(0, *tid);
                    }
                }
                thread.active_eval = None;
                tx.save_thread(thread);
            }
            tx.save_eval(eval);
        }

        // Notify impacted live Tickets without revoking running Mandates.
        let mut notified = Vec::new();
        for mut ticket in tx.all_tickets() {
            if !ticket.open {
                continue;
            }
            let effects = policy_effects(&old_policy, &new_policy, &ticket.mandate);
            if !effects.is_empty() {
                let mut desc = Vec::new();
                for eff in effects {
                    match eff {
                        PolicyEffect::MatchedRuleChanged(r) => desc.push(format!("rule_changed:{r}")),
                        PolicyEffect::RequesterRevoked => desc.push("requester_revoked".into()),
                        PolicyEffect::ProactiveDisabled => desc.push("proactive_disabled".into()),
                    }
                }
                ticket.policy_notices.push(desc.join(","));
                ticket.updated_at = now_ms;
                let id = ticket.id;
                tx.save_ticket(ticket);
                notified.push(id);
            }
        }
        notified
    }

    pub fn report<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        kind: ReportKind,
        has_attention: bool,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        Self::report_with_completion(tx, ticket_id, kind, has_attention, false, now_ms)
    }

    /// Records a worker progress/completion report. When `complete_on_ready` is true and
    /// `kind == ReportKind::Ready`, the Ticket closes with `EndCause::Completed` so future
    /// human follow-ups re-enter via Mandate revalidation.
    pub fn report_with_completion<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        kind: ReportKind,
        has_attention: bool,
        complete_on_ready: bool,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
        if ticket.is_stopped_by_person() {
            return Err(GovernorError::TicketStoppedByPerson);
        }
        ticket.has_assignment = true;
        ticket.assignment_pending = false;
        ticket.assignment_running = matches!(
            kind,
            ReportKind::Progress | ReportKind::Waiting | ReportKind::Blocked
        );
        ticket.latest_report = Some(kind);
        ticket.has_attention = has_attention;
        ticket.human_message_since_block = false;
        if kind == ReportKind::Dropped {
            ticket.open = false;
            ticket.end_cause = Some(EndCause::Dropped);
            ticket.assignment_running = false;
            ticket.assignment_pending = false;
        } else if kind == ReportKind::Ready && complete_on_ready {
            ticket.open = false;
            ticket.end_cause = Some(EndCause::Completed);
            ticket.assignment_running = false;
            ticket.assignment_pending = false;
        }
        ticket.updated_at = now_ms;
        tx.save_ticket(ticket);
        Ok(())
    }

    /// Closes an open Ticket cleanly (e.g. `EndCause::Completed` or `MergedOrClosed`).
    pub fn complete_ticket<T: GovernorTx>(
        tx: &mut T,
        ticket_id: TicketId,
        end_cause: EndCause,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        let mut ticket = tx.get_ticket(ticket_id).ok_or(GovernorError::TicketNotFound)?;
        if ticket.is_stopped_by_person() && end_cause != EndCause::StoppedByPerson {
            return Err(GovernorError::TicketStoppedByPerson);
        }
        ticket.open = false;
        ticket.end_cause = Some(end_cause);
        ticket.assignment_running = false;
        ticket.assignment_pending = false;
        ticket.updated_at = now_ms;
        tx.save_ticket(ticket);
        Ok(())
    }

    pub fn enqueue_outbox<T: GovernorTx>(
        tx: &mut T,
        dedupe_key: String,
        ticket_id: Option<TicketId>,
        channel_key: ShortName,
        payload: String,
        now_ms: i64,
    ) -> u64 {
        if let Some(existing) = tx.find_outbox_by_dedupe(&dedupe_key) {
            return existing;
        }
        let id = tx.next_outbox_id();
        tx.save_outbox(OutboxReceipt {
            id,
            dedupe_key,
            ticket_id,
            channel_key,
            status: OutboxStatus::Pending,
            attempts: 0,
            next_due_at: now_ms,
            last_error: None,
            payload,
            created_at: now_ms,
        });
        id
    }

    /// Returns due Outbox items obeying strict per-`(ticket_id, channel_key)` FIFO ordering.
    /// An earlier pending item with `< 3` failed attempts blocks later items for the same ticket & channel.
    /// Returns empty while global `policy.paused` is true.
    pub fn outbox_poll_due<T: GovernorTx>(tx: &T, now_ms: i64) -> Vec<OutboxReceipt> {
        if tx.policy().paused {
            return Vec::new();
        }
        let pending = tx.pending_outbox();
        let mut blocked_streams: FxHashSet<(Option<TicketId>, ShortName)> = FxHashSet::default();
        let mut ready = Vec::new();
        for item in pending {
            let stream_key = (item.ticket_id, item.channel_key.clone());
            if item.ticket_id.is_some() && blocked_streams.contains(&stream_key) {
                continue;
            }
            if item.next_due_at <= now_ms {
                ready.push(item.clone());
            }
            if item.ticket_id.is_some() && item.attempts < 3 {
                blocked_streams.insert(stream_key);
            }
        }
        ready
    }

    pub fn outbox_mark_sent<T: GovernorTx>(tx: &mut T, id: u64) -> Result<(), GovernorError> {
        let mut rec = tx.get_outbox(id).ok_or(GovernorError::OutboxNotFound)?;
        rec.status = OutboxStatus::Sent;
        tx.save_outbox(rec);
        Ok(())
    }

    pub fn outbox_mark_failed<T: GovernorTx>(
        tx: &mut T,
        id: u64,
        error: String,
        gone: bool,
        now_ms: i64,
    ) -> Result<(), GovernorError> {
        let mut rec = tx.get_outbox(id).ok_or(GovernorError::OutboxNotFound)?;
        rec.attempts += 1;
        rec.last_error = Some(error);
        if gone {
            rec.status = OutboxStatus::DroppedGone;
        } else {
            let shift = (rec.attempts - 1).min(6);
            let delay = (OUTBOX_INITIAL_BACKOFF_MS << shift).min(OUTBOX_MAX_BACKOFF_MS);
            rec.next_due_at = now_ms + delay;
        }
        tx.save_outbox(rec);
        Ok(())
    }

    /// Hard model-surface context budget guard (dsh-superagent `model-surface.spec.ts`).
    pub fn check_model_surface_budgets(
        budgets: &ModelSurfaceBudgets,
        card_text: &str,
        ack_text: &str,
        tool_schema_bytes: usize,
        router_prompt_bytes: usize,
        executor_prompt_bytes: usize,
    ) -> Result<(), GovernorError> {
        if card_text.chars().count() > budgets.max_card_chars {
            return Err(GovernorError::SurfaceBudgetExceeded("card_chars"));
        }
        if ack_text.split_whitespace().count() > budgets.max_ack_words {
            return Err(GovernorError::SurfaceBudgetExceeded("ack_words"));
        }
        if tool_schema_bytes > budgets.max_tool_schema_bytes {
            return Err(GovernorError::SurfaceBudgetExceeded("tool_schema_bytes"));
        }
        if router_prompt_bytes > budgets.max_router_prompt_bytes {
            return Err(GovernorError::SurfaceBudgetExceeded("router_prompt_bytes"));
        }
        if executor_prompt_bytes > budgets.max_executor_prompt_bytes {
            return Err(GovernorError::SurfaceBudgetExceeded("executor_prompt_bytes"));
        }
        Ok(())
    }
}
