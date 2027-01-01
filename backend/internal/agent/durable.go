// Package agent implements the durable turn execution engine (pi-durable):
// canonical turn_entries journaling, call_memos crash recovery with Safe vs
// UnsafeExternal NeedsReview, idempotent sends, per-thread turn serialization,
// KV-Cache-stable wire prefix caching, non-destructive L2/L3 compaction,
// turn-level taint barrier & approval gates, stream_delta batching, and merged
// DSH 4-bucket atomic quota settlement.
package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
)

const (
	MaxToolSteps          = 8
	MaxAttachmentChars    = 24000
	InlineAttachmentBytes = 16 * 1024
	InlineAttachmentRunes = 4000
	DeltaBatchBytes       = 256
	DeltaBatchInterval    = 40 * time.Millisecond
	CheckpointBytes       = 4 * 1024
	CheckpointInterval    = 1000 * time.Millisecond
)

type ToolHandler func(ctx context.Context, t *store.Tenant, name, argsJSON string) (string, error)

type activeRun struct {
	id     uint64
	cancel context.CancelFunc
	done   chan struct{}
}

type DecisionResolution struct {
	Approved     bool
	GrantSession bool
	Skipped      bool
	Label        string
}

type pendingDecision struct {
	ch         chan DecisionResolution
	wsID       string
	threadID   string
	grantScope string
}

type Engine struct {
	LLM            *llm.Client
	Accounts       auth.AccountStore
	SystemPrompt   string
	AllowFaux      bool
	ExtraTools     []llm.ToolSpec
	RunExtraTool   ToolHandler
	OnDecisionOpen func(t *store.Tenant, sourceChannel string, d protocol.DecisionCard)
	OnTurnIdle     func(wsID, threadID string)

	rootCtx     context.Context
	rootCancel  context.CancelFunc
	prefixCache *WirePrefixCache

	runSeq            atomic.Uint64
	mu                sync.Mutex
	runs              map[string]*activeRun                            // key: workspaceID:threadID
	sessionGrants     map[string]bool                                  // key: workspaceID:threadID:scope
	declaredSkills    map[string]map[string]extensions.SkillPromptMeta // key: workspaceID:threadID
	declaredSkillBase map[string]string                                // key: workspaceID:threadID

	taskWaitMu sync.Mutex
	taskWait   map[string]chan struct{} // taskID -> closed on completion

	decMu   sync.Mutex
	decWait map[string]*pendingDecision // decisionID -> buffered(1) + scope

	wg sync.WaitGroup
}

func NewEngine(llmClient *llm.Client, accs auth.AccountStore) *Engine {
	rctx, rcancel := context.WithCancel(context.Background())
	return &Engine{
		LLM:               llmClient,
		Accounts:          accs,
		rootCtx:           rctx,
		rootCancel:        rcancel,
		prefixCache:       NewWirePrefixCache(DefaultPrefixCacheCap),
		runs:              make(map[string]*activeRun),
		sessionGrants:     make(map[string]bool),
		declaredSkills:    make(map[string]map[string]extensions.SkillPromptMeta),
		declaredSkillBase: make(map[string]string),
		taskWait:          make(map[string]chan struct{}),
		decWait:           make(map[string]*pendingDecision),
	}
}

// IsThreadBusy reports whether a turn is currently running or queued on (wsID, threadID).
func (e *Engine) IsThreadBusy(wsID, threadID string) bool {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	e.mu.Lock()
	busy := e.runs[wsID+":"+threadID] != nil
	e.mu.Unlock()
	return busy
}

// ResetDeclaredSkills clears the thread's frozen skill baseline so the next turn re-snapshots.
func (e *Engine) ResetDeclaredSkills(wsID, threadID string) {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	key := wsID + ":" + threadID
	e.mu.Lock()
	delete(e.declaredSkills, key)
	delete(e.declaredSkillBase, key)
	e.mu.Unlock()
}

func (e *Engine) hasSessionGrant(wsID, threadID, scope string) bool {
	if scope == "" {
		return false
	}
	e.mu.Lock()
	ok := e.sessionGrants[wsID+":"+threadID+":"+scope]
	e.mu.Unlock()
	return ok
}

func (e *Engine) grantSessionScope(wsID, threadID, scope string) {
	if scope == "" {
		return
	}
	e.mu.Lock()
	e.sessionGrants[wsID+":"+threadID+":"+scope] = true
	e.mu.Unlock()
}

func (e *Engine) ClearSessionGrants(wsID, threadID string) {
	prefix := wsID + ":" + threadID + ":"
	e.mu.Lock()
	for k := range e.sessionGrants {
		if strings.HasPrefix(k, prefix) {
			delete(e.sessionGrants, k)
		}
	}
	delete(e.declaredSkills, wsID+":"+threadID)
	delete(e.declaredSkillBase, wsID+":"+threadID)
	e.mu.Unlock()
}

func (e *Engine) Shutdown(ctx context.Context) {
	if e.rootCancel != nil {
		e.rootCancel()
	}
	e.mu.Lock()
	for _, r := range e.runs {
		if r.cancel != nil {
			r.cancel()
		}
	}
	e.mu.Unlock()

	done := make(chan struct{})
	go func() {
		e.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (e *Engine) InvalidatePrefixCache(wsID, threadID string) {
	if e.prefixCache != nil {
		e.prefixCache.InvalidateThread(wsID, threadID)
	}
}

func (e *Engine) registerTaskWait(taskID string) {
	e.taskWaitMu.Lock()
	if _, ok := e.taskWait[taskID]; !ok {
		e.taskWait[taskID] = make(chan struct{})
	}
	e.taskWaitMu.Unlock()
}

func (e *Engine) notifyTaskDone(taskID string) {
	e.taskWaitMu.Lock()
	if ch, ok := e.taskWait[taskID]; ok {
		close(ch)
		delete(e.taskWait, taskID)
	}
	e.taskWaitMu.Unlock()
}

// WaitTask blocks until taskID finishes or ctx expires (zero DB polling!).
func (e *Engine) WaitTask(ctx context.Context, taskID string) bool {
	e.taskWaitMu.Lock()
	ch, ok := e.taskWait[taskID]
	e.taskWaitMu.Unlock()
	if !ok {
		return true
	}
	select {
	case <-ch:
		return true
	case <-ctx.Done():
		return false
	}
}

func (e *Engine) registerDecisionWait(decID, wsID, threadID, grantScope string) chan DecisionResolution {
	ch := make(chan DecisionResolution, 1)
	e.decMu.Lock()
	e.decWait[decID] = &pendingDecision{
		ch:         ch,
		wsID:       wsID,
		threadID:   threadID,
		grantScope: grantScope,
	}
	e.decMu.Unlock()
	return ch
}

func (e *Engine) GetDecisionGrantScope(decID string) string {
	e.decMu.Lock()
	pd, ok := e.decWait[decID]
	scope := ""
	if ok && pd != nil {
		scope = pd.grantScope
	}
	e.decMu.Unlock()
	return scope
}

func (e *Engine) clearDecisionWait(decID string) {
	e.decMu.Lock()
	delete(e.decWait, decID)
	e.decMu.Unlock()
}

// SignalDecision wakes a turn blocked on a pending Approval/NeedsReview DecisionCard.
func (e *Engine) SignalDecision(decID string, res DecisionResolution) {
	e.decMu.Lock()
	pd, ok := e.decWait[decID]
	if ok {
		delete(e.decWait, decID)
	}
	e.decMu.Unlock()
	if ok && pd != nil {
		select {
		case pd.ch <- res:
		default:
		}
	}
}

func newID(prefix string) string {
	s := strings.ReplaceAll(uuid.NewString(), "-", "")
	return prefix + "_" + s[len(s)-10:]
}

func (e *Engine) Cancel(threadKey string) bool {
	e.mu.Lock()
	r, ok := e.runs[threadKey]
	e.mu.Unlock()
	if ok && r != nil && r.cancel != nil {
		r.cancel()
		return true
	}
	return false
}

// RecoverTenant inspects crashed `running` tasks on workspace open/restart:
//   - If an `intent_committed` unsafe_external call_memo exists, it NEVER
//     auto-re-executes; it transitions to waiting_decision and creates a
//     pending NeedsReview Approval DecisionCard.
//   - Otherwise, zombie `running` tasks and `streaming` messages are cleanly
//     reconciled so no dead spinners remain after crash/restart.
func (e *Engine) RecoverTenant(ctx context.Context, t *store.Tenant) (int, error) {
	_ = ctx
	rows, err := t.DB.Query(`SELECT task_id, thread_id, title FROM tasks WHERE state IN ('running', 'queued')`)
	if err != nil {
		return 0, err
	}
	type runningTask struct{ id, threadID, title string }
	var stuck []runningTask
	for rows.Next() {
		var rt runningTask
		if rows.Scan(&rt.id, &rt.threadID, &rt.title) == nil {
			stuck = append(stuck, rt)
		}
	}
	_ = rows.Close()

	now := store.NowMs()
	recovered := 0
	for _, rt := range stuck {
		unsafeMemos, _ := ListUnresolvedUnsafeMemos(t.DB, rt.id)
		thrCopy := rt.threadID
		if len(unsafeMemos) > 0 {
			decID := newID("dec")
			m := unsafeMemos[0]
			opts := []protocol.DecisionOption{
				{ID: "approve", Label: "确认已检查并继续", Tone: "primary"},
				{ID: "reject", Label: "终止该任务", Tone: "danger"},
			}
			oj, _ := json.Marshal(opts)
			body := fmt.Sprintf("任务在执行高风险外部工具 `%s` (call_id=%s) 时中断，为防止重复副作用，未自动重执行，请人工复核。", m.ToolName, m.CallID)
			_, _ = t.DB.Exec(
				`INSERT INTO decisions (decision_id, task_id, thread_id, kind, status, title, body, risk, allow_custom_input, options_json, created_at)
				 VALUES (?, ?, ?, 'needs_review', 'pending', '中断恢复需要人工复核', ?, 'high', 0, ?, ?)`,
				decID, rt.id, rt.threadID, body, string(oj), now,
			)
			_, _ = t.DB.Exec(`UPDATE tasks SET state='waiting_decision', step_label='needs_review', updated_at=? WHERE task_id=?`, now, rt.id)
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": protocol.TaskSummary{
				TaskID: rt.id, Title: rt.title, State: protocol.TaskWaitingDecision, StepLabel: "needs_review", UpdatedAt: now, ThreadID: &thrCopy,
			}})
			d := protocol.DecisionCard{
				DecisionID: decID, TaskID: &rt.id, ThreadID: &thrCopy, Kind: protocol.DecisionNeedsReview,
				Status: protocol.DecisionPending, Title: "中断恢复需要人工复核", Body: body, Options: opts, CreatedAt: now,
			}
			_, _ = t.Ring.PublishDurable(t.DB, "decision.open", map[string]any{"decision": d})
		} else {
			_, _ = t.DB.Exec(`UPDATE tasks SET state='failed', step_label='recovered_interrupted', updated_at=? WHERE task_id=?`, now, rt.id)
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": protocol.TaskSummary{
				TaskID: rt.id, Title: rt.title, State: protocol.TaskFailed, StepLabel: "recovered_interrupted", UpdatedAt: now, ThreadID: &thrCopy,
			}})
		}
		// Ensure no streaming message remains stuck
		_, _ = t.DB.Exec(`UPDATE messages SET status='stopped' WHERE task_id=? AND status='streaming'`, rt.id)
		recovered++
	}
	// Reconcile any historical messages with tool_capsule still stuck in state="running".
	msgRows, merr := t.DB.Query(`SELECT id, status, blocks_json FROM messages WHERE status IN ('streaming', 'stopped', 'error') AND blocks_json LIKE '%"running"%'`)
	if merr == nil {
		type stuckMsg struct {
			id, status, blocksJSON string
		}
		var stuckMsgs []stuckMsg
		for msgRows.Next() {
			var sm stuckMsg
			if msgRows.Scan(&sm.id, &sm.status, &sm.blocksJSON) == nil {
				stuckMsgs = append(stuckMsgs, sm)
			}
		}
		_ = msgRows.Close()
		for _, sm := range stuckMsgs {
			var blocks []protocol.MessageBlock
			if json.Unmarshal([]byte(sm.blocksJSON), &blocks) != nil {
				continue
			}
			changed := false
			for i := range blocks {
				if blocks[i].Type == "tool_capsule" && blocks[i].State == protocol.CapsuleRunning {
					blocks[i].State = protocol.CapsuleFailed
					if blocks[i].Detail == nil || strings.TrimSpace(*blocks[i].Detail) == "" {
						det := "任务已中断"
						blocks[i].Detail = &det
					}
					changed = true
				}
			}
			nextStatus := sm.status
			if nextStatus == string(protocol.StatusStreaming) {
				nextStatus = string(protocol.StatusStopped)
				changed = true
			}
			if !changed {
				continue
			}
			nb, merr := json.Marshal(blocks)
			if merr != nil {
				continue
			}
			_, _ = t.DB.Exec(`UPDATE messages SET status=?, blocks_json=? WHERE id=?`, nextStatus, string(nb), sm.id)
		}
	}
	return recovered, nil
}

// SendUserMessage enforces durable IdempotencyKey dedupe, atomic quota
// reservation, frozen turn_entries ingest, and per-thread serialized turn execution.
func (e *Engine) SendUserMessage(
	ctx context.Context,
	t *store.Tenant,
	accountID string,
	req protocol.SendMessageRequest,
	sourceChannel string,
) (protocol.SendMessageResponse, error) {
	text := strings.TrimSpace(req.Text)
	if text == "" && len(req.Attachments) == 0 {
		return protocol.SendMessageResponse{}, fmt.Errorf("message text must not be empty")
	}
	threadID := store.MainThreadID
	if req.ThreadID != nil && strings.TrimSpace(*req.ThreadID) != "" {
		threadID = strings.TrimSpace(*req.ThreadID)
	}

	// Persistent idempotency check BEFORE quota reservation or LLM dispatch
	idemScope := ""
	if req.IdempotencyKey != nil && strings.TrimSpace(*req.IdempotencyKey) != "" {
		idemScope = threadID + ":" + strings.TrimSpace(*req.IdempotencyKey)
		if cached, ok := LookupIdempotency(t.DB, idemScope); ok {
			return cached, nil
		}
	}

	// Mode queue/steer while a run is active on this thread -> enqueue into inbox
	key := t.WorkspaceID + ":" + threadID
	e.mu.Lock()
	active := e.runs[key]
	e.mu.Unlock()
	if active != nil && (req.Mode == protocol.DispatchQueue || req.Mode == protocol.DispatchSteer) {
		inboxID := newID("inb")
		kind := string(req.Mode)
		now := store.NowMs()
		_, _ = t.DB.Exec(
			`INSERT INTO inbox (id, task_id, thread_id, text, kind, position, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)`,
			inboxID, "active", threadID, text, kind, now,
		)
		items, _ := ListInbox(t)
		_, _ = t.Ring.PublishDurable(t.DB, "inbox.updated", map[string]any{"task_id": "active", "thread_id": threadID, "items": items})
		thrCopy := threadID
		return protocol.SendMessageResponse{Action: "queued", MessageID: inboxID, ThreadID: &thrCopy, InboxID: &inboxID}, nil
	}

	if e.Accounts != nil && accountID != "" {
		t.SetAccountID(accountID)
	}
	var resID string
	now := store.NowMs()
	if e.Accounts != nil && accountID != "" {
		res, err := e.Accounts.ReserveQuota(ctx, accountID, 10_000, 4, now)
		if err != nil {
			return protocol.SendMessageResponse{}, err
		}
		resID = res.ID
	}

	userMsgID := newID("msg")
	taskID := newID("task")
	thrCopy := threadID
	var srcPtr *string
	if sourceChannel != "" {
		s := sourceChannel
		srcPtr = &s
	}
	userMsg := protocol.ChatMessage{
		ID:            userMsgID,
		Role:          protocol.RoleMsgUser,
		Status:        protocol.StatusComplete,
		CreatedAt:     now,
		Blocks:        []protocol.MessageBlock{{Type: "text", Markdown: text}},
		Attachments:   req.Attachments,
		ReplyToID:     req.ReplyToID,
		SourceChannel: srcPtr,
		ThreadID:      &thrCopy,
	}
	task := protocol.TaskSummary{
		TaskID:    taskID,
		Title:     truncateRunes(text, 28),
		State:     protocol.TaskRunning,
		StepLabel: "thinking",
		UpdatedAt: now,
		ThreadID:  &thrCopy,
	}
	resp := protocol.SendMessageResponse{
		Action:    "started",
		MessageID: userMsgID,
		ThreadID:  &thrCopy,
		TaskID:    &taskID,
	}

	frozenContent := FreezeUserTurnContent(t, text, req.Attachments)

	// Persist thread + user message + task + frozen turn_entry + idempotency key atomically
	tx, err := t.DB.Begin()
	if err != nil {
		e.releaseReservation(resID, accountID)
		return protocol.SendMessageResponse{}, err
	}
	_, _ = tx.Exec(`INSERT OR IGNORE INTO threads (id, title, pinned, archived, updated_at) VALUES (?, ?, 0, 0, ?)`, threadID, "新对话", now)
	blocksJSON, _ := json.Marshal(userMsg.Blocks)
	attsJSON, _ := json.Marshal(userMsg.Attachments)
	reactJSON, _ := json.Marshal(userMsg.Reactions)
	if _, err := tx.Exec(
		`INSERT INTO messages (id, thread_id, role, status, thinking, blocks_json, attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel, created_at)
		 VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 0, NULL, ?, ?, ?)`,
		userMsg.ID, threadID, string(userMsg.Role), string(userMsg.Status), string(blocksJSON), string(attsJSON), string(reactJSON), userMsg.ReplyToID, userMsg.SourceChannel, now,
	); err != nil {
		_ = tx.Rollback()
		e.releaseReservation(resID, accountID)
		return protocol.SendMessageResponse{}, err
	}
	if _, err := tx.Exec(
		`INSERT INTO tasks (task_id, thread_id, title, state, step_label, tool_capsule, snapshot_id, updated_at)
		 VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
		task.TaskID, threadID, task.Title, string(task.State), task.StepLabel, now,
	); err != nil {
		_ = tx.Rollback()
		e.releaseReservation(resID, accountID)
		return protocol.SendMessageResponse{}, err
	}
	if _, err := tx.Exec(
		`INSERT INTO turn_entries (thread_id, task_id, role, content, kind, created_at) VALUES (?, ?, 'user', ?, 'user', ?)`,
		threadID, taskID, frozenContent, now,
	); err != nil {
		_ = tx.Rollback()
		e.releaseReservation(resID, accountID)
		return protocol.SendMessageResponse{}, err
	}
	if idemScope != "" {
		if err := SaveIdempotencyTx(tx, idemScope, resp, now); err != nil {
			_ = tx.Rollback()
			if cached, ok := LookupIdempotency(t.DB, idemScope); ok {
				e.releaseReservation(resID, accountID)
				return cached, nil
			}
			e.releaseReservation(resID, accountID)
			return protocol.SendMessageResponse{}, err
		}
	}
	_, _ = tx.Exec(`UPDATE threads SET updated_at = ? WHERE id = ?`, now, threadID)
	if err := tx.Commit(); err != nil {
		e.releaseReservation(resID, accountID)
		return protocol.SendMessageResponse{}, err
	}
	t.TurnEntryRev.Add(1)

	_, _ = t.Ring.PublishDurable(t.DB, "message.upsert", map[string]any{"message": userMsg})
	_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})

	// Register active run token (interrupt prior only when mode==interrupt; wait for prior to serialize!)
	myID := e.runSeq.Add(1)
	baseCtx := e.rootCtx
	if baseCtx == nil {
		baseCtx = context.Background()
	}
	runCtx, cancel := context.WithCancel(baseCtx)
	myRun := &activeRun{id: myID, cancel: cancel, done: make(chan struct{})}

	e.mu.Lock()
	prev := e.runs[key]
	if prev != nil && req.Mode == protocol.DispatchInterrupt {
		prev.cancel()
	}
	e.runs[key] = myRun
	e.mu.Unlock()

	e.registerTaskWait(taskID)
	t.AddActiveOp(1)
	e.wg.Add(1)
	go func() {
		defer func() {
			e.wg.Done()
			t.AddActiveOp(-1)
			e.mu.Lock()
			if cur := e.runs[key]; cur != nil && cur.id == myID {
				delete(e.runs, key)
			}
			onIdle := e.OnTurnIdle
			e.mu.Unlock()
			close(myRun.done)
			e.notifyTaskDone(taskID)
			cancel()
			if onIdle != nil {
				go onIdle(t.WorkspaceID, threadID)
			}
		}()
		// Serialize overlapping turns on same (workspaceID, threadID)
		if prev != nil {
			select {
			case <-prev.done:
			case <-runCtx.Done():
			}
		}
		e.runTurn(runCtx, t, accountID, resID, threadID, task, text, sourceChannel)
	}()

	return resp, nil
}

func (e *Engine) releaseReservation(resID, accountID string) {
	if resID != "" && e.Accounts != nil && accountID != "" {
		_, _ = e.Accounts.SettleQuota(context.Background(), resID, accountID, 0, 0, 0, 0, 0, store.NowMs())
	}
}

func (e *Engine) recordUsage(t *store.Tenant, accountID, modelID string, u llm.Usage) {
	micros := llm.EstimateUsageCostUSDMicros(modelID, u.UncachedInputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens)
	var updatedQuota *protocol.AccountQuotaView
	if e.Accounts != nil && accountID != "" {
		if q, err := e.Accounts.RecordUsageCost(context.Background(), accountID, u.UncachedInputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, micros, store.NowMs()); err == nil {
			qc := q
			updatedQuota = &qc
		}
	}
	day := time.Now().UTC().Add(8 * time.Hour).Format("2006-01-02")
	_ = t.RecordDailyUsage(day, u.UncachedInputTokens, u.OutputTokens, u.CacheReadTokens, u.CacheWriteTokens, micros)
	rep, _ := t.GetUsageReport()
	t.Ring.PublishEphemeral("usage.updated", map[string]any{"usage": rep, "quota": updatedQuota})
}

type turnUsageTotals struct {
	in, out, cr, cw, micros uint64
}

func (e *Engine) runTurn(ctx context.Context, t *store.Tenant, accountID, resID, threadID string, task protocol.TaskSummary, prompt, sourceChannel string) {
	thrCopy := threadID
	task.ThreadID = &thrCopy
	asstMsgID := newID("msg")
	createdAt := store.NowMs() // kept immutable across all updates!
	asstMsg := protocol.ChatMessage{
		ID:        asstMsgID,
		Role:      protocol.RoleMsgAssistant,
		Status:    protocol.StatusStreaming,
		CreatedAt: createdAt,
		Blocks:    []protocol.MessageBlock{},
		TaskID:    &task.TaskID,
		ThreadID:  &thrCopy,
	}
	if sourceChannel != "" {
		asstMsg.SourceChannel = &sourceChannel
	}

	var totals turnUsageTotals
	settled := false
	settleOnce := func(modelID string) {
		if settled {
			return
		}
		settled = true
		var updatedQuota *protocol.AccountQuotaView
		if e.Accounts != nil && accountID != "" {
			if q, err := e.Accounts.SettleQuota(context.Background(), resID, accountID, totals.in, totals.out, totals.cr, totals.cw, totals.micros, store.NowMs()); err == nil {
				qc := q
				updatedQuota = &qc
			}
		}
		if totals.in > 0 || totals.out > 0 || totals.cr > 0 || totals.cw > 0 {
			day := time.Now().UTC().Add(8 * time.Hour).Format("2006-01-02")
			_ = t.RecordDailyUsage(day, totals.in, totals.out, totals.cr, totals.cw, totals.micros)
			rep, _ := t.GetUsageReport()
			t.Ring.PublishEphemeral("usage.updated", map[string]any{"usage": rep, "quota": updatedQuota})
		}
		_ = modelID
	}

	defer func() {
		if rec := recover(); rec != nil {
			asstMsg.Status = protocol.StatusError
			asstMsg.Blocks = append(asstMsg.Blocks, protocol.MessageBlock{Type: "text", Markdown: fmt.Sprintf("内部异常已恢复：%v", rec)})
			task.State = protocol.TaskFailed
			task.StepLabel = "panic_recovered"
			task.UpdatedAt = store.NowMs()
			_ = SaveMessage(t, asstMsg)
			_ = SaveTask(t, threadID, task)
			_, _ = t.Ring.PublishDurable(t.DB, "message.upsert", map[string]any{"message": asstMsg})
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})
		}
		settleOnce("")
	}()

	// Serialize each conversation separately, then admit work within this
	// tenant. Waiting on an approval must not occupy an execution slot.
	auto := sourceChannel == "schedule"
	held := false
	release := func() {
		if !held {
			return
		}
		held = false
		if auto {
			t.Slots.ReleaseAuto()
		} else {
			t.Slots.ReleaseHuman()
		}
	}
	defer release()
	acquire := func() error {
		if t.Slots == nil {
			return nil
		}
		if auto {
			held = t.Slots.AcquireAuto()
		} else {
			held = t.Slots.AcquireHuman()
		}
		if !held {
			task.State, task.StepLabel, task.UpdatedAt = protocol.TaskQueued, "queued", store.NowMs()
			_ = SaveTask(t, threadID, task)
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})
			if err := t.Slots.Wait(ctx, auto); err != nil {
				return err
			}
			held = true
			task.State, task.StepLabel, task.UpdatedAt = protocol.TaskRunning, "thinking", store.NowMs()
			_ = SaveTask(t, threadID, task)
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})
		}
		return ctx.Err()
	}
	if err := acquire(); err != nil {
		task.State, task.StepLabel, task.UpdatedAt = protocol.TaskCanceled, "stopped", store.NowMs()
		_ = SaveTask(t, threadID, task)
		_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})
		return
	}

	// Publish initial streaming message BEFORE calling LLM
	_ = SaveMessage(t, asstMsg)
	_, _ = t.Ring.PublishDurable(t.DB, "message.upsert", map[string]any{"message": asstMsg})

	modelState := t.SnapshotModelState()
	routing := modelState.Routing.Normalized()
	planner := routing.EffectivePlanner()
	executor := routing.EffectiveExecutor()

	var (
		textBuf             strings.Builder
		thinkBuf            strings.Builder
		toolBlock           []protocol.MessageBlock
		seenCallCount       = map[string]int{} // per-call signature counts
		lastBatchSig        string
		oscillationHits     int
		consecutiveErrs     int
		forceSynthesisOnly  bool
		taintUntrustedInput bool
		taintSensitiveRead  bool
		overflowRetried     bool
		visionFallbackUsed  bool
		useExec             bool
		activeModelID       string
	)
	turnImages := loadLatestTurnImages(t, threadID)

	syncStreamingBlocks := func() {
		blocks := append([]protocol.MessageBlock{}, toolBlock...)
		if textBuf.Len() > 0 {
			blocks = append(blocks, protocol.MessageBlock{Type: "text", Markdown: textBuf.String()})
		}
		asstMsg.Blocks = blocks
		if thinkBuf.Len() > 0 {
			th := thinkBuf.String()
			asstMsg.Thinking = &th
		}
		_ = SaveMessage(t, asstMsg)
		_, _ = t.Ring.PublishDurable(t.DB, "message.upsert", map[string]any{"message": asstMsg})
	}

	// stream_delta batcher (40ms or 256B) + SQLite draft checkpoint (4KiB or 1000ms)
	var deltaMu sync.Mutex
	var pendText, pendThink strings.Builder
	var lastDeltaFlush = time.Now()
	var lastCheckpoint = time.Now()
	var sinceCheckpoint int

	flushDeltas := func(force bool) {
		deltaMu.Lock()
		txStr := pendText.String()
		thStr := pendThink.String()
		size := len(txStr) + len(thStr)
		if !force && size < DeltaBatchBytes && time.Since(lastDeltaFlush) < DeltaBatchInterval {
			deltaMu.Unlock()
			return
		}
		if size > 0 {
			pendText.Reset()
			pendThink.Reset()
			lastDeltaFlush = time.Now()
		}
		deltaMu.Unlock()
		if txStr != "" {
			t.Ring.PublishEphemeral("stream_delta", map[string]any{"thread_id": threadID, "message_id": asstMsgID, "delta": txStr})
		}
		if thStr != "" {
			t.Ring.PublishEphemeral("stream_delta", map[string]any{"thread_id": threadID, "message_id": asstMsgID, "thinking_delta": thStr})
		}
	}

	maybeCheckpoint := func(addedBytes int) {
		sinceCheckpoint += addedBytes
		if sinceCheckpoint >= CheckpointBytes || time.Since(lastCheckpoint) >= CheckpointInterval {
			sinceCheckpoint = 0
			lastCheckpoint = time.Now()
			blocks := append([]protocol.MessageBlock{}, toolBlock...)
			if textBuf.Len() > 0 {
				blocks = append(blocks, protocol.MessageBlock{Type: "text", Markdown: textBuf.String()})
			}
			asstMsg.Blocks = blocks
			if thinkBuf.Len() > 0 {
				th := thinkBuf.String()
				asstMsg.Thinking = &th
			}
			_ = SaveMessage(t, asstMsg)
		}
	}

	// The catalog and its order are fixed for this turn. Authorize each call at execution.
	turnTools := e.allTools(routing)
	catalogBytes, _ := json.Marshal(turnTools)
	catalogTokens := uint64(len(catalogBytes) / 4)
	completedCleanly := false
	for step := 0; step < MaxToolSteps; step++ {
		if ctx.Err() != nil {
			asstMsg.Status = protocol.StatusStopped
			task.State = protocol.TaskCanceled
			task.StepLabel = "stopped"
			completedCleanly = true
			break
		}
		if step > 0 && e.Accounts != nil && accountID != "" {
			if err := e.Accounts.CheckQuota(ctx, accountID, store.NowMs()); err != nil {
				asstMsg.Status = protocol.StatusError
				textBuf.WriteString("额度已用尽：" + err.Error())
				task.State = protocol.TaskFailed
				task.StepLabel = "quota_exceeded"
				completedCleanly = true
				break
			}
		}

		activeRef := planner
		if useExec {
			activeRef = executor
		}
		prov, apiKey := resolveProvider(modelState, activeRef.ProviderID, e.AllowFaux)
		if prov.ID == "" {
			asstMsg.Status = protocol.StatusError
			textBuf.WriteString("尚未配置可用模型，请前往「设置 → 模型中心」添加模型供应商与 API Key 后再试。")
			task.State = protocol.TaskFailed
			task.StepLabel = "no_model_configured"
			completedCleanly = true
			break
		}
		modelID := activeRef.ModelID
		if modelID == "" && len(prov.Models) > 0 {
			modelID = prov.Models[0].ID
		}
		if modelID == "" && (e.AllowFaux || prov.ID == "faux") {
			modelID = "faux-1"
		}
		activeModelID = modelID

		history, _, _, estTokens := e.BuildWireContext(t, threadID, prompt)
		// Auto non-destructive compaction when approaching configured threshold
		if cfg := t.GetCompaction(); cfg.AutoCompactPercent > 0 {
			ctxWindow := uint64(128_000)
			for _, model := range prov.Models {
				if model.ID == modelID && model.ContextWindow > 0 {
					ctxWindow = uint64(model.ContextWindow)
					break
				}
			}
			if !forceSynthesisOnly {
				estTokens += catalogTokens
			}
			if estTokens*100 >= ctxWindow*uint64(cfg.AutoCompactPercent) {
				if n, _ := CompactThreadWithOptions(t, threadID, false, e.prefixCache); n > 0 {
					e.ResetDeclaredSkills(t.WorkspaceID, threadID)
					history, _, _, _ = e.BuildWireContext(t, threadID, prompt)
				}
			}
		}
		if len(turnImages) > 0 && !visionFallbackUsed {
			attachImagesToLatestUser(history, turnImages)
		} else if visionFallbackUsed {
			appendVisionUnsupportedNote(history)
		}

		var reqTools []llm.ToolSpec
		if !forceSynthesisOnly {
			reqTools = turnTools
		}

		var stepText, stepThink strings.Builder
		resp, err := e.LLM.StreamChat(ctx, llm.StreamRequest{
			Provider:      prov,
			APIKey:        apiKey,
			ModelID:       modelID,
			Messages:      history,
			Tools:         reqTools,
			ThinkingLevel: routing.ThinkingLevel,
			WebSearch:     routing.WebSearch,
			OnTextDelta: func(d string) {
				stepText.WriteString(d)
				textBuf.WriteString(d)
				deltaMu.Lock()
				pendText.WriteString(d)
				deltaMu.Unlock()
				flushDeltas(false)
				maybeCheckpoint(len(d))
			},
			OnThinkDelta: func(d string) {
				stepThink.WriteString(d)
				thinkBuf.WriteString(d)
				deltaMu.Lock()
				pendThink.WriteString(d)
				deltaMu.Unlock()
				flushDeltas(false)
			},
		})
		flushDeltas(true)

		if err != nil {
			if !overflowRetried && isContextOverflowErr(err) {
				overflowRetried = true
				_, _ = CompactThreadWithOptions(t, threadID, true, e.prefixCache)
				e.ResetDeclaredSkills(t.WorkspaceID, threadID)
				step--
				continue
			}
			if !visionFallbackUsed && len(turnImages) > 0 && isVisionUnsupportedErr(err) {
				visionFallbackUsed = true
				turnImages = nil
				step--
				continue
			}
			if ctx.Err() != nil {
				asstMsg.Status = protocol.StatusStopped
				task.State = protocol.TaskCanceled
				task.StepLabel = "stopped"
			} else {
				asstMsg.Status = protocol.StatusError
				if textBuf.Len() > 0 {
					textBuf.WriteByte('\n')
				}
				textBuf.WriteString("请求模型失败：" + err.Error())
				task.State = protocol.TaskFailed
				task.StepLabel = "error"
			}
			completedCleanly = true
			break
		}

		// Accumulate DSH 4-bucket usage (settled ONCE in defer!)
		if resp.Usage.UncachedInputTokens > 0 || resp.Usage.OutputTokens > 0 || resp.Usage.CacheReadTokens > 0 || resp.Usage.CacheWriteTokens > 0 {
			totals.in += resp.Usage.UncachedInputTokens
			totals.out += resp.Usage.OutputTokens
			totals.cr += resp.Usage.CacheReadTokens
			totals.cw += resp.Usage.CacheWriteTokens
			totals.micros += llm.EstimateUsageCostUSDMicros(modelID, resp.Usage.UncachedInputTokens, resp.Usage.OutputTokens, resp.Usage.CacheReadTokens, resp.Usage.CacheWriteTokens)
		}

		// In case provider returned text/thinking without calling OnDelta callbacks
		if stepText.Len() == 0 && resp.Text != "" {
			textBuf.WriteString(resp.Text)
		}
		if stepThink.Len() == 0 && resp.Thinking != "" {
			thinkBuf.WriteString(resp.Thinking)
		}

		// Handle truncated output (`finish_reason == "length"`) explicitly: never execute truncated tool JSON!
		if resp.FinishReason == "length" {
			textBuf.WriteString("\n\n（输出达到最大长度上限而被截断，未执行可能不完整的工具调用。）")
			asstMsg.Status = protocol.StatusError
			task.State = protocol.TaskFailed
			task.StepLabel = "truncated_length"
			completedCleanly = true
			break
		}

		// Persist canonical assistant turn_entry (never persist orphan tool_calls when forceSynthesisOnly breaks early)
		persistedToolCalls := resp.ToolCalls
		if forceSynthesisOnly {
			persistedToolCalls = nil
		}
		if _, err := AppendTurnEntry(t.DB, TurnEntry{
			ThreadID:  threadID,
			TaskID:    task.TaskID,
			Role:      "assistant",
			Content:   resp.Text,
			Reasoning: resp.Thinking,
			ToolCalls: persistedToolCalls,
			Kind:      "assistant",
		}); err == nil {
			t.TurnEntryRev.Add(1)
		}

		if len(resp.ToolCalls) == 0 || forceSynthesisOnly {
			asstMsg.Status = protocol.StatusComplete
			task.State = protocol.TaskDone
			task.StepLabel = "done"
			completedCleanly = true
			break
		}

		// Track tool calls in this batch so cancellation/early exit always writes matching tool_result entries.
		resolvedCalls := make(map[string]bool, len(resp.ToolCalls))
		flushInterruptedCalls := func() {
			for _, rem := range resp.ToolCalls {
				if strings.TrimSpace(rem.ID) == "" || resolvedCalls[rem.ID] {
					continue
				}
				resolvedCalls[rem.ID] = true
				if _, err := AppendTurnEntry(t.DB, TurnEntry{
					ThreadID:   threadID,
					TaskID:     task.TaskID,
					Role:       "tool",
					Content:    "interrupted: task stopped before completion",
					ToolCallID: rem.ID,
					Kind:       "tool_result",
				}); err == nil {
					t.TurnEntryRev.Add(1)
				}
			}
			for i := range toolBlock {
				if toolBlock[i].Type == "tool_capsule" && toolBlock[i].State == protocol.CapsuleRunning {
					toolBlock[i].State = protocol.CapsuleFailed
					det := "已停止"
					toolBlock[i].Detail = &det
				}
			}
		}

		// Check 2-step oscillation across batches
		batchSigs := make([]string, 0, len(resp.ToolCalls))
		for _, tc := range resp.ToolCalls {
			h, _ := CanonicalArgsHash(tc.Arguments)
			batchSigs = append(batchSigs, strings.ToLower(tc.Name)+":"+h)
		}
		sort.Strings(batchSigs)
		batchSig := strings.Join(batchSigs, "|")
		if batchSig == lastBatchSig {
			oscillationHits++
		} else {
			oscillationHits = 0
		}
		lastBatchSig = batchSig

		allHealthy := true
		anyBlocked := false
		for _, tc := range resp.ToolCalls {
			if ctx.Err() != nil {
				break
			}
			label := tools.ShortToolLabel(tc.Name)
			task.StepLabel = label
			task.ToolCapsule = &label
			task.UpdatedAt = store.NowMs()
			task.ThreadID = &thrCopy
			_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})

			capIdx := len(toolBlock)
			toolBlock = append(toolBlock, protocol.MessageBlock{
				Type:     "tool_capsule",
				ToolName: tc.Name,
				CallID:   tc.ID,
				Label:    label,
				State:    protocol.CapsuleRunning,
			})
			syncStreamingBlocks()

			var (
				resText string
				emitted []protocol.MessageBlock
				tcErr   error
			)

			// 1. Check CallMemo (exactly-once replay protection!)
			if memo, ok := LookupCallMemo(t.DB, task.TaskID, tc.ID); ok && memo.Phase == PhaseCompleted {
				resText = memo.ResultText
				if memo.BlocksJSON != "" {
					_ = json.Unmarshal([]byte(memo.BlocksJSON), &emitted)
				}
			} else {
				argsHash, hashErr := CanonicalArgsHash(tc.Arguments)
				if hashErr != nil {
					resText = "error: " + hashErr.Error()
					tcErr = hashErr
					allHealthy = false
				} else {
					callSig := strings.ToLower(tc.Name) + ":" + argsHash
					seenCallCount[callSig]++
					// Per-call loop guard (never penalizes healthy sibling tools in same batch!)
					if seenCallCount[callSig] >= 3 || oscillationHits >= 2 {
						resText = "loop guard: repeated or oscillating tool call blocked; synthesize final answer now"
						tcErr = errors.New("loop guard triggered")
						anyBlocked = true
						allHealthy = false
					} else {
						// Taint Barrier & Approval Gate (appends visible decision_ref block before waiting!)
						appendDecBlock := func(decID string) {
							toolBlock = append(toolBlock, protocol.MessageBlock{Type: "decision_ref", DecisionID: decID})
							syncStreamingBlocks()
						}
						if blocked, gateErr := e.enforceTaintAndApproval(ctx, t, threadID, sourceChannel, &task, tc, taintUntrustedInput, taintSensitiveRead, appendDecBlock, release, acquire); gateErr != nil {
							resText = "approval denied: " + gateErr.Error()
							tcErr = gateErr
							allHealthy = false
						} else if blocked {
							resText = "approval rejected by user"
							tcErr = errors.New("approval rejected")
							allHealthy = false
						} else {
							safety := ClassifyToolSafety(tc.Name)
							_ = CommitCallIntent(t.DB, task.TaskID, tc.ID, tc.Name, argsHash, safety)
							resText, emitted, tcErr = e.execToolWithContext(ctx, t, threadID, task, asstMsgID, tc.Name, tc.Arguments)
							if tcErr != nil {
								resText = "error: " + tcErr.Error()
								allHealthy = false
							} else {
								resText = SpillToolOutput(t.Dir, resText)
								// Update turn taint tracking
								switch strings.ToLower(tc.Name) {
								case "web_search", "web_fetch", "inspect_document", "inspect_documents":
									taintUntrustedInput = true
								}
								if strings.ToLower(tc.Name) == "read" || strings.ToLower(tc.Name) == "inspect_document" {
									if args, _ := parseToolArgs(tc.Arguments); args != nil {
										pStr, _ := args["path"].(string)
										if pStr == "" {
											pStr, _ = args["upload_id_or_path"].(string)
										}
										if tools.IsSensitivePath(pStr) {
											taintSensitiveRead = true
										}
									}
								}
							}
							_ = CommitCallResult(t.DB, task.TaskID, tc.ID, resText, emitted, tcErr)
						}
					}
				}
			}

			if tcErr != nil {
				consecutiveErrs++
			} else {
				consecutiveErrs = 0
			}
			st := protocol.CapsuleDone
			if tcErr != nil {
				st = protocol.CapsuleFailed
			}
			det := truncateRunes(resText, 240)
			toolBlock[capIdx].State = st
			toolBlock[capIdx].Detail = &det
			if len(emitted) > 0 {
				toolBlock = append(toolBlock, emitted...)
			}
			syncStreamingBlocks()

			// Persist canonical tool_result in turn_entries
			if _, err := AppendTurnEntry(t.DB, TurnEntry{
				ThreadID:   threadID,
				TaskID:     task.TaskID,
				Role:       "tool",
				Content:    resText,
				ToolCallID: tc.ID,
				Kind:       "tool_result",
			}); err == nil {
				t.TurnEntryRev.Add(1)
				resolvedCalls[tc.ID] = true
			}
		}
		flushInterruptedCalls()

		if ctx.Err() != nil {
			asstMsg.Status = protocol.StatusStopped
			task.State = protocol.TaskCanceled
			task.StepLabel = "stopped"
			completedCleanly = true
			break
		}

		// Force one final Tools:nil synthesis step on runaway loops or 3 consecutive tool errors
		if anyBlocked || consecutiveErrs >= 3 {
			forceSynthesisOnly = true
		}
		useExec = allHealthy && !anyBlocked
	}

	if !completedCleanly {
		// MaxToolSteps exhausted without final assistant text -> fail explicitly, NEVER silently TaskDone!
		asstMsg.Status = protocol.StatusError
		if textBuf.Len() == 0 {
			textBuf.WriteString("已达到最大工具执行步数限制，任务未能完成收尾。")
		}
		task.State = protocol.TaskFailed
		task.StepLabel = "max_steps_exceeded"
	}
	if thinkBuf.Len() > 0 {
		th := thinkBuf.String()
		asstMsg.Thinking = &th
	}
	for i := range toolBlock {
		if toolBlock[i].Type == "tool_capsule" && toolBlock[i].State == protocol.CapsuleRunning {
			toolBlock[i].State = protocol.CapsuleFailed
			det := "已停止"
			toolBlock[i].Detail = &det
		}
	}
	blocks := append([]protocol.MessageBlock{}, toolBlock...)
	if textBuf.Len() > 0 {
		blocks = append(blocks, protocol.MessageBlock{Type: "text", Markdown: textBuf.String()})
	} else if len(blocks) == 0 {
		if asstMsg.Status == protocol.StatusStopped {
			blocks = append(blocks, protocol.MessageBlock{Type: "text", Markdown: "（已停止）"})
		} else {
			blocks = append(blocks, protocol.MessageBlock{Type: "text", Markdown: "（已完成）"})
		}
	}
	asstMsg.Blocks = blocks
	task.UpdatedAt = store.NowMs()
	task.ThreadID = &thrCopy
	_ = SaveMessage(t, asstMsg)
	_ = SaveTask(t, threadID, task)
	_, _ = t.Ring.PublishDurable(t.DB, "message.upsert", map[string]any{"message": asstMsg})
	_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": task})
	settleOnce(activeModelID)
}

func firstTargetBasename(name, argsJSON string) string {
	for _, raw := range ExtractModifiedFilePaths(name, argsJSON) {
		norm := strings.ReplaceAll(strings.TrimSpace(raw), `\`, "/")
		if norm == "" {
			continue
		}
		if name == "write" || name == "edit" || strings.ContainsAny(raw, `/\.`) {
			base := path.Base(norm)
			if base != "" && base != "." && base != "/" {
				return base
			}
		}
	}
	return ""
}

func (e *Engine) enforceTaintAndApproval(
	ctx context.Context,
	t *store.Tenant,
	threadID string,
	sourceChannel string,
	task *protocol.TaskSummary,
	tc llm.ToolCall,
	taintUntrusted, taintSensitive bool,
	appendDecisionBlock func(decID string),
	release func(), acquire func() error,
) (rejected bool, err error) {
	pol := t.GetSandbox()
	mode := strings.ToLower(strings.TrimSpace(pol.ApprovalMode))
	allowAll := mode == "auto_allow" || mode == "allow"
	name := strings.ToLower(strings.TrimSpace(tc.Name))
	modifiesFiles := DoesToolModifyFiles(name, tc.Arguments)
	destructive := IsDestructiveCommand(name, tc.Arguments)

	needsApproval := false
	allowSessionOpt := true
	grantScope := ""
	sessionOptLabel := "本次对话允许（推荐）"
	reason := ""
	title := "请求修改文件"

	// A proactive outbound message always has a fresh recipient and content.
	// An approval for a local write or a previous message never authorizes it.
	if name == "send_im_message" && !allowAll {
		needsApproval = true
		allowSessionOpt = false
		title = "请求发送即时消息"
		args, _ := parseToolArgs(tc.Arguments)
		provider, _ := args["provider"].(string)
		body, _ := args["text"].(string)
		if provider == "" {
			provider = "当前连接的渠道"
		}
		reason = "发送到 " + provider + "\n" + body
		if file, _ := args["filePath"].(string); file != "" {
			reason += "\n文件：" + filepath.Base(file)
		}
	}

	// 1. Fine-grained MCP / Connector method policy (PermDeny ALWAYS blocks, even in auto_allow!)
	if name == "call_connector" {
		var connID, method string
		if args, perr := parseToolArgs(tc.Arguments); perr == nil {
			connID, _ = args["id"].(string)
			method, _ = args["method"].(string)
		}
		connID = strings.TrimSpace(connID)
		method = strings.TrimSpace(method)
		act, access, mcpDestructive, connTitle, _ := extensions.EvaluateConnectorMethodPolicy(t, connID, method)
		if act == protocol.PermDeny {
			return true, fmt.Errorf("连接器「%s」的方法「%s」已被权限策略禁止调用", connTitle, method)
		}
		if act == protocol.PermAsk && !allowAll {
			scope := "mcp:" + connID + ":" + access
			if !mcpDestructive && e.hasSessionGrant(t.WorkspaceID, threadID, scope) {
				return false, nil
			}
			needsApproval = true
			allowSessionOpt = !mcpDestructive
			if allowSessionOpt {
				grantScope = scope
			}
			labelMethod := method
			if labelMethod == "" {
				labelMethod = "probe"
			}
			if access == "read" {
				title = "请求使用外部工具（读取）"
			} else {
				title = "请求使用外部工具（写入）"
			}
			reason = fmt.Sprintf("调用「%s」执行「%s」", connTitle, labelMethod)
			if mcpDestructive {
				reason += "（高风险操作）"
			}
		}
	}

	// 2. Hard safety floor (NEVER skippable by approve_session!)
	if !needsApproval && !allowAll {
		switch {
		case taintSensitive && name == "web_fetch":
			needsApproval = true
			allowSessionOpt = false
			grantScope = ""
			title = "请求向外发送数据"
			reason = "本次对话已读取敏感信息，是否允许继续访问外部网络"
		case destructive:
			needsApproval = true
			allowSessionOpt = false
			grantScope = ""
			title = "请求执行高风险操作"
			reason = "执行可能删除或覆盖数据的系统操作"
		}
	}

	// 3. Skill protected file paths (separate grant scope "protected_write")
	if !needsApproval && modifiesFiles && !destructive && !allowAll {
		for _, p := range ExtractModifiedFilePaths(name, tc.Arguments) {
			if skillTitle, _, matched := extensions.MatchProtectedSkillPath(t, p); matched {
				if e.hasSessionGrant(t.WorkspaceID, threadID, "protected_write") {
					return false, nil
				}
				base := path.Base(strings.ReplaceAll(strings.TrimSpace(p), `\`, "/"))
				needsApproval = true
				allowSessionOpt = true
				grantScope = "protected_write"
				title = "请求修改受保护文件"
				reason = fmt.Sprintf("修改受保护文件「%s」（由技能「%s」保护）", base, skillTitle)
				break
			}
		}
	}

	// 4. Strict mode & default ask_unsafe first file write per thread (regardless of taint!)
	if !needsApproval && !allowAll {
		fileModifyBody := func() string {
			base := firstTargetBasename(name, tc.Arguments)
			if name == "write" || name == "edit" {
				if base != "" {
					return fmt.Sprintf("修改文件「%s」", base)
				}
				return "在工作区中写入文件"
			}
			if base != "" {
				return fmt.Sprintf("修改文件「%s」", base)
			}
			return "修改或写入工作区文件"
		}
		switch {
		case mode == "strict" && IsSideEffectTool(name):
			scope := "strict_tool"
			if modifiesFiles {
				scope = "file_write"
				title = "请求修改文件"
				reason = fileModifyBody()
			} else {
				title = "请求执行操作"
				reason = fmt.Sprintf("执行受控操作「%s」", tools.ShortToolLabel(tc.Name))
			}
			if e.hasSessionGrant(t.WorkspaceID, threadID, scope) {
				return false, nil
			}
			needsApproval = true
			allowSessionOpt = true
			grantScope = scope
		case modifiesFiles:
			if e.hasSessionGrant(t.WorkspaceID, threadID, "file_write") {
				return false, nil
			}
			needsApproval = true
			allowSessionOpt = true
			grantScope = "file_write"
			title = "请求修改文件"
			reason = fileModifyBody()
		}
	}
	if !needsApproval {
		return false, nil
	}

	decID := newID("dec")
	waitCh := e.registerDecisionWait(decID, t.WorkspaceID, threadID, grantScope)
	defer e.clearDecisionWait(decID)
	now := store.NowMs()
	thrCopy := threadID
	var opts []protocol.DecisionOption
	if !allowSessionOpt {
		opts = []protocol.DecisionOption{
			{ID: "approve", Label: "仅本次允许", Tone: "primary"},
			{ID: "reject", Label: "拒绝", Tone: "danger"},
		}
	} else {
		opts = []protocol.DecisionOption{
			{ID: "approve_session", Label: sessionOptLabel, Tone: "primary"},
			{ID: "approve", Label: "仅本次允许"},
			{ID: "reject", Label: "拒绝", Tone: "danger"},
		}
	}
	oj, _ := json.Marshal(opts)
	body := reason
	_, _ = t.DB.Exec(
		`INSERT INTO decisions (decision_id, task_id, thread_id, kind, status, title, body, risk, allow_custom_input, options_json, created_at)
		 VALUES (?, ?, ?, 'approval', 'pending', ?, ?, 'high', 0, ?, ?)`,
		decID, task.TaskID, threadID, title, body, string(oj), now,
	)
	release()
	task.State = protocol.TaskWaitingDecision
	task.StepLabel = "waiting_approval"
	task.UpdatedAt = now
	task.ThreadID = &thrCopy
	_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": *task})
	d := protocol.DecisionCard{
		DecisionID: decID, TaskID: &task.TaskID, ThreadID: &thrCopy,
		Kind: protocol.DecisionApproval, Status: protocol.DecisionPending,
		Title: title, Body: body, Options: opts, CreatedAt: now,
	}
	_, _ = t.Ring.PublishDurable(t.DB, "decision.open", map[string]any{"decision": d})
	if appendDecisionBlock != nil {
		appendDecisionBlock(decID)
	}
	if e.OnDecisionOpen != nil {
		e.OnDecisionOpen(t, sourceChannel, d)
	}

	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	select {
	case res := <-waitCh:
		if err := acquire(); err != nil {
			return true, err
		}
		if res.GrantSession && allowSessionOpt && grantScope != "" {
			e.grantSessionScope(t.WorkspaceID, threadID, grantScope)
		}
		task.State = protocol.TaskRunning
		task.StepLabel = tools.ShortToolLabel(tc.Name)
		task.UpdatedAt = store.NowMs()
		_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": *task})
		if res.Skipped || !res.Approved {
			return true, nil
		}
		return false, nil
	case <-timer.C:
		_, _ = t.DB.Exec(`UPDATE decisions SET status='expired', resolution_label='已超时' WHERE decision_id=? AND status='pending'`, decID)
		if err := acquire(); err != nil {
			return true, err
		}
		task.State = protocol.TaskRunning
		task.StepLabel = "approval_expired"
		task.UpdatedAt = store.NowMs()
		_, _ = t.Ring.PublishDurable(t.DB, "task.progress", map[string]any{"task": *task})
		return true, errors.New("approval timed out")
	case <-ctx.Done():
		_, _ = t.DB.Exec(`UPDATE decisions SET status='expired', resolution_label='已取消' WHERE decision_id=? AND status='pending'`, decID)
		return true, ctx.Err()
	}
}

// allTools returns tools in fixed deterministic order for KV-Cache prefix stability.
func (e *Engine) allTools(routing protocol.ModelRoutingConfig) []llm.ToolSpec {
	base := []llm.ToolSpec{
		{Name: "create_office_doc", Description: "Publish a new md, txt, csv, xlsx, docx or pdf without overwriting originals. Use headers and rows for a native table in DOCX, XLSX or CSV.", Parameters: map[string]any{"type": "object", "properties": map[string]any{"format": map[string]any{"type": "string", "enum": []string{"md", "txt", "csv", "xlsx", "docx", "pdf"}}, "filename": map[string]any{"type": "string"}, "title": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}, "headers": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}, "rows": map[string]any{"type": "array", "items": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}}}, "required": []string{"format", "filename", "title"}}},
		{Name: "edit", Description: "Apply atomic edits to a file", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}, "edits": map[string]any{"type": "array"}}, "required": []string{"path", "edits"}}},
		{Name: "find", Description: "Find files by substring or glob", Parameters: map[string]any{"type": "object", "properties": map[string]any{"pattern": map[string]any{"type": "string"}}, "required": []string{}}},
		{Name: "grep", Description: "Search file contents", Parameters: map[string]any{"type": "object", "properties": map[string]any{"pattern": map[string]any{"type": "string"}}, "required": []string{"pattern"}}},
		{Name: "inspect_documents", Description: "Read the same query or short preview across 2–8 current-workspace uploads in one call. Results are bounded excerpts, never totals. Use inspect_document for one file, precise ranges and pagination.", Parameters: map[string]any{
			"type": "object", "properties": map[string]any{
				"upload_ids": map[string]any{"type": "array", "minItems": 2, "maxItems": 8, "items": map[string]any{"type": "string"}},
				"query":      map[string]any{"type": "string"},
			}, "required": []string{"upload_ids"}, "additionalProperties": false,
		}},
		{Name: "inspect_document", Description: "Inspect an uploaded attachment (by upload_id) or workspace/artifact file. PDF supports 0-based page pagination (default limit=5, max 15) and full-document [Page N] query search; PPTX supports natural-order slide pagination and [Slide N] search; DOCX parses tables/headings/headers/footnotes with line pagination; XLSX streams ALL sheets and ALL rows (up to 100k) on query search; CSV/MD/TXT support streaming query search and line/row pagination.", Parameters: map[string]any{"type": "object", "properties": map[string]any{"upload_id_or_path": map[string]any{"type": "string"}, "query": map[string]any{"type": "string"}, "sheet_index": map[string]any{"type": "integer"}, "offset": map[string]any{"type": "integer"}, "limit": map[string]any{"type": "integer"}}, "required": []string{"upload_id_or_path"}}},
		{Name: "ls", Description: "List directory entries", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}, "required": []string{}}},
		{Name: "publish_artifact", Description: "Publish an existing workspace file to the artifact library and attach an artifact card in chat", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}, "title": map[string]any{"type": "string"}}, "required": []string{"path"}}},
		{Name: "read", Description: "Read a workspace file", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}}, "required": []string{"path"}}},
		{Name: "read_skill", Description: "Read the full SKILL.md manual for an enabled skill by its ID", Parameters: map[string]any{"type": "object", "properties": map[string]any{"id": map[string]any{"type": "string"}}, "required": []string{"id"}}},
		{Name: "run_script", Description: "Run a JavaScript, Python, or Shell script inside the isolated workspace sandbox", Parameters: map[string]any{"type": "object", "properties": map[string]any{"language": map[string]any{"type": "string", "enum": []string{"javascript", "python", "shell"}}, "code": map[string]any{"type": "string"}, "timeout_sec": map[string]any{"type": "integer"}}, "required": []string{"language", "code"}}},
		{Name: "shell", Description: "Run a shell command in the workspace", Parameters: map[string]any{"type": "object", "properties": map[string]any{"command": map[string]any{"type": "string"}}, "required": []string{"command"}}},
		{Name: "web_fetch", Description: "Fetch a public HTTP(S) URL", Parameters: map[string]any{"type": "object", "properties": map[string]any{"url": map[string]any{"type": "string"}}, "required": []string{"url"}}},
		{Name: "write", Description: "Write a workspace file", Parameters: map[string]any{"type": "object", "properties": map[string]any{"path": map[string]any{"type": "string"}, "content": map[string]any{"type": "string"}}, "required": []string{"path", "content"}}},
	}
	if routing.WebSearch != protocol.WebSearchOff {
		base = append(base, llm.ToolSpec{
			Name:        "web_search",
			Description: "Search the public web for up-to-date information and return numbered title | URL | snippet results",
			Parameters:  map[string]any{"type": "object", "properties": map[string]any{"query": map[string]any{"type": "string"}, "max_results": map[string]any{"type": "integer"}}, "required": []string{"query"}},
		})
	}
	out := append(base, e.ExtraTools...)
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

func (e *Engine) execToolWithContext(
	ctx context.Context,
	t *store.Tenant,
	threadID string,
	task protocol.TaskSummary,
	asstMsgID string,
	name, argsJSON string,
) (string, []protocol.MessageBlock, error) {
	args, err := parseToolArgs(argsJSON)
	if err != nil {
		return "", nil, err
	}
	str := func(k string) string {
		if v, ok := args[k].(string); ok {
			return v
		}
		return ""
	}
	intArg := func(k string, def int) int {
		if v, ok := args[k].(float64); ok {
			return int(v)
		}
		return def
	}
	switch name {
	case "read":
		txt, err := tools.ReadFile(t.Dir, str("path"), 0, 0)
		return txt, nil, err
	case "write":
		if t.GetSandbox().AutoSnapshotBeforeWrite {
			_, _ = tools.CreatePreWriteSnapshot(t.DB, t.Dir, str("path"), "write: "+str("path"))
		}
		txt, err := tools.WriteFile(t.Dir, str("path"), str("content"))
		return txt, nil, err
	case "edit":
		if t.GetSandbox().AutoSnapshotBeforeWrite {
			_, _ = tools.CreatePreWriteSnapshot(t.DB, t.Dir, str("path"), "edit: "+str("path"))
		}
		raw, _ := json.Marshal(args["edits"])
		var ops []tools.EditOp
		_ = json.Unmarshal(raw, &ops)
		txt, err := tools.ApplyEdits(t.Dir, str("path"), ops)
		return txt, nil, err
	case "ls":
		xs, err := tools.ListDir(t.Dir, str("path"))
		return strings.Join(xs, "\n"), nil, err
	case "find":
		xs, err := tools.FindFiles(t.Dir, str("pattern"))
		return strings.Join(xs, "\n"), nil, err
	case "grep":
		xs, err := tools.GrepFiles(t.Dir, str("pattern"), 50)
		return strings.Join(xs, "\n"), nil, err
	case "shell":
		res, err := tools.RunShellWithPolicy(ctx, t.Dir, str("command"), tools.DefaultShellTimeout, false, t.GetSandbox())
		if err != nil {
			return "", nil, err
		}
		return fmt.Sprintf("exit=%d\n%s", res.ExitCode, res.Output), nil, nil
	case "run_script":
		tsec := intArg("timeout_sec", 45)
		if tsec <= 0 {
			tsec = 45
		}
		if tsec > 180 {
			tsec = 180
		}
		res, err := tools.RunScriptWithPolicy(ctx, t.Dir, str("language"), str("code"), time.Duration(tsec)*time.Second, t.GetSandbox())
		if err != nil {
			return "", nil, err
		}
		return fmt.Sprintf("exit=%d\n%s", res.ExitCode, res.Output), nil, nil
	case "read_skill":
		sk, ok := extensions.GetSkillManual(t, str("id"))
		if !ok {
			return "", nil, fmt.Errorf("skill %q not found", str("id"))
		}
		return fmt.Sprintf("# %s (%s)\n\n%s\n\n%s", sk.Title, sk.ID, sk.Description, sk.ManualMarkdown), nil, nil
	case "web_fetch":
		txt, err := tools.FetchPublicURL(ctx, str("url"), t.GetSandbox())
		return txt, nil, err
	case "web_search":
		txt, err := tools.WebSearch(ctx, str("query"), intArg("max_results", 6), t.GetSandbox())
		return txt, nil, err
	case "inspect_documents":
		result, err := inspectUploads(ctx, t, argsJSON)
		return result, nil, err
	case "inspect_document":
		rawLimit := 0
		if v, ok := args["limit"].(float64); ok {
			rawLimit = int(v)
		}
		txt, err := inspectDocument(t, str("upload_id_or_path"), str("query"), intArg("sheet_index", 0), intArg("offset", 0), rawLimit)
		return txt, nil, err
	case "create_office_doc":
		return createOfficeDocTool(t, threadID, task, asstMsgID, args)
	case "publish_artifact":
		return publishArtifactTool(t, threadID, task, asstMsgID, str("path"), str("title"))
	default:
		if e.RunExtraTool != nil {
			txt, err := e.RunExtraTool(ctx, t, name, argsJSON)
			return txt, nil, err
		}
		return "", nil, fmt.Errorf("unknown tool %q", name)
	}
}

func loadLatestTurnImages(t *store.Tenant, threadID string) []llm.ImageAttachment {
	if t == nil {
		return nil
	}
	var attJSON string
	if err := t.Reader().QueryRow(
		`SELECT COALESCE(attachments_json, '[]') FROM messages WHERE thread_id = ? AND role = 'user' ORDER BY created_at DESC LIMIT 1`,
		threadID,
	).Scan(&attJSON); err != nil {
		return nil
	}
	var atts []protocol.ChatAttachmentRef
	if json.Unmarshal([]byte(attJSON), &atts) != nil || len(atts) == 0 {
		return nil
	}
	const (
		maxImgs    = 4
		maxImgSize = 4 * 1024 * 1024
	)
	var out []llm.ImageAttachment
	for _, att := range atts {
		if len(out) >= maxImgs {
			break
		}
		full := filepath.Join(t.UploadsDir, filepath.Base(att.ID))
		mimeLC := strings.ToLower(strings.TrimSpace(att.Mime))
		ext := strings.ToLower(filepath.Ext(att.Name))
		switch {
		case mimeLC == "image/jpeg" || mimeLC == "image/png" || mimeLC == "image/webp" || mimeLC == "image/gif" ||
			ext == ".jpg" || ext == ".jpeg" || ext == ".png" || ext == ".webp" || ext == ".gif":
			st, err := os.Stat(full)
			if err != nil || st.IsDir() || st.Size() <= 0 || st.Size() > maxImgSize {
				continue
			}
			raw, err := os.ReadFile(full)
			if err != nil {
				continue
			}
			mt := mimeLC
			if mt == "" || !strings.HasPrefix(mt, "image/") {
				switch ext {
				case ".png":
					mt = "image/png"
				case ".webp":
					mt = "image/webp"
				case ".gif":
					mt = "image/gif"
				default:
					mt = "image/jpeg"
				}
			}
			out = append(out, llm.ImageAttachment{MimeType: mt, DataBase64: base64.StdEncoding.EncodeToString(raw)})
		case ext == ".pdf" || mimeLC == "application/pdf":
			res, err := docs.ExtractPDFPages(full)
			if err != nil || !res.IsScanned {
				continue
			}
			imgs, err := docs.ExtractPDFImages(full, maxImgs-len(out))
			if err != nil {
				continue
			}
			for _, im := range imgs {
				out = append(out, llm.ImageAttachment{MimeType: im.MimeType, DataBase64: base64.StdEncoding.EncodeToString(im.Data)})
			}
		}
	}
	return out
}

func attachImagesToLatestUser(history []llm.ChatTurnMessage, imgs []llm.ImageAttachment) {
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Role == "user" {
			history[i].Images = imgs
			return
		}
	}
}

func appendVisionUnsupportedNote(history []llm.ChatTurnMessage) {
	const note = "\n\n（系统提示：当前所选模型不支持直接查看图片或扫描版 PDF 页面，已降级为纯文本请求。请诚实提醒用户切换支持视觉的多模态模型。）"
	for i := len(history) - 1; i >= 0; i-- {
		if history[i].Role == "user" {
			if !strings.Contains(history[i].Content, "不支持直接查看图片") {
				history[i].Content += note
			}
			return
		}
	}
}

func isVisionUnsupportedErr(err error) bool {
	if err == nil {
		return false
	}
	s := strings.ToLower(err.Error())
	if !strings.Contains(s, "400") && !strings.Contains(s, "422") && !strings.Contains(s, "unsupported") {
		return false
	}
	for _, kw := range []string{"image_url", "input_image", "image", "vision", "multimodal", "content must be a string", "unsupported"} {
		if strings.Contains(s, kw) {
			return true
		}
	}
	return false
}

func inspectDocument(t *store.Tenant, ref, query string, sheetIdx, offset, limit int) (string, error) {
	ref = strings.TrimSpace(ref)
	if ref == "" {
		return "", errors.New("upload_id_or_path must not be empty")
	}
	if offset < 0 {
		offset = 0
	}
	var fullPath, origName, mime string
	if err := t.Reader().QueryRow(`SELECT name, mime FROM uploads WHERE id = ?`, ref).Scan(&origName, &mime); err == nil {
		fullPath = filepath.Join(t.UploadsDir, filepath.Base(ref))
	} else {
		var rel string
		if err := t.Reader().QueryRow(`SELECT title, rel_path, mime FROM artifacts WHERE id = ?`, ref).Scan(&origName, &rel, &mime); err == nil {
			cand := filepath.Clean(filepath.Join(t.ArtDir, rel))
			if st, err := os.Stat(cand); err == nil && !st.IsDir() {
				fullPath = cand
			} else {
				fullPath = filepath.Clean(filepath.Join(t.Dir, rel))
			}
		} else {
			if tools.IsSensitivePath(ref) {
				return "", errors.New("protected file cannot be previewed")
			}
			safe, err := tools.ResolveSafePath(t.Dir, ref)
			if err != nil {
				return "", err
			}
			fullPath = safe
			origName = filepath.Base(safe)
		}
	}
	if strings.TrimSpace(query) != "" {
		return docs.SearchFileStream(fullPath, origName, mime, query, 8000)
	}
	ext := strings.ToLower(filepath.Ext(origName))
	if ext == ".pdf" {
		pdfLim := limit
		if pdfLim <= 0 || pdfLim == 50 || pdfLim > 15 {
			pdfLim = 5
		}
		return docs.ReadPDFPageRange(fullPath, offset, pdfLim)
	}
	if ext == ".pptx" {
		pptxLim := limit
		if pptxLim <= 0 || pptxLim == 50 || pptxLim > 15 {
			pptxLim = 5
		}
		return docs.ReadPPTXSlideRange(fullPath, offset, pptxLim)
	}
	if ext == ".docx" || ext == ".doc" {
		docLim := limit
		if docLim <= 0 || docLim > 400 {
			docLim = 80
		}
		return docs.ReadWordLineRange(fullPath, ext, offset, docLim)
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	if ext == ".xlsx" || ext == ".csv" || ext == ".tsv" {
		pv := docs.PreviewFile(ref, fullPath, origName, protocol.PreviewSheetTable, sheetIdx, offset, limit)
		if pv.Sheet == nil {
			if pv.Reason != nil {
				return "", errors.New(*pv.Reason)
			}
			return "", errors.New("failed to inspect spreadsheet")
		}
		var sb strings.Builder
		fmt.Fprintf(&sb, "文件: %s (sheet=%d/%d, offset=%d, totalRows=%d)\n", origName, pv.Sheet.SheetIndex+1, max(1, len(pv.Sheet.SheetNames)), pv.Sheet.Offset, pv.Sheet.TotalRows)
		if len(pv.Sheet.Headers) > 0 {
			sb.WriteString("| " + strings.Join(pv.Sheet.Headers, " | ") + " |\n")
		}
		for _, r := range pv.Sheet.Rows {
			sb.WriteString("| " + strings.Join(r, " | ") + " |\n")
		}
		return strings.TrimSpace(sb.String()), nil
	}
	if ext == ".txt" || ext == ".md" || ext == ".markdown" || ext == ".log" || ext == ".json" || ext == ".xml" || ext == ".html" || ext == ".htm" {
		return docs.ReadTextLineRange(fullPath, offset, limit)
	}
	return docs.ExtractFileForLLM(fullPath, origName, mime, MaxAttachmentChars)
}

func createOfficeDocTool(
	t *store.Tenant,
	threadID string,
	task protocol.TaskSummary,
	asstMsgID string,
	args map[string]any,
) (string, []protocol.MessageBlock, error) {
	str := func(k string) string {
		if v, ok := args[k].(string); ok {
			return strings.TrimSpace(v)
		}
		return ""
	}
	format := strings.TrimPrefix(strings.ToLower(str("format")), ".")
	filename := filepath.Base(str("filename"))
	title := str("title")
	content := ""
	if v, ok := args["content"].(string); ok {
		content = v
	}
	if filename == "" || filename == "." {
		if title != "" {
			filename = title
		} else {
			filename = "document"
		}
	}
	if format == "" {
		format = strings.TrimPrefix(strings.ToLower(filepath.Ext(filename)), ".")
	}
	if !strings.HasSuffix(strings.ToLower(filename), "."+format) {
		filename += "." + format
	}
	if title == "" {
		title = filename
	}
	headers := toStringSlice(args["headers"])
	rows := toStringMatrix(args["rows"])

	artID := newID("art")
	if err := os.MkdirAll(t.ArtDir, 0o755); err != nil {
		return "", nil, err
	}
	relPath := artID + "_" + filename
	fullPath := filepath.Join(t.ArtDir, relPath)
	var mime string
	switch format {
	case "md", "markdown":
		mime = "text/markdown; charset=utf-8"
		body := content
		if body == "" && title != "" {
			body = "# " + title + "\n"
		}
		if err := os.WriteFile(fullPath, []byte(body), 0o644); err != nil {
			return "", nil, err
		}
	case "txt":
		mime = "text/plain; charset=utf-8"
		if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
			return "", nil, err
		}
	case "csv":
		mime = "text/csv; charset=utf-8"
		if len(headers) > 0 || len(rows) > 0 {
			if err := docs.WriteCSV(fullPath, headers, rows); err != nil {
				return "", nil, err
			}
		} else {
			if err := os.WriteFile(fullPath, []byte(content), 0o644); err != nil {
				return "", nil, err
			}
		}
	case "xlsx":
		mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
		if err := docs.WriteSimpleXLSX(fullPath, title, headers, rows); err != nil {
			return "", nil, err
		}
	case "docx":
		mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
		if err := docs.WriteDOCXReport(fullPath, title, content, headers, rows); err != nil {
			return "", nil, err
		}
	case "pdf":
		mime = "application/pdf"
		if err := docs.WriteSimplePDF(fullPath, title, strings.Split(content, "\n")); err != nil {
			return "", nil, err
		}
	default:
		return "", nil, fmt.Errorf("unsupported document format %q (allowed: md, txt, csv, xlsx, docx, pdf)", format)
	}
	return registerAndPublishArtifact(t, threadID, task, asstMsgID, artID, filename, relPath, mime, fullPath)
}

func publishArtifactTool(
	t *store.Tenant,
	threadID string,
	task protocol.TaskSummary,
	asstMsgID string,
	wsPath, title string,
) (string, []protocol.MessageBlock, error) {
	src, err := tools.ResolveSafePath(t.Dir, wsPath)
	if err != nil {
		return "", nil, err
	}
	st, err := os.Stat(src)
	if err != nil {
		return "", nil, err
	}
	if st.IsDir() {
		return "", nil, errors.New("cannot publish a directory as an artifact")
	}
	display := strings.TrimSpace(title)
	if display == "" {
		display = filepath.Base(src)
	}
	if filepath.Ext(display) == "" && filepath.Ext(src) != "" {
		display += filepath.Ext(src)
	}
	artID := newID("art")
	if err := os.MkdirAll(t.ArtDir, 0o755); err != nil {
		return "", nil, err
	}
	relPath := artID + "_" + filepath.Base(display)
	dst := filepath.Join(t.ArtDir, relPath)
	if err := copyFile(src, dst); err != nil {
		return "", nil, err
	}
	return registerAndPublishArtifact(t, threadID, task, asstMsgID, artID, display, relPath, mimeForExt(filepath.Ext(display)), dst)
}

func registerAndPublishArtifact(
	t *store.Tenant,
	threadID string,
	task protocol.TaskSummary,
	asstMsgID, artID, displayName, relPath, mime, fullPath string,
) (string, []protocol.MessageBlock, error) {
	st, err := os.Stat(fullPath)
	if err != nil {
		return "", nil, err
	}
	size := uint64(st.Size())
	kind, pmode := docs.ClassifyPreviewMode(displayName, mime)
	now := store.NowMs()
	thrCopy := threadID
	msgCopy := asstMsgID
	_, err = t.DB.Exec(
		`INSERT INTO artifacts (id, task_id, task_title, kind, title, rel_path, mime, size, preview_mode, thread_id, message_id, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		artID, task.TaskID, task.Title, string(kind), displayName, relPath, mime, size, string(pmode), thrCopy, msgCopy, now,
	)
	if err != nil {
		return "", nil, err
	}
	art := protocol.Artifact{
		ID: artID, TaskID: task.TaskID, TaskTitle: task.Title, Kind: kind, Title: displayName,
		RelPath: relPath, Mime: mime, Size: size, Source: "assistant", PreviewMode: pmode,
		DownloadURL: fmt.Sprintf("/v1/artifacts/%s/download", artID), CreatedAt: now,
		ThreadID: &thrCopy, MessageID: &msgCopy,
	}
	_, _ = t.Ring.PublishDurable(t.DB, "artifact.published", map[string]any{"artifact": art})
	titlePtr := displayName
	block := protocol.MessageBlock{Type: "artifact", ArtifactID: artID, Title: &titlePtr, Kind: kind, Mime: mime, Size: size}
	return fmt.Sprintf("已发布文档 %s (artifact_id=%s, size=%d bytes)", displayName, artID, size), []protocol.MessageBlock{block}, nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		_ = out.Close()
		return err
	}
	return out.Close()
}

func mimeForExt(ext string) string {
	switch strings.ToLower(ext) {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".tsv":
		return "text/tab-separated-values; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".xml":
		return "application/xml; charset=utf-8"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".pdf":
		return "application/pdf"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".webp":
		return "image/webp"
	default:
		return "application/octet-stream"
	}
}

func toStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, it := range arr {
		out = append(out, fmt.Sprint(it))
	}
	return out
}

func toStringMatrix(v any) [][]string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([][]string, 0, len(arr))
	for _, row := range arr {
		if ra, ok := row.([]any); ok {
			r := make([]string, 0, len(ra))
			for _, cell := range ra {
				r = append(r, fmt.Sprint(cell))
			}
			out = append(out, r)
		}
	}
	return out
}

func resolveProvider(s store.ServerModelState, providerID string, allowFaux bool) (protocol.ModelProviderConfig, string) {
	for _, p := range s.Providers {
		if p.ID == providerID && p.Enabled {
			return p, s.ProviderKeys[p.ID]
		}
	}
	for _, p := range s.Providers {
		if p.Enabled && p.HasKey && p.ID != "faux" {
			return p, s.ProviderKeys[p.ID]
		}
	}
	for _, p := range s.Providers {
		if p.Enabled && (p.ID == "faux" || strings.EqualFold(p.API, "faux")) {
			return p, s.ProviderKeys[p.ID]
		}
	}
	if allowFaux {
		return protocol.ModelProviderConfig{ID: "faux", Name: "Faux Local", API: "faux", HasKey: true, Enabled: true, Models: []protocol.ModelOption{{ID: "faux-1", Label: "Faux", ContextWindow: 128000}}}, ""
	}
	return protocol.ModelProviderConfig{}, ""
}

// ---------- Persistence Helpers ----------

func SaveMessage(t *store.Tenant, m protocol.ChatMessage) error {
	blocksJSON, _ := json.Marshal(m.Blocks)
	attsJSON, _ := json.Marshal(m.Attachments)
	reactJSON, _ := json.Marshal(m.Reactions)
	thr := store.MainThreadID
	if m.ThreadID != nil && *m.ThreadID != "" {
		thr = *m.ThreadID
	}
	var rv uint64
	if m.ReactionVersion != nil {
		rv = *m.ReactionVersion
	}
	_, err := t.DB.Exec(
		`INSERT INTO messages (id, thread_id, role, status, thinking, blocks_json, attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET status=excluded.status, thinking=excluded.thinking, blocks_json=excluded.blocks_json, reactions_json=excluded.reactions_json, reaction_version=excluded.reaction_version`,
		m.ID, thr, string(m.Role), string(m.Status), m.Thinking, string(blocksJSON), string(attsJSON), string(reactJSON), rv, m.TaskID, m.ReplyToID, m.SourceChannel, m.CreatedAt,
	)
	return err
}

// ListMessages returns the latest `limit` messages in chronological ascending order.
func ListMessages(t *store.Tenant, threadID string, limit int) ([]protocol.ChatMessage, error) {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	if limit <= 0 || limit > 200 {
		limit = 100
	}
	rows, err := t.Reader().Query(
		`SELECT id, thread_id, role, status, thinking, blocks_json, attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel, created_at
		 FROM (
		   SELECT id, thread_id, role, status, thinking, blocks_json, attachments_json, reactions_json, reaction_version, task_id, reply_to_id, source_channel, created_at, rowid
		   FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
		 ) ORDER BY created_at ASC, rowid ASC`,
		threadID, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []protocol.ChatMessage{}
	for rows.Next() {
		var m protocol.ChatMessage
		var thr, role, status, bj, aj, rj string
		var rv uint64
		if err := rows.Scan(&m.ID, &thr, &role, &status, &m.Thinking, &bj, &aj, &rj, &rv, &m.TaskID, &m.ReplyToID, &m.SourceChannel, &m.CreatedAt); err != nil {
			return out, err
		}
		m.ThreadID = &thr
		m.Role = protocol.MessageRole(role)
		m.Status = protocol.MessageStatus(status)
		_ = json.Unmarshal([]byte(bj), &m.Blocks)
		_ = json.Unmarshal([]byte(aj), &m.Attachments)
		_ = json.Unmarshal([]byte(rj), &m.Reactions)
		if rv > 0 {
			m.ReactionVersion = &rv
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func SaveTask(t *store.Tenant, threadID string, task protocol.TaskSummary) error {
	if threadID == "" && task.ThreadID != nil {
		threadID = *task.ThreadID
	}
	if threadID == "" {
		threadID = store.MainThreadID
	}
	_, err := t.DB.Exec(
		`INSERT INTO tasks (task_id, thread_id, title, state, step_label, tool_capsule, snapshot_id, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(task_id) DO UPDATE SET thread_id=excluded.thread_id, state=excluded.state, step_label=excluded.step_label, tool_capsule=excluded.tool_capsule, updated_at=excluded.updated_at`,
		task.TaskID, threadID, task.Title, string(task.State), task.StepLabel, task.ToolCapsule, task.SnapshotID, task.UpdatedAt,
	)
	return err
}

func ListTasks(t *store.Tenant) ([]protocol.TaskSummary, error) {
	rows, err := t.Reader().Query(`SELECT task_id, thread_id, title, state, step_label, tool_capsule, snapshot_id, updated_at FROM tasks ORDER BY updated_at DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []protocol.TaskSummary{}
	for rows.Next() {
		var ts protocol.TaskSummary
		var thr, st string
		if err := rows.Scan(&ts.TaskID, &thr, &ts.Title, &st, &ts.StepLabel, &ts.ToolCapsule, &ts.SnapshotID, &ts.UpdatedAt); err != nil {
			return out, err
		}
		ts.State = protocol.TaskState(st)
		if thr != "" {
			tc := thr
			ts.ThreadID = &tc
		}
		out = append(out, ts)
	}
	return out, rows.Err()
}

func ListDecisions(t *store.Tenant) ([]protocol.DecisionCard, error) {
	rows, err := t.Reader().Query(`SELECT decision_id, task_id, thread_id, kind, status, title, body, risk, screenshot_url, qr_payload, allow_custom_input, options_json, resolution_label, created_at, expires_at FROM decisions ORDER BY created_at DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []protocol.DecisionCard{}
	for rows.Next() {
		var d protocol.DecisionCard
		var k, st, oj string
		var allowCustom int
		if err := rows.Scan(&d.DecisionID, &d.TaskID, &d.ThreadID, &k, &st, &d.Title, &d.Body, &d.Risk, &d.ScreenshotURL, &d.QrPayload, &allowCustom, &oj, &d.ResolutionLabel, &d.CreatedAt, &d.ExpiresAt); err != nil {
			return out, err
		}
		d.Kind = protocol.DecisionKind(k)
		d.Status = protocol.DecisionStatus(st)
		d.AllowCustomInput = allowCustom != 0
		_ = json.Unmarshal([]byte(oj), &d.Options)
		out = append(out, d)
	}
	return out, rows.Err()
}

func ListInbox(t *store.Tenant) ([]protocol.InboxItem, error) {
	rows, err := t.Reader().Query(`SELECT id, task_id, thread_id, text, kind, position, created_at FROM inbox ORDER BY position ASC, created_at ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []protocol.InboxItem{}
	for rows.Next() {
		var it protocol.InboxItem
		var k string
		if err := rows.Scan(&it.ID, &it.TaskID, &it.ThreadID, &it.Text, &k, &it.Position, &it.CreatedAt); err != nil {
			return out, err
		}
		it.Kind = protocol.InboxKind(k)
		out = append(out, it)
	}
	return out, rows.Err()
}

func truncateRunes(s string, n int) string {
	r := []rune(strings.TrimSpace(s))
	if len(r) <= n {
		return string(r)
	}
	return string(r[:n]) + "…"
}
