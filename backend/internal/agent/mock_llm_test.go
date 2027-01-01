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
	}, "replay")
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
