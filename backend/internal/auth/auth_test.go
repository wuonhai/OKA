package auth

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestSQLiteRBACQuotaRolloverAndTokens(t *testing.T) {
	ctx := context.Background()
	st, err := OpenSQLiteAccountStore(filepath.Join(t.TempDir(), "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	now := time.Now().UnixMilli()
	owner, err := st.SyncPresetOwner(ctx, "root_owner", "OwnerPass123!", now)
	if err != nil {
		t.Fatal(err)
	}
	if !owner.Quota.Unlimited || owner.Quota.RemainingPercent != 100 {
		t.Fatalf("owner must be unlimited: %+v", owner.Quota)
	}
	if err := AuthorizeCreateAccount(protocol.RoleAdmin, protocol.RoleAdmin); err == nil {
		t.Fatal("admin must not create admin")
	}
	if err := AuthorizeCreateAccount(protocol.RoleOwner, protocol.RoleAdmin); err != nil {
		t.Fatal(err)
	}
	b := 10.0
	role := protocol.RoleUser
	u, err := st.CreateAccount(ctx, protocol.CreateAccountRequest{
		Username: "staff", Password: "StaffPass123!", Role: &role, BudgetUSD: &b,
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	q, err := st.RecordUsageCost(ctx, u.ID, 100_000, 50_000, 200_000, 10_000, 3_500_000, now)
	if err != nil {
		t.Fatal(err)
	}
	if q.RemainingPercent != 65 {
		t.Fatalf("expected 65%%, got %d%%", q.RemainingPercent)
	}
	if _, err := st.RecordUsageCost(ctx, u.ID, 1000, 1000, 0, 0, 6_500_000, now); err != nil {
		t.Fatal(err)
	}
	if err := st.CheckQuota(ctx, u.ID, now); err == nil {
		t.Fatal("expected quota exceeded at 0%")
	}
	nextMonth := now + 35*86_400_000
	qn, err := st.RecordUsageCost(ctx, u.ID, 500, 200, 1000, 0, 100_000, nextMonth)
	if err != nil {
		t.Fatal(err)
	}
	if qn.BillingMonth == q.BillingMonth || qn.RemainingPercent != 99 {
		t.Fatalf("rollover failed: prev=%s next=%s pct=%d", q.BillingMonth, qn.BillingMonth, qn.RemainingPercent)
	}

	signer := NewTokenSigner([]byte("test-hmac-secret-key-32-bytes-ok!"))
	tok, err := signer.SignSession(SessionClaims{JTI: "j1", AccountID: u.ID, Username: u.Username, Role: u.Role, WorkspaceID: u.WorkspaceID, ExpiresAtMs: now + 60_000})
	if err != nil {
		t.Fatal(err)
	}
	if c, ok := signer.VerifySession(tok, now); !ok || c.AccountID != u.ID {
		t.Fatalf("session verify failed: %v %+v", ok, c)
	}
	tt, _ := signer.SignDownloadTicket(DownloadTicketClaims{WorkspaceID: u.WorkspaceID, Kind: "artifact", ResourceID: "art_1", ExpiresAtMs: now + DownloadTicketTTLMs})
	if tc, ok := signer.VerifyDownloadTicket(tt, now); !ok || tc.ResourceID != "art_1" {
		t.Fatalf("ticket verify failed: %v %+v", ok, tc)
	}

	lim := NewLoginRateLimiter(2, 60_000)
	lim.RecordFailure("1.1.1.1", "staff", now)
	lim.RecordFailure("1.1.1.1", "staff", now)
	if lim.Allow("1.1.1.1", "staff", now) {
		t.Fatal("expected rate limiter block")
	}

	// Dual hard limit: ComputeRemainingPercent returns min(usdPct, tokPct), and CheckQuota blocks at 0
	b2 := 50.0
	tokLim := uint64(1000)
	dualUser, err := st.CreateAccount(ctx, protocol.CreateAccountRequest{
		Username: "dual_limit", Password: "DualPass123!", Role: &role, BudgetUSD: &b2, TokenLimit: &tokLim,
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	// Spend $10 (80% USD remaining) and 700 tokens (30% tokens remaining) -> min is 30%
	midQ, err := st.RecordUsageCost(ctx, dualUser.ID, 400, 300, 0, 0, 10_000_000, now)
	if err != nil {
		t.Fatal(err)
	}
	if midQ.RemainingPercent != 30 {
		t.Fatalf("expected min remainingPercent=30 (usd 80%% vs tok 30%%), got %d%%", midQ.RemainingPercent)
	}
	// Exhaust remaining 300 tokens while USD still has ~80% left -> 0% and blocked
	zeroQ, err := st.RecordUsageCost(ctx, dualUser.ID, 200, 100, 0, 0, 10_000, now)
	if err != nil {
		t.Fatal(err)
	}
	if zeroQ.RemainingPercent != 0 {
		t.Fatalf("expected remainingPercent=0 when token limit exhausted, got %d%%", zeroQ.RemainingPercent)
	}
	if err := st.CheckQuota(ctx, dualUser.ID, now); err == nil {
		t.Fatal("expected CheckQuota to block when TokenRemaining hits 0 even with USD budget left")
	}
}
