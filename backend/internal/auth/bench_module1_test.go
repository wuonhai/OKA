package auth

import (
	"bytes"
	"context"
	"fmt"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/vault"
)

func TestQuota_ConcurrentTOCTOU(t *testing.T) {
	ctx := context.Background()
	st, err := OpenSQLiteAccountStore(filepath.Join(t.TempDir(), "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	now := time.Now().UnixMilli()
	budget := 0.10 // $0.10 = 100,000 micros
	role := protocol.RoleUser
	u, err := st.CreateAccount(ctx, protocol.CreateAccountRequest{
		Username: "race_user", Password: "RacePassword1!", Role: &role, BudgetUSD: &budget,
	}, now)
	if err != nil {
		t.Fatal(err)
	}

	const workers = 32
	const estMicros uint64 = 50_000 // $0.05 each -> at most 2 can succeed!
	var wg sync.WaitGroup
	var granted, denied atomic.Int64
	startGate := make(chan struct{})
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-startGate
			if _, err := st.ReserveQuota(ctx, u.ID, estMicros, 32, now); err == nil {
				granted.Add(1)
			} else {
				denied.Add(1)
			}
		}()
	}
	close(startGate)
	wg.Wait()
	if granted.Load() > 2 || denied.Load() < 30 {
		t.Fatalf("TOCTOU breach! granted=%d denied=%d (expected <=2 granted, >=30 denied)", granted.Load(), denied.Load())
	}
}

func BenchmarkQuota_ReserveAndSettle(b *testing.B) {
	ctx := context.Background()
	st, err := OpenSQLiteAccountStore(filepath.Join(b.TempDir(), "bench_acc.sqlite"))
	if err != nil {
		b.Fatal(err)
	}
	defer st.Close()
	now := time.Now().UnixMilli()
	budget := 10000.0
	role := protocol.RoleUser
	u, err := st.CreateAccount(ctx, protocol.CreateAccountRequest{
		Username: "bench_u", Password: "BenchPassword1!", Role: &role, BudgetUSD: &budget,
	}, now)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := st.ReserveQuota(ctx, u.ID, 1000, 16, now)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := st.SettleQuota(ctx, res.ID, u.ID, 100, 50, 0, 0, 500, now); err != nil {
			b.Fatal(err)
		}
	}
}

func TestLoginRateLimiter_PortStripAndMemoryCap(t *testing.T) {
	lim := NewLoginRateLimiter(3, 60_000)
	now := time.Now().UnixMilli()
	for i := 0; i < 12_000; i++ {
		lim.RecordFailure(fmt.Sprintf("10.0.%d.%d", i/256, i%256), "u", now)
	}
	if lim.Size() > DefaultRateLimiterMaxEntries {
		t.Fatalf("expected limiter capped at %d, got %d", DefaultRateLimiterMaxEntries, lim.Size())
	}
	lim.RecordFailure("192.0.2.1", "alice", now)
	lim.RecordFailure("192.0.2.1", "alice", now)
	lim.RecordFailure("192.0.2.1", "alice", now)
	ok, retrySec := lim.AllowWithRetry("192.0.2.1", "alice", now)
	if ok || retrySec < 1 {
		t.Fatalf("expected blocked with retryAfterSec>=1, got ok=%v retry=%d", ok, retrySec)
	}
}

func TestVault_MasterKeyRestartPersistence(t *testing.T) {
	dir := t.TempDir()
	k1, err := vault.LoadOrCreateMasterKey(dir)
	if err != nil || len(k1) != 32 {
		t.Fatalf("first LoadOrCreateMasterKey failed: len=%d err=%v", len(k1), err)
	}
	k2, err := vault.LoadOrCreateMasterKey(dir)
	if err != nil || !bytes.Equal(k1, k2) {
		t.Fatalf("expected identical persisted master key across restart, err=%v", err)
	}
}
