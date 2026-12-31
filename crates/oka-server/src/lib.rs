//! `oka-server` — Full Axum server replacing `oka-mock` routes with real
//! `CoreShardPool`, `EventRingHub` SSE `?after_seq=` replay, `SqliteGovernorTx`,
//! `AlwaysOn` schedules & 6 watcher adapters, and multi-tenant `HostPool`.

pub mod accounts;
pub mod alwayson;
pub mod config;
pub mod docs_engine;
pub mod effect_worker;
pub mod governor_store;
pub mod host_pool;
pub mod routes;
pub mod workspace_db;

pub use accounts::*;
pub use alwayson::*;
pub use config::*;
pub use docs_engine::*;
pub use effect_worker::*;
pub use governor_store::*;
pub use host_pool::*;
pub use routes::*;
pub use workspace_db::*;
