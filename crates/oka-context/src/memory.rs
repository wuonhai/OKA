use std::collections::BTreeMap;

use oka_protocol::{
    MemoryDocCategory, MemoryDocDetail, MemoryDocSummary, MemoryReflectionResult,
    MemorySearchHit, MemorySignalOrigin, MemorySnapshot,
};
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const TOMBSTONE_TTL_MS: i64 = 14 * 86_400 * 1000;
pub const IDLE_ARCHIVE_MS: i64 = 60 * 86_400 * 1000;

#[derive(Debug, Error)]
pub enum MemoryError {
    #[error("document path `{0}` is suppressed by active delete tombstone until {1}")]
    Tombstoned(String, i64),
    #[error("snapshot `{0}` not found")]
    SnapshotNotFound(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemorySignal {
    pub origin: MemorySignalOrigin,
    pub summary: String,
    pub related_path: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredDoc {
    detail: MemoryDocDetail,
    content_hash: [u8; 32],
    pinned: bool,
    archived: bool,
    access_count: u64,
    last_accessed_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredSnapshot {
    meta: MemorySnapshot,
    docs: BTreeMap<String, StoredDoc>,
    tombstones: BTreeMap<String, i64>,
}

/// Computes canonical `blake3` content hash excluding access stats and timestamps.
pub fn memory_content_hash(category: MemoryDocCategory, title: &str, content: &str) -> [u8; 32] {
    let mut hasher = blake3::Hasher::new();
    let tag = match category {
        MemoryDocCategory::User => b"user" as &[u8],
        MemoryDocCategory::Rules => b"rules",
        MemoryDocCategory::Playbook => b"playbook",
        MemoryDocCategory::Topic => b"topic",
        MemoryDocCategory::Daily => b"daily",
    };
    hasher.update(tag);
    hasher.update(&[0u8]);
    hasher.update(title.as_bytes());
    hasher.update(&[0u8]);
    hasher.update(content.as_bytes());
    *hasher.finalize().as_bytes()
}

/// Pure in-memory transparent Markdown memory store (zero filesystem/DB/async I/O)
/// supporting content hashing, 14-day tombstone suppression, pin/archive
/// lifecycle, signal-driven reflection queue, snapshots, and English+CJK-bigram search.
#[derive(Default, Clone, Serialize, Deserialize)]
pub struct MemoryStore {
    docs: BTreeMap<String, StoredDoc>,
    /// Maps deleted document path -> tombstone expiry timestamp (epoch ms).
    tombstones: BTreeMap<String, i64>,
    signals: Vec<MemorySignal>,
    snapshots: BTreeMap<String, StoredSnapshot>,
    next_snap_seq: u64,
    next_refl_seq: u64,
}

impl MemoryStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Writes or updates a Markdown memory document.
    /// Fails with `MemoryError::Tombstoned` if deleted within the last 14 days
    /// unless `override_tombstone` is true (explicit user recreation).
    #[allow(clippy::too_many_arguments)]
    pub fn write_doc(
        &mut self,
        path: impl Into<String>,
        category: MemoryDocCategory,
        title: impl Into<String>,
        content: impl Into<String>,
        pinned: bool,
        override_tombstone: bool,
        now_ms: i64,
    ) -> Result<MemoryDocDetail, MemoryError> {
        let path = normalize_path(path.into());
        let title = title.into();
        let content = content.into();

        if let Some(&expires_at) = self.tombstones.get(&path) {
            if now_ms < expires_at && !override_tombstone {
                return Err(MemoryError::Tombstoned(path, expires_at));
            }
            self.tombstones.remove(&path);
        }

        let hash = memory_content_hash(category, &title, &content);
        let entry = if let Some(existing) = self.docs.get_mut(&path) {
            if existing.content_hash != hash {
                existing.detail.summary.revision = existing.detail.summary.revision.saturating_add(1);
                existing.detail.summary.updated_at = now_ms;
                existing.content_hash = hash;
            }
            existing.detail.summary.category = category;
            existing.detail.summary.title = title;
            existing.detail.summary.chars = content.chars().count();
            existing.detail.content = content;
            existing.pinned = pinned;
            existing.archived = false;
            existing.last_accessed_at = now_ms;
            existing.clone()
        } else {
            let doc = StoredDoc {
                detail: MemoryDocDetail {
                    summary: MemoryDocSummary {
                        path: path.clone(),
                        title,
                        category,
                        chars: content.chars().count(),
                        revision: 1,
                        updated_at: now_ms,
                    },
                    content,
                },
                content_hash: hash,
                pinned,
                archived: false,
                access_count: 0,
                last_accessed_at: now_ms,
            };
            self.docs.insert(path, doc.clone());
            doc
        };
        Ok(entry.detail)
    }

    /// Reads a document and updates access stats WITHOUT mutating its content hash or revision.
    pub fn read_doc(&mut self, path: &str, now_ms: i64) -> Option<MemoryDocDetail> {
        let key = normalize_path(path.to_string());
        let doc = self.docs.get_mut(&key)?;
        doc.access_count = doc.access_count.saturating_add(1);
        doc.last_accessed_at = now_ms;
        Some(doc.detail.clone())
    }

    pub fn content_hash(&self, path: &str) -> Option<[u8; 32]> {
        let key = normalize_path(path.to_string());
        self.docs.get(&key).map(|d| d.content_hash)
    }

    pub fn is_archived(&self, path: &str) -> bool {
        let key = normalize_path(path.to_string());
        self.docs.get(&key).is_some_and(|d| d.archived)
    }

    pub fn is_tombstoned(&self, path: &str, now_ms: i64) -> bool {
        let key = normalize_path(path.to_string());
        self.tombstones
            .get(&key)
            .is_some_and(|&exp| now_ms < exp)
    }

    /// Deletes a document and records a 14-day tombstone to prevent reflection resurrection.
    pub fn delete_doc(&mut self, path: &str, now_ms: i64) -> bool {
        let key = normalize_path(path.to_string());
        if self.docs.remove(&key).is_some() {
            self.tombstones.insert(key, now_ms + TOMBSTONE_TTL_MS);
            true
        } else {
            false
        }
    }

    /// Auto-archives non-pinned documents that have been idle for >= 60 days.
    pub fn sweep_idle_archive(&mut self, now_ms: i64) -> usize {
        let mut archived_count = 0usize;
        for doc in self.docs.values_mut() {
            if !doc.pinned && !doc.archived && now_ms.saturating_sub(doc.last_accessed_at) >= IDLE_ARCHIVE_MS {
                doc.archived = true;
                archived_count += 1;
            }
        }
        // Expire old tombstones as well.
        self.tombstones.retain(|_, exp| now_ms < *exp);
        archived_count
    }

    pub fn list_active_summaries(&self) -> Vec<MemoryDocSummary> {
        self.docs
            .values()
            .filter(|d| !d.archived)
            .map(|d| d.detail.summary.clone())
            .collect()
    }

    /// Creates a rollback snapshot of all docs and tombstones.
    pub fn snapshot(&mut self, reason: impl Into<String>, now_ms: i64) -> MemorySnapshot {
        self.next_snap_seq += 1;
        let id = format!("snap-{}", self.next_snap_seq);
        let meta = MemorySnapshot {
            id: id.clone(),
            reason: reason.into(),
            doc_count: self.docs.len() as u32,
            created_at: now_ms,
        };
        self.snapshots.insert(
            id,
            StoredSnapshot {
                meta: meta.clone(),
                docs: self.docs.clone(),
                tombstones: self.tombstones.clone(),
            },
        );
        meta
    }

    /// Lists all recorded snapshots in read-only fashion without creating a snapshot.
    pub fn list_snapshots(&self) -> Vec<MemorySnapshot> {
        self.snapshots.values().map(|s| s.meta.clone()).collect()
    }

    /// Rolls memory docs and tombstones back to a prior snapshot.
    pub fn rollback_to(&mut self, snapshot_id: &str) -> Result<(), MemoryError> {
        let Some(snap) = self.snapshots.get(snapshot_id) else {
            return Err(MemoryError::SnapshotNotFound(snapshot_id.to_string()));
        };
        self.docs = snap.docs.clone();
        self.tombstones = snap.tombstones.clone();
        Ok(())
    }

    /// Enqueues a learning signal for the reflection pipeline.
    pub fn push_signal(
        &mut self,
        origin: MemorySignalOrigin,
        summary: impl Into<String>,
        related_path: Option<String>,
        now_ms: i64,
    ) {
        self.signals.push(MemorySignal {
            origin,
            summary: summary.into(),
            related_path: related_path.map(normalize_path),
            created_at: now_ms,
        });
    }

    pub fn pending_signals(&self) -> &[MemorySignal] {
        &self.signals
    }

    pub fn drain_signals(&mut self) -> Vec<MemorySignal> {
        std::mem::take(&mut self.signals)
    }

    /// Records a reflection cycle result after applying approved doc updates.
    pub fn record_reflection(
        &mut self,
        updated_paths: Vec<String>,
        summary: impl Into<String>,
        now_ms: i64,
    ) -> MemoryReflectionResult {
        self.next_refl_seq += 1;
        MemoryReflectionResult {
            run_id: format!("refl-{}", self.next_refl_seq),
            updated_paths,
            summary: summary.into(),
            created_at: now_ms,
        }
    }

    /// Formats a byte-stable `<workspace_memory>` index over active documents.
    /// Excludes access stats, timestamps, and archived documents so KV-cache
    /// prefix stability is preserved.
    pub fn format_workspace_memory_index(&self) -> String {
        let mut out = String::from("<workspace_memory>\n");
        let mut count = 0usize;
        for doc in self.docs.values() {
            if doc.archived {
                continue;
            }
            let s = &doc.detail.summary;
            let cat = match s.category {
                MemoryDocCategory::User => "user",
                MemoryDocCategory::Rules => "rules",
                MemoryDocCategory::Playbook => "playbook",
                MemoryDocCategory::Topic => "topic",
                MemoryDocCategory::Daily => "daily",
            };
            let pin = if doc.pinned { " [pinned]" } else { "" };
            out.push_str("- ");
            out.push_str(&s.path);
            out.push_str(" (");
            out.push_str(cat);
            out.push(')');
            out.push_str(pin);
            out.push_str(": ");
            out.push_str(&s.title);
            out.push('\n');
            count += 1;
        }
        if count == 0 {
            out.push_str("(empty)\n");
        }
        out.push_str("</workspace_memory>");
        out
    }

    /// Hybrid English word + CJK character bigram search over active documents.
    pub fn search(&self, query: &str, limit: usize) -> Vec<MemorySearchHit> {
        if limit == 0 {
            return Vec::new();
        }
        let tokens = tokenize_english_and_cjk_bigrams(query);
        if tokens.is_empty() {
            return Vec::new();
        }

        let mut hits = Vec::new();
        for doc in self.docs.values() {
            if doc.archived {
                continue;
            }
            let title_tokens = tokenize_english_and_cjk_bigrams(&doc.detail.summary.title);
            let body_tokens = tokenize_english_and_cjk_bigrams(&doc.detail.content);

            let mut score = 0u32;
            for tok in tokens.keys() {
                if let Some(&n) = title_tokens.get(tok.as_str()) {
                    score = score.saturating_add(n.min(3) * 4);
                }
                if let Some(&n) = body_tokens.get(tok.as_str()) {
                    score = score.saturating_add(n.min(5));
                }
            }
            if score > 0 {
                let snippet = extract_snippet(&doc.detail.content, &tokens);
                hits.push(MemorySearchHit {
                    path: doc.detail.summary.path.clone(),
                    title: doc.detail.summary.title.clone(),
                    snippet,
                    score,
                });
            }
        }
        hits.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.path.cmp(&b.path)));
        hits.truncate(limit);
        hits
    }
}

fn normalize_path(path: String) -> String {
    let trimmed = path.trim().replace('\\', "/");
    trimmed.trim_start_matches('/').to_string()
}

fn is_cjk(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0x3040..=0x30FF | 0xAC00..=0xD7AF
    )
}

/// Tokenizes ASCII/Latin alphanumeric words (lowercased) and CJK character bigrams.
pub fn tokenize_english_and_cjk_bigrams(text: &str) -> FxHashMap<String, u32> {
    let mut freq: FxHashMap<String, u32> = FxHashMap::default();
    let mut word = String::new();
    let mut prev_cjk: Option<char> = None;

    for ch in text.chars() {
        if is_cjk(ch) {
            if !word.is_empty() {
                *freq.entry(std::mem::take(&mut word)).or_insert(0) += 1;
            }
            if let Some(p) = prev_cjk {
                let mut bg = String::with_capacity(8);
                bg.push(p);
                bg.push(ch);
                *freq.entry(bg).or_insert(0) += 1;
            }
            prev_cjk = Some(ch);
        } else if ch.is_ascii_alphanumeric() || ch == '_' {
            prev_cjk = None;
            word.push(ch.to_ascii_lowercase());
        } else {
            prev_cjk = None;
            if !word.is_empty() {
                *freq.entry(std::mem::take(&mut word)).or_insert(0) += 1;
            }
        }
    }
    if !word.is_empty() {
        *freq.entry(word).or_insert(0) += 1;
    }
    freq
}

fn extract_snippet(content: &str, query_tokens: &FxHashMap<String, u32>) -> String {
    let qset: FxHashSet<&str> = query_tokens.keys().map(String::as_str).collect();
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ltoks = tokenize_english_and_cjk_bigrams(trimmed);
        if ltoks.keys().any(|k| qset.contains(k.as_str())) {
            return truncate_chars(trimmed, 160);
        }
    }
    truncate_chars(content.trim(), 160)
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (i, ch) in s.chars().enumerate() {
        if i >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}
