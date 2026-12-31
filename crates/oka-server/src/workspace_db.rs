use std::collections::HashSet;

use oka_context::MemoryStore;
use oka_protocol::*;
use oka_store::{decode_raw_envelope, encode_raw_envelope, ConversationId, StoreError};
use rusqlite::{params, OptionalExtension, Transaction};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

pub const MAIN_THREAD_ID: &str = "main";
pub const MAIN_THREAD_TITLE: &str = "主聊天";
pub const STALE_UPLOAD_TTL_MS: i64 = 24 * 3600 * 1000;

const META_PROFILE: &str = "tenant_profile";
const META_COMPACTION: &str = "tenant_compaction";
const META_USAGE: &str = "tenant_usage";
const META_SANDBOX: &str = "tenant_sandbox";
const META_TRIAGE: &str = "tenant_triage";
const META_MCP_SERVERS: &str = "tenant_mcp_servers";
const META_SKILLS: &str = "tenant_skills";
const META_CHANNELS: &str = "tenant_channels";
const META_REMOTE: &str = "tenant_remote";
const META_MEMORY_STORE: &str = "tenant_memory_store";
const META_MSG_TO_TASK: &str = "tenant_msg_to_task";

const WORKSPACE_DOMAIN_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS chat_threads (
    id              TEXT PRIMARY KEY,
    title           TEXT NOT NULL,
    updated_at      INTEGER NOT NULL,
    pinned          INTEGER NOT NULL DEFAULT 0,
    archived        INTEGER NOT NULL DEFAULT 0,
    unread_count    INTEGER NOT NULL DEFAULT 0,
    conversation_id INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_messages (
    id               TEXT PRIMARY KEY,
    thread_id        TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    role             TEXT NOT NULL,
    status           TEXT NOT NULL,
    created_at       INTEGER NOT NULL,
    seq_order        INTEGER NOT NULL,
    thinking         TEXT,
    blocks_json      TEXT NOT NULL,
    attachments_json TEXT NOT NULL,
    reactions_json   TEXT NOT NULL,
    reaction_version INTEGER NOT NULL DEFAULT 0,
    task_id          TEXT,
    reply_to_id      TEXT,
    source_channel   TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_messages_thread_order
    ON chat_messages(thread_id, created_at ASC, seq_order ASC);

CREATE TABLE IF NOT EXISTS uploads (
    id                   TEXT PRIMARY KEY,
    name                 TEXT NOT NULL,
    mime                 TEXT NOT NULL,
    size                 INTEGER NOT NULL,
    status               TEXT NOT NULL,
    url                  TEXT NOT NULL,
    committed_message_id TEXT,
    thread_id            TEXT,
    created_at           INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_uploads_staged
    ON uploads(created_at) WHERE committed_message_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_uploads_msg
    ON uploads(committed_message_id) WHERE committed_message_id IS NOT NULL;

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
    download_url  TEXT NOT NULL,
    thumbnail_url TEXT,
    page_count    INTEGER,
    snapshot_id   TEXT,
    thread_id     TEXT,
    message_id    TEXT,
    created_at    INTEGER NOT NULL
) WITHOUT ROWID;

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
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS schedule_runs (
    id            TEXT PRIMARY KEY,
    schedule_id   TEXT NOT NULL,
    scheduled_for INTEGER NOT NULL,
    ran_at        INTEGER NOT NULL,
    outcome       TEXT NOT NULL,
    summary       TEXT NOT NULL,
    task_id       TEXT,
    message_id    TEXT,
    error_code    TEXT,
    UNIQUE(schedule_id, scheduled_for)
);
CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched
    ON schedule_runs(schedule_id, ran_at DESC);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    key           TEXT PRIMARY KEY,
    payload_hash  TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at    INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_tasks (
    task_id      TEXT PRIMARY KEY,
    thread_id    TEXT NOT NULL,
    title        TEXT NOT NULL,
    state        TEXT NOT NULL,
    step_label   TEXT NOT NULL,
    tool_capsule TEXT,
    snapshot_id  TEXT,
    updated_at   INTEGER NOT NULL,
    durable_id   INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_decisions (
    decision_id         TEXT PRIMARY KEY,
    thread_id           TEXT NOT NULL,
    task_id             TEXT,
    kind                TEXT NOT NULL,
    status              TEXT NOT NULL,
    title               TEXT NOT NULL,
    body                TEXT NOT NULL,
    risk                TEXT,
    screenshot_url      TEXT,
    qr_payload          TEXT,
    allow_custom_input  INTEGER NOT NULL DEFAULT 0,
    options_json        TEXT NOT NULL,
    resolution_label    TEXT,
    created_at          INTEGER NOT NULL,
    expires_at          INTEGER
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS chat_inbox (
    id                TEXT PRIMARY KEY,
    thread_id         TEXT NOT NULL,
    task_id           TEXT NOT NULL,
    text              TEXT NOT NULL,
    kind              TEXT NOT NULL,
    position          INTEGER NOT NULL,
    created_at        INTEGER NOT NULL,
    origin_message_id TEXT
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS watcher_history (
    id         TEXT PRIMARY KEY,
    watcher_id TEXT NOT NULL,
    kind       TEXT NOT NULL,
    summary    TEXT NOT NULL,
    created_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS turn_contexts (
    durable_task_id    INTEGER PRIMARY KEY,
    thread_id          TEXT NOT NULL,
    origin_message_id  TEXT,
    assistant_msg_id   TEXT,
    source_channel     TEXT
) WITHOUT ROWID;
"#;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnContextRow {
    pub durable_task_id: u64,
    pub thread_id: String,
    pub origin_message_id: Option<String>,
    pub assistant_msg_id: Option<String>,
    pub source_channel: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UploadRow {
    pub receipt: UploadReceipt,
    pub committed_message_id: Option<String>,
    pub thread_id: Option<String>,
    pub created_at: i64,
}

#[derive(Clone)]
pub struct LoadedWorkspaceDomain {
    pub threads: Vec<ChatThread>,
    pub thread_convs: FxHashMap<String, ConversationId>,
    pub messages: Vec<ChatMessage>,
    pub tasks: Vec<TaskSummary>,
    pub task_threads: FxHashMap<String, String>,
    pub decisions: Vec<DecisionCard>,
    pub inbox: Vec<InboxItem>,
    pub artifacts: Vec<Artifact>,
    pub uploads: Vec<UploadReceipt>,
    pub todos: Vec<TodoItem>,
    pub schedule_runs: Vec<ScheduleRunRecord>,
    pub watcher_history: Vec<WatcherHistoryRecord>,
    pub turn_contexts: FxHashMap<u64, TurnContextRow>,
    pub profile: Option<UserProfile>,
    pub compaction: Option<CompactionConfig>,
    pub usage: Option<UsageReport>,
    pub sandbox: Option<SandboxPolicy>,
    pub triage: Option<TriagePolicy>,
    pub mcp_servers: Option<Vec<McpServerView>>,
    pub skills: Option<Vec<SkillView>>,
    pub channels: Option<Vec<ChannelView>>,
    pub remote: Option<RemoteStatusView>,
    pub memory: Option<MemoryStore>,
    pub msg_to_task: FxHashMap<String, oka_store::TaskId>,
}

pub fn ensure_workspace_schema(
    tx: &Transaction<'_>,
    default_conv_id: ConversationId,
    now_ms: i64,
) -> Result<(), StoreError> {
    tx.execute_batch(WORKSPACE_DOMAIN_DDL)?;
    let has_origin_col: bool = {
        let mut stmt = tx.prepare_cached("PRAGMA table_info(chat_inbox)")?;
        let cols = stmt.query_map([], |r| r.get::<_, String>(1))?;
        cols.filter_map(Result::ok).any(|c| c == "origin_message_id")
    };
    if !has_origin_col {
        tx.execute_batch("ALTER TABLE chat_inbox ADD COLUMN origin_message_id TEXT;")?;
    }
    tx.execute(
        "INSERT OR IGNORE INTO chat_threads (id, title, updated_at, pinned, archived, unread_count, conversation_id)
         VALUES (?1, ?2, ?3, 0, 0, 0, ?4)",
        params![MAIN_THREAD_ID, MAIN_THREAD_TITLE, now_ms, default_conv_id.0 as i64],
    )?;
    tx.execute(
        "UPDATE chat_threads SET conversation_id = COALESCE(conversation_id, ?1) WHERE id = ?2",
        params![default_conv_id.0 as i64, MAIN_THREAD_ID],
    )?;
    Ok(())
}

fn save_meta_json<T: Serialize>(
    tx: &Transaction<'_>,
    key: &str,
    val: &T,
) -> Result<(), StoreError> {
    let raw = serde_json::to_vec(val).map_err(|e| StoreError::Encode(e.to_string()))?;
    let blob = encode_raw_envelope(1, &raw)?;
    tx.execute(
        "INSERT INTO meta (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, blob],
    )?;
    Ok(())
}

fn load_meta_json<T: for<'de> Deserialize<'de>>(
    tx: &Transaction<'_>,
    key: &str,
) -> Result<Option<T>, StoreError> {
    let blob: Option<Vec<u8>> = tx
        .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0))
        .optional()?;
    Ok(blob.and_then(|b| {
        decode_raw_envelope(&b)
            .ok()
            .and_then(|(_, raw)| serde_json::from_slice::<T>(&raw).ok())
    }))
}

pub fn save_profile(tx: &Transaction<'_>, v: &UserProfile) -> Result<(), StoreError> {
    save_meta_json(tx, META_PROFILE, v)
}
pub fn save_compaction(tx: &Transaction<'_>, v: &CompactionConfig) -> Result<(), StoreError> {
    save_meta_json(tx, META_COMPACTION, v)
}
pub fn save_usage(tx: &Transaction<'_>, v: &UsageReport) -> Result<(), StoreError> {
    save_meta_json(tx, META_USAGE, v)
}
pub fn save_sandbox(tx: &Transaction<'_>, v: &SandboxPolicy) -> Result<(), StoreError> {
    save_meta_json(tx, META_SANDBOX, v)
}
pub fn save_triage(tx: &Transaction<'_>, v: &TriagePolicy) -> Result<(), StoreError> {
    save_meta_json(tx, META_TRIAGE, v)
}
pub fn save_mcp_servers(tx: &Transaction<'_>, v: &[McpServerView]) -> Result<(), StoreError> {
    save_meta_json(tx, META_MCP_SERVERS, &v)
}
pub fn save_skills(tx: &Transaction<'_>, v: &[SkillView]) -> Result<(), StoreError> {
    save_meta_json(tx, META_SKILLS, &v)
}
pub fn save_channels(tx: &Transaction<'_>, v: &[ChannelView]) -> Result<(), StoreError> {
    save_meta_json(tx, META_CHANNELS, &v)
}
pub fn save_remote(tx: &Transaction<'_>, v: &RemoteStatusView) -> Result<(), StoreError> {
    save_meta_json(tx, META_REMOTE, v)
}
pub fn save_memory_store(tx: &Transaction<'_>, v: &MemoryStore) -> Result<(), StoreError> {
    save_meta_json(tx, META_MEMORY_STORE, v)
}
pub fn save_msg_to_task(
    tx: &Transaction<'_>,
    map: &FxHashMap<String, oka_store::TaskId>,
) -> Result<(), StoreError> {
    let vec_pairs: Vec<(String, u64)> = map.iter().map(|(k, v)| (k.clone(), v.0)).collect();
    save_meta_json(tx, META_MSG_TO_TASK, &vec_pairs)
}

pub fn load_workspace_domain(
    tx: &Transaction<'_>,
    default_conv_id: ConversationId,
    now_ms: i64,
) -> Result<LoadedWorkspaceDomain, StoreError> {
    ensure_workspace_schema(tx, default_conv_id, now_ms)?;

    let mut threads = Vec::new();
    let mut thread_convs = FxHashMap::default();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT id, title, updated_at, pinned, archived, unread_count, conversation_id
             FROM chat_threads
             ORDER BY pinned DESC, updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let id: String = r.get(0)?;
            let title: String = r.get(1)?;
            let updated_at: i64 = r.get(2)?;
            let pinned: i64 = r.get(3)?;
            let archived: i64 = r.get(4)?;
            let unread_count: i64 = r.get(5)?;
            let conv_id: Option<i64> = r.get(6)?;
            Ok((
                ChatThread {
                    id: id.clone(),
                    title,
                    updated_at,
                    pinned: pinned != 0,
                    archived: archived != 0,
                    unread_count: if unread_count > 0 {
                        Some(unread_count as u32)
                    } else {
                        None
                    },
                },
                conv_id,
            ))
        })?;
        for row in rows {
            let (thr, cid) = row?;
            if let Some(c) = cid {
                thread_convs.insert(thr.id.clone(), ConversationId(c as u64));
            }
            threads.push(thr);
        }
    }

    let messages = load_all_messages(tx)?;
    let (tasks, task_threads) = load_all_tasks(tx)?;
    let decisions = load_all_decisions(tx)?;
    let inbox = load_all_inbox(tx)?;
    let artifacts = load_all_artifacts(tx)?;
    let uploads = load_all_upload_receipts(tx)?;
    let todos = load_all_todos(tx)?;
    let schedule_runs = load_all_schedule_runs(tx)?;
    let watcher_history = load_all_watcher_history(tx)?;
    let turn_contexts = load_all_turn_contexts(tx)?;

    let msg_to_task_pairs: Vec<(String, u64)> =
        load_meta_json(tx, META_MSG_TO_TASK)?.unwrap_or_default();
    let msg_to_task = msg_to_task_pairs
        .into_iter()
        .map(|(k, v)| (k, oka_store::TaskId(v)))
        .collect();

    Ok(LoadedWorkspaceDomain {
        threads,
        thread_convs,
        messages,
        tasks,
        task_threads,
        decisions,
        inbox,
        artifacts,
        uploads,
        todos,
        schedule_runs,
        watcher_history,
        turn_contexts,
        profile: load_meta_json(tx, META_PROFILE)?,
        compaction: load_meta_json(tx, META_COMPACTION)?,
        usage: load_meta_json(tx, META_USAGE)?,
        sandbox: load_meta_json(tx, META_SANDBOX)?,
        triage: load_meta_json(tx, META_TRIAGE)?,
        mcp_servers: load_meta_json(tx, META_MCP_SERVERS)?,
        skills: load_meta_json(tx, META_SKILLS)?,
        channels: load_meta_json(tx, META_CHANNELS)?,
        remote: load_meta_json(tx, META_REMOTE)?,
        memory: load_meta_json(tx, META_MEMORY_STORE)?,
        msg_to_task,
    })
}

fn role_to_str(r: MessageRole) -> &'static str {
    match r {
        MessageRole::User => "user",
        MessageRole::Assistant => "assistant",
        MessageRole::System => "system",
    }
}

fn str_to_role(s: &str) -> MessageRole {
    match s {
        "user" => MessageRole::User,
        "system" => MessageRole::System,
        _ => MessageRole::Assistant,
    }
}

fn status_to_str(s: MessageStatus) -> &'static str {
    match s {
        MessageStatus::Streaming => "streaming",
        MessageStatus::Complete => "complete",
        MessageStatus::Stopped => "stopped",
        MessageStatus::Error => "error",
    }
}

fn str_to_status(s: &str) -> MessageStatus {
    match s {
        "streaming" => MessageStatus::Streaming,
        "stopped" => MessageStatus::Stopped,
        "error" => MessageStatus::Error,
        _ => MessageStatus::Complete,
    }
}

fn decode_message_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ChatMessage> {
    let id: String = r.get(0)?;
    let thread_id: String = r.get(1)?;
    let role_s: String = r.get(2)?;
    let status_s: String = r.get(3)?;
    let created_at: i64 = r.get(4)?;
    let thinking: Option<String> = r.get(5)?;
    let blocks_json: String = r.get(6)?;
    let attachments_json: String = r.get(7)?;
    let reactions_json: String = r.get(8)?;
    let reaction_version: i64 = r.get(9)?;
    let task_id: Option<String> = r.get(10)?;
    let reply_to_id: Option<String> = r.get(11)?;
    let source_channel: Option<String> = r.get(12)?;

    let blocks: Vec<MessageBlock> = serde_json::from_str(&blocks_json).unwrap_or_default();
    let attachments: Vec<ChatAttachmentRef> =
        serde_json::from_str(&attachments_json).unwrap_or_default();
    let reactions: Vec<MessageReaction> =
        serde_json::from_str(&reactions_json).unwrap_or_default();

    Ok(ChatMessage {
        id,
        role: str_to_role(&role_s),
        status: str_to_status(&status_s),
        created_at,
        thinking,
        blocks,
        attachments,
        reactions,
        task_id,
        reply_to_id,
        source_channel,
        thread_id: Some(thread_id),
        reaction_version: if reaction_version > 0 {
            Some(reaction_version as u64)
        } else {
            None
        },
    })
}

pub fn load_all_messages(tx: &Transaction<'_>) -> Result<Vec<ChatMessage>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, thread_id, role, status, created_at, thinking, blocks_json,
                attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel
         FROM chat_messages
         ORDER BY created_at ASC, seq_order ASC",
    )?;
    let rows = stmt.query_map([], decode_message_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn list_thread_messages(
    tx: &Transaction<'_>,
    thread_id: &str,
) -> Result<Vec<ChatMessage>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, thread_id, role, status, created_at, thinking, blocks_json,
                attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel
         FROM chat_messages
         WHERE thread_id = ?1
         ORDER BY created_at ASC, seq_order ASC",
    )?;
    let rows = stmt.query_map(params![thread_id], decode_message_row)?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn list_thread_messages_paged(
    tx: &Transaction<'_>,
    thread_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    around: Option<&str>,
    limit: usize,
) -> Result<ThreadMessagesResponse, StoreError> {
    let all = list_thread_messages(tx, thread_id)?;
    let total = all.len();
    let lim = limit.clamp(1, 200);
    if total == 0 {
        return Ok(ThreadMessagesResponse {
            items: Vec::new(),
            prev_cursor: None,
            next_cursor: None,
        });
    }

    let (start, end) = if let Some(anchor) = around.filter(|s| !s.trim().is_empty()) {
        if let Some(pos) = all.iter().position(|m| m.id == anchor) {
            let half = lim / 2;
            let s = pos.saturating_sub(half);
            let e = (s + lim).min(total);
            let s = e.saturating_sub(lim);
            (s, e)
        } else {
            let s = total.saturating_sub(lim);
            (s, total)
        }
    } else if let Some(b_id) = before.filter(|s| !s.trim().is_empty()) {
        let idx = all.iter().position(|m| m.id == b_id).unwrap_or(total);
        let s = idx.saturating_sub(lim);
        (s, idx)
    } else if let Some(a_id) = after.filter(|s| !s.trim().is_empty()) {
        let start_idx = all
            .iter()
            .position(|m| m.id == a_id)
            .map(|i| i + 1)
            .unwrap_or(total);
        let e = (start_idx + lim).min(total);
        (start_idx, e)
    } else {
        let s = total.saturating_sub(lim);
        (s, total)
    };

    let items = all[start..end].to_vec();
    let prev_cursor = if start > 0 {
        items.first().map(|m| m.id.clone())
    } else {
        None
    };
    let next_cursor = if end < total {
        items.last().map(|m| m.id.clone())
    } else {
        None
    };
    Ok(ThreadMessagesResponse {
        items,
        prev_cursor,
        next_cursor,
    })
}

pub fn get_message(tx: &Transaction<'_>, message_id: &str) -> Result<Option<ChatMessage>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, thread_id, role, status, created_at, thinking, blocks_json,
                attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel
         FROM chat_messages
         WHERE id = ?1",
    )?;
    Ok(stmt.query_row(params![message_id], decode_message_row).optional()?)
}

pub fn upsert_message(tx: &Transaction<'_>, msg: &ChatMessage) -> Result<(), StoreError> {
    let thread_id = msg.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
    let blocks_json =
        serde_json::to_string(&msg.blocks).map_err(|e| StoreError::Encode(e.to_string()))?;
    let attachments_json =
        serde_json::to_string(&msg.attachments).map_err(|e| StoreError::Encode(e.to_string()))?;
    let reactions_json =
        serde_json::to_string(&msg.reactions).map_err(|e| StoreError::Encode(e.to_string()))?;
    let reaction_ver = msg.reaction_version.unwrap_or(0) as i64;
    let existing_seq: Option<i64> = tx
        .query_row(
            "SELECT seq_order FROM chat_messages WHERE id = ?1",
            params![msg.id],
            |r| r.get(0),
        )
        .optional()?;
    let seq_order = match existing_seq {
        Some(s) => s,
        None => tx.query_row(
            "SELECT COALESCE(MAX(seq_order), 0) + 1 FROM chat_messages",
            [],
            |r| r.get(0),
        )?,
    };

    tx.execute(
        "INSERT INTO chat_messages (
            id, thread_id, role, status, created_at, seq_order, thinking,
            blocks_json, attachments_json, reactions_json, reaction_version,
            task_id, reply_to_id, source_channel
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(id) DO UPDATE SET
            thread_id = excluded.thread_id,
            role = excluded.role,
            status = CASE
                WHEN chat_messages.status = 'stopped' THEN 'stopped'
                ELSE excluded.status
            END,
            thinking = CASE
                WHEN chat_messages.status = 'stopped' THEN chat_messages.thinking
                ELSE excluded.thinking
            END,
            blocks_json = CASE
                WHEN chat_messages.status = 'stopped' THEN chat_messages.blocks_json
                ELSE excluded.blocks_json
            END,
            attachments_json = excluded.attachments_json,
            reactions_json = CASE
                WHEN chat_messages.reaction_version > excluded.reaction_version THEN chat_messages.reactions_json
                ELSE excluded.reactions_json
            END,
            reaction_version = MAX(chat_messages.reaction_version, excluded.reaction_version),
            task_id = excluded.task_id,
            reply_to_id = excluded.reply_to_id,
            source_channel = excluded.source_channel",
        params![
            msg.id,
            thread_id,
            role_to_str(msg.role),
            status_to_str(msg.status),
            msg.created_at,
            seq_order,
            msg.thinking,
            blocks_json,
            attachments_json,
            reactions_json,
            reaction_ver,
            msg.task_id,
            msg.reply_to_id,
            msg.source_channel,
        ],
    )?;
    tx.execute(
        "UPDATE chat_threads SET updated_at = MAX(updated_at, ?1) WHERE id = ?2",
        params![msg.created_at, thread_id],
    )?;
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReactionMutation {
    ToggleUser,
    SetUser(bool),
    ReplaceOkaSingle,
}

#[derive(Debug, Clone)]
pub struct ReactionMutationResult {
    pub message_id: String,
    pub thread_id: String,
    pub reaction_version: u64,
    pub reactions: Vec<MessageReaction>,
    pub changed: bool,
}

fn normalize_reactions(reactions: &mut Vec<MessageReaction>) {
    for r in reactions.iter_mut() {
        let mut seen = HashSet::new();
        let mut clean = Vec::with_capacity(r.actors.len());
        for a in r.actors.drain(..) {
            let norm = if a == "me" { "user".to_string() } else { a };
            if !norm.is_empty() && seen.insert(norm.clone()) {
                clean.push(norm);
            }
        }
        r.actors = clean;
        r.count = r.actors.len() as u32;
        r.reacted_by_me = r.actors.iter().any(|a| a == "user");
    }
    reactions.retain(|r| r.count > 0);
}

pub fn mutate_message_reaction(
    tx: &Transaction<'_>,
    message_id: &str,
    emoji: &str,
    op: ReactionMutation,
) -> Result<Option<ReactionMutationResult>, StoreError> {
    let row: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT thread_id, reactions_json, reaction_version FROM chat_messages WHERE id = ?1",
            params![message_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let Some((thread_id, raw_json, old_ver)) = row else {
        return Ok(None);
    };
    let mut reactions: Vec<MessageReaction> =
        serde_json::from_str(&raw_json).unwrap_or_default();
    normalize_reactions(&mut reactions);
    let before = reactions.clone();

    match op {
        ReactionMutation::ToggleUser => {
            if let Some(existing) = reactions.iter_mut().find(|r| r.emoji == emoji) {
                if existing.actors.iter().any(|a| a == "user") {
                    existing.actors.retain(|a| a != "user");
                } else {
                    existing.actors.push("user".to_string());
                }
            } else {
                reactions.push(MessageReaction {
                    emoji: emoji.to_string(),
                    count: 1,
                    reacted_by_me: true,
                    actors: vec!["user".to_string()],
                });
            }
        }
        ReactionMutation::SetUser(active) => {
            if active {
                if let Some(existing) = reactions.iter_mut().find(|r| r.emoji == emoji) {
                    if !existing.actors.iter().any(|a| a == "user") {
                        existing.actors.push("user".to_string());
                    }
                } else {
                    reactions.push(MessageReaction {
                        emoji: emoji.to_string(),
                        count: 1,
                        reacted_by_me: true,
                        actors: vec!["user".to_string()],
                    });
                }
            } else if let Some(existing) = reactions.iter_mut().find(|r| r.emoji == emoji) {
                existing.actors.retain(|a| a != "user");
            }
        }
        ReactionMutation::ReplaceOkaSingle => {
            for r in reactions.iter_mut() {
                if r.emoji != emoji {
                    r.actors.retain(|a| a != "oka");
                }
            }
            if let Some(existing) = reactions.iter_mut().find(|r| r.emoji == emoji) {
                if !existing.actors.iter().any(|a| a == "oka") {
                    existing.actors.push("oka".to_string());
                }
            } else {
                reactions.push(MessageReaction {
                    emoji: emoji.to_string(),
                    count: 1,
                    reacted_by_me: false,
                    actors: vec!["oka".to_string()],
                });
            }
        }
    }

    normalize_reactions(&mut reactions);
    let changed = reactions != before;
    let new_ver = if changed {
        (old_ver.max(0) as u64) + 1
    } else {
        old_ver.max(0) as u64
    };

    if changed {
        let next_json =
            serde_json::to_string(&reactions).map_err(|e| StoreError::Encode(e.to_string()))?;
        tx.execute(
            "UPDATE chat_messages SET reactions_json = ?1, reaction_version = ?2 WHERE id = ?3",
            params![next_json, new_ver as i64, message_id],
        )?;
    }

    Ok(Some(ReactionMutationResult {
        message_id: message_id.to_string(),
        thread_id,
        reaction_version: new_ver,
        reactions,
        changed,
    }))
}

pub fn thread_exists(tx: &Transaction<'_>, thread_id: &str) -> Result<bool, StoreError> {
    let found: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM chat_threads WHERE id = ?1",
            params![thread_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub fn get_thread(
    tx: &Transaction<'_>,
    thread_id: &str,
) -> Result<Option<(ChatThread, Option<ConversationId>)>, StoreError> {
    let row = tx
        .query_row(
            "SELECT id, title, updated_at, pinned, archived, unread_count, conversation_id
             FROM chat_threads WHERE id = ?1",
            params![thread_id],
            |r| {
                let id: String = r.get(0)?;
                let title: String = r.get(1)?;
                let updated_at: i64 = r.get(2)?;
                let pinned: i64 = r.get(3)?;
                let archived: i64 = r.get(4)?;
                let unread_count: i64 = r.get(5)?;
                let conv_id: Option<i64> = r.get(6)?;
                Ok((
                    ChatThread {
                        id,
                        title,
                        updated_at,
                        pinned: pinned != 0,
                        archived: archived != 0,
                        unread_count: if unread_count > 0 {
                            Some(unread_count as u32)
                        } else {
                            None
                        },
                    },
                    conv_id.map(|v| ConversationId(v as u64)),
                ))
            },
        )
        .optional()?;
    Ok(row)
}

pub fn save_thread(
    tx: &Transaction<'_>,
    thread: &ChatThread,
    conv_id: Option<ConversationId>,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO chat_threads (id, title, updated_at, pinned, archived, unread_count, conversation_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            updated_at = excluded.updated_at,
            pinned = excluded.pinned,
            archived = excluded.archived,
            unread_count = excluded.unread_count,
            conversation_id = COALESCE(excluded.conversation_id, chat_threads.conversation_id)",
        params![
            thread.id,
            thread.title,
            thread.updated_at,
            i64::from(thread.pinned),
            i64::from(thread.archived),
            thread.unread_count.unwrap_or(0) as i64,
            conv_id.map(|c| c.0 as i64),
        ],
    )?;
    Ok(())
}

pub fn list_threads(
    tx: &Transaction<'_>,
    archived: Option<bool>,
    q: Option<&str>,
) -> Result<Vec<ChatThread>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, title, updated_at, pinned, archived, unread_count
         FROM chat_threads
         ORDER BY pinned DESC, updated_at DESC, id ASC",
    )?;
    let needle = q.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty());
    let rows = stmt.query_map([], |r| {
        let id: String = r.get(0)?;
        let title: String = r.get(1)?;
        let updated_at: i64 = r.get(2)?;
        let pinned: i64 = r.get(3)?;
        let arch: i64 = r.get(4)?;
        let unread_count: i64 = r.get(5)?;
        Ok(ChatThread {
            id,
            title,
            updated_at,
            pinned: pinned != 0,
            archived: arch != 0,
            unread_count: if unread_count > 0 {
                Some(unread_count as u32)
            } else {
                None
            },
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        let thr = r?;
        if let Some(flag) = archived {
            if thr.archived != flag {
                continue;
            }
        }
        if let Some(ref n) = needle {
            if !thr.title.to_ascii_lowercase().contains(n) {
                continue;
            }
        }
        out.push(thr);
    }
    Ok(out)
}

fn collect_referenced_upload_ids_with_threads(
    tx: &Transaction<'_>,
) -> Result<FxHashMap<String, String>, StoreError> {
    let mut stmt = tx.prepare_cached("SELECT thread_id, attachments_json FROM chat_messages")?;
    let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
    let mut referenced = FxHashMap::default();
    for row in rows {
        let (tid, json_str) = row?;
        if let Ok(atts) = serde_json::from_str::<Vec<ChatAttachmentRef>>(&json_str) {
            for a in atts {
                referenced.entry(a.id).or_insert_with(|| tid.clone());
            }
        }
    }
    Ok(referenced)
}

fn collect_upload_ids_in_thread_messages(
    tx: &Transaction<'_>,
    thread_id: &str,
) -> Result<HashSet<String>, StoreError> {
    let mut out = HashSet::new();
    {
        let mut stmt = tx.prepare_cached(
            "SELECT attachments_json FROM chat_messages WHERE thread_id = ?1",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
        for row in rows {
            let json_str = row?;
            if let Ok(atts) = serde_json::from_str::<Vec<ChatAttachmentRef>>(&json_str) {
                for a in atts {
                    out.insert(a.id);
                }
            }
        }
    }
    {
        let mut stmt = tx.prepare_cached(
            "SELECT id FROM uploads WHERE thread_id = ?1 AND committed_message_id IS NOT NULL",
        )?;
        let rows = stmt.query_map(params![thread_id], |r| r.get::<_, String>(0))?;
        for row in rows {
            out.insert(row?);
        }
    }
    Ok(out)
}

/// Deletes a non-main thread and its messages/tasks/decisions/inbox, while protecting
/// any attachment still referenced by messages in remaining threads.
/// Returns `Ok(None)` if thread did not exist, or `Ok(Some(removed_upload_ids))` to remove from disk.
pub fn delete_thread(
    tx: &Transaction<'_>,
    thread_id: &str,
) -> Result<Option<Vec<String>>, StoreError> {
    if !thread_exists(tx, thread_id)? {
        return Ok(None);
    }
    let candidate_uploads = collect_upload_ids_in_thread_messages(tx, thread_id)?;

    tx.execute("DELETE FROM chat_messages WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_tasks WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_decisions WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_inbox WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_threads WHERE id = ?1", params![thread_id])?;

    let remaining_refs = collect_referenced_upload_ids_with_threads(tx)?;
    let mut deleted_uploads = Vec::new();
    for uid in candidate_uploads {
        if let Some(surviving_tid) = remaining_refs.get(&uid) {
            tx.execute(
                "UPDATE uploads SET thread_id = ?1 WHERE id = ?2 AND thread_id = ?3",
                params![surviving_tid, uid, thread_id],
            )?;
        } else {
            let changed = tx.execute(
                "DELETE FROM uploads WHERE id = ?1 AND committed_message_id IS NOT NULL",
                params![uid],
            )?;
            if changed > 0 {
                deleted_uploads.push(uid);
            }
        }
    }
    Ok(Some(deleted_uploads))
}

/// Clears messages/tasks/decisions/inbox in `thread_id` (used by `POST /v1/chat/reset`),
/// returning upload IDs exclusively owned by cleared messages that can be deleted from disk.
pub fn clear_thread_chat(
    tx: &Transaction<'_>,
    thread_id: &str,
) -> Result<Vec<String>, StoreError> {
    let candidate_uploads = collect_upload_ids_in_thread_messages(tx, thread_id)?;
    tx.execute("DELETE FROM chat_messages WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_tasks WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_decisions WHERE thread_id = ?1", params![thread_id])?;
    tx.execute("DELETE FROM chat_inbox WHERE thread_id = ?1", params![thread_id])?;
    let remaining_refs = collect_referenced_upload_ids_with_threads(tx)?;
    let mut deleted_uploads = Vec::new();
    for uid in candidate_uploads {
        if let Some(surviving_tid) = remaining_refs.get(&uid) {
            tx.execute(
                "UPDATE uploads SET thread_id = ?1 WHERE id = ?2 AND thread_id = ?3",
                params![surviving_tid, uid, thread_id],
            )?;
        } else {
            let changed = tx.execute(
                "DELETE FROM uploads WHERE id = ?1 AND committed_message_id IS NOT NULL",
                params![uid],
            )?;
            if changed > 0 {
                deleted_uploads.push(uid);
            }
        }
    }
    Ok(deleted_uploads)
}

pub fn insert_staged_upload(
    tx: &Transaction<'_>,
    receipt: &UploadReceipt,
    created_at: i64,
) -> Result<(), StoreError> {
    let url = receipt
        .url
        .clone()
        .unwrap_or_else(|| format!("/v1/uploads/{}", receipt.id));
    tx.execute(
        "INSERT INTO uploads (id, name, mime, size, status, url, committed_message_id, thread_id, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, NULL, NULL, ?7)",
        params![
            receipt.id,
            receipt.name,
            receipt.mime,
            receipt.size as i64,
            receipt.status,
            url,
            created_at,
        ],
    )?;
    Ok(())
}

pub fn get_upload(tx: &Transaction<'_>, id: &str) -> Result<Option<UploadRow>, StoreError> {
    let row = tx
        .query_row(
            "SELECT id, name, mime, size, status, url, committed_message_id, thread_id, created_at
             FROM uploads WHERE id = ?1",
            params![id],
            |r| {
                let id: String = r.get(0)?;
                let name: String = r.get(1)?;
                let mime: String = r.get(2)?;
                let size: i64 = r.get(3)?;
                let status: String = r.get(4)?;
                let url: String = r.get(5)?;
                let committed_message_id: Option<String> = r.get(6)?;
                let thread_id: Option<String> = r.get(7)?;
                let created_at: i64 = r.get(8)?;
                Ok(UploadRow {
                    receipt: UploadReceipt {
                        id,
                        name,
                        mime,
                        size: size.max(0) as u64,
                        status,
                        url: Some(url),
                    },
                    committed_message_id,
                    thread_id,
                    created_at,
                })
            },
        )
        .optional()?;
    Ok(row)
}

pub fn commit_uploads(
    tx: &Transaction<'_>,
    upload_ids: &[String],
    message_id: &str,
    thread_id: &str,
) -> Result<(), StoreError> {
    let mut stmt = tx.prepare_cached(
        "UPDATE uploads
         SET status = 'committed',
             committed_message_id = COALESCE(committed_message_id, ?1),
             thread_id = COALESCE(thread_id, ?2)
         WHERE id = ?3",
    )?;
    for uid in upload_ids {
        let changed = stmt.execute(params![message_id, thread_id, uid])?;
        if changed != 1 {
            return Err(StoreError::Conflict(format!(
                "upload `{uid}` could not be committed (missing)"
            )));
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeleteUploadOutcome {
    Deleted,
    NotFound,
    AlreadyCommitted,
}

pub fn delete_staged_upload(
    tx: &Transaction<'_>,
    id: &str,
) -> Result<DeleteUploadOutcome, StoreError> {
    let row: Option<Option<String>> = tx
        .query_row(
            "SELECT committed_message_id FROM uploads WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    match row {
        None => Ok(DeleteUploadOutcome::NotFound),
        Some(Some(_)) => Ok(DeleteUploadOutcome::AlreadyCommitted),
        Some(None) => {
            tx.execute("DELETE FROM uploads WHERE id = ?1", params![id])?;
            Ok(DeleteUploadOutcome::Deleted)
        }
    }
}

pub fn cleanup_stale_uploads(tx: &Transaction<'_>, cutoff_ms: i64) -> Result<Vec<String>, StoreError> {
    let ids: Vec<String> = {
        let mut stmt = tx.prepare_cached(
            "SELECT id FROM uploads WHERE committed_message_id IS NULL AND created_at < ?1",
        )?;
        let rows = stmt.query_map(params![cutoff_ms], |r| r.get::<_, String>(0))?;
        rows.filter_map(Result::ok).collect()
    };
    if !ids.is_empty() {
        tx.execute(
            "DELETE FROM uploads WHERE committed_message_id IS NULL AND created_at < ?1",
            params![cutoff_ms],
        )?;
    }
    Ok(ids)
}

pub fn load_all_upload_receipts(tx: &Transaction<'_>) -> Result<Vec<UploadReceipt>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, name, mime, size, status, url FROM uploads ORDER BY created_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let size: i64 = r.get(3)?;
        let url: String = r.get(5)?;
        Ok(UploadReceipt {
            id: r.get(0)?,
            name: r.get(1)?,
            mime: r.get(2)?,
            size: size.max(0) as u64,
            status: r.get(4)?,
            url: Some(url),
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn artifact_kind_to_str(k: ArtifactKind) -> &'static str {
    match k {
        ArtifactKind::File => "file",
        ArtifactKind::Sheet => "sheet",
        ArtifactKind::Image => "image",
        ArtifactKind::Video => "video",
    }
}

fn str_to_artifact_kind(s: &str) -> ArtifactKind {
    match s {
        "sheet" => ArtifactKind::Sheet,
        "image" => ArtifactKind::Image,
        "video" => ArtifactKind::Video,
        _ => ArtifactKind::File,
    }
}

fn preview_mode_to_str(m: ArtifactPreviewMode) -> &'static str {
    match m {
        ArtifactPreviewMode::PdfPages => "pdf_pages",
        ArtifactPreviewMode::SheetTable => "sheet_table",
        ArtifactPreviewMode::Markdown => "markdown",
        ArtifactPreviewMode::Text => "text",
        ArtifactPreviewMode::Html => "html",
        ArtifactPreviewMode::Image => "image",
        ArtifactPreviewMode::Video => "video",
        ArtifactPreviewMode::DownloadOnly => "download_only",
    }
}

fn str_to_preview_mode(s: &str) -> ArtifactPreviewMode {
    match s {
        "pdf_pages" => ArtifactPreviewMode::PdfPages,
        "sheet_table" => ArtifactPreviewMode::SheetTable,
        "markdown" => ArtifactPreviewMode::Markdown,
        "text" => ArtifactPreviewMode::Text,
        "html" => ArtifactPreviewMode::Html,
        "image" => ArtifactPreviewMode::Image,
        "video" => ArtifactPreviewMode::Video,
        _ => ArtifactPreviewMode::DownloadOnly,
    }
}

pub fn save_artifact(tx: &Transaction<'_>, art: &Artifact) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO artifacts (
            id, task_id, task_title, kind, title, rel_path, mime, size,
            preview_mode, download_url, thumbnail_url, page_count, snapshot_id,
            thread_id, message_id, created_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
         ON CONFLICT(id) DO UPDATE SET
            task_id = excluded.task_id,
            task_title = excluded.task_title,
            kind = excluded.kind,
            title = excluded.title,
            rel_path = excluded.rel_path,
            mime = excluded.mime,
            size = excluded.size,
            preview_mode = excluded.preview_mode,
            download_url = excluded.download_url,
            thumbnail_url = excluded.thumbnail_url,
            page_count = excluded.page_count,
            snapshot_id = excluded.snapshot_id,
            thread_id = excluded.thread_id,
            message_id = excluded.message_id",
        params![
            art.id,
            art.task_id,
            art.task_title,
            artifact_kind_to_str(art.kind),
            art.title,
            art.rel_path,
            art.mime,
            art.size as i64,
            preview_mode_to_str(art.preview_mode),
            art.download_url,
            art.thumbnail_url,
            art.page_count.map(|p| p as i64),
            art.snapshot_id,
            art.thread_id,
            art.message_id,
            art.created_at,
        ],
    )?;
    Ok(())
}

pub fn load_all_artifacts(tx: &Transaction<'_>) -> Result<Vec<Artifact>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, task_id, task_title, kind, title, rel_path, mime, size,
                preview_mode, download_url, thumbnail_url, page_count, snapshot_id,
                thread_id, message_id, created_at
         FROM artifacts ORDER BY created_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let kind_s: String = r.get(3)?;
        let size: i64 = r.get(7)?;
        let pm_s: String = r.get(8)?;
        let page_count: Option<i64> = r.get(11)?;
        Ok(Artifact {
            id: r.get(0)?,
            task_id: r.get(1)?,
            task_title: r.get(2)?,
            kind: str_to_artifact_kind(&kind_s),
            title: r.get(4)?,
            rel_path: r.get(5)?,
            mime: r.get(6)?,
            size: size.max(0) as u64,
            preview_mode: str_to_preview_mode(&pm_s),
            download_url: r.get(9)?,
            thumbnail_url: r.get(10)?,
            page_count: page_count.map(|p| p.max(0) as u32),
            snapshot_id: r.get(12)?,
            thread_id: r.get(13)?,
            message_id: r.get(14)?,
            created_at: r.get(15)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn get_artifact(tx: &Transaction<'_>, id: &str) -> Result<Option<Artifact>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, task_id, task_title, kind, title, rel_path, mime, size,
                preview_mode, download_url, thumbnail_url, page_count, snapshot_id,
                thread_id, message_id, created_at
         FROM artifacts WHERE id = ?1",
    )?;
    let row = stmt
        .query_row(params![id], |r| {
            let kind_s: String = r.get(3)?;
            let size: i64 = r.get(7)?;
            let pm_s: String = r.get(8)?;
            let page_count: Option<i64> = r.get(11)?;
            Ok(Artifact {
                id: r.get(0)?,
                task_id: r.get(1)?,
                task_title: r.get(2)?,
                kind: str_to_artifact_kind(&kind_s),
                title: r.get(4)?,
                rel_path: r.get(5)?,
                mime: r.get(6)?,
                size: size.max(0) as u64,
                preview_mode: str_to_preview_mode(&pm_s),
                download_url: r.get(9)?,
                thumbnail_url: r.get(10)?,
                page_count: page_count.map(|p| p.max(0) as u32),
                snapshot_id: r.get(12)?,
                thread_id: r.get(13)?,
                message_id: r.get(14)?,
                created_at: r.get(15)?,
            })
        })
        .optional()?;
    Ok(row)
}

pub fn delete_artifact_row(tx: &Transaction<'_>, id: &str) -> Result<Option<Option<String>>, StoreError> {
    let thread_id: Option<Option<String>> = tx
        .query_row(
            "SELECT thread_id FROM artifacts WHERE id = ?1",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    if thread_id.is_some() {
        tx.execute("DELETE FROM artifacts WHERE id = ?1", params![id])?;
    }
    Ok(thread_id)
}

fn todo_status_to_str(s: TodoStatus) -> &'static str {
    match s {
        TodoStatus::Open => "open",
        TodoStatus::Done => "done",
        TodoStatus::Snoozed => "snoozed",
        TodoStatus::Dropped => "dropped",
    }
}

fn str_to_todo_status(s: &str) -> TodoStatus {
    match s {
        "done" => TodoStatus::Done,
        "snoozed" => TodoStatus::Snoozed,
        "dropped" => TodoStatus::Dropped,
        _ => TodoStatus::Open,
    }
}

pub fn load_all_todos(tx: &Transaction<'_>) -> Result<Vec<TodoItem>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, title, note, category, parent_id, status, completed_at, due_at, snoozed_until, created_at
         FROM todos ORDER BY created_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        let st: String = r.get(5)?;
        Ok(TodoItem {
            id: r.get(0)?,
            title: r.get(1)?,
            note: r.get(2)?,
            category: r.get(3)?,
            parent_id: r.get(4)?,
            status: str_to_todo_status(&st),
            completed_at: r.get(6)?,
            due_at: r.get(7)?,
            snoozed_until: r.get(8)?,
            created_at: r.get(9)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TodoParentCheck {
    Valid { inherited_category: Option<String> },
    ParentNotFound,
    Cyclic,
}

pub fn check_todo_parent(
    tx: &Transaction<'_>,
    self_id: Option<&str>,
    parent_id: &str,
) -> Result<TodoParentCheck, StoreError> {
    if self_id == Some(parent_id) {
        return Ok(TodoParentCheck::Cyclic);
    }
    let todo_parent: Option<(Option<String>, Option<String>)> = tx
        .query_row(
            "SELECT parent_id, category FROM todos WHERE id = ?1",
            params![parent_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if let Some((mut cursor, inherited_category)) = todo_parent {
        let mut seen = HashSet::new();
        seen.insert(parent_id.to_string());
        for _ in 0..256 {
            let Some(next_id) = cursor.take() else {
                break;
            };
            if self_id == Some(next_id.as_str()) || !seen.insert(next_id.clone()) {
                return Ok(TodoParentCheck::Cyclic);
            }
            cursor = tx
                .query_row(
                    "SELECT parent_id FROM todos WHERE id = ?1",
                    params![next_id],
                    |r| r.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten();
        }
        return Ok(TodoParentCheck::Valid { inherited_category });
    }
    let sched_exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM schedules WHERE id = ?1",
            params![parent_id],
            |r| r.get(0),
        )
        .optional()?;
    if sched_exists.is_some() {
        return Ok(TodoParentCheck::Valid {
            inherited_category: None,
        });
    }
    Ok(TodoParentCheck::ParentNotFound)
}

pub fn save_todo(tx: &Transaction<'_>, todo: &TodoItem) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO todos (id, title, note, category, parent_id, status, completed_at, due_at, snoozed_until, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            note = excluded.note,
            category = excluded.category,
            parent_id = excluded.parent_id,
            status = excluded.status,
            completed_at = excluded.completed_at,
            due_at = excluded.due_at,
            snoozed_until = excluded.snoozed_until",
        params![
            todo.id,
            todo.title,
            todo.note,
            todo.category,
            todo.parent_id,
            todo_status_to_str(todo.status),
            todo.completed_at,
            todo.due_at,
            todo.snoozed_until,
            todo.created_at,
        ],
    )?;
    Ok(())
}

pub fn delete_todo_row(tx: &Transaction<'_>, id: &str) -> Result<bool, StoreError> {
    tx.execute(
        "UPDATE todos SET parent_id = NULL WHERE parent_id = ?1",
        params![id],
    )?;
    let changed = tx.execute("DELETE FROM todos WHERE id = ?1", params![id])?;
    Ok(changed > 0)
}

pub fn schedule_run_exists(
    tx: &Transaction<'_>,
    schedule_id: &str,
    scheduled_for: i64,
) -> Result<bool, StoreError> {
    let found: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM schedule_runs WHERE schedule_id = ?1 AND scheduled_for = ?2",
            params![schedule_id, scheduled_for],
            |r| r.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

pub fn insert_schedule_run(tx: &Transaction<'_>, rec: &ScheduleRunRecord) -> Result<bool, StoreError> {
    let scheduled_for = rec.scheduled_for.unwrap_or(rec.ran_at);
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO schedule_runs (
            id, schedule_id, scheduled_for, ran_at, outcome, summary, task_id, message_id, error_code
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![
            rec.id,
            rec.schedule_id,
            scheduled_for,
            rec.ran_at,
            rec.outcome,
            rec.summary,
            rec.task_id,
            rec.message_id,
            rec.error_code,
        ],
    )?;
    Ok(inserted > 0)
}

pub fn list_schedule_runs_for(
    tx: &Transaction<'_>,
    schedule_id: &str,
) -> Result<Vec<ScheduleRunRecord>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, schedule_id, scheduled_for, ran_at, outcome, summary, task_id, message_id, error_code
         FROM schedule_runs
         WHERE schedule_id = ?1
         ORDER BY ran_at DESC",
    )?;
    let rows = stmt.query_map(params![schedule_id], |r| {
        Ok(ScheduleRunRecord {
            id: r.get(0)?,
            schedule_id: r.get(1)?,
            scheduled_for: r.get(2)?,
            ran_at: r.get(3)?,
            outcome: r.get(4)?,
            summary: r.get(5)?,
            task_id: r.get(6)?,
            message_id: r.get(7)?,
            error_code: r.get(8)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn load_all_schedule_runs(tx: &Transaction<'_>) -> Result<Vec<ScheduleRunRecord>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, schedule_id, scheduled_for, ran_at, outcome, summary, task_id, message_id, error_code
         FROM schedule_runs
         ORDER BY ran_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(ScheduleRunRecord {
            id: r.get(0)?,
            schedule_id: r.get(1)?,
            scheduled_for: r.get(2)?,
            ran_at: r.get(3)?,
            outcome: r.get(4)?,
            summary: r.get(5)?,
            task_id: r.get(6)?,
            message_id: r.get(7)?,
            error_code: r.get(8)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn insert_watcher_history(
    tx: &Transaction<'_>,
    rec: &WatcherHistoryRecord,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT OR REPLACE INTO watcher_history (id, watcher_id, kind, summary, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![rec.id, rec.watcher_id, rec.kind, rec.summary, rec.created_at],
    )?;
    Ok(())
}

pub fn load_all_watcher_history(
    tx: &Transaction<'_>,
) -> Result<Vec<WatcherHistoryRecord>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, watcher_id, kind, summary, created_at
         FROM watcher_history ORDER BY created_at DESC",
    )?;
    let rows = stmt.query_map([], |r| {
        Ok(WatcherHistoryRecord {
            id: r.get(0)?,
            watcher_id: r.get(1)?,
            kind: r.get(2)?,
            summary: r.get(3)?,
            created_at: r.get(4)?,
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn lookup_idempotency_key(
    tx: &Transaction<'_>,
    key: &str,
) -> Result<Option<(String, String)>, StoreError> {
    let row = tx
        .query_row(
            "SELECT payload_hash, response_json FROM idempotency_keys WHERE key = ?1",
            params![key],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    Ok(row)
}

pub fn save_idempotency_key(
    tx: &Transaction<'_>,
    key: &str,
    payload_hash: &str,
    response_json: &str,
    created_at: i64,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT OR IGNORE INTO idempotency_keys (key, payload_hash, response_json, created_at)
         VALUES (?1, ?2, ?3, ?4)",
        params![key, payload_hash, response_json, created_at],
    )?;
    Ok(())
}

fn task_state_to_str(s: TaskState) -> &'static str {
    match s {
        TaskState::Queued => "queued",
        TaskState::Running => "running",
        TaskState::WaitingDecision => "waiting_decision",
        TaskState::Done => "done",
        TaskState::Failed => "failed",
        TaskState::Canceled => "canceled",
    }
}

fn str_to_task_state(s: &str) -> TaskState {
    match s {
        "queued" => TaskState::Queued,
        "running" => TaskState::Running,
        "waiting_decision" => TaskState::WaitingDecision,
        "done" => TaskState::Done,
        "failed" => TaskState::Failed,
        _ => TaskState::Canceled,
    }
}

pub fn save_chat_task(
    tx: &Transaction<'_>,
    task: &TaskSummary,
    thread_id: &str,
    durable_id: Option<u64>,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO chat_tasks (task_id, thread_id, title, state, step_label, tool_capsule, snapshot_id, updated_at, durable_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
         ON CONFLICT(task_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            title = excluded.title,
            state = excluded.state,
            step_label = excluded.step_label,
            tool_capsule = excluded.tool_capsule,
            snapshot_id = COALESCE(excluded.snapshot_id, chat_tasks.snapshot_id),
            updated_at = excluded.updated_at,
            durable_id = COALESCE(excluded.durable_id, chat_tasks.durable_id)",
        params![
            task.task_id,
            thread_id,
            task.title,
            task_state_to_str(task.state),
            task.step_label,
            task.tool_capsule,
            task.snapshot_id,
            task.updated_at,
            durable_id.map(|v| v as i64),
        ],
    )?;
    Ok(())
}

pub fn load_all_tasks(
    tx: &Transaction<'_>,
) -> Result<(Vec<TaskSummary>, FxHashMap<String, String>), StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT task_id, thread_id, title, state, step_label, tool_capsule, snapshot_id, updated_at
         FROM chat_tasks ORDER BY updated_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let task_id: String = r.get(0)?;
        let thread_id: String = r.get(1)?;
        let st_s: String = r.get(3)?;
        Ok((
            thread_id,
            TaskSummary {
                task_id,
                title: r.get(2)?,
                state: str_to_task_state(&st_s),
                step_label: r.get(4)?,
                tool_capsule: r.get(5)?,
                snapshot_id: r.get(6)?,
                updated_at: r.get(7)?,
            },
        ))
    })?;
    let mut tasks = Vec::new();
    let mut map = FxHashMap::default();
    for row in rows {
        let (tid, t) = row?;
        map.insert(t.task_id.clone(), tid);
        tasks.push(t);
    }
    Ok((tasks, map))
}

fn dec_kind_to_str(k: DecisionKind) -> &'static str {
    match k {
        DecisionKind::Approval => "approval",
        DecisionKind::AskUser => "ask_user",
        DecisionKind::Disambiguation => "disambiguation",
        DecisionKind::NeedsReview => "needs_review",
        DecisionKind::QrTakeover => "qr_takeover",
    }
}

fn str_to_dec_kind(s: &str) -> DecisionKind {
    match s {
        "approval" => DecisionKind::Approval,
        "disambiguation" => DecisionKind::Disambiguation,
        "needs_review" => DecisionKind::NeedsReview,
        "qr_takeover" => DecisionKind::QrTakeover,
        _ => DecisionKind::AskUser,
    }
}

fn dec_status_to_str(s: DecisionStatus) -> &'static str {
    match s {
        DecisionStatus::Pending => "pending",
        DecisionStatus::Resolved => "resolved",
        DecisionStatus::Expired => "expired",
    }
}

fn str_to_dec_status(s: &str) -> DecisionStatus {
    match s {
        "resolved" => DecisionStatus::Resolved,
        "expired" => DecisionStatus::Expired,
        _ => DecisionStatus::Pending,
    }
}

pub fn save_chat_decision(tx: &Transaction<'_>, card: &DecisionCard) -> Result<(), StoreError> {
    let thread_id = card.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
    let options_json =
        serde_json::to_string(&card.options).map_err(|e| StoreError::Encode(e.to_string()))?;
    tx.execute(
        "INSERT INTO chat_decisions (
            decision_id, thread_id, task_id, kind, status, title, body, risk,
            screenshot_url, qr_payload, allow_custom_input, options_json,
            resolution_label, created_at, expires_at
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
         ON CONFLICT(decision_id) DO UPDATE SET
            status = excluded.status,
            resolution_label = excluded.resolution_label,
            expires_at = excluded.expires_at",
        params![
            card.decision_id,
            thread_id,
            card.task_id,
            dec_kind_to_str(card.kind),
            dec_status_to_str(card.status),
            card.title,
            card.body,
            card.risk,
            card.screenshot_url,
            card.qr_payload,
            i64::from(card.allow_custom_input),
            options_json,
            card.resolution_label,
            card.created_at,
            card.expires_at,
        ],
    )?;
    Ok(())
}

pub fn load_all_decisions(tx: &Transaction<'_>) -> Result<Vec<DecisionCard>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT decision_id, thread_id, task_id, kind, status, title, body, risk,
                screenshot_url, qr_payload, allow_custom_input, options_json,
                resolution_label, created_at, expires_at
         FROM chat_decisions ORDER BY created_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let thread_id: String = r.get(1)?;
        let kind_s: String = r.get(3)?;
        let st_s: String = r.get(4)?;
        let allow_custom: i64 = r.get(10)?;
        let opts_json: String = r.get(11)?;
        let options: Vec<DecisionOption> = serde_json::from_str(&opts_json).unwrap_or_default();
        Ok(DecisionCard {
            decision_id: r.get(0)?,
            task_id: r.get(2)?,
            kind: str_to_dec_kind(&kind_s),
            status: str_to_dec_status(&st_s),
            title: r.get(5)?,
            body: r.get(6)?,
            risk: r.get(7)?,
            screenshot_url: r.get(8)?,
            qr_payload: r.get(9)?,
            allow_custom_input: allow_custom != 0,
            options,
            resolution_label: r.get(12)?,
            created_at: r.get(13)?,
            expires_at: r.get(14)?,
            thread_id: Some(thread_id),
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

fn inbox_kind_to_str(k: InboxKind) -> &'static str {
    match k {
        InboxKind::Queue => "queue",
        InboxKind::Steer => "steer",
        InboxKind::Interrupt => "interrupt",
    }
}

fn str_to_inbox_kind(s: &str) -> InboxKind {
    match s {
        "steer" => InboxKind::Steer,
        "interrupt" => InboxKind::Interrupt,
        _ => InboxKind::Queue,
    }
}

pub fn save_inbox_item(tx: &Transaction<'_>, item: &InboxItem) -> Result<(), StoreError> {
    save_inbox_item_with_origin(tx, item, None)
}

pub fn save_inbox_item_with_origin(
    tx: &Transaction<'_>,
    item: &InboxItem,
    origin_message_id: Option<&str>,
) -> Result<(), StoreError> {
    let thread_id = item.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
    tx.execute(
        "INSERT INTO chat_inbox (id, thread_id, task_id, text, kind, position, created_at, origin_message_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
            kind = excluded.kind,
            position = excluded.position,
            origin_message_id = COALESCE(excluded.origin_message_id, chat_inbox.origin_message_id)",
        params![
            item.id,
            thread_id,
            item.task_id,
            item.text,
            inbox_kind_to_str(item.kind),
            item.position as i64,
            item.created_at,
            origin_message_id,
        ],
    )?;
    Ok(())
}

/// Finds and deletes `chat_inbox` rows whose underlying `oka-durable` `inbox` row has been
/// consumed (`consumed_at IS NOT NULL`), returning `(inbox_str_id, thread_id, origin_message_id)`.
pub fn pop_consumed_inbox_origins_for_conv(
    tx: &Transaction<'_>,
    conv_id: ConversationId,
) -> Result<Vec<(String, String, Option<String>)>, StoreError> {
    let rows: Vec<(String, String, Option<String>)> = {
        let mut stmt = tx.prepare_cached(
            "SELECT ci.id, ci.thread_id, ci.origin_message_id
             FROM chat_inbox ci
             JOIN inbox i ON ci.id = ('inbox_' || i.id)
             WHERE i.conversation_id = ?1 AND i.consumed_at IS NOT NULL
             ORDER BY i.consumed_at ASC, i.id ASC",
        )?;
        let mapped = stmt.query_map(params![conv_id.0 as i64], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        mapped.filter_map(Result::ok).collect()
    };
    for (id, _, _) in &rows {
        tx.execute("DELETE FROM chat_inbox WHERE id = ?1", params![id])?;
    }
    Ok(rows)
}

/// Deletes `chat_inbox` rows whose underlying `inbox` entry was withdrawn on abort.
pub fn delete_withdrawn_inbox_for_conv(
    tx: &Transaction<'_>,
    conv_id: ConversationId,
) -> Result<Vec<String>, StoreError> {
    let ids: Vec<String> = {
        let mut stmt = tx.prepare_cached(
            "SELECT ci.id
             FROM chat_inbox ci
             JOIN inbox i ON ci.id = ('inbox_' || i.id)
             WHERE i.conversation_id = ?1 AND i.consumed_at IS NOT NULL",
        )?;
        let mapped = stmt.query_map(params![conv_id.0 as i64], |r| r.get::<_, String>(0))?;
        mapped.filter_map(Result::ok).collect()
    };
    for id in &ids {
        tx.execute("DELETE FROM chat_inbox WHERE id = ?1", params![id])?;
    }
    Ok(ids)
}

pub fn load_all_inbox(tx: &Transaction<'_>) -> Result<Vec<InboxItem>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT id, thread_id, task_id, text, kind, position, created_at
         FROM chat_inbox ORDER BY position ASC, created_at ASC",
    )?;
    let rows = stmt.query_map([], |r| {
        let thread_id: String = r.get(1)?;
        let kind_s: String = r.get(4)?;
        let pos: i64 = r.get(5)?;
        Ok(InboxItem {
            id: r.get(0)?,
            task_id: r.get(2)?,
            text: r.get(3)?,
            kind: str_to_inbox_kind(&kind_s),
            position: pos.max(0) as u32,
            created_at: r.get(6)?,
            thread_id: Some(thread_id),
        })
    })?;
    let mut out = Vec::new();
    for r in rows {
        out.push(r?);
    }
    Ok(out)
}

pub fn save_turn_context(tx: &Transaction<'_>, ctx: &TurnContextRow) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO turn_contexts (durable_task_id, thread_id, origin_message_id, assistant_msg_id, source_channel)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(durable_task_id) DO UPDATE SET
            thread_id = excluded.thread_id,
            origin_message_id = COALESCE(excluded.origin_message_id, turn_contexts.origin_message_id),
            assistant_msg_id = COALESCE(excluded.assistant_msg_id, turn_contexts.assistant_msg_id),
            source_channel = COALESCE(excluded.source_channel, turn_contexts.source_channel)",
        params![
            ctx.durable_task_id as i64,
            ctx.thread_id,
            ctx.origin_message_id,
            ctx.assistant_msg_id,
            ctx.source_channel,
        ],
    )?;
    Ok(())
}

pub fn load_all_turn_contexts(
    tx: &Transaction<'_>,
) -> Result<FxHashMap<u64, TurnContextRow>, StoreError> {
    let mut stmt = tx.prepare_cached(
        "SELECT durable_task_id, thread_id, origin_message_id, assistant_msg_id, source_channel
         FROM turn_contexts",
    )?;
    let rows = stmt.query_map([], |r| {
        let tid: i64 = r.get(0)?;
        Ok(TurnContextRow {
            durable_task_id: tid.max(0) as u64,
            thread_id: r.get(1)?,
            origin_message_id: r.get(2)?,
            assistant_msg_id: r.get(3)?,
            source_channel: r.get(4)?,
        })
    })?;
    let mut map = FxHashMap::default();
    for r in rows {
        let row = r?;
        map.insert(row.durable_task_id, row);
    }
    Ok(map)
}

pub fn search_workspace(
    tx: &Transaction<'_>,
    q: &str,
    scope: Option<&str>,
    thread_id_filter: Option<&str>,
    archived_filter: Option<bool>,
) -> Result<Vec<SearchHit>, StoreError> {
    let needle = q.trim().to_ascii_lowercase();
    let scope_norm = scope.map(|s| s.trim().to_ascii_lowercase());
    let include_kind = |k: &str| -> bool {
        match scope_norm.as_deref() {
            None | Some("") | Some("all") => true,
            Some(raw) => raw.split(',').map(str::trim).any(|s| {
                s == k
                    || (s == "threads" && k == "thread")
                    || (s == "messages" && k == "message")
                    || (s == "decisions" && k == "decision")
                    || (s == "artifacts" && k == "artifact")
                    || (s == "uploads" && k == "upload")
            }),
        }
    };

    let threads = list_threads(tx, None, None)?;
    let thread_map: FxHashMap<String, ChatThread> = threads
        .iter()
        .map(|t| (t.id.clone(), t.clone()))
        .collect();
    let thread_allowed = |tid: &str| -> bool {
        if let Some(req_tid) = thread_id_filter {
            if tid != req_tid {
                return false;
            }
        }
        if let Some(arch) = archived_filter {
            if let Some(t) = thread_map.get(tid) {
                if t.archived != arch {
                    return false;
                }
            }
        }
        true
    };

    let mut hits = Vec::new();

    if include_kind("thread") {
        for t in &threads {
            if !thread_allowed(&t.id) {
                continue;
            }
            if needle.is_empty() || t.title.to_ascii_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    kind: "thread".into(),
                    title: t.title.clone(),
                    snippet: t.title.clone(),
                    thread_id: t.id.clone(),
                    message_id: None,
                    resource_id: None,
                    updated_at: t.updated_at,
                });
            }
        }
    }

    if include_kind("message") {
        let msgs = load_all_messages(tx)?;
        for m in msgs {
            let tid = m.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
            if !thread_allowed(tid) {
                continue;
            }
            let mut body_parts = Vec::new();
            for blk in &m.blocks {
                match blk {
                    MessageBlock::Text { markdown } => body_parts.push(markdown.clone()),
                    MessageBlock::Table { title, headers, rows } => {
                        if let Some(t) = title {
                            body_parts.push(t.clone());
                        }
                        body_parts.push(headers.join(" "));
                        for row in rows {
                            body_parts.push(row.join(" "));
                        }
                    }
                    MessageBlock::Artifact { title, .. } => body_parts.push(title.clone()),
                    _ => {}
                }
            }
            for a in &m.attachments {
                body_parts.push(a.name.clone());
            }
            let combined = body_parts.join(" ");
            if needle.is_empty() || combined.to_ascii_lowercase().contains(&needle) {
                let title = thread_map
                    .get(tid)
                    .map(|t| t.title.clone())
                    .unwrap_or_else(|| tid.to_string());
                let snippet: String = combined.chars().take(160).collect();
                hits.push(SearchHit {
                    kind: "message".into(),
                    title,
                    snippet,
                    thread_id: tid.to_string(),
                    message_id: Some(m.id),
                    resource_id: None,
                    updated_at: m.created_at,
                });
            }
        }
    }

    if include_kind("decision") {
        let decs = load_all_decisions(tx)?;
        for d in decs {
            let tid = d.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
            if !thread_allowed(tid) {
                continue;
            }
            let text = format!(
                "{} {} {}",
                d.title,
                d.body,
                d.resolution_label.as_deref().unwrap_or("")
            );
            if needle.is_empty() || text.to_ascii_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    kind: "decision".into(),
                    title: d.title,
                    snippet: d.body.chars().take(160).collect(),
                    thread_id: tid.to_string(),
                    message_id: None,
                    resource_id: Some(d.decision_id),
                    updated_at: d.created_at,
                });
            }
        }
    }

    if include_kind("artifact") {
        let arts = load_all_artifacts(tx)?;
        for a in arts {
            let tid = a.thread_id.as_deref().unwrap_or(MAIN_THREAD_ID);
            if !thread_allowed(tid) {
                continue;
            }
            let text = format!("{} {} {}", a.title, a.rel_path, a.task_title);
            if needle.is_empty() || text.to_ascii_lowercase().contains(&needle) {
                hits.push(SearchHit {
                    kind: "artifact".into(),
                    title: a.title,
                    snippet: a.rel_path,
                    thread_id: tid.to_string(),
                    message_id: a.message_id,
                    resource_id: Some(a.id),
                    updated_at: a.created_at,
                });
            }
        }
    }

    if include_kind("upload") {
        let mut stmt = tx.prepare_cached(
            "SELECT id, name, mime, committed_message_id, thread_id, created_at
             FROM uploads WHERE committed_message_id IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
            ))
        })?;
        for r in rows {
            let (id, name, mime, msg_id, tid_opt, created_at) = r?;
            let tid = tid_opt.as_deref().unwrap_or(MAIN_THREAD_ID);
            if !thread_allowed(tid) {
                continue;
            }
            if needle.is_empty()
                || name.to_ascii_lowercase().contains(&needle)
                || mime.to_ascii_lowercase().contains(&needle)
            {
                hits.push(SearchHit {
                    kind: "upload".into(),
                    title: name,
                    snippet: mime,
                    thread_id: tid.to_string(),
                    message_id: msg_id,
                    resource_id: Some(id),
                    updated_at: created_at,
                });
            }
        }
    }

    hits.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.title.cmp(&b.title))
    });
    Ok(hits)
}
