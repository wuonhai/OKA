package channels

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestChannelsQRScanConfirmDisconnectAndMockCards(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ch-test-secret-32-bytes-minimum!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	gw := NewGateway(true)

	// 1. Toggle keeps all 3 channels
	on := true
	views, err := gw.Toggle(tn, "feishu", &on)
	if err != nil || len(views) != 3 {
		t.Fatalf("expected 3 channels preserved, got %+v err=%v", views, err)
	}

	// 2. QR start -> scan MUST NOT bind yet
	qr := gw.StartQR(tn.WorkspaceID, "feishu")
	scanRes, err := gw.SimulateMock(tn, "feishu", protocol.ChannelMockSimulateRequest{
		Action: "scan", SessionID: &qr.SessionID, DisplayName: strPtr("测试飞书用户"),
	})
	if err != nil || scanRes["status"] != "scanned" {
		t.Fatalf("scan failed: %+v err=%v", scanRes, err)
	}
	for _, v := range gw.List(tn) {
		if v.ID == "feishu" && v.Connected {
			t.Fatal("scan must NOT persist connected binding before confirm")
		}
	}

	// 3. confirm persists connected:true, status:"online", boundDisplayName, boundExternalId
	confRes, err := gw.SimulateMock(tn, "feishu", protocol.ChannelMockSimulateRequest{
		Action: "confirm", SessionID: &qr.SessionID, DisplayName: strPtr("测试飞书用户"),
	})
	if err != nil || confRes["status"] != "confirmed" {
		t.Fatalf("confirm failed: %+v err=%v", confRes, err)
	}
	var feishu protocol.ChannelView
	for _, v := range gw.List(tn) {
		if v.ID == "feishu" {
			feishu = v
		}
	}
	if !feishu.Connected || feishu.Status == nil || *feishu.Status != "online" {
		t.Fatalf("expected feishu online after confirm, got %+v", feishu)
	}
	if feishu.BoundDisplayName == nil || *feishu.BoundDisplayName != "测试飞书用户" {
		t.Fatalf("unexpected displayName: %+v", feishu.BoundDisplayName)
	}
	if feishu.BoundExternalID == nil || *feishu.BoundExternalID != "mock_feishu_"+qr.SessionID {
		t.Fatalf("unexpected externalId: %+v", feishu.BoundExternalID)
	}

	// 4. Insert pending decisions -> test Feishu card click & WeChat #A1 code approval
	_, err = tn.DB.Exec(
		`INSERT INTO decisions (decision_id, kind, status, title, body, options_json, created_at) VALUES (?, 'approval', 'pending', ?, ?, '[]', ?)`,
		"dec_fs_1", "飞书审批单", "是否同意发布？", store.NowMs(),
	)
	if err != nil {
		t.Fatal(err)
	}
	cardRes, err := gw.SimulateMock(tn, "feishu", protocol.ChannelMockSimulateRequest{Action: "get_feishu_card", DecisionID: strPtr("dec_fs_1")})
	if err != nil || cardRes["ok"] != true {
		t.Fatalf("get_feishu_card failed: %+v err=%v", cardRes, err)
	}
	clickRes, err := gw.SimulateMock(tn, "feishu", protocol.ChannelMockSimulateRequest{Action: "feishu_card_click", DecisionID: strPtr("dec_fs_1"), OptionID: strPtr("approve")})
	if err != nil || clickRes["card"].(map[string]any)["resolved"] != true {
		t.Fatalf("feishu_card_click failed: %+v err=%v", clickRes, err)
	}

	_, err = tn.DB.Exec(
		`INSERT INTO decisions (decision_id, kind, status, title, body, options_json, created_at) VALUES (?, 'approval', 'pending', ?, ?, '[]', ?)`,
		"dec_wx_1", "微信审批单", "是否同意转账？", store.NowMs(),
	)
	if err != nil {
		t.Fatal(err)
	}
	listRes, err := gw.SimulateMock(tn, "wechat", protocol.ChannelMockSimulateRequest{Action: "list_wechat_codes"})
	if err != nil || len(listRes["pendingCodes"].([]map[string]any)) != 1 {
		t.Fatalf("list_wechat_codes failed: %+v err=%v", listRes, err)
	}
	replyRes, err := gw.SimulateMock(tn, "wechat", protocol.ChannelMockSimulateRequest{Action: "wechat_text_reply", Text: strPtr("#A1 同意")})
	if err != nil || replyRes["status"] != "resolved" || len(replyRes["pendingCodes"].([]map[string]any)) != 0 {
		t.Fatalf("wechat_text_reply failed: %+v err=%v", replyRes, err)
	}

	// 5. Disconnect clears persisted binding & sets connected=false, enabled=false
	afterDisc, err := gw.Disconnect(tn, "feishu")
	if err != nil {
		t.Fatal(err)
	}
	for _, v := range afterDisc {
		if v.ID == "feishu" && (v.Connected || v.Enabled || (v.Status != nil && *v.Status != "disconnected")) {
			t.Fatalf("expected feishu disconnected, got %+v", v)
		}
	}
}

func TestRealQRPNGConfigAPIAndWechatILinkMockServer(t *testing.T) {
	// 1. Real ISO-18004 PNG data URL
	qrImg := GenerateQRDataURL("https://example.com/bind")
	if !strings.HasPrefix(qrImg, "data:image/png;base64,iVBORw0KGgo") {
		t.Fatalf("expected real PNG data URL, got prefix %q", qrImg[:min(40, len(qrImg))])
	}

	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ilink-test-secret-32-bytes-ok!!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	gw := NewGateway(false)
	defer gw.Shutdown()

	// 2. Config API stores secret in Vault and NEVER echoes plaintext
	secret := "fs_secret_never_echo"
	appID := "cli_test_app"
	liveMode := "live"
	_, err = gw.PutConfig(tn, "feishu", UpdateChannelConfigRequest{Mode: &liveMode, AppID: &appID, AppSecret: &secret})
	if err != nil {
		t.Fatal(err)
	}
	cv, err := gw.GetConfig(tn, "feishu")
	if err != nil || !cv.HasAppSecret || cv.AppID != appID || cv.Mode != "live" {
		t.Fatalf("unexpected feishu config view: %+v err=%v", cv, err)
	}

	// 3. WeChat iLink live QR state machine against mock HTTP server
	var pollCount atomic.Int32
	var gotSent atomic.Bool
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"qrcode":             "tok_qr_123",
				"qrcode_img_content": "https://ilink.test/qr/tok_qr_123",
			})
		case "/ilink/bot/get_qrcode_status":
			n := pollCount.Add(1)
			if n == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "wait"})
			} else if n == 2 {
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "scaned"})
			} else {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"status":        "confirmed",
					"bot_token":     "bot_tok_xyz",
					"ilink_bot_id":  "bot_001",
					"ilink_user_id": "wx_user_001",
				})
			}
		case "/ilink/bot/getupdates":
			if r.Header.Get("AuthorizationType") != "ilink_bot_token" || !strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			if !gotSent.Load() {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"get_updates_buf": "cur_1",
					"msgs": []map[string]any{{
						"from_user_id":  "wx_user_001",
						"context_token": "ctx_1",
						"item_list":     []map[string]any{{"type": 1, "text_item": map[string]any{"text": "hi bot"}}},
					}},
				})
				return
			}
			time.Sleep(100 * time.Millisecond)
			_ = json.NewEncoder(w).Encode(map[string]any{"get_updates_buf": "cur_1", "msgs": []any{}})
		case "/ilink/bot/sendmessage":
			gotSent.Store(true)
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	gw.HTTPClient = ts.Client()
	gw.AcquireTenant = pool.Acquire
	gw.WaitInbound = func(_ context.Context, _ *store.Tenant, _, provider, text string) (InboundChatResult, error) {
		return InboundChatResult{MessageID: "m1", TaskID: "t1", ReplyText: "echo:" + provider + ":" + text}, nil
	}
	baseURL := ts.URL
	_, err = gw.PutConfig(tn, "wechat", UpdateChannelConfigRequest{Mode: &liveMode, ILinkBaseURL: &baseURL})
	if err != nil {
		t.Fatal(err)
	}
	qrResp, err := gw.StartQRForTenant(context.Background(), tn, "acc_1", "wechat")
	if err != nil || qrResp.Mode != "live" || qrResp.QrImageDataURL == nil || !strings.HasPrefix(*qrResp.QrImageDataURL, "data:image/png;base64,") {
		t.Fatalf("iLink StartQR failed: %+v err=%v", qrResp, err)
	}
	s1, ok := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID)
	if !ok || s1.Status != "pending" {
		t.Fatalf("expected wait->pending, got %+v", s1)
	}
	s2, _ := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID)
	if s2.Status != "scanned" {
		t.Fatalf("expected scaned->scanned, got %+v", s2)
	}
	s3, _ := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID)
	if s3.Status != "confirmed" || s3.BoundDisplayName == nil || *s3.BoundDisplayName != "wx_user_001" {
		t.Fatalf("expected confirmed wx_user_001, got %+v", s3)
	}
	// Verify bot_token vaulted and worker polled + replied
	var v vault.SQLiteVault
	if pt, found, _ := v.Get(tn.DB, tn.Cipher, VaultWechatILinkToken); !found || string(pt) != "bot_tok_xyz" {
		t.Fatalf("expected vaulted bot_token, found=%v", found)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) && !gotSent.Load() {
		time.Sleep(20 * time.Millisecond)
	}
	if !gotSent.Load() {
		t.Fatal("expected iLink worker to call /ilink/bot/sendmessage")
	}
	// Disconnect removes vault token
	if _, err := gw.Disconnect(tn, "wechat"); err != nil {
		t.Fatal(err)
	}
	if _, found, _ := v.Get(tn.DB, tn.Cipher, VaultWechatILinkToken); found {
		t.Fatal("expected Disconnect to remove VaultWechatILinkToken")
	}
}
