package memory

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func openMemoryTestTenant(tb testing.TB) (*store.Pool, *store.Tenant) {
	tb.Helper()
	key := vault.DeriveKey([]byte("mem-test-master-secret-32bytes!!"), "vault")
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

func TestMemoryCJKSearchAndRealRollback(t *testing.T) {
	pool, tn := openMemoryTestTenant(t)
	defer pool.CloseAll()
	now := int64(1_700_000_000_000)

	if h1, h2 := ContentHash("hello"), ContentHash("hello"); h1 != h2 || len(h1) != 64 {
		t.Fatalf("unexpected SHA-256 hash: %s vs %s", h1, h2)
	}

	// Write initial docs
	if _, err := WriteDoc(tn.DB, "USER.md", "用户偏好：跨境电商财务对账与中文简洁输出。", now); err != nil {
		t.Fatal(err)
	}
	if _, err := WriteDoc(tn.DB, "invoice-policy.md", "所有增值税发票报销必须附带电子回单 invoice receipt。", now+10); err != nil {
		t.Fatal(err)
	}
	// Capture snapshot ID created right before writing RULE.md (which holds the 2-doc state)
	if _, err := WriteDoc(tn.DB, "RULE.md", "临时规则：将被回滚。", now+20); err != nil {
		t.Fatal(err)
	}
	var snapID string
	if err := tn.DB.QueryRow(`SELECT id FROM memory_snapshots ORDER BY created_at DESC LIMIT 1`).Scan(&snapID); err != nil {
		t.Fatal(err)
	}

	// CJK bigram + English BM25 search
	hits, err := SearchBM25(tn.Reader(), "发票报销 invoice", 5)
	if err != nil || len(hits) == 0 || hits[0].Path != "invoice-policy.md" || hits[0].Score == 0 {
		t.Fatalf("unexpected BM25 hits: %+v err=%v", hits, err)
	}
	// RuneSafeSnippet handles multi-byte Unicode safely (including Turkish dotted I case-fold byte delta)
	snip := RuneSafeSnippet("İİİ 前缀文字 跨境电商发票核对 后缀文字 "+strings.Repeat("测", 80), "发票", 30)
	if !utf8.ValidString(snip) || !strings.Contains(snip, "发票") {
		t.Fatalf("invalid rune-safe snippet: %q", snip)
	}

	// Delete creates 14-day tombstone; re-write clears it
	deleted, err := DeleteDoc(tn.DB, "invoice-policy.md", now+30)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDoc true, got %v err=%v", deleted, err)
	}
	if !IsTombstoned(tn.DB, "invoice-policy.md", now+31) {
		t.Fatal("expected active tombstone right after delete")
	}
	if IsTombstoned(tn.DB, "invoice-policy.md", now+30+TombstoneTTLMs+1) {
		t.Fatal("expected tombstone expired after 14 days")
	}

	// Real transactional Rollback restores exact 2-doc state (invoice-policy.md back, RULE.md gone)
	restored, err := Rollback(tn.DB, snapID, now+40)
	if err != nil || restored != 2 {
		t.Fatalf("expected rollback of 2 docs, got %d err=%v", restored, err)
	}
	var count int
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM memory_docs`).Scan(&count)
	var ruleExists int
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM memory_docs WHERE path='RULE.md'`).Scan(&ruleExists)
	if count != 2 || ruleExists != 0 {
		t.Fatalf("rollback mismatch: total=%d ruleExists=%d", count, ruleExists)
	}
	if IsTombstoned(tn.DB, "invoice-policy.md", now+41) {
		t.Fatal("expected rollback to clear tombstone for restored doc")
	}
}

func BenchmarkMemorySearchCJK(b *testing.B) {
	pool, tn := openMemoryTestTenant(b)
	defer pool.CloseAll()

	tx, err := tn.DB.Begin()
	if err != nil {
		b.Fatal(err)
	}
	for i := 0; i < 500; i++ {
		var body string
		if i%10 == 0 {
			body = fmt.Sprintf("第 %d 号跨境电商发票报销审批单，包含亚马逊结算与 invoice reconciliation 明细。", i)
		} else {
			body = fmt.Sprintf("常规办公纪要 #%d，讨论季度排期、设计评审和日常沟通事项 meeting notes.", i)
		}
		if _, err := tx.Exec(
			`INSERT INTO memory_docs (path, title, category, content, revision, updated_at) VALUES (?, ?, 'topic', ?, 1, ?)`,
			fmt.Sprintf("doc_%03d.md", i), fmt.Sprintf("文档 %d", i), body, int64(1_700_000_000_000+i),
		); err != nil {
			_ = tx.Rollback()
			b.Fatal(err)
		}
	}
	if err := tx.Commit(); err != nil {
		b.Fatal(err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		hits, err := SearchBM25(tn.Reader(), "跨境电商 发票 报销 invoice", 10)
		if err != nil || len(hits) == 0 {
			b.Fatalf("BM25 failed: len=%d err=%v", len(hits), err)
		}
	}
}
