package automation

import (
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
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
