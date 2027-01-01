import { describe, expect, test } from "vitest";
import { BYOK_VENDOR_PRESETS, detectByokVendor, joinProviderUrl, parseDiscoveredModels } from "../api/byok.ts";

describe("BYOK vendor helpers", () => {
  test("has 8 major vendor presets", () => {
    expect(BYOK_VENDOR_PRESETS).toHaveLength(8);
  });

  test("detectByokVendor matches all 8 vendors accurately", () => {
    expect(detectByokVendor({ id: "ds", api: "openai-completions", baseUrl: "https://api.deepseek.com" }, "deepseek-chat")).toBe("deepseek");
    expect(detectByokVendor({ id: "q", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" }, "qwen-max")).toBe("qwen");
    expect(detectByokVendor({ id: "k", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1" }, "kimi-k2")).toBe("kimi");
    expect(detectByokVendor({ id: "mm", api: "anthropic-messages", baseUrl: "https://api.minimaxi.com/anthropic" }, "MiniMax-M1")).toBe("minimax");
    expect(detectByokVendor({ id: "x", api: "openai-completions", baseUrl: "https://api.x.ai/v1" }, "grok-4")).toBe("grok");
    expect(detectByokVendor({ id: "meta", api: "openai-completions", baseUrl: "https://api.llama.com/v1" }, "llama-4")).toBe("meta");
    expect(detectByokVendor({ id: "ant", api: "anthropic-messages", baseUrl: "https://api.anthropic.com" }, "claude-sonnet-4-5")).toBe("anthropic");
    expect(detectByokVendor({ id: "oai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, "gpt-4.1")).toBe("openai");
  });

  test("joinProviderUrl avoids duplicate /v1 and leaf paths", () => {
    expect(joinProviderUrl("https://api.openai.com/v1", "/v1/models")).toBe("https://api.openai.com/v1/models");
    expect(joinProviderUrl("https://api.openai.com", "/v1/responses")).toBe("https://api.openai.com/v1/responses");
    expect(joinProviderUrl("https://api.openai.com/v1/chat/completions", "/v1/models")).toBe("https://api.openai.com/v1/models");
  });

  test("parseDiscoveredModels handles OpenAI, Anthropic, and string lists", () => {
    const models = parseDiscoveredModels({
      data: [
        { id: "gpt-4.1", label: "GPT-4.1", context_window: 1_000_000 },
        { id: "models/claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
        "deepseek-reasoner",
        { id: "gpt-4.1" }, // dedup
      ],
    });
    expect(models.map((m) => m.id)).toEqual(["gpt-4.1", "claude-sonnet-4-5", "deepseek-reasoner"]);
  });
});
