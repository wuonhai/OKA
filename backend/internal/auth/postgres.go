package auth

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/wuonhai/oka/internal/protocol"
)

const pgAccountsDDL = `
CREATE TABLE IF NOT EXISTS accounts (
	id                      TEXT PRIMARY KEY,
	username                TEXT NOT NULL UNIQUE,
	password_hash           TEXT NOT NULL,
	role                    TEXT NOT NULL,
	enabled                 BOOLEAN NOT NULL DEFAULT TRUE,
	workspace_id            TEXT NOT NULL UNIQUE,
	token_limit             BIGINT,
	token_used              BIGINT NOT NULL DEFAULT 0,
	unlimited               BOOLEAN NOT NULL DEFAULT FALSE,
	budget_usd_micros       BIGINT,
	spent_usd_micros        BIGINT NOT NULL DEFAULT 0,
	billing_month           TEXT NOT NULL DEFAULT '',
	input_tokens_used       BIGINT NOT NULL DEFAULT 0,
	output_tokens_used      BIGINT NOT NULL DEFAULT 0,
	cache_read_tokens_used  BIGINT NOT NULL DEFAULT 0,
	cache_write_tokens_used BIGINT NOT NULL DEFAULT 0,
	created_at              BIGINT NOT NULL,
	updated_at              BIGINT NOT NULL,
	last_login_at           BIGINT
);
CREATE TABLE IF NOT EXISTS sessions (
	jti           TEXT PRIMARY KEY,
	account_id    TEXT NOT NULL,
	expires_at_ms BIGINT NOT NULL,
	revoked       BOOLEAN NOT NULL DEFAULT FALSE,
	created_at    BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_account_id ON sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at_ms);
CREATE TABLE IF NOT EXISTS quota_reservations (
	id              TEXT PRIMARY KEY,
	account_id      TEXT NOT NULL,
	reserved_micros BIGINT NOT NULL,
	status          TEXT NOT NULL DEFAULT 'active',
	created_at      BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_res_acc_status ON quota_reservations(account_id, status);
CREATE TABLE IF NOT EXISTS channel_bindings (
	account_id       TEXT NOT NULL,
	provider         TEXT NOT NULL,
	external_user_id TEXT NOT NULL,
	display_name     TEXT NOT NULL,
	updated_at       BIGINT NOT NULL,
	PRIMARY KEY (account_id, provider)
);
CREATE TABLE IF NOT EXISTS embed_identities (
	site_id      TEXT NOT NULL,
	subject      TEXT NOT NULL,
	workspace_id TEXT NOT NULL UNIQUE,
	created_at   BIGINT NOT NULL,
	PRIMARY KEY (site_id, subject)
);
`

type PostgresAccountStore struct {
	pool *pgxpool.Pool
}

func OpenPostgresAccountStore(ctx context.Context, url string) (*PostgresAccountStore, error) {
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		return nil, err
	}
	if _, err := pool.Exec(ctx, pgAccountsDDL); err != nil {
		pool.Close()
		return nil, err
	}
	return &PostgresAccountStore{pool: pool}, nil
}

func (s *PostgresAccountStore) BackendName() string { return "postgres" }
func (s *PostgresAccountStore) Close() error        { s.pool.Close(); return nil }

const pgAccCols = `id, username, role, enabled, workspace_id, token_limit, token_used, unlimited,
	budget_usd_micros, spent_usd_micros, billing_month, input_tokens_used, output_tokens_used,
	cache_read_tokens_used, cache_write_tokens_used, created_at, updated_at, last_login_at`

func scanPGAccount(row pgx.Row, nowMs int64) (protocol.AccountView, error) {
	var (
		a                                   protocol.AccountView
		roleStr                             string
		enabled, unlimited                  bool
		tokLim, budMic, lastLog             *int64
		tokUsed, spent, inU, outU, crU, cwU int64
		bMonth                              string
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
	a.Enabled = enabled
	a.LastLoginAt = lastLog
	var pTok, pBud *uint64
	if tokLim != nil && *tokLim >= 0 {
		v := uint64(*tokLim)
		pTok = &v
	}
	if budMic != nil && *budMic >= 0 {
		v := uint64(*budMic)
		pBud = &v
	}
	a.Quota = ComputeQuotaView(
		role, unlimited, pBud, uint64(max(0, spent)), pTok, uint64(max(0, tokUsed)),
		bMonth, uint64(max(0, inU)), uint64(max(0, outU)), uint64(max(0, crU)), uint64(max(0, cwU)), nowMs,
	)
	return a, nil
}

func (s *PostgresAccountStore) SyncPresetOwner(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, error) {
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
	err = s.pool.QueryRow(ctx, `SELECT id FROM accounts WHERE role = 'owner' LIMIT 1`).Scan(&existingID)
	if errors.Is(err, pgx.ErrNoRows) {
		id := newAccountID()
		ws := newWorkspaceHex()
		_, err = s.pool.Exec(ctx,
			`INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, unlimited, billing_month, created_at, updated_at)
			 VALUES ($1,$2,$3,'owner',TRUE,$4,TRUE,$5,$6,$6)`,
			id, u, pwHash, ws, BillingMonthForMs(nowMs), nowMs,
		)
		if err != nil {
			return protocol.AccountView{}, ErrBackend(err)
		}
		return s.GetAccount(ctx, id, nowMs)
	}
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	_, err = s.pool.Exec(ctx, `UPDATE accounts SET username=$1, password_hash=$2, enabled=TRUE, unlimited=TRUE, updated_at=$3 WHERE id=$4`, u, pwHash, nowMs, existingID)
	if err != nil {
		return protocol.AccountView{}, ErrBackend(err)
	}
	return s.GetAccount(ctx, existingID, nowMs)
}

func (s *PostgresAccountStore) VerifyCredentials(ctx context.Context, username, password string, nowMs int64) (protocol.AccountView, bool, error) {
	var id, pwHash string
	var enabled bool
	err := s.pool.QueryRow(ctx, `SELECT id, password_hash, enabled FROM accounts WHERE username = $1`, strings.TrimSpace(username)).Scan(&id, &pwHash, &enabled)
	if errors.Is(err, pgx.ErrNoRows) {
		DummyVerify(password)
		return protocol.AccountView{}, false, nil
	}
	if err != nil {
		return protocol.AccountView{}, false, ErrBackend(err)
	}
	if !enabled {
		DummyVerify(password)
		return protocol.AccountView{}, false, nil
	}
	if !VerifyPassword(password, pwHash) {
		return protocol.AccountView{}, false, nil
	}
	_, _ = s.pool.Exec(ctx, `UPDATE accounts SET last_login_at=$1, updated_at=$1 WHERE id=$2`, nowMs, id)
	acc, err := s.GetAccount(ctx, id, nowMs)
	return acc, err == nil, err
}

func (s *PostgresAccountStore) CreateAccount(ctx context.Context, req protocol.CreateAccountRequest, nowMs int64) (protocol.AccountView, error) {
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
	enabled := true
	if req.Enabled != nil {
		enabled = *req.Enabled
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
	var pTok, pBud *int64
	if tokLim != nil {
		v := int64(*tokLim)
		pTok = &v
	}
	if budMic != nil {
		v := int64(*budMic)
		pBud = &v
	}
	id := newAccountID()
	_, err = s.pool.Exec(ctx,
		`INSERT INTO accounts (id, username, password_hash, role, enabled, workspace_id, token_limit, token_used, unlimited, budget_usd_micros, spent_usd_micros, billing_month, created_at, updated_at)
		 VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8,$9,0,$10,$11,$11)`,
		id, u, pwHash, string(role), enabled, ws, pTok, unlim, pBud, BillingMonthForMs(nowMs), nowMs,
	)
	if err != nil {
		if strings.Contains(err.Error(), "23505") {
			if strings.Contains(strings.ToLower(err.Error()), "workspace_id") {
				return protocol.AccountView{}, ErrDuplicateWorkspace
			}
			return protocol.AccountView{}, ErrDuplicateUsername
		}
		return protocol.AccountView{}, ErrBackend(err)
	}
	return s.GetAccount(ctx, id, nowMs)
}

func (s *PostgresAccountStore) ListAccounts(ctx context.Context, nowMs int64) ([]protocol.AccountView, error) {
	rows, err := s.pool.Query(ctx, `SELECT `+pgAccCols+` FROM accounts ORDER BY created_at ASC`)
	if err != nil {
		return nil, ErrBackend(err)
	}
	defer rows.Close()
	out := []protocol.AccountView{}
	for rows.Next() {
		a, err := scanPGAccount(rows, nowMs)
		if err != nil {
			return nil, ErrBackend(err)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

func (s *PostgresAccountStore) GetAccount(ctx context.Context, id string, nowMs int64) (protocol.AccountView, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+pgAccCols+` FROM accounts WHERE id = $1`, id)
	a, err := scanPGAccount(row, nowMs)
	if errors.Is(err, pgx.ErrNoRows) {
		return a, ErrNotFound
	}
	if err != nil {
		return a, ErrBackend(err)
	}
	return a, nil
}

func (s *PostgresAccountStore) UpdateAccount(ctx context.Context, id string, req protocol.UpdateAccountRequest, nowMs int64) (protocol.AccountView, error) {
	cur, err := s.GetAccount(ctx, id, nowMs)
	if err != nil {
		return cur, err
	}
	role := cur.Role
	if req.Role != nil {
		role = *req.Role
	}
	enabled := cur.Enabled
	if req.Enabled != nil {
		enabled = *req.Enabled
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
	var pTok, pBud *int64
	if !unlim && tokLim != nil {
		v := int64(*tokLim)
		pTok = &v
	}
	if !unlim && bud != nil {
		v := int64(*bud)
		pBud = &v
	}
	_, err = s.pool.Exec(ctx,
		`UPDATE accounts SET role=$1, enabled=$2, unlimited=$3, token_limit=$4, budget_usd_micros=$5, updated_at=$6 WHERE id=$7`,
		string(role), enabled, unlim, pTok, pBud, nowMs, id,
	)
	if err != nil {
		return cur, ErrBackend(err)
	}
	return s.GetAccount(ctx, id, nowMs)
}

func (s *PostgresAccountStore) ResetPassword(ctx context.Context, id, newPassword string, nowMs int64) error {
	if err := ValidatePassword(newPassword); err != nil {
		return err
	}
	pwHash, err := HashPassword(newPassword)
	if err != nil {
		return ErrBackend(err)
	}
	tag, err := s.pool.Exec(ctx, `UPDATE accounts SET password_hash=$1, updated_at=$2 WHERE id=$3`, pwHash, nowMs, id)
	if err != nil {
		return ErrBackend(err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	_, _ = s.pool.Exec(ctx, `UPDATE sessions SET revoked=TRUE WHERE account_id=$1`, id)
	return nil
}

func (s *PostgresAccountStore) DeleteAccount(ctx context.Context, id string) (bool, error) {
	_, _ = s.pool.Exec(ctx, `DELETE FROM sessions WHERE account_id=$1`, id)
	_, _ = s.pool.Exec(ctx, `DELETE FROM channel_bindings WHERE account_id=$1`, id)
	tag, err := s.pool.Exec(ctx, `DELETE FROM accounts WHERE id=$1`, id)
	if err != nil {
		return false, ErrBackend(err)
	}
	return tag.RowsAffected() > 0, nil
}

func (s *PostgresAccountStore) CreateSession(ctx context.Context, jti, accountID string, expiresAtMs, nowMs int64) error {
	_, err := s.pool.Exec(ctx, `INSERT INTO sessions (jti, account_id, expires_at_ms, revoked, created_at) VALUES ($1,$2,$3,FALSE,$4)`, jti, accountID, expiresAtMs, nowMs)
	return err
}

func (s *PostgresAccountStore) ValidateSession(ctx context.Context, jti string, nowMs int64) (protocol.AccountView, bool, error) {
	var accID string
	var exp int64
	var revoked bool
	err := s.pool.QueryRow(ctx, `SELECT account_id, expires_at_ms, revoked FROM sessions WHERE jti=$1`, jti).Scan(&accID, &exp, &revoked)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.AccountView{}, false, nil
	}
	if err != nil {
		return protocol.AccountView{}, false, ErrBackend(err)
	}
	if revoked || exp <= nowMs {
		return protocol.AccountView{}, false, nil
	}
	acc, err := s.GetAccount(ctx, accID, nowMs)
	if err != nil || !acc.Enabled {
		return protocol.AccountView{}, false, nil
	}
	return acc, true, nil
}

func (s *PostgresAccountStore) RevokeSession(ctx context.Context, jti string, _ int64) error {
	_, err := s.pool.Exec(ctx, `UPDATE sessions SET revoked=TRUE WHERE jti=$1`, jti)
	return err
}

func (s *PostgresAccountStore) PruneExpiredSessions(ctx context.Context, nowMs int64) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE revoked=TRUE OR expires_at_ms <= $1`, nowMs)
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), nil
}

func (s *PostgresAccountStore) CheckQuota(ctx context.Context, accountID string, nowMs int64) error {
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

func (s *PostgresAccountStore) ReserveQuota(ctx context.Context, accountID string, estMicros uint64, maxConcurrent int, nowMs int64) (QuotaReservation, error) {
	if maxConcurrent <= 0 {
		maxConcurrent = 4
	}
	curMonth := BillingMonthForMs(nowMs)
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	var (
		roleStr                             string
		unlimited                           bool
		tokLim, budMic                      *int64
		tokUsed, spent, inU, outU, crU, cwU int64
		storedMonth                         string
	)
	err = tx.QueryRow(ctx,
		`SELECT role, unlimited, budget_usd_micros, spent_usd_micros, token_limit, token_used, billing_month, input_tokens_used, output_tokens_used, cache_read_tokens_used, cache_write_tokens_used
		 FROM accounts WHERE id=$1 FOR UPDATE`, accountID,
	).Scan(&roleStr, &unlimited, &budMic, &spent, &tokLim, &tokUsed, &storedMonth, &inU, &outU, &crU, &cwU)
	if errors.Is(err, pgx.ErrNoRows) {
		return QuotaReservation{}, ErrNotFound
	}
	if err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	role, _ := protocol.ParseAccountRole(roleStr)
	if role == "" {
		role = protocol.RoleUser
	}
	_, _ = tx.Exec(ctx, `UPDATE quota_reservations SET status='expired' WHERE account_id=$1 AND status='active' AND created_at < $2`, accountID, nowMs-ReservationStaleMs)
	var activeCount, activeReserved int64
	_ = tx.QueryRow(ctx, `SELECT COUNT(*), COALESCE(SUM(reserved_micros), 0) FROM quota_reservations WHERE account_id=$1 AND status='active'`, accountID).Scan(&activeCount, &activeReserved)
	if activeCount >= int64(maxConcurrent) {
		return QuotaReservation{}, ErrForbidden("CONCURRENCY_LIMIT", "too many concurrent active turns for this account")
	}
	var pTok, pBud *uint64
	if tokLim != nil && *tokLim >= 0 {
		v := uint64(*tokLim)
		pTok = &v
	}
	if budMic != nil && *budMic >= 0 {
		v := uint64(*budMic)
		pBud = &v
	}
	effSpent := uint64(max(0, spent))
	effTokUsed := uint64(max(0, tokUsed))
	if storedMonth != "" && storedMonth != curMonth {
		effSpent = 0
		if pBud != nil {
			effTokUsed = 0
		}
	}
	qView := ComputeQuotaView(role, unlimited, pBud, effSpent, pTok, effTokUsed, storedMonth, uint64(max(0, inU)), uint64(max(0, outU)), uint64(max(0, crU)), uint64(max(0, cwU)), nowMs)
	if !qView.Unlimited {
		if pBud != nil && effSpent+uint64(max(0, activeReserved))+estMicros > *pBud {
			return QuotaReservation{}, ErrQuota(qView)
		}
		if pTok != nil && effTokUsed >= *pTok {
			return QuotaReservation{}, ErrQuota(qView)
		}
	}
	resID := "qres_" + shortHex(6)
	if _, err := tx.Exec(ctx, `INSERT INTO quota_reservations (id, account_id, reserved_micros, status, created_at) VALUES ($1,$2,$3,'active',$4)`, resID, accountID, int64(estMicros), nowMs); err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	if err := tx.Commit(ctx); err != nil {
		return QuotaReservation{}, ErrBackend(err)
	}
	return QuotaReservation{ID: resID, AccountID: accountID, ReservedMicros: estMicros}, nil
}

func (s *PostgresAccountStore) SettleQuota(ctx context.Context, resID, accountID string, inTok, outTok, crTok, cwTok, actualMicros uint64, nowMs int64) (protocol.AccountQuotaView, error) {
	if resID != "" {
		_, _ = s.pool.Exec(ctx, `UPDATE quota_reservations SET status='settled' WHERE id=$1 AND status='active'`, resID)
	}
	if inTok == 0 && outTok == 0 && crTok == 0 && cwTok == 0 && actualMicros == 0 {
		acc, err := s.GetAccount(ctx, accountID, nowMs)
		if err != nil {
			return protocol.AccountQuotaView{}, err
		}
		return acc.Quota, nil
	}
	return s.RecordUsageCost(ctx, accountID, inTok, outTok, crTok, cwTok, actualMicros, nowMs)
}

func (s *PostgresAccountStore) RecordUsageCost(ctx context.Context, accountID string, inTok, outTok, crTok, cwTok, costMicros uint64, nowMs int64) (protocol.AccountQuotaView, error) {
	curMonth := BillingMonthForMs(nowMs)
	billed := int64(inTok + outTok + cwTok)
	row := s.pool.QueryRow(ctx,
		`UPDATE accounts SET
			token_used = CASE WHEN billing_month != '' AND billing_month != $2 AND budget_usd_micros IS NOT NULL THEN $3 ELSE token_used + $3 END,
			spent_usd_micros = CASE WHEN billing_month != '' AND billing_month != $2 THEN $4 ELSE spent_usd_micros + $4 END,
			input_tokens_used = CASE WHEN billing_month != '' AND billing_month != $2 THEN $5 ELSE input_tokens_used + $5 END,
			output_tokens_used = CASE WHEN billing_month != '' AND billing_month != $2 THEN $6 ELSE output_tokens_used + $6 END,
			cache_read_tokens_used = CASE WHEN billing_month != '' AND billing_month != $2 THEN $7 ELSE cache_read_tokens_used + $7 END,
			cache_write_tokens_used = CASE WHEN billing_month != '' AND billing_month != $2 THEN $8 ELSE cache_write_tokens_used + $8 END,
			billing_month = $2,
			updated_at = $9
		 WHERE id = $1
		 RETURNING `+pgAccCols,
		accountID, curMonth, billed, int64(costMicros), int64(inTok), int64(outTok), int64(crTok), int64(cwTok), nowMs,
	)
	acc, err := scanPGAccount(row, nowMs)
	if errors.Is(err, pgx.ErrNoRows) {
		return protocol.AccountQuotaView{}, ErrNotFound
	}
	if err != nil {
		return protocol.AccountQuotaView{}, ErrBackend(err)
	}
	return acc.Quota, nil
}

func (s *PostgresAccountStore) UpsertChannelBinding(ctx context.Context, b ChannelBinding) error {
	_, err := s.pool.Exec(ctx,
		`INSERT INTO channel_bindings (account_id, provider, external_user_id, display_name, updated_at)
		 VALUES ($1,$2,$3,$4,$5)
		 ON CONFLICT(account_id, provider) DO UPDATE SET external_user_id=EXCLUDED.external_user_id, display_name=EXCLUDED.display_name, updated_at=EXCLUDED.updated_at`,
		b.AccountID, b.Provider, b.ExternalUserID, b.DisplayName, b.UpdatedAt,
	)
	return err
}

func (s *PostgresAccountStore) GetChannelBinding(ctx context.Context, accountID, provider string) (*ChannelBinding, error) {
	var b ChannelBinding
	err := s.pool.QueryRow(ctx,
		`SELECT account_id, provider, external_user_id, display_name, updated_at FROM channel_bindings WHERE account_id=$1 AND provider=$2`,
		accountID, provider,
	).Scan(&b.AccountID, &b.Provider, &b.ExternalUserID, &b.DisplayName, &b.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

func (s *PostgresAccountStore) DeleteChannelBinding(ctx context.Context, accountID, provider string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM channel_bindings WHERE account_id=$1 AND provider=$2`, accountID, provider)
	return err
}

func (s *PostgresAccountStore) ResolveOrCreateEmbedWorkspace(ctx context.Context, siteID, subject string, nowMs int64) (string, error) {
	var ws string
	err := s.pool.QueryRow(ctx, `SELECT workspace_id FROM embed_identities WHERE site_id=$1 AND subject=$2`, siteID, subject).Scan(&ws)
	if err == nil {
		return ws, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return "", err
	}
	ws = newWorkspaceHex()
	_, err = s.pool.Exec(ctx, `INSERT INTO embed_identities (site_id, subject, workspace_id, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, siteID, subject, ws, nowMs)
	if err != nil {
		return "", err
	}
	err = s.pool.QueryRow(ctx, `SELECT workspace_id FROM embed_identities WHERE site_id=$1 AND subject=$2`, siteID, subject).Scan(&ws)
	return ws, err
}
