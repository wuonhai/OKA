package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/agent"
	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/config"
	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

func TestServerRBACModelCenterRemovalsAndSPA(t *testing.T) {
	dir := t.TempDir()
	staticDir := filepath.Join(dir, "web")
	_ = os.MkdirAll(staticDir, 0o755)
	_ = os.WriteFile(filepath.Join(staticDir, "index.html"), []byte("<html><body>OKA_SPA</body></html>"), 0o644)

	cfg := config.AppConfig{
		Mode:           protocol.ServerModeServer,
		DataDir:        dir,
		StaticDir:      staticDir,
		EmbedSecret:    "test-embed-secret-key-32-bytes!!",
		FrameAncestors: []string{"'self'"},
		Owner:          &config.OwnerConfig{Username: "owner", Password: "OwnerPassword1!"},
	}
	accs, err := auth.OpenSQLiteAccountStore(filepath.Join(dir, "accounts.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	defer accs.Close()
	if _, err := accs.SyncPresetOwner(context.Background(), cfg.Owner.Username, cfg.Owner.Password, store.NowMs()); err != nil {
		t.Fatal(err)
	}
	provs, keys := cfg.ToProtocolProvidersAndKeys()
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), provs, keys, cfg.EffectiveRouting(provs))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	srv := NewServer(cfg, pool, accs, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), staticDir)
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	cl := ts.Client()

	doJSON := func(method, path, tok string, body any) (int, string) {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("Content-Type", "application/json")
		if tok != "" {
			req.Header.Set("Authorization", "Bearer "+tok)
		}
		resp, err := cl.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	// 1. Removed v2 endpoints MUST return 404 JSON
	for _, rm := range []struct{ m, p string }{
		{"GET", "/v1/remote/status"},
		{"POST", "/v1/remote/pairing"},
		{"POST", "/v1/audio/transcribe"},
		{"GET", "/v1/mcp/servers"},
		{"GET", "/v1/does-not-exist"},
	} {
		st, body := doJSON(rm.m, rm.p, "", nil)
		if st != http.StatusNotFound || !strings.Contains(body, "NOT_FOUND") {
			t.Fatalf("expected 404 NOT_FOUND for %s %s, got %d %s", rm.m, rm.p, st, body)
		}
	}

	// 2. SPA fallback serves index.html on non-/v1 routes
	resp, err := cl.Get(ts.URL + "/settings/models")
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(b), "OKA_SPA") {
		t.Fatalf("expected SPA fallback, got %d %s", resp.StatusCode, string(b))
	}

	// 3. Bootstrap has NO isMock or remoteStatus or e2eeRemote and matches unauth server contract
	st, bsBody := doJSON("GET", "/v1/bootstrap", "", nil)
	var bs protocol.BootstrapResponse
	if st != 200 || json.Unmarshal([]byte(bsBody), &bs) != nil ||
		bs.Version != Version || bs.ServerMode != protocol.ServerModeServer ||
		!bs.Capabilities.MultiUser || !bs.ModelConfigLocked ||
		strings.Contains(bsBody, "isMock") || strings.Contains(bsBody, "remoteStatus") || strings.Contains(bsBody, "e2eeRemote") {
		t.Fatalf("unexpected bootstrap payload: %d %s", st, bsBody)
	}

	// 4. Owner logs in, creates Admin and User
	st, lBody := doJSON("POST", "/v1/auth/login", "", map[string]any{"username": "owner", "password": "OwnerPassword1!"})
	if st != 200 {
		t.Fatalf("owner login failed: %d %s", st, lBody)
	}
	var oLogin protocol.LoginResponse
	_ = json.Unmarshal([]byte(lBody), &oLogin)

	st, _ = doJSON("POST", "/v1/admin/users", oLogin.Token, map[string]any{"username": "adm", "password": "AdminPassword1!", "role": "admin", "budgetUsd": 100})
	if st != 201 {
		t.Fatalf("create admin failed: %d", st)
	}
	st, _ = doJSON("POST", "/v1/admin/users", oLogin.Token, map[string]any{"username": "usr", "password": "UserPassword1!", "role": "user", "budgetUsd": 100})
	if st != 201 {
		t.Fatalf("create user failed: %d", st)
	}

	_, aRaw := doJSON("POST", "/v1/auth/login", "", map[string]any{"username": "adm", "password": "AdminPassword1!"})
	var aLogin protocol.LoginResponse
	_ = json.Unmarshal([]byte(aRaw), &aLogin)
	_, uRaw := doJSON("POST", "/v1/auth/login", "", map[string]any{"username": "usr", "password": "UserPassword1!"})
	var uLogin protocol.LoginResponse
	_ = json.Unmarshal([]byte(uRaw), &uLogin)

	// 5. User gets 403 MODEL_CONFIG_LOCKED on ALL /v1/models/* routes (reads & writes)
	for _, ep := range []struct{ m, p string }{
		{"GET", "/v1/models/providers"},
		{"POST", "/v1/models/providers"},
		{"GET", "/v1/models/routing"},
		{"PUT", "/v1/models/routing"},
		{"POST", "/v1/models/discover"},
		{"POST", "/v1/models/providers/faux/test"},
	} {
		st, body := doJSON(ep.m, ep.p, uLogin.Token, map[string]any{})
		if st != http.StatusForbidden || !strings.Contains(body, "MODEL_CONFIG_LOCKED") {
			t.Fatalf("expected 403 MODEL_CONFIG_LOCKED for user on %s %s, got %d %s", ep.m, ep.p, st, body)
		}
	}

	// 6. Owner sets shared provider key -> Admin sees hasKey:true, never plaintext key
	st, _ = doJSON("POST", "/v1/models/providers", oLogin.Token, map[string]any{
		"id": "shared", "name": "Shared", "api": "openai-completions", "baseUrl": "https://api.example.com/v1", "apiKey": "sk-never-echo-me",
		"models": []map[string]any{{"id": "m1", "label": "M1", "contextWindow": 128000}},
	})
	if st != 200 {
		t.Fatalf("owner upsert provider failed: %d", st)
	}
	st, pBody := doJSON("GET", "/v1/models/providers", aLogin.Token, nil)
	if st != 200 || !strings.Contains(pBody, `"shared"`) || strings.Contains(pBody, "sk-never-echo-me") {
		t.Fatalf("admin provider check failed or leaked key: %d %s", st, pBody)
	}
	// 7. Market returns 368 entries; skills returns 32 entries
	st, mkBody := doJSON("GET", "/v1/market/connectors", uLogin.Token, nil)
	if st != 200 || !strings.Contains(mkBody, `"total":368`) {
		t.Fatalf("unexpected market response: %d (len=%d)", st, len(mkBody))
	}

	// 8. Toggle connector & skill return FULL views (and 404 when missing)
	st, _ = doJSON("POST", "/v1/connectors", uLogin.Token, map[string]any{
		"id": "demo-conn", "title": "Demo Conn", "description": "test", "requireAuth": false,
	})
	if st != 200 {
		t.Fatalf("create connector failed: %d", st)
	}
	off := false
	st, cBody := doJSON("POST", "/v1/connectors/demo-conn/toggle", uLogin.Token, map[string]any{"enabled": off})
	var cView protocol.ConnectorView
	if st != 200 || json.Unmarshal([]byte(cBody), &cView) != nil || cView.ID != "demo-conn" || cView.Title != "Demo Conn" || cView.Enabled {
		t.Fatalf("unexpected connector toggle payload: %d %s", st, cBody)
	}
	if st, _ := doJSON("POST", "/v1/connectors/missing-conn/toggle", uLogin.Token, map[string]any{}); st != 404 {
		t.Fatalf("expected 404 for missing connector toggle, got %d", st)
	}
	st, sBody := doJSON("POST", "/v1/skills/documents/toggle", uLogin.Token, map[string]any{"enabled": false})
	var sView protocol.SkillView
	if st != 200 || json.Unmarshal([]byte(sBody), &sView) != nil || sView.ID != "documents" || sView.Name == "" || sView.Enabled {
		t.Fatalf("unexpected skill toggle payload: %d %s", st, sBody)
	}
	if st, _ := doJSON("POST", "/v1/skills/missing-skill/toggle", uLogin.Token, map[string]any{}); st != 404 {
		t.Fatalf("expected 404 for missing skill toggle, got %d", st)
	}

	// 9. Server mode defaults to live: user cannot PUT channel config, unconfigured feishu live returns 502, mock returns 403
	if st, body := doJSON("PUT", "/v1/channels/feishu/config", uLogin.Token, map[string]any{"mode": "mock"}); st != http.StatusForbidden {
		t.Fatalf("expected 403 for user PUT /v1/channels/feishu/config, got %d %s", st, body)
	}
	st, qrRaw := doJSON("POST", "/v1/channels/feishu/qr/start", uLogin.Token, nil)
	if st != http.StatusBadGateway || !strings.Contains(qrRaw, "CHANNEL_UPSTREAM_ERROR") || !strings.Contains(qrRaw, "App ID") {
		t.Fatalf("expected 502 CHANNEL_UPSTREAM_ERROR for unconfigured live feishu, got %d %s", st, qrRaw)
	}
	st, scRaw := doJSON("POST", "/v1/channels/mock/feishu/simulate", uLogin.Token, map[string]any{"action": "scan", "sessionId": "qr_any"})
	if st != http.StatusForbidden {
		t.Fatalf("expected 403 mock disabled by default in server mode, got %d %s", st, scRaw)
	}
}

func TestChannelToggleAndMockFlowOverHTTP(t *testing.T) {
	dir := t.TempDir()
	mockOn := true
	cfg := config.AppConfig{
		Mode:               protocol.ServerModeLocal,
		DataDir:            dir,
		EmbedSecret:        "test-local-secret-key-32-bytes!!",
		ChannelMockEnabled: &mockOn,
	}
	provs, keys := cfg.ToProtocolProvidersAndKeys()
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), provs, keys, cfg.EffectiveRouting(provs))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	srv := NewServer(cfg, pool, nil, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	cl := ts.Client()
	doJSON := func(method, path string, body any) (int, string) {
		var r io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			r = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, ts.URL+path, r)
		req.Header.Set("Content-Type", "application/json")
		resp, err := cl.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	_, qrRaw := doJSON("POST", "/v1/channels/feishu/qr/start", nil)
	var qr protocol.ChannelQrStartResponse
	_ = json.Unmarshal([]byte(qrRaw), &qr)
	if st, body := doJSON("POST", "/v1/channels/mock/feishu/simulate", map[string]any{"action": "scan", "sessionId": qr.SessionID}); st != 200 || !strings.Contains(body, `"scanned"`) {
		t.Fatalf("scan failed: %d %s", st, body)
	}
	if st, body := doJSON("GET", "/v1/channels", nil); st != 200 || strings.Contains(body, `"online"`) {
		t.Fatalf("scan must not bind: %d %s", st, body)
	}
	if st, body := doJSON("POST", "/v1/channels/mock/feishu/simulate", map[string]any{"action": "confirm", "sessionId": qr.SessionID, "displayName": "QA飞书"}); st != 200 || !strings.Contains(body, `"online"`) || !strings.Contains(body, `"QA飞书"`) {
		t.Fatalf("confirm failed: %d %s", st, body)
	}
	if st, body := doJSON("POST", "/v1/channels/feishu/disconnect", nil); st != 200 || strings.Contains(body, `"online"`) {
		t.Fatalf("disconnect failed: %d %s", st, body)
	}
}

func TestBootstrapFastPathLazyAndFresh(t *testing.T) {
	dir := t.TempDir()
	cfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		DataDir:     dir,
		EmbedSecret: "test-local-secret-key-32-bytes!!",
	}
	provs, keys := cfg.ToProtocolProvidersAndKeys()
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), provs, keys, cfg.EffectiveRouting(provs))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	srv := NewServer(cfg, pool, nil, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	cl := ts.Client()

	// Cold GET /v1/bootstrap must return valid default BootstrapResponse without creating SQLite DB
	resp, err := cl.Get(ts.URL + "/v1/bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var bs protocol.BootstrapResponse
	if resp.StatusCode != 200 || json.Unmarshal(body, &bs) != nil {
		t.Fatalf("cold bootstrap failed: %d %s", resp.StatusCode, string(body))
	}
	if bs.Version != "2.0.0" || bs.ServerMode != protocol.ServerModeLocal ||
		bs.Profile.UserName != "你" || bs.Profile.AssistantName != "oka" ||
		bs.WorkspaceID == nil || *bs.WorkspaceID != store.DefaultLocalWorkspaceID ||
		bs.Role == nil || *bs.Role != protocol.RoleOwner ||
		bs.AuthMode == nil || *bs.AuthMode != protocol.AuthModeLocalByok ||
		!bs.EmbedEnabled || !bs.Capabilities.LocalFsWatcher {
		t.Fatalf("unexpected cold bootstrap struct: %+v (%s)", bs, string(body))
	}
	if pool.HasWorkspaceDB(store.DefaultLocalWorkspaceID) || pool.GetLoaded(store.DefaultLocalWorkspaceID) != nil {
		t.Fatalf("cold bootstrap must not create or open workspace SQLite DB")
	}

	// Updating profile must immediately reflect on subsequent GET /v1/bootstrap (no stale fast-path)
	req, _ := http.NewRequest(http.MethodPatch, ts.URL+"/v1/profile", bytes.NewReader([]byte(`{"userName":"Alice"}`)))
	req.Header.Set("Content-Type", "application/json")
	pResp, err := cl.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = pResp.Body.Close()
	if pResp.StatusCode != 200 {
		t.Fatalf("PATCH /v1/profile failed: %d", pResp.StatusCode)
	}

	resp2, err := cl.Get(ts.URL + "/v1/bootstrap")
	if err != nil {
		t.Fatal(err)
	}
	body2, _ := io.ReadAll(resp2.Body)
	_ = resp2.Body.Close()
	var bs2 protocol.BootstrapResponse
	if resp2.StatusCode != 200 || json.Unmarshal(body2, &bs2) != nil || bs2.Profile.UserName != "Alice" {
		t.Fatalf("expected updated userName Alice, got %d %s", resp2.StatusCode, string(body2))
	}
}

func TestUploadPreviewTicketSearchAndStopContracts(t *testing.T) {
	dir := t.TempDir()
	cfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		Debug:       true,
		DataDir:     dir,
		EmbedSecret: "test-local-secret-key-32-bytes!!",
	}
	provs, keys := cfg.ToProtocolProvidersAndKeys()
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), provs, keys, cfg.EffectiveRouting(provs))
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()

	srv := NewServer(cfg, pool, nil, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()
	cl := ts.Client()

	tn, err := pool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	sub := tn.Ring.Subscribe()
	defer sub.Close()

	// Build a real .docx and upload it via multipart POST /v1/uploads
	docxPath := filepath.Join(dir, "sample.docx")
	if err := docs.WriteSimpleDOCX(docxPath, "季度报告", "利润增长 35%"); err != nil {
		t.Fatal(err)
	}
	docxBytes, err := os.ReadFile(docxPath)
	if err != nil {
		t.Fatal(err)
	}
	var mp bytes.Buffer
	mw := multipart.NewWriter(&mp)
	fw, err := mw.CreateFormFile("file", "季度报告.docx")
	if err != nil {
		t.Fatal(err)
	}
	_, _ = fw.Write(docxBytes)
	_ = mw.Close()

	req, _ := http.NewRequest(http.MethodPost, ts.URL+"/v1/uploads", &mp)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	upResp, err := cl.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	upBody, _ := io.ReadAll(upResp.Body)
	_ = upResp.Body.Close()
	var receipt protocol.UploadReceipt
	if upResp.StatusCode != 200 || json.Unmarshal(upBody, &receipt) != nil || receipt.ID == "" {
		t.Fatalf("upload failed: %d %s", upResp.StatusCode, string(upBody))
	}

	// Must publish artifact.published SSE immediately
	var sawArtSSE bool
	select {
	case frame := <-sub.C():
		if strings.Contains(string(frame), `"type":"artifact.published"`) && strings.Contains(string(frame), "季度报告.docx") {
			sawArtSSE = true
		}
	case <-time.After(500 * time.Millisecond):
	}
	if !sawArtSSE {
		t.Fatal("expected artifact.published SSE immediately after upload")
	}

	// GET /v1/artifacts sets source="user"
	aResp, _ := cl.Get(ts.URL + "/v1/artifacts")
	aBody, _ := io.ReadAll(aResp.Body)
	_ = aResp.Body.Close()
	var arts []protocol.Artifact
	if err := json.Unmarshal(aBody, &arts); err != nil || len(arts) != 1 || arts[0].Source != "user" {
		t.Fatalf("expected artifact source=user, got %s", string(aBody))
	}

	// Preview extensionless uploaded .docx must extract text, NOT raw PK bytes
	pvResp, _ := cl.Get(ts.URL + "/v1/artifacts/" + arts[0].ID + "/preview")
	pvBody, _ := io.ReadAll(pvResp.Body)
	_ = pvResp.Body.Close()
	var pv protocol.DocumentPreviewPayload
	if pvResp.StatusCode != 200 || json.Unmarshal(pvBody, &pv) != nil || pv.Text == nil || strings.HasPrefix(*pv.Text, "PK") || !strings.Contains(*pv.Text, "利润增长 35%") {
		t.Fatalf("docx preview failed: %d %s", pvResp.StatusCode, string(pvBody))
	}

	// POST /v1/auth/download-ticket parses path for both artifact and upload
	tkBody := `{"path":"/v1/artifacts/` + arts[0].ID + `/download"}`
	tkResp, _ := cl.Post(ts.URL+"/v1/auth/download-ticket", "application/json", strings.NewReader(tkBody))
	tkRaw, _ := io.ReadAll(tkResp.Body)
	_ = tkResp.Body.Close()
	var tk struct {
		Ticket string `json:"ticket"`
		Path   string `json:"path"`
	}
	if tkResp.StatusCode != 200 || json.Unmarshal(tkRaw, &tk) != nil || tk.Ticket == "" || tk.Path != "/v1/artifacts/"+arts[0].ID+"/download" {
		t.Fatalf("download-ticket failed: %d %s", tkResp.StatusCode, string(tkRaw))
	}

	// Global search returns plain text snippet (no raw JSON blocks)
	thr := store.MainThreadID
	_ = agent.SaveMessage(tn, protocol.ChatMessage{
		ID:        "msg_s1",
		Role:      protocol.RoleMsgAssistant,
		Status:    protocol.StatusComplete,
		CreatedAt: store.NowMs(),
		Blocks:    []protocol.MessageBlock{{Type: "text", Markdown: "明早八点半查看谷歌股价"}},
		ThreadID:  &thr,
	})
	srResp, _ := cl.Get(ts.URL + "/v1/search?q=谷歌")
	srBody, _ := io.ReadAll(srResp.Body)
	_ = srResp.Body.Close()
	var sr protocol.SearchResponse
	if err := json.Unmarshal(srBody, &sr); err != nil || len(sr.Items) != 1 || strings.Contains(sr.Items[0].Snippet, `"type"`) || !strings.Contains(sr.Items[0].Snippet, "谷歌股价") {
		t.Fatalf("expected plain text search snippet, got %s", string(srBody))
	}

	// POST /v1/chat/stop updates running tasks to canceled and streaming messages to stopped
	_ = agent.SaveTask(tn, thr, protocol.TaskSummary{TaskID: "task_run1", Title: "长任务", State: protocol.TaskRunning, StepLabel: "thinking", UpdatedAt: store.NowMs(), ThreadID: &thr})
	_ = agent.SaveMessage(tn, protocol.ChatMessage{
		ID: "msg_stream1", Role: protocol.RoleMsgAssistant, Status: protocol.StatusStreaming, CreatedAt: store.NowMs(),
		Blocks: []protocol.MessageBlock{{Type: "text", Markdown: "正在输出…"}}, ThreadID: &thr,
	})
	stResp, _ := cl.Post(ts.URL+"/v1/chat/stop", "application/json", strings.NewReader(`{"threadId":"main"}`))
	_ = stResp.Body.Close()
	tasks, _ := agent.ListTasks(tn)
	if len(tasks) != 1 || tasks[0].State != protocol.TaskCanceled {
		t.Fatalf("expected canceled task after stop, got %+v", tasks)
	}
	msgs, _ := agent.ListMessages(tn, thr, 20)
	var foundStopped bool
	for _, m := range msgs {
		if m.ID == "msg_stream1" && m.Status == protocol.StatusStopped {
			foundStopped = true
		}
	}
	if !foundStopped {
		t.Fatalf("expected msg_stream1 status=stopped after /v1/chat/stop, got %+v", msgs)
	}

	// Sandbox status & self-test HTTP APIs
	sbResp, _ := cl.Get(ts.URL + "/v1/sandbox/status")
	sbBody, _ := io.ReadAll(sbResp.Body)
	_ = sbResp.Body.Close()
	if sbResp.StatusCode != 200 || !strings.Contains(string(sbBody), `"envSanitized":true`) {
		t.Fatalf("sandbox status failed: %d %s", sbResp.StatusCode, string(sbBody))
	}
	stTestResp, _ := cl.Post(ts.URL+"/v1/sandbox/test", "application/json", strings.NewReader(`{}`))
	stTestBody, _ := io.ReadAll(stTestResp.Body)
	_ = stTestResp.Body.Close()
	if stTestResp.StatusCode != 200 || !strings.Contains(string(stTestBody), `"workspace_exec"`) || !strings.Contains(string(stTestBody), `"secret_env_isolation"`) {
		t.Fatalf("sandbox test failed: %d %s", stTestResp.StatusCode, string(stTestBody))
	}

	// Channel config API never echoes secret + QR PNG + simulate_inbound_chat
	putReq, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/channels/feishu/config", strings.NewReader(`{"mode":"mock","appId":"cli_abc","appSecret":"super_secret_fs_123"}`))
	putReq.Header.Set("Content-Type", "application/json")
	putResp, _ := cl.Do(putReq)
	putBody, _ := io.ReadAll(putResp.Body)
	_ = putResp.Body.Close()
	if putResp.StatusCode != 200 || !strings.Contains(string(putBody), `"hasAppSecret":true`) || strings.Contains(string(putBody), "super_secret_fs_123") {
		t.Fatalf("channel config PUT failed or leaked secret: %d %s", putResp.StatusCode, string(putBody))
	}
	qrResp, _ := cl.Post(ts.URL+"/v1/channels/feishu/qr/start", "application/json", nil)
	qrBody, _ := io.ReadAll(qrResp.Body)
	_ = qrResp.Body.Close()
	var qrStart protocol.ChannelQrStartResponse
	if qrResp.StatusCode != 200 || json.Unmarshal(qrBody, &qrStart) != nil || qrStart.QrImageDataURL == nil || !strings.HasPrefix(*qrStart.QrImageDataURL, "data:image/png;base64,iVBOR") {
		t.Fatalf("expected real QR PNG data URL, got %d %s", qrResp.StatusCode, string(qrBody))
	}
	cfResp, _ := cl.Post(ts.URL+"/v1/channels/mock/feishu/simulate", "application/json", strings.NewReader(`{"action":"confirm","sessionId":"`+qrStart.SessionID+`","displayName":"QA"}`))
	_ = cfResp.Body.Close()
	inResp, _ := cl.Post(ts.URL+"/v1/channels/mock/feishu/simulate", "application/json", strings.NewReader(`{"action":"simulate_inbound_chat","text":"你好来自飞书"}`))
	inBody, _ := io.ReadAll(inResp.Body)
	_ = inResp.Body.Close()
	if inResp.StatusCode != 200 || !strings.Contains(string(inBody), `"messageId"`) || !strings.Contains(string(inBody), `"taskId"`) {
		t.Fatalf("simulate_inbound_chat failed: %d %s", inResp.StatusCode, string(inBody))
	}
}

func TestAdminLocalMode_NoNilPanic(t *testing.T) {
	dir := t.TempDir()
	cfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		DataDir:     dir,
		EmbedSecret: "local-test-secret-32-bytes-ok!!!",
	}
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	srv := NewServer(cfg, pool, nil, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	resp, err := ts.Client().Get(ts.URL + "/v1/admin/users")
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 UNAVAILABLE in local mode without nil panic, got %d", resp.StatusCode)
	}

	// Vault reserved prefix protection
	req, _ := http.NewRequest(http.MethodPut, ts.URL+"/v1/vault/secrets/provider_key:openai", strings.NewReader(`{"value":"sk-x"}`))
	req.Header.Set("Content-Type", "application/json")
	vResp, _ := ts.Client().Do(req)
	_ = vResp.Body.Close()
	if vResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for reserved vault prefix, got %d", vResp.StatusCode)
	}
}

func TestCORS_NoWildcardLocalRCE(t *testing.T) {
	dir := t.TempDir()
	cfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		DataDir:     dir,
		EmbedSecret: "cors-test-secret-32-bytes-ok!!!!",
	}
	pool, err := store.NewPool(cfg.Mode, dir, vault.DeriveKey([]byte(cfg.EmbedSecret), "vault"), nil, nil, protocol.ModelRoutingConfig{})
	if err != nil {
		t.Fatal(err)
	}
	defer pool.CloseAll()
	srv := NewServer(cfg, pool, nil, auth.NewTokenSigner([]byte(cfg.EmbedSecret)), "")
	ts := httptest.NewServer(srv.Handler())
	defer ts.Close()

	// Cross-origin preflight from evil origin MUST be 403 without ACAO: *
	req, _ := http.NewRequest(http.MethodOptions, ts.URL+"/v1/chat/send", nil)
	req.Header.Set("Origin", "https://evil.example")
	resp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden || resp.Header.Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("expected 403 and no ACAO for evil origin, got %d ACAO=%q", resp.StatusCode, resp.Header.Get("Access-Control-Allow-Origin"))
	}

	// Same-origin request allowed and echoes exact origin (never "*")
	req2, _ := http.NewRequest(http.MethodGet, ts.URL+"/health", nil)
	req2.Header.Set("Origin", ts.URL)
	resp2, err := ts.Client().Do(req2)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp2.Body.Close()
	if acao := resp2.Header.Get("Access-Control-Allow-Origin"); acao == "*" || acao != ts.URL {
		t.Fatalf("expected exact same-origin ACAO %q, got %q", ts.URL, acao)
	}
}

func TestReleaseVsDebugIsolation(t *testing.T) {
	// 1. Release mode (Debug: false): no debugMode, no faux provider, only feishu+wechat live,
	//    mock PUT/simulate return 403, chat without model returns clear guidance error (not [faux:...]).
	relDir := t.TempDir()
	relCfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		Debug:       false,
		DataDir:     relDir,
		EmbedSecret: "release-test-secret-32-bytes!!!!",
	}
	rProvs, rKeys := relCfg.ToProtocolProvidersAndKeys()
	if len(rProvs) != 0 {
		t.Fatalf("expected 0 providers in release mode without config, got %+v", rProvs)
	}
	rRouting := relCfg.EffectiveRouting(rProvs)
	if rRouting.Primary.ProviderID != "" {
		t.Fatalf("expected empty primary routing in release mode without config, got %+v", rRouting)
	}
	relPool, err := store.NewPool(relCfg.Mode, relDir, vault.DeriveKey([]byte(relCfg.EmbedSecret), "vault"), rProvs, rKeys, rRouting)
	if err != nil {
		t.Fatal(err)
	}
	defer relPool.CloseAll()
	relSrv := NewServer(relCfg, relPool, nil, auth.NewTokenSigner([]byte(relCfg.EmbedSecret)), "")
	defer relSrv.Agent.Shutdown(context.Background())
	defer relSrv.Channels.Shutdown()
	relTS := httptest.NewServer(relSrv.Handler())
	defer relTS.Close()
	cl := relTS.Client()

	getBody := func(url string) (int, string) {
		resp, err := cl.Get(url)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	postBody := func(method, url, body string) (int, string) {
		req, _ := http.NewRequest(method, url, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		resp, err := cl.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}

	if st, body := getBody(relTS.URL + "/v1/bootstrap"); st != 200 || strings.Contains(body, `"debugMode":true`) {
		t.Fatalf("release bootstrap must not contain debugMode:true: %d %s", st, body)
	}
	if st, body := getBody(relTS.URL + "/v1/models/providers"); st != 200 || strings.Contains(body, `"faux"`) {
		t.Fatalf("release providers must not contain faux: %d %s", st, body)
	}
	st, chRaw := getBody(relTS.URL + "/v1/channels")
	var chs []protocol.ChannelView
	if st != 200 || json.Unmarshal([]byte(chRaw), &chs) != nil || len(chs) != 2 {
		t.Fatalf("release channels must contain exactly 2 remote channels (feishu, wechat), got %d %s", st, chRaw)
	}
	for _, c := range chs {
		if c.ID == "web" {
			t.Fatalf("pseudo 'web' channel must be removed: %+v", chs)
		}
		if c.Mode == nil || *c.Mode != "live" {
			t.Fatalf("release channel %s must report mode=live, got %+v", c.ID, c.Mode)
		}
	}
	if st, body := postBody(http.MethodPut, relTS.URL+"/v1/channels/feishu/config", `{"mode":"mock"}`); st != http.StatusForbidden || !strings.Contains(body, "MOCK_DISABLED") {
		t.Fatalf("release PUT mock must return 403 MOCK_DISABLED, got %d %s", st, body)
	}
	if st, body := postBody(http.MethodPost, relTS.URL+"/v1/channels/mock/feishu/simulate", `{"action":"scan","sessionId":"qr_1"}`); st != http.StatusForbidden {
		t.Fatalf("release simulate mock must return 403, got %d %s", st, body)
	}
	if st, body := getBody(relTS.URL + "/v1/channels/feishu/config"); st != 200 || strings.Contains(body, `"mockAllowed":true`) || !strings.Contains(body, `"mode":"live"`) {
		t.Fatalf("release channel config must be live with mockAllowed=false: %d %s", st, body)
	}

	// Sending chat without any configured model in release mode must return clear guidance error, never [faux:...]
	tn, err := relPool.Open(store.DefaultLocalWorkspaceID)
	if err != nil {
		t.Fatal(err)
	}
	res, err := relSrv.Agent.SendUserMessage(context.Background(), tn, "", protocol.SendMessageRequest{Text: "你好"}, "web")
	if err != nil || res.TaskID == nil {
		t.Fatalf("expected chat send accepted to report model guidance error, got res=%+v err=%v", res, err)
	}
	waitCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	relSrv.Agent.WaitTask(waitCtx, *res.TaskID)
	msgs, _ := agent.ListMessages(tn, store.MainThreadID, 10)
	foundGuidance := false
	for _, m := range msgs {
		if m.Role == protocol.RoleMsgAssistant && m.Status == protocol.StatusError {
			raw, _ := json.Marshal(m.Blocks)
			if strings.Contains(string(raw), "[faux:") {
				t.Fatalf("release mode leaked faux reply: %s", string(raw))
			}
			if strings.Contains(string(raw), "尚未配置可用模型") {
				foundGuidance = true
			}
		}
	}
	if !foundGuidance {
		t.Fatalf("expected clear no-model guidance error message, got %+v", msgs)
	}

	// 2. Debug mode (Debug: true): debugMode=true, faux present, mock PUT allowed.
	dbgDir := t.TempDir()
	dbgCfg := config.AppConfig{
		Mode:        protocol.ServerModeLocal,
		Debug:       true,
		DataDir:     dbgDir,
		EmbedSecret: "debug-test-secret-32-bytes!!!!!!",
	}
	dProvs, dKeys := dbgCfg.ToProtocolProvidersAndKeys()
	dbgPool, err := store.NewPool(dbgCfg.Mode, dbgDir, vault.DeriveKey([]byte(dbgCfg.EmbedSecret), "vault"), dProvs, dKeys, dbgCfg.EffectiveRouting(dProvs))
	if err != nil {
		t.Fatal(err)
	}
	defer dbgPool.CloseAll()
	dbgSrv := NewServer(dbgCfg, dbgPool, nil, auth.NewTokenSigner([]byte(dbgCfg.EmbedSecret)), "")
	defer dbgSrv.Agent.Shutdown(context.Background())
	defer dbgSrv.Channels.Shutdown()
	dbgTS := httptest.NewServer(dbgSrv.Handler())
	defer dbgTS.Close()

	if st, body := getBody(dbgTS.URL + "/v1/bootstrap"); st != 200 || !strings.Contains(body, `"debugMode":true`) {
		t.Fatalf("debug bootstrap must contain debugMode:true: %d %s", st, body)
	}
	if st, body := getBody(dbgTS.URL + "/v1/models/providers"); st != 200 || !strings.Contains(body, `"faux"`) {
		t.Fatalf("debug providers must contain faux: %d %s", st, body)
	}
	if st, body := postBody(http.MethodPut, dbgTS.URL+"/v1/channels/feishu/config", `{"mode":"mock"}`); st != http.StatusOK || !strings.Contains(body, `"mockAllowed":true`) {
		t.Fatalf("debug PUT mock must return 200 with mockAllowed:true, got %d %s", st, body)
	}
}
