// Package llm implements the DSH 4-bucket USD pricing engine, 8-vendor wire
// protocol adapter (OpenAI Completions / Responses, Anthropic Messages,
// DeepSeek, Qwen, Kimi, MiniMax, Grok, Meta), SSE streaming decoder, model
// discovery, connectivity probing, and the built-in faux offline provider.
package llm

import "strings"

type ModelPricing struct {
	InputPerM      float64
	OutputPerM     float64
	CacheReadPerM  float64
	CacheWritePerM float64
}

// ModelPricingPerMillion returns USD rates per 1M tokens.
// DeepSeek official models use peak pricing as a conservative budget ceiling.
func ModelPricingPerMillion(modelID string) ModelPricing {
	lc := strings.ToLower(modelID)
	switch {
	case strings.Contains(lc, "faux"):
		return ModelPricing{}
	case strings.Contains(lc, "deepseek-v4-pro"):
		return ModelPricing{1.32, 3.96, 0.044, 0.0}
	case strings.Contains(lc, "deepseek-flash"), strings.Contains(lc, "deepseek-v4-1-flash"), strings.Contains(lc, "deepseek-v4.1-flash"):
		return ModelPricing{0.30, 1.20, 0.006, 0.0}
	case strings.Contains(lc, "deepseek-reasoner"), strings.Contains(lc, "deepseek-r1"):
		return ModelPricing{0.55, 2.19, 0.14, 0.0}
	case strings.Contains(lc, "deepseek"):
		return ModelPricing{0.27, 1.10, 0.07, 0.0}
	case strings.Contains(lc, "opus"):
		return ModelPricing{15.0, 75.0, 1.50, 18.75}
	case strings.Contains(lc, "sonnet"):
		return ModelPricing{3.0, 15.0, 0.30, 3.75}
	case strings.Contains(lc, "haiku"):
		return ModelPricing{0.80, 4.0, 0.08, 1.00}
	case strings.Contains(lc, "gpt-4o-mini"), strings.Contains(lc, "gpt-4.1-mini"), strings.Contains(lc, "gpt-4.1-nano"):
		return ModelPricing{0.15, 0.60, 0.075, 0.0}
	case strings.Contains(lc, "gpt-4o"), strings.Contains(lc, "gpt-4.1"), strings.Contains(lc, "gpt-5"):
		return ModelPricing{2.50, 10.0, 1.25, 0.0}
	case strings.Contains(lc, "qwen"):
		return ModelPricing{0.40, 1.20, 0.08, 0.0}
	case strings.Contains(lc, "kimi"), strings.Contains(lc, "moonshot"):
		return ModelPricing{0.60, 2.50, 0.15, 0.0}
	case strings.Contains(lc, "minimax"):
		return ModelPricing{0.30, 1.20, 0.06, 0.0}
	case strings.Contains(lc, "grok"):
		return ModelPricing{3.0, 15.0, 0.75, 0.0}
	case strings.Contains(lc, "llama"), strings.Contains(lc, "meta"):
		return ModelPricing{0.20, 0.60, 0.05, 0.0}
	default:
		return ModelPricing{1.0, 3.0, 0.25, 0.0}
	}
}

// EstimateUsageCostUSD computes exact DSH 4-bucket cost.
// Callers MUST pass normalized uncachedInputTokens (no double subtraction of cache tokens).
func EstimateUsageCostUSD(modelID string, uncachedInput, output, cacheRead, cacheWrite uint64) float64 {
	p := ModelPricingPerMillion(modelID)
	const m = 1_000_000.0
	return (float64(uncachedInput)*p.InputPerM +
		float64(output)*p.OutputPerM +
		float64(cacheRead)*p.CacheReadPerM +
		float64(cacheWrite)*p.CacheWritePerM) / m
}

func EstimateUsageCostUSDMicros(modelID string, uncachedInput, output, cacheRead, cacheWrite uint64) uint64 {
	usd := EstimateUsageCostUSD(modelID, uncachedInput, output, cacheRead, cacheWrite)
	if usd <= 0 {
		return 0
	}
	return uint64(usd*1_000_000.0 + 0.5)
}
