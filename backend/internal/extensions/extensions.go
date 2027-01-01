// Package extensions lazily loads the embedded curated built-in skill catalog
// (via //go:embed + sync.Once), manages workspace custom skills and connectors,
// runs L1 static lint + hardcoded secret checks, and executes real MCP
// JSON-RPC 2.0 initialize / tools/list / tools/call probes.
package extensions

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
	"github.com/wuonhai/oka/internal/vault"
)

//go:embed data/builtin_skills.json
var builtinSkillsRaw []byte

type promptSkillEntry struct {
	ID          string
	Title       string
	Description string
}

var (
	builtinOnce         sync.Once
	builtinSkills       []protocol.SkillDetailView
	builtinPromptSkills []promptSkillEntry
)

func BuiltinSkills() []protocol.SkillDetailView {
	builtinOnce.Do(func() {
		_ = json.Unmarshal(builtinSkillsRaw, &builtinSkills)
		for _, s := range builtinSkills {
			if s.IncludeInPrompt && s.Enabled {
				builtinPromptSkills = append(builtinPromptSkills, promptSkillEntry{
					ID:          s.ID,
					Title:       s.Title,
					Description: s.Description,
				})
			}
		}
	})
	return slices.Clone(builtinSkills)
}

func ensureBuiltinLoaded() {
	builtinOnce.Do(func() {
		_ = json.Unmarshal(builtinSkillsRaw, &builtinSkills)
		for _, s := range builtinSkills {
			if s.IncludeInPrompt && s.Enabled {
				builtinPromptSkills = append(builtinPromptSkills, promptSkillEntry{
					ID:          s.ID,
					Title:       s.Title,
					Description: s.Description,
				})
			}
		}
	})
}

// RenderEnabledSkillsForPromptFast builds the enabled skill catalog without
// cloning full SKILL.md bodies or hitting SQLite again.
func RenderEnabledSkillsForPromptFast(tenantDir, disabledJSON string) string {
	ensureBuiltinLoaded()
	var disabled map[string]bool
	if strings.TrimSpace(disabledJSON) != "" && disabledJSON != "[]" {
		var list []string
		if json.Unmarshal([]byte(disabledJSON), &list) == nil && len(list) > 0 {
			disabled = make(map[string]bool, len(list))
			for _, id := range list {
				disabled[id] = true
			}
		}
	}
	var sb strings.Builder
	written := make(map[string]bool, len(builtinPromptSkills))
	var customEntries []promptSkillEntry
	skillsDir := filepath.Join(tenantDir, ".oka", "skills")
	if entries, err := os.ReadDir(skillsDir); err == nil && len(entries) > 0 {
		overrides := make(map[string]promptSkillEntry, len(entries))
		for _, e := range entries {
			if !e.IsDir() || !IsValidSlug(e.Name()) {
				continue
			}
			raw, rerr := os.ReadFile(filepath.Join(skillsDir, e.Name(), "skill.json"))
			if rerr != nil {
				continue
			}
			var s protocol.SkillDetailView
			if json.Unmarshal(raw, &s) != nil || s.ID == "" {
				continue
			}
			overrides[s.ID] = promptSkillEntry{ID: s.ID, Title: s.Title, Description: s.Description}
			if !disabled[s.ID] && (s.Source == "workspace" || s.IncludeInPrompt) {
				customEntries = append(customEntries, overrides[s.ID])
			}
		}
		for _, s := range builtinPromptSkills {
			if disabled[s.ID] {
				continue
			}
			if ov, ok := overrides[s.ID]; ok {
				s = ov
			}
			written[s.ID] = true
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", s.Title, s.ID, s.Description)
		}
		for _, s := range customEntries {
			if written[s.ID] {
				continue
			}
			written[s.ID] = true
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", s.Title, s.ID, s.Description)
		}
	} else {
		for _, s := range builtinPromptSkills {
			if disabled[s.ID] {
				continue
			}
			fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", s.Title, s.ID, s.Description)
		}
	}
	if sb.Len() == 0 {
		return ""
	}
	return "## 已启用技能（按需调用 `read_skill(id)` 阅读完整操作手册）\n" + strings.TrimSpace(sb.String())
}

// RenderAllEnabledSkillsForPrompt summarizes all enabled workspace custom skills
// and IncludeInPrompt built-in skills so the agent can call read_skill(id).
func RenderAllEnabledSkillsForPrompt(t *store.Tenant) string {
	var raw string
	_ = t.Reader().QueryRow(`SELECT value FROM meta WHERE key = ?`, store.MetaDisabledSkills).Scan(&raw)
	return RenderEnabledSkillsForPromptFast(t.Dir, raw)
}

// GetSkillManual fetches the full SkillDetailView (including SKILL.md body) by ID.
func GetSkillManual(t *store.Tenant, id string) (protocol.SkillDetailView, bool) {
	id = strings.TrimSpace(id)
	if id == "" {
		return protocol.SkillDetailView{}, false
	}
	disabled := LoadDisabledSet(t, store.MetaDisabledSkills)
	for _, s := range ListSkillDetails(t, disabled) {
		if s.ID == id || strings.EqualFold(s.Name, id) {
			return s, true
		}
	}
	return protocol.SkillDetailView{}, false
}

var slugRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

func IsValidSlug(s string) bool {
	return slugRe.MatchString(s) && !strings.Contains(s, "..")
}

var secretPatterns = []*regexp.Regexp{
	regexp.MustCompile(`sk-[A-Za-z0-9_-]{20,}`),
	regexp.MustCompile(`ghp_[A-Za-z0-9]{20,}`),
	regexp.MustCompile(`github_pat_[A-Za-z0-9_]{20,}`),
	regexp.MustCompile(`shpat_[A-Za-z0-9]{20,}`),
	regexp.MustCompile(`xoxb-[A-Za-z0-9-]{20,}`),
	regexp.MustCompile(`AKIA[0-9A-Z]{16}`),
}

func ScanHardcodedSecrets(text string) []string {
	var hits []string
	for _, re := range secretPatterns {
		if re.MatchString(text) {
			hits = append(hits, re.String()[:min(16, len(re.String()))])
		}
	}
	return hits
}

func LoadDisabledSet(t *store.Tenant, key string) map[string]bool {
	var list []string
	_, _ = store.GetMetaJSON(t.Reader(), key, &list)
	out := make(map[string]bool, len(list))
	for _, id := range list {
		out[id] = true
	}
	return out
}

func SaveDisabledSet(t *store.Tenant, key string, m map[string]bool) error {
	list := make([]string, 0, len(m))
	for id, off := range m {
		if off {
			list = append(list, id)
		}
	}
	slices.Sort(list)
	if err := store.SetMetaJSON(t.DB, key, list); err != nil {
		return err
	}
	if key == store.MetaDisabledSkills {
		t.SkillRev.Add(1)
	}
	return nil
}

func ListSkills(t *store.Tenant) []protocol.SkillView {
	disabled := LoadDisabledSet(t, store.MetaDisabledSkills)
	all := ListSkillDetails(t, disabled)
	out := make([]protocol.SkillView, 0, len(all))
	for _, s := range all {
		cat := s.Category
		out = append(out, protocol.SkillView{
			ID: s.ID, Name: s.Title, Description: s.Description,
			Enabled: s.Enabled, Source: s.Source, Category: &cat,
		})
	}
	return out
}

func ListSkillDetails(t *store.Tenant, disabled map[string]bool) []protocol.SkillDetailView {
	byID := map[string]protocol.SkillDetailView{}
	var order []string
	for _, s := range BuiltinSkills() {
		s.Enabled = !disabled[s.ID]
		byID[s.ID] = s
		order = append(order, s.ID)
	}
	skillsDir := filepath.Join(t.Dir, ".oka", "skills")
	entries, _ := os.ReadDir(skillsDir)
	for _, e := range entries {
		if !e.IsDir() || !IsValidSlug(e.Name()) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(skillsDir, e.Name(), "skill.json"))
		if err != nil {
			continue
		}
		var s protocol.SkillDetailView
		if json.Unmarshal(raw, &s) != nil || s.ID == "" {
			continue
		}
		s.Enabled = !disabled[s.ID]
		if _, exists := byID[s.ID]; !exists {
			order = append(order, s.ID)
		}
		byID[s.ID] = s
	}
	out := make([]protocol.SkillDetailView, 0, len(order))
	for _, id := range order {
		out = append(out, byID[id])
	}
	return out
}

func SaveSkill(t *store.Tenant, req protocol.UpsertSkillRequest) (protocol.SkillDetailView, error) {
	name := strings.TrimSpace(req.Name)
	if !IsValidSlug(name) {
		return protocol.SkillDetailView{}, fmt.Errorf("skill name must match [a-z0-9._-]")
	}
	if hits := ScanHardcodedSecrets(req.ManualMarkdown); len(hits) > 0 {
		return protocol.SkillDetailView{}, fmt.Errorf("refusing hardcoded secret in skill")
	}
	title := name
	if req.Title != nil && strings.TrimSpace(*req.Title) != "" {
		title = strings.TrimSpace(*req.Title)
	}
	desc := ""
	if req.Description != nil {
		desc = strings.TrimSpace(*req.Description)
	}
	cat := "custom"
	if req.Category != nil && strings.TrimSpace(*req.Category) != "" {
		cat = strings.TrimSpace(*req.Category)
	}
	body := req.ManualMarkdown
	// Simple YAML frontmatter parse for Claude Code SKILL.md compatibility
	if strings.HasPrefix(body, "---\n") || strings.HasPrefix(body, "---\r\n") {
		if end := strings.Index(body[4:], "\n---"); end >= 0 {
			fm := body[4 : 4+end]
			for _, ln := range strings.Split(fm, "\n") {
				k, v, ok := strings.Cut(ln, ":")
				if !ok {
					continue
				}
				k = strings.TrimSpace(k)
				v = strings.Trim(strings.TrimSpace(v), `"'`)
				switch k {
				case "title":
					if req.Title == nil && v != "" {
						title = v
					}
				case "description":
					if desc == "" {
						desc = v
					}
				case "category":
					if req.Category == nil && v != "" {
						cat = v
					}
				}
			}
			body = strings.TrimSpace(body[4+end+4:])
		}
	}
	if desc == "" || strings.ContainsAny(desc, "\r\n") {
		return protocol.SkillDetailView{}, fmt.Errorf("skill description must be a non-empty single line")
	}
	inPrompt := false
	if req.IncludeInPrompt != nil {
		inPrompt = *req.IncludeInPrompt
	}
	detail := protocol.SkillDetailView{
		ID: name, Name: name, Title: title, Description: desc, Category: cat,
		IncludeInPrompt: inPrompt, Enabled: true, Aliases: req.Aliases,
		Source: "workspace", ManualMarkdown: body, References: []string{},
	}
	dir := filepath.Join(t.Dir, ".oka", "skills", name)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return detail, err
	}
	raw, _ := json.MarshalIndent(detail, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "skill.json"), raw, 0o644); err != nil {
		return detail, err
	}
	_ = os.WriteFile(filepath.Join(dir, "SKILL.md"), []byte(body), 0o644)
	t.SkillRev.Add(1)
	return detail, nil
}

func DeleteSkill(t *store.Tenant, id string) (bool, error) {
	if !IsValidSlug(id) {
		return false, fmt.Errorf("invalid skill id")
	}
	dir := filepath.Join(t.Dir, ".oka", "skills", id)
	if _, err := os.Stat(dir); err != nil {
		return false, nil
	}
	err := os.RemoveAll(dir)
	if err == nil {
		t.SkillRev.Add(1)
	}
	return true, err
}

// ---------- Connectors + Encrypted Vault + Real MCP JSON-RPC 2.0 ----------

func ListVaultKeysSet(t *store.Tenant) map[string]bool {
	var v vault.SQLiteVault
	names, _ := v.ListNames(t.DB)
	out := make(map[string]bool, len(names))
	for _, n := range names {
		out[n] = true
	}
	return out
}

func ListConnectors(t *store.Tenant) []protocol.ConnectorView {
	disabled := LoadDisabledSet(t, store.MetaDisabledConns)
	vKeys := ListVaultKeysSet(t)
	dir := filepath.Join(t.Dir, ".oka", "connectors")
	entries, _ := os.ReadDir(dir)
	out := []protocol.ConnectorView{}
	for _, e := range entries {
		if !e.IsDir() || !IsValidSlug(e.Name()) {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, e.Name(), "connector.json"))
		if err != nil {
			continue
		}
		var c protocol.ConnectorView
		if json.Unmarshal(raw, &c) != nil || c.ID == "" {
			continue
		}
		c.Enabled = !disabled[c.ID]
		c.Connected = c.Enabled && (!c.RequireAuth || (c.AuthVaultKey != nil && vKeys[*c.AuthVaultKey]))
		out = append(out, c)
	}
	return out
}

func GetConnector(t *store.Tenant, id string) (*protocol.ConnectorView, bool) {
	for _, c := range ListConnectors(t) {
		if c.ID == id {
			cp := c
			return &cp, true
		}
	}
	return nil, false
}

type storedConnector struct {
	protocol.ConnectorView
	Args       []string `json:"args,omitempty"`
	AuthHeader string   `json:"authHeader,omitempty"`
	AuthPrefix string   `json:"authPrefix,omitempty"`
}

func readStoredConnector(t *store.Tenant, id string) (storedConnector, bool) {
	if !IsValidSlug(id) {
		return storedConnector{}, false
	}
	raw, err := os.ReadFile(filepath.Join(t.Dir, ".oka", "connectors", id, "connector.json"))
	if err != nil {
		return storedConnector{}, false
	}
	var sc storedConnector
	if json.Unmarshal(raw, &sc) != nil || sc.ID == "" {
		return storedConnector{}, false
	}
	return sc, true
}

func SaveConnector(t *store.Tenant, req protocol.UpsertConnectorRequest) (protocol.ConnectorView, error) {
	id := strings.TrimSpace(req.ID)
	if !IsValidSlug(id) {
		return protocol.ConnectorView{}, fmt.Errorf("invalid connector id")
	}
	if req.ManualMarkdown != nil && len(ScanHardcodedSecrets(*req.ManualMarkdown)) > 0 {
		return protocol.ConnectorView{}, fmt.Errorf("refusing hardcoded secret in connector manual")
	}
	if strings.TrimSpace(req.Title) == "" {
		req.Title = id
	}
	if req.Transport == "" {
		req.Transport = protocol.TransportHTTP
	}
	reqAuth := true
	if req.RequireAuth != nil {
		reqAuth = *req.RequireAuth
	}
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
	}
	vKey := "connector:" + id
	if req.AuthVaultKey != nil && strings.TrimSpace(*req.AuthVaultKey) != "" {
		vKey = strings.TrimSpace(*req.AuthVaultKey)
	}
	if req.APIKey != nil && strings.TrimSpace(*req.APIKey) != "" {
		var v vault.SQLiteVault
		if err := v.Put(t.DB, t.Cipher, vKey, []byte(strings.TrimSpace(*req.APIKey)), store.NowMs()); err != nil {
			return protocol.ConnectorView{}, err
		}
	}
	vKeys := ListVaultKeysSet(t)
	var vKeyPtr *string
	if reqAuth || vKeys[vKey] {
		vKeyPtr = &vKey
	}
	policies := req.MethodPolicies
	if policies == nil {
		policies = map[string]protocol.PermissionAction{}
	}
	view := protocol.ConnectorView{
		ID: id, Title: req.Title, Description: req.Description, Transport: req.Transport,
		Endpoint: req.Endpoint, Command: req.Command, IncludeInPrompt: req.IncludeInPrompt,
		RequireAuth: reqAuth, Enabled: enabled,
		Connected:         enabled && (!reqAuth || (vKeyPtr != nil && vKeys[*vKeyPtr])),
		Aliases:           req.Aliases,
		AllowedDomains:    req.AllowedDomains,
		AuthVaultKey:      vKeyPtr,
		OnlyReviewedTools: req.OnlyReviewedTools,
		ReviewedTools:     req.ReviewedTools,
		MethodPolicies:    policies,
		Source:            "workspace",
	}
	rec := storedConnector{
		ConnectorView: view,
		Args:          req.Args,
		AuthHeader:    strings.TrimSpace(req.AuthHeader),
		AuthPrefix:    req.AuthPrefix,
	}
	dir := filepath.Join(t.Dir, ".oka", "connectors", id)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return view, err
	}
	raw, _ := json.MarshalIndent(rec, "", "  ")
	if err := os.WriteFile(filepath.Join(dir, "connector.json"), raw, 0o644); err != nil {
		return view, err
	}
	if req.ManualMarkdown != nil && strings.TrimSpace(*req.ManualMarkdown) != "" {
		_ = os.WriteFile(filepath.Join(dir, "CONNECTOR.md"), []byte(*req.ManualMarkdown), 0o644)
	}
	return view, nil
}

func DeleteConnector(t *store.Tenant, id string) (bool, error) {
	if !IsValidSlug(id) {
		return false, fmt.Errorf("invalid connector id")
	}
	dir := filepath.Join(t.Dir, ".oka", "connectors", id)
	if _, err := os.Stat(dir); err != nil {
		return false, nil
	}
	var v vault.SQLiteVault
	_, _ = v.Delete(t.DB, "connector:"+id)
	return true, os.RemoveAll(dir)
}

// ProbeConnector performs a real MCP JSON-RPC 2.0 initialize / tools/list probe for mcp_http.
func ProbeConnector(ctx context.Context, t *store.Tenant, id string) map[string]any {
	c, ok := GetConnector(t, id)
	if !ok {
		return map[string]any{"ok": false, "error": "connector not found"}
	}
	if c.Endpoint == nil || strings.TrimSpace(*c.Endpoint) == "" {
		return map[string]any{"ok": c.Connected, "id": id, "message": "已配置（未设置远程 Endpoint）"}
	}
	ep := strings.TrimSpace(*c.Endpoint)
	if err := tools.ValidatePublicURL(ep); err != nil {
		return map[string]any{"ok": false, "id": id, "error": err.Error()}
	}
	authHeader := "Authorization"
	authPrefix := "Bearer "
	if sc, found := readStoredConnector(t, id); found {
		if strings.TrimSpace(sc.AuthHeader) != "" {
			authHeader = strings.TrimSpace(sc.AuthHeader)
		}
		if sc.AuthPrefix != "" {
			authPrefix = sc.AuthPrefix
		}
	}
	var token string
	if c.AuthVaultKey != nil {
		var v vault.SQLiteVault
		if pt, found, err := v.Get(t.DB, t.Cipher, *c.AuthVaultKey); err == nil && found {
			token = string(pt)
		}
	}
	client := tools.NewSafeHTTPClient(8 * time.Second)
	if c.Transport == protocol.TransportMCPHTTP {
		rpcBody, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0", "id": 1, "method": "initialize",
			"params": map[string]any{"protocolVersion": "2024-11-05", "clientInfo": map[string]any{"name": "oka-go", "version": "2.0.0"}, "capabilities": map[string]any{}},
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep, bytes.NewReader(rpcBody))
		if err != nil {
			return map[string]any{"ok": false, "id": id, "error": err.Error()}
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set(authHeader, authPrefix+token)
		}
		resp, err := client.Do(req)
		if err != nil {
			return map[string]any{"ok": false, "id": id, "error": err.Error()}
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return map[string]any{"ok": resp.StatusCode < 400, "id": id, "status": resp.StatusCode, "preview": string(body)}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, ep, nil)
	if err != nil {
		return map[string]any{"ok": false, "id": id, "error": err.Error()}
	}
	if token != "" {
		req.Header.Set(authHeader, authPrefix+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return map[string]any{"ok": false, "id": id, "error": err.Error()}
	}
	defer resp.Body.Close()
	return map[string]any{"ok": resp.StatusCode < 400, "id": id, "status": resp.StatusCode}
}
