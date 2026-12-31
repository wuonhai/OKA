pub const SCHEMA_VERSION: u32 = 2;

/// Additive migration from Schema v1 to v2:
/// creates `durable_doc_deltas` and backfills any existing `durable_docs` rows as base snapshots.
pub const SCHEMA_V2_MIGRATION_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS durable_doc_deltas (
    scope_kind   INTEGER NOT NULL,
    scope_id     INTEGER NOT NULL,
    doc_kind     TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    version      INTEGER NOT NULL,
    is_snapshot  INTEGER NOT NULL DEFAULT 0,
    payload_blob BLOB NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, doc_kind, seq)
) WITHOUT ROWID;
INSERT OR IGNORE INTO durable_doc_deltas (scope_kind, scope_id, doc_kind, seq, version, is_snapshot, payload_blob)
SELECT scope_kind, scope_id, doc_kind, seq, version, 1, payload_blob FROM durable_docs;
"#;

pub const PRAGMAS_NORMAL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;
PRAGMA wal_autocheckpoint = 1000;
"#;

pub const PRAGMAS_STRICT: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;
PRAGMA busy_timeout = 5000;
PRAGMA wal_autocheckpoint = 1000;
"#;

pub const SCHEMA_V1_DDL: &str = r#"
-- 1. 元数据与单调序列
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value BLOB NOT NULL
) WITHOUT ROWID;

-- 2. 会话树（支持任意节点 Fork）
CREATE TABLE IF NOT EXISTS conversations (
    id                    INTEGER PRIMARY KEY,
    parent_id             INTEGER REFERENCES conversations(id),
    fork_entry_id         INTEGER,
    owner_task_id         INTEGER,
    provider_session_uuid BLOB NOT NULL,
    agent_blob            BLOB NOT NULL,
    active_head_entry_id  INTEGER,
    created_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conv_owner ON conversations(owner_task_id) WHERE owner_task_id IS NOT NULL;

-- 3. 不可变对话日志（Provider 无关规范 postcard + 原始 Bytes）
CREATE TABLE IF NOT EXISTS entries (
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    seq             INTEGER NOT NULL UNIQUE,
    kind            INTEGER NOT NULL,
    token_est       INTEGER NOT NULL DEFAULT 0,
    by_task_id      INTEGER,
    payload_blob    BLOB NOT NULL,
    created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_entries_conv_id ON entries(conversation_id, id);

-- 4. Durable Task 状态机（所有长跑工作与挂起任务的唯一真源）
CREATE TABLE IF NOT EXISTS tasks (
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    owner_task_id   INTEGER REFERENCES tasks(id),
    kind            INTEGER NOT NULL,
    version         INTEGER NOT NULL,
    background      INTEGER NOT NULL DEFAULT 0,
    abort_requested INTEGER NOT NULL DEFAULT 0,
    status          INTEGER NOT NULL,
    epoch           INTEGER NOT NULL DEFAULT 1,
    wake_at         INTEGER,
    restarts        INTEGER NOT NULL DEFAULT 0,
    state_blob      BLOB NOT NULL,
    started_at      INTEGER,
    ended_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_tasks_live   ON tasks(status, id) WHERE status != 5;
CREATE INDEX IF NOT EXISTS idx_tasks_owner  ON tasks(owner_task_id) WHERE owner_task_id IS NOT NULL AND status != 5;
CREATE INDEX IF NOT EXISTS idx_tasks_wake   ON tasks(wake_at) WHERE wake_at IS NOT NULL AND status != 5;
CREATE INDEX IF NOT EXISTS idx_tasks_conv   ON tasks(conversation_id) WHERE status != 5;

-- 5. Task 外部强类型信号（支持 Early Signal 提前送达与幂等去重）
CREATE TABLE IF NOT EXISTS task_signals (
    task_id      INTEGER NOT NULL REFERENCES tasks(id),
    signal_kind  INTEGER NOT NULL,
    signal_key   TEXT NOT NULL,
    status       INTEGER NOT NULL,
    payload_blob BLOB NOT NULL,
    delivered_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, signal_kind, signal_key)
) WITHOUT ROWID;

-- 6. Nested Call & Code Mode 确定性重放 Memo
CREATE TABLE IF NOT EXISTS call_memos (
    task_id       INTEGER NOT NULL REFERENCES tasks(id),
    memo_key      TEXT NOT NULL,
    child_task_id INTEGER,
    result_blob   BLOB,
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (task_id, memo_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_memos_child ON call_memos(task_id, child_task_id) WHERE child_task_id IS NOT NULL;

-- 7. 轻量通用扩展文档槽（与核心状态同事务原子提交；支持 rewindable delta 链与 asOf 历史回放）
CREATE TABLE IF NOT EXISTS durable_docs (
    scope_kind   INTEGER NOT NULL,
    scope_id     INTEGER NOT NULL,
    doc_kind     TEXT NOT NULL,
    version      INTEGER NOT NULL,
    seq          INTEGER NOT NULL,
    payload_blob BLOB NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, doc_kind)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS durable_doc_deltas (
    scope_kind   INTEGER NOT NULL,
    scope_id     INTEGER NOT NULL,
    doc_kind     TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    version      INTEGER NOT NULL,
    is_snapshot  INTEGER NOT NULL DEFAULT 0,
    payload_blob BLOB NOT NULL,
    PRIMARY KEY (scope_kind, scope_id, doc_kind, seq)
) WITHOUT ROWID;

-- 8. 5 类统一 DecisionCard（全通过 signal_key 唤醒对应 Task）
CREATE TABLE IF NOT EXISTS decisions (
    id              BLOB PRIMARY KEY,
    task_id         INTEGER REFERENCES tasks(id),
    kind            INTEGER NOT NULL,
    status          INTEGER NOT NULL,
    signal_key      TEXT NOT NULL,
    card_blob       BLOB NOT NULL,
    resolution_blob BLOB,
    created_at      INTEGER NOT NULL,
    expires_at      INTEGER
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_decisions_pending ON decisions(created_at) WHERE status = 0;

-- 9. Inbox 队列（支持 queue/steer/interrupt 与幂等键）
CREATE TABLE IF NOT EXISTS inbox (
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER NOT NULL REFERENCES conversations(id),
    task_id         INTEGER,
    priority        INTEGER NOT NULL,
    idempotency_key TEXT,
    on_abort        INTEGER NOT NULL DEFAULT 0,
    payload_blob    BLOB NOT NULL,
    consumed_at     INTEGER,
    created_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_idem ON inbox(conversation_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_pending ON inbox(conversation_id, priority, id) WHERE consumed_at IS NULL;

-- 10. 治理层：Trigger / Thread / Ticket / Eval / Outbox（与 Durable 同库同事务）
CREATE TABLE IF NOT EXISTS triggers (
    id            INTEGER PRIMARY KEY,
    source_id     TEXT NOT NULL,
    external_id   TEXT NOT NULL,
    actor_id      TEXT NOT NULL,
    actor_is_bot  INTEGER NOT NULL DEFAULT 0,
    addressed     INTEGER NOT NULL DEFAULT 0,
    occurred_at   INTEGER NOT NULL,
    payload_blob  BLOB NOT NULL,
    UNIQUE(source_id, external_id)
);

CREATE TABLE IF NOT EXISTS threads (
    id            INTEGER PRIMARY KEY,
    source_id     TEXT NOT NULL,
    thread_key    TEXT NOT NULL,
    active        INTEGER NOT NULL DEFAULT 0,
    eval_pending  INTEGER NOT NULL DEFAULT 0,
    expired_count INTEGER NOT NULL DEFAULT 0,
    meta_blob     BLOB NOT NULL,
    UNIQUE(source_id, thread_key)
);
CREATE INDEX IF NOT EXISTS idx_threads_active ON threads(id) WHERE active = 1;

CREATE TABLE IF NOT EXISTS trigger_threads (
    thread_id  INTEGER NOT NULL REFERENCES threads(id),
    trigger_id INTEGER NOT NULL REFERENCES triggers(id),
    is_human   INTEGER NOT NULL,
    at         INTEGER NOT NULL,
    PRIMARY KEY (thread_id, at, trigger_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS tickets (
    id              INTEGER PRIMARY KEY,
    conversation_id INTEGER REFERENCES conversations(id),
    open            INTEGER NOT NULL DEFAULT 1,
    stage           INTEGER NOT NULL,
    mandate_blob    BLOB NOT NULL,
    state_blob      BLOB NOT NULL,
    updated_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_open ON tickets(stage, updated_at) WHERE open = 1;

CREATE TABLE IF NOT EXISTS eval_decisions (
    id             INTEGER PRIMARY KEY,
    thread_id      INTEGER NOT NULL REFERENCES threads(id),
    policy_version INTEGER NOT NULL,
    outcome        INTEGER NOT NULL,
    dismissed      INTEGER NOT NULL DEFAULT 0,
    reason_blob    BLOB NOT NULL,
    created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_receipts (
    id           INTEGER PRIMARY KEY,
    dedupe_key   TEXT NOT NULL UNIQUE,
    ticket_id    INTEGER,
    channel_key  TEXT NOT NULL,
    status       INTEGER NOT NULL,
    attempts     INTEGER NOT NULL DEFAULT 0,
    next_due_at  INTEGER NOT NULL,
    last_error   TEXT,
    payload_blob BLOB NOT NULL,
    created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_receipts(next_due_at, id) WHERE status = 0;

-- 11. 调度、监听、事件环持久化与加密凭据库
CREATE TABLE IF NOT EXISTS schedules (
    id          TEXT PRIMARY KEY,
    status      INTEGER NOT NULL,
    next_run_at INTEGER,
    blob        BLOB NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules(next_run_at) WHERE status = 0 AND next_run_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS watchers (
    id          TEXT PRIMARY KEY,
    status      INTEGER NOT NULL,
    blob        BLOB NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS event_log (
    seq           INTEGER PRIMARY KEY,
    event_type    TEXT NOT NULL,
    payload_bytes BLOB NOT NULL,
    created_at    INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_credentials (
    name       TEXT PRIMARY KEY,
    nonce      BLOB NOT NULL,
    ciphertext BLOB NOT NULL,
    updated_at INTEGER NOT NULL
) WITHOUT ROWID;
"#;
