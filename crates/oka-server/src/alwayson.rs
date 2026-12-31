use std::{
    sync::{atomic::Ordering, Arc},
    time::Instant,
};

use bytes::Bytes;
use chrono::{Datelike, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone, Timelike, Utc, Weekday};
use chrono_tz::Tz;
use oka_durable::{
    ConversationAgentConfig, DurableEngine, InboxPriority, SqliteDurableTx, SubmitDraft,
    SubmitResult,
};
use oka_governor::{
    ticket_to_task_summary, AcceptMode, DecisionApplied, EvalRecord, GateStrength, GovernorEngine,
    GovernorError, GovernorTx, IngestOutcome, OutboxReceipt, Policy, RouteDecision, ThreadRecord,
    TicketRecord, TriggerInput, TriggerRecord,
};
use oka_protocol::{
    InboxItem, InboxKind, Schedule, ScheduleKind, ScheduleRunRecord, ScheduleStatus, ServerEvent,
    Watcher, WatcherDryRunResult, WatcherHistoryRecord, WatcherSourceKind, WatcherStatus,
};
use oka_runtime::{find_files, ExecutionEnv};
use oka_store::{
    append_event_log, format_sse_frame, ConversationId, EvalId, Seq, ShortName, TaskId, TicketId,
    TriggerId,
};
use smallvec::SmallVec;

use crate::{
    governor_store::{list_schedules, save_schedule, save_watcher, SqliteGovernorTx},
    host_pool::{now_ms, short_id, HostPool, TenantState},
};

/// Synchronous event publisher for verified non-async entrypoints in `alwayson.rs`
/// (`apply_governor_decision_sync` and `drain_due_outbox`).
fn publish_event_blocking(pool: &HostPool, tenant: &TenantState, event: &ServerEvent) -> u64 {
    let seq = tenant.event_seq.fetch_add(1, Ordering::AcqRel) + 1;
    let payload = serde_json::to_vec(event).unwrap_or_default();
    let ts = now_ms();
    let payload_db = payload.clone();
    let _ = pool.tenant_tx_blocking(tenant, move |tx, _counters, _actions| {
        append_event_log(tx, Seq(seq), "oka", &payload_db, ts)
    });
    let ring = pool.hub.get_or_create(tenant.ws_id);
    ring.publish(seq, format_sse_frame("oka", seq, &payload));
    seq
}

/// Context snapshot supplied to downstream `GovernorRouter` implementations for an active Eval.
#[derive(Debug, Clone)]
pub struct EvalRoutingContext {
    pub eval: EvalRecord,
    pub primary_trigger: TriggerRecord,
    pub thread: ThreadRecord,
    pub open_tickets: Vec<TicketRecord>,
    pub correlated_tickets: Vec<TicketId>,
    pub policy: Policy,
}

/// Pluggable downstream consumer for delivered Governor `EvalRecord`s.
/// Returning `Some(RouteDecision)` commits the decision and launches durable execution
/// atomically; returning `None` leaves the Eval open for external `/v1/governor/decide`.
pub trait GovernorRouter: Send + Sync {
    fn route(&self, ctx: &EvalRoutingContext) -> Option<RouteDecision>;
}

/// Deterministic built-in router:
/// - `Explicit` triggers are accepted immediately (unless no payload).
/// - `Inferred` triggers match enabled Policy rules (recording `WouldAccept` under
///   `AcceptMode::Observe`, or creating a Ticket under `AcceptMode::Auto`).
/// - Leaves unmatched `Inferred` triggers pending when no enabled rules exist so
///   external/HTTP routers can inspect and decide them.
pub struct DefaultPolicyRouter;

impl GovernorRouter for DefaultPolicyRouter {
    fn route(&self, ctx: &EvalRoutingContext) -> Option<RouteDecision> {
        let title = ctx
            .primary_trigger
            .payload_text
            .lines()
            .find(|l| !l.trim().is_empty())
            .map(|l| {
                let s: String = l.trim().chars().take(72).collect();
                s
            })
            .unwrap_or_else(|| format!("Trigger {}", ctx.primary_trigger.external_id));

        match ctx.eval.strength {
            GateStrength::Explicit => Some(RouteDecision::Accept {
                title,
                matched_rules: SmallVec::new(),
                ack_message: None,
            }),
            GateStrength::Inferred => {
                let enabled: SmallVec<[ShortName; 4]> = ctx
                    .policy
                    .enabled_rules()
                    .take(4)
                    .map(|r| r.name.clone())
                    .collect();
                if enabled.is_empty() {
                    return None;
                }
                match ctx.policy.accept_mode {
                    AcceptMode::Auto | AcceptMode::Observe => Some(RouteDecision::Accept {
                        title,
                        matched_rules: enabled,
                        ack_message: None,
                    }),
                    AcceptMode::Off => Some(RouteDecision::Ignore {
                        reason: "accept_mode_off".into(),
                        would_accept: false,
                    }),
                }
            }
            GateStrength::NotAdmitted => None,
        }
    }
}

/// Outcome returned by an external/pluggable `OutboxChannelAdapter`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OutboxDeliveryResult {
    Delivered,
    RetryableError(String),
    PermanentGone(String),
}

/// Channel delivery abstraction for Governor Outbox receipts (Feishu, Slack, Webhook, SSE, etc.).
pub trait OutboxChannelAdapter: Send + Sync {
    fn deliver(&self, tenant: &TenantState, receipt: &OutboxReceipt) -> OutboxDeliveryResult;
}

/// Result of applying a `RouteDecision` atomically with `oka-durable` task dispatch.
#[derive(Debug, Clone)]
pub struct AppliedDecisionOutcome {
    pub applied: DecisionApplied,
    pub ticket_id: Option<TicketId>,
    pub conversation_id: Option<ConversationId>,
    pub task_id: Option<TaskId>,
    pub slot_acquired: bool,
}

#[derive(Debug)]
pub enum ApplyDecisionError {
    Governor(GovernorError),
    Store(oka_store::StoreError),
}

impl std::fmt::Display for ApplyDecisionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Governor(e) => write!(f, "{e}"),
            Self::Store(e) => write!(f, "{e}"),
        }
    }
}

type DecisionTxOutput = (
    DecisionApplied,
    Option<TicketId>,
    Option<ConversationId>,
    Option<TaskId>,
    bool,
    Option<TicketRecord>,
);

#[allow(clippy::too_many_arguments)]
fn run_apply_decision_in_tx(
    tx: &rusqlite::Transaction<'_>,
    counters: &mut oka_store::DbCounters,
    actions: &mut SmallVec<[oka_durable::EngineAction; 16]>,
    eval_id: EvalId,
    expected_policy_version: u64,
    decision: RouteDecision,
    now_ms: i64,
    agent_cfg: ConversationAgentConfig,
    worker_slots: &Arc<std::sync::Mutex<oka_governor::WorkerSlots>>,
    task_to_ticket: &Arc<std::sync::Mutex<rustc_hash::FxHashMap<TaskId, TicketId>>>,
    gov_err_w: &Arc<std::sync::Mutex<Option<GovernorError>>>,
) -> Result<DecisionTxOutput, oka_store::StoreError> {
    let (applied, mut ticket_opt, payload_and_trig, is_human) = {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        let eval_snapshot = gtx.get_eval(eval_id);
        let applied = match GovernorEngine::decide(
            &mut gtx,
            eval_id,
            expected_policy_version,
            decision,
            now_ms,
        ) {
            Ok(a) => a,
            Err(e) => {
                *gov_err_w.lock().expect("gov err lock") = Some(e);
                return Err(oka_store::StoreError::Conflict(
                    "governor_decide_error".into(),
                ));
            }
        };
        let (ticket_opt, payload_and_trig, is_human) = match &applied {
            DecisionApplied::Accepted { ticket_id, .. }
            | DecisionApplied::Attached { ticket_id, .. } => {
                let ticket = gtx.get_ticket(*ticket_id);
                let primary_trig = eval_snapshot
                    .as_ref()
                    .and_then(|e| gtx.get_trigger(e.primary_trigger_id))
                    .or_else(|| ticket.as_ref().and_then(|t| gtx.get_trigger(t.origin_trigger_id)));
                let payload = primary_trig
                    .as_ref()
                    .map(|t| t.payload_text.clone())
                    .or_else(|| ticket.as_ref().map(|t| t.title.clone()))
                    .unwrap_or_default();
                let trig_id = primary_trig
                    .as_ref()
                    .map(|t| t.id)
                    .or_else(|| ticket.as_ref().map(|t| t.origin_trigger_id))
                    .unwrap_or(TriggerId(0));
                let human = primary_trig.as_ref().is_some_and(|t| !t.actor_is_bot);
                (ticket, Some((payload, trig_id)), human)
            }
            DecisionApplied::Stopped { ticket_id, .. } => (gtx.get_ticket(*ticket_id), None, false),
            _ => (None, None, false),
        };
        gtx.finish()?;
        (applied, ticket_opt, payload_and_trig, is_human)
    };

    let mut out_ticket_id: Option<TicketId> = None;
    let mut out_conv_id: Option<ConversationId> = None;
    let mut out_task_id: Option<TaskId> = None;
    let mut slot_acquired = true;
    let mut ticket_snapshot: Option<TicketRecord> = None;

    match &applied {
        DecisionApplied::Accepted { ticket_id, .. }
        | DecisionApplied::Attached { ticket_id, .. } => {
            out_ticket_id = Some(*ticket_id);
            if let (Some(mut ticket), Some((payload, trig_id))) =
                (ticket_opt.take(), payload_and_trig)
            {
                let (acquired, newly_acquired) = {
                    let mut slots = worker_slots.lock().expect("worker slots lock");
                    let already = slots.holds(*ticket_id);
                    let ok = slots.try_acquire(*ticket_id, is_human);
                    (ok, ok && !already)
                };
                slot_acquired = acquired;
                if acquired {
                    let (conv_id, submit_res) = {
                        let mut dtx = SqliteDurableTx::new(tx, counters);
                        let conv_id = match ticket.conversation_id {
                            Some(cid) => cid,
                            None => {
                                let conv = DurableEngine::create_conversation(
                                    &mut dtx, agent_cfg, None, now_ms,
                                )
                                .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
                                ticket.conversation_id = Some(conv.id);
                                conv.id
                            }
                        };
                        let submit_res = DurableEngine::submit_input(
                            &mut dtx,
                            SubmitDraft {
                                conversation_id: conv_id,
                                content: Bytes::from(payload.into_bytes()),
                                idempotency_key: Some(format!(
                                    "gov:tkt:{}:trig:{}",
                                    ticket.id.0, trig_id.0
                                )),
                                priority: InboxPriority::FollowUp,
                                keep_on_abort: false,
                            },
                            now_ms,
                            actions,
                        )
                        .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
                        (conv_id, submit_res)
                    };
                    out_conv_id = Some(conv_id);
                    if let SubmitResult::Started { task_id, .. } = submit_res {
                        out_task_id = Some(task_id);
                        // Bind task -> ticket BEFORE CoreShard dispatches EffectJob::CallLlm!
                        task_to_ticket
                            .lock()
                            .expect("task_to_ticket lock")
                            .insert(task_id, *ticket_id);
                        ticket.has_assignment = true;
                        ticket.assignment_pending = false;
                        ticket.assignment_running = true;
                        ticket.updated_at = now_ms;
                    } else if newly_acquired {
                        // Only release if we freshly acquired the slot; NEVER release a slot
                        // already held by an active running task on this ticket!
                        worker_slots
                            .lock()
                            .expect("worker slots lock")
                            .release(*ticket_id);
                    }
                }
                ticket_snapshot = Some(ticket.clone());
                let mut gtx = SqliteGovernorTx::load(tx, counters)?;
                gtx.save_ticket(ticket);
                gtx.finish()?;
            }
        }
        DecisionApplied::Stopped { ticket_id, .. } => {
            out_ticket_id = Some(*ticket_id);
            task_to_ticket
                .lock()
                .expect("task_to_ticket lock")
                .retain(|_, tid| tid != ticket_id);
            worker_slots
                .lock()
                .expect("worker slots lock")
                .release(*ticket_id);
            if let Some(ticket) = ticket_opt {
                ticket_snapshot = Some(ticket.clone());
                if let Some(conv_id) = ticket.conversation_id {
                    out_conv_id = Some(conv_id);
                    let mut dtx = SqliteDurableTx::new(tx, counters);
                    let _ = DurableEngine::abort_conversation(
                        &mut dtx, conv_id, false, now_ms, actions,
                    );
                }
            }
        }
        DecisionApplied::Ignored { .. } | DecisionApplied::WouldAcceptRecorded { .. } => {}
    }

    Ok((
        applied,
        out_ticket_id,
        out_conv_id,
        out_task_id,
        slot_acquired,
        ticket_snapshot,
    ))
}

/// Applies `GovernorEngine::decide()` and (on `Accept`/`Attach`) atomically creates/reuses
/// the Ticket's durable conversation and submits durable input in the SAME `{ws_id}.sqlite`
/// transaction so Governor and Durable state never diverge.
pub fn apply_governor_decision_sync(
    pool: &HostPool,
    tenant: &TenantState,
    eval_id: EvalId,
    expected_policy_version: u64,
    decision: RouteDecision,
    now_ms: i64,
) -> Result<AppliedDecisionOutcome, ApplyDecisionError> {
    let gov_err_slot: Arc<std::sync::Mutex<Option<GovernorError>>> =
        Arc::new(std::sync::Mutex::new(None));
    let gov_err_w = Arc::clone(&gov_err_slot);
    let worker_slots = Arc::clone(&tenant.worker_slots);
    let task_to_ticket = Arc::clone(&tenant.task_to_ticket);
    let agent_cfg = tenant.governor_agent_config();

    let res = pool.tenant_tx_blocking(tenant, move |tx, counters, actions| {
        run_apply_decision_in_tx(
            tx,
            counters,
            actions,
            eval_id,
            expected_policy_version,
            decision,
            now_ms,
            agent_cfg,
            &worker_slots,
            &task_to_ticket,
            &gov_err_w,
        )
    });

    finish_applied_decision_sync(pool, tenant, res, &gov_err_slot)
}

/// Non-blocking async variant of `apply_governor_decision_sync` for HTTP routes and
/// Tokio background tasks (uses `pool.tenant_tx(...).await` without blocking Tokio worker threads).
pub async fn apply_governor_decision(
    pool: &HostPool,
    tenant: &TenantState,
    eval_id: EvalId,
    expected_policy_version: u64,
    decision: RouteDecision,
    now_ms: i64,
) -> Result<AppliedDecisionOutcome, ApplyDecisionError> {
    let gov_err_slot: Arc<std::sync::Mutex<Option<GovernorError>>> =
        Arc::new(std::sync::Mutex::new(None));
    let gov_err_w = Arc::clone(&gov_err_slot);
    let worker_slots = Arc::clone(&tenant.worker_slots);
    let task_to_ticket = Arc::clone(&tenant.task_to_ticket);
    let agent_cfg = tenant.governor_agent_config();

    let res = pool
        .tenant_tx(tenant, move |tx, counters, actions| {
            run_apply_decision_in_tx(
                tx,
                counters,
                actions,
                eval_id,
                expected_policy_version,
                decision,
                now_ms,
                agent_cfg,
                &worker_slots,
                &task_to_ticket,
                &gov_err_w,
            )
        })
        .await;

    finish_applied_decision(pool, tenant, res, &gov_err_slot).await
}

fn finish_applied_decision_sync(
    pool: &HostPool,
    tenant: &TenantState,
    res: Result<DecisionTxOutput, oka_store::StoreError>,
    gov_err_slot: &Arc<std::sync::Mutex<Option<GovernorError>>>,
) -> Result<AppliedDecisionOutcome, ApplyDecisionError> {
    match res {
        Ok((applied, ticket_id, conversation_id, task_id, slot_acquired, ticket_snap)) => {
            if let Some(t) = ticket_snap {
                let summary = ticket_to_task_summary(&t);
                publish_event_blocking(pool, tenant, &ServerEvent::TaskProgress { task: summary });
            }
            Ok(AppliedDecisionOutcome {
                applied,
                ticket_id,
                conversation_id,
                task_id,
                slot_acquired,
            })
        }
        Err(store_err) => {
            if let Some(ge) = gov_err_slot.lock().expect("gov err lock").take() {
                Err(ApplyDecisionError::Governor(ge))
            } else {
                Err(ApplyDecisionError::Store(store_err))
            }
        }
    }
}

async fn finish_applied_decision(
    pool: &HostPool,
    tenant: &TenantState,
    res: Result<DecisionTxOutput, oka_store::StoreError>,
    gov_err_slot: &Arc<std::sync::Mutex<Option<GovernorError>>>,
) -> Result<AppliedDecisionOutcome, ApplyDecisionError> {
    match res {
        Ok((applied, ticket_id, conversation_id, task_id, slot_acquired, ticket_snap)) => {
            if let Some(t) = ticket_snap {
                let summary = ticket_to_task_summary(&t);
                pool.publish_event(tenant, &ServerEvent::TaskProgress { task: summary })
                    .await;
            }
            Ok(AppliedDecisionOutcome {
                applied,
                ticket_id,
                conversation_id,
                task_id,
                slot_acquired,
            })
        }
        Err(store_err) => {
            if let Some(ge) = gov_err_slot.lock().expect("gov err lock").take() {
                Err(ApplyDecisionError::Governor(ge))
            } else {
                Err(ApplyDecisionError::Store(store_err))
            }
        }
    }
}

/// Dispatches a Track A follow-up trigger delivered to `ticket_id` into its durable
/// conversation while managing worker-slot acquisition and leak-free release.
pub async fn dispatch_ticket_followup(
    pool: &HostPool,
    tenant: &TenantState,
    ticket_id: TicketId,
    trigger_id: TriggerId,
    payload_text: String,
    is_human: bool,
    now_ms: i64,
) -> Result<(Option<TaskId>, bool), oka_store::StoreError> {
    let (acquired, newly_acquired) = tenant.try_acquire_worker_slot_tracked(ticket_id, is_human);
    if !acquired {
        return Ok((None, false));
    }
    let task_to_ticket = Arc::clone(&tenant.task_to_ticket);
    let agent_cfg = tenant.governor_agent_config();
    let tx_res = pool
        .tenant_tx(tenant, move |tx, counters, actions| {
            let mut ticket = {
                let gtx = SqliteGovernorTx::load(tx, counters)?;
                let t = gtx.get_ticket(ticket_id);
                gtx.finish()?;
                match t {
                    Some(t) => t,
                    None => return Ok(None),
                }
            };
            let submit = {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                let conv_id = match ticket.conversation_id {
                    Some(cid) => cid,
                    None => {
                        let conv = DurableEngine::create_conversation(
                            &mut dtx, agent_cfg, None, now_ms,
                        )
                        .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
                        ticket.conversation_id = Some(conv.id);
                        conv.id
                    }
                };
                DurableEngine::submit_input(
                    &mut dtx,
                    SubmitDraft {
                        conversation_id: conv_id,
                        content: Bytes::from(payload_text.into_bytes()),
                        idempotency_key: Some(format!("gov:tkt:{}:trig:{}", ticket.id.0, trigger_id.0)),
                        priority: InboxPriority::FollowUp,
                        keep_on_abort: false,
                    },
                    now_ms,
                    actions,
                )
                .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?
            };

            let started_task = match submit {
                SubmitResult::Started { task_id, .. } => {
                    // Bind task -> ticket BEFORE CoreShard dispatches EffectJob::CallLlm!
                    task_to_ticket
                        .lock()
                        .expect("task_to_ticket lock")
                        .insert(task_id, ticket_id);
                    ticket.has_assignment = true;
                    ticket.assignment_pending = false;
                    ticket.assignment_running = true;
                    ticket.updated_at = now_ms;
                    Some(task_id)
                }
                SubmitResult::Queued { .. } | SubmitResult::Duplicate { .. } => None,
            };
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            gtx.save_ticket(ticket);
            gtx.finish()?;
            Ok(started_task)
        })
        .await;

    match tx_res {
        Ok(Some(task_id)) => Ok((Some(task_id), true)),
        Ok(None) => {
            // Release ONLY if this call freshly acquired the slot; if the ticket already
            // held a slot for an active running task, keep that slot intact!
            if newly_acquired {
                tenant.release_worker_slot(ticket_id);
            }
            Ok((None, true))
        }
        Err(e) => {
            if newly_acquired {
                tenant.release_worker_slot(ticket_id);
            }
            Err(e)
        }
    }
}

/// Computes the next fire timestamp (epoch ms) for a schedule after `now_ms` in `Asia/Shanghai`.
pub fn compute_next_run_at(kind: ScheduleKind, expression: &str, now_ms: i64) -> Option<i64> {
    compute_next_run_at_tz(kind, expression, "Asia/Shanghai", now_ms)
        .ok()
        .flatten()
}

/// Computes the next fire timestamp (epoch ms) for a schedule after `now_ms` in a real
/// IANA timezone (e.g. `Asia/Shanghai`, `America/New_York`, `UTC`), returning `Err(reason)`
/// for invalid timezones or unparseable schedule expressions (mapped to HTTP 422).
pub fn compute_next_run_at_tz(
    kind: ScheduleKind,
    expression: &str,
    timezone: &str,
    now_ms: i64,
) -> Result<Option<i64>, String> {
    let tz_str = timezone.trim();
    if tz_str.is_empty() {
        return Err("timezone must not be empty".into());
    }
    let tz: Tz = tz_str
        .parse()
        .map_err(|_| format!("invalid IANA timezone `{tz_str}`"))?;
    let base_utc = Utc
        .timestamp_millis_opt(now_ms)
        .single()
        .ok_or_else(|| "invalid base timestamp".to_string())?;
    let base_local = base_utc.with_timezone(&tz);
    let expr = expression.trim();
    if expr.is_empty() {
        return Err("schedule expression must not be empty".into());
    }

    match kind {
        ScheduleKind::Once => {
            if let Ok(ts) = expr.parse::<i64>() {
                return Ok(Some(ts));
            }
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(expr) {
                return Ok(Some(dt.timestamp_millis()));
            }
            let ndt = parse_naive_datetime(expr)
                .ok_or_else(|| format!("invalid once expression `{expr}` (expected YYYY-MM-DD HH:MM)"))?;
            let dt = match tz.from_local_datetime(&ndt) {
                LocalResult::Single(d) => d,
                LocalResult::Ambiguous(d, _) => d,
                LocalResult::None => {
                    return Err(format!("non-existent local time `{expr}` in timezone `{tz_str}`"));
                }
            };
            Ok(Some(dt.timestamp_millis()))
        }
        ScheduleKind::Daily => {
            let t = parse_hhmm_strict(expr)?;
            let mut date = base_local.date_naive();
            for _ in 0..=4 {
                if let Some(ts) = resolve_local_ts(tz, date, t) {
                    if ts > now_ms {
                        return Ok(Some(ts));
                    }
                }
                date = date.succ_opt().ok_or("date overflow")?;
            }
            Err("could not resolve next daily run".into())
        }
        ScheduleKind::Weekdays => {
            let t = parse_hhmm_strict(expr)?;
            let mut date = base_local.date_naive();
            for _ in 0..=14 {
                if matches!(
                    date.weekday(),
                    Weekday::Mon | Weekday::Tue | Weekday::Wed | Weekday::Thu | Weekday::Fri
                ) {
                    if let Some(ts) = resolve_local_ts(tz, date, t) {
                        if ts > now_ms {
                            return Ok(Some(ts));
                        }
                    }
                }
                date = date.succ_opt().ok_or("date overflow")?;
            }
            Err("could not resolve next weekday run".into())
        }
        ScheduleKind::Weekly => {
            let parts: Vec<&str> = expr.split_whitespace().collect();
            if parts.len() != 2 {
                return Err(format!(
                    "invalid weekly expression `{expr}` (expected `<weekday> HH:MM`, e.g. `周五 17:30` or `Mon 09:00`)"
                ));
            }
            let target_wd = parse_weekday(parts[0])
                .ok_or_else(|| format!("invalid weekday `{}` in weekly schedule", parts[0]))?;
            let t = parse_hhmm_strict(parts[1])?;
            let mut date = base_local.date_naive();
            for _ in 0..=21 {
                if date.weekday() == target_wd {
                    if let Some(ts) = resolve_local_ts(tz, date, t) {
                        if ts > now_ms {
                            return Ok(Some(ts));
                        }
                    }
                }
                date = date.succ_opt().ok_or("date overflow")?;
            }
            Err("could not resolve next weekly run".into())
        }
        ScheduleKind::Monthly => {
            let parts: Vec<&str> = expr.split_whitespace().collect();
            if parts.len() != 2 {
                return Err(format!(
                    "invalid monthly expression `{expr}` (expected `<day>日 HH:MM`, e.g. `15日 08:30`)"
                ));
            }
            let stripped = parts[0].strip_prefix("每月").unwrap_or(parts[0]);
            let day_str = stripped
                .strip_suffix('日')
                .or_else(|| stripped.strip_suffix('号'))
                .unwrap_or(stripped);
            let day: u32 = day_str
                .parse()
                .map_err(|_| format!("invalid day `{}` in monthly schedule", parts[0]))?;
            if !(1..=31).contains(&day) {
                return Err(format!("monthly day `{day}` out of range 1..=31"));
            }
            let t = parse_hhmm_strict(parts[1])?;
            let start_year = base_local.year();
            let start_month = base_local.month() as i32; // 1..=12
            for m_off in 0..=60i32 {
                let total_m = (start_month - 1) + m_off;
                let y = start_year + total_m.div_euclid(12);
                let m = (total_m.rem_euclid(12) + 1) as u32;
                if let Some(date) = NaiveDate::from_ymd_opt(y, m, day) {
                    if let Some(ts) = resolve_local_ts(tz, date, t) {
                        if ts > now_ms {
                            return Ok(Some(ts));
                        }
                    }
                }
            }
            Err("could not resolve next monthly run".into())
        }
        ScheduleKind::Cron => {
            let spec = CronSpec::parse(expr)?;
            spec.next_after(tz, now_ms)
        }
    }
}

fn resolve_local_ts(tz: Tz, date: NaiveDate, time: NaiveTime) -> Option<i64> {
    let ndt = date.and_time(time);
    match tz.from_local_datetime(&ndt) {
        LocalResult::Single(dt) => Some(dt.timestamp_millis()),
        LocalResult::Ambiguous(early, _) => Some(early.timestamp_millis()),
        LocalResult::None => None,
    }
}

fn parse_naive_datetime(expr: &str) -> Option<NaiveDateTime> {
    for fmt in [
        "%Y-%m-%d %H:%M",
        "%Y-%m-%dT%H:%M",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S",
    ] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(expr, fmt) {
            return Some(ndt);
        }
    }
    None
}

fn parse_hhmm_strict(expr: &str) -> Result<NaiveTime, String> {
    let parts: Vec<&str> = expr.trim().split(':').collect();
    if parts.len() != 2
        || parts[0].is_empty()
        || parts[0].len() > 2
        || parts[1].len() != 2
        || !parts[0].bytes().all(|b| b.is_ascii_digit())
        || !parts[1].bytes().all(|b| b.is_ascii_digit())
    {
        return Err(format!("invalid time `{expr}` (expected HH:MM)"));
    }
    let hh: u32 = parts[0]
        .parse()
        .map_err(|_| format!("invalid hour in `{expr}`"))?;
    let mm: u32 = parts[1]
        .parse()
        .map_err(|_| format!("invalid minute in `{expr}`"))?;
    NaiveTime::from_hms_opt(hh, mm, 0)
        .ok_or_else(|| format!("time `{expr}` out of valid 24h range"))
}

fn parse_weekday(token: &str) -> Option<Weekday> {
    let clean = token.trim().strip_prefix('每').unwrap_or(token.trim());
    match clean.trim().to_ascii_lowercase().as_str() {
        "周一" | "星期一" | "mon" | "monday" => Some(Weekday::Mon),
        "周二" | "星期二" | "tue" | "tues" | "tuesday" => Some(Weekday::Tue),
        "周三" | "星期三" | "wed" | "wednesday" => Some(Weekday::Wed),
        "周四" | "星期四" | "thu" | "thur" | "thurs" | "thursday" => Some(Weekday::Thu),
        "周五" | "星期五" | "fri" | "friday" => Some(Weekday::Fri),
        "周六" | "星期六" | "sat" | "saturday" => Some(Weekday::Sat),
        "周日" | "周天" | "星期日" | "星期天" | "sun" | "sunday" => Some(Weekday::Sun),
        _ => None,
    }
}

struct CronField {
    allowed: Vec<bool>,
    is_wildcard: bool,
}

impl CronField {
    fn parse(
        raw: &str,
        min: u32,
        max: u32,
        aliases: &[(&str, u32)],
        wrap_7_to_0: bool,
    ) -> Result<Self, String> {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return Err("empty cron field".into());
        }
        let is_wildcard = trimmed == "*";
        let size = (max as usize) + 1;
        let mut allowed = vec![false; size];

        for item in trimmed.split(',') {
            let part = item.trim();
            if part.is_empty() {
                return Err(format!("empty list element in cron field `{raw}`"));
            }
            let (range_part, step) = if let Some((lhs, step_str)) = part.split_once('/') {
                let s: u32 = step_str
                    .parse()
                    .map_err(|_| format!("invalid cron step `{step_str}`"))?;
                if s == 0 {
                    return Err("cron step must be > 0".into());
                }
                (lhs.trim(), s)
            } else {
                (part, 1)
            };

            let (start, end) = if range_part == "*" {
                (min, max)
            } else if let Some((a_s, b_s)) = range_part.split_once('-') {
                let a = parse_cron_atom(a_s.trim(), min, max, aliases)?;
                let b = parse_cron_atom(b_s.trim(), min, max, aliases)?;
                if a > b {
                    return Err(format!("invalid cron range `{range_part}`"));
                }
                (a, b)
            } else {
                let v = parse_cron_atom(range_part, min, max, aliases)?;
                if part.contains('/') {
                    (v, max)
                } else {
                    (v, v)
                }
            };

            let mut cur = start;
            while cur <= end {
                let norm = if wrap_7_to_0 && cur == 7 { 0 } else { cur };
                allowed[norm as usize] = true;
                cur += step;
            }
        }

        if !allowed.iter().any(|&v| v) {
            return Err(format!("cron field `{raw}` matches no values"));
        }
        Ok(Self {
            allowed,
            is_wildcard,
        })
    }

    fn matches(&self, val: u32) -> bool {
        self.allowed.get(val as usize).copied().unwrap_or(false)
    }
}

fn parse_cron_atom(
    s: &str,
    min: u32,
    max: u32,
    aliases: &[(&str, u32)],
) -> Result<u32, String> {
    let lc = s.to_ascii_lowercase();
    for &(name, val) in aliases {
        if lc == name {
            return Ok(val);
        }
    }
    let v: u32 = s
        .parse()
        .map_err(|_| format!("invalid cron token `{s}`"))?;
    if v < min || v > max {
        return Err(format!("cron value `{v}` out of range {min}..={max}"));
    }
    Ok(v)
}

struct CronSpec {
    minutes: CronField,
    hours: CronField,
    dom: CronField,
    months: CronField,
    dow: CronField,
}

impl CronSpec {
    fn parse(expr: &str) -> Result<Self, String> {
        let fields: Vec<&str> = expr.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(format!(
                "invalid cron expression `{expr}` (expected 5 fields: min hour dom month dow)"
            ));
        }
        let month_aliases = [
            ("jan", 1), ("feb", 2), ("mar", 3), ("apr", 4), ("may", 5), ("jun", 6),
            ("jul", 7), ("aug", 8), ("sep", 9), ("oct", 10), ("nov", 11), ("dec", 12),
        ];
        let dow_aliases = [
            ("sun", 0), ("mon", 1), ("tue", 2), ("wed", 3), ("thu", 4), ("fri", 5), ("sat", 6),
        ];
        let minutes = CronField::parse(fields[0], 0, 59, &[], false)?;
        let hours = CronField::parse(fields[1], 0, 23, &[], false)?;
        let dom = CronField::parse(fields[2], 1, 31, &[], false)?;
        let months = CronField::parse(fields[3], 1, 12, &month_aliases, false)?;
        let dow = CronField::parse(fields[4], 0, 7, &dow_aliases, true)?;

        // Reject impossible calendar combinations like `0 0 31 2 *` when dow is wildcard.
        if dow.is_wildcard && !dom.is_wildcard {
            let mut possible = false;
            for m in 1..=12u32 {
                if !months.matches(m) {
                    continue;
                }
                let max_d = match m {
                    2 => 29,
                    4 | 6 | 9 | 11 => 30,
                    _ => 31,
                };
                if (1..=max_d).any(|d| dom.matches(d)) {
                    possible = true;
                    break;
                }
            }
            if !possible {
                return Err(format!("cron expression `{expr}` matches no valid calendar date"));
            }
        }

        Ok(Self {
            minutes,
            hours,
            dom,
            months,
            dow,
        })
    }

    fn day_matches(&self, date: NaiveDate) -> bool {
        let dom_ok = self.dom.matches(date.day());
        let dow_ok = self.dow.matches(date.weekday().num_days_from_sunday());
        match (self.dom.is_wildcard, self.dow.is_wildcard) {
            (true, true) => true,
            (false, true) => dom_ok,
            (true, false) => dow_ok,
            (false, false) => dom_ok || dow_ok,
        }
    }

    fn next_after(&self, tz: Tz, now_ms: i64) -> Result<Option<i64>, String> {
        let start_ms = ((now_ms.div_euclid(60_000)) + 1) * 60_000;
        let start_utc = Utc
            .timestamp_millis_opt(start_ms)
            .single()
            .ok_or("invalid timestamp")?;
        let start_local = start_utc.with_timezone(&tz);
        let mut date = start_local.date_naive();
        let start_hour = start_local.hour();
        let start_min = start_local.minute();

        for day_idx in 0..1466 {
            if !self.months.matches(date.month()) || !self.day_matches(date) {
                date = date.succ_opt().ok_or("date overflow")?;
                continue;
            }
            let h_start = if day_idx == 0 { start_hour } else { 0 };
            for h in h_start..=23 {
                if !self.hours.matches(h) {
                    continue;
                }
                let m_start = if day_idx == 0 && h == start_hour {
                    start_min
                } else {
                    0
                };
                for m in m_start..=59 {
                    if !self.minutes.matches(m) {
                        continue;
                    }
                    if let Some(time) = NaiveTime::from_hms_opt(h, m, 0) {
                        if let Some(ts) = resolve_local_ts(tz, date, time) {
                            if ts > now_ms {
                                return Ok(Some(ts));
                            }
                        }
                    }
                }
            }
            date = date.succ_opt().ok_or("date overflow")?;
        }
        Err("no matching cron occurrence found within 4 years".into())
    }
}

/// Executes all active due schedules for `tenant`, deduplicated by `(schedule_id, scheduled_for)`
/// in SQLite `schedule_runs`, and routes triggers through `SqliteGovernorTx`.
pub async fn run_due_schedules(pool: &HostPool, tenant: &TenantState, now_ms: i64) -> usize {
    let fired: Vec<(Schedule, ScheduleRunRecord)> = pool
        .tenant_tx(tenant, move |tx, counters, _actions| {
            let mut local_fired = Vec::new();
            let schedules = list_schedules(tx)?;
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            for mut s in schedules {
                if s.status != ScheduleStatus::Active {
                    continue;
                }
                let Some(next) = s.next_run_at else {
                    continue;
                };
                if next > now_ms {
                    continue;
                }
                if crate::workspace_db::schedule_run_exists(tx, &s.id, next)? {
                    if s.kind == ScheduleKind::Once {
                        s.status = ScheduleStatus::Completed;
                        s.completed_at = Some(now_ms);
                        s.next_run_at = None;
                    } else {
                        s.next_run_at = compute_next_run_at_tz(
                            s.kind,
                            &s.expression,
                            &s.timezone,
                            now_ms.max(next),
                        )
                        .ok()
                        .flatten();
                    }
                    save_schedule(tx, &s)?;
                    continue;
                }

                let outcome = GovernorEngine::receive_trigger(
                    &mut gtx,
                    TriggerInput {
                        source_id: ShortName::const_new("schedule"),
                        scope: ShortName::const_new("local"),
                        external_id: ShortName::from(format!("{}:{}", s.id, next)),
                        thread_key: ShortName::from(format!("sched:{}", s.id)),
                        secondary_threads: smallvec::SmallVec::new(),
                        actor_id: ShortName::const_new("system"),
                        actor_is_bot: true,
                        addressed: true,
                        is_self_origin: false,
                        payload_text: s.prompt.clone(),
                        channel_key: ShortName::const_new("web"),
                    },
                    now_ms,
                );
                let run_rec = ScheduleRunRecord {
                    id: short_id("srun"),
                    schedule_id: s.id.clone(),
                    ran_at: now_ms,
                    outcome: format!("{outcome:?}"),
                    summary: format!("Executed schedule `{}`", s.title),
                    scheduled_for: Some(next),
                    task_id: None,
                    message_id: None,
                    error_code: None,
                };
                let inserted = crate::workspace_db::insert_schedule_run(tx, &run_rec)?;

                s.last_run_at = Some(now_ms);
                if s.kind == ScheduleKind::Once {
                    s.status = ScheduleStatus::Completed;
                    s.completed_at = Some(now_ms);
                    s.next_run_at = None;
                } else {
                    s.next_run_at = compute_next_run_at_tz(
                        s.kind,
                        &s.expression,
                        &s.timezone,
                        now_ms.max(next),
                    )
                    .ok()
                    .flatten();
                }
                save_schedule(tx, &s)?;
                if inserted {
                    local_fired.push((s, run_rec));
                }
            }
            gtx.finish()?;
            Ok(local_fired)
        })
        .await
        .unwrap_or_default();

    let count = fired.len();
    if count > 0 {
        let mut sched_ids = Vec::with_capacity(count);
        {
            let mut dom = tenant.domain.write().await;
            for (sched, run_rec) in fired {
                dom.schedule_runs.insert(0, run_rec);
                sched_ids.push(sched.id);
            }
        }
        for sid in sched_ids {
            pool.publish_event(
                tenant,
                &ServerEvent::ScheduleChanged {
                    schedule_id: sid,
                    action: "fired".into(),
                },
            )
            .await;
        }
    }
    count
}

/// Validates and dry-runs any of the 6 `WatcherSourceKind` adapters.
pub fn dry_run_watcher(env: &impl ExecutionEnv, watcher: &Watcher) -> WatcherDryRunResult {
    let started = Instant::now();
    let (ok, matched, preview) = match watcher.source_kind {
        WatcherSourceKind::Filesystem => match find_files(env.guard(), Some(&watcher.target), 10) {
            Ok(files) => (
                true,
                !files.is_empty(),
                format!("fs probe matched {} file(s): {:?}", files.len(), files.first()),
            ),
            Err(e) => (false, false, format!("fs probe error: {e}")),
        },
        WatcherSourceKind::Http => (
            watcher.target.starts_with("http://") || watcher.target.starts_with("https://"),
            false,
            format!("http probe validated target {}", watcher.target),
        ),
        WatcherSourceKind::WebSocket => (
            watcher.target.starts_with("ws://") || watcher.target.starts_with("wss://"),
            false,
            format!("ws probe validated target {}", watcher.target),
        ),
        WatcherSourceKind::Sse => (
            watcher.target.starts_with("http://") || watcher.target.starts_with("https://"),
            false,
            format!("sse probe validated target {}", watcher.target),
        ),
        WatcherSourceKind::Webhook => (
            !watcher.target.trim().is_empty(),
            true,
            format!("webhook route `{}` ready", watcher.target),
        ),
        WatcherSourceKind::BrowserCdp => (
            watcher.target.starts_with("ws://") || watcher.target.starts_with("http://"),
            false,
            format!("browser_cdp endpoint validated {}", watcher.target),
        ),
    };
    WatcherDryRunResult {
        ok,
        matched,
        sample_preview: preview,
        latency_ms: started.elapsed().as_millis() as u32,
    }
}

/// Routes a live watcher event through `SqliteGovernorTx` + `GovernorEngine`.
pub async fn ingest_watcher_event(
    pool: &HostPool,
    tenant: &TenantState,
    mut watcher: Watcher,
    external_id: &str,
    summary: &str,
    now_ms: i64,
) -> IngestOutcome {
    let ext_id = external_id.to_string();
    let sum = summary.to_string();
    watcher.last_checked_at = Some(now_ms);
    watcher.last_triggered_at = Some(now_ms);
    watcher.status = WatcherStatus::Active;
    let watcher_db = watcher.clone();
    let whist_rec = WatcherHistoryRecord {
        id: short_id("whist"),
        watcher_id: watcher.id.clone(),
        kind: format!("{:?}", watcher.source_kind).to_ascii_lowercase(),
        summary: summary.to_string(),
        created_at: now_ms,
    };
    let whist_db = whist_rec.clone();
    let outcome = pool
        .tenant_tx(tenant, move |tx, counters, _actions| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let out = GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: ShortName::from(format!("watcher:{:?}", watcher_db.source_kind).to_ascii_lowercase()),
                    scope: ShortName::from(watcher_db.id.as_str()),
                    external_id: ShortName::from(ext_id),
                    thread_key: ShortName::from(format!("watch:{}", watcher_db.id)),
                    secondary_threads: smallvec::SmallVec::new(),
                    actor_id: ShortName::const_new("watcher"),
                    actor_is_bot: true,
                    addressed: false,
                    is_self_origin: false,
                    payload_text: sum,
                    channel_key: ShortName::const_new("web"),
                },
                now_ms,
            );
            save_watcher(tx, &watcher_db)?;
            crate::workspace_db::insert_watcher_history(tx, &whist_db)?;
            gtx.finish()?;
            Ok(out)
        })
        .await
        .unwrap_or(IngestOutcome::FilteredSelfOrigin);

    {
        let mut dom = tenant.domain.write().await;
        dom.watcher_history.insert(0, whist_rec);
    }
    pool.publish_event(
        tenant,
        &ServerEvent::WatcherEvent {
            watcher_id: watcher.id,
            kind: format!("{:?}", watcher.source_kind).to_ascii_lowercase(),
            summary: summary.to_string(),
        },
    )
    .await;
    outcome
}

fn collect_due_eval_contexts(
    tx: &rusqlite::Transaction<'_>,
    counters: &mut oka_store::DbCounters,
    now_ms: i64,
) -> Result<Vec<EvalRoutingContext>, oka_store::StoreError> {
    let mut gtx = SqliteGovernorTx::load(tx, counters)?;
    let started = GovernorEngine::evaluate_due(&mut gtx, now_ms);
    let mut out = Vec::with_capacity(started.len());
    let policy = gtx.policy().clone();
    let open_tickets: Vec<TicketRecord> = gtx
        .all_tickets()
        .into_iter()
        .filter(|t| t.open)
        .collect();
    for mut ev in started {
        let _ = GovernorEngine::candidate_delivered(&mut gtx, ev.id, now_ms);
        ev.delivered_at = Some(now_ms);
        if let (Some(primary_trigger), Some(thread)) = (
            gtx.get_trigger(ev.primary_trigger_id),
            gtx.get_thread(ev.thread_id),
        ) {
            let correlated_tickets = GovernorEngine::correlated_tickets(&gtx, thread.id);
            out.push(EvalRoutingContext {
                eval: ev,
                primary_trigger,
                thread,
                open_tickets: open_tickets.clone(),
                correlated_tickets,
                policy: policy.clone(),
            });
        }
    }
    gtx.finish()?;
    Ok(out)
}

/// Advances `GovernorEngine::evaluate_due` for `tenant`, marks new candidates delivered,
/// feeds each delivered `EvalRecord` to `pool.governor_router()`, and atomically applies
/// any returned `RouteDecision` (launching durable execution on `Accept`/`Attach`).
pub fn tick_governor_evals(pool: &HostPool, tenant: &TenantState, now_ms: i64) -> usize {
    let contexts: Vec<EvalRoutingContext> = pool
        .tenant_tx_blocking(tenant, move |tx, counters, _actions| {
            collect_due_eval_contexts(tx, counters, now_ms)
        })
        .unwrap_or_default();

    let count = contexts.len();
    if count == 0 {
        return 0;
    }

    let router = pool.governor_router();
    for ctx in contexts {
        if let Some(decision) = router.route(&ctx) {
            let _ = apply_governor_decision_sync(
                pool,
                tenant,
                ctx.eval.id,
                ctx.policy.version(),
                decision,
                now_ms,
            );
        }
    }
    count
}

/// Non-blocking async variant of `tick_governor_evals` for `spawn_alwayson_loop`.
pub async fn tick_governor_evals_async(pool: &HostPool, tenant: &TenantState, now_ms: i64) -> usize {
    let contexts: Vec<EvalRoutingContext> = pool
        .tenant_tx(tenant, move |tx, counters, _actions| {
            collect_due_eval_contexts(tx, counters, now_ms)
        })
        .await
        .unwrap_or_default();

    let count = contexts.len();
    if count == 0 {
        return 0;
    }

    let router = pool.governor_router();
    for ctx in contexts {
        if let Some(decision) = router.route(&ctx) {
            let _ = apply_governor_decision(
                pool,
                tenant,
                ctx.eval.id,
                ctx.policy.version(),
                decision,
                now_ms,
            )
            .await;
        }
    }
    count
}

fn outbox_receipt_event(receipt: &OutboxReceipt) -> ServerEvent {
    let task_id = receipt
        .ticket_id
        .map(|id| format!("tkt_{}", id.0))
        .unwrap_or_default();
    ServerEvent::InboxUpdated {
        task_id: task_id.clone(),
        thread_id: None,
        items: vec![InboxItem {
            id: format!("outbox_{}", receipt.id),
            task_id,
            text: receipt.payload.clone(),
            kind: InboxKind::Queue,
            position: 0,
            created_at: receipt.created_at,
            thread_id: None,
        }],
    }
}

fn deliver_outbox_receipts(
    pool: &HostPool,
    tenant: &TenantState,
    due: &[OutboxReceipt],
) -> Vec<(u64, Option<TicketId>, OutboxDeliveryResult)> {
    let mut outcomes = Vec::with_capacity(due.len());
    for receipt in due {
        let result = if let Some(adapter) = pool.resolve_outbox_adapter(&receipt.channel_key) {
            adapter.deliver(tenant, receipt)
        } else {
            publish_event_blocking(pool, tenant, &outbox_receipt_event(receipt));
            OutboxDeliveryResult::Delivered
        };
        outcomes.push((receipt.id, receipt.ticket_id, result));
    }
    outcomes
}

async fn deliver_outbox_receipts_async(
    pool: &HostPool,
    tenant: &TenantState,
    due: &[OutboxReceipt],
) -> Vec<(u64, Option<TicketId>, OutboxDeliveryResult)> {
    let mut outcomes = Vec::with_capacity(due.len());
    for receipt in due {
        let result = if let Some(adapter) = pool.resolve_outbox_adapter(&receipt.channel_key) {
            adapter.deliver(tenant, receipt)
        } else {
            pool.publish_event(tenant, &outbox_receipt_event(receipt))
                .await;
            OutboxDeliveryResult::Delivered
        };
        outcomes.push((receipt.id, receipt.ticket_id, result));
    }
    outcomes
}

fn commit_outbox_outcomes(
    tx: &rusqlite::Transaction<'_>,
    counters: &mut oka_store::DbCounters,
    outcomes: Vec<(u64, Option<TicketId>, OutboxDeliveryResult)>,
    now_ms: i64,
) -> Result<usize, oka_store::StoreError> {
    let mut gtx = SqliteGovernorTx::load(tx, counters)?;
    let mut sent = 0usize;
    for (id, ticket_id, outcome) in outcomes {
        match outcome {
            OutboxDeliveryResult::Delivered => {
                if GovernorEngine::outbox_mark_sent(&mut gtx, id).is_ok() {
                    sent += 1;
                    if let Some(tid) = ticket_id {
                        if let Some(mut ticket) = gtx.get_ticket(tid) {
                            if ticket.delivery_failed {
                                ticket.delivery_failed = false;
                                ticket.updated_at = now_ms;
                                gtx.save_ticket(ticket);
                            }
                        }
                    }
                }
            }
            OutboxDeliveryResult::RetryableError(err) => {
                let _ = GovernorEngine::outbox_mark_failed(&mut gtx, id, err, false, now_ms);
                if let (Some(tid), Some(rec)) = (ticket_id, gtx.get_outbox(id)) {
                    if rec.attempts >= 3 {
                        if let Some(mut ticket) = gtx.get_ticket(tid) {
                            if ticket.open {
                                ticket.delivery_failed = true;
                                ticket.updated_at = now_ms;
                                gtx.save_ticket(ticket);
                            }
                        }
                    }
                }
            }
            OutboxDeliveryResult::PermanentGone(err) => {
                let _ = GovernorEngine::outbox_mark_failed(&mut gtx, id, err, true, now_ms);
                if let Some(tid) = ticket_id {
                    if let Some(mut ticket) = gtx.get_ticket(tid) {
                        if ticket.open {
                            ticket.delivery_failed = true;
                            ticket.updated_at = now_ms;
                            gtx.save_ticket(ticket);
                        }
                    }
                }
            }
        }
    }
    gtx.finish()?;
    Ok(sent)
}

/// Drains due FIFO outbox receipts via `GovernorEngine`:
/// - Routes each receipt through a registered `OutboxChannelAdapter` (matching exact
///   `channel_key` or prefix before `:`), falling back to in-app SSE (`ServerEvent::InboxUpdated`).
/// - Commits delivery results atomically via `outbox_mark_sent` or `outbox_mark_failed(..., gone)`
///   with exponential backoff retry / permanent `DroppedGone` drop closed loop.
pub fn drain_due_outbox(pool: &HostPool, tenant: &TenantState, now_ms: i64) -> usize {
    let due = pool
        .tenant_tx_blocking(tenant, move |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let items = GovernorEngine::outbox_poll_due(&gtx, now_ms);
            gtx.finish()?;
            Ok(items)
        })
        .unwrap_or_default();
    if due.is_empty() {
        return 0;
    }
    let outcomes = deliver_outbox_receipts(pool, tenant, &due);
    pool.tenant_tx_blocking(tenant, move |tx, counters, _actions| {
        commit_outbox_outcomes(tx, counters, outcomes, now_ms)
    })
    .unwrap_or(0)
}

/// Non-blocking async variant of `drain_due_outbox` for `spawn_alwayson_loop`.
pub async fn drain_due_outbox_async(pool: &HostPool, tenant: &TenantState, now_ms: i64) -> usize {
    let due = pool
        .tenant_tx(tenant, move |tx, counters, _actions| {
            let gtx = SqliteGovernorTx::load(tx, counters)?;
            let items = GovernorEngine::outbox_poll_due(&gtx, now_ms);
            gtx.finish()?;
            Ok(items)
        })
        .await
        .unwrap_or_default();
    if due.is_empty() {
        return 0;
    }
    let outcomes = deliver_outbox_receipts_async(pool, tenant, &due).await;
    pool.tenant_tx(tenant, move |tx, counters, _actions| {
        commit_outbox_outcomes(tx, counters, outcomes, now_ms)
    })
    .await
    .unwrap_or(0)
}

/// Background AlwaysOn scheduler driving due schedules, governor evaluations, outbox drains,
/// and periodic stale upload sweeps.
pub fn spawn_alwayson_loop(pool: Arc<HostPool>) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
        let mut tick_count: u64 = 0;
        loop {
            interval.tick().await;
            tick_count = tick_count.wrapping_add(1);
            let ts = crate::host_pool::now_ms();
            let tenants = pool.loaded_tenants().await;
            for tenant in tenants {
                let _ = run_due_schedules(&pool, &tenant, ts).await;
                let _ = tick_governor_evals_async(&pool, &tenant, ts).await;
                let _ = drain_due_outbox_async(&pool, &tenant, ts).await;
                if tick_count % 60 == 0 {
                    let _ = pool.sweep_stale_uploads(&tenant, ts).await;
                }
            }
        }
    })
}
