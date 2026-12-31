use bytes::Bytes;
use oka_ai::{CanonicalEntry, ModelKey, ProviderResponse, ThinkingLevel};
use oka_protocol::DecisionKind;
use oka_store::{ConversationId, DecisionId, EntryId, Seq, ShortName, TaskId};
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;
use thiserror::Error;

pub const DEFAULT_RESTART_LIMIT: u32 = 5;
pub const DEFAULT_MAX_STEPS: u32 = 80;
pub const STATE_ENVELOPE_VERSION: u8 = 1;
pub const AGENT_CONFIG_ENVELOPE_VERSION: u8 = 2;

fn default_max_steps() -> u32 {
    DEFAULT_MAX_STEPS
}

fn default_thinking_high() -> ThinkingLevel {
    ThinkingLevel::High
}

/// Active Orchestrator turn role (`Planner` handles user turns, tool errors, and final
/// synthesis; `Executor` handles healthy tool-result continuation turns when split).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestratorRole {
    #[default]
    Planner,
    Executor,
}

#[derive(Debug, Error)]
pub enum DurableError {
    #[error("storage error: {0}")]
    Store(#[from] oka_store::StoreError),
    #[error("conversation not found: {0:?}")]
    ConversationNotFound(ConversationId),
    #[error("task not found: {0:?}")]
    TaskNotFound(TaskId),
    #[error("decision not found: {0}")]
    DecisionNotFound(DecisionId),
    #[error("entry not found: {0:?}")]
    EntryNotFound(EntryId),
    #[error("invalid transition: {0}")]
    InvalidTransition(&'static str),
    #[error("conversation busy")]
    ConversationBusy,
    #[error("duplicate idempotency key")]
    Duplicate,
    #[error("channel closed")]
    ChannelClosed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ReplayPolicy {
    /// Idempotent / read-only: automatically retried after a crash.
    Safe,
    /// Non-idempotent external side effect: past `IntentCommitted`, crash forces `NeedsReview`.
    UnsafeExternal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WaitPolicy {
    AllSettled,
    FailFast,
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum SignalKind {
    DecisionResolved = 1,
    SubmissionSettled = 2,
    Webhook = 3,
    Custom = 100,
}

impl SignalKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::DecisionResolved,
            2 => Self::SubmissionSettled,
            3 => Self::Webhook,
            _ => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SignalWaitKey {
    pub kind: SignalKind,
    pub key: ShortName,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SignalStatus {
    Delivered = 0,
    Consumed = 1,
    Expired = 2,
}

impl SignalStatus {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Delivered,
            1 => Self::Consumed,
            _ => Self::Expired,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SignalDeliveryResult {
    Delivered,
    Duplicate,
    Expired,
    Closed,
    NotFound,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ParkCondition {
    Signal {
        keys: SmallVec<[SignalWaitKey; 2]>,
        deadline_ms: Option<i64>,
    },
    Timer {
        until_ms: i64,
    },
    WaitTasks {
        /// When `owner_scoped` is true, wait checks `has_live_owned_child` in O(1)!
        owner_scoped: bool,
        on: Vec<TaskId>,
        policy: WaitPolicy,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum TaskKind {
    Generation = 1,
    Tool = 2,
    Compaction = 3,
    CodeMode = 4,
    Custom = 100,
}

impl TaskKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Generation,
            2 => Self::Tool,
            3 => Self::Compaction,
            4 => Self::CodeMode,
            _ => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum TaskStatus {
    Pending = 0,
    Running = 1,
    Waiting = 2,
    Sleeping = 3,
    Completing = 4,
    Terminal = 5,
}

impl TaskStatus {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Pending,
            1 => Self::Running,
            2 => Self::Waiting,
            3 => Self::Sleeping,
            4 => Self::Completing,
            _ => Self::Terminal,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FaultReason {
    RestartLimit,
    MaxRetries,
    MaxSteps,
    InvalidTransition,
    ExternalError,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum TaskOutcome {
    Completed { result_bytes: Bytes },
    Failed { error: ShortName },
    Aborted,
    Faulted { reason: FaultReason },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolSlot {
    pub task_id: TaskId,
    pub call_id: ShortName,
    pub name: ShortName,
    pub done: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum GenerationPhase {
    Prepare {
        attempt: u8,
        compact_wait: Option<TaskId>,
    },
    Requesting {
        attempt: u8,
        cutoff: EntryId,
        model: ModelKey,
    },
    RetryBackoff {
        attempt: u8,
        until_ms: i64,
        last_error: ShortName,
    },
    RunningTools {
        assistant: EntryId,
        /// Number of child tool tasks spawned under `owner_task_id`.
        /// Individual slots live in `tasks` indexed by `idx_tasks_owner`, keeping
        /// the parent's `state_blob` O(1) (~20 bytes) even at 4,000+ fan-out!
        child_count: u32,
    },
    AfterTools {
        assistant: EntryId,
        hook_tasks: SmallVec<[TaskId; 2]>,
    },
    YieldCheck {
        answer: EntryId,
        hook_tasks: SmallVec<[TaskId; 2]>,
    },
    AfterRun {
        answer: EntryId,
        hook_tasks: SmallVec<[TaskId; 2]>,
    },
    Parked {
        wait: ParkCondition,
        resume: Box<GenerationPhase>,
    },
    AwaitingDecision {
        decision_id: DecisionId,
        resume: Box<GenerationPhase>,
    },
    Completing {
        held_outcome: TaskOutcome,
    },
    Terminal(TaskOutcome),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ToolPhase {
    GateCheck {
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        replay: ReplayPolicy,
        taint_batch: bool,
        requires_approval: bool,
    },
    IntentCommitted {
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        args_hash: [u8; 32],
        replay: ReplayPolicy,
        taint_batch: bool,
    },
    Executing {
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        replay: ReplayPolicy,
    },
    Parked {
        wait: ParkCondition,
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        replay: ReplayPolicy,
        resume_to_intent: bool,
    },
    NeedsReview {
        decision_id: DecisionId,
        call_id: ShortName,
        name: ShortName,
        effect_key: ShortName,
        args_json: Bytes,
    },
    Completing {
        held_outcome: TaskOutcome,
    },
    Terminal(TaskOutcome),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CodeModePhase {
    Ready {
        script: Bytes,
        seed: u64,
        virtual_now_ms: i64,
    },
    Running {
        script: Bytes,
        seed: u64,
        virtual_now_ms: i64,
    },
    Parked {
        wait: ParkCondition,
        script: Bytes,
        seed: u64,
        virtual_now_ms: i64,
    },
    Completing {
        held_outcome: TaskOutcome,
    },
    Terminal(TaskOutcome),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum TaskPhase {
    Generation(GenerationPhase),
    Tool(ToolPhase),
    CodeMode(CodeModePhase),
    Compaction { done: bool, result: Option<TaskOutcome> },
    Custom { phase: ShortName, payload: Bytes, terminal: Option<TaskOutcome> },
}

impl TaskPhase {
    pub fn derived_status(&self) -> TaskStatus {
        match self {
            TaskPhase::Generation(g) => match g {
                GenerationPhase::Prepare { .. } => TaskStatus::Pending,
                GenerationPhase::Requesting { .. } => TaskStatus::Running,
                GenerationPhase::RetryBackoff { .. } => TaskStatus::Sleeping,
                GenerationPhase::RunningTools { .. }
                | GenerationPhase::AfterTools { .. }
                | GenerationPhase::YieldCheck { .. }
                | GenerationPhase::AfterRun { .. } => TaskStatus::Waiting,
                GenerationPhase::Parked { wait, .. } => match wait {
                    ParkCondition::WaitTasks { .. } => TaskStatus::Waiting,
                    _ => TaskStatus::Sleeping,
                },
                GenerationPhase::AwaitingDecision { .. } => TaskStatus::Sleeping,
                GenerationPhase::Completing { .. } => TaskStatus::Completing,
                GenerationPhase::Terminal(_) => TaskStatus::Terminal,
            },
            TaskPhase::Tool(t) => match t {
                ToolPhase::GateCheck { .. } => TaskStatus::Pending,
                ToolPhase::IntentCommitted { .. } => TaskStatus::Pending,
                ToolPhase::Executing { .. } => TaskStatus::Running,
                ToolPhase::Parked { wait, .. } => match wait {
                    ParkCondition::WaitTasks { .. } => TaskStatus::Waiting,
                    _ => TaskStatus::Sleeping,
                },
                ToolPhase::NeedsReview { .. } => TaskStatus::Sleeping,
                ToolPhase::Completing { .. } => TaskStatus::Completing,
                ToolPhase::Terminal(_) => TaskStatus::Terminal,
            },
            TaskPhase::CodeMode(c) => match c {
                CodeModePhase::Ready { .. } => TaskStatus::Pending,
                CodeModePhase::Running { .. } => TaskStatus::Running,
                CodeModePhase::Parked { wait, .. } => match wait {
                    ParkCondition::WaitTasks { .. } => TaskStatus::Waiting,
                    _ => TaskStatus::Sleeping,
                },
                CodeModePhase::Completing { .. } => TaskStatus::Completing,
                CodeModePhase::Terminal(_) => TaskStatus::Terminal,
            },
            TaskPhase::Compaction { done, .. } => {
                if *done { TaskStatus::Terminal } else { TaskStatus::Pending }
            }
            TaskPhase::Custom { terminal, .. } => {
                if terminal.is_some() { TaskStatus::Terminal } else { TaskStatus::Pending }
            }
        }
    }

    pub fn wake_at(&self) -> Option<i64> {
        match self {
            TaskPhase::Generation(GenerationPhase::RetryBackoff { until_ms, .. }) => Some(*until_ms),
            TaskPhase::Generation(GenerationPhase::Parked { wait, .. })
            | TaskPhase::Tool(ToolPhase::Parked { wait, .. })
            | TaskPhase::CodeMode(CodeModePhase::Parked { wait, .. }) => match wait {
                ParkCondition::Timer { until_ms } => Some(*until_ms),
                ParkCondition::Signal { deadline_ms, .. } => *deadline_ms,
                ParkCondition::WaitTasks { .. } => None,
            },
            _ => None,
        }
    }

    pub fn is_terminal(&self) -> bool {
        self.derived_status() == TaskStatus::Terminal
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskRecord {
    pub id: TaskId,
    pub conversation_id: ConversationId,
    pub owner_task_id: Option<TaskId>,
    pub kind: TaskKind,
    pub version: u32,
    pub background: bool,
    pub abort_requested: bool,
    pub status: TaskStatus,
    pub epoch: u64,
    pub wake_at: Option<i64>,
    pub restarts: u32,
    pub phase: TaskPhase,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
}

/// Legacy v1 envelope layout kept strictly for backward-compatible SQLite upgrades.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct ConversationAgentConfigV1 {
    pub model: ModelKey,
    pub system_prompt: String,
    pub tools_json: Bytes,
    pub restart_limit: u32,
    pub max_retries: u8,
    #[serde(default = "default_max_steps")]
    pub max_steps: u32,
    #[serde(default)]
    pub after_run_hooks: SmallVec<[ShortName; 2]>,
}

impl From<ConversationAgentConfigV1> for ConversationAgentConfig {
    fn from(v1: ConversationAgentConfigV1) -> Self {
        Self {
            model: v1.model,
            system_prompt: v1.system_prompt,
            tools_json: v1.tools_json,
            restart_limit: v1.restart_limit,
            max_retries: v1.max_retries,
            max_steps: v1.max_steps,
            after_run_hooks: v1.after_run_hooks,
            thinking_level: ThinkingLevel::High,
            web_search_native: false,
            provider_base_url: None,
            executor_model: None,
            executor_base_url: None,
            executor_tools_json: Bytes::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationAgentConfig {
    pub model: ModelKey,
    pub system_prompt: String,
    pub tools_json: Bytes,
    pub restart_limit: u32,
    pub max_retries: u8,
    #[serde(default = "default_max_steps")]
    pub max_steps: u32,
    /// Optional `afterRun` hook names executed as durable child tasks before a
    /// generation finalizes (aligned with `pi-durable` `afterRun` hook chain).
    #[serde(default)]
    pub after_run_hooks: SmallVec<[ShortName; 2]>,
    /// Reasoning / thinking effort level forwarded onto wire requests (default `High`).
    #[serde(default = "default_thinking_high")]
    pub thinking_level: ThinkingLevel,
    /// Whether provider-native server web search is enabled for this conversation.
    #[serde(default)]
    pub web_search_native: bool,
    /// Optional planner base URL used for exact vendor detection (`ProviderVendor::detect`).
    #[serde(default)]
    pub provider_base_url: Option<String>,
    /// Optional split Orchestrator executor model (defaults to `None`, meaning same as `model`).
    #[serde(default)]
    pub executor_model: Option<ModelKey>,
    /// Optional executor base URL for vendor detection when `executor_model` differs.
    #[serde(default)]
    pub executor_base_url: Option<String>,
    /// Optional executor tool schemas (falls back to `tools_json` when empty).
    #[serde(default)]
    pub executor_tools_json: Bytes,
}

impl Default for ConversationAgentConfig {
    fn default() -> Self {
        Self {
            model: ModelKey::faux(),
            system_prompt: String::new(),
            tools_json: Bytes::new(),
            restart_limit: DEFAULT_RESTART_LIMIT,
            max_retries: 2,
            max_steps: DEFAULT_MAX_STEPS,
            after_run_hooks: SmallVec::new(),
            thinking_level: ThinkingLevel::High,
            web_search_native: false,
            provider_base_url: None,
            executor_model: None,
            executor_base_url: None,
            executor_tools_json: Bytes::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationRecord {
    pub id: ConversationId,
    pub parent_id: Option<ConversationId>,
    pub fork_entry_id: Option<EntryId>,
    pub owner_task_id: Option<TaskId>,
    pub provider_session_uuid: [u8; 16],
    pub agent: ConversationAgentConfig,
    pub active_head_entry_id: Option<EntryId>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum EntryKind {
    User = 1,
    Assistant = 2,
    ToolResult = 3,
    System = 4,
    Reset = 5,
    Compaction = 6,
    Custom = 100,
}

impl EntryKind {
    pub fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::User,
            2 => Self::Assistant,
            3 => Self::ToolResult,
            4 => Self::System,
            5 => Self::Reset,
            6 => Self::Compaction,
            _ => Self::Custom,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryRecord {
    pub id: EntryId,
    pub conversation_id: ConversationId,
    pub seq: Seq,
    pub kind: EntryKind,
    pub token_est: u32,
    pub by_task_id: Option<TaskId>,
    pub canonical: CanonicalEntry,
    pub created_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[repr(u8)]
pub enum DurableDocScope {
    Workspace = 1,
    Conversation = 2,
    Task = 3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum DecisionStatusCode {
    Pending = 0,
    Resolved = 1,
    Expired = 2,
}

impl DecisionStatusCode {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Pending,
            1 => Self::Resolved,
            _ => Self::Expired,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum NeedsReviewResolution {
    Completed,
    Failed,
    NotExecuted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DecisionAnswer {
    pub option_id: Option<ShortName>,
    pub custom_text: Option<String>,
    pub skip: bool,
    pub review: Option<NeedsReviewResolution>,
    pub verified_result: Option<Bytes>,
}

impl DecisionAnswer {
    pub fn approve() -> Self {
        Self {
            option_id: Some(ShortName::const_new("approve")),
            custom_text: None,
            skip: false,
            review: None,
            verified_result: None,
        }
    }

    pub fn deny() -> Self {
        Self {
            option_id: Some(ShortName::const_new("deny")),
            custom_text: None,
            skip: false,
            review: None,
            verified_result: None,
        }
    }

    pub fn review_completed(result: impl Into<Bytes>) -> Self {
        Self {
            option_id: Some(ShortName::const_new("completed")),
            custom_text: None,
            skip: false,
            review: Some(NeedsReviewResolution::Completed),
            verified_result: Some(result.into()),
        }
    }

    pub fn review_not_executed() -> Self {
        Self {
            option_id: Some(ShortName::const_new("not_executed")),
            custom_text: None,
            skip: false,
            review: Some(NeedsReviewResolution::NotExecuted),
            verified_result: None,
        }
    }

    pub fn continue_truncated() -> Self {
        Self {
            option_id: Some(ShortName::const_new("continue")),
            custom_text: None,
            skip: false,
            review: None,
            verified_result: None,
        }
    }

    pub fn regenerate_truncated() -> Self {
        Self {
            option_id: Some(ShortName::const_new("regenerate")),
            custom_text: None,
            skip: false,
            review: None,
            verified_result: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DecisionRecord {
    pub id: DecisionId,
    pub task_id: Option<TaskId>,
    pub kind: DecisionKind,
    pub status: DecisionStatusCode,
    pub signal_key: ShortName,
    pub title: String,
    pub body: String,
    pub resolution: Option<DecisionAnswer>,
    pub created_at: i64,
    pub expires_at: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[repr(u8)]
pub enum InboxPriority {
    Interrupt = 0,
    Steer = 1,
    FollowUp = 2,
}

impl InboxPriority {
    pub fn from_u8(v: u8) -> Self {
        match v {
            0 => Self::Interrupt,
            1 => Self::Steer,
            _ => Self::FollowUp,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxRecord {
    pub id: u64,
    pub conversation_id: ConversationId,
    pub task_id: Option<TaskId>,
    pub priority: InboxPriority,
    pub idempotency_key: Option<String>,
    pub keep_on_abort: bool,
    pub content: Bytes,
    pub consumed_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoEntry {
    pub task_id: TaskId,
    pub memo_key: ShortName,
    pub child_task_id: Option<TaskId>,
    pub result_blob: Option<Bytes>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoReplayEntry {
    pub memo_key: ShortName,
    pub result: Bytes,
}

#[derive(Debug, Clone)]
pub struct SubmitDraft {
    pub conversation_id: ConversationId,
    pub content: Bytes,
    pub idempotency_key: Option<String>,
    pub priority: InboxPriority,
    pub keep_on_abort: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SubmitResult {
    Started { task_id: TaskId, entry_id: EntryId, epoch: u64 },
    Queued { inbox_id: u64 },
    Duplicate { task_id: Option<TaskId>, inbox_id: Option<u64> },
}

#[derive(Debug, Clone)]
pub struct PendingToolDispatch {
    pub task_id: TaskId,
    pub epoch: u64,
    pub call_id: ShortName,
    pub name: ShortName,
    pub args_json: Bytes,
    pub replay: ReplayPolicy,
}

#[derive(Debug, Clone)]
pub enum EngineAction {
    CallLlm {
        conversation_id: ConversationId,
        task_id: TaskId,
        epoch: u64,
        model: ModelKey,
        cutoff: EntryId,
        force_final_answer: bool,
    },
    ExecuteTool(PendingToolDispatch),
    RunCodeMode {
        conversation_id: ConversationId,
        task_id: TaskId,
        epoch: u64,
        script: Bytes,
        seed: u64,
        virtual_now_ms: i64,
        replay_journal: Vec<MemoReplayEntry>,
    },
    EmitEvent {
        event_type: &'static str,
        payload_json: Bytes,
    },
}

#[derive(Debug, Clone)]
pub enum ToolCompletion {
    Finished { output: Bytes, is_error: bool },
    Park { wait: ParkCondition },
    Failed { error: ShortName },
    Crashed,
}

#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum LlmCompletion {
    Response(ProviderResponse),
    Failed(ShortName),
    Crashed,
}

#[derive(Debug, Clone)]
pub enum CodeModeCompletion {
    Finished { output: Bytes, is_error: bool },
    SuspendOnChildren { wait_on: Vec<TaskId> },
    Failed { error: ShortName },
}

pub fn decision_kind_to_u8(k: DecisionKind) -> u8 {
    match k {
        DecisionKind::Approval => 1,
        DecisionKind::AskUser => 2,
        DecisionKind::Disambiguation => 3,
        DecisionKind::NeedsReview => 4,
        DecisionKind::QrTakeover => 5,
    }
}

pub fn decision_kind_from_u8(v: u8) -> DecisionKind {
    match v {
        1 => DecisionKind::Approval,
        2 => DecisionKind::AskUser,
        3 => DecisionKind::Disambiguation,
        4 => DecisionKind::NeedsReview,
        _ => DecisionKind::QrTakeover,
    }
}

/// Single point-in-time snapshot or incremental delta in a `DurableDoc` chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DurableDocEntry {
    pub version: u32,
    pub seq: Seq,
    pub is_snapshot: bool,
    pub payload: Bytes,
}

/// Rewindable `DurableDoc` state reconstructed as of a target `Seq`:
/// latest snapshot at or before `as_of` plus all ordered deltas after that snapshot up to `as_of`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DurableDocChain {
    pub base: Option<DurableDocEntry>,
    pub deltas: Vec<DurableDocEntry>,
}

impl DurableDocChain {
    /// Returns the latest sequence number present in this chain.
    pub fn latest_seq(&self) -> Option<Seq> {
        self.deltas
            .last()
            .map(|d| d.seq)
            .or_else(|| self.base.as_ref().map(|b| b.seq))
    }

    /// Deterministically folds `(base, deltas)` into a materialized state using `apply`.
    pub fn replay<S, F>(&self, mut state: S, mut apply: F) -> S
    where
        F: FnMut(&mut S, &DurableDocEntry),
    {
        if let Some(base) = &self.base {
            apply(&mut state, base);
        }
        for delta in &self.deltas {
            apply(&mut state, delta);
        }
        state
    }
}
