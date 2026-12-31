//! `oka-ai` — Static-dispatch provider protocols, zero-alloc SSE parsing,
//! inline degeneracy circuit breakers, and `WirePrefixCache`.

pub mod decoder;
pub mod degeneracy;
pub mod provider;
pub mod sse;
pub mod types;
pub mod wire_cache;

pub use decoder::*;
pub use degeneracy::*;
pub use provider::*;
pub use sse::*;
pub use types::*;
pub use wire_cache::*;

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use oka_store::{ConversationId, EntryId};

    #[test]
    fn reasoning_loop_detector_trips_on_verbatim_repetition() {
        let mut det = ReasoningLoopDetector::default();
        let phrase = "I should double check the exact same assumption again.\n";
        let mut tripped = false;
        for _ in 0..200 {
            if let Some(DegeneracyTrip::VerbatimRepetition { repeats, span_bytes, .. }) =
                det.push(phrase.as_bytes())
            {
                assert!(repeats >= 6);
                assert!(span_bytes >= 8192);
                tripped = true;
                break;
            }
        }
        assert!(tripped, "expected repetition detector to trip");
    }

    #[test]
    fn runaway_tool_input_detector_trips_on_size_and_depth() {
        let mut det = RunawayToolInputDetector::new(100, 5);
        assert!(det.push(0, br#"{"a":"ok"}"#).is_none());
        assert!(det.push(1, br#"{{{{{{"#).is_some());
        assert!(det.push(0, &[b'x'; 120]).is_some());
    }

    #[test]
    fn sse_parser_handles_split_chunks_and_comments() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        parser.feed(b": ping\n\nevent: delta\nda", |e| events.push(e));
        parser.feed(b"ta: {\"t\":1}\n\ndata: [DONE]\r\n\r\n", |e| events.push(e));
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].event.as_deref(), Some("delta"));
        assert_eq!(events[0].data.as_ref(), br#"{"t":1}"#);
        assert_eq!(events[1].data.as_ref(), b"[DONE]");
    }

    #[test]
    fn wire_prefix_cache_emits_valid_json_and_stable_prefix() {
        let mut cache = WirePrefixCache::new();
        let conv = ConversationId(1);
        let tools = br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]"#;
        let mut entries = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hi"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![CanonicalBlock::ToolCall {
                    id: "call_1".into(),
                    name: "read".into(),
                    args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                }],
                token_est: 10,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "call_1".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from_static(b"file content"),
                    is_error: false,
                }],
                token_est: 5,
            },
        ];

        let r1 = cache.assemble_request(
            conv,
            ProviderApi::OpenAiCompletions,
            "gpt-test",
            "You are oka.",
            tools,
            &entries,
            Some("cwd=/work"),
        );
        let flat1 = r1.flatten();
        let parsed1: serde_json::Value = serde_json::from_slice(&flat1).expect("valid openai json");
        assert_eq!(parsed1["stream"], true);
        assert_eq!(parsed1["stream_options"]["include_usage"], true);
        assert_eq!(parsed1["messages"].as_array().unwrap().len(), 5);
        assert_eq!(r1.cache_misses, 4); // prefix + 3 entries

        // Step 2: append one entry and change tail reminder — prefix + old 3 entries MUST hit!
        entries.push(CanonicalEntry::text(EntryId(4), CanonicalRole::Assistant, "done"));
        let r2 = cache.assemble_request(
            conv,
            ProviderApi::OpenAiCompletions,
            "gpt-test",
            "You are oka.",
            tools,
            &entries,
            Some("cwd=/work2"),
        );
        assert_eq!(r2.prefix_hash, r1.prefix_hash);
        assert_eq!(r2.chunks[0], r1.chunks[0]); // byte-identical static prefix!
        assert_eq!(r2.cache_hits, 4); // prefix + entries 1..3
        assert_eq!(r2.cache_misses, 1); // only entry 4
        let _: serde_json::Value = serde_json::from_slice(&r2.flatten()).expect("valid json step 2");

        // Anthropic format check with direct raw JSON splice + ephemeral cache_control breakpoints.
        let ra = cache.assemble_request_with_max_tokens(
            conv,
            ProviderApi::AnthropicMessages,
            "claude-test",
            "You are oka.",
            br#"[{"name":"read","input_schema":{"type":"object"}}]"#,
            &entries,
            Some("tail"),
            Some(8192),
        );
        let pa: serde_json::Value = serde_json::from_slice(&ra.flatten()).expect("valid anthropic json");
        assert_eq!(pa["messages"].as_array().unwrap().len(), 5);
        assert_eq!(pa["max_tokens"], 8192);
        assert_eq!(pa["system"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(pa["tools"][0]["cache_control"]["type"], "ephemeral");
        // Both user turns (entry 0 user & entry 2 tool_result) get dynamic cache_control!
        assert_eq!(pa["messages"][0]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(pa["messages"][2]["content"][0]["cache_control"]["type"], "ephemeral");
    }

    #[test]
    fn wire_cache_dynamic_multiturn_anthropic_breakpoints_and_thinking_wire_control() {
        let mut cache = WirePrefixCache::new();
        let conv = ConversationId(42);
        let tools = br#"[{"name":"ls","input_schema":{"type":"object"}}]"#;

        // Build a 3-turn conversation (U1, A1, TR1, A2, TR2, A3, U3)
        let entries = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "turn 1"),
            CanonicalEntry::text(EntryId(2), CanonicalRole::Assistant, "resp 1"),
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "c1".into(),
                    name: "ls".into(),
                    output_bytes: Bytes::from_static(b"a.txt"),
                    is_error: false,
                }],
                token_est: 4,
            },
            CanonicalEntry::text(EntryId(4), CanonicalRole::Assistant, "resp 2"),
            CanonicalEntry {
                id: EntryId(5),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "c2".into(),
                    name: "ls".into(),
                    output_bytes: Bytes::from_static(b"b.txt"),
                    is_error: false,
                }],
                token_est: 4,
            },
            CanonicalEntry::text(EntryId(6), CanonicalRole::Assistant, "resp 3"),
            CanonicalEntry::text(EntryId(7), CanonicalRole::User, "turn 3"),
        ];

        // 1) DeepSeek Flash Anthropic with ThinkingLevel::High (temperature omitted!)
        let r_high = cache.assemble_request_with_options(
            conv,
            ProviderApi::AnthropicMessages,
            "deepseek-flash",
            "System prompt",
            tools,
            &entries,
            None,
            WireRequestOptions {
                max_tokens: Some(8192),
                thinking: Some(ThinkingLevel::High),
                temperature: Some(0.0),
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        let p_high: serde_json::Value = serde_json::from_slice(&r_high.flatten()).expect("valid json");
        assert_eq!(p_high["thinking"]["type"], "enabled");
        assert_eq!(p_high["output_config"]["effort"], "high");
        assert!(p_high.get("temperature").is_none(), "temperature must be omitted when thinking enabled");
        assert_eq!(p_high["max_tokens"], 8192);

        // Verify <= 4 total cache_control breakpoints: system + last tool + 2 most recent user/tool_result turns (idx 4 and 6).
        let msgs = p_high["messages"].as_array().unwrap();
        assert!(msgs[0]["content"][0].get("cache_control").is_none(), "oldest user turn evicted from dynamic bp");
        assert!(msgs[2]["content"][0].get("cache_control").is_none(), "second oldest user turn evicted from dynamic bp");
        assert_eq!(msgs[4]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(msgs[6]["content"][0]["cache_control"]["type"], "ephemeral");

        // Next step with appended assistant + user: entries 0..4 MUST hit the frozen prefix cache!
        let mut entries2 = entries.clone();
        entries2.push(CanonicalEntry::text(EntryId(8), CanonicalRole::Assistant, "resp 4"));
        entries2.push(CanonicalEntry::text(EntryId(9), CanonicalRole::User, "turn 4"));
        let r_next = cache.assemble_request_with_options(
            conv,
            ProviderApi::AnthropicMessages,
            "deepseek-flash",
            "System prompt",
            tools,
            &entries2,
            None,
            WireRequestOptions {
                max_tokens: Some(8192),
                thinking: Some(ThinkingLevel::Off),
                temperature: Some(0.0),
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        assert!(r_next.cache_hits >= 5, "expected static prefix + frozen entries to hit cache, got {}", r_next.cache_hits);
        let p_off: serde_json::Value = serde_json::from_slice(&r_next.flatten()).expect("valid json");
        assert_eq!(p_off["thinking"]["type"], "disabled");
        assert!(p_off.get("output_config").is_none());
        assert_eq!(p_off["temperature"], 0.0);
        let msgs2 = p_off["messages"].as_array().unwrap();
        assert!(msgs2[4]["content"][0].get("cache_control").is_none());
        assert_eq!(msgs2[6]["content"][0]["cache_control"]["type"], "ephemeral");
        assert_eq!(msgs2[8]["content"][0]["cache_control"]["type"], "ephemeral");

        // 2) Claude standard model with ThinkingLevel::Medium -> budget_tokens
        let r_claude = cache.assemble_request_with_options(
            ConversationId(43),
            ProviderApi::AnthropicMessages,
            "claude-sonnet-4-5",
            "System",
            &[],
            &entries[..1],
            None,
            WireRequestOptions {
                max_tokens: Some(4096),
                thinking: Some(ThinkingLevel::Medium),
                temperature: Some(0.2),
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        let p_claude: serde_json::Value = serde_json::from_slice(&r_claude.flatten()).expect("valid json");
        assert_eq!(p_claude["thinking"]["type"], "enabled");
        assert_eq!(p_claude["thinking"]["budget_tokens"], 3072);
        assert!(p_claude.get("temperature").is_none());
    }

    #[test]
    fn wire_cache_edge_cases_empty_entries_disable_cc_unsigned_thinking_and_compaction() {
        let mut cache = WirePrefixCache::new();
        let tools_oa = br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]"#;
        let tools_an = br#"[{"name":"read","input_schema":{"type":"object"}}]"#;

        // 1) OpenAI/DeepSeek with non-empty system_prompt and EMPTY entries (and no tail reminder) MUST be valid JSON!
        let r_empty_oa = cache.assemble_request(
            ConversationId(100),
            ProviderApi::OpenAiCompletions,
            "gpt-test",
            "You are oka.",
            tools_oa,
            &[],
            None,
        );
        let p_empty_oa: serde_json::Value =
            serde_json::from_slice(&r_empty_oa.flatten()).expect("valid json with empty entries + system");
        assert_eq!(p_empty_oa["messages"].as_array().unwrap().len(), 1);
        assert_eq!(p_empty_oa["messages"][0]["role"], "system");

        // 2) OpenAI with empty entries + tail_reminder MUST insert comma between system and tail reminder
        let r_empty_tail = cache.assemble_request(
            ConversationId(100),
            ProviderApi::OpenAiCompletions,
            "gpt-test",
            "You are oka.",
            b"[]",
            &[],
            Some("cwd=/tmp"),
        );
        let p_empty_tail: serde_json::Value =
            serde_json::from_slice(&r_empty_tail.flatten()).expect("valid json with empty entries + tail");
        assert!(p_empty_tail.get("tools").is_none(), "empty [] tools should be omitted");
        assert_eq!(p_empty_tail["messages"].as_array().unwrap().len(), 2);
        assert_eq!(p_empty_tail["messages"][0]["role"], "system");
        assert_eq!(p_empty_tail["messages"][1]["role"], "user");

        // 3) Anthropic with anthropic_cache_control = false MUST emit ZERO cache_control markers
        let conv_cc = ConversationId(101);
        let entries_cc = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hello"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![
                    CanonicalBlock::Thinking(Bytes::from_static(b"internal thought")),
                    CanonicalBlock::ToolCall {
                        id: "tu_1".into(),
                        name: "read".into(),
                        args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                    },
                ],
                token_est: 12,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "tu_1".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from_static(b"ok"),
                    is_error: false,
                }],
                token_est: 4,
            },
        ];
        let r_nocc = cache.assemble_request_with_options(
            conv_cc,
            ProviderApi::AnthropicMessages,
            "deepseek-flash",
            "System prompt",
            tools_an,
            &entries_cc,
            None,
            WireRequestOptions {
                anthropic_cache_control: false,
                ..WireRequestOptions::default()
            },
        );
        let flat_nocc = r_nocc.flatten();
        let s_nocc = String::from_utf8(flat_nocc.clone()).unwrap();
        assert!(!s_nocc.contains("cache_control"), "no cache_control allowed when disabled: {s_nocc}");
        let p_nocc: serde_json::Value = serde_json::from_slice(&flat_nocc).expect("valid anthropic json");
        // Unsigned thinking block MUST be omitted from Anthropic wire history while preserving tool_use!
        let a_blocks = p_nocc["messages"][1]["content"].as_array().unwrap();
        assert_eq!(a_blocks.len(), 1);
        assert_eq!(a_blocks[0]["type"], "tool_use");

        // 4) Toggling anthropic_cache_control back to true on same conversation invalidates prefix & enforces <= 4 breakpoints
        let r_with_cc = cache.assemble_request_with_options(
            conv_cc,
            ProviderApi::AnthropicMessages,
            "deepseek-flash",
            "System prompt",
            tools_an,
            &entries_cc,
            Some("tail note"),
            WireRequestOptions {
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        assert_ne!(r_with_cc.prefix_hash, r_nocc.prefix_hash);
        let flat_cc = r_with_cc.flatten();
        let s_cc = String::from_utf8(flat_cc.clone()).unwrap();
        assert_eq!(s_cc.matches("\"cache_control\"").count(), 4, "must stay within 4-breakpoint cap");
        let _: serde_json::Value = serde_json::from_slice(&flat_cc).expect("valid anthropic json with tail");

        // 5) Compaction / history shrink after dynamic breakpoints were already cached resets cleanly
        let compacted = vec![
            CanonicalEntry::text(EntryId(50), CanonicalRole::User, "[Summary]"),
            CanonicalEntry {
                id: EntryId(51),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![CanonicalBlock::Thinking(Bytes::from_static(b"only thought"))],
                token_est: 2,
            },
        ];
        let r_comp = cache.assemble_request_with_options(
            conv_cc,
            ProviderApi::AnthropicMessages,
            "deepseek-flash",
            "System prompt",
            tools_an,
            &compacted,
            None,
            WireRequestOptions::default(),
        );
        let p_comp: serde_json::Value = serde_json::from_slice(&r_comp.flatten()).expect("valid compacted json");
        assert_eq!(p_comp["messages"].as_array().unwrap().len(), 2);
        // Thinking-only assistant entry must still have non-empty content array
        assert!(!p_comp["messages"][1]["content"].as_array().unwrap().is_empty());
    }

    #[test]
    fn sse_parser_finish_flushes_trailing_event_and_decoder_surfaces_stream_errors() {
        let mut parser = SseParser::new();
        let mut events = Vec::new();
        parser.feed(b"event: error\ndata: {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"busy\"}}", |e| {
            events.push(e);
        });
        assert_eq!(events.len(), 0);
        parser.finish(|e| events.push(e));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].event.as_deref(), Some("error"));

        let mut dec_an = ProviderStreamDecoder::new(ProviderApi::AnthropicMessages);
        let err = dec_an.feed_event(&events[0], &mut |_| {}).unwrap_err();
        assert!(err.to_string().contains("overloaded_error"), "unexpected err: {err}");

        let mut dec_oa = ProviderStreamDecoder::new(ProviderApi::OpenAiCompletions);
        let ev_oa = SseEvent {
            event: None,
            data: Bytes::from_static(br#"{"error":{"type":"rate_limit_error","message":"slow down"}}"#),
        };
        let err_oa = dec_oa.feed_event(&ev_oa, &mut |_| {}).unwrap_err();
        assert!(err_oa.to_string().contains("rate_limit_error"), "unexpected err: {err_oa}");

        let mut dec_resp = ProviderStreamDecoder::new(ProviderApi::OpenAiResponses);
        let ev_resp = SseEvent {
            event: Some("response.failed".into()),
            data: Bytes::from_static(br#"{"response":{"error":{"code":"server_error","message":"boom"}}}"#),
        };
        let err_resp = dec_resp.feed_event(&ev_resp, &mut |_| {}).unwrap_err();
        assert!(err_resp.to_string().contains("server_error"), "unexpected err: {err_resp}");
    }

    #[test]
    fn decoder_openai_completions_and_deepseek() {
        let stream = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_1\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a.rs\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":25,\"prompt_cache_hit_tokens\":80}}\n\n",
            "data: [DONE]\n\n",
        );
        let mut parser = SseParser::new();
        let mut dec = ProviderStreamDecoder::new(ProviderApi::DeepSeek);
        let mut deltas = Vec::new();
        parser.feed(stream.as_bytes(), |ev| {
            dec.feed_event(&ev, &mut |d| deltas.push(d)).unwrap();
        });
        let resp = dec.finish();
        assert_eq!(resp.stop_reason, StopReason::ToolUse);
        assert_eq!(resp.usage.input_tokens, 20);
        assert_eq!(resp.usage.output_tokens, 25);
        assert_eq!(resp.usage.cache_read_tokens, 80);
        assert_eq!(resp.blocks.len(), 3);
        assert!(matches!(&resp.blocks[0], CanonicalBlock::Thinking(b) if b.as_ref() == b"think "));
        assert!(matches!(&resp.blocks[1], CanonicalBlock::Text(b) if b.as_ref() == b"hi "));
        assert!(matches!(
            &resp.blocks[2],
            CanonicalBlock::ToolCall { id, name, args_json }
                if id.as_str() == "call_1" && name.as_str() == "read" && args_json.as_ref() == br#"{"path":"a.rs"}"#
        ));
        assert_eq!(deltas.len(), 4);
    }

    #[test]
    fn decoder_openai_responses_protocol() {
        let stream = concat!(
            "event: response.reasoning_summary_text.delta\ndata: {\"delta\":\"plan\"}\n\n",
            "event: response.output_text.delta\ndata: {\"delta\":\"ok\"}\n\n",
            "event: response.output_item.added\ndata: {\"output_index\":0,\"item\":{\"type\":\"function_call\",\"call_id\":\"fc_1\",\"name\":\"grep\"}}\n\n",
            "event: response.function_call_arguments.delta\ndata: {\"output_index\":0,\"delta\":\"{\\\"q\\\":\\\"fn\\\"}\"}\n\n",
            "event: response.completed\ndata: {\"response\":{\"usage\":{\"input_tokens\":50,\"output_tokens\":12,\"input_tokens_details\":{\"cached_tokens\":40}}}}\n\n",
        );
        let mut parser = SseParser::new();
        let mut dec = ProviderStreamDecoder::new(ProviderApi::OpenAiResponses);
        let mut deltas = 0usize;
        parser.feed(stream.as_bytes(), |ev| {
            dec.feed_event(&ev, &mut |_| deltas += 1).unwrap();
        });
        let resp = dec.finish();
        assert_eq!(deltas, 3);
        assert_eq!(resp.stop_reason, StopReason::ToolUse);
        assert_eq!(resp.usage.input_tokens, 10);
        assert_eq!(resp.usage.output_tokens, 12);
        assert_eq!(resp.usage.cache_read_tokens, 40);
        assert_eq!(resp.blocks.len(), 3);
        assert!(matches!(
            &resp.blocks[2],
            CanonicalBlock::ToolCall { id, name, args_json }
                if id.as_str() == "fc_1" && name.as_str() == "grep" && args_json.as_ref() == br#"{"q":"fn"}"#
        ));
    }

    #[test]
    fn decoder_anthropic_messages_protocol() {
        let stream = concat!(
            "event: message_start\ndata: {\"message\":{\"usage\":{\"input_tokens\":200,\"cache_read_input_tokens\":150}}}\n\n",
            "event: content_block_start\ndata: {\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"hmm\"}}\n\n",
            "event: content_block_start\ndata: {\"index\":1,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "event: content_block_delta\ndata: {\"index\":1,\"delta\":{\"type\":\"text_delta\",\"text\":\"done\"}}\n\n",
            "event: content_block_start\ndata: {\"index\":2,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_1\",\"name\":\"ls\"}}\n\n",
            "event: content_block_delta\ndata: {\"index\":2,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"dir\\\":\\\".\\\"}\"}}\n\n",
            "event: message_delta\ndata: {\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":30}}\n\n",
        );
        let mut parser = SseParser::new();
        let mut dec = ProviderStreamDecoder::new(ProviderApi::AnthropicMessages);
        let mut deltas = 0usize;
        parser.feed(stream.as_bytes(), |ev| {
            dec.feed_event(&ev, &mut |_| deltas += 1).unwrap();
        });
        let resp = dec.finish();
        assert_eq!(deltas, 3);
        assert_eq!(resp.stop_reason, StopReason::ToolUse);
        assert_eq!(resp.usage.input_tokens, 200);
        assert_eq!(resp.usage.output_tokens, 30);
        assert_eq!(resp.usage.cache_read_tokens, 150);
        assert_eq!(resp.blocks.len(), 3);
        assert!(matches!(&resp.blocks[0], CanonicalBlock::Thinking(b) if b.as_ref() == b"hmm"));
        assert!(matches!(&resp.blocks[1], CanonicalBlock::Text(b) if b.as_ref() == b"done"));
        assert!(matches!(
            &resp.blocks[2],
            CanonicalBlock::ToolCall { id, name, args_json }
                if id.as_str() == "toolu_1" && name.as_str() == "ls" && args_json.as_ref() == br#"{"dir":"."}"#
        ));
    }

    #[test]
    fn decoder_trips_on_reasoning_loop() {
        let mut dec = ProviderStreamDecoder::new(ProviderApi::OpenAiCompletions);
        let phrase = "repeating sentence over and over again forever.\n";
        let ev = SseEvent {
            event: None,
            data: Bytes::from(
                serde_json::json!({
                    "choices": [{"delta": {"reasoning_content": phrase}}]
                })
                .to_string(),
            ),
        };
        let mut tripped = false;
        for _ in 0..250 {
            if let Err(AiError::Degeneracy(_)) = dec.feed_event(&ev, &mut |_| {}) {
                tripped = true;
                break;
            }
        }
        assert!(tripped, "decoder must trip ReasoningLoopDetector");
    }

    #[test]
    fn wire_cache_openai_completions_grok_reasoning_effort_stream_options_and_multi_tool_results() {
        let mut cache = WirePrefixCache::new();
        let conv = ConversationId(77);
        let tools = br#"[{"type":"function","function":{"name":"read","parameters":{"type":"object"}}}]"#;
        let entries = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "read both files"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![
                    CanonicalBlock::ToolCall {
                        id: "call-00000000-0000-0000-0000-000000000001-0".into(),
                        name: "read".into(),
                        args_json: Bytes::from_static(br#"{"path":"a.txt"}"#),
                    },
                    CanonicalBlock::ToolCall {
                        id: "call-00000000-0000-0000-0000-000000000002-1".into(),
                        name: "read".into(),
                        args_json: Bytes::from_static(br#"{"path":"b.txt"}"#),
                    },
                ],
                token_est: 20,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![
                    CanonicalBlock::ToolResult {
                        call_id: "call-00000000-0000-0000-0000-000000000001-0".into(),
                        name: "read".into(),
                        output_bytes: Bytes::from_static(b"alpha"),
                        is_error: false,
                    },
                    CanonicalBlock::ToolResult {
                        call_id: "call-00000000-0000-0000-0000-000000000002-1".into(),
                        name: "read".into(),
                        output_bytes: Bytes::from_static(b"beta"),
                        is_error: false,
                    },
                ],
                token_est: 10,
            },
        ];

        let req = cache.assemble_request_with_options(
            conv,
            ProviderApi::OpenAiCompletions,
            "grok-4.7",
            "System prompt",
            tools,
            &entries,
            None,
            WireRequestOptions {
                max_tokens: Some(8192),
                thinking: Some(ThinkingLevel::High),
                temperature: None,
                anthropic_cache_control: true,
                ..WireRequestOptions::default()
            },
        );
        let parsed: serde_json::Value =
            serde_json::from_slice(&req.flatten()).expect("valid openai completions json");
        assert_eq!(parsed["stream"], true);
        assert_eq!(parsed["stream_options"]["include_usage"], true);
        assert_eq!(parsed["reasoning_effort"], "high");
        assert!(
            parsed.get("thinking").is_none(),
            "OpenAiCompletions for grok-4.7 must not emit DeepSeek thinking object"
        );
        let msgs = parsed["messages"].as_array().unwrap();
        // system + user + assistant + 2 role=tool messages
        assert_eq!(msgs.len(), 5);
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[3]["tool_call_id"], "call-00000000-0000-0000-0000-000000000001-0");
        assert_eq!(msgs[3]["content"], "alpha");
        assert_eq!(msgs[4]["role"], "tool");
        assert_eq!(msgs[4]["tool_call_id"], "call-00000000-0000-0000-0000-000000000002-1");
        assert_eq!(msgs[4]["content"], "beta");
    }

    #[test]
    fn decoder_openai_completions_cached_tokens_and_parallel_tool_calls() {
        let stream = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"plan\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-aaa-0\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a.rs\\\"}\"}}]}}]}\n\n",
            // Call 2 collides on wire index 0 with a new id, followed by an id-less continuation chunk
            // and a chunk that repeats call 2's id on wire index 0.
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-bbb-1\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"path\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"b.\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call-bbb-1\",\"function\":{\"arguments\":\"rs\\\"}\"}}]},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":1000,\"completion_tokens\":50,\"prompt_tokens_details\":{\"cached_tokens\":750}}}\n\n",
            "data: [DONE]\n\n",
        );
        let mut parser = SseParser::new();
        let mut dec = ProviderStreamDecoder::new(ProviderApi::OpenAiCompletions);
        parser.feed(stream.as_bytes(), |ev| {
            dec.feed_event(&ev, &mut |_| {}).unwrap();
        });
        let resp = dec.finish();
        assert_eq!(resp.stop_reason, StopReason::ToolUse);
        assert_eq!(resp.usage.input_tokens, 250);
        assert_eq!(resp.usage.cache_read_tokens, 750);
        assert_eq!(resp.usage.output_tokens, 50);
        assert_eq!(resp.blocks.len(), 3);
        assert!(matches!(&resp.blocks[0], CanonicalBlock::Thinking(b) if b.as_ref() == b"plan"));
        assert!(matches!(
            &resp.blocks[1],
            CanonicalBlock::ToolCall { id, name, args_json }
                if id.as_str() == "call-aaa-0" && name.as_str() == "read" && args_json.as_ref() == br#"{"path":"a.rs"}"#
        ));
        assert!(matches!(
            &resp.blocks[2],
            CanonicalBlock::ToolCall { id, name, args_json }
                if id.as_str() == "call-bbb-1" && name.as_str() == "read" && args_json.as_ref() == br#"{"path":"b.rs"}"#
        ));
    }

    #[cfg(feature = "http")]
    #[tokio::test]
    async fn faux_provider_streams_and_returns_response() {
        use std::time::Duration;
        let faux = FauxProvider::new();
        faux.push(FauxStep {
            response: ProviderResponse::text("hello world"),
            delay: Duration::ZERO,
            stream_chunks: vec![Bytes::from_static(b"hello "), Bytes::from_static(b"world")],
        });
        let mut seen = Vec::new();
        let resp = faux
            .call(|d| {
                if let LlmStreamDelta::TextDelta(b) = d {
                    seen.push(b);
                }
            })
            .await
            .unwrap();
        assert_eq!(resp.stop_reason, StopReason::Stop);
        assert_eq!(seen.len(), 2);
    }

    #[test]
    fn wire_cache_all_eight_vendors_thinking_and_web_search() {
        let mut cache = WirePrefixCache::new();
        let oa_tools =
            br#"[{"type":"function","function":{"name":"read","description":"Read file","parameters":{"type":"object","properties":{},"required":[]}}}]"#;
        let an_tools = br#"[{"name":"read","description":"Read file","input_schema":{"type":"object","properties":{},"required":[]}}]"#;
        let entries = vec![
            CanonicalEntry::text(EntryId(1), CanonicalRole::User, "hi"),
            CanonicalEntry {
                id: EntryId(2),
                role: CanonicalRole::Assistant,
                blocks: smallvec::smallvec![
                    CanonicalBlock::Thinking(Bytes::from_static(b"step 1")),
                    CanonicalBlock::ToolCall {
                        id: "c1".into(),
                        name: "read".into(),
                        args_json: Bytes::from_static(br#"{"path":"a"}"#),
                    },
                ],
                token_est: 8,
            },
            CanonicalEntry {
                id: EntryId(3),
                role: CanonicalRole::ToolResult,
                blocks: smallvec::smallvec![CanonicalBlock::ToolResult {
                    call_id: "c1".into(),
                    name: "read".into(),
                    output_bytes: Bytes::from_static(b"ok"),
                    is_error: false,
                }],
                token_est: 4,
            },
        ];

        // 1) DeepSeek Chat Completions: thinking + reasoning_effort; NEVER mixes native search with custom tools
        let ds_mixed: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(901),
                    ProviderApi::OpenAiCompletions,
                    "deepseek-flash",
                    "sys",
                    oa_tools,
                    &entries,
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::DeepSeek),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(ds_mixed["thinking"]["type"], "enabled");
        assert_eq!(ds_mixed["reasoning_effort"], "high");
        assert_eq!(ds_mixed["messages"][2]["reasoning_content"], "step 1");
        let ds_mixed_tools = serde_json::to_string(&ds_mixed["tools"]).unwrap();
        assert!(!ds_mixed_tools.contains("deepseek_web_search"));

        // DeepSeek pure chat (no custom tools): emits deepseek_web_search + deepseek_read_url
        let ds_pure: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(902),
                    ProviderApi::OpenAiCompletions,
                    "deepseek-flash",
                    "sys",
                    &[],
                    &entries[..1],
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::Max),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::DeepSeek),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(ds_pure["reasoning_effort"], "max");
        assert_eq!(ds_pure["tools"][0]["type"], "deepseek_web_search");
        assert_eq!(ds_pure["tools"][1]["type"], "deepseek_read_url");

        // 2) Qwen / DashScope: enable_thinking + thinking_budget + enable_search + search_options
        let qwen: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(903),
                    ProviderApi::OpenAiCompletions,
                    "qwen4-max",
                    "sys",
                    oa_tools,
                    &entries,
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::Qwen),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(qwen["enable_thinking"], true);
        assert_eq!(qwen["thinking_budget"], 16384);
        assert_eq!(qwen["enable_search"], true);
        assert_eq!(qwen["search_options"]["search_strategy"], "turbo");
        assert_eq!(qwen["messages"][2]["reasoning_content"], "step 1");

        // 3) Kimi K3: NO `thinking` object, top-level reasoning_effort (Off clamped to "low"), preserves reasoning_content
        let kimi: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(904),
                    ProviderApi::OpenAiCompletions,
                    "kimi-k3.1-pro",
                    "sys",
                    oa_tools,
                    &entries,
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::Off),
                        vendor: Some(ProviderVendor::Kimi),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert!(kimi.get("thinking").is_none());
        assert_eq!(kimi["reasoning_effort"], "low");
        assert_eq!(kimi["messages"][2]["reasoning_content"], "step 1");

        // 4) MiniMax M4 Anthropic: always-on adaptive -> output_config.effort + web_search_20250305
        let mm: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(905),
                    ProviderApi::AnthropicMessages,
                    "MiniMax-M4",
                    "sys",
                    an_tools,
                    &entries,
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::MiniMax),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert!(mm.get("thinking").is_none());
        assert_eq!(mm["output_config"]["effort"], "high");
        assert_eq!(mm["tools"][1]["type"], "web_search_20250305");

        // 5) OpenAI Responses API: instructions, input[], flat tools, web_search, reasoning.effort, max_output_tokens
        let oai: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(906),
                    ProviderApi::OpenAiResponses,
                    "gpt-5",
                    "sys prompt",
                    oa_tools,
                    &entries,
                    Some("wrap up"),
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        max_tokens: Some(4096),
                        native_web_search: true,
                        tool_choice_none: true,
                        vendor: Some(ProviderVendor::OpenAi),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(oai["instructions"], "sys prompt");
        assert_eq!(oai["reasoning"]["effort"], "high");
        assert_eq!(oai["max_output_tokens"], 4096);
        assert_eq!(oai["tool_choice"], "none");
        assert_eq!(oai["tools"][0]["name"], "read");
        assert_eq!(oai["tools"][1]["type"], "web_search");
        assert_eq!(oai["input"][1]["type"], "function_call");
        assert_eq!(oai["input"][2]["type"], "function_call_output");

        // 6) Anthropic Claude 5: adaptive thinking + output_config.effort + web_search_20250305
        let claude5: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(907),
                    ProviderApi::AnthropicMessages,
                    "claude-sonnet-5-6",
                    "sys",
                    an_tools,
                    &entries,
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::Anthropic),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(claude5["thinking"]["type"], "adaptive");
        assert_eq!(claude5["output_config"]["effort"], "high");
        assert_eq!(claude5["tools"][1]["type"], "web_search_20250305");

        // 7) Grok Responses API: reasoning.effort + native web_search
        let grok: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(908),
                    ProviderApi::OpenAiResponses,
                    "grok-4.7",
                    "sys",
                    &[],
                    &entries[..1],
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::High),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::Grok),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(grok["reasoning"]["effort"], "high");
        assert_eq!(grok["tools"][0]["type"], "web_search");

        // 8) Meta Muse: Off clamped to "minimal" (never "none") + Responses web_search
        let meta: serde_json::Value = serde_json::from_slice(
            &cache
                .assemble_request_with_options(
                    ConversationId(909),
                    ProviderApi::OpenAiResponses,
                    "muse-spark-1.3",
                    "sys",
                    &[],
                    &entries[..1],
                    None,
                    WireRequestOptions {
                        thinking: Some(ThinkingLevel::Off),
                        native_web_search: true,
                        vendor: Some(ProviderVendor::Meta),
                        ..WireRequestOptions::default()
                    },
                )
                .flatten(),
        )
        .unwrap();
        assert_eq!(meta["reasoning"]["effort"], "minimal");
        assert_eq!(meta["tools"][0]["type"], "web_search");

        // Vendor detection matrix sanity check
        assert_eq!(
            ProviderVendor::detect(ProviderApi::OpenAiCompletions, "custom", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen4-max"),
            ProviderVendor::Qwen
        );
        assert_eq!(
            ProviderVendor::detect(ProviderApi::OpenAiCompletions, "moonshot", "https://api.moonshot.cn/v1", "kimi-k3.1-pro"),
            ProviderVendor::Kimi
        );
        assert_eq!(
            ProviderVendor::detect(ProviderApi::AnthropicMessages, "mm", "https://api.minimax.io/anthropic", "MiniMax-M4"),
            ProviderVendor::MiniMax
        );
        assert_eq!(
            ProviderVendor::detect(ProviderApi::OpenAiResponses, "m", "https://api.meta.ai/v1", "muse-wonder-1.0"),
            ProviderVendor::Meta
        );
    }

    #[test]
    fn decoder_ignores_server_search_blocks_and_updates_anthropic_usage() {
        let mut an = ProviderStreamDecoder::new(ProviderApi::AnthropicMessages);
        let frames = [
            ("message_start", r#"{"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":0}}}"#),
            ("content_block_start", r#"{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_1","name":"deepseek_web_search"}}"#),
            ("content_block_start", r#"{"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_1","content":[]}}"#),
            ("content_block_start", r#"{"type":"content_block_start","index":2,"content_block":{"type":"text","text":""}}"#),
            ("content_block_delta", r#"{"type":"content_block_delta","index":2,"delta":{"type":"text_delta","text":"Found answer"}}"#),
            ("message_delta", r#"{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"input_tokens":1200,"cache_read_input_tokens":300,"output_tokens":20}}"#),
        ];
        for (ev, data) in frames {
            an.feed_event(
                &SseEvent {
                    event: Some(ev.into()),
                    data: Bytes::from(data),
                },
                &mut |_| {},
            )
            .unwrap();
        }
        let resp = an.finish();
        assert_eq!(resp.stop_reason, StopReason::Stop);
        assert_eq!(resp.blocks.len(), 1);
        assert!(matches!(&resp.blocks[0], CanonicalBlock::Text(t) if t.as_ref() == b"Found answer"));
        assert_eq!(resp.usage.input_tokens, 1200);
        assert_eq!(resp.usage.cache_read_tokens, 300);
        assert_eq!(resp.usage.output_tokens, 20);

        let mut rs = ProviderStreamDecoder::new(ProviderApi::OpenAiResponses);
        for (ev, data) in [
            ("response.output_item.added", r#"{"type":"response.output_item.added","output_index":0,"item":{"type":"web_search_call","id":"ws_1"}}"#),
            ("response.web_search_call.completed", r#"{"type":"response.web_search_call.completed","output_index":0}"#),
            ("response.output_text.delta", r#"{"type":"response.output_text.delta","delta":"hello"}"#),
            ("response.output_text.annotation.added", r#"{"type":"response.output_text.annotation.added","annotation":{"type":"url_citation"}}"#),
            ("response.completed", r#"{"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":10}}}"#),
        ] {
            rs.feed_event(
                &SseEvent {
                    event: Some(ev.into()),
                    data: Bytes::from(data),
                },
                &mut |_| {},
            )
            .unwrap();
        }
        let rr = rs.finish();
        assert_eq!(rr.stop_reason, StopReason::Stop);
        assert_eq!(rr.blocks.len(), 1);
        assert!(matches!(&rr.blocks[0], CanonicalBlock::Text(t) if t.as_ref() == b"hello"));
    }
}
