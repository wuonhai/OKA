//! Stage B Release Benchmark: `bench_governor_sqlite`
//! Ingests 5,000 triggers across 100 threads (mix of Track A follow-up storms +
//! Track B evaluations + Outbox enqueue/poll/sent) on real SQLite WAL `SqliteGovernorTx`.

use std::time::Instant;

use oka_governor::{
    AcceptMode, AdmissionChoice, AdmissionRow, AdmissionTable, GovernorEngine, GovernorTx, Policy,
    RouteDecision, RuleDef, SourcePolicy, TriggerInput,
};
use oka_server::SqliteGovernorTx;
use oka_store::{DbConfig, ShortName, WorkspaceDb, WorkspaceId};
use rustc_hash::{FxHashMap, FxHashSet};
use tempfile::tempdir;

fn main() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("bench_gov.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    let mut allow = FxHashSet::default();
    allow.insert(ShortName::const_new("alice"));
    let mut sources = FxHashMap::default();
    sources.insert(
        ShortName::const_new("feishu"),
        SourcePolicy {
            allowlist: allow,
            bot_allowlist: FxHashSet::default(),
            admission: AdmissionTable {
                rows: FxHashMap::default(),
                default_row: AdmissionRow {
                    listed_unaddressed: AdmissionChoice::Inferred,
                    unlisted_addressed: AdmissionChoice::Ignore,
                    unlisted_unaddressed: AdmissionChoice::Ignore,
                },
            },
            receive_all_scopes: FxHashSet::default(),
            ..Default::default()
        },
    );
    let policy = Policy::new(
        AcceptMode::Auto,
        sources,
        vec![RuleDef {
            name: ShortName::const_new("auto_fix"),
            enabled: true,
            instructions: "auto fix".into(),
        }],
        30_000,
    );

    // Seed policy + 50 Track A subscribed tickets (threads 0..50); threads 50..100 remain unsubscribed (Track B).
    db.atomic_tx_with_counters(|tx, counters| {
        let mut gtx = SqliteGovernorTx::load(tx, counters)?;
        gtx.set_policy(policy);
        for t in 0..50u64 {
            GovernorEngine::receive_trigger(
                &mut gtx,
                TriggerInput {
                    source_id: ShortName::const_new("feishu"),
                    scope: ShortName::const_new("eng"),
                    external_id: ShortName::from(format!("seed-{t}")),
                    thread_key: ShortName::from(format!("th-{t}")),
                    secondary_threads: smallvec::SmallVec::new(),
                    actor_id: ShortName::const_new("alice"),
                    actor_is_bot: false,
                    addressed: true,
                    is_self_origin: false,
                    payload_text: "seed".into(),
                    channel_key: ShortName::const_new("feishu:eng"),
                },
                t as i64,
            );
        }
        let evals = GovernorEngine::evaluate_due(&mut gtx, 1000);
        for ev in evals {
            let _ = GovernorEngine::decide(
                &mut gtx,
                ev.id,
                ev.policy_version,
                RouteDecision::Accept {
                    title: format!("Ticket {}", ev.thread_id.0),
                    matched_rules: smallvec::smallvec![ShortName::const_new("auto_fix")],
                    ack_message: Some("ack".into()),
                },
                1001,
            );
        }
        gtx.finish()?;
        Ok(())
    })
    .unwrap();

    // Benchmark 5,000 triggers split 50/50 between Track A (subscribed threads 0..50) and
    // Track B (fresh threads 50..100 triggering evaluate_due + candidate_delivered + decide).
    let total = 5_000usize;
    let batch = 50usize;
    let start = Instant::now();
    let mut track_a = 0usize;
    let mut track_b_evals = 0usize;
    for base in (0..total).step_by(batch) {
        let (a_cnt, b_cnt) = db
            .atomic_tx_with_counters(|tx, counters| {
                let mut gtx = SqliteGovernorTx::load(tx, counters)?;
                let mut a_local = 0usize;
                for i in base..(base + batch) {
                    let is_track_a = (i % 2) == 0;
                    let th_key = if is_track_a {
                        format!("th-{}", (i / 2) % 50)
                    } else {
                        format!("tb-{i}")
                    };
                    let out = GovernorEngine::receive_trigger(
                        &mut gtx,
                        TriggerInput {
                            source_id: ShortName::const_new("feishu"),
                            scope: ShortName::const_new("eng"),
                            external_id: ShortName::from(format!("storm-{i}")),
                            thread_key: ShortName::from(th_key),
                            secondary_threads: smallvec::SmallVec::new(),
                            actor_id: ShortName::const_new("alice"),
                            actor_is_bot: false,
                            addressed: true,
                            is_self_origin: false,
                            payload_text: "follow up status?".into(),
                            channel_key: ShortName::const_new("feishu:eng"),
                        },
                        2000 + i as i64,
                    );
                    if matches!(out, oka_governor::IngestOutcome::DeliveredToTickets { .. }) {
                        a_local += 1;
                    }
                }
                let evals = GovernorEngine::evaluate_due(&mut gtx, 3000 + base as i64);
                let b_local = evals.len();
                for ev in evals {
                    GovernorEngine::candidate_delivered(&mut gtx, ev.id, 3001 + base as i64)
                        .expect("deliver eval");
                    let _ = GovernorEngine::decide(
                        &mut gtx,
                        ev.id,
                        ev.policy_version,
                        RouteDecision::Ignore {
                            reason: "bench_skip".into(),
                            would_accept: false,
                        },
                        3002 + base as i64,
                    );
                }
                gtx.finish()?;
                Ok((a_local, b_local))
            })
            .unwrap();
        track_a += a_cnt;
        track_b_evals += b_cnt;
    }
    let ingest_ms = start.elapsed().as_secs_f64() * 1000.0;

    let outbox_start = Instant::now();
    let sent = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut gtx = SqliteGovernorTx::load(tx, counters)?;
            let due = GovernorEngine::outbox_poll_due(&gtx, 10_000);
            let mut n = 0usize;
            for r in due {
                if GovernorEngine::outbox_mark_sent(&mut gtx, r.id).is_ok() {
                    n += 1;
                }
            }
            gtx.finish()?;
            Ok(n)
        })
        .unwrap();
    let outbox_ms = outbox_start.elapsed().as_secs_f64() * 1000.0;

    println!("=== bench_governor_sqlite (release, {total} mixed Track A={track_a} / Track B={track_b_evals}, batch={batch}) ===");
    println!("mixed ingest+eval {total} : {ingest_ms:7.2} ms ({:.0} triggers/s, {:.1} us/trigger)",
        total as f64 / (ingest_ms / 1000.0),
        (ingest_ms * 1000.0) / total as f64);
    println!("drain {sent} outbox      : {outbox_ms:7.2} ms");
}
