use oka_governor::{
    AcceptMode, EvalOutcome, EvalRecord, GovernorTx, OutboxReceipt, OutboxStatus, Policy,
    SourcePolicy, ThreadRecord, TicketRecord, TicketStage, TriggerRecord,
};
use oka_protocol::{Schedule, ScheduleStatus, Watcher, WatcherStatus};
use oka_store::{
    decode_envelope, decode_raw_envelope, encode_envelope, encode_raw_envelope, DbCounters,
    EvalId, ShortName, StoreError, ThreadId, TicketId, TriggerId,
};
use rusqlite::{params, OptionalExtension, Transaction};
use rustc_hash::FxHashMap;

const ENVELOPE_VER: u8 = 1;
const POLICY_META_KEY: &str = "governor_policy";

/// Real SQLite WAL-backed `GovernorTx` reusing `oka-store` Schema v1 tables
/// and write-behind `DbCounters` (single-writer, same transaction as `oka-durable`).
pub struct SqliteGovernorTx<'a> {
    tx: &'a Transaction<'a>,
    counters: &'a mut DbCounters,
    policy: Policy,
    last_error: Option<StoreError>,
}

impl<'a> SqliteGovernorTx<'a> {
    pub fn load(tx: &'a Transaction<'a>, counters: &'a mut DbCounters) -> Result<Self, StoreError> {
        let policy = load_policy_from_tx(tx)?;
        Ok(Self {
            tx,
            counters,
            policy,
            last_error: None,
        })
    }

    pub fn tx(&self) -> &Transaction<'a> {
        self.tx
    }

    fn record_err(&mut self, err: StoreError) {
        if self.last_error.is_none() {
            self.last_error = Some(err);
        }
    }

    /// Surfaces any write/serialization error recorded during synchronous `GovernorTx` mutations.
    pub fn finish(self) -> Result<(), StoreError> {
        match self.last_error {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

fn default_policy() -> Policy {
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::const_new("schedule"),
        SourcePolicy {
            bot_allowlist: [ShortName::const_new("system")].into_iter().collect(),
            receive_all_scopes: [ShortName::const_new("local")].into_iter().collect(),
            ..Default::default()
        },
    );
    for wkind in [
        "watcher:http",
        "watcher:websocket",
        "watcher:sse",
        "watcher:webhook",
        "watcher:filesystem",
        "watcher:browsercdp",
    ] {
        sources.insert(
            ShortName::from(wkind),
            SourcePolicy {
                bot_allowlist: [ShortName::const_new("watcher")].into_iter().collect(),
                receive_all_scopes: [ShortName::const_new("*")].into_iter().collect(),
                ..Default::default()
            },
        );
    }
    Policy::new(AcceptMode::Observe, sources, Vec::new(), 30_000)
}

fn load_policy_from_tx(tx: &Transaction<'_>) -> Result<Policy, StoreError> {
    let mut stmt = tx.prepare_cached("SELECT value FROM meta WHERE key = ?1")?;
    let blob: Option<Vec<u8>> = stmt.query_row(params![POLICY_META_KEY], |r| r.get(0)).optional()?;
    match blob {
        Some(b) => {
            let (_, p): (u8, Policy) = decode_envelope(&b)?;
            Ok(p)
        }
        None => Ok(default_policy()),
    }
}

fn stage_to_u8(s: TicketStage) -> u8 {
    match s {
        TicketStage::PersonDelivery => 1,
        TicketStage::PersonAnswer => 2,
        TicketStage::PersonReview => 3,
        TicketStage::PersonBlocked => 4,
        TicketStage::PersonFailed => 5,
        TicketStage::WorkingQueued => 6,
        TicketStage::Idle => 7,
        TicketStage::Working => 8,
        TicketStage::Ended => 9,
    }
}

fn eval_outcome_to_u8(o: Option<EvalOutcome>) -> u8 {
    match o {
        Some(EvalOutcome::Accept) => 1,
        Some(EvalOutcome::Stop) => 2,
        Some(EvalOutcome::Ignore) => 3,
        Some(EvalOutcome::WouldAccept) => 4,
        Some(EvalOutcome::Unavailable) => 5,
        Some(EvalOutcome::Attach) => 6,
        None => 0,
    }
}

fn outbox_status_to_u8(s: OutboxStatus) -> u8 {
    match s {
        OutboxStatus::Pending => 0,
        OutboxStatus::Sent => 1,
        OutboxStatus::DroppedGone => 2,
    }
}

impl GovernorTx for SqliteGovernorTx<'_> {
    fn policy(&self) -> &Policy {
        &self.policy
    }

    fn set_policy(&mut self, policy: Policy) {
        match encode_envelope(ENVELOPE_VER, &policy) {
            Ok(blob) => match self.tx.prepare_cached(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            ) {
                Ok(mut stmt) => {
                    if let Err(e) = stmt.execute(params![POLICY_META_KEY, blob]) {
                        self.record_err(e.into());
                    }
                }
                Err(e) => self.record_err(e.into()),
            },
            Err(e) => self.record_err(e),
        }
        self.policy = policy;
    }

    fn next_trigger_id(&mut self) -> TriggerId {
        self.counters.alloc_trigger_id()
    }

    fn next_thread_id(&mut self) -> ThreadId {
        self.counters.alloc_thread_id()
    }

    fn next_ticket_id(&mut self) -> TicketId {
        self.counters.alloc_ticket_id()
    }

    fn next_eval_id(&mut self) -> EvalId {
        self.counters.alloc_eval_id()
    }

    fn next_outbox_id(&mut self) -> u64 {
        self.counters.alloc_outbox_id()
    }

    fn find_trigger_by_external(&self, source_id: &str, external_id: &str) -> Option<TriggerId> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT id FROM triggers WHERE source_id = ?1 AND external_id = ?2")
            .ok()?;
        let id: Option<i64> = stmt
            .query_row(params![source_id, external_id], |r| r.get(0))
            .optional()
            .ok()?;
        id.map(|v| TriggerId(v as u64))
    }

    fn get_trigger(&self, id: TriggerId) -> Option<TriggerRecord> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT payload_blob FROM triggers WHERE id = ?1")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![id.0 as i64], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<TriggerRecord>(&b).ok().map(|(_, v)| v))
    }

    fn save_trigger(&mut self, rec: TriggerRecord) {
        let blob = match encode_envelope(ENVELOPE_VER, &rec) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let mut stmt = match self.tx.prepare_cached(
            "INSERT INTO triggers (id, source_id, external_id, actor_id, actor_is_bot, addressed, occurred_at, payload_blob)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET payload_blob = excluded.payload_blob",
        ) {
            Ok(s) => s,
            Err(e) => {
                self.record_err(e.into());
                return;
            }
        };
        if let Err(e) = stmt.execute(params![
            rec.id.0 as i64,
            rec.source_id.as_str(),
            rec.external_id.as_str(),
            rec.actor_id.as_str(),
            i64::from(rec.actor_is_bot),
            i64::from(rec.addressed),
            rec.occurred_at,
            blob,
        ]) {
            self.record_err(e.into());
        }
    }

    fn find_thread(&self, source_id: &str, thread_key: &str) -> Option<ThreadRecord> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT meta_blob FROM threads WHERE source_id = ?1 AND thread_key = ?2")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![source_id, thread_key], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<ThreadRecord>(&b).ok().map(|(_, v)| v))
    }

    fn get_thread(&self, id: ThreadId) -> Option<ThreadRecord> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT meta_blob FROM threads WHERE id = ?1")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![id.0 as i64], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<ThreadRecord>(&b).ok().map(|(_, v)| v))
    }

    fn save_thread(&mut self, rec: ThreadRecord) {
        let blob = match encode_envelope(ENVELOPE_VER, &rec) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let active = i64::from(rec.is_active());
        let eval_pending = i64::from(rec.active_eval.is_some());
        let mut stmt = match self.tx.prepare_cached(
            "INSERT INTO threads (id, source_id, thread_key, active, eval_pending, expired_count, meta_blob)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                active = excluded.active,
                eval_pending = excluded.eval_pending,
                expired_count = excluded.expired_count,
                meta_blob = excluded.meta_blob",
        ) {
            Ok(s) => s,
            Err(e) => {
                self.record_err(e.into());
                return;
            }
        };
        if let Err(e) = stmt.execute(params![
            rec.id.0 as i64,
            rec.source_id.as_str(),
            rec.thread_key.as_str(),
            active,
            eval_pending,
            rec.expired_count as i64,
            blob,
        ]) {
            self.record_err(e.into());
        }
    }

    fn active_threads(&self) -> Vec<ThreadRecord> {
        let Ok(mut stmt) = self
            .tx
            .prepare_cached("SELECT meta_blob FROM threads WHERE active = 1 ORDER BY id ASC")
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok)
            .filter_map(|b| decode_envelope::<ThreadRecord>(&b).ok().map(|(_, v)| v))
            .collect()
    }

    fn get_ticket(&self, id: TicketId) -> Option<TicketRecord> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT state_blob FROM tickets WHERE id = ?1")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![id.0 as i64], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<TicketRecord>(&b).ok().map(|(_, v)| v))
    }

    fn save_ticket(&mut self, rec: TicketRecord) {
        let mandate_blob = match encode_envelope(ENVELOPE_VER, &rec.mandate) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let state_blob = match encode_envelope(ENVELOPE_VER, &rec) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let stage = stage_to_u8(rec.stage());
        let mut stmt = match self.tx.prepare_cached(
            "INSERT INTO tickets (id, conversation_id, open, stage, mandate_blob, state_blob, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                conversation_id = excluded.conversation_id,
                open = excluded.open,
                stage = excluded.stage,
                mandate_blob = excluded.mandate_blob,
                state_blob = excluded.state_blob,
                updated_at = excluded.updated_at",
        ) {
            Ok(s) => s,
            Err(e) => {
                self.record_err(e.into());
                return;
            }
        };
        if let Err(e) = stmt.execute(params![
            rec.id.0 as i64,
            rec.conversation_id.map(|c| c.0 as i64),
            i64::from(rec.open),
            stage as i64,
            mandate_blob,
            state_blob,
            rec.updated_at,
        ]) {
            self.record_err(e.into());
        }
    }

    fn all_tickets(&self) -> Vec<TicketRecord> {
        let Ok(mut stmt) = self
            .tx
            .prepare_cached("SELECT state_blob FROM tickets ORDER BY id ASC")
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok)
            .filter_map(|b| decode_envelope::<TicketRecord>(&b).ok().map(|(_, v)| v))
            .collect()
    }

    fn get_eval(&self, id: EvalId) -> Option<EvalRecord> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT reason_blob FROM eval_decisions WHERE id = ?1")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![id.0 as i64], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<EvalRecord>(&b).ok().map(|(_, v)| v))
    }

    fn save_eval(&mut self, rec: EvalRecord) {
        let blob = match encode_envelope(ENVELOPE_VER, &rec) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let outcome = eval_outcome_to_u8(rec.outcome);
        let dismissed = i64::from(rec.outcome.is_some());
        let mut stmt = match self.tx.prepare_cached(
            "INSERT INTO eval_decisions (id, thread_id, policy_version, outcome, dismissed, reason_blob, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
                outcome = excluded.outcome,
                dismissed = excluded.dismissed,
                reason_blob = excluded.reason_blob",
        ) {
            Ok(s) => s,
            Err(e) => {
                self.record_err(e.into());
                return;
            }
        };
        if let Err(e) = stmt.execute(params![
            rec.id.0 as i64,
            rec.thread_id.0 as i64,
            rec.policy_version as i64,
            outcome as i64,
            dismissed,
            blob,
            rec.created_at,
        ]) {
            self.record_err(e.into());
        }
    }

    fn active_evals(&self) -> Vec<EvalRecord> {
        let Ok(mut stmt) = self
            .tx
            .prepare_cached("SELECT reason_blob FROM eval_decisions WHERE dismissed = 0 ORDER BY id ASC")
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok)
            .filter_map(|b| decode_envelope::<EvalRecord>(&b).ok().map(|(_, v)| v))
            .collect()
    }

    fn find_outbox_by_dedupe(&self, key: &str) -> Option<u64> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT id FROM outbox_receipts WHERE dedupe_key = ?1")
            .ok()?;
        let id: Option<i64> = stmt.query_row(params![key], |r| r.get(0)).optional().ok()?;
        id.map(|v| v as u64)
    }

    fn get_outbox(&self, id: u64) -> Option<OutboxReceipt> {
        let mut stmt = self
            .tx
            .prepare_cached("SELECT payload_blob FROM outbox_receipts WHERE id = ?1")
            .ok()?;
        let blob: Option<Vec<u8>> = stmt
            .query_row(params![id as i64], |r| r.get(0))
            .optional()
            .ok()?;
        blob.and_then(|b| decode_envelope::<OutboxReceipt>(&b).ok().map(|(_, v)| v))
    }

    fn save_outbox(&mut self, rec: OutboxReceipt) {
        let blob = match encode_envelope(ENVELOPE_VER, &rec) {
            Ok(b) => b,
            Err(e) => {
                self.record_err(e);
                return;
            }
        };
        let status = outbox_status_to_u8(rec.status);
        let mut stmt = match self.tx.prepare_cached(
            "INSERT INTO outbox_receipts (id, dedupe_key, ticket_id, channel_key, status, attempts, next_due_at, last_error, payload_blob, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                attempts = excluded.attempts,
                next_due_at = excluded.next_due_at,
                last_error = excluded.last_error,
                payload_blob = excluded.payload_blob",
        ) {
            Ok(s) => s,
            Err(e) => {
                self.record_err(e.into());
                return;
            }
        };
        if let Err(e) = stmt.execute(params![
            rec.id as i64,
            rec.dedupe_key.as_str(),
            rec.ticket_id.map(|t| t.0 as i64),
            rec.channel_key.as_str(),
            status as i64,
            rec.attempts as i64,
            rec.next_due_at,
            rec.last_error.as_deref(),
            blob,
            rec.created_at,
        ]) {
            self.record_err(e.into());
        }
    }

    fn pending_outbox(&self) -> Vec<OutboxReceipt> {
        let Ok(mut stmt) = self
            .tx
            .prepare_cached("SELECT payload_blob FROM outbox_receipts WHERE status = 0 ORDER BY id ASC")
        else {
            return Vec::new();
        };
        let Ok(rows) = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0)) else {
            return Vec::new();
        };
        rows.filter_map(Result::ok)
            .filter_map(|b| decode_envelope::<OutboxReceipt>(&b).ok().map(|(_, v)| v))
            .collect()
    }
}

pub fn save_schedule(tx: &Transaction<'_>, sched: &Schedule) -> Result<(), StoreError> {
    let status: i64 = match sched.status {
        ScheduleStatus::Active => 0,
        ScheduleStatus::Paused => 1,
        ScheduleStatus::Completed => 2,
    };
    let json_bytes = serde_json::to_vec(sched).map_err(|e| StoreError::Encode(e.to_string()))?;
    let blob = encode_raw_envelope(ENVELOPE_VER, &json_bytes)?;
    let mut stmt = tx.prepare_cached(
        "INSERT INTO schedules (id, status, next_run_at, blob) VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, next_run_at = excluded.next_run_at, blob = excluded.blob",
    )?;
    stmt.execute(params![sched.id.as_str(), status, sched.next_run_at, blob])?;
    Ok(())
}

pub fn list_schedules(tx: &Transaction<'_>) -> Result<Vec<Schedule>, StoreError> {
    let mut stmt = tx.prepare_cached("SELECT blob FROM schedules ORDER BY id ASC")?;
    let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
    let mut out = Vec::new();
    for r in rows {
        let blob = r?;
        let s = if let Ok((_, raw)) = decode_raw_envelope(&blob) {
            serde_json::from_slice::<Schedule>(&raw)
                .map_err(|e| StoreError::Encode(format!("corrupt schedule json: {e}")))?
        } else {
            let (_, legacy): (u8, Schedule) = decode_envelope(&blob)?;
            legacy
        };
        out.push(s);
    }
    Ok(out)
}

pub fn delete_schedule(tx: &Transaction<'_>, id: &str) -> Result<bool, StoreError> {
    let mut stmt = tx.prepare_cached("DELETE FROM schedules WHERE id = ?1")?;
    Ok(stmt.execute(params![id])? > 0)
}

pub fn save_watcher(tx: &Transaction<'_>, w: &Watcher) -> Result<(), StoreError> {
    let status: i64 = match w.status {
        WatcherStatus::Active => 0,
        WatcherStatus::Paused => 1,
        WatcherStatus::Error => 2,
    };
    let json_bytes = serde_json::to_vec(w).map_err(|e| StoreError::Encode(e.to_string()))?;
    let blob = encode_raw_envelope(ENVELOPE_VER, &json_bytes)?;
    let mut stmt = tx.prepare_cached(
        "INSERT INTO watchers (id, status, blob) VALUES (?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, blob = excluded.blob",
    )?;
    stmt.execute(params![w.id.as_str(), status, blob])?;
    Ok(())
}

pub fn list_watchers(tx: &Transaction<'_>) -> Result<Vec<Watcher>, StoreError> {
    let mut stmt = tx.prepare_cached("SELECT blob FROM watchers ORDER BY id ASC")?;
    let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
    let mut out = Vec::new();
    for r in rows {
        let blob = r?;
        let w = if let Ok((_, raw)) = decode_raw_envelope(&blob) {
            serde_json::from_slice::<Watcher>(&raw)
                .map_err(|e| StoreError::Encode(format!("corrupt watcher json: {e}")))?
        } else {
            let (_, legacy): (u8, Watcher) = decode_envelope(&blob)?;
            legacy
        };
        out.push(w);
    }
    Ok(out)
}

pub fn delete_watcher(tx: &Transaction<'_>, id: &str) -> Result<bool, StoreError> {
    let mut stmt = tx.prepare_cached("DELETE FROM watchers WHERE id = ?1")?;
    Ok(stmt.execute(params![id])? > 0)
}
