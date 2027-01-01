package agent

import (
	"strings"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/protocol"
)

func hasDecisionOption(options []protocol.DecisionOption, targetID string) bool {
	if len(options) == 0 {
		return true
	}
	for _, opt := range options {
		if opt.ID == targetID {
			return true
		}
	}
	return false
}

func normalizeApprovalText(text string) string {
	s := strings.TrimSpace(strings.ToLower(text))
	return strings.Trim(s, " \t\r\n。.!！,，~？?、；;:：")
}

func stripRecommendedSuffix(label string) string {
	s := strings.TrimSpace(strings.ToLower(label))
	s = strings.ReplaceAll(s, "（推荐）", "")
	s = strings.ReplaceAll(s, "(推荐)", "")
	return normalizeApprovalText(s)
}

// ParseApprovalReply parses numeric ("1"/"2"/"3"), option-label, and natural
// Chinese/English approval replies against a DecisionCard's options.
func ParseApprovalReply(text string, options []protocol.DecisionOption) (optionID string, matched bool) {
	cleaned := normalizeApprovalText(text)
	if cleaned == "" {
		return "", false
	}

	// 1. Numeric choice ("1" -> options[0], "2" -> options[1], "3" -> options[2], ...)
	if len(cleaned) == 1 && cleaned[0] >= '1' && cleaned[0] <= '9' {
		idx := int(cleaned[0] - '1')
		if idx < len(options) && options[idx].ID != "" {
			return options[idx].ID, true
		}
	}

	// 2. Direct option label match (ignoring "(推荐)" / "（推荐）" suffix)
	for _, opt := range options {
		if opt.ID != "" && stripRecommendedSuffix(opt.Label) == cleaned {
			return opt.ID, true
		}
	}

	// 3. Reject phrases
	switch cleaned {
	case "拒绝", "不同意", "不允许", "取消", "不要", "算了", "不用", "否", "no", "reject", "deny", "cancel":
		if hasDecisionOption(options, "reject") {
			return "reject", true
		}
	}

	// 4. Session-allow natural phrases (length <= 24 runes, no negation)
	if utf8.RuneCountInString(cleaned) <= 24 {
		negated := false
		for _, neg := range []string{"不", "别", "拒绝", "取消", "no", "deny", "reject"} {
			if strings.Contains(cleaned, neg) {
				negated = true
				break
			}
		}
		if !negated {
			for _, kw := range []string{
				"本次对话", "本会话", "本对话", "这次对话", "当前对话", "当前会话", "本次会话",
				"以后都允许", "总是允许", "一直允许", "全部允许", "都允许", "approve_session",
			} {
				if strings.Contains(cleaned, kw) {
					if hasDecisionOption(options, "approve_session") {
						return "approve_session", true
					}
					if hasDecisionOption(options, "approve") {
						return "approve", true
					}
				}
			}
		}
	}

	// 5. Single-allow exact phrases
	switch cleaned {
	case "同意", "允许", "确认", "可以", "好", "好的", "行", "ok", "yes", "approve",
		"仅本次", "仅本次允许", "本次允许", "这次允许", "允许一次":
		if hasDecisionOption(options, "approve") {
			return "approve", true
		}
	}

	return "", false
}
