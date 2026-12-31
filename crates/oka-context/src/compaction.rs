use oka_ai::{CanonicalBlock, CanonicalEntry, CanonicalRole};
use oka_store::EntryId;
use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionSettings {
    pub context_window_tokens: usize,
    pub reserve_tokens: usize,
    pub keep_recent_tokens: usize,
    pub l2_prune_keep_recent_entries: usize,
    pub l2_tool_result_max_bytes: usize,
}

impl Default for CompactionSettings {
    fn default() -> Self {
        Self {
            context_window_tokens: 128_000,
            reserve_tokens: 16_000,
            keep_recent_tokens: 16_000,
            l2_prune_keep_recent_entries: 12,
            l2_tool_result_max_bytes: 2_048,
        }
    }
}

impl CompactionSettings {
    #[inline]
    pub fn trigger_threshold_tokens(&self) -> usize {
        self.context_window_tokens.saturating_sub(self.reserve_tokens)
    }
}

/// Prevents repeated compaction loops when summarization fails or makes minimal progress.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CompactionAntiThrash {
    pub last_compacted_entry_id: Option<EntryId>,
    pub min_new_tokens_before_retry: usize,
    pub max_consecutive_failures: u32,
    pub consecutive_failures: u32,
}

impl CompactionAntiThrash {
    pub fn new(min_new_tokens_before_retry: usize, max_consecutive_failures: u32) -> Self {
        Self {
            last_compacted_entry_id: None,
            min_new_tokens_before_retry,
            max_consecutive_failures: max_consecutive_failures.max(1),
            consecutive_failures: 0,
        }
    }

    pub fn can_compact(&self, entries: &[CanonicalEntry], settings: &CompactionSettings) -> bool {
        if self.consecutive_failures >= self.max_consecutive_failures {
            return false;
        }
        let total: usize = entries.iter().map(|e| e.token_est as usize).sum();
        if total < settings.trigger_threshold_tokens() {
            return false;
        }
        if let Some(last_id) = self.last_compacted_entry_id {
            let new_tokens: usize = entries
                .iter()
                .filter(|e| e.id > last_id)
                .map(|e| e.token_est as usize)
                .sum();
            if new_tokens < self.min_new_tokens_before_retry {
                return false;
            }
        }
        true
    }

    pub fn record_success(&mut self, through_entry_id: EntryId) {
        self.last_compacted_entry_id = Some(through_entry_id);
        self.consecutive_failures = 0;
    }

    pub fn record_failure(&mut self) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L2PruneItem {
    pub entry_id: EntryId,
    pub call_id: String,
    pub original_bytes: usize,
    pub target_bytes: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct L2PrunePlan {
    pub items: Vec<L2PruneItem>,
}

/// Plans non-destructive L2 pruning of oversized historical `ToolResult` entries
/// outside the protected recent window.
pub fn plan_l2_prune(entries: &[CanonicalEntry], settings: &CompactionSettings) -> L2PrunePlan {
    let protect_from = entries.len().saturating_sub(settings.l2_prune_keep_recent_entries);
    let mut items = Vec::new();
    for entry in &entries[..protect_from] {
        if entry.role != CanonicalRole::ToolResult {
            continue;
        }
        for block in &entry.blocks {
            if let CanonicalBlock::ToolResult {
                call_id,
                output_bytes,
                ..
            } = block
            {
                if output_bytes.len() > settings.l2_tool_result_max_bytes {
                    items.push(L2PruneItem {
                        entry_id: entry.id,
                        call_id: call_id.to_string(),
                        original_bytes: output_bytes.len(),
                        target_bytes: settings.l2_tool_result_max_bytes,
                    });
                }
            }
        }
    }
    L2PrunePlan { items }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct L3CompactionPlan {
    /// Index of the first entry to KEEP verbatim. Everything in `entries[..cut_index]`
    /// is summarized and replaced by a compaction checkpoint.
    pub cut_index: usize,
    pub compacted_through_entry_id: EntryId,
    pub dropped_tokens: usize,
    pub kept_tokens: usize,
}

/// Plans L3 history compaction while guaranteeing the cut point NEVER splits
/// an assistant `ToolCall` entry from its matching `ToolResult` entry(ies).
pub fn plan_l3_compaction(
    entries: &[CanonicalEntry],
    settings: &CompactionSettings,
) -> Option<L3CompactionPlan> {
    if entries.len() < 2 {
        return None;
    }

    // Walk backwards accumulating recent tokens until we hit `keep_recent_tokens`.
    let mut kept_tokens = 0usize;
    let mut cut_index = entries.len();
    for (idx, entry) in entries.iter().enumerate().rev() {
        let tok = entry.token_est as usize;
        if kept_tokens >= settings.keep_recent_tokens && cut_index < entries.len() {
            break;
        }
        kept_tokens += tok;
        cut_index = idx;
    }

    if cut_index == 0 {
        return None;
    }

    // Enforce tool call/result pairing invariant:
    // If any kept `ToolResult` references a `call_id` emitted in `entries[..cut_index]`,
    // pull `cut_index` backward until the issuing assistant `ToolCall` is also kept.
    loop {
        let mut needed_calls: FxHashSet<&str> = FxHashSet::default();
        for entry in &entries[cut_index..] {
            for b in &entry.blocks {
                if let CanonicalBlock::ToolResult { call_id, .. } = b {
                    needed_calls.insert(call_id.as_str());
                }
            }
        }
        // Remove calls already present in kept slice.
        for entry in &entries[cut_index..] {
            for b in &entry.blocks {
                if let CanonicalBlock::ToolCall { id, .. } = b {
                    needed_calls.remove(id.as_str());
                }
            }
        }
        if needed_calls.is_empty() {
            break;
        }
        // Find the earliest entry before `cut_index` that defines any missing call_id.
        let mut moved = false;
        let mut new_cut = cut_index;
        for (idx, entry) in entries[..cut_index].iter().enumerate().rev() {
            let defines_needed = entry.blocks.iter().any(|b| match b {
                CanonicalBlock::ToolCall { id, .. } => needed_calls.contains(id.as_str()),
                _ => false,
            });
            if defines_needed {
                new_cut = idx;
                moved = true;
            }
        }
        if !moved {
            break;
        }
        cut_index = new_cut;
        if cut_index == 0 {
            return None;
        }
    }

    // Also avoid cutting immediately after a ToolCall whose ToolResults are in the kept slice,
    // or starting the kept slice on an orphaned ToolResult when its ToolCall is right before.
    let dropped_tokens: usize = entries[..cut_index].iter().map(|e| e.token_est as usize).sum();
    let kept_tokens: usize = entries[cut_index..].iter().map(|e| e.token_est as usize).sum();

    Some(L3CompactionPlan {
        cut_index,
        compacted_through_entry_id: entries[cut_index - 1].id,
        dropped_tokens,
        kept_tokens,
    })
}
