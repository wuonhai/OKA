package governor_test

import (
	"fmt"
	"sync/atomic"
	"testing"

	"github.com/wuonhai/oka/internal/governor"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func openGovernorTestTenant(tb testing.TB) (*store.Pool, *store.Tenant) {
	tb.Helper()
	key := vault.DeriveKey([]byte("gov-test-master-secret-32bytes!!"), "vault")
	pool, err := store.NewPool(protocol.ServerModeLocal, tb.TempDir(), key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		tb.Fatal(err)
	}
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		pool.CloseAll()
		tb.Fatal(err)
	}
	return pool, tn
}

func TestGovernorPolicyAndHumanPrioritySlots(t *testing.T) {
	pool, tn := openGovernorTestTenant(t)
	defer pool.CloseAll()

	var clock atomic.Int64
	clock.Store(1_700_000_000_000)
	now := func() int64 { return clock.Load() }

	runEval := func(pol protocol.GovernorPolicy, in governor.TriggerInput) governor.TriggerResult {
		t.Helper()
		tx, err := tn.DB.Begin()
		if err != nil {
			t.Fatal(err)
		}
		res, err := governor.EvaluateTrigger(tx, now, pol, protocol.TriagePolicy{}, in)
		if err != nil {
			_ = tx.Rollback()
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
		return res
	}

	// 1) Paused drops
	p := governor.DefaultPolicy()
	p.Paused = true
	if r := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "hello"}); r.Eval.Verdict != "drop" || r.OutboxID != 0 {
		t.Fatalf("expected drop when paused, got %+v", r)
	}

	// 2) acceptMode=off drops, acceptMode=observe records without outbox
	p = governor.DefaultPolicy()
	p.AcceptMode = governor.AcceptOff
	if r := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "off"}); r.Eval.Verdict != "drop" || r.OutboxID != 0 {
		t.Fatalf("expected drop for acceptMode=off, got %+v", r)
	}
	p.AcceptMode = governor.AcceptObserve
	if r := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "obs"}); r.Eval.Verdict != "observe" || r.OutboxID != 0 {
		t.Fatalf("expected observe without outbox, got %+v", r)
	}

	// 3) Self origin & allowedSources
	p = governor.DefaultPolicy()
	p.AllowedSources = []string{"feishu", "wechat"}
	if r := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "self", OriginSelf: true}); r.Eval.Verdict != "drop" {
		t.Fatalf("expected drop for self origin, got %+v", r)
	}
	if r := runEval(p, governor.TriggerInput{Source: "slack", Summary: "unlisted"}); r.Eval.Verdict != "drop" {
		t.Fatalf("expected drop for disallowed source, got %+v", r)
	}

	// 4) Accept Track A (threadId) & Track B (no threadId), dedupe within window, concurrency cap
	p.MaxConcurrentTickets = 2
	rA := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "t1", ThreadID: "thr_1"})
	if rA.Eval.Verdict != "accept" || rA.Track != "A" || rA.OutboxID == 0 {
		t.Fatalf("expected accept Track A with outbox, got %+v", rA)
	}
	if rDup := runEval(p, governor.TriggerInput{Source: "feishu", Summary: "t1"}); rDup.Eval.Verdict != "dedupe" {
		t.Fatalf("expected dedupe within window, got %+v", rDup)
	}
	rB := runEval(p, governor.TriggerInput{Source: "wechat", Summary: "t2"})
	if rB.Eval.Verdict != "accept" || rB.Track != "B" || rB.OutboxID == 0 {
		t.Fatalf("expected accept Track B with outbox, got %+v", rB)
	}
	if rCap := runEval(p, governor.TriggerInput{Source: "wechat", Summary: "t3"}); rCap.Eval.Verdict != "defer" {
		t.Fatalf("expected defer at maxConcurrentTickets=2, got %+v", rCap)
	}

	// 5) governor.Handback re-queues outbox
	tx, _ := tn.DB.Begin()
	hbEv, err := governor.Handback(tx, now, p, rA.Ticket.ID, "retry needed")
	if err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	_ = tx.Commit()
	if hbEv.Verdict != "requeue" {
		t.Fatalf("expected requeue verdict, got %+v", hbEv)
	}

	// 6) FIFO outbox claim, complete, backoff, dead-letter after 5 attempts
	tx, _ = tn.DB.Begin()
	batch, err := governor.ClaimOutboxBatch(tx, now(), 10)
	_ = tx.Commit()
	if err != nil || len(batch) != 3 {
		t.Fatalf("expected 3 FIFO outbox items, got %d err=%v", len(batch), err)
	}
	if batch[0].ID >= batch[1].ID || batch[1].ID >= batch[2].ID {
		t.Fatalf("outbox not strictly FIFO: %+v", batch)
	}
	// Complete first item
	tx, _ = tn.DB.Begin()
	_ = governor.CompleteOutbox(tx, batch[0].ID)
	_ = tx.Commit()
	// Fail second item 5 times -> dead
	ts := now()
	for att := 0; att < 5; att++ {
		tx, _ = tn.DB.Begin()
		if err := governor.FailOutboxBackoff(tx, batch[1].ID, ts, att); err != nil {
			_ = tx.Rollback()
			t.Fatal(err)
		}
		_ = tx.Commit()
		ts += 60_000
	}
	var st string
	_ = tn.DB.QueryRow(`SELECT status FROM governor_outbox WHERE id = ?`, batch[1].ID).Scan(&st)
	if st != "dead" {
		t.Fatalf("expected dead-letter after 5 attempts, got %s", st)
	}

	// 7) +1 human-priority WorkerSlots
	ws := governor.NewWorkerSlots(2)
	if !ws.AcquireAuto() || !ws.AcquireAuto() {
		t.Fatal("expected 2 auto slots")
	}
	if ws.AcquireAuto() {
		t.Fatal("auto must not exceed baseLimit=2")
	}
	if !ws.AcquireHuman() {
		t.Fatal("human must get +1 reserved priority slot when auto is saturated")
	}
	if ws.AcquireHuman() {
		t.Fatal("human must not exceed baseLimit+1=3")
	}
	a, h, ac, tc := ws.Snapshot()
	if a != 2 || h != 1 || ac != 2 || tc != 3 {
		t.Fatalf("unexpected slot snapshot: auto=%d/%d human=%d totalCap=%d", a, ac, h, tc)
	}
	ws.ReleaseHuman()
	ws.ReleaseAuto()
	ws.ReleaseAuto()
}

func BenchmarkGovernorTriggerIngest(b *testing.B) {
	pool, tn := openGovernorTestTenant(b)
	defer pool.CloseAll()
	pol := protocol.GovernorPolicy{
		Paused:               false,
		DropSelfOrigin:       true,
		DedupeWindowMs:       0,
		MaxConcurrentTickets: 0,
		AcceptMode:           governor.AcceptAuto,
	}
	var clock int64 = 1_700_000_000_000
	now := func() int64 { return clock }

	b.ReportAllocs()
	b.ResetTimer()
	for iter := 0; iter < b.N; iter++ {
		tx, err := tn.DB.Begin()
		if err != nil {
			b.Fatal(err)
		}
		for i := 0; i < 5000; i++ {
			thr := fmt.Sprintf("thr_%03d", i%100)
			if _, err := governor.EvaluateTrigger(tx, now, pol, protocol.TriagePolicy{}, governor.TriggerInput{
				Source:   "feishu",
				Summary:  fmt.Sprintf("trigger-%d-%d", iter, i),
				ThreadID: thr,
			}); err != nil {
				_ = tx.Rollback()
				b.Fatal(err)
			}
		}
		if err := tx.Commit(); err != nil {
			b.Fatal(err)
		}
		// Drain 100 FIFO outbox items
		tx, err = tn.DB.Begin()
		if err != nil {
			b.Fatal(err)
		}
		items, err := governor.ClaimOutboxBatch(tx, clock, 100)
		if err != nil || len(items) != 100 {
			_ = tx.Rollback()
			b.Fatalf("expected 100 outbox items, got %d err=%v", len(items), err)
		}
		for _, it := range items {
			_ = governor.CompleteOutbox(tx, it.ID)
		}
		if err := tx.Commit(); err != nil {
			b.Fatal(err)
		}
	}
	if b.Elapsed() > 0 {
		b.ReportMetric(float64(b.N*5000)/b.Elapsed().Seconds(), "triggers/s")
	}
}
