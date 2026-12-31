use std::collections::BTreeMap;

use bytes::Bytes;
use oka_store::{
    append_event_log, decode_envelope, encode_envelope, ConversationId, DbCounters, DecisionId,
    EntryId, Seq, ShortName, TaskId,
};
use rusqlite::{params, OptionalExtension, Transaction};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::types::{
    decision_kind_from_u8, decision_kind_to_u8, ConversationAgentConfig,
    ConversationAgentConfigV1, ConversationRecord, DecisionAnswer, DecisionRecord,
    DecisionStatusCode, DurableDocChain, DurableDocEntry, DurableDocScope, DurableError,
    EntryKind, EntryRecord, InboxPriority, InboxRecord, MemoEntry, SignalKind, SignalStatus,
    TaskKind, TaskPhase, TaskRecord, TaskStatus, AGENT_CONFIG_ENVELOPE_VERSION,
    STATE_ENVELOPE_VERSION,
};

pub const TASK_FLAG_BACKGROUND: u8 = 1 << 0;
pub const TASK_FLAG_HAS_DOCS: u8 = 1 << 1;
pub const TASK_FLAG_HAS_MEMOS: u8 = 1 << 2;

/// Pure synchronous transaction interface for `DurableEngine`.
/// Implemented by both `SqliteDurableTx` (real persistence) and
/// `MemDurableStore` (microsecond DST & unit tests).
pub trait DurableTx {
    fn alloc_seq(&mut self) -> Result<Seq, DurableError>;
    fn alloc_conversation_id(&mut self) -> Result<ConversationId, DurableError>;
    fn alloc_entry_id(&mut self) -> Result<EntryId, DurableError>;
    fn alloc_task_id(&mut self) -> Result<TaskId, DurableError>;
    fn alloc_inbox_id(&mut self) -> Result<u64, DurableError>;

    fn get_conversation(&self, id: ConversationId) -> Result<Option<ConversationRecord>, DurableError>;
    fn save_conversation(&mut self, rec: &ConversationRecord) -> Result<(), DurableError>;

    fn append_entry(&mut self, rec: &EntryRecord) -> Result<(), DurableError>;
    fn get_entry(&self, id: EntryId) -> Result<Option<EntryRecord>, DurableError>;
    /// O(1) rightmost B-tree lookup for the latest visible EntryId (walks fork parent only if empty).
    fn latest_entry_id(&self, conv_id: ConversationId) -> Result<Option<EntryId>, DurableError>;
    fn list_entries_for_conversation(
        &self,
        conv_id: ConversationId,
        max_entry_id: Option<EntryId>,
    ) -> Result<Vec<EntryRecord>, DurableError>;

    fn get_task(&self, id: TaskId) -> Result<Option<TaskRecord>, DurableError>;
    /// Zero-BLOB header read returning `(kind, status, flags)`.
    fn get_task_header(&self, id: TaskId) -> Result<Option<(TaskKind, TaskStatus, u8)>, DurableError>;
    fn save_task(&mut self, rec: &TaskRecord) -> Result<(), DurableError>;
    fn live_tasks(&self) -> Result<Vec<TaskRecord>, DurableError>;
    fn live_tasks_for_conversation(&self, conv_id: ConversationId) -> Result<Vec<TaskRecord>, DurableError>;
    fn live_owned_children(&self, owner: TaskId) -> Result<Vec<TaskRecord>, DurableError>;
    /// O(1) indexed check used by fanout completions to avoid O(N^2) scans.
    fn has_live_owned_child(&self, owner: TaskId) -> Result<bool, DurableError>;
    fn due_sleeping_tasks(&self, now_ms: i64) -> Result<Vec<TaskRecord>, DurableError>;
    fn earliest_wake_at(&self) -> Result<Option<i64>, DurableError>;

    fn get_signal(
        &self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
    ) -> Result<Option<(SignalStatus, Bytes)>, DurableError>;
    fn put_signal(
        &mut self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
        status: SignalStatus,
        payload: &[u8],
        now_ms: i64,
    ) -> Result<(), DurableError>;

    fn get_memo(&self, task_id: TaskId, memo_key: &str) -> Result<Option<MemoEntry>, DurableError>;
    fn save_memo(&mut self, entry: &MemoEntry) -> Result<(), DurableError>;
    fn set_memo_result_for_child(
        &mut self,
        owner_task_id: TaskId,
        child_task_id: TaskId,
        result: &[u8],
    ) -> Result<bool, DurableError>;
    fn list_memos(&self, task_id: TaskId) -> Result<Vec<MemoEntry>, DurableError>;

    fn get_doc(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
    ) -> Result<Option<(u32, Seq, Bytes)>, DurableError>;
    fn put_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError>;
    /// Snapshot-only doc write skipping `durable_doc_deltas` history for high-frequency internal state.
    fn put_ephemeral_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError> {
        self.put_doc(scope, scope_id, doc_kind, version, seq, payload)
    }
    /// Appends an incremental delta entry to the rewindable `DurableDoc` chain.
    fn append_doc_delta(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        delta_payload: &[u8],
    ) -> Result<(), DurableError>;
    /// Reads the `DurableDoc` chain as of `as_of_seq` (latest snapshot `<= as_of_seq` + deltas tail).
    fn get_doc_as_of(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        as_of_seq: Seq,
    ) -> Result<Option<DurableDocChain>, DurableError>;
    /// Returns all doc snapshots & deltas strictly after `after_seq` in ascending `seq` order.
    fn read_doc_deltas_since(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        after_seq: Seq,
    ) -> Result<Vec<DurableDocEntry>, DurableError>;
    fn retire_task_docs(&mut self, task_id: TaskId) -> Result<usize, DurableError>;

    fn get_decision(&self, id: DecisionId) -> Result<Option<DecisionRecord>, DurableError>;
    fn save_decision(&mut self, rec: &DecisionRecord) -> Result<(), DurableError>;
    fn pending_decisions(&self) -> Result<Vec<DecisionRecord>, DurableError>;

    fn find_inbox_by_key(
        &self,
        conv_id: ConversationId,
        key: &str,
    ) -> Result<Option<InboxRecord>, DurableError>;
    fn save_inbox(&mut self, rec: &InboxRecord) -> Result<(), DurableError>;
    fn pop_next_inbox(
        &mut self,
        conv_id: ConversationId,
        allow_follow_up: bool,
        now_ms: i64,
    ) -> Result<Option<InboxRecord>, DurableError>;
    fn pending_inbox(&self, conv_id: ConversationId) -> Result<Vec<InboxRecord>, DurableError>;
    fn withdraw_inbox_on_abort(&mut self, conv_id: ConversationId, now_ms: i64) -> Result<Vec<InboxRecord>, DurableError>;

    fn append_event(&mut self, seq: Seq, event_type: &str, payload: &[u8], now_ms: i64) -> Result<(), DurableError>;
}

/// Real SQLite-backed transactional storage reusing cached prepared statements
/// and write-behind `DbCounters` (flushed once per transaction on commit).
pub struct SqliteDurableTx<'a> {
    tx: &'a Transaction<'a>,
    counters: &'a mut DbCounters,
}

impl<'a> SqliteDurableTx<'a> {
    pub fn new(tx: &'a Transaction<'a>, counters: &'a mut DbCounters) -> Self {
        Self { tx, counters }
    }

    fn decode_task_row(row: &rusqlite::Row<'_>) -> Result<TaskRecord, rusqlite::Error> {
        let id: i64 = row.get(0)?;
        let conv_id: i64 = row.get(1)?;
        let owner: Option<i64> = row.get(2)?;
        let kind: u8 = row.get(3)?;
        let version: u32 = row.get(4)?;
        let background: i64 = row.get(5)?;
        let abort_req: i64 = row.get(6)?;
        let status: u8 = row.get(7)?;
        let epoch: i64 = row.get(8)?;
        let wake_at: Option<i64> = row.get(9)?;
        let restarts: u32 = row.get(10)?;
        let state_blob: Vec<u8> = row.get(11)?;
        let started_at: Option<i64> = row.get(12)?;
        let ended_at: Option<i64> = row.get(13)?;

        let (_, phase): (u8, TaskPhase) = decode_envelope(&state_blob)
            .map_err(|e| rusqlite::Error::FromSqlConversionFailure(11, rusqlite::types::Type::Blob, Box::new(e)))?;

        Ok(TaskRecord {
            id: TaskId(id as u64),
            conversation_id: ConversationId(conv_id as u64),
            owner_task_id: owner.map(|v| TaskId(v as u64)),
            kind: TaskKind::from_u8(kind),
            version,
            background: (background & (TASK_FLAG_BACKGROUND as i64)) != 0,
            abort_requested: abort_req != 0,
            status: TaskStatus::from_u8(status),
            epoch: epoch as u64,
            wake_at,
            restarts,
            phase,
            started_at,
            ended_at,
        })
    }

    pub(crate) fn clear_doc_deltas(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
    ) -> Result<usize, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "DELETE FROM durable_doc_deltas
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3",
            )
            .map_err(oka_store::StoreError::from)?;
        let n = stmt
            .execute(params![scope as u8, scope_id as i64, doc_kind])
            .map_err(oka_store::StoreError::from)?;
        Ok(n)
    }
}

impl DurableTx for SqliteDurableTx<'_> {
    fn alloc_seq(&mut self) -> Result<Seq, DurableError> {
        Ok(self.counters.alloc_seq())
    }

    fn alloc_conversation_id(&mut self) -> Result<ConversationId, DurableError> {
        Ok(self.counters.alloc_conv_id())
    }

    fn alloc_entry_id(&mut self) -> Result<EntryId, DurableError> {
        Ok(self.counters.alloc_entry_id())
    }

    fn alloc_task_id(&mut self) -> Result<TaskId, DurableError> {
        Ok(self.counters.alloc_task_id())
    }

    fn alloc_inbox_id(&mut self) -> Result<u64, DurableError> {
        Ok(self.counters.alloc_inbox_id())
    }

    fn get_conversation(&self, id: ConversationId) -> Result<Option<ConversationRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, parent_id, fork_entry_id, owner_task_id, provider_session_uuid,
                        agent_blob, active_head_entry_id, created_at
                 FROM conversations WHERE id = ?1",
            )
            .map_err(oka_store::StoreError::from)?;
        let row = stmt
            .query_row(params![id.0 as i64], |r| {
                let uuid_blob: Vec<u8> = r.get(4)?;
                let mut uuid_arr = [0u8; 16];
                if uuid_blob.len() == 16 {
                    uuid_arr.copy_from_slice(&uuid_blob);
                }
                let agent_blob: Vec<u8> = r.get(5)?;
                let agent: ConversationAgentConfig = if agent_blob.first().copied() == Some(1) {
                    let (_, v1): (u8, ConversationAgentConfigV1) = decode_envelope(&agent_blob)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                5,
                                rusqlite::types::Type::Blob,
                                Box::new(e),
                            )
                        })?;
                    v1.into()
                } else {
                    let (_, v2): (u8, ConversationAgentConfig) = decode_envelope(&agent_blob)
                        .map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                5,
                                rusqlite::types::Type::Blob,
                                Box::new(e),
                            )
                        })?;
                    v2
                };
                Ok(ConversationRecord {
                    id: ConversationId(r.get::<_, i64>(0)? as u64),
                    parent_id: r.get::<_, Option<i64>>(1)?.map(|v| ConversationId(v as u64)),
                    fork_entry_id: r.get::<_, Option<i64>>(2)?.map(|v| EntryId(v as u64)),
                    owner_task_id: r.get::<_, Option<i64>>(3)?.map(|v| TaskId(v as u64)),
                    provider_session_uuid: uuid_arr,
                    agent,
                    active_head_entry_id: r.get::<_, Option<i64>>(6)?.map(|v| EntryId(v as u64)),
                    created_at: r.get(7)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?;
        Ok(row)
    }

    fn save_conversation(&mut self, rec: &ConversationRecord) -> Result<(), DurableError> {
        let agent_blob = encode_envelope(AGENT_CONFIG_ENVELOPE_VERSION, &rec.agent)?;
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO conversations (id, parent_id, fork_entry_id, owner_task_id,
                    provider_session_uuid, agent_blob, active_head_entry_id, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(id) DO UPDATE SET
                    agent_blob = excluded.agent_blob,
                    active_head_entry_id = excluded.active_head_entry_id",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            rec.id.0 as i64,
            rec.parent_id.map(|v| v.0 as i64),
            rec.fork_entry_id.map(|v| v.0 as i64),
            rec.owner_task_id.map(|v| v.0 as i64),
            &rec.provider_session_uuid[..],
            agent_blob,
            rec.active_head_entry_id.map(|v| v.0 as i64),
            rec.created_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn append_entry(&mut self, rec: &EntryRecord) -> Result<(), DurableError> {
        let payload_blob = encode_envelope(STATE_ENVELOPE_VERSION, &rec.canonical)?;
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO entries (id, conversation_id, seq, kind, token_est, by_task_id, payload_blob, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            rec.id.0 as i64,
            rec.conversation_id.0 as i64,
            rec.seq.0 as i64,
            rec.kind as u8,
            rec.token_est,
            rec.by_task_id.map(|v| v.0 as i64),
            payload_blob,
            rec.created_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn get_entry(&self, id: EntryId) -> Result<Option<EntryRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, seq, kind, token_est, by_task_id, payload_blob, created_at
                 FROM entries WHERE id = ?1",
            )
            .map_err(oka_store::StoreError::from)?;
        let row = stmt
            .query_row(params![id.0 as i64], |r| {
                let blob: Vec<u8> = r.get(6)?;
                let (_, canonical) = decode_envelope(&blob).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Blob, Box::new(e))
                })?;
                Ok(EntryRecord {
                    id: EntryId(r.get::<_, i64>(0)? as u64),
                    conversation_id: ConversationId(r.get::<_, i64>(1)? as u64),
                    seq: Seq(r.get::<_, i64>(2)? as u64),
                    kind: EntryKind::from_u8(r.get::<_, u8>(3)?),
                    token_est: r.get(4)?,
                    by_task_id: r.get::<_, Option<i64>>(5)?.map(|v| TaskId(v as u64)),
                    canonical,
                    created_at: r.get(7)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?;
        Ok(row)
    }

    fn latest_entry_id(&self, mut conv_id: ConversationId) -> Result<Option<EntryId>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT id FROM entries WHERE conversation_id = ?1 ORDER BY id DESC LIMIT 1")
            .map_err(oka_store::StoreError::from)?;
        let mut max_bound: Option<EntryId> = None;
        loop {
            let hit: Option<i64> = if let Some(limit) = max_bound {
                let mut bounded = self
                    .tx
                    .prepare_cached(
                        "SELECT id FROM entries WHERE conversation_id = ?1 AND id <= ?2 ORDER BY id DESC LIMIT 1",
                    )
                    .map_err(oka_store::StoreError::from)?;
                bounded
                    .query_row(params![conv_id.0 as i64, limit.0 as i64], |r| r.get(0))
                    .optional()
                    .map_err(oka_store::StoreError::from)?
            } else {
                stmt.query_row(params![conv_id.0 as i64], |r| r.get(0))
                    .optional()
                    .map_err(oka_store::StoreError::from)?
            };
            if let Some(id) = hit {
                return Ok(Some(EntryId(id as u64)));
            }
            let Some(conv) = self.get_conversation(conv_id)? else {
                return Ok(None);
            };
            match (conv.parent_id, conv.fork_entry_id) {
                (Some(pid), Some(fid)) => {
                    conv_id = pid;
                    max_bound = Some(fid);
                }
                _ => return Ok(None),
            }
        }
    }

    fn list_entries_for_conversation(
        &self,
        conv_id: ConversationId,
        max_entry_id: Option<EntryId>,
    ) -> Result<Vec<EntryRecord>, DurableError> {
        let max_id = max_entry_id.map(|v| v.0 as i64).unwrap_or(i64::MAX);
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, seq, kind, token_est, by_task_id, payload_blob, created_at
                 FROM entries WHERE conversation_id = ?1 AND id <= ?2 ORDER BY id ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![conv_id.0 as i64, max_id], |r| {
                let blob: Vec<u8> = r.get(6)?;
                let (_, canonical) = decode_envelope(&blob).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Blob, Box::new(e))
                })?;
                Ok(EntryRecord {
                    id: EntryId(r.get::<_, i64>(0)? as u64),
                    conversation_id: ConversationId(r.get::<_, i64>(1)? as u64),
                    seq: Seq(r.get::<_, i64>(2)? as u64),
                    kind: EntryKind::from_u8(r.get::<_, u8>(3)?),
                    token_est: r.get(4)?,
                    by_task_id: r.get::<_, Option<i64>>(5)?.map(|v| TaskId(v as u64)),
                    canonical,
                    created_at: r.get(7)?,
                })
            })
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn get_task(&self, id: TaskId) -> Result<Option<TaskRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, owner_task_id, kind, version, background, abort_requested,
                        status, epoch, wake_at, restarts, state_blob, started_at, ended_at
                 FROM tasks WHERE id = ?1",
            )
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![id.0 as i64], Self::decode_task_row)
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn get_task_header(&self, id: TaskId) -> Result<Option<(TaskKind, TaskStatus, u8)>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT kind, status, background FROM tasks WHERE id = ?1")
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![id.0 as i64], |r| {
                let k: u8 = r.get(0)?;
                let s: u8 = r.get(1)?;
                let flags: i64 = r.get(2)?;
                Ok((TaskKind::from_u8(k), TaskStatus::from_u8(s), flags as u8))
            })
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn save_task(&mut self, rec: &TaskRecord) -> Result<(), DurableError> {
        let state_blob = encode_envelope(STATE_ENVELOPE_VERSION, &rec.phase)?;
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO tasks (id, conversation_id, owner_task_id, kind, version, background,
                    abort_requested, status, epoch, wake_at, restarts, state_blob, started_at, ended_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(id) DO UPDATE SET
                    background = (background & 6) | excluded.background,
                    abort_requested = excluded.abort_requested,
                    status = excluded.status,
                    epoch = excluded.epoch,
                    wake_at = excluded.wake_at,
                    restarts = excluded.restarts,
                    state_blob = excluded.state_blob,
                    started_at = excluded.started_at,
                    ended_at = excluded.ended_at",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            rec.id.0 as i64,
            rec.conversation_id.0 as i64,
            rec.owner_task_id.map(|v| v.0 as i64),
            rec.kind as u8,
            rec.version,
            i64::from(rec.background),
            i64::from(rec.abort_requested),
            rec.status as u8,
            rec.epoch as i64,
            rec.wake_at,
            rec.restarts,
            state_blob,
            rec.started_at,
            rec.ended_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn live_tasks(&self) -> Result<Vec<TaskRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, owner_task_id, kind, version, background, abort_requested,
                        status, epoch, wake_at, restarts, state_blob, started_at, ended_at
                 FROM tasks WHERE status != 5 ORDER BY id ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map([], Self::decode_task_row)
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn live_tasks_for_conversation(&self, conv_id: ConversationId) -> Result<Vec<TaskRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, owner_task_id, kind, version, background, abort_requested,
                        status, epoch, wake_at, restarts, state_blob, started_at, ended_at
                 FROM tasks WHERE conversation_id = ?1 AND status != 5 ORDER BY id ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![conv_id.0 as i64], Self::decode_task_row)
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn live_owned_children(&self, owner: TaskId) -> Result<Vec<TaskRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, owner_task_id, kind, version, background, abort_requested,
                        status, epoch, wake_at, restarts, state_blob, started_at, ended_at
                 FROM tasks WHERE owner_task_id = ?1 AND status != 5 ORDER BY id ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![owner.0 as i64], Self::decode_task_row)
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn has_live_owned_child(&self, owner: TaskId) -> Result<bool, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT 1 FROM tasks WHERE owner_task_id = ?1 AND status != 5 LIMIT 1",
            )
            .map_err(oka_store::StoreError::from)?;
        let hit: Option<i64> = stmt
            .query_row(params![owner.0 as i64], |r| r.get(0))
            .optional()
            .map_err(oka_store::StoreError::from)?;
        Ok(hit.is_some())
    }

    fn due_sleeping_tasks(&self, now_ms: i64) -> Result<Vec<TaskRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, owner_task_id, kind, version, background, abort_requested,
                        status, epoch, wake_at, restarts, state_blob, started_at, ended_at
                 FROM tasks WHERE wake_at IS NOT NULL AND wake_at <= ?1 AND status != 5 ORDER BY wake_at ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![now_ms], Self::decode_task_row)
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn earliest_wake_at(&self) -> Result<Option<i64>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT MIN(wake_at) FROM tasks WHERE wake_at IS NOT NULL AND status != 5")
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row([], |r| r.get(0))
            .map_err(oka_store::StoreError::from)?)
    }

    fn get_signal(
        &self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
    ) -> Result<Option<(SignalStatus, Bytes)>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT status, payload_blob FROM task_signals
                 WHERE task_id = ?1 AND signal_kind = ?2 AND signal_key = ?3",
            )
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![task_id.0 as i64, kind as u8, key], |r| {
                let s: u8 = r.get(0)?;
                let b: Vec<u8> = r.get(1)?;
                Ok((SignalStatus::from_u8(s), Bytes::from(b)))
            })
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn put_signal(
        &mut self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
        status: SignalStatus,
        payload: &[u8],
        now_ms: i64,
    ) -> Result<(), DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO task_signals (task_id, signal_kind, signal_key, status, payload_blob, delivered_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(task_id, signal_kind, signal_key) DO UPDATE SET
                    status = excluded.status,
                    payload_blob = excluded.payload_blob,
                    delivered_at = excluded.delivered_at",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            task_id.0 as i64,
            kind as u8,
            key,
            status as u8,
            payload,
            now_ms
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn get_memo(&self, task_id: TaskId, memo_key: &str) -> Result<Option<MemoEntry>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT child_task_id, result_blob, created_at FROM call_memos
                 WHERE task_id = ?1 AND memo_key = ?2",
            )
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![task_id.0 as i64, memo_key], |r| {
                let child: Option<i64> = r.get(0)?;
                let res: Option<Vec<u8>> = r.get(1)?;
                Ok(MemoEntry {
                    task_id,
                    memo_key: ShortName::from(memo_key),
                    child_task_id: child.map(|v| TaskId(v as u64)),
                    result_blob: res.map(Bytes::from),
                    created_at: r.get(2)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn save_memo(&mut self, entry: &MemoEntry) -> Result<(), DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO call_memos (task_id, memo_key, child_task_id, result_blob, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(task_id, memo_key) DO UPDATE SET
                    child_task_id = excluded.child_task_id,
                    result_blob = excluded.result_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            entry.task_id.0 as i64,
            entry.memo_key.as_str(),
            entry.child_task_id.map(|v| v.0 as i64),
            entry.result_blob.as_deref(),
            entry.created_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        if entry.result_blob.is_none() {
            let mut flag = self
                .tx
                .prepare_cached("UPDATE tasks SET background = background | 4 WHERE id = ?1 AND (background & 4) = 0")
                .map_err(oka_store::StoreError::from)?;
            flag.execute(params![entry.task_id.0 as i64])
                .map_err(oka_store::StoreError::from)?;
        }
        Ok(())
    }

    fn set_memo_result_for_child(
        &mut self,
        owner_task_id: TaskId,
        child_task_id: TaskId,
        result: &[u8],
    ) -> Result<bool, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "UPDATE call_memos SET result_blob = ?1
                 WHERE task_id = ?2 AND child_task_id = ?3 AND result_blob IS NULL",
            )
            .map_err(oka_store::StoreError::from)?;
        let n = stmt
            .execute(params![result, owner_task_id.0 as i64, child_task_id.0 as i64])
            .map_err(oka_store::StoreError::from)?;
        Ok(n > 0)
    }

    fn list_memos(&self, task_id: TaskId) -> Result<Vec<MemoEntry>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT memo_key, child_task_id, result_blob, created_at FROM call_memos
                 WHERE task_id = ?1 ORDER BY created_at ASC, memo_key ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![task_id.0 as i64], |r| {
                let key: String = r.get(0)?;
                let child: Option<i64> = r.get(1)?;
                let res: Option<Vec<u8>> = r.get(2)?;
                Ok(MemoEntry {
                    task_id,
                    memo_key: ShortName::from(key),
                    child_task_id: child.map(|v| TaskId(v as u64)),
                    result_blob: res.map(Bytes::from),
                    created_at: r.get(3)?,
                })
            })
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn get_doc(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
    ) -> Result<Option<(u32, Seq, Bytes)>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT version, seq, payload_blob FROM durable_docs
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3",
            )
            .map_err(oka_store::StoreError::from)?;
        let Some((ver, base_seq, mut blob)) = stmt
            .query_row(params![scope as u8, scope_id as i64, doc_kind], |r| {
                let ver: u32 = r.get(0)?;
                let seq: i64 = r.get(1)?;
                let blob: Vec<u8> = r.get(2)?;
                Ok((ver, Seq(seq as u64), blob))
            })
            .optional()
            .map_err(oka_store::StoreError::from)?
        else {
            return Ok(None);
        };

        let mut delta_stmt = self
            .tx
            .prepare_cached(
                "SELECT seq, payload_blob FROM durable_doc_deltas
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3
                   AND seq > ?4 AND version = ?5 AND is_snapshot = 0
                 ORDER BY seq ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let mut rows = delta_stmt
            .query(params![
                scope as u8,
                scope_id as i64,
                doc_kind,
                base_seq.0 as i64,
                ver
            ])
            .map_err(oka_store::StoreError::from)?;
        let mut latest_seq = base_seq;
        while let Some(row) = rows.next().map_err(oka_store::StoreError::from)? {
            let dseq: i64 = row.get(0).map_err(oka_store::StoreError::from)?;
            let chunk = row
                .get_ref(1)
                .map_err(oka_store::StoreError::from)?
                .as_blob()
                .map_err(|e| oka_store::StoreError::from(rusqlite::Error::from(e)))?;
            blob.extend_from_slice(chunk);
            latest_seq = Seq(dseq as u64);
        }
        Ok(Some((ver, latest_seq, Bytes::from(blob))))
    }

    fn put_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO durable_docs (scope_kind, scope_id, doc_kind, version, seq, payload_blob)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(scope_kind, scope_id, doc_kind) DO UPDATE SET
                    version = excluded.version,
                    seq = excluded.seq,
                    payload_blob = excluded.payload_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![scope as u8, scope_id as i64, doc_kind, version, seq.0 as i64, payload])
            .map_err(oka_store::StoreError::from)?;
        let mut dstmt = self
            .tx
            .prepare_cached(
                "INSERT INTO durable_doc_deltas (scope_kind, scope_id, doc_kind, seq, version, is_snapshot, payload_blob)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)
                 ON CONFLICT(scope_kind, scope_id, doc_kind, seq) DO UPDATE SET
                    version = excluded.version,
                    is_snapshot = 1,
                    payload_blob = excluded.payload_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        dstmt
            .execute(params![scope as u8, scope_id as i64, doc_kind, seq.0 as i64, version, payload])
            .map_err(oka_store::StoreError::from)?;
        if scope == DurableDocScope::Task {
            let mut flag = self
                .tx
                .prepare_cached("UPDATE tasks SET background = background | 2 WHERE id = ?1 AND (background & 2) = 0")
                .map_err(oka_store::StoreError::from)?;
            flag.execute(params![scope_id as i64])
                .map_err(oka_store::StoreError::from)?;
        }
        Ok(())
    }

    fn put_ephemeral_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO durable_docs (scope_kind, scope_id, doc_kind, version, seq, payload_blob)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(scope_kind, scope_id, doc_kind) DO UPDATE SET
                    version = excluded.version,
                    seq = excluded.seq,
                    payload_blob = excluded.payload_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            scope as u8,
            scope_id as i64,
            doc_kind,
            version,
            seq.0 as i64,
            payload
        ])
        .map_err(oka_store::StoreError::from)?;
        if scope == DurableDocScope::Task && version <= 1 {
            let mut flag = self
                .tx
                .prepare_cached(
                    "UPDATE tasks SET background = background | 2 WHERE id = ?1 AND (background & 2) = 0",
                )
                .map_err(oka_store::StoreError::from)?;
            flag.execute(params![scope_id as i64])
                .map_err(oka_store::StoreError::from)?;
        }
        Ok(())
    }

    fn append_doc_delta(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        delta_payload: &[u8],
    ) -> Result<(), DurableError> {
        let mut dstmt = self
            .tx
            .prepare_cached(
                "INSERT INTO durable_doc_deltas (scope_kind, scope_id, doc_kind, seq, version, is_snapshot, payload_blob)
                 VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6)
                 ON CONFLICT(scope_kind, scope_id, doc_kind, seq) DO UPDATE SET
                    version = excluded.version,
                    is_snapshot = 0,
                    payload_blob = excluded.payload_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        dstmt
            .execute(params![
                scope as u8,
                scope_id as i64,
                doc_kind,
                seq.0 as i64,
                version,
                delta_payload
            ])
            .map_err(oka_store::StoreError::from)?;
        if scope == DurableDocScope::Task {
            let mut flag = self
                .tx
                .prepare_cached("UPDATE tasks SET background = background | 2 WHERE id = ?1 AND (background & 2) = 0")
                .map_err(oka_store::StoreError::from)?;
            flag.execute(params![scope_id as i64])
                .map_err(oka_store::StoreError::from)?;
        }
        Ok(())
    }

    fn get_doc_as_of(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        as_of_seq: Seq,
    ) -> Result<Option<DurableDocChain>, DurableError> {
        let mut snap_stmt = self
            .tx
            .prepare_cached(
                "SELECT version, seq, payload_blob FROM durable_doc_deltas
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3
                   AND is_snapshot = 1 AND seq <= ?4
                 ORDER BY seq DESC LIMIT 1",
            )
            .map_err(oka_store::StoreError::from)?;
        let base: Option<DurableDocEntry> = snap_stmt
            .query_row(
                params![scope as u8, scope_id as i64, doc_kind, as_of_seq.0 as i64],
                |r| {
                    Ok(DurableDocEntry {
                        version: r.get(0)?,
                        seq: Seq(r.get::<_, i64>(1)? as u64),
                        is_snapshot: true,
                        payload: Bytes::from(r.get::<_, Vec<u8>>(2)?),
                    })
                },
            )
            .optional()
            .map_err(oka_store::StoreError::from)?;

        let after_seq = base.as_ref().map(|b| b.seq.0 as i64).unwrap_or(-1);
        let mut tail_stmt = self
            .tx
            .prepare_cached(
                "SELECT version, seq, is_snapshot, payload_blob FROM durable_doc_deltas
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3
                   AND seq > ?4 AND seq <= ?5
                 ORDER BY seq ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = tail_stmt
            .query_map(
                params![
                    scope as u8,
                    scope_id as i64,
                    doc_kind,
                    after_seq,
                    as_of_seq.0 as i64
                ],
                |r| {
                    Ok(DurableDocEntry {
                        version: r.get(0)?,
                        seq: Seq(r.get::<_, i64>(1)? as u64),
                        is_snapshot: r.get::<_, i64>(2)? != 0,
                        payload: Bytes::from(r.get::<_, Vec<u8>>(3)?),
                    })
                },
            )
            .map_err(oka_store::StoreError::from)?;
        let mut deltas = Vec::new();
        for r in rows {
            deltas.push(r.map_err(oka_store::StoreError::from)?);
        }
        if base.is_none() && deltas.is_empty() {
            Ok(None)
        } else {
            Ok(Some(DurableDocChain { base, deltas }))
        }
    }

    fn read_doc_deltas_since(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        after_seq: Seq,
    ) -> Result<Vec<DurableDocEntry>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT version, seq, is_snapshot, payload_blob FROM durable_doc_deltas
                 WHERE scope_kind = ?1 AND scope_id = ?2 AND doc_kind = ?3 AND seq > ?4
                 ORDER BY seq ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(
                params![scope as u8, scope_id as i64, doc_kind, after_seq.0 as i64],
                |r| {
                    Ok(DurableDocEntry {
                        version: r.get(0)?,
                        seq: Seq(r.get::<_, i64>(1)? as u64),
                        is_snapshot: r.get::<_, i64>(2)? != 0,
                        payload: Bytes::from(r.get::<_, Vec<u8>>(3)?),
                    })
                },
            )
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn retire_task_docs(&mut self, task_id: TaskId) -> Result<usize, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached("DELETE FROM durable_docs WHERE scope_kind = 3 AND scope_id = ?1")
            .map_err(oka_store::StoreError::from)?;
        let n1 = stmt
            .execute(params![task_id.0 as i64])
            .map_err(oka_store::StoreError::from)?;
        let mut dstmt = self
            .tx
            .prepare_cached("DELETE FROM durable_doc_deltas WHERE scope_kind = 3 AND scope_id = ?1")
            .map_err(oka_store::StoreError::from)?;
        let n2 = dstmt
            .execute(params![task_id.0 as i64])
            .map_err(oka_store::StoreError::from)?;
        Ok(n1.max(usize::from(n2 > 0)))
    }

    fn get_decision(&self, id: DecisionId) -> Result<Option<DecisionRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT task_id, kind, status, signal_key, card_blob, resolution_blob, created_at, expires_at
                 FROM decisions WHERE id = ?1",
            )
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![id.to_bytes().to_vec()], |r| {
                let card_blob: Vec<u8> = r.get(4)?;
                let (_, (title, body)): (u8, (String, String)) = decode_envelope(&card_blob).map_err(|e| {
                    rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Blob, Box::new(e))
                })?;
                let res_blob: Option<Vec<u8>> = r.get(5)?;
                let resolution: Option<DecisionAnswer> = match res_blob {
                    Some(b) => Some(decode_envelope(&b).map_err(|e| {
                        rusqlite::Error::FromSqlConversionFailure(5, rusqlite::types::Type::Blob, Box::new(e))
                    })?.1),
                    None => None,
                };
                Ok(DecisionRecord {
                    id,
                    task_id: r.get::<_, Option<i64>>(0)?.map(|v| TaskId(v as u64)),
                    kind: decision_kind_from_u8(r.get::<_, u8>(1)?),
                    status: DecisionStatusCode::from_u8(r.get::<_, u8>(2)?),
                    signal_key: ShortName::from(r.get::<_, String>(3)?),
                    title,
                    body,
                    resolution,
                    created_at: r.get(6)?,
                    expires_at: r.get(7)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn save_decision(&mut self, rec: &DecisionRecord) -> Result<(), DurableError> {
        let card_blob = encode_envelope(STATE_ENVELOPE_VERSION, &(&rec.title, &rec.body))?;
        let res_blob = match &rec.resolution {
            Some(ans) => Some(encode_envelope(STATE_ENVELOPE_VERSION, ans)?),
            None => None,
        };
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO decisions (id, task_id, kind, status, signal_key, card_blob, resolution_blob, created_at, expires_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                    status = excluded.status,
                    resolution_blob = excluded.resolution_blob",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            rec.id.to_bytes().to_vec(),
            rec.task_id.map(|v| v.0 as i64),
            decision_kind_to_u8(rec.kind),
            rec.status as u8,
            rec.signal_key.as_str(),
            card_blob,
            res_blob,
            rec.created_at,
            rec.expires_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn pending_decisions(&self) -> Result<Vec<DecisionRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT id FROM decisions WHERE status = 0 ORDER BY created_at ASC")
            .map_err(oka_store::StoreError::from)?;
        let ids: Vec<DecisionId> = stmt
            .query_map([], |r| {
                let b: Vec<u8> = r.get(0)?;
                let mut arr = [0u8; 16];
                arr.copy_from_slice(&b);
                Ok(DecisionId::from_bytes(arr))
            })
            .map_err(oka_store::StoreError::from)?
            .collect::<Result<_, _>>()
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(d) = self.get_decision(id)? {
                out.push(d);
            }
        }
        Ok(out)
    }

    fn find_inbox_by_key(
        &self,
        conv_id: ConversationId,
        key: &str,
    ) -> Result<Option<InboxRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, task_id, priority, idempotency_key, on_abort, payload_blob, consumed_at, created_at
                 FROM inbox WHERE conversation_id = ?1 AND idempotency_key = ?2",
            )
            .map_err(oka_store::StoreError::from)?;
        Ok(stmt
            .query_row(params![conv_id.0 as i64, key], |r| {
                let blob: Vec<u8> = r.get(6)?;
                Ok(InboxRecord {
                    id: r.get::<_, i64>(0)? as u64,
                    conversation_id: ConversationId(r.get::<_, i64>(1)? as u64),
                    task_id: r.get::<_, Option<i64>>(2)?.map(|v| TaskId(v as u64)),
                    priority: InboxPriority::from_u8(r.get::<_, u8>(3)?),
                    idempotency_key: r.get(4)?,
                    keep_on_abort: r.get::<_, i64>(5)? != 0,
                    content: Bytes::from(blob),
                    consumed_at: r.get(7)?,
                    created_at: r.get(8)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?)
    }

    fn save_inbox(&mut self, rec: &InboxRecord) -> Result<(), DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "INSERT INTO inbox (id, conversation_id, task_id, priority, idempotency_key, on_abort, payload_blob, consumed_at, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                 ON CONFLICT(id) DO UPDATE SET
                    priority = excluded.priority,
                    consumed_at = excluded.consumed_at",
            )
            .map_err(oka_store::StoreError::from)?;
        stmt.execute(params![
            rec.id as i64,
            rec.conversation_id.0 as i64,
            rec.task_id.map(|v| v.0 as i64),
            rec.priority as u8,
            rec.idempotency_key.as_deref(),
            i64::from(rec.keep_on_abort),
            &rec.content[..],
            rec.consumed_at,
            rec.created_at,
        ])
        .map_err(oka_store::StoreError::from)?;
        Ok(())
    }

    fn pop_next_inbox(
        &mut self,
        conv_id: ConversationId,
        allow_follow_up: bool,
        now_ms: i64,
    ) -> Result<Option<InboxRecord>, DurableError> {
        let max_prio = if allow_follow_up { 2u8 } else { 1u8 };
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, task_id, priority, idempotency_key, on_abort, payload_blob, consumed_at, created_at
                 FROM inbox WHERE conversation_id = ?1 AND consumed_at IS NULL AND priority <= ?2
                 ORDER BY priority ASC, id ASC LIMIT 1",
            )
            .map_err(oka_store::StoreError::from)?;
        let item = stmt
            .query_row(params![conv_id.0 as i64, max_prio], |r| {
                let blob: Vec<u8> = r.get(6)?;
                Ok(InboxRecord {
                    id: r.get::<_, i64>(0)? as u64,
                    conversation_id: ConversationId(r.get::<_, i64>(1)? as u64),
                    task_id: r.get::<_, Option<i64>>(2)?.map(|v| TaskId(v as u64)),
                    priority: InboxPriority::from_u8(r.get::<_, u8>(3)?),
                    idempotency_key: r.get(4)?,
                    keep_on_abort: r.get::<_, i64>(5)? != 0,
                    content: Bytes::from(blob),
                    consumed_at: Some(now_ms),
                    created_at: r.get(8)?,
                })
            })
            .optional()
            .map_err(oka_store::StoreError::from)?;
        if let Some(ref rec) = item {
            self.save_inbox(rec)?;
        }
        Ok(item)
    }

    fn pending_inbox(&self, conv_id: ConversationId) -> Result<Vec<InboxRecord>, DurableError> {
        let mut stmt = self
            .tx
            .prepare_cached(
                "SELECT id, conversation_id, task_id, priority, idempotency_key, on_abort, payload_blob, consumed_at, created_at
                 FROM inbox WHERE conversation_id = ?1 AND consumed_at IS NULL ORDER BY priority ASC, id ASC",
            )
            .map_err(oka_store::StoreError::from)?;
        let rows = stmt
            .query_map(params![conv_id.0 as i64], |r| {
                let blob: Vec<u8> = r.get(6)?;
                Ok(InboxRecord {
                    id: r.get::<_, i64>(0)? as u64,
                    conversation_id: ConversationId(r.get::<_, i64>(1)? as u64),
                    task_id: r.get::<_, Option<i64>>(2)?.map(|v| TaskId(v as u64)),
                    priority: InboxPriority::from_u8(r.get::<_, u8>(3)?),
                    idempotency_key: r.get(4)?,
                    keep_on_abort: r.get::<_, i64>(5)? != 0,
                    content: Bytes::from(blob),
                    consumed_at: None,
                    created_at: r.get(8)?,
                })
            })
            .map_err(oka_store::StoreError::from)?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r.map_err(oka_store::StoreError::from)?);
        }
        Ok(out)
    }

    fn withdraw_inbox_on_abort(
        &mut self,
        conv_id: ConversationId,
        now_ms: i64,
    ) -> Result<Vec<InboxRecord>, DurableError> {
        let pending = self.pending_inbox(conv_id)?;
        let mut withdrawn = Vec::new();
        for mut item in pending {
            if !item.keep_on_abort {
                item.consumed_at = Some(now_ms);
                self.save_inbox(&item)?;
                withdrawn.push(item);
            }
        }
        Ok(withdrawn)
    }

    fn append_event(
        &mut self,
        seq: Seq,
        event_type: &str,
        payload: &[u8],
        now_ms: i64,
    ) -> Result<(), DurableError> {
        Ok(append_event_log(self.tx, seq, event_type, payload, now_ms)?)
    }
}

/// Pure in-memory `DurableTx` with O(1) live-child index and snapshot rollback for DST.
#[derive(Clone, Default)]
pub struct MemDurableStore {
    next_seq: u64,
    next_conv: u64,
    next_entry: u64,
    next_task: u64,
    next_inbox: u64,
    conversations: FxHashMap<ConversationId, ConversationRecord>,
    entries: BTreeMap<EntryId, EntryRecord>,
    entries_by_conv: FxHashMap<ConversationId, Vec<EntryId>>,
    tasks: FxHashMap<TaskId, TaskRecord>,
    task_flags: FxHashMap<TaskId, u8>,
    live_tasks: FxHashSet<TaskId>,
    live_children: FxHashMap<TaskId, FxHashSet<TaskId>>,
    live_by_conv: FxHashMap<ConversationId, FxHashSet<TaskId>>,
    signals: FxHashMap<(TaskId, SignalKind, ShortName), (SignalStatus, Bytes)>,
    memos: FxHashMap<(TaskId, ShortName), MemoEntry>,
    docs: FxHashMap<(DurableDocScope, u64, String), (u32, Seq, Bytes)>,
    doc_deltas: FxHashMap<(DurableDocScope, u64, String), BTreeMap<Seq, DurableDocEntry>>,
    decisions: FxHashMap<DecisionId, DecisionRecord>,
    inbox: BTreeMap<u64, InboxRecord>,
    inbox_idem: FxHashMap<(ConversationId, String), u64>,
    pub events: Vec<(Seq, String, Bytes, i64)>,
}

impl MemDurableStore {
    pub fn new() -> Self {
        Self {
            next_seq: 1,
            next_conv: 1,
            next_entry: 1,
            next_task: 1,
            next_inbox: 1,
            ..Default::default()
        }
    }

    pub fn atomic<F, R>(&mut self, f: F) -> Result<R, DurableError>
    where
        F: FnOnce(&mut Self) -> Result<R, DurableError>,
    {
        let backup = self.clone();
        match f(self) {
            Ok(v) => Ok(v),
            Err(e) => {
                *self = backup;
                Err(e)
            }
        }
    }

    pub fn live_task_count(&self) -> usize {
        self.live_tasks.len()
    }

    pub fn task_doc_count(&self) -> usize {
        self.docs
            .keys()
            .filter(|(s, _, _)| *s == DurableDocScope::Task)
            .count()
    }
}

impl DurableTx for MemDurableStore {
    fn alloc_seq(&mut self) -> Result<Seq, DurableError> {
        let s = Seq(self.next_seq);
        self.next_seq += 1;
        Ok(s)
    }

    fn alloc_conversation_id(&mut self) -> Result<ConversationId, DurableError> {
        let id = ConversationId(self.next_conv);
        self.next_conv += 1;
        Ok(id)
    }

    fn alloc_entry_id(&mut self) -> Result<EntryId, DurableError> {
        let id = EntryId(self.next_entry);
        self.next_entry += 1;
        Ok(id)
    }

    fn alloc_task_id(&mut self) -> Result<TaskId, DurableError> {
        let id = TaskId(self.next_task);
        self.next_task += 1;
        Ok(id)
    }

    fn alloc_inbox_id(&mut self) -> Result<u64, DurableError> {
        let id = self.next_inbox;
        self.next_inbox += 1;
        Ok(id)
    }

    fn get_conversation(&self, id: ConversationId) -> Result<Option<ConversationRecord>, DurableError> {
        Ok(self.conversations.get(&id).cloned())
    }

    fn save_conversation(&mut self, rec: &ConversationRecord) -> Result<(), DurableError> {
        self.conversations.insert(rec.id, rec.clone());
        Ok(())
    }

    fn append_entry(&mut self, rec: &EntryRecord) -> Result<(), DurableError> {
        self.entries_by_conv
            .entry(rec.conversation_id)
            .or_default()
            .push(rec.id);
        self.entries.insert(rec.id, rec.clone());
        Ok(())
    }

    fn get_entry(&self, id: EntryId) -> Result<Option<EntryRecord>, DurableError> {
        Ok(self.entries.get(&id).cloned())
    }

    fn latest_entry_id(&self, mut conv_id: ConversationId) -> Result<Option<EntryId>, DurableError> {
        let mut max_bound: Option<EntryId> = None;
        loop {
            if let Some(ids) = self.entries_by_conv.get(&conv_id) {
                let found = match max_bound {
                    Some(limit) => ids.iter().rev().copied().find(|&id| id <= limit),
                    None => ids.last().copied(),
                };
                if found.is_some() {
                    return Ok(found);
                }
            }
            let Some(conv) = self.conversations.get(&conv_id) else {
                return Ok(None);
            };
            match (conv.parent_id, conv.fork_entry_id) {
                (Some(pid), Some(fid)) => {
                    conv_id = pid;
                    max_bound = Some(fid);
                }
                _ => return Ok(None),
            }
        }
    }

    fn list_entries_for_conversation(
        &self,
        conv_id: ConversationId,
        max_entry_id: Option<EntryId>,
    ) -> Result<Vec<EntryRecord>, DurableError> {
        let Some(ids) = self.entries_by_conv.get(&conv_id) else {
            return Ok(Vec::new());
        };
        let mut out = Vec::with_capacity(ids.len());
        for &id in ids {
            if max_entry_id.is_some_and(|m| id > m) {
                break;
            }
            if let Some(e) = self.entries.get(&id) {
                out.push(e.clone());
            }
        }
        Ok(out)
    }

    fn get_task(&self, id: TaskId) -> Result<Option<TaskRecord>, DurableError> {
        Ok(self.tasks.get(&id).cloned())
    }

    fn get_task_header(&self, id: TaskId) -> Result<Option<(TaskKind, TaskStatus, u8)>, DurableError> {
        Ok(self.tasks.get(&id).map(|t| {
            let mut flags = self.task_flags.get(&id).copied().unwrap_or(0);
            if t.background {
                flags |= TASK_FLAG_BACKGROUND;
            }
            (t.kind, t.status, flags)
        }))
    }

    fn save_task(&mut self, rec: &TaskRecord) -> Result<(), DurableError> {
        let prev = self.task_flags.get(&rec.id).copied().unwrap_or(0) & !TASK_FLAG_BACKGROUND;
        let next_flags = prev | if rec.background { TASK_FLAG_BACKGROUND } else { 0 };
        self.task_flags.insert(rec.id, next_flags);
        if rec.status == TaskStatus::Terminal {
            self.live_tasks.remove(&rec.id);
            if let Some(owner) = rec.owner_task_id {
                if let Some(set) = self.live_children.get_mut(&owner) {
                    set.remove(&rec.id);
                    if set.is_empty() {
                        self.live_children.remove(&owner);
                    }
                }
            }
            if let Some(set) = self.live_by_conv.get_mut(&rec.conversation_id) {
                set.remove(&rec.id);
                if set.is_empty() {
                    self.live_by_conv.remove(&rec.conversation_id);
                }
            }
        } else {
            self.live_tasks.insert(rec.id);
            if let Some(owner) = rec.owner_task_id {
                self.live_children.entry(owner).or_default().insert(rec.id);
            }
            self.live_by_conv
                .entry(rec.conversation_id)
                .or_default()
                .insert(rec.id);
        }
        self.tasks.insert(rec.id, rec.clone());
        Ok(())
    }

    fn live_tasks(&self) -> Result<Vec<TaskRecord>, DurableError> {
        let mut out: Vec<_> = self
            .live_tasks
            .iter()
            .filter_map(|id| self.tasks.get(id).cloned())
            .collect();
        out.sort_by_key(|t| t.id);
        Ok(out)
    }

    fn live_tasks_for_conversation(&self, conv_id: ConversationId) -> Result<Vec<TaskRecord>, DurableError> {
        let Some(ids) = self.live_by_conv.get(&conv_id) else {
            return Ok(Vec::new());
        };
        let mut out: Vec<_> = ids
            .iter()
            .filter_map(|id| self.tasks.get(id).cloned())
            .collect();
        out.sort_by_key(|t| t.id);
        Ok(out)
    }

    fn live_owned_children(&self, owner: TaskId) -> Result<Vec<TaskRecord>, DurableError> {
        let Some(ids) = self.live_children.get(&owner) else {
            return Ok(Vec::new());
        };
        let mut out: Vec<_> = ids
            .iter()
            .filter_map(|id| self.tasks.get(id).cloned())
            .collect();
        out.sort_by_key(|t| t.id);
        Ok(out)
    }

    fn has_live_owned_child(&self, owner: TaskId) -> Result<bool, DurableError> {
        Ok(self.live_children.get(&owner).is_some_and(|s| !s.is_empty()))
    }

    fn due_sleeping_tasks(&self, now_ms: i64) -> Result<Vec<TaskRecord>, DurableError> {
        let mut out: Vec<_> = self
            .live_tasks
            .iter()
            .filter_map(|id| self.tasks.get(id))
            .filter(|t| t.wake_at.is_some_and(|w| w <= now_ms))
            .cloned()
            .collect();
        out.sort_by_key(|t| (t.wake_at.unwrap_or(i64::MAX), t.id));
        Ok(out)
    }

    fn earliest_wake_at(&self) -> Result<Option<i64>, DurableError> {
        Ok(self
            .live_tasks
            .iter()
            .filter_map(|id| self.tasks.get(id).and_then(|t| t.wake_at))
            .min())
    }

    fn get_signal(
        &self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
    ) -> Result<Option<(SignalStatus, Bytes)>, DurableError> {
        Ok(self
            .signals
            .get(&(task_id, kind, ShortName::from(key)))
            .cloned())
    }

    fn put_signal(
        &mut self,
        task_id: TaskId,
        kind: SignalKind,
        key: &str,
        status: SignalStatus,
        payload: &[u8],
        _now_ms: i64,
    ) -> Result<(), DurableError> {
        self.signals.insert(
            (task_id, kind, ShortName::from(key)),
            (status, Bytes::copy_from_slice(payload)),
        );
        Ok(())
    }

    fn get_memo(&self, task_id: TaskId, memo_key: &str) -> Result<Option<MemoEntry>, DurableError> {
        Ok(self.memos.get(&(task_id, ShortName::from(memo_key))).cloned())
    }

    fn save_memo(&mut self, entry: &MemoEntry) -> Result<(), DurableError> {
        if entry.result_blob.is_none() {
            *self.task_flags.entry(entry.task_id).or_insert(0) |= TASK_FLAG_HAS_MEMOS;
        }
        self.memos
            .insert((entry.task_id, entry.memo_key.clone()), entry.clone());
        Ok(())
    }

    fn set_memo_result_for_child(
        &mut self,
        owner_task_id: TaskId,
        child_task_id: TaskId,
        result: &[u8],
    ) -> Result<bool, DurableError> {
        for m in self.memos.values_mut() {
            if m.task_id == owner_task_id && m.child_task_id == Some(child_task_id) && m.result_blob.is_none() {
                m.result_blob = Some(Bytes::copy_from_slice(result));
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn list_memos(&self, task_id: TaskId) -> Result<Vec<MemoEntry>, DurableError> {
        let mut out: Vec<_> = self
            .memos
            .values()
            .filter(|m| m.task_id == task_id)
            .cloned()
            .collect();
        out.sort_by(|a, b| a.created_at.cmp(&b.created_at).then_with(|| a.memo_key.cmp(&b.memo_key)));
        Ok(out)
    }

    fn get_doc(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
    ) -> Result<Option<(u32, Seq, Bytes)>, DurableError> {
        let key = (scope, scope_id, doc_kind.to_string());
        let Some((ver, base_seq, base_payload)) = self.docs.get(&key).cloned() else {
            return Ok(None);
        };
        let Some(entries) = self.doc_deltas.get(&key) else {
            return Ok(Some((ver, base_seq, base_payload)));
        };
        let mut tail = entries
            .range((std::ops::Bound::Excluded(base_seq), std::ops::Bound::Unbounded))
            .filter(|(_, e)| !e.is_snapshot && e.version == ver)
            .peekable();
        if tail.peek().is_none() {
            return Ok(Some((ver, base_seq, base_payload)));
        }
        let mut assembled = base_payload.to_vec();
        let mut latest_seq = base_seq;
        for (&seq, entry) in tail {
            assembled.extend_from_slice(&entry.payload);
            latest_seq = seq;
        }
        Ok(Some((ver, latest_seq, Bytes::from(assembled))))
    }

    fn put_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError> {
        if scope == DurableDocScope::Task {
            *self.task_flags.entry(TaskId(scope_id)).or_insert(0) |= TASK_FLAG_HAS_DOCS;
        }
        let bytes = Bytes::copy_from_slice(payload);
        self.docs.insert(
            (scope, scope_id, doc_kind.to_string()),
            (version, seq, bytes.clone()),
        );
        self.doc_deltas
            .entry((scope, scope_id, doc_kind.to_string()))
            .or_default()
            .insert(
                seq,
                DurableDocEntry {
                    version,
                    seq,
                    is_snapshot: true,
                    payload: bytes,
                },
            );
        Ok(())
    }

    fn put_ephemeral_doc(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        payload: &[u8],
    ) -> Result<(), DurableError> {
        if scope == DurableDocScope::Task {
            *self.task_flags.entry(TaskId(scope_id)).or_insert(0) |= TASK_FLAG_HAS_DOCS;
        }
        self.docs.insert(
            (scope, scope_id, doc_kind.to_string()),
            (version, seq, Bytes::copy_from_slice(payload)),
        );
        Ok(())
    }

    fn append_doc_delta(
        &mut self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        version: u32,
        seq: Seq,
        delta_payload: &[u8],
    ) -> Result<(), DurableError> {
        if scope == DurableDocScope::Task {
            *self.task_flags.entry(TaskId(scope_id)).or_insert(0) |= TASK_FLAG_HAS_DOCS;
        }
        self.doc_deltas
            .entry((scope, scope_id, doc_kind.to_string()))
            .or_default()
            .insert(
                seq,
                DurableDocEntry {
                    version,
                    seq,
                    is_snapshot: false,
                    payload: Bytes::copy_from_slice(delta_payload),
                },
            );
        Ok(())
    }

    fn get_doc_as_of(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        as_of_seq: Seq,
    ) -> Result<Option<DurableDocChain>, DurableError> {
        let Some(entries) = self.doc_deltas.get(&(scope, scope_id, doc_kind.to_string())) else {
            return Ok(None);
        };
        let base = entries
            .range(..=as_of_seq)
            .rev()
            .find(|(_, e)| e.is_snapshot)
            .map(|(_, e)| e.clone());
        let deltas: Vec<DurableDocEntry> = match &base {
            Some(b) => entries
                .range((std::ops::Bound::Excluded(b.seq), std::ops::Bound::Included(as_of_seq)))
                .map(|(_, e)| e.clone())
                .collect(),
            None => entries
                .range(..=as_of_seq)
                .map(|(_, e)| e.clone())
                .collect(),
        };
        if base.is_none() && deltas.is_empty() {
            Ok(None)
        } else {
            Ok(Some(DurableDocChain { base, deltas }))
        }
    }

    fn read_doc_deltas_since(
        &self,
        scope: DurableDocScope,
        scope_id: u64,
        doc_kind: &str,
        after_seq: Seq,
    ) -> Result<Vec<DurableDocEntry>, DurableError> {
        let Some(entries) = self.doc_deltas.get(&(scope, scope_id, doc_kind.to_string())) else {
            return Ok(Vec::new());
        };
        Ok(entries
            .range((std::ops::Bound::Excluded(after_seq), std::ops::Bound::Unbounded))
            .map(|(_, e)| e.clone())
            .collect())
    }

    fn retire_task_docs(&mut self, task_id: TaskId) -> Result<usize, DurableError> {
        let before = self.docs.len();
        self.docs
            .retain(|(s, id, _), _| !(*s == DurableDocScope::Task && *id == task_id.0));
        let before_d = self.doc_deltas.len();
        self.doc_deltas
            .retain(|(s, id, _), _| !(*s == DurableDocScope::Task && *id == task_id.0));
        Ok((before - self.docs.len()).max(before_d - self.doc_deltas.len()))
    }

    fn get_decision(&self, id: DecisionId) -> Result<Option<DecisionRecord>, DurableError> {
        Ok(self.decisions.get(&id).cloned())
    }

    fn save_decision(&mut self, rec: &DecisionRecord) -> Result<(), DurableError> {
        self.decisions.insert(rec.id, rec.clone());
        Ok(())
    }

    fn pending_decisions(&self) -> Result<Vec<DecisionRecord>, DurableError> {
        let mut out: Vec<_> = self
            .decisions
            .values()
            .filter(|d| d.status == DecisionStatusCode::Pending)
            .cloned()
            .collect();
        out.sort_by_key(|d| d.created_at);
        Ok(out)
    }

    fn find_inbox_by_key(
        &self,
        conv_id: ConversationId,
        key: &str,
    ) -> Result<Option<InboxRecord>, DurableError> {
        let Some(id) = self.inbox_idem.get(&(conv_id, key.to_string())) else {
            return Ok(None);
        };
        Ok(self.inbox.get(id).cloned())
    }

    fn save_inbox(&mut self, rec: &InboxRecord) -> Result<(), DurableError> {
        if let Some(k) = &rec.idempotency_key {
            self.inbox_idem.insert((rec.conversation_id, k.clone()), rec.id);
        }
        self.inbox.insert(rec.id, rec.clone());
        Ok(())
    }

    fn pop_next_inbox(
        &mut self,
        conv_id: ConversationId,
        allow_follow_up: bool,
        now_ms: i64,
    ) -> Result<Option<InboxRecord>, DurableError> {
        let max_prio = if allow_follow_up {
            InboxPriority::FollowUp
        } else {
            InboxPriority::Steer
        };
        let target_id = self
            .inbox
            .values()
            .filter(|i| i.conversation_id == conv_id && i.consumed_at.is_none() && i.priority <= max_prio)
            .min_by_key(|i| (i.priority, i.id))
            .map(|i| i.id);
        if let Some(id) = target_id {
            if let Some(rec) = self.inbox.get_mut(&id) {
                rec.consumed_at = Some(now_ms);
                return Ok(Some(rec.clone()));
            }
        }
        Ok(None)
    }

    fn pending_inbox(&self, conv_id: ConversationId) -> Result<Vec<InboxRecord>, DurableError> {
        let mut out: Vec<_> = self
            .inbox
            .values()
            .filter(|i| i.conversation_id == conv_id && i.consumed_at.is_none())
            .cloned()
            .collect();
        out.sort_by_key(|i| (i.priority, i.id));
        Ok(out)
    }

    fn withdraw_inbox_on_abort(
        &mut self,
        conv_id: ConversationId,
        now_ms: i64,
    ) -> Result<Vec<InboxRecord>, DurableError> {
        let mut withdrawn = Vec::new();
        for item in self.inbox.values_mut() {
            if item.conversation_id == conv_id && item.consumed_at.is_none() && !item.keep_on_abort {
                item.consumed_at = Some(now_ms);
                withdrawn.push(item.clone());
            }
        }
        Ok(withdrawn)
    }

    fn append_event(
        &mut self,
        seq: Seq,
        event_type: &str,
        payload: &[u8],
        now_ms: i64,
    ) -> Result<(), DurableError> {
        self.events
            .push((seq, event_type.to_string(), Bytes::copy_from_slice(payload), now_ms));
        Ok(())
    }
}
