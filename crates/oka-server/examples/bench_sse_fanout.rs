//! Stage B Release Benchmark: `bench_sse_fanout`
//! 128 concurrent subscribers fanning out 2,000 pre-encoded `Bytes` SSE frames
//! via a single `EventRing` (zero repeated serialization, zero byte copy).

use std::{sync::Arc, time::Instant};

use oka_store::{format_sse_frame, EventRingHub, ReplayResult, WorkspaceId};
use tokio::task::JoinSet;

#[tokio::main]
async fn main() {
    let subs = 128usize;
    let frames = 2_000usize;
    let hub = Arc::new(EventRingHub::new(4096, 16 * 1024 * 1024));
    let ws = WorkspaceId::new_v7();
    let ring = hub.get_or_create(ws);

    let payload = br#"{"type":"message.upsert","payload":{"id":"m1","text":"streaming delta payload"}}"#;
    let mut listeners = JoinSet::new();
    for _ in 0..subs {
        let r = Arc::clone(&ring);
        r.add_subscriber();
        listeners.spawn(async move {
            let mut cursor = 0u64;
            let mut received = 0usize;
            while cursor < frames as u64 {
                if let ReplayResult::Frames(batch) = r.replay_after(cursor) {
                    if !batch.is_empty() {
                        for f in batch {
                            cursor = cursor.max(f.seq);
                            received += 1;
                        }
                        continue;
                    }
                }
                r.notified().await;
            }
            r.remove_subscriber();
            received
        });
    }

    // Give subscribers a brief moment to register on Notify.
    tokio::task::yield_now().await;

    let start = Instant::now();
    for seq in 1..=(frames as u64) {
        let frame = format_sse_frame("oka", seq, payload);
        ring.publish(seq, frame);
    }

    let mut total_delivered = 0usize;
    while let Some(res) = listeners.join_next().await {
        total_delivered += res.unwrap();
    }
    let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
    let deliveries_per_s = total_delivered as f64 / (elapsed_ms / 1000.0);

    println!("=== bench_sse_fanout (release, {subs} subscribers x {frames} frames) ===");
    println!("total deliveries : {total_delivered}");
    println!("elapsed          : {elapsed_ms:.2} ms ({:.0} deliveries/s, {:.2} M/s)",
        deliveries_per_s, deliveries_per_s / 1_000_000.0);
}
