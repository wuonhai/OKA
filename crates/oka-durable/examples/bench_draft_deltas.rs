//! Benchmark: Streaming 200 KiB `pi.draft` in 4 KiB chunks via `CoreShardPool`.
//! Measures total persisted `payload_blob` bytes in `durable_docs` and `durable_doc_deltas`,
//! SQLite file/WAL sizes, total shard commit time, and verifies full crash-recovery via `get_doc`.

use std::sync::{atomic::Ordering, Arc};
use std::time::Instant;

use bytes::Bytes;
use oka_durable::{
    ConversationAgentConfig, CoreCommand, CoreShardPool, DurableDocScope, DurableTx,
    InboxPriority, ReplayPolicy, ShardConfig, SqliteDurableTx, SubmitDraft, SubmitResult,
    DRAFT_FLUSH_BYTES_THRESHOLD,
};
use oka_store::{DbConfig, EventRingHub, WorkspaceDb, WorkspaceId};
use tempfile::tempdir;

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let chunk_size = DRAFT_FLUSH_BYTES_THRESHOLD; // 4096 bytes
    let num_chunks = 50usize; // 50 * 4 KiB = 200 KiB
    let total_bytes = chunk_size * num_chunks;

    let dir = tempdir().unwrap();
    let (eff_tx, _eff_rx) = flume::unbounded();
    let hub = Arc::new(EventRingHub::default());
    let ws = WorkspaceId::new_v7();

    let mut cfg = ShardConfig::local(dir.path());
    cfg.evict_immediately_when_idle = false;
    let pool = CoreShardPool::start(
        cfg,
        eff_tx,
        Arc::clone(&hub),
        Arc::new(|_| (ReplayPolicy::Safe, false)),
    );

    let conv_id = pool
        .ensure_conversation(ws, ConversationAgentConfig::default())
        .await
        .unwrap();
    let SubmitResult::Started { task_id, .. } = pool
        .submit_input(
            ws,
            SubmitDraft {
                conversation_id: conv_id,
                content: Bytes::from_static(b"stream 200 KiB"),
                priority: InboxPriority::FollowUp,
                keep_on_abort: false,
                idempotency_key: None,
            },
        )
        .await
        .unwrap()
    else {
        panic!("expected Started");
    };

    let mut expected = Vec::with_capacity(total_bytes);
    let t0 = Instant::now();
    for i in 0..num_chunks {
        let fill = b'a' + (i % 26) as u8;
        let chunk = vec![fill; chunk_size];
        expected.extend_from_slice(&chunk);

        let commits_before = pool.stats.total_commits.load(Ordering::Acquire);
        pool.send(
            ws,
            CoreCommand::StreamDelta {
                ws,
                task_id,
                attempt: 1,
                delta: Bytes::from(chunk),
            },
        )
        .unwrap();

        // Wait for this 4 KiB flush commit to complete before sending the next chunk,
        // mirroring realistic streaming cadence across 4 KiB boundaries.
        while pool.stats.total_commits.load(Ordering::Acquire) == commits_before {
            std::thread::yield_now();
        }
    }
    let elapsed = t0.elapsed();

    let db_path = dir.path().join(format!("{ws}.sqlite"));
    let wal_path = dir.path().join(format!("{ws}.sqlite-wal"));
    let wal_bytes_before_shutdown = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);

    pool.shutdown();

    let db_bytes = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    let (docs_bytes, deltas_bytes, delta_rows, recovered_len) = db
        .atomic_tx_with_counters(|tx, counters| {
            let docs_bytes: i64 = tx
                .query_row(
                    "SELECT COALESCE(SUM(LENGTH(payload_blob)), 0) FROM durable_docs WHERE doc_kind = 'pi.draft'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let (deltas_bytes, delta_rows): (i64, i64) = tx
                .query_row(
                    "SELECT COALESCE(SUM(LENGTH(payload_blob)), 0), COUNT(*) FROM durable_doc_deltas WHERE doc_kind = 'pi.draft'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .unwrap();
            let dtx = SqliteDurableTx::new(tx, counters);
            let (ver, _seq, payload) = dtx
                .get_doc(DurableDocScope::Task, task_id.0, "pi.draft")
                .unwrap()
                .expect("pi.draft must exist");
            assert_eq!(ver, 1);
            assert_eq!(payload.as_ref(), expected.as_slice(), "recovered draft mismatch");
            Ok((docs_bytes, deltas_bytes, delta_rows, payload.len()))
        })
        .unwrap();

    println!("=== bench_draft_deltas ===");
    println!("streamed_bytes            : {total_bytes} ({num_chunks} x {chunk_size} B)");
    println!("recovered_bytes           : {recovered_len}");
    println!("shard_commit_time_ms      : {:.2}", elapsed.as_secs_f64() * 1000.0);
    println!("durable_docs_bytes        : {docs_bytes}");
    println!("durable_doc_deltas_bytes  : {deltas_bytes} ({delta_rows} rows)");
    println!("total_persisted_blob_bytes: {}", docs_bytes + deltas_bytes);
    println!("wal_bytes_pre_shutdown    : {wal_bytes_before_shutdown}");
    println!("sqlite_db_bytes           : {db_bytes}");
}
