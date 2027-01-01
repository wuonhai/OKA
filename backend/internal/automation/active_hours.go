package automation

import (
	"fmt"
	"strings"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

// ValidateActiveHours verifies Start and End are valid "HH:MM" strings when ah != nil.
func ValidateActiveHours(ah *protocol.ActiveHours) error {
	if ah == nil {
		return nil
	}
	if _, _, err := parseHHMM(ah.Start); err != nil {
		return fmt.Errorf("invalid activeHours.start: %w", err)
	}
	if _, _, err := parseHHMM(ah.End); err != nil {
		return fmt.Errorf("invalid activeHours.end: %w", err)
	}
	return nil
}

// IsWithinActiveHours reports whether now (evaluated in tz) falls inside ah.
// Handles both same-day windows (e.g. 09:00..18:00) and cross-midnight windows
// (e.g. 22:00..06:00). Nil ah or start==end means always active.
func IsWithinActiveHours(ah *protocol.ActiveHours, tz string, now time.Time) bool {
	if ah == nil {
		return true
	}
	sh, sm, err := parseHHMM(strings.TrimSpace(ah.Start))
	if err != nil {
		return true
	}
	eh, em, err := parseHHMM(strings.TrimSpace(ah.End))
	if err != nil {
		return true
	}
	startMin := sh*60 + sm
	endMin := eh*60 + em
	if startMin == endMin {
		return true
	}
	loc := loadLocation(tz)
	local := now.In(loc)
	curMin := local.Hour()*60 + local.Minute()
	if startMin < endMin {
		return curMin >= startMin && curMin < endMin
	}
	// Cross-midnight window (e.g. 22:00 -> 06:00)
	return curMin >= startMin || curMin < endMin
}
