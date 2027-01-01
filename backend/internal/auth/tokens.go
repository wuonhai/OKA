package auth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"

	"golang.org/x/crypto/scrypt"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/vault"
)

const (
	SessionPrefix         = "oka_sess."
	DefaultSessionTTLMs   = int64(7 * 24 * 3600 * 1000)
	DownloadTicketTTLMs   = int64(60 * 1000)
	scryptN, scryptR, scryptP = 16384, 8, 1
)

type TokenSigner struct {
	sessionKey []byte
	embedKey   []byte
	ticketKey  []byte
}

func NewTokenSigner(masterSecret []byte) *TokenSigner {
	sk := vault.DeriveKey(masterSecret, "session-hmac")
	ek := vault.DeriveKey(masterSecret, "embed-hmac")
	tk := vault.DeriveKey(masterSecret, "download-ticket-hmac")
	return &TokenSigner{sessionKey: sk[:], embedKey: ek[:], ticketKey: tk[:]}
}

type SessionClaims struct {
	JTI         string               `json:"jti"`
	AccountID   string               `json:"accountId"`
	Username    string               `json:"username"`
	Role        protocol.AccountRole `json:"role"`
	WorkspaceID string               `json:"workspaceId"`
	ExpiresAtMs int64                `json:"expiresAtMs"`
}

type EmbedClaims struct {
	WorkspaceID string   `json:"workspaceId"`
	Subject     string   `json:"subject"`
	Scopes      []string `json:"scopes,omitempty"`
	SiteID      string   `json:"siteId,omitempty"`
	ExpiresAtMs int64    `json:"expiresAtMs"`
}

type DownloadTicketClaims struct {
	WorkspaceID string `json:"workspaceId"`
	Kind        string `json:"kind"` // "artifact" | "upload"
	ResourceID  string `json:"resourceId"`
	ExpiresAtMs int64  `json:"expiresAtMs"`
}

func signPayload(key []byte, v any) (string, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return "", err
	}
	p := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(p))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return p + "." + sig, nil
}

func verifyPayload(key []byte, tok string, dst any) bool {
	p, sig, ok := strings.Cut(tok, ".")
	if !ok || p == "" || sig == "" || strings.Contains(sig, ".") {
		return false
	}
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(p))
	expected := mac.Sum(nil)
	got, err := base64.RawURLEncoding.DecodeString(sig)
	if err != nil || subtle.ConstantTimeCompare(got, expected) != 1 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(p)
	if err != nil {
		return false
	}
	return json.Unmarshal(raw, dst) == nil
}

func (s *TokenSigner) SignSession(c SessionClaims) (string, error) {
	body, err := signPayload(s.sessionKey, c)
	if err != nil {
		return "", err
	}
	return SessionPrefix + body, nil
}

func (s *TokenSigner) VerifySession(tok string, nowMs int64) (SessionClaims, bool) {
	var c SessionClaims
	raw, ok := strings.CutPrefix(tok, SessionPrefix)
	if !ok || !verifyPayload(s.sessionKey, raw, &c) {
		return c, false
	}
	if c.ExpiresAtMs <= nowMs || c.JTI == "" || c.AccountID == "" {
		return c, false
	}
	return c, true
}

func (s *TokenSigner) SignEmbed(c EmbedClaims) (string, error) {
	return signPayload(s.embedKey, c)
}

func (s *TokenSigner) VerifyEmbed(tok string, nowMs int64) (EmbedClaims, bool) {
	var c EmbedClaims
	if !verifyPayload(s.embedKey, tok, &c) {
		return c, false
	}
	if c.ExpiresAtMs <= nowMs || strings.TrimSpace(c.WorkspaceID) == "" {
		return c, false
	}
	return c, true
}

func (s *TokenSigner) SignDownloadTicket(c DownloadTicketClaims) (string, error) {
	return signPayload(s.ticketKey, c)
}

func (s *TokenSigner) VerifyDownloadTicket(tok string, nowMs int64) (DownloadTicketClaims, bool) {
	var c DownloadTicketClaims
	if !verifyPayload(s.ticketKey, tok, &c) {
		return c, false
	}
	if c.ExpiresAtMs <= nowMs || c.WorkspaceID == "" || c.ResourceID == "" {
		return c, false
	}
	return c, true
}

// HashPassword produces a salted scrypt hash ("scrypt$<saltHex>$<hashHex>").
func HashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return "", err
	}
	dk, err := scrypt.Key([]byte(pw), salt, scryptN, scryptR, scryptP, 32)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("scrypt$%s$%s", hex.EncodeToString(salt), hex.EncodeToString(dk)), nil
}

func VerifyPassword(pw, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 3 || parts[0] != "scrypt" {
		return false
	}
	salt, err := hex.DecodeString(parts[1])
	if err != nil {
		return false
	}
	expected, err := hex.DecodeString(parts[2])
	if err != nil {
		return false
	}
	dk, err := scrypt.Key([]byte(pw), salt, scryptN, scryptR, scryptP, len(expected))
	if err != nil {
		return false
	}
	return subtle.ConstantTimeCompare(dk, expected) == 1
}

var (
	dummyHashOnce sync.Once
	dummyHashVal  string
)

// DummyVerify performs a scrypt check against a dummy hash so missing/disabled
// accounts take comparable time to wrong-password checks.
func DummyVerify(pw string) {
	dummyHashOnce.Do(func() {
		h, err := HashPassword("oka-dummy-constant-time-sentinel-pw")
		if err == nil {
			dummyHashVal = h
		}
	})
	if dummyHashVal != "" {
		_ = VerifyPassword(pw, dummyHashVal)
	}
}

const DefaultRateLimiterMaxEntries = 10_000

// LoginRateLimiter tracks failed logins per (ip, username) window with bounded memory.
type LoginRateLimiter struct {
	mu         sync.Mutex
	maxFails   int
	windowMs   int64
	maxEntries int
	attempts   map[string][]int64
}

func NewLoginRateLimiter(maxFails int, windowMs int64) *LoginRateLimiter {
	if maxFails <= 0 {
		maxFails = 8
	}
	if windowMs <= 0 {
		windowMs = 60_000
	}
	return &LoginRateLimiter{
		maxFails:   maxFails,
		windowMs:   windowMs,
		maxEntries: DefaultRateLimiterMaxEntries,
		attempts:   make(map[string][]int64),
	}
}

func (l *LoginRateLimiter) Size() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return len(l.attempts)
}

func (l *LoginRateLimiter) Allow(ip, user string, nowMs int64) bool {
	ok, _ := l.AllowWithRetry(ip, user, nowMs)
	return ok
}

func (l *LoginRateLimiter) AllowWithRetry(ip, user string, nowMs int64) (bool, int) {
	key := ip + "|" + strings.ToLower(strings.TrimSpace(user))
	l.mu.Lock()
	defer l.mu.Unlock()
	cutoff := nowMs - l.windowMs
	list := l.attempts[key]
	pruned := list[:0]
	for _, ts := range list {
		if ts > cutoff {
			pruned = append(pruned, ts)
		}
	}
	if len(pruned) == 0 {
		delete(l.attempts, key)
		return true, 0
	}
	l.attempts[key] = pruned
	if len(pruned) >= l.maxFails {
		retryMs := (pruned[0] + l.windowMs) - nowMs
		retrySec := int((retryMs + 999) / 1000)
		if retrySec < 1 {
			retrySec = 1
		}
		return false, retrySec
	}
	return true, 0
}

func (l *LoginRateLimiter) RecordFailure(ip, user string, nowMs int64) {
	key := ip + "|" + strings.ToLower(strings.TrimSpace(user))
	l.mu.Lock()
	defer l.mu.Unlock()
	cutoff := nowMs - l.windowMs
	if len(l.attempts) >= l.maxEntries {
		if _, exists := l.attempts[key]; !exists {
			// First prune expired entries
			for k, list := range l.attempts {
				keep := list[:0]
				for _, ts := range list {
					if ts > cutoff {
						keep = append(keep, ts)
					}
				}
				if len(keep) == 0 {
					delete(l.attempts, k)
				} else {
					l.attempts[k] = keep
				}
			}
			// If still at capacity, evict an arbitrary entry to cap memory strictly
			if len(l.attempts) >= l.maxEntries {
				for k := range l.attempts {
					delete(l.attempts, k)
					break
				}
			}
		}
	}
	l.attempts[key] = append(l.attempts[key], nowMs)
}

func (l *LoginRateLimiter) RecordSuccess(ip, user string) {
	key := ip + "|" + strings.ToLower(strings.TrimSpace(user))
	l.mu.Lock()
	delete(l.attempts, key)
	l.mu.Unlock()
}
