use oka_protocol::{TaskState, TaskSummary, TriagePolicy};

use crate::model::{TicketRecord, TicketStage};

/// Maps a governor `TicketRecord` into backward-compatible `oka_protocol::TaskSummary`.
pub fn ticket_to_task_summary(ticket: &TicketRecord) -> TaskSummary {
    let state = match ticket.stage() {
        TicketStage::PersonDelivery
        | TicketStage::PersonAnswer
        | TicketStage::PersonReview
        | TicketStage::PersonBlocked
        | TicketStage::PersonFailed => TaskState::WaitingDecision,
        TicketStage::WorkingQueued => TaskState::Queued,
        TicketStage::Working | TicketStage::Idle => TaskState::Running,
        TicketStage::Ended => TaskState::Done,
    };
    let step_label = match ticket.stage() {
        TicketStage::PersonDelivery => "Input undelivered",
        TicketStage::PersonAnswer => "Awaiting answer",
        TicketStage::PersonReview => "Awaiting review",
        TicketStage::PersonBlocked => "Blocked",
        TicketStage::PersonFailed => "Failed",
        TicketStage::WorkingQueued => "Queued",
        TicketStage::Idle => "Waiting for trigger",
        TicketStage::Working => "Working",
        TicketStage::Ended => "Ended",
    }
    .to_string();

    TaskSummary {
        task_id: format!("tkt_{}", ticket.id.0),
        title: ticket.title.clone(),
        state,
        step_label,
        tool_capsule: None,
        snapshot_id: None,
        updated_at: ticket.updated_at,
    }
}

pub fn default_triage_policy() -> TriagePolicy {
    TriagePolicy {
        drop_self_origin: true,
        dedupe_window_sec: 300,
        thread_key_passthrough: true,
    }
}
