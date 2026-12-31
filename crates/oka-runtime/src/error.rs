use thiserror::Error;

#[derive(Debug, Error)]
pub enum RuntimeError {
    #[error("path escape rejected: {0}")]
    PathEscape(String),
    #[error("policy denied: {0}")]
    PolicyDenied(String),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("search error: {0}")]
    Search(String),
    #[error("snapshot error: {0}")]
    Snapshot(String),
    #[error("sandbox error: {0}")]
    Sandbox(String),
    #[error("code mode error: {0}")]
    CodeMode(String),
    #[error("tool not found: {0}")]
    ToolNotFound(String),
    #[error("command timed out after {0}ms")]
    Timeout(u64),
    #[error("command aborted")]
    Aborted,
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("durable error: {0}")]
    Durable(#[from] oka_durable::DurableError),
}
