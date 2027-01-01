package httpapi

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/wuonhai/oka/internal/agent"
	"github.com/wuonhai/oka/internal/memory"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
)

func (s *Server) handleChatSnapshot(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	thr := strings.TrimSpace(r.URL.Query().Get("threadId"))
	if thr == "" {
		thr = store.MainThreadID
	}
	msgs, _ := agent.ListMessages(tn, thr, 120)
	allTasks, _ := agent.ListTasks(tn)
	tasks := make([]protocol.TaskSummary, 0, len(allTasks))
	for _, tk := range allTasks {
		if tk.ThreadID == nil || *tk.ThreadID == "" || *tk.ThreadID == thr {
			tasks = append(tasks, tk)
		}
	}
	allDecs, _ := agent.ListDecisions(tn)
	decs := make([]protocol.DecisionCard, 0, len(allDecs))
	for _, d := range allDecs {
		if d.ThreadID == nil || *d.ThreadID == "" || *d.ThreadID == thr {
			decs = append(decs, d)
		}
	}
	allInbox, _ := agent.ListInbox(tn)
	inbox := make([]protocol.InboxItem, 0, len(allInbox))
	for _, it := range allInbox {
		if it.ThreadID == nil || *it.ThreadID == "" || *it.ThreadID == thr {
			inbox = append(inbox, it)
		}
	}
	seq := tn.Ring.LastSeq()
	var used uint64
	for _, m := range msgs {
		for _, b := range m.Blocks {
			used += uint64(len(b.Markdown)/4 + 1)
		}
	}
	writeJSON(w, http.StatusOK, protocol.ChatSnapshotResponse{
		Messages:     msgs,
		Tasks:        tasks,
		Decisions:    decs,
		Inbox:        inbox,
		ContextStats: protocol.ContextStats{UsedTokens: used, MaxTokens: 128000, MessageCount: uint32(len(msgs))},
		SnapshotSeq:  &seq,
	})
}

func (s *Server) handleWorkspaceStatus(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	allTasks, _ := agent.ListTasks(tn)
	running := []protocol.TaskSummary{}
	for _, tk := range allTasks {
		if tk.State == protocol.TaskRunning {
			running = append(running, tk)
		}
	}
	allDecs, _ := agent.ListDecisions(tn)
	pending := []protocol.DecisionCard{}
	for _, d := range allDecs {
		if d.Status == protocol.DecisionPending {
			pending = append(pending, d)
		}
	}
	queued := 0
	if s.BusyQueue != nil {
		queued = s.BusyQueue.Count(tn.WorkspaceID)
	}
	activeCh := []string{}
	if s.Channels != nil {
		activeCh = s.Channels.ConnectedProvidersForTenant(tn)
	}
	writeJSON(w, http.StatusOK, protocol.WorkspaceLiveStatus{
		RunningTasks:     running,
		PendingDecisions: pending,
		QueuedSchedules:  queued,
		ActiveChannels:   activeCh,
	})
}

func (s *Server) handleChatSend(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.SendMessageRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	if len(req.Attachments) == 0 && strings.TrimSpace(req.Text) != "" {
		thr := store.MainThreadID
		if req.ThreadID != nil && strings.TrimSpace(*req.ThreadID) != "" {
			thr = strings.TrimSpace(*req.ThreadID)
		}
		var decID, optsJSON string
		if err := tn.DB.QueryRow(
			`SELECT decision_id, options_json FROM decisions WHERE thread_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`,
			thr,
		).Scan(&decID, &optsJSON); err == nil {
			var opts []protocol.DecisionOption
			_ = json.Unmarshal([]byte(optsJSON), &opts)
			if optID, matched := agent.ParseApprovalReply(req.Text, opts); matched {
				_, _, code, msg := resolveDecisionWithAgent(s.Agent, tn, decID, optID, "", false)
				if code == http.StatusOK {
					thrCopy := thr
					decCopy := decID
					writeJSON(w, http.StatusOK, protocol.SendMessageResponse{
						Action:     "resolved",
						MessageID:  decID,
						ThreadID:   &thrCopy,
						DecisionID: &decCopy,
					})
					return
				}
				writeJSON(w, code, map[string]any{"error": msg})
				return
			}
		}
	}
	res, err := s.Agent.SendUserMessage(r.Context(), tn, ac.AccountID, req, "")
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleChatStop(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.StopChatRequest
	_ = decodeJSON(r, &req)
	thr := store.MainThreadID
	if req.ThreadID != nil && strings.TrimSpace(*req.ThreadID) != "" {
		thr = strings.TrimSpace(*req.ThreadID)
	}
	stopped := s.Agent.Cancel(tn.WorkspaceID + ":" + thr)
	now := store.NowMs()
	thrCopy := thr

	// Persist & broadcast canceled tasks in this thread immediately
	if rows, err := tn.DB.Query(`SELECT task_id, title, tool_capsule, snapshot_id FROM tasks WHERE thread_id = ? AND state IN ('running', 'queued')`, thr); err == nil {
		var toCancel []protocol.TaskSummary
		for rows.Next() {
			var ts protocol.TaskSummary
			if rows.Scan(&ts.TaskID, &ts.Title, &ts.ToolCapsule, &ts.SnapshotID) == nil {
				ts.State = protocol.TaskCanceled
				ts.StepLabel = "stopped"
				ts.UpdatedAt = now
				ts.ThreadID = &thrCopy
				toCancel = append(toCancel, ts)
			}
		}
		_ = rows.Close()
		for _, ts := range toCancel {
			_, _ = tn.DB.Exec(`UPDATE tasks SET state = 'canceled', step_label = 'stopped', updated_at = ? WHERE task_id = ?`, now, ts.TaskID)
			_, _ = tn.Ring.PublishDurable(tn.DB, "task.progress", map[string]any{"task": ts})
		}
	}

	// Persist & broadcast stopped status for any streaming messages in this thread
	if rows, err := tn.DB.Query(`SELECT id FROM messages WHERE thread_id = ? AND status = 'streaming'`, thr); err == nil {
		var ids []string
		for rows.Next() {
			var id string
			if rows.Scan(&id) == nil {
				ids = append(ids, id)
			}
		}
		_ = rows.Close()
		if len(ids) > 0 {
			_, _ = tn.DB.Exec(`UPDATE messages SET status = 'stopped' WHERE thread_id = ? AND status = 'streaming'`, thr)
			if msgs, err := agent.ListMessages(tn, thr, 200); err == nil {
				idSet := make(map[string]bool, len(ids))
				for _, id := range ids {
					idSet[id] = true
				}
				for _, m := range msgs {
					if idSet[m.ID] {
						_, _ = tn.Ring.PublishDurable(tn.DB, "message.upsert", map[string]any{"message": m})
					}
				}
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "stopped": stopped})
}

func (s *Server) handleChatCompact(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req struct {
		ThreadID string `json:"threadId"`
	}
	_ = decodeJSON(r, &req)
	thr := strings.TrimSpace(req.ThreadID)
	if thr == "" {
		thr = store.MainThreadID
	}
	removed, err := agent.CompactThread(tn, thr)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	s.Agent.ResetDeclaredSkills(tn.WorkspaceID, thr)
	s.Agent.InvalidatePrefixCache(tn.WorkspaceID, thr)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removedMessages": removed})
}

func (s *Server) handleChatReset(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req struct {
		ThreadID string `json:"threadId"`
	}
	_ = decodeJSON(r, &req)
	thr := store.MainThreadID
	if strings.TrimSpace(req.ThreadID) != "" {
		thr = strings.TrimSpace(req.ThreadID)
	}
	s.Agent.Cancel(tn.WorkspaceID + ":" + thr)
	_, _ = tn.DB.Exec(`DELETE FROM messages WHERE thread_id = ?`, thr)
	_, _ = tn.DB.Exec(`DELETE FROM tasks WHERE thread_id = ?`, thr)
	_, _ = tn.DB.Exec(`DELETE FROM decisions WHERE thread_id = ?`, thr)
	_, _ = tn.DB.Exec(`DELETE FROM turn_entries WHERE thread_id = ?`, thr)
	_, _ = tn.DB.Exec(`DELETE FROM thread_compactions WHERE thread_id = ?`, thr)
	tn.TurnEntryRev.Add(1)
	s.Agent.ClearSessionGrants(tn.WorkspaceID, thr)
	s.Agent.InvalidatePrefixCache(tn.WorkspaceID, thr)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleListThreads(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, title, pinned, archived, updated_at FROM threads ORDER BY pinned DESC, updated_at DESC`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	items := []protocol.ChatThread{}
	for rows.Next() {
		var th protocol.ChatThread
		var p, a int
		if err := rows.Scan(&th.ID, &th.Title, &p, &a, &th.UpdatedAt); err == nil {
			th.Pinned = p != 0
			th.Archived = a != 0
			items = append(items, th)
		}
	}
	writeJSON(w, http.StatusOK, protocol.ThreadsListResponse{Items: items})
}

func (s *Server) handleCreateThread(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.CreateThreadRequest
	_ = decodeJSON(r, &req)
	title := "新对话"
	if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
		title = strings.TrimSpace(*req.Title)
	}
	th := protocol.ChatThread{ID: shortID("thr"), Title: title, UpdatedAt: store.NowMs()}
	_, err := tn.DB.Exec(`INSERT INTO threads (id, title, pinned, archived, updated_at) VALUES (?, ?, 0, 0, ?)`, th.ID, th.Title, th.UpdatedAt)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	_, _ = tn.Ring.PublishDurable(tn.DB, "thread.changed", map[string]any{"thread_id": th.ID, "action": "created", "thread": th})
	writeJSON(w, http.StatusOK, th)
}

func (s *Server) handleUpdateThread(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.UpdateThreadRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	var th protocol.ChatThread
	var p, a int
	if err := tn.DB.QueryRow(`SELECT id, title, pinned, archived, updated_at FROM threads WHERE id = ?`, id).Scan(&th.ID, &th.Title, &p, &a, &th.UpdatedAt); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "thread not found"})
		return
	}
	th.Pinned = p != 0
	th.Archived = a != 0
	if req.Title != nil {
		th.Title = strings.TrimSpace(*req.Title)
	}
	if req.Pinned != nil {
		th.Pinned = *req.Pinned
	}
	if req.Archived != nil {
		th.Archived = *req.Archived
	}
	th.UpdatedAt = store.NowMs()
	pi, ai := 0, 0
	if th.Pinned {
		pi = 1
	}
	if th.Archived {
		ai = 1
	}
	_, _ = tn.DB.Exec(`UPDATE threads SET title=?, pinned=?, archived=?, updated_at=? WHERE id=?`, th.Title, pi, ai, th.UpdatedAt, id)
	_, _ = tn.Ring.PublishDurable(tn.DB, "thread.changed", map[string]any{"thread_id": id, "action": "updated", "thread": th})
	writeJSON(w, http.StatusOK, th)
}

func (s *Server) handleDeleteThread(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	_, _ = tn.DB.Exec(`DELETE FROM messages WHERE thread_id = ?`, id)
	_, _ = tn.DB.Exec(`DELETE FROM threads WHERE id = ?`, id)
	_, _ = tn.Ring.PublishDurable(tn.DB, "thread.changed", map[string]any{"thread_id": id, "action": "deleted"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleThreadMessages(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	msgs, err := agent.ListMessages(tn, r.PathValue("id"), 120)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, protocol.ThreadMessagesResponse{Items: msgs})
}

func (s *Server) handleSearch(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	rows, err := tn.Reader().Query(`SELECT id, thread_id, blocks_json, created_at FROM messages ORDER BY created_at DESC LIMIT 300`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	hits := []protocol.SearchHit{}
	for rows.Next() {
		var id, thr, bj string
		var ts int64
		if rows.Scan(&id, &thr, &bj, &ts) == nil {
			plain := extractBlocksPlainText(bj)
			if plain == "" {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(plain), q) {
				continue
			}
			mid := id
			snip := memory.RuneSafeSnippet(plain, q, 120)
			hits = append(hits, protocol.SearchHit{Type: "message", Title: "消息", Snippet: snip, ThreadID: thr, MessageID: &mid, UpdatedAt: ts})
			if len(hits) >= 40 {
				break
			}
		}
	}
	writeJSON(w, http.StatusOK, protocol.SearchResponse{Items: hits})
}

func extractBlocksPlainText(blocksJSON string) string {
	var blocks []protocol.MessageBlock
	if err := json.Unmarshal([]byte(blocksJSON), &blocks); err != nil {
		return strings.TrimSpace(blocksJSON)
	}
	var parts []string
	for _, b := range blocks {
		if s := strings.TrimSpace(b.Markdown); s != "" {
			parts = append(parts, s)
		} else if b.Title != nil && strings.TrimSpace(*b.Title) != "" {
			parts = append(parts, strings.TrimSpace(*b.Title))
		} else if s := strings.TrimSpace(b.Label); s != "" && b.Type != "tool_capsule" {
			parts = append(parts, s)
		}
	}
	return strings.Join(strings.Fields(strings.Join(parts, " ")), " ")
}

func (s *Server) handleToggleReaction(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.ToggleReactionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	s.mutateReaction(w, tn, r.PathValue("id"), req.Emoji, nil)
}

func (s *Server) handleSetMyReaction(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.SetMyReactionRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	s.mutateReaction(w, tn, r.PathValue("id"), req.Emoji, &req.Active)
}

func (s *Server) mutateReaction(w http.ResponseWriter, tn *store.Tenant, msgID, emoji string, force *bool) {
	tx, err := tn.DB.Begin()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer func() { _ = tx.Rollback() }()
	var rj, thr string
	var rv uint64
	if err := tx.QueryRow(`SELECT thread_id, reactions_json, reaction_version FROM messages WHERE id = ?`, msgID).Scan(&thr, &rj, &rv); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "message not found"})
		return
	}
	var list []protocol.MessageReaction
	_ = json.Unmarshal([]byte(rj), &list)
	found := false
	for i := range list {
		if list[i].Emoji == emoji {
			found = true
			active := !list[i].ReactedByMe
			if force != nil {
				active = *force
			}
			if active && !list[i].ReactedByMe {
				list[i].ReactedByMe = true
				list[i].Count++
			} else if !active && list[i].ReactedByMe {
				list[i].ReactedByMe = false
				if list[i].Count > 0 {
					list[i].Count--
				}
			}
			break
		}
	}
	if !found && (force == nil || *force) {
		list = append(list, protocol.MessageReaction{Emoji: emoji, Count: 1, ReactedByMe: true, Actors: []string{"me"}})
	}
	cleaned := list[:0]
	for _, it := range list {
		if it.Count > 0 {
			cleaned = append(cleaned, it)
		}
	}
	rv++
	nb, _ := json.Marshal(cleaned)
	if _, err := tx.Exec(`UPDATE messages SET reactions_json=?, reaction_version=? WHERE id=?`, string(nb), rv, msgID); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	_, _ = tn.Ring.PublishDurable(tn.DB, "message.reaction", map[string]any{
		"message_id": msgID, "thread_id": thr, "reaction_version": rv, "reactions": cleaned,
	})
	writeJSON(w, http.StatusOK, protocol.ReactionUpdateResponse{
		MessageID: msgID, ThreadID: &thr, ReactionVersion: rv, Reactions: cleaned,
	})
}

func (s *Server) handleListTasks(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	tasks, err := agent.ListTasks(tn)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, tasks)
}

func (s *Server) handlePromoteInbox(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.PromoteInboxRequest
	_ = decodeJSON(r, &req)
	kind := req.Mode
	if kind == "" {
		kind = "steer"
	}
	_, _ = tn.DB.Exec(`UPDATE inbox SET kind=? WHERE id=? AND task_id=?`, kind, r.PathValue("inbox_id"), r.PathValue("id"))
	var thr string
	_ = tn.DB.QueryRow(`SELECT COALESCE(thread_id, '') FROM inbox WHERE id=? AND task_id=?`, r.PathValue("inbox_id"), r.PathValue("id")).Scan(&thr)
	if thr == "" {
		thr = store.MainThreadID
	}
	items, _ := agent.ListInbox(tn)
	_, _ = tn.Ring.PublishDurable(tn.DB, "inbox.updated", map[string]any{"task_id": r.PathValue("id"), "thread_id": thr, "items": items})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "items": items})
}

func decisionResolutionLabel(optionID, customText string, skip bool, grantScope string) (label string, approved bool, grantSession bool) {
	if skip {
		return "已跳过", false, false
	}
	opt := strings.ToLower(strings.TrimSpace(optionID))
	switch opt {
	case "approve_session":
		switch {
		case strings.HasPrefix(grantScope, "mcp:") && strings.HasSuffix(grantScope, ":read"):
			return "本次对话允许此外部工具读取", true, true
		case strings.HasPrefix(grantScope, "mcp:") && strings.HasSuffix(grantScope, ":write"):
			return "本次对话允许此外部工具写入", true, true
		case grantScope == "protected_write":
			return "本次对话允许修改受保护文件", true, true
		default:
			return "本次对话允许", true, true
		}
	case "approve":
		return "仅本次允许", true, false
	case "reject":
		return "已拒绝", false, false
	}
	if ct := strings.TrimSpace(customText); ct != "" {
		return ct, !strings.Contains(opt, "reject"), false
	}
	if opt != "" {
		return optionID, !strings.Contains(opt, "reject"), false
	}
	return "已确认", true, false
}

func resolveDecisionWithAgent(eng *agent.Engine, tn *store.Tenant, id string, optionID, customText string, skip bool) (protocol.DecisionCard, bool, int, string) {
	scope := eng.GetDecisionGrantScope(id)
	lbl, approved, grantSession := decisionResolutionLabel(optionID, customText, skip, scope)
	res, err := tn.DB.Exec(`UPDATE decisions SET status='resolved', resolution_label=? WHERE decision_id=? AND status='pending'`, lbl, id)
	if err != nil {
		return protocol.DecisionCard{}, false, http.StatusInternalServerError, err.Error()
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		var curStatus string
		if qerr := tn.DB.QueryRow(`SELECT status FROM decisions WHERE decision_id=?`, id).Scan(&curStatus); qerr == nil {
			return protocol.DecisionCard{}, false, http.StatusConflict, "decision already resolved"
		}
		return protocol.DecisionCard{}, false, http.StatusNotFound, "decision not found"
	}
	eng.SignalDecision(id, agent.DecisionResolution{Approved: approved, GrantSession: grantSession, Skipped: skip, Label: lbl})
	decs, _ := agent.ListDecisions(tn)
	for _, d := range decs {
		if d.DecisionID == id {
			_, _ = tn.Ring.PublishDurable(tn.DB, "decision.resolved", map[string]any{"decision": d})
			return d, true, http.StatusOK, lbl
		}
	}
	return protocol.DecisionCard{DecisionID: id, ResolutionLabel: &lbl, Status: protocol.DecisionResolved}, false, http.StatusOK, lbl
}

func (s *Server) resolveDecisionForTenant(tn *store.Tenant, id string, optionID, customText string, skip bool) (protocol.DecisionCard, bool, int, string) {
	return resolveDecisionWithAgent(s.Agent, tn, id, optionID, customText, skip)
}

func (s *Server) handleResolveDecision(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.ResolveDecisionRequest
	_ = decodeJSON(r, &req)
	optID, customText := "", ""
	if req.OptionID != nil {
		optID = *req.OptionID
	}
	if req.CustomText != nil {
		customText = *req.CustomText
	}
	d, found, code, msg := s.resolveDecisionForTenant(tn, id, optID, customText, req.Skip)
	if code == http.StatusConflict {
		writeJSON(w, code, map[string]any{"error": msg, "code": "ALREADY_RESOLVED"})
		return
	}
	if code != http.StatusOK {
		writeJSON(w, code, map[string]any{"error": msg})
		return
	}
	if found {
		writeJSON(w, http.StatusOK, d)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "decisionId": id, "resolutionLabel": msg})
}

func (s *Server) handleListSnapshots(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, label, auto_pre_write, files_changed, created_at FROM workspace_snapshots ORDER BY created_at DESC LIMIT 50`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.WorkspaceSnapshot{}
	for rows.Next() {
		var ws protocol.WorkspaceSnapshot
		var ap int
		if rows.Scan(&ws.ID, &ws.Label, &ap, &ws.FilesChanged, &ws.CreatedAt) == nil {
			ws.AutoPreWrite = ap != 0
			out = append(out, ws)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleRestoreSnapshot(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireAdminOrOwnerTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	restored, err := tools.RestoreSnapshot(tn.DB, tn.Dir, id)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "snapshot not found", "detail": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "filesRestored": restored})
}
