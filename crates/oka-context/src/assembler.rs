use bytes::Bytes;
use oka_store::ShortName;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

pub const MAX_REMINDER_TOKENS_CAP: usize = 2048;

#[inline]
pub fn estimate_tokens(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    text.len().div_ceil(4)
}

/// Budget parameters for tail `<system-reminder>` assembly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextBudget {
    pub threshold_tokens: usize,
    pub base_tokens: usize,
}

impl ContextBudget {
    pub fn new(threshold_tokens: usize, base_tokens: usize) -> Self {
        Self {
            threshold_tokens,
            base_tokens,
        }
    }

    /// Computes `max(0, min(threshold - base - 1, threshold / 10, 2048))`.
    #[inline]
    pub fn reminder_cap(&self) -> usize {
        if self.threshold_tokens <= self.base_tokens + 1 {
            return 0;
        }
        let headroom = self.threshold_tokens - self.base_tokens - 1;
        let tenth = self.threshold_tokens / 10;
        headroom.min(tenth).min(MAX_REMINDER_TOKENS_CAP)
    }
}

/// A dynamic note eligible for placement inside the budgeted tail `<system-reminder>`.
/// Lower `priority` number means higher urgency (`0` is highest).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextNote {
    pub key: ShortName,
    pub priority: u8,
    pub text: String,
    pub is_loop_guard: bool,
}

impl ContextNote {
    pub fn new(key: impl Into<ShortName>, priority: u8, text: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            priority,
            text: text.into(),
            is_loop_guard: false,
        }
    }

    pub fn loop_guard(key: impl Into<ShortName>, text: impl Into<String>) -> Self {
        Self {
            key: key.into(),
            priority: 0,
            text: text.into(),
            is_loop_guard: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssembledContext {
    /// Byte-stable static prefix (only rebuilt when prompt/tools/index bytes change).
    pub static_prefix: Bytes,
    pub static_prefix_hash: [u8; 32],
    /// Budgeted, deduplicated tail `<system-reminder>` block.
    pub tail_reminder: Option<String>,
    pub included_keys: Vec<ShortName>,
    pub dropped_keys: Vec<ShortName>,
    pub estimated_reminder_tokens: usize,
    pub loop_guard_overflow_used: bool,
}

/// Pure KV-cache-friendly context assembler separating an immutable static prefix
/// from a deduplicated, priority-sorted, strictly budgeted tail `<system-reminder>`.
#[derive(Default)]
pub struct ContextAssembler {
    cached_prefix_hash: Option<[u8; 32]>,
    cached_prefix: Bytes,
}

impl ContextAssembler {
    pub fn new() -> Self {
        Self::default()
    }

    /// Computes or reuses the byte-stable static prefix.
    pub fn static_prefix(
        &mut self,
        system_prompt: &str,
        workspace_memory_index: Option<&str>,
    ) -> (Bytes, [u8; 32]) {
        let mut hasher = blake3::Hasher::new();
        hasher.update(system_prompt.as_bytes());
        hasher.update(&[0u8]);
        if let Some(idx) = workspace_memory_index.filter(|s| !s.is_empty()) {
            hasher.update(idx.as_bytes());
        }
        let hash = *hasher.finalize().as_bytes();
        if self.cached_prefix_hash == Some(hash) {
            return (self.cached_prefix.clone(), hash);
        }
        let mut out = String::with_capacity(
            system_prompt.len() + workspace_memory_index.map_or(0, |s| s.len() + 4),
        );
        out.push_str(system_prompt);
        if let Some(idx) = workspace_memory_index.filter(|s| !s.is_empty()) {
            if !out.is_empty() {
                out.push_str("\n\n");
            }
            out.push_str(idx);
        }
        let bytes = Bytes::from(out.into_bytes());
        self.cached_prefix_hash = Some(hash);
        self.cached_prefix = bytes.clone();
        (bytes, hash)
    }

    /// Assembles the static prefix plus deduplicated, budgeted tail `<system-reminder>`.
    pub fn assemble(
        &mut self,
        system_prompt: &str,
        workspace_memory_index: Option<&str>,
        notes: &[ContextNote],
        budget: ContextBudget,
    ) -> AssembledContext {
        let (static_prefix, static_prefix_hash) =
            self.static_prefix(system_prompt, workspace_memory_index);

        // Deduplicate by key: retain highest urgency (lowest priority value),
        // breaking ties in favor of the latest note encountered.
        let mut dedup: FxHashMap<&str, (usize, &ContextNote)> = FxHashMap::default();
        for (idx, note) in notes.iter().enumerate() {
            if note.text.trim().is_empty() {
                continue;
            }
            match dedup.get_mut(note.key.as_str()) {
                Some(entry) => {
                    if note.priority <= entry.1.priority {
                        *entry = (idx, note);
                    }
                }
                None => {
                    dedup.insert(note.key.as_str(), (idx, note));
                }
            }
        }

        // Deterministic ordering: priority ASC, key ASC, original order ASC.
        let mut ordered: Vec<(usize, &ContextNote)> = dedup.into_values().collect();
        ordered.sort_by(|a, b| {
            a.1.priority
                .cmp(&b.1.priority)
                .then_with(|| a.1.key.cmp(&b.1.key))
                .then_with(|| a.0.cmp(&b.0))
        });

        let cap = budget.reminder_cap();
        let mut used_tokens = 0usize;
        let mut loop_guard_overflow_used = false;
        let mut included_keys = Vec::new();
        let mut dropped_keys = Vec::new();
        let mut lines = Vec::new();

        for (_, note) in ordered {
            let trimmed = note.text.trim();
            let cost = estimate_tokens(trimmed);
            if used_tokens + cost <= cap {
                used_tokens += cost;
                included_keys.push(note.key.clone());
                lines.push(trimmed);
            } else if note.is_loop_guard && !loop_guard_overflow_used {
                // Allow the first critical loop-guard warning to overflow cap once.
                loop_guard_overflow_used = true;
                used_tokens += cost;
                included_keys.push(note.key.clone());
                lines.push(trimmed);
            } else {
                dropped_keys.push(note.key.clone());
            }
        }

        let tail_reminder = if lines.is_empty() {
            None
        } else {
            let mut body = String::from("<system-reminder>\n");
            for line in lines {
                body.push_str(line);
                body.push('\n');
            }
            body.push_str("</system-reminder>");
            Some(body)
        };

        AssembledContext {
            static_prefix,
            static_prefix_hash,
            tail_reminder,
            included_keys,
            dropped_keys,
            estimated_reminder_tokens: used_tokens,
            loop_guard_overflow_used,
        }
    }
}
