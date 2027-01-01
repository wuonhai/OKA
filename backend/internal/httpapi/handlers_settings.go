package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"path/filepath"
	"sort"
	"strings"

	"github.com/wuonhai/oka/internal/channels"
	"github.com/wuonhai/oka/internal/extensions"
	"github.com/wuonhai/oka/internal/market"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
	"github.com/wuonhai/oka/internal/vault"
)

// ---------- Models & Usage (STRICT RBAC: ALL /v1/models/* locked in Server mode for User/Embed) ----------

func (s *Server) handleListProviders(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	if s.Cfg.Mode == protocol.ServerModeServer {
		writeJSON(w, http.StatusOK, s.Pool.CurrentServerModels().Providers)
		return
	}
	writeJSON(w, http.StatusOK, tn.SnapshotModelState().Providers)
}

func (s *Server) handleUpsertProvider(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var req protocol.UpsertProviderRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	saved, err := s.Pool.UpsertProvider(tn, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleUpsertProviderByID(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var req protocol.UpsertProviderRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	req.ID = r.PathValue("id")
	saved, err := s.Pool.UpsertProvider(tn, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleDeleteProvider(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	del, err := s.Pool.DeleteProvider(tn, r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if !del {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "provider not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleTestProvider(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	ms := tn.SnapshotModelState()
	if s.Cfg.Mode == protocol.ServerModeServer {
		ms = s.Pool.CurrentServerModels()
	}
	for _, p := range ms.Providers {
		if p.ID == id {
			writeJSON(w, http.StatusOK, s.LLM.TestProvider(r.Context(), p, ms.ProviderKeys[id]))
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "provider not found", "code": "NOT_FOUND"})
}

func sameOrigin(rawA, rawB string) bool {
	ua, errA := url.Parse(strings.TrimSpace(rawA))
	ub, errB := url.Parse(strings.TrimSpace(rawB))
	if errA != nil || errB != nil || ua.Host == "" || ub.Host == "" {
		return false
	}
	normPort := func(u *url.URL) string {
		if p := u.Port(); p != "" {
			return p
		}
		if strings.EqualFold(u.Scheme, "https") {
			return "443"
		}
		if strings.EqualFold(u.Scheme, "http") {
			return "80"
		}
		return ""
	}
	return strings.EqualFold(ua.Scheme, ub.Scheme) &&
		strings.EqualFold(ua.Hostname(), ub.Hostname()) &&
		normPort(ua) == normPort(ub)
}

func (s *Server) handleDiscoverModels(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var req protocol.DiscoverModelsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	apiKey := ""
	if req.APIKey != nil {
		apiKey = strings.TrimSpace(*req.APIKey)
	}
	targetBaseURL := strings.TrimSpace(req.BaseURL)
	if apiKey == "" && req.ProviderID != nil && strings.TrimSpace(*req.ProviderID) != "" {
		pid := strings.TrimSpace(*req.ProviderID)
		ms := tn.SnapshotModelState()
		if s.Cfg.Mode == protocol.ServerModeServer {
			ms = s.Pool.CurrentServerModels()
		}
		var savedBase string
		found := false
		for _, p := range ms.Providers {
			if p.ID == pid {
				savedBase = strings.TrimSpace(p.BaseURL)
				found = true
				break
			}
		}
		if !found {
			writeJSON(w, http.StatusNotFound, map[string]any{"error": "provider not found", "code": "NOT_FOUND"})
			return
		}
		// Never forward a stored Vault API key to an attacker-supplied origin!
		if targetBaseURL == "" {
			targetBaseURL = savedBase
		} else if savedBase == "" || !sameOrigin(targetBaseURL, savedBase) {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": "refusing to send stored API key to a different origin",
				"code":  "BASE_URL_MISMATCH",
			})
			return
		}
		apiKey = ms.ProviderKeys[pid]
	}
	writeJSON(w, http.StatusOK, s.LLM.DiscoverModels(r.Context(), req.API, targetBaseURL, apiKey))
}

func (s *Server) handleGetRouting(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	if s.Cfg.Mode == protocol.ServerModeServer {
		writeJSON(w, http.StatusOK, s.Pool.CurrentServerModels().Routing)
		return
	}
	writeJSON(w, http.StatusOK, tn.SnapshotModelState().Routing)
}

func (s *Server) handlePutRouting(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var cfg protocol.ModelRoutingConfig
	if err := decodeJSON(r, &cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	saved, err := s.Pool.UpdateRouting(tn, cfg)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, saved)
}

func (s *Server) handleGetCompaction(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tn.GetCompaction())
}

func (s *Server) handlePutCompaction(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var cfg protocol.CompactionConfig
	if err := decodeJSON(r, &cfg); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	if err := tn.UpdateCompaction(cfg); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func normalizeImportedProviderAPI(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "openai-responses", "responses":
		return "openai-responses"
	case "anthropic-messages", "anthropic", "claude":
		return "anthropic-messages"
	case "openai-completions", "openai", "":
		return "openai-completions"
	default:
		return strings.ToLower(strings.TrimSpace(raw))
	}
}

func parseImportedModelsList(v any) []protocol.ModelOption {
	arr, ok := v.([]any)
	if !ok {
		return nil
	}
	out := make([]protocol.ModelOption, 0, len(arr))
	for _, it := range arr {
		switch m := it.(type) {
		case string:
			if id := strings.TrimSpace(m); id != "" {
				out = append(out, protocol.ModelOption{ID: id, Label: id, ContextWindow: 128000})
			}
		case map[string]any:
			id, _ := m["id"].(string)
			id = strings.TrimSpace(id)
			if id == "" {
				continue
			}
			lbl, _ := m["label"].(string)
			if strings.TrimSpace(lbl) == "" {
				lbl = id
			}
			ctxWin := uint32(128000)
			if cw, ok := m["contextWindow"].(float64); ok && cw > 0 {
				ctxWin = uint32(cw)
			} else if cw, ok := m["context_window"].(float64); ok && cw > 0 {
				ctxWin = uint32(cw)
			}
			vis, _ := m["supportsVision"].(bool)
			out = append(out, protocol.ModelOption{ID: id, Label: strings.TrimSpace(lbl), ContextWindow: ctxWin, SupportsVision: vis})
		}
	}
	return out
}

func (s *Server) handleImportProviders(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireModelUnlocked(w, r)
	if !ok {
		return
	}
	var req protocol.ImportProvidersRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	raw := strings.TrimSpace(req.Raw)
	if raw == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "raw JSON is required"})
		return
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(raw), &root); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON: " + err.Error()})
		return
	}
	type cand struct {
		idHint string
		obj    map[string]any
	}
	var cands []cand
	if provs, exists := root["providers"]; exists {
		switch pv := provs.(type) {
		case []any:
			for _, it := range pv {
				if obj, ok := it.(map[string]any); ok {
					cands = append(cands, cand{obj: obj})
				}
			}
		case map[string]any:
			keys := make([]string, 0, len(pv))
			for k := range pv {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				if obj, ok := pv[k].(map[string]any); ok {
					cands = append(cands, cand{idHint: k, obj: obj})
				}
			}
		}
	} else {
		cands = append(cands, cand{obj: root})
	}

	strField := func(obj map[string]any, keys ...string) string {
		for _, k := range keys {
			if s, ok := obj[k].(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
		return ""
	}
	res := protocol.ImportProvidersResponse{Imported: []protocol.ModelProviderConfig{}}
	for _, c := range cands {
		id := c.idHint
		if id == "" {
			id = strField(c.obj, "id", "name")
		}
		id = strings.ToLower(strings.TrimSpace(id))
		apiRaw := strField(c.obj, "api", "type", "protocol")
		api := normalizeImportedProviderAPI(apiRaw)
		baseURL := strField(c.obj, "baseUrl", "base_url", "endpoint", "url")
		if id == "" {
			if u, err := url.Parse(baseURL); err == nil && u.Hostname() != "" {
				id = strings.ToLower(strings.Split(u.Hostname(), ".")[0])
			}
		}
		if id == "" || len(id) > 64 {
			res.Errors = append(res.Errors, "skipped provider with missing or invalid id")
			continue
		}
		if !strings.EqualFold(api, "faux") {
			u, err := url.Parse(baseURL)
			if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
				res.Errors = append(res.Errors, id+": invalid baseUrl")
				continue
			}
		}
		name := strField(c.obj, "name")
		if name == "" {
			name = id
		}
		var keyPtr *string
		if ak := strField(c.obj, "apiKey", "api_key", "key"); ak != "" {
			kv := ak
			keyPtr = &kv
		}
		en := true
		if b, ok := c.obj["enabled"].(bool); ok {
			en = b
		}
		models := parseImportedModelsList(c.obj["models"])
		saved, err := s.Pool.UpsertProvider(tn, protocol.UpsertProviderRequest{
			ID:      id,
			Name:    name,
			API:     api,
			BaseURL: baseURL,
			APIKey:  keyPtr,
			Enabled: &en,
			Models:  models,
		})
		if err != nil {
			res.Errors = append(res.Errors, id+": "+err.Error())
			continue
		}
		res.Imported = append(res.Imported, saved)
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleParseMCP(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.ParseMCPRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	writeJSON(w, http.StatusOK, extensions.ParseMCPConfig(tn, req.Raw))
}

func (s *Server) handleImportMCP(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.ImportMCPRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	writeJSON(w, http.StatusOK, extensions.ImportMCPConfig(tn, req))
}

func (s *Server) handleImportSkill(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(12 << 20); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid multipart upload: " + err.Error()})
			return
		}
		file, hdr, err := r.FormFile("file")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing file field"})
			return
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, (12<<20)+1))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
			return
		}
		if len(data) > 12<<20 {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "skill package too large"})
			return
		}
		nameHint := strings.TrimSpace(r.FormValue("name"))
		var extraProtected []string
		if rawProt := strings.TrimSpace(r.FormValue("protectedPaths")); rawProt != "" {
			if json.Unmarshal([]byte(rawProt), &extraProtected) != nil {
				for _, p := range strings.Split(rawProt, ",") {
					if tr := strings.TrimSpace(p); tr != "" {
						extraProtected = append(extraProtected, tr)
					}
				}
			}
		}
		ext := strings.ToLower(filepath.Ext(hdr.Filename))
		var (
			detail protocol.SkillDetailView
			ierr   error
		)
		if ext == ".zip" || (len(data) >= 4 && data[0] == 'P' && data[1] == 'K' && data[2] == 3 && data[3] == 4) {
			detail, ierr = extensions.ImportSkillFromZip(tn, nameHint, data, extraProtected)
		} else {
			if nameHint == "" {
				nameHint = strings.TrimSuffix(filepath.Base(hdr.Filename), ext)
			}
			detail, ierr = extensions.ImportSkillMarkdown(tn, nameHint, string(data), extraProtected)
		}
		if ierr != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": ierr.Error(), "code": "INVALID_SKILL"})
			return
		}
		writeJSON(w, http.StatusOK, detail)
		return
	}

	var req protocol.ImportSkillRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	nameHint := ""
	if req.Name != nil {
		nameHint = strings.TrimSpace(*req.Name)
	}
	var (
		detail protocol.SkillDetailView
		ierr   error
	)
	switch strings.ToLower(strings.TrimSpace(req.Source)) {
	case "markdown", "":
		md := ""
		if req.RawMarkdown != nil {
			md = *req.RawMarkdown
		}
		detail, ierr = extensions.ImportSkillMarkdown(tn, nameHint, md, req.ProtectedPaths)
	case "url":
		u := ""
		if req.URL != nil {
			u = *req.URL
		}
		detail, ierr = extensions.ImportSkillFromURL(r.Context(), tn, nameHint, u, req.ProtectedPaths)
	default:
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unsupported import source; use markdown, url, or multipart file"})
		return
	}
	if ierr != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": ierr.Error(), "code": "INVALID_SKILL"})
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

func (s *Server) handleReadSkillFile(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	res, err := extensions.ReadSkillFile(tn, r.PathValue("id"), r.PathValue("path"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_SKILL_PATH"})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUsageReport(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	rep, err := tn.GetUsageReport()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, rep)
}

// ---------- Connectors / Market / Skills / Vault ----------

func (s *Server) handleListConnectors(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, extensions.ListConnectors(tn))
}

func (s *Server) handleGetConnector(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	c, found := extensions.GetConnector(tn, r.PathValue("id"))
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "connector not found"})
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleUpsertConnector(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.UpsertConnectorRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	c, err := extensions.SaveConnector(tn, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_CONNECTOR"})
		return
	}
	writeJSON(w, http.StatusOK, c)
}

func (s *Server) handleDeleteConnector(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	del, err := extensions.DeleteConnector(tn, r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if !del {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "connector not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleToggleConnector(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	cur, found := extensions.GetConnector(tn, id)
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "connector not found", "code": "NOT_FOUND"})
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	_ = decodeJSON(r, &req)
	dis := extensions.LoadDisabledSet(tn, store.MetaDisabledConns)
	next := !cur.Enabled
	if req.Enabled != nil {
		next = *req.Enabled
	}
	dis[id] = !next
	if err := extensions.SaveDisabledSet(tn, store.MetaDisabledConns, dis); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	updated, _ := extensions.GetConnector(tn, id)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleTestConnector(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, extensions.ProbeConnector(r.Context(), tn, r.PathValue("id")))
}

func (s *Server) handleListMarket(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	feat := q.Get("featured") == "true" || q.Get("featured") == "1"
	inst := q.Get("installed") == "true" || q.Get("installed") == "1"
	writeJSON(w, http.StatusOK, market.Catalog(tn, q.Get("q"), q.Get("category"), feat, inst))
}

func (s *Server) handleGetMarket(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	e, found := market.GetEntry(tn, r.PathValue("id"))
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "market connector not found"})
		return
	}
	writeJSON(w, http.StatusOK, e)
}

func (s *Server) handleInstallMarket(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.MarketInstallRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	res, err := market.Install(tn, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleUninstallMarket(w http.ResponseWriter, r *http.Request) {
	s.handleDeleteConnector(w, r)
}

func (s *Server) handleListSkills(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, extensions.ListSkills(tn))
}

func (s *Server) handleGetSkill(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	dis := extensions.LoadDisabledSet(tn, store.MetaDisabledSkills)
	for _, sk := range extensions.ListSkillDetails(tn, dis) {
		if sk.ID == id {
			writeJSON(w, http.StatusOK, sk)
			return
		}
	}
	writeJSON(w, http.StatusNotFound, map[string]any{"error": "skill not found"})
}

func (s *Server) handleUpsertSkill(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.UpsertSkillRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	sk, err := extensions.SaveSkill(tn, req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_SKILL"})
		return
	}
	writeJSON(w, http.StatusOK, sk)
}

func (s *Server) handleDeleteSkill(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	del, err := extensions.DeleteSkill(tn, r.PathValue("id"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if !del {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "workspace skill not found"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleToggleSkill(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var cur *protocol.SkillView
	for _, sk := range extensions.ListSkills(tn) {
		if sk.ID == id {
			cp := sk
			cur = &cp
			break
		}
	}
	if cur == nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "skill not found", "code": "NOT_FOUND"})
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	_ = decodeJSON(r, &req)
	dis := extensions.LoadDisabledSet(tn, store.MetaDisabledSkills)
	next := !cur.Enabled
	if req.Enabled != nil {
		next = *req.Enabled
	}
	dis[id] = !next
	if err := extensions.SaveDisabledSet(tn, store.MetaDisabledSkills, dis); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	cur.Enabled = next
	writeJSON(w, http.StatusOK, cur)
}

func (s *Server) handleListVault(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	var v vault.SQLiteVault
	names, err := v.ListNames(tn.DB)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	out := make([]protocol.VaultSecretMeta, 0, len(names))
	for _, n := range names {
		if !strings.HasPrefix(n, store.VaultProviderPrefix) {
			out = append(out, protocol.VaultSecretMeta{Name: n})
		}
	}
	writeJSON(w, http.StatusOK, out)
}

func isReservedVaultName(name string) bool {
	lc := strings.ToLower(name)
	return strings.HasPrefix(lc, store.VaultProviderPrefix) || strings.HasPrefix(lc, "channel:")
}

func (s *Server) handlePutVault(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	name := strings.TrimSpace(r.PathValue("name"))
	if name == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "secret name required"})
		return
	}
	if isReservedVaultName(name) {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "reserved vault prefix", "code": "FORBIDDEN"})
		return
	}
	var req protocol.PutVaultSecretRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	var v vault.SQLiteVault
	if err := v.Put(tn.DB, tn.Cipher, name, []byte(req.Value), store.NowMs()); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, protocol.VaultSecretMeta{Name: name})
}

func (s *Server) handleDeleteVault(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	name := strings.TrimSpace(r.PathValue("name"))
	if isReservedVaultName(name) {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "reserved vault prefix", "code": "FORBIDDEN"})
		return
	}
	var v vault.SQLiteVault
	_, _ = v.Delete(tn.DB, name)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---------- Policy & Channels ----------

func (s *Server) handleGetSandbox(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tn.GetSandbox())
}

func (s *Server) handlePutSandbox(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	if s.Cfg.Mode == protocol.ServerModeServer && ac.Role != protocol.RoleOwner && ac.Role != protocol.RoleAdmin {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin or owner role required", "code": "FORBIDDEN"})
		return
	}
	var pol protocol.SandboxPolicy
	if err := decodeJSON(r, &pol); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	if err := tn.UpdateSandbox(pol); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, tn.GetSandbox())
}

func (s *Server) handleGetSandboxStatus(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tools.DetectSandboxStatus(tn.GetSandbox()))
}

func (s *Server) handleTestSandbox(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireAdminOrOwnerTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tools.RunSandboxSelfTest(r.Context(), tn.Dir, tn.GetSandbox()))
}

func (s *Server) handleGetTriage(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tn.GetTriage())
}

func (s *Server) handlePutTriage(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireOwner(w, r)
	if !ok {
		return
	}
	var pol protocol.TriagePolicy
	if err := decodeJSON(r, &pol); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	if err := tn.UpdateTriage(pol); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, pol)
}

func (s *Server) handleListChannels(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, s.Channels.List(tn))
}

func (s *Server) handleToggleChannel(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	_ = decodeJSON(r, &req)
	views, err := s.Channels.Toggle(tn, r.PathValue("id"), req.Enabled)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error(), "code": "NOT_FOUND"})
		return
	}
	writeJSON(w, http.StatusOK, views)
}

func (s *Server) handleGetChannelConfig(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	cfg, err := s.Channels.GetConfig(tn, r.PathValue("provider"))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handlePutChannelConfig(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	if s.Cfg.Mode == protocol.ServerModeServer && ac.Role != protocol.RoleOwner && ac.Role != protocol.RoleAdmin {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin or owner role required", "code": "FORBIDDEN"})
		return
	}
	var req channels.UpdateChannelConfigRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	cfg, err := s.Channels.PutConfig(tn, r.PathValue("provider"), req)
	if err != nil {
		if errors.Is(err, channels.ErrMockDisabled) {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error(), "code": "MOCK_DISABLED"})
			return
		}
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, cfg)
}

func (s *Server) handleStartChannelQR(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	resp, err := s.Channels.StartQRForTenant(r.Context(), tn, ac.AccountID, r.PathValue("provider"))
	if err != nil {
		writeJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error(), "code": "CHANNEL_UPSTREAM_ERROR"})
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleGetChannelQR(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	st, found := s.Channels.GetQRStatusForTenant(r.Context(), tn, r.PathValue("session_id"))
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "QR session not found"})
		return
	}
	writeJSON(w, http.StatusOK, st)
}

func (s *Server) handleDisconnectChannel(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	provider := r.PathValue("provider")
	if s.Accounts != nil && ac.AccountID != "" {
		_ = s.Accounts.DeleteChannelBinding(r.Context(), ac.AccountID, provider)
	}
	views, err := s.Channels.Disconnect(tn, provider)
	if err != nil {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": err.Error(), "code": "NOT_FOUND"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "channels": views})
}

func (s *Server) handleSimulateChannelMock(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.ChannelMockSimulateRequest
	_ = decodeJSON(r, &req)
	res, err := s.Channels.SimulateMock(tn, r.PathValue("provider"), req)
	if err != nil {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": err.Error(), "code": "MOCK_DISABLED"})
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ---------- Plugin Bundle V1 ----------

func (s *Server) handleListPlugins(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, extensions.ListPlugins(tn))
}

func (s *Server) handleGetPlugin(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	p, found := extensions.GetPlugin(tn, r.PathValue("id"))
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "plugin not found", "code": "NOT_FOUND"})
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handleImportPlugin(w http.ResponseWriter, r *http.Request) {
	tn, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	isHostedNonAdmin := s.Cfg.Mode == protocol.ServerModeServer && ac.Role == protocol.RoleUser
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(20 << 20); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid multipart upload: " + err.Error(), "code": "INVALID_PLUGIN"})
			return
		}
		file, _, err := r.FormFile("file")
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": "missing file field", "code": "INVALID_PLUGIN"})
			return
		}
		defer file.Close()
		data, err := io.ReadAll(io.LimitReader(file, (20<<20)+1))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_PLUGIN"})
			return
		}
		if len(data) > 20<<20 {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "plugin bundle too large", "code": "PAYLOAD_TOO_LARGE"})
			return
		}
		p, ierr := extensions.ImportPluginBundleZip(tn, data, isHostedNonAdmin)
		if ierr != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"error": ierr.Error(), "code": "INVALID_PLUGIN"})
			return
		}
		writeJSON(w, http.StatusOK, p)
		return
	}

	var req protocol.ImportPluginBundleRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON", "code": "INVALID_PLUGIN"})
		return
	}
	p, err := extensions.ImportPluginBundleJSON(tn, req, isHostedNonAdmin)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_PLUGIN"})
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handleTogglePlugin(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req struct {
		Enabled *bool `json:"enabled"`
	}
	_ = decodeJSON(r, &req)
	p, found, err := extensions.TogglePlugin(tn, r.PathValue("id"), req.Enabled)
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "plugin not found", "code": "NOT_FOUND"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, p)
}

func (s *Server) handleDeletePlugin(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	found, err := extensions.DeletePlugin(tn, r.PathValue("id"))
	if !found {
		writeJSON(w, http.StatusNotFound, map[string]any{"error": "plugin not found", "code": "NOT_FOUND"})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error(), "code": "INVALID_PLUGIN"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleReadPluginAsset(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	data, mime, err := extensions.ReadPluginAsset(tn, r.PathValue("id"), r.PathValue("path"))
	if err != nil {
		code := http.StatusBadRequest
		if strings.Contains(err.Error(), "not found") {
			code = http.StatusNotFound
		}
		writeJSON(w, code, map[string]any{"error": err.Error(), "code": "INVALID_PLUGIN_ASSET"})
		return
	}
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "private, max-age=300")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}
