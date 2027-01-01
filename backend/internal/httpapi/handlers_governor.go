package httpapi

import (
	"net/http"

	"github.com/wuonhai/oka/internal/governor"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

func (s *Server) requireGovernor(w http.ResponseWriter, r *http.Request) (*store.Tenant, bool) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return nil, false
	}
	if s.Cfg.Mode == protocol.ServerModeServer && ac.Role == protocol.RoleUser {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "governor requires admin or owner role", "code": "FORBIDDEN"})
		return nil, false
	}
	return tn, true
}

func (s *Server) handleGovernorTrigger(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	var req struct {
		Source     string `json:"source"`
		Summary    string `json:"summary"`
		OriginSelf bool   `json:"originSelf"`
		ThreadID   string `json:"threadId"`
		Track      string `json:"track"`
	}
	_ = decodeJSON(r, &req)
	pol := governor.DefaultPolicy()
	_, _ = store.GetMetaJSON(tn.DB, store.MetaGovernorPolicy, &pol)
	tx, err := tn.DB.Begin()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer func() { _ = tx.Rollback() }()
	res, err := governor.EvaluateTrigger(tx, store.NowMs, pol, tn.GetTriage(), governor.TriggerInput{
		Source:     req.Source,
		Summary:    req.Summary,
		OriginSelf: req.OriginSelf,
		ThreadID:   req.ThreadID,
		Track:      req.Track,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleGovernorDecide(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	var req struct {
		TicketID string `json:"ticketId"`
		Verdict  string `json:"verdict"`
		Reason   string `json:"reason"`
	}
	_ = decodeJSON(r, &req)
	now := store.NowMs()
	_, _ = tn.DB.Exec(`UPDATE governor_tickets SET state=?, updated_at=? WHERE id=?`, req.Verdict, now, req.TicketID)
	ev := protocol.GovernorEval{ID: shortID("evl"), TicketID: req.TicketID, Verdict: req.Verdict, Reason: req.Reason, CreatedAt: now}
	_, _ = tn.DB.Exec(`INSERT INTO governor_evals (id, ticket_id, verdict, reason, created_at) VALUES (?, ?, ?, ?, ?)`, ev.ID, ev.TicketID, ev.Verdict, ev.Reason, ev.CreatedAt)
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handleGovernorHandback(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	var req struct {
		TicketID string `json:"ticketId"`
		Note     string `json:"note"`
	}
	_ = decodeJSON(r, &req)
	pol := governor.DefaultPolicy()
	_, _ = store.GetMetaJSON(tn.DB, store.MetaGovernorPolicy, &pol)
	tx, err := tn.DB.Begin()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer func() { _ = tx.Rollback() }()
	ev, err := governor.Handback(tx, store.NowMs, pol, req.TicketID, req.Note)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error()})
		return
	}
	if err := tx.Commit(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "ticketId": req.TicketID, "eval": ev})
}

func (s *Server) handleGovernorReport(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	var req struct {
		TicketID string `json:"ticketId"`
		Summary  string `json:"summary"`
	}
	_ = decodeJSON(r, &req)
	_, _ = tn.DB.Exec(`UPDATE governor_tickets SET state='reported', summary=?, updated_at=? WHERE id=?`, req.Summary, store.NowMs(), req.TicketID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleGetGovernorPolicy(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	pol := governor.DefaultPolicy()
	_, _ = store.GetMetaJSON(tn.DB, store.MetaGovernorPolicy, &pol)
	writeJSON(w, http.StatusOK, pol)
}

func (s *Server) handlePutGovernorPolicy(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	var pol protocol.GovernorPolicy
	if err := decodeJSON(r, &pol); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	if err := store.SetMetaJSON(tn.DB, store.MetaGovernorPolicy, pol); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "无法保存调度设置"})
		return
	}
	tn.Slots.SetLimit(pol.MaxConcurrentTickets)
	writeJSON(w, http.StatusOK, pol)
}

func (s *Server) handlePauseGovernor(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	var req struct {
		Paused bool `json:"paused"`
	}
	_ = decodeJSON(r, &req)
	pol := governor.DefaultPolicy()
	_, _ = store.GetMetaJSON(tn.DB, store.MetaGovernorPolicy, &pol)
	pol.Paused = req.Paused
	_ = store.SetMetaJSON(tn.DB, store.MetaGovernorPolicy, pol)
	writeJSON(w, http.StatusOK, pol)
}

func (s *Server) handleListGovernorTickets(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	rows, err := tn.Reader().Query(`SELECT id, source, summary, state, created_at, updated_at FROM governor_tickets ORDER BY created_at DESC LIMIT 100`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.GovernorTicket{}
	for rows.Next() {
		var tk protocol.GovernorTicket
		if rows.Scan(&tk.ID, &tk.Source, &tk.Summary, &tk.State, &tk.CreatedAt, &tk.UpdatedAt) == nil {
			out = append(out, tk)
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleListGovernorEvals(w http.ResponseWriter, r *http.Request) {
	tn, ok := s.requireGovernor(w, r)
	if !ok {
		return
	}
	rows, err := tn.Reader().Query(`SELECT id, ticket_id, verdict, reason, created_at FROM governor_evals ORDER BY created_at DESC LIMIT 100`)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	defer rows.Close()
	out := []protocol.GovernorEval{}
	for rows.Next() {
		var ev protocol.GovernorEval
		if rows.Scan(&ev.ID, &ev.TicketID, &ev.Verdict, &ev.Reason, &ev.CreatedAt) == nil {
			out = append(out, ev)
		}
	}
	writeJSON(w, http.StatusOK, out)
}
