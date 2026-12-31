use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};

use crate::{
    error::StoreError,
    ids::{
        ConversationId, EntryId, EvalId, Seq, TaskId, ThreadId, TicketId, TriggerId, WorkspaceId,
    },
    schema::{
        PRAGMAS_NORMAL, PRAGMAS_STRICT, SCHEMA_V1_DDL, SCHEMA_V2_MIGRATION_DDL, SCHEMA_VERSION,
    },
};

pub const DEFAULT_CACHE_KIB: i64 = 4000;
pub const DEFAULT_MMAP_BYTES: i64 = 64 * 1024 * 1024;
pub const DEFAULT_EVENT_LOG_MAX_ROWS: i64 = 10_000;

const DIRTY_SEQ: u16 = 1 << 0;
const DIRTY_CONV: u16 = 1 << 1;
const DIRTY_ENTRY: u16 = 1 << 2;
const DIRTY_TASK: u16 = 1 << 3;
const DIRTY_INBOX: u16 = 1 << 4;
const DIRTY_TRIGGER: u16 = 1 << 5;
const DIRTY_THREAD: u16 = 1 << 6;
const DIRTY_TICKET: u16 = 1 << 7;
const DIRTY_EVAL: u16 = 1 << 8;
const DIRTY_OUTBOX: u16 = 1 << 9;

/// In-memory write-behind ID counters loaded once per `WorkspaceDb` open and
/// flushed at most once per SQLite transaction (eliminating per-row `meta` churn).
/// Rolled back automatically on transaction failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DbCounters {
    pub next_seq: u64,
    pub next_conv_id: u64,
    pub next_entry_id: u64,
    pub next_task_id: u64,
    pub next_inbox_id: u64,
    pub next_trigger_id: u64,
    pub next_thread_id: u64,
    pub next_ticket_id: u64,
    pub next_eval_id: u64,
    pub next_outbox_id: u64,
    dirty_mask: u16,
}

impl Default for DbCounters {
    fn default() -> Self {
        Self {
            next_seq: 1,
            next_conv_id: 1,
            next_entry_id: 1,
            next_task_id: 1,
            next_inbox_id: 1,
            next_trigger_id: 1,
            next_thread_id: 1,
            next_ticket_id: 1,
            next_eval_id: 1,
            next_outbox_id: 1,
            dirty_mask: 0,
        }
    }
}

impl DbCounters {
    pub fn load(conn: &Connection) -> Result<Self, StoreError> {
        let mut c = Self::default();
        let mut stmt = conn.prepare_cached(
            "SELECT key, value FROM meta WHERE key IN (
                'next_seq','next_conv_id','next_entry_id','next_task_id','next_inbox_id',
                'next_trigger_id','next_thread_id','next_ticket_id','next_eval_id','next_outbox_id'
            )",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?)))?;
        for row in rows {
            let (k, raw) = row?;
            if raw.len() == 8 {
                let mut arr = [0u8; 8];
                arr.copy_from_slice(&raw);
                let val = u64::from_le_bytes(arr);
                match k.as_str() {
                    "next_seq" => c.next_seq = val,
                    "next_conv_id" => c.next_conv_id = val,
                    "next_entry_id" => c.next_entry_id = val,
                    "next_task_id" => c.next_task_id = val,
                    "next_inbox_id" => c.next_inbox_id = val,
                    "next_trigger_id" => c.next_trigger_id = val,
                    "next_thread_id" => c.next_thread_id = val,
                    "next_ticket_id" => c.next_ticket_id = val,
                    "next_eval_id" => c.next_eval_id = val,
                    "next_outbox_id" => c.next_outbox_id = val,
                    _ => {}
                }
            }
        }
        Ok(c)
    }

    #[inline]
    pub fn alloc_seq(&mut self) -> Seq {
        let v = self.next_seq;
        self.next_seq += 1;
        self.dirty_mask |= DIRTY_SEQ;
        Seq(v)
    }

    #[inline]
    pub fn alloc_conv_id(&mut self) -> ConversationId {
        let v = self.next_conv_id;
        self.next_conv_id += 1;
        self.dirty_mask |= DIRTY_CONV;
        ConversationId(v)
    }

    #[inline]
    pub fn alloc_entry_id(&mut self) -> EntryId {
        let v = self.next_entry_id;
        self.next_entry_id += 1;
        self.dirty_mask |= DIRTY_ENTRY;
        EntryId(v)
    }

    #[inline]
    pub fn alloc_task_id(&mut self) -> TaskId {
        let v = self.next_task_id;
        self.next_task_id += 1;
        self.dirty_mask |= DIRTY_TASK;
        TaskId(v)
    }

    #[inline]
    pub fn alloc_inbox_id(&mut self) -> u64 {
        let v = self.next_inbox_id;
        self.next_inbox_id += 1;
        self.dirty_mask |= DIRTY_INBOX;
        v
    }

    #[inline]
    pub fn alloc_trigger_id(&mut self) -> TriggerId {
        let v = self.next_trigger_id;
        self.next_trigger_id += 1;
        self.dirty_mask |= DIRTY_TRIGGER;
        TriggerId(v)
    }

    #[inline]
    pub fn alloc_thread_id(&mut self) -> ThreadId {
        let v = self.next_thread_id;
        self.next_thread_id += 1;
        self.dirty_mask |= DIRTY_THREAD;
        ThreadId(v)
    }

    #[inline]
    pub fn alloc_ticket_id(&mut self) -> TicketId {
        let v = self.next_ticket_id;
        self.next_ticket_id += 1;
        self.dirty_mask |= DIRTY_TICKET;
        TicketId(v)
    }

    #[inline]
    pub fn alloc_eval_id(&mut self) -> EvalId {
        let v = self.next_eval_id;
        self.next_eval_id += 1;
        self.dirty_mask |= DIRTY_EVAL;
        EvalId(v)
    }

    #[inline]
    pub fn alloc_outbox_id(&mut self) -> u64 {
        let v = self.next_outbox_id;
        self.next_outbox_id += 1;
        self.dirty_mask |= DIRTY_OUTBOX;
        v
    }

    pub fn flush(&mut self, tx: &Transaction<'_>) -> Result<(), StoreError> {
        if self.dirty_mask == 0 {
            return Ok(());
        }
        let mut stmt = tx.prepare_cached(
            "INSERT INTO meta (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        )?;
        if (self.dirty_mask & DIRTY_SEQ) != 0 {
            stmt.execute(params!["next_seq", self.next_seq.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_CONV) != 0 {
            stmt.execute(params!["next_conv_id", self.next_conv_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_ENTRY) != 0 {
            stmt.execute(params!["next_entry_id", self.next_entry_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_TASK) != 0 {
            stmt.execute(params!["next_task_id", self.next_task_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_INBOX) != 0 {
            stmt.execute(params!["next_inbox_id", self.next_inbox_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_TRIGGER) != 0 {
            stmt.execute(params!["next_trigger_id", self.next_trigger_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_THREAD) != 0 {
            stmt.execute(params!["next_thread_id", self.next_thread_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_TICKET) != 0 {
            stmt.execute(params!["next_ticket_id", self.next_ticket_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_EVAL) != 0 {
            stmt.execute(params!["next_eval_id", self.next_eval_id.to_le_bytes().to_vec()])?;
        }
        if (self.dirty_mask & DIRTY_OUTBOX) != 0 {
            stmt.execute(params!["next_outbox_id", self.next_outbox_id.to_le_bytes().to_vec()])?;
        }
        self.dirty_mask = 0;
        Ok(())
    }
}

#[derive(Debug, Clone)]
pub struct DbConfig {
    pub workspace_id: WorkspaceId,
    pub strict_sync: bool,
    pub cache_kib: i64,
    pub mmap_bytes: i64,
}

impl DbConfig {
    pub fn new(workspace_id: WorkspaceId) -> Self {
        Self {
            workspace_id,
            strict_sync: false,
            cache_kib: DEFAULT_CACHE_KIB,
            mmap_bytes: DEFAULT_MMAP_BYTES,
        }
    }

    pub fn multi_tenant(workspace_id: WorkspaceId) -> Self {
        Self {
            workspace_id,
            strict_sync: false,
            cache_kib: 2000,
            mmap_bytes: 0,
        }
    }
}

/// Exclusive single-writer SQLite connection owned by a single `CoreShard`.
pub struct WorkspaceDb {
    conn: Connection,
    path: Option<PathBuf>,
    workspace_id: WorkspaceId,
    counters: DbCounters,
}

impl WorkspaceDb {
    pub fn open_file(path: impl AsRef<Path>, cfg: &DbConfig) -> Result<Self, StoreError> {
        let path = path.as_ref().to_path_buf();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(&path)?;
        Self::init_conn(conn, Some(path), cfg)
    }

    pub fn open_memory(cfg: &DbConfig) -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        Self::init_conn(conn, None, cfg)
    }

    fn init_conn(conn: Connection, path: Option<PathBuf>, cfg: &DbConfig) -> Result<Self, StoreError> {
        conn.execute_batch(if cfg.strict_sync {
            PRAGMAS_STRICT
        } else {
            PRAGMAS_NORMAL
        })?;
        conn.execute_batch(&format!(
            "PRAGMA cache_size = -{};\nPRAGMA mmap_size = {};",
            cfg.cache_kib.max(256),
            cfg.mmap_bytes.max(0)
        ))?;

        let existing_version: u32 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if existing_version == 0 {
            conn.execute_batch(SCHEMA_V1_DDL)?;
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?1)",
                params![SCHEMA_VERSION.to_le_bytes().to_vec()],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO meta (key, value) VALUES ('workspace_id', ?1)",
                params![cfg.workspace_id.to_bytes().to_vec()],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO meta (key, value) VALUES ('next_seq', ?1)",
                params![1u64.to_le_bytes().to_vec()],
            )?;
            tx.execute(
                "INSERT OR IGNORE INTO meta (key, value) VALUES ('policy_version', ?1)",
                params![1u64.to_le_bytes().to_vec()],
            )?;
            tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
            tx.commit()?;
        } else if existing_version == 1 {
            let tx = conn.unchecked_transaction()?;
            tx.execute_batch(SCHEMA_V2_MIGRATION_DDL)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES ('schema_version', ?1)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![SCHEMA_VERSION.to_le_bytes().to_vec()],
            )?;
            tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))?;
            tx.commit()?;
        } else if existing_version != SCHEMA_VERSION {
            return Err(StoreError::UnsupportedSchemaVersion {
                found: existing_version,
                expected: SCHEMA_VERSION,
            });
        }

        let counters = DbCounters::load(&conn)?;
        Ok(Self {
            conn,
            path,
            workspace_id: cfg.workspace_id,
            counters,
        })
    }

    pub fn workspace_id(&self) -> WorkspaceId {
        self.workspace_id
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    pub fn journal_mode(&self) -> Result<String, StoreError> {
        Ok(self.conn.query_row("PRAGMA journal_mode", [], |r| r.get(0))?)
    }

    /// Runs `f` inside an atomic `BEGIN IMMEDIATE` transaction.
    /// Rolls back automatically if `f` returns `Err`.
    pub fn atomic_tx<F, R>(&mut self, f: F) -> Result<R, StoreError>
    where
        F: FnOnce(&Transaction<'_>) -> Result<R, StoreError>,
    {
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let out = f(&tx)?;
        tx.commit()?;
        Ok(out)
    }

    /// Runs `f` inside an atomic `BEGIN IMMEDIATE` transaction with cached
    /// write-behind `DbCounters`. Dirty counters flush ONCE before commit and
    /// roll back cleanly in memory if `f` or `commit` fails.
    pub fn atomic_tx_with_counters<F, R>(&mut self, f: F) -> Result<R, StoreError>
    where
        F: FnOnce(&Transaction<'_>, &mut DbCounters) -> Result<R, StoreError>,
    {
        let saved = self.counters;
        let tx = self.conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        match f(&tx, &mut self.counters) {
            Ok(out) => {
                if let Err(err) = self.counters.flush(&tx) {
                    self.counters = saved;
                    return Err(err);
                }
                if let Err(err) = tx.commit() {
                    self.counters = saved;
                    return Err(err.into());
                }
                Ok(out)
            }
            Err(err) => {
                self.counters = saved;
                Err(err)
            }
        }
    }

    /// Opens an independent read-only WAL connection for concurrent reads
    /// without blocking the single-writer shard.
    pub fn read_only_handle(&self) -> Result<Connection, StoreError> {
        let Some(path) = &self.path else {
            return Err(StoreError::Conflict(
                "in-memory sqlite db does not support separate read-only handles".into(),
            ));
        };
        let conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;")?;
        Ok(conn)
    }
}

/// Allocates and persists the next monotonic workspace sequence number.
pub fn next_seq(tx: &Transaction<'_>) -> Result<Seq, StoreError> {
    let mut sel = tx.prepare_cached("SELECT value FROM meta WHERE key = 'next_seq'")?;
    let raw: Vec<u8> = sel.query_row([], |r| r.get(0))?;
    let cur = if raw.len() == 8 {
        let mut arr = [0u8; 8];
        arr.copy_from_slice(&raw);
        u64::from_le_bytes(arr)
    } else {
        1
    };
    let next = cur + 1;
    let mut upd = tx.prepare_cached("UPDATE meta SET value = ?1 WHERE key = 'next_seq'")?;
    upd.execute(params![next.to_le_bytes().to_vec()])?;
    Ok(Seq(cur))
}

pub fn peek_next_seq(tx: &Transaction<'_>) -> Result<Seq, StoreError> {
    let mut sel = tx.prepare_cached("SELECT value FROM meta WHERE key = 'next_seq'")?;
    let raw: Option<Vec<u8>> = sel.query_row([], |r| r.get(0)).optional()?;
    let cur = match raw {
        Some(v) if v.len() == 8 => {
            let mut arr = [0u8; 8];
            arr.copy_from_slice(&v);
            u64::from_le_bytes(arr)
        }
        _ => 1,
    };
    Ok(Seq(cur))
}

pub fn append_event_log(
    tx: &Transaction<'_>,
    seq: Seq,
    event_type: &str,
    payload_bytes: &[u8],
    now_ms: i64,
) -> Result<(), StoreError> {
    let mut stmt = tx.prepare_cached(
        "INSERT INTO event_log (seq, event_type, payload_bytes, created_at) VALUES (?1, ?2, ?3, ?4)",
    )?;
    stmt.execute(params![seq.0 as i64, event_type, payload_bytes, now_ms])?;
    Ok(())
}

pub fn read_event_log_after(
    conn: &Connection,
    after_seq: u64,
    limit: usize,
) -> Result<Vec<(u64, String, Vec<u8>)>, StoreError> {
    let mut stmt = conn.prepare_cached(
        "SELECT seq, event_type, payload_bytes FROM event_log WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![after_seq as i64, limit as i64], |r| {
        Ok((r.get::<_, i64>(0)? as u64, r.get(1)?, r.get(2)?))
    })?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row?);
    }
    Ok(out)
}

pub fn prune_event_log(
    tx: &Transaction<'_>,
    max_rows: i64,
    cutoff_ms: i64,
) -> Result<usize, StoreError> {
    let mut stmt = tx.prepare_cached(
        "DELETE FROM event_log WHERE created_at < ?1 OR seq <= COALESCE((SELECT seq FROM event_log ORDER BY seq DESC LIMIT 1 OFFSET ?2), 0)",
    )?;
    Ok(stmt.execute(params![cutoff_ms, max_rows.max(0)])?)
}
