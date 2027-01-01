// Package httpapi wires all OKA v2 routes over Go stdlib net/http ServeMux
// with gzip middleware, CSP frame-ancestors, RBAC, SSE streaming, pooled 64 KiB
// file streaming, and static SPA fallback.
package httpapi

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/agent"
	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/automation"
	"github.com/wuonhai/oka/internal/channels"
	"github.com/wuonhai/oka/internal/config"
	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

const Version = "2.0.0"

var copyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 64*1024)
		return &b
	},
}

var gzipPool = sync.Pool{
	New: func() any {
		w, _ := gzip.NewWriterLevel(io.Discard, gzip.BestSpeed)
		return w
	},
}

var jsonBufPool = sync.Pool{
	New: func() any {
		return bytes.NewBuffer(make([]byte, 0, 512))
	},
}

type Server struct {
	Cfg         config.AppConfig
	Pool        *store.Pool
	Accounts    auth.AccountStore
	Signer      *auth.TokenSigner
	Limiter     *auth.LoginRateLimiter
	LLM                *llm.Client
	Agent              *agent.Engine
	Channels           *channels.Gateway
	BusyQueue          *automation.BusyQueue
	InboundWaitTimeout time.Duration
	Static             string
	Routes             []string
	extractTaskReply   func(tn *store.Tenant, thr, tid string) string
	healthBytes        []byte
	unauthBootstrapBytes       []byte
	defaultLocalBootstrapBytes []byte
	mux                        *http.ServeMux
}

type AuthCtx struct {
	Authenticated     bool
	AccountID         string
	Username          string
	Role              protocol.AccountRole
	AuthMode          protocol.AuthMode
	WorkspaceID       string
	ModelConfigLocked bool
	Quota             *protocol.AccountQuotaView
	ExpiresAtMs       *int64
	SessionJTI        string
	IsEmbed           bool
	EmbedScopes       []string
}

func NewServer(cfg config.AppConfig, pool *store.Pool, accs auth.AccountStore, signer *auth.TokenSigner, staticDir string) *Server {
	mockEnabled := cfg.Mode == protocol.ServerModeLocal
	if cfg.ChannelMockEnabled != nil {
		mockEnabled = *cfg.ChannelMockEnabled
	}
	llmClient := llm.NewClient()
	eng := agent.NewEngine(llmClient, accs)
	var srvRef *Server
	eng.ExtraTools = []llm.ToolSpec{
		{
			Name:        "call_connector",
			Description: "Call or probe an installed workspace connector by ID and optional MCP tool/method name",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"id":     map[string]any{"type": "string"},
					"method": map[string]any{"type": "string"},
					"params": map[string]any{"type": "object"},
				},
				"required": []string{"id"},
			},
		},
		{
			Name:        "manage_schedule",
			Description: "Create, list, pause, or delete an AlwaysOn schedule",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action":         map[string]any{"type": "string", "enum": []string{"create", "list", "pause", "resume", "delete"}},
					"id":             map[string]any{"type": "string"},
					"title":          map[string]any{"type": "string"},
					"prompt":         map[string]any{"type": "string"},
					"kind":           map[string]any{"type": "string", "enum": []string{"once", "daily", "weekdays", "weekly", "monthly", "cron"}},
					"expression":     map[string]any{"type": "string"},
					"timezone":       map[string]any{"type": "string"},
					"deliveryTarget": map[string]any{"type": "string"},
					"autoDeliverIm":  map[string]any{"type": "boolean"},
					"activeHours": map[string]any{
						"type": "object",
						"properties": map[string]any{
							"start": map[string]any{"type": "string"},
							"end":   map[string]any{"type": "string"},
						},
					},
				},
				"required": []string{"action"},
			},
		},
		{
			Name:        "tool_search",
			Description: "Search enabled MCP connector tools and on-demand IM notification tools (list_im_channels, send_im_message)",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"query": map[string]any{"type": "string"},
					"regex": map[string]any{"type": "string"},
					"limit": map[string]any{"type": "integer"},
				},
			},
		},
		{
			Name:        "manage_todo",
			Description: "Create, list, complete, or delete workspace todo items",
			Parameters: map[string]any{
				"type": "object",
				"properties": map[string]any{
					"action": map[string]any{"type": "string", "enum": []string{"create", "list", "done", "delete"}},
					"id":     map[string]any{"type": "string"},
					"title":  map[string]any{"type": "string"},
					"note":   map[string]any{"type": "string"},
				},
				"required": []string{"action"},
			},
		},
	}
	eng.RunExtraTool = func(ctx context.Context, tn *store.Tenant, name, argsJSON string) (string, error) {
		var args map[string]any
		if strings.TrimSpace(argsJSON) != "" {
			if err := json.Unmarshal([]byte(argsJSON), &args); err != nil {
				return "", err
			}
		}
		str := func(k string) string {
			if v, ok := args[k].(string); ok {
				return strings.TrimSpace(v)
			}
			return ""
		}
		switch name {
		case "manage_schedule":
			switch str("action") {
			case "list":
				rows, err := tn.Reader().Query(`SELECT id, title, kind, expression, status, next_run_at FROM schedules ORDER BY created_at DESC LIMIT 50`)
				if err != nil {
					return "", err
				}
				defer rows.Close()
				var lines []string
				for rows.Next() {
					var id, title, k, st, expr string
					var nxt *int64
					if rows.Scan(&id, &title, &k, &expr, &st, &nxt) == nil {
						lines = append(lines, id+" | "+title+" | "+k+" "+expr+" | "+st)
					}
				}
				if len(lines) == 0 {
					return "当前无定时任务。", nil
				}
				return strings.Join(lines, "\n"), nil
			case "create":
				tz := str("timezone")
				if tz == "" {
					tz = "Asia/Shanghai"
				}
				now := store.NowMs()
				k := protocol.ScheduleKind(str("kind"))
				nxt, err := automation.ComputeNextRunAt(k, str("expression"), tz, now)
				if err != nil {
					return "", err
				}
				id := shortID("sch")
				title := str("title")
				prompt := str("prompt")
				if prompt == "" {
					prompt = title
				}
				var deliveryPtr *string
				if dt := str("deliveryTarget"); dt != "" {
					deliveryPtr = &dt
				}
				var ahJSON *string
				if rawAH, ok := args["activeHours"].(map[string]any); ok {
					start, _ := rawAH["start"].(string)
					end, _ := rawAH["end"].(string)
					ah := &protocol.ActiveHours{Start: strings.TrimSpace(start), End: strings.TrimSpace(end)}
					if err := automation.ValidateActiveHours(ah); err != nil {
						return "", err
					}
					b, _ := json.Marshal(ah)
					sv := string(b)
					ahJSON = &sv
				}
				autoIM := 1
				if b, ok := args["autoDeliverIm"].(bool); ok && !b {
					autoIM = 0
				}
				_, err = tn.DB.Exec(
					`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, delivery_target, active_hours_json, auto_deliver_im, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
					id, title, prompt, string(k), str("expression"), tz, nxt, deliveryPtr, ahJSON, autoIM, now,
				)
				if err != nil {
					return "", err
				}
				pool.RefreshTenantScheduleWakeup(tn)
				_, _ = tn.Ring.PublishDurable(tn.DB, "schedule.changed", map[string]any{"schedule_id": id, "action": "created"})
				return "已创建定时任务 " + id + " (" + title + ")", nil
			case "pause", "resume":
				st := "paused"
				if str("action") == "resume" {
					st = "active"
				}
				_, _ = tn.DB.Exec(`UPDATE schedules SET status=? WHERE id=?`, st, str("id"))
				if st == "paused" && srvRef != nil && srvRef.BusyQueue != nil {
					srvRef.BusyQueue.Remove(tn.WorkspaceID, str("id"))
				}
				pool.RefreshTenantScheduleWakeup(tn)
				return "已更新状态为 " + st, nil
			case "delete":
				_, _ = tn.DB.Exec(`DELETE FROM schedules WHERE id=?`, str("id"))
				if srvRef != nil && srvRef.BusyQueue != nil {
					srvRef.BusyQueue.Remove(tn.WorkspaceID, str("id"))
				}
				pool.RefreshTenantScheduleWakeup(tn)
				return "已删除定时任务 " + str("id"), nil
			default:
				return "", errors.New("unsupported manage_schedule action")
			}
		case "manage_todo":
			switch str("action") {
			case "list":
				rows, err := tn.Reader().Query(`SELECT id, title, status FROM todos ORDER BY created_at DESC LIMIT 50`)
				if err != nil {
					return "", err
				}
				defer rows.Close()
				var lines []string
				for rows.Next() {
					var id, title, st string
					if rows.Scan(&id, &title, &st) == nil {
						lines = append(lines, id+" | "+title+" | "+st)
					}
				}
				if len(lines) == 0 {
					return "当前无待办项。", nil
				}
				return strings.Join(lines, "\n"), nil
			case "create":
				id := shortID("todo")
				title := str("title")
				note := str("note")
				var np *string
				if note != "" {
					np = &note
				}
				_, err := tn.DB.Exec(`INSERT INTO todos (id, title, note, status, created_at) VALUES (?, ?, ?, 'open', ?)`, id, title, np, store.NowMs())
				if err != nil {
					return "", err
				}
				_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": id, "action": "created"})
				return "已创建待办 " + id + " (" + title + ")", nil
			case "done":
				now := store.NowMs()
				_, _ = tn.DB.Exec(`UPDATE todos SET status='done', completed_at=? WHERE id=?`, now, str("id"))
				_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": str("id"), "action": "updated"})
				return "已完成待办 " + str("id"), nil
			case "delete":
				_, _ = tn.DB.Exec(`DELETE FROM todos WHERE id=?`, str("id"))
				_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": str("id"), "action": "deleted"})
				return "已删除待办 " + str("id"), nil
			default:
				return "", errors.New("unsupported manage_todo action")
			}
		case "call_connector":
			var params map[string]any
			if p, ok := args["params"].(map[string]any); ok {
				params = p
			}
			res := extensions.CallConnector(ctx, tn, str("id"), str("method"), params)
			b, _ := json.Marshal(res)
			return string(b), nil
		case "tool_search":
			lim := 8
			if lv, ok := args["limit"].(float64); ok {
				lim = int(lv)
			}
			toolsFound, err := extensions.SearchTools(tn, str("query"), str("regex"), lim)
			if err != nil {
				return "", err
			}
			b, _ := json.Marshal(toolsFound)
			return string(b), nil
		case "list_im_channels":
			var list []string
			if srvRef != nil && srvRef.Channels != nil {
				list = srvRef.Channels.ConnectedProvidersForTenant(tn)
			} else {
				list = []string{}
			}
			b, _ := json.Marshal(map[string]any{"channels": list})
			return string(b), nil
		case "send_im_message":
			if srvRef == nil || srvRef.Channels == nil {
				return "", errors.New("IM channel gateway unavailable")
			}
			safePath := ""
			if rawFP := str("filePath"); rawFP != "" {
				vp, err := extensions.ValidateTenantFilePath(tn, rawFP)
				if err != nil {
					return "", err
				}
				safePath = vp
			}
			return srvRef.Channels.SendToChannel(ctx, tn, str("provider"), str("text"), safePath)
		default:
			return "", errors.New("unknown extra tool: " + name)
		}
	}
	chGW := channels.NewGateway(mockEnabled)
	chGW.OpenTenant = pool.Open
	chGW.AcquireTenant = pool.Acquire
	chGW.StartInbound = func(ctx context.Context, tn *store.Tenant, accountID, provider, text string) (string, string, error) {
		res, err := eng.SendUserMessage(ctx, tn, accountID, protocol.SendMessageRequest{Text: text}, provider)
		if err != nil {
			return "", "", err
		}
		tid := ""
		if res.TaskID != nil {
			tid = *res.TaskID
		}
		return res.MessageID, tid, nil
	}
	formatTableMD := func(b protocol.MessageBlock) string {
		if len(b.Headers) == 0 && len(b.Rows) == 0 {
			return ""
		}
		esc := func(c string) string {
			c = strings.ReplaceAll(c, "\r\n", " ")
			c = strings.ReplaceAll(c, "\n", " ")
			return strings.ReplaceAll(c, "|", `\|`)
		}
		var sb strings.Builder
		if b.Title != nil && strings.TrimSpace(*b.Title) != "" {
			sb.WriteString("### ")
			sb.WriteString(strings.TrimSpace(*b.Title))
			sb.WriteString("\n\n")
		}
		headers := b.Headers
		if len(headers) == 0 && len(b.Rows) > 0 {
			headers = make([]string, len(b.Rows[0]))
		}
		sep := make([]string, len(headers))
		escH := make([]string, len(headers))
		for i, h := range headers {
			escH[i] = esc(h)
			sep[i] = "---"
		}
		sb.WriteString("| " + strings.Join(escH, " | ") + " |\n")
		sb.WriteString("| " + strings.Join(sep, " | ") + " |")
		for _, row := range b.Rows {
			cells := make([]string, len(headers))
			for i := range headers {
				if i < len(row) {
					cells[i] = esc(row[i])
				}
			}
			sb.WriteString("\n| " + strings.Join(cells, " | ") + " |")
		}
		return sb.String()
	}
	extractTaskReply := func(tn *store.Tenant, thr, tid string) string {
		msgs, _ := agent.ListMessages(tn, thr, 100)
		for i := len(msgs) - 1; i >= 0; i-- {
			m := msgs[i]
			if m.Role == protocol.RoleMsgAssistant && m.TaskID != nil && *m.TaskID == tid {
				var parts []string
				for _, b := range m.Blocks {
					switch b.Type {
					case "text":
						if strings.TrimSpace(b.Markdown) != "" {
							parts = append(parts, b.Markdown)
						}
					case "table":
						if tbl := formatTableMD(b); tbl != "" {
							parts = append(parts, tbl)
						}
					}
				}
				return strings.Join(parts, "\n\n")
			}
		}
		return "（已完成）"
	}
	runInboundWait := func(ctx context.Context, tn *store.Tenant, accountID, provider, text string, attachments []protocol.ChatAttachmentRef) (channels.InboundChatResult, error) {
		res, err := eng.SendUserMessage(ctx, tn, accountID, protocol.SendMessageRequest{Text: text, Attachments: attachments}, provider)
		if err != nil {
			return channels.InboundChatResult{}, err
		}
		tid := ""
		if res.TaskID != nil {
			tid = *res.TaskID
		}
		thr := store.MainThreadID
		if res.ThreadID != nil && *res.ThreadID != "" {
			thr = *res.ThreadID
		}
		waitTimeout := 10 * time.Minute
		if srvRef != nil && srvRef.InboundWaitTimeout > 0 {
			waitTimeout = srvRef.InboundWaitTimeout
		}
		waitCtx, cancel := context.WithTimeout(ctx, waitTimeout)
		defer cancel()
		if !eng.WaitTask(waitCtx, tid) {
			if provider == "wechat" {
				wsID := tn.WorkspaceID
				go func() {
					lateCtx, lateCancel := context.WithTimeout(context.Background(), 10*time.Minute)
					defer lateCancel()
					if !eng.WaitTask(lateCtx, tid) {
						return
					}
					lateTenant, rel, aerr := pool.Acquire(wsID)
					if aerr != nil {
						return
					}
					reply := extractTaskReply(lateTenant, thr, tid)
					rel()
					if strings.TrimSpace(reply) != "" {
						chGW.PushWechatText(wsID, reply)
					}
				}()
				return channels.InboundChatResult{
					MessageID: res.MessageID,
					TaskID:    tid,
					ReplyText: "当前任务仍在后台深度思考处理中，完成后会自动把完整结果发送到微信（也可在 OKA 网页端实时查看）。",
				}, nil
			}
			return channels.InboundChatResult{MessageID: res.MessageID, TaskID: tid, ReplyText: "（处理超时，请稍后在 OKA 聊天页查看完整结果）"}, nil
		}
		return channels.InboundChatResult{MessageID: res.MessageID, TaskID: tid, ReplyText: extractTaskReply(tn, thr, tid)}, nil
	}
	chGW.WaitInbound = func(ctx context.Context, tn *store.Tenant, accountID, provider, text string) (channels.InboundChatResult, error) {
		return runInboundWait(ctx, tn, accountID, provider, text, nil)
	}
	chGW.WaitInboundWithAttachments = runInboundWait
	chGW.BuildChannelAck = eng.GenerateChannelAck
	eng.OnDecisionOpen = func(tn *store.Tenant, sourceChannel string, d protocol.DecisionCard) {
		if sourceChannel == "wechat" {
			go chGW.NotifyWechatDecision(tn.WorkspaceID, d)
		}
	}
	chGW.ResolvePendingDecision = func(_ context.Context, tn *store.Tenant, replyText string) (string, bool, error) {
		var decID, optsJSON string
		if err := tn.DB.QueryRow(`SELECT decision_id, options_json FROM decisions WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1`).Scan(&decID, &optsJSON); err != nil {
			return "", false, nil
		}
		var opts []protocol.DecisionOption
		_ = json.Unmarshal([]byte(optsJSON), &opts)
		optID, matched := agent.ParseApprovalReply(replyText, opts)
		if !matched {
			return "", false, nil
		}
		d, _, code, msg := resolveDecisionWithAgent(eng, tn, decID, optID, "", false)
		if code != http.StatusOK {
			return "", false, errors.New(msg)
		}
		lbl := msg
		if d.ResolutionLabel != nil && *d.ResolutionLabel != "" {
			lbl = *d.ResolutionLabel
		}
		return lbl, true, nil
	}
	if accs != nil {
		chGW.OnBindPersist = func(ctx context.Context, accountID, provider, extID, displayName string) {
			_ = accs.UpsertChannelBinding(ctx, auth.ChannelBinding{
				AccountID:      accountID,
				Provider:       provider,
				ExternalUserID: extID,
				DisplayName:    displayName,
				UpdatedAt:      store.NowMs(),
			})
		}
	}
	healthBytes := []byte(`{"mode":"` + string(cfg.Mode) + `","ok":true,"version":"` + Version + `"}`)
	unauthBootstrapBytes := []byte(`{"version":"` + Version + `","serverMode":"server","capabilities":{"multiUser":true,"localCua":false,"localFsWatcher":false},"profile":{"userName":"","assistantName":"oka","communicationStyle":"concise","onboardingCompleted":false},"authMode":"account_hosted","modelConfigLocked":true,"embedEnabled":true}`)
	defaultLocalBootstrapBytes := []byte(`{"version":"` + Version + `","serverMode":"local","capabilities":{"multiUser":false,"localCua":false,"localFsWatcher":true},"profile":{"userName":"你","assistantName":"oka","communicationStyle":"concise","onboardingCompleted":true},"workspaceId":"` + store.DefaultLocalWorkspaceID + `","role":"owner","authMode":"local_byok","embedEnabled":true}`)
	s := &Server{
		Cfg:                        cfg,
		Pool:                       pool,
		Accounts:                   accs,
		Signer:                     signer,
		Limiter:                    auth.NewLoginRateLimiter(8, 60_000),
		LLM:                        llmClient,
		Agent:                      eng,
		Channels:                   chGW,
		BusyQueue:                  automation.NewBusyQueue(),
		InboundWaitTimeout:         10 * time.Minute,
		Static:                     staticDir,
		extractTaskReply:           extractTaskReply,
		healthBytes:                healthBytes,
		unauthBootstrapBytes:       unauthBootstrapBytes,
		defaultLocalBootstrapBytes: defaultLocalBootstrapBytes,
		mux:                        http.NewServeMux(),
	}
	srvRef = s
	eng.OnTurnIdle = func(wsID, threadID string) {
		if srvRef == nil || srvRef.BusyQueue == nil {
			return
		}
		drained := srvRef.BusyQueue.Drain(wsID, threadID)
		if len(drained) == 0 {
			return
		}
		tn, rel, err := pool.Acquire(wsID)
		if err != nil {
			return
		}
		defer rel()
		nowMs := store.NowMs()
		for _, sc := range drained {
			tid, mid, derr := srvRef.DispatchScheduledTask(context.Background(), tn, sc)
			outcome := "ok"
			summary := "已从繁忙队列补发执行：" + sc.Title
			var tidPtr, midPtr, ecPtr *string
			if tid != "" {
				tidPtr = &tid
			}
			if mid != "" {
				midPtr = &mid
			}
			if errors.Is(derr, automation.ErrScheduleQueuedBusy) {
				outcome = "queued_busy"
				summary = "对话再次繁忙，已重新排队"
			} else if derr != nil {
				outcome = "error"
				ec := "DISPATCH_ERROR"
				ecPtr = &ec
				summary = derr.Error()
			}
			_, _ = tn.DB.Exec(
				`INSERT INTO schedule_runs (id, schedule_id, ran_at, outcome, summary, scheduled_for, task_id, message_id, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				shortID("run"), sc.ID, nowMs, outcome, summary, sc.NextRunAt, tidPtr, midPtr, ecPtr,
			)
		}
	}
	s.registerRoutes()
	return s
}

// DispatchScheduledTask routes a due schedule to its target thread, queuing into
// BusyQueue if the thread is busy, injecting an anti-double-send hint when auto IM
// delivery is enabled, and pushing the final reply to bound IM channels on completion.
func (s *Server) DispatchScheduledTask(ctx context.Context, tn *store.Tenant, sc protocol.Schedule) (string, string, error) {
	threadID := store.MainThreadID
	if sc.DeliveryTarget != nil {
		if dt := strings.TrimSpace(*sc.DeliveryTarget); strings.HasPrefix(dt, "thr_") {
			threadID = dt
		}
	}
	if s.Agent.IsThreadBusy(tn.WorkspaceID, threadID) {
		if s.BusyQueue != nil {
			s.BusyQueue.Enqueue(tn.WorkspaceID, threadID, sc)
		}
		return "", "", automation.ErrScheduleQueuedBusy
	}
	autoDeliver := sc.AutoDeliverIM == nil || *sc.AutoDeliverIM
	connected := []string{}
	if s.Channels != nil {
		connected = s.Channels.ConnectedProvidersForTenant(tn)
	}
	prompt := sc.Prompt
	if autoDeliver && len(connected) > 0 {
		prompt += "\n\n[系统提示：本定时任务完成后系统将自动把你的最终回复推送至已绑定的 IM 渠道，请勿再重复调用 send_im_message 推送相同内容。]"
	}
	resp, err := s.Agent.SendUserMessage(ctx, tn, tn.GetAccountID(), protocol.SendMessageRequest{
		Text:     prompt,
		ThreadID: &threadID,
	}, "schedule")
	if err != nil {
		return "", "", err
	}
	tid := ""
	if resp.TaskID != nil {
		tid = *resp.TaskID
	}
	if autoDeliver && len(connected) > 0 && tid != "" && s.Channels != nil {
		wsID := tn.WorkspaceID
		title := sc.Title
		go func() {
			waitCtx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
			defer cancel()
			if !s.Agent.WaitTask(waitCtx, tid) {
				return
			}
			lateTenant, rel, aerr := s.Pool.Acquire(wsID)
			if aerr != nil {
				return
			}
			reply := ""
			if s.extractTaskReply != nil {
				reply = s.extractTaskReply(lateTenant, threadID, tid)
			}
			rel()
			if strings.TrimSpace(reply) != "" {
				s.Channels.PushToBoundChannels(wsID, title, reply)
			}
		}()
	}
	return tid, resp.MessageID, nil
}

func (s *Server) handle(pattern string, fn http.HandlerFunc) {
	s.Routes = append(s.Routes, pattern)
	s.mux.HandleFunc(pattern, fn)
}

func (s *Server) registerRoutes() {
	// System & SSE
	s.handle("GET /health", s.handleHealth)
	s.handle("GET /v1/bootstrap", s.handleBootstrap)
	s.handle("GET /v1/events", s.handleSSEEvents)
	s.handle("GET /v1/workspace/status", s.handleWorkspaceStatus)

	// Auth & Admin & Profile
	s.handle("POST /v1/auth/register", s.handleRegister)
	s.handle("POST /v1/auth/login", s.handleLogin)
	s.handle("POST /v1/auth/logout", s.handleLogout)
	s.handle("GET /v1/auth/me", s.handleMe)
	s.handle("POST /v1/auth/embed-token", s.handleIssueEmbedToken)
	s.handle("POST /v1/auth/download-ticket", s.handleIssueDownloadTicket)
	s.handle("GET /v1/admin/users", s.handleAdminListUsers)
	s.handle("POST /v1/admin/users", s.handleAdminCreateUser)
	s.handle("PATCH /v1/admin/users/{id}", s.handleAdminUpdateUser)
	s.handle("DELETE /v1/admin/users/{id}", s.handleAdminDeleteUser)
	s.handle("POST /v1/admin/users/{id}/password", s.handleAdminResetPassword)
	s.handle("PATCH /v1/admin/users/{id}/quota", s.handleAdminSetQuota)
	s.handle("POST /v1/admin/users/{id}/quota", s.handleAdminSetQuota)
	s.handle("GET /v1/profile", s.handleGetProfile)
	s.handle("PATCH /v1/profile", s.handlePatchProfile)

	// Chat, Threads, Search, Reactions, Tasks, Decisions, Snapshots
	s.handle("GET /v1/chat/snapshot", s.handleChatSnapshot)
	s.handle("GET /v1/chat/search", s.handleSearch)
	s.handle("POST /v1/chat/send", s.handleChatSend)
	s.handle("POST /v1/chat/stop", s.handleChatStop)
	s.handle("POST /v1/chat/compact", s.handleChatCompact)
	s.handle("POST /v1/chat/reset", s.handleChatReset)
	s.handle("GET /v1/threads", s.handleListThreads)
	s.handle("POST /v1/threads", s.handleCreateThread)
	s.handle("PATCH /v1/threads/{id}", s.handleUpdateThread)
	s.handle("DELETE /v1/threads/{id}", s.handleDeleteThread)
	s.handle("GET /v1/threads/{id}/messages", s.handleThreadMessages)
	s.handle("GET /v1/search", s.handleSearch)
	s.handle("POST /v1/messages/{id}/reactions", s.handleToggleReaction)
	s.handle("PUT /v1/messages/{id}/reactions/me", s.handleSetMyReaction)
	s.handle("GET /v1/tasks", s.handleListTasks)
	s.handle("POST /v1/tasks/{id}/inbox/{inbox_id}/promote", s.handlePromoteInbox)
	s.handle("POST /v1/decisions/{id}/resolve", s.handleResolveDecision)
	s.handle("GET /v1/snapshots", s.handleListSnapshots)
	s.handle("POST /v1/snapshots/{id}/restore", s.handleRestoreSnapshot)

	// Uploads & Artifacts
	s.handle("POST /v1/uploads", s.handleUpload)
	s.handle("GET /v1/uploads/{id}", s.handleGetUpload)
	s.handle("DELETE /v1/uploads/{id}", s.handleDeleteUpload)
	s.handle("GET /v1/artifacts", s.handleListArtifacts)
	s.handle("POST /v1/artifacts/batch-delete", s.handleBatchDeleteArtifacts)
	s.handle("DELETE /v1/artifacts/{id}", s.handleDeleteArtifact)
	s.handle("GET /v1/artifacts/{id}/preview", s.handlePreviewArtifact)
	s.handle("GET /v1/artifacts/{id}/download", s.handleDownloadArtifact)

	// Schedules, Todos, Watchers
	s.handle("GET /v1/schedules", s.handleListSchedules)
	s.handle("POST /v1/schedules", s.handleCreateSchedule)
	s.handle("PATCH /v1/schedules/{id}", s.handleUpdateSchedule)
	s.handle("DELETE /v1/schedules/{id}", s.handleDeleteSchedule)
	s.handle("GET /v1/schedules/{id}/runs", s.handleScheduleRuns)
	s.handle("GET /v1/todos", s.handleListTodos)
	s.handle("POST /v1/todos", s.handleCreateTodo)
	s.handle("PATCH /v1/todos/{id}", s.handleUpdateTodo)
	s.handle("DELETE /v1/todos/{id}", s.handleDeleteTodo)
	s.handle("GET /v1/watchers", s.handleListWatchers)
	s.handle("POST /v1/watchers", s.handleCreateWatcher)
	s.handle("POST /v1/watchers/dry-run", s.handleDryRunWatcher)
	s.handle("PATCH /v1/watchers/{id}", s.handleUpdateWatcher)
	s.handle("DELETE /v1/watchers/{id}", s.handleDeleteWatcher)
	s.handle("GET /v1/watchers/{id}/history", s.handleWatcherHistory)

	// Memory
	s.handle("GET /v1/memory/docs", s.handleListMemoryDocs)
	s.handle("GET /v1/memory/docs/{path...}", s.handleReadMemoryDoc)
	s.handle("PUT /v1/memory/docs/{path...}", s.handleWriteMemoryDoc)
	s.handle("DELETE /v1/memory/docs/{path...}", s.handleDeleteMemoryDoc)
	s.handle("GET /v1/memory/search", s.handleSearchMemory)
	s.handle("POST /v1/memory/reflect", s.handleReflectMemory)
	s.handle("GET /v1/memory/snapshots", s.handleListMemorySnapshots)
	s.handle("POST /v1/memory/snapshots/{id}/rollback", s.handleRollbackMemory)

	// Models & Usage (ALL /v1/models/* locked to Owner/Admin in server mode)
	s.handle("GET /v1/models/providers", s.handleListProviders)
	s.handle("POST /v1/models/providers", s.handleUpsertProvider)
	s.handle("POST /v1/models/providers/import", s.handleImportProviders)
	s.handle("PUT /v1/models/providers", s.handleUpsertProvider)
	s.handle("PUT /v1/models/providers/{id}", s.handleUpsertProviderByID)
	s.handle("DELETE /v1/models/providers/{id}", s.handleDeleteProvider)
	s.handle("POST /v1/models/providers/{id}/test", s.handleTestProvider)
	s.handle("POST /v1/models/discover", s.handleDiscoverModels)
	s.handle("GET /v1/models/routing", s.handleGetRouting)
	s.handle("PUT /v1/models/routing", s.handlePutRouting)
	s.handle("GET /v1/models/compaction", s.handleGetCompaction)
	s.handle("PUT /v1/models/compaction", s.handlePutCompaction)
	s.handle("GET /v1/usage/report", s.handleUsageReport)

	// Extensions & Market & Vault (NO /v1/mcp/servers* per v2 cleanup)
	s.handle("GET /v1/connectors", s.handleListConnectors)
	s.handle("POST /v1/connectors", s.handleUpsertConnector)
	s.handle("POST /v1/connectors/parse-mcp", s.handleParseMCP)
	s.handle("POST /v1/connectors/import-mcp", s.handleImportMCP)
	s.handle("GET /v1/connectors/{id}", s.handleGetConnector)
	s.handle("DELETE /v1/connectors/{id}", s.handleDeleteConnector)
	s.handle("POST /v1/connectors/{id}/toggle", s.handleToggleConnector)
	s.handle("POST /v1/connectors/{id}/test", s.handleTestConnector)
	s.handle("GET /v1/market/connectors", s.handleListMarket)
	s.handle("POST /v1/market/connectors/install", s.handleInstallMarket)
	s.handle("GET /v1/market/connectors/{id}", s.handleGetMarket)
	s.handle("DELETE /v1/market/connectors/{id}", s.handleUninstallMarket)
	s.handle("GET /v1/skills", s.handleListSkills)
	s.handle("POST /v1/skills", s.handleUpsertSkill)
	s.handle("POST /v1/skills/import", s.handleImportSkill)
	s.handle("GET /v1/skills/{id}", s.handleGetSkill)
	s.handle("GET /v1/skills/{id}/files/{path...}", s.handleReadSkillFile)
	s.handle("DELETE /v1/skills/{id}", s.handleDeleteSkill)
	s.handle("POST /v1/skills/{id}/toggle", s.handleToggleSkill)
	s.handle("GET /v1/plugins", s.handleListPlugins)
	s.handle("POST /v1/plugins/import", s.handleImportPlugin)
	s.handle("GET /v1/plugins/{id}", s.handleGetPlugin)
	s.handle("POST /v1/plugins/{id}/toggle", s.handleTogglePlugin)
	s.handle("DELETE /v1/plugins/{id}", s.handleDeletePlugin)
	s.handle("GET /v1/plugins/{id}/assets/{path...}", s.handleReadPluginAsset)
	s.handle("GET /v1/vault/secrets", s.handleListVault)
	s.handle("PUT /v1/vault/secrets/{name}", s.handlePutVault)
	s.handle("DELETE /v1/vault/secrets/{name}", s.handleDeleteVault)

	// Policy & Channels
	s.handle("GET /v1/sandbox/policy", s.handleGetSandbox)
	s.handle("PUT /v1/sandbox/policy", s.handlePutSandbox)
	s.handle("GET /v1/sandbox/status", s.handleGetSandboxStatus)
	s.handle("POST /v1/sandbox/test", s.handleTestSandbox)
	s.handle("GET /v1/triage/policy", s.handleGetTriage)
	s.handle("PUT /v1/triage/policy", s.handlePutTriage)
	s.handle("GET /v1/channels", s.handleListChannels)
	s.handle("POST /v1/channels/{id}/toggle", s.handleToggleChannel)
	s.handle("GET /v1/channels/{provider}/config", s.handleGetChannelConfig)
	s.handle("PUT /v1/channels/{provider}/config", s.handlePutChannelConfig)
	s.handle("POST /v1/channels/{provider}/qr/start", s.handleStartChannelQR)
	s.handle("GET /v1/channels/{provider}/qr/{session_id}", s.handleGetChannelQR)
	s.handle("POST /v1/channels/{provider}/disconnect", s.handleDisconnectChannel)
	s.handle("POST /v1/channels/mock/{provider}/simulate", s.handleSimulateChannelMock)

	// Governor
	s.handle("POST /v1/governor/trigger", s.handleGovernorTrigger)
	s.handle("POST /v1/governor/decide", s.handleGovernorDecide)
	s.handle("POST /v1/governor/handback", s.handleGovernorHandback)
	s.handle("POST /v1/governor/report", s.handleGovernorReport)
	s.handle("GET /v1/governor/policy", s.handleGetGovernorPolicy)
	s.handle("PUT /v1/governor/policy", s.handlePutGovernorPolicy)
	s.handle("POST /v1/governor/pause", s.handlePauseGovernor)
	s.handle("GET /v1/governor/tickets", s.handleListGovernorTickets)
	s.handle("GET /v1/governor/evals", s.handleListGovernorEvals)

	// Catch-all: unknown /v1 or /v1/* -> JSON 404; everything else -> SPA static hosting
	s.mux.HandleFunc("/", s.handleFallback)
}

type tenantScopeKey struct{}

type tenantScope struct {
	mu       sync.Mutex
	releases []func()
}

func (ts *tenantScope) add(fn func()) {
	if fn == nil {
		return
	}
	ts.mu.Lock()
	ts.releases = append(ts.releases, fn)
	ts.mu.Unlock()
}

func (ts *tenantScope) releaseAll() {
	ts.mu.Lock()
	fns := ts.releases
	ts.releases = nil
	ts.mu.Unlock()
	for i := len(fns) - 1; i >= 0; i-- {
		fns[i]()
	}
}

func isAllowedOrigin(origin, host string, allowlist []string) bool {
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return false
	}
	if strings.EqualFold(u.Host, host) {
		return true
	}
	norm := strings.TrimRight(strings.ToLower(origin), "/")
	for _, a := range allowlist {
		if norm == strings.TrimRight(strings.ToLower(strings.TrimSpace(a)), "/") {
			return true
		}
	}
	return false
}

func (s *Server) Handler() http.Handler {
	csp := s.Cfg.CSPHeader()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("httpapi panic recovered on %s %s: %v", r.Method, r.URL.Path, rec)
				writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "internal server error", "code": "INTERNAL_ERROR"})
			}
		}()

		h := w.Header()
		h.Set("Content-Security-Policy", csp)
		h.Set("X-Content-Type-Options", "nosniff")

		origin := strings.TrimSpace(r.Header.Get("Origin"))
		if origin != "" {
			if isAllowedOrigin(origin, r.Host, s.Cfg.AllowedOrigins) {
				h.Set("Access-Control-Allow-Origin", origin)
				h.Add("Vary", "Origin")
				h.Set("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS")
				h.Set("Access-Control-Allow-Headers", "Authorization,Content-Type,Last-Event-ID,X-Oka-Workspace,X-Oka-Embed-Secret")
			} else if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusForbidden)
				return
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		scope := &tenantScope{}
		defer scope.releaseAll()
		r = r.WithContext(context.WithValue(r.Context(), tenantScopeKey{}, scope))

		// Enforce JSON body limits upfront (64 KiB on /v1/auth/*, 12 MiB on /v1/skills/import, 4 MiB elsewhere)
		if !strings.HasPrefix(r.URL.Path, "/v1/uploads") && r.Body != nil {
			limit := int64(4 << 20)
			if strings.HasPrefix(r.URL.Path, "/v1/auth/") {
				limit = 64 << 10
			} else if r.URL.Path == "/v1/skills/import" {
				limit = 12 << 20
			} else if r.URL.Path == "/v1/plugins/import" {
				limit = 20 << 20
			}
			if r.ContentLength > limit {
				writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "request payload too large", "code": "PAYLOAD_TOO_LARGE"})
				return
			}
			r.Body = http.MaxBytesReader(w, r.Body, limit)
		}

		// Skip gzip for SSE, uploads, downloads, or clients without Accept-Encoding: gzip.
		// Lazy gzipResponseWriter also skips 204/304/1xx and binary MIME responses.
		if r.URL.Path == "/v1/events" ||
			strings.HasPrefix(r.URL.Path, "/v1/uploads") ||
			strings.HasSuffix(r.URL.Path, "/download") ||
			!strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			s.mux.ServeHTTP(w, r)
			return
		}
		grw := &gzipResponseWriter{ResponseWriter: w}
		defer grw.closeIfUsed()
		s.mux.ServeHTTP(grw, r)
	})
}

func isBinaryMIME(ct string) bool {
	lc := strings.ToLower(strings.TrimSpace(ct))
	if lc == "" {
		return false
	}
	for _, pfx := range []string{"image/", "video/", "audio/", "application/pdf", "application/octet-stream", "application/zip", "application/gzip", "application/vnd."} {
		if strings.HasPrefix(lc, pfx) {
			return true
		}
	}
	return false
}

type gzipResponseWriter struct {
	http.ResponseWriter
	gw          *gzip.Writer
	decided     bool
	compress    bool
	wroteHeader bool
}

func (g *gzipResponseWriter) decide(status int) {
	if g.decided {
		return
	}
	g.decided = true
	if status == http.StatusNoContent || status == http.StatusNotModified || (status >= 100 && status < 200) {
		g.compress = false
		return
	}
	if isBinaryMIME(g.Header().Get("Content-Type")) || g.Header().Get("Content-Encoding") != "" {
		g.compress = false
		return
	}
	g.compress = true
	g.Header().Del("Content-Length")
	g.Header().Set("Content-Encoding", "gzip")
	g.Header().Add("Vary", "Accept-Encoding")
	gw := gzipPool.Get().(*gzip.Writer)
	gw.Reset(g.ResponseWriter)
	g.gw = gw
}

func (g *gzipResponseWriter) WriteHeader(code int) {
	if g.wroteHeader {
		return
	}
	g.wroteHeader = true
	g.decide(code)
	g.ResponseWriter.WriteHeader(code)
}

func (g *gzipResponseWriter) Write(b []byte) (int, error) {
	if !g.wroteHeader {
		g.WriteHeader(http.StatusOK)
	}
	if g.compress && g.gw != nil {
		return g.gw.Write(b)
	}
	return g.ResponseWriter.Write(b)
}

func (g *gzipResponseWriter) Flush() {
	if g.compress && g.gw != nil {
		_ = g.gw.Flush()
	}
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (g *gzipResponseWriter) closeIfUsed() {
	if g.gw != nil {
		_ = g.gw.Close()
		g.gw.Reset(io.Discard)
		gzipPool.Put(g.gw)
		g.gw = nil
	}
}

func (s *Server) handleFallback(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/v1" || strings.HasPrefix(r.URL.Path, "/v1/") {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found", "code": "NOT_FOUND"})
		return
	}
	if s.Static == "" {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "static frontend not configured", "code": "NOT_FOUND"})
		return
	}
	clean := filepath.Clean(strings.TrimPrefix(r.URL.Path, "/"))
	if clean == "." || strings.Contains(clean, "..") {
		clean = "index.html"
	}
	target := filepath.Join(s.Static, clean)
	if st, err := os.Stat(target); err == nil && !st.IsDir() {
		http.ServeFile(w, r, target)
		return
	}
	// SPA fallback
	index := filepath.Join(s.Static, "index.html")
	if _, err := os.Stat(index); err == nil {
		http.ServeFile(w, r, index)
		return
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "not found", "code": "NOT_FOUND"})
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(s.healthBytes)
}

func (s *Server) handleBootstrap(w http.ResponseWriter, r *http.Request) {
	if s.Cfg.Mode == protocol.ServerModeServer && bearerToken(r) == "" {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(s.unauthBootstrapBytes)
		return
	}
	ac, status, code, msg := s.resolveAuth(r)
	if status != 0 {
		writeJSON(w, status, map[string]any{"error": msg, "code": code})
		return
	}
	tn := s.Pool.GetLoaded(ac.WorkspaceID)
	hasDB := tn != nil || s.Pool.HasWorkspaceDB(ac.WorkspaceID)
	if !hasDB && s.Cfg.Mode == protocol.ServerModeLocal &&
		ac.WorkspaceID == store.DefaultLocalWorkspaceID &&
		ac.AccountID == "" && ac.Quota == nil && !ac.ModelConfigLocked {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(s.defaultLocalBootstrapBytes)
		return
	}
	profile := protocol.UserProfile{
		UserName:            "你",
		AssistantName:       "oka",
		CommunicationStyle:  "concise",
		OnboardingCompleted: true,
	}
	if tn != nil {
		if ac.AccountID != "" {
			tn.SetAccountID(ac.AccountID)
		}
		profile = tn.GetProfile()
	} else if hasDB {
		if opened, err := s.Pool.Open(ac.WorkspaceID); err == nil {
			if ac.AccountID != "" {
				opened.SetAccountID(ac.AccountID)
			}
			profile = opened.GetProfile()
		}
	}
	role := ac.Role
	am := ac.AuthMode
	ws := ac.WorkspaceID
	var aid *string
	if ac.AccountID != "" {
		a := ac.AccountID
		aid = &a
	}
	writeJSON(w, http.StatusOK, protocol.BootstrapResponse{
		Version:    Version,
		ServerMode: s.Cfg.Mode,
		Capabilities: protocol.ServerCapabilities{
			MultiUser:      s.Cfg.Mode == protocol.ServerModeServer,
			LocalCua:       false,
			LocalFsWatcher: true,
		},
		Profile:           profile,
		AccountID:         aid,
		WorkspaceID:       &ws,
		Role:              &role,
		AuthMode:          &am,
		ModelConfigLocked: ac.ModelConfigLocked,
		Quota:             ac.Quota,
		EmbedEnabled:      true,
	})
}

func (s *Server) handleSSEEvents(w http.ResponseWriter, r *http.Request) {
	ac, status, code, msg := s.resolveAuth(r)
	if status != 0 {
		writeJSON(w, status, map[string]any{"error": msg, "code": code})
		return
	}
	tn, release, err := s.Pool.Acquire(ac.WorkspaceID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "INTERNAL_ERROR"})
		return
	}
	defer release()
	if ac.AccountID != "" {
		tn.SetAccountID(ac.AccountID)
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "streaming unsupported"})
		return
	}
	afterRaw := strings.TrimSpace(r.URL.Query().Get("after_seq"))
	if afterRaw == "" {
		afterRaw = strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	}
	afterSeq, _ := strconv.ParseUint(afterRaw, 10, 64)

	sub := tn.Ring.Subscribe()
	defer sub.Close()

	activeTaskIDs := []string{}
	if rows, qerr := tn.Reader().Query(`SELECT task_id FROM tasks WHERE state = 'running'`); qerr == nil {
		for rows.Next() {
			var tid string
			if rows.Scan(&tid) == nil && tid != "" {
				activeTaskIDs = append(activeTaskIDs, tid)
			}
		}
		_ = rows.Close()
	}

	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)

	helloPayload, _ := json.Marshal(map[string]any{
		"type": "hello",
		"payload": map[string]any{
			"server_mode": s.Cfg.Mode,
			"capabilities": protocol.ServerCapabilities{
				MultiUser:      s.Cfg.Mode == protocol.ServerModeServer,
				LocalFsWatcher: true,
			},
			"active_task_ids": activeTaskIDs,
		},
	})
	if _, err := w.Write([]byte("event: hello\ndata: " + string(helloPayload) + "\n\n")); err != nil {
		return
	}

	var lastReplayedSeq uint64
	if afterSeq > 0 {
		frames, resync := tn.Ring.ReplayAfter(tn.Reader(), afterSeq)
		if resync {
			if _, err := w.Write([]byte("event: resync_required\ndata: {\"type\":\"resync_required\"}\n\n")); err != nil {
				return
			}
		} else {
			for _, f := range frames {
				if seq := store.ParseFrameSeq(f); seq > lastReplayedSeq {
					lastReplayedSeq = seq
				}
				if _, err := w.Write(f); err != nil {
					return
				}
			}
		}
	}
	flusher.Flush()

	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-sub.Done():
			if sub.WasEvicted() {
				_, _ = w.Write([]byte("event: resync_required\ndata: {\"type\":\"resync_required\",\"reason\":\"slow_consumer\"}\n\n"))
				flusher.Flush()
			}
			return
		case frame := <-sub.C():
			if seq := store.ParseFrameSeq(frame); seq > 0 && seq <= lastReplayedSeq {
				continue
			}
			if _, err := w.Write(frame); err != nil {
				return
			}
			flusher.Flush()
		case <-ticker.C:
			if _, err := w.Write([]byte(": ping\n\n")); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// ---------- Auth Helpers ----------

func bearerToken(r *http.Request) string {
	authz := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(authz) > 7 && strings.EqualFold(authz[:7], "bearer ") {
		return strings.TrimSpace(authz[7:])
	}
	return ""
}

func (s *Server) resolveAuth(r *http.Request) (AuthCtx, int, string, string) {
	now := store.NowMs()
	tok := bearerToken(r)
	defMode := protocol.AuthModeLocalByok
	if s.Cfg.Mode == protocol.ServerModeServer {
		defMode = protocol.AuthModeAccountHosted
	}
	if tok != "" {
		if strings.HasPrefix(tok, auth.SessionPrefix) {
			if s.Accounts == nil {
				return AuthCtx{}, http.StatusUnauthorized, "UNAUTHORIZED", "account store unavailable"
			}
			claims, ok := s.Signer.VerifySession(tok, now)
			if !ok {
				return AuthCtx{}, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or expired session"
			}
			acc, valid, err := s.Accounts.ValidateSession(r.Context(), claims.JTI, now)
			if err != nil || !valid {
				return AuthCtx{}, http.StatusUnauthorized, "SESSION_REVOKED", "session revoked or expired"
			}
			q := acc.Quota
			return AuthCtx{
				Authenticated:     true,
				AccountID:         acc.ID,
				Username:          acc.Username,
				Role:              acc.Role,
				AuthMode:          defMode,
				WorkspaceID:       acc.WorkspaceID,
				ModelConfigLocked: s.Cfg.Mode == protocol.ServerModeServer && acc.Role == protocol.RoleUser,
				Quota:             &q,
				ExpiresAtMs:       &claims.ExpiresAtMs,
				SessionJTI:        claims.JTI,
			}, 0, "", ""
		}
		if strings.Contains(tok, ".") {
			claims, ok := s.Signer.VerifyEmbed(tok, now)
			if !ok {
				return AuthCtx{}, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or expired embed token"
			}
			role := protocol.RoleUser
			if claims.SiteID == "" {
				for _, sc := range claims.Scopes {
					if sc == "admin" {
						role = protocol.RoleAdmin
						break
					}
				}
			}
			locked := claims.SiteID != "" || (s.Cfg.Mode == protocol.ServerModeServer && role == protocol.RoleUser)
			return AuthCtx{
				Authenticated:     true,
				Username:          claims.Subject,
				Role:              role,
				AuthMode:          defMode,
				WorkspaceID:       claims.WorkspaceID,
				ModelConfigLocked: locked,
				ExpiresAtMs:       &claims.ExpiresAtMs,
				IsEmbed:           true,
				EmbedScopes:       claims.Scopes,
			}, 0, "", ""
		}
		return AuthCtx{}, http.StatusUnauthorized, "UNAUTHORIZED", "unsupported bearer token"
	}

	if s.Cfg.Mode == protocol.ServerModeServer {
		return AuthCtx{}, http.StatusUnauthorized, "UNAUTHORIZED", "authentication required"
	}
	ws := strings.TrimSpace(r.Header.Get("X-Oka-Workspace"))
	if ws == "" {
		ws = store.DefaultLocalWorkspaceID
	}
	return AuthCtx{
		Authenticated:     true,
		Username:          "local",
		Role:              protocol.RoleOwner,
		AuthMode:          protocol.AuthModeLocalByok,
		WorkspaceID:       ws,
		ModelConfigLocked: false,
	}, 0, "", ""
}

func (s *Server) requireTenant(w http.ResponseWriter, r *http.Request) (*store.Tenant, AuthCtx, bool) {
	ac, status, code, msg := s.resolveAuth(r)
	if status != 0 {
		writeJSON(w, status, map[string]any{"error": msg, "code": code})
		return nil, ac, false
	}
	tn, release, err := s.Pool.Acquire(ac.WorkspaceID)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "INTERNAL_ERROR"})
		return nil, ac, false
	}
	if scope, ok := r.Context().Value(tenantScopeKey{}).(*tenantScope); ok {
		scope.add(release)
	}
	if ac.AccountID != "" {
		tn.SetAccountID(ac.AccountID)
	}
	return tn, ac, true
}

func (s *Server) requireOwner(w http.ResponseWriter, r *http.Request) (*store.Tenant, AuthCtx, bool) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return nil, ac, false
	}
	if s.Cfg.Mode == protocol.ServerModeServer && ac.Role != protocol.RoleOwner {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "owner role required", "code": "FORBIDDEN"})
		return nil, ac, false
	}
	return tn, ac, true
}

func (s *Server) requireAdminOrOwnerTenant(w http.ResponseWriter, r *http.Request) (*store.Tenant, AuthCtx, bool) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return nil, ac, false
	}
	if s.Cfg.Mode == protocol.ServerModeServer && ac.Role != protocol.RoleOwner && ac.Role != protocol.RoleAdmin {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin or owner role required", "code": "FORBIDDEN"})
		return nil, ac, false
	}
	return tn, ac, true
}

func (s *Server) requireModelUnlocked(w http.ResponseWriter, r *http.Request) (*store.Tenant, AuthCtx, bool) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return nil, ac, false
	}
	if ac.ModelConfigLocked {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"error": "model configuration is locked for user accounts in hosted mode",
			"code":  "MODEL_CONFIG_LOCKED",
		})
		return nil, ac, false
	}
	return tn, ac, true
}

func (s *Server) requireAdminOrOwner(w http.ResponseWriter, r *http.Request) (AuthCtx, bool) {
	ac, status, code, msg := s.resolveAuth(r)
	if status != 0 {
		writeJSON(w, status, map[string]any{"error": msg, "code": code})
		return ac, false
	}
	if s.Accounts == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "account management unavailable in local mode", "code": "UNAVAILABLE"})
		return ac, false
	}
	if ac.Role != protocol.RoleOwner && ac.Role != protocol.RoleAdmin {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin or owner role required", "code": "FORBIDDEN"})
		return ac, false
	}
	return ac, true
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	buf := jsonBufPool.Get().(*bytes.Buffer)
	buf.Reset()
	enc := json.NewEncoder(buf)
	_ = enc.Encode(v)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
	if buf.Cap() <= 64*1024 {
		jsonBufPool.Put(buf)
	}
}

func decodeJSON(r *http.Request, dst any) error {
	if r.Body == nil {
		return nil
	}
	limit := int64(4 << 20)
	if strings.HasPrefix(r.URL.Path, "/v1/auth/") {
		limit = 64 << 10
	}
	return json.NewDecoder(http.MaxBytesReader(nil, r.Body, limit)).Decode(dst)
}

func writeAccountErr(w http.ResponseWriter, err error) {
	var ae *auth.AccountError
	if errors.As(err, &ae) {
		st := http.StatusInternalServerError
		switch ae.Kind {
		case auth.ErrKindNotFound:
			st = http.StatusNotFound
		case auth.ErrKindForbidden:
			st = http.StatusForbidden
		case auth.ErrKindConflict:
			st = http.StatusConflict
		case auth.ErrKindValidation:
			st = http.StatusBadRequest
		case auth.ErrKindQuotaExceeded:
			st = http.StatusPaymentRequired
		}
		payload := map[string]any{"error": ae.Message, "code": ae.Code}
		if ae.Quota != nil {
			payload["quota"] = ae.Quota
		}
		writeJSON(w, st, payload)
		return
	}
	writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error(), "code": "INTERNAL_ERROR"})
}

func shortID(prefix string) string {
	s := strings.ReplaceAll(uuid.NewString(), "-", "")
	return prefix + "_" + s[len(s)-10:]
}
