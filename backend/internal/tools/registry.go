// Package tools provides workspace-confined file/search tools, the
// Oppi-hardened shell tool (300s default timeout, detached bg mode, \r progress
// collapse, head+tail truncation with spilled log), and public web fetch with
// SSRF protection. CodeMode/rquickjs is intentionally excluded in v2.
package tools

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/protocol"
)

const (
	DefaultShellTimeout = 45 * time.Second
	MaxOutputPreview    = 16 * 1024
	MaxFetchRunes       = 12000
	HeadKeepBytes       = 6 * 1024
	TailKeepBytes       = 8 * 1024
)

type SandboxError struct {
	Message string
}

func (e SandboxError) Error() string { return e.Message }

// isWithinRoot reports whether cleaned candidate lies strictly within absRoot.
func isWithinRoot(absRoot, joined string) (string, bool) {
	rel, err := filepath.Rel(absRoot, joined)
	if err != nil {
		return "", false
	}
	if rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return "", false
	}
	return rel, true
}

func checkSymlinkBoundary(absRoot, joined string) error {
	realRoot, err := filepath.EvalSymlinks(absRoot)
	if err != nil {
		realRoot = absRoot
	}
	// Check every ancestor component inside absRoot for symlinks AND Windows NTFS
	// directory junctions (which Go's EvalSymlinks handles differently on some builds).
	if rel, ok := isWithinRoot(absRoot, joined); ok && rel != "." {
		cur := absRoot
		for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
			if part == "" || part == "." {
				continue
			}
			cur = filepath.Join(cur, part)
			if target, rerr := os.Readlink(cur); rerr == nil && target != "" {
				resolved := target
				if !filepath.IsAbs(resolved) {
					resolved = filepath.Join(filepath.Dir(cur), resolved)
				}
				resolved = filepath.Clean(resolved)
				if rr, e := filepath.EvalSymlinks(resolved); e == nil {
					resolved = rr
				}
				if _, within := isWithinRoot(realRoot, resolved); !within {
					return SandboxError{Message: "symlink escapes workspace root"}
				}
			}
		}
	}
	// Walk upward to the deepest existing ancestor so brand-new files inside an
	// escaping symlink directory are also blocked.
	probe := joined
	for {
		realProbe, err := filepath.EvalSymlinks(probe)
		if err == nil {
			if _, ok := isWithinRoot(realRoot, realProbe); !ok {
				return SandboxError{Message: "symlink escapes workspace root"}
			}
			return nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return SandboxError{Message: "cannot verify symlink boundary"}
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return nil
		}
		probe = parent
	}
}

// ResolveSafePath confines rel/abs paths strictly inside root (blocking traversal
// and symlinks pointing outside root, without rejecting filenames like "..notes.txt").
func ResolveSafePath(root, target string) (string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	t := strings.TrimSpace(target)
	if t == "" {
		return absRoot, nil
	}
	var joined string
	if filepath.IsAbs(t) {
		joined = filepath.Clean(t)
	} else {
		joined = filepath.Clean(filepath.Join(absRoot, t))
	}
	if _, ok := isWithinRoot(absRoot, joined); !ok {
		return "", SandboxError{Message: fmt.Sprintf("path %q escapes workspace root", target)}
	}
	if err := checkSymlinkBoundary(absRoot, joined); err != nil {
		return "", SandboxError{Message: fmt.Sprintf("path %q %s", target, err.Error())}
	}
	return joined, nil
}

func resolveRelForOpenRoot(root, target string) (absRoot, rel string, err error) {
	absRoot, err = filepath.Abs(root)
	if err != nil {
		return "", "", err
	}
	full, err := ResolveSafePath(absRoot, target)
	if err != nil {
		return "", "", err
	}
	r, ok := isWithinRoot(absRoot, full)
	if !ok {
		return "", "", SandboxError{Message: fmt.Sprintf("path %q escapes workspace root", target)}
	}
	return absRoot, r, nil
}

func IsSensitivePath(p string) bool {
	lc := strings.ToLower(filepath.ToSlash(p))
	base := filepath.Base(lc)
	for _, pat := range []string{".env", "id_rsa", "id_ed25519", ".pem", ".key", "secrets.json", "credentials.json"} {
		if base == pat || strings.HasSuffix(base, pat) || strings.Contains(lc, "/"+pat) {
			return true
		}
	}
	return false
}

// ReadFile reads a UTF-8 workspace file via Go os.OpenRoot with optional 1-indexed line slicing.
func ReadFile(root, target string, startLine, endLine int) (string, error) {
	absRoot, rel, err := resolveRelForOpenRoot(root, target)
	if err != nil {
		return "", err
	}
	if IsSensitivePath(rel) {
		return "", SandboxError{Message: fmt.Sprintf("access to sensitive file %q denied", target)}
	}
	osRoot, err := os.OpenRoot(absRoot)
	if err != nil {
		return "", err
	}
	defer osRoot.Close()
	b, err := osRoot.ReadFile(rel)
	if err != nil {
		return "", err
	}
	txt := string(bytes.TrimPrefix(b, []byte{0xEF, 0xBB, 0xBF}))
	if startLine <= 0 && endLine <= 0 {
		return truncateHeadTail(txt, absRoot, "read"), nil
	}
	lines := strings.Split(txt, "\n")
	if startLine <= 0 {
		startLine = 1
	}
	if endLine <= 0 || endLine > len(lines) {
		endLine = len(lines)
	}
	if startLine > len(lines) {
		return "", nil
	}
	return strings.Join(lines[startLine-1:endLine], "\n"), nil
}

func WriteFile(root, target, content string) (string, error) {
	absRoot, rel, err := resolveRelForOpenRoot(root, target)
	if err != nil {
		return "", err
	}
	if IsSensitivePath(rel) {
		return "", SandboxError{Message: fmt.Sprintf("writing sensitive file %q denied", target)}
	}
	osRoot, err := os.OpenRoot(absRoot)
	if err != nil {
		return "", err
	}
	defer osRoot.Close()
	if dir := filepath.Dir(rel); dir != "." && dir != "" {
		if err := osRoot.MkdirAll(dir, 0o755); err != nil {
			return "", err
		}
	}
	if err := osRoot.WriteFile(rel, []byte(content), 0o644); err != nil {
		return "", err
	}
	return fmt.Sprintf("wrote %d bytes to %s", len(content), target), nil
}

type EditOp struct {
	Old string `json:"old"`
	New string `json:"new"`
}

// ApplyEdits performs atomic multi-edit replacement via os.OpenRoot with rollback and returns a compact diff.
func ApplyEdits(root, target string, ops []EditOp) (string, error) {
	if len(ops) == 0 {
		return "", errors.New("edits must not be empty")
	}
	absRoot, rel, err := resolveRelForOpenRoot(root, target)
	if err != nil {
		return "", err
	}
	if IsSensitivePath(rel) {
		return "", SandboxError{Message: fmt.Sprintf("editing sensitive file %q denied", target)}
	}
	osRoot, err := os.OpenRoot(absRoot)
	if err != nil {
		return "", err
	}
	defer osRoot.Close()
	raw, err := osRoot.ReadFile(rel)
	if err != nil {
		return "", err
	}
	orig := string(raw)
	cur := orig
	var diff strings.Builder
	for i, op := range ops {
		if op.Old == "" {
			return "", fmt.Errorf("edit[%d]: old text must not be empty", i)
		}
		if !strings.Contains(cur, op.Old) {
			return "", fmt.Errorf("edit[%d]: target text not found in %s", i, target)
		}
		cur = strings.Replace(cur, op.Old, op.New, 1)
		fmt.Fprintf(&diff, "@@ edit %d @@\n-%s\n+%s\n", i+1, op.Old, op.New)
	}
	if err := osRoot.WriteFile(rel, []byte(cur), 0o644); err != nil {
		_ = osRoot.WriteFile(rel, raw, 0o644)
		return "", err
	}
	return diff.String(), nil
}

func ListDir(root, target string) ([]string, error) {
	absRoot, rel, err := resolveRelForOpenRoot(root, target)
	if err != nil {
		return nil, err
	}
	osRoot, err := os.OpenRoot(absRoot)
	if err != nil {
		return nil, err
	}
	defer osRoot.Close()
	f, err := osRoot.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		name := e.Name()
		if e.IsDir() {
			name += "/"
		}
		out = append(out, name)
	}
	return out, nil
}

func FindFiles(root, glob string) ([]string, error) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	lcGlob := strings.ToLower(strings.TrimSpace(glob))
	var out []string
	err = filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || len(out) >= 200 {
			return nil
		}
		if d.IsDir() && (d.Name() == ".git" || d.Name() == "node_modules") {
			return filepath.SkipDir
		}
		if d.IsDir() {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			if checkSymlinkBoundary(absRoot, p) != nil {
				return nil
			}
		}
		rel, _ := filepath.Rel(absRoot, p)
		relSlash := filepath.ToSlash(rel)
		if lcGlob == "" || strings.Contains(strings.ToLower(relSlash), lcGlob) {
			out = append(out, relSlash)
		} else if matched, _ := filepath.Match(lcGlob, strings.ToLower(d.Name())); matched {
			out = append(out, relSlash)
		}
		return nil
	})
	return out, err
}

func GrepFiles(root, pattern string, maxHits int) ([]string, error) {
	if maxHits <= 0 {
		maxHits = 50
	}
	re, err := regexp.Compile(pattern)
	if err != nil {
		re = regexp.MustCompile(regexp.QuoteMeta(pattern))
	}
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return nil, err
	}
	osRoot, err := os.OpenRoot(absRoot)
	if err != nil {
		return nil, err
	}
	defer osRoot.Close()
	var hits []string
	_ = filepath.WalkDir(absRoot, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || len(hits) >= maxHits {
			if d != nil && d.IsDir() && (d.Name() == ".git" || d.Name() == "node_modules") {
				return filepath.SkipDir
			}
			return nil
		}
		rel, ok := isWithinRoot(absRoot, p)
		if !ok || IsSensitivePath(rel) {
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 && checkSymlinkBoundary(absRoot, p) != nil {
			return nil
		}
		info, err := d.Info()
		if err != nil || info.Size() > 2*1024*1024 {
			return nil
		}
		b, err := osRoot.ReadFile(rel)
		if err != nil || bytes.IndexByte(b, 0) >= 0 {
			return nil
		}
		for i, ln := range strings.Split(string(b), "\n") {
			if re.MatchString(ln) {
				hits = append(hits, fmt.Sprintf("%s:%d: %s", filepath.ToSlash(rel), i+1, strings.TrimSpace(ln)))
				if len(hits) >= maxHits {
					break
				}
			}
		}
		return nil
	})
	return hits, nil
}

type ShellResult struct {
	Output   string `json:"output"`
	ExitCode int    `json:"exitCode"`
	TimedOut bool   `json:"timedOut"`
	Detached bool   `json:"detached"`
	PID      int    `json:"pid,omitempty"`
	LogPath  string `json:"logPath,omitempty"`
}

func collapseCarriageReturns(s string) string {
	lines := strings.Split(s, "\n")
	for i, ln := range lines {
		ln = strings.TrimSuffix(ln, "\r")
		if idx := strings.LastIndexByte(ln, '\r'); idx >= 0 {
			ln = ln[idx+1:]
		}
		lines[i] = ln
	}
	return strings.Join(lines, "\n")
}

func truncateHeadTail(s, root, prefix string) string {
	if len(s) <= MaxOutputPreview {
		return s
	}
	logDir := filepath.Join(root, ".oka", "logs")
	_ = os.MkdirAll(logDir, 0o755)
	logPath := filepath.Join(logDir, fmt.Sprintf("%s_%s.log", prefix, uuid.NewString()[:8]))
	_ = os.WriteFile(logPath, []byte(s), 0o644)

	headEnd := HeadKeepBytes
	for headEnd > 0 && headEnd < len(s) && !utf8.RuneStart(s[headEnd]) {
		headEnd--
	}
	tailStart := len(s) - TailKeepBytes
	if tailStart < 0 {
		tailStart = 0
	}
	for tailStart < len(s) && !utf8.RuneStart(s[tailStart]) {
		tailStart++
	}
	head := s[:headEnd]
	tail := s[tailStart:]
	return fmt.Sprintf("%s\n\n... [truncated %d bytes; full output at %s] ...\n\n%s",
		head, max(0, tailStart-headEnd), logPath, tail)
}

var (
	scriptTagRe = regexp.MustCompile(`(?is)<script[^>]*>.*?</script>`)
	styleTagRe  = regexp.MustCompile(`(?is)<style[^>]*>.*?</style>`)
)

// CleanFetchedContent strips script/style/HTML tags and collapses whitespace
// for HTML responses, then truncates all outputs to maxRunes UTF-8 runes.
func CleanFetchedContent(contentType, raw string, maxRunes int) string {
	if maxRunes <= 0 {
		maxRunes = MaxFetchRunes
	}
	s := raw
	ct := strings.ToLower(contentType)
	trimmedLower := strings.ToLower(strings.TrimSpace(s))
	if strings.Contains(ct, "text/html") || strings.HasPrefix(trimmedLower, "<!doctype") || strings.HasPrefix(trimmedLower, "<html") {
		s = scriptTagRe.ReplaceAllString(s, " ")
		s = styleTagRe.ReplaceAllString(s, " ")
		s = htmlTagRe.ReplaceAllString(s, " ")
		s = html.UnescapeString(s)
		s = wsCollapseRe.ReplaceAllString(s, " ")
		s = strings.TrimSpace(s)
	}
	r := []rune(s)
	if len(r) > maxRunes {
		return string(r[:maxRunes]) + "\n...[truncated]"
	}
	return s
}

func FetchPublicURL(ctx context.Context, rawURL string, pol protocol.SandboxPolicy) (string, error) {
	if pol.DenyNetwork {
		return "", errors.New("network access denied by sandbox policy")
	}
	if err := ValidatePublicURL(rawURL); err != nil {
		return "", err
	}
	client := NewSafeHTTPClient(15 * time.Second)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return "", err
	}
	cleaned := CleanFetchedContent(resp.Header.Get("Content-Type"), string(b), MaxFetchRunes)
	return fmt.Sprintf("HTTP %d\n%s", resp.StatusCode, cleaned), nil
}

// ShortToolLabel returns a clean human-readable capsule label with zero call_xxx suffix.
func ShortToolLabel(toolName string) string {
	switch strings.ToLower(strings.TrimSpace(toolName)) {
	case "shell", "bash":
		return "执行命令"
	case "run_script":
		return "运行脚本"
	case "read_skill":
		return "阅读技能"
	case "read":
		return "读取文件"
	case "write":
		return "写入文件"
	case "edit":
		return "编辑文件"
	case "grep":
		return "搜索内容"
	case "find":
		return "查找文件"
	case "ls":
		return "列出目录"
	case "web_search":
		return "联网搜索"
	case "web_fetch":
		return "读取网页"
	case "manage_schedule":
		return "定时任务"
	case "manage_todo":
		return "待办管理"
	case "inspect_document":
		return "检查文档"
	case "create_office_doc":
		return "生成文档"
	case "publish_artifact":
		return "发布文件"
	case "discover_extensions":
		return "查找扩展"
	case "call_connector":
		return "调用连接器"
	case "react_message":
		return "回应消息"
	default:
		return strings.TrimSpace(toolName)
	}
}
