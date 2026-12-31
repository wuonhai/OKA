use std::{
    future::Future,
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex},
};

use oka_protocol::{
    AccountQuotaView, AccountRole, AccountView, CreateAccountRequest, UpdateAccountRequest,
};
use rand::RngCore;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

use crate::host_pool::short_id;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub const PASSWORD_HASH_ROUNDS: u32 = 16_384;
pub const DEFAULT_SESSION_TTL_MS: i64 = 7 * 24 * 3600 * 1000;

#[derive(Debug, thiserror::Error)]
pub enum AccountError {
    #[error("invalid username or password")]
    InvalidCredentials,
    #[error("account is disabled")]
    AccountDisabled,
    #[error("username already exists")]
    DuplicateUsername,
    #[error("workspaceId is already assigned to another account")]
    WorkspaceConflict,
    #[error("account not found")]
    NotFound,
    #[error("{message}")]
    Forbidden {
        code: &'static str,
        message: String,
    },
    #[error("{0}")]
    Validation(String),
    #[error("account token quota exceeded")]
    QuotaExceeded(AccountQuotaView),
    #[error("account backend error: {0}")]
    Backend(String),
}

impl AccountError {
    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::Forbidden {
            code,
            message: message.into(),
        }
    }
}

/// High-iteration salted keyed-BLAKE3 password hash (`b3v1$<rounds>$<salt_hex>$<digest_hex>`).
pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut salt);
    let digest = derive_password_digest(&salt, password, PASSWORD_HASH_ROUNDS);
    format!(
        "b3v1${PASSWORD_HASH_ROUNDS}${}${}",
        hex_encode(&salt),
        hex_encode(&digest)
    )
}

/// Constant-time password verification enforcing >= 10,000 keyed-BLAKE3 rounds.
pub fn verify_password(password: &str, stored: &str) -> bool {
    let mut parts = stored.split('$');
    let Some("b3v1") = parts.next() else {
        return false;
    };
    let Some(rounds_str) = parts.next() else {
        return false;
    };
    let Some(salt_hex) = parts.next() else {
        return false;
    };
    let Some(digest_hex) = parts.next() else {
        return false;
    };
    if parts.next().is_some() {
        return false;
    }
    let Ok(rounds) = rounds_str.parse::<u32>() else {
        return false;
    };
    if !(10_000..=1_000_000).contains(&rounds) {
        return false;
    }
    let Some(salt_vec) = hex_decode(salt_hex) else {
        return false;
    };
    let Some(expected_vec) = hex_decode(digest_hex) else {
        return false;
    };
    if salt_vec.len() != 16 || expected_vec.len() != 32 {
        return false;
    }
    let mut salt = [0u8; 16];
    salt.copy_from_slice(&salt_vec);
    let actual = derive_password_digest(&salt, password, rounds);
    constant_time_eq(&actual, &expected_vec)
}

fn derive_password_digest(salt: &[u8; 16], password: &str, rounds: u32) -> [u8; 32] {
    let mut key_hasher = blake3::Hasher::new();
    key_hasher.update(b"oka-pw-v1:");
    key_hasher.update(salt);
    let key: [u8; 32] = *key_hasher.finalize().as_bytes();

    let mut digest: [u8; 32] = *blake3::keyed_hash(&key, password.as_bytes()).as_bytes();
    for round in 1..rounds {
        let mut h = blake3::Hasher::new_keyed(&key);
        h.update(&digest);
        h.update(&round.to_le_bytes());
        digest = *h.finalize().as_bytes();
    }
    digest
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTokenClaims {
    pub jti: String,
    pub account_id: String,
    pub username: String,
    pub role: AccountRole,
    pub workspace_id: String,
    pub expires_at_ms: i64,
}

/// Keyed-BLAKE3 session token signer (`oka_s1.<hex_payload>.<hex_mac>`).
#[derive(Clone)]
pub struct SessionTokenSigner {
    key: [u8; 32],
}

impl SessionTokenSigner {
    pub fn from_master_secret(secret: &[u8]) -> Self {
        let key = blake3::derive_key("oka-session-token-v1", secret);
        Self { key }
    }

    pub fn sign(&self, claims: &SessionTokenClaims) -> String {
        let payload = serde_json::to_vec(claims).unwrap_or_default();
        let mac = blake3::keyed_hash(&self.key, &payload);
        format!("oka_s1.{}.{}", hex_encode(&payload), hex_encode(mac.as_bytes()))
    }

    pub fn verify(&self, token: &str, now_ms: i64) -> Option<SessionTokenClaims> {
        let rest = token.strip_prefix("oka_s1.")?;
        let (payload_hex, sig_hex) = rest.split_once('.')?;
        let payload = hex_decode(payload_hex)?;
        let sig = hex_decode(sig_hex)?;
        if sig.len() != 32 {
            return None;
        }
        let expected = blake3::keyed_hash(&self.key, &payload);
        if !constant_time_eq(expected.as_bytes(), &sig) {
            return None;
        }
        let claims: SessionTokenClaims = serde_json::from_slice(&payload).ok()?;
        if now_ms >= claims.expires_at_ms {
            return None;
        }
        Some(claims)
    }
}

pub fn compute_quota_view(
    token_limit: Option<u64>,
    token_used: u64,
    unlimited: bool,
) -> AccountQuotaView {
    if unlimited {
        AccountQuotaView {
            token_limit: None,
            token_used,
            token_remaining: None,
            unlimited: true,
        }
    } else {
        let limit = token_limit.unwrap_or(0);
        AccountQuotaView {
            token_limit: Some(limit),
            token_used,
            token_remaining: Some(limit.saturating_sub(token_used)),
            unlimited: false,
        }
    }
}

pub fn validate_token_limit(limit: u64) -> Result<i64, AccountError> {
    i64::try_from(limit).map_err(|_| {
        AccountError::Validation("tokenLimit must be <= 9223372036854775807".into())
    })
}

pub fn normalize_create_quota(
    req: &CreateAccountRequest,
    role: AccountRole,
) -> Result<(Option<u64>, bool), AccountError> {
    if let Some(true) = req.unlimited {
        return Ok((None, true));
    }
    if let Some(limit) = req.token_limit {
        let _ = validate_token_limit(limit)?;
        return Ok((Some(limit), false));
    }
    if let Some(false) = req.unlimited {
        return Ok((Some(0), false));
    }
    match role {
        AccountRole::Owner | AccountRole::Admin | AccountRole::User => Ok((None, true)),
    }
}

pub fn normalize_workspace_hex(raw: Option<&str>) -> Result<String, AccountError> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => {
            let cleaned = s.replace('-', "");
            if cleaned.is_empty()
                || cleaned.len() > 32
                || !cleaned.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return Err(AccountError::Validation(
                    "workspaceId must be a valid 32-hex UUID".into(),
                ));
            }
            let val = u128::from_str_radix(&cleaned, 16).map_err(|_| {
                AccountError::Validation("workspaceId must be a valid 32-hex UUID".into())
            })?;
            if val == 0 {
                return Err(AccountError::Validation(
                    "workspaceId must not be all zeros".into(),
                ));
            }
            Ok(format!("{val:032x}"))
        }
        None => Ok(oka_store::WorkspaceId::new_v7().to_string()),
    }
}

pub fn validate_username(username: &str) -> Result<String, AccountError> {
    let trimmed = username.trim();
    if trimmed.is_empty() || trimmed.len() > 64 {
        return Err(AccountError::Validation(
            "username must be 1..=64 non-empty characters".into(),
        ));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(AccountError::Validation(
            "username must not contain control characters".into(),
        ));
    }
    Ok(trimmed.to_string())
}

pub fn validate_password(password: &str) -> Result<(), AccountError> {
    if password.is_empty() || password.len() > 512 {
        return Err(AccountError::Validation(
            "password must be 1..=512 bytes".into(),
        ));
    }
    Ok(())
}

// ============================================================================
// RBAC Policy Enforcement Helpers (`owner` > `admin` > `user`)
// ============================================================================

pub fn authorize_list_accounts(
    actor_role: AccountRole,
    accounts: Vec<AccountView>,
) -> Result<Vec<AccountView>, AccountError> {
    match actor_role {
        AccountRole::Owner => Ok(accounts),
        AccountRole::Admin => Ok(accounts
            .into_iter()
            .filter(|a| a.role == AccountRole::User)
            .collect()),
        AccountRole::User => Err(AccountError::forbidden(
            "FORBIDDEN",
            "user role cannot list accounts",
        )),
    }
}

pub fn authorize_create_account(
    actor_role: AccountRole,
    requested_role: AccountRole,
) -> Result<(), AccountError> {
    match actor_role {
        AccountRole::User => Err(AccountError::forbidden(
            "FORBIDDEN",
            "user role cannot create accounts",
        )),
        AccountRole::Admin => {
            if requested_role != AccountRole::User {
                return Err(AccountError::forbidden(
                    "ROLE_ESCALATION_FORBIDDEN",
                    "admin can only create user accounts",
                ));
            }
            Ok(())
        }
        AccountRole::Owner => {
            if requested_role == AccountRole::Owner {
                return Err(AccountError::forbidden(
                    "OWNER_PRESET_ONLY",
                    "owner role is preset-only via configuration",
                ));
            }
            Ok(())
        }
    }
}

pub fn authorize_target_account_mutation(
    actor_role: AccountRole,
    actor_account_id: Option<&str>,
    target: &AccountView,
    requested_new_role: Option<AccountRole>,
) -> Result<(), AccountError> {
    if actor_role == AccountRole::User {
        return Err(AccountError::forbidden(
            "FORBIDDEN",
            "user role cannot manage accounts",
        ));
    }
    if target.role == AccountRole::Owner {
        return Err(AccountError::forbidden(
            "OWNER_PROTECTED",
            "preset owner account cannot be modified or deleted via user management",
        ));
    }
    if actor_account_id == Some(target.id.as_str()) {
        return Err(AccountError::forbidden(
            "SELF_MUTATION_FORBIDDEN",
            "cannot modify or delete your own account through admin user management",
        ));
    }
    match actor_role {
        AccountRole::Admin => {
            if target.role != AccountRole::User {
                return Err(AccountError::forbidden(
                    "FORBIDDEN",
                    "admin can only manage user accounts",
                ));
            }
            if matches!(
                requested_new_role,
                Some(AccountRole::Admin | AccountRole::Owner)
            ) {
                return Err(AccountError::forbidden(
                    "ROLE_ESCALATION_FORBIDDEN",
                    "admin cannot escalate account role",
                ));
            }
            Ok(())
        }
        AccountRole::Owner => {
            if matches!(requested_new_role, Some(AccountRole::Owner)) {
                return Err(AccountError::forbidden(
                    "OWNER_PRESET_ONLY",
                    "owner role is preset-only via configuration",
                ));
            }
            Ok(())
        }
        AccountRole::User => unreachable!(),
    }
}

// ============================================================================
// Dual-Backend AccountStore Trait (SQLite default + Pure-Rust PostgreSQL)
// ============================================================================

pub trait AccountStore: Send + Sync {
    fn backend_name(&self) -> &'static str;

    fn sync_preset_owner(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>>;

    fn authenticate(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>>;

    fn create_session(
        &self,
        jti: &str,
        account_id: &str,
        expires_at_ms: i64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>>;

    fn validate_session(
        &self,
        jti: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<Option<(AccountView, i64)>, AccountError>>;

    fn revoke_session(&self, jti: &str, now_ms: i64) -> BoxFuture<'_, Result<bool, AccountError>>;

    fn revoke_account_sessions(
        &self,
        account_id: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>>;

    fn get_account(&self, id: &str) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>>;

    fn get_account_by_username(
        &self,
        username: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>>;

    fn get_account_by_workspace(
        &self,
        workspace_id: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>>;

    fn list_accounts(&self) -> BoxFuture<'_, Result<Vec<AccountView>, AccountError>>;

    fn create_account(
        &self,
        req: CreateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>>;

    fn update_account(
        &self,
        id: &str,
        req: UpdateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>>;

    fn reset_password(
        &self,
        id: &str,
        new_password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>>;

    fn delete_account(&self, id: &str) -> BoxFuture<'_, Result<bool, AccountError>>;

    fn check_quota(&self, account_id: &str) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>>;

    fn record_token_usage(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>>;

    fn try_consume_tokens(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>>;
}

pub async fn open_account_store(
    data_dir: &Path,
    account_db_url: Option<&str>,
) -> Result<Arc<dyn AccountStore>, AccountError> {
    if let Some(raw_url) = account_db_url.map(str::trim).filter(|s| !s.is_empty()) {
        let lower = raw_url.to_ascii_lowercase();
        if lower.starts_with("postgres://") || lower.starts_with("postgresql://") {
            let pg = PostgresAccountStore::connect(raw_url).await?;
            return Ok(Arc::new(pg));
        }
        if let Some(path) = raw_url.strip_prefix("sqlite://") {
            let store = SqliteAccountStore::open(Path::new(path))?;
            return Ok(Arc::new(store));
        }
        if !raw_url.contains("://") {
            let store = SqliteAccountStore::open(Path::new(raw_url))?;
            return Ok(Arc::new(store));
        }
        return Err(AccountError::Validation(format!(
            "unsupported account_db_url scheme in `{}` (expected postgres://, postgresql://, or sqlite path)",
            raw_url.split("://").next().unwrap_or("")
        )));
    }
    let path = data_dir.join("accounts.sqlite");
    let store = SqliteAccountStore::open(&path)?;
    Ok(Arc::new(store))
}

// ============================================================================
// SQLite Backend (`{data_dir}/accounts.sqlite`)
// ============================================================================

pub struct SqliteAccountStore {
    conn: Arc<Mutex<Connection>>,
}

const SQLITE_ACCOUNTS_DDL: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'user')),
    enabled       INTEGER NOT NULL DEFAULT 1,
    workspace_id  TEXT NOT NULL,
    token_limit   INTEGER,
    token_used    INTEGER NOT NULL DEFAULT 0,
    unlimited     INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL,
    last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS account_sessions (
    jti           TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at_ms INTEGER NOT NULL,
    revoked       INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    revoked_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_account_sessions_expires ON account_sessions(expires_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_workspace ON accounts(workspace_id);
"#;

impl SqliteAccountStore {
    pub fn open(path: &Path) -> Result<Self, AccountError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
            }
        }
        let conn = Connection::open(path).map_err(|e| AccountError::Backend(e.to_string()))?;
        conn.execute_batch(SQLITE_ACCOUNTS_DDL)
            .map_err(|e| AccountError::Backend(e.to_string()))?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn open_memory() -> Result<Self, AccountError> {
        let conn =
            Connection::open_in_memory().map_err(|e| AccountError::Backend(e.to_string()))?;
        conn.execute_batch(SQLITE_ACCOUNTS_DDL)
            .map_err(|e| AccountError::Backend(e.to_string()))?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    async fn run<F, R>(&self, f: F) -> Result<R, AccountError>
    where
        F: FnOnce(&mut Connection) -> Result<R, AccountError> + Send + 'static,
        R: Send + 'static,
    {
        let conn_arc = Arc::clone(&self.conn);
        tokio::task::spawn_blocking(move || {
            let mut guard = conn_arc
                .lock()
                .map_err(|_| AccountError::Backend("sqlite account store mutex poisoned".into()))?;
            f(&mut guard)
        })
        .await
        .map_err(|e| AccountError::Backend(e.to_string()))?
    }
}

fn sqlite_row_to_account(row: &rusqlite::Row<'_>) -> rusqlite::Result<AccountView> {
    let role_str: String = row.get(2)?;
    let role = AccountRole::parse(&role_str).unwrap_or(AccountRole::User);
    let enabled: i64 = row.get(3)?;
    let workspace_id: String = row.get(4)?;
    let token_limit: Option<i64> = row.get(5)?;
    let token_used: i64 = row.get(6)?;
    let unlimited: i64 = row.get(7)?;
    let created_at: i64 = row.get(8)?;
    let updated_at: i64 = row.get(9)?;
    let last_login_at: Option<i64> = row.get(10)?;
    Ok(AccountView {
        id: row.get(0)?,
        username: row.get(1)?,
        role,
        enabled: enabled != 0,
        workspace_id,
        quota: compute_quota_view(
            token_limit.map(|v| v.max(0) as u64),
            token_used.max(0) as u64,
            unlimited != 0,
        ),
        created_at,
        updated_at,
        last_login_at,
    })
}

fn sqlite_get_account(conn: &Connection, id: &str) -> Result<Option<AccountView>, AccountError> {
    conn.query_row(
        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
         FROM accounts WHERE id = ?1",
        params![id],
        sqlite_row_to_account,
    )
    .optional()
    .map_err(|e| AccountError::Backend(e.to_string()))
}

impl AccountStore for SqliteAccountStore {
    fn backend_name(&self) -> &'static str {
        "sqlite"
    }

    fn sync_preset_owner(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let username = username.to_string();
        let password = password.to_string();
        Box::pin(async move {
            let username = validate_username(&username)?;
            validate_password(&password)?;
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let existing: Option<(String, String, String, i64, i64)> = tx
                    .query_row(
                        "SELECT id, password_hash, role, enabled, unlimited FROM accounts WHERE username = ?1",
                        params![username],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;

                let id = if let Some((id, existing_hash, role, enabled, unlimited)) = existing {
                    let needs_pw = !verify_password(&password, &existing_hash);
                    let needs_meta = role != "owner" || enabled == 0 || unlimited == 0;
                    if needs_pw {
                        let new_hash = hash_password(&password);
                        tx.execute(
                            "UPDATE accounts SET password_hash = ?1, role = 'owner', enabled = 1, unlimited = 1, token_limit = NULL, updated_at = ?2 WHERE id = ?3",
                            params![new_hash, now_ms, id],
                        )
                        .map_err(|e| AccountError::Backend(e.to_string()))?;
                    } else if needs_meta {
                        tx.execute(
                            "UPDATE accounts SET role = 'owner', enabled = 1, unlimited = 1, token_limit = NULL, updated_at = ?1 WHERE id = ?2",
                            params![now_ms, id],
                        )
                        .map_err(|e| AccountError::Backend(e.to_string()))?;
                    }
                    id
                } else {
                    let id = short_id("acc");
                    let ws = oka_store::WorkspaceId::new_v7().to_string();
                    let pw_hash = hash_password(&password);
                    tx.execute(
                        "INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at)
                         VALUES (?1, ?2, ?3, 'owner', 1, ?4, NULL, 0, 1, ?5, ?5)",
                        params![id, username, pw_hash, ws, now_ms],
                    )
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                    id
                };
                // Disable any stale preset owner accounts left over from an owner username rotation.
                tx.execute(
                    "UPDATE account_sessions SET revoked = 1, revoked_at = ?1
                     WHERE revoked = 0 AND account_id IN (SELECT id FROM accounts WHERE role = 'owner' AND id != ?2)",
                    params![now_ms, id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.execute(
                    "UPDATE accounts SET enabled = 0, updated_at = ?1 WHERE role = 'owner' AND id != ?2 AND enabled = 1",
                    params![now_ms, id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                sqlite_get_account(conn, &id)?.ok_or(AccountError::NotFound)
            })
            .await
        })
    }

    fn authenticate(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let username = username.trim().to_string();
        let password = password.to_string();
        Box::pin(async move {
            if username.is_empty() || password.is_empty() {
                return Err(AccountError::InvalidCredentials);
            }
            self.run(move |conn| {
                let row: Option<(String, String, i64)> = conn
                    .query_row(
                        "SELECT id, password_hash, enabled FROM accounts WHERE username = ?1",
                        params![username],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let Some((id, pw_hash, enabled)) = row else {
                    return Err(AccountError::InvalidCredentials);
                };
                if !verify_password(&password, &pw_hash) {
                    return Err(AccountError::InvalidCredentials);
                }
                if enabled == 0 {
                    return Err(AccountError::AccountDisabled);
                }
                conn.execute(
                    "UPDATE accounts SET last_login_at = ?1 WHERE id = ?2",
                    params![now_ms, id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                sqlite_get_account(conn, &id)?.ok_or(AccountError::NotFound)
            })
            .await
        })
    }

    fn create_session(
        &self,
        jti: &str,
        account_id: &str,
        expires_at_ms: i64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let jti = jti.to_string();
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                conn.execute(
                    "INSERT INTO account_sessions (jti, account_id, expires_at_ms, revoked, created_at)
                     VALUES (?1, ?2, ?3, 0, ?4)",
                    params![jti, account_id, expires_at_ms, now_ms],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                Ok(())
            })
            .await
        })
    }

    fn validate_session(
        &self,
        jti: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<Option<(AccountView, i64)>, AccountError>> {
        let jti = jti.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let row: Option<(String, i64, i64)> = conn
                    .query_row(
                        "SELECT account_id, expires_at_ms, revoked FROM account_sessions WHERE jti = ?1",
                        params![jti],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let Some((account_id, expires_at_ms, revoked)) = row else {
                    return Ok(None);
                };
                if revoked != 0 || now_ms >= expires_at_ms {
                    return Ok(None);
                }
                let Some(acc) = sqlite_get_account(conn, &account_id)? else {
                    return Ok(None);
                };
                if !acc.enabled {
                    return Ok(None);
                }
                Ok(Some((acc, expires_at_ms)))
            })
            .await
        })
    }

    fn revoke_session(&self, jti: &str, now_ms: i64) -> BoxFuture<'_, Result<bool, AccountError>> {
        let jti = jti.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let n = conn
                    .execute(
                        "UPDATE account_sessions SET revoked = 1, revoked_at = ?1 WHERE jti = ?2 AND revoked = 0",
                        params![now_ms, jti],
                    )
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                Ok(n > 0)
            })
            .await
        })
    }

    fn revoke_account_sessions(
        &self,
        account_id: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                conn.execute(
                    "UPDATE account_sessions SET revoked = 1, revoked_at = ?1 WHERE account_id = ?2 AND revoked = 0",
                    params![now_ms, account_id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                Ok(())
            })
            .await
        })
    }

    fn get_account(&self, id: &str) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let id = id.to_string();
        Box::pin(async move { self.run(move |conn| sqlite_get_account(conn, &id)).await })
    }

    fn get_account_by_username(
        &self,
        username: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let username = username.trim().to_string();
        Box::pin(async move {
            self.run(move |conn| {
                conn.query_row(
                    "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                     FROM accounts WHERE username = ?1",
                    params![username],
                    sqlite_row_to_account,
                )
                .optional()
                .map_err(|e| AccountError::Backend(e.to_string()))
            })
            .await
        })
    }

    fn get_account_by_workspace(
        &self,
        workspace_id: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let ws = workspace_id.trim().to_string();
        Box::pin(async move {
            self.run(move |conn| {
                conn.query_row(
                    "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                     FROM accounts WHERE workspace_id = ?1",
                    params![ws],
                    sqlite_row_to_account,
                )
                .optional()
                .map_err(|e| AccountError::Backend(e.to_string()))
            })
            .await
        })
    }

    fn list_accounts(&self) -> BoxFuture<'_, Result<Vec<AccountView>, AccountError>> {
        Box::pin(async move {
            self.run(move |conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                         FROM accounts ORDER BY created_at ASC, id ASC",
                    )
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let rows = stmt
                    .query_map([], sqlite_row_to_account)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let mut out = Vec::new();
                for r in rows {
                    out.push(r.map_err(|e| AccountError::Backend(e.to_string()))?);
                }
                Ok(out)
            })
            .await
        })
    }

    fn create_account(
        &self,
        req: CreateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        Box::pin(async move {
            let username = validate_username(&req.username)?;
            validate_password(&req.password)?;
            let role = req.role.unwrap_or(AccountRole::User);
            let enabled = req.enabled.unwrap_or(true);
            let ws = normalize_workspace_hex(req.workspace_id.as_deref())?;
            let (token_limit, unlimited) = normalize_create_quota(&req, role)?;
            let limit_i64 = token_limit.map(validate_token_limit).transpose()?;
            let pw_hash = hash_password(&req.password);
            let id = short_id("acc");
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let dup_user: Option<String> = tx
                    .query_row(
                        "SELECT id FROM accounts WHERE username = ?1",
                        params![username],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                if dup_user.is_some() {
                    return Err(AccountError::DuplicateUsername);
                }
                let dup_ws: Option<String> = tx
                    .query_row(
                        "SELECT id FROM accounts WHERE workspace_id = ?1",
                        params![ws],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                if dup_ws.is_some() {
                    return Err(AccountError::WorkspaceConflict);
                }
                tx.execute(
                    "INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8, ?9, ?9)",
                    params![
                        id,
                        username,
                        pw_hash,
                        role.as_str(),
                        i64::from(enabled),
                        ws,
                        limit_i64,
                        i64::from(unlimited),
                        now_ms
                    ],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                sqlite_get_account(conn, &id)?.ok_or(AccountError::NotFound)
            })
            .await
        })
    }

    fn update_account(
        &self,
        id: &str,
        req: UpdateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let id = id.to_string();
        Box::pin(async move {
            if let Some(lim) = req.token_limit {
                let _ = validate_token_limit(lim)?;
            }
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let existing = tx
                    .query_row(
                        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                         FROM accounts WHERE id = ?1",
                        params![id],
                        sqlite_row_to_account,
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?
                    .ok_or(AccountError::NotFound)?;

                let new_enabled = req.enabled.unwrap_or(existing.enabled);
                let new_role = req.role.unwrap_or(existing.role);
                let (new_limit, new_unlimited) = match (req.unlimited, req.token_limit) {
                    (Some(true), _) => (None, true),
                    (Some(false), Some(lim)) => (Some(lim), false),
                    (Some(false), None) => (Some(existing.quota.token_limit.unwrap_or(0)), false),
                    (None, Some(lim)) => (Some(lim), false),
                    (None, None) => (existing.quota.token_limit, existing.quota.unlimited),
                };
                let new_limit_i64 = new_limit.map(validate_token_limit).transpose()?;

                tx.execute(
                    "UPDATE accounts SET enabled = ?1, role = ?2, token_limit = ?3, unlimited = ?4, updated_at = ?5 WHERE id = ?6",
                    params![
                        i64::from(new_enabled),
                        new_role.as_str(),
                        new_limit_i64,
                        i64::from(new_unlimited),
                        now_ms,
                        id
                    ],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;

                if !new_enabled {
                    tx.execute(
                        "UPDATE account_sessions SET revoked = 1, revoked_at = ?1 WHERE account_id = ?2 AND revoked = 0",
                        params![now_ms, id],
                    )
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                }
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                sqlite_get_account(conn, &id)?.ok_or(AccountError::NotFound)
            })
            .await
        })
    }

    fn reset_password(
        &self,
        id: &str,
        new_password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let id = id.to_string();
        let new_password = new_password.to_string();
        Box::pin(async move {
            validate_password(&new_password)?;
            let pw_hash = hash_password(&new_password);
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let changed = tx
                    .execute(
                        "UPDATE accounts SET password_hash = ?1, updated_at = ?2 WHERE id = ?3",
                        params![pw_hash, now_ms, id],
                    )
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                if changed == 0 {
                    return Err(AccountError::NotFound);
                }
                tx.execute(
                    "UPDATE account_sessions SET revoked = 1, revoked_at = ?1 WHERE account_id = ?2 AND revoked = 0",
                    params![now_ms, id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                Ok(())
            })
            .await
        })
    }

    fn delete_account(&self, id: &str) -> BoxFuture<'_, Result<bool, AccountError>> {
        let id = id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let n = conn
                    .execute("DELETE FROM accounts WHERE id = ?1", params![id])
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                Ok(n > 0)
            })
            .await
        })
    }

    fn check_quota(&self, account_id: &str) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let acc = sqlite_get_account(conn, &account_id)?.ok_or(AccountError::NotFound)?;
                if !acc.enabled {
                    return Err(AccountError::AccountDisabled);
                }
                if !acc.quota.unlimited && acc.quota.token_remaining == Some(0) {
                    return Err(AccountError::QuotaExceeded(acc.quota));
                }
                Ok(acc.quota)
            })
            .await
        })
    }

    fn record_token_usage(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let cur_used: i64 = tx
                    .query_row(
                        "SELECT token_used FROM accounts WHERE id = ?1",
                        params![account_id],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?
                    .ok_or(AccountError::NotFound)?;
                let new_used = (cur_used.max(0) as u64)
                    .saturating_add(tokens)
                    .min(i64::MAX as u64) as i64;
                tx.execute(
                    "UPDATE accounts SET token_used = ?1, updated_at = ?2 WHERE id = ?3",
                    params![new_used, now_ms, account_id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let acc = sqlite_get_account(conn, &account_id)?.ok_or(AccountError::NotFound)?;
                Ok(acc.quota)
            })
            .await
        })
    }

    fn try_consume_tokens(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run(move |conn| {
                let tx = conn
                    .transaction_with_behavior(TransactionBehavior::Immediate)
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let acc = tx
                    .query_row(
                        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                         FROM accounts WHERE id = ?1",
                        params![account_id],
                        sqlite_row_to_account,
                    )
                    .optional()
                    .map_err(|e| AccountError::Backend(e.to_string()))?
                    .ok_or(AccountError::NotFound)?;
                if !acc.enabled {
                    return Err(AccountError::AccountDisabled);
                }
                if !acc.quota.unlimited {
                    let limit = acc.quota.token_limit.unwrap_or(0);
                    if acc.quota.token_used.saturating_add(tokens) > limit {
                        return Err(AccountError::QuotaExceeded(acc.quota));
                    }
                }
                let new_used = acc
                    .quota
                    .token_used
                    .saturating_add(tokens)
                    .min(i64::MAX as u64) as i64;
                tx.execute(
                    "UPDATE accounts SET token_used = ?1, updated_at = ?2 WHERE id = ?3",
                    params![new_used, now_ms, account_id],
                )
                .map_err(|e| AccountError::Backend(e.to_string()))?;
                tx.commit()
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                let updated = sqlite_get_account(conn, &account_id)?.ok_or(AccountError::NotFound)?;
                Ok(updated.quota)
            })
            .await
        })
    }
}

// ============================================================================
// Pure-Rust PostgreSQL Backend (`tokio-postgres` + `tokio-postgres-rustls`)
// ============================================================================

pub struct PostgresAccountStore {
    url: String,
    client: tokio::sync::RwLock<Arc<tokio_postgres::Client>>,
    reconnect_lock: tokio::sync::Mutex<()>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PgTlsMode {
    Disable,
    Rustls,
}

pub fn parse_pg_tls_mode(url: &str) -> Result<PgTlsMode, AccountError> {
    let cfg: tokio_postgres::Config = url
        .parse()
        .map_err(|e| AccountError::Validation(format!("invalid postgres URL: {e}")))?;
    match cfg.get_ssl_mode() {
        tokio_postgres::config::SslMode::Disable => Ok(PgTlsMode::Disable),
        _ => Ok(PgTlsMode::Rustls),
    }
}

const POSTGRES_ACCOUNTS_DDL: &str = r#"
CREATE TABLE IF NOT EXISTS accounts (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    role          TEXT NOT NULL CHECK(role IN ('owner', 'admin', 'user')),
    enabled       BOOLEAN NOT NULL DEFAULT TRUE,
    workspace_id  TEXT NOT NULL,
    token_limit   BIGINT,
    token_used    BIGINT NOT NULL DEFAULT 0,
    unlimited     BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    BIGINT NOT NULL,
    updated_at    BIGINT NOT NULL,
    last_login_at BIGINT
);

CREATE TABLE IF NOT EXISTS account_sessions (
    jti           TEXT PRIMARY KEY,
    account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at_ms BIGINT NOT NULL,
    revoked       BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    BIGINT NOT NULL,
    revoked_at    BIGINT
);
CREATE INDEX IF NOT EXISTS idx_account_sessions_account ON account_sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_account_sessions_expires ON account_sessions(expires_at_ms);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_workspace ON accounts(workspace_id);
"#;

pub fn build_pure_rust_pg_tls() -> Result<tokio_postgres_rustls::MakeRustlsConnect, AccountError> {
    let mut root_store = rustls::RootCertStore::empty();
    root_store.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let tls_cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| AccountError::Backend(format!("rustls protocol config: {e}")))?
        .with_root_certificates(root_store)
        .with_no_client_auth();
    Ok(tokio_postgres_rustls::MakeRustlsConnect::new(tls_cfg))
}

impl PostgresAccountStore {
    async fn connect_raw(url: &str) -> Result<Arc<tokio_postgres::Client>, AccountError> {
        let mode = parse_pg_tls_mode(url)?;
        let client = match mode {
            PgTlsMode::Disable => {
                let (client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls)
                    .await
                    .map_err(|e| AccountError::Backend(format!("postgres connect failed: {e}")))?;
                tokio::spawn(async move {
                    if let Err(e) = connection.await {
                        tracing::error!("postgres account store connection closed: {e}");
                    }
                });
                client
            }
            PgTlsMode::Rustls => {
                let tls = build_pure_rust_pg_tls()?;
                let (client, connection) = tokio_postgres::connect(url, tls)
                    .await
                    .map_err(|e| {
                        AccountError::Backend(format!("postgres TLS connect failed: {e}"))
                    })?;
                tokio::spawn(async move {
                    if let Err(e) = connection.await {
                        tracing::error!("postgres account store connection closed: {e}");
                    }
                });
                client
            }
        };
        Ok(Arc::new(client))
    }

    pub async fn connect(url: &str) -> Result<Self, AccountError> {
        let client = Self::connect_raw(url).await?;
        client
            .batch_execute(POSTGRES_ACCOUNTS_DDL)
            .await
            .map_err(|e| AccountError::Backend(format!("postgres schema migration failed: {e}")))?;

        Ok(Self {
            url: url.to_string(),
            client: tokio::sync::RwLock::new(client),
            reconnect_lock: tokio::sync::Mutex::new(()),
        })
    }

    async fn get_client(&self) -> Result<Arc<tokio_postgres::Client>, AccountError> {
        {
            let guard = self.client.read().await;
            if !guard.is_closed() {
                return Ok(Arc::clone(&guard));
            }
        }
        let _recon = self.reconnect_lock.lock().await;
        {
            let guard = self.client.read().await;
            if !guard.is_closed() {
                return Ok(Arc::clone(&guard));
            }
        }
        let fresh = Self::connect_raw(&self.url).await?;
        *self.client.write().await = Arc::clone(&fresh);
        Ok(fresh)
    }

    async fn run_pg<F, Fut, T>(&self, f: F) -> Result<T, tokio_postgres::Error>
    where
        F: Fn(Arc<tokio_postgres::Client>) -> Fut,
        Fut: std::future::Future<Output = Result<T, tokio_postgres::Error>>,
    {
        let c1 = match self.get_client().await {
            Ok(c) => c,
            Err(AccountError::Backend(msg)) => {
                // Surface connection error cleanly on reconnect failure
                tracing::error!("postgres reconnect failed: {msg}");
                return Err(self.client.read().await.query("SELECT 1", &[]).await.unwrap_err());
            }
            Err(_) => {
                return Err(self.client.read().await.query("SELECT 1", &[]).await.unwrap_err());
            }
        };
        match f(c1).await {
            Err(e) if e.is_closed() => {
                if let Ok(c2) = self.get_client().await {
                    f(c2).await
                } else {
                    Err(e)
                }
            }
            other => other,
        }
    }

    async fn fetch_account(&self, id: &str) -> Result<Option<AccountView>, AccountError> {
        let id = id.to_string();
        let row = self
            .run_pg(move |c| {
                let id = id.clone();
                async move {
                    c.query_opt(
                        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                         FROM accounts WHERE id = $1",
                        &[&id],
                    )
                    .await
                }
            })
            .await
            .map_err(|e| AccountError::Backend(e.to_string()))?;
        Ok(row.map(|r| pg_row_to_account(&r)))
    }
}

fn pg_row_to_account(row: &tokio_postgres::Row) -> AccountView {
    let role_str: String = row.get(2);
    let role = AccountRole::parse(&role_str).unwrap_or(AccountRole::User);
    let enabled: bool = row.get(3);
    let workspace_id: String = row.get(4);
    let token_limit: Option<i64> = row.get(5);
    let token_used: i64 = row.get(6);
    let unlimited: bool = row.get(7);
    let created_at: i64 = row.get(8);
    let updated_at: i64 = row.get(9);
    let last_login_at: Option<i64> = row.get(10);
    AccountView {
        id: row.get(0),
        username: row.get(1),
        role,
        enabled,
        workspace_id,
        quota: compute_quota_view(
            token_limit.map(|v| v.max(0) as u64),
            token_used.max(0) as u64,
            unlimited,
        ),
        created_at,
        updated_at,
        last_login_at,
    }
}

impl AccountStore for PostgresAccountStore {
    fn backend_name(&self) -> &'static str {
        "postgres"
    }

    fn sync_preset_owner(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let username = username.to_string();
        let password = password.to_string();
        Box::pin(async move {
            let username = validate_username(&username)?;
            validate_password(&password)?;
            let client = self.get_client().await?;
            let existing = client
                .query_opt(
                    "SELECT id, password_hash, role, enabled, unlimited FROM accounts WHERE username = $1",
                    &[&username],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;

            let id = if let Some(row) = existing {
                let id: String = row.get(0);
                let existing_hash: String = row.get(1);
                let role: String = row.get(2);
                let enabled: bool = row.get(3);
                let unlimited: bool = row.get(4);
                let needs_pw = !verify_password(&password, &existing_hash);
                let needs_meta = role != "owner" || !enabled || !unlimited;
                if needs_pw {
                    let new_hash = hash_password(&password);
                    client
                        .execute(
                            "UPDATE accounts SET password_hash = $1, role = 'owner', enabled = TRUE, unlimited = TRUE, token_limit = NULL, updated_at = $2 WHERE id = $3",
                            &[&new_hash, &now_ms, &id],
                        )
                        .await
                        .map_err(|e| AccountError::Backend(e.to_string()))?;
                } else if needs_meta {
                    client
                        .execute(
                            "UPDATE accounts SET role = 'owner', enabled = TRUE, unlimited = TRUE, token_limit = NULL, updated_at = $1 WHERE id = $2",
                            &[&now_ms, &id],
                        )
                        .await
                        .map_err(|e| AccountError::Backend(e.to_string()))?;
                }
                id
            } else {
                let id = short_id("acc");
                let ws = oka_store::WorkspaceId::new_v7().to_string();
                let pw_hash = hash_password(&password);
                client
                    .execute(
                        "INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at)
                         VALUES ($1, $2, $3, 'owner', TRUE, $4, NULL, 0, TRUE, $5, $5)",
                        &[&id, &username, &pw_hash, &ws, &now_ms],
                    )
                    .await
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                id
            };
            client
                .execute(
                    "WITH stale AS (
                         UPDATE accounts SET enabled = FALSE, updated_at = $1
                         WHERE role = 'owner' AND id != $2 AND enabled = TRUE
                         RETURNING id
                     )
                     UPDATE account_sessions SET revoked = TRUE, revoked_at = $1
                     WHERE revoked = FALSE AND account_id IN (SELECT id FROM accounts WHERE role = 'owner' AND id != $2)",
                    &[&now_ms, &id],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            self.fetch_account(&id).await?.ok_or(AccountError::NotFound)
        })
    }

    fn authenticate(
        &self,
        username: &str,
        password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let username = username.trim().to_string();
        let password = password.to_string();
        Box::pin(async move {
            if username.is_empty() || password.is_empty() {
                return Err(AccountError::InvalidCredentials);
            }
            let row = self
                .run_pg(move |c| {
                    let username = username.clone();
                    async move {
                        c.query_opt(
                            "SELECT id, password_hash, enabled FROM accounts WHERE username = $1",
                            &[&username],
                        )
                        .await
                    }
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?
                .ok_or(AccountError::InvalidCredentials)?;
            let id: String = row.get(0);
            let pw_hash: String = row.get(1);
            let enabled: bool = row.get(2);
            if !verify_password(&password, &pw_hash) {
                return Err(AccountError::InvalidCredentials);
            }
            if !enabled {
                return Err(AccountError::AccountDisabled);
            }
            let client = self.get_client().await?;
            client
                .execute(
                    "UPDATE accounts SET last_login_at = $1 WHERE id = $2",
                    &[&now_ms, &id],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            self.fetch_account(&id).await?.ok_or(AccountError::NotFound)
        })
    }

    fn create_session(
        &self,
        jti: &str,
        account_id: &str,
        expires_at_ms: i64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let jti = jti.to_string();
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run_pg(move |c| {
                let jti = jti.clone();
                let account_id = account_id.clone();
                async move {
                    c.execute(
                        "INSERT INTO account_sessions (jti, account_id, expires_at_ms, revoked, created_at)
                         VALUES ($1, $2, $3, FALSE, $4)",
                        &[&jti, &account_id, &expires_at_ms, &now_ms],
                    )
                    .await
                }
            })
            .await
            .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(())
        })
    }

    fn validate_session(
        &self,
        jti: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<Option<(AccountView, i64)>, AccountError>> {
        let jti = jti.to_string();
        Box::pin(async move {
            let row = self
                .run_pg(move |c| {
                    let jti = jti.clone();
                    async move {
                        c.query_opt(
                            "SELECT account_id, expires_at_ms, revoked FROM account_sessions WHERE jti = $1",
                            &[&jti],
                        )
                        .await
                    }
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            let Some(r) = row else {
                return Ok(None);
            };
            let account_id: String = r.get(0);
            let expires_at_ms: i64 = r.get(1);
            let revoked: bool = r.get(2);
            if revoked || now_ms >= expires_at_ms {
                return Ok(None);
            }
            let Some(acc) = self.fetch_account(&account_id).await? else {
                return Ok(None);
            };
            if !acc.enabled {
                return Ok(None);
            }
            Ok(Some((acc, expires_at_ms)))
        })
    }

    fn revoke_session(&self, jti: &str, now_ms: i64) -> BoxFuture<'_, Result<bool, AccountError>> {
        let jti = jti.to_string();
        Box::pin(async move {
            let n = self
                .run_pg(move |c| {
                    let jti = jti.clone();
                    async move {
                        c.execute(
                            "UPDATE account_sessions SET revoked = TRUE, revoked_at = $1 WHERE jti = $2 AND revoked = FALSE",
                            &[&now_ms, &jti],
                        )
                        .await
                    }
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(n > 0)
        })
    }

    fn revoke_account_sessions(
        &self,
        account_id: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            self.run_pg(move |c| {
                let account_id = account_id.clone();
                async move {
                    c.execute(
                        "UPDATE account_sessions SET revoked = TRUE, revoked_at = $1 WHERE account_id = $2 AND revoked = FALSE",
                        &[&now_ms, &account_id],
                    )
                    .await
                }
            })
            .await
            .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(())
        })
    }

    fn get_account(&self, id: &str) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let id = id.to_string();
        Box::pin(async move { self.fetch_account(&id).await })
    }

    fn get_account_by_username(
        &self,
        username: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let username = username.trim().to_string();
        Box::pin(async move {
            let row = self
                .run_pg(move |c| {
                    let username = username.clone();
                    async move {
                        c.query_opt(
                            "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                             FROM accounts WHERE username = $1",
                            &[&username],
                        )
                        .await
                    }
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(row.map(|r| pg_row_to_account(&r)))
        })
    }

    fn get_account_by_workspace(
        &self,
        workspace_id: &str,
    ) -> BoxFuture<'_, Result<Option<AccountView>, AccountError>> {
        let ws = workspace_id.trim().to_string();
        Box::pin(async move {
            let row = self
                .run_pg(move |c| {
                    let ws = ws.clone();
                    async move {
                        c.query_opt(
                            "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                             FROM accounts WHERE workspace_id = $1",
                            &[&ws],
                        )
                        .await
                    }
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(row.map(|r| pg_row_to_account(&r)))
        })
    }

    fn list_accounts(&self) -> BoxFuture<'_, Result<Vec<AccountView>, AccountError>> {
        Box::pin(async move {
            let rows = self
                .run_pg(move |c| async move {
                    c.query(
                        "SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at
                         FROM accounts ORDER BY created_at ASC, id ASC",
                        &[],
                    )
                    .await
                })
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(rows.iter().map(pg_row_to_account).collect())
        })
    }

    fn create_account(
        &self,
        req: CreateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        Box::pin(async move {
            let username = validate_username(&req.username)?;
            validate_password(&req.password)?;
            let role = req.role.unwrap_or(AccountRole::User);
            let enabled = req.enabled.unwrap_or(true);
            let ws = normalize_workspace_hex(req.workspace_id.as_deref())?;
            let (token_limit, unlimited) = normalize_create_quota(&req, role)?;
            let limit_i64 = token_limit.map(validate_token_limit).transpose()?;
            let pw_hash = hash_password(&req.password);
            let id = short_id("acc");
            let client = self.get_client().await?;
            let res = client
                .execute(
                    "INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, 0, $8, $9, $9)",
                    &[
                        &id,
                        &username,
                        &pw_hash,
                        &role.as_str(),
                        &enabled,
                        &ws,
                        &limit_i64,
                        &unlimited,
                        &now_ms,
                    ],
                )
                .await;
            match res {
                Ok(_) => self.fetch_account(&id).await?.ok_or(AccountError::NotFound),
                Err(e) if e.as_db_error().is_some_and(|d| d.code().code() == "23505") => {
                    let constraint = e
                        .as_db_error()
                        .and_then(|d| d.constraint())
                        .unwrap_or("");
                    if constraint.contains("workspace") {
                        Err(AccountError::WorkspaceConflict)
                    } else {
                        Err(AccountError::DuplicateUsername)
                    }
                }
                Err(e) => Err(AccountError::Backend(e.to_string())),
            }
        })
    }

    fn update_account(
        &self,
        id: &str,
        req: UpdateAccountRequest,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountView, AccountError>> {
        let id = id.to_string();
        Box::pin(async move {
            let limit_i64 = req.token_limit.map(validate_token_limit).transpose()?;
            let role_str: Option<&'static str> = req.role.map(AccountRole::as_str);
            let client = self.get_client().await?;
            let row = client
                .query_opt(
                    "WITH cur AS (
                         SELECT id, enabled, role, token_limit, unlimited
                         FROM accounts WHERE id = $1 FOR UPDATE
                     ),
                     upd AS (
                         UPDATE accounts a SET
                             enabled = COALESCE($2, cur.enabled),
                             role = COALESCE($3, cur.role),
                             token_limit = CASE
                                 WHEN $4 IS TRUE THEN NULL
                                 WHEN $5 IS NOT NULL THEN $5
                                 WHEN $4 IS FALSE THEN COALESCE(cur.token_limit, 0)
                                 ELSE cur.token_limit
                             END,
                             unlimited = CASE
                                 WHEN $4 IS NOT NULL THEN $4
                                 WHEN $5 IS NOT NULL THEN FALSE
                                 ELSE cur.unlimited
                             END,
                             updated_at = $6
                         FROM cur
                         WHERE a.id = cur.id
                         RETURNING a.id, a.username, a.role, a.enabled, a.workspace_id, a.token_limit, a.token_used, a.unlimited, a.created_at, a.updated_at, a.last_login_at
                     ),
                     rev AS (
                         UPDATE account_sessions s
                         SET revoked = TRUE, revoked_at = $6
                         FROM upd
                         WHERE s.account_id = upd.id AND upd.enabled = FALSE AND s.revoked = FALSE
                     )
                     SELECT id, username, role, enabled, workspace_id, token_limit, token_used, unlimited, created_at, updated_at, last_login_at FROM upd",
                    &[
                        &id,
                        &req.enabled,
                        &role_str,
                        &req.unlimited,
                        &limit_i64,
                        &now_ms,
                    ],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?
                .ok_or(AccountError::NotFound)?;
            Ok(pg_row_to_account(&row))
        })
    }

    fn reset_password(
        &self,
        id: &str,
        new_password: &str,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<(), AccountError>> {
        let id = id.to_string();
        let new_password = new_password.to_string();
        Box::pin(async move {
            validate_password(&new_password)?;
            let pw_hash = hash_password(&new_password);
            let client = self.get_client().await?;
            let row = client
                .query_opt(
                    "WITH upd AS (
                         UPDATE accounts SET password_hash = $1, updated_at = $2
                         WHERE id = $3
                         RETURNING id
                     ),
                     rev AS (
                         UPDATE account_sessions s SET revoked = TRUE, revoked_at = $2
                         FROM upd WHERE s.account_id = upd.id AND s.revoked = FALSE
                     )
                     SELECT id FROM upd",
                    &[&pw_hash, &now_ms, &id],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            if row.is_none() {
                return Err(AccountError::NotFound);
            }
            Ok(())
        })
    }

    fn delete_account(&self, id: &str) -> BoxFuture<'_, Result<bool, AccountError>> {
        let id = id.to_string();
        Box::pin(async move {
            let client = self.get_client().await?;
            let n = client
                .execute("DELETE FROM accounts WHERE id = $1", &[&id])
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?;
            Ok(n > 0)
        })
    }

    fn check_quota(&self, account_id: &str) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            let acc = self
                .fetch_account(&account_id)
                .await?
                .ok_or(AccountError::NotFound)?;
            if !acc.enabled {
                return Err(AccountError::AccountDisabled);
            }
            if !acc.quota.unlimited && acc.quota.token_remaining == Some(0) {
                return Err(AccountError::QuotaExceeded(acc.quota));
            }
            Ok(acc.quota)
        })
    }

    fn record_token_usage(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            let delta = tokens.min(i64::MAX as u64) as i64;
            let client = self.get_client().await?;
            let row = client
                .query_opt(
                    "UPDATE accounts
                     SET token_used = LEAST(9223372036854775807::BIGINT, token_used + $1), updated_at = $2
                     WHERE id = $3
                     RETURNING token_limit, token_used, unlimited",
                    &[&delta, &now_ms, &account_id],
                )
                .await
                .map_err(|e| AccountError::Backend(e.to_string()))?
                .ok_or(AccountError::NotFound)?;
            let limit: Option<i64> = row.get(0);
            let used: i64 = row.get(1);
            let unlimited: bool = row.get(2);
            Ok(compute_quota_view(
                limit.map(|v| v.max(0) as u64),
                used.max(0) as u64,
                unlimited,
            ))
        })
    }

    fn try_consume_tokens(
        &self,
        account_id: &str,
        tokens: u64,
        now_ms: i64,
    ) -> BoxFuture<'_, Result<AccountQuotaView, AccountError>> {
        let account_id = account_id.to_string();
        Box::pin(async move {
            let client = self.get_client().await?;
            if let Ok(delta) = i64::try_from(tokens) {
                let row = client
                    .query_opt(
                        "UPDATE accounts
                         SET token_used = LEAST(9223372036854775807::BIGINT, token_used + $1), updated_at = $2
                         WHERE id = $3 AND enabled = TRUE AND (unlimited = TRUE OR ($1 <= COALESCE(token_limit, 0) AND token_used <= COALESCE(token_limit, 0) - $1))
                         RETURNING token_limit, token_used, unlimited",
                        &[&delta, &now_ms, &account_id],
                    )
                    .await
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                if let Some(r) = row {
                    let limit: Option<i64> = r.get(0);
                    let used: i64 = r.get(1);
                    let unlimited: bool = r.get(2);
                    return Ok(compute_quota_view(
                        limit.map(|v| v.max(0) as u64),
                        used.max(0) as u64,
                        unlimited,
                    ));
                }
            } else {
                let row = client
                    .query_opt(
                        "UPDATE accounts
                         SET token_used = 9223372036854775807::BIGINT, updated_at = $1
                         WHERE id = $2 AND enabled = TRUE AND unlimited = TRUE
                         RETURNING token_limit, token_used, unlimited",
                        &[&now_ms, &account_id],
                    )
                    .await
                    .map_err(|e| AccountError::Backend(e.to_string()))?;
                if let Some(r) = row {
                    let limit: Option<i64> = r.get(0);
                    let used: i64 = r.get(1);
                    let unlimited: bool = r.get(2);
                    return Ok(compute_quota_view(
                        limit.map(|v| v.max(0) as u64),
                        used.max(0) as u64,
                        unlimited,
                    ));
                }
            }
            let acc = self
                .fetch_account(&account_id)
                .await?
                .ok_or(AccountError::NotFound)?;
            if !acc.enabled {
                return Err(AccountError::AccountDisabled);
            }
            Err(AccountError::QuotaExceeded(acc.quota))
        })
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn salted_blake3_password_hash_and_verify() {
        let h1 = hash_password("correct-horse-battery");
        let h2 = hash_password("correct-horse-battery");
        assert_ne!(h1, h2, "random 16B salt must produce distinct hashes");
        assert!(h1.starts_with("b3v1$16384$"));
        assert!(verify_password("correct-horse-battery", &h1));
        assert!(verify_password("correct-horse-battery", &h2));
        assert!(!verify_password("wrong-password", &h1));
        // Reject tampered or low-round hashes
        assert!(!verify_password("correct-horse-battery", "b3v1$100$00$00"));
    }

    #[test]
    fn session_token_sign_verify_and_expiry() {
        let signer = SessionTokenSigner::from_master_secret(b"test-master-secret");
        let claims = SessionTokenClaims {
            jti: "jti_1".into(),
            account_id: "acc_1".into(),
            username: "alice".into(),
            role: AccountRole::Admin,
            workspace_id: "00000000000000000000000000000002".into(),
            expires_at_ms: 2_000,
        };
        let tok = signer.sign(&claims);
        assert!(tok.starts_with("oka_s1."));
        assert_eq!(signer.verify(&tok, 1_500), Some(claims));
        assert!(signer.verify(&tok, 2_000).is_none());
        let tampered = format!("{tok}ff");
        assert!(signer.verify(&tampered, 1_500).is_none());
    }

    #[test]
    fn pure_rust_pg_tls_builder_succeeds() {
        assert!(build_pure_rust_pg_tls().is_ok());
    }

    #[tokio::test]
    async fn sqlite_account_store_owner_sync_sessions_and_atomic_quota() {
        let store = SqliteAccountStore::open_memory().unwrap();
        let owner1 = store.sync_preset_owner("boss", "pw1", 100).await.unwrap();
        assert_eq!(owner1.role, AccountRole::Owner);
        assert!(owner1.quota.unlimited);

        // Idempotent resync preserves id & workspace_id
        let owner2 = store.sync_preset_owner("boss", "pw1", 200).await.unwrap();
        assert_eq!(owner2.id, owner1.id);
        assert_eq!(owner2.workspace_id, owner1.workspace_id);

        // Password rotation sync
        store.sync_preset_owner("boss", "pw2", 300).await.unwrap();
        assert!(store.authenticate("boss", "pw1", 310).await.is_err());
        let authed = store.authenticate("boss", "pw2", 320).await.unwrap();
        assert_eq!(authed.id, owner1.id);

        // Create user with finite quota 100
        let user = store
            .create_account(
                CreateAccountRequest {
                    username: "alice".into(),
                    password: "userpass".into(),
                    role: Some(AccountRole::User),
                    enabled: None,
                    token_limit: Some(100),
                    unlimited: Some(false),
                    workspace_id: None,
                },
                400,
            )
            .await
            .unwrap();
        assert_eq!(user.quota.token_remaining, Some(100));

        // Duplicate username rejected
        assert!(matches!(
            store
                .create_account(
                    CreateAccountRequest {
                        username: "alice".into(),
                        password: "p".into(),
                        role: None,
                        enabled: None,
                        token_limit: None,
                        unlimited: None,
                        workspace_id: None,
                    },
                    410
                )
                .await,
            Err(AccountError::DuplicateUsername)
        ));

        // Session creation + validation + revocation
        store
            .create_session("jti_a", &user.id, 10_000, 500)
            .await
            .unwrap();
        assert!(store.validate_session("jti_a", 600).await.unwrap().is_some());
        assert!(store.revoke_session("jti_a", 700).await.unwrap());
        assert!(store.validate_session("jti_a", 800).await.unwrap().is_none());

        // Atomic quota consumption
        let q1 = store.try_consume_tokens(&user.id, 60, 900).await.unwrap();
        assert_eq!(q1.token_used, 60);
        assert_eq!(q1.token_remaining, Some(40));
        let err = store.try_consume_tokens(&user.id, 50, 910).await;
        assert!(matches!(err, Err(AccountError::QuotaExceeded(_))));
        let q2 = store.try_consume_tokens(&user.id, 40, 920).await.unwrap();
        assert_eq!(q2.token_remaining, Some(0));
        assert!(matches!(
            store.check_quota(&user.id).await,
            Err(AccountError::QuotaExceeded(_))
        ));
    }

    #[test]
    fn rbac_matrix_enforces_owner_admin_user_hierarchy() {
        let mk = |id: &str, role: AccountRole| AccountView {
            id: id.into(),
            username: id.into(),
            role,
            enabled: true,
            workspace_id: "00000000000000000000000000000001".into(),
            quota: compute_quota_view(None, 0, true),
            created_at: 1,
            updated_at: 1,
            last_login_at: None,
        };
        let owner = mk("acc_owner", AccountRole::Owner);
        let admin = mk("acc_admin", AccountRole::Admin);
        let user = mk("acc_user", AccountRole::User);

        // User cannot touch anything
        assert!(authorize_create_account(AccountRole::User, AccountRole::User).is_err());
        assert!(authorize_list_accounts(AccountRole::User, vec![user.clone()]).is_err());

        // Admin manages ONLY User
        assert!(authorize_create_account(AccountRole::Admin, AccountRole::User).is_ok());
        assert!(authorize_create_account(AccountRole::Admin, AccountRole::Admin).is_err());
        assert!(authorize_create_account(AccountRole::Admin, AccountRole::Owner).is_err());
        assert!(authorize_target_account_mutation(AccountRole::Admin, Some("acc_admin"), &user, None).is_ok());
        assert!(authorize_target_account_mutation(AccountRole::Admin, Some("acc_admin"), &user, Some(AccountRole::Admin)).is_err());
        assert!(authorize_target_account_mutation(AccountRole::Admin, Some("acc_admin"), &owner, None).is_err());
        assert!(authorize_target_account_mutation(AccountRole::Admin, Some("acc_admin"), &admin, None).is_err());

        let visible_to_admin = authorize_list_accounts(AccountRole::Admin, vec![owner.clone(), admin.clone(), user.clone()]).unwrap();
        assert_eq!(visible_to_admin.len(), 1);
        assert_eq!(visible_to_admin[0].id, "acc_user");

        // Owner manages Admin and User, but cannot mutate/delete Owner or escalate to Owner
        assert!(authorize_create_account(AccountRole::Owner, AccountRole::Admin).is_ok());
        assert!(authorize_create_account(AccountRole::Owner, AccountRole::User).is_ok());
        assert!(authorize_create_account(AccountRole::Owner, AccountRole::Owner).is_err());
        assert!(authorize_target_account_mutation(AccountRole::Owner, Some("acc_owner"), &admin, Some(AccountRole::User)).is_ok());
        assert!(authorize_target_account_mutation(AccountRole::Owner, Some("acc_owner"), &user, Some(AccountRole::Admin)).is_ok());
        assert!(authorize_target_account_mutation(AccountRole::Owner, Some("acc_owner"), &user, Some(AccountRole::Owner)).is_err());
        assert!(authorize_target_account_mutation(AccountRole::Owner, Some("acc_owner"), &owner, None).is_err());
    }

    #[tokio::test]
    async fn open_account_store_defaults_to_sqlite_and_rejects_unknown_scheme() {
        let dir = tempfile::tempdir().unwrap();
        let store = open_account_store(dir.path(), None).await.unwrap();
        assert_eq!(store.backend_name(), "sqlite");
        assert!(dir.path().join("accounts.sqlite").is_file());

        let err = open_account_store(dir.path(), Some("mysql://user:pw@localhost/db")).await;
        assert!(matches!(err, Err(AccountError::Validation(_))));
    }

    #[test]
    fn postgres_tls_mode_parses_sslmode_correctly() {
        assert_eq!(
            parse_pg_tls_mode("postgres://u:p@localhost/db?sslmode=disable").unwrap(),
            PgTlsMode::Disable
        );
        assert_eq!(
            parse_pg_tls_mode("postgres://u:p@localhost/db").unwrap(),
            PgTlsMode::Rustls
        );
        assert_eq!(
            parse_pg_tls_mode("postgresql://u:p@localhost/db?sslmode=require").unwrap(),
            PgTlsMode::Rustls
        );
        assert!(parse_pg_tls_mode("not a url").is_err());
    }

    #[tokio::test]
    async fn account_bounds_workspace_uniqueness_and_owner_rotation_cleanup() {
        let store = SqliteAccountStore::open_memory().unwrap();
        let owner1 = store.sync_preset_owner("owner_v1", "pw1", 100).await.unwrap();
        store
            .create_session("jti_old_owner", &owner1.id, 100_000, 110)
            .await
            .unwrap();
        assert!(store.validate_session("jti_old_owner", 120).await.unwrap().is_some());

        // Rotating preset owner disables prior preset owner and revokes its active sessions!
        let owner2 = store.sync_preset_owner("owner_v2", "pw2", 200).await.unwrap();
        assert_ne!(owner1.id, owner2.id);
        assert!(store.validate_session("jti_old_owner", 210).await.unwrap().is_none());
        assert!(matches!(
            store.authenticate("owner_v1", "pw1", 220).await,
            Err(AccountError::AccountDisabled)
        ));

        // Zero workspaceId and duplicate workspaceId must be rejected
        assert!(matches!(
            store
                .create_account(
                    CreateAccountRequest {
                        username: "zero_ws".into(),
                        password: "pw".into(),
                        role: Some(AccountRole::User),
                        enabled: None,
                        token_limit: None,
                        unlimited: None,
                        workspace_id: Some("00000000000000000000000000000000".into()),
                    },
                    300
                )
                .await,
            Err(AccountError::Validation(_))
        ));
        assert!(matches!(
            store
                .create_account(
                    CreateAccountRequest {
                        username: "hijack_ws".into(),
                        password: "pw".into(),
                        role: Some(AccountRole::User),
                        enabled: None,
                        token_limit: None,
                        unlimited: None,
                        workspace_id: Some(owner2.workspace_id.clone()),
                    },
                    310
                )
                .await,
            Err(AccountError::WorkspaceConflict)
        ));

        // Oversized tokenLimit (> i64::MAX) must be rejected cleanly instead of wrapping negative!
        assert!(matches!(
            store
                .create_account(
                    CreateAccountRequest {
                        username: "overflow_limit".into(),
                        password: "pw".into(),
                        role: Some(AccountRole::User),
                        enabled: None,
                        token_limit: Some(u64::MAX),
                        unlimited: Some(false),
                        workspace_id: None,
                    },
                    320
                )
                .await,
            Err(AccountError::Validation(_))
        ));

        let u = store
            .create_account(
                CreateAccountRequest {
                    username: "bounded".into(),
                    password: "pw".into(),
                    role: Some(AccountRole::User),
                    enabled: None,
                    token_limit: Some(1000),
                    unlimited: Some(false),
                    workspace_id: None,
                },
                330,
            )
            .await
            .unwrap();
        assert!(matches!(
            store
                .update_account(
                    &u.id,
                    UpdateAccountRequest {
                        enabled: None,
                        role: None,
                        token_limit: Some(u64::MAX),
                        unlimited: Some(false),
                    },
                    340
                )
                .await,
            Err(AccountError::Validation(_))
        ));
        // Recording huge token usage saturates cleanly at i64::MAX without breaking INTEGER affinity
        let q = store.record_token_usage(&u.id, u64::MAX, 350).await.unwrap();
        assert_eq!(q.token_used, i64::MAX as u64);
        assert_eq!(q.token_remaining, Some(0));
        assert!(matches!(
            store.try_consume_tokens(&u.id, u64::MAX, 360).await,
            Err(AccountError::QuotaExceeded(_))
        ));
    }
}
