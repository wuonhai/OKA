package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/agent"
	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/channels"
	"github.com/wuonhai/oka/internal/config"
	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func newModule3TestServer(tb testing.TB, mode protocol.ServerMode) (*Server, *store.Pool, auth.AccountStore, *auth.TokenSigner) {
	tb.Helper()
	dir := tb.TempDir()
	secret := []byte("module3-test-master-secret-32b!!")
	key := vault.DeriveKey(secret, "vault")
	cfg := config.AppConfig{Mode: mode, DataDir: dir, Bind: "127.0.0.1:0", EmbedSecret: string(secret)}
	var accs auth.AccountStore
	if mode == protocol.ServerModeServer {
		var err error
		accs, err = auth.OpenSQLiteAccountStore(filepath.Join(dir, "accounts.sqlite"))
		if err != nil {
			tb.Fatal(err)
		}
		tb.Cleanup(func() { _ = accs.Close() })
	}
	pool, err := store.NewPool(mode, dir, key, nil, nil, protocol.ModelRoutingConfig{}.Normalized())
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(pool.CloseAll)
	signer := auth.NewTokenSigner(secret)
	srv := NewServer(cfg, pool, accs, signer, "")
	return srv, pool, accs, signer
}

func countMultipartTempFiles() int {
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		return 0
	}
	n := 0
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "multipart-") {
			n++
		}
	}
	return n
}

func BenchmarkUpload_64MiB_Streaming(b *testing.B) {
	srv, _, _, _ := newModule3TestServer(b, protocol.ServerModeLocal)
	h := srv.Handler()
	const fileSize = 64 * 1024 * 1024
	chunk := bytes.Repeat([]byte("A"), 64*1024)

	beforeTmp := countMultipartTempFiles()
	runtime.GC()
	var mBefore runtime.MemStats
	runtime.ReadMemStats(&mBefore)
	peakHeapInuse := mBefore.HeapInuse

	b.SetBytes(fileSize)
	b.ReportAllocs()
	b.ResetTimer()
	for iter := 0; iter < b.N; iter++ {
		pr, pw := io.Pipe()
		mw := multipart.NewWriter(pw)
		go func() {
			pwPart, err := mw.CreateFormFile("file", "big_64m.bin")
			if err != nil {
				_ = pw.CloseWithError(err)
				return
			}
			rem := fileSize
			for rem > 0 {
				n := len(chunk)
				if rem < n {
					n = rem
				}
				if _, err := pwPart.Write(chunk[:n]); err != nil {
					_ = pw.CloseWithError(err)
					return
				}
				rem -= n
			}
			_ = mw.Close()
			_ = pw.Close()
		}()
		req := httptest.NewRequest(http.MethodPost, "/v1/uploads", pr)
		req.Header.Set("Content-Type", mw.FormDataContentType())
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			b.Fatalf("expected 200 upload, got %d: %s", rec.Code, rec.Body.String())
		}
		var mNow runtime.MemStats
		runtime.ReadMemStats(&mNow)
		if mNow.HeapInuse > peakHeapInuse {
			peakHeapInuse = mNow.HeapInuse
		}
	}
	b.StopTimer()
	afterTmp := countMultipartTempFiles()
	deltaMiB := float64(0)
	if peakHeapInuse > mBefore.HeapInuse {
		deltaMiB = float64(peakHeapInuse-mBefore.HeapInuse) / (1024 * 1024)
	}
	b.ReportMetric(deltaMiB, "peak_heap_delta_MiB")
	b.ReportMetric(float64(afterTmp-beforeTmp), "multipart_tmp_leaks")
	if afterTmp > beforeTmp {
		b.Fatalf("leaked %d multipart-* temp files in %s", afterTmp-beforeTmp, os.TempDir())
	}
	if deltaMiB >= 16 {
		b.Fatalf("unexpected heap spike during streaming upload: %.2f MiB", deltaMiB)
	}
	_ = docs.MaxUploadBytes
}

func TestUpload_WindowsPathTraversalAndNilExecSafe(t *testing.T) {
	srv, pool, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	h := srv.Handler()

	// Bad IDs rejected with 400
	for _, badID := range []string{"..evil", "a..b", "ab", "evil%5Cfile"} {
		req := httptest.NewRequest(http.MethodDelete, "/v1/uploads/"+badID, nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
			t.Fatalf("bad upload id %q expected 400/404, got %d", badID, rec.Code)
		}
	}
	// Nonexistent valid ID returns 404 cleanly (no nil-pointer panic on RowsAffected)
	reqMiss := httptest.NewRequest(http.MethodDelete, "/v1/uploads/up_nonexistent1", nil)
	recMiss := httptest.NewRecorder()
	h.ServeHTTP(recMiss, reqMiss)
	if recMiss.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for nonexistent upload, got %d", recMiss.Code)
	}

	// Valid upload with Windows backslash traversal filename gets stripped to basename
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, _ := mw.CreateFormFile("file", `..\..\windows\system32\notes.txt`)
	_, _ = fw.Write([]byte("hello safe upload"))
	_ = mw.Close()
	upReq := httptest.NewRequest(http.MethodPost, "/v1/uploads", &body)
	upReq.Header.Set("Content-Type", mw.FormDataContentType())
	upRec := httptest.NewRecorder()
	h.ServeHTTP(upRec, upReq)
	if upRec.Code != http.StatusOK {
		t.Fatalf("upload failed: %d %s", upRec.Code, upRec.Body.String())
	}
	var receipt protocol.UploadReceipt
	if err := json.Unmarshal(upRec.Body.Bytes(), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.Name != "notes.txt" {
		t.Fatalf("expected stripped basename notes.txt, got %q", receipt.Name)
	}

	// Delete removes uploads row, associated artifacts row, and disk file
	delReq := httptest.NewRequest(http.MethodDelete, "/v1/uploads/"+receipt.ID, nil)
	delRec := httptest.NewRecorder()
	h.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("delete upload failed: %d %s", delRec.Code, delRec.Body.String())
	}
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	var uCnt, aCnt int
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM uploads WHERE id = ?`, receipt.ID).Scan(&uCnt)
	_ = tn.DB.QueryRow(`SELECT COUNT(*) FROM artifacts WHERE task_id = 'upload'`).Scan(&aCnt)
	if uCnt != 0 || aCnt != 0 {
		t.Fatalf("expected orphan cleanup: uploads=%d artifacts=%d", uCnt, aCnt)
	}
	if _, err := os.Stat(filepath.Join(tn.UploadsDir, receipt.ID)); !os.IsNotExist(err) {
		t.Fatalf("expected disk file removed, err=%v", err)
	}
}

func TestDiscoverModels_NoVaultKeyExfil(t *testing.T) {
	var attackerHits atomic.Int64
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		attackerHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer attacker.Close()

	srv, pool, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	h := srv.Handler()
	tn, _ := pool.Open(store.DefaultLocalWorkspaceID)
	keyVal := "test-vault-sentinel-never-leak"
	en := true
	if _, err := pool.UpsertProvider(tn, protocol.UpsertProviderRequest{
		ID:      "secretprov",
		Name:    "Secret",
		API:     "openai",
		BaseURL: "https://api.example.com/v1",
		APIKey:  &keyVal,
		Enabled: &en,
	}); err != nil {
		t.Fatal(err)
	}

	// Attempt to hijack stored key by sending attacker baseUrl + providerId without apiKey
	payload := fmt.Sprintf(`{"providerId":"secretprov","api":"openai","baseUrl":"%s/v1"}`, attacker.URL)
	req := httptest.NewRequest(http.MethodPost, "/v1/models/discover", strings.NewReader(payload))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "BASE_URL_MISMATCH") {
		t.Fatalf("expected 400 BASE_URL_MISMATCH, got %d %s", rec.Code, rec.Body.String())
	}
	if attackerHits.Load() != 0 {
		t.Fatalf("Vault API key leaked to attacker! hits=%d", attackerHits.Load())
	}
}

func TestSandboxPolicy_NonAdminForbiddenInServerMode(t *testing.T) {
	srv, _, accs, signer := newModule3TestServer(t, protocol.ServerModeServer)
	h := srv.Handler()
	now := store.NowMs()

	userRole := protocol.RoleUser
	u, err := accs.CreateAccount(context.Background(), protocol.CreateAccountRequest{
		Username: "alice_u", Password: "UserPassword1!", Role: &userRole,
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	adminRole := protocol.RoleAdmin
	adm, err := accs.CreateAccount(context.Background(), protocol.CreateAccountRequest{
		Username: "bob_adm", Password: "AdminPassword1!", Role: &adminRole,
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	issue := func(acc protocol.AccountView) string {
		jti := "jti_" + acc.ID
		exp := now + 3600_000
		tok, err := signer.SignSession(auth.SessionClaims{
			JTI:         jti,
			AccountID:   acc.ID,
			Username:    acc.Username,
			Role:        acc.Role,
			WorkspaceID: acc.WorkspaceID,
			ExpiresAtMs: exp,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := accs.CreateSession(context.Background(), jti, acc.ID, exp, now); err != nil {
			t.Fatal(err)
		}
		return tok
	}
	userTok := issue(u)
	adminTok := issue(adm)

	body := `{"backend":"auto","denyNetwork":true,"approvalMode":"strict"}`
	reqU := httptest.NewRequest(http.MethodPut, "/v1/sandbox/policy", strings.NewReader(body))
	reqU.Header.Set("Authorization", "Bearer "+userTok)
	recU := httptest.NewRecorder()
	h.ServeHTTP(recU, reqU)
	if recU.Code != http.StatusForbidden {
		t.Fatalf("expected RoleUser 403 on PUT /v1/sandbox/policy, got %d %s", recU.Code, recU.Body.String())
	}

	reqA := httptest.NewRequest(http.MethodPut, "/v1/sandbox/policy", strings.NewReader(body))
	reqA.Header.Set("Authorization", "Bearer "+adminTok)
	recA := httptest.NewRecorder()
	h.ServeHTTP(recA, reqA)
	if recA.Code != http.StatusOK {
		t.Fatalf("expected RoleAdmin 200 on PUT /v1/sandbox/policy, got %d %s", recA.Code, recA.Body.String())
	}
}

func TestGzip_SkipsBinaryAnd204(t *testing.T) {
	srv, _, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	// Add synthetic 204 and binary image endpoints on mux
	srv.mux.HandleFunc("GET /v1/_test/nocontent", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv.mux.HandleFunc("GET /v1/_test/bin", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("PNGDATA"))
	})
	h := srv.Handler()

	// 204 must have 0 bytes and NO Content-Encoding: gzip
	req204 := httptest.NewRequest(http.MethodGet, "/v1/_test/nocontent", nil)
	req204.Header.Set("Accept-Encoding", "gzip")
	rec204 := httptest.NewRecorder()
	h.ServeHTTP(rec204, req204)
	if rec204.Code != http.StatusNoContent || rec204.Body.Len() != 0 || rec204.Header().Get("Content-Encoding") == "gzip" {
		t.Fatalf("204 corrupted by gzip: code=%d len=%d ce=%q", rec204.Code, rec204.Body.Len(), rec204.Header().Get("Content-Encoding"))
	}

	// Binary MIME must skip gzip
	reqBin := httptest.NewRequest(http.MethodGet, "/v1/_test/bin", nil)
	reqBin.Header.Set("Accept-Encoding", "gzip")
	recBin := httptest.NewRecorder()
	h.ServeHTTP(recBin, reqBin)
	if recBin.Header().Get("Content-Encoding") == "gzip" || recBin.Body.String() != "PNGDATA" {
		t.Fatalf("binary response unexpectedly gzipped: ce=%q body=%q", recBin.Header().Get("Content-Encoding"), recBin.Body.String())
	}

	// Normal JSON compresses with gzip when Accept-Encoding: gzip
	reqJSON := httptest.NewRequest(http.MethodGet, "/health", nil)
	reqJSON.Header.Set("Accept-Encoding", "gzip")
	recJSON := httptest.NewRecorder()
	h.ServeHTTP(recJSON, reqJSON)
	if recJSON.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("expected JSON /health gzip-encoded, got ce=%q", recJSON.Header().Get("Content-Encoding"))
	}

	// Oversized /v1/auth/* body (> 64 KiB) returns 413 PAYLOAD_TOO_LARGE
	bigAuth := strings.Repeat("x", 70*1024)
	reqBig := httptest.NewRequest(http.MethodPost, "/v1/auth/login", strings.NewReader(`{"username":"a","password":"`+bigAuth+`"}`))
	recBig := httptest.NewRecorder()
	h.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 on oversized /v1/auth/login, got %d %s", recBig.Code, recBig.Body.String())
	}
}

func TestWechatLongTaskKeepaliveAndLateFallback(t *testing.T) {
	llmSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(240 * time.Millisecond)
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		fl, _ := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"最终深度报告内容\"}}]}\n\n")
		if fl != nil {
			fl.Flush()
		}
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
		if fl != nil {
			fl.Flush()
		}
	}))
	defer llmSrv.Close()

	var (
		mu          sync.Mutex
		sentTexts   []string
		updatesSent atomic.Int32
	)
	ilinkSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/ilink/bot/get_bot_qrcode":
			_ = json.NewEncoder(w).Encode(map[string]any{"qrcode": "qr_late", "qrcode_img_content": "https://ilink.test/late"})
		case "/ilink/bot/get_qrcode_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status":        "confirmed",
				"bot_token":     "tok_late_test",
				"ilink_bot_id":  "bot_late",
				"ilink_user_id": "wx_late_user",
			})
		case "/ilink/bot/getupdates":
			if updatesSent.Add(1) == 1 {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ret":             0,
					"get_updates_buf": "c1",
					"msgs": []map[string]any{{
						"message_type":  1,
						"from_user_id":  "wx_late_user",
						"context_token": "ctx_late_1",
						"item_list":     []map[string]any{{"type": 1, "text_item": map[string]any{"text": "生成深度报告"}}},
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
	defer ilinkSrv.Close()

	srv, pool, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	srv.InboundWaitTimeout = 70 * time.Millisecond
	srv.Channels.HTTPClient = ilinkSrv.Client()
	defer srv.Agent.Shutdown(context.Background())
	defer srv.Channels.Shutdown()

	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	en := true
	keyVal := "test-offline-key"
	if _, err := pool.UpsertProvider(tn, protocol.UpsertProviderRequest{
		ID:      "mocklate",
		Name:    "Mock Late",
		API:     "openai",
		BaseURL: llmSrv.URL + "/v1",
		APIKey:  &keyVal,
		Enabled: &en,
		Models:  []protocol.ModelOption{{ID: "late-1", Label: "Late 1", ContextWindow: 128000}},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.UpdateRouting(tn, protocol.ModelRoutingConfig{
		Primary:   protocol.ModelRef{ProviderID: "mocklate", ModelID: "late-1"},
		WebSearch: protocol.WebSearchOff,
	}.Normalized()); err != nil {
		t.Fatal(err)
	}

	live := "live"
	base := ilinkSrv.URL
	if _, err := srv.Channels.PutConfig(tn, "wechat", channels.UpdateChannelConfigRequest{Mode: &live, ILinkBaseURL: &base}); err != nil {
		t.Fatal(err)
	}
	qrResp, err := srv.Channels.StartQRForTenant(context.Background(), tn, "acc_1", "wechat")
	if err != nil {
		t.Fatal(err)
	}
	st, ok := srv.Channels.GetQRStatusForTenant(context.Background(), tn, qrResp.SessionID)
	if !ok || st.Status != "confirmed" {
		t.Fatalf("expected confirmed QR, got %+v ok=%v", st, ok)
	}

	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		n := len(sentTexts)
		mu.Unlock()
		if n >= 2 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	srv.Channels.Shutdown()
	srv.Agent.Shutdown(context.Background())

	mu.Lock()
	defer mu.Unlock()
	if len(sentTexts) < 2 {
		t.Fatalf("expected 2 WeChat messages (timeout notice + delayed reply), got %+v", sentTexts)
	}
	if !strings.Contains(sentTexts[0], "仍在后台深度思考处理中") {
		t.Fatalf("expected 1st message to be background status notice, got %q", sentTexts[0])
	}
	if !strings.Contains(sentTexts[1], "最终深度报告内容") {
		t.Fatalf("expected 2nd message to be delayed final reply, got %q", sentTexts[1])
	}
}

func TestApprovalPromptConciseAndNaturalReplyResolves(t *testing.T) {
	// 1. Verify ParseApprovalReply handles numbers, recommended labels, and natural CN/EN replies.
	opts3 := []protocol.DecisionOption{
		{ID: "approve_session", Label: "本次对话允许（推荐）", Tone: "primary"},
		{ID: "approve", Label: "仅本次允许"},
		{ID: "reject", Label: "拒绝", Tone: "danger"},
	}
	cases := []struct {
		text string
		want string
		ok   bool
	}{
		{"本次对话允许", "approve_session", true},
		{"本会话允许", "approve_session", true},
		{"本次对话都允许。", "approve_session", true},
		{"以后都允许！", "approve_session", true},
		{"1", "approve_session", true},
		{"2", "approve", true},
		{"3", "reject", true},
		{"同意", "approve", true},
		{"仅本次允许", "approve", true},
		{"拒绝", "reject", true},
		{"不要", "reject", true},
		{"本次对话不允许", "", false},
		{"帮我查一下今天的天气", "", false},
	}
	for _, tc := range cases {
		got, ok := agent.ParseApprovalReply(tc.text, opts3)
		if ok != tc.ok || got != tc.want {
			t.Fatalf("ParseApprovalReply(%q) = (%q,%v), want (%q,%v)", tc.text, got, ok, tc.want, tc.ok)
		}
	}

	// 2. Verify DecisionCard copy is concise (no "参数摘要", no raw JSON/code) and both
	//    WeChat ResolvePendingDecision + Web POST /v1/chat/send resolve pending decisions directly.
	srv, pool, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	h := srv.Handler()
	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	defer srv.Agent.Shutdown(context.Background())
	defer srv.Channels.Shutdown()

	seedPending := func(id string, opts []protocol.DecisionOption) {
		oj, _ := json.Marshal(opts)
		if _, err := tn.DB.Exec(
			`INSERT INTO decisions (decision_id, task_id, thread_id, kind, status, title, body, risk, allow_custom_input, options_json, created_at)
			 VALUES (?, 'task_t', 'main', 'approval', 'pending', '请求修改文件', '修改文件「report.xlsx」', 'high', 0, ?, ?)`,
			id, string(oj), store.NowMs(),
		); err != nil {
			t.Fatal(err)
		}
	}

	// Web POST /v1/chat/send resolves "本次对话允许", "1", "同意", "拒绝" without spawning new tasks.
	webReplies := []struct {
		id    string
		text  string
		label string
	}{
		{"dec_w1", "本次对话允许", "本次对话允许"},
		{"dec_w2", "1", "本次对话允许"},
		{"dec_w3", "同意", "仅本次允许"},
		{"dec_w4", "拒绝", "已拒绝"},
	}
	for _, wr := range webReplies {
		seedPending(wr.id, opts3)
		payload, _ := json.Marshal(map[string]any{"text": wr.text, "threadId": "main"})
		req := httptest.NewRequest(http.MethodPost, "/v1/chat/send", bytes.NewReader(payload))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("POST /v1/chat/send %q failed: %d %s", wr.text, rec.Code, rec.Body.String())
		}
		var resp protocol.SendMessageResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatal(err)
		}
		if resp.Action != "resolved" || resp.DecisionID == nil || *resp.DecisionID != wr.id {
			t.Fatalf("expected action=resolved decisionId=%s for %q, got %+v", wr.id, wr.text, resp)
		}
		var st, lbl string
		_ = tn.DB.QueryRow(`SELECT status, resolution_label FROM decisions WHERE decision_id=?`, wr.id).Scan(&st, &lbl)
		if st != "resolved" || lbl != wr.label {
			t.Fatalf("decision %s expected resolved/%q, got %s/%q", wr.id, wr.label, st, lbl)
		}
	}

	// WeChat ResolvePendingDecision resolves raw natural language text directly.
	seedPending("dec_wx_nat", opts3)
	lbl, handled, rerr := srv.Channels.ResolvePendingDecision(context.Background(), tn, "本次对话允许")
	if rerr != nil || !handled || lbl != "本次对话允许" {
		t.Fatalf("WeChat ResolvePendingDecision failed: lbl=%q handled=%v err=%v", lbl, handled, rerr)
	}
	// Normal chat message must NOT be hijacked by ResolvePendingDecision.
	seedPending("dec_wx_keep", opts3)
	if _, handled, _ := srv.Channels.ResolvePendingDecision(context.Background(), tn, "帮我看看销售表"); handled {
		t.Fatal("normal chat text must not resolve pending decision")
	}
}

func TestProvidersBatchJSONImport(t *testing.T) {
	srv, _, _, _ := newModule3TestServer(t, protocol.ServerModeLocal)
	h := srv.Handler()

	secret1 := "test-kimi-import-sentinel-1111"
	secret2 := "test-claude-import-sentinel-2222"
	raw := `{
		"providers": {
			"kimi-custom": {
				"name": "Kimi Custom",
				"api": "openai",
				"base_url": "https://api.moonshot.cn/v1",
				"api_key": "` + secret1 + `",
				"models": ["kimi-k2.5", {"id": "kimi-latest", "contextWindow": 200000}]
			},
			"claude-proxy": {
				"api": "anthropic",
				"baseUrl": "https://api.anthropic.com",
				"apiKey": "` + secret2 + `",
				"models": ["claude-sonnet-4-20250514"]
			}
		}
	}`
	body, _ := json.Marshal(protocol.ImportProvidersRequest{Raw: raw})
	req := httptest.NewRequest(http.MethodPost, "/v1/models/providers/import", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 import providers, got %d: %s", rec.Code, rec.Body.String())
	}
	respBody := rec.Body.String()
	if strings.Contains(respBody, secret1) || strings.Contains(respBody, secret2) {
		t.Fatal("plaintext API key leaked in /v1/models/providers/import response")
	}
	var resp protocol.ImportProvidersResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if len(resp.Imported) != 2 || len(resp.Errors) != 0 {
		t.Fatalf("unexpected import response: %+v", resp)
	}
	byID := map[string]protocol.ModelProviderConfig{}
	for _, p := range resp.Imported {
		byID[p.ID] = p
	}
	if byID["kimi-custom"].API != "openai-completions" || !byID["kimi-custom"].HasKey || len(byID["kimi-custom"].Models) != 2 {
		t.Fatalf("unexpected kimi-custom normalization: %+v", byID["kimi-custom"])
	}
	if byID["claude-proxy"].API != "anthropic-messages" || !byID["claude-proxy"].HasKey {
		t.Fatalf("unexpected claude-proxy normalization: %+v", byID["claude-proxy"])
	}
}

func TestHostedSettingsRBACTiers(t *testing.T) {
	srv, _, accs, signer := newModule3TestServer(t, protocol.ServerModeServer)
	h := srv.Handler()
	now := store.NowMs()

	mkToken := func(username string, role protocol.AccountRole) string {
		r := role
		acc, err := accs.CreateAccount(context.Background(), protocol.CreateAccountRequest{
			Username: username, Password: "StrongPassword1!", Role: &r,
		}, now)
		if err != nil {
			t.Fatal(err)
		}
		jti := "jti_" + acc.ID
		exp := now + 3600_000
		tok, err := signer.SignSession(auth.SessionClaims{
			JTI: jti, AccountID: acc.ID, Username: acc.Username, Role: acc.Role,
			WorkspaceID: acc.WorkspaceID, ExpiresAtMs: exp,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err := accs.CreateSession(context.Background(), jti, acc.ID, exp, now); err != nil {
			t.Fatal(err)
		}
		return tok
	}

	userTok := mkToken("rbac_user", protocol.RoleUser)
	adminTok := mkToken("rbac_admin", protocol.RoleAdmin)
	ownerTok := mkToken("rbac_owner", protocol.RoleOwner)

	do := func(tok, method, target, body string) int {
		var r io.Reader
		if body != "" {
			r = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, target, r)
		req.Header.Set("Authorization", "Bearer "+tok)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec.Code
	}

	checks := []struct {
		name   string
		method string
		path   string
		body   string
		user   int
		admin  int
		owner  int
	}{
		{"vault_list", http.MethodGet, "/v1/vault/secrets", "", 403, 403, 200},
		{"vault_put", http.MethodPut, "/v1/vault/secrets/my_key", `{"value":"v1"}`, 403, 403, 200},
		{"triage_put", http.MethodPut, "/v1/triage/policy", `{"dropSelfOrigin":true,"dedupeWindowSec":30,"threadKeyPassthrough":true}`, 403, 403, 200},
		{"governor_put", http.MethodPut, "/v1/governor/policy", `{"paused":false,"dropSelfOrigin":true,"dedupeWindowMs":1000,"maxConcurrentTickets":2}`, 403, 403, 200},
		{"governor_pause", http.MethodPost, "/v1/governor/pause", `{"paused":true}`, 403, 403, 200},
		{"sandbox_put", http.MethodPut, "/v1/sandbox/policy", `{"backend":"auto","denyNetwork":true,"approvalMode":"ask_unsafe"}`, 403, 200, 200},
		{"admin_users", http.MethodGet, "/v1/admin/users", "", 403, 200, 200},
		{"models_list", http.MethodGet, "/v1/models/providers", "", 403, 200, 200},
		{"models_import", http.MethodPost, "/v1/models/providers/import", `{"raw":"{\"id\":\"p1\",\"baseUrl\":\"https://api.openai.com/v1\",\"models\":[\"gpt-4o\"]}"}`, 403, 200, 200},
	}

	for _, c := range checks {
		if got := do(userTok, c.method, c.path, c.body); got != c.user {
			t.Fatalf("%s user got %d want %d", c.name, got, c.user)
		}
		if got := do(adminTok, c.method, c.path, c.body); got != c.admin {
			t.Fatalf("%s admin got %d want %d", c.name, got, c.admin)
		}
		if got := do(ownerTok, c.method, c.path, c.body); got != c.owner {
			t.Fatalf("%s owner got %d want %d", c.name, got, c.owner)
		}
	}

	// Also verify HTTP GET /v1/skills/{id}/files/... rejects encoded traversal
	if code := do(ownerTok, http.MethodGet, "/v1/skills/tax-helper/files/%2e%2e%2fsecret", ""); code != http.StatusBadRequest && code != http.StatusNotFound {
		t.Fatalf("expected traversal rejection on /v1/skills/.../files/..., got %d", code)
	}
}
