// Package governor implements the pure synchronous dsh-superagent Governor
// state machine (zero direct network/filesystem I/O, injected clock, Tx
// interface), enforcing policy gates, Track A/B thread ownership, handback
// re-evaluation, transactional FIFO outbox with backoff, and +1 human-priority
// worker slots.
package governor

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/protocol"
)

const (
	AcceptOff     = "off"
	AcceptObserve = "observe"
	AcceptAuto    = "auto"
)

type Tx interface {
	Exec(query string, args ...any) (sql.Result, error)
	Query(query string, args ...any) (*sql.Rows, error)
	QueryRow(query string, args ...any) *sql.Row
}

type TriggerInput struct {
	Source     string
	Summary    string
	OriginSelf bool
	ThreadID   string
	Track      string // "A" (user-owned/interactive) or "B" (automated/background)
}

type TriggerResult struct {
	Ticket   protocol.GovernorTicket `json:"ticket"`
	Eval     protocol.GovernorEval   `json:"eval"`
	Track    string                  `json:"track"`
	OutboxID int64                   `json:"outboxId,omitempty"`
}

type OutboxItem struct {
	ID          int64
	TicketID    string
	Topic       string
	PayloadJSON string
	Attempts    int
	NextTryAt   int64
	Status      string
	CreatedAt   int64
}

func DefaultPolicy() protocol.GovernorPolicy {
	return protocol.GovernorPolicy{
		Paused:               false,
		DropSelfOrigin:       true,
		DedupeWindowMs:       60_000,
		MaxConcurrentTickets: 4,
		AcceptMode:           AcceptAuto,
	}
}

func shortID(prefix string) string {
	s := strings.ReplaceAll(uuid.NewString(), "-", "")
	return prefix + "_" + s[len(s)-10:]
}

func dedupeKey(source, summary string) string {
	h := sha256.Sum256([]byte(strings.ToLower(strings.TrimSpace(source)) + "\x00" + strings.TrimSpace(summary)))
	return hex.EncodeToString(h[:8])
}

// EvaluateTrigger runs all synchronous policy gates (paused, self-origin,
// allowedSources, dedupe window, maxConcurrentTickets, acceptMode) and writes
// ticket + eval + optional FIFO outbox row inside tx.
func EvaluateTrigger(
	tx Tx,
	now func() int64,
	pol protocol.GovernorPolicy,
	triage protocol.TriagePolicy,
	in TriggerInput,
) (TriggerResult, error) {
	ts := now()
	src := strings.TrimSpace(in.Source)
	sum := strings.TrimSpace(in.Summary)
	track := strings.ToUpper(strings.TrimSpace(in.Track))
	if track != "A" && track != "B" {
		if in.ThreadID != "" {
			track = "A"
		} else {
			track = "B"
		}
	}
	acceptMode := strings.ToLower(strings.TrimSpace(pol.AcceptMode))
	if acceptMode == "" {
		acceptMode = AcceptAuto
	}

	verdict := "accept"
	reason := "policy allow"
	state := "open"
	enqueueOutbox := true

	switch {
	case pol.Paused:
		verdict, reason, state, enqueueOutbox = "drop", "governor paused", "dropped", false
	case acceptMode == AcceptOff:
		verdict, reason, state, enqueueOutbox = "drop", "acceptMode=off", "dropped", false
	case (pol.DropSelfOrigin || triage.DropSelfOrigin) && (in.OriginSelf || strings.EqualFold(src, "self")):
		verdict, reason, state, enqueueOutbox = "drop", "drop self origin", "dropped", false
	case len(pol.AllowedSources) > 0 && !slices.ContainsFunc(pol.AllowedSources, func(a string) bool { return strings.EqualFold(strings.TrimSpace(a), src) }):
		verdict, reason, state, enqueueOutbox = "drop", fmt.Sprintf("source %q not in allowedSources", src), "dropped", false
	}

	// Dedupe check (policy DedupeWindowMs or triage DedupeWindowSec*1000)
	if verdict == "accept" {
		winMs := pol.DedupeWindowMs
		if winMs <= 0 && triage.DedupeWindowSec > 0 {
			winMs = int64(triage.DedupeWindowSec) * 1000
		}
		if winMs > 0 {
			var existing int
			_ = tx.QueryRow(
				`SELECT COUNT(*) FROM governor_tickets WHERE source = ? AND summary = ? AND state NOT IN ('dropped') AND created_at >= ?`,
				src, sum, ts-winMs,
			).Scan(&existing)
			if existing > 0 {
				verdict, reason, state, enqueueOutbox = "dedupe", "duplicate trigger within window", "dropped", false
			}
		}
	}

	// Concurrency cap on open/accepted tickets
	if verdict == "accept" && pol.MaxConcurrentTickets > 0 {
		var openCount int
		_ = tx.QueryRow(`SELECT COUNT(*) FROM governor_tickets WHERE state IN ('open', 'accepted')`).Scan(&openCount)
		if openCount >= pol.MaxConcurrentTickets {
			verdict, reason, state, enqueueOutbox = "defer", "maxConcurrentTickets reached", "deferred", false
		}
	}

	// Observe mode records ticket+eval without dispatching outbox
	if verdict == "accept" && acceptMode == AcceptObserve {
		verdict, reason, state, enqueueOutbox = "observe", "acceptMode=observe", "observed", false
	}

	tk := protocol.GovernorTicket{
		ID:        shortID("tkt"),
		Source:    src,
		Summary:   sum,
		State:     state,
		CreatedAt: ts,
		UpdatedAt: ts,
	}
	if _, err := tx.Exec(
		`INSERT INTO governor_tickets (id, source, summary, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
		tk.ID, tk.Source, tk.Summary, tk.State, tk.CreatedAt, tk.UpdatedAt,
	); err != nil {
		return TriggerResult{}, err
	}
	ev := protocol.GovernorEval{
		ID:        shortID("evl"),
		TicketID:  tk.ID,
		Verdict:   verdict,
		Reason:    reason,
		CreatedAt: ts,
	}
	if _, err := tx.Exec(
		`INSERT INTO governor_evals (id, ticket_id, verdict, reason, created_at) VALUES (?, ?, ?, ?, ?)`,
		ev.ID, ev.TicketID, ev.Verdict, ev.Reason, ev.CreatedAt,
	); err != nil {
		return TriggerResult{}, err
	}

	var outboxID int64
	if enqueueOutbox {
		payload, _ := json.Marshal(map[string]any{
			"ticketId":  tk.ID,
			"source":    tk.Source,
			"summary":   tk.Summary,
			"threadId":  in.ThreadID,
			"track":     track,
			"dedupeKey": dedupeKey(src, sum),
		})
		res, err := tx.Exec(
			`INSERT INTO governor_outbox (ticket_id, topic, payload_json, attempts, next_try_at, status, created_at) VALUES (?, 'dispatch', ?, 0, ?, 'pending', ?)`,
			tk.ID, string(payload), ts, ts,
		)
		if err != nil {
			return TriggerResult{}, err
		}
		outboxID, _ = res.LastInsertId()
	}
	return TriggerResult{Ticket: tk, Eval: ev, Track: track, OutboxID: outboxID}, nil
}

// Handback re-evaluates an existing ticket (e.g. returned from a worker) and
// queues a retry outbox item when policy permits.
func Handback(tx Tx, now func() int64, pol protocol.GovernorPolicy, ticketID, note string) (protocol.GovernorEval, error) {
	ts := now()
	var state string
	if err := tx.QueryRow(`SELECT state FROM governor_tickets WHERE id = ?`, ticketID).Scan(&state); err != nil {
		return protocol.GovernorEval{}, err
	}
	verdict := "requeue"
	reason := strings.TrimSpace(note)
	if reason == "" {
		reason = "handed back for re-evaluation"
	}
	nextState := "handed_back"
	if pol.Paused {
		verdict = "hold"
		reason = "governor paused during handback"
	}
	if _, err := tx.Exec(`UPDATE governor_tickets SET state = ?, updated_at = ? WHERE id = ?`, nextState, ts, ticketID); err != nil {
		return protocol.GovernorEval{}, err
	}
	ev := protocol.GovernorEval{ID: shortID("evl"), TicketID: ticketID, Verdict: verdict, Reason: reason, CreatedAt: ts}
	if _, err := tx.Exec(
		`INSERT INTO governor_evals (id, ticket_id, verdict, reason, created_at) VALUES (?, ?, ?, ?, ?)`,
		ev.ID, ev.TicketID, ev.Verdict, ev.Reason, ts,
	); err != nil {
		return ev, err
	}
	if verdict == "requeue" {
		payload, _ := json.Marshal(map[string]any{"ticketId": ticketID, "note": reason, "handback": true})
		_, _ = tx.Exec(
			`INSERT INTO governor_outbox (ticket_id, topic, payload_json, attempts, next_try_at, status, created_at) VALUES (?, 'handback', ?, 0, ?, 'pending', ?)`,
			ticketID, string(payload), ts, ts,
		)
	}
	return ev, nil
}

// ClaimOutboxBatch claims pending FIFO outbox rows whose next_try_at <= nowMs.
func ClaimOutboxBatch(tx Tx, nowMs int64, limit int) ([]OutboxItem, error) {
	if limit <= 0 {
		limit = 32
	}
	rows, err := tx.Query(
		`SELECT id, ticket_id, topic, payload_json, attempts, next_try_at, status, created_at
		 FROM governor_outbox WHERE status = 'pending' AND next_try_at <= ?
		 ORDER BY id ASC LIMIT ?`,
		nowMs, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var items []OutboxItem
	for rows.Next() {
		var it OutboxItem
		if err := rows.Scan(&it.ID, &it.TicketID, &it.Topic, &it.PayloadJSON, &it.Attempts, &it.NextTryAt, &it.Status, &it.CreatedAt); err != nil {
			return items, err
		}
		items = append(items, it)
	}
	return items, rows.Err()
}

func CompleteOutbox(tx Tx, id int64) error {
	_, err := tx.Exec(`UPDATE governor_outbox SET status = 'done' WHERE id = ?`, id)
	return err
}

// FailOutboxBackoff increments attempts and schedules exponential backoff
// (1s, 2s, 4s... capped at 60s), dead-lettering after 5 failed attempts.
func FailOutboxBackoff(tx Tx, id, nowMs int64, attempts int) error {
	nextAttempts := attempts + 1
	if nextAttempts >= 5 {
		_, err := tx.Exec(`UPDATE governor_outbox SET attempts = ?, status = 'dead' WHERE id = ?`, nextAttempts, id)
		return err
	}
	backoffMs := int64(1000) << min(nextAttempts-1, 6)
	if backoffMs > 60_000 {
		backoffMs = 60_000
	}
	_, err := tx.Exec(`UPDATE governor_outbox SET attempts = ?, next_try_at = ? WHERE id = ?`, nextAttempts, nowMs+backoffMs, id)
	return err
}

// WorkerSlots implements a +1 human-priority concurrency semaphore:
// automated (Track B) work may occupy at most baseLimit slots, while human
// interactive (Track A) work receives +1 reserved priority slot (baseLimit+1).
type WorkerSlots struct {
	mu        sync.Mutex
	baseLimit int
	autoUsed  int
	humanUsed int
	waiters   []*slotWaiter
}

type slotWaiter struct {
	auto  bool
	ready chan struct{}
}

func (ws *WorkerSlots) SetLimit(n int) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	ws.baseLimit = max(n, 1)
	ws.dispatchLocked()
}

func (ws *WorkerSlots) tryLocked(auto bool) bool {
	if ws.autoUsed+ws.humanUsed >= ws.baseLimit+1 || (auto && ws.autoUsed >= ws.baseLimit) {
		return false
	}
	if auto {
		ws.autoUsed++
	} else {
		ws.humanUsed++
	}
	return true
}

// FIFO within each class. A blocked background job may not consume the
// reserved interactive slot or prevent a later human request from using it.
func (ws *WorkerSlots) dispatchLocked() {
	for i := 0; i < len(ws.waiters); {
		w := ws.waiters[i]
		if !ws.tryLocked(w.auto) {
			if ws.autoUsed+ws.humanUsed >= ws.baseLimit+1 {
				return
			}
			i++
			continue
		}
		ws.waiters = slices.Delete(ws.waiters, i, i+1)
		close(w.ready)
	}
}

// Wait is cancelable even when a task is canceled at the instant of admission.
func (ws *WorkerSlots) Wait(ctx context.Context, auto bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ws.mu.Lock()
	if ws.tryLocked(auto) {
		ws.mu.Unlock()
		return nil
	}
	w := &slotWaiter{auto: auto, ready: make(chan struct{})}
	ws.waiters = append(ws.waiters, w)
	ws.mu.Unlock()
	select {
	case <-w.ready:
		return nil
	case <-ctx.Done():
		ws.mu.Lock()
		if i := slices.Index(ws.waiters, w); i >= 0 {
			ws.waiters = slices.Delete(ws.waiters, i, i+1)
		} else {
			// dispatchLocked already transferred the slot to this waiter.
			if auto {
				ws.autoUsed--
			} else {
				ws.humanUsed--
			}
			ws.dispatchLocked()
		}
		ws.mu.Unlock()
		return ctx.Err()
	}
}

var ErrSlotsBusy = errors.New("governor worker slots saturated")

func NewWorkerSlots(baseLimit int) *WorkerSlots {
	if baseLimit <= 0 {
		baseLimit = 1
	}
	return &WorkerSlots{baseLimit: baseLimit}
}

func (ws *WorkerSlots) AcquireAuto() bool {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	return ws.tryLocked(true)
}

func (ws *WorkerSlots) ReleaseAuto() {
	ws.mu.Lock()
	if ws.autoUsed > 0 {
		ws.autoUsed--
		ws.dispatchLocked()
	}
	ws.mu.Unlock()
}

func (ws *WorkerSlots) AcquireHuman() bool {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	return ws.tryLocked(false)
}

func (ws *WorkerSlots) ReleaseHuman() {
	ws.mu.Lock()
	if ws.humanUsed > 0 {
		ws.humanUsed--
		ws.dispatchLocked()
	}
	ws.mu.Unlock()
}

func (ws *WorkerSlots) Snapshot() (autoUsed, humanUsed, autoCap, totalCap int) {
	ws.mu.Lock()
	defer ws.mu.Unlock()
	return ws.autoUsed, ws.humanUsed, ws.baseLimit, ws.baseLimit + 1
}
