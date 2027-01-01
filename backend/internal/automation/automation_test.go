package automation

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestComputeNextRunAtShanghai(t *testing.T) {
	loc, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	base := time.Date(2027, 1, 1, 8, 0, 0, 0, loc).UnixMilli()
	nxt, err := ComputeNextRunAt(protocol.ScheduleDaily, "08:30", "Asia/Shanghai", base)
	if err != nil || nxt == nil {
		t.Fatalf("unexpected err=%v", err)
	}
	got := time.UnixMilli(*nxt).In(loc)
	if got.Hour() != 8 || got.Minute() != 30 || got.Day() != 1 {
		t.Fatalf("expected same day 08:30, got %v", got)
	}
	// Cron: every hour at :15
	cronNext, err := ComputeNextRunAt(protocol.ScheduleCron, "15 * * * *", "Asia/Shanghai", base)
	if err != nil || cronNext == nil {
		t.Fatalf("cron err=%v", err)
	}
	cg := time.UnixMilli(*cronNext).In(loc)
	if cg.Minute() != 15 || cg.Hour() != 8 {
		t.Fatalf("expected 08:15, got %v", cg)
	}
	// Weekdays skips weekend (2027-01-01 is Friday -> after 09:00 goes to Monday 2027-01-04)
	friLate := time.Date(2027, 1, 1, 9, 0, 0, 0, loc).UnixMilli()
	wdNext, err := ComputeNextRunAt(protocol.ScheduleWeekdays, "08:30", "Asia/Shanghai", friLate)
	if err != nil || wdNext == nil {
		t.Fatalf("weekdays err=%v", err)
	}
	if time.UnixMilli(*wdNext).In(loc).Weekday() != time.Monday {
		t.Fatalf("expected Monday, got %v", time.UnixMilli(*wdNext).In(loc))
	}
}

func TestActiveHoursRegularCrossMidnightAndQuietSkip(t *testing.T) {
	if err := ValidateActiveHours(&protocol.ActiveHours{Start: "09:00", End: "18:00"}); err != nil {
		t.Fatalf("expected valid regular active hours: %v", err)
	}
	if err := ValidateActiveHours(&protocol.ActiveHours{Start: "22:00", End: "06:00"}); err != nil {
		t.Fatalf("expected valid cross-midnight active hours: %v", err)
	}
	if err := ValidateActiveHours(&protocol.ActiveHours{Start: "25:00", End: "06:00"}); err == nil {
		t.Fatal("expected invalid HH:MM to fail validation")
	}
	if err := ValidateActiveHours(&protocol.ActiveHours{Start: "09:00", End: ""}); err == nil {
		t.Fatal("expected empty end to fail validation")
	}

	loc, _ := time.LoadLocation("Asia/Shanghai")
	regular := &protocol.ActiveHours{Start: "09:00", End: "18:00"}
	if !IsWithinActiveHours(regular, "Asia/Shanghai", time.Date(2027, 1, 2, 10, 0, 0, 0, loc)) {
		t.Fatal("expected 10:00 inside 09:00-18:00")
	}
	if IsWithinActiveHours(regular, "Asia/Shanghai", time.Date(2027, 1, 2, 20, 0, 0, 0, loc)) {
		t.Fatal("expected 20:00 outside 09:00-18:00")
	}
	if IsWithinActiveHours(regular, "Asia/Shanghai", time.Date(2027, 1, 2, 18, 0, 0, 0, loc)) {
		t.Fatal("expected exclusive end 18:00 outside 09:00-18:00")
	}

	overnight := &protocol.ActiveHours{Start: "22:00", End: "06:00"}
	if !IsWithinActiveHours(overnight, "Asia/Shanghai", time.Date(2027, 1, 2, 23, 30, 0, 0, loc)) {
		t.Fatal("expected 23:30 inside 22:00-06:00")
	}
	if !IsWithinActiveHours(overnight, "Asia/Shanghai", time.Date(2027, 1, 3, 5, 15, 0, 0, loc)) {
		t.Fatal("expected 05:15 inside 22:00-06:00")
	}
	if IsWithinActiveHours(overnight, "Asia/Shanghai", time.Date(2027, 1, 3, 12, 0, 0, 0, loc)) {
		t.Fatal("expected 12:00 outside 22:00-06:00")
	}

	// Verify TickDueSchedules skips quiet hours and records outcome = "skipped_quiet_hours".
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("auto-test-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	nowTime := time.Date(2027, 1, 2, 21, 0, 0, 0, loc)
	nowMs := nowTime.UnixMilli()
	ahBytes, _ := json.Marshal(regular)
	_, err = tn.DB.Exec(
		`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, active_hours_json, auto_deliver_im, created_at)
		 VALUES ('sch_quiet', 'Quiet Check', 'ping', 'daily', '09:00', 'Asia/Shanghai', 'active', ?, ?, 1, ?)`,
		nowMs-1000, string(ahBytes), nowMs-5000,
	)
	if err != nil {
		t.Fatal(err)
	}
	pool.RefreshTenantScheduleWakeup(tn)
	dispatched := 0
	TickDueSchedules(context.Background(), pool, nowMs, func(ctx context.Context, t *store.Tenant, s protocol.Schedule) (string, string, error) {
		dispatched++
		return "t1", "m1", nil
	})
	if dispatched != 0 {
		t.Fatalf("expected 0 dispatches during quiet hours, got %d", dispatched)
	}
	var outcome string
	if err := tn.DB.QueryRow(`SELECT outcome FROM schedule_runs WHERE schedule_id='sch_quiet' ORDER BY ran_at DESC LIMIT 1`).Scan(&outcome); err != nil {
		t.Fatal(err)
	}
	if outcome != "skipped_quiet_hours" {
		t.Fatalf("expected skipped_quiet_hours, got %q", outcome)
	}
}

func TestBusyQueueLatestWinsTTLRemoveDrain(t *testing.T) {
	now := time.Date(2027, 1, 2, 10, 0, 0, 0, time.UTC)
	q := NewBusyQueue()
	q.nowFn = func() int64 { return now.UnixMilli() }

	q.Enqueue("ws1", "main", protocol.Schedule{ID: "s1", Title: "v1", Prompt: "old"})
	q.Enqueue("ws1", "main", protocol.Schedule{ID: "s1", Title: "v2", Prompt: "new"})
	q.Enqueue("ws1", "main", protocol.Schedule{ID: "s2", Title: "keep", Prompt: "p2"})
	q.Enqueue("ws1", "thr_a", protocol.Schedule{ID: "s3", Title: "other", Prompt: "p3"})
	if q.Count("ws1") != 3 {
		t.Fatalf("expected 3 deduped queued schedules, got %d", q.Count("ws1"))
	}

	q.Remove("ws1", "s2")
	if q.Count("ws1") != 2 {
		t.Fatalf("expected 2 after remove, got %d", q.Count("ws1"))
	}

	drained := q.Drain("ws1", "main")
	if len(drained) != 1 || drained[0].ID != "s1" || drained[0].Prompt != "new" {
		t.Fatalf("expected latest-wins s1/new drained, got %+v", drained)
	}

	// TTL expiry
	now = now.Add(DefaultBusyQueueTTL + time.Second)
	if q.Count("ws1") != 0 {
		t.Fatalf("expected 0 after TTL expiry, got %d", q.Count("ws1"))
	}
	if got := q.Drain("ws1", "thr_a"); len(got) != 0 {
		t.Fatalf("expected expired entry dropped on drain, got %+v", got)
	}

	// Verify TickDueSchedules records outcome = "queued_busy" when dispatch returns ErrScheduleQueuedBusy.
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("auto-busy-secret-32-bytes-minimum"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	nowMs := store.NowMs()
	_, err = tn.DB.Exec(
		`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, auto_deliver_im, created_at)
		 VALUES ('sch_busy', 'Busy Check', 'run', 'daily', '09:00', 'Asia/Shanghai', 'active', ?, 1, ?)`,
		nowMs-1000, nowMs-5000,
	)
	if err != nil {
		t.Fatal(err)
	}
	pool.RefreshTenantScheduleWakeup(tn)
	TickDueSchedules(context.Background(), pool, nowMs, func(ctx context.Context, t *store.Tenant, s protocol.Schedule) (string, string, error) {
		return "", "", ErrScheduleQueuedBusy
	})
	var outcome string
	if err := tn.DB.QueryRow(`SELECT outcome FROM schedule_runs WHERE schedule_id='sch_busy' ORDER BY ran_at DESC LIMIT 1`).Scan(&outcome); err != nil {
		t.Fatal(err)
	}
	if outcome != "queued_busy" {
		t.Fatalf("expected queued_busy, got %q", outcome)
	}
}
