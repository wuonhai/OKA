use thiserror::Error;

#[derive(Debug, Error)]
pub enum StoreError {
    #[cfg(feature = "sqlite")]
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),

    #[cfg(feature = "sqlite")]
    #[error("codec encode error: {0}")]
    Encode(String),

    #[cfg(feature = "sqlite")]
    #[error("codec decode error: {0}")]
    Decode(String),

    #[error("unsupported schema version: found {found}, expected {expected}")]
    UnsupportedSchemaVersion { found: u32, expected: u32 },

    #[error("corrupt envelope: {0}")]
    CorruptEnvelope(&'static str),

    #[cfg(feature = "sqlite")]
    #[error("vault crypto error: {0}")]
    Vault(String),

    #[error("not found: {0}")]
    NotFound(String),

    #[error("conflict: {0}")]
    Conflict(String),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
}
