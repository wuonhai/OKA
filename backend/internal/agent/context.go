package agent

import (
	"container/list"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/memory"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

const (
	DefaultPrefixCacheCap   = 64
	CompactionCooldownDelta = 6 // entries before auto-compaction may trigger again
	L2PruneThresholdChars   = 2000
)

type prefixCacheKey struct {
	workspaceID string
	threadID    string
}

type prefixCacheEntry struct {
	key             prefixCacheKey
	turnRev         uint64
	memRev          uint64
	skillRev        uint64
	profRev         uint64
	headSeq         int64
	lastSeq         int64
	messages        []llm.ChatTurnMessage
	prefixHash      string
	estTokens       uint64
	lastUserIdx     int
	memDocCount     int
	baseReminder    string
	extraCustomUsed string
}

// WirePrefixCache is a bounded 64-entry LRU cache storing immutable serialized
// prompt prefixes (system + optional L3 summary + frozen turn_entries) and
// pre-rendered <system-reminder> bases keyed by atomic Tenant revisions.
type WirePrefixCache struct {
	mu    sync.Mutex
	cap   int
	ll    *list.List
	items map[prefixCacheKey]*list.Element
}

func NewWirePrefixCache(cap int) *WirePrefixCache {
	if cap <= 0 {
		cap = DefaultPrefixCacheCap
	}
	return &WirePrefixCache{
		cap:   cap,
		ll:    list.New(),
		items: make(map[prefixCacheKey]*list.Element, cap),
	}
}

func (c *WirePrefixCache) Get(k prefixCacheKey, turnRev, memRev, skillRev, profRev uint64, extraCustom string) (prefixCacheEntry, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[k]; ok {
		ent := el.Value.(prefixCacheEntry)
		if ent.turnRev == turnRev && ent.memRev == memRev && ent.skillRev == skillRev && ent.profRev == profRev && ent.extraCustomUsed == extraCustom {
			c.ll.MoveToFront(el)
			return ent, true
		}
	}
	return prefixCacheEntry{}, false
}

func (c *WirePrefixCache) Put(e prefixCacheEntry) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if el, ok := c.items[e.key]; ok {
		el.Value = e
		c.ll.MoveToFront(el)
		return
	}
	el := c.ll.PushFront(e)
	c.items[e.key] = el
	for c.ll.Len() > c.cap {
		tail := c.ll.Back()
		if tail == nil {
			break
		}
		ev := tail.Value.(prefixCacheEntry)
		delete(c.items, ev.key)
		c.ll.Remove(tail)
	}
}

func (c *WirePrefixCache) InvalidateThread(wsID, threadID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	deleteKey := prefixCacheKey{workspaceID: wsID, threadID: threadID}
	if el, ok := c.items[deleteKey]; ok {
		c.ll.Remove(el)
		delete(c.items, deleteKey)
	}
}

// FreezeUserTurnContent renders text + attachments ONCE at message ingest time
// so Turn N+1 never mutates Turn N's bytes (guaranteeing KV-Cache prefix stability).
func FreezeUserTurnContent(t *store.Tenant, text string, atts []protocol.ChatAttachmentRef) string {
	var sb strings.Builder
	sb.WriteString(strings.TrimSpace(text))
	for _, att := range atts {
		full := filepath.Join(t.UploadsDir, filepath.Base(att.ID))
		sizeBytes := int64(att.Size)
		if st, err := os.Stat(full); err == nil {
			sizeBytes = st.Size()
		}
		if sb.Len() > 0 {
			sb.WriteString("\n\n")
		}
		if sizeBytes > 0 && sizeBytes <= InlineAttachmentBytes {
			extracted, err := docs.ExtractFileForLLM(full, att.Name, att.Mime, InlineAttachmentRunes)
			if err != nil {
				fmt.Fprintf(&sb, "[附件: %s (upload_id=%s, mime=%s)] (解析失败: %s)", att.Name, att.ID, att.Mime, err.Error())
			} else {
				fmt.Fprintf(&sb, "[附件: %s (upload_id=%s, mime=%s)]\n%s", att.Name, att.ID, att.Mime, extracted)
			}
		} else {
			summary := docs.InspectUploadSummary(full, att.Name, att.Mime)
			fmt.Fprintf(&sb, "[服务器文件句柄: name=%s, upload_id=%s, size=%d, mime=%s, summary=%s — 完整内容保存在服务器未嵌入 Prompt，请调用 inspect_document(upload_id_or_path=%q, query=..., offset=..., limit=...) 按需检索或分页读取]",
				att.Name, att.ID, sizeBytes, att.Mime, summary, att.ID)
		}
	}
	return sb.String()
}

// BuildSystemReminder produces dynamic per-turn context appended strictly inside
// the latest turn's tail so the immutable prefix stays 100% byte-identical.
func BuildSystemReminder(t *store.Tenant, latestUserPrompt, extraCustom string) string {
	var disabledJSON string
	var memDocCount int
	_ = t.Reader().QueryRow(
		`SELECT COALESCE((SELECT value FROM meta WHERE key = ?), ''), (SELECT COUNT(*) FROM memory_docs)`,
		store.MetaDisabledSkills,
	).Scan(&disabledJSON, &memDocCount)
	return buildSystemReminderFast(t, latestUserPrompt, extraCustom, disabledJSON, memDocCount)
}

const toolSearchReminderHint = "<tool-search-hint>\n需要调用外部 MCP 连接器工具或向微信/飞书发送主动通知时，请先调用 `tool_search(query=...)` 按需发现工具 schema（含 `list_im_channels`、`send_im_message` 及已启用连接器工具），再通过 `call_connector` 或对应工具名执行。\n</tool-search-hint>"

func renderPromptSkillList(list []extensions.SkillPromptMeta) string {
	if len(list) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, s := range list {
		fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", s.Title, s.ID, s.Description)
	}
	return "## 已启用技能（按需调用 `read_skill(id)` 阅读完整操作手册）\n" + strings.TrimSpace(sb.String())
}

func (e *Engine) resolveSkillReminderSections(t *store.Tenant, threadID, disabledJSON string) (baseline, delta string) {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	current := extensions.ListEnabledPromptSkills(t.Dir, disabledJSON)
	curMap := make(map[string]extensions.SkillPromptMeta, len(current))
	for _, s := range current {
		curMap[s.ID] = s
	}
	key := t.WorkspaceID + ":" + threadID
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.declaredSkills == nil {
		e.declaredSkills = make(map[string]map[string]extensions.SkillPromptMeta)
		e.declaredSkillBase = make(map[string]string)
	}
	baseMap, hasBase := e.declaredSkills[key]
	if !hasBase {
		baseText := renderPromptSkillList(current)
		e.declaredSkills[key] = curMap
		e.declaredSkillBase[key] = baseText
		return baseText, ""
	}
	baseText := e.declaredSkillBase[key]
	var added, removed, changed []string
	for id, cur := range curMap {
		prev, ok := baseMap[id]
		if !ok {
			added = append(added, id)
		} else if prev.Title != cur.Title || prev.Description != cur.Description {
			changed = append(changed, id)
		}
	}
	for id := range baseMap {
		if _, ok := curMap[id]; !ok {
			removed = append(removed, id)
		}
	}
	if len(added) == 0 && len(removed) == 0 && len(changed) == 0 {
		return baseText, ""
	}
	sort.Strings(added)
	sort.Strings(removed)
	sort.Strings(changed)
	var sb strings.Builder
	sb.WriteString("<skill-availability-update>\n")
	if len(added) > 0 {
		sb.WriteString("added:\n")
		for _, id := range added {
			s := curMap[id]
			fmt.Fprintf(&sb, "- %q (%s): %s\n", s.ID, s.Title, s.Description)
		}
	}
	if len(changed) > 0 {
		sb.WriteString("changed:\n")
		for _, id := range changed {
			s := curMap[id]
			fmt.Fprintf(&sb, "- %q (%s): %s\n", s.ID, s.Title, s.Description)
		}
	}
	if len(removed) > 0 {
		sb.WriteString("removed:\n")
		for _, id := range removed {
			fmt.Fprintf(&sb, "- %q\n", id)
		}
	}
	sb.WriteString("</skill-availability-update>")
	return baseText, sb.String()
}

func buildSystemReminderFast(t *store.Tenant, latestUserPrompt, extraCustom, disabledJSON string, memDocCount int) string {
	prof := t.GetProfile()
	asstName := strings.TrimSpace(prof.AssistantName)
	if asstName == "" {
		asstName = "oka"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "当前助手称呼：%s。", asstName)
	if u := strings.TrimSpace(prof.UserName); u != "" && u != "你" {
		fmt.Fprintf(&sb, "当前用户称呼：「%s」。", u)
	}
	sb.WriteString("请使用当前称呼自我介绍和回应。")
	if skillCat := extensions.RenderEnabledSkillsForPromptFast(t.Dir, disabledJSON); skillCat != "" {
		sb.WriteString("\n\n")
		sb.WriteString(skillCat)
	}
	sb.WriteString("\n\n")
	sb.WriteString(toolSearchReminderHint)
	if memDocCount > 0 && strings.TrimSpace(latestUserPrompt) != "" {
		if memHints := memory.FormatReminderSnippets(t.Reader(), latestUserPrompt, 4, 800); memHints != "" {
			sb.WriteString("\n\n## 相关记忆片段\n")
			sb.WriteString(memHints)
		}
	}
	if extra := strings.TrimSpace(extraCustom); extra != "" {
		sb.WriteString("\n\n")
		sb.WriteString(extra)
	}
	return "<system-reminder>\n" + sb.String() + "\n</system-reminder>"
}

func buildBaseReminderWithSkills(t *store.Tenant, extraCustom, skillCat, skillDelta string) string {
	prof := t.GetProfile()
	asstName := strings.TrimSpace(prof.AssistantName)
	if asstName == "" {
		asstName = "oka"
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "当前助手称呼：%s。", asstName)
	if u := strings.TrimSpace(prof.UserName); u != "" && u != "你" {
		fmt.Fprintf(&sb, "当前用户称呼：「%s」。", u)
	}
	sb.WriteString("请使用当前称呼自我介绍和回应。")
	if skillCat != "" {
		sb.WriteString("\n\n")
		sb.WriteString(skillCat)
	}
	if skillDelta != "" {
		sb.WriteString("\n\n")
		sb.WriteString(skillDelta)
	}
	sb.WriteString("\n\n")
	sb.WriteString(toolSearchReminderHint)
	if extra := strings.TrimSpace(extraCustom); extra != "" {
		sb.WriteString("\n\n")
		sb.WriteString(extra)
	}
	return sb.String()
}

// SanitizeWireMessages guarantees strict OpenAI/DeepSeek tool-call wire integrity:
//   - Drops empty/duplicate IDs from assistant.ToolCalls (keeping the assistant message safe).
//   - Keeps matching role=="tool" replies immediately after their assistant(tool_calls),
//     deduplicated by ToolCallID and ordered to match valid ToolCalls.
//   - Synthesizes "[tool execution interrupted before completion]" for every missing
//     tool_call_id so an interrupted/crashed turn never poisons later turns with HTTP 400.
//   - Drops orphaned role=="tool" messages with no matching preceding assistant.ToolCalls.
func SanitizeWireMessages(in []llm.ChatTurnMessage) []llm.ChatTurnMessage {
	if len(in) == 0 {
		return in
	}
	out := make([]llm.ChatTurnMessage, 0, len(in))
	i := 0
	for i < len(in) {
		m := in[i]
		if m.Role == "tool" {
			i++
			continue
		}
		if m.Role == "assistant" && len(m.ToolCalls) > 0 {
			validCalls := make([]llm.ToolCall, 0, len(m.ToolCalls))
			validSet := make(map[string]bool, len(m.ToolCalls))
			for _, tc := range m.ToolCalls {
				if strings.TrimSpace(tc.ID) == "" || validSet[tc.ID] {
					continue
				}
				validSet[tc.ID] = true
				validCalls = append(validCalls, tc)
			}
			if len(validCalls) == 0 {
				m.ToolCalls = nil
				out = append(out, m)
				i++
				continue
			}
			m.ToolCalls = validCalls
			out = append(out, m)
			i++
			matched := make(map[string]llm.ChatTurnMessage, len(validCalls))
			for i < len(in) && in[i].Role == "tool" {
				tm := in[i]
				if validSet[tm.ToolCallID] {
					if _, dup := matched[tm.ToolCallID]; !dup {
						matched[tm.ToolCallID] = tm
					}
				}
				i++
			}
			for _, tc := range validCalls {
				if tm, ok := matched[tc.ID]; ok {
					out = append(out, tm)
				} else {
					out = append(out, llm.ChatTurnMessage{
						Role:       "tool",
						ToolCallID: tc.ID,
						Content:    "[tool execution interrupted before completion]",
					})
				}
			}
			continue
		}
		out = append(out, m)
		i++
	}
	return out
}

// BuildWireContext constructs KV-Cache-stable LLM messages:
//   - messages[0]: byte-static StaticSystemPrompt
//   - messages[1] (optional): L3 compaction summary (never appended at tail!)
//   - immutable frozen turn_entries strictly after active_head_seq
//   - ZERO SQLite queries on warm cache hits (guarded by atomic Tenant revisions)
//   - dynamic <system-reminder> appended strictly inside the latest user turn's tail
func (e *Engine) BuildWireContext(t *store.Tenant, threadID, latestUserPrompt string) (msgs []llm.ChatTurnMessage, prefixHash string, cacheHit bool, estTokens uint64) {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	extensions.SyncSkillsDirMtime(t)
	turnRev := t.TurnEntryRev.Load()
	memRev := t.MemoryRev.Load()
	skillRev := t.SkillRev.Load()
	profRev := t.ProfileRev.Load()
	key := prefixCacheKey{workspaceID: t.WorkspaceID, threadID: threadID}

	var base prefixCacheEntry
	if e.prefixCache != nil {
		if cached, ok := e.prefixCache.Get(key, turnRev, memRev, skillRev, profRev, e.SystemPrompt); ok {
			base = cached
			cacheHit = true
		}
	}
	if !cacheHit {
		var (
			disabledJSON string
			memDocCount  int
		)
		_ = t.Reader().QueryRow(
			`SELECT
				COALESCE((SELECT value FROM meta WHERE key = ?), ''),
				(SELECT COUNT(*) FROM memory_docs)`,
			store.MetaDisabledSkills,
		).Scan(&disabledJSON, &memDocCount)

		cs := LoadCompactionState(t.Reader(), threadID)
		built := make([]llm.ChatTurnMessage, 0, 32)
		built = append(built, llm.ChatTurnMessage{Role: "system", Content: StaticSystemPrompt})
		if strings.TrimSpace(cs.SummaryText) != "" {
			built = append(built, llm.ChatTurnMessage{
				Role:    "system",
				Content: "## 早期对话摘要（非破坏性压缩）\n" + cs.SummaryText,
			})
		}
		entries, _ := ListTurnEntriesSince(t.Reader(), threadID, cs.ActiveHeadSeq)
		var lastSeq int64
		for _, en := range entries {
			if en.Seq > lastSeq {
				lastSeq = en.Seq
			}
			built = append(built, llm.ChatTurnMessage{
				Role:             en.Role,
				Content:          en.Content,
				ReasoningContent: en.Reasoning,
				ToolCallID:       en.ToolCallID,
				ToolCalls:        en.ToolCalls,
			})
		}
		// Self-heal orphaned assistant(tool_calls) / tool messages BEFORE hashing & caching
		// so KV-Cache prefix bytes stay deterministic and poisoned threads recover immediately.
		built = SanitizeWireMessages(built)
		lastUser := -1
		for i := len(built) - 1; i >= 0; i-- {
			if built[i].Role == "user" {
				lastUser = i
				break
			}
		}
		hBytes, _ := json.Marshal(built)
		sum := sha256.Sum256(hBytes)
		var tok uint64
		for _, m := range built {
			tok += uint64((len(m.Content)+len(m.ReasoningContent)+len(m.ToolCallID))/4 + 4)
			for _, call := range m.ToolCalls {
				tok += uint64((len(call.Name)+len(call.Arguments)+len(call.ID))/4 + 4)
			}
		}
		skillBase, skillDelta := e.resolveSkillReminderSections(t, threadID, disabledJSON)
		base = prefixCacheEntry{
			key:             key,
			turnRev:         turnRev,
			memRev:          memRev,
			skillRev:        skillRev,
			profRev:         profRev,
			headSeq:         cs.ActiveHeadSeq,
			lastSeq:         lastSeq,
			messages:        built,
			prefixHash:      hex.EncodeToString(sum[:]),
			estTokens:       tok,
			lastUserIdx:     lastUser,
			memDocCount:     memDocCount,
			baseReminder:    buildBaseReminderWithSkills(t, e.SystemPrompt, skillBase, skillDelta),
			extraCustomUsed: e.SystemPrompt,
		}
		if e.prefixCache != nil {
			e.prefixCache.Put(base)
		}
	}

	// Copy slice so appending <system-reminder> never mutates the cached prefix bytes
	out := make([]llm.ChatTurnMessage, len(base.messages))
	copy(out, base.messages)

	remBody := base.baseReminder
	if base.memDocCount > 0 && strings.TrimSpace(latestUserPrompt) != "" {
		if memHints := memory.FormatReminderSnippets(t.Reader(), latestUserPrompt, 4, 800); memHints != "" {
			remBody = remBody + "\n\n## 相关记忆片段\n" + memHints
		}
	}
	reminder := "<system-reminder>\n" + remBody + "\n</system-reminder>"
	if base.lastUserIdx >= 0 {
		out[base.lastUserIdx].Content = out[base.lastUserIdx].Content + "\n\n" + reminder
	} else {
		out = append(out, llm.ChatTurnMessage{Role: "user", Content: reminder})
	}
	return out, base.prefixHash, cacheHit, base.estTokens + uint64(len(reminder)/4)
}

// Keep a bounded rolling summary. Never inject raw tool output, arguments,
// or credentials into a system message. The call ID points to the original log.
func summarizeEntries(previous string, entries []TurnEntry) string {
	const budget = 2400
	lines := strings.Split(strings.TrimSpace(previous), "\n")
	names := make(map[string]string)
	for _, en := range entries {
		for _, c := range en.ToolCalls {
			names[c.ID] = c.Name
		}
		if en.Role == "tool" {
			name := names[en.ToolCallID]
			if name == "" {
				continue
			}
			status := "returned"
			if strings.HasPrefix(en.Content, "error:") || strings.HasPrefix(en.Content, "approval ") || strings.HasPrefix(en.Content, "interrupted:") {
				status = "failed"
			}
			lines = append(lines, fmt.Sprintf("- [tool] %s %s #%d", truncateRunes(name, 64), status, en.Seq))
			continue
		}
		snip := strings.Join(strings.Fields(en.Content), " ")
		if snip != "" {
			lines = append(lines, fmt.Sprintf("- [%s] %s", en.Role, truncateRunes(snip, 120)))
		}
	}
	// Reserve at least half the budget for the user's own words when
	// many calls or assistant messages would otherwise erase corrections.
	keep := make([]bool, len(lines))
	used, other := 0, 0
	for i := len(lines) - 1; i >= 0; i-- {
		l := lines[i]
		n := utf8.RuneCountInString(l) + 1
		if n+used > budget || l == "" {
			continue
		}
		if !strings.HasPrefix(l, "- [user]") {
			if other+n > budget/2 {
				continue
			}
			other += n
		}
		used += n
		keep[i] = true
	}
	out := lines[:0]
	for i, line := range lines {
		if keep[i] {
			out = append(out, line)
		}
	}
	return strings.Join(out, "\n")
}

// CompactThread performs non-destructive L2/L3 compaction: NEVER deletes rows
// from user-visible `messages`, preserves atomic assistant(tool_calls)+tool(result)
// boundaries, applies L2 pruning on oversized old tool outputs first, and advances
// thread_compactions.active_head_seq with cooldown hysteresis.
func CompactThread(t *store.Tenant, threadID string) (int, error) {
	return CompactThreadWithOptions(t, threadID, true, nil)
}

func CompactThreadWithOptions(t *store.Tenant, threadID string, force bool, cache *WirePrefixCache) (int, error) {
	if threadID == "" {
		threadID = store.MainThreadID
	}
	cs := LoadCompactionState(t.DB, threadID)
	entries, err := ListTurnEntriesSince(t.DB, threadID, cs.ActiveHeadSeq)
	if err != nil {
		return 0, err
	}
	// If no turn_entries exist yet (legacy thread), derive count from messages safely without deleting!
	if len(entries) == 0 {
		return 0, nil
	}
	lastSeq := entries[len(entries)-1].Seq
	if !force && cs.CooldownUntilSeq > 0 && lastSeq < cs.CooldownUntilSeq {
		return 0, nil
	}

	keep := int(t.GetCompaction().KeepRecentTurns)
	if keep <= 0 {
		keep = 8
	}
	if len(entries) <= keep {
		if force && len(entries) >= 2 {
			keep = min(2, len(entries)-1)
		} else {
			return 0, nil
		}
	}

	// L2 pruning first: compact oversized tool_result entries strictly older than the kept tail
	cutIdx := len(entries) - keep
	// Atomic tool-pair boundary alignment: never split assistant(tool_calls) from its following tool(result)
	for cutIdx > 0 && entries[cutIdx].Role == "tool" {
		cutIdx--
	}
	if cutIdx <= 0 {
		return 0, nil
	}

	// L2 pass: prune oversized older tool outputs if non-forced compaction can recover space
	pruned := 0
	if !force {
		for i := 0; i < cutIdx; i++ {
			if entries[i].Role == "tool" && len(entries[i].Content) > L2PruneThresholdChars {
				compact := truncateUTF8Bytes(entries[i].Content, 400) + "\n...[L2 已裁剪旧工具输出]"
				_, _ = t.DB.Exec(`UPDATE turn_entries SET content = ? WHERE seq = ?`, compact, entries[i].Seq)
				entries[i].Content = compact
				pruned++
			}
		}
	}

	summary := summarizeEntries(cs.SummaryText, entries[:cutIdx])
	newHead := entries[cutIdx-1].Seq
	nextCS := CompactionState{
		ThreadID:         threadID,
		ActiveHeadSeq:    newHead,
		SummaryText:      summary,
		CompactedAt:      store.NowMs(),
		CooldownUntilSeq: lastSeq + CompactionCooldownDelta,
	}
	if err := SaveCompactionState(t.DB, nextCS); err != nil {
		return 0, err
	}
	t.TurnEntryRev.Add(1)
	if cache != nil {
		cache.InvalidateThread(t.WorkspaceID, threadID)
	}
	// Record informational system notice in chat messages (NEVER deleting existing messages!)
	sumMsg := protocol.ChatMessage{
		ID:        newID("msg"),
		Role:      protocol.RoleMsgSystem,
		Status:    protocol.StatusComplete,
		CreatedAt: store.NowMs(),
		Blocks:    []protocol.MessageBlock{{Type: "text", Markdown: fmt.Sprintf("已整理早期 %d 条上下文记录（原始聊天记录保留完整）。", cutIdx)}},
		ThreadID:  &threadID,
	}
	_ = SaveMessage(t, sumMsg)
	return cutIdx + pruned, nil
}
