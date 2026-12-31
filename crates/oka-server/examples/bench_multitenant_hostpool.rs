//! Stage B Release Benchmark: `bench_multitenant_hostpool`
//! Cold-opens 100 isolated tenant workspaces, ingests triggers & events,
//! then evicts all idle tenants and reports RSS before/peak/after reclaim.

use std::time::Instant;

use oka_durable::current_process_rss_bytes;
use oka_protocol::ServerMode;
use oka_server::{now_ms, CspConfig, EmbedTokenSigner, HostPool, TenantQuota};
use oka_store::WorkspaceId;
use tempfile::tempdir;

#[tokio::main]
async fn main() {
    let dir = tempdir().unwrap();
    let count = 100usize;
    let (pool, _eff_rx) = HostPool::new(
        ServerMode::Server,
        dir.path().to_path_buf(),
        TenantQuota::default(),
        CspConfig::default(),
        EmbedTokenSigner::random(),
    );

    let rss_start = current_process_rss_bytes();
    let open_start = Instant::now();
    let mut ids = Vec::with_capacity(count);
    for _ in 0..count {
        let ws = WorkspaceId::new_v7();
        let _t = pool.get_or_open_tenant(ws).await.unwrap();
        ids.push(ws);
    }
    let open_ms = open_start.elapsed().as_secs_f64() * 1000.0;
    let rss_peak = current_process_rss_bytes();

    let evict_start = Instant::now();
    let evicted = pool.evict_idle_tenants(now_ms() + 10_000, 1000).await;
    let evict_ms = evict_start.elapsed().as_secs_f64() * 1000.0;
    let rss_after = current_process_rss_bytes();

    println!("=== bench_multitenant_hostpool (release, {count} isolated tenants) ===");
    println!("open {count} tenants   : {open_ms:7.2} ms ({:.2} ms/tenant)", open_ms / count as f64);
    println!("evict {evicted} tenants  : {evict_ms:7.2} ms (remaining={})", pool.tenant_count().await);
    println!(
        "RSS start={:.2} MB | peak={:.2} MB (+{:.2} MB) | after={:.2} MB (+{:.2} MB)",
        rss_start as f64 / (1024.0 * 1024.0),
        rss_peak as f64 / (1024.0 * 1024.0),
        (rss_peak as i64 - rss_start as i64) as f64 / (1024.0 * 1024.0),
        rss_after as f64 / (1024.0 * 1024.0),
        (rss_after as i64 - rss_start as i64) as f64 / (1024.0 * 1024.0),
    );
}
