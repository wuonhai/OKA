package channels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math/big"
	"regexp"
	"strings"

	lark "github.com/larksuite/oapi-sdk-go/v3"
	"github.com/larksuite/oapi-sdk-go/v3/event/dispatcher"
	larkim "github.com/larksuite/oapi-sdk-go/v3/service/im/v1"
	larkws "github.com/larksuite/oapi-sdk-go/v3/ws"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

type feishuRuntime struct {
	appID  string
	domain string
	client *lark.Client
	cancel context.CancelFunc
}

var bindCodeRe = regexp.MustCompile(`(?i)/bind\s+(OKA-[A-Z0-9]{6})`)
var mentionTagRe = regexp.MustCompile(`@_user_\d+\s*`)

func generateBindCode() string {
	const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	var sb strings.Builder
	sb.WriteString("OKA-")
	for i := 0; i < 6; i++ {
		n, _ := rand.Int(rand.Reader, big.NewInt(int64(len(alphabet))))
		sb.WriteByte(alphabet[n.Int64()])
	}
	return sb.String()
}

func feishuBaseAndApplink(domain, appID string) (apiBase, applink string) {
	if strings.EqualFold(domain, "lark") {
		return lark.LarkBaseUrl, fmt.Sprintf("https://applink.larksuite.com/client/bot/open?appId=%s", appID)
	}
	return lark.FeishuBaseUrl, fmt.Sprintf("https://applink.feishu.cn/client/bot/open?appId=%s", appID)
}

func (g *Gateway) EnsureFeishuWS(appID, appSecret, domain string) error {
	appID = strings.TrimSpace(appID)
	appSecret = strings.TrimSpace(appSecret)
	if appID == "" || appSecret == "" {
		return fmt.Errorf("飞书 live 模式需要先配置 App ID 与 App Secret")
	}
	if !strings.EqualFold(domain, "lark") {
		domain = "feishu"
	} else {
		domain = "lark"
	}
	key := appID + ":" + domain

	g.mu.Lock()
	if existing, ok := g.feishuClients[key]; ok && existing != nil && existing.cancel != nil {
		g.mu.Unlock()
		return nil
	}
	apiBase, _ := feishuBaseAndApplink(domain, appID)
	apiClient := lark.NewClient(appID, appSecret, lark.WithOpenBaseUrl(apiBase))
	wsCtx, cancel := context.WithCancel(context.Background())
	g.feishuClients[key] = &feishuRuntime{appID: appID, domain: domain, client: apiClient, cancel: cancel}
	g.mu.Unlock()

	ed := dispatcher.NewEventDispatcher("", "").OnP2MessageReceiveV1(func(ctx context.Context, ev *larkim.P2MessageReceiveV1) error {
		go g.handleFeishuInbound(wsCtx, apiClient, ev)
		return nil
	})
	wsClient := larkws.NewClient(
		appID,
		appSecret,
		larkws.WithEventHandler(ed),
		larkws.WithDomain(apiBase),
	)
	go func() {
		_ = wsClient.Start(wsCtx)
	}()
	return nil
}

func (g *Gateway) startFeishuLiveQR(t *store.Tenant, accountID string) (protocol.ChannelQrStartResponse, error) {
	cfgs := loadChannelConfigs(t)
	rec := cfgs["feishu"]
	var v vault.SQLiteVault
	secretBytes, found, err := v.Get(t.DB, t.Cipher, VaultFeishuAppSecret)
	if err != nil || !found || strings.TrimSpace(rec.AppID) == "" {
		return protocol.ChannelQrStartResponse{}, fmt.Errorf("飞书 live 模式需要先配置 App ID 和 App Secret")
	}
	domain := rec.Domain
	if domain != "lark" {
		domain = "feishu"
	}
	if err := g.EnsureFeishuWS(rec.AppID, string(secretBytes), domain); err != nil {
		return protocol.ChannelQrStartResponse{}, err
	}
	_, applink := feishuBaseAndApplink(domain, rec.AppID)

	raw := make([]byte, 6)
	_, _ = rand.Read(raw)
	sid := "qr_" + hex.EncodeToString(raw)
	code := generateBindCode()
	exp := store.NowMs() + 5*60*1000
	instruction := fmt.Sprintf("请用飞书扫码打开机器人，发送：/bind %s", code)
	if domain == "lark" {
		instruction = fmt.Sprintf("请用 Lark 扫码打开机器人，发送：/bind %s", code)
	}
	s := &qrSession{
		SessionID:       sid,
		Provider:        "feishu",
		WorkspaceID:     t.WorkspaceID,
		AccountID:       accountID,
		Status:          "pending",
		Mode:            "live",
		ExpiresAtMs:     exp,
		BindCode:        code,
		BindInstruction: instruction,
	}
	g.mu.Lock()
	g.sweepExpiredLocked(store.NowMs())
	g.sessions[sid] = s
	g.feishuBindings[strings.ToUpper(code)] = feishuBindEntry{
		Code:        strings.ToUpper(code),
		SessionID:   sid,
		WorkspaceID: t.WorkspaceID,
		AccountID:   accountID,
		ExpiresAtMs: exp,
	}
	g.mu.Unlock()

	img := GenerateQRDataURL(applink)
	var imgPtr *string
	if img != "" {
		imgPtr = &img
	}
	return protocol.ChannelQrStartResponse{
		SessionID:       sid,
		Provider:        "feishu",
		QrPayload:       applink,
		QrImageDataURL:  imgPtr,
		BindCode:        &code,
		BindInstruction: &instruction,
		ExpiresAtMs:     exp,
		Mode:            "live",
	}, nil
}

func (g *Gateway) removeFeishuRoutesForWorkspace(wsID string) {
	g.mu.Lock()
	for openID, rt := range g.feishuRoutes {
		if rt.WorkspaceID == wsID {
			delete(g.feishuRoutes, openID)
		}
	}
	g.mu.Unlock()
}

func (g *Gateway) handleFeishuInbound(ctx context.Context, client *lark.Client, ev *larkim.P2MessageReceiveV1) {
	if ev == nil || ev.Event == nil || ev.Event.Message == nil || ev.Event.Sender == nil || ev.Event.Sender.SenderId == nil {
		return
	}
	if ev.Event.Sender.SenderType != nil && *ev.Event.Sender.SenderType == "bot" {
		return
	}
	openID := ""
	if ev.Event.Sender.SenderId.OpenId != nil {
		openID = strings.TrimSpace(*ev.Event.Sender.SenderId.OpenId)
	}
	if openID == "" {
		return
	}
	if ev.Event.Message.MessageType == nil || *ev.Event.Message.MessageType != "text" || ev.Event.Message.Content == nil {
		return
	}
	var content struct {
		Text string `json:"text"`
	}
	if json.Unmarshal([]byte(*ev.Event.Message.Content), &content) != nil {
		return
	}
	text := strings.TrimSpace(mentionTagRe.ReplaceAllString(content.Text, ""))
	if text == "" {
		return
	}

	// 1. Handle /bind OKA-XXXXXX
	if m := bindCodeRe.FindStringSubmatch(text); len(m) >= 2 {
		code := strings.ToUpper(m[1])
		g.mu.Lock()
		entry, ok := g.feishuBindings[code]
		if ok && entry.ExpiresAtMs <= store.NowMs() {
			delete(g.feishuBindings, code)
			ok = false
		}
		if ok {
			delete(g.feishuBindings, code)
			g.feishuRoutes[openID] = feishuRoute{WorkspaceID: entry.WorkspaceID, AccountID: entry.AccountID}
			if s, sok := g.sessions[entry.SessionID]; sok {
				s.Status = "confirmed"
				s.DisplayName = "飞书用户 " + shortOpenID(openID)
				s.ExternalID = openID
			}
		}
		g.mu.Unlock()
		if !ok {
			g.sendFeishuText(ctx, client, openID, "绑定码无效或已过期，请在 OKA 设置页重新生成。")
			return
		}
		if tn, rel, aerr := g.acquireTenant(entry.WorkspaceID); aerr == nil {
			disp := "飞书用户 " + shortOpenID(openID)
			g.persistConfirmedBinding(ctx, tn, entry.AccountID, "feishu", disp, openID, "live")
			_, _ = tn.Ring.PublishDurable(tn.DB, "channel.qr_status", map[string]any{
				"sessionId": entry.SessionID, "provider": "feishu", "status": "confirmed",
				"boundDisplayName": disp, "expiresAtMs": entry.ExpiresAtMs,
			})
			rel()
		}
		g.sendFeishuText(ctx, client, openID, "绑定成功！现在可以直接在这里向 OKA 发送消息。")
		return
	}

	// 2. Route bound open_id to isolated OKA workspace & quota
	g.mu.Lock()
	rt, bound := g.feishuRoutes[openID]
	g.mu.Unlock()
	if !bound {
		g.sendFeishuText(ctx, client, openID, "尚未绑定 OKA 账号。请先在 OKA 设置页点击「飞书绑定」获取 /bind 绑定码。")
		return
	}
	if g.WaitInbound == nil {
		return
	}
	tn, rel, err := g.acquireTenant(rt.WorkspaceID)
	if err != nil {
		return
	}
	defer rel()
	g.dispatchWithTwoStageAck(
		ctx,
		tn,
		text,
		nil,
		func() string {
			res, err := g.WaitInbound(ctx, tn, rt.AccountID, "feishu", text)
			reply := res.ReplyText
			if err != nil {
				reply = "处理失败：" + err.Error()
			}
			return reply
		},
		func(msg string) {
			g.sendFeishuText(ctx, client, openID, msg)
		},
	)
}

func (g *Gateway) sendFeishuText(ctx context.Context, client *lark.Client, openID, text string) {
	if client == nil || openID == "" {
		return
	}
	contentBytes, _ := json.Marshal(map[string]string{"text": text})
	req := larkim.NewCreateMessageReqBuilder().
		ReceiveIdType("open_id").
		Body(larkim.NewCreateMessageReqBodyBuilder().
			ReceiveId(openID).
			MsgType("text").
			Content(string(contentBytes)).
			Build()).
		Build()
	_, _ = client.Im.V1.Message.Create(ctx, req)
}

func shortOpenID(id string) string {
	if len(id) <= 8 {
		return id
	}
	return id[len(id)-6:]
}
