// Package auth implements SQLite and PostgreSQL account stores, RBAC hierarchy
// (owner > admin > user), salted scrypt password hashing, HMAC-SHA256 sessions,
// embed tokens, 60s download tickets, login rate limiting, and DSH 4-bucket
// monthly USD budget accounting.
package auth

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	_ "modernc.org/sqlite"

	"github.com/wuonhai/oka/internal/protocol"
)

type ErrorKind int

const (
	ErrKindNotFound ErrorKind = iota + 1
	ErrKindForbidden
	ErrKindConflict
	ErrKindValidation
	ErrKindQuotaExceeded
	ErrKindBackend
)

type AccountError struct {
	Kind    ErrorKind
	Code    string
	Message string
	Quota   *protocol.AccountQuotaView
}

func (e *AccountError) Error() string { return e.Message }

var (
	ErrNotFound           = &AccountError{Kind: ErrKindNotFound, Code: "NOT_FOUND", Message: "account not found"}
	ErrDuplicateUsername  = &AccountError{Kind: ErrKindConflict, Code: "DUPLICATE_USERNAME", Message: "username already exists"}
	ErrDuplicateWorkspace = &AccountError{Kind: ErrKindConflict, Code: "DUPLICATE_WORKSPACE", Message: "workspace id already exists"}
)

const ReservationStaleMs int64 = 10 * 60 * 1000

type QuotaReservation struct {
	ID             string `json:"id"`
	AccountID      string `json:"accountId"`
	ReservedMicros uint64 `json:"reservedMicros"`
}

func ErrForbidden(code, msg string) *AccountError {
	return &AccountError{Kind: ErrKindForbidden, Code: code, Message: msg}
}
func ErrValidation(msg string) *AccountError {
	return &AccountError{Kind: ErrKindValidation, Code: "VALIDATION_ERROR", Message: msg}
}
func ErrQuota(q protocol.AccountQuotaView) *AccountError {
	return &AccountError{Kind: ErrKindQuotaExceeded, Code: "QUOTA_EXCEEDED", Message: "account quota exceeded", Quota: &q}
}
func ErrBackend(err error) *AccountError {
	return &AccountError{Kind: ErrKindBackend, Code: "INTERNAL_ERROR", Message: err.Error()}
}

type ChannelBinding struct {
	AccountID      string `json:"accountId"`
	Provider       string `json:"provider"`
	ExternalUserID string `json:"externalUserId"`
	DisplayName    string `json:"displayName"`
	UpdatedAt      int64  `json:"updatedAt"`
}

type AccountStore interface {
	BackendName() string
	Close() error
	SyncPresetOwner(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, error)
	VerifyCredentials(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, bool, error)
	CreateAccount(ctx context.Context, req protocol.CreateAccountRequest, nowMs int64) (protocol.AccountView, error)
	ListAccounts(ctx context.Context, nowMs int64) ([]protocol.AccountView, error)
	GetAccount(ctx context.Context, id string, nowMs int64) (protocol.AccountView, error)
	UpdateAccount(ctx context.Context, id string, req protocol.UpdateAccountRequest, nowMs int64) (protocol.AccountView, error)
	ResetPassword(ctx context.Context, id, newPassword string, nowMs int64) error
	DeleteAccount(ctx context.Context, id string) (bool, error)
	CreateSession(ctx context.Context, jti, accountID string, expiresAtMs, nowMs int64) error
	ValidateSession(ctx context.Context, jti string, nowMs int64) (protocol.AccountView, bool, error)
	RevokeSession(ctx context.Context, jti string, nowMs int64) error
	PruneExpiredSessions(ctx context.Context, nowMs int64) (int64, error)
	CheckQuota(ctx context.Context, accountID string, nowMs int64) error
	ReserveQuota(ctx context.Context, accountID string, estMicros uint64, maxConcurrent int, nowMs int64) (QuotaReservation, error)
	SettleQuota(ctx context.Context, resID, accountID string, inTok, outTok, crTok, cwTok, actualMicros uint64, nowMs int64) (protocol.AccountQuotaView, error)
	RecordUsageCost(ctx context.Context, accountID string, inTok, outTok, crTok, cwTok, costMicros uint64, nowMs int64) (protocol.AccountQuotaView, error)
	UpsertChannelBinding(ctx context.Context, b ChannelBinding) error
	GetChannelBinding(ctx context.Context, accountID, provider string) (*ChannelBinding, error)
	DeleteChannelBinding(ctx context.Context, accountID, provider string) error
	ResolveOrCreateEmbedWorkspace(ctx context.Context, siteID, subject string, nowMs int64) (string, error)
}

func OpenAccountStore(ctx context.Context, dataDir, dbURL string) (AccountStore, error) {
	u := strings.TrimSpace(dbURL)
	if u == "" {
		if err := os.MkdirAll(dataDir, 0o755); err != nil {
			return nil, err
		}
		return OpenSQLiteAccountStore(filepath.Join(dataDir, "accounts.sqlite"))
	}
	if strings.HasPrefix(u, "postgres://") || strings.HasPrefix(u, "postgresql://") {
		return OpenPostgresAccountStore(ctx, u)
	}
	return nil, fmt.Errorf("unsupported account DB URL scheme")
}

func shortHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func newWorkspaceHex() string { return shortHex(16) }
func newAccountID() string    { return "acc_" + shortHex(5) }

const sqliteAccountsDDL = `
CREATE TABLE IF NOT EXISTS accounts (
	id                      TEXT PRIMARY KEY,
	username                TEXT NOT NULL UNIQUE,
	password_hash           TEXT NOT NULL,
	role                    TEXT NOT NULL,
	enabled                 INTEGER NOT NULL DEFAULT 1,
	workspace_id            TEXT NOT NULL UNIQUE,
	token_limit             INTEGER,
	token_used              INTEGER NOT NULL DEFAULT 0,
	unlimited               INTEGER NOT NULL DEFAULT 0,
	budget_usd_micros       INTEGER,
	spent_usd_micros        INTEGER NOT NULL DEFAULT 0,
	billing_month           TEXT NOT NULL DEFAULT '',
	input_tokens_used       INTEGER NOT NULL DEFAULT 0,
	output_tokens_used      INTEGER NOT NULL DEFAULT 0,
	cache_read_tokens_used  INTEGER NOT NULL DEFAULT 0,
	cache_write_tokens_used INTEGER NOT NULL DEFAULT 0,
	created_at              INTEGER NOT NULL,
	updated_at              INTEGER NOT NULL,
	last_login_at           INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
	jti           TEXT PRIMARY KEY,
	account_id    TEXT NOT NULL,
	expires_at_ms INTEGER NOT NULL,
	revoked       INTEGER NOT NULL DEFAULT 0,
	created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_account_id ON sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at_ms);
CREATE TABLE IF NOT EXISTS quota_reservations (
	id              TEXT PRIMARY KEY,
	account_id      TEXT NOT NULL,
	reserved_micros INTEGER NOT NULL,
	status          TEXT NOT NULL DEFAULT 'active',
	created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_res_acc_status ON quota_reservations(account_id, status);
CREATE TABLE IF NOT EXISTS channel_bindings (
	account_id       TEXT NOT NULL,
	provider         TEXT NOT NULL,
	external_user_id TEXT NOT NULL,
	display_name     TEXT NOT NULL,
	updated_at       INTEGER NOT NULL,
	PRIMARY KEY (account_id, provider)
);
CREATE TABLE IF NOT EXISTS embed_identities (
	site_id      TEXT NOT NULL,
	subject      TEXT NOT NULL,
	workspace_id TEXT NOT NULL UNIQUE,
	created_at   INTEGER NOT NULL,
	PRIMARY KEY (site_id, subject)
);
`

type SQLiteAccountStore struct {
	db *sql.DB
}

func OpenSQLiteAccountStore(path string) (*SQLiteAccountStore, error) {
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	for _, p := range []string{
		"PRAGMA journal_mode = WAL;",
		"PRAGMA synchronous = NORMAL;",
		"PRAGMA busy_timeout = 5000;",
		"PRAGMA foreign_keys = ON;",
	} {
		if _, err := db.Exec(p); err != nil {
			_ = db.Close()
			return nil, err
		}
	}
	if _, err := db.Exec(sqliteAccountsDDL); err != nil {
		_ = db.Close()
		return nil, err
	}
	return &SQLiteAccountStore{db: db}, nil
}

func (s *SQLiteAccountStore) BackendName() string { return "sqlite" }
func (s *SQLiteAccountStore) Close() error        { return s.db.Close() }

const sqliteAccCols = `id, username, role, enabled, workspace_id, token_limit, token_used, unlimited,
	budget_usd_micros, spent_usd_micros, billing_month, input_tokens_used, output_tokens_used,
	cache_read_tokens_used, cache_write_tokens_used, created_at, updated_at, last_login_at`

func scanSQLiteAccount(row interface{ Scan(...any) error }, nowMs int64) (protocol.AccountView, error) {
	var (
		a                                      protocol.AccountView
		roleStr                                string
		enabled, unlimited                     int64
		tokLim, budMic, lastLog                sql.NullInt64
		tokUsed, spent, inU, outU, crU, cwU    int64
		bMonth                                 string
	)
	if err := row.Scan(
		&a.ID, &a.Username, &roleStr, &enabled, &a.WorkspaceID,
		&tokLim, &tokUsed, &unlimited,
		&budMic, &spent, &bMonth, &inU, &outU, &crU, &cwU,
		&a.CreatedAt, &a.UpdatedAt, &lastLog,
	); err != nil {
		return a, err
	}
	role, _ := protocol.ParseAccountRole(roleStr)
	if role == "" {
		role = protocol.RoleUser
	}
	a.Role = role
	a.Enabled = enabled != 0
	if lastLog.Valid {
		v := lastLog.Int64
		a.LastLoginAt = &v
	}
	var pTokLim, pBud *uint64
	if tokLim.Valid && tokLim.Int64 >= 0 {
		v := uint64(tokLim.Int64)
		pTokLim = &v
	}
	if budMic.Valid && budMic.Int64 >= 0 {
		v := uint64(budMic.Int64)
		pBud = &v
	}
	a.Quota = ComputeQuotaView(
		role, unlimited != 0, pBud, uint64(max(0, spent)), pTokLim, uint64(max(0, tokUsed)),
		bMonth, uint64(max(0, inU)), uint64(max(0, outU)), uint64(max(0, crU)), uint64(max(0, cwU)), nowMs,
	)
	return a, nil
}

func (s *SQLiteAccountStore) SyncPresetOwner(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, error) {
	u, err := ValidateUsername(strings.TrimSpace(username))
	if err != nil {
		return protocol.AccountView{}, err
	}
	if err := ValidatePassword(password); err != nil {
		return protocol.AccountView{}, err
	}
	pwHash, err := HashPassword(password)
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	var existingID string
	err = s.db.QueryRowContext(ctx, `SELECT id FROM accounts WHERE role = 'owner' LIMIT 1`).Scan(&existingID)
	if errors.Is(err, sql.ErrNoRows) {
		id := newAccountID()
		ws := newWorkspaceHex()
		month := BillingMonthForMs(nowMs)
		_, err = s.db.ExecContext(ctx,
			`INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, unlimited, billing_month, created_at, updated_at)
			 VALUES (?, ?, ?, 'owner', 1, ?, 1, ?, ?, ?)`,
			id, u, pwHash, ws, month, nowMs, nowMs,
		)
		if err != nil {
			return protocol.AccountView{}, ErrBackend(err)
		}
		return s.GetAccount(ctx, id, nowMs)
	}
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	_, err = s.db.ExecContext(ctx,
		`UPDATE accounts SET username = ?, password_hash = ?, enabled = 1, unlimited = 1, updated_at = ? WHERE id = ?`,
		u, pwHash, nowMs, existingID,
	)
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	return s.GetAccount(ctx, existingID, nowMs)
}

func (s *SQLiteAccountStore) VerifyCredentials(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, bool, error) {
	var id, pwHash string
	var enabled int64
	err := s.db.QueryRowContext(ctx, `SELECT id, password_hash, enabled FROM accounts WHERE username = ?`, strings.TrimSpace(username)).Scan(&id, &pwHash, &enabled)
	if errors.Is(err, sql.ErrNoRows) {
		DummyVerify(password)
		return protocol.AccountView{}, false, nil
	}
	if err != nil {
		return protocol.AccountView{}, false, ErrBackend(err)
	}
	if enabled == 0 {
		DummyVerify(password)
		return protocol.AccountView{}, false, nil
	}
	if !VerifyPassword(password, pwHash) {
		return protocol.AccountView{}, false, nil
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE accounts SET last_login_at = ?, updated_at = ? WHERE id = ?`, nowMs, nowMs, id)
	acc, err := s.GetAccount(ctx, id, nowMs)
	return acc, err == nil, err
}

func (s *SQLiteAccountStore) CreateAccount(ctx context.Context, req protocol.CreateAccountRequest, nowMs int64) (protocol.AccountView, error) {
	u, err := ValidateUsername(strings.TrimSpace(req.Username))
	if err != nil {
		return protocol.AccountView{}, err
	}
	if err := ValidatePassword(req.Password); err != nil {
		return protocol.AccountView{}, err
	}
	role := protocol.RoleUser
	if req.Role != nil {
		role = *req.Role
	}
	enabled := int64(1)
	if req.Enabled != nil && !*req.Enabled {
		enabled = 0
	}
	ws := newWorkspaceHex()
	if req.WorkspaceID != nil && strings.TrimSpace(*req.WorkspaceID) != "" {
		ws = strings.TrimSpace(*req.WorkspaceID)
		if err := ValidateWorkspaceID(ws); err != nil {
			return protocol.AccountView{}, err
		}
	}
	tokLim, budMic, unlim, err := NormalizeCreateQuota(req, role)
	if err != nil {
		return protocol.AccountView{}, err
	}
	pwHash, err := HashPassword(req.Password)
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	var nullTok, nullBud any
	if tokLim != nil {
		nullTok = int64(*tokLim)
	}
	if budMic != nil {
		nullBud = int64(*budMic)
	}
	id := newAccountID()
	unlimInt := int64(0)
	if unlim {
		unlimInt = 1
	}
	month := BillingMonthForMs(nowMs)
	_, err = s.db.ExecContext(ctx,
		`INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, budget_usd_micros, spent_usd_micros, billing_month, created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)`,
		id, u, pwHash, string(role), enabled, ws, nullTok, unlimInt, nullBud, month, nowMs, nowMs,
	)
	if err != nil {
		el := strings.ToLower(err.Error())
		if strings.Contains(el, "unique") {
			if strings.Contains(el, "workspace_id") {
				return protocol.AccountView{}, ErrDuplicateWorkspace
			}
			return protocol.AccountView{}, ErrDuplicateUsername
		}
		return protocol.AccountView{}, ErrBackend(err)
	}
	return s.GetAccount(ctx, id, nowMs)
}

func (s *SQLiteAccountStore) ListAccounts(ctx context.Context, nowMs int64) ([]protocol.AccountView, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+sqliteAccCols+` FROM accounts ORDER BY created_at ASC`)
	if err != nil {
		return nil, ErrBackend(err)
	}
	defer rows.Close()
	out := []protocol.AccountView{}
	for rows.Next() {
		a, err := scanSQLiteAccount(rows, nowMs)
		if err != nil {
			return nil, ErrBackend(err)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *SQLiteAccountStore) GetAccount(ctx context.Context, id string, nowMs int64) (protocol.AccountView, error) {
	row := s.db.QueryRowContext(ctx, `SELECT `+sqliteAccCols+` FROM accounts WHERE id = ?`, id)
	a, err := scanSQLiteAccount(row, nowMs)
	if errors.Is(err, sql.ErrNoRows) {
		return a, ErrNotFound
	}
	if err != nil {
		return a, ErrBackend(err)
	}
	return a, nil
}

func (s *SQLiteAccountStore) UpdateAccount(ctx context.Context, id string, req protocol.UpdateAccountRequest, nowMs int64) (protocol.AccountView, error) {
	cur, err := s.GetAccount(ctx, id, nowMs)
	if err != nil {
		return cur, err
	}
	role := cur.Role
	if req.Role != nil {
		role = *req.Role
	}
	enabled := int64(0)
	if (req.Enabled != nil && *req.Enabled) || (req.Enabled == nil && cur.Enabled) {
		enabled = 1
	}
	unlim := cur.Quota.Unlimited
	if req.Unlimited != nil {
		unlim = *req.Unlimited
	}
	bud := cur.Quota.BudgetUSDMicros
	if req.BudgetUSD != nil || req.BudgetUSDMicros != nil {
		b, err := ResolveBudgetMicros(req.BudgetUSD, req.BudgetUSDMicros)
		if err != nil {
			return cur, err
		}
		bud = b
		if req.Unlimited == nil {
			unlim = false
		}
	}
	tokLim := cur.Quota.TokenLimit
	if req.TokenLimit != nil {
		tokLim = req.TokenLimit
	}
	if role == protocol.RoleOwner {
		unlim, bud, tokLim = true, nil, nil
	}
	var nullTok, nullBud any
	if !unlim && tokLim != nil {
		nullTok = int64(*tokLim)
	}
	if !unlim && bud != nil {
		nullBud = int64(*bud)
	}
	unlimInt := int64(0)
	if unlim {
		unlimInt = 1
	}
	_, err = s.db.ExecContext(ctx,
		`UPDATE accounts SET role = ?, enabled = ?, unlimited = ?, token_limit = ?, budget_usd_micros = ?, updated_at = ? WHERE id = ?`,
		string(role), enabled, unlimInt, nullTok, nullBud, nowMs, id,
	)
	if err != nil {
		return cur, ErrBackend(err)
	}
	return s.GetAccount(ctx, id, nowMs)
}

func (s *SQLiteAccountStore) ResetPassword(ctx context.Context, id, newPassword string, nowMs int64) error {
	if err := ValidatePassword(newPassword); err != nil {
		return err
	}
	pwHash, err := HashPassword(newPassword)
	if err != nil {
		return ErrBackend(err)
	}
	res, err := s.db.ExecContext(ctx, `UPDATE accounts SET password_hash = ?, updated_at = ? WHERE id = ?`, pwHash, nowMs, id)
	if err != nil {
		return ErrBackend(err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return ErrNotFound
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE sessions SET revoked = 1 WHERE account_id = ?`, id)
	return nil
}

func (s *SQLiteAccountStore) DeleteAccount(ctx context.Context, id string) (bool, error) {
	_, _ = s.db.ExecContext(ctx, `DELETE FROM sessions WHERE account_id = ?`, id)
	_, _ = s.db.ExecContext(ctx, `DELETE FROM channel_bindings WHERE account_id = ?`, id)
	res, err := s.db.ExecContext(ctx, `DELETE FROM accounts WHERE id = ?`, id)
	if err != nil {
		return false, ErrBackend(err)
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}

func (s *SQLiteAccountStore) CreateSession(ctx context.Context, jti, accountID string, expiresAtMs, nowMs int64) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO sessions (jti, account_id, expires_at_ms, revoked, created_at) VALUES (?, ?, ?, 0, ?)`,
		jti, accountID, expiresAtMs, nowMs,
	)
	if err != nil {
		return ErrBackend(err)
	}
	return nil
}

func (s *SQLiteAccountStore) ValidateSession(ctx context.Context, jti string, nowMs int64) (protocol.AccountView, bool, error) {
	var accID string
	var exp, revoked int64
	err := s.db.QueryRowContext(ctx, `SELECT account_id, expires_at_ms, revoked FROM sessions WHERE jti = ?`, jti).Scan(&accID, &exp, &revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.AccountView{}, false, nil
	}
	if err != nil {
		return protocol.AccountView{}, false, ErrBackend(err)
	}
	if revoked != 0 || exp <= nowMs {
		return protocol.AccountView{}, false, nil
	}
	acc, err := s.GetAccount(ctx, accID, nowMs)
	if err != nil || !acc.Enabled {
		return protocol.AccountView{}, false, nil
	}
	return acc, true, nil
}

func (s *SQLiteAccountStore) RevokeSession(ctx context.Context, jti string, _ int64) error {
	_, err := s.db.ExecContext(ctx, `UPDATE sessions SET revoked = 1 WHERE jti = ?`, jti)
	return err
}

func (s *SQLiteAccountStore) PruneExpiredSessions(ctx context.Context, nowMs int64) (int64, error) {
	res, err := s.db.ExecContext(ctx, `DELETE FROM sessions WHERE revoked = 1 OR expires_at_ms <= ?`, nowMs)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

func (s *SQLiteAccountStore) CheckQuota(ctx context.Context, accountID string, nowMs int64) error {
	acc, err := s.GetAccount(ctx, accountID, nowMs)
	if err != nil {
		return err
	}
	if acc.Quota.Unlimited {
		return nil
	}
	if acc.Quota.RemainingUSDMicros != nil && *acc.Quota.RemainingUSDMicros == 0 {
		return ErrQuota(acc.Quota)
	}
	if acc.Quota.TokenRemaining != nil && *acc.Quota.TokenRemaining == 0 {
		return ErrQuota(acc.Quota)
	}
	return nil
}

// ReserveQuota atomically checks budget/token limits and active concurrency
// under BEGIN IMMEDIATE and inserts a reservation row to eliminate TOCTOU races.
func (s *SQLiteAccountStore) ReserveQuota(ctx context.Context, accountID string, estMicros uint64, maxConcurrent int, nowMs int64) (QuotaReservation, error) {
	if maxConcurrent <= 0 {
		maxConcurrent = 4
	}
	curMonth := BillingMonthForMs(nowMs)
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()

	var (
		roleStr                             string
		unlimited                           int64
		tokLim, budMic                      sql.NullInt64
		tokUsed, spent, inU, outU, crU, cwU int64
		storedMonth                         string
	)
	err = conn.QueryRowContext(ctx,
		`SELECT role, unlimited, budget_usd_micros, spent_usd_micros, token_limit, token_used, billing_month, input_tokens_used, output_tokens_used, cache_read_tokens_used, cache_write_tokens_used
		 FROM accounts WHERE id = ?`, accountID,
	).Scan(&roleStr, &unlimited, &budMic, &spent, &tokLim, &tokUsed, &storedMonth, &inU, &outU, &crU, &cwU)
	if errors.Is(err, sql.ErrNoRows) {
		return QuotaReservation{}, ErrNotFound
	}
	if err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	role, _ := protocol.ParseAccountRole(roleStr)
	if role == "" {
		role = protocol.RoleUser
	}
	// Clean stale reservations first
	_, _ = conn.ExecContext(ctx, `UPDATE quota_reservations SET status='expired' WHERE account_id=? AND status='active' AND created_at < ?`, accountID, nowMs-ReservationStaleMs)

	var activeCount int64
	var activeReserved int64
	_ = conn.QueryRowContext(ctx,
		`SELECT COUNT(*), COALESCE(SUM(reserved_micros), 0) FROM quota_reservations WHERE account_id=? AND status='active'`,
		accountID,
	).Scan(&activeCount, &activeReserved)

	if activeCount >= int64(maxConcurrent) {
		return QuotaReservation{}, ErrForbidden("CONCURRENCY_LIMIT", "too many concurrent active turns for this account")
	}

	var pTok, pBud *uint64
	if tokLim.Valid && tokLim.Int64 >= 0 {
		v := uint64(tokLim.Int64)
		pTok = &v
	}
	if budMic.Valid && budMic.Int64 >= 0 {
		v := uint64(budMic.Int64)
		pBud = &v
	}
	rolled := storedMonth != "" && storedMonth != curMonth
	effSpent := uint64(max(0, spent))
	effTokUsed := uint64(max(0, tokUsed))
	if rolled {
		effSpent = 0
		if pBud != nil {
			effTokUsed = 0
		}
	}
	qView := ComputeQuotaView(role, unlimited != 0, pBud, effSpent, pTok, effTokUsed, storedMonth, uint64(max(0, inU)), uint64(max(0, outU)), uint64(max(0, crU)), uint64(max(0, cwU)), nowMs)
	if !qView.Unlimited {
		if pBud != nil {
			if effSpent+uint64(max(0, activeReserved))+estMicros > *pBud {
				return QuotaReservation{}, ErrQuota(qView)
			}
		}
		if pTok != nil && effTokUsed >= *pTok {
			return QuotaReservation{}, ErrQuota(qView)
		}
	}
	resID := "qres_" + shortHex(6)
	if _, err := conn.ExecContext(ctx,
		`INSERT INTO quota_reservations (id, account_id, reserved_micros, status, created_at) VALUES (?, ?, ?, 'active', ?)`,
		resID, accountID, int64(estMicros), nowMs,
	); err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	committed = true
	return QuotaReservation{ID: resID, AccountID: accountID, ReservedMicros: estMicros}, nil
}

// SettleQuota atomically settles a reservation and records actual 4-bucket usage.
func (s *SQLiteAccountStore) SettleQuota(ctx context.Context, resID, accountID string, inTok, outTok, crTok, cwTok, actualMicros uint64, nowMs int64) (protocol.AccountQuotaView, error) {
	curMonth := BillingMonthForMs(nowMs)
	billed := inTok + outTok + cwTok
	conn, err := s.db.Conn(ctx)
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	defer conn.Close()
	if _, err := conn.ExecContext(ctx, `BEGIN IMMEDIATE`); err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(ctx, `ROLLBACK`)
		}
	}()
	if resID != "" {
		_, _ = conn.ExecContext(ctx, `UPDATE quota_reservations SET status='settled' WHERE id=? AND status='active'`, resID)
	}
	if inTok > 0 || outTok > 0 || crTok > 0 || cwTok > 0 || actualMicros > 0 {
		var tokUsed, spent, inU, outU, crU, cwU int64
		var storedMonth string
		var bud sql.NullInt64
		err = conn.QueryRowContext(ctx,
			`SELECT token_used, spent_usd_micros, billing_month, input_tokens_used, output_tokens_used, cache_read_tokens_used, cache_write_tokens_used, budget_usd_micros
			 FROM accounts WHERE id = ?`, accountID,
		).Scan(&tokUsed, &spent, &storedMonth, &inU, &outU, &crU, &cwU, &bud)
		if errors.Is(err, sql.ErrNoRows) {
			return protocol.AccountQuotaView{}, ErrNotFound
		}
		if err != nil {
			return protocol.AccountQuotaView{}, ErrBackend(err)
		}
		if storedMonth != "" && storedMonth != curMonth {
			spent, inU, outU, crU, cwU = 0, 0, 0, 0, 0
			if bud.Valid {
				tokUsed = 0
			}
		}
		if _, err := conn.ExecContext(ctx,
			`UPDATE accounts SET token_used=?, spent_usd_micros=?, billing_month=?,
			 input_tokens_used=?, output_tokens_used=?, cache_read_tokens_used=?, cache_write_tokens_used=?, updated_at=?
			 WHERE id=?`,
			uint64(max(0, tokUsed))+billed,
			uint64(max(0, spent))+actualMicros,
			curMonth,
			uint64(max(0, inU))+inTok,
			uint64(max(0, outU))+outTok,
			uint64(max(0, crU))+crTok,
			uint64(max(0, cwU))+cwTok,
			nowMs, accountID,
		); err != nil {
			return protocol.AccountQuotaView{}, ErrBackend(err)
		}
	}
	if _, err := conn.ExecContext(ctx, `COMMIT`); err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	committed = true
	// Query updated account on the pinned conn (avoids deadlock under MaxOpenConns=1)
	acc, err := scanSQLiteAccount(conn.QueryRowContext(ctx, `SELECT `+sqliteAccCols+` FROM accounts WHERE id = ?`, accountID), nowMs)
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	return acc.Quota, nil
}

func (s *SQLiteAccountStore) RecordUsageCost(ctx context.Context, accountID string, inTok, outTok, crTok, cwTok, costMicros uint64, nowMs int64) (protocol.AccountQuotaView, error) {
	curMonth := BillingMonthForMs(nowMs)
	billed := inTok + outTok + cwTok
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	defer func() { _ = tx.Rollback() }()
	var tokUsed, spent, inU, outU, crU, cwU int64
	var storedMonth string
	var bud sql.NullInt64
	err = tx.QueryRowContext(ctx,
		`SELECT token_used, spent_usd_micros, billing_month, input_tokens_used, output_tokens_used, cache_read_tokens_used, cache_write_tokens_used, budget_usd_micros
		 FROM accounts WHERE id = ?`, accountID,
	).Scan(&tokUsed, &spent, &storedMonth, &inU, &outU, &crU, &cwU, &bud)
	if errors.Is(err, sql.ErrNoRows) {
		return protocol.AccountQuotaView{}, ErrNotFound
	}
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	rolled := storedMonth != "" && storedMonth != curMonth
	if rolled {
		spent, inU, outU, crU, cwU = 0, 0, 0, 0, 0
		if bud.Valid {
			tokUsed = 0
		}
	}
	_, err = tx.ExecContext(ctx,
		`UPDATE accounts SET token_used=?, spent_usd_micros=?, billing_month=?,
		 input_tokens_used=?, output_tokens_used=?, cache_read_tokens_used=?, cache_write_tokens_used=?, updated_at=?
		 WHERE id=?`,
		uint64(max(0, tokUsed))+billed,
		uint64(max(0, spent))+costMicros,
		curMonth,
		uint64(max(0, inU))+inTok,
		uint64(max(0, outU))+outTok,
		uint64(max(0, crU))+crTok,
		uint64(max(0, cwU))+cwTok,
		nowMs, accountID,
	)
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	if err := tx.Commit(); err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	acc, err := s.GetAccount(ctx, accountID, nowMs)
	if err != nil {
		return protocol.AccountQuotaView{}, err
	}
	return acc.Quota, nil
}

func (s *SQLiteAccountStore) UpsertChannelBinding(ctx context.Context, b ChannelBinding) error {
	_, err := s.db.ExecContext(ctx,
		`INSERT INTO channel_bindings (account_id, provider, external_user_id, display_name, updated_at)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(account_id, provider) DO UPDATE SET external_user_id=excluded.external_user_id, display_name=excluded.display_name, updated_at=excluded.updated_at`,
		b.AccountID, b.Provider, b.ExternalUserID, b.DisplayName, b.UpdatedAt,
	)
	return err
}

func (s *SQLiteAccountStore) GetChannelBinding(ctx context.Context, accountID, provider string) (*ChannelBinding, error) {
	var b ChannelBinding
	err := s.db.QueryRowContext(ctx,
		`SELECT account_id, provider, external_user_id, display_name, updated_at FROM channel_bindings WHERE account_id = ? AND provider = ?`,
		accountID, provider,
	).Scan(&b.AccountID, &b.Provider, &b.ExternalUserID, &b.DisplayName, &b.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

func (s *SQLiteAccountStore) DeleteChannelBinding(ctx context.Context, accountID, provider string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM channel_bindings WHERE account_id = ? AND provider = ?`, accountID, provider)
	return err
}

func (s *SQLiteAccountStore) ResolveOrCreateEmbedWorkspace(ctx context.Context, siteID, subject string, nowMs int64) (string, error) {
	var ws string
	err := s.db.QueryRowContext(ctx, `SELECT workspace_id FROM embed_identities WHERE site_id = ? AND subject = ?`, siteID, subject).Scan(&ws)
	if err == nil {
		return ws, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	ws = newWorkspaceHex()
	_, err = s.db.ExecContext(ctx,
		`INSERT OR IGNORE INTO embed_identities (site_id, subject, workspace_id, created_at) VALUES (?, ?, ?, ?)`,
		siteID, subject, ws, nowMs,
	)
	if err != nil {
		return "", err
	}
	err = s.db.QueryRowContext(ctx, `SELECT workspace_id FROM embed_identities WHERE site_id = ? AND subject = ?`, siteID, subject).Scan(&ws)
	return ws, err
}
