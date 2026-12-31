use oka_store::{ConversationId, EvalId, ShortName, ThreadId, TicketId, TriggerId};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;

use crate::policy::{GateStrength, Mandate};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TriggerRecord {
    pub id: TriggerId,
    pub source_id: ShortName,
    pub scope: ShortName,
    pub external_id: ShortName,
    pub thread_key: ShortName,
    pub secondary_threads: SmallVec<[ShortName; 2]>,
    pub actor_id: ShortName,
    pub actor_is_bot: bool,
    pub addressed: bool,
    pub is_self_origin: bool,
    pub occurred_at: i64,
    pub payload_text: String,
    pub channel_key: ShortName,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ThreadRecord {
    pub id: ThreadId,
    pub source_id: ShortName,
    pub thread_key: ShortName,
    pub subscriptions: FxHashSet<TicketId>,
    pub context_only: FxHashSet<TicketId>,
    #[serde(default)]
    pub correlated: FxHashSet<ThreadId>,
    pub queued_triggers: SmallVec<[TriggerId; 8]>,
    pub active_eval: Option<EvalId>,
    pub expired_count: u8,
    pub last_eval_policy_version: Option<u64>,
}

impl ThreadRecord {
    pub fn is_active(&self) -> bool {
        !self.queued_triggers.is_empty() || self.active_eval.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReportKind {
    Progress,
    Waiting,
    Ready,
    Blocked,
    Failed,
    Dropped,
}

/// Strictly ordered precedence from dsh-superagent §003.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum TicketStage {
    PersonDelivery,
    PersonAnswer,
    PersonReview,
    PersonBlocked,
    PersonFailed,
    WorkingQueued,
    Idle,
    Working,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EndCause {
    Completed,
    StoppedByPerson,
    Dropped,
    MergedOrClosed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum RelayNoticeKind {
    /// A trigger arrived on a bidirectionally correlated thread.
    CorrelatedThreadTrigger,
    /// A peer ticket co-owning a human follow-up handed it back.
    PeerHandback {
        from_ticket: TicketId,
        reason: String,
    },
    /// A human follow-up was shared across multiple active tickets or explicitly relayed.
    FollowupRelay {
        from_ticket: Option<TicketId>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayNotice {
    pub trigger_id: TriggerId,
    pub from_thread_id: ThreadId,
    pub kind: RelayNoticeKind,
    pub payload_text: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TicketRecord {
    pub id: TicketId,
    pub title: String,
    pub origin_thread_id: ThreadId,
    pub origin_trigger_id: TriggerId,
    pub conversation_id: Option<ConversationId>,
    pub mandate: Mandate,
    pub open: bool,
    pub end_cause: Option<EndCause>,
    pub assignment_running: bool,
    pub assignment_pending: bool,
    #[serde(default)]
    pub has_assignment: bool,
    pub delivery_failed: bool,
    pub has_attention: bool,
    pub latest_report: Option<ReportKind>,
    pub human_message_since_block: bool,
    pub channels: SmallVec<[ShortName; 2]>,
    pub received_inputs: Vec<TriggerId>,
    #[serde(default)]
    pub context_only_inputs: FxHashSet<TriggerId>,
    pub handed_back: FxHashSet<TriggerId>,
    pub acked_triggers: FxHashSet<TriggerId>,
    pub unread_followups: FxHashSet<TriggerId>,
    pub policy_notices: Vec<String>,
    #[serde(default)]
    pub relay_notices: Vec<RelayNotice>,
    pub updated_at: i64,
}

impl TicketRecord {
    /// Computes canonical TicketStage from top to bottom (first matching row wins).
    pub fn stage(&self) -> TicketStage {
        if !self.open {
            return TicketStage::Ended;
        }
        if self.delivery_failed {
            return TicketStage::PersonDelivery;
        }
        if self.has_attention {
            return TicketStage::PersonAnswer;
        }
        if self.assignment_pending && !self.assignment_running {
            return TicketStage::WorkingQueued;
        }
        if self.latest_report == Some(ReportKind::Ready) {
            return TicketStage::PersonReview;
        }
        if !self.human_message_since_block {
            match self.latest_report {
                Some(ReportKind::Blocked) => return TicketStage::PersonBlocked,
                Some(ReportKind::Failed) => return TicketStage::PersonFailed,
                _ => {}
            }
        }
        if !self.has_assignment && !self.assignment_running {
            return TicketStage::WorkingQueued;
        }
        if self.latest_report == Some(ReportKind::Waiting)
            || (!self.assignment_running && !self.assignment_pending)
        {
            return TicketStage::Idle;
        }
        TicketStage::Working
    }

    /// Returns whether a new assignment can be retried in the current stage (`stage.spec.ts`).
    pub fn can_retry(&self) -> bool {
        if !self.open {
            return false;
        }
        if self.delivery_failed {
            return true;
        }
        if self.assignment_pending && !self.assignment_running {
            return false;
        }
        if !self.has_assignment && !self.assignment_running {
            return false;
        }
        matches!(
            self.latest_report,
            Some(ReportKind::Failed | ReportKind::Blocked)
        ) && !self.human_message_since_block
    }

    pub fn is_stopped_by_person(&self) -> bool {
        !self.open && self.end_cause == Some(EndCause::StoppedByPerson)
    }

    pub fn owns_followup(&self, trigger_id: TriggerId) -> bool {
        !self.is_stopped_by_person()
            && self.received_inputs.contains(&trigger_id)
            && !self.context_only_inputs.contains(&trigger_id)
            && !self.handed_back.contains(&trigger_id)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EvalOutcome {
    Accept,
    Attach,
    Stop,
    Ignore,
    WouldAccept,
    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvalRecord {
    pub id: EvalId,
    pub thread_id: ThreadId,
    pub batch: SmallVec<[TriggerId; 8]>,
    pub primary_trigger_id: TriggerId,
    pub strength: GateStrength,
    pub actor_id: ShortName,
    pub policy_version: u64,
    pub delivered_at: Option<i64>,
    pub outcome: Option<EvalOutcome>,
    pub reason: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum OutboxStatus {
    Pending,
    Sent,
    DroppedGone,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OutboxReceipt {
    pub id: u64,
    pub dedupe_key: String,
    pub ticket_id: Option<TicketId>,
    pub channel_key: ShortName,
    pub status: OutboxStatus,
    pub attempts: u32,
    pub next_due_at: i64,
    pub last_error: Option<String>,
    pub payload: String,
    pub created_at: i64,
}

/// Concurrency pool with `max_workers` normal slots plus `+1` reserved slot
/// exclusively for human-initiated messages/wakes so background storms never
/// starve interactive conversations.
#[derive(Debug, Clone)]
pub struct WorkerSlots {
    max_workers: usize,
    active_normal: usize,
    active_human_bonus: bool,
    active_tickets: FxHashMap<TicketId, bool>, // bool = used bonus slot
}

impl WorkerSlots {
    pub fn new(max_workers: usize) -> Self {
        Self {
            max_workers: max_workers.max(1),
            active_normal: 0,
            active_human_bonus: false,
            active_tickets: FxHashMap::default(),
        }
    }

    pub fn try_acquire(&mut self, ticket_id: TicketId, is_human_priority: bool) -> bool {
        if self.active_tickets.contains_key(&ticket_id) {
            return true;
        }
        if self.active_normal < self.max_workers {
            self.active_normal += 1;
            self.active_tickets.insert(ticket_id, false);
            return true;
        }
        if is_human_priority && !self.active_human_bonus {
            self.active_human_bonus = true;
            self.active_tickets.insert(ticket_id, true);
            return true;
        }
        false
    }

    pub fn release(&mut self, ticket_id: TicketId) {
        if let Some(used_bonus) = self.active_tickets.remove(&ticket_id) {
            if used_bonus {
                self.active_human_bonus = false;
            } else {
                self.active_normal = self.active_normal.saturating_sub(1);
            }
        }
    }

    pub fn active_count(&self) -> usize {
        self.active_tickets.len()
    }

    pub fn holds(&self, ticket_id: TicketId) -> bool {
        self.active_tickets.contains_key(&ticket_id)
    }

    pub fn max_workers(&self) -> usize {
        self.max_workers
    }

    pub fn human_bonus_in_use(&self) -> bool {
        self.active_human_bonus
    }
}

/// Hard caps on model-facing prompt/card/schema sizes (dsh-superagent model-surface guard).
#[derive(Debug, Clone, Copy)]
pub struct ModelSurfaceBudgets {
    pub max_card_chars: usize,
    pub max_ack_words: usize,
    pub max_tool_schema_bytes: usize,
    pub max_router_prompt_bytes: usize,
    pub max_executor_prompt_bytes: usize,
}

impl Default for ModelSurfaceBudgets {
    fn default() -> Self {
        Self {
            max_card_chars: 600,
            max_ack_words: 100,
            max_tool_schema_bytes: 24 * 1024,
            max_router_prompt_bytes: 32 * 1024,
            max_executor_prompt_bytes: 48 * 1024,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WatcherGateConfig {
    pub cooldown_sec: u32,
    pub dedupe_window_sec: u32,
    pub drop_self_origin: bool,
    pub silence_timeout_sec: Option<u32>,
}
