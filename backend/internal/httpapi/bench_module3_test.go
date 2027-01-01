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
	"sync/atomic"
	"testing"

	"github.com/wuonhai/oka/internal/auth"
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
