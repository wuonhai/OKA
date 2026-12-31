//! Layer 1 Benchmark: `bench_storage` (mirrors Pi Durable `storage-benchmark.ts`).
//! Measures:
//! 1. Bulk single-tx 1k / 10k writes + 8-deep fork chain reads (memory vs sqlite);
//! 2. Pi Durable apples-to-apples `BATCH_SIZE = 100` transactions (1k / 10k, sync=NORMAL & sync=FULL);
//! 3. Single-entry per-tx (`batch=1`, 500 entries) matching `pi_durable_engine_bench.mjs`.

use std::time::Instant;

use bytes::Bytes;
use oka_ai::CanonicalEntry;
use oka_durable::{
    ConversationAgentConfig, DurableDocScope, DurableEngine, DurableTx, EntryKind, EntryRecord,
    MemDurableStore, ReplayPolicy, SqliteDurableTx, TaskKind, TaskPhase, TaskRecord, ToolPhase,
};
use oka_store::{ConversationId, DbConfig, EntryId, ShortName, WorkspaceDb, WorkspaceId};
use tempfile::tempdir;

fn append_dummy_entry<T: DurableTx>(
    tx: &mut T,
    conv_id: ConversationId,
    i: usize,
) -> EntryId {
    let seq = tx.alloc_seq().unwrap();
    let eid = tx.alloc_entry_id().unwrap();
    tx.append_entry(&EntryRecord {
        id: eid,
        conversation_id: conv_id,
        seq,
        kind: EntryKind::User,
        token_est: 16,
        by_task_id: None,
        canonical: CanonicalEntry::text(
            eid,
            oka_ai::CanonicalRole::User,
            format!("entry payload number {i} {}", "x".repeat(48)),
        ),
        created_at: i as i64,
    })
    .unwrap();
    eid
}

fn seed_scale<T: DurableTx>(tx: &mut T, count: usize, task_count: usize) -> ConversationId {
    let conv =
        DurableEngine::create_conversation(tx, ConversationAgentConfig::default(), None, 0).unwrap();
    let mut last_entry = EntryId(0);
    for i in 0..count {
        last_entry = append_dummy_entry(tx, conv.id, i);
    }
    for i in 0..task_count {
        let tid = tx.alloc_task_id().unwrap();
        let phase = TaskPhase::Tool(ToolPhase::IntentCommitted {
            call_id: ShortName::from(format!("c{i}")),
            name: ShortName::const_new("read"),
            args_json: Bytes::from_static(br#"{"p":"a"}"#),
            args_hash: [0u8; 32],
            replay: ReplayPolicy::Safe,
            taint_batch: false,
        });
        tx.save_task(&TaskRecord {
            id: tid,
            conversation_id: conv.id,
            owner_task_id: None,
            kind: TaskKind::Tool,
            version: 1,
            background: false,
            abort_requested: false,
            status: phase.derived_status(),
            epoch: 1,
            wake_at: None,
            restarts: 0,
            phase,
            started_at: Some(i as i64),
            ended_at: None,
        })
        .unwrap();
    }
    for i in 0..task_count {
        let seq = tx.alloc_seq().unwrap();
        tx.put_doc(
            DurableDocScope::Conversation,
            conv.id.0,
            &format!("doc.{i}"),
            1,
            seq,
            br#"{"ok":true}"#,
        )
        .unwrap();
    }
    let mut parent = conv.id;
    let mut fork_at = last_entry;
    for depth in 0..8 {
        let f = DurableEngine::fork_conversation(tx, parent, fork_at, None, 1000 + depth).unwrap();
        for j in 0..32 {
            let seq = tx.alloc_seq().unwrap();
            let eid = tx.alloc_entry_id().unwrap();
            fork_at = eid;
            tx.append_entry(&EntryRecord {
                id: eid,
                conversation_id: f.id,
                seq,
                kind: EntryKind::Assistant,
                token_est: 8,
                by_task_id: None,
                canonical: CanonicalEntry::text(
                    eid,
                    oka_ai::CanonicalRole::Assistant,
                    format!("fork {depth} msg {j}"),
                ),
                created_at: 2000 + depth * 100 + j,
            })
            .unwrap();
        }
        parent = f.id;
    }
    parent
}

fn bench_batched_entries(total: usize, batch_size: usize, strict_sync: bool) -> (f64, f64) {
    let dir = tempdir().unwrap();
    let mut cfg = DbConfig::new(WorkspaceId::new_v7());
    cfg.strict_sync = strict_sync;
    let mut db = WorkspaceDb::open_file(dir.path().join("batch.sqlite"), &cfg).unwrap();
    let conv_id = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            Ok(
                DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0)
                    .unwrap()
                    .id,
            )
        })
        .unwrap();

    let sw = Instant::now();
    for base in (0..total).step_by(batch_size) {
        let end = (base + batch_size).min(total);
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            for i in base..end {
                append_dummy_entry(&mut dtx, conv_id, i);
            }
            Ok(())
        })
        .unwrap();
    }
    let write_ms = sw.elapsed().as_secs_f64() * 1000.0;
    let us_per_op = (write_ms * 1000.0) / total as f64;
    (write_ms, us_per_op)
}

fn main() {
    println!("=== bench_storage (release) ===");
    println!("backend  | sz  | write time        | 8-deep fork read");

    for (label, count, task_count) in [("1k", 1_000usize, 200usize), ("10k", 10_000usize, 2_000usize)] {
        let mut mem = MemDurableStore::new();
        let sw = Instant::now();
        let leaf = seed_scale(&mut mem, count, task_count);
        let wms = sw.elapsed().as_secs_f64() * 1000.0;
        let sr = Instant::now();
        let len = DurableEngine::load_conversation_context(&mem, leaf).unwrap().len();
        let rms = sr.elapsed().as_secs_f64() * 1000.0;
        println!("memory   | {label:<3} | write={wms:>8.2} ms | fork8_read={rms:>6.2} ms ({len} entries)");

        let dir = tempdir().unwrap();
        let mut db = WorkspaceDb::open_file(
            dir.path().join("bench.sqlite"),
            &DbConfig::new(WorkspaceId::new_v7()),
        )
        .unwrap();
        let sw = Instant::now();
        let leaf = db
            .atomic_tx_with_counters(|tx, counters| {
                let mut dtx = SqliteDurableTx::new(tx, counters);
                Ok(seed_scale(&mut dtx, count, task_count))
            })
            .unwrap();
        let wms = sw.elapsed().as_secs_f64() * 1000.0;
        let sr = Instant::now();
        let len = db
            .atomic_tx_with_counters(|tx, counters| {
                let dtx = SqliteDurableTx::new(tx, counters);
                Ok(DurableEngine::load_conversation_context(&dtx, leaf).unwrap().len())
            })
            .unwrap();
        let rms = sr.elapsed().as_secs_f64() * 1000.0;
        println!("sqlite1tx| {label:<3} | write={wms:>8.2} ms | fork8_read={rms:>6.2} ms ({len} entries)");
    }

    println!("\n=== pi-durable granularity SQLite comparison ===");
    println!("granularity | sync   | count | write_ms | us/entry | ops/s");
    for strict_sync in [false, true] {
        let sync_lbl = if strict_sync { "FULL  " } else { "NORMAL" };
        for &(batch, total) in &[(100usize, 1_000usize), (100, 10_000), (1, 500)] {
            let (ms, us_op) = bench_batched_entries(total, batch, strict_sync);
            let ops_s = total as f64 / (ms / 1000.0).max(1e-6);
            println!(
                "batch={batch:<5} | {sync_lbl} | {total:>5} | {ms:>8.2} | {us_op:>8.2} | {ops_s:>8.0}"
            );
        }
    }
}
