use bytes::Bytes;
use oka_ai::{CanonicalBlock, CanonicalEntry, CanonicalRole, StopReason};
use oka_protocol::DecisionKind;
use oka_store::{
    decode_envelope, encode_envelope, new_uuid_v7_bytes, ConversationId, DecisionId, EntryId,
    Seq, ShortName, TaskId,
};
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;

use crate::{
    loop_guard::LoopGuardState,
    tx::{DurableTx, TASK_FLAG_HAS_DOCS, TASK_FLAG_HAS_MEMOS},
    types::{
        CodeModeCompletion, CodeModePhase, ConversationAgentConfig, ConversationRecord,
        DecisionAnswer, DecisionRecord, DecisionStatusCode, DurableDocScope, DurableError,
        EngineAction, EntryKind, EntryRecord, FaultReason, GenerationPhase, InboxRecord,
        LlmCompletion, MemoEntry, MemoReplayEntry, NeedsReviewResolution, ParkCondition,
        PendingToolDispatch, ReplayPolicy, SignalDeliveryResult, SignalKind, SignalStatus,
        SignalWaitKey, SubmitDraft, SubmitResult, TaskKind, TaskOutcome, TaskPhase, TaskRecord,
        TaskStatus, ToolCompletion, ToolPhase, WaitPolicy, STATE_ENVELOPE_VERSION,
    },
};

const GEN_RUNTIME_DOC_KIND: &str = "oka.gen_runtime";

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct GenerationRuntimeState {
    loop_guard: LoopGuardState,
    assistant_steps: u32,
}

/// Pure synchronous Durable Task engine implementing Pi Durable's Effect Sandwich,
/// Park/Signal zero-RAM suspension, structured ownership, CallMemo deterministic
/// replay, and tiered `NeedsReview` crash recovery.
pub struct DurableEngine;

impl DurableEngine {
    fn load_gen_runtime<T: DurableTx>(
        tx: &T,
        task_id: TaskId,
    ) -> Result<(GenerationRuntimeState, u32), DurableError> {
        let Some((ver, _, bytes)) =
            tx.get_doc(DurableDocScope::Task, task_id.0, GEN_RUNTIME_DOC_KIND)?
        else {
            return Ok((GenerationRuntimeState::default(), 0));
        };
        let state = decode_envelope::<GenerationRuntimeState>(&bytes)
            .map(|(_, s)| s)
            .unwrap_or_default();
        Ok((state, ver))
    }

    fn save_gen_runtime<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
        prev_ver: u32,
        state: &GenerationRuntimeState,
    ) -> Result<(), DurableError> {
        let blob = encode_envelope(STATE_ENVELOPE_VERSION, state)?;
        tx.put_ephemeral_doc(
            DurableDocScope::Task,
            task_id.0,
            GEN_RUNTIME_DOC_KIND,
            prev_ver.saturating_add(1),
            Seq(0),
            &blob,
        )
    }

    fn reset_gen_loop_guard_on_followup<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
    ) -> Result<(), DurableError> {
        let (mut rt, ver) = Self::load_gen_runtime(tx, task_id)?;
        rt.loop_guard = LoopGuardState::default();
        rt.assistant_steps += 1;
        Self::save_gen_runtime(tx, task_id, ver, &rt)
    }

    pub fn create_conversation<T: DurableTx>(
        tx: &mut T,
        agent: ConversationAgentConfig,
        owner_task_id: Option<TaskId>,
        now_ms: i64,
    ) -> Result<ConversationRecord, DurableError> {
        let id = tx.alloc_conversation_id()?;
        let rec = ConversationRecord {
            id,
            parent_id: None,
            fork_entry_id: None,
            owner_task_id,
            provider_session_uuid: new_uuid_v7_bytes(),
            agent,
            active_head_entry_id: None,
            created_at: now_ms,
        };
        tx.save_conversation(&rec)?;
        Ok(rec)
    }

    /// Forks a conversation at `fork_entry_id`, inheriting ancestor entries up to
    /// that entry while issuing a fresh provider session UUIDv7.
    pub fn fork_conversation<T: DurableTx>(
        tx: &mut T,
        parent_id: ConversationId,
        fork_entry_id: EntryId,
        owner_task_id: Option<TaskId>,
        now_ms: i64,
    ) -> Result<ConversationRecord, DurableError> {
        let parent = tx
            .get_conversation(parent_id)?
            .ok_or(DurableError::ConversationNotFound(parent_id))?;
        let id = tx.alloc_conversation_id()?;
        let rec = ConversationRecord {
            id,
            parent_id: Some(parent_id),
            fork_entry_id: Some(fork_entry_id),
            owner_task_id,
            provider_session_uuid: new_uuid_v7_bytes(),
            agent: parent.agent,
            active_head_entry_id: None,
            created_at: now_ms,
        };
        tx.save_conversation(&rec)?;
        Ok(rec)
    }

    /// Walks the fork ancestry chain and returns visible entries in ascending order.
    pub fn load_conversation_context<T: DurableTx>(
        tx: &T,
        conv_id: ConversationId,
    ) -> Result<Vec<EntryRecord>, DurableError> {
        let mut chain: Vec<(ConversationId, Option<EntryId>)> = Vec::new();
        let mut cur = conv_id;
        let mut max_entry: Option<EntryId> = None;
        let head_limit = tx
            .get_conversation(conv_id)?
            .ok_or(DurableError::ConversationNotFound(conv_id))?
            .active_head_entry_id;

        loop {
            let conv = tx
                .get_conversation(cur)?
                .ok_or(DurableError::ConversationNotFound(cur))?;
            chain.push((cur, max_entry));
            match (conv.parent_id, conv.fork_entry_id) {
                (Some(pid), Some(fid)) => {
                    cur = pid;
                    max_entry = Some(fid);
                }
                _ => break,
            }
        }
        chain.reverse();
        let mut entries = Vec::new();
        for (cid, limit) in chain {
            entries.extend(tx.list_entries_for_conversation(cid, limit)?);
        }
        if let Some(head) = head_limit {
            entries.retain(|e| e.id >= head);
        }
        Ok(entries)
    }

    /// Loads visible conversation context and repairs transcript gaps (pi-durable alignment):
    /// 1. Synthesizes error `ToolResult` entries for orphan `Assistant` `ToolCall`s left incomplete
    ///    by aborts/crashes so strict provider APIs never fail with unmatched `tool_use_id`.
    /// 2. Drops dangling `ToolResult` entries whose `call_id` has no preceding `ToolCall`
    ///    (e.g., after compaction cut off an older assistant turn).
    /// 3. Coalesces consecutive `User` entries into a single merged user turn so alternating-role
    ///    APIs accept interrupted/queued follow-up sequences cleanly.
    pub fn load_conversation_context_coalesced<T: DurableTx>(
        tx: &T,
        conv_id: ConversationId,
    ) -> Result<Vec<EntryRecord>, DurableError> {
        let raw = Self::load_conversation_context(tx, conv_id)?;
        Ok(Self::coalesce_transcript_entries(raw))
    }

    pub fn coalesce_transcript_entries(entries: Vec<EntryRecord>) -> Vec<EntryRecord> {
        use rustc_hash::FxHashSet;

        let mut out: Vec<EntryRecord> = Vec::with_capacity(entries.len());
        let mut i = 0usize;
        while i < entries.len() {
            let entry = &entries[i];
            match entry.kind {
                EntryKind::Assistant => {
                    let expected_calls: Vec<(ShortName, ShortName)> = entry
                        .canonical
                        .blocks
                        .iter()
                        .filter_map(|b| match b {
                            CanonicalBlock::ToolCall { id, name, .. } => {
                                Some((id.clone(), name.clone()))
                            }
                            _ => None,
                        })
                        .collect();
                    let assistant_clone = entry.clone();
                    out.push(assistant_clone);
                    i += 1;

                    if expected_calls.is_empty() {
                        continue;
                    }
                    let expected_ids: FxHashSet<ShortName> =
                        expected_calls.iter().map(|(id, _)| id.clone()).collect();
                    let mut satisfied: FxHashSet<ShortName> = FxHashSet::default();

                    while i < entries.len() && entries[i].kind == EntryKind::ToolResult {
                        let tr = &entries[i];
                        let mut kept_blocks: SmallVec<[CanonicalBlock; 4]> = SmallVec::new();
                        for blk in &tr.canonical.blocks {
                            if let CanonicalBlock::ToolResult { call_id, .. } = blk {
                                if expected_ids.contains(call_id) && satisfied.insert(call_id.clone())
                                {
                                    kept_blocks.push(blk.clone());
                                }
                            }
                        }
                        if !kept_blocks.is_empty() {
                            let mut cloned = tr.clone();
                            cloned.canonical.blocks = kept_blocks;
                            out.push(cloned);
                        }
                        i += 1;
                    }

                    // Synthesize gap-repair ToolResults for any missing ToolCalls before next turn.
                    if satisfied.len() < expected_calls.len() {
                        for (call_id, name) in expected_calls {
                            if satisfied.contains(&call_id) {
                                continue;
                            }
                            let msg = Bytes::from_static(b"[interrupted: tool call did not complete]");
                            let mut blocks = SmallVec::new();
                            blocks.push(CanonicalBlock::ToolResult {
                                call_id,
                                name,
                                output_bytes: msg,
                                is_error: true,
                            });
                            out.push(EntryRecord {
                                id: entry.id,
                                conversation_id: entry.conversation_id,
                                seq: entry.seq,
                                kind: EntryKind::ToolResult,
                                token_est: 8,
                                by_task_id: entry.by_task_id,
                                canonical: CanonicalEntry {
                                    id: entry.id,
                                    role: CanonicalRole::ToolResult,
                                    blocks,
                                    token_est: 8,
                                },
                                created_at: entry.created_at,
                            });
                        }
                    }
                }
                EntryKind::ToolResult => {
                    // Orphan ToolResult with no immediately preceding Assistant ToolCall -> drop.
                    i += 1;
                }
                EntryKind::User => {
                    if let Some(prev) = out.last_mut() {
                        if prev.kind == EntryKind::User {
                            // Merge consecutive user entries into one turn.
                            let prev_text = extract_text_blocks(&prev.canonical.blocks);
                            let cur_text = extract_text_blocks(&entry.canonical.blocks);
                            let merged = if prev_text.is_empty() {
                                cur_text
                            } else if cur_text.is_empty() {
                                prev_text
                            } else {
                                format!("{prev_text}\n\n{cur_text}")
                            };
                            prev.id = entry.id;
                            prev.seq = entry.seq;
                            prev.token_est = prev.token_est.saturating_add(entry.token_est);
                            prev.created_at = entry.created_at;
                            prev.canonical = CanonicalEntry::text(
                                entry.id,
                                CanonicalRole::User,
                                merged,
                            );
                            prev.canonical.token_est = prev.token_est;
                            i += 1;
                            continue;
                        }
                    }
                    out.push(entry.clone());
                    i += 1;
                }
                _ => {
                    out.push(entry.clone());
                    i += 1;
                }
            }
        }
        out
    }

    /// Spawns a durable `Compaction` child task owned by `gen_task_id` and moves
    /// the parent generation task into `GenerationPhase::Prepare { compact_wait: Some(cid) }`.
    pub fn start_compaction_for_generation<T: DurableTx>(
        tx: &mut T,
        gen_task_id: TaskId,
        now_ms: i64,
    ) -> Result<TaskId, DurableError> {
        let mut gen_task = tx
            .get_task(gen_task_id)?
            .ok_or(DurableError::TaskNotFound(gen_task_id))?;
        let attempt = match &gen_task.phase {
            TaskPhase::Generation(GenerationPhase::Prepare { attempt, .. })
            | TaskPhase::Generation(GenerationPhase::Requesting { attempt, .. }) => *attempt,
            _ => 1,
        };
        let compact_id = tx.alloc_task_id()?;
        let compact_phase = TaskPhase::Compaction {
            done: false,
            result: None,
        };
        let compact_task = TaskRecord {
            id: compact_id,
            conversation_id: gen_task.conversation_id,
            owner_task_id: Some(gen_task_id),
            kind: TaskKind::Compaction,
            version: 1,
            background: false,
            abort_requested: false,
            status: compact_phase.derived_status(),
            epoch: 1,
            wake_at: None,
            restarts: 0,
            phase: compact_phase,
            started_at: Some(now_ms),
            ended_at: None,
        };
        tx.save_task(&compact_task)?;

        gen_task.epoch += 1;
        gen_task.phase = TaskPhase::Generation(GenerationPhase::Prepare {
            attempt,
            compact_wait: Some(compact_id),
        });
        gen_task.status = TaskStatus::Waiting;
        gen_task.wake_at = None;
        tx.save_task(&gen_task)?;
        Ok(compact_id)
    }

    /// Completes a durable `Compaction` task.
    /// - On `Completed`: appends optional compaction summary entry and advances `active_head_entry_id`.
    /// - On `Failed`/`Faulted`/`Aborted`: preserves original `active_head_entry_id` untouched and
    ///   recovers the parent `GenerationTask` straight into `Requesting` so compaction failure
    ///   never breaks or loses the conversation!
    pub fn complete_compaction<T: DurableTx>(
        tx: &mut T,
        compaction_task_id: TaskId,
        summary_text: Option<Bytes>,
        new_head_entry_id: Option<EntryId>,
        outcome: TaskOutcome,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut compact) = tx.get_task(compaction_task_id)? else {
            return Ok(());
        };
        if compact.status == TaskStatus::Terminal {
            return Ok(());
        }
        if matches!(outcome, TaskOutcome::Completed { .. }) {
            let mut conv = tx
                .get_conversation(compact.conversation_id)?
                .ok_or(DurableError::ConversationNotFound(compact.conversation_id))?;
            let target_head = if let Some(summary) = summary_text {
                let seq = tx.alloc_seq()?;
                let eid = tx.alloc_entry_id()?;
                tx.append_entry(&EntryRecord {
                    id: eid,
                    conversation_id: conv.id,
                    seq,
                    kind: EntryKind::Compaction,
                    token_est: (summary.len() as u32 / 4).max(1),
                    by_task_id: Some(compaction_task_id),
                    canonical: CanonicalEntry::text(eid, CanonicalRole::System, summary),
                    created_at: now_ms,
                })?;
                Some(new_head_entry_id.unwrap_or(eid))
            } else {
                new_head_entry_id
            };
            if let Some(head) = target_head {
                conv.active_head_entry_id = Some(head);
                tx.save_conversation(&conv)?;
            }
        }
        Self::finalize_task(tx, &mut compact, outcome, now_ms, actions)
    }

    /// Completes an `afterRun` hook child task (`TaskKind::Custom`), waking the owning
    /// `GenerationPhase::AfterRun` parent once all hooks in the chain settle.
    pub fn complete_hook_task<T: DurableTx>(
        tx: &mut T,
        hook_task_id: TaskId,
        outcome: TaskOutcome,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut hook) = tx.get_task(hook_task_id)? else {
            return Ok(());
        };
        if hook.status == TaskStatus::Terminal {
            return Ok(());
        }
        Self::finalize_task(tx, &mut hook, outcome, now_ms, actions)
    }

    /// Exactly-once input submission. If the conversation is idle, atomically
    /// appends the user entry and creates a `GenerationTask` ready to call the LLM.
    pub fn submit_input<T: DurableTx>(
        tx: &mut T,
        draft: SubmitDraft,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<SubmitResult, DurableError> {
        let conv = tx
            .get_conversation(draft.conversation_id)?
            .ok_or(DurableError::ConversationNotFound(draft.conversation_id))?;

        if let Some(key) = draft.idempotency_key.as_deref() {
            if let Some(existing) = tx.find_inbox_by_key(draft.conversation_id, key)? {
                return Ok(SubmitResult::Duplicate {
                    task_id: existing.task_id,
                    inbox_id: Some(existing.id),
                });
            }
        }

        let live = tx.live_tasks_for_conversation(draft.conversation_id)?;
        let busy = live.iter().any(|t| t.kind == TaskKind::Generation && !t.background);

        if busy {
            let inbox_id = tx.alloc_inbox_id()?;
            tx.save_inbox(&InboxRecord {
                id: inbox_id,
                conversation_id: draft.conversation_id,
                task_id: None,
                priority: draft.priority,
                idempotency_key: draft.idempotency_key,
                keep_on_abort: draft.keep_on_abort,
                content: draft.content,
                consumed_at: None,
                created_at: now_ms,
            })?;
            return Ok(SubmitResult::Queued { inbox_id });
        }

        let seq = tx.alloc_seq()?;
        let entry_id = tx.alloc_entry_id()?;
        let entry = EntryRecord {
            id: entry_id,
            conversation_id: draft.conversation_id,
            seq,
            kind: EntryKind::User,
            token_est: (draft.content.len() as u32 / 4).max(1),
            by_task_id: None,
            canonical: CanonicalEntry::text(entry_id, CanonicalRole::User, draft.content.clone()),
            created_at: now_ms,
        };
        tx.append_entry(&entry)?;

        let task_id = tx.alloc_task_id()?;
        if let Some(key) = draft.idempotency_key {
            let inbox_id = tx.alloc_inbox_id()?;
            tx.save_inbox(&InboxRecord {
                id: inbox_id,
                conversation_id: draft.conversation_id,
                task_id: Some(task_id),
                priority: draft.priority,
                idempotency_key: Some(key),
                keep_on_abort: draft.keep_on_abort,
                content: draft.content,
                consumed_at: Some(now_ms),
                created_at: now_ms,
            })?;
        }

        let phase = TaskPhase::Generation(GenerationPhase::Requesting {
            attempt: 1,
            cutoff: entry_id,
            model: conv.agent.model.clone(),
        });
        let task = TaskRecord {
            id: task_id,
            conversation_id: draft.conversation_id,
            owner_task_id: None,
            kind: TaskKind::Generation,
            version: 1,
            background: false,
            abort_requested: false,
            status: phase.derived_status(),
            epoch: 1,
            wake_at: None,
            restarts: 0,
            phase,
            started_at: Some(now_ms),
            ended_at: None,
        };
        tx.save_task(&task)?;

        actions.push(EngineAction::CallLlm {
            conversation_id: draft.conversation_id,
            task_id,
            epoch: 1,
            model: conv.agent.model,
            cutoff: entry_id,
            force_final_answer: false,
        });

        Ok(SubmitResult::Started {
            task_id,
            entry_id,
            epoch: 1,
        })
    }

    /// Creates a parked task directly (e.g., waiting on timer or external signal).
    pub fn spawn_parked_task<T: DurableTx>(
        tx: &mut T,
        conv_id: ConversationId,
        owner_task_id: Option<TaskId>,
        wait: ParkCondition,
        background: bool,
        now_ms: i64,
    ) -> Result<TaskId, DurableError> {
        let task_id = tx.alloc_task_id()?;
        let phase = TaskPhase::Tool(ToolPhase::Parked {
            wait,
            call_id: ShortName::const_new("park"),
            name: ShortName::const_new("wait"),
            args_json: Bytes::new(),
            replay: ReplayPolicy::Safe,
            resume_to_intent: false,
        });
        let task = TaskRecord {
            id: task_id,
            conversation_id: conv_id,
            owner_task_id,
            kind: TaskKind::Tool,
            version: 1,
            background,
            abort_requested: false,
            status: phase.derived_status(),
            epoch: 1,
            wake_at: phase.wake_at(),
            restarts: 0,
            phase,
            started_at: Some(now_ms),
            ended_at: None,
        };
        tx.save_task(&task)?;
        Ok(task_id)
    }

    /// Handles completion of an LLM invocation (Effect Sandwich step 3).
    pub fn on_llm_completed<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
        expected_epoch: u64,
        completion: LlmCompletion,
        tool_policy: impl Fn(&str) -> (ReplayPolicy, bool /*requires_approval*/),
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut task) = tx.get_task(task_id)? else {
            return Ok(());
        };
        if task.epoch != expected_epoch || task.status == TaskStatus::Terminal {
            return Ok(()); // Stale receipt from cancelled/retried epoch.
        }
        let TaskPhase::Generation(GenerationPhase::Requesting { attempt, cutoff, model }) = task.phase.clone() else {
            return Ok(());
        };
        let conv = tx
            .get_conversation(task.conversation_id)?
            .ok_or(DurableError::ConversationNotFound(task.conversation_id))?;

        match completion {
            LlmCompletion::Failed(_) | LlmCompletion::Crashed => {
                let err = match completion {
                    LlmCompletion::Failed(e) => e,
                    _ => ShortName::const_new("interrupted"),
                };
                if attempt <= conv.agent.max_retries {
                    let delay = 500i64 << (attempt - 1).min(4);
                    let until_ms = now_ms + delay;
                    task.epoch += 1;
                    task.phase = TaskPhase::Generation(GenerationPhase::RetryBackoff {
                        attempt: attempt + 1,
                        until_ms,
                        last_error: err,
                    });
                    task.status = task.phase.derived_status();
                    task.wake_at = Some(until_ms);
                    task.restarts = 0;
                    tx.save_task(&task)?;
                } else {
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed { error: err },
                        now_ms,
                        actions,
                    )?;
                }
            }
            LlmCompletion::Response(resp) => {
                if resp.stop_reason == StopReason::Length {
                    // Output limit truncation: record assistant entry and await explicit decision!
                    let seq = tx.alloc_seq()?;
                    let entry_id = tx.alloc_entry_id()?;
                    tx.append_entry(&EntryRecord {
                        id: entry_id,
                        conversation_id: task.conversation_id,
                        seq,
                        kind: EntryKind::Assistant,
                        token_est: resp.usage.output_tokens as u32,
                        by_task_id: Some(task_id),
                        canonical: CanonicalEntry {
                            id: entry_id,
                            role: CanonicalRole::Assistant,
                            blocks: resp.blocks,
                            token_est: resp.usage.output_tokens as u32,
                        },
                        created_at: now_ms,
                    })?;
                    let decision_id = DecisionId::new_v7();
                    let signal_key = ShortName::from(decision_id.to_hex());
                    tx.save_decision(&DecisionRecord {
                        id: decision_id,
                        task_id: Some(task_id),
                        kind: DecisionKind::AskUser,
                        status: DecisionStatusCode::Pending,
                        signal_key,
                        title: "Output truncated".into(),
                        body: "Model hit output token limit. Choose continue or regenerate.".into(),
                        resolution: None,
                        created_at: now_ms,
                        expires_at: None,
                    })?;
                    task.epoch += 1;
                    task.phase = TaskPhase::Generation(GenerationPhase::AwaitingDecision {
                        decision_id,
                        resume: Box::new(GenerationPhase::Requesting {
                            attempt: 1,
                            cutoff,
                            model,
                        }),
                    });
                    task.status = task.phase.derived_status();
                    task.wake_at = None;
                    tx.save_task(&task)?;
                    return Ok(());
                }

                if resp.stop_reason == StopReason::Error {
                    let msg = resp.error.unwrap_or_else(|| "model_error".into());
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed {
                            error: ShortName::from(msg),
                        },
                        now_ms,
                        actions,
                    )?;
                    return Ok(());
                }

                let seq = tx.alloc_seq()?;
                let entry_id = tx.alloc_entry_id()?;
                let tool_calls: SmallVec<[(ShortName, ShortName, Bytes); 4]> = resp
                    .blocks
                    .iter()
                    .filter_map(|b| match b {
                        CanonicalBlock::ToolCall { id, name, args_json } => {
                            Some((id.clone(), name.clone(), args_json.clone()))
                        }
                        _ => None,
                    })
                    .collect();

                tx.append_entry(&EntryRecord {
                    id: entry_id,
                    conversation_id: task.conversation_id,
                    seq,
                    kind: EntryKind::Assistant,
                    token_est: resp.usage.output_tokens as u32,
                    by_task_id: Some(task_id),
                    canonical: CanonicalEntry {
                        id: entry_id,
                        role: CanonicalRole::Assistant,
                        blocks: resp.blocks,
                        token_est: resp.usage.output_tokens as u32,
                    },
                    created_at: now_ms,
                })?;

                if tool_calls.is_empty() {
                    // Check for follow-up inbox item before finishing run.
                    if let Some(next_in) = tx.pop_next_inbox(task.conversation_id, true, now_ms)? {
                        let fseq = tx.alloc_seq()?;
                        let feid = tx.alloc_entry_id()?;
                        tx.append_entry(&EntryRecord {
                            id: feid,
                            conversation_id: task.conversation_id,
                            seq: fseq,
                            kind: EntryKind::User,
                            token_est: (next_in.content.len() as u32 / 4).max(1),
                            by_task_id: None,
                            canonical: CanonicalEntry::text(feid, CanonicalRole::User, next_in.content),
                            created_at: now_ms,
                        })?;
                        Self::reset_gen_loop_guard_on_followup(tx, task_id)?;
                        task.epoch += 1;
                        task.restarts = 0;
                        task.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                            attempt: 1,
                            cutoff: feid,
                            model: model.clone(),
                        });
                        task.status = task.phase.derived_status();
                        tx.save_task(&task)?;
                        actions.push(EngineAction::CallLlm {
                            conversation_id: task.conversation_id,
                            task_id,
                            epoch: task.epoch,
                            model,
                            cutoff: feid,
                            force_final_answer: false,
                        });
                        return Ok(());
                    }
                    // If `after_run_hooks` are registered, spawn durable hook tasks and enter `AfterRun`.
                    if !conv.agent.after_run_hooks.is_empty() {
                        let mut hook_ids: SmallVec<[TaskId; 2]> = SmallVec::new();
                        let answer_payload = Bytes::from(entry_id.0.to_le_bytes().to_vec());
                        for hook_name in &conv.agent.after_run_hooks {
                            let hid = tx.alloc_task_id()?;
                            let hphase = TaskPhase::Custom {
                                phase: hook_name.clone(),
                                payload: answer_payload.clone(),
                                terminal: None,
                            };
                            tx.save_task(&TaskRecord {
                                id: hid,
                                conversation_id: task.conversation_id,
                                owner_task_id: Some(task_id),
                                kind: TaskKind::Custom,
                                version: 1,
                                background: false,
                                abort_requested: false,
                                status: hphase.derived_status(),
                                epoch: 1,
                                wake_at: None,
                                restarts: 0,
                                phase: hphase,
                                started_at: Some(now_ms),
                                ended_at: None,
                            })?;
                            hook_ids.push(hid);
                        }
                        task.epoch += 1;
                        task.restarts = 0;
                        task.phase = TaskPhase::Generation(GenerationPhase::AfterRun {
                            answer: entry_id,
                            hook_tasks: hook_ids,
                        });
                        task.status = task.phase.derived_status();
                        tx.save_task(&task)?;
                        return Ok(());
                    }
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Completed {
                            result_bytes: Bytes::from(entry_id.0.to_le_bytes().to_vec()),
                        },
                        now_ms,
                        actions,
                    )?;
                } else {
                    let (mut rt, prev_ver) = Self::load_gen_runtime(tx, task_id)?;
                    rt.assistant_steps += 1;
                    Self::save_gen_runtime(tx, task_id, prev_ver, &rt)?;

                    let child_count = tool_calls.len() as u32;
                    for (call_id, name, args_json) in tool_calls {
                        let (replay, requires_approval) = tool_policy(name.as_str());
                        let child_id = tx.alloc_task_id()?;
                        let mut pending_decision = None;
                        let child_phase = if requires_approval {
                            let did = DecisionId::new_v7();
                            let skey = ShortName::from(did.to_hex());
                            pending_decision = Some(DecisionRecord {
                                id: did,
                                task_id: Some(child_id),
                                kind: DecisionKind::Approval,
                                status: DecisionStatusCode::Pending,
                                signal_key: skey.clone(),
                                title: format!("Approve tool `{name}`"),
                                body: String::from_utf8_lossy(&args_json).into_owned(),
                                resolution: None,
                                created_at: now_ms,
                                expires_at: None,
                            });
                            TaskPhase::Tool(ToolPhase::Parked {
                                wait: ParkCondition::Signal {
                                    keys: smallvec::smallvec![SignalWaitKey {
                                        kind: SignalKind::DecisionResolved,
                                        key: skey,
                                    }],
                                    deadline_ms: None,
                                },
                                call_id: call_id.clone(),
                                name: name.clone(),
                                args_json,
                                replay,
                                resume_to_intent: true,
                            })
                        } else {
                            let hash = *blake3::hash(&args_json).as_bytes();
                            actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                                task_id: child_id,
                                epoch: 1,
                                call_id: call_id.clone(),
                                name: name.clone(),
                                args_json: args_json.clone(),
                                replay,
                            }));
                            TaskPhase::Tool(ToolPhase::IntentCommitted {
                                call_id: call_id.clone(),
                                name: name.clone(),
                                args_json,
                                args_hash: hash,
                                replay,
                                taint_batch: false,
                            })
                        };
                        let child = TaskRecord {
                            id: child_id,
                            conversation_id: task.conversation_id,
                            owner_task_id: Some(task_id),
                            kind: TaskKind::Tool,
                            version: 1,
                            background: false,
                            abort_requested: false,
                            status: child_phase.derived_status(),
                            epoch: 1,
                            wake_at: child_phase.wake_at(),
                            restarts: 0,
                            phase: child_phase,
                            started_at: Some(now_ms),
                            ended_at: None,
                        };
                        tx.save_task(&child)?;
                        if let Some(dec) = pending_decision {
                            tx.save_decision(&dec)?;
                        }
                    }
                    task.epoch += 1;
                    task.restarts = 0;
                    task.phase = TaskPhase::Generation(GenerationPhase::RunningTools {
                        assistant: entry_id,
                        child_count,
                    });
                    task.status = task.phase.derived_status();
                    tx.save_task(&task)?;
                }
            }
        }
        Ok(())
    }

    /// Cross-`Promise.all` taint/egress barrier.
    /// Returns `true` when an outbound tool call inside a tainted batch must be
    /// forced through explicit user approval before executing.
    #[inline]
    pub fn check_taint_egress_barrier(
        taint_batch: bool,
        is_outbound_tool: bool,
        already_approved: bool,
    ) -> bool {
        taint_batch && is_outbound_tool && !already_approved
    }

    /// Promotes a pending inbox item to a new priority while preserving its original ID.
    pub fn promote_inbox_item<T: DurableTx>(
        tx: &mut T,
        conv_id: ConversationId,
        inbox_id: u64,
        new_priority: crate::types::InboxPriority,
    ) -> Result<bool, DurableError> {
        let pending = tx.pending_inbox(conv_id)?;
        let Some(mut item) = pending.into_iter().find(|i| i.id == inbox_id) else {
            return Ok(false);
        };
        if item.priority == new_priority {
            return Ok(true);
        }
        item.priority = new_priority;
        tx.save_inbox(&item)?;
        Ok(true)
    }

    /// Spawns a nested tool call under `owner_task_id` using `CallMemo` keyed dedup.
    /// If the memo already holds a finished result, returns it immediately without
    /// spawning a new task (deterministic replay).
    ///
    /// When `taint_batch && is_outbound`, the cross-`Promise.all` egress barrier
    /// forces `DecisionKind::Approval` regardless of `requires_approval`.
    #[allow(clippy::too_many_arguments)]
    pub fn memo_lookup_or_spawn_tool<T: DurableTx>(
        tx: &mut T,
        owner_task_id: TaskId,
        conv_id: ConversationId,
        memo_key: &str,
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        replay: ReplayPolicy,
        taint_batch: bool,
        is_outbound: bool,
        requires_approval: bool,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<MemoDispatchResult, DurableError> {
        if let Some(memo) = tx.get_memo(owner_task_id, memo_key)? {
            if let Some(result) = memo.result_blob {
                return Ok(MemoDispatchResult::Replayed(result));
            }
            if let Some(child_id) = memo.child_task_id {
                return Ok(MemoDispatchResult::AlreadyRunning(child_id));
            }
        }

        let needs_approval =
            requires_approval || Self::check_taint_egress_barrier(taint_batch, is_outbound, false);

        let child_id = tx.alloc_task_id()?;
        let mut pending_decision = None;
        let child_phase = if needs_approval {
            let did = DecisionId::new_v7();
            let skey = ShortName::from(did.to_hex());
            let title = if Self::check_taint_egress_barrier(taint_batch, is_outbound, requires_approval) {
                format!("Approve outbound tainted tool `{name}`")
            } else {
                format!("Approve nested tool `{name}`")
            };
            pending_decision = Some(DecisionRecord {
                id: did,
                task_id: Some(child_id),
                kind: DecisionKind::Approval,
                status: DecisionStatusCode::Pending,
                signal_key: skey.clone(),
                title,
                body: String::from_utf8_lossy(&args_json).into_owned(),
                resolution: None,
                created_at: now_ms,
                expires_at: None,
            });
            TaskPhase::Tool(ToolPhase::Parked {
                wait: ParkCondition::Signal {
                    keys: smallvec::smallvec![SignalWaitKey {
                        kind: SignalKind::DecisionResolved,
                        key: skey,
                    }],
                    deadline_ms: None,
                },
                call_id,
                name,
                args_json,
                replay,
                resume_to_intent: true,
            })
        } else {
            let args_hash = *blake3::hash(&args_json).as_bytes();
            actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                task_id: child_id,
                epoch: 1,
                call_id: call_id.clone(),
                name: name.clone(),
                args_json: args_json.clone(),
                replay,
            }));
            TaskPhase::Tool(ToolPhase::IntentCommitted {
                call_id,
                name,
                args_json,
                args_hash,
                replay,
                taint_batch,
            })
        };

        let child = TaskRecord {
            id: child_id,
            conversation_id: conv_id,
            owner_task_id: Some(owner_task_id),
            kind: TaskKind::Tool,
            version: 1,
            background: false,
            abort_requested: false,
            status: child_phase.derived_status(),
            epoch: 1,
            wake_at: child_phase.wake_at(),
            restarts: 0,
            phase: child_phase,
            started_at: Some(now_ms),
            ended_at: None,
        };
        tx.save_task(&child)?;
        if let Some(dec) = pending_decision {
            tx.save_decision(&dec)?;
        }
        tx.save_memo(&MemoEntry {
            task_id: owner_task_id,
            memo_key: ShortName::from(memo_key),
            child_task_id: Some(child_id),
            result_blob: None,
            created_at: now_ms,
        })?;

        Ok(MemoDispatchResult::Spawned {
            child_task_id: child_id,
            parked: needs_approval,
        })
    }

    /// Transitions a tool task after execution completes or requests a park.
    pub fn on_tool_completed<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
        expected_epoch: u64,
        completion: ToolCompletion,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut task) = tx.get_task(task_id)? else {
            return Ok(());
        };
        if task.epoch != expected_epoch || task.status == TaskStatus::Terminal {
            return Ok(());
        }
        let (call_id, name, args_json, replay) = match task.phase.clone() {
            TaskPhase::Tool(ToolPhase::IntentCommitted {
                call_id,
                name,
                args_json,
                replay,
                ..
            })
            | TaskPhase::Tool(ToolPhase::Executing {
                call_id,
                name,
                args_json,
                replay,
            }) => (call_id, name, args_json, replay),
            _ => return Ok(()),
        };

        match completion {
            ToolCompletion::Park { wait } => {
                task.epoch += 1;
                task.phase = TaskPhase::Tool(ToolPhase::Parked {
                    wait,
                    call_id,
                    name,
                    args_json,
                    replay,
                    resume_to_intent: true,
                });
                task.status = task.phase.derived_status();
                task.wake_at = task.phase.wake_at();
                tx.save_task(&task)?;
            }
            ToolCompletion::Crashed => {
                if replay == ReplayPolicy::Safe {
                    Self::bump_restart_or_fault(tx, &mut task, now_ms, actions)?;
                    if !task.phase.is_terminal() {
                        actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                            task_id,
                            epoch: task.epoch,
                            call_id,
                            name,
                            args_json,
                            replay,
                        }));
                    }
                } else {
                    Self::park_into_needs_review(tx, &mut task, call_id, name, args_json, now_ms)?;
                }
            }
            ToolCompletion::Failed { error } => {
                if Self::should_append_tool_result_entry(tx, &task)? {
                    Self::record_tool_result_entry(
                        tx,
                        &task,
                        &call_id,
                        &name,
                        Bytes::from(error.as_bytes().to_vec()),
                        true,
                        now_ms,
                    )?;
                }
                Self::finalize_task(tx, &mut task, TaskOutcome::Failed { error }, now_ms, actions)?;
            }
            ToolCompletion::Finished { output, is_error } => {
                let effective_output = if Self::should_append_tool_result_entry(tx, &task)? {
                    let mut out_text = String::from_utf8_lossy(&output).into_owned();
                    let mut eff_err = is_error;
                    if let Some(owner_id) = task.owner_task_id {
                        let (mut rt, prev_ver) = Self::load_gen_runtime(tx, owner_id)?;
                        rt.loop_guard.record_execution_bytes(
                            name.as_str(),
                            &args_json,
                            false,
                            false,
                            &mut out_text,
                            &mut eff_err,
                        );
                        Self::save_gen_runtime(tx, owner_id, prev_ver, &rt)?;
                    } else {
                        let entries = Self::load_conversation_context(tx, task.conversation_id)?;
                        let mut lg = LoopGuardState::from_entries(&entries);
                        let args_val: serde_json::Value = serde_json::from_slice(&args_json)
                            .unwrap_or_else(|_| serde_json::json!({}));
                        lg.record_execution(
                            name.as_str(),
                            &args_val,
                            false,
                            false,
                            &mut out_text,
                            &mut eff_err,
                        );
                    }
                    let eff_bytes = Bytes::from(out_text.into_bytes());
                    Self::record_tool_result_entry(
                        tx,
                        &task,
                        &call_id,
                        &name,
                        eff_bytes.clone(),
                        eff_err,
                        now_ms,
                    )?;
                    eff_bytes
                } else {
                    output
                };
                Self::finalize_task(
                    tx,
                    &mut task,
                    TaskOutcome::Completed {
                        result_bytes: effective_output,
                    },
                    now_ms,
                    actions,
                )?;
            }
        }
        Ok(())
    }

    /// Transitions a CodeMode script task when suspended or completed.
    pub fn on_codemode_completed<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
        expected_epoch: u64,
        completion: CodeModeCompletion,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut task) = tx.get_task(task_id)? else {
            return Ok(());
        };
        if task.epoch != expected_epoch || task.status == TaskStatus::Terminal {
            return Ok(());
        }
        let TaskPhase::CodeMode(CodeModePhase::Running { script, seed, virtual_now_ms }) = task.phase.clone() else {
            return Ok(());
        };
        match completion {
            CodeModeCompletion::SuspendOnChildren { wait_on } => {
                // Drop JS runtime (0 RAM) until any child settles.
                task.epoch += 1;
                task.phase = TaskPhase::CodeMode(CodeModePhase::Parked {
                    wait: ParkCondition::WaitTasks {
                        owner_scoped: false,
                        on: wait_on,
                        policy: WaitPolicy::Any,
                    },
                    script,
                    seed,
                    virtual_now_ms,
                });
                task.status = task.phase.derived_status();
                task.wake_at = None;
                tx.save_task(&task)?;
            }
            CodeModeCompletion::Finished { output, .. } => {
                Self::finalize_task(
                    tx,
                    &mut task,
                    TaskOutcome::Completed { result_bytes: output },
                    now_ms,
                    actions,
                )?;
            }
            CodeModeCompletion::Failed { error } => {
                Self::finalize_task(tx, &mut task, TaskOutcome::Failed { error }, now_ms, actions)?;
            }
        }
        Ok(())
    }

    /// Unified idempotent handler for all 5 `DecisionCard` kinds.
    pub fn resolve_decision<T: DurableTx>(
        tx: &mut T,
        decision_id: DecisionId,
        answer: DecisionAnswer,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<SignalDeliveryResult, DurableError> {
        let Some(mut dec) = tx.get_decision(decision_id)? else {
            return Ok(SignalDeliveryResult::NotFound);
        };
        match dec.status {
            DecisionStatusCode::Resolved => return Ok(SignalDeliveryResult::Duplicate),
            DecisionStatusCode::Expired => return Ok(SignalDeliveryResult::Expired),
            DecisionStatusCode::Pending => {}
        }
        if dec.expires_at.is_some_and(|exp| now_ms >= exp) {
            dec.status = DecisionStatusCode::Expired;
            tx.save_decision(&dec)?;
            return Ok(SignalDeliveryResult::Expired);
        }

        let Some(task_id) = dec.task_id else {
            dec.status = DecisionStatusCode::Resolved;
            dec.resolution = Some(answer);
            tx.save_decision(&dec)?;
            return Ok(SignalDeliveryResult::Delivered);
        };
        let Some(mut task) = tx.get_task(task_id)? else {
            return Ok(SignalDeliveryResult::Closed);
        };
        if task.status == TaskStatus::Terminal {
            dec.status = DecisionStatusCode::Resolved;
            dec.resolution = Some(answer);
            tx.save_decision(&dec)?;
            return Ok(SignalDeliveryResult::Closed);
        }

        // Persist signal durably first (idempotent duplicate protection).
        let sig_bytes = oka_store::encode_envelope(STATE_ENVELOPE_VERSION, &answer)?;
        if tx
            .get_signal(task_id, SignalKind::DecisionResolved, &dec.signal_key)?
            .is_some()
        {
            return Ok(SignalDeliveryResult::Duplicate);
        }
        tx.put_signal(
            task_id,
            SignalKind::DecisionResolved,
            &dec.signal_key,
            SignalStatus::Consumed,
            &sig_bytes,
            now_ms,
        )?;
        dec.status = DecisionStatusCode::Resolved;
        dec.resolution = Some(answer.clone());
        tx.save_decision(&dec)?;

        match task.phase.clone() {
            TaskPhase::Tool(ToolPhase::Parked {
                call_id,
                name,
                args_json,
                replay,
                resume_to_intent,
                ..
            }) => {
                let approved = !answer.skip && answer.option_id.as_deref() != Some("deny");
                if !approved {
                    let msg = Bytes::from_static(b"blocked by user decision");
                    Self::record_tool_result_entry(tx, &task, &call_id, &name, msg.clone(), true, now_ms)?;
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed {
                            error: ShortName::const_new("denied"),
                        },
                        now_ms,
                        actions,
                    )?;
                } else if resume_to_intent {
                    let hash = *blake3::hash(&args_json).as_bytes();
                    task.epoch += 1;
                    task.phase = TaskPhase::Tool(ToolPhase::IntentCommitted {
                        call_id: call_id.clone(),
                        name: name.clone(),
                        args_json: args_json.clone(),
                        args_hash: hash,
                        replay,
                        taint_batch: false,
                    });
                    task.status = task.phase.derived_status();
                    task.wake_at = None;
                    tx.save_task(&task)?;
                    actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                        task_id,
                        epoch: task.epoch,
                        call_id,
                        name,
                        args_json,
                        replay,
                    }));
                } else {
                    let out = answer
                        .custom_text
                        .map(|s| Bytes::from(s.into_bytes()))
                        .or(answer.verified_result)
                        .unwrap_or_else(|| Bytes::from_static(b"ok"));
                    Self::finalize_task(tx, &mut task, TaskOutcome::Completed { result_bytes: out }, now_ms, actions)?;
                }
            }
            TaskPhase::Tool(ToolPhase::NeedsReview {
                call_id,
                name,
                args_json,
                ..
            }) => match answer.review.unwrap_or(NeedsReviewResolution::Completed) {
                NeedsReviewResolution::Completed => {
                    let out = answer
                        .verified_result
                        .unwrap_or_else(|| Bytes::from_static(b"verified_completed"));
                    Self::record_tool_result_entry(tx, &task, &call_id, &name, out.clone(), false, now_ms)?;
                    Self::finalize_task(tx, &mut task, TaskOutcome::Completed { result_bytes: out }, now_ms, actions)?;
                }
                NeedsReviewResolution::Failed => {
                    let out = answer
                        .verified_result
                        .unwrap_or_else(|| Bytes::from_static(b"verified_failed"));
                    Self::record_tool_result_entry(tx, &task, &call_id, &name, out, true, now_ms)?;
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed {
                            error: ShortName::const_new("verified_failed"),
                        },
                        now_ms,
                        actions,
                    )?;
                }
                NeedsReviewResolution::NotExecuted => {
                    let hash = *blake3::hash(&args_json).as_bytes();
                    task.epoch += 1;
                    task.phase = TaskPhase::Tool(ToolPhase::IntentCommitted {
                        call_id: call_id.clone(),
                        name: name.clone(),
                        args_json: args_json.clone(),
                        args_hash: hash,
                        replay: ReplayPolicy::UnsafeExternal,
                        taint_batch: false,
                    });
                    task.status = task.phase.derived_status();
                    task.wake_at = None;
                    tx.save_task(&task)?;
                    actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                        task_id,
                        epoch: task.epoch,
                        call_id,
                        name,
                        args_json,
                        replay: ReplayPolicy::UnsafeExternal,
                    }));
                }
            },
            TaskPhase::Generation(GenerationPhase::AwaitingDecision { resume, .. }) => {
                task.epoch += 1;
                if let GenerationPhase::Requesting { model, cutoff, .. } = *resume {
                    let next_cutoff = if answer.option_id.as_deref() == Some("continue") {
                        let seq = tx.alloc_seq()?;
                        let eid = tx.alloc_entry_id()?;
                        tx.append_entry(&EntryRecord {
                            id: eid,
                            conversation_id: task.conversation_id,
                            seq,
                            kind: EntryKind::User,
                            token_est: 8,
                            by_task_id: None,
                            canonical: CanonicalEntry::text(eid, CanonicalRole::User, "Continue from where you stopped."),
                            created_at: now_ms,
                        })?;
                        eid
                    } else {
                        cutoff
                    };
                    task.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                        attempt: 1,
                        cutoff: next_cutoff,
                        model: model.clone(),
                    });
                    task.status = task.phase.derived_status();
                    tx.save_task(&task)?;
                    actions.push(EngineAction::CallLlm {
                        conversation_id: task.conversation_id,
                        task_id,
                        epoch: task.epoch,
                        model,
                        cutoff: next_cutoff,
                        force_final_answer: false,
                    });
                }
            }
            _ => {}
        }

        Ok(SignalDeliveryResult::Delivered)
    }

    /// Tiered hybrid crash recovery executed when reopening a workspace.
    /// - `Parked` / `RetryBackoff` / `NeedsReview`: untouched (`restarts + 0`).
    /// - `Prepare` / `Requesting` / `Safe` tool: auto-resumed (`restarts + 1`, fault at `restart_limit`).
    /// - `UnsafeExternal` tool past `IntentCommitted`: auto-parked into `DecisionCard::NeedsReview` (`restarts + 0`).
    pub fn recover_on_open<T: DurableTx>(
        tx: &mut T,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<RecoveryReport, DurableError> {
        let mut report = RecoveryReport::default();
        let live = tx.live_tasks()?;
        for mut task in live {
            if task.abort_requested {
                Self::abort_task_internal(tx, &mut task, now_ms, actions)?;
                report.aborted += 1;
                continue;
            }
            match task.phase.clone() {
                TaskPhase::Generation(GenerationPhase::Parked { .. })
                | TaskPhase::Generation(GenerationPhase::RetryBackoff { .. })
                | TaskPhase::Generation(GenerationPhase::AwaitingDecision { .. })
                | TaskPhase::Tool(ToolPhase::Parked { .. })
                | TaskPhase::Tool(ToolPhase::NeedsReview { .. })
                | TaskPhase::CodeMode(CodeModePhase::Parked { .. }) => {
                    report.stayed_parked += 1;
                }
                TaskPhase::Generation(GenerationPhase::Requesting { cutoff, model, .. }) => {
                    Self::bump_restart_or_fault(tx, &mut task, now_ms, actions)?;
                    if !task.phase.is_terminal() {
                        actions.push(EngineAction::CallLlm {
                            conversation_id: task.conversation_id,
                            task_id: task.id,
                            epoch: task.epoch,
                            model,
                            cutoff,
                            force_final_answer: false,
                        });
                        report.auto_resumed += 1;
                    } else {
                        report.faulted += 1;
                    }
                }
                TaskPhase::Tool(ToolPhase::IntentCommitted {
                    call_id,
                    name,
                    args_json,
                    replay,
                    ..
                })
                | TaskPhase::Tool(ToolPhase::Executing {
                    call_id,
                    name,
                    args_json,
                    replay,
                }) => match replay {
                    ReplayPolicy::Safe => {
                        Self::bump_restart_or_fault(tx, &mut task, now_ms, actions)?;
                        if !task.phase.is_terminal() {
                            actions.push(EngineAction::ExecuteTool(PendingToolDispatch {
                                task_id: task.id,
                                epoch: task.epoch,
                                call_id,
                                name,
                                args_json,
                                replay,
                            }));
                            report.auto_resumed += 1;
                        } else {
                            report.faulted += 1;
                        }
                    }
                    ReplayPolicy::UnsafeExternal => {
                        Self::park_into_needs_review(tx, &mut task, call_id, name, args_json, now_ms)?;
                        report.needs_review += 1;
                    }
                },
                TaskPhase::CodeMode(CodeModePhase::Running {
                    script,
                    seed,
                    virtual_now_ms,
                }) => {
                    Self::bump_restart_or_fault(tx, &mut task, now_ms, actions)?;
                    if !task.phase.is_terminal() {
                        let replay_journal = tx
                            .list_memos(task.id)?
                            .into_iter()
                            .filter_map(|m| {
                                m.result_blob.map(|r| MemoReplayEntry {
                                    memo_key: m.memo_key,
                                    result: r,
                                })
                            })
                            .collect();
                        actions.push(EngineAction::RunCodeMode {
                            conversation_id: task.conversation_id,
                            task_id: task.id,
                            epoch: task.epoch,
                            script,
                            seed,
                            virtual_now_ms,
                            replay_journal,
                        });
                        report.auto_resumed += 1;
                    } else {
                        report.faulted += 1;
                    }
                }
                TaskPhase::Generation(GenerationPhase::Prepare { attempt, .. }) => {
                    if !tx.has_live_owned_child(task.id)? {
                        let conv = tx
                            .get_conversation(task.conversation_id)?
                            .ok_or(DurableError::ConversationNotFound(task.conversation_id))?;
                        let cutoff = tx
                            .latest_entry_id(task.conversation_id)?
                            .unwrap_or(EntryId(0));
                        Self::bump_restart_or_fault(tx, &mut task, now_ms, actions)?;
                        if !task.phase.is_terminal() {
                            task.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                                attempt,
                                cutoff,
                                model: conv.agent.model.clone(),
                            });
                            task.status = task.phase.derived_status();
                            task.wake_at = None;
                            tx.save_task(&task)?;
                            actions.push(EngineAction::CallLlm {
                                conversation_id: task.conversation_id,
                                task_id: task.id,
                                epoch: task.epoch,
                                model: conv.agent.model,
                                cutoff,
                                force_final_answer: false,
                            });
                            report.auto_resumed += 1;
                        } else {
                            report.faulted += 1;
                        }
                    } else {
                        report.stayed_parked += 1;
                    }
                }
                TaskPhase::Compaction { done: false, .. } => {
                    // Crashed in-flight compaction MUST fail cleanly without corrupting transcript
                    // and wake parent `GenerationPhase::Prepare` so generation proceeds unblocked.
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed {
                            error: ShortName::const_new("compaction_crashed"),
                        },
                        now_ms,
                        actions,
                    )?;
                    report.faulted += 1;
                }
                TaskPhase::Generation(GenerationPhase::AfterRun { answer, .. }) => {
                    if !tx.has_live_owned_child(task.id)? {
                        if let Some(next_in) = tx.pop_next_inbox(task.conversation_id, true, now_ms)? {
                            let conv = tx
                                .get_conversation(task.conversation_id)?
                                .ok_or(DurableError::ConversationNotFound(task.conversation_id))?;
                            let fseq = tx.alloc_seq()?;
                            let feid = tx.alloc_entry_id()?;
                            tx.append_entry(&EntryRecord {
                                id: feid,
                                conversation_id: task.conversation_id,
                                seq: fseq,
                                kind: EntryKind::User,
                                token_est: (next_in.content.len() as u32 / 4).max(1),
                                by_task_id: None,
                                canonical: CanonicalEntry::text(
                                    feid,
                                    CanonicalRole::User,
                                    next_in.content,
                                ),
                                created_at: now_ms,
                            })?;
                            Self::reset_gen_loop_guard_on_followup(tx, task.id)?;
                            task.epoch += 1;
                            task.restarts = 0;
                            task.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                                attempt: 1,
                                cutoff: feid,
                                model: conv.agent.model.clone(),
                            });
                            task.status = task.phase.derived_status();
                            tx.save_task(&task)?;
                            actions.push(EngineAction::CallLlm {
                                conversation_id: task.conversation_id,
                                task_id: task.id,
                                epoch: task.epoch,
                                model: conv.agent.model,
                                cutoff: feid,
                                force_final_answer: false,
                            });
                        } else {
                            Self::finalize_task(
                                tx,
                                &mut task,
                                TaskOutcome::Completed {
                                    result_bytes: Bytes::from(answer.0.to_le_bytes().to_vec()),
                                },
                                now_ms,
                                actions,
                            )?;
                        }
                        report.auto_resumed += 1;
                    } else {
                        report.stayed_parked += 1;
                    }
                }
                _ => {}
            }
        }
        Ok(report)
    }

    /// Wakes due timers, retry backoffs, and expired signal deadlines.
    pub fn tick<T: DurableTx>(
        tx: &mut T,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<usize, DurableError> {
        let due = tx.due_sleeping_tasks(now_ms)?;
        let count = due.len();
        for mut task in due {
            match task.phase.clone() {
                TaskPhase::Generation(GenerationPhase::RetryBackoff { attempt, .. }) => {
                    let conv = tx
                        .get_conversation(task.conversation_id)?
                        .ok_or(DurableError::ConversationNotFound(task.conversation_id))?;
                    let cutoff = tx.latest_entry_id(task.conversation_id)?.unwrap_or(EntryId(0));
                    task.epoch += 1;
                    task.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                        attempt,
                        cutoff,
                        model: conv.agent.model.clone(),
                    });
                    task.status = task.phase.derived_status();
                    task.wake_at = None;
                    tx.save_task(&task)?;
                    actions.push(EngineAction::CallLlm {
                        conversation_id: task.conversation_id,
                        task_id: task.id,
                        epoch: task.epoch,
                        model: conv.agent.model,
                        cutoff,
                        force_final_answer: false,
                    });
                }
                TaskPhase::Tool(ToolPhase::Parked {
                    wait: ParkCondition::Timer { .. },
                    ..
                }) => {
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Completed {
                            result_bytes: Bytes::from_static(b"timer_fired"),
                        },
                        now_ms,
                        actions,
                    )?;
                }
                TaskPhase::Tool(ToolPhase::Parked {
                    wait: ParkCondition::Signal { keys, .. },
                    ..
                }) => {
                    for k in keys {
                        tx.put_signal(task.id, k.kind, &k.key, SignalStatus::Expired, &[], now_ms)?;
                    }
                    Self::finalize_task(
                        tx,
                        &mut task,
                        TaskOutcome::Failed {
                            error: ShortName::const_new("signal_expired"),
                        },
                        now_ms,
                        actions,
                    )?;
                }
                _ => {}
            }
        }
        Ok(count)
    }

    /// Bottom-up structured abort respecting `background: true` boundaries.
    pub fn abort_task<T: DurableTx>(
        tx: &mut T,
        task_id: TaskId,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let Some(mut task) = tx.get_task(task_id)? else {
            return Ok(());
        };
        if task.status == TaskStatus::Terminal {
            return Ok(());
        }
        Self::abort_task_internal(tx, &mut task, now_ms, actions)
    }

    pub fn abort_conversation<T: DurableTx>(
        tx: &mut T,
        conv_id: ConversationId,
        include_background: bool,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<Vec<InboxRecord>, DurableError> {
        let withdrawn = tx.withdraw_inbox_on_abort(conv_id, now_ms)?;
        let live = tx.live_tasks_for_conversation(conv_id)?;
        for mut task in live {
            if task.owner_task_id.is_none() && (include_background || !task.background) {
                Self::abort_task_internal(tx, &mut task, now_ms, actions)?;
            }
        }
        Ok(withdrawn)
    }

    fn abort_task_internal<T: DurableTx>(
        tx: &mut T,
        task: &mut TaskRecord,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        task.abort_requested = true;
        let children = tx.live_owned_children(task.id)?;
        let mut live_non_bg = 0usize;
        for mut child in children {
            if !child.background {
                live_non_bg += 1;
                Self::abort_task_internal(tx, &mut child, now_ms, actions)?;
            }
        }
        // Hold in `Completing` only if non-background child is still alive (unlikely in sync abort).
        if live_non_bg > 0 && tx.has_live_owned_child(task.id)? {
            task.epoch += 1;
            task.status = TaskStatus::Completing;
            task.phase = match task.kind {
                TaskKind::Generation => TaskPhase::Generation(GenerationPhase::Completing {
                    held_outcome: TaskOutcome::Aborted,
                }),
                TaskKind::CodeMode => TaskPhase::CodeMode(CodeModePhase::Completing {
                    held_outcome: TaskOutcome::Aborted,
                }),
                _ => TaskPhase::Tool(ToolPhase::Completing {
                    held_outcome: TaskOutcome::Aborted,
                }),
            };
            task.wake_at = None;
            tx.save_task(task)?;
            return Ok(());
        }
        Self::finalize_task(tx, task, TaskOutcome::Aborted, now_ms, actions)
    }

    /// Finalizes a task atomically: retires task-scoped docs and wakes parent in O(1).
    pub fn finalize_task<T: DurableTx>(
        tx: &mut T,
        task: &mut TaskRecord,
        outcome: TaskOutcome,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        task.epoch += 1;
        task.status = TaskStatus::Terminal;
        task.wake_at = None;
        task.ended_at = Some(now_ms);
        task.phase = match task.kind {
            TaskKind::Generation => TaskPhase::Generation(GenerationPhase::Terminal(outcome.clone())),
            TaskKind::CodeMode => TaskPhase::CodeMode(CodeModePhase::Terminal(outcome.clone())),
            TaskKind::Compaction => TaskPhase::Compaction {
                done: true,
                result: Some(outcome.clone()),
            },
            TaskKind::Custom => TaskPhase::Custom {
                phase: ShortName::const_new("done"),
                payload: Bytes::new(),
                terminal: Some(outcome.clone()),
            },
            TaskKind::Tool => TaskPhase::Tool(ToolPhase::Terminal(outcome.clone())),
        };
        let had_docs = tx
            .get_task_header(task.id)?
            .is_some_and(|(_, _, flags)| (flags & TASK_FLAG_HAS_DOCS) != 0);
        tx.save_task(task)?;
        if had_docs {
            tx.retire_task_docs(task.id)?;
        }

        // Update owner's memo if this task was spawned via CallMemo.
        if let Some(owner_id) = task.owner_task_id {
            Self::notify_parent_on_child_terminal(tx, owner_id, task.id, &outcome, now_ms, actions)?;
        }
        Ok(())
    }

    fn should_append_tool_result_entry<T: DurableTx>(
        tx: &T,
        task: &TaskRecord,
    ) -> Result<bool, DurableError> {
        match task.owner_task_id {
            None => Ok(true),
            Some(oid) => Ok(matches!(
                tx.get_task_header(oid)?,
                Some((TaskKind::Generation, _, _))
            )),
        }
    }

    fn notify_parent_on_child_terminal<T: DurableTx>(
        tx: &mut T,
        owner_id: TaskId,
        child_id: TaskId,
        outcome: &TaskOutcome,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        // Zero-BLOB header read avoids decoding parent state_blob on every sibling finish.
        let Some((pkind, pstatus, pflags)) = tx.get_task_header(owner_id)? else {
            return Ok(());
        };
        if pstatus == TaskStatus::Terminal {
            return Ok(());
        }

        // O(1) indexed memo completion update only when parent actually created memos.
        if (pflags & TASK_FLAG_HAS_MEMOS) != 0 {
            if let TaskOutcome::Completed { result_bytes } = outcome {
                let _ = tx.set_memo_result_for_child(owner_id, child_id, result_bytes)?;
            }
        }

        // Fast exit: for non-CodeMode parents, if any sibling is still live we NEVER
        // need to read or deserialize the parent's `state_blob`!
        if pkind != TaskKind::CodeMode && tx.has_live_owned_child(owner_id)? {
            return Ok(());
        }

        let Some(mut parent) = tx.get_task(owner_id)? else {
            return Ok(());
        };
        if parent.status == TaskStatus::Terminal {
            return Ok(());
        }

        match parent.phase.clone() {
            TaskPhase::Generation(GenerationPhase::Prepare {
                attempt,
                compact_wait: Some(cid),
            }) if cid == child_id => {
                // Whether compaction succeeded or failed, recover/advance generation cleanly!
                let conv = tx
                    .get_conversation(parent.conversation_id)?
                    .ok_or(DurableError::ConversationNotFound(parent.conversation_id))?;
                let cutoff = tx
                    .latest_entry_id(parent.conversation_id)?
                    .unwrap_or(EntryId(0));
                parent.epoch += 1;
                parent.restarts = 0;
                parent.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                    attempt,
                    cutoff,
                    model: conv.agent.model.clone(),
                });
                parent.status = parent.phase.derived_status();
                tx.save_task(&parent)?;
                actions.push(EngineAction::CallLlm {
                    conversation_id: parent.conversation_id,
                    task_id: owner_id,
                    epoch: parent.epoch,
                    model: conv.agent.model,
                    cutoff,
                    force_final_answer: false,
                });
            }
            TaskPhase::Generation(GenerationPhase::AfterRun { answer, .. }) => {
                // All afterRun hooks have settled. If any hook injected a follow-up into inbox,
                // continue the generation loop; otherwise finalize with the preserved answer!
                if let Some(next_in) = tx.pop_next_inbox(parent.conversation_id, true, now_ms)? {
                    let conv = tx
                        .get_conversation(parent.conversation_id)?
                        .ok_or(DurableError::ConversationNotFound(parent.conversation_id))?;
                    let fseq = tx.alloc_seq()?;
                    let feid = tx.alloc_entry_id()?;
                    tx.append_entry(&EntryRecord {
                        id: feid,
                        conversation_id: parent.conversation_id,
                        seq: fseq,
                        kind: EntryKind::User,
                        token_est: (next_in.content.len() as u32 / 4).max(1),
                        by_task_id: None,
                        canonical: CanonicalEntry::text(feid, CanonicalRole::User, next_in.content),
                        created_at: now_ms,
                    })?;
                    Self::reset_gen_loop_guard_on_followup(tx, owner_id)?;
                    parent.epoch += 1;
                    parent.restarts = 0;
                    parent.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                        attempt: 1,
                        cutoff: feid,
                        model: conv.agent.model.clone(),
                    });
                    parent.status = parent.phase.derived_status();
                    tx.save_task(&parent)?;
                    actions.push(EngineAction::CallLlm {
                        conversation_id: parent.conversation_id,
                        task_id: owner_id,
                        epoch: parent.epoch,
                        model: conv.agent.model,
                        cutoff: feid,
                        force_final_answer: false,
                    });
                } else {
                    Self::finalize_task(
                        tx,
                        &mut parent,
                        TaskOutcome::Completed {
                            result_bytes: Bytes::from(answer.0.to_le_bytes().to_vec()),
                        },
                        now_ms,
                        actions,
                    )?;
                }
            }
            TaskPhase::Generation(GenerationPhase::RunningTools { .. }) => {
                // O(1) indexed check already passed above; read compact runtime state instead of scanning history.
                let conv = tx
                    .get_conversation(parent.conversation_id)?
                    .ok_or(DurableError::ConversationNotFound(parent.conversation_id))?;
                let (rt, _) = Self::load_gen_runtime(tx, owner_id)?;
                let assistant_steps = rt.assistant_steps as usize;
                if conv.agent.max_steps > 0 && assistant_steps >= conv.agent.max_steps as usize {
                    Self::finalize_task(
                        tx,
                        &mut parent,
                        TaskOutcome::Faulted {
                            reason: FaultReason::MaxSteps,
                        },
                        now_ms,
                        actions,
                    )?;
                    return Ok(());
                }
                let force_final_answer = rt.loop_guard.force_final_answer
                    || (conv.agent.max_steps > 0
                        && assistant_steps + 1 >= conv.agent.max_steps as usize);
                let cutoff = tx.latest_entry_id(parent.conversation_id)?.unwrap_or(EntryId(0));
                parent.epoch += 1;
                parent.restarts = 0;
                parent.phase = TaskPhase::Generation(GenerationPhase::Requesting {
                    attempt: 1,
                    cutoff,
                    model: conv.agent.model.clone(),
                });
                parent.status = parent.phase.derived_status();
                tx.save_task(&parent)?;
                actions.push(EngineAction::CallLlm {
                    conversation_id: parent.conversation_id,
                    task_id: owner_id,
                    epoch: parent.epoch,
                    model: conv.agent.model,
                    cutoff,
                    force_final_answer,
                });
            }
            TaskPhase::CodeMode(CodeModePhase::Parked {
                wait: ParkCondition::WaitTasks { policy, .. },
                script,
                seed,
                virtual_now_ms,
            }) => {
                let should_wake = match policy {
                    WaitPolicy::Any => true,
                    WaitPolicy::FailFast => !matches!(outcome, TaskOutcome::Completed { .. })
                        || !tx.has_live_owned_child(owner_id)?,
                    WaitPolicy::AllSettled => !tx.has_live_owned_child(owner_id)?,
                };
                if should_wake {
                    let replay_journal = tx
                        .list_memos(owner_id)?
                        .into_iter()
                        .filter_map(|m| {
                            m.result_blob.map(|r| MemoReplayEntry {
                                memo_key: m.memo_key,
                                result: r,
                            })
                        })
                        .collect();
                    parent.epoch += 1;
                    parent.phase = TaskPhase::CodeMode(CodeModePhase::Running {
                        script: script.clone(),
                        seed,
                        virtual_now_ms,
                    });
                    parent.status = parent.phase.derived_status();
                    tx.save_task(&parent)?;
                    actions.push(EngineAction::RunCodeMode {
                        conversation_id: parent.conversation_id,
                        task_id: owner_id,
                        epoch: parent.epoch,
                        script,
                        seed,
                        virtual_now_ms,
                        replay_journal,
                    });
                }
            }
            TaskPhase::Generation(GenerationPhase::Completing { held_outcome })
            | TaskPhase::Tool(ToolPhase::Completing { held_outcome })
            | TaskPhase::CodeMode(CodeModePhase::Completing { held_outcome }) => {
                if !tx.has_live_owned_child(owner_id)? {
                    Self::finalize_task(tx, &mut parent, held_outcome, now_ms, actions)?;
                }
            }
            _ => {
                // O(1) generic fanout completion for parent tool/custom tasks waiting on children.
                if parent.status == TaskStatus::Waiting && !tx.has_live_owned_child(owner_id)? {
                    Self::finalize_task(
                        tx,
                        &mut parent,
                        TaskOutcome::Completed {
                            result_bytes: Bytes::from_static(b"children_settled"),
                        },
                        now_ms,
                        actions,
                    )?;
                }
            }
        }
        Ok(())
    }

    fn bump_restart_or_fault<T: DurableTx>(
        tx: &mut T,
        task: &mut TaskRecord,
        now_ms: i64,
        actions: &mut SmallVec<[EngineAction; 16]>,
    ) -> Result<(), DurableError> {
        let limit = tx
            .get_conversation(task.conversation_id)?
            .map(|c| c.agent.restart_limit)
            .unwrap_or(crate::types::DEFAULT_RESTART_LIMIT);
        task.restarts += 1;
        task.epoch += 1;
        if task.restarts >= limit {
            Self::finalize_task(
                tx,
                task,
                TaskOutcome::Faulted {
                    reason: FaultReason::RestartLimit,
                },
                now_ms,
                actions,
            )?;
        } else {
            tx.save_task(task)?;
        }
        Ok(())
    }

    fn park_into_needs_review<T: DurableTx>(
        tx: &mut T,
        task: &mut TaskRecord,
        call_id: ShortName,
        name: ShortName,
        args_json: Bytes,
        now_ms: i64,
    ) -> Result<(), DurableError> {
        let did = DecisionId::new_v7();
        let skey = ShortName::from(did.to_hex());
        let effect_key = ShortName::from(format!("eff:{}:{}", task.id.0, call_id));
        tx.save_decision(&DecisionRecord {
            id: did,
            task_id: Some(task.id),
            kind: DecisionKind::NeedsReview,
            status: DecisionStatusCode::Pending,
            signal_key: skey,
            title: format!("Verify interrupted `{name}`"),
            body: format!(
                "Non-idempotent call `{call_id}` ({effect_key}) was interrupted after intent commit. Verify external state before resuming."
            ),
            resolution: None,
            created_at: now_ms,
            expires_at: None,
        })?;
        task.epoch += 1;
        task.phase = TaskPhase::Tool(ToolPhase::NeedsReview {
            decision_id: did,
            call_id,
            name,
            effect_key,
            args_json,
        });
        task.status = task.phase.derived_status();
        task.wake_at = None;
        tx.save_task(task)?;
        Ok(())
    }

    fn record_tool_result_entry<T: DurableTx>(
        tx: &mut T,
        task: &TaskRecord,
        call_id: &ShortName,
        name: &ShortName,
        output: Bytes,
        is_error: bool,
        now_ms: i64,
    ) -> Result<EntryId, DurableError> {
        let seq = tx.alloc_seq()?;
        let eid = tx.alloc_entry_id()?;
        let token_est = (output.len() as u32 / 4).max(1);
        let mut blocks = SmallVec::new();
        blocks.push(CanonicalBlock::ToolResult {
            call_id: call_id.clone(),
            name: name.clone(),
            output_bytes: output,
            is_error,
        });
        tx.append_entry(&EntryRecord {
            id: eid,
            conversation_id: task.conversation_id,
            seq,
            kind: EntryKind::ToolResult,
            token_est,
            by_task_id: Some(task.id),
            canonical: CanonicalEntry {
                id: eid,
                role: CanonicalRole::ToolResult,
                blocks,
                token_est,
            },
            created_at: now_ms,
        })?;
        Ok(eid)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MemoDispatchResult {
    Replayed(Bytes),
    AlreadyRunning(TaskId),
    Spawned { child_task_id: TaskId, parked: bool },
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RecoveryReport {
    pub stayed_parked: usize,
    pub auto_resumed: usize,
    pub needs_review: usize,
    pub faulted: usize,
    pub aborted: usize,
}

fn extract_text_blocks(blocks: &[CanonicalBlock]) -> String {
    let mut parts = Vec::new();
    for b in blocks {
        if let CanonicalBlock::Text(bytes) = b {
            let s = String::from_utf8_lossy(bytes);
            if !s.is_empty() {
                parts.push(s.into_owned());
            }
        }
    }
    parts.join("\n")
}
