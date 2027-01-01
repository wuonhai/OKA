package agent

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestDurableFauxTurnAndQuotaEnforcement(t *testing.T) {
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("agent-test-master-secret-32bytes"), "vault")
	provs := []protocol.ModelProviderConfig{
		{ID: "faux", Name: "Faux", API: "faux", HasKey: true, Enabled: true, Models: []protocol.ModelOption{{ID: "faux-1", Label: "Faux", ContextWindow: 128000}}},
	}
	routing := protocol.ModelRoutingConfig{Primary: protocol.ModelRef{ProviderID: "faux", ModelID: "faux-1"}}.Normalized()
	pool, err := store.NewPool(protocol.ServerModeLocal, dir, key, provs, nil, routing)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	eng := NewEngine(llm.NewClient(), nil)
	resp, err := eng.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "你好 OKA"}, "")
	if err != nil || resp.Action != "started" {
		t.Fatalf("unexpected send: %+v err=%v", resp, err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		msgs, _ := ListMessages(tn, store.MainThreadID, 20)
		for _, m := range msgs {
			if m.Role == protocol.RoleMsgAssistant && m.Status == protocol.StatusComplete {
				if len(m.Blocks) > 0 && strings.Contains(m.Blocks[len(m.Blocks)-1].Markdown, "收到：你好 OKA") {
					// Check TaskSummary.ThreadID persisted
					tasks, _ := ListTasks(tn)
					if len(tasks) == 0 || tasks[0].ThreadID == nil || *tasks[0].ThreadID != store.MainThreadID {
						t.Fatalf("expected TaskSummary.ThreadID=%s, got %+v", store.MainThreadID, tasks)
					}
					return
				}
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("timed out waiting for assistant reply")
}

func TestMessageBlockSnakeCaseJSON(t *testing.T) {
	dur := float32(1.5)
	snap := "snap_1"
	b := protocol.MessageBlock{
		Type:        "tool_capsule",
		ToolName:    "web_search",
		CallID:      "call_1",
		ArtifactID:  "art_1",
		SnapshotID:  &snap,
		DurationSec: &dur,
		DecisionID:  "dec_1",
		Label:       "联网搜索",
		State:       protocol.CapsuleDone,
	}
	raw, err := json.Marshal(b)
	if err != nil {
		t.Fatal(err)
	}
	s := string(raw)
	for _, want := range []string{`"tool_name":"web_search"`, `"call_id":"call_1"`, `"artifact_id":"art_1"`, `"snapshot_id":"snap_1"`, `"duration_sec":1.5`, `"decision_id":"dec_1"`} {
		if !strings.Contains(s, want) {
			t.Fatalf("expected %s in %s", want, s)
		}
	}
	for _, forbid := range []string{"toolName", "callId", "artifactId", "snapshotId", "durationSec", "decisionId"} {
		if strings.Contains(s, forbid) {
			t.Fatalf("camelCase field %s leaked in %s", forbid, s)
		}
	}
}

func TestWebSearchRegistrationDynamicPromptDocsAndUsageSSE(t *testing.T) {
	dir := t.TempDir()
	key := vault.DeriveKey([]byte("agent-test-master-secret-32bytes"), "vault")
	pool, err := store.NewPool(protocol.ServerModeLocal, dir, key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}

	accs, err := auth.OpenSQLiteAccountStore(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer accs.Close()
	bud := 10.0
	role := protocol.RoleUser
	u, err := accs.CreateAccount(context.Background(), protocol.CreateAccountRequest{
		Username: "bob", Password: "BobPassword1!", Role: &role, BudgetUSD: &bud,
	}, store.NowMs())
	if err != nil {
		t.Fatal(err)
	}

	eng := NewEngine(llm.NewClient(), accs)

	hasTool := func(specs []llm.ToolSpec, name string) bool {
		for _, sp := range specs {
			if sp.Name == name {
				return true
			}
		}
		return false
	}
	if !hasTool(eng.allTools(protocol.ModelRoutingConfig{WebSearch: protocol.WebSearchAuto}), "web_search") {
		t.Fatal("web_search must be registered for auto mode")
	}
	if !hasTool(eng.allTools(protocol.ModelRoutingConfig{WebSearch: protocol.WebSearchMode("on")}), "web_search") {
		t.Fatal("web_search must be registered for on mode")
	}
	if hasTool(eng.allTools(protocol.ModelRoutingConfig{WebSearch: protocol.WebSearchOff}), "web_search") {
		t.Fatal("web_search must be omitted for off mode")
	}

	// Dynamic system reminder reflects updated AssistantName & UserName & enabled skills;
	// StaticSystemPrompt stays byte-static and mentions core tool names.
	newAsst := "小欧"
	newUser := "Alice"
	if _, err := tn.UpdateProfile(protocol.UpdateProfileRequest{AssistantName: &newAsst, UserName: &newUser}); err != nil {
		t.Fatal(err)
	}
	sp := StaticSystemPrompt
	rem := BuildSystemReminder(tn, "", "")
	if !strings.Contains(sp, "web_search") || !strings.Contains(sp, "web_fetch") || !strings.Contains(sp, "read_skill") || !strings.Contains(sp, "run_script") {
		t.Fatalf("unexpected static system prompt: %s", sp)
	}
	if !strings.Contains(rem, "小欧") || !strings.Contains(rem, "Alice") || !strings.Contains(rem, "documents") {
		t.Fatalf("unexpected dynamic system reminder: %s", rem)
	}

	// Upload extensionless CSV (<= 16 KiB on latest turn) -> inline compact table frozen in turn_entries
	upPath := filepath.Join(tn.UploadsDir, "up_orders")
	if err := docs.WriteCSV(upPath, []string{"Item", "Price"}, [][]string{{"Apple", "5"}}); err != nil {
		t.Fatal(err)
	}
	atts1 := []protocol.ChatAttachmentRef{
		{ID: "up_orders", Name: "orders.csv", Mime: "text/csv", Size: 20},
	}
	_ = SaveMessage(tn, protocol.ChatMessage{
		ID:          "msg_u1",
		Role:        protocol.RoleMsgUser,
		Status:      protocol.StatusComplete,
		CreatedAt:   store.NowMs(),
		Blocks:      []protocol.MessageBlock{{Type: "text", Markdown: "帮我看看这份表"}},
		Attachments: atts1,
	})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{
		ThreadID: store.MainThreadID,
		Role:     "user",
		Content:  FreezeUserTurnContent(tn, "帮我看看这份表", atts1),
		Kind:     "user",
	})
	tn.TurnEntryRev.Add(1)
	hist, _, _, _ := eng.BuildWireContext(tn, store.MainThreadID, "帮我看看这份表")
	if len(hist) < 2 || !strings.Contains(hist[1].Content, "[附件: orders.csv") || !strings.Contains(hist[1].Content, "| Apple | 5 |") {
		t.Fatalf("attachment content not injected into wire context: %+v", hist)
	}

	// Large upload (> 16 KiB) -> Handle-First card (MUST NOT inline full content!)
	bigPath := filepath.Join(tn.UploadsDir, "up_biglog")
	var bigBuf strings.Builder
	for i := 1; i <= 600; i++ {
		if i == 550 {
			bigBuf.WriteString("SECRET_NEEDLE_ROW=424242\n")
		} else {
			bigBuf.WriteString("log line padding 0123456789abcdefghijklmnopqrstuvwxyz\n")
		}
	}
	_ = os.WriteFile(bigPath, []byte(bigBuf.String()), 0o644)
	_, _ = tn.DB.Exec(`INSERT INTO uploads (id, name, mime, size, rel_path, created_at) VALUES ('up_biglog', 'big.log', 'text/plain', ?, 'up_biglog', ?)`, len(bigBuf.String()), store.NowMs())
	atts2 := []protocol.ChatAttachmentRef{
		{ID: "up_biglog", Name: "big.log", Mime: "text/plain", Size: uint64(len(bigBuf.String()))},
	}
	_ = SaveMessage(tn, protocol.ChatMessage{
		ID:          "msg_u2",
		Role:        protocol.RoleMsgUser,
		Status:      protocol.StatusComplete,
		CreatedAt:   store.NowMs() + 10,
		Blocks:      []protocol.MessageBlock{{Type: "text", Markdown: "查一下日志"}},
		Attachments: atts2,
	})
	_, _ = AppendTurnEntry(tn.DB, TurnEntry{
		ThreadID: store.MainThreadID,
		Role:     "user",
		Content:  FreezeUserTurnContent(tn, "查一下日志", atts2),
		Kind:     "user",
	})
	tn.TurnEntryRev.Add(1)
	histBig, _, _, _ := eng.BuildWireContext(tn, store.MainThreadID, "查一下日志")
	last := histBig[len(histBig)-1].Content
	if !strings.Contains(last, "[服务器文件句柄:") || strings.Contains(last, "SECRET_NEEDLE_ROW=424242") {
		t.Fatalf("expected Handle-First card without full body, got: %s", last)
	}
	// Streaming inspect_document(query=...) finds the needle
	hitTxt, err := inspectDocument(tn, "up_biglog", "SECRET_NEEDLE_ROW", 0, 0, 50)
	if err != nil || !strings.Contains(hitTxt, "424242") {
		t.Fatalf("inspectDocument streaming query failed: %q err=%v", hitTxt, err)
	}
	// read_skill reads full built-in manual
	skTxt, _, err := eng.execToolWithContext(context.Background(), tn, store.MainThreadID, protocol.TaskSummary{}, "m1", "read_skill", `{"id":"documents"}`)
	if err != nil || !strings.Contains(skTxt, "documents") {
		t.Fatalf("read_skill failed: %q err=%v", skTxt, err)
	}

	// Subscribe to SSE to capture artifact.published and usage.updated
	sub := tn.Ring.Subscribe()
	defer sub.Close()

	thr := store.MainThreadID
	task := protocol.TaskSummary{TaskID: "task_doc", Title: "生成报告", State: protocol.TaskRunning, StepLabel: "create_office_doc", UpdatedAt: store.NowMs(), ThreadID: &thr}
	resText, cards, err := createOfficeDocTool(tn, thr, task, "msg_a1", map[string]any{
		"format":   "xlsx",
		"filename": "sales.xlsx",
		"title":    "销售表",
		"headers":  []any{"区域", "金额"},
		"rows":     []any{[]any{"华东", "100"}},
	})
	if err != nil || !strings.Contains(resText, "sales.xlsx") || len(cards) != 1 || cards[0].Type != "artifact" || cards[0].ArtifactID == "" {
		t.Fatalf("create_office_doc failed: text=%q cards=%+v err=%v", resText, cards, err)
	}
	var artCount int
	if err := tn.DB.QueryRow(`SELECT COUNT(*) FROM artifacts WHERE id = ?`, cards[0].ArtifactID).Scan(&artCount); err != nil || artCount != 1 {
		t.Fatalf("artifact not persisted: count=%d err=%v", artCount, err)
	}
	if _, err := os.Stat(filepath.Join(tn.ArtDir, cards[0].ArtifactID+"_sales.xlsx")); err != nil {
		t.Fatalf("artifact file missing on disk: %v", err)
	}

	// usage.updated SSE
	eng.recordUsage(tn, u.ID, "deepseek-chat", llm.Usage{UncachedInputTokens: 1000, OutputTokens: 500})

	var sawArtifact, sawUsage bool
	timeout := time.After(500 * time.Millisecond)
	for !(sawArtifact && sawUsage) {
		select {
		case frame := <-sub.C():
			s := string(frame)
			if strings.Contains(s, `"type":"artifact.published"`) && strings.Contains(s, cards[0].ArtifactID) {
				sawArtifact = true
			}
			if strings.Contains(s, `"type":"usage.updated"`) && strings.Contains(s, `"quota"`) && strings.Contains(s, `"usage"`) {
				sawUsage = true
			}
		case <-timeout:
			t.Fatalf("missing SSE events: artifact.published=%v usage.updated=%v", sawArtifact, sawUsage)
		}
	}
}
