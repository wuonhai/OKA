package automation

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func openSchedTestPool(tb testing.TB) *store.Pool {
	tb.Helper()
	key := vault.DeriveKey([]byte("sched-test-master-secret-32bytes"), "vault")
	pool, err := store.NewPool(protocol.ServerModeServer, tb.TempDir(), key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		tb.Fatal(err)
	}
	return pool
}

func TestAlwaysOnScheduleWakeEvictedTenant(t *testing.T) {
	loc, _ := time.LoadLocation("Asia/Shanghai")
	base := time.Date(2027, 1, 1, 8, 0, 0, 0, loc).UnixMilli()

	// Cron Sunday "7" matches Sunday 2027-01-03
	sunNext, err := ComputeNextRunAt(protocol.ScheduleCron, "0 9 * * 7", "Asia/Shanghai", base)
	if err != nil || sunNext == nil || time.UnixMilli(*sunNext).In(loc).Weekday() != time.Sunday {
		t.Fatalf("expected Sunday for cron dow=7, got %v err=%v", sunNext, err)
	}
	// Impossible cron fast-fail
	if _, err := ComputeNextRunAt(protocol.ScheduleCron, "0 0 31 2 *", "Asia/Shanghai", base); err == nil {
		t.Fatal("expected impossible cron 0 0 31 2 * to fail")
	}
	// Monthly day 31 clamps to Feb 28 in non-leap year 2027
	jan31Late := time.Date(2027, 1, 31, 10, 0, 0, 0, loc).UnixMilli()
	febNext, err := ComputeNextRunAt(protocol.ScheduleMonthly, "31 09:00", "Asia/Shanghai", jan31Late)
	if err != nil || febNext == nil {
		t.Fatalf("monthly clamp err=%v", err)
	}
	fg := time.UnixMilli(*febNext).In(loc)
	if fg.Month() != time.February || fg.Day() != 28 {
		t.Fatalf("expected 2027-02-28, got %v", fg)
	}
	// Past ScheduleOnce rejected
	if _, err := ComputeNextRunAt(protocol.ScheduleOnce, "2020-01-01 09:00", "Asia/Shanghai", base); err == nil {
		t.Fatal("expected past once schedule rejected")
	}

	// Evicted tenant wakeup & atomic double-fire prevention
	pool := openSchedTestPool(t)
	defer pool.CloseAll()
	ws := "tenant_evict_01"
	tn, rel, err := pool.Acquire(ws)
	if err != nil {
		t.Fatal(err)
	}
	dueAt := store.NowMs() - 1000
	_, err = tn.DB.Exec(
		`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, created_at)
		 VALUES ('sch_1', '早报', '查一下谷歌股价', 'daily', '08:30', 'Asia/Shanghai', 'active', ?, ?)`,
		dueAt, dueAt,
	)
	if err != nil {
		t.Fatal(err)
	}
	pool.RefreshTenantScheduleWakeup(tn)
	rel()

	evicted := pool.EvictIdle(store.NowMs()+60_000, 1_000)
	if evicted != 1 || pool.LoadedCount() != 0 {
		t.Fatalf("expected tenant evicted (evicted=%d loaded=%d)", evicted, pool.LoadedCount())
	}

	var fired atomic.Int64
	n := TickDueSchedules(context.Background(), pool, store.NowMs(), func(_ context.Context, _ *store.Tenant, s protocol.Schedule) (string, string, error) {
		fired.Add(1)
		return "task_" + s.ID, "msg_" + s.ID, nil
	})
	if n != 1 || fired.Load() != 1 {
		t.Fatalf("expected evicted tenant woken and fired once, got n=%d fired=%d", n, fired.Load())
	}
	// Immediate second tick must NOT double-fire
	n2 := TickDueSchedules(context.Background(), pool, store.NowMs(), func(_ context.Context, _ *store.Tenant, s protocol.Schedule) (string, string, error) {
		fired.Add(1)
		return "", "", nil
	})
	if n2 != 0 || fired.Load() != 1 {
		t.Fatalf("expected 0 double-fires, got n2=%d fired=%d", n2, fired.Load())
	}

	// Cross-restart wakeup hydration test: fresh Pool over same DataRoot discovers active schedule
	dataDir := pool.DataRoot
	key := pool.VaultKey
	dueAt2 := store.NowMs() - 500
	tnH, relH, err := pool.Acquire("tenant_restart_02")
	if err != nil {
		t.Fatal(err)
	}
	_, err = tnH.DB.Exec(
		`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, created_at)
		 VALUES ('sch_r', '重启任务', 'ping', 'daily', '08:30', 'Asia/Shanghai', 'active', ?, ?)`,
		dueAt2, dueAt2,
	)
	if err != nil {
		t.Fatal(err)
	}
	relH()
	pool.CloseAll()

	freshPool, err := store.NewPool(protocol.ServerModeServer, dataDir, key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		t.Fatal(err)
	}
	defer freshPool.CloseAll()
	if h := freshPool.HydrateScheduleWakeups(); h < 1 {
		t.Fatalf("expected HydrateScheduleWakeups >= 1, got %d", h)
	}
	if freshPool.LoadedCount() != 0 {
		t.Fatalf("HydrateScheduleWakeups must not leave idle tenants loaded, got %d", freshPool.LoadedCount())
	}
	var restarted atomic.Int64
	if got := TickDueSchedules(context.Background(), freshPool, store.NowMs(), func(_ context.Context, _ *store.Tenant, s protocol.Schedule) (string, string, error) {
		if s.ID == "sch_r" {
			restarted.Add(1)
		}
		return "t", "m", nil
	}); got < 1 || restarted.Load() != 1 {
		t.Fatalf("expected restarted schedule fired once, got total=%d sch_r=%d", got, restarted.Load())
	}
}

func BenchmarkSchedulerFanout(b *testing.B) {
	for _, count := range []int{250, 1000, 4000} {
		b.Run(fmt.Sprintf("schedules_%d", count), func(b *testing.B) {
			pool := openSchedTestPool(b)
			defer pool.CloseAll()
			tn, rel, err := pool.Acquire("sched_fanout_ws")
			if err != nil {
				b.Fatal(err)
			}
			now := store.NowMs()
			tx, err := tn.DB.Begin()
			if err != nil {
				b.Fatal(err)
			}
			for i := 0; i < count; i++ {
				if _, err := tx.Exec(
					`INSERT INTO schedules (id, title, prompt, kind, expression, timezone, status, next_run_at, created_at)
					 VALUES (?, ?, 'ping', 'daily', '08:30', 'Asia/Shanghai', 'active', ?, ?)`,
					fmt.Sprintf("sch_%04d", i), fmt.Sprintf("任务 %d", i), now-5000, now-5000,
				); err != nil {
					_ = tx.Rollback()
					b.Fatal(err)
				}
			}
			if err := tx.Commit(); err != nil {
				b.Fatal(err)
			}
			pool.RefreshTenantScheduleWakeup(tn)
			rel()

			b.ReportAllocs()
			b.ResetTimer()
			for iter := 0; iter < b.N; iter++ {
				b.StopTimer()
				t2, r2, err := pool.Acquire("sched_fanout_ws")
				if err != nil {
					b.Fatal(err)
				}
				_, _ = t2.DB.Exec(`UPDATE schedules SET status='active', next_run_at=?`, now-5000)
				pool.RefreshTenantScheduleWakeup(t2)
				r2()
				b.StartTimer()

				got := TickDueSchedules(context.Background(), pool, now, func(_ context.Context, _ *store.Tenant, s protocol.Schedule) (string, string, error) {
					return "t_" + s.ID, "m_" + s.ID, nil
				})
				if got != count {
					b.Fatalf("expected %d dispatched schedules, got %d", count, got)
				}
			}
			if b.Elapsed() > 0 {
				b.ReportMetric(float64(b.N*count)/b.Elapsed().Seconds(), "schedules/s")
			}
		})
	}
}
