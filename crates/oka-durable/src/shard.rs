use std::{
    cmp::Reverse,
    collections::BinaryHeap,
    hash::{Hash, Hasher},
    path::PathBuf,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender};
use oka_ai::{
    CanonicalBlock, CanonicalEntry, CanonicalRole, ModelKey, PreparedWireRequest, ProviderApi,
    ProviderVendor, WirePrefixCache, WireRequestOptions,
};
use oka_store::{
    format_sse_frame, ConversationId, DbConfig, DecisionId, EventRingHub, TaskId, WorkspaceDb,
    WorkspaceId,
};
use rustc_hash::{FxHashMap, FxHashSet};
use smallvec::SmallVec;
use tokio::sync::oneshot;

use crate::{
    engine::DurableEngine,
    tx::{DurableTx, SqliteDurableTx},
    types::{
        CodeModeCompletion, ConversationAgentConfig, DecisionAnswer, DurableDocScope, DurableError,
        EngineAction, LlmCompletion, OrchestratorRole, PendingToolDispatch, ReplayPolicy,
        SignalDeliveryResult, SubmitDraft, SubmitResult, ToolCompletion,
    },
};

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Debug, Clone)]
pub struct ShardConfig {
    pub shard_count: usize,
    pub data_dir: PathBuf,
    pub strict_sync: bool,
    pub max_batch: usize,
    /// Optional simulated storage flush delay for `bench_group_commit` matrix (0/1/4/20ms).
    pub simulated_flush_delay: Duration,
    /// Aggressive idle eviction: drop SQLite connection & WirePrefixCache immediately
    /// when a workspace has 0 active in-flight effects and 0 queued commands.
    pub evict_immediately_when_idle: bool,
}

impl ShardConfig {
    pub fn local(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            shard_count: 1,
            data_dir: data_dir.into(),
            strict_sync: false,
            max_batch: 256,
            simulated_flush_delay: Duration::ZERO,
            evict_immediately_when_idle: true,
        }
    }

    pub fn server(data_dir: impl Into<PathBuf>) -> Self {
        let cpus = thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2);
        Self {
            shard_count: cpus.min(4).max(1),
            data_dir: data_dir.into(),
            strict_sync: false,
            max_batch: 256,
            simulated_flush_delay: Duration::ZERO,
            evict_immediately_when_idle: true,
        }
    }
}

pub type ShardTxCallback = Box<
    dyn FnOnce(
            &rusqlite::Transaction<'_>,
            &mut oka_store::DbCounters,
            &mut SmallVec<[EngineAction; 16]>,
        ) -> Result<(), oka_store::StoreError>
        + Send,
>;

pub enum TxReply {
    Async(oneshot::Sender<Result<(), oka_store::StoreError>>),
    Blocking(crossbeam_channel::Sender<Result<(), oka_store::StoreError>>),
}

impl TxReply {
    fn send(self, res: Result<(), oka_store::StoreError>) {
        match self {
            TxReply::Async(tx) => {
                let _ = tx.send(res);
            }
            TxReply::Blocking(tx) => {
                let _ = tx.send(res);
            }
        }
    }
}

pub enum CoreCommand {
    EnsureConversation {
        ws: WorkspaceId,
        agent: ConversationAgentConfig,
        reply: oneshot::Sender<Result<ConversationId, DurableError>>,
    },
    UpdateConversationAgent {
        ws: WorkspaceId,
        conv_id: ConversationId,
        agent: ConversationAgentConfig,
        reply: oneshot::Sender<Result<(), DurableError>>,
    },
    SubmitInput {
        ws: WorkspaceId,
        draft: SubmitDraft,
        reply: oneshot::Sender<Result<SubmitResult, DurableError>>,
    },
    ResolveDecision {
        ws: WorkspaceId,
        decision_id: DecisionId,
        answer: DecisionAnswer,
        reply: oneshot::Sender<Result<SignalDeliveryResult, DurableError>>,
    },
    StreamDelta {
        ws: WorkspaceId,
        task_id: TaskId,
        attempt: u8,
        delta: Bytes,
    },
    LlmDone {
        ws: WorkspaceId,
        task_id: TaskId,
        epoch: u64,
        completion: LlmCompletion,
    },
    LlmDoneAck {
        ws: WorkspaceId,
        task_id: TaskId,
        epoch: u64,
        completion: LlmCompletion,
        reply: oneshot::Sender<Result<(), DurableError>>,
    },
    ToolDone {
        ws: WorkspaceId,
        task_id: TaskId,
        epoch: u64,
        completion: ToolCompletion,
    },
    CodeModeDone {
        ws: WorkspaceId,
        task_id: TaskId,
        epoch: u64,
        completion: CodeModeCompletion,
    },
    AbortConversation {
        ws: WorkspaceId,
        conv_id: ConversationId,
        reply: oneshot::Sender<Result<usize, DurableError>>,
    },
    /// Runs an arbitrary synchronous closure inside the workspace's single-writer
    /// SQLite transaction protected by a nested `SAVEPOINT`, enabling cross-entity
    /// atomicity across `oka-durable`, `oka-governor`, schedules, watchers, and `event_log`.
    RunCustomTx {
        ws: WorkspaceId,
        op: ShardTxCallback,
        reply: TxReply,
    },
    Tick {
        now_ms: i64,
    },
    /// Drops idle workspaces from shard memory immediately (benchmark/test hook).
    FlushAndEvictIdle {
        reply: oneshot::Sender<usize>,
    },
    Shutdown,
}

#[derive(Debug, Clone)]
pub enum EffectJob {
    CallLlm {
        ws: WorkspaceId,
        conversation_id: ConversationId,
        task_id: TaskId,
        epoch: u64,
        model: ModelKey,
        role: OrchestratorRole,
        wire_request: Option<Box<PreparedWireRequest>>,
    },
    ExecuteTool {
        ws: WorkspaceId,
        dispatch: PendingToolDispatch,
    },
    RunCodeMode {
        ws: WorkspaceId,
        conversation_id: ConversationId,
        task_id: TaskId,
        epoch: u64,
        script: Bytes,
        seed: u64,
        virtual_now_ms: i64,
    },
}

#[derive(Debug, Default)]
pub struct ShardStats {
    pub total_commits: AtomicU64,
    pub total_commands: AtomicU64,
    pub total_ticks: AtomicU64,
    pub wake_heap_pushes: AtomicU64,
}

pub const DRAFT_PERSIST_WITHIN_MS: i64 = 1000;
pub const DRAFT_FLUSH_BYTES_THRESHOLD: usize = 4096;

struct DraftState {
    attempt: u8,
    content: Vec<u8>,
    flushed_offset: usize,
    dirty_bytes: usize,
    last_flush_ms: i64,
}

#[derive(Default)]
struct DraftBuffer {
    tasks: FxHashMap<TaskId, DraftState>,
}

impl DraftBuffer {
    fn append(&mut self, task_id: TaskId, attempt: u8, delta: &[u8], now_ms: i64) -> bool {
        let state = self.tasks.entry(task_id).or_insert_with(|| DraftState {
            attempt,
            content: Vec::with_capacity(delta.len().max(256)),
            flushed_offset: 0,
            dirty_bytes: 0,
            last_flush_ms: now_ms,
        });
        if state.attempt != attempt {
            state.attempt = attempt;
            state.content.clear();
            state.flushed_offset = 0;
            state.dirty_bytes = 0;
            state.last_flush_ms = now_ms;
        }
        state.content.extend_from_slice(delta);
        state.dirty_bytes += delta.len();
        state.dirty_bytes >= DRAFT_FLUSH_BYTES_THRESHOLD
            || now_ms.saturating_sub(state.last_flush_ms) >= DRAFT_PERSIST_WITHIN_MS
    }

    fn flush_task(&mut self, dtx: &mut SqliteDurableTx<'_>, task_id: TaskId, now_ms: i64) -> bool {
        let Some(state) = self.tasks.get_mut(&task_id) else {
            return false;
        };
        if state.dirty_bytes == 0 {
            return false;
        }
        let Ok(seq) = dtx.alloc_seq() else {
            return false;
        };
        let write_res = if state.flushed_offset == 0 {
            dtx.clear_doc_deltas(DurableDocScope::Task, task_id.0, "pi.draft")
                .and_then(|_| {
                    dtx.put_doc(
                        DurableDocScope::Task,
                        task_id.0,
                        "pi.draft",
                        state.attempt as u32,
                        seq,
                        &state.content,
                    )
                })
        } else {
            dtx.append_doc_delta(
                DurableDocScope::Task,
                task_id.0,
                "pi.draft",
                state.attempt as u32,
                seq,
                &state.content[state.flushed_offset..],
            )
        };
        if write_res.is_ok() {
            state.flushed_offset = state.content.len();
            state.dirty_bytes = 0;
            state.last_flush_ms = now_ms;
            true
        } else {
            false
        }
    }

    fn flush_all_dirty(&mut self, dtx: &mut SqliteDurableTx<'_>, now_ms: i64) {
        let keys: SmallVec<[TaskId; 8]> = self
            .tasks
            .iter()
            .filter(|(_, s)| s.dirty_bytes > 0)
            .map(|(&k, _)| k)
            .collect();
        for tid in keys {
            self.flush_task(dtx, tid, now_ms);
        }
    }

    fn remove(&mut self, task_id: TaskId) {
        self.tasks.remove(&task_id);
    }

    fn contains(&self, task_id: TaskId) -> bool {
        self.tasks.contains_key(&task_id)
    }

    fn has_dirty(&self) -> bool {
        self.tasks.values().any(|s| s.dirty_bytes > 0)
    }
}

/// Selects active Orchestrator target (`Planner` vs `Executor`).
/// Default single-model mode always returns `Planner`. When split, healthy
/// `ToolResult` continuations route to `Executor`, while user turns, tool errors,
/// and `force_final_answer` synthesis return to `Planner`.
pub fn select_orchestrator_target<'a>(
    agent: &'a ConversationAgentConfig,
    canonical: &[CanonicalEntry],
    force_final_answer: bool,
) -> (OrchestratorRole, &'a ModelKey, Option<&'a str>, &'a [u8]) {
    if let Some(exec) = agent.executor_model.as_ref().filter(|e| *e != &agent.model) {
        let healthy_tool_cont = !force_final_answer
            && canonical.last().is_some_and(|last| {
                last.role == CanonicalRole::ToolResult
                    && !last.blocks.iter().any(|b| {
                        matches!(b, CanonicalBlock::ToolResult { is_error: true, .. })
                    })
            });
        if healthy_tool_cont {
            let tools = if agent.executor_tools_json.is_empty() {
                agent.tools_json.as_ref()
            } else {
                agent.executor_tools_json.as_ref()
            };
            return (
                OrchestratorRole::Executor,
                exec,
                agent.executor_base_url.as_deref(),
                tools,
            );
        }
    }
    (
        OrchestratorRole::Planner,
        &agent.model,
        agent.provider_base_url.as_deref(),
        agent.tools_json.as_ref(),
    )
}

/// Assembles a zero-copy `PreparedWireRequest` via `WirePrefixCache` for non-faux providers.
pub fn assemble_llm_wire(
    cache: &mut WirePrefixCache,
    dtx: &impl DurableTx,
    conv_id: ConversationId,
) -> Result<Option<PreparedWireRequest>, DurableError> {
    Ok(assemble_llm_wire_with_options(cache, dtx, conv_id, false)?.map(|(w, _, _)| w))
}

/// Assembles a zero-copy `PreparedWireRequest` via `WirePrefixCache` with Orchestrator
/// role selection, configured `thinking_level` (default `High`), vendor detection,
/// native web search, and optional `force_final_answer` synthesis enforcement.
pub fn assemble_llm_wire_with_options(
    cache: &mut WirePrefixCache,
    dtx: &impl DurableTx,
    conv_id: ConversationId,
    force_final_answer: bool,
) -> Result<Option<(PreparedWireRequest, ModelKey, OrchestratorRole)>, DurableError> {
    let Some(conv) = dtx.get_conversation(conv_id)? else {
        return Ok(None);
    };
    let entries = DurableEngine::load_conversation_context_coalesced(dtx, conv_id)?;
    let canonical: Vec<_> = entries.into_iter().map(|e| e.canonical).collect();
    let (role, active_model, active_base_url, tools) =
        select_orchestrator_target(&conv.agent, &canonical, force_final_answer);
    if active_model.api == ProviderApi::Faux {
        return Ok(None);
    }
    let vendor = ProviderVendor::detect(
        active_model.api,
        active_model.provider.as_str(),
        active_base_url.unwrap_or(""),
        active_model.model_id.as_str(),
    );
    let tail_reminder = force_final_answer.then_some(
        "Tool loop limit reached. Do NOT call any more tools; provide your final answer immediately using the tool results already in this conversation.",
    );
    let opts = WireRequestOptions {
        thinking: Some(conv.agent.thinking_level),
        vendor: Some(vendor),
        native_web_search: conv.agent.web_search_native,
        tool_choice_none: force_final_answer,
        ..WireRequestOptions::default()
    };
    let wire = cache.assemble_request_with_options(
        conv_id,
        active_model.api,
        active_model.model_id.as_str(),
        &conv.agent.system_prompt,
        tools,
        &canonical,
        tail_reminder,
        opts,
    );
    Ok(Some((wire, active_model.clone(), role)))
}

struct LoadedWorkspace {
    db: WorkspaceDb,
    wire_cache: WirePrefixCache,
    drafts: DraftBuffer,
    in_flight_effects: usize,
    next_wake_at: Option<i64>,
}

enum PendingReply {
    Conv(oneshot::Sender<Result<ConversationId, DurableError>>, Result<ConversationId, DurableError>),
    Unit(oneshot::Sender<Result<(), DurableError>>, Result<(), DurableError>),
    Submit(oneshot::Sender<Result<SubmitResult, DurableError>>, Result<SubmitResult, DurableError>),
    Decision(oneshot::Sender<Result<SignalDeliveryResult, DurableError>>, Result<SignalDeliveryResult, DurableError>),
    Abort(oneshot::Sender<Result<usize, DurableError>>, Result<usize, DurableError>),
    CustomTx(TxReply, Result<(), oka_store::StoreError>),
}

impl PendingReply {
    fn send(self) {
        match self {
            PendingReply::Conv(tx, v) => { let _ = tx.send(v); }
            PendingReply::Unit(tx, v) => { let _ = tx.send(v); }
            PendingReply::Submit(tx, v) => { let _ = tx.send(v); }
            PendingReply::Decision(tx, v) => { let _ = tx.send(v); }
            PendingReply::Abort(tx, v) => { let _ = tx.send(v); }
            PendingReply::CustomTx(tx, v) => { tx.send(v); }
        }
    }
}

/// Fixed pool of synchronous single-writer OS threads performing automatic Group Commit.
pub struct CoreShardPool {
    shards: Vec<Sender<CoreCommand>>,
    handles: Vec<thread::JoinHandle<()>>,
    pub stats: Arc<ShardStats>,
    pub hub: Arc<EventRingHub>,
}

impl CoreShardPool {
    pub fn start(
        cfg: ShardConfig,
        effect_tx: flume::Sender<EffectJob>,
        hub: Arc<EventRingHub>,
        tool_policy: Arc<dyn Fn(&str) -> (ReplayPolicy, bool) + Send + Sync>,
    ) -> Self {
        let count = cfg.shard_count.max(1);
        let stats = Arc::new(ShardStats::default());
        let mut shards = Vec::with_capacity(count);
        let mut handles = Vec::with_capacity(count);

        for idx in 0..count {
            let (tx, rx) = crossbeam_channel::unbounded::<CoreCommand>();
            let scfg = cfg.clone();
            let eff_tx = effect_tx.clone();
            let hub_c = Arc::clone(&hub);
            let stats_c = Arc::clone(&stats);
            let pol_c = Arc::clone(&tool_policy);
            let handle = thread::Builder::new()
                .name(format!("oka-core-{idx}"))
                .spawn(move || run_shard_loop(rx, scfg, eff_tx, hub_c, stats_c, pol_c))
                .expect("spawn core shard thread");
            shards.push(tx);
            handles.push(handle);
        }

        Self {
            shards,
            handles,
            stats,
            hub,
        }
    }

    #[inline]
    pub fn shard_for(&self, ws: WorkspaceId) -> &Sender<CoreCommand> {
        let mut h = rustc_hash::FxHasher::default();
        ws.hash(&mut h);
        let idx = (h.finish() as usize) % self.shards.len();
        &self.shards[idx]
    }

    pub fn send(&self, ws: WorkspaceId, cmd: CoreCommand) -> Result<(), DurableError> {
        self.shard_for(ws)
            .send(cmd)
            .map_err(|_| DurableError::ChannelClosed)
    }

    pub async fn ensure_conversation(
        &self,
        ws: WorkspaceId,
        agent: ConversationAgentConfig,
    ) -> Result<ConversationId, DurableError> {
        let (tx, rx) = oneshot::channel();
        self.send(ws, CoreCommand::EnsureConversation { ws, agent, reply: tx })?;
        rx.await.map_err(|_| DurableError::ChannelClosed)?
    }

    pub async fn update_conversation_agent(
        &self,
        ws: WorkspaceId,
        conv_id: ConversationId,
        agent: ConversationAgentConfig,
    ) -> Result<(), DurableError> {
        let (tx, rx) = oneshot::channel();
        self.send(
            ws,
            CoreCommand::UpdateConversationAgent {
                ws,
                conv_id,
                agent,
                reply: tx,
            },
        )?;
        rx.await.map_err(|_| DurableError::ChannelClosed)?
    }

    pub async fn submit_input(
        &self,
        ws: WorkspaceId,
        draft: SubmitDraft,
    ) -> Result<SubmitResult, DurableError> {
        let (tx, rx) = oneshot::channel();
        self.send(ws, CoreCommand::SubmitInput { ws, draft, reply: tx })?;
        rx.await.map_err(|_| DurableError::ChannelClosed)?
    }

    pub async fn resolve_decision(
        &self,
        ws: WorkspaceId,
        decision_id: DecisionId,
        answer: DecisionAnswer,
    ) -> Result<SignalDeliveryResult, DurableError> {
        let (tx, rx) = oneshot::channel();
        self.send(
            ws,
            CoreCommand::ResolveDecision {
                ws,
                decision_id,
                answer,
                reply: tx,
            },
        )?;
        rx.await.map_err(|_| DurableError::ChannelClosed)?
    }

    pub async fn complete_llm_and_wait(
        &self,
        ws: WorkspaceId,
        task_id: TaskId,
        epoch: u64,
        completion: LlmCompletion,
    ) -> Result<(), DurableError> {
        let (tx, rx) = oneshot::channel();
        self.send(
            ws,
            CoreCommand::LlmDoneAck {
                ws,
                task_id,
                epoch,
                completion,
                reply: tx,
            },
        )?;
        rx.await.map_err(|_| DurableError::ChannelClosed)?
    }

    pub async fn run_in_tx<F, R>(&self, ws: WorkspaceId, f: F) -> Result<R, oka_store::StoreError>
    where
        F: FnOnce(
                &rusqlite::Transaction<'_>,
                &mut oka_store::DbCounters,
                &mut SmallVec<[EngineAction; 16]>,
            ) -> Result<R, oka_store::StoreError>
            + Send
            + 'static,
        R: Send + 'static,
    {
        let slot: Arc<std::sync::Mutex<Option<R>>> = Arc::new(std::sync::Mutex::new(None));
        let slot_w = Arc::clone(&slot);
        let (tx, rx) = oneshot::channel();
        self.send(
            ws,
            CoreCommand::RunCustomTx {
                ws,
                op: Box::new(move |sql_tx, counters, actions| {
                    let val = f(sql_tx, counters, actions)?;
                    *slot_w.lock().expect("tx result lock") = Some(val);
                    Ok(())
                }),
                reply: TxReply::Async(tx),
            },
        )
        .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
        rx.await
            .map_err(|_| oka_store::StoreError::Conflict("shard channel closed".into()))??;
        slot.lock()
            .expect("tx result lock")
            .take()
            .ok_or_else(|| oka_store::StoreError::Conflict("missing tx result".into()))
    }

    pub fn run_in_tx_blocking<F, R>(&self, ws: WorkspaceId, f: F) -> Result<R, oka_store::StoreError>
    where
        F: FnOnce(
                &rusqlite::Transaction<'_>,
                &mut oka_store::DbCounters,
                &mut SmallVec<[EngineAction; 16]>,
            ) -> Result<R, oka_store::StoreError>
            + Send
            + 'static,
        R: Send + 'static,
    {
        let slot: Arc<std::sync::Mutex<Option<R>>> = Arc::new(std::sync::Mutex::new(None));
        let slot_w = Arc::clone(&slot);
        let (tx, rx) = crossbeam_channel::bounded(1);
        self.send(
            ws,
            CoreCommand::RunCustomTx {
                ws,
                op: Box::new(move |sql_tx, counters, actions| {
                    let val = f(sql_tx, counters, actions)?;
                    *slot_w.lock().expect("tx result lock") = Some(val);
                    Ok(())
                }),
                reply: TxReply::Blocking(tx),
            },
        )
        .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?;
        rx.recv()
            .map_err(|_| oka_store::StoreError::Conflict("shard channel closed".into()))??;
        slot.lock()
            .expect("tx result lock")
            .take()
            .ok_or_else(|| oka_store::StoreError::Conflict("missing tx result".into()))
    }

    pub async fn flush_and_evict_idle(&self) -> usize {
        let mut total = 0;
        for s in &self.shards {
            let (tx, rx) = oneshot::channel();
            if s.send(CoreCommand::FlushAndEvictIdle { reply: tx }).is_ok() {
                if let Ok(n) = rx.await {
                    total += n;
                }
            }
        }
        total
    }

    pub fn shutdown(mut self) {
        for s in &self.shards {
            let _ = s.send(CoreCommand::Shutdown);
        }
        for h in self.handles.drain(..) {
            let _ = h.join();
        }
    }
}

fn ws_id_of(cmd: &CoreCommand) -> Option<WorkspaceId> {
    match cmd {
        CoreCommand::EnsureConversation { ws, .. }
        | CoreCommand::UpdateConversationAgent { ws, .. }
        | CoreCommand::SubmitInput { ws, .. }
        | CoreCommand::ResolveDecision { ws, .. }
        | CoreCommand::StreamDelta { ws, .. }
        | CoreCommand::LlmDone { ws, .. }
        | CoreCommand::LlmDoneAck { ws, .. }
        | CoreCommand::ToolDone { ws, .. }
        | CoreCommand::CodeModeDone { ws, .. }
        | CoreCommand::AbortConversation { ws, .. }
        | CoreCommand::RunCustomTx { ws, .. } => Some(*ws),
        CoreCommand::Tick { .. } | CoreCommand::FlushAndEvictIdle { .. } | CoreCommand::Shutdown => None,
    }
}

#[allow(clippy::too_many_arguments)]
fn apply_llm_done(
    dtx: &mut SqliteDurableTx<'_>,
    drafts: &mut DraftBuffer,
    task_id: TaskId,
    epoch: u64,
    completion: LlmCompletion,
    has_stream_delta: bool,
    ts: i64,
    tool_policy: &(dyn Fn(&str) -> (ReplayPolicy, bool) + Send + Sync),
    completed_effects: &mut usize,
    wake_dirty: &mut bool,
    llm_done_tasks: &mut SmallVec<[TaskId; 8]>,
    actions: &mut SmallVec<[EngineAction; 16]>,
) -> Result<(), DurableError> {
    *completed_effects += 1;
    let is_ok = matches!(completion, LlmCompletion::Response(_));
    if !is_ok {
        *wake_dirty = true;
    }
    if has_stream_delta || drafts.has_dirty() || drafts.contains(task_id) {
        llm_done_tasks.push(task_id);
        if !is_ok {
            drafts.flush_task(dtx, task_id, ts);
        }
    }
    DurableEngine::on_llm_completed(
        dtx,
        task_id,
        epoch,
        completion,
        tool_policy,
        ts,
        actions,
    )
}

fn dispatch_engine_actions(
    ws_id: WorkspaceId,
    actions: SmallVec<[EngineAction; 16]>,
    prepared_wires: &mut SmallVec<[(TaskId, Box<PreparedWireRequest>, ModelKey, OrchestratorRole); 8]>,
    entry: &mut LoadedWorkspace,
    effect_tx: &flume::Sender<EffectJob>,
    hub: &EventRingHub,
) {
    for act in actions {
        match act {
            EngineAction::CallLlm {
                conversation_id,
                task_id,
                epoch,
                model,
                ..
            } => {
                entry.in_flight_effects += 1;
                let (wire_request, active_model, role) = prepared_wires
                    .iter()
                    .position(|(t, _, _, _)| *t == task_id)
                    .map(|i| {
                        let (_, w, m, r) = prepared_wires.swap_remove(i);
                        (Some(w), m, r)
                    })
                    .unwrap_or((None, model, OrchestratorRole::Planner));
                let _ = effect_tx.send(EffectJob::CallLlm {
                    ws: ws_id,
                    conversation_id,
                    task_id,
                    epoch,
                    model: active_model,
                    role,
                    wire_request,
                });
            }
            EngineAction::ExecuteTool(dispatch) => {
                entry.in_flight_effects += 1;
                let _ = effect_tx.send(EffectJob::ExecuteTool {
                    ws: ws_id,
                    dispatch,
                });
            }
            EngineAction::RunCodeMode {
                conversation_id,
                task_id,
                epoch,
                script,
                seed,
                virtual_now_ms,
                ..
            } => {
                entry.in_flight_effects += 1;
                let _ = effect_tx.send(EffectJob::RunCodeMode {
                    ws: ws_id,
                    conversation_id,
                    task_id,
                    epoch,
                    script,
                    seed,
                    virtual_now_ms,
                });
            }
            EngineAction::EmitEvent {
                event_type,
                payload_json,
            } => {
                if let Some(r) = hub.get(ws_id) {
                    let next = r.latest_seq() + 1;
                    r.publish(next, format_sse_frame(event_type, next, &payload_json));
                }
            }
        }
    }
}

fn run_shard_loop(
    rx: Receiver<CoreCommand>,
    cfg: ShardConfig,
    effect_tx: flume::Sender<EffectJob>,
    hub: Arc<EventRingHub>,
    stats: Arc<ShardStats>,
    tool_policy: Arc<dyn Fn(&str) -> (ReplayPolicy, bool) + Send + Sync>,
) {
    let mut loaded: FxHashMap<WorkspaceId, LoadedWorkspace> = FxHashMap::default();
    let mut wake_heap: BinaryHeap<Reverse<(i64, WorkspaceId)>> = BinaryHeap::new();
    // Outer map persists across workspace evictions so repeated evict/reload cycles
    // never push duplicate wake_heap entries or trigger empty `tick()` commits.
    let mut scheduled_wakes: FxHashMap<WorkspaceId, i64> = FxHashMap::default();
    let mut batch: Vec<CoreCommand> = Vec::with_capacity(cfg.max_batch);

    loop {
        // Lazily discard stale heap entries whose scheduled timestamp was superseded or cleared.
        while let Some(Reverse((at, ws_id))) = wake_heap.peek().copied() {
            if scheduled_wakes.get(&ws_id).copied() == Some(at) {
                break;
            }
            wake_heap.pop();
        }
        let wait_dur = match wake_heap.peek() {
            Some(Reverse((at_ms, _))) => {
                let diff = (*at_ms).saturating_sub(now_ms());
                Duration::from_millis(diff.max(0) as u64).min(Duration::from_secs(1))
            }
            None => Duration::from_secs(5),
        };

        match rx.recv_timeout(wait_dur) {
            Ok(first) => batch.push(first),
            Err(RecvTimeoutError::Timeout) => batch.push(CoreCommand::Tick { now_ms: now_ms() }),
            Err(RecvTimeoutError::Disconnected) => break,
        }
        while batch.len() < cfg.max_batch {
            match rx.try_recv() {
                Ok(cmd) => batch.push(cmd),
                Err(_) => break,
            }
        }

        let mut shutdown = false;
        let mut flush_replies = Vec::new();
        let mut do_tick: Option<i64> = None;
        let mut by_ws: FxHashMap<WorkspaceId, Vec<CoreCommand>> = FxHashMap::default();

        for cmd in batch.drain(..) {
            if let Some(ws) = ws_id_of(&cmd) {
                by_ws.entry(ws).or_default().push(cmd);
            } else {
                match cmd {
                    CoreCommand::Shutdown => shutdown = true,
                    CoreCommand::FlushAndEvictIdle { reply } => flush_replies.push(reply),
                    CoreCommand::Tick { now_ms: ts } => do_tick = Some(ts),
                    _ => {}
                }
            }
        }

        let mut due_tick_ws: FxHashSet<WorkspaceId> = FxHashSet::default();
        if let Some(tick_ts) = do_tick {
            while let Some(Reverse((at, ws_id))) = wake_heap.peek().copied() {
                if at > tick_ts {
                    break;
                }
                wake_heap.pop();
                if scheduled_wakes.get(&ws_id).copied() == Some(at) {
                    scheduled_wakes.remove(&ws_id);
                    due_tick_ws.insert(ws_id);
                    by_ws.entry(ws_id).or_default();
                }
            }
        }

        let ts = now_ms();
        let tick_now = do_tick.unwrap_or(ts);
        for (ws_id, ws_cmds) in by_ws {
            let cmd_count = ws_cmds.len() as u64;
            let mut opened_recovery_actions: SmallVec<[EngineAction; 16]> = SmallVec::new();
            let mut opened_recovery_wires: SmallVec<[(TaskId, Box<PreparedWireRequest>, ModelKey, OrchestratorRole); 8]> = SmallVec::new();
            let entry = loaded.entry(ws_id).or_insert_with(|| {
                let db_path = cfg.data_dir.join(format!("{ws_id}.sqlite"));
                let mut db_cfg = DbConfig::new(ws_id);
                db_cfg.strict_sync = cfg.strict_sync;
                let mut db = WorkspaceDb::open_file(&db_path, &db_cfg).expect("open workspace db");
                let mut wire_cache = WirePrefixCache::new();
                let earliest = db
                    .atomic_tx_with_counters(|tx, counters| {
                        let mut dtx = SqliteDurableTx::new(tx, counters);
                        DurableEngine::recover_on_open(
                            &mut dtx,
                            ts,
                            &mut opened_recovery_actions,
                        )
                        .map_err(|e| match e {
                            DurableError::Store(se) => se,
                            other => oka_store::StoreError::Conflict(other.to_string()),
                        })?;
                        for act in &opened_recovery_actions {
                            if let EngineAction::CallLlm {
                                conversation_id,
                                task_id,
                                model,
                                force_final_answer,
                                ..
                            } = act
                            {
                                if model.api != ProviderApi::Faux {
                                    if let Ok(Some((w, active_model, role))) =
                                        assemble_llm_wire_with_options(
                                            &mut wire_cache,
                                            &dtx,
                                            *conversation_id,
                                            *force_final_answer,
                                        )
                                    {
                                        opened_recovery_wires.push((
                                            *task_id,
                                            Box::new(w),
                                            active_model,
                                            role,
                                        ));
                                    }
                                }
                            }
                        }
                        Ok(dtx.earliest_wake_at().unwrap_or(None))
                    })
                    .unwrap_or(None);
                LoadedWorkspace {
                    db,
                    wire_cache,
                    drafts: DraftBuffer::default(),
                    in_flight_effects: 0,
                    next_wake_at: earliest,
                }
            });

            if !opened_recovery_actions.is_empty() {
                dispatch_engine_actions(
                    ws_id,
                    opened_recovery_actions,
                    &mut opened_recovery_wires,
                    entry,
                    &effect_tx,
                    &hub,
                );
            }

            // Fast check: skip StreamDelta partitioning, DraftBuffer, and EventRing RwLock
            // on batches that contain no streaming deltas.
            let has_stream_delta = ws_cmds
                .iter()
                .any(|c| matches!(c, CoreCommand::StreamDelta { .. }));
            let mut drafts_to_flush: SmallVec<[TaskId; 8]> = SmallVec::new();
            let mut llm_done_tasks: SmallVec<[TaskId; 8]> = SmallVec::new();
            let tx_cmds = if has_stream_delta {
                let ring = hub.get(ws_id);
                let mut filtered: Vec<CoreCommand> = Vec::with_capacity(ws_cmds.len());
                for cmd in ws_cmds {
                    match cmd {
                        CoreCommand::StreamDelta { task_id, attempt, delta, .. } => {
                            if let Some(r) = &ring {
                                if r.subscriber_count() > 0 {
                                    let next = r.latest_seq() + 1;
                                    let payload = serde_json::json!({
                                        "taskId": task_id.0,
                                        "attempt": attempt,
                                        "delta": String::from_utf8_lossy(&delta),
                                    });
                                    let bytes = serde_json::to_vec(&payload).unwrap_or_default();
                                    r.publish(next, format_sse_frame("assistant_delta", next, &bytes));
                                }
                            }
                            if entry.drafts.append(task_id, attempt, &delta, ts) {
                                if !drafts_to_flush.contains(&task_id) {
                                    drafts_to_flush.push(task_id);
                                }
                            }
                        }
                        other => filtered.push(other),
                    }
                }
                filtered
            } else {
                ws_cmds
            };

            let mut actions: SmallVec<[EngineAction; 16]> = SmallVec::new();
            let mut replies: SmallVec<[PendingReply; 16]> = SmallVec::new();
            let mut completed_effects = 0usize;
            let mut wake_dirty = false;
            let should_tick = due_tick_ws.contains(&ws_id)
                || entry.next_wake_at.is_some_and(|w| w <= tick_now);
            let will_evict_after = cfg.evict_immediately_when_idle && entry.in_flight_effects == 0 && tx_cmds.is_empty();

            if tx_cmds.is_empty() && !should_tick && drafts_to_flush.is_empty() && !(will_evict_after && entry.drafts.has_dirty()) {
                // Ensure any wake timer discovered on workspace open is deduplicated via outer scheduled_wakes.
                match entry.next_wake_at {
                    Some(at) => {
                        if scheduled_wakes.get(&ws_id).copied() != Some(at) {
                            wake_heap.push(Reverse((at, ws_id)));
                            scheduled_wakes.insert(ws_id, at);
                            stats.wake_heap_pushes.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => {
                        scheduled_wakes.remove(&ws_id);
                    }
                }
                if will_evict_after {
                    loaded.remove(&ws_id);
                }
                // Fast path: sub-threshold streaming chunks perform zero SQLite commits.
                continue;
            }

            // Optional simulated storage flush delay for `bench_group_commit`.
            if !cfg.simulated_flush_delay.is_zero() {
                thread::sleep(cfg.simulated_flush_delay);
            }

            let mut prepared_wires: SmallVec<[(TaskId, Box<PreparedWireRequest>, ModelKey, OrchestratorRole); 8]> = SmallVec::new();

            let commit_res = entry.db.atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                for tid in &drafts_to_flush {
                    entry.drafts.flush_task(&mut dtx, *tid, ts);
                }
                for cmd in tx_cmds {
                    match cmd {
                        CoreCommand::EnsureConversation { agent, reply, .. } => {
                            let r = DurableEngine::create_conversation(&mut dtx, agent, None, ts)
                                .map(|c| c.id);
                            replies.push(PendingReply::Conv(reply, r));
                        }
                        CoreCommand::UpdateConversationAgent { conv_id, agent, reply, .. } => {
                            let r = match dtx.get_conversation(conv_id) {
                                Ok(Some(mut conv)) => {
                                    conv.agent = agent;
                                    entry.wire_cache.evict_conversation(conv_id);
                                    dtx.save_conversation(&conv)
                                }
                                Ok(None) => Err(DurableError::ConversationNotFound(conv_id)),
                                Err(e) => Err(e),
                            };
                            replies.push(PendingReply::Unit(reply, r));
                        }
                        CoreCommand::SubmitInput { draft, reply, .. } => {
                            let r = DurableEngine::submit_input(&mut dtx, draft, ts, &mut actions);
                            replies.push(PendingReply::Submit(reply, r));
                        }
                        CoreCommand::ResolveDecision { decision_id, answer, reply, .. } => {
                            wake_dirty = true;
                            let r = DurableEngine::resolve_decision(
                                &mut dtx,
                                decision_id,
                                answer,
                                ts,
                                &mut actions,
                            );
                            replies.push(PendingReply::Decision(reply, r));
                        }
                        CoreCommand::LlmDone { task_id, epoch, completion, .. } => {
                            let _ = apply_llm_done(
                                &mut dtx,
                                &mut entry.drafts,
                                task_id,
                                epoch,
                                completion,
                                has_stream_delta,
                                ts,
                                &*tool_policy,
                                &mut completed_effects,
                                &mut wake_dirty,
                                &mut llm_done_tasks,
                                &mut actions,
                            );
                        }
                        CoreCommand::LlmDoneAck { task_id, epoch, completion, reply, .. } => {
                            let r = apply_llm_done(
                                &mut dtx,
                                &mut entry.drafts,
                                task_id,
                                epoch,
                                completion,
                                has_stream_delta,
                                ts,
                                &*tool_policy,
                                &mut completed_effects,
                                &mut wake_dirty,
                                &mut llm_done_tasks,
                                &mut actions,
                            );
                            replies.push(PendingReply::Unit(reply, r));
                        }
                        CoreCommand::ToolDone { task_id, epoch, completion, .. } => {
                            completed_effects += 1;
                            if matches!(completion, ToolCompletion::Park { .. }) {
                                wake_dirty = true;
                            }
                            let _ = DurableEngine::on_tool_completed(
                                &mut dtx,
                                task_id,
                                epoch,
                                completion,
                                ts,
                                &mut actions,
                            );
                        }
                        CoreCommand::CodeModeDone { task_id, epoch, completion, .. } => {
                            completed_effects += 1;
                            if !matches!(completion, CodeModeCompletion::Finished { .. }) {
                                wake_dirty = true;
                            }
                            let _ = DurableEngine::on_codemode_completed(
                                &mut dtx,
                                task_id,
                                epoch,
                                completion,
                                ts,
                                &mut actions,
                            );
                        }
                        CoreCommand::AbortConversation { conv_id, reply, .. } => {
                            wake_dirty = true;
                            let r = DurableEngine::abort_conversation(
                                &mut dtx,
                                conv_id,
                                false,
                                ts,
                                &mut actions,
                            )
                            .map(|w| w.len());
                            replies.push(PendingReply::Abort(reply, r));
                        }
                        CoreCommand::RunCustomTx { op, reply, .. } => {
                            drop(dtx);
                            let sp_counters = *counters;
                            let mut local_actions: SmallVec<[EngineAction; 16]> = SmallVec::new();
                            let sp_res = tx
                                .execute_batch("SAVEPOINT oka_custom_tx")
                                .map_err(oka_store::StoreError::from);
                            let outcome = match sp_res {
                                Ok(()) => match op(tx, counters, &mut local_actions) {
                                    Ok(()) => match tx.execute_batch("RELEASE SAVEPOINT oka_custom_tx") {
                                        Ok(()) => {
                                            wake_dirty = true;
                                            if !local_actions.is_empty() {
                                                actions.extend(local_actions);
                                            }
                                            Ok(())
                                        }
                                        Err(e) => {
                                            *counters = sp_counters;
                                            let _ = tx.execute_batch(
                                                "ROLLBACK TO SAVEPOINT oka_custom_tx; RELEASE SAVEPOINT oka_custom_tx",
                                            );
                                            Err(oka_store::StoreError::from(e))
                                        }
                                    },
                                    Err(err) => {
                                        *counters = sp_counters;
                                        let _ = tx.execute_batch(
                                            "ROLLBACK TO SAVEPOINT oka_custom_tx; RELEASE SAVEPOINT oka_custom_tx",
                                        );
                                        Err(err)
                                    }
                                },
                                Err(e) => Err(e),
                            };
                            replies.push(PendingReply::CustomTx(reply, outcome));
                            dtx = SqliteDurableTx::new(tx, counters);
                        }
                        _ => {}
                    }
                }
                if should_tick {
                    stats.total_ticks.fetch_add(1, Ordering::Relaxed);
                    let _ = DurableEngine::tick(&mut dtx, tick_now, &mut actions);
                    wake_dirty = true;
                }
                for act in &actions {
                    if let EngineAction::CallLlm {
                        conversation_id,
                        task_id,
                        model,
                        force_final_answer,
                        ..
                    } = act
                    {
                        if model.api != ProviderApi::Faux {
                            if let Ok(Some((w, active_model, role))) =
                                assemble_llm_wire_with_options(
                                    &mut entry.wire_cache,
                                    &dtx,
                                    *conversation_id,
                                    *force_final_answer,
                                )
                            {
                                prepared_wires.push((
                                    *task_id,
                                    Box::new(w),
                                    active_model,
                                    role,
                                ));
                            }
                        }
                    }
                }
                if will_evict_after && entry.drafts.has_dirty() {
                    entry.drafts.flush_all_dirty(&mut dtx, ts);
                }
                if wake_dirty {
                    entry.next_wake_at = dtx.earliest_wake_at().unwrap_or(None);
                }
                Ok(())
            });

            if commit_res.is_ok() {
                for tid in llm_done_tasks {
                    entry.drafts.remove(tid);
                }
                stats.total_commits.fetch_add(1, Ordering::Relaxed);
                stats.total_commands.fetch_add(cmd_count, Ordering::Relaxed);

                entry.in_flight_effects = entry.in_flight_effects.saturating_sub(completed_effects);
                dispatch_engine_actions(
                    ws_id,
                    actions,
                    &mut prepared_wires,
                    entry,
                    &effect_tx,
                    &hub,
                );
                match entry.next_wake_at {
                    Some(at) => {
                        if scheduled_wakes.get(&ws_id).copied() != Some(at) {
                            wake_heap.push(Reverse((at, ws_id)));
                            scheduled_wakes.insert(ws_id, at);
                            stats.wake_heap_pushes.fetch_add(1, Ordering::Relaxed);
                        }
                    }
                    None => {
                        scheduled_wakes.remove(&ws_id);
                    }
                }
            }

            for r in replies {
                r.send();
            }

            if cfg.evict_immediately_when_idle && entry.in_flight_effects == 0 {
                if entry.drafts.has_dirty() {
                    let _ = entry.db.atomic_tx_with_counters(|tx, counters| {
                        let mut dtx = SqliteDurableTx::new(tx, counters);
                        entry.drafts.flush_all_dirty(&mut dtx, ts);
                        Ok(())
                    });
                }
                loaded.remove(&ws_id);
            }
        }

        if !flush_replies.is_empty() {
            let mut evicted = 0usize;
            let keys: Vec<WorkspaceId> = loaded
                .iter()
                .filter(|(_, ws)| ws.in_flight_effects == 0)
                .map(|(&k, _)| k)
                .collect();
            for k in keys {
                if let Some(mut ws) = loaded.remove(&k) {
                    if ws.drafts.has_dirty() {
                        let _ = ws.db.atomic_tx_with_counters(|tx, counters| {
                            let mut dtx = SqliteDurableTx::new(tx, counters);
                            ws.drafts.flush_all_dirty(&mut dtx, ts);
                            Ok(())
                        });
                    }
                    evicted += 1;
                }
            }
            for r in flush_replies {
                let _ = r.send(evicted);
            }
        }

        if shutdown {
            for (_, mut ws) in loaded.drain() {
                if ws.drafts.has_dirty() {
                    let _ = ws.db.atomic_tx_with_counters(|tx, counters| {
                        let mut dtx = SqliteDurableTx::new(tx, counters);
                        ws.drafts.flush_all_dirty(&mut dtx, ts);
                        Ok(())
                    });
                }
            }
            break;
        }
    }
}

/// Returns current process resident set size (RSS) in bytes.
pub fn current_process_rss_bytes() -> u64 {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
        use windows_sys::Win32::System::Threading::GetCurrentProcess;
        let mut pmc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, size) != 0 {
            return pmc.WorkingSetSize as u64;
        }
        0
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(statm) = std::fs::read_to_string("/proc/self/statm") {
            if let Some(rss_pages) = statm.split_whitespace().nth(1) {
                if let Ok(pages) = rss_pages.parse::<u64>() {
                    return pages * 4096;
                }
            }
        }
        0
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        0
    }
}
