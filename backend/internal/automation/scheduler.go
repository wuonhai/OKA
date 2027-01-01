// Package automation implements AlwaysOn schedules (with Asia/Shanghai
// tzdata embedded), global wakeup indexing for evicted tenants, todos, and watchers.
package automation

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

func loadLocation(tz string) *time.Location {
	if strings.TrimSpace(tz) == "" {
		tz = "Asia/Shanghai"
	}
	if loc, err := time.LoadLocation(tz); err == nil {
		return loc
	}
	if loc, err := time.LoadLocation("Asia/Shanghai"); err == nil {
		return loc
	}
	return time.FixedZone("CST", 8*3600)
}

func daysInMonth(year int, month time.Month) int {
	return time.Date(year, month+1, 0, 0, 0, 0, 0, time.UTC).Day()
}

// ComputeNextRunAt computes the next trigger epoch ms strictly after afterMs.
// Rejects expired ScheduleOnce and impossible cron expressions (e.g. "0 0 31 2 *").
func ComputeNextRunAt(kind protocol.ScheduleKind, expr, tz string, afterMs int64) (*int64, error) {
	loc := loadLocation(tz)
	base := time.UnixMilli(afterMs).In(loc)
	e := strings.TrimSpace(expr)

	switch kind {
	case protocol.ScheduleOnce:
		var ms int64
		if ts, err := strconv.ParseInt(e, 10, 64); err == nil {
			if ts < 1e12 {
				ts *= 1000
			}
			ms = ts
		} else if t, err := time.Parse(time.RFC3339, e); err == nil {
			ms = t.UnixMilli()
		} else if t, err := time.ParseInLocation("2006-01-02 15:04", e, loc); err == nil {
			ms = t.UnixMilli()
		} else if t, err := time.ParseInLocation("2006-01-02T15:04", e, loc); err == nil {
			ms = t.UnixMilli()
		} else {
			return nil, fmt.Errorf("invalid once expression %q", expr)
		}
		if ms <= afterMs {
			return nil, fmt.Errorf("once schedule time %q is already in the past", expr)
		}
		return &ms, nil

	case protocol.ScheduleDaily, protocol.ScheduleWeekdays:
		h, m, err := parseHHMM(e)
		if err != nil {
			return nil, err
		}
		cand := time.Date(base.Year(), base.Month(), base.Day(), h, m, 0, 0, loc)
		if !cand.After(base) {
			cand = cand.AddDate(0, 0, 1)
		}
		if kind == protocol.ScheduleWeekdays {
			for cand.Weekday() == time.Saturday || cand.Weekday() == time.Sunday {
				cand = cand.AddDate(0, 0, 1)
			}
		}
		ms := cand.UnixMilli()
		return &ms, nil

	case protocol.ScheduleWeekly:
		wd := time.Monday
		hhmm := e
		if parts := strings.Fields(e); len(parts) == 2 {
			wd = parseWeekday(parts[0])
			hhmm = parts[1]
		}
		h, m, err := parseHHMM(hhmm)
		if err != nil {
			return nil, err
		}
		cand := time.Date(base.Year(), base.Month(), base.Day(), h, m, 0, 0, loc)
		for i := 0; i < 8; i++ {
			if cand.Weekday() == wd && cand.After(base) {
				ms := cand.UnixMilli()
				return &ms, nil
			}
			cand = cand.AddDate(0, 0, 1)
		}
		ms := cand.UnixMilli()
		return &ms, nil

	case protocol.ScheduleMonthly:
		// Format: "15 09:00" (supports 1..31, clamped to last day of short months) or "09:00"
		day := 1
		hhmm := e
		if parts := strings.Fields(e); len(parts) == 2 {
			d, err := strconv.Atoi(parts[0])
			if err != nil || d < 1 || d > 31 {
				return nil, fmt.Errorf("monthly day must be 1..31, got %q", parts[0])
			}
			day = d
			hhmm = parts[1]
		}
		h, m, err := parseHHMM(hhmm)
		if err != nil {
			return nil, err
		}
		clamped := min(day, daysInMonth(base.Year(), base.Month()))
		cand := time.Date(base.Year(), base.Month(), clamped, h, m, 0, 0, loc)
		if !cand.After(base) {
			nextMonth := time.Date(base.Year(), base.Month()+1, 1, 0, 0, 0, 0, loc)
			clampedNext := min(day, daysInMonth(nextMonth.Year(), nextMonth.Month()))
			cand = time.Date(nextMonth.Year(), nextMonth.Month(), clampedNext, h, m, 0, 0, loc)
		}
		ms := cand.UnixMilli()
		return &ms, nil

	case protocol.ScheduleCron:
		fields := strings.Fields(e)
		if len(fields) != 5 {
			return nil, fmt.Errorf("cron expression must have 5 fields: %q", expr)
		}
		// Fast-fail impossible calendar combinations (e.g. Feb 30/31, Apr/Jun/Sep/Nov 31)
		if isImpossibleCronDate(fields[2], fields[3]) {
			return nil, fmt.Errorf("impossible cron date %q", expr)
		}
		cand := base.Truncate(time.Minute).Add(time.Minute)
		limit := cand.Add(4 * 366 * 24 * time.Hour)
		for cand.Before(limit) {
			if !cronMatch(fields[3], int(cand.Month()), 1, 12, false) {
				// Skip entire month for speed
				cand = time.Date(cand.Year(), cand.Month()+1, 1, 0, 0, 0, 0, loc)
				continue
			}
			if !cronMatch(fields[2], cand.Day(), 1, 31, false) || !cronMatch(fields[4], int(cand.Weekday()), 0, 7, true) {
				cand = time.Date(cand.Year(), cand.Month(), cand.Day()+1, 0, 0, 0, 0, loc)
				continue
			}
			if !cronMatch(fields[1], cand.Hour(), 0, 23, false) {
				cand = time.Date(cand.Year(), cand.Month(), cand.Day(), cand.Hour()+1, 0, 0, 0, loc)
				continue
			}
			if cronMatch(fields[0], cand.Minute(), 0, 59, false) {
				ms := cand.UnixMilli()
				return &ms, nil
			}
			cand = cand.Add(time.Minute)
		}
		return nil, fmt.Errorf("no matching cron run found for %q", expr)

	default:
		return nil, fmt.Errorf("unsupported schedule kind %q", kind)
	}
}

func isImpossibleCronDate(domField, monthField string) bool {
	if domField == "*" || monthField == "*" {
		return false
	}
	maxDayByMonth := [13]int{0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31}
	for m := 1; m <= 12; m++ {
		if !cronMatch(monthField, m, 1, 12, false) {
			continue
		}
		for d := 1; d <= maxDayByMonth[m]; d++ {
			if cronMatch(domField, d, 1, 31, false) {
				return false
			}
		}
	}
	return true
}

func parseHHMM(s string) (int, int, error) {
	p := strings.Split(strings.TrimSpace(s), ":")
	if len(p) != 2 {
		return 0, 0, fmt.Errorf("invalid HH:MM time %q", s)
	}
	h, err1 := strconv.Atoi(p[0])
	m, err2 := strconv.Atoi(p[1])
	if err1 != nil || err2 != nil || h < 0 || h > 23 || m < 0 || m > 59 {
		return 0, 0, fmt.Errorf("invalid HH:MM time %q", s)
	}
	return h, m, nil
}

func parseWeekday(s string) time.Weekday {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "sun", "sunday", "0", "7":
		return time.Sunday
	case "tue", "tuesday", "2":
		return time.Tuesday
	case "wed", "wednesday", "3":
		return time.Wednesday
	case "thu", "thursday", "4":
		return time.Thursday
	case "fri", "friday", "5":
		return time.Friday
	case "sat", "saturday", "6":
		return time.Saturday
	default:
		return time.Monday
	}
}

func cronMatch(field string, val, minV, maxV int, normalizeSunday bool) bool {
	if field == "*" {
		return true
	}
	for _, part := range strings.Split(field, ",") {
		part = strings.TrimSpace(part)
		step := 1
		if rng, st, hasStep := strings.Cut(part, "/"); hasStep {
			part = rng
			if sv, err := strconv.Atoi(st); err == nil && sv > 0 {
				step = sv
			}
		}
		lo, hi := minV, maxV
		if part != "*" {
			if a, b, hasDash := strings.Cut(part, "-"); hasDash {
				lo, _ = strconv.Atoi(a)
				hi, _ = strconv.Atoi(b)
				if normalizeSunday && val == 0 && (lo == 7 || hi == 7) {
					return true
				}
			} else {
				v, err := strconv.Atoi(part)
				if err != nil {
					continue
				}
				if normalizeSunday && v == 7 {
					v = 0
				}
				if v == val {
					return true
				}
				continue
			}
		}
		if val >= lo && val <= hi && (val-lo)%step == 0 {
			return true
		}
	}
	return false
}

// ErrScheduleQueuedBusy signals that dispatch deferred the due schedule into BusyQueue.
var ErrScheduleQueuedBusy = errors.New("schedule queued while thread busy")

// DispatchScheduleFn posts a due schedule prompt to the main chat with sourceChannel="schedule".
type DispatchScheduleFn func(ctx context.Context, t *store.Tenant, s protocol.Schedule) (taskID, msgID string, err error)

// TickDueSchedules wakes both loaded and evicted tenants whose earliest schedule
// is due <= nowMs, atomically advances next_run_at BEFORE dispatch to avoid
// double-firing, and refreshes the global wakeup index.
func TickDueSchedules(ctx context.Context, pool *store.Pool, nowMs int64, dispatch DispatchScheduleFn) int {
	wsIDs := pool.DueScheduleWorkspaces(nowMs)
	executed := 0
	for _, wsID := range wsIDs {
		if ctx.Err() != nil {
			break
		}
		t, release, err := pool.Acquire(wsID)
		if err != nil {
			continue
		}
		n := tickTenantDue(ctx, t, nowMs, dispatch)
		pool.RefreshTenantScheduleWakeup(t)
		release()
		executed += n
	}
	return executed
}

func tickTenantDue(ctx context.Context, t *store.Tenant, nowMs int64, dispatch DispatchScheduleFn) int {
	rows, err := t.Reader().Query(
		`SELECT id, title, prompt, kind, expression, timezone, status, next_run_at, delivery_target, active_hours_json, COALESCE(auto_deliver_im, 1)
		 FROM schedules WHERE status = 'active' AND next_run_at IS NOT NULL AND next_run_at <= ?`,
		nowMs,
	)
	if err != nil {
		return 0
	}
	var due []protocol.Schedule
	for rows.Next() {
		var s protocol.Schedule
		var k, st string
		var ahJSON sql.NullString
		var autoIM int
		if err := rows.Scan(&s.ID, &s.Title, &s.Prompt, &k, &s.Expression, &s.Timezone, &st, &s.NextRunAt, &s.DeliveryTarget, &ahJSON, &autoIM); err == nil {
			s.Kind = protocol.ScheduleKind(k)
			s.Status = protocol.ScheduleStatus(st)
			if ahJSON.Valid && strings.TrimSpace(ahJSON.String) != "" {
				var ah protocol.ActiveHours
				if json.Unmarshal([]byte(ahJSON.String), &ah) == nil && ah.Start != "" && ah.End != "" {
					s.ActiveHours = &ah
				}
			}
			b := autoIM != 0
			s.AutoDeliverIM = &b
			due = append(due, s)
		}
	}
	_ = rows.Close()
	if len(due) == 0 {
		return 0
	}

	// Phase 1: Atomically claim and advance next_run_at for ALL due schedules in ONE BEGIN IMMEDIATE transaction.
	claimedList, err := claimDueSchedulesTx(ctx, t, due, nowMs)
	if err != nil || len(claimedList) == 0 {
		return 0
	}

	// Phase 2: Dispatch outside DB lock.
	type runRecord struct {
		runID        string
		schedID      string
		outcome      string
		summary      string
		scheduledFor *int64
		taskID       *string
		msgID        *string
		errCode      *string
	}
	nowTime := time.UnixMilli(nowMs)
	runs := make([]runRecord, 0, len(claimedList))
	for _, s := range claimedList {
		var taskID, msgID, errCode string
		outcome := "ok"
		summary := "已投递执行：" + s.Title
		if !IsWithinActiveHours(s.ActiveHours, s.Timezone, nowTime) {
			outcome = "skipped_quiet_hours"
			summary = "已跳过：当前处于免打扰时段"
		} else if dispatch != nil {
			tid, mid, derr := dispatch(ctx, t, s)
			taskID, msgID = tid, mid
			if errors.Is(derr, ErrScheduleQueuedBusy) {
				outcome = "queued_busy"
				summary = "当前对话繁忙，已加入待执行队列"
			} else if derr != nil {
				outcome = "error"
				errCode = "DISPATCH_ERROR"
				summary = derr.Error()
			}
		}
		runID := "run_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
		var tidPtr, midPtr, ecPtr *string
		if taskID != "" {
			tidPtr = &taskID
		}
		if msgID != "" {
			midPtr = &msgID
		}
		if errCode != "" {
			ecPtr = &errCode
		}
		runs = append(runs, runRecord{
			runID: runID, schedID: s.ID, outcome: outcome, summary: summary,
			scheduledFor: s.NextRunAt, taskID: tidPtr, msgID: midPtr, errCode: ecPtr,
		})
	}

	// Phase 3: Batch-insert schedule_runs in ONE transaction + single summary SSE event.
	if tx, err := t.DB.BeginTx(ctx, nil); err == nil {
		if stmt, perr := tx.PrepareContext(ctx, `INSERT INTO schedule_runs (id, schedule_id, ran_at, outcome, summary, scheduled_for, task_id, message_id, error_code) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`); perr == nil {
			for _, rec := range runs {
				_, _ = stmt.ExecContext(ctx, rec.runID, rec.schedID, nowMs, rec.outcome, rec.summary, rec.scheduledFor, rec.taskID, rec.msgID, rec.errCode)
			}
			_ = stmt.Close()
		}
		_ = tx.Commit()
	}
	payload := map[string]any{"action": "executed", "count": len(runs)}
	if len(runs) == 1 {
		payload["schedule_id"] = runs[0].schedID
	}
	_, _ = t.Ring.PublishDurable(t.DB, "schedule.changed", payload)
	return len(runs)
}

func claimDueSchedulesTx(ctx context.Context, t *store.Tenant, due []protocol.Schedule, nowMs int64) ([]protocol.Schedule, error) {
	conn, err := t.DB.Conn(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return nil, err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()

	onceStmt, err := conn.PrepareContext(ctx, `UPDATE schedules SET status='completed', completed_at=?, last_run_at=?, next_run_at=NULL WHERE id=? AND status='active' AND next_run_at <= ?`)
	if err != nil {
		return nil, err
	}
	defer onceStmt.Close()
	recurStmt, err := conn.PrepareContext(ctx, `UPDATE schedules SET last_run_at=?, next_run_at=? WHERE id=? AND status='active' AND next_run_at <= ?`)
	if err != nil {
		return nil, err
	}
	defer recurStmt.Close()

	claimedList := make([]protocol.Schedule, 0, len(due))
	for _, s := range due {
		var res interface{ RowsAffected() (int64, error) }
		var execErr error
		if s.Kind == protocol.ScheduleOnce {
			res, execErr = onceStmt.ExecContext(ctx, nowMs, nowMs, s.ID, nowMs)
		} else {
			nxt, _ := ComputeNextRunAt(s.Kind, s.Expression, s.Timezone, nowMs)
			res, execErr = recurStmt.ExecContext(ctx, nowMs, nxt, s.ID, nowMs)
		}
		if execErr != nil {
			continue
		}
		if n, _ := res.RowsAffected(); n > 0 {
			claimedList = append(claimedList, s)
		}
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return nil, err
	}
	committed = true
	return claimedList, nil
}
