use oka_ai::{CanonicalBlock, CanonicalEntry};
use oka_store::{EntryId, ShortName};
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

pub const MAX_BRIEF_SNIPPETS: usize = 8;
pub const MAX_BRIEF_TOTAL_CHARS: usize = 2048;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopicSegment {
    pub id: ShortName,
    pub title: String,
    pub entry_ids: Vec<EntryId>,
    pub start_ts: i64,
    pub end_ts: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TopicRecord {
    pub topic_id: ShortName,
    pub topic_revision: u32,
    pub title: String,
    pub segments: Vec<TopicSegment>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskBrief {
    pub topic_id: ShortName,
    pub topic_revision: u32,
    pub snippets: Vec<String>,
    pub total_chars: usize,
}

/// Extracts a bounded, deduplicated, chronological `TaskBrief` carrying the
/// frozen `topic_id` and `topic_revision`.
/// Enforces at most 8 snippets and at most 2,048 total characters.
pub fn extract_task_brief(topic: &TopicRecord, entries: &[CanonicalEntry]) -> TaskBrief {
    let mut wanted: FxHashSet<EntryId> = FxHashSet::default();
    for seg in &topic.segments {
        for &eid in &seg.entry_ids {
            wanted.insert(eid);
        }
    }

    let mut seen: FxHashSet<String> = FxHashSet::default();
    let mut snippets = Vec::new();
    let mut total_chars = 0usize;

    // Preserve chronological order of entries.
    for entry in entries {
        if !wanted.contains(&entry.id) {
            continue;
        }
        if snippets.len() >= MAX_BRIEF_SNIPPETS || total_chars >= MAX_BRIEF_TOTAL_CHARS {
            break;
        }
        let mut raw = String::new();
        for b in &entry.blocks {
            if let CanonicalBlock::Text(t) = b {
                if !raw.is_empty() {
                    raw.push(' ');
                }
                raw.push_str(&String::from_utf8_lossy(t));
            }
        }
        let normalized = raw.split_whitespace().collect::<Vec<_>>().join(" ");
        if normalized.is_empty() || !seen.insert(normalized.clone()) {
            continue;
        }
        let remaining = MAX_BRIEF_TOTAL_CHARS.saturating_sub(total_chars);
        if remaining == 0 {
            break;
        }
        let snippet: String = normalized.chars().take(remaining).collect();
        let len = snippet.chars().count();
        if len == 0 {
            break;
        }
        total_chars += len;
        snippets.push(snippet);
    }

    TaskBrief {
        topic_id: topic.topic_id.clone(),
        topic_revision: topic.topic_revision,
        snippets,
        total_chars,
    }
}
