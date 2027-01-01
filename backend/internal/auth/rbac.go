package auth

import (
	"fmt"

	"github.com/wuonhai/oka/internal/protocol"
)

func AuthorizeListAccounts(actor protocol.AccountRole, all []protocol.AccountView) ([]protocol.AccountView, error) {
	switch actor {
	case protocol.RoleOwner:
		return all, nil
	case protocol.RoleAdmin:
		out := make([]protocol.AccountView, 0, len(all))
		for _, a := range all {
			if a.Role == protocol.RoleUser {
				out = append(out, a)
			}
		}
		return out, nil
	default:
		return nil, ErrForbidden("FORBIDDEN", "account management requires owner or admin role")
	}
}

func AuthorizeCreateAccount(actor, target protocol.AccountRole) error {
	switch actor {
	case protocol.RoleOwner:
		if target == protocol.RoleOwner {
			return ErrForbidden("FORBIDDEN", "cannot create additional owner accounts")
		}
		return nil
	case protocol.RoleAdmin:
		if target != protocol.RoleUser {
			return ErrForbidden("FORBIDDEN", "admin can only create general user accounts")
		}
		return nil
	default:
		return ErrForbidden("FORBIDDEN", "account creation requires owner or admin role")
	}
}

func AuthorizeMutateAccount(actor protocol.AccountRole, actorID string, target protocol.AccountView, newRole *protocol.AccountRole) error {
	if target.ID == actorID && newRole != nil && *newRole != target.Role {
		return ErrForbidden("FORBIDDEN", "cannot change own role")
	}
	if target.Role == protocol.RoleOwner {
		return ErrForbidden("FORBIDDEN", "cannot modify preset owner account")
	}
	switch actor {
	case protocol.RoleOwner:
		if newRole != nil && *newRole == protocol.RoleOwner {
			return ErrForbidden("FORBIDDEN", "cannot promote account to owner")
		}
		return nil
	case protocol.RoleAdmin:
		if target.Role != protocol.RoleUser {
			return ErrForbidden("FORBIDDEN", "admin can only manage general user accounts")
		}
		if newRole != nil && *newRole != protocol.RoleUser {
			return ErrForbidden("FORBIDDEN", "admin cannot promote users to admin or owner")
		}
		return nil
	default:
		return ErrForbidden("FORBIDDEN", "insufficient permissions")
	}
}

func ResolveBudgetMicros(budgetUSD *float64, budgetMicros *uint64) (*uint64, error) {
	if budgetMicros != nil {
		if *budgetMicros > 1_000_000_000_000 {
			return nil, ErrValidation("budgetUsdMicros exceeds maximum $1,000,000")
		}
		v := *budgetMicros
		return &v, nil
	}
	if budgetUSD != nil {
		if *budgetUSD < 0 || *budgetUSD > 1_000_000 {
			return nil, ErrValidation("budgetUsd must be between 0 and 1,000,000")
		}
		v := uint64(*budgetUSD*1_000_000 + 0.5)
		return &v, nil
	}
	return nil, nil
}

func NormalizeCreateQuota(req protocol.CreateAccountRequest, role protocol.AccountRole) (tokenLimit, budgetMicros *uint64, unlimited bool, err error) {
	if role == protocol.RoleOwner {
		return nil, nil, true, nil
	}
	if req.Unlimited != nil && *req.Unlimited {
		return nil, nil, true, nil
	}
	b, err := ResolveBudgetMicros(req.BudgetUSD, req.BudgetUSDMicros)
	if err != nil {
		return nil, nil, false, err
	}
	if b != nil {
		return req.TokenLimit, b, false, nil
	}
	if req.TokenLimit != nil {
		return req.TokenLimit, nil, false, nil
	}
	def := DefaultMonthlyBudgetUSDMicros
	return nil, &def, false, nil
}

func ValidateUsername(u string) (string, error) {
	if len(u) < 2 || len(u) > 64 {
		return "", ErrValidation("username must be 2..64 characters")
	}
	for _, r := range u {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.'
		if !ok {
			return "", ErrValidation(fmt.Sprintf("invalid character in username: %q", r))
		}
	}
	return u, nil
}

func ValidatePassword(pw string) error {
	if len(pw) < 6 || len(pw) > 256 {
		return ErrValidation("password must be 6..256 characters")
	}
	return nil
}

func ValidateWorkspaceID(ws string) error {
	if len(ws) < 4 || len(ws) > 64 {
		return ErrValidation("workspaceId must be 4..64 characters")
	}
	for _, r := range ws {
		ok := (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-'
		if !ok {
			return ErrValidation(fmt.Sprintf("invalid character in workspaceId: %q", r))
		}
	}
	return nil
}
