package llm

import (
	"context"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wuonhai/oka/internal/protocol"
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

func TestLLMMultimodalImagePayloadAndTextFallback(t *testing.T) {
	img := ImageAttachment{MimeType: "image/png", DataBase64: "iVBORw0KGgo="}
	msgs := []ChatTurnMessage{{Role: "user", Content: "describe this", Images: []ImageAttachment{img}}}

	// Ensure Images is excluded from JSON serialization (never persisted to SQLite turn_entries).
	rawMsg, err := json.Marshal(msgs[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawMsg), "iVBORw0KGgo=") || strings.Contains(string(rawMsg), "Images") {
		t.Fatalf("Images leaked into serialized ChatTurnMessage JSON: %s", string(rawMsg))
	}

	checkProtocol := func(name, api, wantBodySub, sseResp string) {
		t.Run(name, func(t *testing.T) {
			var captured string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				b, _ := io.ReadAll(r.Body)
				captured = string(b)
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = io.WriteString(w, sseResp)
			}))
			defer srv.Close()

			cl := NewClient()
			_, err := cl.StreamChat(context.Background(), StreamRequest{
				Provider: protocol.ModelProviderConfig{ID: "p1", API: api, BaseURL: srv.URL + "/v1"},
				APIKey:   "test-offline-key",
				ModelID:  "vision-1",
				Messages: msgs,
			})
			if err != nil {
				t.Fatalf("StreamChat(%s) error: %v", name, err)
			}
			if !strings.Contains(captured, wantBodySub) {
				t.Fatalf("protocol %s payload missing %q; got: %s", name, wantBodySub, captured)
			}
		})
	}

	checkProtocol(
		"openai_completions",
		"openai-completions",
		`"image_url":{"url":"data:image/png;base64,iVBORw0KGgo="},"type":"image_url"`,
		"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
	)
	checkProtocol(
		"openai_responses",
		"openai-responses",
		`"type":"input_image"`,
		"data: {\"type\":\"response.output_text.delta\",\"delta\":\"ok\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{}}\n\n",
	)
	checkProtocol(
		"anthropic_messages",
		"anthropic-messages",
		`"source":{"data":"iVBORw0KGgo=","media_type":"image/png","type":"base64"}`,
		"event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"delta\":{\"type\":\"text_delta\",\"text\":\"ok\"}}\n\nevent: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
	)
}
