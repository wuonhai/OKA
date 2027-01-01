package agent

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

const (
	SafetySafe           = "safe"
	SafetyUnsafeExternal = "unsafe_external"

	PhaseIntentCommitted = "intent_committed"
	PhaseCompleted       = "completed"
	PhaseFailed          = "failed"

	MaxToolOutputBytes = 16 * 1024
)

// StaticSystemPrompt is 100% byte-stable across turns, renames, skills toggles,
// memory updates, and timestamps so KV-Cache prefix hit rate stays maximized.
const StaticSystemPrompt = `你是 OKA，一名高效、简洁、可靠的个人智能助手。
请始终遵循最新用户消息尾部 <system-reminder> 中的身份设定、已启用技能与记忆提示（如果提供）。

可用核心工具：
- web_search：联网搜索公开实时信息（无需 API Key）。
- web_fetch：读取公网 HTTP(S) 网页正文。
- inspect_document：读取上传附件（upload_id）或工作区文档；PDF 按页分页（0-based offset，默认 5 页，支持 [Page N] 全文检索）、PPTX 按幻灯片分页与 [Slide N] 检索、DOCX 支持表格/标题/页眉脚注与按行分页、XLSX 支持全工作表流式检索（无 200 行截断），CSV/MD/TXT 支持流式检索与分页。
- 结果先给简明结论，适合对比的数据可附标准 Markdown 表格，写清列名和单位。不要输出界面代码、图表协议或控件 JSON，展示由客户端处理。
- create_office_doc：生成并发布 md/txt/csv/xlsx/docx/pdf 文档到资源库与聊天卡片。
- publish_artifact：将工作区已有文件发布到资源库与聊天卡片。
- run_script：在隔离沙箱内安全运行 JavaScript / Python / Shell 脚本。
- read_skill：按 ID 读取已启用技能的完整 SKILL.md 手册。
- read / write / edit / ls / find / grep / shell：工作区文件与命令行工具。
- manage_schedule / manage_todo / call_connector：定时任务、待办与连接器调用（如已启用）。`

func ClassifyToolSafety(name string) string {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "read", "ls", "find", "grep", "inspect_document", "inspect_documents", "read_skill", "web_search", "web_fetch":
		return SafetySafe
	default:
		return SafetyUnsafeExternal
	}
}

func IsSideEffectTool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "shell", "run_script", "write", "edit", "call_connector", "send_im_message":
		return true
	default:
		return false
	}
}

var destructiveCmdMarkers = []string{
	"rm -rf", "rm -fr", "rmdir /s", "rd /s", "del /f", "del /s", "remove-item",
	"format ", "diskpart", "mkfs", "dd if=", "shutdown", "reboot", "poweroff",
	"reg delete", "reg add", "git push", "git reset --hard", "git clean -f",
}

var fileModifyMarkers = []string{
	"tee ", "rm ", "del ", "remove-item", "mv ", "move-item", "cp ", "copy-item",
	"mkdir", "new-item", "set-content", "add-content", "out-file", "sed -i",
	"chmod", "chown", "fs.writefile", "fs.appendfile", "fs.rm", "fs.unlink",
	"fs.rename", "os.remove", "os.unlink", "shutil.", "git push", "git reset",
	"git clean", "npm install", "pip install", "reg ", "format ", "diskpart",
}

func extractShellOrScriptText(name, argsJSON string) string {
	args, err := parseToolArgs(argsJSON)
	if err != nil {
		return argsJSON
	}
	if strings.EqualFold(name, "shell") || strings.EqualFold(name, "bash") {
		if s, ok := args["command"].(string); ok {
			return s
		}
	}
	if s, ok := args["code"].(string); ok {
		return s
	}
	return ""
}

func containsRedirectionOperator(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] == '>' {
			// Ignore PowerShell/JS arrow `=>` and comparison `>=` / `->`
			if i > 0 && (s[i-1] == '=' || s[i-1] == '-') {
				continue
			}
			if i+1 < len(s) && s[i+1] == '=' {
				continue
			}
			// Ignore stderr/null redirect patterns like `2>&1` or `2>$null` or `>/dev/null`
			rest := strings.TrimSpace(s[i+1:])
			if strings.HasPrefix(rest, "&") || strings.HasPrefix(rest, "/dev/null") || strings.HasPrefix(strings.ToLower(rest), "$null") {
				continue
			}
			return true
		}
	}
	return false
}

func containsPythonWriteOpen(lc string) bool {
	idx := 0
	for {
		pos := strings.Index(lc[idx:], "open(")
		if pos < 0 {
			return false
		}
		start := idx + pos + 5
		end := strings.IndexByte(lc[start:], ')')
		if end < 0 {
			end = len(lc) - start
		}
		seg := lc[start : start+end]
		for _, mode := range []string{`'w`, `"w`, `'a`, `"a`, `'x`, `"x`} {
			if strings.Contains(seg, mode) {
				return true
			}
		}
		idx = start
	}
}

var scriptFileWriteMarkers = []string{
	"fs.writefile", "fs.appendfile", "fs.rm", "fs.unlink", "fs.rename",
	"os.remove", "os.unlink", "os.rename", "os.makedirs",
	".write_text(", ".write_bytes(", "shutil.", ".to_excel(", ".to_csv(", ".save(",
}

func isShellRuntime(name, argsJSON string) bool {
	if name == "shell" || name == "bash" {
		return true
	}
	if name != "run_script" {
		return false
	}
	args, err := parseToolArgs(argsJSON)
	if err != nil {
		return false
	}
	rt, _ := args["runtime"].(string)
	if strings.TrimSpace(rt) == "" {
		rt, _ = args["language"].(string)
	}
	switch strings.ToLower(strings.TrimSpace(rt)) {
	case "shell", "bash", "sh", "powershell", "pwsh", "cmd":
		return true
	default:
		return false
	}
}

// DoesToolModifyFiles reports whether a tool invocation modifies workspace/host
// files or installs packages. Pure read-only shell/script queries return false.
func DoesToolModifyFiles(name, argsJSON string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	switch n {
	case "write", "edit":
		return true
	case "web_search", "web_fetch", "read", "ls", "find", "grep",
		"inspect_document", "inspect_documents", "read_skill", "manage_todo", "manage_schedule",
		"create_office_doc", "publish_artifact":
		return false
	case "shell", "bash", "run_script":
		body := extractShellOrScriptText(n, argsJSON)
		lc := strings.ToLower(body)
		if isShellRuntime(n, argsJSON) {
			for _, m := range fileModifyMarkers {
				if strings.Contains(lc, m) {
					return true
				}
			}
			if containsRedirectionOperator(body) {
				return true
			}
			if containsPythonWriteOpen(lc) {
				return true
			}
			return false
		}
		// Non-shell scripts (Python/JS/etc.): NEVER treat comparison `>` as redirection!
		if containsPythonWriteOpen(lc) {
			return true
		}
		for _, m := range scriptFileWriteMarkers {
			if strings.Contains(lc, m) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// IsDestructiveCommand flags high-risk irreversible commands that must never
// be covered by a session-wide file-write approval grant.
func IsDestructiveCommand(name, argsJSON string) bool {
	n := strings.ToLower(strings.TrimSpace(name))
	if n != "shell" && n != "bash" && n != "run_script" {
		return false
	}
	lc := strings.ToLower(extractShellOrScriptText(n, argsJSON))
	for _, m := range destructiveCmdMarkers {
		if strings.Contains(lc, m) {
			return true
		}
	}
	return false
}

// ExtractModifiedFilePaths returns candidate file paths targeted by write, edit,
// shell, or run_script invocations so protected-path rules can guard them.
func ExtractModifiedFilePaths(name, argsJSON string) []string {
	n := strings.ToLower(strings.TrimSpace(name))
	switch n {
	case "write", "edit":
		if args, err := parseToolArgs(argsJSON); err == nil {
			if p, ok := args["path"].(string); ok && strings.TrimSpace(p) != "" {
				return []string{strings.TrimSpace(p)}
			}
		}
		return nil
	case "shell", "bash", "run_script":
		body := extractShellOrScriptText(n, argsJSON)
		if strings.TrimSpace(body) == "" {
			return nil
		}
		var out []string
		seen := map[string]bool{}
		// Split on whitespace and shell delimiters while preserving path-like tokens
		fields := strings.FieldsFunc(body, func(r rune) bool {
			switch r {
			case ' ', '\t', '\n', '\r', ';', '|', '&', '>', '<', '(', ')', ',', '"', '\'', '`':
				return true
			}
			return false
		})
		for _, tok := range fields {
			if tok == "" || strings.HasPrefix(tok, "-") || strings.Contains(tok, "://") || strings.HasPrefix(tok, "$") {
				continue
			}
			if !strings.ContainsAny(tok, `/\.`) {
				continue
			}
			if tok == "." || tok == ".." || seen[tok] {
				continue
			}
			seen[tok] = true
			out = append(out, tok)
		}
		return out
	default:
		return nil
	}
}

// CanonicalArgsHash validates JSON arguments (when non-empty) and returns a
// deterministic SHA-256 hex digest independent of map key ordering.
func CanonicalArgsHash(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "{}" {
		sum := sha256.Sum256([]byte("{}"))
		return hex.EncodeToString(sum[:8]), nil
	}
	var parsed any
	if err := json.Unmarshal([]byte(trimmed), &parsed); err != nil {
		return "", fmt.Errorf("invalid tool arguments JSON: %w", err)
	}
	canon, err := json.Marshal(parsed) // encoding/json sorts map keys deterministically
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(canon)
	return hex.EncodeToString(sum[:8]), nil
}

// SpillToolOutput enforces a UTF-8 safe 16 KiB tool-output cap, spilling larger
// outputs to <root>/.oka/logs/<id>.txt and returning a concise head+tail handle.
func SpillToolOutput(root, text string) string {
	if len(text) <= MaxToolOutputBytes {
		return text
	}
	logDir := filepath.Join(root, ".oka", "logs")
	_ = os.MkdirAll(logDir, 0o755)
	id := "tool_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10] + ".txt"
	fullPath := filepath.Join(logDir, id)
	_ = os.WriteFile(fullPath, []byte(text), 0o644)

	head := truncateUTF8Bytes(text, 6*1024)
	tail := tailUTF8Bytes(text, 4*1024)
	return fmt.Sprintf("%s\n\n... [输出共 %d 字节已溢出落盘至 %s，请调用 inspect_document(upload_id_or_path=%q, query=..., offset=..., limit=...) 检索] ...\n\n%s",
		head, len(text), filepath.ToSlash(fullPath), ".oka/logs/"+id, tail)
}

func truncateUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	b := []byte(s[:maxBytes])
	for len(b) > 0 && !utf8.Valid(b) {
		b = b[:len(b)-1]
	}
	return string(b)
}

func tailUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	start := len(s) - maxBytes
	for start < len(s) && !utf8.ValidString(s[start:]) {
		start++
	}
	return s[start:]
}

type TurnEntry struct {
	Seq           int64
	ThreadID      string
	TaskID        string
	Role          string // "user" | "assistant" | "tool"
	Content       string
	Reasoning     string
	ToolCallsJSON string
	ToolCalls     []llm.ToolCall
	ToolCallID    string
	Kind          string
	CreatedAt     int64
}

type CompactionState struct {
	ThreadID         string
	ActiveHeadSeq    int64
	SummaryText      string
	CompactedAt      int64
	CooldownUntilSeq int64
}

type CallMemo struct {
	TaskID      string
	CallID      string
	ToolName    string
	ArgsHash    string
	SafetyClass string
	Phase       string
	ResultText  string
	BlocksJSON  string
	ErrorText   string
	UpdatedAt   int64
}

func AppendTurnEntry(db *sql.DB, e TurnEntry) (int64, error) {
	if e.CreatedAt == 0 {
		e.CreatedAt = store.NowMs()
	}
	if e.Kind == "" {
		e.Kind = e.Role
	}
	tcJSON := e.ToolCallsJSON
	if tcJSON == "" && len(e.ToolCalls) > 0 {
		b, _ := json.Marshal(e.ToolCalls)
		tcJSON = string(b)
	}
	var taskPtr, reasPtr, tcsPtr, tcidPtr any
	if e.TaskID != "" {
		taskPtr = e.TaskID
	}
	if e.Reasoning != "" {
		reasPtr = e.Reasoning
	}
	if tcJSON != "" {
		tcsPtr = tcJSON
	}
	if e.ToolCallID != "" {
		tcidPtr = e.ToolCallID
	}
	res, err := db.Exec(
		`INSERT INTO turn_entries (thread_id, task_id, role, content, reasoning, tool_calls_json, tool_call_id, kind, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		e.ThreadID, taskPtr, e.Role, e.Content, reasPtr, tcsPtr, tcidPtr, e.Kind, e.CreatedAt,
	)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

func ListTurnEntriesSince(db *sql.DB, threadID string, afterSeq int64) ([]TurnEntry, error) {
	rows, err := db.Query(
		`SELECT seq, thread_id, COALESCE(task_id,''), role, content, COALESCE(reasoning,''), COALESCE(tool_calls_json,''), COALESCE(tool_call_id,''), kind, created_at
		 FROM turn_entries WHERE thread_id = ? AND seq > ? ORDER BY seq ASC`,
		threadID, afterSeq,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []TurnEntry
	for rows.Next() {
		var e TurnEntry
		if err := rows.Scan(&e.Seq, &e.ThreadID, &e.TaskID, &e.Role, &e.Content, &e.Reasoning, &e.ToolCallsJSON, &e.ToolCallID, &e.Kind, &e.CreatedAt); err != nil {
			return out, err
		}
		if e.ToolCallsJSON != "" {
			_ = json.Unmarshal([]byte(e.ToolCallsJSON), &e.ToolCalls)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func LoadCompactionState(db *sql.DB, threadID string) CompactionState {
	cs := CompactionState{ThreadID: threadID}
	_ = db.QueryRow(
		`SELECT active_head_seq, summary_text, compacted_at, cooldown_until_seq FROM thread_compactions WHERE thread_id = ?`,
		threadID,
	).Scan(&cs.ActiveHeadSeq, &cs.SummaryText, &cs.CompactedAt, &cs.CooldownUntilSeq)
	return cs
}

func SaveCompactionState(db *sql.DB, cs CompactionState) error {
	_, err := db.Exec(
		`INSERT INTO thread_compactions (thread_id, active_head_seq, summary_text, compacted_at, cooldown_until_seq)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(thread_id) DO UPDATE SET active_head_seq=excluded.active_head_seq, summary_text=excluded.summary_text, compacted_at=excluded.compacted_at, cooldown_until_seq=excluded.cooldown_until_seq`,
		cs.ThreadID, cs.ActiveHeadSeq, cs.SummaryText, cs.CompactedAt, cs.CooldownUntilSeq,
	)
	return err
}

func LookupCallMemo(db *sql.DB, taskID, callID string) (CallMemo, bool) {
	var m CallMemo
	err := db.QueryRow(
		`SELECT task_id, call_id, tool_name, args_hash, safety_class, phase, COALESCE(result_text,''), COALESCE(blocks_json,''), COALESCE(error_text,''), updated_at
		 FROM call_memos WHERE task_id = ? AND call_id = ?`,
		taskID, callID,
	).Scan(&m.TaskID, &m.CallID, &m.ToolName, &m.ArgsHash, &m.SafetyClass, &m.Phase, &m.ResultText, &m.BlocksJSON, &m.ErrorText, &m.UpdatedAt)
	return m, err == nil
}

func CommitCallIntent(db *sql.DB, taskID, callID, toolName, argsHash, safetyClass string) error {
	_, err := db.Exec(
		`INSERT INTO call_memos (task_id, call_id, tool_name, args_hash, safety_class, phase, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(task_id, call_id) DO UPDATE SET tool_name=excluded.tool_name, args_hash=excluded.args_hash, safety_class=excluded.safety_class, phase=excluded.phase, updated_at=excluded.updated_at`,
		taskID, callID, toolName, argsHash, safetyClass, PhaseIntentCommitted, store.NowMs(),
	)
	return err
}

func CommitCallResult(db *sql.DB, taskID, callID, resultText string, blocks []protocol.MessageBlock, callErr error) error {
	phase := PhaseCompleted
	errText := ""
	if callErr != nil {
		phase = PhaseFailed
		errText = callErr.Error()
	}
	bj := ""
	if len(blocks) > 0 {
		b, _ := json.Marshal(blocks)
		bj = string(b)
	}
	_, err := db.Exec(
		`UPDATE call_memos SET phase=?, result_text=?, blocks_json=?, error_text=?, updated_at=? WHERE task_id=? AND call_id=?`,
		phase, resultText, bj, errText, store.NowMs(), taskID, callID,
	)
	return err
}

func LookupIdempotency(db *sql.DB, scopeKey string) (protocol.SendMessageResponse, bool) {
	var raw string
	if err := db.QueryRow(`SELECT response_json FROM idempotency_keys WHERE scope_key = ?`, scopeKey).Scan(&raw); err != nil {
		return protocol.SendMessageResponse{}, false
	}
	var resp protocol.SendMessageResponse
	if json.Unmarshal([]byte(raw), &resp) != nil {
		return protocol.SendMessageResponse{}, false
	}
	return resp, true
}

func SaveIdempotencyTx(tx *sql.Tx, scopeKey string, resp protocol.SendMessageResponse, nowMs int64) error {
	b, _ := json.Marshal(resp)
	_, err := tx.Exec(
		`INSERT INTO idempotency_keys (scope_key, response_json, created_at) VALUES (?, ?, ?)`,
		scopeKey, string(b), nowMs,
	)
	return err
}

func ListUnresolvedUnsafeMemos(db *sql.DB, taskID string) ([]CallMemo, error) {
	rows, err := db.Query(
		`SELECT task_id, call_id, tool_name, args_hash, safety_class, phase, COALESCE(result_text,''), COALESCE(blocks_json,''), COALESCE(error_text,''), updated_at
		 FROM call_memos WHERE task_id = ? AND phase = ? AND safety_class = ?`,
		taskID, PhaseIntentCommitted, SafetyUnsafeExternal,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []CallMemo
	for rows.Next() {
		var m CallMemo
		if err := rows.Scan(&m.TaskID, &m.CallID, &m.ToolName, &m.ArgsHash, &m.SafetyClass, &m.Phase, &m.ResultText, &m.BlocksJSON, &m.ErrorText, &m.UpdatedAt); err == nil {
			out = append(out, m)
		}
	}
	return out, rows.Err()
}

func isContextOverflowErr(err error) bool {
	if err == nil {
		return false
	}
	lc := strings.ToLower(err.Error())
	return strings.Contains(lc, "context_length_exceeded") ||
		strings.Contains(lc, "maximum context length") ||
		strings.Contains(lc, "prompt is too long") ||
		strings.Contains(lc, "too many tokens")
}

func parseToolArgs(argsJSON string) (map[string]any, error) {
	trimmed := strings.TrimSpace(argsJSON)
	if trimmed == "" {
		return map[string]any{}, nil
	}
	var args map[string]any
	if err := json.Unmarshal([]byte(trimmed), &args); err != nil {
		return nil, fmt.Errorf("invalid JSON arguments: %w", err)
	}
	if args == nil {
		return nil, errors.New("tool arguments must be a JSON object")
	}
	return args, nil
}
