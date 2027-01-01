package extensions

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

const (
	MetaDisabledPlugins    = "tenant_disabled_plugins"
	MaxPluginZipFileBytes  = 8 << 20
	MaxPluginZipTotalBytes = 32 << 20
	MaxPluginZipEntries    = 256
	MaxPluginPathBytes     = 512
	MaxPluginPathSegments  = 16
)

var (
	pluginSegmentRe = regexp.MustCompile(`^[A-Za-z0-9._-]+$`)
	windowsReserved = map[string]bool{
		"CON": true, "PRN": true, "AUX": true, "NUL": true,
		"COM1": true, "COM2": true, "COM3": true, "COM4": true, "COM5": true,
		"COM6": true, "COM7": true, "COM8": true, "COM9": true,
		"LPT1": true, "LPT2": true, "LPT3": true, "LPT4": true, "LPT5": true,
		"LPT6": true, "LPT7": true, "LPT8": true, "LPT9": true,
	}
	allowedPluginAssetMIME = map[string]string{
		".png":  "image/png",
		".jpg":  "image/jpeg",
		".jpeg": "image/jpeg",
		".webp": "image/webp",
	}
)

var builtinPluginSuites = []protocol.PluginBundleView{
	{
		ID:             "documents-suite",
		Name:           "documents-suite",
		DisplayName:    "文档与财务套件",
		Version:        "1.0.0",
		Description:    "覆盖公文写作、合同审查、多语翻译与经营财务分析的一体化办公能力包。",
		Author:         "OKA Team",
		Category:       "办公文档",
		Enabled:        true,
		Source:         "builtin",
		ConnectorIDs:   []string{},
		SkillIDs:       []string{"documents", "official-writing", "contract-review", "translation", "business-finance"},
		HostBindings:   []string{"web", "wechat", "feishu"},
		ExampleQueries: []string{"帮我审查这份采购合同的违约与付款条款", "根据上传的月度报表撰写经营财务简析"},
		Showcases: []protocol.PluginShowcaseItem{
			{ID: "doc-contract", Text: "审查合同风险并输出修订清单", Query: "帮我审查这份合同并列出高风险条款和修改建议"},
			{ID: "doc-finance", Text: "生成结构化经营财务简报", Query: "整理本月收支数据并生成财务摘要与异常项提醒"},
		},
	},
	{
		ID:             "always-on-automation",
		Name:           "always-on-automation",
		DisplayName:    "常驻自动化套件",
		Version:        "1.0.0",
		Description:    "支持定时任务、主动跟进、网页变动巡检与跨渠道消息推送。",
		Author:         "OKA Team",
		Category:       "自动化",
		Enabled:        true,
		Source:         "builtin",
		ConnectorIDs:   []string{},
		SkillIDs:       []string{"scheduling", "proactive-work", "live-page-checks", "messaging"},
		HostBindings:   []string{"web", "wechat", "feishu"},
		ExampleQueries: []string{"每个工作日早上九点推送昨日关键指标简报", "监控这个页面并在内容更新时微信提醒我"},
		Showcases: []protocol.PluginShowcaseItem{
			{ID: "auto-sched", Text: "创建工作日定时晨报并自动推送 IM", Query: "帮我设置每个工作日 09:00 汇总待办并推送给我"},
			{ID: "auto-watch", Text: "巡检网页状态变化并即时提醒", Query: "定期检查这个公告页面是否有新更新"},
		},
	},
	{
		ID:             "research-web",
		Name:           "research-web",
		DisplayName:    "深度研究与检索套件",
		Version:        "1.0.0",
		Description:    "面向广域调研、工作区检索、知识沉淀与商业简报的复合研究包。",
		Author:         "OKA Team",
		Category:       "研究洞察",
		Enabled:        true,
		Source:         "builtin",
		ConnectorIDs:   []string{},
		SkillIDs:       []string{"wide-research", "workspace-search", "knowledge-organization", "business-brief"},
		HostBindings:   []string{"web", "wechat", "feishu"},
		ExampleQueries: []string{"对比三家竞品的定价和核心差异，出一份简报", "在工作区历史资料中整理某项目的关键结论"},
		Showcases: []protocol.PluginShowcaseItem{
			{ID: "res-brief", Text: "生成竞品调研与商业简报", Query: "帮我调研这个赛道的主要竞品并输出一页商业简报"},
			{ID: "res-kb", Text: "整理并归档零散项目资料", Query: "把最近讨论的要点整理成结构化知识文档"},
		},
	},
	{
		ID:             "task-planner",
		Name:           "task-planner",
		DisplayName:    "任务与会议协同套件",
		Version:        "1.0.0",
		Description:    "串联目标拆解、待办管理、会议纪要跟进与费用报销核对。",
		Author:         "OKA Team",
		Category:       "协同效率",
		Enabled:        true,
		Source:         "builtin",
		ConnectorIDs:   []string{},
		SkillIDs:       []string{"task-management", "goals", "meeting-follow-up", "expense-reimbursement"},
		HostBindings:   []string{"web", "wechat", "feishu"},
		ExampleQueries: []string{"把这份会议记录拆成负责人清晰的待办清单", "核对这批报销发票并生成汇总表"},
		Showcases: []protocol.PluginShowcaseItem{
			{ID: "task-meeting", Text: "会议纪要一键转待办与提醒", Query: "提取本次会议的行动项、负责人和截止日期"},
			{ID: "task-expense", Text: "报销票据整理与异常核对", Query: "帮我按类别汇总这批报销单据并标注缺项"},
		},
	},
}

func isBuiltinPluginID(id string) bool {
	norm := strings.ToLower(strings.TrimSpace(id))
	for _, b := range builtinPluginSuites {
		if b.ID == norm {
			return true
		}
	}
	return false
}

func clonePluginView(p protocol.PluginBundleView) protocol.PluginBundleView {
	p.ConnectorIDs = slices.Clone(p.ConnectorIDs)
	if p.ConnectorIDs == nil {
		p.ConnectorIDs = []string{}
	}
	p.SkillIDs = slices.Clone(p.SkillIDs)
	if p.SkillIDs == nil {
		p.SkillIDs = []string{}
	}
	p.HostBindings = slices.Clone(p.HostBindings)
	if p.HostBindings == nil {
		p.HostBindings = []string{}
	}
	p.ExampleQueries = slices.Clone(p.ExampleQueries)
	if p.ExampleQueries == nil {
		p.ExampleQueries = []string{}
	}
	if p.Showcases != nil {
		sc := make([]protocol.PluginShowcaseItem, len(p.Showcases))
		for i, it := range p.Showcases {
			if it.Media != nil {
				mc := *it.Media
				it.Media = &mc
			}
			sc[i] = it
		}
		p.Showcases = sc
	} else {
		p.Showcases = []protocol.PluginShowcaseItem{}
	}
	return p
}

// validatePortablePluginPath enforces safe ASCII relative paths across OSes.
func validatePortablePluginPath(p string) (string, error) {
	if p == "" || len(p) > MaxPluginPathBytes {
		return "", fmt.Errorf("invalid plugin path length: %q", p)
	}
	if strings.Contains(p, `\`) || strings.HasPrefix(p, "/") {
		return "", fmt.Errorf("unsafe plugin path rejected: %q", p)
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("control character in plugin path: %q", p)
		}
	}
	segs := strings.Split(p, "/")
	if len(segs) > MaxPluginPathSegments {
		return "", fmt.Errorf("plugin path too deep: %q", p)
	}
	for _, seg := range segs {
		if seg == "" || seg == "." || seg == ".." || !pluginSegmentRe.MatchString(seg) {
			return "", fmt.Errorf("invalid plugin path segment %q in %q", seg, p)
		}
		base := seg
		if dot := strings.IndexByte(seg, '.'); dot >= 0 {
			base = seg[:dot]
		}
		if windowsReserved[strings.ToUpper(base)] {
			return "", fmt.Errorf("reserved device name %q in plugin path %q", seg, p)
		}
	}
	return strings.Join(segs, "/"), nil
}

type pluginManifest struct {
	ID             string                        `json:"id"`
	Name           string                        `json:"name"`
	DisplayName    string                        `json:"displayName"`
	Version        string                        `json:"version"`
	Description    string                        `json:"description"`
	Author         string                        `json:"author"`
	Category       string                        `json:"category"`
	Icon           string                        `json:"icon"`
	IconURL        string                        `json:"iconUrl"`
	HostBindings   []string                      `json:"hostBindings"`
	ExampleQueries []string                      `json:"exampleQueries"`
	Showcases      []protocol.PluginShowcaseItem `json:"showcases"`
	MCPServers     json.RawMessage               `json:"mcpServers"`
	MCPServersAlt  json.RawMessage               `json:"mcp_servers"`
}

func manifestAuthor(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil && strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	var obj struct {
		Name string `json:"name"`
	}
	if json.Unmarshal(raw, &obj) == nil && strings.TrimSpace(obj.Name) != "" {
		return strings.TrimSpace(obj.Name)
	}
	return "Community"
}

func parsePluginManifestBytes(raw []byte) (pluginManifest, error) {
	var m pluginManifest
	var generic map[string]json.RawMessage
	if err := json.Unmarshal(raw, &generic); err != nil {
		return m, fmt.Errorf("invalid plugin manifest JSON: %w", err)
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return m, fmt.Errorf("invalid plugin manifest structure: %w", err)
	}
	if ar, ok := generic["author"]; ok {
		m.Author = manifestAuthor(ar)
	}
	if m.Author == "" {
		m.Author = "Community"
	}
	if len(m.MCPServers) == 0 && len(m.MCPServersAlt) > 0 {
		m.MCPServers = m.MCPServersAlt
	}
	if m.Version == "" {
		m.Version = "1.0.0"
	}
	if m.Category == "" {
		m.Category = "扩展套件"
	}
	return m, nil
}

func normalizePluginMCPPayload(raw json.RawMessage) (string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &obj); err != nil {
		return "", fmt.Errorf("invalid mcpServers JSON: %w", err)
	}
	if _, hasKey := obj["mcpServers"]; hasKey {
		return trimmed, nil
	}
	if _, hasKey := obj["servers"]; hasKey {
		return trimmed, nil
	}
	wrapped, _ := json.Marshal(map[string]json.RawMessage{"mcpServers": []byte(trimmed)})
	return string(wrapped), nil
}

func checkHostedMCPPolicy(t *store.Tenant, mcpRaw string, isHostedNonAdmin bool) error {
	if !isHostedNonAdmin || strings.TrimSpace(mcpRaw) == "" {
		return nil
	}
	items, _ := parseMCPConfigInternal(t, mcpRaw)
	for _, it := range items {
		if it.view.Transport == protocol.TransportMCPStdio {
			return fmt.Errorf("hosted non-admin users cannot import stdio MCP connector %q", it.view.ID)
		}
	}
	return nil
}

func computeBundleDigest(files map[string][]byte) string {
	keys := make([]string, 0, len(files))
	for k := range files {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	h := sha256.New()
	for _, k := range keys {
		fh := sha256.Sum256(files[k])
		fmt.Fprintf(h, "%s\x00%s\n", k, hex.EncodeToString(fh[:]))
	}
	return "sha256:" + hex.EncodeToString(h.Sum(nil))
}

func isAllowedAssetExt(rel string) (string, string, bool) {
	ext := strings.ToLower(path.Ext(rel))
	mime, ok := allowedPluginAssetMIME[ext]
	return ext, mime, ok
}

func savePluginAssetFile(pluginAssetsDir, relPath string, data []byte) (string, error) {
	safeRel, err := validatePortablePluginPath(relPath)
	if err != nil {
		return "", err
	}
	if _, _, ok := isAllowedAssetExt(safeRel); !ok {
		return "", fmt.Errorf("unsupported plugin asset extension: %q", safeRel)
	}
	dest := filepath.Join(pluginAssetsDir, filepath.FromSlash(safeRel))
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return "", err
	}
	if err := os.WriteFile(dest, data, 0o644); err != nil {
		return "", err
	}
	return safeRel, nil
}

// ImportPluginBundleZip imports a .zip plugin bundle containing
// .oka-plugin/plugin.json or .minimax-plugin/plugin.json.
func ImportPluginBundleZip(t *store.Tenant, zipBytes []byte, isHostedNonAdmin bool) (protocol.PluginBundleView, error) {
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		return protocol.PluginBundleView{}, fmt.Errorf("invalid plugin zip archive: %w", err)
	}
	if len(zr.File) > MaxPluginZipEntries {
		return protocol.PluginBundleView{}, fmt.Errorf("plugin zip contains too many entries (%d > %d)", len(zr.File), MaxPluginZipEntries)
	}

	rawFiles := make(map[string][]byte, len(zr.File))
	var totalBytes int64
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		if f.Mode()&os.ModeSymlink != 0 {
			return protocol.PluginBundleView{}, fmt.Errorf("symlinks in plugin zip are forbidden: %q", f.Name)
		}
		// Reject trailing slash edge cases safely after directory check.
		clean, verr := validatePortablePluginPath(strings.TrimSuffix(f.Name, "/"))
		if verr != nil {
			return protocol.PluginBundleView{}, verr
		}
		rc, oerr := f.Open()
		if oerr != nil {
			return protocol.PluginBundleView{}, oerr
		}
		data, rerr := io.ReadAll(io.LimitReader(rc, MaxPluginZipFileBytes+1))
		_ = rc.Close()
		if rerr != nil {
			return protocol.PluginBundleView{}, rerr
		}
		if len(data) > MaxPluginZipFileBytes {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin entry %q exceeds 8 MiB limit", clean)
		}
		totalBytes += int64(len(data))
		if totalBytes > MaxPluginZipTotalBytes {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin zip exceeds 32 MiB extracted size limit")
		}
		rawFiles[clean] = data
	}

	// Discover .oka-plugin/plugin.json or .minimax-plugin/plugin.json at root or under one wrapper dir.
	manifestPath := ""
	rootPrefix := ""
	for p := range rawFiles {
		lp := strings.ToLower(p)
		if lp == ".oka-plugin/plugin.json" || lp == ".minimax-plugin/plugin.json" {
			manifestPath = p
			rootPrefix = ""
			break
		}
		parts := strings.Split(p, "/")
		if len(parts) == 3 {
			sub := strings.ToLower(parts[1] + "/" + parts[2])
			if sub == ".oka-plugin/plugin.json" || sub == ".minimax-plugin/plugin.json" {
				if manifestPath == "" || len(p) < len(manifestPath) {
					manifestPath = p
					rootPrefix = parts[0] + "/"
				}
			}
		}
	}
	if manifestPath == "" {
		return protocol.PluginBundleView{}, fmt.Errorf("plugin zip must contain .oka-plugin/plugin.json or .minimax-plugin/plugin.json")
	}

	files := make(map[string][]byte, len(rawFiles))
	for p, data := range rawFiles {
		if rootPrefix != "" {
			if !strings.HasPrefix(p, rootPrefix) {
				continue
			}
			p = strings.TrimPrefix(p, rootPrefix)
		}
		files[p] = data
	}
	manifestBytes := rawFiles[manifestPath]
	manifest, err := parsePluginManifestBytes(manifestBytes)
	if err != nil {
		return protocol.PluginBundleView{}, err
	}
	rawID := strings.TrimSpace(manifest.ID)
	if rawID == "" {
		rawID = strings.TrimSpace(manifest.Name)
	}
	if rawID == "" {
		return protocol.PluginBundleView{}, fmt.Errorf("plugin manifest must define id or name")
	}
	id := slugifyID(rawID, "")
	if id == "" {
		return protocol.PluginBundleView{}, fmt.Errorf("invalid plugin id %q", rawID)
	}
	if isBuiltinPluginID(id) {
		return protocol.PluginBundleView{}, fmt.Errorf("builtin plugin id %q cannot be overwritten", id)
	}
	displayName := strings.TrimSpace(manifest.DisplayName)
	if displayName == "" {
		displayName = strings.TrimSpace(manifest.Name)
	}
	if displayName == "" {
		displayName = id
	}

	// Collect and validate MCP config before writing any connectors or skills.
	mcpRaw, err := normalizePluginMCPPayload(manifest.MCPServers)
	if err != nil {
		return protocol.PluginBundleView{}, err
	}
	if mcpRaw == "" {
		if adj, ok := files[".mcp.json"]; ok {
			mcpRaw = string(adj)
		}
	}
	if err := checkHostedMCPPolicy(t, mcpRaw, isHostedNonAdmin); err != nil {
		return protocol.PluginBundleView{}, err
	}

	// Pre-validate skill IDs so a locked builtin collision rejects the entire bundle cleanly.
	type skillEntry struct {
		dirPrefix string
		nameHint  string
		md        []byte
	}
	var skillEntries []skillEntry
	sortedPaths := make([]string, 0, len(files))
	for p := range files {
		sortedPaths = append(sortedPaths, p)
	}
	sort.Strings(sortedPaths)
	for _, p := range sortedPaths {
		parts := strings.Split(p, "/")
		if len(parts) == 3 && strings.EqualFold(parts[0], "skills") && strings.EqualFold(parts[2], "SKILL.md") {
			fm := parseSkillFrontmatter(string(files[p]))
			hint := parts[1]
			if fm.name != "" {
				hint = fm.name
			}
			candSlug := slugifyID(hint, "")
			if candSlug != "" && IsLockedBuiltinSkill(candSlug) {
				return protocol.PluginBundleView{}, fmt.Errorf("plugin skill %q collides with locked builtin skill", candSlug)
			}
			if IsLockedBuiltinSkill(parts[1]) {
				return protocol.PluginBundleView{}, fmt.Errorf("plugin skill %q collides with locked builtin skill", parts[1])
			}
			skillEntries = append(skillEntries, skillEntry{
				dirPrefix: parts[0] + "/" + parts[1] + "/",
				nameHint:  parts[1],
				md:        files[p],
			})
		}
	}

	digest := computeBundleDigest(files)

	// Import MCP connectors.
	connIDs := []string{}
	if strings.TrimSpace(mcpRaw) != "" {
		imp := ImportMCPConfig(t, protocol.ImportMCPRequest{Raw: mcpRaw, Overwrite: true})
		if len(imp.Errors) > 0 && len(imp.Imported) == 0 {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin MCP import failed: %s", strings.Join(imp.Errors, "; "))
		}
		for _, c := range imp.Imported {
			connIDs = append(connIDs, c.ID)
		}
	}

	// Import skills and sibling references/*.
	skillIDs := []string{}
	for _, se := range skillEntries {
		detail, serr := ImportSkillMarkdown(t, se.nameHint, string(se.md), nil)
		if serr != nil {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin skill %q import failed: %w", se.nameHint, serr)
		}
		skillIDs = append(skillIDs, detail.ID)
		skillDir := filepath.Join(t.Dir, ".oka", "skills", detail.ID)
		for _, p := range sortedPaths {
			if !strings.HasPrefix(p, se.dirPrefix) {
				continue
			}
			rel := strings.TrimPrefix(p, se.dirPrefix)
			if !strings.HasPrefix(strings.ToLower(rel), "references/") {
				continue
			}
			safeRel, verr := validatePortablePluginPath(rel)
			if verr != nil {
				continue
			}
			dest := filepath.Join(skillDir, filepath.FromSlash(safeRel))
			if mkErr := os.MkdirAll(filepath.Dir(dest), 0o755); mkErr == nil {
				_ = os.WriteFile(dest, files[p], 0o644)
			}
		}
	}

	// Extract safe image assets (icon + showcases media).
	pluginDir := filepath.Join(t.Dir, ".oka", "plugins", id)
	assetsDir := filepath.Join(pluginDir, "assets")
	_ = os.RemoveAll(assetsDir)
	iconURL := strings.TrimSpace(manifest.IconURL)
	if iconRel := strings.TrimPrefix(strings.TrimSpace(manifest.Icon), "./"); iconRel != "" {
		if data, ok := files[iconRel]; ok {
			if savedRel, aerr := savePluginAssetFile(assetsDir, iconRel, data); aerr == nil {
				iconURL = fmt.Sprintf("/v1/plugins/%s/assets/%s", id, savedRel)
			}
		}
	}
	showcases := make([]protocol.PluginShowcaseItem, 0, len(manifest.Showcases))
	for i, sc := range manifest.Showcases {
		item := sc
		if item.ID == "" {
			item.ID = fmt.Sprintf("%s-%d", id, i+1)
		}
		if item.Media != nil && strings.TrimSpace(item.Media.URL) != "" {
			mediaRel := strings.TrimPrefix(strings.TrimSpace(item.Media.URL), "./")
			if data, ok := files[mediaRel]; ok {
				if savedRel, aerr := savePluginAssetFile(assetsDir, mediaRel, data); aerr == nil {
					mc := *item.Media
					mc.URL = fmt.Sprintf("/v1/plugins/%s/assets/%s", id, savedRel)
					item.Media = &mc
				}
			}
		}
		showcases = append(showcases, item)
	}

	hostBindings := slices.Clone(manifest.HostBindings)
	if len(hostBindings) == 0 {
		hostBindings = []string{"web"}
	}
	examples := slices.Clone(manifest.ExampleQueries)
	if examples == nil {
		examples = []string{}
	}
	view := protocol.PluginBundleView{
		ID:             id,
		Name:           displayName,
		DisplayName:    displayName,
		Version:        manifest.Version,
		Description:    manifest.Description,
		Author:         manifest.Author,
		Category:       manifest.Category,
		IconURL:        iconURL,
		Enabled:        true,
		Source:         "bundle",
		ContentDigest:  digest,
		ConnectorIDs:   connIDs,
		SkillIDs:       skillIDs,
		HostBindings:   hostBindings,
		ExampleQueries: examples,
		Showcases:      showcases,
		InstalledAt:    store.NowMs(),
	}
	if err := savePluginRecord(pluginDir, view); err != nil {
		return protocol.PluginBundleView{}, err
	}
	t.SkillRev.Add(1)
	return clonePluginView(view), nil
}

// ImportPluginBundleJSON imports a plugin bundle from pasted JSON manifest (+ optional MCP & Skill markdown).
func ImportPluginBundleJSON(t *store.Tenant, req protocol.ImportPluginBundleRequest, isHostedNonAdmin bool) (protocol.PluginBundleView, error) {
	if strings.TrimSpace(req.ManifestJSON) == "" {
		return protocol.PluginBundleView{}, fmt.Errorf("manifestJson is required")
	}
	manifest, err := parsePluginManifestBytes([]byte(req.ManifestJSON))
	if err != nil {
		return protocol.PluginBundleView{}, err
	}
	rawID := strings.TrimSpace(manifest.ID)
	if rawID == "" {
		rawID = strings.TrimSpace(manifest.Name)
	}
	id := slugifyID(rawID, "")
	if id == "" {
		return protocol.PluginBundleView{}, fmt.Errorf("invalid plugin id %q", rawID)
	}
	if isBuiltinPluginID(id) {
		return protocol.PluginBundleView{}, fmt.Errorf("builtin plugin id %q cannot be overwritten", id)
	}
	displayName := strings.TrimSpace(manifest.DisplayName)
	if displayName == "" {
		displayName = strings.TrimSpace(manifest.Name)
	}
	if displayName == "" {
		displayName = id
	}

	mcpRaw := strings.TrimSpace(req.MCPJSON)
	if mcpRaw == "" {
		mcpRaw, err = normalizePluginMCPPayload(manifest.MCPServers)
		if err != nil {
			return protocol.PluginBundleView{}, err
		}
	}
	if err := checkHostedMCPPolicy(t, mcpRaw, isHostedNonAdmin); err != nil {
		return protocol.PluginBundleView{}, err
	}

	skillMD := strings.TrimSpace(req.SkillMarkdown)
	if skillMD != "" {
		fm := parseSkillFrontmatter(skillMD)
		hint := fm.name
		if hint == "" {
			hint = id + "-skill"
		}
		if IsLockedBuiltinSkill(slugifyID(hint, "")) || IsLockedBuiltinSkill(hint) {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin skill %q collides with locked builtin skill", hint)
		}
	}

	digestFiles := map[string][]byte{"plugin.json": []byte(req.ManifestJSON)}
	if mcpRaw != "" {
		digestFiles[".mcp.json"] = []byte(mcpRaw)
	}
	if skillMD != "" {
		digestFiles["SKILL.md"] = []byte(skillMD)
	}
	digest := computeBundleDigest(digestFiles)

	connIDs := []string{}
	if mcpRaw != "" {
		imp := ImportMCPConfig(t, protocol.ImportMCPRequest{Raw: mcpRaw, Overwrite: true})
		if len(imp.Errors) > 0 && len(imp.Imported) == 0 {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin MCP import failed: %s", strings.Join(imp.Errors, "; "))
		}
		for _, c := range imp.Imported {
			connIDs = append(connIDs, c.ID)
		}
	}

	skillIDs := []string{}
	if skillMD != "" {
		detail, serr := ImportSkillMarkdown(t, "", skillMD, nil)
		if serr != nil {
			return protocol.PluginBundleView{}, fmt.Errorf("plugin skill import failed: %w", serr)
		}
		skillIDs = append(skillIDs, detail.ID)
	}

	hostBindings := slices.Clone(manifest.HostBindings)
	if len(hostBindings) == 0 {
		hostBindings = []string{"web"}
	}
	examples := slices.Clone(manifest.ExampleQueries)
	if examples == nil {
		examples = []string{}
	}
	showcases := manifest.Showcases
	if showcases == nil {
		showcases = []protocol.PluginShowcaseItem{}
	}
	view := protocol.PluginBundleView{
		ID:             id,
		Name:           displayName,
		DisplayName:    displayName,
		Version:        manifest.Version,
		Description:    manifest.Description,
		Author:         manifest.Author,
		Category:       manifest.Category,
		IconURL:        strings.TrimSpace(manifest.IconURL),
		Enabled:        true,
		Source:         "bundle",
		ContentDigest:  digest,
		ConnectorIDs:   connIDs,
		SkillIDs:       skillIDs,
		HostBindings:   hostBindings,
		ExampleQueries: examples,
		Showcases:      showcases,
		InstalledAt:    store.NowMs(),
	}
	pluginDir := filepath.Join(t.Dir, ".oka", "plugins", id)
	if err := savePluginRecord(pluginDir, view); err != nil {
		return protocol.PluginBundleView{}, err
	}
	t.SkillRev.Add(1)
	return clonePluginView(view), nil
}

func savePluginRecord(pluginDir string, view protocol.PluginBundleView) error {
	if err := os.MkdirAll(pluginDir, 0o755); err != nil {
		return err
	}
	raw, err := json.MarshalIndent(view, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(pluginDir, "plugin.json"), raw, 0o644)
}

func ListPlugins(t *store.Tenant) []protocol.PluginBundleView {
	disabledPlugins := LoadDisabledSet(t, MetaDisabledPlugins)
	out := make([]protocol.PluginBundleView, 0, len(builtinPluginSuites)+4)
	for _, b := range builtinPluginSuites {
		cp := clonePluginView(b)
		cp.Enabled = !disabledPlugins[cp.ID]
		out = append(out, cp)
	}
	dir := filepath.Join(t.Dir, ".oka", "plugins")
	entries, err := os.ReadDir(dir)
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() || !IsValidSlug(e.Name()) {
				continue
			}
			raw, rerr := os.ReadFile(filepath.Join(dir, e.Name(), "plugin.json"))
			if rerr != nil {
				continue
			}
			var p protocol.PluginBundleView
			if json.Unmarshal(raw, &p) != nil || p.ID == "" {
				continue
			}
			if p.Source == "" {
				p.Source = "bundle"
			}
			out = append(out, clonePluginView(p))
		}
	}
	return out
}

func GetPlugin(t *store.Tenant, id string) (protocol.PluginBundleView, bool) {
	id = strings.TrimSpace(id)
	for _, p := range ListPlugins(t) {
		if p.ID == id {
			return p, true
		}
	}
	return protocol.PluginBundleView{}, false
}

func TogglePlugin(t *store.Tenant, id string, enabled *bool) (protocol.PluginBundleView, bool, error) {
	cur, found := GetPlugin(t, id)
	if !found {
		return protocol.PluginBundleView{}, false, nil
	}
	next := !cur.Enabled
	if enabled != nil {
		next = *enabled
	}
	cur.Enabled = next

	if cur.Source == "builtin" {
		dis := LoadDisabledSet(t, MetaDisabledPlugins)
		if next {
			delete(dis, cur.ID)
		} else {
			dis[cur.ID] = true
		}
		if err := SaveDisabledSet(t, MetaDisabledPlugins, dis); err != nil {
			return protocol.PluginBundleView{}, true, err
		}
	} else {
		if err := savePluginRecord(filepath.Join(t.Dir, ".oka", "plugins", cur.ID), cur); err != nil {
			return protocol.PluginBundleView{}, true, err
		}
	}

	if len(cur.ConnectorIDs) > 0 {
		disConn := LoadDisabledSet(t, store.MetaDisabledConns)
		for _, cid := range cur.ConnectorIDs {
			if next {
				delete(disConn, cid)
			} else {
				disConn[cid] = true
			}
		}
		if err := SaveDisabledSet(t, store.MetaDisabledConns, disConn); err != nil {
			return protocol.PluginBundleView{}, true, err
		}
	}
	if len(cur.SkillIDs) > 0 {
		disSkill := LoadDisabledSet(t, store.MetaDisabledSkills)
		for _, sid := range cur.SkillIDs {
			if next {
				delete(disSkill, sid)
			} else {
				disSkill[sid] = true
			}
		}
		if err := SaveDisabledSet(t, store.MetaDisabledSkills, disSkill); err != nil {
			return protocol.PluginBundleView{}, true, err
		}
	}
	t.SkillRev.Add(1)
	return clonePluginView(cur), true, nil
}

func DeletePlugin(t *store.Tenant, id string) (bool, error) {
	cur, found := GetPlugin(t, id)
	if !found {
		return false, nil
	}
	if cur.Source == "builtin" {
		return true, fmt.Errorf("builtin plugin cannot be deleted")
	}
	for _, cid := range cur.ConnectorIDs {
		_, _ = DeleteConnector(t, cid)
	}
	for _, sid := range cur.SkillIDs {
		if !IsLockedBuiltinSkill(sid) {
			_, _ = DeleteSkill(t, sid)
		}
	}
	if err := os.RemoveAll(filepath.Join(t.Dir, ".oka", "plugins", cur.ID)); err != nil {
		return true, err
	}
	t.SkillRev.Add(1)
	return true, nil
}

func ReadPluginAsset(t *store.Tenant, id, relPath string) ([]byte, string, error) {
	if !IsValidSlug(id) {
		return nil, "", fmt.Errorf("invalid plugin id")
	}
	safeRel, err := validatePortablePluginPath(strings.TrimPrefix(strings.TrimSpace(relPath), "./"))
	if err != nil {
		return nil, "", err
	}
	_, mime, ok := isAllowedAssetExt(safeRel)
	if !ok {
		return nil, "", fmt.Errorf("unsupported plugin asset type")
	}
	assetsDir := filepath.Join(t.Dir, ".oka", "plugins", id, "assets")
	absRoot, err := filepath.EvalSymlinks(assetsDir)
	if err != nil {
		return nil, "", fmt.Errorf("plugin asset not found")
	}
	target := filepath.Join(absRoot, filepath.FromSlash(safeRel))
	absTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return nil, "", fmt.Errorf("plugin asset not found")
	}
	relCheck, err := filepath.Rel(absRoot, absTarget)
	if err != nil || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(os.PathSeparator)) || filepath.IsAbs(relCheck) {
		return nil, "", fmt.Errorf("plugin asset path escapes assets directory")
	}
	info, err := os.Stat(absTarget)
	if err != nil || info.IsDir() {
		return nil, "", fmt.Errorf("plugin asset not found")
	}
	if info.Size() > MaxPluginZipFileBytes {
		return nil, "", fmt.Errorf("plugin asset exceeds 8 MiB limit")
	}
	data, err := os.ReadFile(absTarget)
	if err != nil {
		return nil, "", err
	}
	return data, mime, nil
}
