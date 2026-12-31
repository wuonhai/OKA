use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value};

use crate::types::{EntryKind, EntryRecord};
use oka_ai::CanonicalBlock;

pub const LOOP_GUARD_PREFIX: &str = "[Loop Guard] Duplicate tool call blocked";
const MAX_LOOP_GUARD_KEYS: usize = 64;

pub fn canonical_tool_name(name_lc: &str) -> &str {
    match name_lc {
        "read" | "read_file" => "read",
        "write" | "write_file" => "write",
        "edit" | "edit_file" => "edit",
        "grep" | "search" => "grep",
        "find" | "glob" => "find",
        "ls" | "list_dir" => "ls",
        "shell" | "bash" | "exec" => "shell",
        _ => name_lc,
    }
}

pub fn is_read_only_tool(name_lc: &str) -> bool {
    let lc = name_lc.trim().to_ascii_lowercase();
    matches!(canonical_tool_name(&lc), "read" | "grep" | "find" | "ls")
}

fn is_default_root_path(v: &Value) -> bool {
    match v {
        Value::Null => true,
        Value::String(s) => matches!(s.trim(), "" | "." | "./" | ".\\"),
        _ => false,
    }
}

fn normalize_json_for_loop_key(v: &Value) -> Value {
    match v {
        Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                Value::Number(Number::from(u))
            } else if let Some(f) = n.as_f64() {
                if f.is_finite() && f >= 0.0 && f.fract() == 0.0 && f <= (u64::MAX as f64) {
                    Value::Number(Number::from(f as u64))
                } else {
                    Value::Number(n.clone())
                }
            } else {
                Value::Number(n.clone())
            }
        }
        Value::String(s) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() && !trimmed.starts_with('+') {
                let no_leading_zero_int = trimmed == "0" || !trimmed.starts_with('0');
                if no_leading_zero_int {
                    if let Ok(u) = trimmed.parse::<u64>() {
                        return Value::Number(Number::from(u));
                    }
                }
                if trimmed.contains('.') {
                    if let Ok(f) = trimmed.parse::<f64>() {
                        if f.is_finite()
                            && f >= 0.0
                            && f.fract() == 0.0
                            && f <= (u64::MAX as f64)
                        {
                            return Value::Number(Number::from(f as u64));
                        }
                    }
                }
            }
            Value::String(s.clone())
        }
        Value::Array(arr) => Value::Array(arr.iter().map(normalize_json_for_loop_key).collect()),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let mut out = Map::new();
            for k in keys {
                if let Some(val) = map.get(k) {
                    out.insert(k.clone(), normalize_json_for_loop_key(val));
                }
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn canonical_tool_call_key(name: &str, args: &Value) -> (String, String) {
    let name_lc = name.trim().to_ascii_lowercase();
    let canon_name = canonical_tool_name(&name_lc).to_string();
    let mut norm = normalize_json_for_loop_key(args);
    if matches!(canon_name.as_str(), "ls" | "grep" | "find") {
        if let Some(map) = norm.as_object_mut() {
            if map.get("path").is_some_and(is_default_root_path) {
                map.remove("path");
            }
            if map.get("rel_path").is_some_and(is_default_root_path) {
                map.remove("rel_path");
            }
            if map
                .get("glob")
                .is_some_and(|v| v.is_null() || v.as_str().is_some_and(|s| s.trim().is_empty()))
            {
                map.remove("glob");
            }
        }
    }
    (canon_name, serde_json::to_string(&norm).unwrap_or_default())
}

pub fn canonical_tool_call_key_from_bytes(name: &str, args_json: &[u8]) -> (String, String) {
    let trimmed = trim_ascii_bytes(args_json);
    if trimmed.is_empty() || trimmed == b"{}" {
        let name_lc = name.trim().to_ascii_lowercase();
        let canon_name = canonical_tool_name(&name_lc).to_string();
        return (canon_name, "{}".to_string());
    }
    let args_val: Value =
        serde_json::from_slice(trimmed).unwrap_or_else(|_| Value::Object(Map::new()));
    canonical_tool_call_key(name, &args_val)
}

#[inline]
fn trim_ascii_bytes(mut s: &[u8]) -> &[u8] {
    while let Some((&b, rest)) = s.split_first() {
        if b.is_ascii_whitespace() {
            s = rest;
        } else {
            break;
        }
    }
    while let Some((&b, rest)) = s.split_last() {
        if b.is_ascii_whitespace() {
            s = rest;
        } else {
            break;
        }
    }
    s
}

/// 2-tier active loop breaker for identical repetitive tool calls.
/// - Tier 1 (2nd identical call): marks result as an error and warns the model to stop repeating.
/// - Tier 2 (3rd identical call OR >=3 cumulative blocks): pauses tool calling via
///   `force_final_answer = true` so the next LLM turn synthesizes a final response.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct LoopGuardState {
    entries: Vec<(String, String, u64, usize)>,
    pub total_duplicate_blocks: usize,
    pub force_final_answer: bool,
}

impl LoopGuardState {
    pub fn record_execution(
        &mut self,
        tc_name: &str,
        args_val: &Value,
        was_rejected: bool,
        had_user_edit: bool,
        out_text: &mut String,
        is_error: &mut bool,
    ) {
        if was_rejected {
            return;
        }
        let call_key = canonical_tool_call_key(tc_name, args_val);
        self.record_keyed(tc_name, call_key, had_user_edit, out_text, is_error);
    }

    pub fn record_execution_bytes(
        &mut self,
        tc_name: &str,
        args_json: &[u8],
        was_rejected: bool,
        had_user_edit: bool,
        out_text: &mut String,
        is_error: &mut bool,
    ) {
        if was_rejected {
            return;
        }
        let call_key = canonical_tool_call_key_from_bytes(tc_name, args_json);
        self.record_keyed(tc_name, call_key, had_user_edit, out_text, is_error);
    }

    fn bump_key(&mut self, call_key: (String, String), out_hash: u64) -> usize {
        if let Some((_, _, prev_hash, count)) = self
            .entries
            .iter_mut()
            .find(|(k0, k1, _, _)| *k0 == call_key.0 && *k1 == call_key.1)
        {
            if *prev_hash == out_hash {
                *count += 1;
            } else {
                *prev_hash = out_hash;
                *count = 1;
            }
            return *count;
        }
        if self.entries.len() >= MAX_LOOP_GUARD_KEYS {
            self.entries.remove(0);
        }
        self.entries.push((call_key.0, call_key.1, out_hash, 1));
        1
    }

    fn record_keyed(
        &mut self,
        tc_name: &str,
        call_key: (String, String),
        had_user_edit: bool,
        out_text: &mut String,
        is_error: &mut bool,
    ) {
        if !is_read_only_tool(tc_name) {
            // Mutating calls may invalidate prior reads; clear read-only tracking and reset
            // cumulative duplicate blocks so legitimate post-edit re-reads start fresh.
            let prev_self = if had_user_edit {
                None
            } else {
                self.entries
                    .iter()
                    .position(|(k0, k1, _, _)| *k0 == call_key.0 && *k1 == call_key.1)
                    .map(|idx| self.entries.swap_remove(idx))
            };
            self.entries.clear();
            self.total_duplicate_blocks = 0;
            self.force_final_answer = false;
            if let Some(ps) = prev_self {
                self.entries.push(ps);
            }
        }
        if had_user_edit {
            return;
        }

        let out_hash = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            out_text.hash(&mut h);
            is_error.hash(&mut h);
            h.finish()
        };
        let repeat_count = self.bump_key(call_key, out_hash);

        if repeat_count == 2 {
            self.total_duplicate_blocks += 1;
            *is_error = true;
            *out_text = format!(
                "{LOOP_GUARD_PREFIX} (2 times): you already executed `{tc_name}` with identical arguments and received the exact same output earlier in this conversation. Do NOT repeat this call; either change your arguments/tool or provide your final answer now using the results already obtained."
            );
        } else if repeat_count >= 3 {
            self.total_duplicate_blocks += 1;
            *is_error = true;
            *out_text = format!(
                "{LOOP_GUARD_PREFIX} ({repeat_count} times): `{tc_name}` with identical arguments was already executed. Tool calling is now paused; provide your final answer immediately using the tool results already in this conversation."
            );
            self.force_final_answer = true;
        }

        if self.total_duplicate_blocks >= 3 {
            self.force_final_answer = true;
        }
    }

    /// Reconstructs `LoopGuardState` deterministically from persisted entries
    /// since the most recent `EntryKind::User` turn (zero-RAM crash-safe).
    pub fn from_entries(entries: &[EntryRecord]) -> Self {
        let mut state = Self::default();
        let start_idx = entries
            .iter()
            .rposition(|e| e.kind == EntryKind::User)
            .map_or(0, |i| i + 1);

        let mut call_map: std::collections::HashMap<String, (String, Value)> =
            std::collections::HashMap::new();
        for entry in &entries[start_idx..] {
            if entry.kind == EntryKind::Assistant {
                for blk in &entry.canonical.blocks {
                    if let CanonicalBlock::ToolCall {
                        id,
                        name,
                        args_json,
                    } = blk
                    {
                        let args_val: Value = serde_json::from_slice(args_json)
                            .unwrap_or_else(|_| Value::Object(Map::new()));
                        call_map.insert(id.as_str().to_string(), (name.to_string(), args_val));
                    }
                }
            }
        }

        for entry in &entries[start_idx..] {
            for blk in &entry.canonical.blocks {
                if let CanonicalBlock::ToolResult {
                    call_id,
                    name,
                    output_bytes,
                    is_error,
                } = blk
                {
                    let (tc_name, args_val) = call_map
                        .get(call_id.as_str())
                        .cloned()
                        .unwrap_or_else(|| (name.to_string(), Value::Object(Map::new())));
                    let text = String::from_utf8_lossy(output_bytes);
                    if text.starts_with(LOOP_GUARD_PREFIX) {
                        state.total_duplicate_blocks += 1;
                        let call_key = canonical_tool_call_key(&tc_name, &args_val);
                        if let Some((_, _, _, count)) = state
                            .entries
                            .iter_mut()
                            .find(|(k0, k1, _, _)| *k0 == call_key.0 && *k1 == call_key.1)
                        {
                            *count += 1;
                            if *count >= 3 {
                                state.force_final_answer = true;
                            }
                        }
                        if state.total_duplicate_blocks >= 3 {
                            state.force_final_answer = true;
                        }
                    } else {
                        let mut tmp_text = text.into_owned();
                        let mut tmp_err = *is_error;
                        state.record_execution(
                            &tc_name,
                            &args_val,
                            false,
                            false,
                            &mut tmp_text,
                            &mut tmp_err,
                        );
                    }
                }
            }
        }

        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::EntryKind;
    use bytes::Bytes;
    use oka_ai::{CanonicalEntry, CanonicalRole};
    use oka_store::{ConversationId, EntryId, Seq, ShortName};
    use serde_json::json;
    use smallvec::smallvec;

    #[test]
    fn canonical_key_normalizes_default_paths_aliases_and_numbers() {
        assert_eq!(
            canonical_tool_call_key("ls", &json!({})),
            canonical_tool_call_key("ls", &json!({ "path": "." }))
        );
        assert_eq!(
            canonical_tool_call_key("ls", &json!({ "path": "./" })),
            canonical_tool_call_key("list_dir", &json!({ "path": "" }))
        );
        assert_eq!(
            canonical_tool_call_key("grep", &json!({ "pattern": "q" })),
            canonical_tool_call_key(
                "search",
                &json!({ "path": ".", "rel_path": "./", "glob": null, "pattern": "q" })
            )
        );
        assert_ne!(
            canonical_tool_call_key("grep", &json!({ "path": "src", "pattern": "q" })),
            canonical_tool_call_key("grep", &json!({ "pattern": "q" }))
        );
        assert_eq!(
            canonical_tool_call_key("read_file", &json!({ "path": "a.txt", "offset": "5.0" })),
            canonical_tool_call_key("read", &json!({ "offset": 5, "path": "a.txt" }))
        );
        assert_ne!(
            canonical_tool_call_key("read", &json!({ "path": "05", "offset": 5 })),
            canonical_tool_call_key("read", &json!({ "path": "5", "offset": 5 }))
        );
    }

    #[test]
    fn two_tier_loop_guard_blocks_and_mutating_resets_and_reconstructs() {
        let mut lg = LoopGuardState::default();
        let mut out1 = "[{\"name\":\"src\"}]".to_string();
        let mut err1 = false;
        lg.record_execution("ls", &json!({}), false, false, &mut out1, &mut err1);
        assert!(!err1);
        assert!(!lg.force_final_answer);

        let mut out2 = "[{\"name\":\"src\"}]".to_string();
        let mut err2 = false;
        lg.record_execution("ls", &json!({ "path": "." }), false, false, &mut out2, &mut err2);
        assert!(err2);
        assert!(out2.starts_with(LOOP_GUARD_PREFIX));
        assert!(!lg.force_final_answer);
        assert_eq!(lg.total_duplicate_blocks, 1);

        let mut out3 = "[{\"name\":\"src\"}]".to_string();
        let mut err3 = false;
        lg.record_execution(
            "list_dir",
            &json!({ "path": "./" }),
            false,
            false,
            &mut out3,
            &mut err3,
        );
        assert!(err3);
        assert!(out3.contains("(3 times)"));
        assert!(lg.force_final_answer);

        // Mutating tool clears read-only history & resets force_final_answer.
        let mut w_out = "{\"bytes\":4}".to_string();
        let mut w_err = false;
        lg.record_execution("write", &json!({ "path": "a.txt" }), false, false, &mut w_out, &mut w_err);
        assert!(!w_err);
        assert!(!lg.force_final_answer);
        assert_eq!(lg.total_duplicate_blocks, 0);

        let mut out4 = "[{\"name\":\"src\"}]".to_string();
        let mut err4 = false;
        lg.record_execution("ls", &json!({}), false, false, &mut out4, &mut err4);
        assert!(!err4);

        // Verify crash-safe reconstruction via `from_entries` across persisted entries.
        let conv = ConversationId(1);
        let mk_assist = |eid: u64, seq: u64, cid: &str, name: &str, args: &[u8]| EntryRecord {
            id: EntryId(eid),
            conversation_id: conv,
            seq: Seq(seq),
            kind: EntryKind::Assistant,
            token_est: 8,
            by_task_id: None,
            canonical: CanonicalEntry {
                id: EntryId(eid),
                role: CanonicalRole::Assistant,
                blocks: smallvec![CanonicalBlock::ToolCall {
                    id: ShortName::from(cid),
                    name: ShortName::from(name),
                    args_json: Bytes::copy_from_slice(args),
                }],
                token_est: 8,
            },
            created_at: 0,
        };
        let mk_tr = |eid: u64, seq: u64, cid: &str, name: &str, out: &str, err: bool| EntryRecord {
            id: EntryId(eid),
            conversation_id: conv,
            seq: Seq(seq),
            kind: EntryKind::ToolResult,
            token_est: 8,
            by_task_id: None,
            canonical: CanonicalEntry {
                id: EntryId(eid),
                role: CanonicalRole::ToolResult,
                blocks: smallvec![CanonicalBlock::ToolResult {
                    call_id: ShortName::from(cid),
                    name: ShortName::from(name),
                    output_bytes: Bytes::from(out.as_bytes().to_vec()),
                    is_error: err,
                }],
                token_est: 8,
            },
            created_at: 0,
        };

        let entries = vec![
            EntryRecord {
                id: EntryId(1),
                conversation_id: conv,
                seq: Seq(1),
                kind: EntryKind::User,
                token_est: 4,
                by_task_id: None,
                canonical: CanonicalEntry::text(EntryId(1), CanonicalRole::User, "check"),
                created_at: 0,
            },
            mk_assist(2, 2, "c1", "ls", br#"{}"#),
            mk_tr(3, 3, "c1", "ls", "[\"a\"]", false),
            mk_assist(4, 4, "c2", "ls", br#"{"path":"."}"#),
            mk_tr(5, 5, "c2", "ls", &out2, true),
        ];
        let mut rebuilt = LoopGuardState::from_entries(&entries);
        assert_eq!(rebuilt.total_duplicate_blocks, 1);
        assert!(!rebuilt.force_final_answer);

        let mut next_out = "[\"a\"]".to_string();
        let mut next_err = false;
        rebuilt.record_execution("ls", &json!({ "path": "./" }), false, false, &mut next_out, &mut next_err);
        assert!(next_err);
        assert!(next_out.contains("(3 times)"));
        assert!(rebuilt.force_final_answer);
    }
}
