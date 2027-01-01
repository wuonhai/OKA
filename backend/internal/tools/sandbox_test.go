package tools

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestSandboxEnvApprovalStatusAndRuntime(t *testing.T) {
	dir := t.TempDir()
	tmp := t.TempDir()

	// 1. SanitizeEnv strips secrets & proxies when denyNetwork=true
	env := SanitizeEnv([]string{
		"PATH=/usr/bin",
		"OKA_EMBED_SECRET=abc",
		"DEEPSEEK_API_KEY=sk-123",
		"OPENAI_API_KEY=sk-456",
		"GITHUB_TOKEN=ghp_123",
		"AWS_SECRET_ACCESS_KEY=aws",
		"DATABASE_URL=postgres://x",
		"MY_CUSTOM_PASSWORD=pw",
		"HTTP_PROXY=http://127.0.0.1:8080",
	}, nil, true, tmp)
	joined := strings.Join(env, "\n")
	for _, leaked := range []string{"OKA_EMBED_SECRET", "DEEPSEEK_API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "AWS_SECRET_ACCESS_KEY", "DATABASE_URL", "MY_CUSTOM_PASSWORD", "HTTP_PROXY"} {
		if strings.Contains(joined, leaked) {
			t.Fatalf("SanitizeEnv leaked %s in:\n%s", leaked, joined)
		}
	}
	if !strings.Contains(joined, "PATH=/usr/bin") || !strings.Contains(joined, "HOME="+tmp) {
		t.Fatalf("SanitizeEnv missing PATH or isolated HOME: %s", joined)
	}

	// 2. Approval safety blocks destructive host commands in strict/ask_unsafe
	if err := CheckApprovalSafety("rm -rf /", protocol.SandboxPolicy{ApprovalMode: "ask_unsafe"}); err == nil {
		t.Fatal("expected rm -rf / to be blocked")
	}
	if err := CheckApprovalSafety("echo safe", protocol.SandboxPolicy{ApprovalMode: "ask_unsafe"}); err != nil {
		t.Fatalf("unexpected block on safe command: %v", err)
	}

	// 3. DetectSandboxStatus reports OS, backend, envSanitized
	st := DetectSandboxStatus(protocol.DefaultSandboxPolicy())
	if !st.EnvSanitized || st.EffectiveBackend == "" || st.NetworkIsolation == "" {
		t.Fatalf("unexpected sandbox status: %+v", st)
	}

	// Verify buildBwrapArgs includes user namespace flag and Debian /etc bindings
	bArgs := buildBwrapArgs(dir, protocol.SandboxPolicy{Backend: "bwrap", DenyNetwork: true}, []string{"PATH=/usr/bin"}, "sh", []string{"-c", "true"})
	bJoined := strings.Join(bArgs, " ")
	if !strings.Contains(bJoined, "--unshare-user") {
		t.Fatalf("expected --unshare-user or --unshare-user-try in bwrap args: %s", bJoined)
	}
	for _, want := range []string{"/etc/alternatives", "/etc/ca-certificates.conf", "--unshare-net"} {
		if !strings.Contains(bJoined, want) {
			t.Fatalf("expected %s in bwrap args: %s", want, bJoined)
		}
	}

	// 4. Live self-test with DenyNetwork=true (uses node if available)
	polDeny := protocol.SandboxPolicy{Backend: "auto", DenyNetwork: true, ApprovalMode: "ask_unsafe"}
	res := RunSandboxSelfTest(context.Background(), dir, polDeny)
	if len(res.Checks) != 3 {
		t.Fatalf("expected 3 self-test checks, got %+v", res)
	}
	if st.NodeAvailable {
		if !res.OK {
			t.Fatalf("expected sandbox self-test with node to pass under denyNetwork=true, got %+v", res)
		}
		// Direct run_script JS execution & network block
		jsOut, err := RunScriptWithPolicy(context.Background(), dir, "javascript", `console.log("JS_SUM=" + (19 + 23));`, 10*time.Second, polDeny)
		if err != nil || jsOut.ExitCode != 0 || !strings.Contains(jsOut.Output, "JS_SUM=42") {
			t.Fatalf("run_script javascript failed: %+v err=%v", jsOut, err)
		}
		jsNet, err := RunScriptWithPolicy(context.Background(), dir, "javascript", `(async()=>{try{await fetch("https://example.com");console.log("ALLOW");}catch(e){console.log("BLOCK:"+e.message);}})();`, 10*time.Second, polDeny)
		if err != nil || !strings.Contains(jsNet.Output, "BLOCK:") || strings.Contains(jsNet.Output, "ALLOW") {
			t.Fatalf("expected JS net_guard block, got %+v err=%v", jsNet, err)
		}
	}
}
