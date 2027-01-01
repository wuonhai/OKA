// Package config loads OKA v2 configuration from TOML (default ~/.oka/config.toml)
// with full OKA_* environment variable overrides and secret-redacting String().
package config

import (
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/BurntSushi/toml"
	"github.com/wuonhai/oka/internal/protocol"
)

const (
	DefaultBind    = "127.0.0.1:7788"
	DefaultDataDir = ".oka-data"
)

type SignupMode string

const (
	SignupDisabled   SignupMode = "disabled"
	SignupInviteOnly SignupMode = "invite_only"
	SignupOpen       SignupMode = "open"
)

type OwnerConfig struct {
	Username string
	Password string
}

type ProviderSeed struct {
	ID      string
	Name    string
	API     string
	BaseURL string
	APIKey  string
	Enabled bool
	Models  []protocol.ModelOption
}

type ChannelBridgeConfig struct {
	FeishuMode        string
	FeishuAppID       string
	FeishuAppSecret   string
	WechatMode        string
	WechatBridgeURL   string
	WechatBridgeToken string
}

type AppConfig struct {
	Bind               string
	Mode               protocol.ServerMode
	DataDir            string
	StaticDir          string
	EmbedSecret        string
	FrameAncestors     []string
	AllowedOrigins     []string
	TrustProxy         bool
	AccountDBURL       string
	Owner              *OwnerConfig
	Providers          []ProviderSeed
	Routing            *protocol.ModelRoutingConfig
	SignupMode         SignupMode
	InviteCodes        []string
	ChannelMockEnabled *bool
	Channels           ChannelBridgeConfig
}

func Default() AppConfig {
	return AppConfig{
		Bind:           DefaultBind,
		Mode:           protocol.ServerModeLocal,
		DataDir:        DefaultDataDir,
		FrameAncestors: []string{"'self'"},
		SignupMode:     SignupDisabled,
	}
}

func (c AppConfig) CSPHeader() string {
	fa := c.FrameAncestors
	if len(fa) == 0 {
		fa = []string{"'self'"}
	}
	return "frame-ancestors " + strings.Join(fa, " ")
}

func (c AppConfig) RedactedString() string {
	hasOwner := c.Owner != nil
	hasSecret := c.EmbedSecret != ""
	db := ""
	if c.AccountDBURL != "" {
		db = redactDBURL(c.AccountDBURL)
	}
	return fmt.Sprintf(
		"AppConfig{bind:%q mode:%q dataDir:%q staticDir:%q hasEmbedSecret:%v frameAncestors:%v accountDb:%q hasOwner:%v providers:%d signupMode:%q}",
		c.Bind, c.Mode, c.DataDir, c.StaticDir, hasSecret, c.FrameAncestors, db, hasOwner, len(c.Providers), c.SignupMode,
	)
}

func redactDBURL(u string) string {
	scheme, rest, ok := strings.Cut(u, "://")
	if !ok {
		return "[REDACTED]"
	}
	userinfo, host, hasAt := strings.Cut(rest, "@")
	if hasAt {
		user, _, hasPw := strings.Cut(userinfo, ":")
		if hasPw {
			return scheme + "://" + user + ":[REDACTED]@" + host
		}
	}
	return u
}

// ExpandHome also handles a quoted tilde in flags, TOML and environment values.
func ExpandHome(path string) (string, error) {
	if path != "~" && !strings.HasPrefix(path, "~/") && !strings.HasPrefix(path, `~\`) {
		return path, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	if path == "~" {
		return home, nil
	}
	return filepath.Join(home, path[2:]), nil
}

func Load(explicitConfigPath string) (AppConfig, error) {
	path := strings.TrimSpace(explicitConfigPath)
	if path == "" {
		path = strings.TrimSpace(os.Getenv("OKA_CONFIG"))
	}
	home, homeErr := os.UserHomeDir()
	var preferred string
	if homeErr == nil {
		preferred = filepath.Join(home, ".oka", "config.toml")
	}
	if path == "" {
		// Only a missing file allows fallback. An invalid or unreadable hosted
		// configuration must never silently start a local-mode server.
		for _, candidate := range []string{preferred, "config.toml"} {
			if candidate == "" {
				continue
			}
			if _, err := os.Lstat(candidate); os.IsNotExist(err) {
				continue
			} else if err != nil {
				return AppConfig{}, fmt.Errorf("inspect config %s: %w", candidate, err)
			}
			path = candidate
			break
		}
	}
	if path == "" {
		return LoadWith("", os.LookupEnv)
	}
	path, err := ExpandHome(path)
	if err != nil {
		return AppConfig{}, err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return AppConfig{}, fmt.Errorf("read config %s: %w", path, err)
	}
	var base string
	if preferred != "" && sameConfigFile(path, preferred) {
		base = filepath.Dir(preferred)
	}
	cfg, err := loadWithBase(string(b), os.LookupEnv, base)
	if err != nil {
		return AppConfig{}, fmt.Errorf("load config %s: %w", path, err)
	}
	return cfg, nil
}

func sameConfigFile(path, preferred string) bool {
	if path == preferred {
		return true
	}
	// Explicit paths can use a different drive-letter case or a symlink.
	file, err := os.Stat(path)
	if err != nil {
		return false
	}
	target, err := os.Stat(preferred)
	return err == nil && os.SameFile(file, target)
}

func LoadWith(tomlText string, envFn func(string) (string, bool)) (AppConfig, error) {
	return loadWithBase(tomlText, envFn, "")
}

func loadWithBase(tomlText string, envFn func(string) (string, bool), base string) (AppConfig, error) {
	cfg := Default()
	if base != "" {
		cfg.DataDir = "data"
	}
	if strings.TrimSpace(tomlText) != "" {
		if err := cfg.applyTOML(tomlText); err != nil {
			return AppConfig{}, err
		}
	}
	// Home configuration travels with the account. Preserve working-directory
	// semantics for legacy config files, environment overrides and CLI flags.
	for _, path := range []*string{&cfg.DataDir, &cfg.StaticDir} {
		expanded, err := ExpandHome(*path)
		if err != nil {
			return AppConfig{}, err
		}
		if base != "" && expanded != "" && !filepath.IsAbs(expanded) {
			expanded = filepath.Join(base, expanded)
		}
		*path = expanded
	}
	if err := cfg.applyEnv(envFn); err != nil {
		return AppConfig{}, err
	}
	return cfg, nil
}

func (c *AppConfig) applyTOML(raw string) error {
	var root map[string]any
	if _, err := toml.Decode(raw, &root); err != nil {
		return fmt.Errorf("parse TOML: %w", err)
	}
	str := func(m map[string]any, k string) (string, bool) {
		v, ok := m[k]
		if !ok {
			return "", false
		}
		s, ok := v.(string)
		return s, ok
	}
	boolVal := func(m map[string]any, k string) (bool, bool) {
		v, ok := m[k]
		if !ok {
			return false, false
		}
		b, ok := v.(bool)
		return b, ok
	}

	if v, ok := str(root, "bind"); ok && strings.TrimSpace(v) != "" {
		c.Bind = strings.TrimSpace(v)
	}
	if v, ok := str(root, "mode"); ok && strings.TrimSpace(v) != "" {
		m, err := parseServerMode(v)
		if err != nil {
			return err
		}
		c.Mode = m
	}
	if v, ok := str(root, "data_dir"); ok && strings.TrimSpace(v) != "" {
		c.DataDir = strings.TrimSpace(v)
	}
	if v, ok := str(root, "static_dir"); ok && strings.TrimSpace(v) != "" {
		c.StaticDir = strings.TrimSpace(v)
	}
	if v, ok := str(root, "embed_secret"); ok && v != "" {
		c.EmbedSecret = v
	}
	if v, ok := str(root, "account_db_url"); ok && strings.TrimSpace(v) != "" {
		c.AccountDBURL = strings.TrimSpace(v)
	}
	if v, ok := str(root, "signup_mode"); ok && strings.TrimSpace(v) != "" {
		sm, err := parseSignupMode(v)
		if err != nil {
			return err
		}
		c.SignupMode = sm
	}
	if v, ok := str(root, "invite_code"); ok && strings.TrimSpace(v) != "" {
		c.InviteCodes = append(c.InviteCodes, strings.TrimSpace(v))
	}
	if arr, ok := root["invite_codes"].([]any); ok {
		for _, it := range arr {
			if s, ok := it.(string); ok && strings.TrimSpace(s) != "" {
				c.InviteCodes = append(c.InviteCodes, strings.TrimSpace(s))
			}
		}
	}
	if b, ok := boolVal(root, "channel_mock_enabled"); ok {
		c.ChannelMockEnabled = &b
	}
	if fa := parseFrameAncestorsAny(root["frame_ancestors"]); len(fa) > 0 {
		c.FrameAncestors = fa
	}
	if cspTbl, ok := root["csp"].(map[string]any); ok {
		if fa := parseFrameAncestorsAny(cspTbl["frame_ancestors"]); len(fa) > 0 {
			c.FrameAncestors = fa
		}
	}
	if chTbl, ok := root["channels"].(map[string]any); ok {
		if f, ok := chTbl["feishu"].(map[string]any); ok {
			if s, ok := str(f, "mode"); ok {
				c.Channels.FeishuMode = strings.TrimSpace(s)
			}
			if s, ok := str(f, "app_id"); ok {
				c.Channels.FeishuAppID = strings.TrimSpace(s)
			}
			if s, ok := str(f, "app_secret"); ok {
				c.Channels.FeishuAppSecret = s
			}
		}
		if w, ok := chTbl["wechat"].(map[string]any); ok {
			if s, ok := str(w, "mode"); ok {
				c.Channels.WechatMode = strings.TrimSpace(s)
			}
			if s, ok := str(w, "bridge_url"); ok {
				c.Channels.WechatBridgeURL = strings.TrimSpace(s)
			}
			if s, ok := str(w, "bridge_token"); ok {
				c.Channels.WechatBridgeToken = s
			}
		}
	}

	if ow, ok := root["owner"].(map[string]any); ok {
		u, _ := str(ow, "username")
		p, _ := str(ow, "password")
		if strings.TrimSpace(u) == "" || p == "" {
			return fmt.Errorf("[owner] requires non-empty username and password")
		}
		c.Owner = &OwnerConfig{Username: strings.TrimSpace(u), Password: p}
	} else {
		u, hasU := str(root, "owner_username")
		p, hasP := str(root, "owner_password")
		if hasU || hasP {
			if strings.TrimSpace(u) == "" || p == "" {
				return fmt.Errorf("owner_username and owner_password must both be non-empty")
			}
			c.Owner = &OwnerConfig{Username: strings.TrimSpace(u), Password: p}
		}
	}

	if pv, ok := root["providers"]; ok {
		switch typed := pv.(type) {
		case []map[string]any:
			for _, m := range typed {
				c.upsertProviderSeed(parseProviderMap("", m))
			}
		case []any:
			for _, it := range typed {
				if m, ok := it.(map[string]any); ok {
					c.upsertProviderSeed(parseProviderMap("", m))
				}
			}
		case map[string]any:
			for id, it := range typed {
				if m, ok := it.(map[string]any); ok {
					c.upsertProviderSeed(parseProviderMap(id, m))
				}
			}
		}
	}

	// Legacy root provider sections like [benchmark] / [qiniu]
	known := []string{
		"bind", "mode", "data_dir", "static_dir", "embed_secret", "frame_ancestors",
		"account_db_url", "signup_mode", "invite_code", "invite_codes", "channel_mock_enabled",
		"channels", "csp", "owner", "owner_username", "owner_password", "providers", "routing",
	}
	for sec, val := range root {
		if slices.Contains(known, sec) {
			continue
		}
		m, ok := val.(map[string]any)
		if !ok {
			continue
		}
		if _, hasBase := m["base_url"]; !hasBase {
			continue
		}
		_, hasKey := m["key"]
		_, hasAPIKey := m["api_key"]
		_, hasModel := m["model_name"]
		_, hasModels := m["models"]
		if hasKey || hasAPIKey || hasModel || hasModels {
			seed := parseProviderMap(sec, m)
			if !slices.ContainsFunc(c.Providers, func(p ProviderSeed) bool { return p.ID == seed.ID }) {
				c.Providers = append(c.Providers, seed)
			}
		}
	}

	if rt, ok := root["routing"].(map[string]any); ok {
		r := parseRoutingMap(rt)
		if r != nil {
			c.Routing = r
		}
	}
	return nil
}

func (c *AppConfig) applyEnv(envFn func(string) (string, bool)) error {
	get := func(k string) (string, bool) {
		v, ok := envFn(k)
		if !ok {
			return "", false
		}
		return v, true
	}
	if v, ok := get("OKA_BIND"); ok && strings.TrimSpace(v) != "" {
		c.Bind = strings.TrimSpace(v)
	}
	if v, ok := get("OKA_MODE"); ok && strings.TrimSpace(v) != "" {
		m, err := parseServerMode(v)
		if err != nil {
			return err
		}
		c.Mode = m
	}
	if v, ok := get("OKA_DATA_DIR"); ok && strings.TrimSpace(v) != "" {
		dir, err := ExpandHome(strings.TrimSpace(v))
		if err != nil {
			return err
		}
		c.DataDir = dir
	}
	if v, ok := get("OKA_STATIC_DIR"); ok && strings.TrimSpace(v) != "" {
		dir, err := ExpandHome(strings.TrimSpace(v))
		if err != nil {
			return err
		}
		c.StaticDir = dir
	}
	if v, ok := get("OKA_EMBED_SECRET"); ok && v != "" {
		c.EmbedSecret = v
	}
	if v, ok := get("OKA_FRAME_ANCESTORS"); ok && strings.TrimSpace(v) != "" {
		if fa := splitAncestors(v); len(fa) > 0 {
			c.FrameAncestors = fa
		}
	}
	if v, ok := get("OKA_ALLOWED_ORIGINS"); ok && strings.TrimSpace(v) != "" {
		var origins []string
		for _, part := range strings.Split(v, ",") {
			if p := strings.TrimRight(strings.TrimSpace(part), "/"); p != "" {
				origins = append(origins, p)
			}
		}
		c.AllowedOrigins = origins
	}
	if v, ok := get("OKA_TRUST_PROXY"); ok && strings.TrimSpace(v) != "" {
		lc := strings.ToLower(strings.TrimSpace(v))
		c.TrustProxy = lc == "1" || lc == "true" || lc == "yes"
	}
	if v, ok := get("OKA_ACCOUNT_DB_URL"); ok && strings.TrimSpace(v) != "" {
		c.AccountDBURL = strings.TrimSpace(v)
	}
	if v, ok := get("OKA_SIGNUP_MODE"); ok && strings.TrimSpace(v) != "" {
		sm, err := parseSignupMode(v)
		if err != nil {
			return err
		}
		c.SignupMode = sm
	}
	if v, ok := get("OKA_INVITE_CODES"); ok && strings.TrimSpace(v) != "" {
		for _, part := range strings.Split(v, ",") {
			if p := strings.TrimSpace(part); p != "" {
				c.InviteCodes = append(c.InviteCodes, p)
			}
		}
	}
	if v, ok := get("OKA_CHANNEL_MOCK_ENABLED"); ok && strings.TrimSpace(v) != "" {
		lc := strings.ToLower(strings.TrimSpace(v))
		b := lc == "1" || lc == "true" || lc == "yes"
		c.ChannelMockEnabled = &b
	}
	u, hasU := get("OKA_OWNER_USERNAME")
	p, hasP := get("OKA_OWNER_PASSWORD")
	if (hasU && strings.TrimSpace(u) != "") || (hasP && p != "") {
		if strings.TrimSpace(u) == "" || p == "" {
			return fmt.Errorf("OKA_OWNER_USERNAME and OKA_OWNER_PASSWORD must both be set")
		}
		c.Owner = &OwnerConfig{Username: strings.TrimSpace(u), Password: p}
	}
	return nil
}

func (c *AppConfig) upsertProviderSeed(seed ProviderSeed) {
	if seed.ID == "" {
		return
	}
	for i := range c.Providers {
		if c.Providers[i].ID == seed.ID {
			c.Providers[i] = seed
			return
		}
	}
	c.Providers = append(c.Providers, seed)
}

func (c AppConfig) ToProtocolProvidersAndKeys() ([]protocol.ModelProviderConfig, map[string]string) {
	provs := make([]protocol.ModelProviderConfig, 0, len(c.Providers)+1)
	keys := make(map[string]string, len(c.Providers))
	for _, s := range c.Providers {
		hasKey := strings.EqualFold(s.API, "faux") || strings.TrimSpace(s.APIKey) != ""
		if strings.TrimSpace(s.APIKey) != "" {
			keys[s.ID] = strings.TrimSpace(s.APIKey)
		}
		api := s.API
		if api == "" {
			api = inferAPI(s.ID, s.BaseURL)
		}
		provs = append(provs, protocol.ModelProviderConfig{
			ID:      s.ID,
			Name:    s.Name,
			API:     api,
			BaseURL: s.BaseURL,
			HasKey:  hasKey,
			Enabled: s.Enabled,
			Models:  s.Models,
		})
	}
	if !slices.ContainsFunc(provs, func(p protocol.ModelProviderConfig) bool { return p.ID == "faux" }) {
		provs = append(provs, protocol.ModelProviderConfig{
			ID:      "faux",
			Name:    "Faux Local",
			API:     "faux",
			BaseURL: "",
			HasKey:  true,
			Enabled: true,
			Models:  []protocol.ModelOption{{ID: "faux-1", Label: "Faux Local", ContextWindow: 128000}},
		})
	}
	return provs, keys
}

func (c AppConfig) EffectiveRouting(provs []protocol.ModelProviderConfig) protocol.ModelRoutingConfig {
	if c.Routing != nil && c.Routing.Primary.ProviderID != "" && c.Routing.Primary.ModelID != "" {
		return c.Routing.Normalized()
	}
	for _, p := range provs {
		if p.Enabled && p.HasKey && p.ID != "faux" && len(p.Models) > 0 {
			return protocol.ModelRoutingConfig{
				Primary:       protocol.ModelRef{ProviderID: p.ID, ModelID: p.Models[0].ID},
				ThinkingLevel: protocol.ThinkingHigh,
				WebSearch:     protocol.WebSearchAuto,
			}.Normalized()
		}
	}
	return protocol.ModelRoutingConfig{
		Primary:       protocol.ModelRef{ProviderID: "faux", ModelID: "faux-1"},
		ThinkingLevel: protocol.ThinkingHigh,
		WebSearch:     protocol.WebSearchAuto,
	}.Normalized()
}

// ResolveStaticDir picks an explicit static dir or auto-detects ./web/dist or <exe_dir>/web.
func ResolveStaticDir(explicit string) string {
	candidates := []string{}
	if strings.TrimSpace(explicit) != "" {
		candidates = append(candidates, strings.TrimSpace(explicit))
	}
	candidates = append(candidates, filepath.Join("web", "dist"))
	if exe, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(exe), "web"))
	}
	for _, dir := range candidates {
		if st, err := os.Stat(filepath.Join(dir, "index.html")); err == nil && !st.IsDir() {
			return dir
		}
	}
	return ""
}

func parseServerMode(s string) (protocol.ServerMode, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "server", "hosted", "cloud":
		return protocol.ServerModeServer, nil
	case "local", "byok":
		return protocol.ServerModeLocal, nil
	default:
		return "", fmt.Errorf("invalid mode %q (expected local or server)", s)
	}
}

func parseSignupMode(s string) (SignupMode, error) {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "disabled", "off", "closed":
		return SignupDisabled, nil
	case "invite_only", "invite":
		return SignupInviteOnly, nil
	case "open", "public":
		return SignupOpen, nil
	default:
		return "", fmt.Errorf("invalid signup_mode %q", s)
	}
}

func parseFrameAncestorsAny(v any) []string {
	switch t := v.(type) {
	case string:
		return splitAncestors(t)
	case []any:
		var out []string
		for _, it := range t {
			if s, ok := it.(string); ok {
				if tr := strings.TrimSpace(s); tr != "" {
					out = append(out, tr)
				}
			}
		}
		return out
	default:
		return nil
	}
}

func splitAncestors(s string) []string {
	var out []string
	for _, tok := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == ' ' || r == '\t' || r == '\n' }) {
		if tr := strings.TrimSpace(tok); tr != "" {
			out = append(out, tr)
		}
	}
	return out
}

func parseProviderMap(fallbackID string, m map[string]any) ProviderSeed {
	getStr := func(k string) string {
		if v, ok := m[k].(string); ok {
			return strings.TrimSpace(v)
		}
		return ""
	}
	id := getStr("id")
	if id == "" {
		id = fallbackID
	}
	name := getStr("name")
	if name == "" && id != "" {
		name = strings.ToUpper(id[:1]) + id[1:]
	}
	apiKey := getStr("api_key")
	if apiKey == "" {
		apiKey = getStr("key")
	}
	enabled := true
	if b, ok := m["enabled"].(bool); ok {
		enabled = b
	}
	baseURL := getStr("base_url")
	if baseURL == "" {
		baseURL = getStr("url")
	}
	api := getStr("api")
	if api == "" {
		api = inferAPI(id, baseURL)
	}
	var models []protocol.ModelOption
	if modelName := getStr("model_name"); modelName != "" {
		models = append(models, protocol.ModelOption{ID: modelName, Label: modelName, ContextWindow: 128000})
	}
	if arr, ok := m["models"].([]any); ok {
		for _, it := range arr {
			switch mt := it.(type) {
			case string:
				if strings.TrimSpace(mt) != "" {
					models = append(models, protocol.ModelOption{ID: strings.TrimSpace(mt), Label: strings.TrimSpace(mt), ContextWindow: 128000})
				}
			case map[string]any:
				mid, _ := mt["id"].(string)
				if strings.TrimSpace(mid) == "" {
					continue
				}
				lbl, _ := mt["label"].(string)
				if lbl == "" {
					lbl = mid
				}
				ctx := uint32(128000)
				if cv, ok := mt["context_window"].(int64); ok && cv > 0 {
					ctx = uint32(cv)
				}
				vis, _ := mt["supports_vision"].(bool)
				models = append(models, protocol.ModelOption{ID: mid, Label: lbl, ContextWindow: ctx, SupportsVision: vis})
			}
		}
	}
	return ProviderSeed{
		ID: id, Name: name, API: api, BaseURL: baseURL, APIKey: apiKey, Enabled: enabled, Models: models,
	}
}

func inferAPI(id, baseURL string) string {
	lc := strings.ToLower(id + " " + baseURL)
	switch {
	case strings.Contains(lc, "anthropic") || strings.Contains(lc, "claude"):
		return "anthropic-messages"
	case strings.Contains(lc, "deepseek"):
		return "deepseek"
	case strings.Contains(lc, "faux"):
		return "faux"
	default:
		return "openai-completions"
	}
}

func parseRoutingMap(m map[string]any) *protocol.ModelRoutingConfig {
	parseRef := func(v any) *protocol.ModelRef {
		switch t := v.(type) {
		case map[string]any:
			p, _ := t["provider_id"].(string)
			if p == "" {
				p, _ = t["provider"].(string)
			}
			mid, _ := t["model_id"].(string)
			if mid == "" {
				mid, _ = t["model"].(string)
			}
			if p != "" && mid != "" {
				return &protocol.ModelRef{ProviderID: p, ModelID: mid}
			}
		case string:
			p, mid, ok := strings.Cut(t, "/")
			if ok && p != "" && mid != "" {
				return &protocol.ModelRef{ProviderID: p, ModelID: mid}
			}
		}
		return nil
	}
	primary := parseRef(m["primary"])
	planner := parseRef(m["planner"])
	if primary == nil && planner != nil {
		primary = planner
	}
	if primary == nil {
		return nil
	}
	cfg := protocol.ModelRoutingConfig{
		Primary:       *primary,
		Planner:       planner,
		Executor:      parseRef(m["executor"]),
		ThinkingLevel: protocol.ThinkingHigh,
		WebSearch:     protocol.WebSearchAuto,
	}
	if tl, ok := m["thinking_level"].(string); ok && strings.TrimSpace(tl) != "" {
		cfg.ThinkingLevel = protocol.ThinkingLevelConfig(strings.ToLower(strings.TrimSpace(tl)))
	}
	if ws, ok := m["web_search"].(string); ok && strings.TrimSpace(ws) != "" {
		cfg.WebSearch = protocol.WebSearchMode(strings.ToLower(strings.TrimSpace(ws)))
	}
	n := cfg.Normalized()
	return &n
}
