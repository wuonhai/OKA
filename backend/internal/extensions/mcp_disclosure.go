package extensions

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/wuonhai/oka/internal/store"
)

// DisclosedTool is the compact schema returned on demand by tool_search.
type DisclosedTool struct {
	Name        string         `json:"name"`
	ConnectorID string         `json:"connectorId,omitempty"`
	Access      string         `json:"access"`
	Description string         `json:"description"`
	Parameters  map[string]any `json:"parameters,omitempty"`
}

var onDemandIMTools = []DisclosedTool{
	{
		Name:        "list_im_channels",
		ConnectorID: "im",
		Access:      "read",
		Description: "列出当前工作区已绑定的即时通讯渠道（如 wechat、feishu）",
		Parameters: map[string]any{
			"type":       "object",
			"properties": map[string]any{},
		},
	},
	{
		Name:        "send_im_message",
		ConnectorID: "im",
		Access:      "write",
		Description: "向已绑定的微信或飞书渠道发送文本消息或工作区文件附件",
		Parameters: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"provider": map[string]any{"type": "string", "description": "可选：wechat 或 feishu；留空则自动选择已连接渠道"},
				"text":     map[string]any{"type": "string", "description": "要发送的消息正文"},
				"filePath": map[string]any{"type": "string", "description": "可选：工作区/产物/上传目录内的文件路径"},
			},
			"required": []string{"text"},
		},
	},
}

// SearchTools discovers enabled MCP connector tools and on-demand IM tools.
// Default limit is 8, clamped to [1, 16].
func SearchTools(t *store.Tenant, query, regexStr string, limit int) ([]DisclosedTool, error) {
	if limit <= 0 {
		limit = 8
	} else if limit > 16 {
		limit = 16
	}
	var re *regexp.Regexp
	if rs := strings.TrimSpace(regexStr); rs != "" {
		var err error
		re, err = regexp.Compile("(?i)" + rs)
		if err != nil {
			return nil, fmt.Errorf("invalid regex: %w", err)
		}
	}
	tokens := strings.Fields(strings.ToLower(strings.TrimSpace(query)))

	candidates := make([]DisclosedTool, 0, len(onDemandIMTools)+16)
	candidates = append(candidates, onDemandIMTools...)
	if t != nil {
		for _, c := range ListConnectors(t) {
			if !c.Enabled {
				continue
			}
			for _, dt := range c.DiscoveredTools {
				desc := strings.TrimSpace(dt.Description)
				if desc == "" {
					desc = fmt.Sprintf("连接器 %s 的工具 %s", c.Title, dt.Name)
				}
				access := dt.Access
				if access != "read" && access != "write" {
					access = InferConnectorToolAccess(dt.Name)
				}
				candidates = append(candidates, DisclosedTool{
					Name:        dt.Name,
					ConnectorID: c.ID,
					Access:      access,
					Description: desc,
					Parameters: map[string]any{
						"type": "object",
						"properties": map[string]any{
							"id":     map[string]any{"type": "string", "const": c.ID},
							"method": map[string]any{"type": "string", "const": dt.Name},
							"params": map[string]any{"type": "object"},
						},
						"required": []string{"id", "method"},
					},
				})
			}
		}
	}

	out := make([]DisclosedTool, 0, min(limit, len(candidates)))
	for _, cand := range candidates {
		hay := strings.ToLower(cand.Name + " " + cand.ConnectorID + " " + cand.Description)
		if len(tokens) > 0 {
			matched := true
			for _, tok := range tokens {
				if !strings.Contains(hay, tok) {
					matched = false
					break
				}
			}
			if !matched {
				continue
			}
		}
		if re != nil && !re.MatchString(hay) {
			continue
		}
		out = append(out, cand)
		if len(out) >= limit {
			break
		}
	}
	return out, nil
}

// ValidateTenantFilePath resolves rawPath and guarantees the real target file
// resides strictly inside t.Dir, t.ArtDir, or t.UploadsDir (blocking traversal
// and escaping symlinks).
func ValidateTenantFilePath(t *store.Tenant, rawPath string) (string, error) {
	if t == nil {
		return "", fmt.Errorf("tenant is required")
	}
	p := strings.TrimSpace(rawPath)
	if p == "" || strings.ContainsRune(p, 0) {
		return "", fmt.Errorf("invalid file path")
	}
	if !filepath.IsAbs(p) {
		p = filepath.Join(t.Dir, filepath.FromSlash(strings.ReplaceAll(p, `\`, "/")))
	}
	realTarget, err := filepath.EvalSymlinks(p)
	if err != nil {
		return "", fmt.Errorf("file not found or inaccessible")
	}
	info, err := os.Stat(realTarget)
	if err != nil || info.IsDir() {
		return "", fmt.Errorf("target must be an existing regular file")
	}
	roots := []string{t.Dir, t.ArtDir, t.UploadsDir}
	for _, root := range roots {
		if strings.TrimSpace(root) == "" {
			continue
		}
		realRoot, rerr := filepath.EvalSymlinks(root)
		if rerr != nil {
			continue
		}
		rel, rerr := filepath.Rel(realRoot, realTarget)
		if rerr != nil || filepath.IsAbs(rel) {
			continue
		}
		if rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
			return realTarget, nil
		}
	}
	return "", fmt.Errorf("file path escapes allowed workspace directories")
}
