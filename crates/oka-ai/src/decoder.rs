use bytes::{Bytes, BytesMut};
use oka_store::ShortName;
use serde_json::Value;
use smallvec::SmallVec;

use crate::{
    degeneracy::{ReasoningLoopDetector, RunawayToolInputDetector},
    sse::SseEvent,
    types::{AiError, CanonicalBlock, LlmStreamDelta, ProviderApi, ProviderResponse, StopReason, Usage},
};

#[derive(Default)]
struct PartialToolCall {
    id: ShortName,
    name: ShortName,
    args: BytesMut,
}

enum PartialBlock {
    Text(BytesMut),
    Thinking(BytesMut),
    ToolCall(PartialToolCall),
}

/// Incremental protocol-specific SSE decoder for OpenAI Completions/DeepSeek,
/// OpenAI Responses, and Anthropic Messages with inline degeneracy circuit breakers.
pub struct ProviderStreamDecoder {
    api: ProviderApi,
    loop_det: ReasoningLoopDetector,
    tool_det: RunawayToolInputDetector,
    // Shared usage & stop reason
    usage: Usage,
    stop_reason: Option<StopReason>,
    error: Option<String>,
    // OpenAI Completions / DeepSeek accumulation
    oa_text: BytesMut,
    oa_thinking: BytesMut,
    oa_tools: Vec<PartialToolCall>,
    /// Maps wire `tool_calls[].index` to the active slot in `oa_tools` so
    /// continuation chunks with colliding wire indices route to the remapped call.
    oa_wire_index_slot: SmallVec<[Option<usize>; 4]>,
    // Anthropic / OpenAI Responses indexed block accumulation
    indexed_blocks: Vec<Option<PartialBlock>>,
    // Responses tool output_index -> index in `indexed_blocks`
    resp_text: BytesMut,
    resp_thinking: BytesMut,
    resp_tools: Vec<Option<PartialToolCall>>,
}

impl ProviderStreamDecoder {
    pub fn new(api: ProviderApi) -> Self {
        Self {
            api,
            loop_det: ReasoningLoopDetector::default(),
            tool_det: RunawayToolInputDetector::default(),
            usage: Usage::default(),
            stop_reason: None,
            error: None,
            oa_text: BytesMut::new(),
            oa_thinking: BytesMut::new(),
            oa_tools: Vec::new(),
            oa_wire_index_slot: SmallVec::new(),
            indexed_blocks: Vec::new(),
            resp_text: BytesMut::new(),
            resp_thinking: BytesMut::new(),
            resp_tools: Vec::new(),
        }
    }

    /// Processes a single parsed SSE event frame, emitting typed `LlmStreamDelta`s.
    /// Returns `Err(AiError::Degeneracy(_))` immediately if a loop or runaway tool
    /// argument stream is detected.
    pub fn feed_event<F: FnMut(LlmStreamDelta)>(
        &mut self,
        ev: &SseEvent,
        on_delta: &mut F,
    ) -> Result<(), AiError> {
        let data = ev.data.as_ref();
        if data.is_empty() || data == b"[DONE]" {
            return Ok(());
        }
        let val: Value = match serde_json::from_slice(data) {
            Ok(v) => v,
            Err(_) => return Ok(()),
        };
        match self.api {
            ProviderApi::OpenAiCompletions | ProviderApi::DeepSeek => {
                self.feed_openai_completions(&val, on_delta)
            }
            ProviderApi::OpenAiResponses => {
                self.feed_openai_responses(ev.event.as_deref(), &val, on_delta)
            }
            ProviderApi::AnthropicMessages => {
                self.feed_anthropic(ev.event.as_deref(), &val, on_delta)
            }
            ProviderApi::Faux => Ok(()),
        }
    }

    /// Finalizes accumulated blocks, usage, and stop reason into a `ProviderResponse`.
    pub fn finish(self) -> ProviderResponse {
        let mut blocks: SmallVec<[CanonicalBlock; 4]> = SmallVec::new();
        let mut has_tool_call = false;

        match self.api {
            ProviderApi::OpenAiCompletions | ProviderApi::DeepSeek => {
                if !self.oa_thinking.is_empty() {
                    blocks.push(CanonicalBlock::Thinking(self.oa_thinking.freeze()));
                }
                if !self.oa_text.is_empty() {
                    blocks.push(CanonicalBlock::Text(self.oa_text.freeze()));
                }
                for tc in self.oa_tools {
                    if !tc.name.is_empty() || !tc.id.is_empty() || !tc.args.is_empty() {
                        has_tool_call = true;
                        let args_json = if tc.args.is_empty() {
                            Bytes::from_static(b"{}")
                        } else {
                            tc.args.freeze()
                        };
                        blocks.push(CanonicalBlock::ToolCall {
                            id: tc.id,
                            name: tc.name,
                            args_json,
                        });
                    }
                }
            }
            ProviderApi::OpenAiResponses => {
                if !self.resp_thinking.is_empty() {
                    blocks.push(CanonicalBlock::Thinking(self.resp_thinking.freeze()));
                }
                if !self.resp_text.is_empty() {
                    blocks.push(CanonicalBlock::Text(self.resp_text.freeze()));
                }
                for slot in self.resp_tools.into_iter().flatten() {
                    has_tool_call = true;
                    let args_json = if slot.args.is_empty() {
                        Bytes::from_static(b"{}")
                    } else {
                        slot.args.freeze()
                    };
                    blocks.push(CanonicalBlock::ToolCall {
                        id: slot.id,
                        name: slot.name,
                        args_json,
                    });
                }
            }
            ProviderApi::AnthropicMessages => {
                for slot in self.indexed_blocks.into_iter().flatten() {
                    match slot {
                        PartialBlock::Thinking(b) => {
                            if !b.is_empty() {
                                blocks.push(CanonicalBlock::Thinking(b.freeze()));
                            }
                        }
                        PartialBlock::Text(b) => {
                            if !b.is_empty() {
                                blocks.push(CanonicalBlock::Text(b.freeze()));
                            }
                        }
                        PartialBlock::ToolCall(tc) => {
                            has_tool_call = true;
                            let args_json = if tc.args.is_empty() {
                                Bytes::from_static(b"{}")
                            } else {
                                tc.args.freeze()
                            };
                            blocks.push(CanonicalBlock::ToolCall {
                                id: tc.id,
                                name: tc.name,
                                args_json,
                            });
                        }
                    }
                }
            }
            ProviderApi::Faux => {}
        }

        let stop_reason = self.stop_reason.unwrap_or_else(|| {
            if self.error.is_some() {
                StopReason::Error
            } else if has_tool_call {
                StopReason::ToolUse
            } else {
                StopReason::Stop
            }
        });

        ProviderResponse {
            blocks,
            stop_reason,
            usage: self.usage,
            error: self.error,
        }
    }

    fn check_loop(&mut self, bytes: &[u8]) -> Result<(), AiError> {
        if let Some(trip) = self.loop_det.push(bytes) {
            return Err(AiError::Degeneracy(format!("{trip:?}")));
        }
        Ok(())
    }

    fn check_tool(&mut self, idx: usize, bytes: &[u8]) -> Result<(), AiError> {
        if let Some(trip) = self.tool_det.push(idx, bytes) {
            return Err(AiError::Degeneracy(format!("{trip:?}")));
        }
        Ok(())
    }

    fn feed_openai_completions<F: FnMut(LlmStreamDelta)>(
        &mut self,
        val: &Value,
        on_delta: &mut F,
    ) -> Result<(), AiError> {
        if let Some(err) = val.get("error") {
            let msg = format_json_error(err);
            self.error = Some(msg.clone());
            self.stop_reason = Some(StopReason::Error);
            return Err(AiError::Request(msg));
        }

        if let Some(usage) = val.get("usage").and_then(Value::as_object) {
            if let Some(v) = usage
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(Value::as_u64)
                .or_else(|| usage.get("prompt_cache_hit_tokens").and_then(Value::as_u64))
            {
                self.usage.cache_read_tokens = v;
            }
            if let Some(v) = usage.get("prompt_tokens").and_then(Value::as_u64) {
                // OpenAI/DeepSeek `prompt_tokens` includes cached tokens; normalize
                // `Usage.input_tokens` to uncached input across all provider APIs.
                self.usage.input_tokens = v.saturating_sub(self.usage.cache_read_tokens);
            }
            if let Some(v) = usage.get("completion_tokens").and_then(Value::as_u64) {
                self.usage.output_tokens = v;
            }
        }

        let Some(choice) = val.get("choices").and_then(Value::as_array).and_then(|a| a.first()) else {
            return Ok(());
        };

        if let Some(delta) = choice.get("delta") {
            // DeepSeek server-side tools emit `server_tool_calls` and `annotations` on the final chunk;
            // keep them non-fatal and never treat them as client `tool_calls`.
            let _ = (delta.get("server_tool_calls"), delta.get("annotations"));
            if let Some(reasoning) = delta
                .get("reasoning_content")
                .or_else(|| delta.get("reasoning"))
                .and_then(Value::as_str)
            {
                if !reasoning.is_empty() {
                    let b = Bytes::copy_from_slice(reasoning.as_bytes());
                    self.check_loop(&b)?;
                    self.oa_thinking.extend_from_slice(&b);
                    on_delta(LlmStreamDelta::ThinkingDelta(b));
                }
            }
            if let Some(content) = delta.get("content").and_then(Value::as_str) {
                if !content.is_empty() {
                    let b = Bytes::copy_from_slice(content.as_bytes());
                    self.check_loop(&b)?;
                    self.oa_text.extend_from_slice(&b);
                    on_delta(LlmStreamDelta::TextDelta(b));
                }
            }
            if let Some(tcs) = delta.get("tool_calls").and_then(Value::as_array) {
                for tc in tcs {
                    let id_str = tc.get("id").and_then(Value::as_str).filter(|s| !s.is_empty());
                    let wire_idx = tc.get("index").and_then(Value::as_u64).map(|i| i as usize);
                    let idx = match id_str {
                        Some(new_id) => {
                            let slot = if let Some(pos) =
                                self.oa_tools.iter().position(|t| t.id.as_str() == new_id)
                            {
                                pos
                            } else if let Some(wi) = wire_idx {
                                if wi < self.oa_tools.len() && !self.oa_tools[wi].id.is_empty() {
                                    self.oa_tools.len()
                                } else {
                                    wi
                                }
                            } else {
                                self.oa_tools.len()
                            };
                            if let Some(wi) = wire_idx {
                                if wi >= self.oa_wire_index_slot.len() {
                                    self.oa_wire_index_slot.resize(wi + 1, None);
                                }
                                self.oa_wire_index_slot[wi] = Some(slot);
                            }
                            slot
                        }
                        None => match wire_idx {
                            Some(wi) => self
                                .oa_wire_index_slot
                                .get(wi)
                                .copied()
                                .flatten()
                                .unwrap_or(wi),
                            None => self.oa_tools.len().saturating_sub(1),
                        },
                    };
                    if idx >= self.oa_tools.len() {
                        self.oa_tools.resize_with(idx + 1, PartialToolCall::default);
                    }
                    if let Some(id) = id_str {
                        self.oa_tools[idx].id = ShortName::from(id);
                    }
                    if let Some(func) = tc.get("function") {
                        if let Some(name) = func.get("name").and_then(Value::as_str) {
                            if !name.is_empty() {
                                self.oa_tools[idx].name = ShortName::from(name);
                            }
                        }
                        if let Some(args) = func.get("arguments").and_then(Value::as_str) {
                            if !args.is_empty() {
                                let b = Bytes::copy_from_slice(args.as_bytes());
                                self.check_tool(idx, &b)?;
                                self.oa_tools[idx].args.extend_from_slice(&b);
                                on_delta(LlmStreamDelta::ToolCallDelta { index: idx, chunk: b });
                            }
                        }
                    }
                }
            }
        }

        if let Some(_ste) = choice.get("server_tool_event") {
            // Server-side search/open_page/find_in_page telemetry (DeepSeek Chat Completions).
        }
        if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
            self.stop_reason = Some(match reason {
                "stop" => StopReason::Stop,
                "tool_calls" | "function_call" => StopReason::ToolUse,
                "length" => StopReason::Length,
                _ => StopReason::Stop,
            });
        }

        Ok(())
    }

    fn feed_openai_responses<F: FnMut(LlmStreamDelta)>(
        &mut self,
        event_name: Option<&str>,
        val: &Value,
        on_delta: &mut F,
    ) -> Result<(), AiError> {
        let ev_type = event_name.or_else(|| val.get("type").and_then(Value::as_str)).unwrap_or("");
        match ev_type {
            "response.output_text.delta" => {
                if let Some(d) = val.get("delta").and_then(Value::as_str) {
                    if !d.is_empty() {
                        let b = Bytes::copy_from_slice(d.as_bytes());
                        self.check_loop(&b)?;
                        self.resp_text.extend_from_slice(&b);
                        on_delta(LlmStreamDelta::TextDelta(b));
                    }
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(d) = val.get("delta").and_then(Value::as_str) {
                    if !d.is_empty() {
                        let b = Bytes::copy_from_slice(d.as_bytes());
                        self.check_loop(&b)?;
                        self.resp_thinking.extend_from_slice(&b);
                        on_delta(LlmStreamDelta::ThinkingDelta(b));
                    }
                }
            }
            "response.output_item.added" => {
                if let Some(item) = val.get("item") {
                    if item.get("type").and_then(Value::as_str) == Some("function_call") {
                        let idx = val.get("output_index").and_then(Value::as_u64).unwrap_or(0) as usize;
                        if idx >= self.resp_tools.len() {
                            self.resp_tools.resize_with(idx + 1, || None);
                        }
                        let id = item
                            .get("call_id")
                            .or_else(|| item.get("id"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let name = item.get("name").and_then(Value::as_str).unwrap_or("");
                        self.resp_tools[idx] = Some(PartialToolCall {
                            id: ShortName::from(id),
                            name: ShortName::from(name),
                            args: BytesMut::new(),
                        });
                    }
                    // `web_search_call`, `reasoning`, and `message` items are handled server-side / by deltas.
                }
            }
            "response.function_call_arguments.delta" => {
                let idx = val.get("output_index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if let Some(d) = val.get("delta").and_then(Value::as_str) {
                    if !d.is_empty() {
                        if idx >= self.resp_tools.len() {
                            self.resp_tools.resize_with(idx + 1, || None);
                        }
                        let b = Bytes::copy_from_slice(d.as_bytes());
                        self.check_tool(idx, &b)?;
                        let slot = self.resp_tools[idx].get_or_insert_with(PartialToolCall::default);
                        slot.args.extend_from_slice(&b);
                        on_delta(LlmStreamDelta::ToolCallDelta { index: idx, chunk: b });
                    }
                }
            }
            "response.completed" | "response.incomplete" => {
                if let Some(resp) = val.get("response") {
                    if let Some(u) = resp.get("usage") {
                        if let Some(v) = u
                            .get("input_tokens_details")
                            .and_then(|d| d.get("cached_tokens"))
                            .and_then(Value::as_u64)
                        {
                            self.usage.cache_read_tokens = v;
                        }
                        if let Some(v) = u.get("input_tokens").and_then(Value::as_u64) {
                            // OpenAI Responses `input_tokens` includes `cached_tokens`; normalize
                            // `Usage.input_tokens` to uncached input across all provider APIs.
                            self.usage.input_tokens = v.saturating_sub(self.usage.cache_read_tokens);
                        }
                        if let Some(v) = u.get("output_tokens").and_then(Value::as_u64) {
                            self.usage.output_tokens = v;
                        }
                    }
                }
                if ev_type == "response.incomplete" {
                    self.stop_reason = Some(StopReason::Length);
                } else {
                    let has_tools = self.resp_tools.iter().any(Option::is_some);
                    self.stop_reason = Some(if has_tools {
                        StopReason::ToolUse
                    } else {
                        StopReason::Stop
                    });
                }
            }
            "response.web_search_call.in_progress"
            | "response.web_search_call.searching"
            | "response.web_search_call.completed"
            | "response.output_text.annotation.added" => {}
            "error" | "response.failed" => {
                let err_val = val
                    .get("error")
                    .or_else(|| val.get("response").and_then(|r| r.get("error")))
                    .unwrap_or(val);
                let msg = format_json_error(err_val);
                self.error = Some(msg.clone());
                self.stop_reason = Some(StopReason::Error);
                return Err(AiError::Request(msg));
            }
            _ => {}
        }
        Ok(())
    }

    fn feed_anthropic<F: FnMut(LlmStreamDelta)>(
        &mut self,
        event_name: Option<&str>,
        val: &Value,
        on_delta: &mut F,
    ) -> Result<(), AiError> {
        let ev_type = event_name.or_else(|| val.get("type").and_then(Value::as_str)).unwrap_or("");
        match ev_type {
            "message_start" => {
                if let Some(u) = val.get("message").and_then(|m| m.get("usage")) {
                    if let Some(v) = u.get("input_tokens").and_then(Value::as_u64) {
                        self.usage.input_tokens = v;
                    }
                    if let Some(v) = u.get("cache_read_input_tokens").and_then(Value::as_u64) {
                        self.usage.cache_read_tokens = v;
                    }
                    if let Some(v) = u.get("output_tokens").and_then(Value::as_u64) {
                        self.usage.output_tokens = v;
                    }
                }
            }
            "content_block_start" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if idx >= self.indexed_blocks.len() {
                    self.indexed_blocks.resize_with(idx + 1, || None);
                }
                if let Some(cb) = val.get("content_block") {
                    match cb.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            let mut buf = BytesMut::new();
                            if let Some(t) = cb.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    buf.extend_from_slice(t.as_bytes());
                                }
                            }
                            self.indexed_blocks[idx] = Some(PartialBlock::Text(buf));
                        }
                        Some("thinking") => {
                            let mut buf = BytesMut::new();
                            if let Some(t) = cb.get("thinking").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    buf.extend_from_slice(t.as_bytes());
                                }
                            }
                            self.indexed_blocks[idx] = Some(PartialBlock::Thinking(buf));
                        }
                        Some("tool_use") => {
                            let id = cb.get("id").and_then(Value::as_str).unwrap_or("");
                            let name = cb.get("name").and_then(Value::as_str).unwrap_or("");
                            self.indexed_blocks[idx] = Some(PartialBlock::ToolCall(PartialToolCall {
                                id: ShortName::from(id),
                                name: ShortName::from(name),
                                args: BytesMut::new(),
                            }));
                        }
                        Some("server_tool_use")
                        | Some("web_search_tool_result")
                        | Some("web_fetch_tool_result") => {
                            // Server-executed web search/read_link blocks (Anthropic/DeepSeek/MiniMax).
                            // Never emit as client tool calls.
                            self.indexed_blocks[idx] = None;
                        }
                        _ => {}
                    }
                }
            }
            "content_block_delta" => {
                let idx = val.get("index").and_then(Value::as_u64).unwrap_or(0) as usize;
                if idx >= self.indexed_blocks.len() {
                    self.indexed_blocks.resize_with(idx + 1, || None);
                }
                if let Some(delta) = val.get("delta") {
                    match delta.get("type").and_then(Value::as_str) {
                        Some("text_delta") => {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    let b = Bytes::copy_from_slice(t.as_bytes());
                                    self.check_loop(&b)?;
                                    let slot = self.indexed_blocks[idx]
                                        .get_or_insert_with(|| PartialBlock::Text(BytesMut::new()));
                                    if let PartialBlock::Text(buf) = slot {
                                        buf.extend_from_slice(&b);
                                    }
                                    on_delta(LlmStreamDelta::TextDelta(b));
                                }
                            }
                        }
                        Some("thinking_delta") => {
                            if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                                if !t.is_empty() {
                                    let b = Bytes::copy_from_slice(t.as_bytes());
                                    self.check_loop(&b)?;
                                    let slot = self.indexed_blocks[idx]
                                        .get_or_insert_with(|| PartialBlock::Thinking(BytesMut::new()));
                                    if let PartialBlock::Thinking(buf) = slot {
                                        buf.extend_from_slice(&b);
                                    }
                                    on_delta(LlmStreamDelta::ThinkingDelta(b));
                                }
                            }
                        }
                        Some("input_json_delta") => {
                            if let Some(p) = delta.get("partial_json").and_then(Value::as_str) {
                                if !p.is_empty() {
                                    let b = Bytes::copy_from_slice(p.as_bytes());
                                    self.check_tool(idx, &b)?;
                                    let slot = self.indexed_blocks[idx].get_or_insert_with(|| {
                                        PartialBlock::ToolCall(PartialToolCall::default())
                                    });
                                    if let PartialBlock::ToolCall(tc) = slot {
                                        tc.args.extend_from_slice(&b);
                                    }
                                    on_delta(LlmStreamDelta::ToolCallDelta { index: idx, chunk: b });
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            "message_delta" => {
                if let Some(reason) = val
                    .get("delta")
                    .and_then(|d| d.get("stop_reason"))
                    .and_then(Value::as_str)
                {
                    self.stop_reason = Some(match reason {
                        "end_turn" | "stop_sequence" => StopReason::Stop,
                        "tool_use" => StopReason::ToolUse,
                        "max_tokens" => StopReason::Length,
                        _ => StopReason::Stop,
                    });
                }
                if let Some(u) = val.get("usage") {
                    if let Some(v) = u.get("input_tokens").and_then(Value::as_u64) {
                        self.usage.input_tokens = v;
                    }
                    if let Some(v) = u.get("cache_read_input_tokens").and_then(Value::as_u64) {
                        self.usage.cache_read_tokens = v;
                    }
                    if let Some(v) = u.get("output_tokens").and_then(Value::as_u64) {
                        self.usage.output_tokens = v;
                    }
                }
            }
            "error" => {
                let err_val = val.get("error").unwrap_or(val);
                let msg = format_json_error(err_val);
                self.error = Some(msg.clone());
                self.stop_reason = Some(StopReason::Error);
                return Err(AiError::Request(msg));
            }
            _ => {}
        }
        Ok(())
    }
}

fn format_json_error(err: &Value) -> String {
    if let Some(s) = err.as_str() {
        return s.to_string();
    }
    let kind = err
        .get("type")
        .or_else(|| err.get("code"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let msg = err
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("");
    match (kind.is_empty(), msg.is_empty()) {
        (false, false) => format!("{kind}: {msg}"),
        (true, false) => msg.to_string(),
        (false, true) => kind.to_string(),
        (true, true) => err.to_string(),
    }
}
