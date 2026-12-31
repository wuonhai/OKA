//! `oka-governor` — Pure synchronous, zero-I/O, zero-Tokio proactive governance
//! engine implementing dsh-superagent's Trigger/Thread/Gate/Mandate/Ticket/Outbox
//! domain model behind the `GovernorTx` trait.

pub mod bridge;
pub mod engine;
pub mod model;
pub mod policy;
pub mod tx;

pub use bridge::*;
pub use engine::*;
pub use model::*;
pub use policy::*;
pub use tx::*;
