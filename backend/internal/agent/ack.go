package agent

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/wuonhai/oka/internal/llm"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
)

// ChannelAckTimeout bounds the lightweight pre-reply acknowledgment call.
const ChannelAckTimeout = 2500 * time.Millisecond

var shortGreetingWords = map[string]bool{
	"你好": true, "您好": true, "hi": true, "hello": true, "hey": true,
	"在吗": true, "在不在": true, "哈喽": true, "嗨": true,
	"嗯": true, "嗯嗯": true, "好": true, "好的": true, "行": true,
	"谢谢": true, "多谢": true, "ok": true, "okay": true, "收到": true,
	"早": true, "早安": true, "晚安": true,
}

func isShortGreeting(text string) bool {
	s := strings.TrimSpace(strings.ToLower(text))
	s = strings.Trim(s, " \t\r\n。.!！,，~～?？、；;:：")
	if s == "" {
		return true
	}
	if utf8.RuneCountInString(s) > 4 {
		return false
	}
	return shortGreetingWords[s]
}

func isImageAttachment(att protocol.ChatAttachmentRef) bool {
	ml := strings.ToLower(strings.TrimSpace(att.Mime))
	if strings.HasPrefix(ml, "image/") {
		return true
	}
	nl := strings.ToLower(strings.TrimSpace(att.Name))
	for _, ext := range []string{".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".heic"} {
		if strings.HasSuffix(nl, ext) {
			return true
		}
	}
	return false
}

// FallbackChannelAck produces a deterministic, context-aware Chinese acknowledgment
// when the micro LLM ack times out, fails, or no real model is configured.
func FallbackChannelAck(_ string, attachments []protocol.ChatAttachmentRef) string {
	for _, att := range attachments {
		if !isImageAttachment(att) {
			name := strings.TrimSpace(att.Name)
			if name == "" {
				name = "文件"
			}
			return fmt.Sprintf("收到你发来的《%s》了，我先仔细看看内容，马上回复你～", name)
		}
	}
	if len(attachments) > 0 {
		return "收到你的图片了，我先看一下内容，稍等片刻～"
	}
	return "收到，我这就帮你查一下并整理，马上回复～"
}

func cleanAckText(raw string) string {
	for _, ln := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		s := strings.TrimSpace(ln)
		if s == "" {
			continue
		}
		s = strings.Trim(s, "\"'`“”‘’「」")
		s = strings.TrimSpace(s)
		if s == "" {
			continue
		}
		if utf8.RuneCountInString(s) > 60 {
			return ""
		}
		return s
	}
	return ""
}

// GenerateChannelAck generates a short natural Chinese first-stage acknowledgment
// for remote channels (WeChat / Feishu) without writing anything to turn_entries
// or mutating KV-Cache prefixes.
func (e *Engine) GenerateChannelAck(ctx context.Context, t *store.Tenant, text string, attachments []protocol.ChatAttachmentRef) string {
	if len(attachments) == 0 && isShortGreeting(text) {
		return ""
	}
	if t == nil {
		return FallbackChannelAck(text, attachments)
	}
	modelState := t.SnapshotModelState()
	routing := modelState.Routing.Normalized()
	execRef := routing.EffectiveExecutor()
	prov, apiKey := resolveProvider(modelState, execRef.ProviderID, e.AllowFaux)
	if prov.ID == "" || e.LLM == nil || strings.EqualFold(prov.API, "faux") || strings.EqualFold(prov.ID, "faux") {
		return FallbackChannelAck(text, attachments)
	}
	modelID := execRef.ModelID
	if modelID == "" && len(prov.Models) > 0 {
		modelID = prov.Models[0].ID
	}
	if modelID == "" {
		return FallbackChannelAck(text, attachments)
	}

	asstName := strings.TrimSpace(t.GetProfile().AssistantName)
	if asstName == "" {
		asstName = "oka"
	}
	sysPrompt := fmt.Sprintf(
		"你是 %s。用户在聊天软件发来消息（可能带文档或图片）。请只用一句简短、自然、口语化的中文即刻回应（12到28字），告诉对方你已收到并正在查看/处理（例如收到文档说「收到你的《xxx》了，我先打开看看内容，马上给你整理～」，查资料说「好嘞，我这就去帮你查一下，稍等～」）。只输出这一句话，绝对不要直接回答正文、不要列点、不要解释。",
		asstName,
	)
	var userParts []string
	if len(attachments) > 0 {
		names := make([]string, 0, len(attachments))
		for _, a := range attachments {
			n := strings.TrimSpace(a.Name)
			if n == "" {
				n = "附件"
			}
			names = append(names, n)
		}
		userParts = append(userParts, "附件："+strings.Join(names, "、"))
	}
	tr := strings.TrimSpace(text)
	if r := []rune(tr); len(r) > 180 {
		tr = string(r[:180])
	}
	if tr != "" {
		userParts = append(userParts, "消息："+tr)
	}
	userPrompt := strings.Join(userParts, "\n")

	ackCtx, cancel := context.WithTimeout(ctx, ChannelAckTimeout)
	defer cancel()
	resp, err := e.LLM.StreamChat(ackCtx, llm.StreamRequest{
		Provider:      prov,
		APIKey:        apiKey,
		ModelID:       modelID,
		Messages:      []llm.ChatTurnMessage{{Role: "system", Content: sysPrompt}, {Role: "user", Content: userPrompt}},
		Tools:         nil,
		ThinkingLevel: protocol.ThinkingOff,
		WebSearch:     protocol.WebSearchOff,
		MaxTokens:     48,
	})
	if err != nil {
		return FallbackChannelAck(text, attachments)
	}
	if cleaned := cleanAckText(resp.Text); cleaned != "" {
		return cleaned
	}
	return FallbackChannelAck(text, attachments)
}
