use std::{
    collections::{BTreeMap, HashSet, VecDeque},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        Arc, Mutex,
    },
};

use bytes::Bytes;
use chrono::Utc;
use oka_ai::ModelKey;
use oka_context::{CompactionAntiThrash, ContextAssembler, MemoryStore};
use oka_durable::{
    ConversationAgentConfig, CoreShardPool, DurableTx, EffectJob, ReplayPolicy, ShardConfig,
    SqliteDurableTx,
};
use oka_governor::WorkerSlots;
use oka_protocol::*;
use oka_runtime::{LocalExecutionEnv, RuntimeSandboxPolicy};
use oka_store::{
    append_event_log, decode_raw_envelope, encode_raw_envelope, format_sse_frame,
    read_event_log_after, ConversationId, DbCounters, EventRing, EventRingHub, Seq, ShortName,
    SqliteVault, TaskId, TicketId, VaultCipher, WorkspaceId,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::{
    accounts::{AccountStore, SessionTokenSigner},
    config::AppConfig,
};

pub const DEFAULT_LOCAL_WORKSPACE_ID: WorkspaceId = WorkspaceId(0x0000_0000_0000_0000_0000_0000_0000_0001);

pub fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

pub fn short_id(prefix: &str) -> String {
    let raw = uuid::Uuid::now_v7().simple().to_string();
    format!("{prefix}_{}", &raw[raw.len() - 10..])
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TenantQuota {
    pub max_requests_per_min: u32,
    pub max_concurrent_tasks: u32,
    pub max_daily_tokens: u64,
}

impl Default for TenantQuota {
    fn default() -> Self {
        Self {
            max_requests_per_min: 600,
            max_concurrent_tasks: 32,
            max_daily_tokens: 10_000_000,
        }
    }
}

#[derive(Debug, Clone)]
pub struct QuotaLedger {
    quota: TenantQuota,
    window_start_ms: i64,
    requests_in_window: u32,
    day_bucket: i64,
    tokens_today: u64,
    active_tasks: u32,
}

impl QuotaLedger {
    pub fn new(quota: TenantQuota, now_ms: i64) -> Self {
        Self {
            quota,
            window_start_ms: now_ms,
            requests_in_window: 0,
            day_bucket: now_ms / 86_400_000,
            tokens_today: 0,
            active_tasks: 0,
        }
    }

    pub fn set_quota(&mut self, quota: TenantQuota) {
        self.quota = quota;
    }

    pub fn check_and_record_request(&mut self, now_ms: i64) -> bool {
        if now_ms.saturating_sub(self.window_start_ms) >= 60_000 {
            self.window_start_ms = now_ms;
            self.requests_in_window = 0;
        }
        if self.requests_in_window >= self.quota.max_requests_per_min {
            return false;
        }
        self.requests_in_window += 1;
        true
    }

    pub fn record_tokens(&mut self, tokens: u64, now_ms: i64) -> bool {
        let bucket = now_ms / 86_400_000;
        if bucket != self.day_bucket {
            self.day_bucket = bucket;
            self.tokens_today = 0;
        }
        if self.tokens_today.saturating_add(tokens) > self.quota.max_daily_tokens {
            return false;
        }
        self.tokens_today = self.tokens_today.saturating_add(tokens);
        true
    }

    pub fn try_acquire_task(&mut self) -> bool {
        if self.active_tasks >= self.quota.max_concurrent_tasks {
            return false;
        }
        self.active_tasks += 1;
        true
    }

    pub fn release_task(&mut self) {
        self.active_tasks = self.active_tasks.saturating_sub(1);
    }

    pub fn active_tasks(&self) -> u32 {
        self.active_tasks
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbedTokenClaims {
    pub workspace_id: String,
    pub subject: String,
    pub expires_at_ms: i64,
    #[serde(default)]
    pub scopes: Vec<String>,
}

/// Keyed `blake3` embed token signer with constant-time MAC verification.
#[derive(Clone)]
pub struct EmbedTokenSigner {
    key: [u8; 32],
}

impl EmbedTokenSigner {
    pub fn from_secret(secret: &[u8]) -> Self {
        let key = blake3::derive_key("oka-embed-token-v1", secret);
        Self { key }
    }

    pub fn random() -> Self {
        let seed = oka_store::new_uuid_v7_bytes();
        Self::from_secret(&seed)
    }

    pub fn derive_vault_master_key(&self) -> [u8; 32] {
        blake3::derive_key("oka-vault-master-v1", &self.key)
    }

    pub fn derive_session_signer(&self) -> SessionTokenSigner {
        SessionTokenSigner::from_master_secret(&self.key)
    }

    pub fn derive_download_ticket_signer(&self) -> DownloadTicketSigner {
        DownloadTicketSigner::from_master_secret(&self.key)
    }

    pub fn sign(&self, claims: &EmbedTokenClaims) -> String {
        let payload = serde_json::to_vec(claims).unwrap_or_default();
        let mac = blake3::keyed_hash(&self.key, &payload);
        format!("{}.{}", hex_encode(&payload), hex_encode(mac.as_bytes()))
    }

    pub fn verify(&self, token: &str, now_ms: i64) -> Option<EmbedTokenClaims> {
        let (payload_hex, sig_hex) = token.split_once('.')?;
        let payload = hex_decode(payload_hex)?;
        let sig = hex_decode(sig_hex)?;
        if sig.len() != 32 {
            return None;
        }
        let expected = blake3::keyed_hash(&self.key, &payload);
        let mut diff = 0u8;
        for (a, b) in expected.as_bytes().iter().zip(sig.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return None;
        }
        let claims: EmbedTokenClaims = serde_json::from_slice(&payload).ok()?;
        if now_ms >= claims.expires_at_ms {
            return None;
        }
        Some(claims)
    }
}

pub const DOWNLOAD_TICKET_TTL_MS: i64 = 60_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTicketClaims {
    pub jti: String,
    pub workspace_id: String,
    pub path: String,
    pub expires_at_ms: i64,
}

/// Short-lived scoped capability ticket signer (`oka_dl1.<hex_payload>.<hex_mac>`).
#[derive(Clone)]
pub struct DownloadTicketSigner {
    key: [u8; 32],
}

impl DownloadTicketSigner {
    pub fn from_master_secret(secret: &[u8]) -> Self {
        let key = blake3::derive_key("oka-download-ticket-v1", secret);
        Self { key }
    }

    pub fn sign(&self, claims: &DownloadTicketClaims) -> String {
        let payload = serde_json::to_vec(claims).unwrap_or_default();
        let mac = blake3::keyed_hash(&self.key, &payload);
        format!("oka_dl1.{}.{}", hex_encode(&payload), hex_encode(mac.as_bytes()))
    }

    pub fn verify(&self, token: &str, now_ms: i64) -> Option<DownloadTicketClaims> {
        let rest = token.strip_prefix("oka_dl1.")?;
        let (payload_hex, sig_hex) = rest.split_once('.')?;
        let payload = hex_decode(payload_hex)?;
        let sig = hex_decode(sig_hex)?;
        if sig.len() != 32 {
            return None;
        }
        let expected = blake3::keyed_hash(&self.key, &payload);
        let mut diff = 0u8;
        for (a, b) in expected.as_bytes().iter().zip(sig.iter()) {
            diff |= a ^ b;
        }
        if diff != 0 {
            return None;
        }
        let claims: DownloadTicketClaims = serde_json::from_slice(&payload).ok()?;
        if now_ms >= claims.expires_at_ms {
            return None;
        }
        Some(claims)
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let bytes = s.as_bytes();
    for i in (0..bytes.len()).step_by(2) {
        let hi = from_hex_digit(bytes[i])?;
        let lo = from_hex_digit(bytes[i + 1])?;
        out.push((hi << 4) | lo);
    }
    Some(out)
}

fn from_hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[derive(Debug, Clone)]
pub struct CspConfig {
    pub frame_ancestors: Vec<String>,
}

impl Default for CspConfig {
    fn default() -> Self {
        Self {
            frame_ancestors: vec!["'self'".into()],
        }
    }
}

impl CspConfig {
    pub fn header_value(&self) -> String {
        if self.frame_ancestors.is_empty() {
            "frame-ancestors 'self'".into()
        } else {
            format!("frame-ancestors {}", self.frame_ancestors.join(" "))
        }
    }
}

pub struct TenantDomainView {
    pub profile: UserProfile,
    pub threads: Vec<ChatThread>,
    pub thread_convs: FxHashMap<String, ConversationId>,
    pub messages: Vec<ChatMessage>,
    pub tasks: Vec<TaskSummary>,
    pub task_threads: FxHashMap<String, String>,
    pub decisions: Vec<DecisionCard>,
    pub inbox: Vec<InboxItem>,
    pub artifacts: Vec<Artifact>,
    pub artifact_bytes: FxHashMap<String, Bytes>,
    pub uploads: Vec<UploadReceipt>,
    pub todos: Vec<TodoItem>,
    pub schedule_runs: Vec<ScheduleRunRecord>,
    pub watcher_history: Vec<WatcherHistoryRecord>,
    pub turn_contexts: FxHashMap<u64, crate::workspace_db::TurnContextRow>,
    pub pending_conv_origins: FxHashMap<u64, VecDeque<(String, String, i64)>>,
    pub canceled_tasks: HashSet<u64>,
    pub pending_turn_artifacts: FxHashMap<u64, Vec<Artifact>>,
    pub pending_turn_snapshots: FxHashMap<u64, String>,
    pub pending_turn_decisions: FxHashMap<u64, Vec<String>>,
    pub providers: Vec<ModelProviderConfig>,
    pub provider_keys: FxHashMap<String, String>,
    pub routing: ModelRoutingConfig,
    pub compaction: CompactionConfig,
    pub usage: UsageReport,
    pub mcp_servers: Vec<McpServerView>,
    pub skills: Vec<SkillView>,
    pub sandbox: SandboxPolicy,
    pub triage: TriagePolicy,
    pub channels: Vec<ChannelView>,
    pub remote: RemoteStatusView,
    pub msg_to_task: FxHashMap<String, oka_store::TaskId>,
}

impl TenantDomainView {
    pub fn default_view(server_mode: ServerMode) -> Self {
        Self::default_view_with_providers(
            server_mode,
            vec![ModelProviderConfig {
                id: "faux".into(),
                name: "Faux Local".into(),
                api: "faux".into(),
                base_url: "".into(),
                has_key: true,
                enabled: true,
                models: vec![ModelOption {
                    id: "faux-1".into(),
                    label: "Faux 1".into(),
                    context_window: 128_000,
                    supports_vision: false,
                }],
            }],
            FxHashMap::default(),
            ModelRoutingConfig::new_single(ModelRef {
                provider_id: "faux".into(),
                model_id: "faux-1".into(),
            }),
        )
    }

    pub fn default_view_with_providers(
        server_mode: ServerMode,
        providers: Vec<ModelProviderConfig>,
        provider_keys: FxHashMap<String, String>,
        routing: ModelRoutingConfig,
    ) -> Self {
        let now = now_ms();
        Self {
            profile: UserProfile {
                user_name: "User".into(),
                assistant_name: "oka".into(),
                communication_style: "concise".into(),
                onboarding_completed: true,
            },
            threads: vec![ChatThread {
                id: crate::workspace_db::MAIN_THREAD_ID.to_string(),
                title: crate::workspace_db::MAIN_THREAD_TITLE.to_string(),
                updated_at: now,
                pinned: false,
                archived: false,
                unread_count: None,
            }],
            thread_convs: FxHashMap::default(),
            messages: Vec::new(),
            tasks: Vec::new(),
            task_threads: FxHashMap::default(),
            decisions: Vec::new(),
            inbox: Vec::new(),
            artifacts: Vec::new(),
            artifact_bytes: FxHashMap::default(),
            uploads: Vec::new(),
            todos: Vec::new(),
            schedule_runs: Vec::new(),
            watcher_history: Vec::new(),
            turn_contexts: FxHashMap::default(),
            pending_conv_origins: FxHashMap::default(),
            canceled_tasks: HashSet::new(),
            pending_turn_artifacts: FxHashMap::default(),
            pending_turn_snapshots: FxHashMap::default(),
            pending_turn_decisions: FxHashMap::default(),
            providers,
            provider_keys,
            routing,
            compaction: CompactionConfig {
                auto_compact_percent: 80,
                keep_recent_turns: 6,
            },
            usage: UsageReport {
                total_input_tokens: 0,
                total_output_tokens: 0,
                total_cache_read_tokens: 0,
                total_cost_usd: 0.0,
                daily: Vec::new(),
            },
            mcp_servers: Vec::new(),
            skills: vec![SkillView {
                id: "workspace-search".into(),
                name: "Workspace Search".into(),
                description: "Native in-process grep and file finder".into(),
                enabled: true,
                source: "builtin".into(),
            }],
            sandbox: SandboxPolicy {
                backend: "workspace_write".into(),
                deny_network: true,
                auto_snapshot_before_write: true,
                approval_mode: "ask_unsafe".into(),
            },
            triage: TriagePolicy {
                drop_self_origin: true,
                dedupe_window_sec: 300,
                thread_key_passthrough: true,
            },
            channels: vec![ChannelView {
                id: "web".into(),
                name: "Web".into(),
                enabled: true,
                connected: true,
                emoji_ack_enabled: true,
                pending_pairings: 0,
            }],
            remote: RemoteStatusView {
                enabled: server_mode == ServerMode::Server,
                relay_url: String::new(),
                relay_connected: false,
                lan_addresses: Vec::new(),
                online_devices: 0,
                pending_pairings: 0,
                devices: Vec::new(),
            },
            msg_to_task: FxHashMap::default(),
        }
        .tap_ts(now)
    }

    fn tap_ts(self, _now: i64) -> Self {
        self
    }

    pub fn capabilities(&self, server_mode: ServerMode) -> ServerCapabilities {
        ServerCapabilities {
            multi_user: server_mode == ServerMode::Server,
            e2ee_remote: true,
            local_cua: server_mode == ServerMode::Local,
            local_fs_watcher: server_mode == ServerMode::Local,
            speech_transcribe_ready: false,
        }
    }

    pub fn context_stats(&self) -> ContextStats {
        self.context_stats_for_thread(crate::workspace_db::MAIN_THREAD_ID)
    }

    pub fn context_stats_for_thread(&self, thread_id: &str) -> ContextStats {
        let mut count = 0u32;
        let used: u64 = self
            .messages
            .iter()
            .filter(|m| {
                m.thread_id
                    .as_deref()
                    .unwrap_or(crate::workspace_db::MAIN_THREAD_ID)
                    == thread_id
            })
            .map(|m| {
                count += 1;
                m.blocks
                    .iter()
                    .map(|b| match b {
                        MessageBlock::Text { markdown } => (markdown.len() as u64 + 3) / 4,
                        _ => 24,
                    })
                    .sum::<u64>()
            })
            .sum();
        ContextStats {
            used_tokens: used,
            max_tokens: 128_000,
            message_count: count,
        }
    }
}

/// Ensures `EventRing::publish` runs strictly in SQLite commit `seq` order
/// across concurrent async `HostPool::publish_event` tasks without holding locks across `.await`.
#[derive(Default)]
pub(crate) struct RingPublishOrderer {
    in_order: VecDeque<u64>,
    ready: BTreeMap<u64, Bytes>,
}

impl RingPublishOrderer {
    fn register(&mut self, seq: u64) {
        self.in_order.push_back(seq);
    }

    fn complete(&mut self, seq: u64, frame: Bytes, ring: &EventRing) {
        self.ready.insert(seq, frame);
        self.drain(ring);
    }

    fn cancel(&mut self, seq: u64, ring: &EventRing) {
        if let Some(pos) = self.in_order.iter().position(|&s| s == seq) {
            self.in_order.remove(pos);
        }
        self.ready.remove(&seq);
        self.drain(ring);
    }

    fn drain(&mut self, ring: &EventRing) {
        while let Some(&front) = self.in_order.front() {
            let Some(frame) = self.ready.remove(&front) else {
                break;
            };
            self.in_order.pop_front();
            ring.publish(front, frame);
        }
    }
}

struct RingPublishGuard {
    orderer: Arc<Mutex<RingPublishOrderer>>,
    ring: Arc<EventRing>,
    allocated_seq: Arc<AtomicU64>,
    cancelled: Arc<AtomicBool>,
    finished: bool,
}

impl RingPublishGuard {
    fn complete(mut self, seq: u64, payload: &[u8]) {
        self.finished = true;
        let frame = format_sse_frame("oka", seq, payload);
        self.orderer
            .lock()
            .expect("ring publish orderer lock")
            .complete(seq, frame, &self.ring);
    }

    fn cancel(mut self) {
        self.finished = true;
        self.cancelled.store(true, Ordering::Release);
        let seq = self.allocated_seq.load(Ordering::Acquire);
        if seq != 0 {
            self.orderer
                .lock()
                .expect("ring publish orderer lock")
                .cancel(seq, &self.ring);
        }
    }
}

impl Drop for RingPublishGuard {
    fn drop(&mut self) {
        if !self.finished {
            self.cancelled.store(true, Ordering::Release);
            let seq = self.allocated_seq.load(Ordering::Acquire);
            if seq != 0 {
                self.orderer
                    .lock()
                    .expect("ring publish orderer lock")
                    .cancel(seq, &self.ring);
            }
        }
    }
}

pub struct TenantState {
    pub ws_id: WorkspaceId,
    pub workspace_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub artifacts_dir: PathBuf,
    pub db_path: PathBuf,
    pub default_conv_id: ConversationId,
    pub env: Arc<LocalExecutionEnv>,
    pub vault_cipher: VaultCipher,
    pub memory: Mutex<MemoryStore>,
    pub assembler: Mutex<ContextAssembler>,
    pub compaction_anti_thrash: Mutex<CompactionAntiThrash>,
    pub worker_slots: Arc<Mutex<WorkerSlots>>,
    pub task_to_ticket: Arc<Mutex<FxHashMap<TaskId, TicketId>>>,
    pub bound_account_id: std::sync::RwLock<Option<String>>,
    pub task_to_account: Arc<Mutex<FxHashMap<TaskId, String>>>,
    pub active_agent: std::sync::RwLock<ConversationAgentConfig>,
    pub quota: Mutex<QuotaLedger>,
    pub active_quota_tasks: Mutex<(HashSet<TaskId>, HashSet<TaskId>)>,
    pub domain: tokio::sync::RwLock<TenantDomainView>,
    pub event_seq: Arc<AtomicU64>,
    pub(crate) ring_orderer: Arc<Mutex<RingPublishOrderer>>,
    pub last_active_ms: AtomicI64,
}

impl TenantState {
    pub fn touch(&self, ts: i64) {
        self.last_active_ms.store(ts, Ordering::Relaxed);
    }

    pub fn bind_quota_task(&self, task_id: TaskId) {
        let mut guard = self.active_quota_tasks.lock().expect("quota tasks lock");
        if guard.1.remove(&task_id) {
            drop(guard);
            self.quota.lock().expect("quota lock").release_task();
        } else {
            guard.0.insert(task_id);
        }
    }

    pub fn release_quota_task(&self, task_id: TaskId) {
        let mut guard = self.active_quota_tasks.lock().expect("quota tasks lock");
        if guard.0.remove(&task_id) {
            drop(guard);
            self.quota.lock().expect("quota lock").release_task();
        } else {
            if guard.1.len() > 4096 {
                guard.1.clear();
            }
            guard.1.insert(task_id);
        }
    }

    pub fn try_acquire_worker_slot(&self, ticket_id: oka_store::TicketId, is_human_priority: bool) -> bool {
        self.worker_slots
            .lock()
            .expect("worker slots lock")
            .try_acquire(ticket_id, is_human_priority)
    }

    /// Attempts to acquire a worker slot for `ticket_id`, returning
    /// `(slot_available, newly_acquired)` so callers that queue behind an already
    /// running ticket never release the active task's worker slot.
    pub fn try_acquire_worker_slot_tracked(
        &self,
        ticket_id: oka_store::TicketId,
        is_human_priority: bool,
    ) -> (bool, bool) {
        let mut slots = self.worker_slots.lock().expect("worker slots lock");
        let already = slots.holds(ticket_id);
        let ok = slots.try_acquire(ticket_id, is_human_priority);
        (ok, ok && !already)
    }

    pub fn release_worker_slot(&self, ticket_id: oka_store::TicketId) {
        self.worker_slots
            .lock()
            .expect("worker slots lock")
            .release(ticket_id);
    }

    pub fn active_worker_slots(&self) -> usize {
        self.worker_slots
            .lock()
            .expect("worker slots lock")
            .active_count()
    }

    pub fn bind_task_to_ticket(&self, task_id: TaskId, ticket_id: TicketId) {
        self.task_to_ticket
            .lock()
            .expect("task_to_ticket lock")
            .insert(task_id, ticket_id);
    }

    pub fn peek_ticket_for_task(&self, task_id: TaskId) -> Option<TicketId> {
        self.task_to_ticket
            .lock()
            .expect("task_to_ticket lock")
            .get(&task_id)
            .copied()
    }

    pub fn take_ticket_for_task(&self, task_id: TaskId) -> Option<TicketId> {
        self.task_to_ticket
            .lock()
            .expect("task_to_ticket lock")
            .remove(&task_id)
    }

    pub fn unbind_ticket_tasks(&self, ticket_id: TicketId) {
        self.task_to_ticket
            .lock()
            .expect("task_to_ticket lock")
            .retain(|_, tid| *tid != ticket_id);
    }

    pub fn set_bound_account_id(&self, account_id: &str) {
        *self.bound_account_id.write().expect("bound_account_id lock") = Some(account_id.to_string());
    }

    pub fn bound_account_id(&self) -> Option<String> {
        self.bound_account_id
            .read()
            .expect("bound_account_id lock")
            .clone()
    }

    pub fn bind_task_to_account(&self, task_id: TaskId, account_id: String) {
        self.task_to_account
            .lock()
            .expect("task_to_account lock")
            .insert(task_id, account_id);
    }

    pub fn peek_account_for_task(&self, task_id: TaskId) -> Option<String> {
        self.task_to_account
            .lock()
            .expect("task_to_account lock")
            .get(&task_id)
            .cloned()
            .or_else(|| self.bound_account_id())
    }

    pub fn take_account_for_task(&self, task_id: TaskId) -> Option<String> {
        self.task_to_account
            .lock()
            .expect("task_to_account lock")
            .remove(&task_id)
    }

    pub fn upload_file_path(&self, id: &str) -> PathBuf {
        self.uploads_dir.join(id)
    }

    pub fn artifact_file_path(&self, id: &str) -> PathBuf {
        self.artifacts_dir.join(id)
    }

    pub fn set_active_agent_config(&self, cfg: ConversationAgentConfig) {
        *self.active_agent.write().expect("active_agent lock") = cfg;
    }

    /// Resolves the `ConversationAgentConfig` for governed tickets, inheriting the
    /// tenant's active `ModelRoutingConfig` + `providers` API, thinking level,
    /// web search flags, Orchestrator split, and sandbox policy.
    pub fn governor_agent_config(&self) -> ConversationAgentConfig {
        let prompt = "You are oka, a helpful personal agent executing a governed ticket. You may call react_message to briefly acknowledge a user message with one fitting emoji when natural, but skip reactions when asked for strict or minimal plain-text output.".to_string();
        if let Ok(dom) = self.domain.try_read() {
            let mut cfg = build_agent_config_with_sandbox(
                &dom.routing,
                &dom.providers,
                dom.sandbox.deny_network,
            );
            if cfg.model.api != oka_ai::ProviderApi::Faux {
                cfg.system_prompt = prompt;
                return cfg;
            }
        }
        let mut cfg = self.active_agent.read().expect("active_agent lock").clone();
        cfg.system_prompt = prompt;
        cfg
    }

    pub fn open_read_only(&self) -> Result<Connection, oka_store::StoreError> {
        let conn = Connection::open_with_flags(
            &self.db_path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        conn.execute_batch("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;")?;
        Ok(conn)
    }

    pub fn read_events_after(&self, after_seq: u64, limit: usize) -> Vec<(u64, Bytes)> {
        let Ok(conn) = self.open_read_only() else {
            return Vec::new();
        };
        read_event_log_after(&conn, after_seq, limit)
            .unwrap_or_default()
            .into_iter()
            .map(|(seq, _ty, bytes)| (seq, Bytes::from(bytes)))
            .collect()
    }
}

const META_TENANT_PROVIDERS: &str = "tenant_providers";
const META_DELETED_PROVIDERS: &str = "tenant_deleted_providers";
const META_TENANT_ROUTING: &str = "tenant_routing";
const VAULT_PROVIDER_KEY_PREFIX: &str = "provider_key:";

pub fn map_provider_api(api: &str) -> oka_ai::ProviderApi {
    match api.trim().to_ascii_lowercase().as_str() {
        "anthropic" | "anthropic-messages" => oka_ai::ProviderApi::AnthropicMessages,
        "openai-responses" => oka_ai::ProviderApi::OpenAiResponses,
        "deepseek" => oka_ai::ProviderApi::DeepSeek,
        "" | "faux" => oka_ai::ProviderApi::Faux,
        _ => oka_ai::ProviderApi::OpenAiCompletions,
    }
}

pub fn thinking_level_from_protocol(level: ThinkingLevelConfig) -> oka_ai::ThinkingLevel {
    match level {
        ThinkingLevelConfig::Off => oka_ai::ThinkingLevel::Off,
        ThinkingLevelConfig::Minimal => oka_ai::ThinkingLevel::Minimal,
        ThinkingLevelConfig::Low => oka_ai::ThinkingLevel::Low,
        ThinkingLevelConfig::Medium => oka_ai::ThinkingLevel::Medium,
        ThinkingLevelConfig::High => oka_ai::ThinkingLevel::High,
        ThinkingLevelConfig::Max => oka_ai::ThinkingLevel::Max,
    }
}

/// Computes `(web_search_native, include_web_search, include_web_fetch)` for a provider/model.
/// Provider-hosted search & fetch (native server search and DeepSeek/Kimi `/v1/tools/*`)
/// are gated only by `mode != Off`, never by `sandbox.deny_network`. Direct arbitrary-URL
/// `web_fetch` fallback remains gated by `!deny_network`.
pub fn compute_web_tool_flags(
    vendor: oka_ai::ProviderVendor,
    api: oka_ai::ProviderApi,
    mode: WebSearchMode,
    deny_network: bool,
) -> (bool, bool, bool) {
    if api == oka_ai::ProviderApi::Faux {
        return (false, false, false);
    }
    match mode {
        WebSearchMode::Off => (false, false, false),
        WebSearchMode::Native => {
            if vendor == oka_ai::ProviderVendor::DeepSeek {
                // DeepSeek native search CANNOT be mixed with custom function tools (HTTP 400).
                (true, false, false)
            } else {
                (
                    vendor.supports_native_search_with_custom_tools(api),
                    false,
                    !deny_network,
                )
            }
        }
        WebSearchMode::Auto => {
            if vendor.supports_standalone_tools_api() {
                (false, true, true)
            } else if vendor.supports_native_search_with_custom_tools(api) {
                (true, false, !deny_network)
            } else {
                (false, false, !deny_network)
            }
        }
        WebSearchMode::ToolsApi => {
            if vendor.supports_standalone_tools_api() {
                (false, true, true)
            } else {
                (false, false, !deny_network)
            }
        }
    }
}

fn resolve_target_spec(
    model_ref: &ModelRef,
    providers: &[ModelProviderConfig],
) -> (oka_ai::ProviderApi, Option<String>, oka_ai::ProviderVendor) {
    let prov = providers
        .iter()
        .find(|p| p.id == model_ref.provider_id && p.enabled);
    let api = prov
        .map(|p| map_provider_api(&p.api))
        .unwrap_or(oka_ai::ProviderApi::Faux);
    let base_url = prov
        .map(|p| p.base_url.trim().to_string())
        .filter(|s| !s.is_empty());
    let vendor = oka_ai::ProviderVendor::detect(
        api,
        &model_ref.provider_id,
        base_url.as_deref().unwrap_or(""),
        &model_ref.model_id,
    );
    (api, base_url, vendor)
}

pub fn build_agent_config_with_sandbox(
    routing: &ModelRoutingConfig,
    providers: &[ModelProviderConfig],
    deny_network: bool,
) -> ConversationAgentConfig {
    let planner = routing.effective_planner();
    let (planner_api, planner_base_url, planner_vendor) = resolve_target_spec(planner, providers);
    let (web_search_native, inc_ws, inc_wf) =
        compute_web_tool_flags(planner_vendor, planner_api, routing.web_search, deny_network);
    let tools_json = if planner_api == oka_ai::ProviderApi::Faux
        || (planner_vendor == oka_ai::ProviderVendor::DeepSeek && web_search_native)
    {
        Bytes::new()
    } else {
        crate::effect_worker::builtin_tools_json_for_api_with_web(planner_api, inc_ws, inc_wf)
    };

    let (executor_model, executor_base_url, executor_tools_json) =
        if routing.is_split_orchestrator() {
            let executor = routing.effective_executor();
            let (exec_api, exec_base_url, exec_vendor) = resolve_target_spec(executor, providers);
            let (exec_ws_native, exec_inc_ws, exec_inc_wf) =
                compute_web_tool_flags(exec_vendor, exec_api, routing.web_search, deny_network);
            let exec_tools = if exec_api == oka_ai::ProviderApi::Faux
                || (exec_vendor == oka_ai::ProviderVendor::DeepSeek && exec_ws_native)
            {
                Bytes::new()
            } else {
                crate::effect_worker::builtin_tools_json_for_api_with_web(
                    exec_api,
                    exec_inc_ws,
                    exec_inc_wf,
                )
            };
            (
                Some(ModelKey {
                    provider: ShortName::from(executor.provider_id.as_str()),
                    model_id: ShortName::from(executor.model_id.as_str()),
                    api: exec_api,
                }),
                exec_base_url,
                exec_tools,
            )
        } else {
            (None, None, Bytes::new())
        };

    ConversationAgentConfig {
        model: ModelKey {
            provider: ShortName::from(planner.provider_id.as_str()),
            model_id: ShortName::from(planner.model_id.as_str()),
            api: planner_api,
        },
        system_prompt: "You are oka, a helpful personal agent. You may call react_message to briefly acknowledge a user message with a single fitting emoji when natural, but skip reactions when the user requests strict or minimal plain-text output.".into(),
        tools_json,
        thinking_level: thinking_level_from_protocol(routing.thinking_level),
        web_search_native,
        provider_base_url: planner_base_url,
        executor_model,
        executor_base_url,
        executor_tools_json,
        ..Default::default()
    }
}

pub fn build_agent_config(
    routing: &ModelRoutingConfig,
    providers: &[ModelProviderConfig],
) -> ConversationAgentConfig {
    build_agent_config_with_sandbox(routing, providers, true)
}

/// Multi-tenant workspace host pool backed by a shared `CoreShardPool` + `EventRingHub`.
pub struct HostPool {
    pub server_mode: ServerMode,
    pub data_root: PathBuf,
    pub core: Arc<CoreShardPool>,
    pub hub: Arc<EventRingHub>,
    pub signer: EmbedTokenSigner,
    pub session_signer: SessionTokenSigner,
    pub download_ticket_signer: DownloadTicketSigner,
    pub vault_master_key: [u8; 32],
    pub embed_enabled: bool,
    pub embed_secret_configured: Option<String>,
    pub accounts: Option<Arc<dyn AccountStore>>,
    pub default_providers: Vec<ModelProviderConfig>,
    pub default_provider_keys: FxHashMap<String, String>,
    pub default_routing: ModelRoutingConfig,
    pub csp: CspConfig,
    pub default_quota: TenantQuota,
    governor_router: std::sync::RwLock<Arc<dyn crate::alwayson::GovernorRouter>>,
    outbox_adapters: std::sync::RwLock<FxHashMap<ShortName, Arc<dyn crate::alwayson::OutboxChannelAdapter>>>,
    tenants: std::sync::RwLock<FxHashMap<WorkspaceId, Arc<tokio::sync::OnceCell<Arc<TenantState>>>>>,
}

impl HostPool {
    pub fn new(
        server_mode: ServerMode,
        data_root: PathBuf,
        default_quota: TenantQuota,
        csp: CspConfig,
        signer: EmbedTokenSigner,
    ) -> (Arc<Self>, flume::Receiver<EffectJob>) {
        Self::new_inner(
            server_mode,
            data_root,
            default_quota,
            csp,
            signer.clone(),
            signer.derive_session_signer(),
            signer.derive_download_ticket_signer(),
            signer.derive_vault_master_key(),
            true,
            None,
            None,
            None,
            None,
            None,
            None,
        )
    }

    pub fn new_with_shard_config(
        server_mode: ServerMode,
        data_root: PathBuf,
        default_quota: TenantQuota,
        csp: CspConfig,
        signer: EmbedTokenSigner,
        shard_cfg: ShardConfig,
    ) -> (Arc<Self>, flume::Receiver<EffectJob>) {
        Self::new_inner(
            server_mode,
            data_root,
            default_quota,
            csp,
            signer.clone(),
            signer.derive_session_signer(),
            signer.derive_download_ticket_signer(),
            signer.derive_vault_master_key(),
            true,
            None,
            None,
            None,
            None,
            None,
            Some(shard_cfg),
        )
    }

    pub fn new_with_accounts(
        server_mode: ServerMode,
        data_root: PathBuf,
        default_quota: TenantQuota,
        csp: CspConfig,
        signer: EmbedTokenSigner,
        accounts: Arc<dyn AccountStore>,
    ) -> (Arc<Self>, flume::Receiver<EffectJob>) {
        Self::new_inner(
            server_mode,
            data_root,
            default_quota,
            csp,
            signer.clone(),
            signer.derive_session_signer(),
            signer.derive_download_ticket_signer(),
            signer.derive_vault_master_key(),
            true,
            None,
            Some(accounts),
            None,
            None,
            None,
            None,
        )
    }

    pub fn from_app_config(
        cfg: &AppConfig,
        accounts: Option<Arc<dyn AccountStore>>,
        master_secret: &[u8],
    ) -> (Arc<Self>, flume::Receiver<EffectJob>) {
        let embed_signer = EmbedTokenSigner::from_secret(master_secret);
        let session_signer = SessionTokenSigner::from_master_secret(master_secret);
        let download_ticket_signer = DownloadTicketSigner::from_master_secret(master_secret);
        let vault_master_key = blake3::derive_key("oka-vault-master-v1", master_secret);
        let (providers, keys) = cfg.build_providers_and_keys();
        let routing = cfg.effective_routing();
        let embed_enabled = cfg.embed_secret.as_ref().is_some_and(|s| !s.is_empty());
        Self::new_inner(
            cfg.mode,
            cfg.data_dir.clone(),
            TenantQuota::default(),
            cfg.csp_config(),
            embed_signer,
            session_signer,
            download_ticket_signer,
            vault_master_key,
            embed_enabled,
            cfg.embed_secret.clone(),
            accounts,
            Some(providers),
            Some(keys),
            Some(routing),
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn new_inner(
        server_mode: ServerMode,
        data_root: PathBuf,
        default_quota: TenantQuota,
        csp: CspConfig,
        signer: EmbedTokenSigner,
        session_signer: SessionTokenSigner,
        download_ticket_signer: DownloadTicketSigner,
        vault_master_key: [u8; 32],
        embed_enabled: bool,
        embed_secret_configured: Option<String>,
        accounts: Option<Arc<dyn AccountStore>>,
        default_providers: Option<Vec<ModelProviderConfig>>,
        default_provider_keys: Option<FxHashMap<String, String>>,
        default_routing: Option<ModelRoutingConfig>,
        shard_cfg_override: Option<ShardConfig>,
    ) -> (Arc<Self>, flume::Receiver<EffectJob>) {
        let _ = std::fs::create_dir_all(&data_root);
        let hub = Arc::new(EventRingHub::default());
        let (eff_tx, eff_rx) = flume::unbounded::<EffectJob>();
        let cfg = shard_cfg_override.unwrap_or_else(|| {
            let mut cfg = match server_mode {
                ServerMode::Local => ShardConfig::local(&data_root),
                ServerMode::Server => ShardConfig::server(&data_root),
            };
            cfg.evict_immediately_when_idle = false;
            cfg
        });
        let core = Arc::new(CoreShardPool::start(
            cfg,
            eff_tx,
            Arc::clone(&hub),
            Arc::new(|name| {
                let replay = match oka_runtime::BuiltinTool::from_name(name) {
                    Some(t) => t.replay_policy(),
                    None => match name {
                        "inspect_document" | "react_message" => ReplayPolicy::Safe,
                        _ => ReplayPolicy::UnsafeExternal,
                    },
                };
                let requires_approval = matches!(name, "ssh" | "cua");
                (replay, requires_approval)
            }),
        ));
        let default_view = TenantDomainView::default_view(server_mode);
        let pool = Arc::new(Self {
            server_mode,
            data_root,
            core,
            hub,
            signer,
            session_signer,
            download_ticket_signer,
            vault_master_key,
            embed_enabled,
            embed_secret_configured,
            accounts,
            default_providers: default_providers.unwrap_or(default_view.providers),
            default_provider_keys: default_provider_keys.unwrap_or_default(),
            default_routing: default_routing.unwrap_or(default_view.routing),
            csp,
            default_quota,
            governor_router: std::sync::RwLock::new(Arc::new(crate::alwayson::DefaultPolicyRouter)),
            outbox_adapters: std::sync::RwLock::new(FxHashMap::default()),
            tenants: std::sync::RwLock::new(FxHashMap::default()),
        });
        (pool, eff_rx)
    }

    pub fn account_store(&self) -> Option<&Arc<dyn AccountStore>> {
        self.accounts.as_ref()
    }

    pub fn verify_embed_secret(&self, supplied: &str) -> bool {
        let Some(expected) = self.embed_secret_configured.as_deref() else {
            return false;
        };
        let a = expected.as_bytes();
        let b = supplied.as_bytes();
        if a.len() != b.len() {
            return false;
        }
        let mut diff = 0u8;
        for (&x, &y) in a.iter().zip(b.iter()) {
            diff |= x ^ y;
        }
        diff == 0
    }

    pub fn set_governor_router(&self, router: Arc<dyn crate::alwayson::GovernorRouter>) {
        *self.governor_router.write().expect("router lock") = router;
    }

    pub fn governor_router(&self) -> Arc<dyn crate::alwayson::GovernorRouter> {
        Arc::clone(&self.governor_router.read().expect("router lock"))
    }

    pub fn register_outbox_adapter(
        &self,
        channel_key_or_prefix: impl Into<ShortName>,
        adapter: Arc<dyn crate::alwayson::OutboxChannelAdapter>,
    ) {
        self.outbox_adapters
            .write()
            .expect("outbox adapters lock")
            .insert(channel_key_or_prefix.into(), adapter);
    }

    pub fn resolve_outbox_adapter(
        &self,
        channel_key: &str,
    ) -> Option<Arc<dyn crate::alwayson::OutboxChannelAdapter>> {
        let map = self.outbox_adapters.read().expect("outbox adapters lock");
        if let Some(a) = map.get(channel_key) {
            return Some(Arc::clone(a));
        }
        if let Some((prefix, _)) = channel_key.split_once(':') {
            if let Some(a) = map.get(prefix) {
                return Some(Arc::clone(a));
            }
        }
        None
    }

    pub async fn get_or_open_tenant(&self, ws_id: WorkspaceId) -> Result<Arc<TenantState>, oka_store::StoreError> {
        let cell = {
            let r = self.tenants.read().expect("tenants lock");
            if let Some(cell) = r.get(&ws_id) {
                if let Some(t) = cell.get() {
                    t.touch(now_ms());
                    return Ok(Arc::clone(t));
                }
                Arc::clone(cell)
            } else {
                drop(r);
                let mut w = self.tenants.write().expect("tenants lock");
                Arc::clone(
                    w.entry(ws_id)
                        .or_insert_with(|| Arc::new(tokio::sync::OnceCell::new())),
                )
            }
        };

        match cell.get_or_try_init(|| self.open_tenant_inner(ws_id)).await {
            Ok(tenant) => {
                tenant.touch(now_ms());
                Ok(Arc::clone(tenant))
            }
            Err(err) => {
                let mut w = self.tenants.write().expect("tenants lock");
                if let Some(current) = w.get(&ws_id)
                    && Arc::ptr_eq(current, &cell)
                    && current.get().is_none()
                {
                    w.remove(&ws_id);
                }
                Err(err)
            }
        }
    }

    async fn open_tenant_inner(&self, ws_id: WorkspaceId) -> Result<Arc<TenantState>, oka_store::StoreError> {
        let workspace_dir = self.data_root.join(format!("ws_{ws_id}"));
        let snap_dir = self.data_root.join(format!("snaps_{ws_id}"));
        let uploads_dir = self.data_root.join(format!("uploads_{ws_id}"));
        let artifacts_dir = self.data_root.join(format!("artifacts_{ws_id}"));
        let _ = tokio::fs::create_dir_all(&workspace_dir).await;
        let _ = tokio::fs::create_dir_all(&snap_dir).await;
        let _ = tokio::fs::create_dir_all(&uploads_dir).await;
        let _ = tokio::fs::create_dir_all(&artifacts_dir).await;
        let db_path = self.data_root.join(format!("{ws_id}.sqlite"));

        let initial_agent_cfg = build_agent_config(&self.default_routing, &self.default_providers);

        // Reuse the persisted "main" / earliest conversation_id across cold restarts
        // rather than minting a brand new ConversationId on every reopen.
        let existing_conv_id: Option<i64> = self
            .core
            .run_in_tx(ws_id, |tx, _counters, _actions| {
                let from_threads: Option<Option<i64>> = tx
                    .query_row(
                        "SELECT conversation_id FROM chat_threads WHERE id = 'main'",
                        [],
                        |r| r.get(0),
                    )
                    .optional()
                    .unwrap_or(None);
                if let Some(Some(id)) = from_threads {
                    return Ok(Some(id));
                }
                let earliest: Option<i64> = tx
                    .query_row(
                        "SELECT id FROM conversations ORDER BY id ASC LIMIT 1",
                        [],
                        |r| r.get(0),
                    )
                    .optional()?;
                Ok(earliest)
            })
            .await
            .unwrap_or(None);

        let default_conv_id = match existing_conv_id {
            Some(id) if id > 0 => ConversationId(id as u64),
            _ => self
                .core
                .ensure_conversation(ws_id, initial_agent_cfg.clone())
                .await
                .unwrap_or(ConversationId(1)),
        };

        let vault_cipher = VaultCipher::new(self.vault_master_key, ws_id);
        let vault_cipher_tx = vault_cipher.clone();
        let open_ts = now_ms();

        let (
            last_seq,
            persisted_providers,
            deleted_providers,
            persisted_routing,
            vaulted_keys,
            loaded_domain,
            stale_upload_ids,
        ) = self
            .core
            .run_in_tx(ws_id, move |tx, counters, _actions| {
                let last_seq: i64 = tx.query_row(
                    "SELECT COALESCE(MAX(seq), 0) FROM event_log",
                    [],
                    |r| r.get(0),
                )?;
                let prov_blob: Option<Vec<u8>> = tx
                    .query_row(
                        "SELECT value FROM meta WHERE key = ?1",
                        params![META_TENANT_PROVIDERS],
                        |r| r.get(0),
                    )
                    .optional()?;
                let persisted_providers = prov_blob.and_then(|b| {
                    decode_raw_envelope(&b)
                        .ok()
                        .and_then(|(_, raw)| serde_json::from_slice::<Vec<ModelProviderConfig>>(&raw).ok())
                });

                let del_blob: Option<Vec<u8>> = tx
                    .query_row(
                        "SELECT value FROM meta WHERE key = ?1",
                        params![META_DELETED_PROVIDERS],
                        |r| r.get(0),
                    )
                    .optional()?;
                let deleted_providers: Vec<String> = del_blob
                    .and_then(|b| {
                        decode_raw_envelope(&b)
                            .ok()
                            .and_then(|(_, raw)| serde_json::from_slice::<Vec<String>>(&raw).ok())
                    })
                    .unwrap_or_default();

                let route_blob: Option<Vec<u8>> = tx
                    .query_row(
                        "SELECT value FROM meta WHERE key = ?1",
                        params![META_TENANT_ROUTING],
                        |r| r.get(0),
                    )
                    .optional()?;
                let persisted_routing = route_blob.and_then(|b| {
                    decode_raw_envelope(&b)
                        .ok()
                        .and_then(|(_, raw)| serde_json::from_slice::<ModelRoutingConfig>(&raw).ok())
                });

                let mut vaulted_keys = FxHashMap::default();
                for name in SqliteVault::list_names(tx)? {
                    if let Some(pid) = name.strip_prefix(VAULT_PROVIDER_KEY_PREFIX) {
                        if let Ok(Some(bytes)) = SqliteVault::get(tx, &vault_cipher_tx, &name) {
                            if let Ok(s) = String::from_utf8(bytes) {
                                vaulted_keys.insert(pid.to_string(), s);
                            }
                        }
                    }
                }

                let stale_upload_ids = crate::workspace_db::cleanup_stale_uploads(
                    tx,
                    open_ts - crate::workspace_db::STALE_UPLOAD_TTL_MS,
                )
                .unwrap_or_default();
                let mut loaded_domain = crate::workspace_db::load_workspace_domain(
                    tx,
                    default_conv_id,
                    open_ts,
                )?;
                let pending_durable_decs = {
                    let dtx = SqliteDurableTx::new(tx, counters);
                    let decs = dtx.pending_decisions().unwrap_or_default();
                    let mut mapped = Vec::with_capacity(decs.len());
                    for d in decs {
                        let task_rec = d.task_id.and_then(|tid| dtx.get_task(tid).ok().flatten());
                        mapped.push((d, task_rec));
                    }
                    mapped
                };
                for (d, task_rec) in pending_durable_decs {
                    let did_str = d.id.to_hex();
                    if loaded_domain.decisions.iter().any(|c| c.decision_id == did_str) {
                        continue;
                    }
                    let parent_or_self = task_rec
                        .as_ref()
                        .and_then(|t| t.owner_task_id)
                        .or(d.task_id);
                    let thr_id = parent_or_self
                        .and_then(|pid| loaded_domain.turn_contexts.get(&pid.0).map(|c| c.thread_id.clone()))
                        .or_else(|| {
                            task_rec.as_ref().and_then(|tr| {
                                loaded_domain
                                    .thread_convs
                                    .iter()
                                    .find(|(_, cid)| **cid == tr.conversation_id)
                                    .map(|(tid, _)| tid.clone())
                            })
                        })
                        .unwrap_or_else(|| crate::workspace_db::MAIN_THREAD_ID.to_string());
                    let task_str = parent_or_self.map(|t| format!("task_{}", t.0));
                    let card = DecisionCard {
                        decision_id: did_str,
                        task_id: task_str.clone(),
                        kind: d.kind,
                        status: DecisionStatus::Pending,
                        title: d.title,
                        body: d.body,
                        risk: None,
                        screenshot_url: None,
                        qr_payload: None,
                        allow_custom_input: d.kind == DecisionKind::AskUser,
                        options: crate::effect_worker::default_options_for_kind(d.kind),
                        resolution_label: None,
                        created_at: d.created_at,
                        expires_at: d.expires_at,
                        thread_id: Some(thr_id.clone()),
                    };
                    crate::workspace_db::save_chat_decision(tx, &card)?;
                    loaded_domain.decisions.push(card);
                    if let Some(ref tkey) = task_str {
                        if let Some(tsum) = loaded_domain.tasks.iter_mut().find(|t| &t.task_id == tkey) {
                            tsum.state = TaskState::WaitingDecision;
                            tsum.step_label = "waiting_decision".into();
                            tsum.updated_at = open_ts;
                            crate::workspace_db::save_chat_task(
                                tx,
                                tsum,
                                &thr_id,
                                parent_or_self.map(|p| p.0),
                            )?;
                        }
                    }
                }
                Ok((
                    last_seq as u64,
                    persisted_providers,
                    deleted_providers,
                    persisted_routing,
                    vaulted_keys,
                    Some(loaded_domain),
                    stale_upload_ids,
                ))
            })
            .await
            .unwrap_or((0, None, Vec::new(), None, FxHashMap::default(), None, Vec::new()));

        for uid in &stale_upload_ids {
            let _ = tokio::fs::remove_file(uploads_dir.join(uid)).await;
        }

        let mut merged_keys: FxHashMap<String, String> = self
            .default_provider_keys
            .iter()
            .filter(|(k, _)| !deleted_providers.iter().any(|d| d == *k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (k, v) in vaulted_keys {
            merged_keys.insert(k, v);
        }

        let mut merged_providers: Vec<ModelProviderConfig> = self
            .default_providers
            .iter()
            .filter(|p| !deleted_providers.iter().any(|d| d == &p.id))
            .cloned()
            .collect();
        if let Some(saved_list) = persisted_providers {
            for saved in saved_list {
                if let Some(existing) = merged_providers.iter_mut().find(|p| p.id == saved.id) {
                    *existing = saved;
                } else {
                    merged_providers.push(saved);
                }
            }
        }
        for p in &mut merged_providers {
            p.has_key = p.api.eq_ignore_ascii_case("faux")
                || merged_keys.get(&p.id).is_some_and(|k| !k.trim().is_empty());
        }

        let effective_routing = persisted_routing
            .map(ModelRoutingConfig::normalized)
            .unwrap_or_else(|| self.default_routing.clone().normalized());
        let loaded_deny_network = loaded_domain
            .as_ref()
            .and_then(|d| d.sandbox.as_ref())
            .map_or(true, |s| s.deny_network);
        let active_agent_cfg = build_agent_config_with_sandbox(
            &effective_routing,
            &merged_providers,
            loaded_deny_network,
        );
        let mut domain_view = TenantDomainView::default_view_with_providers(
            self.server_mode,
            merged_providers,
            merged_keys,
            effective_routing,
        );
        let mut restored_memory = MemoryStore::new();
        if let Some(loaded) = loaded_domain {
            if !loaded.threads.is_empty() {
                domain_view.threads = loaded.threads;
            }
            domain_view.thread_convs = loaded.thread_convs;
            domain_view
                .thread_convs
                .entry(crate::workspace_db::MAIN_THREAD_ID.to_string())
                .or_insert(default_conv_id);
            domain_view.messages = loaded.messages;
            domain_view.tasks = loaded.tasks;
            domain_view.task_threads = loaded.task_threads;
            domain_view.decisions = loaded.decisions;
            domain_view.inbox = loaded.inbox;
            domain_view.artifacts = loaded.artifacts;
            domain_view.uploads = loaded.uploads;
            domain_view.todos = loaded.todos;
            domain_view.schedule_runs = loaded.schedule_runs;
            domain_view.watcher_history = loaded.watcher_history;
            domain_view.turn_contexts = loaded.turn_contexts;
            domain_view.msg_to_task = loaded.msg_to_task;
            if let Some(v) = loaded.profile {
                domain_view.profile = v;
            }
            if let Some(v) = loaded.compaction {
                domain_view.compaction = v;
            }
            if let Some(v) = loaded.usage {
                domain_view.usage = v;
            }
            if let Some(v) = loaded.sandbox {
                domain_view.sandbox = v;
            }
            if let Some(v) = loaded.triage {
                domain_view.triage = v;
            }
            if let Some(v) = loaded.mcp_servers {
                domain_view.mcp_servers = v;
            }
            if let Some(v) = loaded.skills {
                domain_view.skills = v;
            }
            if let Some(v) = loaded.channels {
                domain_view.channels = v;
            }
            if let Some(v) = loaded.remote {
                domain_view.remote = v;
            }
            if let Some(mem) = loaded.memory {
                restored_memory = mem;
            }
        } else {
            domain_view
                .thread_convs
                .insert(crate::workspace_db::MAIN_THREAD_ID.to_string(), default_conv_id);
        }

        for cid in domain_view.thread_convs.values().copied() {
            if active_agent_cfg.model != initial_agent_cfg.model
                || active_agent_cfg.tools_json != initial_agent_cfg.tools_json
                || active_agent_cfg.system_prompt != initial_agent_cfg.system_prompt
                || active_agent_cfg.thinking_level != initial_agent_cfg.thinking_level
                || active_agent_cfg.web_search_native != initial_agent_cfg.web_search_native
                || active_agent_cfg.provider_base_url != initial_agent_cfg.provider_base_url
                || active_agent_cfg.executor_model != initial_agent_cfg.executor_model
                || active_agent_cfg.executor_base_url != initial_agent_cfg.executor_base_url
                || active_agent_cfg.executor_tools_json != initial_agent_cfg.executor_tools_json
                || cid != default_conv_id
            {
                let _ = self
                    .core
                    .update_conversation_agent(ws_id, cid, active_agent_cfg.clone())
                    .await;
            }
        }

        let policy = RuntimeSandboxPolicy::workspace_write(workspace_dir.clone());
        let env = Arc::new(
            LocalExecutionEnv::with_snapshot_dir(policy, &snap_dir)
                .map_err(|e| oka_store::StoreError::Conflict(e.to_string()))?,
        );
        let ts = now_ms();
        let tenant = Arc::new(TenantState {
            ws_id,
            workspace_dir,
            uploads_dir,
            artifacts_dir,
            db_path,
            default_conv_id,
            env,
            vault_cipher,
            memory: Mutex::new(restored_memory),
            assembler: Mutex::new(ContextAssembler::new()),
            compaction_anti_thrash: Mutex::new(CompactionAntiThrash::new(256, 3)),
            worker_slots: Arc::new(Mutex::new(WorkerSlots::new(4))),
            task_to_ticket: Arc::new(Mutex::new(FxHashMap::default())),
            bound_account_id: std::sync::RwLock::new(None),
            task_to_account: Arc::new(Mutex::new(FxHashMap::default())),
            active_agent: std::sync::RwLock::new(active_agent_cfg),
            quota: Mutex::new(QuotaLedger::new(self.default_quota.clone(), ts)),
            active_quota_tasks: Mutex::new((HashSet::new(), HashSet::new())),
            domain: tokio::sync::RwLock::new(domain_view),
            event_seq: Arc::new(AtomicU64::new(last_seq)),
            ring_orderer: Arc::new(Mutex::new(RingPublishOrderer::default())),
            last_active_ms: AtomicI64::new(ts),
        });
        Ok(tenant)
    }

    pub async fn upsert_tenant_provider(
        &self,
        tenant: &TenantState,
        req: UpsertProviderRequest,
    ) -> Result<ModelProviderConfig, String> {
        let id = req.id.trim().to_string();
        if id.is_empty() || id.len() > 64 || id.chars().any(char::is_control) {
            return Err("invalid provider id".into());
        }
        let api = req.api.trim().to_string();
        if api.is_empty() {
            return Err("provider api must not be empty".into());
        }
        let base_url = req.base_url.trim().to_string();
        if !api.eq_ignore_ascii_case("faux") && base_url.is_empty() {
            return Err("baseUrl must not be empty".into());
        }
        let name = if req.name.trim().is_empty() {
            id.clone()
        } else {
            req.name.trim().to_string()
        };
        let new_key = req.api_key.map(|k| k.trim().to_string()).filter(|k| !k.is_empty());

        let (sanitized, routing_after, providers_after, deny_network_after) = {
            let dom = tenant.domain.read().await;
            let has_key = api.eq_ignore_ascii_case("faux")
                || new_key.is_some()
                || dom
                    .provider_keys
                    .get(&id)
                    .is_some_and(|k| !k.trim().is_empty());

            let existing_models = dom
                .providers
                .iter()
                .find(|p| p.id == id)
                .map(|p| p.models.clone())
                .unwrap_or_default();
            let models = if req.models.is_empty() {
                existing_models
            } else {
                req.models
            };
            let entry = ModelProviderConfig {
                id: id.clone(),
                name,
                api: api.clone(),
                base_url,
                has_key,
                enabled: req.enabled,
                models,
            };
            let mut next_providers = dom.providers.clone();
            if let Some(existing) = next_providers.iter_mut().find(|p| p.id == id) {
                *existing = entry.clone();
            } else {
                next_providers.push(entry.clone());
            }
            (
                entry,
                dom.routing.clone(),
                next_providers,
                dom.sandbox.deny_network,
            )
        };

        let cipher = tenant.vault_cipher.clone();
        let providers_db = providers_after.clone();
        let key_to_vault = new_key.clone();
        let pid = id.clone();
        let ts = now_ms();
        self.tenant_tx(tenant, move |tx, _counters, _actions| {
            if let Some(k) = key_to_vault {
                let vault_name = format!("{VAULT_PROVIDER_KEY_PREFIX}{pid}");
                SqliteVault::put(tx, &cipher, &vault_name, k.as_bytes(), ts)?;
            }
            let json_bytes = serde_json::to_vec(&providers_db)
                .map_err(|e| oka_store::StoreError::Encode(e.to_string()))?;
            let blob = encode_raw_envelope(1, &json_bytes)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![META_TENANT_PROVIDERS, blob],
            )?;
            // If this provider ID was previously tombstoned, remove the tombstone now.
            let del_blob: Option<Vec<u8>> = tx
                .query_row(
                    "SELECT value FROM meta WHERE key = ?1",
                    params![META_DELETED_PROVIDERS],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(b) = del_blob {
                if let Ok((_, raw)) = decode_raw_envelope(&b) {
                    if let Ok(mut deleted) = serde_json::from_slice::<Vec<String>>(&raw) {
                        let before = deleted.len();
                        deleted.retain(|d| d != &pid);
                        if deleted.len() != before {
                            let d_bytes = serde_json::to_vec(&deleted)
                                .map_err(|e| oka_store::StoreError::Encode(e.to_string()))?;
                            let d_blob = encode_raw_envelope(1, &d_bytes)?;
                            tx.execute(
                                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                                params![META_DELETED_PROVIDERS, d_blob],
                            )?;
                        }
                    }
                }
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;

        {
            let mut dom = tenant.domain.write().await;
            if let Some(ref key) = new_key {
                dom.provider_keys.insert(id.clone(), key.clone());
            }
            dom.providers = providers_after.clone();
        }

        if routing_after.effective_planner().provider_id == id
            || routing_after.effective_executor().provider_id == id
        {
            let agent_cfg = build_agent_config_with_sandbox(
                &routing_after,
                &providers_after,
                deny_network_after,
            );
            tenant.set_active_agent_config(agent_cfg.clone());
            self.sync_agent_to_all_thread_convs(tenant, agent_cfg).await;
        }

        Ok(sanitized)
    }

    pub async fn delete_tenant_provider(
        &self,
        tenant: &TenantState,
        id: &str,
    ) -> Result<bool, String> {
        let (exists, providers_after, routing_after, deny_network_after) = {
            let dom = tenant.domain.read().await;
            let mut next = dom.providers.clone();
            let before = next.len();
            next.retain(|p| p.id != id);
            (
                next.len() < before,
                next,
                dom.routing.clone(),
                dom.sandbox.deny_network,
            )
        };
        if !exists {
            return Ok(false);
        }
        let pid = id.to_string();
        let providers_db = providers_after.clone();
        self.tenant_tx(tenant, move |tx, _counters, _actions| {
            let vault_name = format!("{VAULT_PROVIDER_KEY_PREFIX}{pid}");
            let _ = SqliteVault::delete(tx, &vault_name)?;
            let json_bytes = serde_json::to_vec(&providers_db)
                .map_err(|e| oka_store::StoreError::Encode(e.to_string()))?;
            let blob = encode_raw_envelope(1, &json_bytes)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![META_TENANT_PROVIDERS, blob],
            )?;
            let del_blob: Option<Vec<u8>> = tx
                .query_row(
                    "SELECT value FROM meta WHERE key = ?1",
                    params![META_DELETED_PROVIDERS],
                    |r| r.get(0),
                )
                .optional()?;
            let mut deleted = del_blob
                .and_then(|b| {
                    decode_raw_envelope(&b)
                        .ok()
                        .and_then(|(_, raw)| serde_json::from_slice::<Vec<String>>(&raw).ok())
                })
                .unwrap_or_default();
            if !deleted.iter().any(|d| d == &pid) {
                deleted.push(pid.clone());
                let d_bytes = serde_json::to_vec(&deleted)
                    .map_err(|e| oka_store::StoreError::Encode(e.to_string()))?;
                let d_blob = encode_raw_envelope(1, &d_bytes)?;
                tx.execute(
                    "INSERT INTO meta (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![META_DELETED_PROVIDERS, d_blob],
                )?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;

        {
            let mut dom = tenant.domain.write().await;
            dom.providers = providers_after.clone();
            dom.provider_keys.remove(id);
        }

        if routing_after.effective_planner().provider_id == id
            || routing_after.effective_executor().provider_id == id
        {
            let agent_cfg = build_agent_config_with_sandbox(
                &routing_after,
                &providers_after,
                deny_network_after,
            );
            tenant.set_active_agent_config(agent_cfg.clone());
            self.sync_agent_to_all_thread_convs(tenant, agent_cfg).await;
        }
        Ok(true)
    }

    pub async fn sync_agent_to_all_thread_convs(
        &self,
        tenant: &TenantState,
        agent_cfg: ConversationAgentConfig,
    ) {
        let conv_ids: Vec<ConversationId> = {
            let dom = tenant.domain.read().await;
            let mut ids: Vec<ConversationId> = dom.thread_convs.values().copied().collect();
            if !ids.contains(&tenant.default_conv_id) {
                ids.push(tenant.default_conv_id);
            }
            ids
        };
        for cid in conv_ids {
            let _ = self
                .core
                .update_conversation_agent(tenant.ws_id, cid, agent_cfg.clone())
                .await;
        }
    }

    pub async fn ensure_thread_conversation(
        &self,
        tenant: &TenantState,
        thread_id: &str,
    ) -> Result<ConversationId, String> {
        if let Some(cid) = tenant.domain.read().await.thread_convs.get(thread_id).copied() {
            return Ok(cid);
        }
        let agent_cfg = tenant.governor_agent_config();
        let cid = self
            .core
            .ensure_conversation(tenant.ws_id, agent_cfg)
            .await
            .map_err(|e| e.to_string())?;
        let tid = thread_id.to_string();
        self.tenant_tx(tenant, move |tx, _, _| {
            tx.execute(
                "UPDATE chat_threads SET conversation_id = ?1 WHERE id = ?2",
                params![cid.0 as i64, tid],
            )?;
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())?;
        tenant
            .domain
            .write()
            .await
            .thread_convs
            .insert(thread_id.to_string(), cid);
        Ok(cid)
    }

    pub async fn sweep_stale_uploads(&self, tenant: &TenantState, now_ms: i64) -> usize {
        let cutoff = now_ms - crate::workspace_db::STALE_UPLOAD_TTL_MS;
        let removed = self
            .tenant_tx(tenant, move |tx, _, _| {
                crate::workspace_db::cleanup_stale_uploads(tx, cutoff)
            })
            .await
            .unwrap_or_default();
        if removed.is_empty() {
            return 0;
        }
        for id in &removed {
            let _ = std::fs::remove_file(tenant.upload_file_path(id));
        }
        let mut dom = tenant.domain.write().await;
        dom.uploads.retain(|u| !removed.iter().any(|r| r == &u.id));
        removed.len()
    }

    pub async fn persist_tenant_routing(
        &self,
        tenant: &TenantState,
        cfg: &ModelRoutingConfig,
    ) -> Result<(), oka_store::StoreError> {
        let cfg_clone = cfg.clone();
        self.tenant_tx(tenant, move |tx, _counters, _actions| {
            let json_bytes = serde_json::to_vec(&cfg_clone)
                .map_err(|e| oka_store::StoreError::Encode(e.to_string()))?;
            let blob = encode_raw_envelope(1, &json_bytes)?;
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![META_TENANT_ROUTING, blob],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn tenant_count(&self) -> usize {
        self.tenants
            .read()
            .expect("tenants lock")
            .values()
            .filter(|cell| cell.get().is_some())
            .count()
    }

    pub async fn loaded_tenants(&self) -> Vec<Arc<TenantState>> {
        self.tenants
            .read()
            .expect("tenants lock")
            .values()
            .filter_map(|cell| cell.get().cloned())
            .collect()
    }

    /// Evicts idle tenant states and triggers `CoreShardPool::flush_and_evict_idle`.
    pub async fn evict_idle_tenants(&self, now_ms: i64, idle_ttl_ms: i64) -> usize {
        let mut evicted = 0usize;
        {
            let mut w = self.tenants.write().expect("tenants lock");
            let stale: Vec<WorkspaceId> = w
                .iter()
                .filter_map(|(&k, cell)| {
                    let t = cell.get()?;
                    let last = t.last_active_ms.load(Ordering::Relaxed);
                    let active = t.quota.lock().expect("quota lock").active_tasks();
                    if active == 0 && now_ms.saturating_sub(last) >= idle_ttl_ms {
                        Some(k)
                    } else {
                        None
                    }
                })
                .collect();
            for id in stale {
                w.remove(&id);
                evicted += 1;
            }
        }
        let _ = self.core.flush_and_evict_idle().await;
        evicted
    }

    /// Executes a synchronous closure inside the tenant's single `{ws_id}.sqlite`
    /// transaction (sharing `Transaction` + `DbCounters` + `EngineAction` dispatch with `oka-durable`).
    pub async fn tenant_tx<F, R>(&self, tenant: &TenantState, f: F) -> Result<R, oka_store::StoreError>
    where
        F: FnOnce(
                &rusqlite::Transaction<'_>,
                &mut DbCounters,
                &mut smallvec::SmallVec<[oka_durable::EngineAction; 16]>,
            ) -> Result<R, oka_store::StoreError>
            + Send
            + 'static,
        R: Send + 'static,
    {
        self.core.run_in_tx(tenant.ws_id, f).await
    }

    /// Blocking variant of `tenant_tx` retained for verified synchronous callers in `alwayson.rs`.
    pub fn tenant_tx_blocking<F, R>(
        &self,
        tenant: &TenantState,
        f: F,
    ) -> Result<R, oka_store::StoreError>
    where
        F: FnOnce(
                &rusqlite::Transaction<'_>,
                &mut DbCounters,
                &mut smallvec::SmallVec<[oka_durable::EngineAction; 16]>,
            ) -> Result<R, oka_store::StoreError>
            + Send
            + 'static,
        R: Send + 'static,
    {
        self.core.run_in_tx_blocking(tenant.ws_id, f)
    }

    /// Encodes a `ServerEvent` once, appends raw UTF-8 JSON to `event_log` inside
    /// `{ws_id}.sqlite` with monotonic `seq`, and publishes a pre-encoded SSE `Bytes` frame to `EventRing`.
    pub async fn publish_event(&self, tenant: &TenantState, event: &ServerEvent) -> u64 {
        let payload = serde_json::to_vec(event).unwrap_or_default();
        let ts = now_ms();
        let payload_db = payload.clone();
        let ring = self.hub.get_or_create(tenant.ws_id);
        let ring_tx = Arc::clone(&ring);
        let event_seq = Arc::clone(&tenant.event_seq);
        let orderer_tx = Arc::clone(&tenant.ring_orderer);
        let allocated_seq = Arc::new(AtomicU64::new(0));
        let allocated_seq_tx = Arc::clone(&allocated_seq);
        let cancelled = Arc::new(AtomicBool::new(false));
        let cancelled_tx = Arc::clone(&cancelled);

        let guard = RingPublishGuard {
            orderer: Arc::clone(&tenant.ring_orderer),
            ring,
            allocated_seq: Arc::clone(&allocated_seq),
            cancelled,
            finished: false,
        };

        let tx_res = self
            .tenant_tx(tenant, move |tx, _counters, _actions| {
                // Allocate strictly monotonic `seq` on the shard thread after any
                // preceding StreamDelta frames in this batch have updated `ring.latest_seq()`.
                let ring_latest = ring_tx.latest_seq();
                let mut cur = event_seq.load(Ordering::Acquire);
                let seq = loop {
                    let next = cur.max(ring_latest) + 1;
                    match event_seq.compare_exchange_weak(
                        cur,
                        next,
                        Ordering::AcqRel,
                        Ordering::Acquire,
                    ) {
                        Ok(_) => break next,
                        Err(actual) => cur = actual,
                    }
                };
                append_event_log(tx, Seq(seq), "oka", &payload_db, ts)?;
                if !cancelled_tx.load(Ordering::Acquire) {
                    orderer_tx
                        .lock()
                        .expect("ring publish orderer lock")
                        .register(seq);
                    allocated_seq_tx.store(seq, Ordering::Release);
                }
                Ok(seq)
            })
            .await;

        match tx_res {
            Ok(seq) => {
                guard.complete(seq, &payload);
                seq
            }
            Err(_) => {
                guard.cancel();
                allocated_seq.load(Ordering::Acquire)
            }
        }
    }
}
