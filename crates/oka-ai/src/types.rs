use bytes::Bytes;
use oka_store::{EntryId, ShortName};
use serde::{Deserialize, Serialize};
use smallvec::SmallVec;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum AiError {
    #[error("provider request failed: {0}")]
    Request(String),

    #[error("degeneracy detected: {0}")]
    Degeneracy(String),

    #[error("faux provider queue exhausted")]
    FauxExhausted,

    #[error("cancelled")]
    Cancelled,
}

/// Static-dispatch provider protocol tag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ProviderApi {
    OpenAiCompletions,
    OpenAiResponses,
    AnthropicMessages,
    DeepSeek,
    Faux,
}

/// First-class LLM vendor identity used to emit exact official wire parameters
/// for thinking/reasoning controls, `reasoning_content` retention, and web search.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProviderVendor {
    DeepSeek,
    Qwen,
    Kimi,
    MiniMax,
    OpenAi,
    Anthropic,
    Grok,
    Meta,
    Generic,
}

impl ProviderVendor {
    /// Detects vendor from protocol, provider id, base URL, and model id.
    pub fn detect(api: ProviderApi, provider_id: &str, base_url: &str, model_id: &str) -> Self {
        let p = provider_id.trim().to_ascii_lowercase();
        let b = base_url.trim().to_ascii_lowercase();
        let m = model_id.trim().to_ascii_lowercase();

        if api == ProviderApi::DeepSeek
            || b.contains("deepseek.com")
            || p.contains("deepseek")
            || m.starts_with("deepseek")
            || m.contains("/deepseek")
        {
            return Self::DeepSeek;
        }
        if b.contains("dashscope")
            || b.contains("aliyuncs.com")
            || p.contains("qwen")
            || p.contains("dashscope")
            || m.starts_with("qwen")
            || m.contains("/qwen")
        {
            return Self::Qwen;
        }
        if b.contains("moonshot")
            || b.contains("kimi.com")
            || b.contains("kimi.ai")
            || p.contains("kimi")
            || p.contains("moonshot")
            || m.starts_with("kimi")
            || m.starts_with("moonshot")
            || m.contains("/kimi")
        {
            return Self::Kimi;
        }
        if b.contains("minimax")
            || p.contains("minimax")
            || m.starts_with("minimax")
            || m.contains("/minimax")
        {
            return Self::MiniMax;
        }
        if b.contains("grok.com")
            || b.contains("x.ai")
            || p.contains("grok")
            || p.contains("xai")
            || m.starts_with("grok")
            || m.contains("/grok")
        {
            return Self::Grok;
        }
        if b.contains("meta.ai")
            || p == "meta"
            || p.starts_with("meta-")
            || p.contains("llama")
            || m.starts_with("muse-")
            || m.starts_with("llama")
            || m.starts_with("meta-llama")
            || m.contains("/llama")
            || m.contains("/muse-")
        {
            return Self::Meta;
        }
        if b.contains("anthropic.com")
            || p.contains("anthropic")
            || p.contains("claude")
            || m.starts_with("claude")
            || m.contains("/claude")
            || api == ProviderApi::AnthropicMessages
        {
            return Self::Anthropic;
        }
        if b.contains("openai.com")
            || p.contains("openai")
            || m.starts_with("gpt-")
            || m.starts_with("o1")
            || m.starts_with("o3")
            || m.starts_with("o4")
            || api == ProviderApi::OpenAiResponses
        {
            return Self::OpenAi;
        }
        Self::Generic
    }

    /// Whether OpenAI Chat Completions multi-turn tool calls must echo `reasoning_content`.
    pub const fn preserves_reasoning_content(self) -> bool {
        matches!(self, Self::DeepSeek | Self::Kimi | Self::Qwen | Self::MiniMax)
    }

    /// Whether this vendor provides standalone `/v1/tools/search` + `/v1/tools/fetch`
    /// authenticated with the exact same provider Bearer API key.
    pub const fn supports_standalone_tools_api(self) -> bool {
        matches!(self, Self::DeepSeek | Self::Kimi)
    }

    /// Whether native server-side web search can coexist with client custom function tools.
    /// Per official DeepSeek docs (`web_tools.md`), `deepseek_web_search` / `deepseek_read_url`
    /// CANNOT be mixed with custom function tools (HTTP 400).
    pub const fn supports_native_search_with_custom_tools(self, api: ProviderApi) -> bool {
        match self {
            Self::DeepSeek => false,
            Self::Qwen => matches!(api, ProviderApi::OpenAiCompletions),
            Self::Anthropic | Self::MiniMax => {
                matches!(api, ProviderApi::AnthropicMessages | ProviderApi::OpenAiResponses)
            }
            Self::OpenAi | Self::Grok | Self::Meta | Self::Kimi => {
                matches!(api, ProviderApi::OpenAiResponses)
            }
            Self::Generic => false,
        }
    }
}

/// Reasoning / extended-thinking effort level forwarded onto provider wire payloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ThinkingLevel {
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Max,
}

impl ThinkingLevel {
    pub fn from_str_lossy(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "" => None,
            "off" | "none" | "disabled" | "false" | "0" => Some(Self::Off),
            "minimal" | "min" => Some(Self::Minimal),
            "low" => Some(Self::Low),
            "medium" | "med" => Some(Self::Medium),
            "high" => Some(Self::High),
            "max" | "xhigh" => Some(Self::Max),
            _ => Some(Self::High),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Off => "off",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Max => "max",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ModelKey {
    pub provider: ShortName,
    pub model_id: ShortName,
    pub api: ProviderApi,
}

impl ModelKey {
    pub fn faux() -> Self {
        Self {
            provider: ShortName::const_new("faux"),
            model_id: ShortName::const_new("faux-1"),
            api: ProviderApi::Faux,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CanonicalRole {
    System,
    User,
    Assistant,
    ToolResult,
}

/// Provider-agnostic content block preserving raw JSON/text `Bytes` without object-tree parsing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CanonicalBlock {
    Text(Bytes),
    Thinking(Bytes),
    ToolCall {
        id: ShortName,
        name: ShortName,
        args_json: Bytes,
    },
    ToolResult {
        call_id: ShortName,
        name: ShortName,
        output_bytes: Bytes,
        is_error: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanonicalEntry {
    pub id: EntryId,
    pub role: CanonicalRole,
    pub blocks: SmallVec<[CanonicalBlock; 4]>,
    pub token_est: u32,
}

impl CanonicalEntry {
    pub fn text(id: EntryId, role: CanonicalRole, text: impl Into<Bytes>) -> Self {
        let bytes: Bytes = text.into();
        let token_est = (bytes.len() as u32 / 4).max(1);
        let mut blocks = SmallVec::new();
        blocks.push(CanonicalBlock::Text(bytes));
        Self {
            id,
            role,
            blocks,
            token_est,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum StopReason {
    Stop,
    ToolUse,
    Length,
    Aborted,
    Error,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Usage {
    /// Uncached input tokens (excludes `cache_read_tokens`, normalized across Anthropic & OpenAI APIs).
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderResponse {
    pub blocks: SmallVec<[CanonicalBlock; 4]>,
    pub stop_reason: StopReason,
    pub usage: Usage,
    pub error: Option<String>,
}

impl ProviderResponse {
    pub fn text(s: impl Into<Bytes>) -> Self {
        let mut blocks = SmallVec::new();
        blocks.push(CanonicalBlock::Text(s.into()));
        Self {
            blocks,
            stop_reason: StopReason::Stop,
            usage: Usage {
                input_tokens: 10,
                output_tokens: 5,
                cache_read_tokens: 0,
            },
            error: None,
        }
    }

    pub fn tool_calls(calls: impl IntoIterator<Item = (impl Into<ShortName>, impl Into<ShortName>, impl Into<Bytes>)>) -> Self {
        let mut blocks = SmallVec::new();
        for (id, name, args) in calls {
            blocks.push(CanonicalBlock::ToolCall {
                id: id.into(),
                name: name.into(),
                args_json: args.into(),
            });
        }
        Self {
            blocks,
            stop_reason: StopReason::ToolUse,
            usage: Usage {
                input_tokens: 10,
                output_tokens: 8,
                cache_read_tokens: 0,
            },
            error: None,
        }
    }

    pub fn length_truncated(partial: impl Into<Bytes>) -> Self {
        let mut blocks = SmallVec::new();
        blocks.push(CanonicalBlock::Text(partial.into()));
        Self {
            blocks,
            stop_reason: StopReason::Length,
            usage: Usage {
                input_tokens: 10,
                output_tokens: 100,
                cache_read_tokens: 0,
            },
            error: None,
        }
    }

    pub fn error(msg: impl Into<String>) -> Self {
        Self {
            blocks: SmallVec::new(),
            stop_reason: StopReason::Error,
            usage: Usage::default(),
            error: Some(msg.into()),
        }
    }
}

#[derive(Debug, Clone)]
#[allow(clippy::large_enum_variant)]
pub enum LlmStreamDelta {
    TextDelta(Bytes),
    ThinkingDelta(Bytes),
    ToolCallDelta { index: usize, chunk: Bytes },
    Done(ProviderResponse),
}
