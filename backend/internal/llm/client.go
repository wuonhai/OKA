package llm

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

const (
	DefaultResponseHeaderTimeout = 30 * time.Second
	DefaultChunkIdleTimeout      = 45 * time.Second
	MaxReasoningBytesBeforeCheck = 16 * 1024
	MaxToolArgumentsBytes        = 64 * 1024
)

var (
	ErrReasoningLoop    = errors.New("reasoning loop detected and aborted")
	ErrRunawayToolInput = errors.New("runaway tool call arguments exceeded 64 KiB")
	ErrChunkIdleTimeout = errors.New("stream idle timeout waiting for next chunk")
)

type Vendor string

const (
	VendorOpenAI    Vendor = "openai"
	VendorAnthropic Vendor = "anthropic"
	VendorDeepSeek  Vendor = "deepseek"
	VendorQwen      Vendor = "qwen"
	VendorKimi      Vendor = "kimi"
	VendorMiniMax   Vendor = "minimax"
	VendorGrok      Vendor = "grok"
	VendorMeta      Vendor = "meta"
	VendorFaux      Vendor = "faux"
)

func DetectVendor(api, providerID, baseURL, modelID string) Vendor {
	hay := strings.ToLower(api + " " + providerID + " " + baseURL + " " + modelID)
	switch {
	case strings.EqualFold(api, "faux") || strings.EqualFold(providerID, "faux"):
		return VendorFaux
	case strings.Contains(hay, "anthropic") || strings.Contains(hay, "claude"):
		return VendorAnthropic
	case strings.Contains(hay, "deepseek"):
		return VendorDeepSeek
	case strings.Contains(hay, "dashscope") || strings.Contains(hay, "qwen"):
		return VendorQwen
	case strings.Contains(hay, "moonshot") || strings.Contains(hay, "kimi"):
		return VendorKimi
	case strings.Contains(hay, "minimax"):
		return VendorMiniMax
	case strings.Contains(hay, "grok") || strings.Contains(hay, "x.ai"):
		return VendorGrok
	case strings.Contains(hay, "meta.ai") || strings.Contains(hay, "llama"):
		return VendorMeta
	default:
		return VendorOpenAI
	}
}

type ToolSpec struct {
	Name        string         `json:"name"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters"`
}

type ImageAttachment struct {
	MimeType   string
	DataBase64 string
}

type ChatTurnMessage struct {
	Role             string            `json:"role"` // "system" | "user" | "assistant" | "tool"
	Content          string            `json:"content"`
	ReasoningContent string            `json:"reasoning_content,omitempty"`
	ToolCallID       string            `json:"tool_call_id,omitempty"`
	ToolCalls        []ToolCall        `json:"tool_calls,omitempty"`
	Images           []ImageAttachment `json:"-"` // Ephemeral multimodal attachments (never written to SQLite)
}

type ToolCall struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type Usage struct {
	UncachedInputTokens uint64
	OutputTokens        uint64
	CacheReadTokens     uint64
	CacheWriteTokens    uint64
}

type StreamRequest struct {
	Provider      protocol.ModelProviderConfig
	APIKey        string
	ModelID       string
	Messages      []ChatTurnMessage
	Tools         []ToolSpec
	ThinkingLevel protocol.ThinkingLevelConfig
	WebSearch     protocol.WebSearchMode
	MaxTokens     int
	OnTextDelta   func(string)
	OnThinkDelta  func(string)
}

type StreamResponse struct {
	Text         string
	Thinking     string
	ToolCalls    []ToolCall
	FinishReason string
	Usage        Usage
}

type Client struct {
	HTTP             *http.Client
	ChunkIdleTimeout time.Duration
}

func NewClient() *Client {
	var tr *http.Transport
	if dt, ok := http.DefaultTransport.(*http.Transport); ok {
		tr = dt.Clone()
	} else {
		tr = &http.Transport{}
	}
	tr.ResponseHeaderTimeout = DefaultResponseHeaderTimeout
	tr.IdleConnTimeout = 90 * time.Second
	// No wall-clock Client.Timeout so long streaming replies stay alive while chunks arrive.
	return &Client{
		HTTP:             &http.Client{Transport: tr},
		ChunkIdleTimeout: DefaultChunkIdleTimeout,
	}
}

func (c *Client) idleTimeout() time.Duration {
	if c != nil && c.ChunkIdleTimeout > 0 {
		return c.ChunkIdleTimeout
	}
	return DefaultChunkIdleTimeout
}

type idleTimeoutReader struct {
	r        io.ReadCloser
	timeout  time.Duration
	timer    *time.Timer
	mu       sync.Mutex
	timedOut bool
}

func newIdleTimeoutReader(r io.ReadCloser, timeout time.Duration) *idleTimeoutReader {
	ir := &idleTimeoutReader{r: r, timeout: timeout}
	ir.timer = time.AfterFunc(timeout, func() {
		ir.mu.Lock()
		ir.timedOut = true
		ir.mu.Unlock()
		_ = r.Close()
	})
	return ir
}

func (ir *idleTimeoutReader) Read(p []byte) (int, error) {
	n, err := ir.r.Read(p)
	if n > 0 {
		ir.timer.Reset(ir.timeout)
	}
	if err != nil {
		ir.mu.Lock()
		to := ir.timedOut
		ir.mu.Unlock()
		if to {
			return n, ErrChunkIdleTimeout
		}
	}
	return n, err
}

func (ir *idleTimeoutReader) Close() error {
	ir.timer.Stop()
	return ir.r.Close()
}

// ReasoningLoopDetector detects degenerate repeating reasoning output before it hits 16 KiB.
type ReasoningLoopDetector struct {
	buf strings.Builder
}

func (d *ReasoningLoopDetector) Push(delta string) error {
	if delta == "" {
		return nil
	}
	d.buf.WriteString(delta)
	s := d.buf.String()
	// Check for immediate repeated blocks (window 40..512 bytes repeated >= 3 times)
	if len(s) >= 240 {
		tail := s
		if len(tail) > 4096 {
			tail = tail[len(tail)-4096:]
		}
		for win := 40; win <= 480; win += 20 {
			if len(tail) < win*3 {
				break
			}
			pat := tail[len(tail)-win:]
			if strings.Count(tail, pat) >= 3 {
				return ErrReasoningLoop
			}
		}
	}
	if len(s) >= MaxReasoningBytesBeforeCheck {
		// Check 4x repeated 64-byte suffix or severe n-gram collapse
		pat := s[len(s)-64:]
		if strings.Count(s, pat) >= 3 {
			return ErrReasoningLoop
		}
	}
	return nil
}

// RunawayToolInputDetector aborts streaming tool calls whose arguments JSON exceeds 64 KiB.
type RunawayToolInputDetector struct {
	bytesByIdx map[int]int
}

func (d *RunawayToolInputDetector) Add(idx, n int) error {
	if d.bytesByIdx == nil {
		d.bytesByIdx = make(map[int]int)
	}
	d.bytesByIdx[idx] += n
	if d.bytesByIdx[idx] > MaxToolArgumentsBytes {
		return fmt.Errorf("%w (tool index=%d, bytes=%d)", ErrRunawayToolInput, idx, d.bytesByIdx[idx])
	}
	return nil
}

func (c *Client) StreamChat(ctx context.Context, req StreamRequest) (StreamResponse, error) {
	if req.ThinkingLevel == "" {
		req.ThinkingLevel = protocol.ThinkingHigh
	}
	if req.WebSearch == "" {
		req.WebSearch = protocol.WebSearchAuto
	}
	vendor := DetectVendor(req.Provider.API, req.Provider.ID, req.Provider.BaseURL, req.ModelID)
	if vendor == VendorFaux {
		return runFaux(req), nil
	}
	apiLC := strings.ToLower(strings.TrimSpace(req.Provider.API))
	if strings.Contains(apiLC, "anthropic") || vendor == VendorAnthropic {
		return c.streamAnthropic(ctx, req)
	}
	if apiLC == "openai-responses" {
		return c.streamOpenAIResponses(ctx, req)
	}
	return c.streamOpenAICompletions(ctx, vendor, req)
}

func runFaux(req StreamRequest) StreamResponse {
	lastUser := ""
	for i := len(req.Messages) - 1; i >= 0; i-- {
		if req.Messages[i].Role == "user" {
			lastUser = req.Messages[i].Content
			break
		}
	}
	reply := fmt.Sprintf("[faux:%s] 收到：%s", req.ModelID, strings.TrimSpace(lastUser))
	if req.OnThinkDelta != nil {
		req.OnThinkDelta("使用本地占位模型快速响应。")
	}
	if req.OnTextDelta != nil {
		req.OnTextDelta(reply)
	}
	return StreamResponse{
		Text:         reply,
		Thinking:     "使用本地占位模型快速响应。",
		FinishReason: "stop",
		Usage: Usage{
			UncachedInputTokens: uint64(len(lastUser)/4 + 8),
			OutputTokens:        uint64(len(reply)/4 + 4),
		},
	}
}

func filterToolsForVendor(vendor Vendor, mode protocol.WebSearchMode, tools []ToolSpec) []ToolSpec {
	if len(tools) == 0 {
		return nil
	}
	// Preserve all non-search tools even when DeepSeek native search is enabled!
	if vendor == VendorDeepSeek && mode == protocol.WebSearchNative {
		out := make([]ToolSpec, 0, len(tools))
		for _, t := range tools {
			if t.Name == "web_search" {
				continue
			}
			out = append(out, t)
		}
		return out
	}
	return tools
}

func (c *Client) streamOpenAICompletions(ctx context.Context, vendor Vendor, req StreamRequest) (StreamResponse, error) {
	base := strings.TrimRight(strings.TrimSpace(req.Provider.BaseURL), "/")
	endpoint := base
	if !strings.HasSuffix(endpoint, "/chat/completions") {
		if strings.HasSuffix(endpoint, "/v1") || strings.Contains(endpoint, "/v1beta/openai") {
			endpoint += "/chat/completions"
		} else {
			endpoint += "/v1/chat/completions"
		}
	}

	msgs := make([]map[string]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		var content any = m.Content
		if len(m.Images) > 0 {
			parts := make([]map[string]any, 0, len(m.Images)+1)
			parts = append(parts, map[string]any{"type": "text", "text": m.Content})
			for _, img := range m.Images {
				parts = append(parts, map[string]any{
					"type":      "image_url",
					"image_url": map[string]any{"url": "data:" + img.MimeType + ";base64," + img.DataBase64},
				})
			}
			content = parts
		}
		entry := map[string]any{"role": m.Role, "content": content}
		if m.ToolCallID != "" {
			entry["tool_call_id"] = m.ToolCallID
		}
		if m.ReasoningContent != "" && vendor == VendorDeepSeek {
			entry["reasoning_content"] = m.ReasoningContent
		}
		if len(m.ToolCalls) > 0 {
			tcs := make([]map[string]any, 0, len(m.ToolCalls))
			for _, tc := range m.ToolCalls {
				tcs = append(tcs, map[string]any{
					"id":   tc.ID,
					"type": "function",
					"function": map[string]any{
						"name":      tc.Name,
						"arguments": tc.Arguments,
					},
				})
			}
			entry["tool_calls"] = tcs
		}
		msgs = append(msgs, entry)
	}

	payload := map[string]any{
		"model":          req.ModelID,
		"messages":       msgs,
		"stream":         true,
		"stream_options": map[string]any{"include_usage": true},
	}
	if req.MaxTokens > 0 {
		payload["max_tokens"] = req.MaxTokens
	}
	// Vendor-aware thinking effort (fixed reachable VendorQwen branch!)
	if req.ThinkingLevel != protocol.ThinkingOff {
		effort := string(req.ThinkingLevel)
		if effort == "max" || effort == "minimal" {
			effort = "high"
		}
		switch vendor {
		case VendorQwen:
			payload["enable_thinking"] = true
		case VendorDeepSeek:
			if !strings.Contains(strings.ToLower(req.ModelID), "reasoner") {
				payload["reasoning_effort"] = effort
			}
		case VendorOpenAI, VendorGrok:
			payload["reasoning_effort"] = effort
		}
	}

	filteredTools := filterToolsForVendor(vendor, req.WebSearch, req.Tools)
	if len(filteredTools) > 0 {
		tools := make([]map[string]any, 0, len(filteredTools))
		for _, t := range filteredTools {
			params := t.Parameters
			if params == nil {
				params = map[string]any{"type": "object", "properties": map[string]any{}, "required": []string{}}
			}
			tools = append(tools, map[string]any{
				"type": "function",
				"function": map[string]any{
					"name":        t.Name,
					"description": t.Description,
					"parameters":  params,
				},
			})
		}
		payload["tools"] = tools
	}

	bodyBytes, err := json.Marshal(payload)
	if err != nil {
		return StreamResponse{}, err
	}
	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return StreamResponse{}, err
	}
	hreq.Header.Set("Content-Type", "application/json")
	hreq.Header.Set("Accept", "text/event-stream")
	if req.APIKey != "" {
		hreq.Header.Set("Authorization", "Bearer "+req.APIKey)
	}
	resp, err := c.HTTP.Do(hreq)
	if err != nil {
		return StreamResponse{}, err
	}
	reader := newIdleTimeoutReader(resp.Body, c.idleTimeout())
	defer reader.Close()
	if resp.StatusCode >= 400 {
		snip, _ := io.ReadAll(io.LimitReader(reader, 2048))
		return StreamResponse{}, fmt.Errorf("LLM HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snip)))
	}
	return decodeOpenAICompletionsSSE(reader, req.OnTextDelta, req.OnThinkDelta)
}

func decodeOpenAICompletionsSSE(r io.Reader, onText, onThink func(string)) (StreamResponse, error) {
	var (
		out      StreamResponse
		textBuf  strings.Builder
		thinkBuf strings.Builder
		tcMap    = map[int]*ToolCall{}
		loopDet  ReasoningLoopDetector
		argDet   RunawayToolInputDetector
	)
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var chunk struct {
			Error   *struct{ Message string `json:"message"` } `json:"error"`
			Choices []struct {
				Delta struct {
					Content          *string `json:"content"`
					ReasoningContent *string `json:"reasoning_content"`
					Reasoning        *string `json:"reasoning"`
					ToolCalls        []struct {
						Index    int    `json:"index"`
						ID       string `json:"id"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
			Usage *struct {
				PromptTokens           uint64 `json:"prompt_tokens"`
				CompletionTokens       uint64 `json:"completion_tokens"`
				PromptCacheHitTokens   uint64 `json:"prompt_cache_hit_tokens"`
				PromptCacheWriteTokens uint64 `json:"prompt_cache_write_tokens"`
				PromptTokensDetails    *struct {
					CachedTokens     uint64 `json:"cached_tokens"`
					CacheWriteTokens uint64 `json:"cache_write_tokens"`
				} `json:"prompt_tokens_details"`
			} `json:"usage"`
		}
		if err := json.Unmarshal([]byte(data), &chunk); err != nil {
			continue
		}
		if chunk.Error != nil && chunk.Error.Message != "" {
			return out, fmt.Errorf("stream error: %s", chunk.Error.Message)
		}
		for _, ch := range chunk.Choices {
			rDelta := ""
			if ch.Delta.ReasoningContent != nil && *ch.Delta.ReasoningContent != "" {
				rDelta = *ch.Delta.ReasoningContent
			} else if ch.Delta.Reasoning != nil && *ch.Delta.Reasoning != "" {
				rDelta = *ch.Delta.Reasoning
			}
			if rDelta != "" {
				thinkBuf.WriteString(rDelta)
				if onThink != nil {
					onThink(rDelta)
				}
				if err := loopDet.Push(rDelta); err != nil {
					out.Text = textBuf.String()
					out.Thinking = thinkBuf.String()
					out.FinishReason = "reasoning_loop"
					return out, err
				}
			}
			if ch.Delta.Content != nil && *ch.Delta.Content != "" {
				textBuf.WriteString(*ch.Delta.Content)
				if onText != nil {
					onText(*ch.Delta.Content)
				}
			}
			for _, tc := range ch.Delta.ToolCalls {
				cur, ok := tcMap[tc.Index]
				if !ok {
					cur = &ToolCall{}
					tcMap[tc.Index] = cur
				}
				if tc.ID != "" {
					cur.ID = tc.ID
				}
				if tc.Function.Name != "" {
					cur.Name += tc.Function.Name
				}
				if tc.Function.Arguments != "" {
					if err := argDet.Add(tc.Index, len(tc.Function.Arguments)); err != nil {
						out.Text = textBuf.String()
						out.Thinking = thinkBuf.String()
						out.FinishReason = "runaway_tool_input"
						return out, err
					}
					cur.Arguments += tc.Function.Arguments
				}
			}
			if ch.FinishReason != nil && *ch.FinishReason != "" {
				out.FinishReason = *ch.FinishReason
			}
		}
		if chunk.Usage != nil {
			cr := chunk.Usage.PromptCacheHitTokens
			cw := chunk.Usage.PromptCacheWriteTokens
			if chunk.Usage.PromptTokensDetails != nil {
				if cr == 0 {
					cr = chunk.Usage.PromptTokensDetails.CachedTokens
				}
				if cw == 0 {
					cw = chunk.Usage.PromptTokensDetails.CacheWriteTokens
				}
			}
			uncached := chunk.Usage.PromptTokens
			if uncached >= cr+cw {
				uncached -= cr + cw
			} else {
				uncached = 0
			}
			out.Usage = Usage{
				UncachedInputTokens: uncached,
				OutputTokens:        chunk.Usage.CompletionTokens,
				CacheReadTokens:     cr,
				CacheWriteTokens:    cw,
			}
		}
	}
	if err := sc.Err(); err != nil {
		out.Text = textBuf.String()
		out.Thinking = thinkBuf.String()
		return out, err
	}
	out.Text = textBuf.String()
	out.Thinking = thinkBuf.String()
	if len(tcMap) > 0 {
		idxs := make([]int, 0, len(tcMap))
		for k := range tcMap {
			idxs = append(idxs, k)
		}
		sort.Ints(idxs)
		for _, k := range idxs {
			out.ToolCalls = append(out.ToolCalls, *tcMap[k])
		}
	}
	return out, nil
}

func (c *Client) streamOpenAIResponses(ctx context.Context, req StreamRequest) (StreamResponse, error) {
	base := strings.TrimRight(strings.TrimSpace(req.Provider.BaseURL), "/")
	endpoint := base
	if !strings.HasSuffix(endpoint, "/responses") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/responses"
		} else {
			endpoint += "/v1/responses"
		}
	}
	input := make([]map[string]any, 0, len(req.Messages))
	for _, m := range req.Messages {
		switch m.Role {
		case "tool":
			input = append(input, map[string]any{
				"type":    "function_call_output",
				"call_id": m.ToolCallID,
				"output":  m.Content,
			})
		case "assistant":
			if m.Content != "" {
				input = append(input, map[string]any{"role": "assistant", "content": m.Content})
			}
			for _, tc := range m.ToolCalls {
				input = append(input, map[string]any{
					"type":      "function_call",
					"call_id":   tc.ID,
					"name":      tc.Name,
					"arguments": tc.Arguments,
				})
			}
		default:
			var content any = m.Content
			if len(m.Images) > 0 {
				parts := make([]map[string]any, 0, len(m.Images)+1)
				parts = append(parts, map[string]any{"type": "input_text", "text": m.Content})
				for _, img := range m.Images {
					parts = append(parts, map[string]any{
						"type":      "input_image",
						"image_url": "data:" + img.MimeType + ";base64," + img.DataBase64,
					})
				}
				content = parts
			}
			input = append(input, map[string]any{"role": m.Role, "content": content})
		}
	}
	payload := map[string]any{"model": req.ModelID, "input": input, "stream": true}
	if req.MaxTokens > 0 {
		payload["max_output_tokens"] = req.MaxTokens
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for _, t := range req.Tools {
			params := t.Parameters
			if params == nil {
				params = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			tools = append(tools, map[string]any{
				"type":        "function",
				"name":        t.Name,
				"description": t.Description,
				"parameters":  params,
			})
		}
		payload["tools"] = tools
	}
	body, _ := json.Marshal(payload)
	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return StreamResponse{}, err
	}
	hreq.Header.Set("Content-Type", "application/json")
	hreq.Header.Set("Accept", "text/event-stream")
	if req.APIKey != "" {
		hreq.Header.Set("Authorization", "Bearer "+req.APIKey)
	}
	resp, err := c.HTTP.Do(hreq)
	if err != nil {
		return StreamResponse{}, err
	}
	reader := newIdleTimeoutReader(resp.Body, c.idleTimeout())
	defer reader.Close()
	if resp.StatusCode >= 400 {
		snip, _ := io.ReadAll(io.LimitReader(reader, 2048))
		return StreamResponse{}, fmt.Errorf("Responses HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snip)))
	}
	var out StreamResponse
	var tb strings.Builder
	var argDet RunawayToolInputDetector
	tcByItem := map[string]*ToolCall{}
	var tcOrder []string
	sc := bufio.NewScanner(reader)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" || data == "[DONE]" {
			continue
		}
		var ev map[string]any
		if json.Unmarshal([]byte(data), &ev) != nil {
			continue
		}
		tp, _ := ev["type"].(string)
		switch tp {
		case "response.output_text.delta":
			if d, ok := ev["delta"].(string); ok && d != "" {
				tb.WriteString(d)
				if req.OnTextDelta != nil {
					req.OnTextDelta(d)
				}
			}
		case "response.output_item.added":
			if item, ok := ev["item"].(map[string]any); ok && item["type"] == "function_call" {
				itemID, _ := item["id"].(string)
				callID, _ := item["call_id"].(string)
				name, _ := item["name"].(string)
				if itemID == "" {
					itemID = callID
				}
				tcByItem[itemID] = &ToolCall{ID: callID, Name: name}
				tcOrder = append(tcOrder, itemID)
			}
		case "response.function_call_arguments.delta":
			itemID, _ := ev["item_id"].(string)
			d, _ := ev["delta"].(string)
			if tc, ok := tcByItem[itemID]; ok && d != "" {
				if err := argDet.Add(0, len(d)); err != nil {
					out.Text = tb.String()
					out.FinishReason = "runaway_tool_input"
					return out, err
				}
				tc.Arguments += d
			}
		case "response.completed", "response.incomplete":
			out.FinishReason = "stop"
			if tp == "response.incomplete" {
				out.FinishReason = "length"
			}
			if rObj, ok := ev["response"].(map[string]any); ok {
				if uObj, ok := rObj["usage"].(map[string]any); ok {
					inTok := uint64(asFloat(uObj["input_tokens"]))
					outTok := uint64(asFloat(uObj["output_tokens"]))
					var cr, cw uint64
					if det, ok := uObj["input_tokens_details"].(map[string]any); ok {
						cr = uint64(asFloat(det["cached_tokens"]))
						cw = uint64(asFloat(det["cache_write_tokens"]))
					}
					if inTok >= cr+cw {
						inTok -= cr + cw
					} else {
						inTok = 0
					}
					out.Usage = Usage{UncachedInputTokens: inTok, OutputTokens: outTok, CacheReadTokens: cr, CacheWriteTokens: cw}
				}
			}
		}
	}
	out.Text = tb.String()
	for _, k := range tcOrder {
		if tc := tcByItem[k]; tc != nil {
			out.ToolCalls = append(out.ToolCalls, *tc)
		}
	}
	return out, sc.Err()
}

func (c *Client) streamAnthropic(ctx context.Context, req StreamRequest) (StreamResponse, error) {
	base := strings.TrimRight(strings.TrimSpace(req.Provider.BaseURL), "/")
	endpoint := base
	if !strings.HasSuffix(endpoint, "/v1/messages") {
		if strings.HasSuffix(endpoint, "/v1") {
			endpoint += "/messages"
		} else {
			endpoint += "/v1/messages"
		}
	}
	var sysBlocks []map[string]any
	var msgs []map[string]any
	for _, m := range req.Messages {
		if m.Role == "system" {
			sysBlocks = append(sysBlocks, map[string]any{
				"type":          "text",
				"text":          m.Content,
				"cache_control": map[string]any{"type": "ephemeral"},
			})
			continue
		}
		if m.Role == "tool" {
			msgs = append(msgs, map[string]any{
				"role": "user",
				"content": []map[string]any{{
					"type":        "tool_result",
					"tool_use_id": m.ToolCallID,
					"content":     m.Content,
				}},
			})
			continue
		}
		if m.Role == "assistant" && len(m.ToolCalls) > 0 {
			blocks := make([]map[string]any, 0, len(m.ToolCalls)+1)
			if m.Content != "" {
				blocks = append(blocks, map[string]any{"type": "text", "text": m.Content})
			}
			for _, tc := range m.ToolCalls {
				var inp map[string]any
				if err := json.Unmarshal([]byte(tc.Arguments), &inp); err != nil || inp == nil {
					inp = map[string]any{}
				}
				blocks = append(blocks, map[string]any{
					"type":  "tool_use",
					"id":    tc.ID,
					"name":  tc.Name,
					"input": inp,
				})
			}
			msgs = append(msgs, map[string]any{"role": "assistant", "content": blocks})
			continue
		}
		var content any = m.Content
		if len(m.Images) > 0 {
			parts := make([]map[string]any, 0, len(m.Images)+1)
			parts = append(parts, map[string]any{"type": "text", "text": m.Content})
			for _, img := range m.Images {
				parts = append(parts, map[string]any{
					"type": "image",
					"source": map[string]any{
						"type":       "base64",
						"media_type": img.MimeType,
						"data":       img.DataBase64,
					},
				})
			}
			content = parts
		}
		msgs = append(msgs, map[string]any{"role": m.Role, "content": content})
	}
	maxTok := req.MaxTokens
	if maxTok <= 0 {
		maxTok = 4096
	}
	payload := map[string]any{
		"model":      req.ModelID,
		"max_tokens": maxTok,
		"messages":   msgs,
		"stream":     true,
	}
	if len(sysBlocks) > 0 {
		payload["system"] = sysBlocks
	}
	if len(req.Tools) > 0 {
		tools := make([]map[string]any, 0, len(req.Tools))
		for i, t := range req.Tools {
			params := t.Parameters
			if params == nil {
				params = map[string]any{"type": "object", "properties": map[string]any{}}
			}
			entry := map[string]any{
				"name":         t.Name,
				"description":  t.Description,
				"input_schema": params,
			}
			if i == len(req.Tools)-1 {
				entry["cache_control"] = map[string]any{"type": "ephemeral"}
			}
			tools = append(tools, entry)
		}
		payload["tools"] = tools
	}
	body, _ := json.Marshal(payload)
	hreq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return StreamResponse{}, err
	}
	hreq.Header.Set("Content-Type", "application/json")
	hreq.Header.Set("Accept", "text/event-stream")
	hreq.Header.Set("x-api-key", req.APIKey)
	hreq.Header.Set("anthropic-version", "2023-06-01")
	resp, err := c.HTTP.Do(hreq)
	if err != nil {
		return StreamResponse{}, err
	}
	reader := newIdleTimeoutReader(resp.Body, c.idleTimeout())
	defer reader.Close()
	if resp.StatusCode >= 400 {
		snip, _ := io.ReadAll(io.LimitReader(reader, 2048))
		return StreamResponse{}, fmt.Errorf("Anthropic HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(snip)))
	}
	var out StreamResponse
	var tb, thb strings.Builder
	var loopDet ReasoningLoopDetector
	var argDet RunawayToolInputDetector
	tcByIdx := map[int]*ToolCall{}
	sc := bufio.NewScanner(reader)
	sc.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for sc.Scan() {
		line := sc.Text()
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if data == "" {
			continue
		}
		var ev map[string]any
		if json.Unmarshal([]byte(data), &ev) != nil {
			continue
		}
		switch ev["type"] {
		case "message_start":
			if msg, ok := ev["message"].(map[string]any); ok {
				if u, ok := msg["usage"].(map[string]any); ok {
					out.Usage.UncachedInputTokens = uint64(asFloat(u["input_tokens"]))
					out.Usage.CacheReadTokens = uint64(asFloat(u["cache_read_input_tokens"]))
					out.Usage.CacheWriteTokens = uint64(asFloat(u["cache_creation_input_tokens"]))
				}
			}
		case "content_block_start":
			idx := int(asFloat(ev["index"]))
			if cb, ok := ev["content_block"].(map[string]any); ok && cb["type"] == "tool_use" {
				id, _ := cb["id"].(string)
				name, _ := cb["name"].(string)
				tcByIdx[idx] = &ToolCall{ID: id, Name: name}
			}
		case "content_block_delta":
			idx := int(asFloat(ev["index"]))
			if d, ok := ev["delta"].(map[string]any); ok {
				switch d["type"] {
				case "text_delta":
					if s, ok := d["text"].(string); ok {
						tb.WriteString(s)
						if req.OnTextDelta != nil {
							req.OnTextDelta(s)
						}
					}
				case "thinking_delta":
					if s, ok := d["thinking"].(string); ok {
						thb.WriteString(s)
						if req.OnThinkDelta != nil {
							req.OnThinkDelta(s)
						}
						if err := loopDet.Push(s); err != nil {
							out.Text = tb.String()
							out.Thinking = thb.String()
							out.FinishReason = "reasoning_loop"
							return out, err
						}
					}
				case "input_json_delta":
					if s, ok := d["partial_json"].(string); ok && s != "" {
						if err := argDet.Add(idx, len(s)); err != nil {
							out.Text = tb.String()
							out.Thinking = thb.String()
							out.FinishReason = "runaway_tool_input"
							return out, err
						}
						if tc := tcByIdx[idx]; tc != nil {
							tc.Arguments += s
						}
					}
				}
			}
		case "message_delta":
			if u, ok := ev["usage"].(map[string]any); ok {
				out.Usage.OutputTokens = uint64(asFloat(u["output_tokens"]))
				if cw := uint64(asFloat(u["cache_creation_input_tokens"])); cw > 0 {
					out.Usage.CacheWriteTokens = cw
				}
				if cr := uint64(asFloat(u["cache_read_input_tokens"])); cr > 0 {
					out.Usage.CacheReadTokens = cr
				}
			}
			if d, ok := ev["delta"].(map[string]any); ok {
				if sr, ok := d["stop_reason"].(string); ok && sr != "" {
					if sr == "max_tokens" {
						out.FinishReason = "length"
					} else {
						out.FinishReason = sr
					}
				}
			}
			if out.FinishReason == "" {
				out.FinishReason = "stop"
			}
		}
	}
	out.Text = tb.String()
	out.Thinking = thb.String()
	if len(tcByIdx) > 0 {
		idxs := make([]int, 0, len(tcByIdx))
		for k := range tcByIdx {
			idxs = append(idxs, k)
		}
		sort.Ints(idxs)
		for _, k := range idxs {
			out.ToolCalls = append(out.ToolCalls, *tcByIdx[k])
		}
	}
	return out, sc.Err()
}

func (c *Client) DiscoverModels(ctx context.Context, api, baseURL, apiKey string) map[string]any {
	base := strings.TrimRight(strings.TrimSpace(baseURL), "/")
	if !(strings.HasPrefix(base, "http://") || strings.HasPrefix(base, "https://")) {
		return map[string]any{"ok": false, "status": 400, "models": []any{}, "error": "请输入有效的 Base URL"}
	}
	if strings.TrimSpace(apiKey) == "" {
		return map[string]any{"ok": false, "status": 401, "models": []any{}, "error": "请先输入 API Key"}
	}
	root := base
	for _, sfx := range []string{"/chat/completions", "/responses", "/messages", "/models"} {
		root = strings.TrimSuffix(root, sfx)
	}
	root = strings.TrimRight(root, "/")
	primary := root + "/v1/models"
	if strings.HasSuffix(strings.ToLower(root), "/v1") || strings.Contains(strings.ToLower(root), "/v1beta/openai") {
		primary = root + "/models"
	}
	cands := []string{primary}
	if alt := root + "/models"; alt != primary {
		cands = append(cands, alt)
	}
	isAnthropic := strings.Contains(strings.ToLower(api), "anthropic")
	start := time.Now()
	var resp *http.Response
	var lastErr error
	for i, u := range cands {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
		if err != nil {
			lastErr = err
			continue
		}
		if isAnthropic {
			req.Header.Set("x-api-key", apiKey)
			req.Header.Set("anthropic-version", "2023-06-01")
		} else {
			req.Header.Set("Authorization", "Bearer "+apiKey)
		}
		r, err := c.HTTP.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		if i+1 < len(cands) && (r.StatusCode == 404 || r.StatusCode == 405) {
			_ = r.Body.Close()
			continue
		}
		resp = r
		break
	}
	latency := time.Since(start).Milliseconds()
	if resp == nil {
		msg := "无法连接模型列表接口"
		if lastErr != nil {
			msg = msg + ": " + lastErr.Error()
		}
		return map[string]any{"ok": false, "latencyMs": latency, "models": []any{}, "error": msg}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024))
	ct := strings.ToLower(resp.Header.Get("Content-Type"))
	trimmed := strings.ToLower(strings.TrimSpace(string(body)))
	if resp.StatusCode >= 400 {
		return map[string]any{"ok": false, "status": resp.StatusCode, "latencyMs": latency, "models": []any{}, "error": fmt.Sprintf("拉取失败 (HTTP %d)", resp.StatusCode)}
	}
	if strings.Contains(ct, "text/html") || strings.HasPrefix(trimmed, "<!doctype html") || strings.HasPrefix(trimmed, "<html") {
		return map[string]any{"ok": false, "status": resp.StatusCode, "latencyMs": latency, "models": []any{}, "error": "接口返回了网页而非模型列表 JSON"}
	}
	var parsed map[string]any
	if err := json.Unmarshal(body, &parsed); err != nil {
		return map[string]any{"ok": false, "status": resp.StatusCode, "latencyMs": latency, "models": []any{}, "error": "响应不是有效 JSON"}
	}
	var rawItems []any
	if arr, ok := parsed["data"].([]any); ok {
		rawItems = arr
	} else if arr, ok := parsed["models"].([]any); ok {
		rawItems = arr
	}
	models := make([]protocol.ModelOption, 0, len(rawItems))
	seen := map[string]bool{}
	for _, it := range rawItems {
		m, ok := it.(map[string]any)
		if !ok {
			continue
		}
		id, _ := m["id"].(string)
		id = strings.TrimPrefix(strings.TrimSpace(id), "models/")
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		lbl, _ := m["display_name"].(string)
		if lbl == "" {
			lbl, _ = m["name"].(string)
		}
		if lbl == "" {
			lbl = id
		}
		models = append(models, protocol.ModelOption{ID: id, Label: lbl, ContextWindow: 128000, SupportsVision: true})
	}
	if len(models) == 0 {
		return map[string]any{"ok": false, "status": resp.StatusCode, "latencyMs": latency, "models": []any{}, "error": "未返回可用模型"}
	}
	return map[string]any{"ok": true, "status": resp.StatusCode, "latencyMs": latency, "models": models}
}

func (c *Client) TestProvider(ctx context.Context, prov protocol.ModelProviderConfig, apiKey string) map[string]any {
	if strings.EqualFold(prov.API, "faux") || strings.TrimSpace(prov.API) == "" {
		return map[string]any{"ok": true, "providerId": prov.ID, "latencyMs": 1, "message": "Faux local provider ready"}
	}
	if strings.TrimSpace(prov.BaseURL) == "" || strings.TrimSpace(apiKey) == "" {
		return map[string]any{"ok": false, "providerId": prov.ID, "status": 401, "latencyMs": 0, "error": "missing baseUrl or API key"}
	}
	res := c.DiscoverModels(ctx, prov.API, prov.BaseURL, apiKey)
	res["providerId"] = prov.ID
	if ok, _ := res["ok"].(bool); ok {
		res["message"] = "ok"
	}
	return res
}

func asFloat(v any) float64 {
	if f, ok := v.(float64); ok {
		return f
	}
	return 0
}
