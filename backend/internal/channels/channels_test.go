package channels

import (
	"bytes"
	"context"
	"crypto/aes"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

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

	// 1. Toggle keeps both remote IM channels (no pseudo "web" channel)
	on := true
	views, err := gw.Toggle(tn, "feishu", &on)
	if err != nil || len(views) != 2 {
		t.Fatalf("expected 2 remote channels (feishu, wechat), got %+v err=%v", views, err)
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

func TestWechatILinkClientIDChunkingAndEchoFilter(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ilink-cid-secret-32-bytes-ok!!!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	gw := NewGateway(false)
	defer gw.Shutdown()

	type sentMsg struct {
		FromUserID string
		ClientID   string
		Text       string
	}
	var (
		mu          sync.Mutex
		sent        []sentMsg
		updatesSent atomic.Int32
		inboundCnt  atomic.Int32
		assignedURL string
	)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			_ = json.NewEncoder(w).Encode(map[string]any{"qrcode": "qr_cid", "qrcode_img_content": "https://ilink.test/cid"})
		case "/ilink/bot/get_qrcode_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "confirmed",
				"bot_token":     "tok_cid_test",
				"ilink_bot_id":  "bot_cid",
				"ilink_user_id": "wx_cid_user",
				"baseurl":       assignedURL,
			})
		case "/ilink/bot/getupdates":
			n := updatesSent.Add(1)
			switch n {
			case 1:
				// Include 1 bot echo (message_type=2) that MUST be ignored + 3 real user messages (message_type=1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ret":             0,
					"get_updates_buf": "c1",
					"msgs": []map[string]any{
						{"message_type": 2, "from_user_id": "bot", "context_token": "e0", "item_list": []map[string]any{{"type": 1, "text_item": map[string]any{"text": "echo self"}}}},
						{"message_type": 1, "from_user_id": "u1", "context_token": "t1", "item_list": []map[string]any{{"type": 1, "text_item": map[string]any{"text": "msg1"}}}},
						{"message_type": 1, "from_user_id": "u1", "context_token": "t2", "item_list": []map[string]any{{"type": 1, "text_item": map[string]any{"text": "msg2"}}}},
						{"message_type": 1, "from_user_id": "u1", "context_token": "t3", "item_list": []map[string]any{{"type": 1, "text_item": map[string]any{"text": "msg3"}}}},
					},
				})
				return
			default:
				select {
				case <-time.After(80 * time.Millisecond):
				case <-r.Context().Done():
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "get_updates_buf": "c1", "msgs": []any{}})
			}
		case "/ilink/bot/sendmessage":
			var req struct {
				Msg struct {
					FromUserID string `json:"from_user_id"`
					ClientID   string `json:"client_id"`
					ItemList   []struct {
						TextItem struct {
							Text string `json:"text"`
						} `json:"text_item"`
					} `json:"item_list"`
				} `json:"msg"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			txt := ""
			if len(req.Msg.ItemList) > 0 {
				txt = req.Msg.ItemList[0].TextItem.Text
			}
			mu.Lock()
			sent = append(sent, sentMsg{FromUserID: req.Msg.FromUserID, ClientID: req.Msg.ClientID, Text: txt})
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "errcode": 0, "errmsg": ""})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()
	assignedURL = ts.URL

	gw.HTTPClient = ts.Client()
	gw.AcquireTenant = pool.Acquire
	gw.WaitInbound = func(_ context.Context, _ *store.Tenant, _, _, text string) (InboundChatResult, error) {
		n := inboundCnt.Add(1)
		if text == "msg3" {
			longMD := "# 标题\n**加粗** `code`\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n```go\nfmt.Println(1)\n```\n\n" +
				strings.Repeat("这是一段用于测试微信长消息分段的中文内容。\n\n", 140)
			return InboundChatResult{ReplyText: longMD}, nil
		}
		return InboundChatResult{ReplyText: strings.Repeat(text, 1) + "-" + string(rune('0'+n))}, nil
	}

	live := "live"
	base := ts.URL
	if _, err := gw.PutConfig(tn, "wechat", UpdateChannelConfigRequest{Mode: &live, ILinkBaseURL: &base}); err != nil {
		t.Fatal(err)
	}
	qrResp, err := gw.StartQRForTenant(context.Background(), tn, "acc_1", "wechat")
	if err != nil {
		t.Fatal(err)
	}
	st, ok := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID)
	if !ok || st.Status != "confirmed" {
		t.Fatalf("expected confirmed, got %+v ok=%v", st, ok)
	}
	// Assigned baseurl persisted in channel_configs["wechat"]
	cfgs := loadChannelConfigs(tn)
	if cfgs["wechat"].ILinkBaseURL != assignedURL {
		t.Fatalf("expected persisted ILinkBaseURL=%s, got %q", assignedURL, cfgs["wechat"].ILinkBaseURL)
	}

	// Wait for 3 inbound messages (msg1 -> 1 chunk, msg2 -> 1 chunk, msg3 -> >= 2 chunks)
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(sent)
		mu.Unlock()
		if n >= 4 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	gw.Shutdown()

	if inboundCnt.Load() != 3 {
		t.Fatalf("expected exactly 3 inbound calls (echo message_type=2 filtered), got %d", inboundCnt.Load())
	}
	mu.Lock()
	defer mu.Unlock()
	if len(sent) < 4 {
		t.Fatalf("expected >= 4 sendmessage calls (2 short + >=2 chunked long), got %d", len(sent))
	}
	seenIDs := map[string]bool{}
	for i, m := range sent {
		if m.FromUserID != "" {
			t.Fatalf("sent[%d] expected empty from_user_id, got %q", i, m.FromUserID)
		}
		if !strings.HasPrefix(m.ClientID, "oka-") || len(m.ClientID) < 10 {
			t.Fatalf("sent[%d] invalid client_id=%q", i, m.ClientID)
		}
		if seenIDs[m.ClientID] {
			t.Fatalf("duplicate client_id=%q at sent[%d]", m.ClientID, i)
		}
		seenIDs[m.ClientID] = true
		if rc := utf8.RuneCountInString(m.Text); rc == 0 || rc > maxWechatChunkRunes {
			t.Fatalf("sent[%d] unexpected chunk rune length %d", i, rc)
		}
	}
	// First chunk of msg3 must preserve native GFM Markdown syntax intact.
	if !strings.Contains(sent[2].Text, "**加粗**") || !strings.Contains(sent[2].Text, "```go") || !strings.Contains(sent[2].Text, "| --- | --- |") {
		t.Fatalf("expected native GFM Markdown preserved in WeChat outbound, got: %q", sent[2].Text[:min(200, len(sent[2].Text))])
	}
}

func TestWechatPreservesGFMMarkdownTablesAndSafeChunking(t *testing.T) {
	src := "# 财报摘要\r\n\r\n\r\n\r\n**关键指标** 见下表：\n\n" +
		"| 指标 | 数值 |\n| --- | --- |\n| 营收 | 100万 |\n| 利润 | 20万 |\n\n" +
		"```python\nprint('hello')\nprint('world')\n```\n\n" +
		strings.Repeat("这是一段补充说明文字用于触发多段切分。\n\n", 10)
	formatted := formatWechatMarkdown(src)
	if strings.Contains(formatted, "\r") || strings.Contains(formatted, "\n\n\n") {
		t.Fatalf("expected normalized newlines without 3+ blank lines, got %q", formatted)
	}
	if !strings.Contains(formatted, "**关键指标**") || !strings.Contains(formatted, "| 指标 | 数值 |\n| --- | --- |") || !strings.Contains(formatted, "```python") {
		t.Fatalf("formatWechatMarkdown stripped native GFM syntax: %q", formatted)
	}

	// Small maxRunes forces splitting BETWEEN atomic blocks, NEVER inside the table or code fence!
	chunks := splitWechatChunks(formatted, 120)
	if len(chunks) < 3 {
		t.Fatalf("expected multiple chunks, got %d: %+v", len(chunks), chunks)
	}
	tableWhole := false
	codeWhole := false
	for _, ch := range chunks {
		if strings.Contains(ch, "| 指标 | 数值 |") {
			if !strings.Contains(ch, "| --- | --- |") || !strings.Contains(ch, "| 利润 | 20万 |") {
				t.Fatalf("table was split mid-block in chunk: %q", ch)
			}
			tableWhole = true
		}
		if strings.Contains(ch, "```python") {
			if strings.Count(ch, "```") != 2 || !strings.Contains(ch, "print('world')") {
				t.Fatalf("fenced code block was split mid-block in chunk: %q", ch)
			}
			codeWhole = true
		}
	}
	if !tableWhole || !codeWhole {
		t.Fatalf("expected intact table (%v) and code block (%v) in chunks: %+v", tableWhole, codeWhole, chunks)
	}

	// Verify NotifyWechatDecision renders clean numbered Markdown for both 3-option and 2-option cards.
	var (
		nmu   sync.Mutex
		cards []string
	)
	wxSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Msg struct {
				ItemList []struct {
					TextItem struct {
						Text string `json:"text"`
					} `json:"text_item"`
				} `json:"item_list"`
			} `json:"msg"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if len(req.Msg.ItemList) > 0 {
			nmu.Lock()
			cards = append(cards, req.Msg.ItemList[0].TextItem.Text)
			nmu.Unlock()
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
	}))
	defer wxSrv.Close()

	gw := NewGateway(false)
	gw.HTTPClient = wxSrv.Client()
	gw.wechatLastPeer["ws1"] = wechatPeer{BaseURL: wxSrv.URL, BotToken: "tok", ToUserID: "u1", ContextToken: "ctx"}
	gw.NotifyWechatDecision("ws1", protocol.DecisionCard{
		Title: "请求修改文件",
		Body:  "修改文件「report.xlsx」",
		Options: []protocol.DecisionOption{
			{ID: "approve_session", Label: "本次对话允许（推荐）", Tone: "primary"},
			{ID: "approve", Label: "仅本次允许"},
			{ID: "reject", Label: "拒绝", Tone: "danger"},
		},
	})
	gw.NotifyWechatDecision("ws1", protocol.DecisionCard{
		Title: "请求执行高风险操作",
		Body:  "执行可能删除或覆盖数据的系统操作",
		Options: []protocol.DecisionOption{
			{ID: "approve", Label: "仅本次允许", Tone: "primary"},
			{ID: "reject", Label: "拒绝", Tone: "danger"},
		},
	})
	nmu.Lock()
	defer nmu.Unlock()
	if len(cards) != 2 {
		t.Fatalf("expected 2 decision cards sent, got %d", len(cards))
	}
	if !strings.Contains(cards[0], "**需要您的确认：请求修改文件**") ||
		!strings.Contains(cards[0], "1. **本次对话允许**（推荐）") ||
		!strings.Contains(cards[0], "2. 仅本次允许") ||
		!strings.Contains(cards[0], "3. 拒绝") ||
		strings.Contains(cards[0], "参数摘要") {
		t.Fatalf("unexpected 3-option WeChat card: %q", cards[0])
	}
	if !strings.Contains(cards[1], "1. 仅本次允许") || !strings.Contains(cards[1], "2. 拒绝") || strings.Contains(cards[1], "3.") {
		t.Fatalf("unexpected 2-option WeChat card: %q", cards[1])
	}
}

func encryptAES128ECBForTest(plain, key []byte) []byte {
	pad := aes.BlockSize - (len(plain) % aes.BlockSize)
	padded := append(append([]byte{}, plain...), bytes.Repeat([]byte{byte(pad)}, pad)...)
	blk, _ := aes.NewCipher(key)
	out := make([]byte, len(padded))
	for off := 0; off < len(padded); off += aes.BlockSize {
		blk.Encrypt(out[off:off+aes.BlockSize], padded[off:off+aes.BlockSize])
	}
	return out
}

func TestWechatILinkVoiceRefMediaAndTyping(t *testing.T) {
	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ilink-voice-secret-32-bytes-ok!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	gw := NewGateway(false)
	defer gw.Shutdown()

	aesKey := []byte("0123456789abcdef") // 16 bytes AES-128 key
	filePlain := []byte("item,amount\nApple,42\n")
	fileCipher := encryptAES128ECBForTest(filePlain, aesKey)
	aesKeyB64 := base64.StdEncoding.EncodeToString(aesKey)

	var (
		mu             sync.Mutex
		updatesCnt     atomic.Int32
		getConfigCnt   atomic.Int32
		typingStatuses []int
		sentTexts      []string
		gotTexts       []string
		gotAtts        []protocol.ChatAttachmentRef
	)

	cdnSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/download" && r.URL.Query().Get("encrypted_query_param") == "enc_csv_1" {
			_, _ = w.Write(fileCipher)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer cdnSrv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/getupdates":
			if updatesCnt.Add(1) == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ret":             0,
					"get_updates_buf": "v1",
					"msgs": []map[string]any{
						// 1. Voice with native Tencent STT text
						{
							"message_type":  1,
							"from_user_id":  "u_wx",
							"context_token": "ctx_1",
							"item_list": []map[string]any{
								{"type": 3, "voice_item": map[string]any{"playtime": 3200, "text": "查一下今天的待办"}},
							},
						},
						// 2. Voice with empty STT text -> friendly fallback reply (never dropped!)
						{
							"message_type":  1,
							"from_user_id":  "u_wx",
							"context_token": "ctx_2",
							"item_list": []map[string]any{
								{"type": 3, "voice_item": map[string]any{"playtime": 4600, "text": ""}},
							},
						},
						// 3. Text with ref_msg
						{
							"message_type":  1,
							"from_user_id":  "u_wx",
							"context_token": "ctx_3",
							"item_list": []map[string]any{
								{
									"type":      1,
									"text_item": map[string]any{"text": "帮我补充细节"},
									"ref_msg": map[string]any{
										"title":        "原消息标题",
										"message_item": map[string]any{"type": 1, "text_item": map[string]any{"text": "上季度报表"}},
									},
								},
							},
						},
						// 4. Encrypted file_item downloaded from mock CDN & decrypted
						{
							"message_type":  1,
							"from_user_id":  "u_wx",
							"context_token": "ctx_4",
							"item_list": []map[string]any{
								{
									"type": 4,
									"file_item": map[string]any{
										"file_name": "sales.csv",
										"media": map[string]any{
											"encrypt_query_param": "enc_csv_1",
											"aes_key":             aesKeyB64,
										},
									},
								},
							},
						},
					},
				})
				return
			}
			select {
			case <-time.After(80 * time.Millisecond):
			case <-r.Context().Done():
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "msgs": []any{}})
		case "/ilink/bot/getconfig":
			getConfigCnt.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "typing_ticket": "tkt_cached_20h"})
		case "/ilink/bot/sendtyping":
			var req struct {
				Status int `json:"status"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			typingStatuses = append(typingStatuses, req.Status)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
		case "/ilink/bot/sendmessage":
			var req struct {
				Msg struct {
					ItemList []struct {
						TextItem struct {
							Text string `json:"text"`
						} `json:"text_item"`
					} `json:"item_list"`
				} `json:"msg"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			if len(req.Msg.ItemList) > 0 {
				sentTexts = append(sentTexts, req.Msg.ItemList[0].TextItem.Text)
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	gw.HTTPClient = apiSrv.Client()
	gw.ILinkCDNBaseURL = cdnSrv.URL
	gw.AcquireTenant = pool.Acquire
	gw.WaitInboundWithAttachments = func(_ context.Context, _ *store.Tenant, _, _, text string, atts []protocol.ChatAttachmentRef) (InboundChatResult, error) {
		mu.Lock()
		gotTexts = append(gotTexts, text)
		gotAtts = append(gotAtts, atts...)
		mu.Unlock()
		return InboundChatResult{ReplyText: "ack:" + text}, nil
	}

	gw.startWechatWorker(tn.WorkspaceID, "acc_1", apiSrv.URL, "tok_voice_test")

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(sentTexts)
		mu.Unlock()
		if n >= 4 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	gw.Shutdown()

	mu.Lock()
	defer mu.Unlock()
	if len(gotTexts) != 3 {
		t.Fatalf("expected 3 inbound turns (voice STT, ref_msg text, file), got %d: %+v", len(gotTexts), gotTexts)
	}
	var sawVoice, sawRef, sawFile bool
	for _, gt := range gotTexts {
		if gt == "查一下今天的待办" {
			sawVoice = true
		} else if strings.Contains(gt, "[引用: 原消息标题 — 上季度报表]") && strings.Contains(gt, "帮我补充细节") {
			sawRef = true
		} else if strings.Contains(gt, "sales.csv") {
			sawFile = true
		}
	}
	if !sawVoice || !sawRef || !sawFile {
		t.Fatalf("missing expected async inbound turns (voice=%v ref=%v file=%v): %+v", sawVoice, sawRef, sawFile, gotTexts)
	}
	if len(gotAtts) != 1 || gotAtts[0].Name != "sales.csv" || gotAtts[0].Size != uint64(len(filePlain)) {
		t.Fatalf("expected decrypted sales.csv attachment ref, got %+v", gotAtts)
	}
	diskBytes, rerr := os.ReadFile(filepath.Join(tn.UploadsDir, gotAtts[0].ID))
	if rerr != nil || !bytes.Equal(diskBytes, filePlain) {
		t.Fatalf("decrypted upload bytes mismatch: got=%q err=%v", string(diskBytes), rerr)
	}
	sawNoSTT := false
	for _, s := range sentTexts {
		if strings.Contains(s, "5 秒语音") && strings.Contains(s, "暂未返回语音转文字结果") {
			sawNoSTT = true
		}
	}
	if len(sentTexts) != 4 || !sawNoSTT {
		t.Fatalf("expected friendly voice_no_stt fallback reply among 4 sent messages, got %+v", sentTexts)
	}
	if getConfigCnt.Load() != 1 {
		t.Fatalf("expected typing_ticket cached (getconfig called once), got %d", getConfigCnt.Load())
	}
	ones, twos := 0, 0
	for _, st := range typingStatuses {
		if st == 1 {
			ones++
		} else if st == 2 {
			twos++
		}
	}
	if ones < 3 || twos < 3 {
		t.Fatalf("expected sendtyping 1 and 2 for each of 3 async turns, got %+v", typingStatuses)
	}
}

func TestWechatLongTaskKeepaliveAndPush(t *testing.T) {
	prevInterval := wechatTypingKeepaliveInterval
	wechatTypingKeepaliveInterval = 30 * time.Millisecond
	defer func() { wechatTypingKeepaliveInterval = prevInterval }()

	pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ilink-keepalive-32-bytes-ok!!!!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	gw := NewGateway(false)
	defer gw.Shutdown()

	var (
		mu             sync.Mutex
		typingStatuses []int
		sentTexts      []string
		updatesSent    atomic.Int32
	)
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			_ = json.NewEncoder(w).Encode(map[string]any{"qrcode": "qr_ka", "qrcode_img_content": "https://ilink.test/ka"})
		case "/ilink/bot/get_qrcode_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "confirmed",
				"bot_token":     "tok_ka_test",
				"ilink_bot_id":  "bot_ka",
				"ilink_user_id": "wx_ka_user",
			})
		case "/ilink/bot/getconfig":
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "typing_ticket": "tt_ka_1"})
		case "/ilink/bot/sendtyping":
			var req struct {
				Status int `json:"status"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			mu.Lock()
			typingStatuses = append(typingStatuses, req.Status)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
		case "/ilink/bot/getupdates":
			if updatesSent.Add(1) == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ret":             0,
					"get_updates_buf": "c1",
					"msgs": []map[string]any{{
						"message_type":  1,
						"from_user_id":  "wx_ka_user",
						"context_token": "ctx_ka_1",
						"item_list":     []map[string]any{{"type": 1, "text_item": map[string]any{"text": "long task"}}},
					}},
				})
				return
			}
			select {
			case <-time.After(80 * time.Millisecond):
			case <-r.Context().Done():
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "get_updates_buf": "c1", "msgs": []any{}})
		case "/ilink/bot/sendmessage":
			var req struct {
				Msg struct {
					ItemList []struct {
						TextItem struct {
							Text string `json:"text"`
						} `json:"text_item"`
					} `json:"item_list"`
				} `json:"msg"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			if len(req.Msg.ItemList) > 0 {
				mu.Lock()
				sentTexts = append(sentTexts, req.Msg.ItemList[0].TextItem.Text)
				mu.Unlock()
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer ts.Close()

	gw.HTTPClient = ts.Client()
	gw.AcquireTenant = pool.Acquire
	gw.WaitInboundWithAttachments = func(_ context.Context, _ *store.Tenant, _, _, _ string, _ []protocol.ChatAttachmentRef) (InboundChatResult, error) {
		time.Sleep(130 * time.Millisecond)
		return InboundChatResult{ReplyText: "initial reply"}, nil
	}

	live := "live"
	base := ts.URL
	if _, err := gw.PutConfig(tn, "wechat", UpdateChannelConfigRequest{Mode: &live, ILinkBaseURL: &base}); err != nil {
		t.Fatal(err)
	}
	qrResp, err := gw.StartQRForTenant(context.Background(), tn, "acc_1", "wechat")
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID); !ok {
		t.Fatal("failed to confirm QR")
	}

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(sentTexts)
		mu.Unlock()
		if n >= 1 {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	gw.PushWechatText(tn.WorkspaceID, "delayed push reply")
	gw.Shutdown()

	mu.Lock()
	defer mu.Unlock()
	ones := 0
	for _, st := range typingStatuses {
		if st == 1 {
			ones++
		}
	}
	if ones < 3 {
		t.Fatalf("expected >= 3 typing status=1 keepalive refreshes during 130ms task, got %+v", typingStatuses)
	}
	if len(typingStatuses) == 0 || typingStatuses[len(typingStatuses)-1] != 2 {
		t.Fatalf("expected final typing status=2 after keepalive stops, got %+v", typingStatuses)
	}
	if len(sentTexts) != 2 || sentTexts[0] != "initial reply" || sentTexts[1] != "delayed push reply" {
		t.Fatalf("unexpected sentTexts: %+v", sentTexts)
	}
}

func TestWechatTwoStageAckOrderingAndFastReplySuppression(t *testing.T) {
	runScenario := func(name string, ackDelay, mainDelay time.Duration, wantMsgs []string) {
		t.Run(name, func(t *testing.T) {
			pool, err := store.NewPool(protocol.ServerModeLocal, t.TempDir(), vault.DeriveKey([]byte("ilink-twostage-32-bytes-ok!!!!!!"), "vault"), nil, nil, protocol.ModelRoutingConfig{})
			if err != nil {
				t.Fatal(err)
			}
			defer pool.CloseAll()
			tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
			gw := NewGateway(false)
			defer gw.Shutdown()

			var (
				mu        sync.Mutex
				sentTexts []string
				updates   atomic.Int32
			)
			ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/ilink/bot/get_bot_qrcode":
					_ = json.NewEncoder(w).Encode(map[string]any{"qrcode": "qr_2s", "qrcode_img_content": "https://ilink.test/2s"})
				case "/ilink/bot/get_qrcode_status":
					_ = json.NewEncoder(w).Encode(map[string]any{"status": "confirmed", "bot_token": "tok_2s", "ilink_bot_id": "bot_2s", "ilink_user_id": "u_2s"})
				case "/ilink/bot/getupdates":
					if updates.Add(1) == 1 {
						_ = json.NewEncoder(w).Encode(map[string]any{
							"ret":             0,
							"get_updates_buf": "c1",
							"msgs": []map[string]any{{
								"message_type":  1,
								"from_user_id":  "u_2s",
								"context_token": "ctx_2s",
								"item_list":     []map[string]any{{"type": 1, "text_item": map[string]any{"text": "请帮我查一下财报"}}},
							}},
						})
						return
					}
					select {
					case <-time.After(80 * time.Millisecond):
					case <-r.Context().Done():
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0, "get_updates_buf": "c1", "msgs": []any{}})
				case "/ilink/bot/sendmessage":
					var req struct {
						Msg struct {
							ItemList []struct {
								TextItem struct {
									Text string `json:"text"`
								} `json:"text_item"`
							} `json:"item_list"`
						} `json:"msg"`
					}
					_ = json.NewDecoder(r.Body).Decode(&req)
					if len(req.Msg.ItemList) > 0 {
						mu.Lock()
						sentTexts = append(sentTexts, req.Msg.ItemList[0].TextItem.Text)
						mu.Unlock()
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"ret": 0})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer ts.Close()

			gw.HTTPClient = ts.Client()
			gw.AcquireTenant = pool.Acquire
			gw.BuildChannelAck = func(ctx context.Context, _ *store.Tenant, _ string, _ []protocol.ChatAttachmentRef) string {
				select {
				case <-time.After(ackDelay):
					return "收到，我这就帮你查一下～"
				case <-ctx.Done():
					return ""
				}
			}
			gw.WaitInboundWithAttachments = func(_ context.Context, _ *store.Tenant, _, _, _ string, _ []protocol.ChatAttachmentRef) (InboundChatResult, error) {
				time.Sleep(mainDelay)
				return InboundChatResult{ReplyText: "最终财报摘要正文"}, nil
			}

			live := "live"
			base := ts.URL
			if _, err := gw.PutConfig(tn, "wechat", UpdateChannelConfigRequest{Mode: &live, ILinkBaseURL: &base}); err != nil {
				t.Fatal(err)
			}
			qrResp, err := gw.StartQRForTenant(context.Background(), tn, "acc_1", "wechat")
			if err != nil {
				t.Fatal(err)
			}
			if _, ok := gw.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID); !ok {
				t.Fatal("failed to confirm QR")
			}

			deadline := time.Now().Add(3 * time.Second)
			for time.Now().Before(deadline) {
				mu.Lock()
				n := len(sentTexts)
				mu.Unlock()
				if n >= len(wantMsgs) {
					break
				}
				time.Sleep(15 * time.Millisecond)
			}
			// Give any buggy late ack a chance to appear before shutting down.
			time.Sleep(ackDelay + 80*time.Millisecond)
			gw.Shutdown()

			mu.Lock()
			defer mu.Unlock()
			if len(sentTexts) != len(wantMsgs) {
				t.Fatalf("expected %d messages %+v, got %d: %+v", len(wantMsgs), wantMsgs, len(sentTexts), sentTexts)
			}
			for i, want := range wantMsgs {
				if sentTexts[i] != want {
					t.Fatalf("msg[%d] expected %q, got %q", i, want, sentTexts[i])
				}
			}
		})
	}

	runScenario("slow_main_strict_order", 15*time.Millisecond, 250*time.Millisecond, []string{"收到，我这就帮你查一下～", "最终财报摘要正文"})
	runScenario("fast_main_suppresses_ack", 120*time.Millisecond, 5*time.Millisecond, []string{"最终财报摘要正文"})
}
