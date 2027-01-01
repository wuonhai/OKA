package auth

import (
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

const DefaultMonthlyBudgetUSDMicros uint64 = 100_000_000 // $100.00 default

// BillingMonthForMs returns "YYYY-MM" in Asia/Shanghai (UTC+8).
func BillingMonthForMs(nowMs int64) string {
	shanghai := time.UnixMilli(nowMs).UTC().Add(8 * time.Hour)
	return shanghai.Format("2006-01")
}

func ratioRemainingPercent(limit, used uint64) uint8 {
	if limit == 0 || used >= limit {
		return 0
	}
	rem := limit - used
	pct := (rem*100 + limit/2) / limit
	if pct < 1 {
		return 1
	}
	if pct > 100 {
		return 100
	}
	return uint8(pct)
}

// ComputeRemainingPercent returns 100..0 countdown integer percentage.
// When both USD budget and token limit are configured, it returns the smaller percentage.
func ComputeRemainingPercent(unlimited bool, budgetMicros *uint64, spentMicros uint64, tokenLimit *uint64, tokenUsed uint64) uint8 {
	if unlimited {
		return 100
	}
	pct := uint8(100)
	hasLimit := false
	if budgetMicros != nil {
		pct = ratioRemainingPercent(*budgetMicros, spentMicros)
		hasLimit = true
	}
	if tokenLimit != nil {
		tPct := ratioRemainingPercent(*tokenLimit, tokenUsed)
		if !hasLimit || tPct < pct {
			pct = tPct
		}
		hasLimit = true
	}
	if !hasLimit {
		return 100
	}
	return pct
}

func ComputeQuotaView(
	role protocol.AccountRole,
	unlimited bool,
	budgetMicros *uint64,
	spentMicros uint64,
	tokenLimit *uint64,
	tokenUsed uint64,
	billingMonth string,
	inTok, outTok, crTok, cwTok uint64,
	nowMs int64,
) protocol.AccountQuotaView {
	effUnlimited := unlimited || role == protocol.RoleOwner
	curMonth := BillingMonthForMs(nowMs)
	rolled := billingMonth != "" && billingMonth != curMonth
	effMonth := billingMonth
	if rolled || effMonth == "" {
		effMonth = curMonth
	}
	if rolled {
		spentMicros, inTok, outTok, crTok, cwTok = 0, 0, 0, 0, 0
		if budgetMicros != nil {
			tokenUsed = 0
		}
	}
	if effUnlimited {
		return protocol.AccountQuotaView{
			TokenUsed:            tokenUsed,
			Unlimited:            true,
			SpentUSDMicros:       spentMicros,
			RemainingPercent:     100,
			BillingMonth:         effMonth,
			InputTokensUsed:      inTok,
			OutputTokensUsed:     outTok,
			CacheReadTokensUsed:  crTok,
			CacheWriteTokensUsed: cwTok,
		}
	}
	var remUSD *uint64
	if budgetMicros != nil {
		b := *budgetMicros
		var r uint64
		if b > spentMicros {
			r = b - spentMicros
		}
		remUSD = &r
	}
	var remTok *uint64
	if tokenLimit != nil {
		l := *tokenLimit
		var r uint64
		if l > tokenUsed {
			r = l - tokenUsed
		}
		remTok = &r
	}
	return protocol.AccountQuotaView{
		TokenLimit:           tokenLimit,
		TokenUsed:            tokenUsed,
		TokenRemaining:       remTok,
		Unlimited:            false,
		BudgetUSDMicros:      budgetMicros,
		SpentUSDMicros:       spentMicros,
		RemainingUSDMicros:   remUSD,
		RemainingPercent:     ComputeRemainingPercent(false, budgetMicros, spentMicros, tokenLimit, tokenUsed),
		BillingMonth:         effMonth,
		InputTokensUsed:      inTok,
		OutputTokensUsed:     outTok,
		CacheReadTokensUsed:  crTok,
		CacheWriteTokensUsed: cwTok,
	}
}
