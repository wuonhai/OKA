use oka_ai::{CanonicalEntry, CanonicalRole};
use oka_durable::{
    ConversationAgentConfig, DurableDocScope, DurableEngine, DurableTx, EntryKind, EntryRecord,
    ParkCondition, SqliteDurableTx,
};
use oka_store::{read_event_log_after, DbConfig, EntryId, Seq, WorkspaceDb, WorkspaceId};
use tempfile::tempdir;

#[test]
fn sqlite_out_of_order_seq_and_fork_order_preserve_causal_history() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("conformance.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    let (leaf_conv, expected_texts) = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            let c1 = DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0)
                .unwrap();
            let c2 = DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 1)
                .unwrap();

            // Interleave entries between c1 and c2 so `seq` has gaps on c1.
            let mut fork_anchor = EntryId(0);
            for (step, who) in [(1, c1.id), (2, c2.id), (3, c1.id), (4, c2.id), (5, c1.id)] {
                let seq = dtx.alloc_seq().unwrap();
                let eid = dtx.alloc_entry_id().unwrap();
                if who == c1.id && step == 3 {
                    fork_anchor = eid;
                }
                dtx.append_entry(&EntryRecord {
                    id: eid,
                    conversation_id: who,
                    seq,
                    kind: EntryKind::User,
                    token_est: 4,
                    by_task_id: None,
                    canonical: CanonicalEntry::text(eid, CanonicalRole::User, format!("step-{step}")),
                    created_at: step,
                })
                .unwrap();
            }

            // Fork at `step-3` (`fork_anchor`): history must include step-1, step-3, and NOT step-5!
            let fork = DurableEngine::fork_conversation(&mut dtx, c1.id, fork_anchor, None, 10).unwrap();
            let seq_f = dtx.alloc_seq().unwrap();
            let eid_f = dtx.alloc_entry_id().unwrap();
            dtx.append_entry(&EntryRecord {
                id: eid_f,
                conversation_id: fork.id,
                seq: seq_f,
                kind: EntryKind::Assistant,
                token_est: 4,
                by_task_id: None,
                canonical: CanonicalEntry::text(eid_f, CanonicalRole::Assistant, "fork-leaf"),
                created_at: 11,
            })
            .unwrap();
            Ok((fork.id, vec!["step-1".to_string(), "step-3".to_string(), "fork-leaf".to_string()]))
        })
        .unwrap();

    db.atomic_tx_with_counters(|tx, counters| {
        let dtx = SqliteDurableTx::new(tx, counters);
        let ctx = DurableEngine::load_conversation_context(&dtx, leaf_conv).unwrap();
        let texts: Vec<String> = ctx
            .into_iter()
            .map(|e| match &e.canonical.blocks[0] {
                oka_ai::CanonicalBlock::Text(b) => String::from_utf8_lossy(b).into_owned(),
                _ => panic!("expected text"),
            })
            .collect();
        assert_eq!(texts, expected_texts);
        Ok(())
    })
    .unwrap();
}

#[test]
fn sqlite_atomic_rollback_reverts_multi_table_writes_and_counters() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("rollback.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    let conv_id = db
        .atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            Ok(DurableEngine::create_conversation(&mut dtx, ConversationAgentConfig::default(), None, 0)
                .unwrap()
                .id)
        })
        .unwrap();

    let err_res: Result<(), oka_store::StoreError> = db.atomic_tx_with_counters(|tx, counters| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        let seq = dtx.alloc_seq().unwrap();
        let eid = dtx.alloc_entry_id().unwrap();
        dtx.append_entry(&EntryRecord {
            id: eid,
            conversation_id: conv_id,
            seq,
            kind: EntryKind::User,
            token_est: 4,
            by_task_id: None,
            canonical: CanonicalEntry::text(eid, CanonicalRole::User, "should-rollback"),
            created_at: 100,
        })
        .unwrap();
        let tid = DurableEngine::spawn_parked_task(
            &mut dtx,
            conv_id,
            None,
            ParkCondition::Timer { until_ms: 9999 },
            false,
            100,
        )
        .unwrap();
        dtx.put_doc(DurableDocScope::Task, tid.0, "k", 1, seq, b"secret").unwrap();
        Err(oka_store::StoreError::Conflict("simulated mid-tx failure".into()))
    });
    assert!(err_res.is_err());

    // After rollback: ZERO entries, ZERO live tasks, ZERO docs, and reopened counters stayed clean!
    drop(db);
    let mut db2 = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db2.atomic_tx_with_counters(|tx, counters| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        assert!(dtx.list_entries_for_conversation(conv_id, None).unwrap().is_empty());
        assert!(dtx.live_tasks().unwrap().is_empty());
        assert_eq!(dtx.earliest_wake_at().unwrap(), None);
        // Next allocated entry ID MUST still start cleanly after rollback (ID 1 reused safely).
        let eid = dtx.alloc_entry_id().unwrap();
        assert_eq!(eid, EntryId(1));
        Ok(())
    })
    .unwrap();
}

#[test]
fn sqlite_event_cursor_pagination_and_counters_survive_interleaved_appends_and_reopen() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("cursor.sqlite");
    let ws = WorkspaceId::new_v7();
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();

    db.atomic_tx_with_counters(|tx, counters| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        for i in 1..=5u64 {
            let seq = dtx.alloc_seq().unwrap();
            dtx.append_event(seq, "msg", format!("ev-{i}").as_bytes(), i as i64)
                .unwrap();
        }
        Ok(())
    })
    .unwrap();

    let ro = db.read_only_handle().unwrap();
    let page1 = read_event_log_after(&ro, 0, 2).unwrap();
    assert_eq!(page1.len(), 2);
    assert_eq!((page1[0].0, page1[1].0), (1, 2));

    // Append more events between pages -> cursor stays monotonic with zero skips or duplicates.
    db.atomic_tx_with_counters(|tx, counters| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        for i in 6..=8u64 {
            let seq = dtx.alloc_seq().unwrap();
            dtx.append_event(seq, "msg", format!("ev-{i}").as_bytes(), i as i64)
                .unwrap();
        }
        Ok(())
    })
    .unwrap();

    let mut seen = page1.iter().map(|r| r.0).collect::<Vec<_>>();
    let mut cursor = page1.last().unwrap().0;
    loop {
        let next = read_event_log_after(&ro, cursor, 2).unwrap();
        if next.is_empty() {
            break;
        }
        for row in next {
            assert!(row.0 > cursor);
            cursor = row.0;
            seen.push(row.0);
        }
    }
    drop(ro);
    assert_eq!(seen, vec![1, 2, 3, 4, 5, 6, 7, 8]);

    // Close & reopen DB: next allocated Seq must be strictly > 8 (never reset!).
    drop(db);
    let mut db2 = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db2.atomic_tx_with_counters(|tx, counters| {
        let mut dtx = SqliteDurableTx::new(tx, counters);
        let next_s = dtx.alloc_seq().unwrap();
        assert!(next_s >= Seq(9), "reopened seq counter must stay > max existing seq, got {next_s:?}");
        Ok(())
    })
    .unwrap();
}

#[test]
fn durable_doc_rewindable_delta_chain_as_of_and_tail_replay() {
    fn exercise<T: DurableTx>(dtx: &mut T) {
        let scope = DurableDocScope::Conversation;
        let scope_id = 42u64;
        let kind = "pi.notes";

        // Snapshot at seq 10
        dtx.put_doc(scope, scope_id, kind, 1, Seq(10), b"base").unwrap();
        // Deltas at seq 12 and 15
        dtx.append_doc_delta(scope, scope_id, kind, 1, Seq(12), b"+a").unwrap();
        dtx.append_doc_delta(scope, scope_id, kind, 1, Seq(15), b"+b").unwrap();
        // Compacted snapshot at seq 20
        dtx.put_doc(scope, scope_id, kind, 2, Seq(20), b"base+a+b").unwrap();
        // Delta after snapshot at seq 25
        dtx.append_doc_delta(scope, scope_id, kind, 2, Seq(25), b"+c").unwrap();

        let fold = |chain: oka_durable::DurableDocChain| -> String {
            chain.replay(String::new(), |acc, entry| {
                if entry.is_snapshot {
                    acc.clear();
                }
                acc.push_str(std::str::from_utf8(&entry.payload).unwrap());
            })
        };

        // Before first write -> None
        assert_eq!(dtx.get_doc_as_of(scope, scope_id, kind, Seq(9)).unwrap(), None);

        // Historical asOf queries reconstruct exact prior points in time
        let c10 = dtx.get_doc_as_of(scope, scope_id, kind, Seq(10)).unwrap().unwrap();
        assert_eq!(c10.deltas.len(), 0);
        assert_eq!(fold(c10), "base");

        let c13 = dtx.get_doc_as_of(scope, scope_id, kind, Seq(13)).unwrap().unwrap();
        assert_eq!(c13.base.as_ref().unwrap().seq, Seq(10));
        assert_eq!(c13.deltas.len(), 1);
        assert_eq!(fold(c13), "base+a");

        let c19 = dtx.get_doc_as_of(scope, scope_id, kind, Seq(19)).unwrap().unwrap();
        assert_eq!(c19.base.as_ref().unwrap().seq, Seq(10));
        assert_eq!(c19.deltas.len(), 2);
        assert_eq!(fold(c19), "base+a+b");

        let c20 = dtx.get_doc_as_of(scope, scope_id, kind, Seq(20)).unwrap().unwrap();
        assert_eq!(c20.base.as_ref().unwrap().seq, Seq(20));
        assert_eq!(c20.deltas.len(), 0);
        assert_eq!(fold(c20), "base+a+b");

        let c30 = dtx.get_doc_as_of(scope, scope_id, kind, Seq(30)).unwrap().unwrap();
        assert_eq!(c30.base.as_ref().unwrap().seq, Seq(20));
        assert_eq!(c30.deltas.len(), 1);
        assert_eq!(c30.latest_seq(), Some(Seq(25)));
        assert_eq!(fold(c30), "base+a+b+c");

        // Delta tail replay from cursor Seq(12) returns seqs [15, 20(snapshot), 25]
        let tail = dtx.read_doc_deltas_since(scope, scope_id, kind, Seq(12)).unwrap();
        assert_eq!(
            tail.iter().map(|e| (e.seq, e.is_snapshot)).collect::<Vec<_>>(),
            vec![(Seq(15), false), (Seq(20), true), (Seq(25), false)]
        );

        // Task-scoped doc delta chains retire cleanly
        let tid = oka_store::TaskId(77);
        dtx.put_doc(DurableDocScope::Task, tid.0, "pi.draft", 1, Seq(30), b"d0").unwrap();
        dtx.append_doc_delta(DurableDocScope::Task, tid.0, "pi.draft", 1, Seq(31), b"+d1").unwrap();
        dtx.append_doc_delta(DurableDocScope::Task, tid.0, "pi.draft", 1, Seq(32), b"+d2").unwrap();
        // A delta with a mismatched version must NOT be appended by get_doc.
        dtx.append_doc_delta(DurableDocScope::Task, tid.0, "pi.draft", 99, Seq(33), b"+wrong_ver")
            .unwrap();
        let (ver, seq, assembled) = dtx
            .get_doc(DurableDocScope::Task, tid.0, "pi.draft")
            .unwrap()
            .unwrap();
        assert_eq!(ver, 1);
        assert_eq!(seq, Seq(32));
        assert_eq!(assembled.as_ref(), b"d0+d1+d2");
        assert!(dtx.get_doc_as_of(DurableDocScope::Task, tid.0, "pi.draft", Seq(31)).unwrap().is_some());
        dtx.retire_task_docs(tid).unwrap();
        assert_eq!(dtx.get_doc(DurableDocScope::Task, tid.0, "pi.draft").unwrap(), None);
        assert_eq!(dtx.get_doc_as_of(DurableDocScope::Task, tid.0, "pi.draft", Seq(99)).unwrap(), None);
        assert!(dtx.read_doc_deltas_since(DurableDocScope::Task, tid.0, "pi.draft", Seq(0)).unwrap().is_empty());

        // `get_doc` also reassembles trailing deltas for conversation-scoped docs
        let (nver, nseq, nassembled) = dtx.get_doc(scope, scope_id, kind).unwrap().unwrap();
        assert_eq!(nver, 2);
        assert_eq!(nseq, Seq(25));
        assert_eq!(nassembled.as_ref(), b"base+a+b+c");
    }

    // 1. Verify MemDurableStore
    let mut mem = oka_durable::MemDurableStore::new();
    exercise(&mut mem);

    // 2. Verify SqliteDurableTx + persistence across DB reopen
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("doc_deltas.sqlite");
    let ws = WorkspaceId::new_v7();
    {
        let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
        db.atomic_tx_with_counters(|tx, counters| {
            let mut dtx = SqliteDurableTx::new(tx, counters);
            exercise(&mut dtx);
            Ok(())
        })
        .unwrap();
    }
    let mut db2 = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db2.atomic_tx_with_counters(|tx, counters| {
        let dtx = SqliteDurableTx::new(tx, counters);
        let chain = dtx
            .get_doc_as_of(DurableDocScope::Conversation, 42, "pi.notes", Seq(19))
            .unwrap()
            .unwrap();
        assert_eq!(chain.base.as_ref().unwrap().seq, Seq(10));
        assert_eq!(chain.deltas.len(), 2);
        let (ver, seq, assembled) = dtx
            .get_doc(DurableDocScope::Conversation, 42, "pi.notes")
            .unwrap()
            .unwrap();
        assert_eq!(ver, 2);
        assert_eq!(seq, Seq(25));
        assert_eq!(assembled.as_ref(), b"base+a+b+c");
        Ok(())
    })
    .unwrap();
}

#[test]
fn legacy_schema_v1_db_migrates_to_v2_and_backfills_durable_doc_deltas() {
    let dir = tempdir().unwrap();
    let db_path = dir.path().join("legacy_v1.sqlite");
    let ws = WorkspaceId::new_v7();

    // Simulate a pre-v2 on-disk database (`PRAGMA user_version = 1`) lacking `durable_doc_deltas`
    // and containing an existing row in `durable_docs`.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(oka_store::schema::SCHEMA_V1_DDL).unwrap();
        conn.execute_batch("DROP TABLE durable_doc_deltas;").unwrap();
        conn.execute(
            "INSERT INTO durable_docs (scope_kind, scope_id, doc_kind, version, seq, payload_blob)
             VALUES (2, 99, 'pi.legacy', 1, 5, ?1)",
            rusqlite::params![b"v1-snapshot".as_slice()],
        )
        .unwrap();
        conn.execute_batch("PRAGMA user_version = 1;").unwrap();
    }

    // Reopening via WorkspaceDb MUST auto-migrate v1 -> v2, backfill existing snapshot,
    // and allow immediate delta appends & asOf queries!
    let mut db = WorkspaceDb::open_file(&db_path, &DbConfig::new(ws)).unwrap();
    db.atomic_tx_with_counters(|tx, counters| {
        let uv: u32 = tx.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(uv, oka_store::SCHEMA_VERSION);

        let mut dtx = SqliteDurableTx::new(tx, counters);
        let backfilled = dtx
            .get_doc_as_of(DurableDocScope::Conversation, 99, "pi.legacy", Seq(5))
            .unwrap()
            .expect("legacy durable_docs row must be backfilled as base snapshot");
        assert_eq!(backfilled.base.as_ref().unwrap().payload.as_ref(), b"v1-snapshot");
        assert!(backfilled.deltas.is_empty());

        dtx.append_doc_delta(DurableDocScope::Conversation, 99, "pi.legacy", 1, Seq(8), b"+v2")
            .unwrap();
        let after = dtx
            .get_doc_as_of(DurableDocScope::Conversation, 99, "pi.legacy", Seq(10))
            .unwrap()
            .unwrap();
        assert_eq!(after.deltas.len(), 1);
        assert_eq!(after.deltas[0].payload.as_ref(), b"+v2");
        Ok(())
    })
    .unwrap();
}
