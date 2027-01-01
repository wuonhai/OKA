package channels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestChannels_WechatWorker_LifecycleAndGoroutineLeak(t *testing.T) {
	runtime.GC()
	beforeG := runtime.NumGoroutine()

	const nTenants = 20
	var mu sync.Mutex
	sentByToken := map[string]int{}
	var wave atomic.Int32
	wave.Store(1)
	var firstWaveReplies, secondWaveReplies atomic.Int64

	mockILink := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		switch r.URL.Path {
		case "/ilink/bot/getupdates":
			curWave := int(wave.Load())
			mu.Lock()
			already := sentByToken[tok]
			shouldSend := already < curWave
			if shouldSend {
				sentByToken[tok] = curWave
			}
			mu.Unlock()
			if shouldSend {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"get_updates_buf": fmt.Sprintf("cur_%d", curWave),
					"msgs": []map[string]any{{
						"from_user_id":  "user_" + tok,
						"context_token": fmt.Sprintf("ctx_%d", curWave),
						"item_list":     []map[string]any{{"type": 1, "text_item": map[string]any{"text": fmt.Sprintf("msg-w%d", curWave)}}},
					}},
				})
				return
			}
			select {
			case <-time.After(80 * time.Millisecond):
			case <-r.Context().Done():
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"get_updates_buf": "", "msgs": []any{}})
		case "/ilink/bot/sendmessage":
			if wave.Load() == 1 {
				firstWaveReplies.Add(1)
			} else {
				secondWaveReplies.Add(1)
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))

	key := vault.DeriveKey([]byte("ch-lifecycle-master-secret-32b!!"), "vault")
	pool, err := store.NewPool(protocol.ServerModeServer, t.TempDir(), key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		mockILink.Close()
		t.Fatal(err)
	}

	gw := NewGateway(false)
	gw.HTTPClient = mockILink.Client()
	gw.AcquireTenant = pool.Acquire
	gw.WaitInbound = func(_ context.Context, tn *store.Tenant, _, _, text string) (InboundChatResult, error) {
		// Verify tenant DB is genuinely open (not closed after eviction!)
		var ping int
		if err := tn.DB.QueryRow(`SELECT 1`).Scan(&ping); err != nil {
			return InboundChatResult{}, err
		}
		return InboundChatResult{ReplyText: "ok:" + text}, nil
	}

	for i := 0; i < nTenants; i++ {
		wsID := fmt.Sprintf("wx_tenant_%02d", i)
		gw.startWechatWorker(wsID, "acc_"+wsID, mockILink.URL, fmt.Sprintf("tok_%02d", i))
	}

	// Wave 1 replies complete
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && firstWaveReplies.Load() < nTenants {
		time.Sleep(20 * time.Millisecond)
	}
	if firstWaveReplies.Load() < nTenants {
		t.Fatalf("wave 1 incomplete: got %d/%d replies", firstWaveReplies.Load(), nTenants)
	}

	// Evict all 20 tenants from Pool
	evicted := pool.EvictIdle(store.NowMs()+60_000, 1_000)
	if evicted != nTenants || pool.LoadedCount() != 0 {
		t.Fatalf("expected all %d tenants evicted, got evicted=%d loaded=%d", nTenants, evicted, pool.LoadedCount())
	}

	// Wave 2: evicted tenants must be dynamically re-acquired via AcquireTenant (ZERO database is closed!)
	wave.Store(2)
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && secondWaveReplies.Load() < nTenants {
		time.Sleep(20 * time.Millisecond)
	}
	if secondWaveReplies.Load() < nTenants {
		t.Fatalf("wave 2 after eviction incomplete: got %d/%d replies", secondWaveReplies.Load(), nTenants)
	}

	gw.Shutdown()
	pool.CloseAll()
	mockILink.Close()

	time.Sleep(150 * time.Millisecond)
	runtime.GC()
	afterG := runtime.NumGoroutine()
	if delta := afterG - beforeG; delta > 4 {
		t.Fatalf("goroutine leak after Shutdown: before=%d after=%d delta=%d", beforeG, afterG, delta)
	}
}

func TestChannels_QR_CrossTenantIDOR_And_Sweep(t *testing.T) {
	key := vault.DeriveKey([]byte("ch-idor-test-master-secret-32b!!"), "vault")
	pool, err := store.NewPool(protocol.ServerModeServer, t.TempDir(), key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tnA, relA, _ := pool.Acquire("ws_alpha")
	defer relA()
	tnB, relB, _ := pool.Acquire("ws_beta")
	defer relB()

	gw := NewGateway(true)
	qrA := gw.StartQR(tnA.WorkspaceID, "feishu")

	// Cross-tenant GET status rejected
	if _, ok := gw.GetQRStatusForTenant(context.Background(), tnB, qrA.SessionID); ok {
		t.Fatal("IDOR: tenant B read tenant A QR session status")
	}
	// Cross-tenant scan/confirm rejected
	if _, err := gw.SimulateMock(tnB, "feishu", protocol.ChannelMockSimulateRequest{Action: "scan", SessionID: &qrA.SessionID}); err == nil {
		t.Fatal("IDOR: tenant B scanned tenant A QR session")
	}
	if _, err := gw.SimulateMock(tnB, "feishu", protocol.ChannelMockSimulateRequest{Action: "confirm", SessionID: &qrA.SessionID}); err == nil {
		t.Fatal("IDOR: tenant B confirmed tenant A QR session")
	}
	// Owner tenant succeeds
	if st, ok := gw.GetQRStatusForTenant(context.Background(), tnA, qrA.SessionID); !ok || st.Status != "pending" {
		t.Fatalf("owner tenant A status failed: ok=%v st=%+v", ok, st)
	}

	// Expired session swept automatically
	gw.mu.Lock()
	gw.sessions["qr_expired"] = &qrSession{SessionID: "qr_expired", WorkspaceID: tnA.WorkspaceID, Status: "pending", ExpiresAtMs: store.NowMs() - 1000}
	gw.sweepExpiredLocked(store.NowMs())
	_, stillThere := gw.sessions["qr_expired"]
	gw.mu.Unlock()
	if stillThere {
		t.Fatal("expected expired QR session swept")
	}
}

func BenchmarkChannels_GenerateQRDataURL(b *testing.B) {
	b.ReportAllocs()
	for i := 0; i < b.N; i++ {
		u := GenerateQRDataURL("https://liteapp.weixin.qq.com/q/7GiQu1")
		if !strings.HasPrefix(u, "data:image/png;base64,") {
			b.Fatal("unexpected QR output")
		}
	}
}
