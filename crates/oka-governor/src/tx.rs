use oka_store::{EvalId, ShortName, ThreadId, TicketId, TriggerId};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;

use crate::{
    model::{EvalRecord, OutboxReceipt, ThreadRecord, TicketRecord, TriggerRecord},
    policy::Policy,
};

/// Pure synchronous transactional boundary for `oka-governor`.
/// Zero Tokio, zero SQLite, zero filesystem I/O.
pub trait GovernorTx {
    fn policy(&self) -> &Policy;
    fn set_policy(&mut self, policy: Policy);

    fn next_trigger_id(&mut self) -> TriggerId;
    fn next_thread_id(&mut self) -> ThreadId;
    fn next_ticket_id(&mut self) -> TicketId;
    fn next_eval_id(&mut self) -> EvalId;
    fn next_outbox_id(&mut self) -> u64;

    fn find_trigger_by_external(&self, source_id: &str, external_id: &str) -> Option<TriggerId>;
    fn get_trigger(&self, id: TriggerId) -> Option<TriggerRecord>;
    fn save_trigger(&mut self, rec: TriggerRecord);

    fn find_thread(&self, source_id: &str, thread_key: &str) -> Option<ThreadRecord>;
    fn get_thread(&self, id: ThreadId) -> Option<ThreadRecord>;
    fn save_thread(&mut self, rec: ThreadRecord);
    fn active_threads(&self) -> Vec<ThreadRecord>;

    fn get_ticket(&self, id: TicketId) -> Option<TicketRecord>;
    fn save_ticket(&mut self, rec: TicketRecord);
    fn all_tickets(&self) -> Vec<TicketRecord>;

    fn get_eval(&self, id: EvalId) -> Option<EvalRecord>;
    fn save_eval(&mut self, rec: EvalRecord);
    fn active_evals(&self) -> Vec<EvalRecord>;

    fn find_outbox_by_dedupe(&self, key: &str) -> Option<u64>;
    fn get_outbox(&self, id: u64) -> Option<OutboxReceipt>;
    fn save_outbox(&mut self, rec: OutboxReceipt);
    fn pending_outbox(&self) -> Vec<OutboxReceipt>;
}

/// Pure in-memory `GovernorTx` with atomic snapshot rollback for deterministic tests.
#[derive(Clone)]
pub struct MemGovernorStore {
    policy: Policy,
    next_trigger: u64,
    next_thread: u64,
    next_ticket: u64,
    next_eval: u64,
    next_outbox: u64,
    triggers: FxHashMap<TriggerId, TriggerRecord>,
    trigger_ext: FxHashMap<(ShortName, ShortName), TriggerId>,
    threads: FxHashMap<ThreadId, ThreadRecord>,
    thread_keys: FxHashMap<(ShortName, ShortName), ThreadId>,
    tickets: FxHashMap<TicketId, TicketRecord>,
    evals: FxHashMap<EvalId, EvalRecord>,
    outbox: FxHashMap<u64, OutboxReceipt>,
    outbox_dedupe: FxHashMap<String, u64>,
}

impl MemGovernorStore {
    pub fn new(policy: Policy) -> Self {
        Self {
            policy,
            next_trigger: 1,
            next_thread: 1,
            next_ticket: 1,
            next_eval: 1,
            next_outbox: 1,
            triggers: FxHashMap::default(),
            trigger_ext: FxHashMap::default(),
            threads: FxHashMap::default(),
            thread_keys: FxHashMap::default(),
            tickets: FxHashMap::default(),
            evals: FxHashMap::default(),
            outbox: FxHashMap::default(),
            outbox_dedupe: FxHashMap::default(),
        }
    }

    pub fn atomic<F, R, E>(&mut self, f: F) -> Result<R, E>
    where
        F: FnOnce(&mut Self) -> Result<R, E>,
    {
        let backup = self.clone();
        match f(self) {
            Ok(v) => Ok(v),
            Err(e) => {
                *self = backup;
                Err(e)
            }
        }
    }

    pub fn tickets_on_thread(&self, thread_id: ThreadId) -> SmallVec<[TicketRecord; 4]> {
        let Some(thread) = self.threads.get(&thread_id) else {
            return SmallVec::new();
        };
        thread
            .subscriptions
            .iter()
            .filter_map(|id| self.tickets.get(id).cloned())
            .collect()
    }
}

impl GovernorTx for MemGovernorStore {
    fn policy(&self) -> &Policy {
        &self.policy
    }

    fn set_policy(&mut self, policy: Policy) {
        self.policy = policy;
    }

    fn next_trigger_id(&mut self) -> TriggerId {
        let id = TriggerId(self.next_trigger);
        self.next_trigger += 1;
        id
    }

    fn next_thread_id(&mut self) -> ThreadId {
        let id = ThreadId(self.next_thread);
        self.next_thread += 1;
        id
    }

    fn next_ticket_id(&mut self) -> TicketId {
        let id = TicketId(self.next_ticket);
        self.next_ticket += 1;
        id
    }

    fn next_eval_id(&mut self) -> EvalId {
        let id = EvalId(self.next_eval);
        self.next_eval += 1;
        id
    }

    fn next_outbox_id(&mut self) -> u64 {
        let id = self.next_outbox;
        self.next_outbox += 1;
        id
    }

    fn find_trigger_by_external(&self, source_id: &str, external_id: &str) -> Option<TriggerId> {
        self.trigger_ext
            .get(&(ShortName::from(source_id), ShortName::from(external_id)))
            .copied()
    }

    fn get_trigger(&self, id: TriggerId) -> Option<TriggerRecord> {
        self.triggers.get(&id).cloned()
    }

    fn save_trigger(&mut self, rec: TriggerRecord) {
        self.trigger_ext
            .insert((rec.source_id.clone(), rec.external_id.clone()), rec.id);
        self.triggers.insert(rec.id, rec);
    }

    fn find_thread(&self, source_id: &str, thread_key: &str) -> Option<ThreadRecord> {
        let id = self
            .thread_keys
            .get(&(ShortName::from(source_id), ShortName::from(thread_key)))?;
        self.threads.get(id).cloned()
    }

    fn get_thread(&self, id: ThreadId) -> Option<ThreadRecord> {
        self.threads.get(&id).cloned()
    }

    fn save_thread(&mut self, rec: ThreadRecord) {
        self.thread_keys
            .insert((rec.source_id.clone(), rec.thread_key.clone()), rec.id);
        self.threads.insert(rec.id, rec);
    }

    fn active_threads(&self) -> Vec<ThreadRecord> {
        self.threads
            .values()
            .filter(|t| t.is_active())
            .cloned()
            .collect()
    }

    fn get_ticket(&self, id: TicketId) -> Option<TicketRecord> {
        self.tickets.get(&id).cloned()
    }

    fn save_ticket(&mut self, rec: TicketRecord) {
        self.tickets.insert(rec.id, rec);
    }

    fn all_tickets(&self) -> Vec<TicketRecord> {
        self.tickets.values().cloned().collect()
    }

    fn get_eval(&self, id: EvalId) -> Option<EvalRecord> {
        self.evals.get(&id).cloned()
    }

    fn save_eval(&mut self, rec: EvalRecord) {
        self.evals.insert(rec.id, rec);
    }

    fn active_evals(&self) -> Vec<EvalRecord> {
        self.evals
            .values()
            .filter(|e| e.outcome.is_none())
            .cloned()
            .collect()
    }

    fn find_outbox_by_dedupe(&self, key: &str) -> Option<u64> {
        self.outbox_dedupe.get(key).copied()
    }

    fn get_outbox(&self, id: u64) -> Option<OutboxReceipt> {
        self.outbox.get(&id).cloned()
    }

    fn save_outbox(&mut self, rec: OutboxReceipt) {
        self.outbox_dedupe.insert(rec.dedupe_key.clone(), rec.id);
        self.outbox.insert(rec.id, rec);
    }

    fn pending_outbox(&self) -> Vec<OutboxReceipt> {
        let mut v: Vec<_> = self
            .outbox
            .values()
            .filter(|r| r.status == crate::model::OutboxStatus::Pending)
            .cloned()
            .collect();
        v.sort_by_key(|r| r.id);
        v
    }
}
