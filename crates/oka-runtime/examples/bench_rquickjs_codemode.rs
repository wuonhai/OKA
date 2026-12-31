//! Stage A Release Benchmark: `bench_rquickjs_codemode`
//! Benchmarks core CodeMode execution scenarios:
//!   - `Eval`: simple array reduce
//!   - `ParallelFanOut16`: Promise.all 16 parallel tool calls (memoized replay)
//!   - `DataTransform(200 rows)`: filter + group-by aggregation
//!
//! Plus Pi Durable N=200 CallMemo replay and suspend/resume RSS delta check.

use std::{sync::Arc, time::Instant};

use bytes::Bytes;
use oka_durable::current_process_rss_bytes;
use oka_runtime::{CodeModeConfig, CodeModeRunOutcome, CodeModeRunner};
use oka_store::ShortName;
use rustc_hash::FxHashMap;
use serde_json::json;

fn main() {
    let cfg = CodeModeConfig::default();
    let empty = Arc::new(FxHashMap::default());

    println!("=== bench_rquickjs_codemode (release, QuickJS-NG / rquickjs 0.15, TL runtime + custom ctx + direct json_parse) ===");

    // Warm up thread-local runtime once.
    let _ = CodeModeRunner::run_with_journal_arc("inspect(1)", 1, 1000, &empty, &cfg);

    // 1. Eval benchmark (mirrors Go BenchmarkCodeModeEval).
    let eval_script = "inspect([1,2,3,4].reduce((a,b)=>a+b,0))";
    let eval_iters = 500usize;
    let t0 = Instant::now();
    for _ in 0..eval_iters {
        let CodeModeRunOutcome::Completed { output, .. } =
            CodeModeRunner::run_with_journal_arc(eval_script, 1, 1000, &empty, &cfg)
        else {
            panic!("eval failed");
        };
        assert_eq!(output.as_ref(), b"10");
    }
    let eval_us = (t0.elapsed().as_secs_f64() * 1_000_000.0) / eval_iters as f64;
    println!("Eval ({eval_iters} iters)          : {eval_us:8.1} us/op");

    // 2. ParallelFanOut16 (mirrors Go BenchmarkCodeModeParallelFanOut16).
    let fanout_script = r#"
        const r = await Promise.all(Array.from({length: 16}, (_, i) => tools.read({i})));
        inspect(r.filter(x => x.data.i % 2 === 0).length);
    "#;
    let mut j16_map = FxHashMap::default();
    for i in 0..16 {
        j16_map.insert(
            ShortName::from(format!("seq:{i}:read")),
            Bytes::from(json!({ "data": { "i": i } }).to_string()),
        );
    }
    let j16 = Arc::new(j16_map);
    let fan_iters = 200usize;
    let t1 = Instant::now();
    for _ in 0..fan_iters {
        let CodeModeRunOutcome::Completed { output, .. } =
            CodeModeRunner::run_with_journal_arc(fanout_script, 1, 1000, &j16, &cfg)
        else {
            panic!("fanout failed");
        };
        assert_eq!(output.as_ref(), b"8");
    }
    let fan_us = (t1.elapsed().as_secs_f64() * 1_000_000.0) / fan_iters as f64;
    println!("ParallelFanOut16 ({fan_iters})   : {fan_us:8.1} us/op");

    // 3. DataTransform (200 rows, mirrors Go BenchmarkCodeModeDataTransform).
    let regions = ["east", "west", "north", "south"];
    let rows: Vec<_> = (0..200)
        .map(|i| json!({ "region": regions[i % 4], "amount": i + 1, "paid": i % 5 != 0 }))
        .collect();
    let mut j_rows_map = FxHashMap::default();
    j_rows_map.insert(
        ShortName::from("seq:0:orders"),
        Bytes::from(json!({ "data": rows }).to_string()),
    );
    let j_rows = Arc::new(j_rows_map);
    let tx_script = r#"
        const rows = (await tools.orders()).data;
        const totals = {};
        for (const row of rows.filter(r => r.paid)) {
            totals[row.region] = (totals[row.region] ?? 0) + row.amount;
        }
        inspect(totals);
    "#;
    let tx_iters = 200usize;
    let t2 = Instant::now();
    for _ in 0..tx_iters {
        let CodeModeRunOutcome::Completed { output, .. } =
            CodeModeRunner::run_with_journal_arc(tx_script, 1, 1000, &j_rows, &cfg)
        else {
            panic!("transform failed");
        };
        let v: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(v["east"], 4040);
    }
    let tx_us = (t2.elapsed().as_secs_f64() * 1_000_000.0) / tx_iters as f64;
    println!("DataTransform200 ({tx_iters})   : {tx_us:8.1} us/op");

    // 4. N=200 CallMemo replay inside rquickjs.
    let mut j200_map = FxHashMap::default();
    for i in 0..200 {
        j200_map.insert(
            ShortName::from(format!("seq:{i}:echo")),
            Bytes::from(json!({ "v": i }).to_string()),
        );
    }
    let j200 = Arc::new(j200_map);
    let n200_script = r#"
        let sum = 0;
        for (let i = 0; i < 200; i++) {
            sum += (await tools.echo({ i })).v;
        }
        inspect(sum);
    "#;
    let n200_iters = 50usize;
    let t3 = Instant::now();
    for _ in 0..n200_iters {
        let CodeModeRunOutcome::Completed { output, .. } =
            CodeModeRunner::run_with_journal_arc(n200_script, 1, 1000, &j200, &cfg)
        else {
            panic!("n200 failed");
        };
        assert_eq!(output.as_ref(), b"19900");
    }
    let n200_ms = (t3.elapsed().as_secs_f64() * 1000.0) / n200_iters as f64;
    println!("CallMemoReplay N=200  : {n200_ms:8.2} ms/op ({:.1} us/call)", (n200_ms * 1000.0) / 200.0);

    // 5. Suspend/drop zero-RAM RSS leak check across 500 cycles.
    let suspend_script = "const r = await tools.gated_a({}); inspect(r);";
    let rss_before = current_process_rss_bytes();
    for _ in 0..500 {
        let CodeModeRunOutcome::Suspend { pending_calls, .. } =
            CodeModeRunner::run_with_journal_arc(suspend_script, 1, 1000, &empty, &cfg)
        else {
            panic!("expected suspend");
        };
        assert_eq!(pending_calls.len(), 1);
    }
    let rss_after = current_process_rss_bytes();
    let delta_mb = (rss_after as i64 - rss_before as i64) as f64 / (1024.0 * 1024.0);
    println!("500 Suspend/Drop RSS  : before={:.2} MB after={:.2} MB delta={delta_mb:+.2} MB",
        rss_before as f64 / (1024.0 * 1024.0),
        rss_after as f64 / (1024.0 * 1024.0));
}
