package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/memory"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

type scriptedStep struct {
	httpStatus int
	httpBody   string
	text       string
	reasoning  string
	toolCalls  []llm.ToolCall
	finish     string
	usage      llm.Usage
	delay      time.Duration
}

type capturedReq struct {
	Body     string
	Messages []map[string]any
	Tools    []map[string]any
}

type scriptedLLMServer struct {
	srv      *httptest.Server
	mu       sync.Mutex
	handler  func(callIdx int, req capturedReq) scriptedStep
	reqs     []capturedReq
	callSeq  atomic.Int64
	inFlight atomic.Int64
	maxConc  atomic.Int64
}

func newScriptedLLMServer(fn func(callIdx int, req capturedReq) scriptedStep) *scriptedLLMServer {
	s := &scriptedLLMServer{handler: fn}
	s.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := s.inFlight.Add(1)
		for {
			prev := s.maxConc.Load()
			if cur <= prev || s.maxConc.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer s.inFlight.Add(-1)

		raw, _ := io.ReadAll(r.Body)
		var parsed struct {
			Messages []map[string]any `json:"messages"`
			Tools    []map[string]any `json:"tools"`
		}
		_ = json.Unmarshal(raw, &parsed)
		creq := capturedReq{Body: string(raw), Messages: parsed.Messages, Tools: parsed.Tools}
		idx := int(s.callSeq.Add(1) - 1)
		s.mu.Lock()
		s.reqs = append(s.reqs, creq)
		s.mu.Unlock()

		step := s.handler(idx, creq)
		if step.delay > 0 {
			select {
			case <-time.After(step.delay):
			case <-r.Context().Done():
				return
			}
		}
		if step.httpStatus >= 400 {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(step.httpStatus)
			_, _ = w.Write([]byte(step.httpBody))
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		flusher, _ := w.(http.Flusher)

		writeChunk := func(obj map[string]any) {
			b, _ := json.Marshal(obj)
			_, _ = fmt.Fprintf(w, "data: %s\n\n", b)
			if flusher != nil {
				flusher.Flush()
			}
		}

		if step.reasoning != "" {
			writeChunk(map[string]any{
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{"reasoning_content": step.reasoning},
				}},
			})
		}
		if step.text != "" {
			writeChunk(map[string]any{
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{"content": step.text},
				}},
			})
		}
		for i, tc := range step.toolCalls {
			writeChunk(map[string]any{
				"choices": []map[string]any{{
					"index": 0,
					"delta": map[string]any{
						"tool_calls": []map[string]any{{
							"index": i,
							"id":    tc.ID,
							"type":  "function",
							"function": map[string]any{
								"name":      tc.Name,
								"arguments": tc.Arguments,
							},
						}},
					},
				}},
			})
		}
		finish := step.finish
		if finish == "" {
			if len(step.toolCalls) > 0 {
				finish = "tool_calls"
			} else {
				finish = "stop"
			}
		}
		writeChunk(map[string]any{
			"choices": []map[string]any{{
				"index":         0,
				"delta":         map[string]any{},
				"finish_reason": finish,
			}},
		})
		if step.usage.UncachedInputTokens > 0 || step.usage.OutputTokens > 0 || step.usage.CacheReadTokens > 0 {
			promptTokens := step.usage.UncachedInputTokens + step.usage.CacheReadTokens
			writeChunk(map[string]any{
				"choices": []any{},
				"usage": map[string]any{
					"prompt_tokens":     promptTokens,
					"completion_tokens": step.usage.OutputTokens,
					"prompt_tokens_details": map[string]any{
						"cached_tokens": step.usage.CacheReadTokens,
					},
				},
			})
		}
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if flusher != nil {
			flusher.Flush()
		}
	}))
	return s
}

func (s *scriptedLLMServer) Close() { s.srv.Close() }

func (s *scriptedLLMServer) Requests() []capturedReq {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]capturedReq, len(s.reqs))
	copy(out, s.reqs)
	return out
}

func newMockPool(t testing.TB, baseURL string) (*store.Pool, *store.Tenant) {
	t.Helper()
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("mock-agent-test-master-key-32b!!"), "vault")
	provs := []protocol.ModelProviderConfig{{
		ID:      "mock",
		Name:    "Mock OpenAI",
		API:     "openai",
		BaseURL: baseURL + "/v1",
		HasKey:  true,
		Enabled: true,
		Models:  []protocol.ModelOption{{ID: "mock-1", Label: "Mock 1", ContextWindow: 128000}},
	}}
	keys := map[string]string{"mock": "sk-mock-offline"}
	routing := protocol.ModelRoutingConfig{
		Primary:   protocol.ModelRef{ProviderID: "mock", ModelID: "mock-1"},
		WebSearch: protocol.WebSearchAuto,
	}.Normalized()
	pool, err := store.NewPool(protocol.ServerModeLocal, dir, key, provs, keys, routing)
	if err != nil {
		t.Fatal(err)
	}
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		pool.CloseAll()
		t.Fatal(err)
	}
	return pool, tn
}

func waitForTaskDone(t *testing.T, eng *Engine, tn *store.Tenant, taskID string, timeout time.Duration) protocol.TaskSummary {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if !eng.WaitTask(ctx, taskID) {
		t.Fatalf("timed out waiting for task %s", taskID)
	}
	tasks, err := ListTasks(tn)
	if err != nil {
		t.Fatal(err)
	}
	for _, tk := range tasks {
		if tk.TaskID == taskID {
			return tk
		}
	}
	t.Fatalf("task %s not found in DB", taskID)
	return protocol.TaskSummary{}
}

func TestDurableCrashRecoveryAndCallMemoExactlyOnce(t *testing.T) {
	var extraRuns atomic.Int64
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		if callIdx == 0 {
			return scriptedStep{
				toolCalls: []llm.ToolCall{{ID: "call_once", Name: "custom_side_effect", Arguments: `{"x":1}`}},
			}
		}
		return scriptedStep{text: "completed from memo"}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	// 1) Crash recovery: seed a running task + intent_committed unsafe_external call_memo
	thr := store.MainThreadID
	now := store.NowMs()
	if err := SaveTask(tn, thr, protocol.TaskSummary{
		TaskID: "task_crash", Title: "发送邮件", State: protocol.TaskRunning, StepLabel: "shell", UpdatedAt: now, ThreadID: &thr,
	}); err != nil {
		t.Fatal(err)
	}
	if err := CommitCallIntent(tn.DB, "task_crash", "call_ext_1", "shell", "abcd1234", SafetyUnsafeExternal); err != nil {
		t.Fatal(err)
	}
	_ = SaveMessage(tn, protocol.ChatMessage{
		ID: "msg_crash_stream", Role: protocol.RoleMsgAssistant, Status: protocol.StatusStreaming, CreatedAt: now,
		Blocks: []protocol.MessageBlock{}, TaskID: strPtr("task_crash"), ThreadID: &thr,
	})
	recovered, err := eng.RecoverTenant(context.Background(), tn)
	if err != nil || recovered != 1 {
		t.Fatalf("expected 1 recovered task, got %d err=%v", recovered, err)
	}
	tasks, _ := ListTasks(tn)
	var crashed protocol.TaskSummary
	for _, tk := range tasks {
		if tk.TaskID == "task_crash" {
			crashed = tk
		}
	}
	if crashed.State != protocol.TaskWaitingDecision || crashed.StepLabel != "needs_review" {
		t.Fatalf("expected waiting_decision/needs_review, got %+v", crashed)
	}
	decs, _ := ListDecisions(tn)
	if len(decs) != 1 || decs[0].Kind != protocol.DecisionNeedsReview || decs[0].Status != protocol.DecisionPending {
		t.Fatalf("expected 1 pending needs_review decision, got %+v", decs)
	}
	msgs, _ := ListMessages(tn, thr, 10)
	if len(msgs) != 1 || msgs[0].Status != protocol.StatusStopped {
		t.Fatalf("expected crashed streaming message reconciled to stopped, got %+v", msgs)
	}

	// 2) Completed CallMemo replays cached result without re-executing tool
	eng.RunExtraTool = func(_ context.Context, _ *store.Tenant, name, _ string) (string, error) {
		if name == "custom_side_effect" {
			extraRuns.Add(1)
		}
		return "live-exec", nil
	}
	_ = SaveTask(tn, thr, protocol.TaskSummary{
		TaskID: "task_replay", Title: "回放任务", State: protocol.TaskRunning, StepLabel: "thinking", UpdatedAt: now, ThreadID: &thr,
	})
	if err := CommitCallIntent(tn.DB, "task_replay", "call_once", "custom_side_effect", "h1", SafetyUnsafeExternal); err != nil {
		t.Fatal(err)
	}
	if err := CommitCallResult(tn.DB, "task_replay", "call_once", "cached-memo-result", nil, nil); err != nil {
		t.Fatal(err)
	}
	eng.registerTaskWait("task_replay")
	eng.runTurn(context.Background(), tn, "", "", thr, protocol.TaskSummary{
		TaskID: "task_replay", Title: "回放任务", State: protocol.TaskRunning, StepLabel: "thinking", UpdatedAt: now, ThreadID: &thr,
	}, "replay", "")
	if extraRuns.Load() != 0 {
		t.Fatalf("expected completed call_memo to suppress re-execution, got %d runs", extraRuns.Load())
	}
	entries, _ := ListTurnEntriesSince(tn.DB, thr, 0)
	foundCached := false
	for _, en := range entries {
		if en.Role == "tool" && en.ToolCallID == "call_once" && en.Content == "cached-memo-result" {
			foundCached = true
		}
	}
	if !foundCached {
		t.Fatalf("expected cached-memo-result in turn_entries, got %+v", entries)
	}
}

func TestKVCacheBytePrefixStability_AndOver24Messages(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		return scriptedStep{
			text:  fmt.Sprintf("reply-%d", callIdx+1),
			usage: llm.Usage{UncachedInputTokens: 100, OutputTokens: 10, CacheReadTokens: 80},
		}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	smallPath := filepath.Join(tn.UploadsDir, "up_small")
	_ = os.WriteFile(smallPath, []byte("small attachment text"), 0o644)
	bigPath := filepath.Join(tn.UploadsDir, "up_big")
	_ = os.WriteFile(bigPath, []byte(strings.Repeat("B", 20*1024)), 0o644)

	for i := 1; i <= 15; i++ {
		if i == 5 {
			name := "新助手"
			_, _ = tn.UpdateProfile(protocol.UpdateProfileRequest{AssistantName: &name})
		}
		if i == 8 {
			_, _ = memory.WriteDoc(tn.DB, "USER.md", "偏好中文简洁回复。", store.NowMs())
			tn.MemoryRev.Add(1)
		}
		if i == 11 {
			_ = store.SetMetaJSON(tn.DB, store.MetaDisabledSkills, []string{"documents"})
			tn.SkillRev.Add(1)
		}
		var atts []protocol.ChatAttachmentRef
		if i == 2 {
			atts = []protocol.ChatAttachmentRef{{ID: "up_small", Name: "small.txt", Mime: "text/plain", Size: 21}}
		}
		if i == 6 {
			atts = []protocol.ChatAttachmentRef{{ID: "up_big", Name: "big.log", Mime: "text/plain", Size: 20 * 1024}}
		}
		resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{
			Text:        fmt.Sprintf("turn-%02d", i),
			Attachments: atts,
		}, "")
		if err != nil {
			t.Fatalf("turn %d send error: %v", i, err)
		}
		tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
		if tk.State != protocol.TaskDone {
			t.Fatalf("turn %d expected done, got %+v", i, tk)
		}
	}

	reqs := srv.Requests()
	if len(reqs) != 15 {
		t.Fatalf("expected 15 LLM requests, got %d", len(reqs))
	}
	// Every request keeps byte-identical static system prompt at messages[0]
	for i, req := range reqs {
		if len(req.Messages) == 0 {
			t.Fatalf("req %d empty messages", i)
		}
		sys, _ := req.Messages[0]["content"].(string)
		if sys != StaticSystemPrompt {
			t.Fatalf("req %d messages[0] drifted from StaticSystemPrompt", i)
		}
	}
	// Earlier frozen turns (before latest user turn, where <system-reminder> attaches) stay byte-identical
	for i := 1; i < len(reqs); i++ {
		prev := reqs[i-1].Messages
		cur := reqs[i].Messages
		// Check all messages strictly before prev's last user message
		prevLastUser := -1
		for j := len(prev) - 1; j >= 0; j-- {
			if prev[j]["role"] == "user" {
				prevLastUser = j
				break
			}
		}
		for j := 0; j < prevLastUser; j++ {
			if prev[j]["role"] != cur[j]["role"] || prev[j]["content"] != cur[j]["content"] {
				t.Fatalf("KV prefix drift at turn %d msg %d: prev=%v cur=%v", i+1, j, prev[j], cur[j])
			}
		}
	}

	// Over 24 messages (30 total = 15 user + 15 assistant): ListMessages(24) returns latest 24 ascending
	msgs, err := ListMessages(tn, store.MainThreadID, 24)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 24 {
		t.Fatalf("expected 24 messages, got %d", len(msgs))
	}
	for i := 1; i < len(msgs); i++ {
		if msgs[i].CreatedAt < msgs[i-1].CreatedAt {
			t.Fatalf("messages not ascending at %d: %d < %d", i, msgs[i].CreatedAt, msgs[i-1].CreatedAt)
		}
	}
	firstTxt := msgs[0].Blocks[0].Markdown
	lastTxt := msgs[len(msgs)-1].Blocks[0].Markdown
	if firstTxt != "turn-04" || lastTxt != "reply-15" {
		t.Fatalf("expected latest 24 window [turn-04..reply-15], got [%s..%s]", firstTxt, lastTxt)
	}
}

func TestCompactionToolPairPreservationAndOverflowRecovery(t *testing.T) {
	var overflowCalls atomic.Int64
	srv := newScriptedLLMServer(func(_ int, _ capturedReq) scriptedStep {
		if overflowCalls.Add(1) == 1 {
			return scriptedStep{
				httpStatus: http.StatusBadRequest,
				httpBody:   `{"error":{"message":"context_length_exceeded: prompt is too long","code":"context_length_exceeded"}}`,
			}
		}
		return scriptedStep{text: "recovered after emergency compaction"}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	thr := store.MainThreadID
	if err := tn.UpdateCompaction(protocol.CompactionConfig{AutoCompactPercent: 95, KeepRecentTurns: 4}); err != nil {
		t.Fatal(err)
	}
	now := store.NowMs()
	// Seed 6 visible messages + 8 turn_entries including an atomic assistant(tool_calls)+tool(result) pair right at cut boundary
	for i := 1; i <= 6; i++ {
		_ = SaveMessage(tn, protocol.ChatMessage{
			ID: fmt.Sprintf("m_%d", i), Role: protocol.RoleMsgUser, Status: protocol.StatusComplete,
			CreatedAt: now + int64(i), Blocks: []protocol.MessageBlock{{Type: "text", Markdown: fmt.Sprintf("history-%d", i)}}, ThreadID: &thr,
		})
	}
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "user", Content: "u1"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "assistant", Content: "a1"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "user", Content: "u2"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{
		ThreadID: thr, Role: "assistant", Content: "",
		ToolCalls: []llm.ToolCall{{ID: "tc_pair", Name: "ls", Arguments: `{}`}},
	})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "tool", ToolCallID: "tc_pair", Content: "file1.txt"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "assistant", Content: "a2"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "user", Content: "u3"})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "assistant", Content: "a3"})
	tn.TurnEntryRev.Add(1)

	compacted, err := CompactThreadWithOptions(tn, thr, true, eng.prefixCache)
	if err != nil || compacted <= 0 {
		t.Fatalf("expected compaction > 0, got %d err=%v", compacted, err)
	}
	// Original 6 visible messages MUST never be deleted (+ 1 notice)
	var msgCount int
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM messages WHERE thread_id = ?`, thr).Scan(&msgCount)
	if msgCount < 6 {
		t.Fatalf("non-destructive compaction deleted messages! count=%d", msgCount)
	}
	// Wire context puts L3 summary at messages[1] right after StaticSystemPrompt, and never starts with orphan tool result
	wire, _, _, _ := eng.BuildWireContext(tn, thr, "u3")
	if len(wire) < 4 || wire[0].Content != StaticSystemPrompt || !strings.Contains(wire[1].Content, "早期对话摘要") {
		t.Fatalf("expected L3 summary at messages[1], got %+v", wire[:min(3, len(wire))])
	}
	if wire[2].Role == "tool" {
		t.Fatalf("atomic tool pair split across compaction boundary: wire[2]=%+v", wire[2])
	}
	for i := 2; i < len(wire); i++ {
		if wire[i].Role == "tool" && (i == 2 || len(wire[i-1].ToolCalls) == 0) {
			t.Fatalf("orphan tool message at wire[%d]: %+v", i, wire[i])
		}
	}

	// HTTP 400 context_length_exceeded triggers emergency compact + retry once
	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "trigger overflow"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected task done after overflow recovery, got %+v", tk)
	}
	if overflowCalls.Load() != 2 {
		t.Fatalf("expected exactly 1 emergency retry (2 LLM calls), got %d", overflowCalls.Load())
	}
}

func TestRunawayToolLoopAndDegeneracyCircuitBreaker(t *testing.T) {
	// 1) ReasoningLoopDetector catches repeating block before 16 KiB
	var rd llm.ReasoningLoopDetector
	chunk := strings.Repeat("反复思考同样的步骤。", 4)
	var loopErr error
	for i := 0; i < 20; i++ {
		if err := rd.Push(chunk); err != nil {
			loopErr = err
			break
		}
	}
	if loopErr != llm.ErrReasoningLoop {
		t.Fatalf("expected ErrReasoningLoop, got %v", loopErr)
	}

	// 2) RunawayToolInputDetector aborts > 64 KiB
	var td llm.RunawayToolInputDetector
	if err := td.Add(0, 65*1024); err == nil {
		t.Fatal("expected runaway tool input error above 64 KiB")
	}

	// 3) finish_reason == "length" fails explicitly (never StatusComplete)
	lenSrv := newScriptedLLMServer(func(_ int, _ capturedReq) scriptedStep {
		return scriptedStep{text: "half answer", finish: "length"}
	})
	defer lenSrv.Close()
	pool1, tn1 := newMockPool(t, lenSrv.srv.URL)
	defer pool1.CloseAll()
	eng1 := NewEngine(llm.NewClient(), nil)
	defer eng1.Shutdown(context.Background())
	r1, err := eng1.SendUserMessage(context.Background(), tn1, "", protocol.SendMessageRequest{Text: "long"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk1 := waitForTaskDone(t, eng1, tn1, *r1.TaskID, 5*time.Second)
	if tk1.State != protocol.TaskFailed || tk1.StepLabel != "truncated_length" {
		t.Fatalf("expected failed/truncated_length, got %+v", tk1)
	}

	// 4) Per-call loop guard blocks repeated tool call (without penalizing healthy sibling tool) and forces Tools:nil synthesis
	var sawNoTools atomic.Bool
	var siblingRuns atomic.Int64
	loopSrv := newScriptedLLMServer(func(callIdx int, req capturedReq) scriptedStep {
		if len(req.Tools) == 0 {
			sawNoTools.Store(true)
			return scriptedStep{text: "synthesized final answer"}
		}
		// Repeat bad_tool identically 3 times while calling healthy_tool once
		if callIdx == 0 {
			return scriptedStep{toolCalls: []llm.ToolCall{
				{ID: fmt.Sprintf("b_%d", callIdx), Name: "bad_loop", Arguments: `{"k":"same"}`},
				{ID: "h_1", Name: "healthy_sibling", Arguments: `{"n":1}`},
			}}
		}
		return scriptedStep{toolCalls: []llm.ToolCall{
			{ID: fmt.Sprintf("b_%d", callIdx), Name: "bad_loop", Arguments: `{"k":"same"}`},
		}}
	})
	defer loopSrv.Close()
	pool2, tn2 := newMockPool(t, loopSrv.srv.URL)
	defer pool2.CloseAll()
	eng2 := NewEngine(llm.NewClient(), nil)
	defer eng2.Shutdown(context.Background())
	eng2.RunExtraTool = func(_ context.Context, _ *store.Tenant, name, _ string) (string, error) {
		if name == "healthy_sibling" {
			siblingRuns.Add(1)
			return "healthy-ok", nil
		}
		return "bad-res", nil
	}
	r2, _ := eng2.SendUserMessage(context.Background(), tn2, "", protocol.SendMessageRequest{Text: "loop test"}, "")
	tk2 := waitForTaskDone(t, eng2, tn2, *r2.TaskID, 5*time.Second)
	if !sawNoTools.Load() || tk2.State != protocol.TaskDone || siblingRuns.Load() != 1 {
		t.Fatalf("expected Tools:nil synthesis and 1 healthy sibling run, got state=%v noTools=%v sibling=%d", tk2.State, sawNoTools.Load(), siblingRuns.Load())
	}

	// 5) 3 consecutive distinct tool errors trigger Tools:nil synthesis
	var errSynth atomic.Bool
	errSrv := newScriptedLLMServer(func(callIdx int, req capturedReq) scriptedStep {
		if len(req.Tools) == 0 {
			errSynth.Store(true)
			return scriptedStep{text: "error synthesis"}
		}
		return scriptedStep{toolCalls: []llm.ToolCall{{ID: fmt.Sprintf("e_%d", callIdx), Name: "always_fail", Arguments: fmt.Sprintf(`{"i":%d}`, callIdx)}}}
	})
	defer errSrv.Close()
	pool3, tn3 := newMockPool(t, errSrv.srv.URL)
	defer pool3.CloseAll()
	eng3 := NewEngine(llm.NewClient(), nil)
	defer eng3.Shutdown(context.Background())
	eng3.RunExtraTool = func(_ context.Context, _ *store.Tenant, _, _ string) (string, error) {
		return "", fmt.Errorf("boom")
	}
	r3, _ := eng3.SendUserMessage(context.Background(), tn3, "", protocol.SendMessageRequest{Text: "err test"}, "")
	tk3 := waitForTaskDone(t, eng3, tn3, *r3.TaskID, 5*time.Second)
	if !errSynth.Load() || tk3.State != protocol.TaskDone {
		t.Fatalf("expected 3-error breaker synthesis, got state=%v synth=%v", tk3.State, errSynth.Load())
	}

	// 6) MaxToolSteps exhaustion ends in TaskFailed (never silently TaskDone)
	maxSrv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		return scriptedStep{toolCalls: []llm.ToolCall{{ID: fmt.Sprintf("m_%d", callIdx), Name: "ok_step", Arguments: fmt.Sprintf(`{"n":%d}`, callIdx)}}}
	})
	defer maxSrv.Close()
	pool4, tn4 := newMockPool(t, maxSrv.srv.URL)
	defer pool4.CloseAll()
	eng4 := NewEngine(llm.NewClient(), nil)
	defer eng4.Shutdown(context.Background())
	eng4.RunExtraTool = func(_ context.Context, _ *store.Tenant, _, _ string) (string, error) {
		return "ok", nil
	}
	r4, _ := eng4.SendUserMessage(context.Background(), tn4, "", protocol.SendMessageRequest{Text: "max steps"}, "")
	tk4 := waitForTaskDone(t, eng4, tn4, *r4.TaskID, 5*time.Second)
	if tk4.State != protocol.TaskFailed || tk4.StepLabel != "max_steps_exceeded" {
		t.Fatalf("expected failed/max_steps_exceeded, got %+v", tk4)
	}
}

func TestSendChatIdempotencyAndConcurrentTurnSerialization(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		return scriptedStep{text: fmt.Sprintf("ok-%d", callIdx), delay: 60 * time.Millisecond}
	})
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	// 1) Idempotency dedupe
	idem := "idem-abc-123"
	r1, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "once only", IdempotencyKey: &idem}, "")
	if err != nil {
		t.Fatal(err)
	}
	r2, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "once only", IdempotencyKey: &idem}, "")
	if err != nil {
		t.Fatal(err)
	}
	if r1.MessageID != r2.MessageID || *r1.TaskID != *r2.TaskID {
		t.Fatalf("idempotency mismatch: r1=%+v r2=%+v", r1, r2)
	}
	waitForTaskDone(t, eng, tn, *r1.TaskID, 5*time.Second)
	if got := srv.callSeq.Load(); got != 1 {
		t.Fatalf("expected 1 LLM call for duplicate idempotency key, got %d", got)
	}

	// 2) Concurrent turns on the same thread serialize (maxConc == 1)
	srv.maxConc.Store(0)
	var wg sync.WaitGroup
	taskIDs := make([]string, 3)
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{
				Text: fmt.Sprintf("concurrent-%d", idx),
			}, "")
			if err != nil {
				t.Errorf("concurrent send %d err=%v", idx, err)
				return
			}
			taskIDs[idx] = *resp.TaskID
		}(i)
	}
	wg.Wait()
	for _, tid := range taskIDs {
		tk := waitForTaskDone(t, eng, tn, tid, 5*time.Second)
		if tk.State != protocol.TaskDone {
			t.Fatalf("expected concurrent task %s done, got %+v", tid, tk)
		}
	}
	if srv.maxConc.Load() != 1 {
		t.Fatalf("expected serialized turns on same thread (maxConc=1), got %d", srv.maxConc.Load())
	}
	eng.mu.Lock()
	leftover := len(eng.runs)
	eng.mu.Unlock()
	if leftover != 0 {
		t.Fatalf("expected runs map cleaned up, got %d entries", leftover)
	}
}

func TestTaintBarrierAndApprovalGate(t *testing.T) {
	runCase := func(name string, strict bool, approve bool, useTaint bool, expectDecision, expectFile bool) {
		t.Run(name, func(t *testing.T) {
			step := 0
			srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
				step = callIdx
				if useTaint && callIdx == 0 {
					return scriptedStep{toolCalls: []llm.ToolCall{{ID: "insp_1", Name: "inspect_document", Arguments: `{"upload_id_or_path":"note.txt"}`}}}
				}
				if (useTaint && callIdx == 1) || (!useTaint && callIdx == 0) {
					return scriptedStep{toolCalls: []llm.ToolCall{{ID: "wr_1", Name: "write", Arguments: `{"path":"out.txt","content":"hello"}`}}}
				}
				return scriptedStep{text: "done"}
			})
			defer srv.Close()
			pool, tn := newMockPool(t, srv.srv.URL)
			defer pool.CloseAll()
			eng := NewEngine(llm.NewClient(), nil)
			defer eng.Shutdown(context.Background())

			_ = os.WriteFile(filepath.Join(tn.Dir, "note.txt"), []byte("external untrusted note"), 0o644)
			pol := tn.GetSandbox()
			if strict {
				pol.ApprovalMode = "strict"
			} else {
				pol.ApprovalMode = "ask_unsafe"
			}
			if err := tn.UpdateSandbox(pol); err != nil {
				t.Fatal(err)
			}

			resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "go"}, "")
			if err != nil {
				t.Fatal(err)
			}
			if expectDecision {
				var decID string
				deadline := time.Now().Add(3 * time.Second)
				for time.Now().Before(deadline) {
					decs, _ := ListDecisions(tn)
					for _, d := range decs {
						if d.Status == protocol.DecisionPending {
							decID = d.DecisionID
							break
						}
					}
					if decID != "" {
						break
					}
					time.Sleep(15 * time.Millisecond)
				}
				if decID == "" {
					t.Fatalf("expected pending approval DecisionCard (step=%d)", step)
				}
				eng.SignalDecision(decID, DecisionResolution{Approved: approve, Label: map[bool]string{true: "approve", false: "reject"}[approve]})
				// Verify visible decision_ref block was persisted in assistant message BEFORE wait completed
				msgs, _ := ListMessages(tn, store.MainThreadID, 20)
				sawDecRef := false
				for _, m := range msgs {
					for _, b := range m.Blocks {
						if b.Type == "decision_ref" && b.DecisionID == decID {
							sawDecRef = true
						}
					}
				}
				if !sawDecRef {
					t.Fatalf("expected decision_ref block matching %s in assistant message, got %+v", decID, msgs)
				}
			}
			waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
			_, statErr := os.Stat(filepath.Join(tn.Dir, "out.txt"))
			if expectFile && statErr != nil {
				t.Fatalf("expected out.txt to be written, statErr=%v", statErr)
			}
			if !expectFile && statErr == nil {
				t.Fatalf("expected out.txt NOT to be written when rejected")
			}
		})
	}

	runCase("taint_approve", false, true, true, true, true)
	runCase("taint_reject", false, false, true, true, false)
	runCase("strict_no_taint_approve", true, true, false, true, true)
}

func TestReadOnlyShellAfterWebSearchNeedsNoApproval(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		if callIdx == 0 {
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "insp_1", Name: "inspect_document", Arguments: `{"upload_id_or_path":"note.txt"}`}}}
		}
		if callIdx == 1 {
			cmd := "echo GOOG=290.16"
			if runtime.GOOS == "windows" {
				cmd = "Write-Output GOOG=290.16"
			}
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "sh_ro", Name: "shell", Arguments: fmt.Sprintf(`{"command":%q}`, cmd)}}}
		}
		return scriptedStep{text: "谷歌当前股价 290.16"}
	})
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	_ = os.WriteFile(filepath.Join(tn.Dir, "note.txt"), []byte("untrusted search snippet"), 0o644)
	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	_ = tn.UpdateSandbox(pol)

	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "查查谷歌今天的股价"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 15*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected read-only shell after taint to complete with 0 approvals, got %+v", tk)
	}
	decs, _ := ListDecisions(tn)
	if len(decs) != 0 {
		t.Fatalf("expected 0 decisions for read-only shell, got %+v", decs)
	}
	if DoesToolModifyFiles("shell", `{"command":"curl -s https://example.com"}`) {
		t.Fatal("read-only curl misclassified as modifying files")
	}
	if DoesToolModifyFiles("run_script", `{"language":"javascript","code":"const x = 1 => x + 1; console.log(x(2));"}`) {
		t.Fatal("JS arrow function misclassified as shell redirection")
	}
	if !DoesToolModifyFiles("shell", `{"command":"echo hi > a.txt"}`) {
		t.Fatal("shell redirection not detected as modifying files")
	}
	if !IsDestructiveCommand("shell", `{"command":"rm -rf /tmp/foo"}`) {
		t.Fatal("rm -rf not detected as destructive")
	}
}

func TestApproveSessionFileWriteOnce(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		switch callIdx {
		case 0:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "insp_s", Name: "inspect_document", Arguments: `{"upload_id_or_path":"note.txt"}`}}}
		case 1:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "wr_s1", Name: "write", Arguments: `{"path":"a.txt","content":"1"}`}}}
		case 2:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "wr_s2", Name: "write", Arguments: `{"path":"b.txt","content":"2"}`}}}
		default:
			return scriptedStep{text: "all written"}
		}
	})
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	_ = os.WriteFile(filepath.Join(tn.Dir, "note.txt"), []byte("untrusted note"), 0o644)
	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	_ = tn.UpdateSandbox(pol)

	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "write two files"}, "")
	if err != nil {
		t.Fatal(err)
	}
	var decID string
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		decs, _ := ListDecisions(tn)
		for _, d := range decs {
			if d.Status == protocol.DecisionPending {
				decID = d.DecisionID
				break
			}
		}
		if decID != "" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if decID == "" {
		t.Fatal("expected 1st write to open approval DecisionCard")
	}
	decs, _ := ListDecisions(tn)
	hasSessionOpt := false
	for _, opt := range decs[0].Options {
		if opt.ID == "approve_session" {
			hasSessionOpt = true
		}
	}
	if !hasSessionOpt {
		t.Fatalf("expected approve_session option on non-destructive file modification card, got %+v", decs[0].Options)
	}
	eng.SignalDecision(decID, DecisionResolution{Approved: true, GrantSession: true, Label: "本会话允许修改文件"})

	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected task done after approve_session, got %+v", tk)
	}
	decsAfter, _ := ListDecisions(tn)
	if len(decsAfter) != 1 {
		t.Fatalf("expected ONLY 1 DecisionCard for 2 writes after approve_session, got %d", len(decsAfter))
	}
	if _, err := os.Stat(filepath.Join(tn.Dir, "a.txt")); err != nil {
		t.Fatalf("expected a.txt written: %v", err)
	}
	if _, err := os.Stat(filepath.Join(tn.Dir, "b.txt")); err != nil {
		t.Fatalf("expected b.txt written: %v", err)
	}
}

func waitForPendingDecision(t *testing.T, tn *store.Tenant, timeout time.Duration) protocol.DecisionCard {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		decs, _ := ListDecisions(tn)
		for _, d := range decs {
			if d.Status == protocol.DecisionPending {
				return d
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for pending DecisionCard")
	return protocol.DecisionCard{}
}

func hasOptionID(d protocol.DecisionCard, optID string) bool {
	for _, opt := range d.Options {
		if opt.ID == optID {
			return true
		}
	}
	return false
}

func resolveDecisionInTest(t *testing.T, eng *Engine, tn *store.Tenant, decID string, res DecisionResolution) {
	t.Helper()
	if _, err := tn.DB.Exec(`UPDATE decisions SET status='resolved', resolution_label=? WHERE decision_id=?`, res.Label, decID); err != nil {
		t.Fatal(err)
	}
	eng.SignalDecision(decID, res)
}

func TestFirstFileWriteAsksOnceThenAllows(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		switch callIdx {
		case 0:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "rd_1", Name: "read", Arguments: `{"path":"seed.txt"}`}}}
		case 1:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "wr_1", Name: "write", Arguments: `{"path":"first.txt","content":"one"}`}}}
		case 2:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "wr_2", Name: "write", Arguments: `{"path":"second.txt","content":"two"}`}}}
		default:
			return scriptedStep{text: "done"}
		}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	// Seed a plain workspace file; NO taint tools invoked in this turn.
	_ = os.WriteFile(filepath.Join(tn.Dir, "seed.txt"), []byte("clean seed"), 0o644)
	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	if err := tn.UpdateSandbox(pol); err != nil {
		t.Fatal(err)
	}

	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "read and write twice"}, "")
	if err != nil {
		t.Fatal(err)
	}
	d := waitForPendingDecision(t, tn, 3*time.Second)
	if d.Title != "请求修改文件" || !hasOptionID(d, "approve_session") {
		t.Fatalf("expected 1st write card with approve_session (no taint), got %+v", d)
	}
	if d.Body != "修改文件「first.txt」" || strings.Contains(d.Body, "参数摘要") || strings.Contains(d.Body, "{") {
		t.Fatalf("expected concise body without raw JSON, got %+v", d)
	}
	eng.SignalDecision(d.DecisionID, DecisionResolution{Approved: true, GrantSession: true, Label: "本次对话允许"})

	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected task done, got %+v", tk)
	}
	decs, _ := ListDecisions(tn)
	if len(decs) != 1 {
		t.Fatalf("expected ONLY 1 DecisionCard for read + 2 writes after approve_session, got %d", len(decs))
	}
	for _, fn := range []string{"first.txt", "second.txt"} {
		if _, err := os.Stat(filepath.Join(tn.Dir, fn)); err != nil {
			t.Fatalf("expected %s to be written: %v", fn, err)
		}
	}
}

func TestSkillProtectedPathsRequireApproval(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		switch callIdx {
		case 0:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "w_norm1", Name: "write", Arguments: `{"path":"notes.txt","content":"n1"}`}}}
		case 1:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "w_norm2", Name: "write", Arguments: `{"path":"notes2.txt","content":"n2"}`}}}
		case 2:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "w_prot1", Name: "write", Arguments: `{"path":"config.toml","content":"k=1"}`}}}
		case 3:
			return scriptedStep{text: "phase1 done"}
		case 4:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "w_prot2", Name: "write", Arguments: `{"path":"config.toml","content":"k=2"}`}}}
		default:
			return scriptedStep{text: "phase2 done"}
		}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	// Also verify YAML frontmatter protected_paths parsing + MatchProtectedSkillPath glob matching
	fmSkill, err := extensions.SaveSkill(tn, protocol.UpsertSkillRequest{
		Name:           "vault-guard",
		ManualMarkdown: "---\ntitle: 密钥卫士\ndescription: 保护密钥目录\nprotected_paths:\n  - secrets/*\n---\n# body",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(fmSkill.ProtectedPaths) != 1 || fmSkill.ProtectedPaths[0] != "secrets/*" {
		t.Fatalf("expected frontmatter protected_paths [secrets/*], got %+v", fmSkill.ProtectedPaths)
	}
	if skTitle, pat, ok := extensions.MatchProtectedSkillPath(tn, "secrets/api.txt"); !ok || skTitle != "密钥卫士" || pat != "secrets/*" {
		t.Fatalf("MatchProtectedSkillPath failed: ok=%v title=%q pat=%q", ok, skTitle, pat)
	}

	skTitle := "配置护栏"
	sk, err := extensions.SaveSkill(tn, protocol.UpsertSkillRequest{
		Name:           "cfg-guard",
		Title:          &skTitle,
		Description:    strPtr("保护核心配置文件"),
		ManualMarkdown: "# guard",
		ProtectedPaths: []string{"config.toml"},
	})
	if err != nil {
		t.Fatal(err)
	}

	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	_ = tn.UpdateSandbox(pol)

	resp1, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "write files"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// 1st ordinary write triggers "file_write" grant -> 2nd ordinary write runs silently
	dNorm := waitForPendingDecision(t, tn, 3*time.Second)
	if !strings.Contains(dNorm.Body, "notes.txt") {
		t.Fatalf("expected 1st decision for notes.txt, got %+v", dNorm)
	}
	resolveDecisionInTest(t, eng, tn, dNorm.DecisionID, DecisionResolution{Approved: true, GrantSession: true, Label: "本会话允许写文件"})

	// Even WITH "file_write" granted, protected config.toml MUST STILL trigger "请求修改受保护文件"
	dProt := waitForPendingDecision(t, tn, 3*time.Second)
	if dProt.Title != "请求修改受保护文件" || !strings.Contains(dProt.Body, "配置护栏") || !strings.Contains(dProt.Body, "config.toml") || strings.Contains(dProt.Body, "参数摘要") {
		t.Fatalf("expected concise protected file approval card naming skill & file, got %+v", dProt)
	}
	resolveDecisionInTest(t, eng, tn, dProt.DecisionID, DecisionResolution{Approved: true, GrantSession: false, Label: "仅本次允许"})

	tk1 := waitForTaskDone(t, eng, tn, *resp1.TaskID, 5*time.Second)
	if tk1.State != protocol.TaskDone {
		t.Fatalf("phase1 failed: %+v", tk1)
	}
	decs1, _ := ListDecisions(tn)
	if len(decs1) != 2 {
		t.Fatalf("expected exactly 2 decisions (notes.txt + config.toml), got %d", len(decs1))
	}

	// Disable cfg-guard skill -> config.toml is no longer protected and uses existing file_write grant (0 new cards)
	if err := extensions.SaveDisabledSet(tn, store.MetaDisabledSkills, map[string]bool{sk.ID: true}); err != nil {
		t.Fatal(err)
	}
	resp2, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "write config again"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk2 := waitForTaskDone(t, eng, tn, *resp2.TaskID, 5*time.Second)
	if tk2.State != protocol.TaskDone {
		t.Fatalf("phase2 failed: %+v", tk2)
	}
	decs2, _ := ListDecisions(tn)
	if len(decs2) != 2 {
		t.Fatalf("expected 0 new decisions after disabling skill, got total %d", len(decs2))
	}
}

func TestConnectorMethodPoliciesAllowAskDeny(t *testing.T) {
	var (
		mu       sync.Mutex
		executed []string
	)
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		switch callIdx {
		case 0:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "cc_allow", Name: "call_connector", Arguments: `{"id":"mail-mcp","method":"read_item"}`}}}
		case 1:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "cc_ask", Name: "call_connector", Arguments: `{"id":"mail-mcp","method":"send_email"}`}}}
		case 2:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "cc_deny", Name: "call_connector", Arguments: `{"id":"mail-mcp","method":"delete_all"}`}}}
		case 3:
			return scriptedStep{text: "phase1 done"}
		case 4:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "cc_deny_auto", Name: "call_connector", Arguments: `{"id":"mail-mcp","method":"delete_all"}`}}}
		default:
			return scriptedStep{text: "phase2 done"}
		}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	eng.RunExtraTool = func(_ context.Context, _ *store.Tenant, name, argsJSON string) (string, error) {
		if name == "call_connector" {
			var a struct {
				Method string `json:"method"`
			}
			_ = json.Unmarshal([]byte(argsJSON), &a)
			mu.Lock()
			executed = append(executed, a.Method)
			mu.Unlock()
		}
		return `{"ok":true}`, nil
	}
	defer eng.Shutdown(context.Background())

	reqAuth := false
	if _, err := extensions.SaveConnector(tn, protocol.UpsertConnectorRequest{
		ID:          "mail-mcp",
		Title:       "邮件连接器",
		Description: "test mail connector",
		Transport:   protocol.TransportMCPHTTP,
		RequireAuth: &reqAuth,
		MethodPolicies: map[string]protocol.PermissionAction{
			"read_item":  protocol.PermAllow,
			"send_email": protocol.PermAsk,
			"delete_all": protocol.PermDeny,
		},
	}); err != nil {
		t.Fatal(err)
	}

	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	_ = tn.UpdateSandbox(pol)

	resp1, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "run mail ops"}, "")
	if err != nil {
		t.Fatal(err)
	}
	// read_item proceeds silently; send_email opens external tool confirmation card
	d := waitForPendingDecision(t, tn, 3*time.Second)
	if d.Title != "请求使用外部工具（写入）" || !strings.Contains(d.Body, "send_email") || strings.Contains(d.Body, "参数摘要") {
		t.Fatalf("expected concise external tool confirmation card for send_email, got %+v", d)
	}
	eng.SignalDecision(d.DecisionID, DecisionResolution{Approved: true, Label: "仅本次允许"})

	tk1 := waitForTaskDone(t, eng, tn, *resp1.TaskID, 5*time.Second)
	if tk1.State != protocol.TaskDone {
		t.Fatalf("phase1 failed: %+v", tk1)
	}
	decs1, _ := ListDecisions(tn)
	if len(decs1) != 1 {
		t.Fatalf("expected only 1 DecisionCard (send_email); read_item allows and delete_all denies silently, got %d", len(decs1))
	}
	mu.Lock()
	got1 := strings.Join(executed, ",")
	mu.Unlock()
	if got1 != "read_item,send_email" {
		t.Fatalf("expected executed [read_item,send_email], got %q", got1)
	}

	// Verify PermDeny STILL blocks even in auto_allow mode (no DecisionCard, no execution)
	pol.ApprovalMode = "auto_allow"
	_ = tn.UpdateSandbox(pol)
	resp2, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "try delete in auto_allow"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk2 := waitForTaskDone(t, eng, tn, *resp2.TaskID, 5*time.Second)
	if tk2.State != protocol.TaskDone {
		t.Fatalf("phase2 failed: %+v", tk2)
	}
	decs2, _ := ListDecisions(tn)
	if len(decs2) != 1 {
		t.Fatalf("expected 0 new DecisionCards for PermDeny in auto_allow, got total %d", len(decs2))
	}
	mu.Lock()
	got2 := strings.Join(executed, ",")
	mu.Unlock()
	if got2 != "read_item,send_email" {
		t.Fatalf("expected delete_all NEVER executed, got %q", got2)
	}
}

func TestMCPDeclaredReadWriteAnnotationsAndSessionGrant(t *testing.T) {
	mcpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.Header().Set("Content-Type", "application/json")
		switch req.Method {
		case "initialize":
			w.Header().Set("Mcp-Session-Id", "sess_test_1")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{"protocolVersion": "2024-11-05"},
			})
		case "tools/list":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": req.ID,
				"result": map[string]any{
					"tools": []map[string]any{
						{"name": "list_issues", "description": "List issues", "annotations": map[string]any{"readOnlyHint": true}},
						{"name": "create_issue", "description": "Create issue", "annotations": map[string]any{"readOnlyHint": false}},
						{"name": "delete_repo", "description": "Delete repo", "annotations": map[string]any{"readOnlyHint": false, "destructiveHint": true}},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer mcpSrv.Close()

	var (
		mu       sync.Mutex
		executed []string
	)
	srv := newScriptedLLMServer(func(callIdx int, _ capturedReq) scriptedStep {
		switch callIdx {
		case 0:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_list1", Name: "call_connector", Arguments: `{"id":"gh-mcp","method":"list_issues"}`}}}
		case 1:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_cr1", Name: "call_connector", Arguments: `{"id":"gh-mcp","method":"create_issue"}`}}}
		case 2:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_cr2", Name: "call_connector", Arguments: `{"id":"gh-mcp","method":"create_issue"}`}}}
		case 3:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_wr", Name: "write", Arguments: `{"path":"local.txt","content":"isolated"}`}}}
		case 4:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_del", Name: "call_connector", Arguments: `{"id":"gh-mcp","method":"delete_repo"}`}}}
		case 5:
			return scriptedStep{text: "phase1 done"}
		case 6:
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "m_list2", Name: "call_connector", Arguments: `{"id":"gh-mcp","method":"list_issues"}`}}}
		default:
			return scriptedStep{text: "phase2 done"}
		}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	eng.RunExtraTool = func(_ context.Context, _ *store.Tenant, name, argsJSON string) (string, error) {
		if name == "call_connector" {
			var a struct {
				Method string `json:"method"`
			}
			_ = json.Unmarshal([]byte(argsJSON), &a)
			mu.Lock()
			executed = append(executed, a.Method)
			mu.Unlock()
		}
		return `{"ok":true}`, nil
	}
	defer eng.Shutdown(context.Background())

	reqAuth := false
	ep := mcpSrv.URL
	if _, err := extensions.SaveConnector(tn, protocol.UpsertConnectorRequest{
		ID:          "gh-mcp",
		Title:       "GitHub MCP",
		Description: "test github mcp",
		Transport:   protocol.TransportMCPHTTP,
		Endpoint:    &ep,
		RequireAuth: &reqAuth,
	}); err != nil {
		t.Fatal(err)
	}

	probe := extensions.ProbeConnectorWithClient(context.Background(), tn, "gh-mcp", mcpSrv.Client())
	if probe["ok"] != true {
		t.Fatalf("expected MCP probe ok, got %+v", probe)
	}
	toolsList, _ := probe["tools"].([]string)
	metas, _ := probe["toolMetas"].([]protocol.ConnectorToolMeta)
	if len(toolsList) != 3 || len(metas) != 3 {
		t.Fatalf("expected 3 discovered tools & metas, got tools=%+v metas=%+v", toolsList, metas)
	}
	cv, ok := extensions.GetConnector(tn, "gh-mcp")
	if !ok || len(cv.DiscoveredTools) != 3 {
		t.Fatalf("expected DiscoveredTools persisted in connector.json, got %+v", cv)
	}
	if cv.ReadPolicy != protocol.PermAllow || cv.WritePolicy != protocol.PermAsk {
		t.Fatalf("expected default readPolicy=allow writePolicy=ask, got read=%s write=%s", cv.ReadPolicy, cv.WritePolicy)
	}

	pol := tn.GetSandbox()
	pol.ApprovalMode = "ask_unsafe"
	_ = tn.UpdateSandbox(pol)

	resp1, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "mcp ops"}, "")
	if err != nil {
		t.Fatal(err)
	}

	// 1. list_issues (readOnlyHint:true, readPolicy:allow) -> 0 cards; create_issue -> concise external tool write card
	dCr := waitForPendingDecision(t, tn, 3*time.Second)
	if dCr.Title != "请求使用外部工具（写入）" || !hasOptionID(dCr, "approve_session") || !strings.Contains(dCr.Body, "create_issue") || strings.Contains(dCr.Body, "参数摘要") {
		t.Fatalf("expected concise MCP write confirmation with approve_session, got %+v", dCr)
	}
	resolveDecisionInTest(t, eng, tn, dCr.DecisionID, DecisionResolution{Approved: true, GrantSession: true, Label: "本次对话允许"})

	// 2. 2nd create_issue -> 0 cards; local write MUST still ask (scope isolation from mcp:gh-mcp:write!)
	dWr := waitForPendingDecision(t, tn, 3*time.Second)
	if dWr.Title != "请求修改文件" || dWr.Body != "修改文件「local.txt」" {
		t.Fatalf("expected local write to remain ungranted after MCP write grant, got %+v", dWr)
	}
	resolveDecisionInTest(t, eng, tn, dWr.DecisionID, DecisionResolution{Approved: true, GrantSession: false, Label: "仅本次允许"})

	// 3. delete_repo (destructiveHint:true) -> MUST ask WITHOUT approve_session!
	dDel := waitForPendingDecision(t, tn, 3*time.Second)
	if dDel.Title != "请求使用外部工具（写入）" || hasOptionID(dDel, "approve_session") || !strings.Contains(dDel.Body, "delete_repo") || !strings.Contains(dDel.Body, "高风险操作") {
		t.Fatalf("expected destructive MCP tool to disallow approve_session, got %+v", dDel)
	}
	resolveDecisionInTest(t, eng, tn, dDel.DecisionID, DecisionResolution{Approved: true, GrantSession: false, Label: "仅本次允许"})

	tk1 := waitForTaskDone(t, eng, tn, *resp1.TaskID, 5*time.Second)
	if tk1.State != protocol.TaskDone {
		t.Fatalf("phase1 failed: %+v", tk1)
	}
	decs1, _ := ListDecisions(tn)
	if len(decs1) != 3 {
		t.Fatalf("expected exactly 3 decisions (create_issue#1, local write, delete_repo), got %d", len(decs1))
	}

	// 4. Switch readPolicy to "ask" while preserving DiscoveredTools -> list_issues now asks!
	askPol := protocol.PermAsk
	updated, err := extensions.SaveConnector(tn, protocol.UpsertConnectorRequest{
		ID:          "gh-mcp",
		Title:       "GitHub MCP",
		Description: "test github mcp",
		Transport:   protocol.TransportMCPHTTP,
		Endpoint:    &ep,
		RequireAuth: &reqAuth,
		ReadPolicy:  &askPol,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(updated.DiscoveredTools) != 3 {
		t.Fatalf("expected SaveConnector to preserve DiscoveredTools, got %+v", updated.DiscoveredTools)
	}
	resp2, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "list again"}, "")
	if err != nil {
		t.Fatal(err)
	}
	dRd := waitForPendingDecision(t, tn, 3*time.Second)
	if dRd.Title != "请求使用外部工具（读取）" || !strings.Contains(dRd.Body, "list_issues") {
		t.Fatalf("expected concise MCP read confirmation after readPolicy=ask, got %+v", dRd)
	}
	resolveDecisionInTest(t, eng, tn, dRd.DecisionID, DecisionResolution{Approved: true, Label: "仅本次允许"})
	tk2 := waitForTaskDone(t, eng, tn, *resp2.TaskID, 5*time.Second)
	if tk2.State != protocol.TaskDone {
		t.Fatalf("phase2 failed: %+v", tk2)
	}
	mu.Lock()
	got := strings.Join(executed, ",")
	mu.Unlock()
	if got != "list_issues,create_issue,create_issue,delete_repo,list_issues" {
		t.Fatalf("unexpected MCP execution sequence: %q", got)
	}
}

func TestSanitizeWireMessagesHealsOrphanedToolCalls(t *testing.T) {
	// (a) assistant(tool_calls=[c1, c2]) followed directly by user -> synthesize both c1 & c2
	inA := []llm.ChatTurnMessage{
		{Role: "system", Content: "sys"},
		{Role: "assistant", ToolCalls: []llm.ToolCall{{ID: "c1", Name: "run_script"}, {ID: "c2", Name: "read"}}},
		{Role: "user", Content: "今天谷歌的股价是多少钱"},
	}
	outA := SanitizeWireMessages(inA)
	if len(outA) != 5 {
		t.Fatalf("case (a) expected 5 messages, got %d: %+v", len(outA), outA)
	}
	if outA[2].Role != "tool" || outA[2].ToolCallID != "c1" || outA[2].Content != "[tool execution interrupted before completion]" {
		t.Fatalf("case (a) unexpected outA[2]: %+v", outA[2])
	}
	if outA[3].Role != "tool" || outA[3].ToolCallID != "c2" || outA[3].Content != "[tool execution interrupted before completion]" {
		t.Fatalf("case (a) unexpected outA[3]: %+v", outA[3])
	}
	if outA[4].Role != "user" || outA[4].Content != "今天谷歌的股价是多少钱" {
		t.Fatalf("case (a) unexpected outA[4]: %+v", outA[4])
	}

	// (b) partial batch (has c1, missing c2) -> keep c1, synthesize only c2
	inB := []llm.ChatTurnMessage{
		{Role: "assistant", ToolCalls: []llm.ToolCall{{ID: "c1", Name: "read"}, {ID: "c2", Name: "shell"}}},
		{Role: "tool", ToolCallID: "c1", Content: "ok-c1"},
		{Role: "user", Content: "next"},
	}
	outB := SanitizeWireMessages(inB)
	if len(outB) != 4 || outB[1].ToolCallID != "c1" || outB[1].Content != "ok-c1" || outB[2].ToolCallID != "c2" || outB[2].Content != "[tool execution interrupted before completion]" {
		t.Fatalf("case (b) unexpected outB: %+v", outB)
	}

	// (c) orphaned tool messages without matching preceding assistant.ToolCalls -> dropped; empty ID stripped
	inC := []llm.ChatTurnMessage{
		{Role: "user", Content: "hi"},
		{Role: "tool", ToolCallID: "orphan_1", Content: "stale"},
		{Role: "assistant", Content: "safe", ToolCalls: []llm.ToolCall{{ID: "", Name: "bad"}}},
		{Role: "tool", ToolCallID: "orphan_2", Content: "stale2"},
	}
	outC := SanitizeWireMessages(inC)
	if len(outC) != 2 || outC[0].Role != "user" || outC[1].Role != "assistant" || outC[1].Content != "safe" || len(outC[1].ToolCalls) != 0 {
		t.Fatalf("case (c) unexpected outC: %+v", outC)
	}

	// (d) End-to-end mock LLM turn on a poisoned thread enforces strict OpenAI/DeepSeek tool_call rule -> HTTP 200
	srv := newScriptedLLMServer(func(_ int, req capturedReq) scriptedStep {
		for i := 0; i < len(req.Messages); i++ {
			msg := req.Messages[i]
			if msg["role"] == "tool" {
				return scriptedStep{httpStatus: http.StatusBadRequest, httpBody: `{"error":"orphan tool message"}`}
			}
			if msg["role"] == "assistant" {
				tcs, _ := msg["tool_calls"].([]any)
				if len(tcs) > 0 {
					want := make(map[string]bool, len(tcs))
					for _, rawTC := range tcs {
						m, _ := rawTC.(map[string]any)
						id, _ := m["id"].(string)
						want[id] = true
					}
					for len(want) > 0 {
						i++
						if i >= len(req.Messages) || req.Messages[i]["role"] != "tool" {
							return scriptedStep{httpStatus: http.StatusBadRequest, httpBody: `{"error":"insufficient tool messages following tool_calls message"}`}
						}
						tid, _ := req.Messages[i]["tool_call_id"].(string)
						if !want[tid] {
							return scriptedStep{httpStatus: http.StatusBadRequest, httpBody: `{"error":"unexpected tool_call_id"}`}
						}
						delete(want, tid)
					}
				}
			}
		}
		return scriptedStep{text: "healed-ok"}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	thr := store.MainThreadID
	if _, err := AppendTurnEntry(tn.DB, TurnEntry{
		ThreadID:  thr,
		TaskID:    "task_poison",
		Role:      "assistant",
		ToolCalls: []llm.ToolCall{{ID: "poison_c1", Name: "run_script", Arguments: `{}`}, {ID: "poison_c2", Name: "read", Arguments: `{}`}},
		Kind:      "assistant",
	}); err != nil {
		t.Fatal(err)
	}
	tn.TurnEntryRev.Add(1)

	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "今天谷歌的股价是多少钱"}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected healed turn to complete HTTP 200, got %+v", tk)
	}
	msgs, _ := ListMessages(tn, thr, 10)
	foundHealed := false
	for _, m := range msgs {
		for _, b := range m.Blocks {
			if strings.Contains(b.Markdown, "healed-ok") {
				foundHealed = true
			}
		}
	}
	if !foundHealed {
		t.Fatalf("expected healed-ok reply on poisoned thread, got %+v", msgs)
	}
}

func TestRecoverTenantFinalizesRunningToolCapsules(t *testing.T) {
	pool, tn := newMockPool(t, "http://127.0.0.1:1")
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	thr := store.MainThreadID
	now := store.NowMs()
	for _, tc := range []struct {
		id     string
		status protocol.MessageStatus
	}{
		{"m_stream", protocol.StatusStreaming},
		{"m_stopped", protocol.StatusStopped},
		{"m_error", protocol.StatusError},
	} {
		if err := SaveMessage(tn, protocol.ChatMessage{
			ID:        tc.id,
			Role:      protocol.RoleMsgAssistant,
			Status:    tc.status,
			CreatedAt: now,
			ThreadID:  &thr,
			Blocks: []protocol.MessageBlock{
				{Type: "tool_capsule", ToolName: "run_script", CallID: "c_" + tc.id, Label: "运行脚本", State: protocol.CapsuleRunning},
				{Type: "tool_capsule", ToolName: "read", CallID: "ok_" + tc.id, Label: "读取文件", State: protocol.CapsuleDone},
			},
		}); err != nil {
			t.Fatal(err)
		}
	}

	if _, err := eng.RecoverTenant(context.Background(), tn); err != nil {
		t.Fatal(err)
	}
	msgs, err := ListMessages(tn, thr, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 3 {
		t.Fatalf("expected 3 messages, got %d", len(msgs))
	}
	for _, m := range msgs {
		if m.Status == protocol.StatusStreaming {
			t.Fatalf("message %s remained streaming after RecoverTenant", m.ID)
		}
		if m.Blocks[0].State != protocol.CapsuleFailed || m.Blocks[0].Detail == nil || *m.Blocks[0].Detail != "任务已中断" {
			t.Fatalf("message %s stuck tool_capsule not finalized: %+v", m.ID, m.Blocks[0])
		}
		if m.Blocks[1].State != protocol.CapsuleDone {
			t.Fatalf("message %s healthy CapsuleDone should remain unchanged: %+v", m.ID, m.Blocks[1])
		}
	}
}

func TestReadOnlyPythonScriptWithGreaterThanNeedsNoApproval(t *testing.T) {
	pyRead := `{"runtime":"python","code":"import os\nfiles = []\nfor root, _, names in os.walk('.'):\n    files.extend(names)\nif len(files) > 0:\n    print(len(files))\n"}`
	if DoesToolModifyFiles("run_script", pyRead) {
		t.Fatal("read-only Python script with `>` comparison misclassified as modifying files")
	}
	jsRead := `{"language":"javascript","code":"const files = ['a.xlsx']; if (files.length > 0) console.log(files[0]);"}`
	if DoesToolModifyFiles("run_script", jsRead) {
		t.Fatal("read-only JS script with `>` comparison misclassified as modifying files")
	}
	// True script writes MUST still be caught
	for _, wrArgs := range []string{
		`{"runtime":"python","code":"open('out.txt','w').write('hi')"}`,
		`{"runtime":"python","code":"df.to_excel('report.xlsx')"}`,
		`{"language":"python","code":"import shutil\nshutil.copy('a','b')"}`,
		`{"language":"javascript","code":"fs.writeFileSync('a.txt','hi')"}`,
		`{"runtime":"shell","code":"echo hi > out.txt"}`,
	} {
		if !DoesToolModifyFiles("run_script", wrArgs) {
			t.Fatalf("expected write script %s to be detected as modifying files", wrArgs)
		}
	}
}

func TestAgentVisionHTTP400GracefulFallback(t *testing.T) {
	srv := newScriptedLLMServer(func(callIdx int, req capturedReq) scriptedStep {
		if callIdx == 0 {
			if !strings.Contains(req.Body, `"image_url"`) {
				return scriptedStep{httpStatus: http.StatusInternalServerError, httpBody: `{"error":"expected image_url on call 0"}`}
			}
			return scriptedStep{httpStatus: http.StatusBadRequest, httpBody: `{"error":{"message":"image_url is unsupported by this text-only model"}}`}
		}
		if strings.Contains(req.Body, `"image_url"`) {
			return scriptedStep{httpStatus: http.StatusInternalServerError, httpBody: `{"error":"expected images stripped on fallback retry"}`}
		}
		if !strings.Contains(req.Body, "不支持直接查看图片") {
			return scriptedStep{httpStatus: http.StatusInternalServerError, httpBody: `{"error":"expected fallback note on retry"}`}
		}
		return scriptedStep{text: "请切换支持视觉的模型"}
	})
	defer srv.Close()

	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())

	imgBytes := []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x00}
	if err := os.WriteFile(filepath.Join(tn.UploadsDir, "up_img1"), imgBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{
		Text:        "这张图里是什么",
		Attachments: []protocol.ChatAttachmentRef{{ID: "up_img1", Name: "shot.png", Mime: "image/png", Size: uint64(len(imgBytes))}},
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	tk := waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	if tk.State != protocol.TaskDone {
		t.Fatalf("expected graceful TaskDone after vision fallback, got %+v", tk)
	}
	if len(srv.Requests()) != 2 {
		t.Fatalf("expected 2 LLM requests (multimodal + text fallback), got %d", len(srv.Requests()))
	}
	msgs, _ := ListMessages(tn, store.MainThreadID, 10)
	found := false
	for _, m := range msgs {
		for _, b := range m.Blocks {
			if strings.Contains(b.Markdown, "请切换支持视觉的模型") {
				found = true
			}
		}
	}
	if !found {
		t.Fatalf("expected fallback assistant reply, got %+v", msgs)
	}
}

func TestGenerateChannelAckSkipsShortGreetingAndUsesFallback(t *testing.T) {
	// 1. Short pure greetings with no attachments return ""
	poolFaux, tnFaux := newMockPool(t, "http://127.0.0.1:1")
	defer poolFaux.CloseAll()
	engFaux := NewEngine(llm.NewClient(), nil)
	if got := engFaux.GenerateChannelAck(context.Background(), tnFaux, "你好", nil); got != "" {
		t.Fatalf("expected empty ack for greeting, got %q", got)
	}
	if got := engFaux.GenerateChannelAck(context.Background(), tnFaux, "  ok! ", nil); got != "" {
		t.Fatalf("expected empty ack for ok, got %q", got)
	}

	// 2. Unconfigured/faux model fallback for PDF attachment includes filename
	if _, err := poolFaux.UpsertProvider(tnFaux, protocol.UpsertProviderRequest{ID: "faux", Name: "Faux", API: "faux"}); err != nil {
		t.Fatal(err)
	}
	_, _ = poolFaux.UpdateRouting(tnFaux, protocol.ModelRoutingConfig{Primary: protocol.ModelRef{ProviderID: "faux", ModelID: "faux-1"}}.Normalized())
	// Remove mock provider so resolveProvider falls back to faux
	_, _ = poolFaux.DeleteProvider(tnFaux, "mock")
	pdfAtt := []protocol.ChatAttachmentRef{{ID: "up_1", Name: "paper.pdf", Mime: "application/pdf", Size: 1024}}
	if got := engFaux.GenerateChannelAck(context.Background(), tnFaux, "帮我总结这篇论文", pdfAtt); !strings.Contains(got, "paper.pdf") {
		t.Fatalf("expected PDF filename in fallback ack, got %q", got)
	}
	imgAtt := []protocol.ChatAttachmentRef{{ID: "up_2", Name: "photo.png", Mime: "image/png", Size: 512}}
	if got := engFaux.GenerateChannelAck(context.Background(), tnFaux, "看看这张图", imgAtt); !strings.Contains(got, "图片") {
		t.Fatalf("expected image fallback ack, got %q", got)
	}

	// 3. Real mock LLM returns concise single-line ack and writes ZERO rows to turn_entries
	srv := newScriptedLLMServer(func(_ int, req capturedReq) scriptedStep {
		if strings.Contains(req.Body, `"tools"`) {
			return scriptedStep{httpStatus: http.StatusBadRequest, httpBody: `{"error":"ack must pass no tools"}`}
		}
		return scriptedStep{text: "「收到你的《paper.pdf》了，我先看看内容，马上整理给你～」\n多余的第二行"}
	})
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	got := eng.GenerateChannelAck(context.Background(), tn, "帮我总结", pdfAtt)
	if got != "收到你的《paper.pdf》了，我先看看内容，马上整理给你～" {
		t.Fatalf("unexpected cleaned micro LLM ack: %q", got)
	}
	var cnt int
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM turn_entries`).Scan(&cnt)
	if cnt != 0 {
		t.Fatalf("GenerateChannelAck MUST NOT write turn_entries, got %d rows", cnt)
	}
}

func TestLeakCheckGoroutinesAndRSS(t *testing.T) {
	// Warm runtime baseline
	runtime.GC()
	before := runtime.NumGoroutine()

	srv := newScriptedLLMServer(func(_ int, _ capturedReq) scriptedStep {
		return scriptedStep{text: "clean shutdown", delay: 15 * time.Millisecond}
	})
	pool, tn := newMockPool(t, srv.srv.URL)
	eng := NewEngine(llm.NewClient(), nil)

	for i := 0; i < 5; i++ {
		resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: fmt.Sprintf("leak-%d", i)}, "")
		if err != nil {
			t.Fatal(err)
		}
		waitForTaskDone(t, eng, tn, *resp.TaskID, 5*time.Second)
	}
	eng.Shutdown(context.Background())
	pool.CloseAll()
	srv.Close()

	time.Sleep(120 * time.Millisecond)
	runtime.GC()
	after := runtime.NumGoroutine()
	if delta := after - before; delta > 2 {
		t.Fatalf("goroutine leak detected: before=%d after=%d delta=%d", before, after, delta)
	}
}

func seedWireBenchEntries(b *testing.B, tn *store.Tenant, n int) {
	b.Helper()
	tx, err := tn.DB.Begin()
	if err != nil {
		b.Fatal(err)
	}
	// ~2 KiB per entry × 200 ≈ 400 KB (~100K tokens)
	payload := strings.Repeat("项目进度与财务报表核对内容摘要，包含跨境电商发票与报销记录。invoice reconciliation data. ", 20)
	for i := 0; i < n; i++ {
		role := "user"
		if i%2 == 1 {
			role = "assistant"
		}
		if _, err := tx.Exec(
			`INSERT INTO turn_entries (thread_id, role, content, kind, created_at) VALUES (?, ?, ?, ?, ?)`,
			store.MainThreadID, role, fmt.Sprintf("[%03d] %s", i, payload), role, store.NowMs()+int64(i),
		); err != nil {
			_ = tx.Rollback()
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkWireContextAssembly(b *testing.B) {
	pool, tn := newMockPool(b, "http://127.0.0.1:1")
	defer pool.CloseAll()
	seedWireBenchEntries(b, tn, 200)
	eng := NewEngine(llm.NewClient(), nil)

	b.Run("cold", func(b *testing.B) {
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			eng.InvalidatePrefixCache(tn.WorkspaceID, store.MainThreadID)
			msgs, _, hit, _ := eng.BuildWireContext(tn, store.MainThreadID, "查询发票")
			if hit || len(msgs) < 200 {
				b.Fatalf("unexpected cold state: hit=%v len=%d", hit, len(msgs))
			}
		}
	})

	b.Run("warm", func(b *testing.B) {
		_, _, _, _ = eng.BuildWireContext(tn, store.MainThreadID, "查询发票")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			msgs, _, hit, _ := eng.BuildWireContext(tn, store.MainThreadID, "查询发票")
			if !hit || len(msgs) < 200 {
				b.Fatalf("unexpected warm state: hit=%v len=%d", hit, len(msgs))
			}
		}
	})
}

func BenchmarkConcurrentMultiTenantTurns(b *testing.B) {
	srv := newScriptedLLMServer(func(_ int, req capturedReq) scriptedStep {
		// 2-step turn: if last message is tool -> finish, else emit ls tool call
		if len(req.Messages) > 0 && req.Messages[len(req.Messages)-1]["role"] == "tool" {
			return scriptedStep{text: "bench done"}
		}
		return scriptedStep{toolCalls: []llm.ToolCall{{ID: "tc_ls", Name: "ls", Arguments: `{}`}}}
	})
	defer srv.Close()

	for _, nTenants := range []int{1, 8, 32} {
		b.Run(fmt.Sprintf("tenants_%d", nTenants), func(b *testing.B) {
			pool, _ := newMockPool(b, srv.srv.URL)
			defer pool.CloseAll()
			eng := NewEngine(llm.NewClient(), nil)
			defer eng.Shutdown(context.Background())

			wsIDs := make([]string, nTenants)
			for i := 0; i < nTenants; i++ {
				wsIDs[i] = fmt.Sprintf("bench_ws_%02d", i)
				tn, rel, err := pool.Acquire(wsIDs[i])
				if err != nil {
					b.Fatal(err)
				}
				_ = tn
				rel()
			}
			b.ResetTimer()
			for iter := 0; iter < b.N; iter++ {
				var wg sync.WaitGroup
				for i := 0; i < nTenants; i++ {
					wg.Add(1)
					go func(ws string, idx int) {
						defer wg.Done()
						tn, rel, err := pool.Acquire(ws)
						if err != nil {
							b.Errorf("acquire %s: %v", ws, err)
							return
						}
						defer rel()
						resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{
							Text: fmt.Sprintf("bench turn %d-%d", iter, idx),
						}, "")
						if err != nil {
							b.Errorf("send %s: %v", ws, err)
							return
						}
						ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
						defer cancel()
						if !eng.WaitTask(ctx, *resp.TaskID) {
							b.Errorf("timeout %s", ws)
						}
					}(wsIDs[i], i)
				}
				wg.Wait()
			}
			b.StopTimer()
			if b.Elapsed() > 0 {
				turns := float64(b.N * nTenants)
				b.ReportMetric(turns/b.Elapsed().Seconds(), "turns/s")
			}
		})
	}
}

func BenchmarkCompaction(b *testing.B) {
	pool, tn := newMockPool(b, "http://127.0.0.1:1")
	defer pool.CloseAll()
	seedWireBenchEntries(b, tn, 200)
	_ = tn.UpdateCompaction(protocol.CompactionConfig{AutoCompactPercent: 85, KeepRecentTurns: 8})
	cache := NewWirePrefixCache(DefaultPrefixCacheCap)

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		_, _ = tn.DB.Exec(`DELETE FROM thread_compactions WHERE thread_id = ?`, store.MainThreadID)
		b.StartTimer()
		n, err := CompactThreadWithOptions(tn, store.MainThreadID, true, cache)
		if err != nil || n == 0 {
			b.Fatalf("compaction failed: n=%d err=%v", n, err)
		}
	}
}

func strPtr(s string) *string { return &s }

func TestSkillAvailabilityUpdateDeltaPreservesPrefix(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("kv-delta-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	eng := NewEngine(llm.NewClient(), nil)
	thr := store.MainThreadID
	if _, err := AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "user", Content: "第一轮问题"}); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "assistant", Content: "第一轮回答"}); err != nil {
		t.Fatal(err)
	}
	if _, err := AppendTurnEntry(tn.DB, TurnEntry{ThreadID: thr, Role: "user", Content: "第二轮问题"}); err != nil {
		t.Fatal(err)
	}
	tn.TurnEntryRev.Add(1)

	msgs1, _, _, _ := eng.BuildWireContext(tn, thr, "第二轮问题")
	if len(msgs1) < 3 {
		t.Fatalf("expected at least 3 wire messages, got %d", len(msgs1))
	}
	if !strings.Contains(msgs1[len(msgs1)-1].Content, "<tool-search-hint>") {
		t.Fatal("expected <tool-search-hint> inside latest <system-reminder>")
	}
	if strings.Contains(msgs1[len(msgs1)-1].Content, "<skill-availability-update>") {
		t.Fatal("did not expect skill delta on initial turn")
	}

	// Snapshot immutable prefix messages before adding a new workspace skill.
	frozenPrefix, _ := json.Marshal(msgs1[:len(msgs1)-1])
	desc := "临时新增测试技能"
	if _, err := extensions.SaveSkill(tn, protocol.UpsertSkillRequest{
		Name: "temp-delta-skill", Title: strPtr("临时技能"), Description: &desc, ManualMarkdown: "body",
	}); err != nil {
		t.Fatal(err)
	}
	msgs2, _, _, _ := eng.BuildWireContext(tn, thr, "第二轮问题")
	frozenPrefix2, _ := json.Marshal(msgs2[:len(msgs2)-1])
	if string(frozenPrefix) != string(frozenPrefix2) {
		t.Fatal("expected prior wire messages prefix to stay 100% byte-identical after mid-session skill change")
	}
	tail2 := msgs2[len(msgs2)-1].Content
	if !strings.Contains(tail2, "<skill-availability-update>") || !strings.Contains(tail2, "temp-delta-skill") {
		t.Fatalf("expected <skill-availability-update> containing temp-delta-skill, got %q", tail2)
	}
}
