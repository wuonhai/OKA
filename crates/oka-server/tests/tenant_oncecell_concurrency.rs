use std::{
    sync::{mpsc, Arc},
    time::{Duration, Instant},
};

use oka_durable::ShardConfig;
use oka_protocol::ServerMode;
use oka_server::{now_ms, CspConfig, EmbedTokenSigner, HostPool, TenantQuota};
use oka_store::WorkspaceId;
use tempfile::tempdir;

fn make_pool(data_dir: &std::path::Path, simulated_flush_delay: Duration) -> Arc<HostPool> {
    let mut shard_cfg = ShardConfig::server(data_dir);
    shard_cfg.simulated_flush_delay = simulated_flush_delay;
    shard_cfg.evict_immediately_when_idle = false;
    let signer = EmbedTokenSigner::from_secret(b"tenant-oncecell-test-secret-32by");
    let (pool, _eff_rx) = HostPool::new_with_shard_config(
        ServerMode::Server,
        data_dir.to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        signer,
        shard_cfg,
    );
    pool
}

/// Regression test: starting a slow cold open for workspace A must not block
/// workspace B's `get_or_open_tenant`. Fails deterministically if a global
/// write lock is held across tenant initialization.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn active_tenant_not_blocked_by_slow_cold_open() {
    let dir = tempdir().unwrap();
    let pool = make_pool(dir.path(), Duration::ZERO);
    let ws_a = WorkspaceId(0xA001);
    let ws_b = WorkspaceId(0xB001);

    // Pre-open workspace B so it is active.
    let tenant_b_initial = pool.get_or_open_tenant(ws_b).await.unwrap();

    // Hold workspace A's shard thread inside a transaction so workspace A's
    // cold open stalls deterministically mid-initialization.
    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let gate_handle = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move {
            let _ = pool
                .core
                .run_in_tx(ws_a, move |_tx, _counters, _actions| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    Ok(())
                })
                .await;
        }
    });
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("gate tx should enter shard");

    // Start cold open for workspace A; it will block awaiting ws_a's shard.
    let open_a = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move { pool.get_or_open_tenant(ws_a).await }
    });

    // Give open_a time to enter get_or_open_tenant and queue behind the gate tx.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(
        !open_a.is_finished(),
        "workspace A cold open must still be in progress"
    );

    // Workspace B lookup must complete immediately without waiting for workspace A.
    let started = Instant::now();
    let tenant_b_during = tokio::time::timeout(
        Duration::from_millis(100),
        pool.get_or_open_tenant(ws_b),
    )
    .await
    .expect("workspace B lookup timed out — global tenant lock is held during cold open")
    .expect("workspace B lookup should succeed");
    let elapsed = started.elapsed();

    assert!(Arc::ptr_eq(&tenant_b_initial, &tenant_b_during));
    assert!(
        !open_a.is_finished(),
        "workspace A should still be initializing after workspace B completed in {elapsed:?}"
    );

    // Inspecting tenant_count / loaded_tenants / evict_idle_tenants must also
    // succeed immediately and ignore the uninitialized workspace A cell.
    assert_eq!(pool.tenant_count().await, 1);
    let loaded = pool.loaded_tenants().await;
    assert_eq!(loaded.len(), 1);
    assert_eq!(loaded[0].ws_id, ws_b);

    // Release workspace A's shard gate and confirm it finishes cleanly.
    let _ = release_tx.send(());
    let _ = gate_handle.await;
    let tenant_a = open_a.await.unwrap().expect("workspace A open should succeed");
    assert_eq!(tenant_a.ws_id, ws_a);
    assert_eq!(pool.tenant_count().await, 2);
}

/// Concurrent cold opens for the same WorkspaceId must share a single OnceCell,
/// execute SQLite initialization once, and return Arc::ptr_eq TenantState instances.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_cold_opens_same_workspace_single_flight() {
    let dir = tempdir().unwrap();
    let pool = make_pool(dir.path(), Duration::ZERO);
    let ws = WorkspaceId(0xC001);

    let (entered_tx, entered_rx) = mpsc::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let gate_handle = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move {
            let _ = pool
                .core
                .run_in_tx(ws, move |_tx, _counters, _actions| {
                    let _ = entered_tx.send(());
                    let _ = release_rx.recv();
                    Ok(())
                })
                .await;
        }
    });
    entered_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("gate tx should enter shard");

    let open_1 = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move { pool.get_or_open_tenant(ws).await }
    });
    let open_2 = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move { pool.get_or_open_tenant(ws).await }
    });

    tokio::time::sleep(Duration::from_millis(50)).await;
    let _ = release_tx.send(());
    let _ = gate_handle.await;

    let t1 = open_1.await.unwrap().expect("first cold open should succeed");
    let t2 = open_2.await.unwrap().expect("second cold open should succeed");
    assert!(
        Arc::ptr_eq(&t1, &t2),
        "concurrent cold opens must return the exact same Arc<TenantState>"
    );

    // Verify SQLite initialization created exactly one conversation.
    let conv_count: i64 = pool
        .tenant_tx(&t1, |tx, _, _| {
            let n: i64 = tx.query_row("SELECT COUNT(*) FROM conversations", [], |r| r.get(0))?;
            Ok(n)
        })
        .await
        .unwrap();
    assert_eq!(conv_count, 1, "SQLite initialization should run once");
}

/// Failed initialization must remove the uninitialized OnceCell from the map
/// so subsequent attempts can succeed once the underlying error is resolved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn failed_open_cleans_up_uninitialized_cell() {
    let dir = tempdir().unwrap();
    let pool = make_pool(dir.path(), Duration::ZERO);
    let ws_fail = WorkspaceId(0xF001);

    // Create a regular file where snaps_{ws_id} directory is expected so
    // LocalExecutionEnv::with_snapshot_dir fails.
    let snap_blocker = dir.path().join(format!("snaps_{ws_fail}"));
    std::fs::write(&snap_blocker, b"not-a-directory").unwrap();

    let err = pool.get_or_open_tenant(ws_fail).await;
    assert!(err.is_err(), "open should fail when snapshot dir is a file");
    assert_eq!(pool.tenant_count().await, 0);

    // Remove the blocking file and verify a subsequent open succeeds cleanly.
    std::fs::remove_file(&snap_blocker).unwrap();
    let tenant = pool
        .get_or_open_tenant(ws_fail)
        .await
        .expect("subsequent open should succeed after cleanup");
    assert_eq!(tenant.ws_id, ws_fail);
    assert_eq!(pool.tenant_count().await, 1);
}

/// Benchmark verification: seed one large cold workspace and one active workspace,
/// use a 50ms `simulated_flush_delay` in `ShardConfig`, and measure p99 latency of
/// 100 active-tenant `get_or_open_tenant` calls while opening the cold workspace.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn benchmark_active_tenant_p99_during_cold_open() {
    let dir = tempdir().unwrap();
    let ws_cold = WorkspaceId(0xD001);
    let ws_active = WorkspaceId(0xD002);

    // Step 1: Seed a large cold workspace (hundreds of messages across threads) with zero delay,
    // then evict it so it must reload from SQLite on next open.
    {
        let seed_pool = make_pool(dir.path(), Duration::ZERO);
        let cold_tenant = seed_pool.get_or_open_tenant(ws_cold).await.unwrap();
        let ts = now_ms();
        seed_pool
            .tenant_tx(&cold_tenant, move |tx, _, _| {
                for i in 0..500_i64 {
                    let blocks = format!(
                        r#"[{{"type":"markdown","text":"seeded message payload {i} with enough content to exercise workspace domain load"}}]"#
                    );
                    tx.execute(
                        "INSERT OR IGNORE INTO chat_messages (id, thread_id, role, status, created_at, seq_order, blocks_json, attachments_json, reactions_json) VALUES (?1, 'main', 'user', 'done', ?2, ?3, ?4, '[]', '[]')",
                        rusqlite::params![format!("m_{i}"), ts + i, i, blocks],
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();
        let _ = seed_pool.evict_idle_tenants(now_ms() + 10_000_000, 0).await;
    }

    // Step 2: Open a pool with 50ms simulated_flush_delay and warm up ws_active.
    let pool = make_pool(dir.path(), Duration::from_millis(50));
    let _active = pool.get_or_open_tenant(ws_active).await.unwrap();

    // Step 3: Start cold open for ws_cold, then measure 100 active-tenant lookups.
    let cold_handle = tokio::spawn({
        let pool = Arc::clone(&pool);
        async move { pool.get_or_open_tenant(ws_cold).await }
    });

    // Brief yield so cold_handle enters get_or_open_tenant first.
    tokio::time::sleep(Duration::from_millis(5)).await;

    let mut handles = Vec::with_capacity(100);
    for _ in 0..100 {
        let pool = Arc::clone(&pool);
        handles.push(tokio::spawn(async move {
            let t0 = Instant::now();
            let t = pool.get_or_open_tenant(ws_active).await.unwrap();
            assert_eq!(t.ws_id, ws_active);
            t0.elapsed().as_micros()
        }));
    }

    let mut latencies_us = Vec::with_capacity(100);
    for h in handles {
        latencies_us.push(h.await.unwrap());
    }

    let cold_tenant = cold_handle.await.unwrap().unwrap();
    assert_eq!(cold_tenant.ws_id, ws_cold);

    latencies_us.sort_unstable();
    let p50_us = latencies_us[49];
    let p99_us = latencies_us[98];
    let max_us = latencies_us[99];
    eprintln!(
        "BENCH active-tenant get_or_open_tenant during cold open (50ms flush delay): p50={}us p99={}us max={}us",
        p50_us, p99_us, max_us
    );
    assert!(
        p99_us < 1_000,
        "expected sub-millisecond active-tenant p99, got {p99_us}us (max {max_us}us)"
    );
}
