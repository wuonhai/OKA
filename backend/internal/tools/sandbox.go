package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/protocol"
)

type SandboxStatus struct {
	OS                string `json:"os"`
	Arch              string `json:"arch"`
	ConfiguredBackend string `json:"configuredBackend"`
	EffectiveBackend  string `json:"effectiveBackend"`
	BwrapAvailable    bool   `json:"bwrapAvailable"`
	BwrapHint         string `json:"bwrapHint,omitempty"`
	DockerAvailable   bool   `json:"dockerAvailable"`
	NodeAvailable     bool   `json:"nodeAvailable"`
	NodePath          string `json:"nodePath,omitempty"`
	NodeVersion       string `json:"nodeVersion,omitempty"`
	PythonAvailable   bool   `json:"pythonAvailable"`
	PythonPath        string `json:"pythonPath,omitempty"`
	PythonVersion     string `json:"pythonVersion,omitempty"`
	GoAvailable       bool   `json:"goAvailable,omitempty"`
	GoPath            string `json:"goPath,omitempty"`
	GoVersion         string `json:"goVersion,omitempty"`
	EnvSanitized      bool   `json:"envSanitized"`
	NetworkIsolation  string `json:"networkIsolation"`
}

type SandboxTestCheck struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Passed bool   `json:"passed"`
	Detail string `json:"detail"`
}

type SandboxTestResult struct {
	OK               bool               `json:"ok"`
	EffectiveBackend string             `json:"effectiveBackend"`
	RuntimeUsed      string             `json:"runtimeUsed"`
	DurationMs       int64              `json:"durationMs"`
	Checks           []SandboxTestCheck `json:"checks"`
}

func normalizeSandboxBackend(b string) string {
	switch strings.ToLower(strings.TrimSpace(b)) {
	case "", "auto":
		return "auto"
	case "bwrap":
		return "bwrap"
	case "restricted", "restricted_job_object":
		return "restricted"
	case "local":
		return "local"
	default:
		return "auto"
	}
}

var allowedSandboxEnvKeys = map[string]bool{
	"PATH":                   true,
	"PATHEXT":                true,
	"SYSTEMDRIVE":            true,
	"SYSTEMROOT":             true,
	"WINDIR":                 true,
	"COMSPEC":                true,
	"PROGRAMFILES":           true,
	"PROGRAMDATA":            true,
	"OS":                     true,
	"NUMBER_OF_PROCESSORS":   true,
	"PROCESSOR_ARCHITECTURE": true,
	"LANG":                   true,
	"LC_ALL":                 true,
	"TZ":                     true,
	"TERM":                   true,
}

// SanitizeEnv applies a strict allowlist (blocking PGPASSWORD, SSH_AUTH_SOCK,
// JWT_SIGNING, KUBECONFIG, GOOGLE_APPLICATION_CREDENTIALS, API keys, etc.),
// isolates HOME/USERPROFILE/TEMP/TMP into tmpDir, and merges explicit extra.
func SanitizeEnv(base []string, extra map[string]string, _ bool, tmpDir string) []string {
	out := make([]string, 0, 16+len(extra))
	seen := make(map[string]int, 16+len(extra))
	set := func(k, v string) {
		norm := strings.ToUpper(k)
		entry := k + "=" + v
		if idx, ok := seen[norm]; ok {
			out[idx] = entry
			return
		}
		seen[norm] = len(out)
		out = append(out, entry)
	}
	for _, kv := range base {
		k, v, ok := strings.Cut(kv, "=")
		if !ok {
			continue
		}
		if !allowedSandboxEnvKeys[strings.ToUpper(strings.TrimSpace(k))] {
			continue
		}
		set(k, v)
	}
	if strings.TrimSpace(tmpDir) != "" {
		appData := filepath.Join(tmpDir, "AppData", "Roaming")
		localAppData := filepath.Join(tmpDir, "AppData", "Local")
		_ = os.MkdirAll(tmpDir, 0o755)
		_ = os.MkdirAll(appData, 0o755)
		_ = os.MkdirAll(localAppData, 0o755)
		set("HOME", tmpDir)
		set("USERPROFILE", tmpDir)
		set("APPDATA", appData)
		set("LOCALAPPDATA", localAppData)
		set("TEMP", tmpDir)
		set("TMP", tmpDir)
	}
	for k, v := range extra {
		set(k, v)
	}
	return out
}

var destructiveCmdPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\s+(/(\*|\s|$)|~(\s|$)|\$HOME(\s|$))`),
	regexp.MustCompile(`(?i)\b(format\s+[a-z]:|diskpart\b|mkfs(\.[a-z0-9]+)?\b)`),
	regexp.MustCompile(`(?i)\bdd\s+.*\bof=/dev/`),
	regexp.MustCompile(`(?i)\b(shutdown|reboot|poweroff|stop-computer|restart-computer)\b`),
	regexp.MustCompile(`(?i)(remove-item\b.*-recurse.*-force.*\s+c:\\(\s|$)|rd\s+/s\s+/q\s+c:\\(\s|$)|del\s+/f\s+/s\s+/q\s+c:\\windows)`),
	regexp.MustCompile(`(?i)\breg\s+delete\s+hk(lm|cu)\\`),
	regexp.MustCompile(`:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:`),
	regexp.MustCompile(`(?i)\bchmod\s+(-[a-z]*R[a-z]*\s+)?777\s+/(\s|$)`),
}

// CheckApprovalSafety enforces pol.ApprovalMode against clearly destructive host commands.
func CheckApprovalSafety(command string, pol protocol.SandboxPolicy) error {
	mode := strings.ToLower(strings.TrimSpace(pol.ApprovalMode))
	if mode == "" {
		mode = "ask_unsafe"
	}
	if mode == "auto_allow" || mode == "allow" {
		return nil
	}
	for _, re := range destructiveCmdPatterns {
		if re.MatchString(command) {
			return fmt.Errorf("命令被沙箱安全策略拦截（approvalMode=%s）：检测到潜在高危宿主破坏操作，请确认目标路径或调整沙箱策略", mode)
		}
	}
	return nil
}

const nodeNetGuardSource = `'use strict';
const DENY_MSG = 'EACCES: network access denied by OKA sandbox policy';
function denyErr() {
  const e = new Error(DENY_MSG);
  e.code = 'EACCES';
  return e;
}
try {
  const net = require('net');
  if (net && net.Socket && net.Socket.prototype) {
    net.Socket.prototype.connect = function() {
      const err = denyErr();
      const cb = arguments[arguments.length - 1];
      if (typeof cb === 'function') {
        process.nextTick(() => this.emit('error', err));
        return this;
      }
      throw err;
    };
  }
} catch (_) {}
for (const modName of ['http', 'https']) {
  try {
    const m = require(modName);
    m.request = function() { throw denyErr(); };
    m.get = function() { throw denyErr(); };
  } catch (_) {}
}
try {
  const dns = require('dns');
  dns.lookup = function(...args) {
    const cb = args[args.length - 1];
    if (typeof cb === 'function') { process.nextTick(() => cb(denyErr())); return; }
    throw denyErr();
  };
  if (dns.promises && typeof dns.promises.lookup === 'function') {
    dns.promises.lookup = async function() { throw denyErr(); };
  }
} catch (_) {}
if (typeof globalThis.fetch === 'function') {
  globalThis.fetch = async function() { throw denyErr(); };
}
`

const pythonNetGuardSource = `import socket
import urllib.request

_DENY_MSG = "network access denied by OKA sandbox policy"

def _deny(*args, **kwargs):
    raise PermissionError(_DENY_MSG)

socket.socket.connect = _deny
socket.socket.connect_ex = _deny
socket.create_connection = _deny
socket.getaddrinfo = _deny
urllib.request.urlopen = _deny
`

// EnsureRuntimeGuards writes Node.js & Python network-blocking shims into <root>/.oka/sandbox_runtime.
func EnsureRuntimeGuards(root string) (nodeGuardPath, pyGuardDir string, err error) {
	dir := filepath.Join(root, ".oka", "sandbox_runtime")
	if err = os.MkdirAll(dir, 0o755); err != nil {
		return "", "", err
	}
	nodeGuardPath = filepath.Join(dir, "net_guard.cjs")
	if err = os.WriteFile(nodeGuardPath, []byte(nodeNetGuardSource), 0o644); err != nil {
		return "", "", err
	}
	pyGuardFile := filepath.Join(dir, "sitecustomize.py")
	if err = os.WriteFile(pyGuardFile, []byte(pythonNetGuardSource), 0o644); err != nil {
		return "", "", err
	}
	return nodeGuardPath, dir, nil
}

func formatNodeRequireOption(guardPath string) string {
	p := filepath.ToSlash(guardPath)
	if strings.ContainsAny(p, " \t") {
		return `--require="` + p + `"`
	}
	return `--require=` + p
}

func probeVersion(binPath string) (string, bool) {
	if strings.TrimSpace(binPath) == "" {
		return "", false
	}
	if runtime.GOOS == "windows" && strings.Contains(strings.ToLower(binPath), "windowsapps") {
		return "", false
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, binPath, "--version")
	cmd.Stdin = strings.NewReader("")
	out, err := cmd.CombinedOutput()
	if err != nil {
		return "", false
	}
	txt := strings.TrimSpace(string(out))
	if txt == "" {
		return "", false
	}
	lc := strings.ToLower(txt)
	if strings.Contains(lc, "microsoft store") || strings.Contains(lc, "windowsapps") {
		return "", false
	}
	firstLine, _, _ := strings.Cut(txt, "\n")
	return strings.TrimSpace(firstLine), true
}

func probeNode() (string, string, bool) {
	var cands []string
	if p, err := exec.LookPath("node"); err == nil {
		cands = append(cands, p)
	}
	if runtime.GOOS == "windows" {
		cands = append(cands,
			`C:\Program Files\nodejs\node.exe`,
			`C:\Program Files (x86)\nodejs\node.exe`,
		)
		if la := os.Getenv("LOCALAPPDATA"); la != "" {
			cands = append(cands, filepath.Join(la, "Programs", "nodejs", "node.exe"))
		}
	}
	seen := map[string]bool{}
	for _, c := range cands {
		if seen[c] {
			continue
		}
		seen[c] = true
		if st, err := os.Stat(c); err != nil || st.IsDir() {
			continue
		}
		if ver, ok := probeVersion(c); ok {
			return c, ver, true
		}
	}
	return "", "", false
}

func probePython() (string, string, bool) {
	names := []string{"python3", "python"}
	if runtime.GOOS == "windows" {
		names = []string{"python", "python3", "py"}
	}
	seen := map[string]bool{}
	for _, nm := range names {
		p, err := exec.LookPath(nm)
		if err != nil || seen[p] {
			continue
		}
		seen[p] = true
		if ver, ok := probeVersion(p); ok {
			return p, ver, true
		}
	}
	return "", "", false
}

func probeGo() (string, string, bool) {
	cands := []string{}
	if p, err := exec.LookPath("go"); err == nil {
		cands = append(cands, p)
	}
	if runtime.GOOS != "windows" {
		cands = append(cands, "/usr/local/go/bin/go")
	}
	seen := map[string]bool{}
	for _, c := range cands {
		if seen[c] {
			continue
		}
		seen[c] = true
		if st, err := os.Stat(c); err != nil || st.IsDir() {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		cmd := exec.CommandContext(ctx, c, "version")
		cmd.Stdin = strings.NewReader("")
		out, err := cmd.CombinedOutput()
		cancel()
		if err != nil {
			continue
		}
		first, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
		if first != "" {
			return c, strings.TrimSpace(first), true
		}
	}
	return "", "", false
}

var (
	bwrapProbeMu     sync.Mutex
	bwrapProbeAt     time.Time
	bwrapProbeOK     bool
	bwrapProbeReason string
)

func probeBwrap() (bool, string) {
	if runtime.GOOS != "linux" {
		return false, ""
	}
	bwrapProbeMu.Lock()
	if !bwrapProbeAt.IsZero() && time.Since(bwrapProbeAt) < 30*time.Second {
		ok, reason := bwrapProbeOK, bwrapProbeReason
		bwrapProbeMu.Unlock()
		return ok, reason
	}
	bwrapProbeMu.Unlock()

	bwrapPath, bwrapErr := exec.LookPath("bwrap")
	if bwrapErr != nil || bwrapPath == "" {
		reason := "未检测到 bubblewrap (bwrap)，可执行 sudo apt install bubblewrap 或 sudo dnf install bubblewrap 启用 Linux namespace 沙箱。"
		bwrapProbeMu.Lock()
		bwrapProbeAt, bwrapProbeOK, bwrapProbeReason = time.Now(), false, reason
		bwrapProbeMu.Unlock()
		return false, reason
	}

	args := []string{}
	if os.Geteuid() != 0 {
		args = append(args, "--unshare-user")
	} else {
		args = append(args, "--unshare-user-try")
	}
	args = append(args,
		"--unshare-pid",
		"--proc", "/proc",
		"--dev", "/dev",
		"--ro-bind", "/usr", "/usr",
		"--ro-bind-try", "/bin", "/bin",
		"--ro-bind-try", "/lib", "/lib",
		"--ro-bind-try", "/lib64", "/lib64",
		"--", "true",
	)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bwrapPath, args...)
	cmd.Stdin = strings.NewReader("")
	out, err := cmd.CombinedOutput()
	ok := err == nil
	reason := ""
	if !ok {
		detail := strings.TrimSpace(string(out))
		if detail == "" {
			detail = err.Error()
		}
		reason = fmt.Sprintf("检测到 bwrap，但内核/容器策略禁止创建沙箱 (%s)。Docker 请配置 security_opt: [apparmor:unconfined, seccomp:unconfined, systempaths:unconfined]。", detail)
	}
	bwrapProbeMu.Lock()
	bwrapProbeAt, bwrapProbeOK, bwrapProbeReason = time.Now(), ok, reason
	bwrapProbeMu.Unlock()
	return ok, reason
}

func DetectSandboxStatus(pol protocol.SandboxPolicy) SandboxStatus {
	cfgBackend := normalizeSandboxBackend(pol.Backend)
	bwrapAvail, bwrapHint := probeBwrap()
	_, dockerErr := exec.LookPath("docker")
	nodePath, nodeVer, nodeOK := probeNode()
	pyPath, pyVer, pyOK := probePython()
	goPath, goVer, goOK := probeGo()

	st := SandboxStatus{
		OS:                runtime.GOOS,
		Arch:              runtime.GOARCH,
		ConfiguredBackend: cfgBackend,
		BwrapAvailable:    bwrapAvail,
		BwrapHint:         bwrapHint,
		DockerAvailable:   dockerErr == nil,
		NodeAvailable:     nodeOK,
		NodePath:          nodePath,
		NodeVersion:       nodeVer,
		PythonAvailable:   pyOK,
		PythonPath:        pyPath,
		PythonVersion:     pyVer,
		GoAvailable:       goOK,
		GoPath:            goPath,
		GoVersion:         goVer,
		EnvSanitized:      true,
	}
	switch {
	case cfgBackend == "local":
		st.EffectiveBackend = "local"
		st.NetworkIsolation = "runtime_guard"
	case runtime.GOOS == "linux" && (cfgBackend == "bwrap" || (cfgBackend == "auto" && bwrapAvail)):
		st.EffectiveBackend = "bwrap"
		st.NetworkIsolation = "linux_netns_bwrap"
	case runtime.GOOS == "windows":
		st.EffectiveBackend = "restricted_job_object"
		st.NetworkIsolation = "runtime_guard"
	default:
		st.EffectiveBackend = "restricted"
		st.NetworkIsolation = "runtime_guard"
	}
	return st
}

func prepareSandboxEnv(root string, pol protocol.SandboxPolicy, baseEnv []string) (tmpDir string, env []string, useBwrap bool, err error) {
	cfgBackend := normalizeSandboxBackend(pol.Backend)
	if runtime.GOOS == "linux" && (cfgBackend == "bwrap" || (cfgBackend == "auto" && hasBwrap())) {
		useBwrap = true
	}
	tmpDir = filepath.Join(root, ".oka", "sandbox_tmp")
	if err = os.MkdirAll(tmpDir, 0o755); err != nil {
		return "", nil, false, err
	}
	extra := map[string]string{}
	if pol.DenyNetwork {
		nodeGuard, pyDir, gerr := EnsureRuntimeGuards(root)
		if gerr != nil {
			return "", nil, false, gerr
		}
		extra["NODE_OPTIONS"] = formatNodeRequireOption(nodeGuard)
		extra["PYTHONPATH"] = pyDir
		if useBwrap {
			extra["NODE_OPTIONS"] = "--require=/workspace/.oka/sandbox_runtime/net_guard.cjs"
			extra["PYTHONPATH"] = "/workspace/.oka/sandbox_runtime"
		}
	}
	envTmp := tmpDir
	if useBwrap {
		envTmp = "/workspace/.oka/sandbox_tmp"
	}
	env = SanitizeEnv(baseEnv, extra, pol.DenyNetwork, envTmp)
	return tmpDir, env, useBwrap, nil
}

func hasBwrap() bool {
	ok, _ := probeBwrap()
	return ok
}

func RunShellWithPolicy(ctx context.Context, root, command string, timeout time.Duration, detach bool, pol protocol.SandboxPolicy) (ShellResult, error) {
	cmdStr := strings.TrimSpace(command)
	if cmdStr == "" {
		return ShellResult{}, errors.New("shell command must not be empty")
	}
	if err := CheckApprovalSafety(cmdStr, pol); err != nil {
		return ShellResult{}, err
	}
	if timeout <= 0 {
		timeout = DefaultShellTimeout
	}
	_, env, useBwrap, err := prepareSandboxEnv(root, pol, os.Environ())
	if err != nil {
		return ShellResult{}, err
	}
	var prog string
	var args []string
	if runtime.GOOS == "windows" {
		prog = "powershell.exe"
		if pwshPath, err := exec.LookPath("pwsh"); err == nil && pwshPath != "" {
			prog = pwshPath
		}
		args = []string{"-NoLogo", "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", cmdStr}
	} else {
		prog = "sh"
		args = []string{"-c", cmdStr}
	}
	if detach {
		return runDetachedCommand(root, prog, args, env, useBwrap, pol)
	}
	return runSandboxedCommand(ctx, root, prog, args, env, timeout, useBwrap, pol)
}

func RunScriptWithPolicy(ctx context.Context, root, language, code string, timeout time.Duration, pol protocol.SandboxPolicy) (ShellResult, error) {
	lang := strings.ToLower(strings.TrimSpace(language))
	if strings.TrimSpace(code) == "" {
		return ShellResult{}, errors.New("script code must not be empty")
	}
	if err := CheckApprovalSafety(code, pol); err != nil {
		return ShellResult{}, err
	}
	if timeout <= 0 {
		timeout = DefaultShellTimeout
	}
	switch lang {
	case "shell", "sh", "bash", "powershell":
		return RunShellWithPolicy(ctx, root, code, timeout, false, pol)
	case "javascript", "js", "node":
		np, _, ok := probeNode()
		if !ok {
			return ShellResult{}, errors.New("Node.js runtime not found on host")
		}
		tmpDir, env, useBwrap, err := prepareSandboxEnv(root, pol, os.Environ())
		if err != nil {
			return ShellResult{}, err
		}
		name := "script_" + uuid.NewString()[:8] + ".cjs"
		sp := filepath.Join(tmpDir, name)
		if err := os.WriteFile(sp, []byte(code), 0o644); err != nil {
			return ShellResult{}, err
		}
		defer os.Remove(sp)
		target := sp
		if useBwrap {
			target = "/workspace/.oka/sandbox_tmp/" + name
		}
		return runSandboxedCommand(ctx, root, np, []string{target}, env, timeout, useBwrap, pol)
	case "python", "py":
		pp, _, ok := probePython()
		if !ok {
			return ShellResult{}, errors.New("Python runtime not found on host (Microsoft Store stub ignored)")
		}
		tmpDir, env, useBwrap, err := prepareSandboxEnv(root, pol, os.Environ())
		if err != nil {
			return ShellResult{}, err
		}
		name := "script_" + uuid.NewString()[:8] + ".py"
		sp := filepath.Join(tmpDir, name)
		if err := os.WriteFile(sp, []byte(code), 0o644); err != nil {
			return ShellResult{}, err
		}
		defer os.Remove(sp)
		target := sp
		if useBwrap {
			target = "/workspace/.oka/sandbox_tmp/" + name
		}
		return runSandboxedCommand(ctx, root, pp, []string{target}, env, timeout, useBwrap, pol)
	default:
		return ShellResult{}, fmt.Errorf("unsupported script language %q (allowed: javascript, python, shell)", language)
	}
}

func runDetachedCommand(root, prog string, args, env []string, useBwrap bool, pol protocol.SandboxPolicy) (ShellResult, error) {
	logDir := filepath.Join(root, ".oka", "logs")
	_ = os.MkdirAll(logDir, 0o755)
	logPath := filepath.Join(logDir, "bg_"+uuid.NewString()[:8]+".log")
	f, err := os.Create(logPath)
	if err != nil {
		return ShellResult{}, err
	}
	var cmd *exec.Cmd
	if useBwrap {
		bArgs := buildBwrapArgs(root, pol, env, prog, args)
		cmd = exec.Command("bwrap", bArgs...)
	} else {
		cmd = exec.Command(prog, args...)
		cmd.Env = env
	}
	cmd.Dir = root
	cmd.Stdin = nil
	cmd.Stdout = f
	cmd.Stderr = f
	if err := cmd.Start(); err != nil {
		_ = f.Close()
		return ShellResult{}, err
	}
	pid := cmd.Process.Pid
	go func() {
		_ = cmd.Wait()
		_ = f.Close()
	}()
	return ShellResult{
		Output:   fmt.Sprintf("started detached process pid=%d, log=%s", pid, logPath),
		Detached: true,
		PID:      pid,
		LogPath:  logPath,
	}, nil
}

func runSandboxedCommand(ctx context.Context, root, prog string, args, env []string, timeout time.Duration, useBwrap bool, pol protocol.SandboxPolicy) (ShellResult, error) {
	tctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var cmd *exec.Cmd
	if useBwrap {
		bArgs := buildBwrapArgs(root, pol, env, prog, args)
		cmd = exec.CommandContext(tctx, "bwrap", bArgs...)
	} else {
		cmd = exec.CommandContext(tctx, prog, args...)
		cmd.Env = env
	}
	cmd.Dir = root
	cmd.Stdin = nil
	cmd.WaitDelay = 3 * time.Second
	if runtime.GOOS == "windows" {
		cmd.Cancel = func() error {
			if cmd.Process == nil {
				return nil
			}
			_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid)).Run()
			return cmd.Process.Kill()
		}
	}
	var buf bytes.Buffer
	cmd.Stdout = &buf
	cmd.Stderr = &buf
	err := runCommandWithOSIsolation(cmd)
	collapsed := collapseCarriageReturns(buf.String())
	res := ShellResult{Output: truncateHeadTail(collapsed, root, "shell")}
	if errors.Is(tctx.Err(), context.DeadlineExceeded) {
		res.TimedOut = true
		res.ExitCode = -1
		return res, nil
	}
	if err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			res.ExitCode = ee.ExitCode()
			return res, nil
		}
		return res, err
	}
	return res, nil
}

func buildBwrapArgs(root string, pol protocol.SandboxPolicy, env []string, prog string, progArgs []string) []string {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		absRoot = root
	}
	args := []string{}
	if os.Geteuid() != 0 {
		args = append(args, "--unshare-user")
	} else {
		args = append(args, "--unshare-user-try")
	}
	args = append(args,
		"--unshare-pid",
		"--unshare-ipc",
		"--unshare-uts",
		"--unshare-cgroup-try",
		"--die-with-parent",
		"--new-session",
	)
	if pol.DenyNetwork {
		args = append(args, "--unshare-net")
	}
	args = append(args,
		"--cap-drop", "ALL",
		"--ro-bind", "/usr", "/usr",
		"--ro-bind-try", "/bin", "/bin",
		"--ro-bind-try", "/lib", "/lib",
		"--ro-bind-try", "/lib64", "/lib64",
		"--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
		"--ro-bind-try", "/etc/ca-certificates.conf", "/etc/ca-certificates.conf",
		"--ro-bind-try", "/etc/resolv.conf", "/etc/resolv.conf",
		"--ro-bind-try", "/etc/ssl/certs", "/etc/ssl/certs",
		"--ro-bind-try", "/etc/localtime", "/etc/localtime",
		"--ro-bind-try", "/etc/nsswitch.conf", "/etc/nsswitch.conf",
		"--proc", "/proc",
		"--dev", "/dev",
		"--tmpfs", "/tmp",
		"--bind", absRoot, "/workspace",
		"--chdir", "/workspace",
		"--clearenv",
	)
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
			args = append(args, "--setenv", k, v)
		}
	}
	args = append(args, "--", prog)
	args = append(args, progArgs...)
	return args
}

// RunSandboxSelfTest executes 3 live checks inside the tenant sandbox.
func RunSandboxSelfTest(ctx context.Context, root string, pol protocol.SandboxPolicy) SandboxTestResult {
	start := time.Now()
	st := DetectSandboxStatus(pol)
	parentEnv := append(os.Environ(), "OKA_SANDBOX_SECRET_CANARY=top_secret_123")
	tmpDir, env, useBwrap, prepErr := prepareSandboxEnv(root, pol, parentEnv)
	checks := make([]SandboxTestCheck, 0, 3)
	if prepErr != nil {
		return SandboxTestResult{
			OK: false, EffectiveBackend: st.EffectiveBackend, DurationMs: time.Since(start).Milliseconds(),
			Checks: []SandboxTestCheck{{ID: "workspace_exec", Name: "沙箱初始化", Passed: false, Detail: prepErr.Error()}},
		}
	}

	runtimeUsed := "shell"
	runProbe := func(jsCode, pyCode, shCode string) (ShellResult, error) {
		switch {
		case st.NodeAvailable:
			runtimeUsed = "node"
			sp := filepath.Join(tmpDir, "selftest_"+uuid.NewString()[:8]+".cjs")
			if err := os.WriteFile(sp, []byte(jsCode), 0o644); err != nil {
				return ShellResult{}, err
			}
			defer os.Remove(sp)
			target := sp
			if useBwrap {
				target = "/workspace/.oka/sandbox_tmp/" + filepath.Base(sp)
			}
			return runSandboxedCommand(ctx, root, st.NodePath, []string{target}, env, 15*time.Second, useBwrap, pol)
		case st.PythonAvailable:
			runtimeUsed = "python"
			sp := filepath.Join(tmpDir, "selftest_"+uuid.NewString()[:8]+".py")
			if err := os.WriteFile(sp, []byte(pyCode), 0o644); err != nil {
				return ShellResult{}, err
			}
			defer os.Remove(sp)
			target := sp
			if useBwrap {
				target = "/workspace/.oka/sandbox_tmp/" + filepath.Base(sp)
			}
			return runSandboxedCommand(ctx, root, st.PythonPath, []string{target}, env, 15*time.Second, useBwrap, pol)
		default:
			runtimeUsed = "shell"
			if runtime.GOOS == "windows" {
				return runSandboxedCommand(ctx, root, "powershell.exe", []string{"-NoProfile", "-NonInteractive", "-Command", shCode}, env, 15*time.Second, false, pol)
			}
			return runSandboxedCommand(ctx, root, "sh", []string{"-c", shCode}, env, 15*time.Second, useBwrap, pol)
		}
	}

	// 1. workspace_exec
	r1, err1 := runProbe(
		`console.log('OKA_EXEC_OK:' + (6 * 7));`,
		`print('OKA_EXEC_OK:' + str(6 * 7))`,
		func() string {
			if runtime.GOOS == "windows" {
				return `Write-Output ("OKA_EXEC_OK:" + (6 * 7))`
			}
			return `echo "OKA_EXEC_OK:$((6 * 7))"`
		}(),
	)
	c1 := SandboxTestCheck{ID: "workspace_exec", Name: "工作区隔离执行"}
	if err1 == nil && r1.ExitCode == 0 && strings.Contains(r1.Output, "OKA_EXEC_OK:42") {
		c1.Passed = true
		c1.Detail = fmt.Sprintf("runtime=%s 输出校验通过 (42)", runtimeUsed)
	} else {
		c1.Detail = fmt.Sprintf("执行失败: err=%v exit=%d out=%s", err1, r1.ExitCode, strings.TrimSpace(r1.Output))
	}
	checks = append(checks, c1)

	// 2. secret_env_isolation
	r2, err2 := runProbe(
		`console.log('CANARY=' + (process.env.OKA_SANDBOX_SECRET_CANARY || 'MISSING'));`,
		`import os; print('CANARY=' + os.environ.get('OKA_SANDBOX_SECRET_CANARY', 'MISSING'))`,
		func() string {
			if runtime.GOOS == "windows" {
				return `if ($env:OKA_SANDBOX_SECRET_CANARY) { Write-Output ("CANARY=" + $env:OKA_SANDBOX_SECRET_CANARY) } else { Write-Output "CANARY=MISSING" }`
			}
			return `echo "CANARY=${OKA_SANDBOX_SECRET_CANARY:-MISSING}"`
		}(),
	)
	c2 := SandboxTestCheck{ID: "secret_env_isolation", Name: "密钥环境变量清洗"}
	if err2 == nil && r2.ExitCode == 0 && strings.Contains(r2.Output, "CANARY=MISSING") && !strings.Contains(r2.Output, "top_secret_123") {
		c2.Passed = true
		c2.Detail = "子进程无法读取注入的 OKA_SANDBOX_SECRET_CANARY"
	} else {
		c2.Detail = fmt.Sprintf("环境变量可能泄露: err=%v out=%s", err2, strings.TrimSpace(r2.Output))
	}
	checks = append(checks, c2)

	// 3. network_policy
	c3 := SandboxTestCheck{ID: "network_policy", Name: "网络隔离策略"}
	if !pol.DenyNetwork {
		c3.Passed = true
		c3.Detail = "当前策略允许外网访问 (denyNetwork=false)"
	} else {
		r3, err3 := runProbe(
			`(async()=>{try{await fetch('https://example.com');console.log('NET_ALLOWED');}catch(e){console.log('NET_BLOCKED:'+String(e.message||e));}})();`,
			`import urllib.request
try:
    urllib.request.urlopen('https://example.com', timeout=3)
    print('NET_ALLOWED')
except Exception as e:
    print('NET_BLOCKED:' + str(e))`,
			func() string {
				if runtime.GOOS == "windows" {
					return `try { Invoke-WebRequest -Uri 'https://example.com' -TimeoutSec 3 -UseBasicParsing | Out-Null; Write-Output 'NET_ALLOWED' } catch { Write-Output ('NET_BLOCKED:' + $_.Exception.Message) }`
				}
				return `curl -m 3 -sSf https://example.com >/dev/null 2>&1 && echo NET_ALLOWED || echo NET_BLOCKED`
			}(),
		)
		if err3 == nil && strings.Contains(r3.Output, "NET_BLOCKED") && !strings.Contains(r3.Output, "NET_ALLOWED") {
			c3.Passed = true
			c3.Detail = strings.TrimSpace(r3.Output)
		} else {
			c3.Detail = fmt.Sprintf("断网策略未生效: err=%v out=%s", err3, strings.TrimSpace(r3.Output))
		}
	}
	checks = append(checks, c3)

	allOK := true
	for _, ch := range checks {
		if !ch.Passed {
			allOK = false
		}
	}
	return SandboxTestResult{
		OK:               allOK,
		EffectiveBackend: st.EffectiveBackend,
		RuntimeUsed:      runtimeUsed,
		DurationMs:       time.Since(start).Milliseconds(),
		Checks:           checks,
	}
}
