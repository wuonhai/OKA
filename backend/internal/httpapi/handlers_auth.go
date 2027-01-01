package httpapi

import (
	"crypto/subtle"
	"net"
	"net/http"
	"strings"

	"github.com/wuonhai/oka/internal/auth"
	"github.com/wuonhai/oka/internal/config"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

func clientIP(r *http.Request, trustProxy bool) string {
	if trustProxy {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			ip, _, _ := strings.Cut(xff, ",")
			if trimmed := strings.TrimSpace(ip); trimmed != "" {
				return trimmed
			}
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return strings.TrimSpace(r.RemoteAddr)
}

func (s *Server) handleRegister(w http.ResponseWriter, r *http.Request) {
	if s.Accounts == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "accounts unavailable", "code": "UNAVAILABLE"})
		return
	}
	if s.Cfg.SignupMode == config.SignupDisabled {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "registration is disabled", "code": "SIGNUP_DISABLED"})
		return
	}
	var req protocol.RegisterRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON", "code": "BAD_REQUEST"})
		return
	}
	if s.Cfg.SignupMode == config.SignupInviteOnly {
		code := ""
		if req.InviteCode != nil {
			code = strings.TrimSpace(*req.InviteCode)
		}
		matched := false
		for _, valid := range s.Cfg.InviteCodes {
			if len(code) == len(valid) && subtle.ConstantTimeCompare([]byte(code), []byte(valid)) == 1 {
				matched = true
			}
		}
		if code == "" || !matched {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "invalid invite code", "code": "INVALID_INVITE"})
			return
		}
	}
	now := store.NowMs()
	role := protocol.RoleUser
	acc, err := s.Accounts.CreateAccount(r.Context(), protocol.CreateAccountRequest{
		Username: req.Username, Password: req.Password, Role: &role,
	}, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	jti := shortID("jti")
	exp := now + auth.DefaultSessionTTLMs
	_ = s.Accounts.CreateSession(r.Context(), jti, acc.ID, exp, now)
	tok, _ := s.Signer.SignSession(auth.SessionClaims{JTI: jti, AccountID: acc.ID, Username: acc.Username, Role: acc.Role, WorkspaceID: acc.WorkspaceID, ExpiresAtMs: exp})
	q := acc.Quota
	writeJSON(w, http.StatusCreated, protocol.LoginResponse{
		Token: tok, Username: acc.Username, Role: string(acc.Role),
		AccountID: &acc.ID, WorkspaceID: &acc.WorkspaceID, ExpiresAtMs: &exp,
		Quota: &q, ModelConfigLocked: s.Cfg.Mode == protocol.ServerModeServer,
	})
}

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	if s.Accounts == nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "accounts unavailable", "code": "UNAVAILABLE"})
		return
	}
	var req protocol.LoginRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON", "code": "BAD_REQUEST"})
		return
	}
	ip := clientIP(r, s.Cfg.TrustProxy)
	now := store.NowMs()
	if allowed, retryAfter := s.Limiter.AllowWithRetry(ip, req.Username, now); !allowed {
		writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too many login attempts", "code": "RATE_LIMITED", "retryAfterSec": retryAfter})
		return
	}
	acc, ok, err := s.Accounts.VerifyCredentials(r.Context(), req.Username, req.Password, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	if !ok {
		s.Limiter.RecordFailure(ip, req.Username, now)
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": "用户名或密码错误", "code": "INVALID_CREDENTIALS"})
		return
	}
	s.Limiter.RecordSuccess(ip, req.Username)
	jti := shortID("jti")
	exp := now + auth.DefaultSessionTTLMs
	if err := s.Accounts.CreateSession(r.Context(), jti, acc.ID, exp, now); err != nil {
		writeAccountErr(w, err)
		return
	}
	tok, _ := s.Signer.SignSession(auth.SessionClaims{JTI: jti, AccountID: acc.ID, Username: acc.Username, Role: acc.Role, WorkspaceID: acc.WorkspaceID, ExpiresAtMs: exp})
	q := acc.Quota
	writeJSON(w, http.StatusOK, protocol.LoginResponse{
		Token: tok, Username: acc.Username, Role: string(acc.Role),
		AccountID: &acc.ID, WorkspaceID: &acc.WorkspaceID, ExpiresAtMs: &exp,
		Quota: &q, ModelConfigLocked: s.Cfg.Mode == protocol.ServerModeServer && acc.Role == protocol.RoleUser,
	})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	ac, status, code, msg := s.resolveAuth(r)
	if status != 0 {
		writeJSON(w, status, map[string]any{"error": msg, "code": code})
		return
	}
	if s.Accounts != nil && ac.SessionJTI != "" {
		_ = s.Accounts.RevokeSession(r.Context(), ac.SessionJTI, store.NowMs())
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleMe(w http.ResponseWriter, r *http.Request) {
	_, ac, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var aid, un *string
	if ac.AccountID != "" {
		a := ac.AccountID
		aid = &a
	}
	if ac.Username != "" {
		u := ac.Username
		un = &u
	}
	role := ac.Role
	writeJSON(w, http.StatusOK, protocol.AuthMeResponse{
		Authenticated:     ac.Authenticated,
		AccountID:         aid,
		Username:          un,
		Role:              &role,
		WorkspaceID:       ac.WorkspaceID,
		AuthMode:          ac.AuthMode,
		ModelConfigLocked: ac.ModelConfigLocked,
		Quota:             ac.Quota,
		ExpiresAtMs:       ac.ExpiresAtMs,
	})
}

func (s *Server) handleIssueEmbedToken(w http.ResponseWriter, r *http.Request) {
	var req struct {
		WorkspaceID string   `json:"workspaceId"`
		Subject     string   `json:"subject"`
		SiteID      string   `json:"siteId"`
		Scopes      []string `json:"scopes"`
		TTLSec      int64    `json:"ttlSec"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	// Accept either X-Oka-Embed-Secret or Owner/Admin Bearer token
	authorized := false
	isSecretOrOwner := false
	actorWS := ""
	if supplied := r.Header.Get("X-Oka-Embed-Secret"); supplied != "" && s.Cfg.EmbedSecret != "" {
		if subtle.ConstantTimeCompare([]byte(supplied), []byte(s.Cfg.EmbedSecret)) == 1 {
			authorized = true
			isSecretOrOwner = true
		}
	}
	if !authorized {
		ac, st, _, _ := s.resolveAuth(r)
		if st == 0 && (ac.Role == protocol.RoleOwner || ac.Role == protocol.RoleAdmin) {
			authorized = true
			isSecretOrOwner = ac.Role == protocol.RoleOwner
			actorWS = ac.WorkspaceID
		}
	}
	if !authorized {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": "forbidden", "code": "FORBIDDEN"})
		return
	}
	if !isSecretOrOwner {
		for _, sc := range req.Scopes {
			if strings.EqualFold(strings.TrimSpace(sc), "admin") {
				writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin cannot issue admin-scoped embed token", "code": "FORBIDDEN"})
				return
			}
		}
		if reqWS := strings.TrimSpace(req.WorkspaceID); reqWS != "" && reqWS != actorWS {
			writeJSON(w, http.StatusForbidden, map[string]any{"error": "admin cannot issue embed token for arbitrary workspace", "code": "FORBIDDEN"})
			return
		}
	}
	now := store.NowMs()
	ws := strings.TrimSpace(req.WorkspaceID)
	if req.SiteID != "" && s.Accounts != nil {
		resolved, err := s.Accounts.ResolveOrCreateEmbedWorkspace(r.Context(), req.SiteID, req.Subject, now)
		if err != nil {
			writeAccountErr(w, err)
			return
		}
		ws = resolved
	}
	if ws == "" {
		ws = shortID("ws")
	}
	ttl := req.TTLSec
	if ttl <= 0 || ttl > 86400 {
		ttl = 3600
	}
	exp := now + ttl*1000
	tok, err := s.Signer.SignEmbed(auth.EmbedClaims{
		WorkspaceID: ws, Subject: req.Subject, Scopes: req.Scopes, SiteID: req.SiteID, ExpiresAtMs: exp,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"token": tok, "workspaceId": ws, "expiresAtMs": exp})
}

func (s *Server) handleIssueDownloadTicket(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req struct {
		Path       string `json:"path"`
		Kind       string `json:"kind"`
		ResourceID string `json:"resourceId"`
		ArtifactID string `json:"artifactId"`
	}
	_ = decodeJSON(r, &req)
	rid := strings.TrimSpace(req.ResourceID)
	if rid == "" {
		rid = strings.TrimSpace(req.ArtifactID)
	}
	kind := strings.TrimSpace(req.Kind)
	resPath := strings.TrimSpace(req.Path)
	if resPath != "" {
		clean := resPath
		if i := strings.IndexByte(clean, '?'); i >= 0 {
			clean = clean[:i]
		}
		if rest, ok := strings.CutPrefix(clean, "/v1/artifacts/"); ok {
			if id, ok2 := strings.CutSuffix(rest, "/download"); ok2 && id != "" && !strings.Contains(id, "/") {
				kind = "artifact"
				rid = id
				resPath = clean
			}
		} else if id, ok := strings.CutPrefix(clean, "/v1/uploads/"); ok && id != "" && !strings.Contains(id, "/") {
			kind = "upload"
			rid = id
			resPath = clean
		}
	}
	if kind == "" {
		kind = "artifact"
	}
	if rid == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "resourceId or valid path required"})
		return
	}
	if resPath == "" {
		if kind == "upload" {
			resPath = "/v1/uploads/" + rid
		} else {
			resPath = "/v1/artifacts/" + rid + "/download"
		}
	}
	exp := store.NowMs() + auth.DownloadTicketTTLMs
	tok, _ := s.Signer.SignDownloadTicket(auth.DownloadTicketClaims{
		WorkspaceID: tn.WorkspaceID, Kind: kind, ResourceID: rid, ExpiresAtMs: exp,
	})
	writeJSON(w, http.StatusOK, map[string]any{"ticket": tok, "path": resPath, "expiresAtMs": exp})
}

func (s *Server) handleAdminListUsers(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	all, err := s.Accounts.ListAccounts(r.Context(), store.NowMs())
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	visible, err := auth.AuthorizeListAccounts(ac.Role, all)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, visible)
}

func (s *Server) handleAdminCreateUser(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	var req protocol.CreateAccountRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	target := protocol.RoleUser
	if req.Role != nil {
		target = *req.Role
	}
	if err := auth.AuthorizeCreateAccount(ac.Role, target); err != nil {
		writeAccountErr(w, err)
		return
	}
	acc, err := s.Accounts.CreateAccount(r.Context(), req, store.NowMs())
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, acc)
}

func (s *Server) handleAdminUpdateUser(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.UpdateAccountRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	now := store.NowMs()
	target, err := s.Accounts.GetAccount(r.Context(), id, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	if err := auth.AuthorizeMutateAccount(ac.Role, ac.AccountID, target, req.Role); err != nil {
		writeAccountErr(w, err)
		return
	}
	updated, err := s.Accounts.UpdateAccount(r.Context(), id, req, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleAdminDeleteUser(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	target, err := s.Accounts.GetAccount(r.Context(), id, store.NowMs())
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	if err := auth.AuthorizeMutateAccount(ac.Role, ac.AccountID, target, nil); err != nil {
		writeAccountErr(w, err)
		return
	}
	deleted, err := s.Accounts.DeleteAccount(r.Context(), id)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": deleted})
}

func (s *Server) handleAdminResetPassword(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req protocol.ResetPasswordRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	now := store.NowMs()
	target, err := s.Accounts.GetAccount(r.Context(), id, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	if err := auth.AuthorizeMutateAccount(ac.Role, ac.AccountID, target, nil); err != nil {
		writeAccountErr(w, err)
		return
	}
	if err := s.Accounts.ResetPassword(r.Context(), id, req.Password, now); err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleAdminSetQuota(w http.ResponseWriter, r *http.Request) {
	ac, ok := s.requireAdminOrOwner(w, r)
	if !ok {
		return
	}
	id := r.PathValue("id")
	var req struct {
		TokenLimit      *uint64  `json:"tokenLimit,omitempty"`
		BudgetUSDMicros *uint64  `json:"budgetUsdMicros,omitempty"`
		BudgetUSD       *float64 `json:"budgetUsd,omitempty"`
		Unlimited       *bool    `json:"unlimited,omitempty"`
	}
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	now := store.NowMs()
	target, err := s.Accounts.GetAccount(r.Context(), id, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	if err := auth.AuthorizeMutateAccount(ac.Role, ac.AccountID, target, nil); err != nil {
		writeAccountErr(w, err)
		return
	}
	updated, err := s.Accounts.UpdateAccount(r.Context(), id, protocol.UpdateAccountRequest{
		TokenLimit:      req.TokenLimit,
		BudgetUSDMicros: req.BudgetUSDMicros,
		BudgetUSD:       req.BudgetUSD,
		Unlimited:       req.Unlimited,
	}, now)
	if err != nil {
		writeAccountErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleGetProfile(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, tn.GetProfile())
}

func (s *Server) handlePatchProfile(w http.ResponseWriter, r *http.Request) {
	tn, _, ok := s.requireTenant(w, r)
	if !ok {
		return
	}
	var req protocol.UpdateProfileRequest
	if err := decodeJSON(r, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid JSON"})
		return
	}
	p, err := tn.UpdateProfile(req)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, p)
}
