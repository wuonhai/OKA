//! Only a successful chat send is durable. Staged files live in an in-memory
//! SQLite temp table. The transaction stores the original user message and
//! all its bytes together, without persisting the rest of the demo chat.
use std::{
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use axum::body::Bytes;
use oka_protocol::{ChatMessage, UploadReceipt};
use rusqlite::{Connection, OptionalExtension, params};

use crate::state::now_ms;

pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
const MAX_STAGED_BYTES: i64 = 128 * 1024 * 1024;
const STAGING_TTL: i64 = 15 * 60 * 1000;

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("attachment storage error")]
    Database(#[from] rusqlite::Error),
    #[error("invalid attachment record")]
    Record(#[from] serde_json::Error),
    #[error("attachment storage unavailable")]
    Unavailable,
    #[error("unknown, expired or mismatched upload")]
    Missing,
    #[error("too many pending uploads")]
    Full,
}

pub fn directory(port: u16) -> std::io::Result<PathBuf> {
    let env_path = |key| {
        std::env::var_os(key)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
    };
    if let Some(path) = env_path("OKA_MOCK_DATA_DIR") {
        return Ok(path);
    }
    let base = env_path("LOCALAPPDATA")
        .or_else(|| env_path("XDG_DATA_HOME"))
        .or_else(|| env_path("HOME").map(|home| home.join(".local/share")))
        .ok_or_else(|| {
            std::io::Error::other("set OKA_MOCK_DATA_DIR to a private data directory")
        })?;
    Ok(base.join("oka").join("mock").join(port.to_string()))
}

pub struct UploadStore(Arc<Mutex<Connection>>);

impl UploadStore {
    pub fn open(path: &Path) -> Result<(Self, Vec<ChatMessage>), UploadError> {
        let conn = Connection::open(path)?;
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;
             CREATE TEMP TABLE staged (
                id TEXT PRIMARY KEY, name TEXT, mime TEXT, body BLOB, expires INTEGER
             );
             CREATE TABLE IF NOT EXISTS upload_messages (
                id TEXT PRIMARY KEY, message TEXT NOT NULL
             );
             CREATE TABLE IF NOT EXISTS attachments (
                id TEXT PRIMARY KEY,
                message_id TEXT NOT NULL REFERENCES upload_messages(id) ON DELETE CASCADE,
                name TEXT NOT NULL, body BLOB NOT NULL
             );
             CREATE INDEX IF NOT EXISTS by_message ON attachments(message_id);",
        )?;
        let mut history = Vec::new();
        {
            let mut stmt = conn.prepare("SELECT message FROM upload_messages ORDER BY rowid")?;
            for row in stmt.query_map([], |row| row.get::<_, String>(0))? {
                history.push(serde_json::from_str(&row?)?);
            }
        }
        Ok((Self(Arc::new(Mutex::new(conn))), history))
    }

    // The same connection owns the in-memory staging table and the durable
    // database. Keep file I/O and SQLite locks off the async runtime threads.
    async fn run<T: Send + 'static>(
        &self,
        op: impl FnOnce(&mut Connection) -> Result<T, UploadError> + Send + 'static,
    ) -> Result<T, UploadError> {
        let db = Arc::clone(&self.0);
        tokio::task::spawn_blocking(move || {
            let mut guard = db.lock().map_err(|_| UploadError::Unavailable)?;
            op(&mut guard)
        })
        .await
        .map_err(|_| UploadError::Unavailable)?
    }

    pub async fn stage(&self, file: UploadReceipt, bytes: Bytes) -> Result<(), UploadError> {
        self.run(move |conn| {
            let now = now_ms();
            conn.execute("DELETE FROM staged WHERE expires <= ?", [now])?;
            let (count, pending): (i64, i64) = conn.query_row(
                "SELECT count(*), coalesce(sum(length(body)), 0) FROM staged",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            if count >= 512 || pending + bytes.len() as i64 > MAX_STAGED_BYTES {
                return Err(UploadError::Full);
            }
            conn.execute(
                "INSERT INTO staged(id, name, mime, body, expires) VALUES (?, ?, ?, ?, ?)",
                params![
                    file.id,
                    file.name,
                    file.mime,
                    bytes.as_ref(),
                    now + STAGING_TTL
                ],
            )?;
            Ok(())
        })
        .await
    }

    pub async fn commit(&self, message: &ChatMessage) -> Result<(), UploadError> {
        let message = message.clone();
        self.run(move |conn| {
            let tx = conn.transaction()?;
            tx.execute(
                "INSERT INTO upload_messages(id, message) VALUES (?, ?)",
                params![message.id, serde_json::to_string(&message)?],
            )?;
            for file in &message.attachments {
                let inserted = tx.execute(
                    "INSERT INTO attachments(id, message_id, name, body)
                     SELECT id, ?, name, body FROM staged
                     WHERE id = ? AND name = ? AND mime = ? AND length(body) = ? AND expires > ?",
                    params![
                        message.id,
                        file.id,
                        file.name,
                        file.mime,
                        file.size,
                        now_ms()
                    ],
                )?;
                if inserted != 1 {
                    return Err(UploadError::Missing);
                }
                tx.execute("DELETE FROM staged WHERE id = ?", [&file.id])?;
            }
            tx.commit()?;
            Ok(())
        })
        .await
    }

    pub async fn download(&self, id: String) -> Result<(String, Vec<u8>), UploadError> {
        self.run(move |conn| {
            conn.query_row(
                "SELECT name, body FROM attachments WHERE id = ?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?
            .ok_or(UploadError::Missing)
        })
        .await
    }

    pub async fn discard(&self, id: String) -> Result<(), UploadError> {
        self.run(move |conn| {
            // A cancelled picker must not be able to remove a sent original.
            if conn.execute("DELETE FROM staged WHERE id = ?", [id])? == 0 {
                return Err(UploadError::Missing);
            }
            Ok(())
        })
        .await
    }

    pub async fn reset(&self) -> Result<(), UploadError> {
        self.run(|conn| {
            let tx = conn.transaction()?;
            tx.execute("DELETE FROM staged", [])?;
            tx.execute("DELETE FROM upload_messages", [])?;
            tx.commit()?;
            Ok(())
        })
        .await
    }
}
