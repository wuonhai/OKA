package llm

import (
	"math"
	"strings"
	"testing"
)

func TestDSHFourBucketPricingNoDoubleSubtraction(t *testing.T) {
	// deepseek-v4-1-flash peak: uncached=$0.30/M, out=$1.20/M, cache_read=$0.006/M
	usd := EstimateUsageCostUSD("deepseek-v4-1-flash", 100_000, 50_000, 500_000, 0)
	if math.Abs(usd-0.093) > 1e-9 {
		t.Fatalf("expected 0.093, got %f", usd)
	}
	if m := EstimateUsageCostUSDMicros("deepseek-v4-1-flash", 100_000, 50_000, 500_000, 0); m != 93_000 {
		t.Fatalf("expected 93000 micros, got %d", m)
	}
	// Claude Sonnet cache write 1.25x input ($3.75/M)
	if m := EstimateUsageCostUSDMicros("claude-sonnet-4", 0, 0, 0, 1_000_000); m != 3_750_000 {
		t.Fatalf("expected 3750000 micros, got %d", m)
	}
}

func TestOpenAICompletionsSSEDecoder4BucketUsage(t *testing.T) {
	raw := strings.Join([]string{
		`data: {"choices":[{"index":0,"delta":{"reasoning_content":"think "},"finish_reason":null}]}`,
		`data: {"choices":[{"index":0,"delta":{"content":"hello "},"finish_reason":null}]}`,
		`data: {"choices":[{"index":0,"delta":{"content":"world"},"finish_reason":"stop"}]}`,
		`data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":50,"prompt_cache_hit_tokens":700,"prompt_cache_write_tokens":100}}`,
		`data: [DONE]`,
	}, "\n\n")
	res, err := decodeOpenAICompletionsSSE(strings.NewReader(raw), nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if res.Text != "hello world" || res.Thinking != "think " {
		t.Fatalf("unexpected text/think: %+v", res)
	}
	if res.Usage.UncachedInputTokens != 200 || res.Usage.CacheReadTokens != 700 || res.Usage.CacheWriteTokens != 100 || res.Usage.OutputTokens != 50 {
		t.Fatalf("unexpected usage: %+v", res.Usage)
	}
}
