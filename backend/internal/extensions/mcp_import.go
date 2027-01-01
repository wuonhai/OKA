package extensions

import (
	"encoding/json"
	"fmt"
	"net/url"
	"path"
	"slices"
	"sort"
	"strings"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
	"github.com/wuonhai/oka/internal/vault"
)

type parsedMCPItem struct {
	view           protocol.ParsedMCPServer
	primarySecret  string
	extraSecrets   map[string]string // vaultKeySuffix -> secretValue
	allowedDomains []string
}

func slugifyID(raw, fallback string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	prevDash := false
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			if r == '-' {
				if prevDash || b.Len() == 0 {
					continue
				}
				prevDash = true
			} else {
				prevDash = false
			}
			b.WriteRune(r)
		} else if !prevDash && b.Len() > 0 {
			b.WriteByte('-')
			prevDash = true
		}
		if b.Len() >= 48 {
			break
		}
	}
	out := strings.Trim(b.String(), "-._")
	out = strings.ReplaceAll(out, "..", "-")
	if !IsValidSlug(out) {
		return fallback
	}
	return out
}

func inferHostSlug(rawURL string) string {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Hostname() == "" {
		return "mcp-server"
	}
	host := strings.ToLower(u.Hostname())
	for _, pfx := range []string{"mcp.", "api.", "www."} {
		host = strings.TrimPrefix(host, pfx)
	}
	if idx := strings.IndexByte(host, '.'); idx > 0 {
		host = host[:idx]
	}
	return slugifyID(host, "mcp-server")
}

func inferCommandSlug(cmd string, args []string) string {
	for _, a := range args {
		tr := strings.TrimSpace(a)
		if tr == "" || strings.HasPrefix(tr, "-") {
			continue
		}
		if strings.Contains(tr, "/") || strings.Contains(tr, `\`) || strings.HasPrefix(tr, "@") {
			norm := strings.ReplaceAll(tr, `\`, "/")
			base := path.Base(norm)
			if i := strings.LastIndex(base, "@"); i > 0 {
				base = base[:i]
			}
			if slug := slugifyID(base, ""); slug != "" && slug != "mcp" {
				return slug
			}
		}
	}
	base := path.Base(strings.ReplaceAll(strings.TrimSpace(cmd), `\`, "/"))
	base = strings.TrimSuffix(base, ".exe")
	base = strings.TrimSuffix(base, ".cmd")
	return slugifyID(base, "mcp-stdio")
}

func splitCommandLine(raw string) []string {
	var out []string
	var cur strings.Builder
	var quote rune
	inTok := false
	for _, r := range raw {
		if quote != 0 {
			if r == quote {
				quote = 0
			} else {
				cur.WriteRune(r)
			}
			continue
		}
		switch r {
		case '"', '\'':
			quote = r
			inTok = true
		case ' ', '\t', '\r', '\n':
			if inTok {
				out = append(out, cur.String())
				cur.Reset()
				inTok = false
			}
		default:
			cur.WriteRune(r)
			inTok = true
		}
	}
	if inTok {
		out = append(out, cur.String())
	}
	return out
}

func isSensitiveEnvKey(k string) bool {
	uk := strings.ToUpper(strings.TrimSpace(k))
	for _, kw := range []string{"KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL", "AUTH"} {
		if strings.Contains(uk, kw) {
			return true
		}
	}
	return false
}

func isSensitiveHeader(k string) bool {
	lk := strings.ToLower(strings.TrimSpace(k))
	switch lk {
	case "authorization", "x-api-key", "api-key", "x-auth-token", "x-access-token", "cookie":
		return true
	default:
		return strings.Contains(lk, "key") || strings.Contains(lk, "token") || strings.Contains(lk, "secret")
	}
}

func asStringSlice(v any) []string {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(arr))
	for _, it := range arr {
		if s, ok := it.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func asStringMap(v any) map[string]string {
	m, ok := v.(map[string]any)
	if !ok {
		return nil
	}
	out := make(map[string]string, len(m))
	for k, val := range m {
		if s, ok := val.(string); ok {
			out[k] = s
		}
	}
	return out
}

func parseSingleMCPObject(idHint string, obj map[string]any, existing map[string]bool) (parsedMCPItem, error) {
	strField := func(keys ...string) string {
		for _, k := range keys {
			if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		return ""
	}
	ep := strField("url", "endpoint")
	cmd := strField("command")
	args := asStringSlice(obj["args"])
	if ep == "" && cmd == "" {
		return parsedMCPItem{}, fmt.Errorf("server %q missing url/endpoint or command", idHint)
	}

	rawID := idHint
	if rawID == "" {
		rawID = strField("id", "name")
	}
	if rawID == "" {
		if ep != "" {
			rawID = inferHostSlug(ep)
		} else {
			rawID = inferCommandSlug(cmd, args)
		}
	}
	id := slugifyID(rawID, "mcp-server")
	title := strField("title", "name")
	if title == "" {
		title = rawID
	}
	if title == "" {
		title = id
	}

	item := parsedMCPItem{
		view: protocol.ParsedMCPServer{
			ID:       id,
			Title:    title,
			Conflict: existing[id],
		},
		extraSecrets: map[string]string{},
	}

	if ep != "" {
		tr := protocol.TransportMCPHTTP
		if strings.EqualFold(strField("transport", "type"), "http") {
			tr = protocol.TransportHTTP
		}
		epCopy := ep
		item.view.Transport = tr
		item.view.Endpoint = &epCopy
		if u, err := url.Parse(ep); err == nil && u.Hostname() != "" {
			item.allowedDomains = []string{u.Hostname()}
		}
		headers := asStringMap(obj["headers"])
		hKeys := make([]string, 0, len(headers))
		for k := range headers {
			hKeys = append(hKeys, k)
		}
		sort.Strings(hKeys)
		for _, hk := range hKeys {
			hv := strings.TrimSpace(headers[hk])
			if hv == "" || !isSensitiveHeader(hk) {
				continue
			}
			item.view.HasSecret = true
			if item.primarySecret == "" {
				item.view.AuthHeader = hk
				if strings.EqualFold(hk, "authorization") && strings.HasPrefix(strings.ToLower(hv), "bearer ") {
					item.view.AuthPrefix = "Bearer "
					item.primarySecret = strings.TrimSpace(hv[7:])
				} else {
					item.view.AuthPrefix = ""
					item.primarySecret = hv
				}
			} else {
				item.extraSecrets["header:"+strings.ToLower(hk)] = hv
			}
		}
		item.view.Summary = fmt.Sprintf("HTTP MCP (%s)", ep)
		if item.view.HasSecret {
			item.view.Summary += " · 含加密凭证"
		}
	} else {
		if len(args) == 0 && strings.ContainsAny(cmd, " \t") {
			parts := splitCommandLine(cmd)
			if len(parts) > 0 {
				cmd = parts[0]
				args = parts[1:]
			}
		}
		cmdCopy := cmd
		item.view.Transport = protocol.TransportMCPStdio
		item.view.Command = &cmdCopy
		item.view.Args = args
		envMap := asStringMap(obj["env"])
		eKeys := make([]string, 0, len(envMap))
		for k := range envMap {
			eKeys = append(eKeys, k)
		}
		sort.Strings(eKeys)
		for _, ek := range eKeys {
			ev := strings.TrimSpace(envMap[ek])
			if ev == "" {
				continue
			}
			if isSensitiveEnvKey(ek) {
				item.view.HasSecret = true
				item.view.MaskedEnvKeys = append(item.view.MaskedEnvKeys, ek)
				item.extraSecrets["env:"+ek] = ev
				if item.primarySecret == "" {
					item.primarySecret = ev
				}
			}
		}
		item.view.Summary = fmt.Sprintf("Stdio MCP (%s)", cmd)
		if len(item.view.MaskedEnvKeys) > 0 {
			item.view.Summary += fmt.Sprintf(" · %d 个密钥将加密入 Vault", len(item.view.MaskedEnvKeys))
		}
	}
	return item, nil
}

func existingConnectorsSet(t *store.Tenant) map[string]bool {
	out := map[string]bool{}
	if t == nil {
		return out
	}
	for _, c := range ListConnectors(t) {
		out[c.ID] = true
	}
	return out
}

func parseMCPConfigInternal(t *store.Tenant, raw string) ([]parsedMCPItem, []string) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, []string{"MCP configuration is empty"}
	}
	existing := existingConnectorsSet(t)

	// 1. Bare public HTTP(S) URL
	if (strings.HasPrefix(trimmed, "https://") || strings.HasPrefix(trimmed, "http://")) && !strings.ContainsAny(trimmed, " \t\r\n") {
		it, err := parseSingleMCPObject("", map[string]any{"url": trimmed}, existing)
		if err != nil {
			return nil, []string{err.Error()}
		}
		return []parsedMCPItem{it}, nil
	}

	// 2. JSON formats: mcpServers, servers, single server object, bare map
	if strings.HasPrefix(trimmed, "{") {
		var root map[string]any
		if err := json.Unmarshal([]byte(trimmed), &root); err != nil {
			return nil, []string{"invalid JSON: " + err.Error()}
		}
		parseMap := func(m map[string]any) ([]parsedMCPItem, []string) {
			keys := make([]string, 0, len(m))
			for k := range m {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			var items []parsedMCPItem
			var errs []string
			for _, k := range keys {
				sub, ok := m[k].(map[string]any)
				if !ok {
					errs = append(errs, fmt.Sprintf("entry %q must be a JSON object", k))
					continue
				}
				it, err := parseSingleMCPObject(k, sub, existing)
				if err != nil {
					errs = append(errs, err.Error())
					continue
				}
				items = append(items, it)
			}
			return items, errs
		}
		if sub, ok := root["mcpServers"].(map[string]any); ok {
			return parseMap(sub)
		}
		if sub, ok := root["servers"].(map[string]any); ok {
			return parseMap(sub)
		}
		if _, hasURL := root["url"]; hasURL {
			it, err := parseSingleMCPObject("", root, existing)
			if err != nil {
				return nil, []string{err.Error()}
			}
			return []parsedMCPItem{it}, nil
		}
		if _, hasEP := root["endpoint"]; hasEP {
			it, err := parseSingleMCPObject("", root, existing)
			if err != nil {
				return nil, []string{err.Error()}
			}
			return []parsedMCPItem{it}, nil
		}
		if _, hasCmd := root["command"]; hasCmd {
			it, err := parseSingleMCPObject("", root, existing)
			if err != nil {
				return nil, []string{err.Error()}
			}
			return []parsedMCPItem{it}, nil
		}
		return parseMap(root)
	}

	// 3. Bare stdio command line (e.g. npx -y @modelcontextprotocol/server-filesystem /path, uvx ...)
	if !strings.ContainsAny(trimmed, "\r\n") {
		parts := splitCommandLine(trimmed)
		if len(parts) > 0 {
			cmd := strings.ToLower(path.Base(strings.ReplaceAll(parts[0], `\`, "/")))
			switch cmd {
			case "npx", "npx.cmd", "uvx", "uv", "node", "python", "python3", "docker", "bunx", "deno":
				args := make([]any, 0, len(parts)-1)
				for _, a := range parts[1:] {
					args = append(args, a)
				}
				it, err := parseSingleMCPObject("", map[string]any{"command": parts[0], "args": args}, existing)
				if err != nil {
					return nil, []string{err.Error()}
				}
				return []parsedMCPItem{it}, nil
			}
		}
	}

	return nil, []string{"unrecognized MCP config format; paste JSON (mcpServers/servers), HTTPS URL, or npx/uvx command"}
}

// ParseMCPConfig parses Kimi Code / Claude Desktop / Cursor / VS Code / bare URL / stdio MCP
// configurations while stripping all plaintext secrets from the response.
func ParseMCPConfig(t *store.Tenant, raw string) protocol.ParseMCPResponse {
	items, errs := parseMCPConfigInternal(t, raw)
	servers := make([]protocol.ParsedMCPServer, 0, len(items))
	for _, it := range items {
		servers = append(servers, it.view)
	}
	return protocol.ParseMCPResponse{Servers: servers, Errors: errs}
}

// ImportMCPConfig validates, stores secrets strictly inside encrypted SQLiteVault,
// and saves selected MCP connectors without ever writing plaintext keys to connector.json.
func ImportMCPConfig(t *store.Tenant, req protocol.ImportMCPRequest) protocol.ImportMCPResponse {
	items, errs := parseMCPConfigInternal(t, req.Raw)
	res := protocol.ImportMCPResponse{
		Imported: []protocol.ConnectorView{},
		Errors:   errs,
	}
	filterSet := len(req.SelectedIDs) > 0
	for _, it := range items {
		id := it.view.ID
		if filterSet && !slices.Contains(req.SelectedIDs, id) {
			continue
		}
		if it.view.Conflict && !req.Overwrite {
			res.Skipped = append(res.Skipped, id)
			continue
		}
		if (it.view.Transport == protocol.TransportMCPHTTP || it.view.Transport == protocol.TransportHTTP) && it.view.Endpoint != nil {
			if err := tools.ValidatePublicURL(*it.view.Endpoint); err != nil {
				res.Errors = append(res.Errors, fmt.Sprintf("%s: %s", id, err.Error()))
				continue
			}
		}
		readPol := protocol.PermAllow
		if req.ReadPolicy != nil && *req.ReadPolicy != "" {
			readPol = *req.ReadPolicy
		}
		writePol := protocol.PermAsk
		if req.WritePolicy != nil && *req.WritePolicy != "" {
			writePol = *req.WritePolicy
		}
		reqAuth := it.view.HasSecret
		var apiKeyPtr *string
		if it.primarySecret != "" {
			sec := it.primarySecret
			apiKeyPtr = &sec
		}
		saved, err := SaveConnector(t, protocol.UpsertConnectorRequest{
			ID:             id,
			Title:          it.view.Title,
			Description:    it.view.Summary,
			Transport:      it.view.Transport,
			Endpoint:       it.view.Endpoint,
			Command:        it.view.Command,
			Args:           it.view.Args,
			RequireAuth:    &reqAuth,
			AllowedDomains: it.allowedDomains,
			AuthHeader:     it.view.AuthHeader,
			AuthPrefix:     it.view.AuthPrefix,
			APIKey:         apiKeyPtr,
			ReadPolicy:     &readPol,
			WritePolicy:    &writePol,
		})
		if err != nil {
			res.Errors = append(res.Errors, fmt.Sprintf("%s: %s", id, err.Error()))
			continue
		}
		if len(it.extraSecrets) > 0 {
			var v vault.SQLiteVault
			now := store.NowMs()
			for suffix, val := range it.extraSecrets {
				if verr := v.Put(t.DB, t.Cipher, "connector:"+id+":"+suffix, []byte(val), now); verr != nil {
					res.Errors = append(res.Errors, fmt.Sprintf("%s (%s): %s", id, suffix, verr.Error()))
				}
			}
		}
		res.Imported = append(res.Imported, saved)
	}
	return res
}
