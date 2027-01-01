package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/channels"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

func TestOfficeReplyDelivery(t *testing.T) {
	const table = "搜索最低\n\n| 渠道 | 成本 |\n|---|---|\n| 搜索 | 12 元 |\n| 社区 | 20 元 |"
	srv := newScriptedLLMServer(func(int, capturedReq) scriptedStep { return scriptedStep{text: table} })
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())
	for _, ch := range []string{"", "wechat", "feishu", "schedule", "other"} {
		thread := "test_" + ch
		res, err := eng.SendUserMessage(t.Context(), tn, "", protocol.SendMessageRequest{Text: "比较成本", ThreadID: &thread}, ch)
		if err != nil {
			t.Fatal(err)
		}
		waitForTaskDone(t, eng, tn, *res.TaskID, 5*time.Second)
		msgs, err := ListMessages(tn, thread, 5)
		if err != nil || len(msgs) < 2 {
			t.Fatal(err)
		}
		reply := msgs[len(msgs)-1]
		if ch == "" {
			if reply.SourceChannel != nil || reply.Blocks[0].Markdown != table {
				t.Fatal("native content changed")
			}
		} else {
			if reply.SourceChannel == nil || *reply.SourceChannel != ch {
				t.Fatal("missing trusted channel")
			}
			plain := channels.PlainReply(reply.Blocks)
			if strings.Contains(plain, "|") || !strings.Contains(plain, "成本 12 元") {
				t.Fatal(ch, plain)
			}
		}
	}
}

func TestApprovalReturnsCapacityAndRejectsOutbound(t *testing.T) {
	srv := newScriptedLLMServer(func(idx int, _ capturedReq) scriptedStep {
		if idx == 0 {
			return scriptedStep{toolCalls: []llm.ToolCall{{ID: "send1", Name: "send_im_message", Arguments: `{"provider":"wechat","text":"mock only"}`}}}
		}
		return scriptedStep{text: "已取消"}
	})
	defer srv.Close()
	pool, tn := newMockPool(t, srv.srv.URL)
	defer pool.CloseAll()
	eng := NewEngine(llm.NewClient(), nil)
	defer eng.Shutdown(context.Background())
	sent := false
	eng.RunExtraTool = func(context.Context, *store.Tenant, string, string) (string, error) { sent = true; return "", nil }
	decisions := make(chan protocol.DecisionCard, 1)
	eng.OnDecisionOpen = func(_ *store.Tenant, _ string, d protocol.DecisionCard) { decisions <- d }
	res, err := eng.SendUserMessage(t.Context(), tn, "", protocol.SendMessageRequest{Text: "发送测试"}, "")
	if err != nil {
		t.Fatal(err)
	}
	select {
	case d := <-decisions:
		a, h, _, _ := tn.Slots.Snapshot()
		if a+h != 0 || len(d.Options) != 2 || !strings.Contains(d.Body, "mock only") {
			t.Fatal("approval must park and be scoped to one send", d)
		}
		resolveDecisionInTest(t, eng, tn, d.DecisionID, DecisionResolution{Approved: false})
	case <-time.After(3 * time.Second):
		t.Fatal("no decision")
	}
	waitForTaskDone(t, eng, tn, *res.TaskID, 5*time.Second)
	if sent {
		t.Fatal("rejected action executed")
	}
}

func TestDocumentToolReplay(t *testing.T) {
	ids := []string{"up_a", "up_b", "up_c", "up_d"}
	for _, strategy := range []string{"sequential", "parallel_calls", "batch"} {
		t.Run(strategy, func(t *testing.T) {
			var calls []llm.ToolCall
			for _, id := range ids {
				calls = append(calls, llm.ToolCall{ID: id, Name: "inspect_document", Arguments: fmt.Sprintf(`{"upload_id_or_path":%q,"query":"合计"}`, id)})
			}
			srv := newScriptedLLMServer(func(i int, _ capturedReq) scriptedStep {
				if strategy == "sequential" && i < len(ids) {
					return scriptedStep{toolCalls: calls[i : i+1]}
				}
				if strategy == "parallel_calls" && i == 0 {
					return scriptedStep{toolCalls: calls}
				}
				if strategy == "batch" && i == 0 {
					return scriptedStep{toolCalls: []llm.ToolCall{{ID: "all", Name: "inspect_documents", Arguments: `{"upload_ids":["up_a","up_b","up_c","up_d"],"query":"合计"}`}}}
				}
				return scriptedStep{text: "完成"}
			})
			defer srv.Close()
			pool, tn := newMockPool(t, srv.srv.URL)
			defer pool.CloseAll()
			eng := NewEngine(llm.NewClient(), nil)
			defer eng.Shutdown(context.Background())
			for i, id := range ids {
				b := []byte(fmt.Sprintf("部门,金额\n合计,900%d\n", i))
				if err := os.WriteFile(filepath.Join(tn.UploadsDir, id), b, 0600); err != nil {
					t.Fatal(err)
				}
				if _, err := tn.DB.Exec("INSERT INTO uploads VALUES(?,?,?,?,?,?)", id, id+".csv", "text/csv", len(b), id, 1); err != nil {
					t.Fatal(err)
				}
			}
			res, err := eng.SendUserMessage(t.Context(), tn, "", protocol.SendMessageRequest{Text: "比较四份报表的合计"}, "")
			if err != nil {
				t.Fatal(err)
			}
			waitForTaskDone(t, eng, tn, *res.TaskID, 5*time.Second)
			reqs := srv.Requests()
			if len(reqs) < 2 {
				t.Fatal("missing responses")
			}
			final := reqs[len(reqs)-1]
			for i := range ids {
				if !strings.Contains(final.Body, fmt.Sprintf("900%d", i)) {
					t.Fatalf("missing source %d in final request", i)
				}
			}
			var total, reused int
			var previous []byte
			for i, r := range reqs {
				total += len(r.Body)
				// Compare only the stable message history and tool catalog, not HTTP headers.
				prefix, _ := json.Marshal([]any{r.Tools, r.Messages})
				if i > 0 {
					n := 0
					for n < min(len(previous), len(prefix)) && previous[n] == prefix[n] {
						n++
					}
					if n < len(previous)-2 {
						t.Fatalf("prefix drift at %d / %d", n, len(previous))
					}
					reused += n
				}
				previous = bytes.Clone(prefix)
			}
			t.Logf("%s requests=%d JSON bytes=%d repeated message/catalog prefix bytes=%d", strategy, len(reqs), total, reused)
			if _, err := inspectUploads(t.Context(), tn, `{"upload_ids":["../secret","up_a"]}`); err == nil {
				t.Fatal("path accepted")
			}
		})
	}
}

func TestRollingCheckpoint(t *testing.T) {
	s := strings.Repeat("- [assistant] "+strings.Repeat("x", 100)+"\n", 25)
	entries := []TurnEntry{{Role: "user", Content: "只排除全额退款"}, {Role: "assistant", ToolCalls: []llm.ToolCall{{Name: "inspect_document", ID: "a", Arguments: "private"}}}, {Role: "tool", ToolCallID: "a", Content: "error: private", Seq: 30}}
	out := summarizeEntries(s, entries)
	if !strings.Contains(out, "只排除全额退款") || !strings.Contains(out, "failed #30") || strings.Contains(out, "private") || len([]rune(out)) > 2400 {
		t.Fatal("lost correction, provenance or budget")
	}
}
