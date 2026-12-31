//! Stage A Release Benchmark: `bench_snapshot_blake3`
//! Measures BOTH:
//!   - 64-file workspace baseline
//!   - 1,000-file workspace (~4 MB) scaling, packfile CAS, zero-syscall cache hits, and restore

use std::{fs, time::Instant};

use ignore::WalkBuilder;
use oka_runtime::WorkspaceSnapshotter;
use sha2::{Digest, Sha256};
use tempfile::tempdir;

fn bench_scale(file_count: usize) {
    let ws = tempdir().unwrap();
    let store = tempdir().unwrap();
    let payload_base = "oka-snapshot-benchmark-line-0123456789abcdef\n".repeat(90); // ~4 KB/file

    for i in 0..file_count {
        let sub = ws.path().join(format!("pkg_{:02}", i / 50));
        let _ = fs::create_dir_all(&sub);
        fs::write(sub.join(format!("file_{i:04}.txt")), format!("//{i}\n{payload_base}")).unwrap();
    }

    // Baseline: naive full-tree SHA-256 walk + hash.
    let sha_start = Instant::now();
    let mut sha_bytes = 0u64;
    let mut sha_files = 0usize;
    let mut buf = Vec::with_capacity(8192);
    for ent in WalkBuilder::new(ws.path()).build().flatten() {
        if ent.file_type().is_some_and(|ft| ft.is_file()) {
            buf.clear();
            buf.extend_from_slice(&fs::read(ent.path()).unwrap());
            let mut h = Sha256::new();
            h.update(&buf);
            let _ = h.finalize();
            sha_bytes += buf.len() as u64;
            sha_files += 1;
        }
    }
    let sha_ms = sha_start.elapsed().as_secs_f64() * 1000.0;

    // Cold blake3 packfile snapshot.
    let mut snap = WorkspaceSnapshotter::new(ws.path(), store.path()).unwrap();
    let cold_start = Instant::now();
    let (m1, s1) = snap.create_snapshot("cold", 1000).unwrap();
    let cold_ms = cold_start.elapsed().as_secs_f64() * 1000.0;

    // Mutate exactly 1 file and take incremental snapshot.
    fs::write(ws.path().join("pkg_00/file_0000.txt"), format!("//modified\n{payload_base}")).unwrap();
    let inc_start = Instant::now();
    let (_m2, s2) = snap.create_snapshot("inc_1", 2000).unwrap();
    let inc_ms = inc_start.elapsed().as_secs_f64() * 1000.0;

    // Mutate 5 files + add 5 extra files, measure restore latency.
    for i in 0..5 {
        fs::write(ws.path().join(format!("pkg_00/file_{i:04}.txt")), b"dirty").unwrap();
        fs::write(ws.path().join(format!("extra_{i}.tmp")), b"tmp").unwrap();
    }
    let rest_start = Instant::now();
    let rs = snap.restore_snapshot(&m1.id).unwrap();
    let rest_ms = rest_start.elapsed().as_secs_f64() * 1000.0;

    println!("=== bench_snapshot_blake3 (release, {file_count} files, {:.2} MB) ===", sha_bytes as f64 / (1024.0 * 1024.0));
    println!("sha256 full walk+hash : {sha_ms:7.2} ms ({sha_files} files)");
    println!("blake3 cold packfile  : {cold_ms:7.2} ms (hashed={}, objects={})", s1.hashed_files, s1.new_objects_written);
    println!("blake3 inc (1 dirty)  : {inc_ms:7.2} ms (hashed={}, cache_hits={}, objects={})", s2.hashed_files, s2.cache_hit_files, s2.new_objects_written);
    println!("restore (5 mod + 5 ex): {rest_ms:7.2} ms (restored={}, deleted={})", rs.restored_files, rs.deleted_extra_files);
}

fn main() {
    bench_scale(64);
    println!();
    bench_scale(1_000);

    let blob = vec![0x5au8; 4 * 1024 * 1024];
    let b3_cpu_start = Instant::now();
    for _ in 0..20 {
        std::hint::black_box(blake3::hash(&blob));
    }
    let b3_gbps = (4.0 * 20.0 / 1024.0) / b3_cpu_start.elapsed().as_secs_f64();

    let sha_cpu_start = Instant::now();
    for _ in 0..20 {
        let mut h = Sha256::new();
        h.update(&blob);
        std::hint::black_box(h.finalize());
    }
    let sha_gbps = (4.0 * 20.0 / 1024.0) / sha_cpu_start.elapsed().as_secs_f64();
    println!("CPU throughput (4MB)  : blake3={b3_gbps:.2} GB/s | sha256={sha_gbps:.2} GB/s ({:.1}x)", b3_gbps / sha_gbps.max(0.001));
}
