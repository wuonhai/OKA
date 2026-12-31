//! `oka-context` — Pure zero-Tokio, zero-SQLite, zero-HTTP context assembly,
//! L2/L3 compaction planning, transparent Markdown memory lifecycle, and
//! bounded topic `TaskBrief` extraction.

pub mod assembler;
pub mod compaction;
pub mod memory;
pub mod topic;

pub use assembler::*;
pub use compaction::*;
pub use memory::*;
pub use topic::*;

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use oka_ai::{CanonicalBlock, CanonicalEntry, CanonicalRole};
    use oka_protocol::{MemoryDocCategory, MemorySignalOrigin};
    use oka_store::{EntryId, ShortName};
    use smallvec::smallvec;

    #[test]
    fn context_assembler_prefix_stability_dedup_budget_and_loop_guard_overflow() {
        let mut asm = ContextAssembler::new();
        let (p1, h1) = asm.static_prefix("You are oka.", Some("<workspace_memory>\n- a.md\n</workspace_memory>"));
        let (p2, h2) = asm.static_prefix("You are oka.", Some("<workspace_memory>\n- a.md\n</workspace_memory>"));
        assert_eq!(h1, h2);
        assert_eq!(p1, p2);
        assert!(p1.starts_with(b"You are oka."));

        let budget = ContextBudget::new(1000, 900);
        // min(1000 - 900 - 1 = 99, 100, 2048) = 99
        assert_eq!(budget.reminder_cap(), 99);

        let notes = vec![
            ContextNote::new("cwd", 2, "old cwd"),
            ContextNote::new("cwd", 1, "new cwd"),
            ContextNote::loop_guard("guard_1", "STOP ".repeat(120)), // ~150 tokens > 99 cap, allowed ONCE!
            ContextNote::loop_guard("guard_2", "SECOND ".repeat(120)), // dropped!
            ContextNote::new("extra", 3, "low priority filler ".repeat(20)), // dropped!
        ];
        let out = asm.assemble("You are oka.", None, &notes, budget);
        assert!(out.loop_guard_overflow_used);
        assert!(out.included_keys.contains(&ShortName::const_new("guard_1")));
        assert!(out.dropped_keys.contains(&ShortName::const_new("guard_2")));
        assert!(out.dropped_keys.contains(&ShortName::const_new("extra")));
        let tail = out.tail_reminder.unwrap();
        assert!(tail.starts_with("<system-reminder>\n"));
        assert!(tail.ends_with("</system-reminder>"));
    }

    #[test]
    fn compaction_l2_prune_and_l3_never_splits_tool_call_pair() {
        let settings = CompactionSettings {
            context_window_tokens: 1000,
            reserve_tokens: 200,
            keep_recent_tokens: 20,
            l2_prune_keep_recent_entries: 2,
            l2_tool_result_max_bytes: 50,
        };
        let entries = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "old request"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec![CanonicalBlock::ToolCall {
                    id: "call_1".into(),
                    name: "read".into(),
                    args_json: Bytes::from_static(br#"{"path":"a"}"#),
                }],
                token_est: 200,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec![CanonicalBlock::ToolResult {
                    call_id: "call_1".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from(vec![b'x'; 200]),
                    is_error: false,
                }],
                token_est: 200,
            },
            CanonicalEntry::text(EntryId(4), CanonicalRole::Assistant, "summary"),
        ];

        // L2 prune touches entry 3 (outside keep_recent_entries=2? len=4 -> protect_from=2 -> entries 0..2).
        let settings_l2 = CompactionSettings {
            l2_prune_keep_recent_entries: 1,
            ..settings.clone()
        };
        let l2 = plan_l2_prune(&entries, &settings_l2);
        assert_eq!(l2.items.len(), 1);
        assert_eq!(l2.items[0].entry_id, EntryId(3));

        // L3 keep_recent_tokens=20 would try to keep [3, 4] or [4]; if keep_recent_tokens=201
        // it reaches entry 3 (ToolResult call_1), so it MUST pull cut_index back to entry 2 (ToolCall call_1)!
        let settings_l3 = CompactionSettings {
            keep_recent_tokens: 201,
            ..settings.clone()
        };
        let l3 = plan_l3_compaction(&entries, &settings_l3).unwrap();
        assert_eq!(l3.cut_index, 1, "must keep Assistant ToolCall together with ToolResult");
        assert_eq!(l3.compacted_through_entry_id, EntryId(1));

        // Anti-thrash gate.
        let mut anti = CompactionAntiThrash::new(500, 2);
        let big_entries = vec![
            CanonicalEntry { id: EntryId(1), role: CanonicalRole::User, blocks: smallvec![], token_est: 900 },
        ];
        assert!(anti.can_compact(&big_entries, &settings));
        anti.record_success(EntryId(1));
        assert!(!anti.can_compact(&big_entries, &settings), "no new tokens since last compaction");
        anti.record_failure();
        anti.record_failure();
        assert!(!anti.can_compact(&big_entries, &settings), "blocked after max consecutive failures");
    }

    #[test]
    fn memory_store_hash_tombstone_archive_rollback_search_and_signals() {
        let mut store = MemoryStore::new();
        let t0 = 1_000_000;
        store
            .write_doc(
                "playbooks/deploy.md",
                MemoryDocCategory::Playbook,
                "部署指南 Deployment Guide",
                "先跑测试再发布到生产环境",
                false,
                false,
                t0,
            )
            .unwrap();
        store
            .write_doc(
                "rules/core.md",
                MemoryDocCategory::Rules,
                "Core Rules",
                "Always keep static prefix byte stable for KV cache",
                true,
                false,
                t0,
            )
            .unwrap();

        let h_before = store.content_hash("rules/core.md").unwrap();
        let idx_before = store.format_workspace_memory_index();
        let _ = store.read_doc("rules/core.md", t0 + 99_999);
        assert_eq!(store.content_hash("rules/core.md").unwrap(), h_before, "reads must not alter hash");
        assert_eq!(store.format_workspace_memory_index(), idx_before, "reads must not alter index bytes");

        // CJK bigram + English search.
        let cjk_hits = store.search("生产环境", 5);
        assert_eq!(cjk_hits.len(), 1);
        assert_eq!(cjk_hits[0].path, "playbooks/deploy.md");
        let en_hits = store.search("static prefix", 5);
        assert_eq!(en_hits.len(), 1);
        assert_eq!(en_hits[0].path, "rules/core.md");

        // Snapshot before delete.
        let snap = store.snapshot("before_delete", t0 + 10);
        assert!(store.delete_doc("playbooks/deploy.md", t0 + 20));
        assert!(store.is_tombstoned("playbooks/deploy.md", t0 + 100));
        assert!(matches!(
            store.write_doc(
                "playbooks/deploy.md",
                MemoryDocCategory::Playbook,
                "Retry",
                "resurrect",
                false,
                false,
                t0 + 100,
            ),
            Err(MemoryError::Tombstoned(_, _))
        ));

        // Rollback restores deleted doc and clears tombstone.
        store.rollback_to(&snap.id).unwrap();
        assert!(!store.is_tombstoned("playbooks/deploy.md", t0 + 100));
        assert!(store.read_doc("playbooks/deploy.md", t0 + 100).is_some());

        // 60-day idle sweep archives unpinned doc while keeping pinned doc active.
        let archived = store.sweep_idle_archive(t0 + IDLE_ARCHIVE_MS + 1000);
        assert_eq!(archived, 1);
        assert!(store.is_archived("playbooks/deploy.md"));
        assert!(!store.is_archived("rules/core.md"));

        // Signal queue + reflection record.
        store.push_signal(MemorySignalOrigin::Correction, "user corrected flag", Some("rules/core.md".into()), t0);
        assert_eq!(store.pending_signals().len(), 1);
        let drained = store.drain_signals();
        assert_eq!(drained.len(), 1);
        let res = store.record_reflection(vec!["rules/core.md".into()], "updated", t0);
        assert_eq!(res.updated_paths.len(), 1);
    }

    #[test]
    fn task_brief_dedups_and_enforces_caps() {
        let mut entry_ids = Vec::new();
        let mut entries = Vec::new();
        for i in 1..=12u64 {
            let eid = EntryId(i);
            entry_ids.push(eid);
            let text = if i == 2 {
                "snippet 1".to_string() // duplicate of entry 1
            } else {
                format!("snippet {i} {}", "x".repeat(320))
            };
            entries.push(CanonicalEntry::text(eid, CanonicalRole::User, text));
        }
        entries[0] = CanonicalEntry::text(EntryId(1), CanonicalRole::User, "snippet 1");

        let topic = TopicRecord {
            topic_id: ShortName::const_new("topic-alpha"),
            topic_revision: 3,
            title: "Alpha".into(),
            segments: vec![TopicSegment {
                id: ShortName::const_new("seg-1"),
                title: "Part 1".into(),
                entry_ids,
                start_ts: 1,
                end_ts: 12,
            }],
            updated_at: 12,
        };
        let brief = extract_task_brief(&topic, &entries);
        assert_eq!(brief.topic_id.as_str(), "topic-alpha");
        assert_eq!(brief.topic_revision, 3);
        assert!(brief.snippets.len() <= MAX_BRIEF_SNIPPETS);
        assert!(brief.total_chars <= MAX_BRIEF_TOTAL_CHARS);
        assert_eq!(brief.snippets[0], "snippet 1");
        assert!(brief.snippets.iter().filter(|s| s.as_str() == "snippet 1").count() == 1);
    }
}
