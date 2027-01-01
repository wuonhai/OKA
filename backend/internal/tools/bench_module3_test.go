package tools

import (
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestSandbox_SymlinkEscape_SensitivePath_EnvAllowlist_And_ProcessKill(t *testing.T) {
	ws := t.TempDir()
	outside := t.TempDir()
	secretFile := filepath.Join(outside, "outside.txt")
	if err := os.WriteFile(secretFile, []byte("TOP SECRET"), 0o644); err != nil {
		t.Fatal(err)
	}

	// 1) Filenames starting with ".." that stay inside workspace MUST be allowed
	if _, err := WriteFile(ws, "..notes.txt", "safe double-dot filename"); err != nil {
		t.Fatalf("..notes.txt wrongly rejected: %v", err)
	}
	if txt, err := ReadFile(ws, "..notes.txt", 0, 0); err != nil || txt != "safe double-dot filename" {
		t.Fatalf("unexpected ..notes.txt read: %q err=%v", txt, err)
	}

	// 2) Sensitive files blocked on ReadFile / WriteFile / ApplyEdits / GrepFiles
	for _, sens := range []string{".env", "id_rsa", "server.pem", "priv.key", "secrets.json"} {
		_ = os.WriteFile(filepath.Join(ws, sens), []byte("SENSITIVE_TOKEN_XYZ"), 0o644)
		if _, err := ReadFile(ws, sens, 0, 0); err == nil {
			t.Fatalf("ReadFile allowed sensitive file %q", sens)
		}
		if _, err := WriteFile(ws, sens, "overwrite"); err == nil {
			t.Fatalf("WriteFile allowed sensitive file %q", sens)
		}
		if _, err := ApplyEdits(ws, sens, []EditOp{{Old: "SENSITIVE", New: "X"}}); err == nil {
			t.Fatalf("ApplyEdits allowed sensitive file %q", sens)
		}
	}
	if hits, err := GrepFiles(ws, "SENSITIVE_TOKEN_XYZ", 10); err != nil || len(hits) != 0 {
		t.Fatalf("GrepFiles leaked sensitive files: %v err=%v", hits, err)
	}

	// 3) Symlink escape blocked (falling back to NTFS directory junction on unprivileged Windows)
	linkPath := filepath.Join(ws, "escape_link.txt")
	if err := os.Symlink(secretFile, linkPath); err == nil {
		if _, err := ResolveSafePath(ws, "escape_link.txt"); err == nil {
			t.Fatal("ResolveSafePath allowed escaping symlink")
		}
		if _, err := ReadFile(ws, "escape_link.txt", 0, 0); err == nil {
			t.Fatal("ReadFile allowed escaping symlink")
		}
	} else if runtime.GOOS == "windows" {
		juncDir := filepath.Join(ws, "escape_dir")
		if jerr := exec.Command("cmd", "/c", "mklink", "/J", juncDir, outside).Run(); jerr == nil {
			defer os.Remove(juncDir)
			if _, err := ResolveSafePath(ws, "escape_dir/outside.txt"); err == nil {
				t.Fatal("ResolveSafePath allowed escaping NTFS junction")
			}
			if _, err := ReadFile(ws, "escape_dir/outside.txt", 0, 0); err == nil {
				t.Fatal("ReadFile allowed escaping NTFS junction")
			}
		} else {
			t.Logf("symlink and junction creation skipped on Windows: symlink=%v junction=%v", err, jerr)
		}
	} else {
		t.Logf("symlink creation skipped on OS: %v", err)
	}

	// 4) UTF-8 safe truncateHeadTail never splits CJK runes
	cjk := strings.Repeat("财", 10000)
	trunc := truncateHeadTail(cjk, ws, "utf8")
	if !utf8.ValidString(trunc) {
		t.Fatal("truncateHeadTail produced invalid UTF-8!")
	}

	// 5) Strict SanitizeEnv allowlist
	baseEnv := []string{
		"PATH=/usr/bin",
		"LANG=en_US.UTF-8",
		"PGPASSWORD=supersecret",
		"SSH_AUTH_SOCK=/tmp/agent.sock",
		"JWT_SIGNING=abc",
		"KUBECONFIG=/home/u/.kube/config",
		"GOOGLE_APPLICATION_CREDENTIALS=/creds.json",
		"DEEPSEEK_API_KEY=sk-123",
	}
	sanitized := SanitizeEnv(baseEnv, nil, true, filepath.Join(ws, ".oka", "tmp"))
	joined := strings.Join(sanitized, "\n")
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "LANG=en_US.UTF-8") {
		t.Fatalf("allowlisted env dropped: %s", joined)
	}
	for _, forbid := range []string{"PGPASSWORD", "SSH_AUTH_SOCK", "JWT_SIGNING", "KUBECONFIG", "GOOGLE_APPLICATION_CREDENTIALS", "DEEPSEEK_API_KEY"} {
		if strings.Contains(joined, forbid) {
			t.Fatalf("secret env %s leaked in SanitizeEnv: %s", forbid, joined)
		}
	}

	// 6) Process kill on timeout
	sleepCmd := "sleep 10"
	if runtime.GOOS == "windows" {
		sleepCmd = "Start-Sleep -Seconds 10"
	}
	start := time.Now()
	res, err := RunShellWithPolicy(context.Background(), ws, sleepCmd, 400*time.Millisecond, false, protocol.DefaultSandboxPolicy())
	dur := time.Since(start)
	if err != nil || !res.TimedOut {
		t.Fatalf("expected timedOut=true, got %+v err=%v", res, err)
	}
	if dur > 5*time.Second {
		t.Fatalf("timeout kill took too long: %s", dur)
	}
}

func TestSSRF_DialerAndRedirect(t *testing.T) {
	// Blocked literal IPs & IPv4-mapped IPv6 & CGNAT Aliyun metadata
	for _, ipStr := range []string{
		"127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"169.254.169.254",
		"100.100.100.200",
		"::1",
		"::ffff:127.0.0.1",
		"::ffff:100.100.100.200",
		"0.0.0.0",
	} {
		ip := net.ParseIP(ipStr)
		if !IsBlockedIP(ip) {
			t.Fatalf("expected IP %s blocked", ipStr)
		}
	}
	if IsBlockedIP(net.ParseIP("8.8.8.8")) {
		t.Fatal("public IP 8.8.8.8 wrongly blocked")
	}

	// Live loopback server blocked by SafeHTTPClient dialer
	loop := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("internal"))
	}))
	defer loop.Close()

	client := NewSafeHTTPClient(5 * time.Second)
	if _, err := client.Get(loop.URL); err == nil {
		t.Fatal("SafeHTTPClient allowed direct request to loopback server")
	}

	// 302 redirect to loopback rejected by CheckRedirect
	reqRedirect, _ := http.NewRequest(http.MethodGet, loop.URL, nil)
	viaReq, _ := http.NewRequest(http.MethodGet, "https://example.com/start", nil)
	if err := client.CheckRedirect(reqRedirect, []*http.Request{viaReq}); err == nil {
		t.Fatal("SafeHTTPClient CheckRedirect allowed 302 to loopback")
	}

	// Cross-origin redirect strips Authorization header
	reqPublic, _ := http.NewRequest(http.MethodGet, "https://other.example.org/next", nil)
	reqPublic.Header.Set("Authorization", "Bearer secret-tok")
	if err := client.CheckRedirect(reqPublic, []*http.Request{viaReq}); err != nil {
		t.Fatalf("public redirect unexpectedly failed: %v", err)
	}
	if reqPublic.Header.Get("Authorization") != "" {
		t.Fatal("expected Authorization stripped on cross-origin redirect")
	}
}

func BenchmarkSandbox_ExecOverhead(b *testing.B) {
	ws := b.TempDir()
	pol := protocol.DefaultSandboxPolicy()
	cmd := "echo ok"
	if runtime.GOOS == "windows" {
		cmd = "Write-Output ok"
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, err := RunShellWithPolicy(context.Background(), ws, cmd, 10*time.Second, false, pol)
		if err != nil || res.ExitCode != 0 {
			b.Fatalf("sandbox exec failed: %+v err=%v", res, err)
		}
	}
}
