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
	"path"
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

type SkillPromptMeta struct {
	ID          string
	Title       string
	Description string
}

var (
	builtinOnce         sync.Once
	builtinSkills       []protocol.SkillDetailView
	builtinPromptSkills []SkillPromptMeta
	lockedBuiltinSkills map[string]bool

	skillsMtimeMu    sync.Mutex
	skillsMtimeCache = map[string]int64{}
)

func ensureBuiltinLoaded() {
	builtinOnce.Do(func() {
		_ = json.Unmarshal(builtinSkillsRaw, &builtinSkills)
		lockedBuiltinSkills = make(map[string]bool, len(builtinSkills))
		for _, s := range builtinSkills {
			if id := strings.ToLower(strings.TrimSpace(s.ID)); id != "" {
				lockedBuiltinSkills[id] = true
			}
			if s.IncludeInPrompt && s.Enabled {
				builtinPromptSkills = append(builtinPromptSkills, SkillPromptMeta{
					ID:          s.ID,
					Title:       s.Title,
					Description: s.Description,
				})
			}
		}
	})
}

func BuiltinSkills() []protocol.SkillDetailView {
	ensureBuiltinLoaded()
	return slices.Clone(builtinSkills)
}

// LockedBuiltinSkillNames returns a cloned set of built-in skill IDs that cannot be overwritten.
func LockedBuiltinSkillNames() map[string]bool {
	ensureBuiltinLoaded()
	out := make(map[string]bool, len(lockedBuiltinSkills))
	for k, v := range lockedBuiltinSkills {
		out[k] = v
	}
	return out
}

// IsLockedBuiltinSkill reports whether id collides with a built-in system skill.
func IsLockedBuiltinSkill(id string) bool {
	ensureBuiltinLoaded()
	return lockedBuiltinSkills[strings.ToLower(strings.TrimSpace(id))]
}

// SyncSkillsDirMtime checks .oka/skills on disk and bumps t.SkillRev when external edits occur.
func SyncSkillsDirMtime(t *store.Tenant) {
	if t == nil {
		return
	}
	skillsDir := filepath.Join(t.Dir, ".oka", "skills")
	var maxMtime int64
	var count int64
	if info, err := os.Stat(skillsDir); err == nil && info.IsDir() {
		maxMtime = info.ModTime().UnixNano()
		if entries, rerr := os.ReadDir(skillsDir); rerr == nil {
			for _, e := range entries {
				if !e.IsDir() {
					continue
				}
				count++
				sub := filepath.Join(skillsDir, e.Name())
				if si, serr := os.Stat(sub); serr == nil {
					if ns := si.ModTime().UnixNano(); ns > maxMtime {
						maxMtime = ns
					}
				}
				for _, fn := range []string{"skill.json", "SKILL.md"} {
					if fi, ferr := os.Stat(filepath.Join(sub, fn)); ferr == nil {
						count++
						if ns := fi.ModTime().UnixNano(); ns > maxMtime {
							maxMtime = ns
						}
					}
				}
			}
		}
	}
	sig := maxMtime ^ (count << 40)
	key := t.WorkspaceID + "\x00" + t.Dir
	skillsMtimeMu.Lock()
	prev, seen := skillsMtimeCache[key]
	if !seen {
		skillsMtimeCache[key] = sig
		if sig != 0 {
			t.SkillRev.Add(1)
		}
		skillsMtimeMu.Unlock()
		return
	}
	if prev != sig {
		skillsMtimeCache[key] = sig
		skillsMtimeMu.Unlock()
		t.SkillRev.Add(1)
		return
	}
	skillsMtimeMu.Unlock()
}

// ListEnabledPromptSkills returns enabled prompt-visible skills in deterministic order.
func ListEnabledPromptSkills(tenantDir, disabledJSON string) []SkillPromptMeta {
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
	out := make([]SkillPromptMeta, 0, len(builtinPromptSkills))
	written := make(map[string]bool, len(builtinPromptSkills))
	var customEntries []SkillPromptMeta
	skillsDir := filepath.Join(tenantDir, ".oka", "skills")
	if entries, err := os.ReadDir(skillsDir); err == nil && len(entries) > 0 {
		overrides := make(map[string]SkillPromptMeta, len(entries))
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
			meta := SkillPromptMeta{ID: s.ID, Title: s.Title, Description: s.Description}
			overrides[s.ID] = meta
			if !disabled[s.ID] && (s.Source == "workspace" || s.IncludeInPrompt) {
				customEntries = append(customEntries, meta)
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
			out = append(out, s)
		}
		for _, s := range customEntries {
			if written[s.ID] {
				continue
			}
			written[s.ID] = true
			out = append(out, s)
		}
		return out
	}
	for _, s := range builtinPromptSkills {
		if disabled[s.ID] {
			continue
		}
		out = append(out, s)
	}
	return out
}

// RenderEnabledSkillsForPromptFast builds the enabled skill catalog without
// cloning full SKILL.md bodies or hitting SQLite again.
func RenderEnabledSkillsForPromptFast(tenantDir, disabledJSON string) string {
	list := ListEnabledPromptSkills(tenantDir, disabledJSON)
	if len(list) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, s := range list {
		fmt.Fprintf(&sb, "- **%s** (`%s`): %s\n", s.Title, s.ID, s.Description)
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

func normalizeProtectedPaths(raw []string) []string {
	var out []string
	seen := map[string]bool{}
	for _, p := range raw {
		np := strings.TrimSpace(p)
		np = strings.Trim(np, `"'`)
		np = strings.ReplaceAll(np, `\`, "/")
		np = strings.TrimPrefix(np, "./")
		np = strings.TrimPrefix(np, "/")
		if np == "" || seen[np] {
			continue
		}
		seen[np] = true
		out = append(out, np)
	}
	return out
}

// MatchProtectedSkillPath checks whether targetPath matches any protectedPaths
// rule declared by an enabled skill (supporting full relative path, basename,
// path.Match globs, and directory prefix rules like "secrets/" or "secrets/*").
func MatchProtectedSkillPath(t *store.Tenant, targetPath string) (skillTitle string, pattern string, matched bool) {
	if t == nil {
		return "", "", false
	}
	norm := strings.TrimSpace(targetPath)
	norm = strings.Trim(norm, `"'`)
	norm = strings.ReplaceAll(norm, `\`, "/")
	norm = strings.TrimPrefix(norm, "./")
	norm = strings.TrimPrefix(norm, "/")
	if norm == "" {
		return "", "", false
	}
	norm = path.Clean(norm)
	if norm == "." || norm == "/" {
		return "", "", false
	}
	normLC := strings.ToLower(norm)
	baseLC := strings.ToLower(path.Base(norm))

	disabled := LoadDisabledSet(t, store.MetaDisabledSkills)
	for _, sk := range ListSkillDetails(t, disabled) {
		if !sk.Enabled || len(sk.ProtectedPaths) == 0 {
			continue
		}
		title := sk.Title
		if title == "" {
			title = sk.ID
		}
		for _, rawPat := range sk.ProtectedPaths {
			pat := strings.ReplaceAll(strings.TrimSpace(rawPat), `\`, "/")
			pat = strings.TrimPrefix(pat, "./")
			pat = strings.TrimPrefix(pat, "/")
			if pat == "" {
				continue
			}
			patLC := strings.ToLower(pat)
			if strings.HasSuffix(patLC, "/") {
				dir := strings.TrimSuffix(patLC, "/")
				if normLC == dir || strings.HasPrefix(normLC, patLC) {
					return title, rawPat, true
				}
				continue
			}
			if ok, _ := path.Match(patLC, normLC); ok {
				return title, rawPat, true
			}
			if !strings.Contains(patLC, "/") {
				if ok, _ := path.Match(patLC, baseLC); ok {
					return title, rawPat, true
				}
			}
			if strings.HasSuffix(patLC, "/*") {
				prefix := strings.TrimSuffix(patLC, "*")
				if strings.HasPrefix(normLC, prefix) {
					return title, rawPat, true
				}
			}
		}
	}
	return "", "", false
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
			ProtectedPaths: slices.Clone(s.ProtectedPaths),
		})
	}
	return out
}

func listSkillReferences(skillDir string) []string {
	var out []string
	if info, err := os.Stat(filepath.Join(skillDir, "SKILL.md")); err == nil && !info.IsDir() {
		out = append(out, "SKILL.md")
	}
	refsDir := filepath.Join(skillDir, "references")
	_ = filepath.WalkDir(refsDir, func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		if rel, rerr := filepath.Rel(skillDir, p); rerr == nil {
			out = append(out, filepath.ToSlash(rel))
		}
		return nil
	})
	slices.Sort(out)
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
		skillDir := filepath.Join(skillsDir, e.Name())
		raw, err := os.ReadFile(filepath.Join(skillDir, "skill.json"))
		if err != nil {
			continue
		}
		var s protocol.SkillDetailView
		if json.Unmarshal(raw, &s) != nil || s.ID == "" {
			continue
		}
		s.Enabled = !disabled[s.ID]
		if refs := listSkillReferences(skillDir); len(refs) > 0 {
			s.References = refs
		}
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
	if IsLockedBuiltinSkill(name) {
		return protocol.SkillDetailView{}, fmt.Errorf("builtin skill %q is locked and cannot be overwritten", name)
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
	var fmProtected []string
	// Simple YAML frontmatter parse for Claude Code SKILL.md compatibility
	if strings.HasPrefix(body, "---\n") || strings.HasPrefix(body, "---\r\n") {
		if end := strings.Index(body[4:], "\n---"); end >= 0 {
			fm := body[4 : 4+end]
			inProtectedList := false
			for _, rawLn := range strings.Split(fm, "\n") {
				ln := strings.TrimRight(rawLn, "\r")
				tr := strings.TrimSpace(ln)
				if inProtectedList {
					if strings.HasPrefix(tr, "- ") {
						item := strings.Trim(strings.TrimSpace(strings.TrimPrefix(tr, "- ")), `"'`)
						if item != "" {
							fmProtected = append(fmProtected, item)
						}
						continue
					}
					if tr == "" {
						continue
					}
					inProtectedList = false
				}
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
				case "protected_paths":
					if v == "" {
						inProtectedList = true
					} else {
						inner := strings.TrimPrefix(strings.TrimSuffix(v, "]"), "[")
						for _, part := range strings.Split(inner, ",") {
							if item := strings.Trim(strings.TrimSpace(part), `"'`); item != "" {
								fmProtected = append(fmProtected, item)
							}
						}
					}
				}
			}
			body = strings.TrimSpace(body[4+end+4:])
		}
	}
	protectedPaths := normalizeProtectedPaths(req.ProtectedPaths)
	if len(protectedPaths) == 0 && len(fmProtected) > 0 {
		protectedPaths = normalizeProtectedPaths(fmProtected)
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
		ProtectedPaths: protectedPaths,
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
		if c.ReadPolicy == "" && c.MethodPolicies["*"] == "" {
			c.ReadPolicy = protocol.PermAllow
		}
		if c.WritePolicy == "" && c.MethodPolicies["*"] == "" {
			c.WritePolicy = protocol.PermAsk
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
	existing, hasExisting := readStoredConnector(t, id)
	policies := req.MethodPolicies
	if policies == nil {
		if hasExisting && len(existing.MethodPolicies) > 0 {
			policies = existing.MethodPolicies
		} else {
			policies = map[string]protocol.PermissionAction{}
		}
	}
	readPol := protocol.PermissionAction("")
	if hasExisting {
		readPol = existing.ReadPolicy
	}
	if req.ReadPolicy != nil && *req.ReadPolicy != "" {
		readPol = *req.ReadPolicy
	}
	if readPol == "" && policies["*"] == "" {
		readPol = protocol.PermAllow
	}
	writePol := protocol.PermissionAction("")
	if hasExisting {
		writePol = existing.WritePolicy
	}
	if req.WritePolicy != nil && *req.WritePolicy != "" {
		writePol = *req.WritePolicy
	}
	if writePol == "" && policies["*"] == "" {
		writePol = protocol.PermAsk
	}
	var discovered []protocol.ConnectorToolMeta
	if hasExisting && len(existing.DiscoveredTools) > 0 {
		discovered = existing.DiscoveredTools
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
		ReadPolicy:        readPol,
		WritePolicy:       writePol,
		DiscoveredTools:   discovered,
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

// InferConnectorToolAccess conservatively infers "read" vs "write" solely when
// an MCP server did not provide annotations.readOnlyHint.
func InferConnectorToolAccess(method string) string {
	m := strings.ToLower(strings.TrimSpace(method))
	if m == "" || m == "probe" {
		return "read"
	}
	for _, pfx := range []string{"get_", "list_", "search_", "read_", "query_", "fetch_"} {
		if strings.HasPrefix(m, pfx) {
			return "read"
		}
	}
	return "write"
}

// EvaluateConnectorMethodPolicy resolves the effective permission action and
// read/write classification for (connector id, method) with precedence:
//   1. Look up DiscoveredTools (or infer by name) for access/destructive/requiresConfirmation/source
//   2. Exact c.MethodPolicies[method]
//   3. MCP requiresConfirmation: true -> PermAsk
//   4. Connector readPolicy (default PermAllow) or writePolicy (default PermAsk)
//   5. Wildcard c.MethodPolicies["*"]
//   6. c.OnlyReviewedTools && method not in c.ReviewedTools -> PermAsk
func EvaluateConnectorMethodPolicy(t *store.Tenant, id, method string) (action protocol.PermissionAction, access string, destructive bool, connTitle string, source string) {
	id = strings.TrimSpace(id)
	method = strings.TrimSpace(method)
	c, ok := GetConnector(t, id)
	if !ok {
		return protocol.PermAllow, InferConnectorToolAccess(method), false, id, "inferred"
	}
	title := strings.TrimSpace(c.Title)
	if title == "" {
		title = c.ID
	}
	access = InferConnectorToolAccess(method)
	source = "inferred"
	reqConf := false
	if method != "" && len(c.DiscoveredTools) > 0 {
		found := false
		for _, meta := range c.DiscoveredTools {
			if meta.Name == method {
				if meta.Access == "read" || meta.Access == "write" {
					access = meta.Access
				}
				destructive = meta.DestructiveHint
				reqConf = meta.RequiresConfirmation
				if meta.Source != "" {
					source = meta.Source
				}
				found = true
				break
			}
		}
		if !found {
			for _, meta := range c.DiscoveredTools {
				if strings.EqualFold(meta.Name, method) {
					if meta.Access == "read" || meta.Access == "write" {
						access = meta.Access
					}
					destructive = meta.DestructiveHint
					reqConf = meta.RequiresConfirmation
					if meta.Source != "" {
						source = meta.Source
					}
					break
				}
			}
		}
	}
	if method != "" && len(c.MethodPolicies) > 0 {
		if act, exists := c.MethodPolicies[method]; exists && act != "" {
			return act, access, destructive, title, source
		}
	}
	if reqConf {
		return protocol.PermAsk, access, destructive, title, source
	}
	var catPol protocol.PermissionAction
	if access == "read" {
		catPol = c.ReadPolicy
	} else {
		catPol = c.WritePolicy
	}
	if catPol == "" && len(c.MethodPolicies) > 0 {
		catPol = c.MethodPolicies["*"]
	}
	if catPol == "" {
		if access == "read" {
			catPol = protocol.PermAllow
		} else {
			catPol = protocol.PermAsk
		}
	}
	action = catPol
	if action == protocol.PermAllow && c.OnlyReviewedTools && method != "" && !slices.Contains(c.ReviewedTools, method) {
		action = protocol.PermAsk
	}
	return action, access, destructive, title, source
}

func resolveConnectorAuth(t *store.Tenant, c *protocol.ConnectorView) (authHeader, authPrefix, token string) {
	authHeader = "Authorization"
	authPrefix = "Bearer "
	if sc, found := readStoredConnector(t, c.ID); found {
		if strings.TrimSpace(sc.AuthHeader) != "" {
			authHeader = strings.TrimSpace(sc.AuthHeader)
		}
		if sc.AuthPrefix != "" {
			authPrefix = sc.AuthPrefix
		}
	}
	if c.AuthVaultKey != nil {
		var v vault.SQLiteVault
		if pt, found, err := v.Get(t.DB, t.Cipher, *c.AuthVaultKey); err == nil && found {
			token = string(pt)
		}
	}
	return authHeader, authPrefix, token
}

func parseMCPToolsList(body []byte) ([]string, []protocol.ConnectorToolMeta) {
	var parsed struct {
		Result struct {
			Tools []struct {
				Name        string `json:"name"`
				Description string `json:"description"`
				Annotations *struct {
					ReadOnlyHint         *bool `json:"readOnlyHint"`
					DestructiveHint      *bool `json:"destructiveHint"`
					RequiresConfirmation *bool `json:"requiresConfirmation"`
					RequireApproval      *bool `json:"requireApproval"`
				} `json:"annotations"`
			} `json:"tools"`
		} `json:"result"`
	}
	if json.Unmarshal(body, &parsed) != nil {
		return nil, nil
	}
	names := make([]string, 0, len(parsed.Result.Tools))
	metas := make([]protocol.ConnectorToolMeta, 0, len(parsed.Result.Tools))
	for _, tl := range parsed.Result.Tools {
		n := strings.TrimSpace(tl.Name)
		if n == "" {
			continue
		}
		a := tl.Annotations
		destructive := a != nil && a.DestructiveHint != nil && *a.DestructiveHint
		reqConf := a != nil && ((a.RequiresConfirmation != nil && *a.RequiresConfirmation) || (a.RequireApproval != nil && *a.RequireApproval))
		var access, source string
		switch {
		case destructive:
			access = "write"
			source = "mcp_annotation"
		case a != nil && a.ReadOnlyHint != nil:
			if *a.ReadOnlyHint {
				access = "read"
			} else {
				access = "write"
			}
			source = "mcp_annotation"
		default:
			access = InferConnectorToolAccess(n)
			source = "inferred"
		}
		names = append(names, n)
		metas = append(metas, protocol.ConnectorToolMeta{
			Name:                 n,
			Description:          strings.TrimSpace(tl.Description),
			Access:               access,
			DestructiveHint:      destructive,
			RequiresConfirmation: reqConf,
			Source:               source,
		})
	}
	return names, metas
}

// ProbeConnector performs a real MCP JSON-RPC 2.0 initialize + tools/list probe for mcp_http.
func ProbeConnector(ctx context.Context, t *store.Tenant, id string) map[string]any {
	return ProbeConnectorWithClient(ctx, t, id, nil)
}

// ProbeConnectorWithClient performs an MCP probe using customClient when provided (for
// offline unit tests against httptest.Server). When customClient is nil, strict public-URL
// validation and an SSRF-safe HTTP client are enforced.
func ProbeConnectorWithClient(ctx context.Context, t *store.Tenant, id string, customClient *http.Client) map[string]any {
	c, ok := GetConnector(t, id)
	if !ok {
		return map[string]any{"ok": false, "error": "connector not found"}
	}
	if c.Endpoint == nil || strings.TrimSpace(*c.Endpoint) == "" {
		return map[string]any{"ok": c.Connected, "id": id, "message": "已配置（未设置远程 Endpoint）"}
	}
	ep := strings.TrimSpace(*c.Endpoint)
	client := customClient
	if client == nil {
		if err := tools.ValidatePublicURL(ep); err != nil {
			return map[string]any{"ok": false, "id": id, "error": err.Error()}
		}
		client = tools.NewSafeHTTPClient(8 * time.Second)
	}
	authHeader, authPrefix, token := resolveConnectorAuth(t, c)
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
		sessionID := strings.TrimSpace(resp.Header.Get("Mcp-Session-Id"))
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		out := map[string]any{"ok": resp.StatusCode < 400, "id": id, "status": resp.StatusCode, "preview": string(body)}
		if resp.StatusCode < 400 {
			listBody, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": map[string]any{},
			})
			if lreq, lerr := http.NewRequestWithContext(ctx, http.MethodPost, ep, bytes.NewReader(listBody)); lerr == nil {
				lreq.Header.Set("Content-Type", "application/json")
				if sessionID != "" {
					lreq.Header.Set("Mcp-Session-Id", sessionID)
				}
				if token != "" {
					lreq.Header.Set(authHeader, authPrefix+token)
				}
				if lresp, ldoErr := client.Do(lreq); ldoErr == nil {
					lraw, _ := io.ReadAll(io.LimitReader(lresp.Body, 64*1024))
					_ = lresp.Body.Close()
					if lresp.StatusCode < 400 {
						if names, metas := parseMCPToolsList(lraw); len(metas) > 0 {
							out["tools"] = names
							out["toolMetas"] = metas
							if sc, found := readStoredConnector(t, id); found {
								sc.DiscoveredTools = metas
								if raw, merr := json.MarshalIndent(sc, "", "  "); merr == nil {
									_ = os.WriteFile(filepath.Join(t.Dir, ".oka", "connectors", id, "connector.json"), raw, 0o644)
								}
							}
						}
					}
				}
			}
		}
		return out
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

// CallConnector executes a connector probe (when method is empty or "probe"),
// an MCP JSON-RPC 2.0 tools/call (for mcp_http), or a safe HTTP request.
func CallConnector(ctx context.Context, t *store.Tenant, id, method string, params map[string]any) map[string]any {
	method = strings.TrimSpace(method)
	if method == "" || strings.EqualFold(method, "probe") {
		return ProbeConnector(ctx, t, id)
	}
	c, ok := GetConnector(t, id)
	if !ok {
		return map[string]any{"ok": false, "id": id, "method": method, "error": "connector not found"}
	}
	if c.Endpoint == nil || strings.TrimSpace(*c.Endpoint) == "" {
		return map[string]any{"ok": false, "id": id, "method": method, "error": "connector endpoint not configured"}
	}
	ep := strings.TrimSpace(*c.Endpoint)
	if err := tools.ValidatePublicURL(ep); err != nil {
		return map[string]any{"ok": false, "id": id, "method": method, "error": err.Error()}
	}
	authHeader, authPrefix, token := resolveConnectorAuth(t, c)
	client := tools.NewSafeHTTPClient(15 * time.Second)
	if params == nil {
		params = map[string]any{}
	}
	if c.Transport == protocol.TransportMCPHTTP {
		rpcBody, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      3,
			"method":  "tools/call",
			"params":  map[string]any{"name": method, "arguments": params},
		})
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, ep, bytes.NewReader(rpcBody))
		if err != nil {
			return map[string]any{"ok": false, "id": id, "method": method, "error": err.Error()}
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set(authHeader, authPrefix+token)
		}
		resp, err := client.Do(req)
		if err != nil {
			return map[string]any{"ok": false, "id": id, "method": method, "error": err.Error()}
		}
		defer resp.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		resMap := map[string]any{"ok": resp.StatusCode < 400, "id": id, "method": method, "status": resp.StatusCode, "preview": string(body)}
		var parsed any
		if json.Unmarshal(body, &parsed) == nil {
			resMap["result"] = parsed
		}
		return resMap
	}
	var req *http.Request
	var err error
	if len(params) > 0 {
		b, _ := json.Marshal(params)
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, ep, bytes.NewReader(b))
		if err == nil {
			req.Header.Set("Content-Type", "application/json")
		}
	} else {
		req, err = http.NewRequestWithContext(ctx, http.MethodGet, ep, nil)
	}
	if err != nil {
		return map[string]any{"ok": false, "id": id, "method": method, "error": err.Error()}
	}
	if token != "" {
		req.Header.Set(authHeader, authPrefix+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		return map[string]any{"ok": false, "id": id, "method": method, "error": err.Error()}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	return map[string]any{"ok": resp.StatusCode < 400, "id": id, "method": method, "status": resp.StatusCode, "preview": string(body)}
}
