//! Layer 1 Benchmark: `bench_wire_context`.
//! Builds a ~100K-token conversation (200 entries x ~2KB) and measures 10 consecutive
//! request assemblies via `WirePrefixCache`. Red line: warm step < 100 us.

use std::time::Instant;

use oka_ai::{CanonicalEntry, CanonicalRole, ProviderApi, WirePrefixCache};
use oka_store::{ConversationId, EntryId};

fn main() {
    println!("=== bench_wire_context (release, ~100K-token WirePrefixCache) ===");
    let mut cache = WirePrefixCache::new();
    let conv = ConversationId(1);
    let tools = br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}},{"type":"function","function":{"name":"bash","parameters":{"type":"object"}}}]"#;
    let payload = "lorem ipsum dolor sit amet consectetur adipiscing elit ".repeat(38); // ~2KB (~500 tok)
    let mut entries: Vec<CanonicalEntry> = (1..=200u64)
        .map(|i| {
            let role = if i % 2 == 1 {
                CanonicalRole::User
            } else {
                CanonicalRole::Assistant
            };
            CanonicalEntry::text(EntryId(i), role, format!("msg {i}: {payload}"))
        })
        .collect();

    // Cold step (encodes prefix + all 200 entries once).
    let t_cold = Instant::now();
    let r0 = cache.assemble_request(
        conv,
        ProviderApi::OpenAiCompletions,
        "gpt-test",
        "You are oka, a durable personal assistant.",
        tools,
        &entries,
        Some("cwd=/work/oka rev=1"),
    );
    let cold_us = t_cold.elapsed().as_secs_f64() * 1_000_000.0;
    println!(
        "cold step (200 entries, {} bytes): {cold_us:.1} us | hits={} misses={}",
        r0.total_bytes, r0.cache_hits, r0.cache_misses
    );

    // 10 consecutive warm steps appending 1 entry & updating tail reminder each step.
    let mut warm_us = Vec::new();
    for step in 1..=10u64 {
        let next_id = 200 + step;
        entries.push(CanonicalEntry::text(
            EntryId(next_id),
            CanonicalRole::User,
            format!("step {step} follow-up message"),
        ));
        let reminder = format!("cwd=/work/oka rev={step} active_tasks=2");
        let t = Instant::now();
        let req = cache.assemble_request(
            conv,
            ProviderApi::OpenAiCompletions,
            "gpt-test",
            "You are oka, a durable personal assistant.",
            tools,
            &entries,
            Some(&reminder),
        );
        let us = t.elapsed().as_secs_f64() * 1_000_000.0;
        warm_us.push(us);
        assert_eq!(req.prefix_hash, r0.prefix_hash);
        assert_eq!(req.chunks[0], r0.chunks[0]); // Byte-identical KV-Cache prefix!
        assert_eq!(req.cache_misses, 1);
    }
    let avg_warm = warm_us.iter().sum::<f64>() / warm_us.len() as f64;
    let max_warm = warm_us.iter().copied().fold(0.0f64, f64::max);
    println!(
        "warm steps (avg over 10): {avg_warm:.2} us | max: {max_warm:.2} us (red line: < 100.0 us)"
    );
    assert!(avg_warm < 100.0, "warm WirePrefixCache assembly {avg_warm:.2} us exceeded 100 us red line");
}
