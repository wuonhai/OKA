use bytes::{Bytes, BytesMut};
use oka_store::{ConversationId, EntryId};
use rustc_hash::FxHashMap;
use smallvec::SmallVec;

use crate::types::{
    CanonicalBlock, CanonicalEntry, CanonicalRole, ProviderApi, ProviderVendor, ThinkingLevel,
};

const BLOCK_ENTRIES: usize = 64;

/// Per-request wire serialization options (placed in the dynamic suffix or tail
/// without invalidating the immutable O(1) prefix cache).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct WireRequestOptions {
    pub max_tokens: Option<u64>,
    pub thinking: Option<ThinkingLevel>,
    /// Optional sampling temperature. Automatically omitted when thinking is enabled
    /// on Anthropic Messages / DeepSeek / always-on reasoning models.
    pub temperature: Option<f64>,
    /// Place dynamic ephemeral `cache_control` breakpoints on up to the 2 most recent
    /// Anthropic `user` / `tool_result` turns (staying within the 4-breakpoint cap).
    pub anthropic_cache_control: bool,
    /// When true, emit `"tool_choice":"none"` (OpenAI/DeepSeek/Responses) or
    /// `"tool_choice":{"type":"none"}` (Anthropic) in the closing suffix without
    /// altering the cached static prefix.
    pub tool_choice_none: bool,
    /// Optional explicit vendor hint for exact official parameter serialization.
    /// Falls back to `ProviderVendor::detect(api, "", "", model_id)` when `None`.
    pub vendor: Option<ProviderVendor>,
    /// Enable provider-native server-side web search (never mixed with custom tools on DeepSeek).
    pub native_web_search: bool,
}

impl Default for WireRequestOptions {
    fn default() -> Self {
        Self {
            max_tokens: None,
            thinking: None,
            temperature: None,
            anthropic_cache_control: true,
            tool_choice_none: false,
            vendor: None,
            native_web_search: false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct PreparedWireRequest {
    /// Pre-encoded JSON chunks streamed straight to the HTTP socket without flattening.
    /// With 64-entry frozen blocks, even a 1,000-entry conversation stays on the stack!
    pub chunks: SmallVec<[Bytes; 32]>,
    pub total_bytes: usize,
    pub cache_hits: usize,
    pub cache_misses: usize,
    pub prefix_hash: u64,
}

impl PreparedWireRequest {
    /// Materializes contiguous bytes (primarily for tests and debugging).
    pub fn flatten(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.total_bytes);
        for c in &self.chunks {
            out.extend_from_slice(c);
        }
        out
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct CacheKey {
    api: ProviderApi,
    conversation_id: ConversationId,
}

struct CachedConversationWire {
    prefix_key: u64,
    static_prefix: Bytes,
    /// Number of leading entries already encoded into `frozen_blocks` + `tail_bytes`.
    cached_count: usize,
    last_entry_id: EntryId,
    /// Immutable 64-entry comma-joined chunks (0 heap spill, O(1) prefix reuse).
    frozen_blocks: SmallVec<[Bytes; 16]>,
    frozen_bytes: usize,
    /// Accumulator for the current partial block (< 64 entries).
    tail_raw: Vec<u8>,
    tail_count: usize,
    tail_frozen: Bytes,
    scratch: BytesMut,
}

impl CachedConversationWire {
    fn reset_history(&mut self) {
        self.cached_count = 0;
        self.last_entry_id = EntryId(0);
        self.frozen_blocks.clear();
        self.frozen_bytes = 0;
        self.tail_raw.clear();
        self.tail_count = 0;
        self.tail_frozen = Bytes::new();
    }

    fn append_entry(
        &mut self,
        api: ProviderApi,
        entry: &CanonicalEntry,
        is_first_overall: bool,
        include_reasoning: bool,
    ) {
        if !is_first_overall {
            self.tail_raw.push(b',');
        }
        self.scratch.clear();
        match api {
            ProviderApi::AnthropicMessages => encode_anthropic_entry(&mut self.scratch, entry),
            ProviderApi::OpenAiResponses => encode_responses_entry(&mut self.scratch, entry),
            _ => encode_openai_entry(&mut self.scratch, entry, include_reasoning),
        }
        self.tail_raw.extend_from_slice(&self.scratch);
        self.tail_count += 1;
        self.cached_count += 1;
        self.last_entry_id = entry.id;

        if self.tail_count >= BLOCK_ENTRIES {
            let block = Bytes::copy_from_slice(&self.tail_raw);
            self.frozen_bytes += block.len();
            self.frozen_blocks.push(block);
            self.tail_raw.clear();
            self.tail_count = 0;
            self.tail_frozen = Bytes::new();
        }
    }

    fn finalize_tail(&mut self) {
        if self.tail_count > 0 {
            self.tail_frozen = Bytes::copy_from_slice(&self.tail_raw);
        }
    }
}

/// Per-`(ProviderApi, ConversationId)` O(1) block-chained wire prefix cache.
///
/// Groups immutable history entries into frozen 64-entry `Bytes` blocks so a
/// warm step over a 100K-token conversation performs ZERO `HashMap` lookups,
/// ZERO per-entry iteration, and ZERO `SmallVec` heap spills (typically < 10 chunks).
#[derive(Default)]
pub struct WirePrefixCache {
    caches: FxHashMap<CacheKey, CachedConversationWire>,
}

impl WirePrefixCache {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn evict_conversation(&mut self, conv_id: ConversationId) {
        self.caches.retain(|k, _| k.conversation_id != conv_id);
    }

    pub fn len(&self) -> usize {
        self.caches.len()
    }

    pub fn is_empty(&self) -> bool {
        self.caches.is_empty()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn assemble_request(
        &mut self,
        conversation_id: ConversationId,
        api: ProviderApi,
        model_id: &str,
        system_prompt: &str,
        tools_json: &[u8],
        entries: &[CanonicalEntry],
        tail_reminder: Option<&str>,
    ) -> PreparedWireRequest {
        self.assemble_request_with_max_tokens(
            conversation_id,
            api,
            model_id,
            system_prompt,
            tools_json,
            entries,
            tail_reminder,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn assemble_request_with_max_tokens(
        &mut self,
        conversation_id: ConversationId,
        api: ProviderApi,
        model_id: &str,
        system_prompt: &str,
        tools_json: &[u8],
        entries: &[CanonicalEntry],
        tail_reminder: Option<&str>,
        max_tokens: Option<u64>,
    ) -> PreparedWireRequest {
        self.assemble_request_with_options(
            conversation_id,
            api,
            model_id,
            system_prompt,
            tools_json,
            entries,
            tail_reminder,
            WireRequestOptions {
                max_tokens,
                ..WireRequestOptions::default()
            },
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn assemble_request_with_options(
        &mut self,
        conversation_id: ConversationId,
        api: ProviderApi,
        model_id: &str,
        system_prompt: &str,
        tools_json: &[u8],
        entries: &[CanonicalEntry],
        tail_reminder: Option<&str>,
        opts: WireRequestOptions,
    ) -> PreparedWireRequest {
        let vendor = opts
            .vendor
            .unwrap_or_else(|| ProviderVendor::detect(api, "", "", model_id));
        let key = CacheKey {
            api,
            conversation_id,
        };
        let pkey = fast_hash_prefix(
            api,
            vendor,
            opts.native_web_search,
            model_id,
            system_prompt,
            tools_json,
            opts.anthropic_cache_control,
        );

        let slot = self.caches.entry(key).or_insert_with(|| CachedConversationWire {
            prefix_key: 0,
            static_prefix: Bytes::new(),
            cached_count: 0,
            last_entry_id: EntryId(0),
            frozen_blocks: SmallVec::new(),
            frozen_bytes: 0,
            tail_raw: Vec::with_capacity(4096),
            tail_count: 0,
            tail_frozen: Bytes::new(),
            scratch: BytesMut::with_capacity(4096),
        });

        let mut cache_hits = 0usize;
        let mut cache_misses = 0usize;

        if slot.prefix_key != pkey || slot.static_prefix.is_empty() {
            slot.static_prefix = encode_static_prefix(
                &mut slot.scratch,
                api,
                vendor,
                opts.native_web_search,
                model_id,
                system_prompt,
                tools_json,
                opts.anthropic_cache_control,
            );
            slot.prefix_key = pkey;
            slot.reset_history();
            cache_misses += 1;
        } else {
            cache_hits += 1;
        }

        let has_leading_system_msg = matches!(api, ProviderApi::OpenAiCompletions | ProviderApi::DeepSeek)
            && !system_prompt.is_empty();

        let effective_has_tools = has_non_empty_tool_array(tools_json)
            || (opts.native_web_search
                && ((vendor == ProviderVendor::DeepSeek && !has_non_empty_tool_array(tools_json))
                    || matches!(vendor, ProviderVendor::Anthropic | ProviderVendor::MiniMax)));

        // For Anthropic Messages with dynamic cache_control enabled, keep entries prior to
        // the earliest dynamic breakpoint in the O(1) frozen prefix cache and encode only
        // the short suffix (typically 1..4 entries) with ephemeral cache_control markers.
        let mut bp_indices: SmallVec<[usize; 2]> = SmallVec::new();
        let prefix_limit = if api == ProviderApi::AnthropicMessages && opts.anthropic_cache_control {
            let static_bps = usize::from(!system_prompt.is_empty()) + usize::from(effective_has_tools);
            let max_msg_bps = 4usize.saturating_sub(static_bps).min(2);
            if max_msg_bps > 0 {
                for idx in (0..entries.len()).rev() {
                    let e = &entries[idx];
                    if e.role != CanonicalRole::Assistant
                        && e.blocks.iter().any(|b| !matches!(b, CanonicalBlock::Thinking(_)))
                    {
                        bp_indices.push(idx);
                        if bp_indices.len() >= max_msg_bps {
                            break;
                        }
                    }
                }
            }
            bp_indices.last().copied().unwrap_or(entries.len())
        } else {
            entries.len()
        };

        // O(1) prefix validation: check only length & boundary EntryId against `prefix_limit`!
        let prefix_valid = prefix_limit >= slot.cached_count
            && (slot.cached_count == 0 || entries[slot.cached_count - 1].id == slot.last_entry_id);
        if !prefix_valid {
            slot.reset_history();
        }

        cache_hits += slot.cached_count;
        let include_reasoning = vendor.preserves_reasoning_content();
        let start = slot.cached_count;
        if start < prefix_limit {
            for (offset, entry) in entries[start..prefix_limit].iter().enumerate() {
                slot.append_entry(
                    api,
                    entry,
                    !has_leading_system_msg && start + offset == 0,
                    include_reasoning,
                );
                cache_misses += 1;
            }
            slot.finalize_tail();
        }

        const COMMA: Bytes = Bytes::from_static(b",");

        // Typically <= 10 chunks even for 100K-token conversations (100% stack SmallVec!).
        let mut chunks: SmallVec<[Bytes; 32]> = SmallVec::new();
        let mut total_bytes = slot.static_prefix.len() + slot.frozen_bytes + slot.tail_frozen.len();
        chunks.push(slot.static_prefix.clone());
        for blk in &slot.frozen_blocks {
            chunks.push(blk.clone());
        }
        if !slot.tail_frozen.is_empty() {
            chunks.push(slot.tail_frozen.clone());
        }

        // Encode short dynamic Anthropic tail (entries from earliest dynamic cache breakpoint).
        if prefix_limit < entries.len() {
            slot.scratch.clear();
            for (idx, entry) in entries.iter().enumerate().skip(prefix_limit) {
                if idx > 0 || has_leading_system_msg {
                    slot.scratch.extend_from_slice(b",");
                }
                let mark_cc = bp_indices.contains(&idx);
                encode_anthropic_entry_with_cc(&mut slot.scratch, entry, mark_cc);
                cache_misses += 1;
            }
            let dynamic_tail = slot.scratch.split().freeze();
            total_bytes += dynamic_tail.len();
            chunks.push(dynamic_tail);
        }

        if let Some(reminder) = tail_reminder.filter(|s| !s.is_empty()) {
            if !entries.is_empty() || has_leading_system_msg {
                total_bytes += 1;
                chunks.push(COMMA);
            }
            let tail = encode_tail_reminder(&mut slot.scratch, api, reminder);
            total_bytes += tail.len();
            chunks.push(tail);
        }

        let closing = encode_closing_suffix(&mut slot.scratch, api, vendor, model_id, opts);
        total_bytes += closing.len();
        chunks.push(closing);

        PreparedWireRequest {
            chunks,
            total_bytes,
            cache_hits,
            cache_misses,
            prefix_hash: pkey,
        }
    }
}

fn fast_hash_prefix(
    api: ProviderApi,
    vendor: ProviderVendor,
    native_web_search: bool,
    model_id: &str,
    system_prompt: &str,
    tools_json: &[u8],
    anthropic_cache_control: bool,
) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = rustc_hash::FxHasher::default();
    api.hash(&mut h);
    vendor.hash(&mut h);
    native_web_search.hash(&mut h);
    model_id.hash(&mut h);
    system_prompt.hash(&mut h);
    tools_json.hash(&mut h);
    anthropic_cache_control.hash(&mut h);
    h.finish()
}

fn convert_chat_tools_to_responses(tools_json: &[u8], append_native: &[serde_json::Value]) -> Option<Vec<u8>> {
    let mut arr: Vec<serde_json::Value> = if has_non_empty_tool_array(tools_json) {
        serde_json::from_slice(tools_json).unwrap_or_default()
    } else {
        Vec::new()
    };
    let mut out: Vec<serde_json::Value> = Vec::with_capacity(arr.len() + append_native.len());
    for item in arr.drain(..) {
        if item.get("type").and_then(serde_json::Value::as_str) == Some("function") {
            if let Some(func) = item.get("function").and_then(serde_json::Value::as_object) {
                let mut flat = serde_json::Map::new();
                flat.insert("type".into(), serde_json::Value::String("function".into()));
                for k in ["name", "description", "parameters", "strict"] {
                    if let Some(v) = func.get(k) {
                        flat.insert(k.into(), v.clone());
                    }
                }
                out.push(serde_json::Value::Object(flat));
                continue;
            }
        }
        out.push(item);
    }
    for n in append_native {
        out.push(n.clone());
    }
    if out.is_empty() {
        None
    } else {
        serde_json::to_vec(&out).ok()
    }
}

fn encode_static_prefix(
    buf: &mut BytesMut,
    api: ProviderApi,
    vendor: ProviderVendor,
    native_web_search: bool,
    model_id: &str,
    system_prompt: &str,
    tools_json: &[u8],
    anthropic_cache_control: bool,
) -> Bytes {
    buf.clear();
    let trimmed_tools = trim_ascii_whitespace(tools_json);
    let has_tools = has_non_empty_tool_array(trimmed_tools);
    match api {
        ProviderApi::AnthropicMessages => {
            buf.extend_from_slice(br#"{"model":"#);
            push_json_str(buf, model_id);
            if !system_prompt.is_empty() {
                buf.extend_from_slice(br#","system":[{"type":"text","text":"#);
                push_json_str(buf, system_prompt);
                if anthropic_cache_control {
                    buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}}]"#);
                } else {
                    buf.extend_from_slice(br#"}]"#);
                }
            }
            let effective_tools_owned: Option<Vec<u8>> = if native_web_search {
                if vendor == ProviderVendor::DeepSeek && !has_tools {
                    Some(br#"[{"type":"deepseek_web_search","name":"deepseek_web_search"},{"type":"deepseek_read_url","name":"deepseek_read_url"}]"#.to_vec())
                } else if matches!(vendor, ProviderVendor::Anthropic | ProviderVendor::MiniMax) {
                    let mut list: Vec<serde_json::Value> = if has_tools {
                        serde_json::from_slice(trimmed_tools).unwrap_or_default()
                    } else {
                        Vec::new()
                    };
                    list.push(serde_json::json!({"type": "web_search_20250305", "name": "web_search"}));
                    serde_json::to_vec(&list).ok()
                } else {
                    None
                }
            } else {
                None
            };
            let eff_slice = effective_tools_owned.as_deref().unwrap_or(trimmed_tools);
            let eff_has_tools = has_non_empty_tool_array(eff_slice);
            if eff_has_tools {
                buf.extend_from_slice(br#","tools":"#);
                if anthropic_cache_control {
                    append_anthropic_tools_with_cache_control(buf, eff_slice);
                } else {
                    buf.extend_from_slice(eff_slice);
                }
            }
            buf.extend_from_slice(br#","stream":true,"messages":["#);
        }
        ProviderApi::OpenAiResponses => {
            buf.extend_from_slice(br#"{"model":"#);
            push_json_str(buf, model_id);
            if !system_prompt.is_empty() {
                buf.extend_from_slice(br#","instructions":"#);
                push_json_str(buf, system_prompt);
            }
            let native_items: Vec<serde_json::Value> = if native_web_search {
                if vendor == ProviderVendor::DeepSeek && !has_tools {
                    vec![
                        serde_json::json!({"type": "deepseek_web_search"}),
                        serde_json::json!({"type": "deepseek_read_url"}),
                    ]
                } else if matches!(
                    vendor,
                    ProviderVendor::OpenAi
                        | ProviderVendor::Grok
                        | ProviderVendor::Meta
                        | ProviderVendor::MiniMax
                        | ProviderVendor::Kimi
                ) {
                    vec![serde_json::json!({"type": "web_search"})]
                } else {
                    Vec::new()
                }
            } else {
                Vec::new()
            };
            if let Some(resp_tools) = convert_chat_tools_to_responses(trimmed_tools, &native_items) {
                buf.extend_from_slice(br#","tools":"#);
                buf.extend_from_slice(&resp_tools);
            }
            buf.extend_from_slice(br#","stream":true,"input":["#);
        }
        ProviderApi::OpenAiCompletions | ProviderApi::DeepSeek => {
            buf.extend_from_slice(br#"{"model":"#);
            push_json_str(buf, model_id);
            if native_web_search && vendor == ProviderVendor::DeepSeek && !has_tools {
                buf.extend_from_slice(
                    br#","tools":[{"type":"deepseek_web_search"},{"type":"deepseek_read_url"}]"#,
                );
            } else if has_tools {
                buf.extend_from_slice(br#","tools":"#);
                buf.extend_from_slice(trimmed_tools);
            }
            buf.extend_from_slice(
                br#","stream":true,"stream_options":{"include_usage":true},"messages":["#,
            );
            if !system_prompt.is_empty() {
                buf.extend_from_slice(br#"{"role":"system","content":"#);
                push_json_str(buf, system_prompt);
                buf.extend_from_slice(br#"}"#);
            }
        }
        ProviderApi::Faux => {
            buf.extend_from_slice(br#"{"model":"#);
            push_json_str(buf, model_id);
            buf.extend_from_slice(br#","stream":true,"messages":["#);
        }
    }
    buf.split().freeze()
}

/// Returns true if `tools_json` is a non-empty JSON array containing at least one tool object.
fn has_non_empty_tool_array(tools_json: &[u8]) -> bool {
    let trimmed = trim_ascii_whitespace(tools_json);
    if trimmed.starts_with(b"[") && trimmed.ends_with(b"]") {
        let inner = trim_ascii_whitespace(&trimmed[1..trimmed.len() - 1]);
        return inner.ends_with(b"}");
    }
    false
}

fn encode_closing_suffix(
    buf: &mut BytesMut,
    api: ProviderApi,
    vendor: ProviderVendor,
    model_id: &str,
    opts: WireRequestOptions,
) -> Bytes {
    const CLOSE_ARRAY_OBJ: Bytes = Bytes::from_static(b"]}");
    const CLOSE_ANTHROPIC_DEFAULT: Bytes = Bytes::from_static(b"],\"max_tokens\":4096}");

    let model_lc = model_id.to_ascii_lowercase();
    let is_deepseek = vendor == ProviderVendor::DeepSeek;
    let is_reasoner = is_deepseek && (model_lc.contains("reasoner") || model_lc.contains("r1"));
    let is_adaptive_claude = vendor == ProviderVendor::Anthropic
        && (model_lc.contains("opus-4-7")
            || model_lc.contains("opus-4-8")
            || model_lc.contains("-5-")
            || model_lc.contains("-5.")
            || model_lc.contains("fable"));

    match api {
        ProviderApi::AnthropicMessages => {
            if opts.thinking.is_none()
                && opts.temperature.is_none()
                && opts.max_tokens.filter(|&m| m > 0 && m != 4096).is_none()
                && !opts.tool_choice_none
            {
                return CLOSE_ANTHROPIC_DEFAULT;
            }
            buf.clear();
            buf.extend_from_slice(b"]");
            let mut max_tokens = opts.max_tokens.filter(|&m| m > 0).unwrap_or(4096);
            let mut thinking_enabled = false;

            if let Some(level) = opts.thinking {
                match vendor {
                    ProviderVendor::DeepSeek => {
                        if level == ThinkingLevel::Off {
                            if !is_reasoner {
                                buf.extend_from_slice(br#","thinking":{"type":"disabled"}"#);
                            }
                        } else {
                            thinking_enabled = true;
                            let effort = match level {
                                ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                                ThinkingLevel::Max => "max",
                                _ => "high",
                            };
                            buf.extend_from_slice(br#","thinking":{"type":"enabled"},"output_config":{"effort":""#);
                            buf.extend_from_slice(effort.as_bytes());
                            buf.extend_from_slice(br#""}"#);
                        }
                    }
                    ProviderVendor::MiniMax => {
                        // MiniMax M4 is always-on adaptive; control depth via `output_config.effort`.
                        thinking_enabled = true;
                        let effort = match level {
                            ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                            ThinkingLevel::Medium => "medium",
                            ThinkingLevel::Max => "max",
                            ThinkingLevel::High => "high",
                        };
                        buf.extend_from_slice(br#","output_config":{"effort":""#);
                        buf.extend_from_slice(effort.as_bytes());
                        buf.extend_from_slice(br#""}"#);
                    }
                    ProviderVendor::Kimi => {
                        // Kimi K3/K3.1/K3.2 always think; control via `output_config.effort`.
                        thinking_enabled = true;
                        let effort = match level {
                            ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                            ThinkingLevel::Medium => "medium",
                            ThinkingLevel::Max => "max",
                            ThinkingLevel::High => "high",
                        };
                        buf.extend_from_slice(br#","output_config":{"effort":""#);
                        buf.extend_from_slice(effort.as_bytes());
                        buf.extend_from_slice(br#""}"#);
                    }
                    _ => {
                        if level == ThinkingLevel::Off {
                            buf.extend_from_slice(br#","thinking":{"type":"disabled"}"#);
                        } else {
                            thinking_enabled = true;
                            if is_adaptive_claude {
                                let effort = match level {
                                    ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                                    ThinkingLevel::Medium => "medium",
                                    ThinkingLevel::Max => "max",
                                    _ => "high",
                                };
                                buf.extend_from_slice(br#","thinking":{"type":"adaptive"},"output_config":{"effort":""#);
                                buf.extend_from_slice(effort.as_bytes());
                                buf.extend_from_slice(br#""}"#);
                            } else {
                                let mut budget = match level {
                                    ThinkingLevel::Minimal => 1024u64,
                                    ThinkingLevel::Low => 2048,
                                    ThinkingLevel::Medium => 8192,
                                    ThinkingLevel::High | ThinkingLevel::Max | ThinkingLevel::Off => 16384,
                                };
                                if max_tokens > 1024 && budget >= max_tokens {
                                    budget = max_tokens - 1024;
                                }
                                budget = budget.max(1024);
                                if max_tokens <= budget {
                                    max_tokens = budget + 1024;
                                }
                                let field = format!(r#","thinking":{{"type":"enabled","budget_tokens":{budget}}}"#);
                                buf.extend_from_slice(field.as_bytes());
                            }
                        }
                    }
                }
            }

            let mt_field = format!(r#","max_tokens":{max_tokens}"#);
            buf.extend_from_slice(mt_field.as_bytes());

            if let Some(temp) = opts.temperature.filter(|t| t.is_finite()) {
                if !thinking_enabled && !is_reasoner {
                    let tf = format!(r#","temperature":{temp}"#);
                    buf.extend_from_slice(tf.as_bytes());
                }
            }
            if opts.tool_choice_none {
                buf.extend_from_slice(br#","tool_choice":{"type":"none"}"#);
            }

            buf.extend_from_slice(b"}");
            buf.split().freeze()
        }
        ProviderApi::OpenAiResponses => {
            if opts.thinking.is_none()
                && opts.max_tokens.filter(|&m| m > 0).is_none()
                && !opts.tool_choice_none
            {
                return CLOSE_ARRAY_OBJ;
            }
            buf.clear();
            buf.extend_from_slice(b"]");
            if let Some(level) = opts.thinking {
                let effort = match vendor {
                    ProviderVendor::DeepSeek => match level {
                        ThinkingLevel::Off => "none",
                        ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                        ThinkingLevel::Max => "max",
                        ThinkingLevel::Medium | ThinkingLevel::High => "high",
                    },
                    ProviderVendor::Meta => match level {
                        // Meta Muse returns HTTP 400 on "none" — clamp to "minimal".
                        ThinkingLevel::Off | ThinkingLevel::Minimal => "minimal",
                        ThinkingLevel::Low => "low",
                        ThinkingLevel::Medium => "medium",
                        ThinkingLevel::High => "high",
                        ThinkingLevel::Max => "max",
                    },
                    ProviderVendor::Kimi | ProviderVendor::MiniMax => match level {
                        ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                        ThinkingLevel::Medium => "medium",
                        ThinkingLevel::High => "high",
                        ThinkingLevel::Max => "max",
                    },
                    _ => match level {
                        ThinkingLevel::Off => "none",
                        ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                        ThinkingLevel::Medium => "medium",
                        ThinkingLevel::High => "high",
                        ThinkingLevel::Max => "max",
                    },
                };
                buf.extend_from_slice(br#","reasoning":{"effort":""#);
                buf.extend_from_slice(effort.as_bytes());
                buf.extend_from_slice(br#""}"#);
            }
            if let Some(mt) = opts.max_tokens.filter(|&m| m > 0) {
                let mt_field = format!(r#","max_output_tokens":{mt}"#);
                buf.extend_from_slice(mt_field.as_bytes());
            }
            if opts.tool_choice_none {
                buf.extend_from_slice(br#","tool_choice":"none""#);
            }
            buf.extend_from_slice(b"}");
            buf.split().freeze()
        }
        _ => {
            let emit_qwen_search = vendor == ProviderVendor::Qwen && opts.native_web_search;
            if opts.thinking.is_none()
                && opts.temperature.is_none()
                && opts.max_tokens.filter(|&m| m > 0).is_none()
                && !opts.tool_choice_none
                && !emit_qwen_search
            {
                return CLOSE_ARRAY_OBJ;
            }
            buf.clear();
            buf.extend_from_slice(b"]");
            let mut thinking_enabled = false;
            if let Some(level) = opts.thinking {
                match vendor {
                    ProviderVendor::DeepSeek => {
                        if level == ThinkingLevel::Off {
                            if !is_reasoner {
                                buf.extend_from_slice(br#","thinking":{"type":"disabled"}"#);
                            }
                        } else {
                            thinking_enabled = true;
                            let effort = match level {
                                ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                                ThinkingLevel::Max => "max",
                                _ => "high",
                            };
                            buf.extend_from_slice(br#","thinking":{"type":"enabled"},"reasoning_effort":""#);
                            buf.extend_from_slice(effort.as_bytes());
                            buf.extend_from_slice(br#"""#);
                        }
                    }
                    ProviderVendor::Qwen => {
                        if level == ThinkingLevel::Off {
                            buf.extend_from_slice(br#","enable_thinking":false"#);
                        } else {
                            thinking_enabled = true;
                            let budget = match level {
                                ThinkingLevel::Minimal | ThinkingLevel::Low => 2048u32,
                                ThinkingLevel::Medium => 8192,
                                ThinkingLevel::High => 16384,
                                ThinkingLevel::Max | ThinkingLevel::Off => 32768,
                            };
                            let field = format!(r#","enable_thinking":true,"thinking_budget":{budget}"#);
                            buf.extend_from_slice(field.as_bytes());
                        }
                    }
                    ProviderVendor::Kimi => {
                        // Official Kimi K3/K3.1/K3.2 spec: do NOT emit `thinking` object!
                        thinking_enabled = true;
                        let effort = match level {
                            ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                            ThinkingLevel::Medium => "medium",
                            ThinkingLevel::High => "high",
                            ThinkingLevel::Max => "max",
                        };
                        buf.extend_from_slice(br#","reasoning_effort":""#);
                        buf.extend_from_slice(effort.as_bytes());
                        buf.extend_from_slice(br#"""#);
                    }
                    ProviderVendor::Meta => {
                        // Meta Muse returns HTTP 400 on "none" — clamp Off -> "minimal".
                        thinking_enabled = true;
                        let effort = match level {
                            ThinkingLevel::Off | ThinkingLevel::Minimal => "minimal",
                            ThinkingLevel::Low => "low",
                            ThinkingLevel::Medium => "medium",
                            ThinkingLevel::High => "high",
                            ThinkingLevel::Max => "max",
                        };
                        buf.extend_from_slice(br#","reasoning_effort":""#);
                        buf.extend_from_slice(effort.as_bytes());
                        buf.extend_from_slice(br#"""#);
                    }
                    _ => {
                        if level != ThinkingLevel::Off {
                            thinking_enabled = true;
                            let effort = match level {
                                ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                                ThinkingLevel::Medium => "medium",
                                ThinkingLevel::Max => "max",
                                _ => "high",
                            };
                            buf.extend_from_slice(br#","reasoning_effort":""#);
                            buf.extend_from_slice(effort.as_bytes());
                            buf.extend_from_slice(br#"""#);
                        }
                    }
                }
            }
            if emit_qwen_search {
                buf.extend_from_slice(
                    br#","enable_search":true,"search_options":{"search_strategy":"turbo"}"#,
                );
            }
            if let Some(mt) = opts.max_tokens.filter(|&m| m > 0) {
                let mt_field = format!(r#","max_tokens":{mt}"#);
                buf.extend_from_slice(mt_field.as_bytes());
            }
            if let Some(temp) = opts.temperature.filter(|t| t.is_finite()) {
                if !thinking_enabled && !is_reasoner {
                    let tf = format!(r#","temperature":{temp}"#);
                    buf.extend_from_slice(tf.as_bytes());
                }
            }
            if opts.tool_choice_none {
                buf.extend_from_slice(br#","tool_choice":"none""#);
            }
            buf.extend_from_slice(b"}");
            buf.split().freeze()
        }
    }
}

/// Appends a JSON array of Anthropic tool definitions, injecting
/// `"cache_control":{"type":"ephemeral"}` onto the last tool object when not already present.
fn append_anthropic_tools_with_cache_control(buf: &mut BytesMut, tools_json: &[u8]) {
    let trimmed = trim_ascii_whitespace(tools_json);
    if trimmed.starts_with(b"[") && trimmed.ends_with(b"]") {
        let inner = trim_ascii_whitespace(&trimmed[1..trimmed.len() - 1]);
        if inner.ends_with(b"}") && !inner.ends_with(br#""cache_control":{"type":"ephemeral"}}"#) {
            // Splice cache_control onto the last object in the array without parsing the whole schema.
            let prefix_len = inner.len() - 1;
            let before_close = trim_ascii_whitespace(&inner[..prefix_len]);
            buf.extend_from_slice(b"[");
            buf.extend_from_slice(before_close);
            if before_close.ends_with(b"{") {
                buf.extend_from_slice(br#""cache_control":{"type":"ephemeral"}}]"#);
            } else {
                buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}}]"#);
            }
            return;
        }
    }
    buf.extend_from_slice(tools_json);
}

fn trim_ascii_whitespace(mut s: &[u8]) -> &[u8] {
    while let Some(&first) = s.first() {
        if first.is_ascii_whitespace() {
            s = &s[1..];
        } else {
            break;
        }
    }
    while let Some(&last) = s.last() {
        if last.is_ascii_whitespace() {
            s = &s[..s.len() - 1];
        } else {
            break;
        }
    }
    s
}

fn encode_openai_entry(buf: &mut BytesMut, entry: &CanonicalEntry, include_reasoning: bool) {
    match entry.role {
        CanonicalRole::System => {
            buf.extend_from_slice(br#"{"role":"system","content":"#);
            push_joined_text(buf, &entry.blocks);
            buf.extend_from_slice(b"}");
        }
        CanonicalRole::User => {
            buf.extend_from_slice(br#"{"role":"user","content":"#);
            push_joined_text(buf, &entry.blocks);
            buf.extend_from_slice(b"}");
        }
        CanonicalRole::Assistant => {
            buf.extend_from_slice(br#"{"role":"assistant","content":"#);
            let has_text = entry.blocks.iter().any(|b| matches!(b, CanonicalBlock::Text(_)));
            let has_tool_call = entry
                .blocks
                .iter()
                .any(|b| matches!(b, CanonicalBlock::ToolCall { .. }));
            if has_text {
                push_joined_text(buf, &entry.blocks);
            } else if !has_tool_call {
                buf.extend_from_slice(br#""""#);
            } else {
                buf.extend_from_slice(b"null");
            }
            let mut first_tc = true;
            for b in &entry.blocks {
                if let CanonicalBlock::ToolCall { id, name, args_json } = b {
                    if first_tc {
                        buf.extend_from_slice(br#","tool_calls":["#);
                        first_tc = false;
                    } else {
                        buf.extend_from_slice(b",");
                    }
                    buf.extend_from_slice(br#"{"id":"#);
                    push_json_str(buf, id.as_str());
                    buf.extend_from_slice(br#","type":"function","function":{"name":"#);
                    push_json_str(buf, name.as_str());
                    buf.extend_from_slice(br#","arguments":"#);
                    let args_str = std::str::from_utf8(args_json).unwrap_or("{}");
                    push_json_str(buf, args_str);
                    buf.extend_from_slice(b"}}");
                }
            }
            if !first_tc {
                buf.extend_from_slice(b"]");
            }
            if include_reasoning {
                let has_thinking = entry
                    .blocks
                    .iter()
                    .any(|b| matches!(b, CanonicalBlock::Thinking(t) if !t.is_empty()));
                if has_thinking {
                    buf.extend_from_slice(br#","reasoning_content":"#);
                    push_joined_thinking(buf, &entry.blocks);
                } else if has_tool_call {
                    buf.extend_from_slice(br#","reasoning_content":"""#);
                }
            }
            buf.extend_from_slice(b"}");
        }
        CanonicalRole::ToolResult => {
            let mut emitted = 0usize;
            for b in &entry.blocks {
                if let CanonicalBlock::ToolResult {
                    call_id,
                    output_bytes,
                    ..
                } = b
                {
                    if emitted > 0 {
                        buf.extend_from_slice(b",");
                    }
                    buf.extend_from_slice(br#"{"role":"tool","tool_call_id":"#);
                    push_json_str(buf, call_id.as_str());
                    buf.extend_from_slice(br#","content":"#);
                    let out_str = std::str::from_utf8(output_bytes).unwrap_or("");
                    push_json_str(buf, out_str);
                    buf.extend_from_slice(b"}");
                    emitted += 1;
                }
            }
            if emitted == 0 {
                buf.extend_from_slice(br#"{"role":"tool","tool_call_id":"","content":""}"#);
            }
        }
    }
}

fn encode_anthropic_entry(buf: &mut BytesMut, entry: &CanonicalEntry) {
    encode_anthropic_entry_with_cc(buf, entry, false);
}

fn encode_anthropic_entry_with_cc(buf: &mut BytesMut, entry: &CanonicalEntry, add_cache_control: bool) {
    let role = match entry.role {
        CanonicalRole::Assistant => "assistant",
        _ => "user",
    };
    // Omit unsigned `CanonicalBlock::Thinking` blocks on Anthropic Messages history:
    // Anthropic and DeepSeek's Anthropic gateway reject `thinking` blocks lacking a
    // cryptographic `signature` field (HTTP 400).
    let last_emitted_idx = entry
        .blocks
        .iter()
        .rposition(|b| !matches!(b, CanonicalBlock::Thinking(_)));
    buf.extend_from_slice(br#"{"role":""#);
    buf.extend_from_slice(role.as_bytes());
    buf.extend_from_slice(br#"","content":["#);
    let mut emitted = 0usize;
    for (idx, block) in entry.blocks.iter().enumerate() {
        if matches!(block, CanonicalBlock::Thinking(_)) {
            continue;
        }
        if emitted > 0 {
            buf.extend_from_slice(b",");
        }
        let cc = add_cache_control && last_emitted_idx == Some(idx);
        match block {
            CanonicalBlock::Text(t) => {
                buf.extend_from_slice(br#"{"type":"text","text":"#);
                push_json_str(buf, std::str::from_utf8(t).unwrap_or(""));
                if cc {
                    buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}"#);
                }
                buf.extend_from_slice(b"}");
            }
            CanonicalBlock::Thinking(_) => unreachable!(),
            CanonicalBlock::ToolCall { id, name, args_json } => {
                buf.extend_from_slice(br#"{"type":"tool_use","id":"#);
                push_json_str(buf, id.as_str());
                buf.extend_from_slice(br#","name":"#);
                push_json_str(buf, name.as_str());
                buf.extend_from_slice(br#","input":"#);
                if args_json.is_empty() {
                    buf.extend_from_slice(b"{}");
                } else {
                    buf.extend_from_slice(args_json);
                }
                if cc {
                    buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}"#);
                }
                buf.extend_from_slice(b"}");
            }
            CanonicalBlock::ToolResult {
                call_id,
                output_bytes,
                is_error,
                ..
            } => {
                buf.extend_from_slice(br#"{"type":"tool_result","tool_use_id":"#);
                push_json_str(buf, call_id.as_str());
                buf.extend_from_slice(br#","is_error":"#);
                buf.extend_from_slice(if *is_error { b"true" } else { b"false" });
                buf.extend_from_slice(br#","content":"#);
                push_json_str(buf, std::str::from_utf8(output_bytes).unwrap_or(""));
                if cc {
                    buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}"#);
                }
                buf.extend_from_slice(b"}");
            }
        }
        emitted += 1;
    }
    if emitted == 0 {
        buf.extend_from_slice(br#"{"type":"text","text":" ""#);
        if add_cache_control {
            buf.extend_from_slice(br#","cache_control":{"type":"ephemeral"}"#);
        }
        buf.extend_from_slice(b"}");
    }
    buf.extend_from_slice(b"]}");
}

fn encode_responses_entry(buf: &mut BytesMut, entry: &CanonicalEntry) {
    match entry.role {
        CanonicalRole::System => {
            buf.extend_from_slice(br#"{"type":"message","role":"system","content":"#);
            push_joined_text(buf, &entry.blocks);
            buf.extend_from_slice(b"}");
        }
        CanonicalRole::User => {
            buf.extend_from_slice(br#"{"type":"message","role":"user","content":"#);
            push_joined_text(buf, &entry.blocks);
            buf.extend_from_slice(b"}");
        }
        CanonicalRole::Assistant => {
            let mut emitted = 0usize;
            let has_text = entry
                .blocks
                .iter()
                .any(|b| matches!(b, CanonicalBlock::Text(t) if !t.is_empty()));
            if has_text {
                buf.extend_from_slice(
                    br#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":"#,
                );
                push_joined_text(buf, &entry.blocks);
                buf.extend_from_slice(b"}]}");
                emitted += 1;
            }
            for b in &entry.blocks {
                if let CanonicalBlock::ToolCall { id, name, args_json } = b {
                    if emitted > 0 {
                        buf.extend_from_slice(b",");
                    }
                    buf.extend_from_slice(br#"{"type":"function_call","call_id":"#);
                    push_json_str(buf, id.as_str());
                    buf.extend_from_slice(br#","name":"#);
                    push_json_str(buf, name.as_str());
                    buf.extend_from_slice(br#","arguments":"#);
                    let args_str = std::str::from_utf8(args_json).unwrap_or("{}");
                    push_json_str(buf, args_str);
                    buf.extend_from_slice(b"}");
                    emitted += 1;
                }
            }
            if emitted == 0 {
                buf.extend_from_slice(
                    br#"{"type":"message","role":"assistant","content":[{"type":"output_text","text":""}]}"#,
                );
            }
        }
        CanonicalRole::ToolResult => {
            let mut emitted = 0usize;
            for b in &entry.blocks {
                if let CanonicalBlock::ToolResult {
                    call_id,
                    output_bytes,
                    ..
                } = b
                {
                    if emitted > 0 {
                        buf.extend_from_slice(b",");
                    }
                    buf.extend_from_slice(br#"{"type":"function_call_output","call_id":"#);
                    push_json_str(buf, call_id.as_str());
                    buf.extend_from_slice(br#","output":"#);
                    let out_str = std::str::from_utf8(output_bytes).unwrap_or("");
                    push_json_str(buf, out_str);
                    buf.extend_from_slice(b"}");
                    emitted += 1;
                }
            }
            if emitted == 0 {
                buf.extend_from_slice(
                    br#"{"type":"function_call_output","call_id":"","output":""}"#,
                );
            }
        }
    }
}

fn encode_tail_reminder(buf: &mut BytesMut, api: ProviderApi, reminder: &str) -> Bytes {
    buf.clear();
    match api {
        ProviderApi::AnthropicMessages => {
            buf.extend_from_slice(br#"{"role":"user","content":[{"type":"text","text":"#);
            let wrapped = format!("<system-reminder>\n{reminder}\n</system-reminder>");
            push_json_str(buf, &wrapped);
            buf.extend_from_slice(b"}]}");
        }
        ProviderApi::OpenAiResponses => {
            buf.extend_from_slice(br#"{"type":"message","role":"user","content":"#);
            let wrapped = format!("<system-reminder>\n{reminder}\n</system-reminder>");
            push_json_str(buf, &wrapped);
            buf.extend_from_slice(b"}");
        }
        _ => {
            buf.extend_from_slice(br#"{"role":"user","content":"#);
            let wrapped = format!("<system-reminder>\n{reminder}\n</system-reminder>");
            push_json_str(buf, &wrapped);
            buf.extend_from_slice(b"}");
        }
    }
    buf.split().freeze()
}

fn push_joined_text(buf: &mut BytesMut, blocks: &[CanonicalBlock]) {
    buf.extend_from_slice(b"\"");
    for block in blocks {
        if let CanonicalBlock::Text(t) = block {
            push_json_escaped(buf, std::str::from_utf8(t).unwrap_or(""));
        }
    }
    buf.extend_from_slice(b"\"");
}

fn push_joined_thinking(buf: &mut BytesMut, blocks: &[CanonicalBlock]) {
    buf.extend_from_slice(b"\"");
    for block in blocks {
        if let CanonicalBlock::Thinking(t) = block {
            push_json_escaped(buf, std::str::from_utf8(t).unwrap_or(""));
        }
    }
    buf.extend_from_slice(b"\"");
}

#[inline]
fn push_json_str(buf: &mut BytesMut, s: &str) {
    buf.extend_from_slice(b"\"");
    push_json_escaped(buf, s);
    buf.extend_from_slice(b"\"");
}

#[inline]
fn push_json_escaped(buf: &mut BytesMut, s: &str) {
    let bytes = s.as_bytes();
    let mut start = 0usize;
    for (i, &b) in bytes.iter().enumerate() {
        let esc: Option<&[u8]> = match b {
            b'"' => Some(br#"\""#),
            b'\\' => Some(br#"\\"#),
            b'\n' => Some(br#"\n"#),
            b'\r' => Some(br#"\r"#),
            b'\t' => Some(br#"\t"#),
            0x08 => Some(br#"\b"#),
            0x0c => Some(br#"\f"#),
            c if c < 0x20 => {
                buf.extend_from_slice(&bytes[start..i]);
                let hex = format!("\\u{c:04x}");
                buf.extend_from_slice(hex.as_bytes());
                start = i + 1;
                continue;
            }
            _ => None,
        };
        if let Some(e) = esc {
            buf.extend_from_slice(&bytes[start..i]);
            buf.extend_from_slice(e);
            start = i + 1;
        }
    }
    buf.extend_from_slice(&bytes[start..]);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_cache_tool_choice_none_preserves_prefix_cache() {
        let mut cache = WirePrefixCache::new();
        let oa_tools =
            br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]"#;
        let an_tools = br#"[{"name":"read","input_schema":{"type":"object"}}]"#;

        // 1) OpenAI Completions: turn 1 normal, turn 2 tool_choice_none
        let conv_oa = ConversationId(701);
        let mut entries_oa = vec![CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hi")];
        let r1 = cache.assemble_request_with_options(
            conv_oa,
            ProviderApi::OpenAiCompletions,
            "grok-4.7",
            "You are oka.",
            oa_tools,
            &entries_oa,
            None,
            WireRequestOptions::default(),
        );
        let p1: serde_json::Value = serde_json::from_slice(&r1.flatten()).unwrap();
        assert!(p1.get("tool_choice").is_none());

        entries_oa.push(CanonicalEntry::text(EntryId(2), CanonicalRole::Assistant, "tool try"));
        entries_oa.push(CanonicalEntry {
            id: EntryId(3),
            role: CanonicalRole::ToolResult,
            blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                call_id: "c1".into(),
                name: "read".into(),
                output_bytes: Bytes::from_static(b"err"),
                is_error: true,
            }],
            token_est: 4,
        });
        let r2 = cache.assemble_request_with_options(
            conv_oa,
            ProviderApi::OpenAiCompletions,
            "grok-4.7",
            "You are oka.",
            oa_tools,
            &entries_oa,
            Some("Provide your final answer."),
            WireRequestOptions {
                tool_choice_none: true,
                ..WireRequestOptions::default()
            },
        );
        assert_eq!(r2.prefix_hash, r1.prefix_hash);
        assert_eq!(r2.chunks[0], r1.chunks[0]);
        assert_eq!(r2.cache_hits, 2); // static prefix + EntryId(1)
        let p2: serde_json::Value = serde_json::from_slice(&r2.flatten()).unwrap();
        assert_eq!(p2["tool_choice"], "none");

        // 2) Anthropic Messages: turn 1 normal, turn 2 tool_choice_none
        let conv_an = ConversationId(702);
        let entries_an = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hi"),
            CanonicalEntry::text(EntryId(2), CanonicalRole::Assistant, "ok"),
            CanonicalEntry::text(EntryId(3), CanonicalRole::User, "next"),
        ];
        let a1 = cache.assemble_request_with_options(
            conv_an,
            ProviderApi::AnthropicMessages,
            "claude-sonnet-4-5",
            "You are oka.",
            an_tools,
            &entries_an,
            None,
            WireRequestOptions::default(),
        );
        let pa1: serde_json::Value = serde_json::from_slice(&a1.flatten()).unwrap();
        assert!(pa1.get("tool_choice").is_none());

        let mut entries_an2 = entries_an.clone();
        entries_an2.push(CanonicalEntry::text(EntryId(4), CanonicalRole::Assistant, "done"));
        let a2 = cache.assemble_request_with_options(
            conv_an,
            ProviderApi::AnthropicMessages,
            "claude-sonnet-4-5",
            "You are oka.",
            an_tools,
            &entries_an2,
            Some("Stop calling tools."),
            WireRequestOptions {
                tool_choice_none: true,
                ..WireRequestOptions::default()
            },
        );
        assert_eq!(a2.prefix_hash, a1.prefix_hash);
        assert_eq!(a2.chunks[0], a1.chunks[0]);
        assert_eq!(a2.cache_hits, a1.cache_hits + 1);
        let pa2: serde_json::Value = serde_json::from_slice(&a2.flatten()).unwrap();
        assert_eq!(pa2["tool_choice"], serde_json::json!({ "type": "none" }));
    }

    #[test]
    fn wire_cache_deepseek_openai_preserves_reasoning_content_and_prefix_cache() {
        let mut cache = WirePrefixCache::new();
        let oa_tools =
            br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]"#;

        // DeepSeek on OpenAiCompletions preserves Thinking as reasoning_content,
        // fills "" on tool_call-only turns lacking Thinking, and hits prefix cache.
        let conv_ds = ConversationId(801);
        let entries_ds = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "read a.txt"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![
                    CanonicalBlock::Thinking(Bytes::from_static(b"need to inspect a.txt")),
                    CanonicalBlock::ToolCall {
                        id: "tc_1".into(),
                        name: "read".into(),
                        args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                    },
                ],
                token_est: 10,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "tc_1".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from_static(b"v1"),
                    is_error: false,
                }],
                token_est: 4,
            },
            CanonicalEntry {
                id: EntryId(4),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![CanonicalBlock::ToolCall {
                    id: "tc_2".into(),
                    name: "read".into(),
                    args_json: Bytes::from_static(br#"{"path":"b.txt"}"#),
                }],
                token_est: 6,
            },
            CanonicalEntry {
                id: EntryId(5),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "tc_2".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from_static(b"v2"),
                    is_error: false,
                }],
                token_est: 4,
            },
        ];

        let r1 = cache.assemble_request_with_options(
            conv_ds,
            ProviderApi::OpenAiCompletions,
            "deepseek-v4-1-flash-261214",
            "sys",
            oa_tools,
            &entries_ds,
            None,
            WireRequestOptions::default(),
        );
        let p1: serde_json::Value = serde_json::from_slice(&r1.flatten()).unwrap();
        let msgs1 = p1["messages"].as_array().unwrap();
        assert_eq!(msgs1[2]["reasoning_content"], "need to inspect a.txt");
        assert!(msgs1[2]["content"].is_null());
        assert_eq!(msgs1[4]["reasoning_content"], "");
        assert!(msgs1[4]["content"].is_null());

        let mut entries_ds2 = entries_ds.clone();
        entries_ds2.push(CanonicalEntry::text(EntryId(6), CanonicalRole::User, "next"));
        let r2 = cache.assemble_request_with_options(
            conv_ds,
            ProviderApi::OpenAiCompletions,
            "deepseek-v4-1-flash-261214",
            "sys",
            oa_tools,
            &entries_ds2,
            None,
            WireRequestOptions::default(),
        );
        assert_eq!(r2.prefix_hash, r1.prefix_hash);
        assert_eq!(r2.cache_hits, 1 + entries_ds.len());
        let _: serde_json::Value = serde_json::from_slice(&r2.flatten()).unwrap();

        // Non-DeepSeek OpenAiCompletions (e.g. grok-4.7) must NOT emit reasoning_content.
        let r_grok = cache.assemble_request_with_options(
            ConversationId(802),
            ProviderApi::OpenAiCompletions,
            "grok-4.7",
            "sys",
            oa_tools,
            &entries_ds,
            None,
            WireRequestOptions::default(),
        );
        let p_grok: serde_json::Value = serde_json::from_slice(&r_grok.flatten()).unwrap();
        let msgs_grok = p_grok["messages"].as_array().unwrap();
        assert!(msgs_grok[2].get("reasoning_content").is_none());
        assert!(msgs_grok[4].get("reasoning_content").is_none());
    }
}
