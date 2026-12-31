use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::{Duration, Instant},
};

use oka_durable::ShardConfig;
use oka_protocol::{ChatMessage, MessageRole, MessageStatus, ServerEvent, ServerMode};
use oka_server::{
    build_router, CspConfig, EmbedTokenSigner, HostPool, TenantQuota, DEFAULT_LOCAL_WORKSPACE_ID,
};
use oka_store::{read_event_log_after, ReplayResult};
use tempfile::tempdir;

fn sample_stream_event(stream_idx: usize, step: u64) -> ServerEvent {
    ServerEvent::MessageUpsert {
        message: ChatMessage {
            id: format!("msg_stream_{stream_idx}"),
            role: MessageRole::Assistant,
            status: MessageStatus::Streaming,
            created_at: 1_700_000_000_000 + step as i64,
            thinking: None,
            blocks: Vec::new(),
            attachments: Vec::new(),
            reactions: Vec::new(),
            task_id: Some(format!("task_{stream_idx}")),
            reply_to_id: None,
            source_channel: None,
            thread_id: Some(format!("thr_{stream_idx}")),
            reaction_version: None,
        },
    }
}

fn percentile_ms(samples: &mut [Duration], pct: f64) -> f64 {
    assert!(!samples.is_empty());
    samples.sort_unstable();
    let idx = ((samples.len() as f64 - 1.0) * pct).round() as usize;
    samples[idx.min(samples.len() - 1)].as_secs_f64() * 1000.0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publish_event_does_not_starve_two_worker_runtime_under_delayed_flush() {
    let dir = tempdir().unwrap();
    let mut cfg = ShardConfig::local(dir.path());
    cfg.shard_count = 1;
    cfg.simulated_flush_delay = Duration::from_millis(25);
    cfg.evict_immediately_when_idle = false;

    let (pool, _eff_rx) = HostPool::new_with_shard_config(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
        cfg,
    );
    let tenant = pool
        .get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();

    // Start local HTTP server to probe real route responsiveness alongside timer jitter.
    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let ring = pool.hub.get_or_create(tenant.ws_id);

    let stop = Arc::new(AtomicBool::new(false));
    let mut publishers = Vec::new();
    for stream_idx in 0..8usize {
        let pool_c = Arc::clone(&pool);
        let tenant_c = Arc::clone(&tenant);
        let stop_c = Arc::clone(&stop);
        publishers.push(tokio::spawn(async move {
            let mut step = 0u64;
            while !stop_c.load(Ordering::Relaxed) {
                let evt = sample_stream_event(stream_idx, step);
                pool_c.publish_event(&tenant_c, &evt).await;
                step += 1;
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            step
        }));
    }

    // Give publishers a brief head start so shard commits are in flight.
    tokio::time::sleep(Duration::from_millis(30)).await;

    // Concurrent probe: measure timer scheduling jitter and HTTP /health latency.
    let client = reqwest::Client::new();
    let health_url = format!("http://{addr}/health");
    let mut timer_jitters = Vec::with_capacity(40);
    let mut http_latencies = Vec::with_capacity(20);

    for i in 0..40usize {
        let target = Duration::from_millis(5);
        let t0 = Instant::now();
        tokio::time::sleep(target).await;
        let jitter = t0.elapsed().saturating_sub(target);
        timer_jitters.push(jitter);

        if i % 2 == 0 {
            let h0 = Instant::now();
            let resp = client.get(&health_url).send().await.unwrap();
            assert!(resp.status().is_success());
            http_latencies.push(h0.elapsed());
        }
    }

    stop.store(true, Ordering::Relaxed);
    let mut total_published = 0u64;
    for h in publishers {
        total_published += h.await.unwrap();
    }
    server_handle.abort();

    assert!(total_published > 0, "publishers must emit events");

    let timer_p99_ms = percentile_ms(&mut timer_jitters, 0.99);
    let http_p99_ms = percentile_ms(&mut http_latencies, 0.99);
    eprintln!(
        "[2-worker regression] published={total_published} timer_p99={timer_p99_ms:.2}ms http_p99={http_p99_ms:.2}ms"
    );

    // With 25ms simulated_flush_delay and 2 Tokio workers, blocking publish_event stalls both
    // workers for >=25ms per commit, pushing timer & HTTP p99 far above 20ms.
    assert!(
        timer_p99_ms < 20.0,
        "Tokio timer probe starved under delayed shard flushes: p99={timer_p99_ms:.2}ms"
    );
    assert!(
        http_p99_ms < 20.0,
        "HTTP /health probe starved under delayed shard flushes: p99={http_p99_ms:.2}ms"
    );

    // Durability-before-delivery check: every event in EventRing must already
    // be durably persisted in SQLite event_log with matching seq.
    let ring_seqs: Vec<u64> = match ring.replay_after(0) {
        ReplayResult::Frames(frames) => frames.into_iter().map(|f| f.seq).collect(),
        ReplayResult::GapDetected { .. } => Vec::new(),
    };
    assert!(!ring_seqs.is_empty(), "EventRing must have delivered events");
    let logged_rows = pool
        .tenant_tx(&tenant, move |tx, _, _| read_event_log_after(tx, 0, 10_000))
        .await
        .unwrap();
    let logged_seqs: std::collections::HashSet<u64> =
        logged_rows.iter().map(|(seq, _, _)| *seq).collect();
    for seq in &ring_seqs {
        assert!(
            logged_seqs.contains(seq),
            "EventRing delivered seq={seq} missing from durable event_log"
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn bench_16_streams_55ms_with_10ms_flush_delay() {
    let dir = tempdir().unwrap();
    let mut cfg = ShardConfig::local(dir.path());
    cfg.shard_count = 1;
    cfg.simulated_flush_delay = Duration::from_millis(10);
    cfg.evict_immediately_when_idle = false;

    let (pool, _eff_rx) = HostPool::new_with_shard_config(
        ServerMode::Local,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
        cfg,
    );
    let tenant = pool
        .get_or_open_tenant(DEFAULT_LOCAL_WORKSPACE_ID)
        .await
        .unwrap();

    let app = build_router(Arc::clone(&pool));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let stop = Arc::new(AtomicBool::new(false));
    let published = Arc::new(AtomicU64::new(0));
    let start = Instant::now();

    let mut streams = Vec::new();
    for stream_idx in 0..16usize {
        let pool_c = Arc::clone(&pool);
        let tenant_c = Arc::clone(&tenant);
        let stop_c = Arc::clone(&stop);
        let published_c = Arc::clone(&published);
        streams.push(tokio::spawn(async move {
            let mut ticker = tokio::time::interval(Duration::from_millis(55));
            let mut step = 0u64;
            while !stop_c.load(Ordering::Relaxed) {
                ticker.tick().await;
                let evt = sample_stream_event(stream_idx, step);
                pool_c.publish_event(&tenant_c, &evt).await;
                published_c.fetch_add(1, Ordering::Relaxed);
                step += 1;
            }
        }));
    }

    let client = reqwest::Client::new();
    let health_url = format!("http://{addr}/health");
    let mut timer_jitters = Vec::new();
    let mut http_latencies = Vec::new();

    let deadline = Instant::now() + Duration::from_millis(1200);
    while Instant::now() < deadline {
        let target = Duration::from_millis(10);
        let t0 = Instant::now();
        tokio::time::sleep(target).await;
        timer_jitters.push(t0.elapsed().saturating_sub(target));

        let h0 = Instant::now();
        let resp = client.get(&health_url).send().await.unwrap();
        assert!(resp.status().is_success());
        http_latencies.push(h0.elapsed());
    }

    stop.store(true, Ordering::Relaxed);
    for h in streams {
        let _ = h.await;
    }
    let elapsed = start.elapsed();
    server_handle.abort();

    let total = published.load(Ordering::Relaxed);
    let throughput = total as f64 / elapsed.as_secs_f64();
    let timer_p99 = percentile_ms(&mut timer_jitters, 0.99);
    let http_p99 = percentile_ms(&mut http_latencies, 0.99);
    eprintln!(
        "[bench 16x55ms flush=10ms] events={total} elapsed={:.2}s throughput={throughput:.1} ev/s timer_p99={timer_p99:.2}ms http_p99={http_p99:.2}ms samples(timer={}, http={})",
        elapsed.as_secs_f64(),
        timer_jitters.len(),
        http_latencies.len(),
    );
    assert!(
        timer_p99 < 25.0,
        "16-stream timer p99 jitter too high: {timer_p99:.2}ms"
    );
    assert!(
        http_p99 < 25.0,
        "16-stream HTTP /health p99 latency too high: {http_p99:.2}ms"
    );
}
