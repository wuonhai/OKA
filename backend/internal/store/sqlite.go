// Package store provides lazy-loaded singleflight-deduplicated per-workspace
// SQLite WAL databases, idle eviction, encrypted server_models.db propagation,
// and an in-memory monotonic SSE EventRingHub.
package store

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"

	"github.com/wuonhai/oka/internal/vault"
)

const SchemaDDL = `
CREATE TABLE IF NOT EXISTS meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
	id         TEXT PRIMARY KEY,
	title      TEXT NOT NULL,
	pinned     INTEGER NOT NULL DEFAULT 0,
	archived   INTEGER NOT NULL DEFAULT 0,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
	id               TEXT PRIMARY KEY,
	thread_id        TEXT NOT NULL,
	role             TEXT NOT NULL,
	status           TEXT NOT NULL,
	thinking         TEXT,
	blocks_json      TEXT NOT NULL,
	attachments_json TEXT NOT NULL DEFAULT '[]',
	reactions_json   TEXT NOT NULL DEFAULT '[]',
	reaction_version INTEGER NOT NULL DEFAULT 0,
	task_id          TEXT,
	reply_to_id      TEXT,
	source_channel   TEXT,
	created_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_thread_ts ON messages(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_messages_created_at ON messages(created_at DESC);
CREATE TABLE IF NOT EXISTS tasks (
	task_id      TEXT PRIMARY KEY,
	thread_id    TEXT NOT NULL,
	title        TEXT NOT NULL,
	state        TEXT NOT NULL,
	step_label   TEXT NOT NULL,
	tool_capsule TEXT,
	snapshot_id  TEXT,
	updated_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_thread_state ON tasks(thread_id, state);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at DESC);
CREATE TABLE IF NOT EXISTS decisions (
	decision_id        TEXT PRIMARY KEY,
	task_id            TEXT,
	thread_id          TEXT,
	kind               TEXT NOT NULL,
	status             TEXT NOT NULL,
	title              TEXT NOT NULL,
	body               TEXT NOT NULL,
	risk               TEXT,
	screenshot_url     TEXT,
	qr_payload         TEXT,
	allow_custom_input INTEGER NOT NULL DEFAULT 0,
	options_json       TEXT NOT NULL,
	resolution_label   TEXT,
	created_at         INTEGER NOT NULL,
	expires_at         INTEGER
);
CREATE INDEX IF NOT EXISTS idx_decisions_status_created ON decisions(status, created_at);
CREATE TABLE IF NOT EXISTS inbox (
	id         TEXT PRIMARY KEY,
	task_id    TEXT NOT NULL,
	thread_id  TEXT,
	text       TEXT NOT NULL,
	kind       TEXT NOT NULL,
	position   INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS artifacts (
	id            TEXT PRIMARY KEY,
	task_id       TEXT NOT NULL,
	task_title    TEXT NOT NULL,
	kind          TEXT NOT NULL,
	title         TEXT NOT NULL,
	rel_path      TEXT NOT NULL,
	mime          TEXT NOT NULL,
	size          INTEGER NOT NULL,
	preview_mode  TEXT NOT NULL,
	thumbnail_url TEXT,
	page_count    INTEGER,
	snapshot_id   TEXT,
	thread_id     TEXT,
	message_id    TEXT,
	created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_artifacts_created_at ON artifacts(created_at DESC);
CREATE TABLE IF NOT EXISTS uploads (
	id         TEXT PRIMARY KEY,
	name       TEXT NOT NULL,
	mime       TEXT NOT NULL,
	size       INTEGER NOT NULL,
	rel_path   TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS schedules (
	id                TEXT PRIMARY KEY,
	title             TEXT NOT NULL,
	prompt            TEXT NOT NULL,
	kind              TEXT NOT NULL,
	expression        TEXT NOT NULL,
	timezone          TEXT NOT NULL,
	status            TEXT NOT NULL,
	completed_at      INTEGER,
	next_run_at       INTEGER,
	last_run_at       INTEGER,
	delivery_target   TEXT,
	active_hours_json TEXT,
	auto_deliver_im   INTEGER NOT NULL DEFAULT 1,
	created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_schedules_status_next ON schedules(status, next_run_at);
CREATE TABLE IF NOT EXISTS schedule_runs (
	id            TEXT PRIMARY KEY,
	schedule_id   TEXT NOT NULL,
	ran_at        INTEGER NOT NULL,
	outcome       TEXT NOT NULL,
	summary       TEXT NOT NULL,
	scheduled_for INTEGER,
	task_id       TEXT,
	message_id    TEXT,
	error_code    TEXT
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched_ran ON schedule_runs(schedule_id, ran_at DESC);
CREATE TABLE IF NOT EXISTS todos (
	id            TEXT PRIMARY KEY,
	title         TEXT NOT NULL,
	note          TEXT,
	category      TEXT,
	parent_id     TEXT,
	status        TEXT NOT NULL,
	completed_at  INTEGER,
	due_at        INTEGER,
	snoozed_until INTEGER,
	created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS watchers (
	id                  TEXT PRIMARY KEY,
	name                TEXT NOT NULL,
	source_kind         TEXT NOT NULL,
	target              TEXT NOT NULL,
	condition_summary   TEXT NOT NULL,
	status              TEXT NOT NULL,
	cooldown_sec        INTEGER NOT NULL DEFAULT 300,
	active_window       TEXT,
	silence_timeout_sec INTEGER,
	last_checked_at     INTEGER,
	last_triggered_at   INTEGER,
	consecutive_errors  INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS watcher_history (
	id         TEXT PRIMARY KEY,
	watcher_id TEXT NOT NULL,
	kind       TEXT NOT NULL,
	summary    TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_watcher_history_watcher_ts ON watcher_history(watcher_id, created_at DESC);
CREATE TABLE IF NOT EXISTS memory_docs (
	path       TEXT PRIMARY KEY,
	title      TEXT NOT NULL,
	category   TEXT NOT NULL,
	content    TEXT NOT NULL,
	revision   INTEGER NOT NULL DEFAULT 1,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_snapshots (
	id            TEXT PRIMARY KEY,
	reason        TEXT NOT NULL,
	doc_count     INTEGER NOT NULL,
	snapshot_json TEXT NOT NULL,
	created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_snapshots (
	id             TEXT PRIMARY KEY,
	label          TEXT NOT NULL,
	auto_pre_write INTEGER NOT NULL DEFAULT 0,
	files_changed  INTEGER NOT NULL DEFAULT 0,
	created_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS governor_tickets (
	id         TEXT PRIMARY KEY,
	source     TEXT NOT NULL,
	summary    TEXT NOT NULL,
	state      TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS governor_evals (
	id         TEXT PRIMARY KEY,
	ticket_id  TEXT NOT NULL,
	verdict    TEXT NOT NULL,
	reason     TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_daily (
	day                 TEXT PRIMARY KEY,
	input_tokens        INTEGER NOT NULL DEFAULT 0,
	output_tokens       INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens   INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens  INTEGER NOT NULL DEFAULT 0,
	cost_usd_micros     INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS event_log (
	seq        INTEGER PRIMARY KEY,
	event_type TEXT NOT NULL,
	payload    TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS turn_entries (
	seq             INTEGER PRIMARY KEY AUTOINCREMENT,
	thread_id       TEXT NOT NULL,
	task_id         TEXT,
	role            TEXT NOT NULL,
	content         TEXT NOT NULL,
	reasoning       TEXT,
	tool_calls_json TEXT,
	tool_call_id    TEXT,
	kind            TEXT NOT NULL,
	created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turn_entries_thread_seq ON turn_entries(thread_id, seq);
CREATE TABLE IF NOT EXISTS call_memos (
	task_id      TEXT NOT NULL,
	call_id      TEXT NOT NULL,
	tool_name    TEXT NOT NULL,
	args_hash    TEXT NOT NULL,
	safety_class TEXT NOT NULL,
	phase        TEXT NOT NULL,
	result_text  TEXT,
	blocks_json  TEXT,
	error_text   TEXT,
	updated_at   INTEGER NOT NULL,
	PRIMARY KEY(task_id, call_id)
);
CREATE TABLE IF NOT EXISTS idempotency_keys (
	scope_key     TEXT PRIMARY KEY,
	response_json TEXT NOT NULL,
	created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS thread_compactions (
	thread_id          TEXT PRIMARY KEY,
	active_head_seq    INTEGER NOT NULL,
	summary_text       TEXT NOT NULL,
	compacted_at       INTEGER NOT NULL,
	cooldown_until_seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS governor_outbox (
	id           INTEGER PRIMARY KEY AUTOINCREMENT,
	ticket_id    TEXT NOT NULL,
	topic        TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	attempts     INTEGER NOT NULL DEFAULT 0,
	next_try_at  INTEGER NOT NULL,
	status       TEXT NOT NULL DEFAULT 'pending',
	created_at   INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_governor_outbox_pending ON governor_outbox(status, next_try_at);
CREATE TABLE IF NOT EXISTS memory_tombstones (
	path         TEXT PRIMARY KEY,
	content_hash TEXT NOT NULL,
	deleted_at   INTEGER NOT NULL,
	expires_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_snapshot_files (
	snapshot_id  TEXT NOT NULL,
	rel_path     TEXT NOT NULL,
	existed      INTEGER NOT NULL DEFAULT 1,
	content_hash TEXT NOT NULL,
	size         INTEGER NOT NULL,
	PRIMARY KEY(snapshot_id, rel_path)
);
CREATE INDEX IF NOT EXISTS idx_ws_snap_files_snap ON workspace_snapshot_files(snapshot_id);
` + vault.SchemaDDL

func buildSQLiteDSN(path string, readOnly bool) string {
	abs, err := filepath.Abs(path)
	if err != nil {
		abs = path
	}
	slash := filepath.ToSlash(abs)
	if len(slash) >= 2 && slash[1] == ':' {
		slash = "/" + slash
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "cache_size(-512)")
	q.Add("_pragma", "mmap_size(0)")
	q.Add("_pragma", "temp_store(DEFAULT)")
	if readOnly {
		q.Add("_pragma", "query_only(1)")
	} else {
		q.Add("_pragma", "journal_mode(WAL)")
		q.Add("_pragma", "synchronous(NORMAL)")
		q.Add("_pragma", "wal_autocheckpoint(1000)")
		q.Add("_pragma", "journal_size_limit(67108864)")
	}
	return "file:" + slash + "?" + q.Encode()
}

func OpenSQLite(path string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", buildSQLiteDSN(path, false))
	if err != nil {
		return nil, err
	}
	// Single-writer discipline avoids SQLITE_BUSY under pure-Go driver
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	db.SetConnMaxLifetime(0)

	if err := db.Ping(); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("open sqlite ping: %w", err)
	}
	if _, err := db.Exec(SchemaDDL); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("init schema: %w", err)
	}
	if err := migrateTenantSchema(db); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("migrate schema: %w", err)
	}
	return db, nil
}

func migrateTenantSchema(db *sql.DB) error {
	rows, err := db.Query(`PRAGMA table_info(schedules)`)
	if err != nil {
		return err
	}
	cols := map[string]bool{}
	for rows.Next() {
		var cid int
		var name, ctype string
		var notnull int
		var dflt sql.NullString
		var pk int
		if rows.Scan(&cid, &name, &ctype, &notnull, &dflt, &pk) == nil {
			cols[name] = true
		}
	}
	_ = rows.Close()
	if !cols["active_hours_json"] {
		if _, err := db.Exec(`ALTER TABLE schedules ADD COLUMN active_hours_json TEXT`); err != nil {
			return err
		}
	}
	if !cols["auto_deliver_im"] {
		if _, err := db.Exec(`ALTER TABLE schedules ADD COLUMN auto_deliver_im INTEGER NOT NULL DEFAULT 1`); err != nil {
			return err
		}
	}
	return nil
}

// OpenSQLiteReadOnly opens a concurrent WAL reader pool (MaxOpenConns=4, query_only=1).
func OpenSQLiteReadOnly(path string) (*sql.DB, error) {
	rdb, err := sql.Open("sqlite", buildSQLiteDSN(path, true))
	if err != nil {
		return nil, err
	}
	rdb.SetMaxOpenConns(4)
	rdb.SetMaxIdleConns(2)
	rdb.SetConnMaxLifetime(0)
	if err := rdb.Ping(); err != nil {
		_ = rdb.Close()
		return nil, fmt.Errorf("open sqlite reader ping: %w", err)
	}
	return rdb, nil
}

func NowMs() int64 {
	return time.Now().UnixMilli()
}

func GetMetaJSON(db *sql.DB, key string, dst any) (bool, error) {
	var raw string
	err := db.QueryRow(`SELECT value FROM meta WHERE key = ?`, key).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if err := json.Unmarshal([]byte(raw), dst); err != nil {
		return false, err
	}
	return true, nil
}

func SetMetaJSON(db *sql.DB, key string, val any) error {
	b, err := json.Marshal(val)
	if err != nil {
		return err
	}
	_, err = db.Exec(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, string(b),
	)
	return err
}

func SetMetaJSONTx(tx *sql.Tx, key string, val any) error {
	b, err := json.Marshal(val)
	if err != nil {
		return err
	}
	_, err = tx.Exec(
		`INSERT INTO meta (key, value) VALUES (?, ?)
		 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
		key, string(b),
	)
	return err
}
