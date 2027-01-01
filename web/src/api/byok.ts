import type {
  DiscoverModelsResult,
  ModelOption,
  ModelProviderConfig,
  ProviderTestResult,
  ThinkingLevelConfig,
  WebSearchMode,
} from "../types/index.ts";

export type ByokVendor =
  | "deepseek"
  | "qwen"
  | "kimi"
  | "minimax"
  | "grok"
  | "meta"
  | "anthropic"
  | "openai"
  | "generic";

export interface ByokVendorPreset {
  id: ByokVendor;
  name: string;
  api: "openai-responses" | "openai-completions" | "anthropic-messages";
  baseUrl: string;
  defaultModel: string;
  placeholderKey: string;
}

export const BYOK_VENDOR_PRESETS: ByokVendorPreset[] = [
  { id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", defaultModel: "gpt-4.1", placeholderKey: "sk-..." },
  { id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", defaultModel: "claude-sonnet-4-5", placeholderKey: "sk-ant-..." },
  { id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com", defaultModel: "deepseek-chat", placeholderKey: "sk-..." },
  { id: "qwen", name: "通义千问 Qwen", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", defaultModel: "qwen-max", placeholderKey: "sk-..." },
  { id: "kimi", name: "Kimi / Moonshot", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1", defaultModel: "kimi-k2-0711-preview", placeholderKey: "sk-..." },
  { id: "minimax", name: "MiniMax", api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic", defaultModel: "MiniMax-M1", placeholderKey: "eyJ..." },
  { id: "grok", name: "xAI Grok", api: "openai-completions", baseUrl: "https://api.x.ai/v1", defaultModel: "grok-4", placeholderKey: "xai-..." },
  { id: "meta", name: "Meta Llama", api: "openai-completions", baseUrl: "https://api.llama.com/v1", defaultModel: "Llama-4-Maverick-17B-128E-Instruct-FP8", placeholderKey: "LLM|..." },
];

export function detectByokVendor(
  provider: Pick<ModelProviderConfig, "id" | "api" | "baseUrl">,
  modelId: string,
): ByokVendor {
  const p = provider.id.trim().toLowerCase();
  const a = provider.api.trim().toLowerCase();
  const b = provider.baseUrl.trim().toLowerCase();
  const m = modelId.trim().toLowerCase();
  if (a === "deepseek" || b.includes("deepseek.com") || p.includes("deepseek") || m.startsWith("deepseek") || m.includes("/deepseek")) return "deepseek";
  if (b.includes("dashscope") || b.includes("aliyuncs.com") || p.includes("qwen") || p.includes("dashscope") || m.startsWith("qwen") || m.includes("/qwen")) return "qwen";
  if (b.includes("moonshot") || b.includes("kimi.com") || b.includes("kimi.ai") || p.includes("kimi") || p.includes("moonshot") || m.startsWith("kimi") || m.startsWith("moonshot") || m.includes("/kimi")) return "kimi";
  if (b.includes("minimax") || p.includes("minimax") || m.startsWith("minimax") || m.includes("/minimax")) return "minimax";
  if (b.includes("grok.com") || b.includes("x.ai") || p.includes("grok") || p.includes("xai") || m.startsWith("grok") || m.includes("/grok")) return "grok";
  if (b.includes("meta.ai") || p === "meta" || p.startsWith("meta-") || p.includes("llama") || m.startsWith("muse-") || m.startsWith("llama") || m.startsWith("meta-llama") || m.includes("/llama") || m.includes("/muse-")) return "meta";
  if (b.includes("anthropic.com") || p.includes("anthropic") || p.includes("claude") || m.startsWith("claude") || m.includes("/claude") || a.includes("anthropic")) return "anthropic";
  if (b.includes("openai.com") || p.includes("openai") || m.startsWith("gpt-") || m.startsWith("o1") || m.startsWith("o3") || m.startsWith("o4") || a === "openai-responses") return "openai";
  return "generic";
}

export function joinProviderUrl(baseUrl: string, path: string): string {
  let cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const leafMatch = cleanPath.match(/^\/v1(\/(?:messages|responses|chat\/completions|models))$/i);
  const opSuffix = leafMatch ? leafMatch[1] : cleanPath;

  if (/\/(?:chat\/completions|responses|messages|models)$/i.test(cleanBase)) {
    if (cleanBase.toLowerCase().endsWith(opSuffix.toLowerCase())) return cleanBase;
    cleanBase = cleanBase.replace(/\/(?:chat\/completions|responses|messages|models)$/i, "");
  }

  if (/^\/v1\//i.test(cleanPath)) {
    if (/\/v\d+$/i.test(cleanBase)) return `${cleanBase}${cleanPath.slice(3)}`;
    if (/^\/v1\/(?:responses|chat\/completions|models)$/i.test(cleanPath) && /\/v\d+(?:alpha|beta)?\/openai$/i.test(cleanBase)) {
      return `${cleanBase}${cleanPath.slice(3)}`;
    }
  }
  return `${cleanBase}${cleanPath}`;
}

export function parseDiscoveredModels(payload: unknown): ModelOption[] {
  const obj = (payload && typeof payload === "object" ? payload : null) as
    | { data?: unknown[]; models?: unknown[] }
    | null;
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(obj?.data)
      ? obj.data
      : Array.isArray(obj?.models)
        ? obj.models
        : [];
  const seen = new Set<string>();
  const out: ModelOption[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) {
      const id = item.trim();
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, label: id, contextWindow: 128_000 });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const rawId = typeof rec.id === "string" ? rec.id : typeof rec.name === "string" ? rec.name : "";
    const id = rawId.trim().replace(/^models\//, "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.label === "string" && rec.label.trim()
          ? rec.label.trim()
          : id;
    const ctx =
      typeof rec.context_window === "number" && rec.context_window > 0
        ? rec.context_window
        : typeof rec.contextWindow === "number" && rec.contextWindow > 0
          ? rec.contextWindow
          : 128_000;
    out.push({ id, label, contextWindow: ctx, supportsVision: Boolean(rec.supportsVision) });
  }
  return out;
}

export async function discoverModelsDirect(
  api: string,
  baseUrl: string,
  apiKey: string,
): Promise<DiscoverModelsResult> {
  const started = Date.now();
  const isAnthropic = api.toLowerCase().includes("anthropic");
  const url = joinProviderUrl(baseUrl, "/v1/models");
  const headers: Record<string, string> = { Accept: "application/json" };
  if (isAnthropic) {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    if (/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(url)) {
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    }
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  try {
    const res = await fetch(url, { method: "GET", headers });
    const ct = res.headers.get("content-type") ?? "";
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, models: [], status: res.status, latencyMs: Date.now() - started, error: `HTTP ${res.status}: ${text.slice(0, 160)}` };
    }
    if (ct.includes("text/html") || /^\s*<!doctype|^\s*<html/i.test(text)) {
      return { ok: false, models: [], status: res.status, latencyMs: Date.now() - started, error: "接口返回了 HTML 页面，请检查 Base URL" };
    }
    const json = JSON.parse(text) as unknown;
    const models = parseDiscoveredModels(json);
    return { ok: true, models, status: res.status, latencyMs: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      models: [],
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : "探索模型失败",
    };
  }
}

export async function testProviderDirect(
  api: string,
  baseUrl: string,
  apiKey: string,
): Promise<ProviderTestResult> {
  const res = await discoverModelsDirect(api, baseUrl, apiKey);
  return {
    ok: res.ok,
    status: res.status,
    latencyMs: res.latencyMs,
    error: res.error,
    message: res.ok ? `连接成功，发现 ${res.models.length} 个模型` : undefined,
  };
}

export interface DirectStreamCallbacks {
  onDelta: (textDelta: string) => void;
  onThinkingDelta?: (thinkingDelta: string) => void;
  onUsage?: (input: number, output: number, cacheRead: number) => void;
}

export async function streamDirectByokChat(opts: {
  provider: ModelProviderConfig;
  apiKey: string;
  modelId: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  thinkingLevel: ThinkingLevelConfig;
  webSearch: WebSearchMode;
  signal: AbortSignal;
  callbacks: DirectStreamCallbacks;
}): Promise<void> {
  const { provider, apiKey, modelId, messages, thinkingLevel, signal, callbacks } = opts;
  const apiLower = provider.api.toLowerCase();
  const isAnthropic = apiLower.includes("anthropic");
  const isResponses = apiLower.includes("responses");
  const vendor = detectByokVendor(provider, modelId);

  let url: string;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
  let body: Record<string, unknown>;

  if (isAnthropic) {
    url = joinProviderUrl(provider.baseUrl, "/v1/messages");
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
    if (/^https:\/\/api\.anthropic\.com(?:\/|$)/i.test(url)) {
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    }
    body = {
      model: modelId,
      max_tokens: 4096,
      stream: true,
      system: "你是 oka，简洁、准确、务实的个人 AI 助手。使用中文回复。",
      messages,
    };
    if (vendor === "deepseek" && thinkingLevel !== "off") {
      body.thinking = { type: "enabled" };
    }
  } else if (isResponses) {
    url = joinProviderUrl(provider.baseUrl, "/v1/responses");
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model: modelId,
      stream: true,
      instructions: "你是 oka，简洁、准确、务实的个人 AI 助手。使用中文回复。",
      input: messages,
    };
  } else {
    url = joinProviderUrl(provider.baseUrl, "/v1/chat/completions");
    headers.Authorization = `Bearer ${apiKey}`;
    body = {
      model: modelId,
      stream: true,
      stream_options: { include_usage: true },
      messages: [
        { role: "system", content: "你是 oka，简洁、准确、务实的个人 AI 助手。使用中文回复。" },
        ...messages,
      ],
    };
  }

  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`模型请求失败 (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }
  const ct = res.headers.get("content-type") ?? "";
  if (!ct.includes("text/event-stream") && !ct.includes("stream")) {
    const raw = await res.text();
    try {
      const json = JSON.parse(raw) as Record<string, unknown>;
      const content =
        (json.choices as Array<{ message?: { content?: string } }> | undefined)?.[0]?.message?.content ??
        (json.content as Array<{ text?: string }> | undefined)?.[0]?.text ??
        (typeof json.output_text === "string" ? json.output_text : "");
      if (content) {
        callbacks.onDelta(content);
        return;
      }
    } catch {
      // fall through
    }
    throw new Error("服务未返回 SSE 流式响应，请检查协议类型与 Base URL");
  }
  if (!res.body) throw new Error("空响应流");

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let gotAny = false;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const dataLines = frame
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart());
      if (!dataLines.length) {
        idx = buffer.indexOf("\n\n");
        continue;
      }
      const raw = dataLines.join("\n").trim();
      if (raw === "[DONE]") return;
      try {
        const ev = JSON.parse(raw) as Record<string, unknown>;
        if (ev.error) {
          const e = ev.error as { message?: string };
          throw new Error(e.message || "模型流返回错误");
        }
        if (isAnthropic) {
          const delta = ev.delta as { type?: string; text?: string; thinking?: string } | undefined;
          if (ev.type === "content_block_delta" && delta?.text) {
            gotAny = true;
            callbacks.onDelta(delta.text);
          } else if (ev.type === "content_block_delta" && delta?.thinking) {
            callbacks.onThinkingDelta?.(delta.thinking);
          }
          const usage = ev.usage as { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number } | undefined;
          if (usage) callbacks.onUsage?.(usage.input_tokens ?? 0, usage.output_tokens ?? 0, usage.cache_read_input_tokens ?? 0);
        } else if (isResponses) {
          if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") {
            gotAny = true;
            callbacks.onDelta(ev.delta);
          } else if (ev.type === "response.reasoning_summary_text.delta" && typeof ev.delta === "string") {
            callbacks.onThinkingDelta?.(ev.delta);
          }
          const resp = ev.response as { usage?: { input_tokens?: number; output_tokens?: number; input_tokens_details?: { cached_tokens?: number } } } | undefined;
          if (resp?.usage) {
            callbacks.onUsage?.(resp.usage.input_tokens ?? 0, resp.usage.output_tokens ?? 0, resp.usage.input_tokens_details?.cached_tokens ?? 0);
          }
        } else {
          const choice = (ev.choices as Array<{ delta?: { content?: string; reasoning_content?: string } }> | undefined)?.[0];
          if (choice?.delta?.reasoning_content) callbacks.onThinkingDelta?.(choice.delta.reasoning_content);
          if (choice?.delta?.content) {
            gotAny = true;
            callbacks.onDelta(choice.delta.content);
          }
          const usage = ev.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
          if (usage) {
            callbacks.onUsage?.(usage.prompt_tokens ?? 0, usage.completion_tokens ?? 0, usage.prompt_tokens_details?.cached_tokens ?? 0);
          }
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("模型流")) throw err;
      }
      idx = buffer.indexOf("\n\n");
    }
  }
  if (!gotAny) {
    throw new Error("模型未输出任何内容（空流响应）");
  }
}
