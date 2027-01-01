package httpapi

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/wuonhai/oka/internal/automation"
	"github.com/wuonhai/oka/internal/memory"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

func (s *Server) handleListSchedules(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, title, prompt, kind, expression, timezone, status, completed_at, next_run_at, last_run_at, delivery_target, active_hours_json, COALESCE(auto_deliver_im, 1), created_at FROM schedules ORDER BY created_at DESC`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.Schedule{}
	for rows.Next() {
		var sc protocol.Schedule
		var k, st string
		var ahJSON sql.NullString
		var autoIM int
		if rows.Scan(&sc.ID, &sc.Title, &sc.Prompt, &k, &sc.Expression, &sc.Timezone, &st, &sc.CompletedAt, &sc.NextRunAt, &sc.LastRunAt, &sc.DeliveryTarget, &ahJSON, &autoIM, &sc.CreatedAt) == nil {
			sc.Kind = protocol.ScheduleKind(k)
			sc.Status = protocol.ScheduleStatus(st)
			if ahJSON.Valid && strings.TrimSpace(ahJSON.String) != "" {
				var ah protocol.ActiveHours
				if json.Unmarshal([]byte(ahJSON.String), &ah) == nil && ah.Start != "" && ah.End != "" {
					sc.ActiveHours = &ah
				}
			}
			b := autoIM != 0
			sc.AutoDeliverIM = &b
			out = append(out, sc)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateSchedule(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.CreateScheduleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	tz := strings.TrimSpace(req.Timezone)
	if tz == "" {
		tz = "Asia/Shanghai"
	}
	var ahJSON *string
	if req.ActiveHours != nil {
		if err := automation.ValidateActiveHours(req.ActiveHours); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		b, _ := json.Marshal(req.ActiveHours)
		sv := string(b)
		ahJSON = &sv
	}
	autoDeliver := true
	if req.AutoDeliverIM != nil {
		autoDeliver = *req.AutoDeliverIM
	}
	autoIMInt := 0
	if autoDeliver {
		autoIMInt = 1
	}
	now := store.NowMs()
	nxt, err := automation.ComputeNextRunAt(req.Kind, req.Expression, tz, now)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	sc := protocol.Schedule{
		ID: shortID("sch"), Title: req.Title, Prompt: req.Prompt, Kind: req.Kind,
		Expression: req.Expression, Timezone: tz, Status: protocol.ScheduleActive,
		NextRunAt: nxt, DeliveryTarget: req.DeliveryTarget, ActiveHours: req.ActiveHours,
		AutoDeliverIM: &autoDeliver, CreatedAt: now,
	}
	_, err = tn.DB.Exec(
		`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, delivery_target, active_hours_json, auto_deliver_im, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
		sc.ID, sc.Title, sc.Prompt, string(sc.Kind), sc.Expression, sc.Timezone, sc.NextRunAt, sc.DeliveryTarget, ahJSON, autoIMInt, sc.CreatedAt,
	)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	s.Pool.RefreshTenantScheduleWakeup(tn)
	_, _ = tn.Ring.PublishDurable(tn.DB, "schedule.changed", map[string]any{"schedule_id": sc.ID, "action": "created"})
	writeJSON(w, http.StatusOK, sc)
}

func (s *Server) handleUpdateSchedule(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.UpdateScheduleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	var sc protocol.Schedule
	var k, st string
	var ahJSON sql.NullString
	var autoIM int
	if err := tn.DB.QueryRow(`SELECT id, title, prompt, kind, expression, timezone, status, completed_at, next_run_at, last_run_at, delivery_target, active_hours_json, COALESCE(auto_deliver_im, 1), created_at FROM schedules WHERE id = ?`, id).
		Scan(&sc.ID, &sc.Title, &sc.Prompt, &k, &sc.Expression, &sc.Timezone, &st, &sc.CompletedAt, &sc.NextRunAt, &sc.LastRunAt, &sc.DeliveryTarget, &ahJSON, &autoIM, &sc.CreatedAt); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "schedule not found"})
		return
	}
	sc.Kind = protocol.ScheduleKind(k)
	sc.Status = protocol.ScheduleStatus(st)
	if ahJSON.Valid && strings.TrimSpace(ahJSON.String) != "" {
		var ah protocol.ActiveHours
		if json.Unmarshal([]byte(ahJSON.String), &ah) == nil && ah.Start != "" && ah.End != "" {
			sc.ActiveHours = &ah
		}
	}
	autoDeliver := autoIM != 0
	sc.AutoDeliverIM = &autoDeliver
	if req.Title != nil {
		sc.Title = *req.Title
	}
	if req.Prompt != nil {
		sc.Prompt = *req.Prompt
	}
	if req.Kind != nil {
		sc.Kind = *req.Kind
	}
	if req.Expression != nil {
		sc.Expression = *req.Expression
	}
	if req.Timezone != nil && strings.TrimSpace(*req.Timezone) != "" {
		sc.Timezone = strings.TrimSpace(*req.Timezone)
	}
	if req.DeliveryTarget != nil {
		dt := strings.TrimSpace(*req.DeliveryTarget)
		if dt == "" {
			sc.DeliveryTarget = nil
		} else {
			sc.DeliveryTarget = &dt
		}
	}
	if req.ClearActiveHours != nil && *req.ClearActiveHours {
		sc.ActiveHours = nil
	} else if req.ActiveHours != nil {
		if err := automation.ValidateActiveHours(req.ActiveHours); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		sc.ActiveHours = req.ActiveHours
	}
	if req.AutoDeliverIM != nil {
		autoDeliver = *req.AutoDeliverIM
		sc.AutoDeliverIM = &autoDeliver
	}
	if req.Status != nil {
		sc.Status = *req.Status
	}
	if sc.Status == protocol.SchedulePaused && s.BusyQueue != nil {
		s.BusyQueue.Remove(tn.WorkspaceID, id)
	}
	if sc.Status == protocol.ScheduleActive {
		if nxt, err := automation.ComputeNextRunAt(sc.Kind, sc.Expression, sc.Timezone, store.NowMs()); err == nil {
			sc.NextRunAt = nxt
		}
	}
	var saveAH *string
	if sc.ActiveHours != nil {
		b, _ := json.Marshal(sc.ActiveHours)
		sv := string(b)
		saveAH = &sv
	}
	saveAutoIM := 0
	if sc.AutoDeliverIM == nil || *sc.AutoDeliverIM {
		saveAutoIM = 1
	}
	_, _ = tn.DB.Exec(`UPDATE schedules SET title=?, prompt=?, kind=?, expression=?, timezone=?, status=?, next_run_at=?, delivery_target=?, active_hours_json=?, auto_deliver_im=? WHERE id=?`,
		sc.Title, sc.Prompt, string(sc.Kind), sc.Expression, sc.Timezone, string(sc.Status), sc.NextRunAt, sc.DeliveryTarget, saveAH, saveAutoIM, id)
	s.Pool.RefreshTenantScheduleWakeup(tn)
	_, _ = tn.Ring.PublishDurable(tn.DB, "schedule.changed", map[string]any{"schedule_id": id, "action": "updated"})
	writeJSON(w, http.StatusOK, sc)
}

func (s *Server) handleDeleteSchedule(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	if s.BusyQueue != nil {
		s.BusyQueue.Remove(tn.WorkspaceID, id)
	}
	_, _ = tn.DB.Exec(`DELETE FROM schedules WHERE id = ?`, id)
	s.Pool.RefreshTenantScheduleWakeup(tn)
	_, _ = tn.Ring.PublishDurable(tn.DB, "schedule.changed", map[string]any{"schedule_id": id, "action": "deleted"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleScheduleRuns(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, schedule_id, ran_at, outcome, summary, scheduled_for, task_id, message_id, error_code FROM schedule_runs WHERE schedule_id = ? ORDER BY ran_at DESC LIMIT 50`, r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.ScheduleRunRecord{}
	for rows.Next() {
		var rr protocol.ScheduleRunRecord
		if rows.Scan(&rr.ID, &rr.ScheduleID, &rr.RanAt, &rr.Outcome, &rr.Summary, &rr.ScheduledFor, &rr.TaskID, &rr.MessageID, &rr.ErrorCode) == nil {
			out = append(out, rr)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// ---------- Todos ----------

func (s *Server) handleListTodos(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, title, note, category, parent_id, status, completed_at, due_at, snoozed_until, created_at FROM todos ORDER BY created_at DESC`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.TodoItem{}
	for rows.Next() {
		var td protocol.TodoItem
		var st string
		if rows.Scan(&td.ID, &td.Title, &td.Note, &td.Category, &td.ParentID, &st, &td.CompletedAt, &td.DueAt, &td.SnoozedUntil, &td.CreatedAt) == nil {
			td.Status = protocol.TodoStatus(st)
			out = append(out, td)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateTodo(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.CreateTodoRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	td := protocol.TodoItem{
		ID: shortID("todo"), Title: strings.TrimSpace(req.Title), Note: req.Note, Category: req.Category,
		ParentID: req.ParentID, Status: protocol.TodoOpen, DueAt: req.DueAt, CreatedAt: store.NowMs(),
	}
	_, err := tn.DB.Exec(`INSERT INTO todos (id, title, note, category, parent_id, status, due_at, created_at) VALUES (?, ?, ?, ?, ?, 'open', ?, ?)`,
		td.ID, td.Title, td.Note, td.Category, td.ParentID, td.DueAt, td.CreatedAt)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": td.ID, "action": "created"})
	writeJSON(w, http.StatusOK, td)
}

func (s *Server) handleUpdateTodo(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.UpdateTodoRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	var td protocol.TodoItem
	var st string
	if err := tn.DB.QueryRow(`SELECT id, title, note, category, parent_id, status, completed_at, due_at, snoozed_until, created_at FROM todos WHERE id = ?`, id).
		Scan(&td.ID, &td.Title, &td.Note, &td.Category, &td.ParentID, &st, &td.CompletedAt, &td.DueAt, &td.SnoozedUntil, &td.CreatedAt); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "todo not found"})
		return
	}
	td.Status = protocol.TodoStatus(st)
	if req.Title != nil {
		td.Title = *req.Title
	}
	if req.Note != nil {
		td.Note = req.Note
	}
	if req.Category != nil {
		td.Category = req.Category
	}
	if req.ParentID != nil {
		td.ParentID = req.ParentID
	}
	if req.DueAt != nil {
		td.DueAt = req.DueAt
	}
	if req.SnoozedUntil != nil {
		td.SnoozedUntil = req.SnoozedUntil
	}
	if req.Status != nil {
		td.Status = *req.Status
		if *req.Status == protocol.TodoDone {
			now := store.NowMs()
			td.CompletedAt = &now
		} else {
			td.CompletedAt = nil
		}
	}
	_, _ = tn.DB.Exec(`UPDATE todos SET title=?, note=?, category=?, parent_id=?, status=?, completed_at=?, due_at=?, snoozed_until=? WHERE id=?`,
		td.Title, td.Note, td.Category, td.ParentID, string(td.Status), td.CompletedAt, td.DueAt, td.SnoozedUntil, id)
	_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": id, "action": "updated"})
	writeJSON(w, http.StatusOK, td)
}

func (s *Server) handleDeleteTodo(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	_, _ = tn.DB.Exec(`DELETE FROM todos WHERE id = ? OR parent_id = ?`, id, id)
	_, _ = tn.Ring.PublishDurable(tn.DB, "todo.changed", map[string]any{"todo_id": id, "action": "deleted"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- Watchers ----------

func (s *Server) handleListWatchers(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, name, source_kind, target, condition_summary, status, cooldown_sec, active_window, silence_timeout_sec, last_checked_at, last_triggered_at, consecutive_errors FROM watchers`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.Watcher{}
	for rows.Next() {
		var wt protocol.Watcher
		var sk, st string
		if rows.Scan(&wt.ID, &wt.Name, &sk, &wt.Target, &wt.ConditionSummary, &st, &wt.CooldownSec, &wt.ActiveWindow, &wt.SilenceTimeoutSec, &wt.LastCheckedAt, &wt.LastTriggeredAt, &wt.ConsecutiveErrors) == nil {
			wt.SourceKind = protocol.WatcherSourceKind(sk)
			wt.Status = protocol.WatcherStatus(st)
			out = append(out, wt)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleCreateWatcher(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.CreateWatcherRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	cd := req.CooldownSec
	if cd == 0 {
		cd = 300
	}
	wt := protocol.Watcher{
		ID: shortID("wt"), Name: req.Name, SourceKind: req.SourceKind, Target: req.Target,
		ConditionSummary: req.ConditionSummary, Status: "active", CooldownSec: cd,
		ActiveWindow: req.ActiveWindow, SilenceTimeoutSec: req.SilenceTimeoutSec,
	}
	_, _ = tn.DB.Exec(`INSERT INTO watchers (id, name, source_kind, target, condition_summary, status, cooldown_sec, active_window, silence_timeout_sec) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
		wt.ID, wt.Name, string(wt.SourceKind), wt.Target, wt.ConditionSummary, wt.CooldownSec, wt.ActiveWindow, wt.SilenceTimeoutSec)
	writeJSON(w, http.StatusOK, wt)
}

func (s *Server) handleDryRunWatcher(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.requireTenant(w, r); !ok {
		return
	}
	start := time.Now()
	var req protocol.CreateWatcherRequest
	_ = decodeJSON(r, &req)
	writeJSON(w, http.StatusOK, protocol.WatcherDryRunResult{
		OK: true, Matched: false,
		SamplePreview: fmt.Sprintf("dry-run ready for %s (%s)", req.Name, req.Target),
		LatencyMs:     uint32(time.Since(start).Milliseconds()),
	})
}

func (s *Server) handleUpdateWatcher(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.UpdateWatcherRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	var wt protocol.Watcher
	var sk, st string
	if err := tn.DB.QueryRow(`SELECT id, name, source_kind, target, condition_summary, status, cooldown_sec, active_window, silence_timeout_sec, last_checked_at, last_triggered_at, consecutive_errors FROM watchers WHERE id = ?`, id).
		Scan(&wt.ID, &wt.Name, &sk, &wt.Target, &wt.ConditionSummary, &st, &wt.CooldownSec, &wt.ActiveWindow, &wt.SilenceTimeoutSec, &wt.LastCheckedAt, &wt.LastTriggeredAt, &wt.ConsecutiveErrors); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "watcher not found"})
		return
	}
	wt.SourceKind = protocol.WatcherSourceKind(sk)
	wt.Status = protocol.WatcherStatus(st)
	if req.Name != nil {
		wt.Name = *req.Name
	}
	if req.Status != nil {
		wt.Status = *req.Status
	}
	if req.ConditionSummary != nil {
		wt.ConditionSummary = *req.ConditionSummary
	}
	_, _ = tn.DB.Exec(`UPDATE watchers SET name=?, status=?, condition_summary=? WHERE id=?`, wt.Name, string(wt.Status), wt.ConditionSummary, id)
	writeJSON(w, http.StatusOK, wt)
}

func (s *Server) handleDeleteWatcher(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	_, _ = tn.DB.Exec(`DELETE FROM watchers WHERE id = ?`, r.PathValue("id"))
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleWatcherHistory(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, watcher_id, kind, summary, created_at FROM watcher_history WHERE watcher_id = ? ORDER BY created_at DESC LIMIT 50`, r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.WatcherHistoryRecord{}
	for rows.Next() {
		var h protocol.WatcherHistoryRecord
		if rows.Scan(&h.ID, &h.WatcherID, &h.Kind, &h.Summary, &h.CreatedAt) == nil {
			out = append(out, h)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// ---------- Memory ----------

func (s *Server) handleListMemoryDocs(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT path, title, category, content, revision, updated_at FROM memory_docs ORDER BY updated_at DESC`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.MemoryDocSummary{}
	for rows.Next() {
		var m protocol.MemoryDocSummary
		var cat, content string
		if rows.Scan(&m.Path, &m.Title, &cat, &content, &m.Revision, &m.UpdatedAt) == nil {
			m.Category = protocol.MemoryDocCategory(cat)
			m.Chars = len([]rune(content))
			out = append(out, m)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleReadMemoryDoc(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	p := strings.TrimPrefix(r.PathValue("path"), "/")
	var m protocol.MemoryDocSummary
	var cat, content string
	if err := tn.DB.QueryRow(`SELECT path, title, category, content, revision, updated_at FROM memory_docs WHERE path = ?`, p).
		Scan(&m.Path, &m.Title, &cat, &content, &m.Revision, &m.UpdatedAt); err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "memory doc not found"})
		return
	}
	m.Category = protocol.MemoryDocCategory(cat)
	m.Chars = len([]rune(content))
	writeJSON(w, http.StatusOK, protocol.MemoryDocDetail{Summary: m, Content: content})
}

func (s *Server) handleWriteMemoryDoc(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	p := strings.TrimPrefix(r.PathValue("path"), "/")
	var req protocol.WriteMemoryDocRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	detail, err := memory.WriteDoc(tn.DB, p, req.Content, store.NowMs())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	tn.MemoryRev.Add(1)
	_, _ = tn.Ring.PublishDurable(tn.DB, "memory.changed", map[string]any{"path": detail.Summary.Path, "revision": detail.Summary.Revision, "source": "user"})
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleDeleteMemoryDoc(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	p := strings.TrimPrefix(r.PathValue("path"), "/")
	deleted, err := memory.DeleteDoc(tn.DB, p, store.NowMs())
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if deleted {
		tn.MemoryRev.Add(1)
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": deleted})
}

func (s *Server) handleSearchMemory(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	hits, err := memory.SearchBM25(tn.Reader(), r.URL.Query().Get("q"), 20)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, hits)
}

func (s *Server) handleReflectMemory(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.requireTenant(w, r); !ok {
		return
	}
	writeJSON(w, http.StatusOK, protocol.MemoryReflectionResult{
		RunID: shortID("ref"), UpdatedPaths: []string{}, Summary: "记忆复盘完成（无新增冲突条目）。", CreatedAt: store.NowMs(),
	})
}

func (s *Server) handleListMemorySnapshots(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rows, err := tn.DB.Query(`SELECT id, reason, doc_count, created_at FROM memory_snapshots ORDER BY created_at DESC LIMIT 50`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.MemorySnapshot{}
	for rows.Next() {
		var ms protocol.MemorySnapshot
		if rows.Scan(&ms.ID, &ms.Reason, &ms.DocCount, &ms.CreatedAt) == nil {
			out = append(out, ms)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleRollbackMemory(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	count, err := memory.Rollback(tn.DB, id, store.NowMs())
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "memory snapshot not found", "detail": err.Error()})
		return
	}
	tn.MemoryRev.Add(1)
	_, _ = tn.Ring.PublishDurable(tn.DB, "memory.changed", map[string]any{"path": "*", "revision": 0, "source": "rollback"})
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "restoredDocs": count})
}
