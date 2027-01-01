// Package channels manages unified [web, feishu, wechat] channel views,
// persistent bindings, real ISO-18004 PNG QR codes, per-tenant encrypted config,
// WeChat personal iLink Bot long-polling, Feishu/Lark WebSocket long-connection
// multi-account /bind routing, Feishu Card v2 previews, WeChat short-code
// (#A1..#Z9) approval confirmation, and mock simulation.
package channels

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	qrcode "github.com/skip2/go-qrcode"

	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/vault"
)

const (
	VaultWechatILinkToken = "channel:wechat:ilink_token"
	VaultFeishuAppSecret  = "channel:feishu:app_secret"
	DefaultILinkBaseURL   = "https://ilinkai.weixin.qq.com"
)

type ChannelBindingState struct {
	Connected        bool   `json:"connected"`
	Status           string `json:"status"`
	BoundDisplayName string `json:"boundDisplayName,omitempty"`
	BoundExternalID  string `json:"boundExternalId,omitempty"`
	BoundAtMs        int64  `json:"boundAtMs,omitempty"`
	Mode             string `json:"mode,omitempty"`
}

type ChannelConfigRecord struct {
	Mode         string `json:"mode"`                   // "live" | "mock"
	AppID        string `json:"appId,omitempty"`        // Feishu/Lark
	Domain       string `json:"domain,omitempty"`       // "feishu" | "lark"
	ILinkBaseURL string `json:"ilinkBaseUrl,omitempty"` // WeChat iLink
}

type ChannelConfigView struct {
	Provider     string `json:"provider"`
	Mode         string `json:"mode"`
	AppID        string `json:"appId,omitempty"`
	HasAppSecret bool   `json:"hasAppSecret"`
	Domain       string `json:"domain,omitempty"`
	ILinkBaseURL string `json:"ilinkBaseUrl,omitempty"`
}

type UpdateChannelConfigRequest struct {
	Mode         *string `json:"mode,omitempty"`
	AppID        *string `json:"appId,omitempty"`
	AppSecret    *string `json:"appSecret,omitempty"`
	Domain       *string `json:"domain,omitempty"`
	ILinkBaseURL *string `json:"ilinkBaseUrl,omitempty"`
}

type InboundChatResult struct {
	MessageID string
	TaskID    string
	ReplyText string
}

type InboundStartHandler func(ctx context.Context, t *store.Tenant, accountID, provider, text string) (messageID, taskID string, err error)
type InboundWaitHandler func(ctx context.Context, t *store.Tenant, accountID, provider, text string) (InboundChatResult, error)
type InboundWaitWithAttachmentsHandler func(ctx context.Context, t *store.Tenant, accountID, provider, text string, attachments []protocol.ChatAttachmentRef) (InboundChatResult, error)
type ChannelAckBuilder func(ctx context.Context, t *store.Tenant, text string, attachments []protocol.ChatAttachmentRef) string
type PendingDecisionResolver func(ctx context.Context, t *store.Tenant, replyText string) (label string, handled bool, err error)
type BindPersistHandler func(ctx context.Context, accountID, provider, extID, displayName string)
type TenantOpenerFunc func(wsID string) (*store.Tenant, error)
type TenantAcquirerFunc func(wsID string) (*store.Tenant, func(), error)

const (
	maxQRSessions      = 2048
	maxFeishuBindings  = 1024
	DefaultILinkCDNURL = "https://novac2c.cdn.weixin.qq.com/c2c"
)

type wechatTypingTicket struct {
	Ticket      string
	ExpiresAtMs int64
}

type wechatPeer struct {
	BaseURL      string
	BotToken     string
	ToUserID     string
	ContextToken string
}

type wechatWorker struct {
	id     uint64
	cancel context.CancelFunc
}

type qrSession struct {
	SessionID       string
	Provider        string
	WorkspaceID     string
	AccountID       string
	Status          string
	DisplayName     string
	ExternalID      string
	ErrorMsg        string
	Mode            string
	ExpiresAtMs     int64
	ILinkQRToken    string
	ILinkBaseURL    string
	BindCode        string
	BindInstruction string
}

type feishuBindEntry struct {
	Code        string
	SessionID   string
	WorkspaceID string
	AccountID   string
	ExpiresAtMs int64
}

type feishuRoute struct {
	WorkspaceID string
	AccountID   string
}

type Gateway struct {
	MockEnabled                bool
	HTTPClient                 *http.Client
	ILinkCDNBaseURL            string
	StartInbound               InboundStartHandler
	WaitInbound                InboundWaitHandler
	WaitInboundWithAttachments InboundWaitWithAttachmentsHandler
	BuildChannelAck            ChannelAckBuilder
	ResolvePendingDecision     PendingDecisionResolver
	OnBindPersist              BindPersistHandler
	OpenTenant                 TenantOpenerFunc
	AcquireTenant              TenantAcquirerFunc

	mu             sync.Mutex
	workerSeq      uint64
	sessions       map[string]*qrSession
	wechatWorkers  map[string]wechatWorker       // key: workspaceID
	wechatLastPeer map[string]wechatPeer         // key: workspaceID
	typingTickets  map[string]wechatTypingTicket // key: wsID:userID
	feishuClients  map[string]*feishuRuntime     // key: appID:domain
	feishuBindings map[string]feishuBindEntry    // uppercase bindCode -> entry
	feishuRoutes   map[string]feishuRoute        // openID -> route
}

func (g *Gateway) dispatchWithTwoStageAck(
	ctx context.Context,
	tn *store.Tenant,
	text string,
	attachments []protocol.ChatAttachmentRef,
	runMain func() string,
	send func(msg string),
) {
	var (
		sendMu    sync.Mutex
		finalSent bool
		cancelAck = func() {}
		ackDone   chan struct{}
	)
	if g.BuildChannelAck != nil {
		ackCtx, cfn := context.WithTimeout(ctx, 2500*time.Millisecond)
		cancelAck = cfn
		ackDone = make(chan struct{})
		go func() {
			defer close(ackDone)
			ackText := strings.TrimSpace(g.BuildChannelAck(ackCtx, tn, text, attachments))
			if ackText == "" || ackCtx.Err() != nil {
				return
			}
			sendMu.Lock()
			defer sendMu.Unlock()
			if finalSent || ackCtx.Err() != nil {
				return
			}
			send(ackText)
		}()
	}
	reply := runMain()
	cancelAck()
	sendMu.Lock()
	finalSent = true
	if strings.TrimSpace(reply) != "" {
		send(reply)
	}
	sendMu.Unlock()
	if ackDone != nil {
		<-ackDone
	}
}

func NewGateway(mockEnabled bool) *Gateway {
	return &Gateway{
		MockEnabled:    mockEnabled,
		sessions:       make(map[string]*qrSession),
		wechatWorkers:  make(map[string]wechatWorker),
		wechatLastPeer: make(map[string]wechatPeer),
		typingTickets:  make(map[string]wechatTypingTicket),
		feishuClients:  make(map[string]*feishuRuntime),
		feishuBindings: make(map[string]feishuBindEntry),
		feishuRoutes:   make(map[string]feishuRoute),
	}
}

// ConnectedProviders returns sorted deduplicated IM providers with active runtime state for wsID.
func (g *Gateway) ConnectedProviders(wsID string) []string {
	seen := map[string]bool{}
	g.mu.Lock()
	if _, ok := g.wechatWorkers[wsID]; ok {
		seen["wechat"] = true
	}
	if peer, ok := g.wechatLastPeer[wsID]; ok && peer.ToUserID != "" && peer.BotToken != "" && peer.BaseURL != "" {
		seen["wechat"] = true
	}
	for _, rt := range g.feishuRoutes {
		if rt.WorkspaceID == wsID {
			seen["feishu"] = true
			break
		}
	}
	g.mu.Unlock()
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// ConnectedProvidersForTenant unions live runtime state with persisted connected bindings (excluding "web").
func (g *Gateway) ConnectedProvidersForTenant(t *store.Tenant) []string {
	if t == nil {
		return []string{}
	}
	seen := map[string]bool{}
	for _, p := range g.ConnectedProviders(t.WorkspaceID) {
		seen[p] = true
	}
	for p, b := range loadBindings(t) {
		if p != "web" && b.Connected {
			seen[p] = true
		}
	}
	out := make([]string, 0, len(seen))
	for p := range seen {
		out = append(out, p)
	}
	sort.Strings(out)
	return out
}

// PushToBoundChannels delivers replyText to every active IM binding for wsID,
// deduplicated by (provider, externalID). Returns the number of deliveries attempted.
func (g *Gateway) PushToBoundChannels(wsID, title, replyText string) int {
	replyText = strings.TrimSpace(replyText)
	if replyText == "" {
		return 0
	}
	msg := replyText
	if t := strings.TrimSpace(title); t != "" {
		msg = fmt.Sprintf("【定时任务】%s\n\n%s", t, replyText)
	}
	sent := map[string]bool{}
	delivered := 0

	g.mu.Lock()
	peer, hasWechat := g.wechatLastPeer[wsID]
	var feishuTargets []string
	for openID, rt := range g.feishuRoutes {
		if rt.WorkspaceID == wsID {
			feishuTargets = append(feishuTargets, openID)
		}
	}
	var feishuClient *feishuRuntime
	for _, rt := range g.feishuClients {
		if rt != nil && rt.client != nil {
			feishuClient = rt
			break
		}
	}
	g.mu.Unlock()

	if hasWechat && peer.ToUserID != "" && peer.BotToken != "" && peer.BaseURL != "" {
		key := "wechat:" + peer.ToUserID
		if !sent[key] {
			sent[key] = true
			g.PushWechatText(wsID, msg)
			delivered++
		}
	}

	sort.Strings(feishuTargets)
	if len(feishuTargets) > 0 && feishuClient != nil && feishuClient.client != nil {
		// Prefer workspace's configured Feishu appID:domain when available.
		client := feishuClient.client
		if tn, rel, err := g.acquireTenant(wsID); err == nil {
			rec := loadChannelConfigs(tn)["feishu"]
			rel()
			if rec.AppID != "" {
				domain := rec.Domain
				if domain != "lark" {
					domain = "feishu"
				}
				g.mu.Lock()
				if matched, ok := g.feishuClients[rec.AppID+":"+domain]; ok && matched != nil && matched.client != nil {
					client = matched.client
				}
				g.mu.Unlock()
			}
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		for _, openID := range feishuTargets {
			key := "feishu:" + openID
			if sent[key] {
				continue
			}
			sent[key] = true
			g.sendFeishuText(ctx, client, openID, msg)
			delivered++
		}
	}
	return delivered
}

// SendToChannel actively sends a message (and optional validated workspace file notice)
// to the specified IM provider ("wechat" or "feishu", auto-selecting when empty).
func (g *Gateway) SendToChannel(ctx context.Context, t *store.Tenant, provider, text, filePath string) (string, error) {
	if t == nil {
		return "", fmt.Errorf("tenant is required")
	}
	payload := strings.TrimSpace(text)
	if fp := strings.TrimSpace(filePath); fp != "" {
		notice := "[附件文件: " + filepath.Base(fp) + " (" + fp + ")]"
		if payload != "" {
			payload += "\n\n" + notice
		} else {
			payload = notice
		}
	}
	if payload == "" {
		return "", fmt.Errorf("message text or filePath is required")
	}
	prov := strings.ToLower(strings.TrimSpace(provider))
	connected := g.ConnectedProvidersForTenant(t)
	if prov == "" {
		if len(connected) == 0 {
			return "", fmt.Errorf("当前没有已连接的 IM 渠道")
		}
		prov = connected[0]
	}
	bindings := loadBindings(t)
	b, hasBind := bindings[prov]
	switch prov {
	case "wechat":
		g.mu.Lock()
		peer, hasPeer := g.wechatLastPeer[t.WorkspaceID]
		g.mu.Unlock()
		if hasPeer && peer.ToUserID != "" && peer.BotToken != "" && peer.BaseURL != "" {
			g.PushWechatText(t.WorkspaceID, payload)
			return "已发送至微信渠道", nil
		}
		if hasBind && b.Connected && b.Mode == "mock" {
			return "已发送至微信渠道（模拟模式）", nil
		}
		return "", fmt.Errorf("微信渠道尚未建立可推送会话（请先在微信端发送任意一条消息或完成绑定）")
	case "feishu":
		g.mu.Lock()
		var openID string
		for oid, rt := range g.feishuRoutes {
			if rt.WorkspaceID == t.WorkspaceID {
				openID = oid
				break
			}
		}
		var clientRT *feishuRuntime
		for _, rt := range g.feishuClients {
			if rt != nil && rt.client != nil {
				clientRT = rt
				break
			}
		}
		g.mu.Unlock()
		if openID != "" && clientRT != nil && clientRT.client != nil {
			rec := loadChannelConfigs(t)["feishu"]
			client := clientRT.client
			if rec.AppID != "" {
				domain := rec.Domain
				if domain != "lark" {
					domain = "feishu"
				}
				g.mu.Lock()
				if matched, ok := g.feishuClients[rec.AppID+":"+domain]; ok && matched != nil && matched.client != nil {
					client = matched.client
				}
				g.mu.Unlock()
			}
			sendCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
			defer cancel()
			g.sendFeishuText(sendCtx, client, openID, payload)
			return "已发送至飞书渠道", nil
		}
		if hasBind && b.Connected && b.Mode == "mock" {
			return "已发送至飞书渠道（模拟模式）", nil
		}
		return "", fmt.Errorf("飞书渠道尚未建立可推送会话（请先完成飞书 /bind 绑定）")
	default:
		return "", fmt.Errorf("不支持的 IM 渠道: %s", prov)
	}
}

func (g *Gateway) Shutdown() {
	g.mu.Lock()
	for ws, w := range g.wechatWorkers {
		w.cancel()
		delete(g.wechatWorkers, ws)
	}
	for k, rt := range g.feishuClients {
		if rt != nil && rt.cancel != nil {
			rt.cancel()
		}
		delete(g.feishuClients, k)
	}
	g.mu.Unlock()
}

func (g *Gateway) acquireTenant(wsID string) (*store.Tenant, func(), error) {
	if g.AcquireTenant != nil {
		return g.AcquireTenant(wsID)
	}
	if g.OpenTenant != nil {
		tn, err := g.OpenTenant(wsID)
		return tn, func() {}, err
	}
	return nil, func() {}, fmt.Errorf("tenant opener not configured")
}

func (g *Gateway) sweepExpiredLocked(nowMs int64) {
	for sid, s := range g.sessions {
		if s.ExpiresAtMs <= nowMs {
			delete(g.sessions, sid)
		}
	}
	if len(g.sessions) > maxQRSessions {
		for sid := range g.sessions {
			delete(g.sessions, sid)
			if len(g.sessions) <= maxQRSessions {
				break
			}
		}
	}
	for code, ent := range g.feishuBindings {
		if ent.ExpiresAtMs <= nowMs {
			delete(g.feishuBindings, code)
		}
	}
	if len(g.feishuBindings) > maxFeishuBindings {
		for code := range g.feishuBindings {
			delete(g.feishuBindings, code)
			if len(g.feishuBindings) <= maxFeishuBindings {
				break
			}
		}
	}
	for k, tk := range g.typingTickets {
		if tk.ExpiresAtMs <= nowMs {
			delete(g.typingTickets, k)
		}
	}
}

// RestoreWorkers restores persisted Feishu WS routes and active WeChat iLink
// workers from workspace SQLite databases on server startup.
func (g *Gateway) RestoreWorkers(ctx context.Context, pool *store.Pool) int {
	if pool == nil {
		return 0
	}
	restored := 0
	for _, wsID := range pool.ListWorkspaceIDs() {
		if ctx.Err() != nil {
			break
		}
		tn, rel, err := pool.Acquire(wsID)
		if err != nil {
			continue
		}
		bindings := loadBindings(tn)
		cfgs := loadChannelConfigs(tn)
		accID := tn.GetAccountID()
		var v vault.SQLiteVault
		if b, ok := bindings["wechat"]; ok && b.Connected && b.Mode == "live" {
			if tok, found, err := v.Get(tn.DB, tn.Cipher, VaultWechatILinkToken); err == nil && found && len(tok) > 0 {
				base := strings.TrimRight(strings.TrimSpace(cfgs["wechat"].ILinkBaseURL), "/")
				if base == "" {
					base = DefaultILinkBaseURL
				}
				g.startWechatWorker(wsID, accID, base, string(tok))
				restored++
			}
		}
		if b, ok := bindings["feishu"]; ok && b.Connected && b.Mode == "live" {
			rec := cfgs["feishu"]
			if sec, found, err := v.Get(tn.DB, tn.Cipher, VaultFeishuAppSecret); err == nil && found && strings.TrimSpace(rec.AppID) != "" {
				if g.EnsureFeishuWS(rec.AppID, string(sec), rec.Domain) == nil {
					if b.BoundExternalID != "" {
						g.mu.Lock()
						g.feishuRoutes[b.BoundExternalID] = feishuRoute{WorkspaceID: wsID, AccountID: accID}
						g.mu.Unlock()
					}
					restored++
				}
			}
		}
		rel()
	}
	return restored
}

func strPtr(s string) *string { return &s }

// GenerateQRDataURL encodes payload into a real scannable ISO-18004 PNG data URL.
func GenerateQRDataURL(payload string) string {
	png, err := qrcode.Encode(payload, qrcode.Medium, 256)
	if err != nil {
		return ""
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
}

func loadBindings(t *store.Tenant) map[string]ChannelBindingState {
	out := map[string]ChannelBindingState{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelBindings, &out)
	return out
}

func saveBindings(t *store.Tenant, b map[string]ChannelBindingState) error {
	return store.SetMetaJSON(t.DB, store.MetaChannelBindings, b)
}

func loadChannelConfigs(t *store.Tenant) map[string]ChannelConfigRecord {
	out := map[string]ChannelConfigRecord{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelConfigs, &out)
	return out
}

func saveChannelConfigs(t *store.Tenant, cfg map[string]ChannelConfigRecord) error {
	return store.SetMetaJSON(t.DB, store.MetaChannelConfigs, cfg)
}

func (g *Gateway) EffectiveMode(t *store.Tenant, provider string) string {
	if t != nil {
		cfgs := loadChannelConfigs(t)
		if rec, ok := cfgs[provider]; ok && (rec.Mode == "live" || rec.Mode == "mock") {
			return rec.Mode
		}
	}
	if g.MockEnabled {
		return "mock"
	}
	return "live"
}

func (g *Gateway) GetConfig(t *store.Tenant, provider string) (ChannelConfigView, error) {
	if provider != "feishu" && provider != "wechat" {
		return ChannelConfigView{}, fmt.Errorf("unsupported channel provider %q", provider)
	}
	cfgs := loadChannelConfigs(t)
	rec := cfgs[provider]
	mode := rec.Mode
	if mode != "live" && mode != "mock" {
		if g.MockEnabled {
			mode = "mock"
		} else {
			mode = "live"
		}
	}
	view := ChannelConfigView{
		Provider: provider,
		Mode:     mode,
	}
	if provider == "feishu" {
		view.AppID = rec.AppID
		if rec.Domain == "lark" {
			view.Domain = "lark"
		} else {
			view.Domain = "feishu"
		}
		var v vault.SQLiteVault
		if _, found, err := v.Get(t.DB, t.Cipher, VaultFeishuAppSecret); err == nil && found {
			view.HasAppSecret = true
		}
	} else {
		base := strings.TrimSpace(rec.ILinkBaseURL)
		if base == "" {
			base = DefaultILinkBaseURL
		}
		view.ILinkBaseURL = base
		var v vault.SQLiteVault
		if _, found, err := v.Get(t.DB, t.Cipher, VaultWechatILinkToken); err == nil && found {
			view.HasAppSecret = true
		}
	}
	return view, nil
}

func (g *Gateway) PutConfig(t *store.Tenant, provider string, req UpdateChannelConfigRequest) (ChannelConfigView, error) {
	if provider != "feishu" && provider != "wechat" {
		return ChannelConfigView{}, fmt.Errorf("unsupported channel provider %q", provider)
	}
	cfgs := loadChannelConfigs(t)
	rec := cfgs[provider]
	if req.Mode != nil {
		m := strings.ToLower(strings.TrimSpace(*req.Mode))
		if m != "live" && m != "mock" {
			return ChannelConfigView{}, fmt.Errorf("mode must be 'live' or 'mock'")
		}
		rec.Mode = m
	}
	if provider == "feishu" {
		if req.AppID != nil {
			rec.AppID = strings.TrimSpace(*req.AppID)
		}
		if req.Domain != nil {
			d := strings.ToLower(strings.TrimSpace(*req.Domain))
			if d != "lark" {
				d = "feishu"
			}
			rec.Domain = d
		}
		if rec.Domain == "" {
			rec.Domain = "feishu"
		}
		if req.AppSecret != nil && strings.TrimSpace(*req.AppSecret) != "" {
			var v vault.SQLiteVault
			if err := v.Put(t.DB, t.Cipher, VaultFeishuAppSecret, []byte(strings.TrimSpace(*req.AppSecret)), store.NowMs()); err != nil {
				return ChannelConfigView{}, err
			}
		}
	} else {
		if req.ILinkBaseURL != nil {
			rec.ILinkBaseURL = strings.TrimRight(strings.TrimSpace(*req.ILinkBaseURL), "/")
		}
		if rec.ILinkBaseURL == "" {
			rec.ILinkBaseURL = DefaultILinkBaseURL
		}
	}
	cfgs[provider] = rec
	if err := saveChannelConfigs(t, cfgs); err != nil {
		return ChannelConfigView{}, err
	}
	return g.GetConfig(t, provider)
}

func (g *Gateway) List(t *store.Tenant) []protocol.ChannelView {
	overrides := map[string]bool{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelOverride, &overrides)
	bindings := loadBindings(t)
	en := func(id string, def bool) bool {
		if v, ok := overrides[id]; ok {
			return v
		}
		return def
	}
	buildExternal := func(id, name string, emojiAck bool) protocol.ChannelView {
		b, bound := bindings[id]
		connected := bound && b.Connected
		status := "disconnected"
		if connected {
			if b.Status != "" {
				status = b.Status
			} else {
				status = "online"
			}
		}
		modeStr := g.EffectiveMode(t, id)
		if bound && b.Mode != "" {
			modeStr = b.Mode
		}
		var dispPtr, extPtr *string
		var hbPtr *int64
		if bound {
			if b.BoundDisplayName != "" {
				dispPtr = strPtr(b.BoundDisplayName)
			}
			if b.BoundExternalID != "" {
				extPtr = strPtr(b.BoundExternalID)
			}
			if b.BoundAtMs > 0 {
				ts := b.BoundAtMs
				hbPtr = &ts
			}
		}
		return protocol.ChannelView{
			ID:               id,
			Name:             name,
			Enabled:          en(id, connected),
			Connected:        connected,
			EmojiAckEnabled:  emojiAck,
			Provider:         strPtr(id),
			Status:           strPtr(status),
			BoundDisplayName: dispPtr,
			BoundExternalID:  extPtr,
			LastHeartbeatAt:  hbPtr,
			Mode:             strPtr(modeStr),
		}
	}
	webEn := en("web", true)
	webStatus := "disconnected"
	if webEn {
		webStatus = "connected"
	}
	return []protocol.ChannelView{
		{ID: "web", Name: "Web 聊天", Enabled: webEn, Connected: webEn, EmojiAckEnabled: true, Provider: strPtr("web"), Status: strPtr(webStatus), Mode: strPtr("native")},
		buildExternal("feishu", "飞书", true),
		buildExternal("wechat", "微信", false),
	}
}

func (g *Gateway) Toggle(t *store.Tenant, id string, enabled *bool) ([]protocol.ChannelView, error) {
	if id != "web" && id != "feishu" && id != "wechat" {
		return nil, fmt.Errorf("channel not found")
	}
	overrides := map[string]bool{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelOverride, &overrides)
	cur := id == "web"
	if v, ok := overrides[id]; ok {
		cur = v
	}
	next := !cur
	if enabled != nil {
		next = *enabled
	}
	overrides[id] = next
	if err := store.SetMetaJSON(t.DB, store.MetaChannelOverride, overrides); err != nil {
		return nil, err
	}
	views := g.List(t)
	_, _ = t.Ring.PublishDurable(t.DB, "system.status", map[string]any{"channels": views})
	return views, nil
}

func (g *Gateway) Disconnect(t *store.Tenant, provider string) ([]protocol.ChannelView, error) {
	if provider != "feishu" && provider != "wechat" && provider != "web" {
		return nil, fmt.Errorf("channel not found")
	}
	if provider == "wechat" {
		g.stopWechatWorker(t.WorkspaceID)
		var v vault.SQLiteVault
		_, _ = v.Delete(t.DB, VaultWechatILinkToken)
	}
	if provider == "feishu" {
		g.removeFeishuRoutesForWorkspace(t.WorkspaceID)
	}
	bindings := loadBindings(t)
	delete(bindings, provider)
	if err := saveBindings(t, bindings); err != nil {
		return nil, err
	}
	overrides := map[string]bool{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelOverride, &overrides)
	overrides[provider] = false
	if err := store.SetMetaJSON(t.DB, store.MetaChannelOverride, overrides); err != nil {
		return nil, err
	}
	views := g.List(t)
	_, _ = t.Ring.PublishDurable(t.DB, "system.status", map[string]any{"channels": views})
	return views, nil
}

func (g *Gateway) StartQR(wsID, provider string) protocol.ChannelQrStartResponse {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	sid := "qr_" + hex.EncodeToString(b)
	exp := store.NowMs() + 180_000
	mode := "live"
	if g.MockEnabled {
		mode = "mock"
	}
	payload := fmt.Sprintf("oka://bind/%s/%s", provider, sid)
	imgURL := GenerateQRDataURL(payload)
	s := &qrSession{SessionID: sid, Provider: provider, WorkspaceID: wsID, Status: "pending", Mode: mode, ExpiresAtMs: exp}
	g.mu.Lock()
	g.sweepExpiredLocked(store.NowMs())
	g.sessions[sid] = s
	g.mu.Unlock()
	var imgPtr *string
	if imgURL != "" {
		imgPtr = &imgURL
	}
	return protocol.ChannelQrStartResponse{
		SessionID:      sid,
		Provider:       provider,
		QrPayload:      payload,
		QrImageDataURL: imgPtr,
		ExpiresAtMs:    exp,
		Mode:           mode,
	}
}

func (g *Gateway) StartQRForTenant(ctx context.Context, t *store.Tenant, accountID, provider string) (protocol.ChannelQrStartResponse, error) {
	if provider != "feishu" && provider != "wechat" {
		return protocol.ChannelQrStartResponse{}, fmt.Errorf("unsupported provider %q", provider)
	}
	mode := g.EffectiveMode(t, provider)
	if mode == "mock" {
		resp := g.StartQR(t.WorkspaceID, provider)
		g.mu.Lock()
		if s, ok := g.sessions[resp.SessionID]; ok {
			s.AccountID = accountID
			s.Mode = "mock"
		}
		g.mu.Unlock()
		resp.Mode = "mock"
		return resp, nil
	}
	if provider == "wechat" {
		return g.startWechatILinkQR(ctx, t, accountID)
	}
	return g.startFeishuLiveQR(t, accountID)
}

func (g *Gateway) GetQRStatus(sessionID string) (protocol.ChannelQrStatusResponse, bool) {
	return g.GetQRStatusForTenant(context.Background(), nil, sessionID)
}

func (g *Gateway) GetQRStatusForTenant(ctx context.Context, t *store.Tenant, sessionID string) (protocol.ChannelQrStatusResponse, bool) {
	g.mu.Lock()
	g.sweepExpiredLocked(store.NowMs())
	s, ok := g.sessions[sessionID]
	if !ok {
		g.mu.Unlock()
		return protocol.ChannelQrStatusResponse{}, false
	}
	if t != nil && s.WorkspaceID != t.WorkspaceID {
		g.mu.Unlock()
		return protocol.ChannelQrStatusResponse{}, false
	}
	if s.ExpiresAtMs <= store.NowMs() && s.Status == "pending" {
		s.Status = "expired"
	}
	cp := *s
	g.mu.Unlock()

	if cp.Provider == "wechat" && cp.Mode == "live" && cp.ILinkQRToken != "" && cp.Status != "confirmed" && cp.Status != "expired" {
		updated := g.pollWechatILinkQR(ctx, t, cp.SessionID)
		if updated != nil {
			cp = *updated
		}
	}

	var namePtr, errPtr *string
	if cp.DisplayName != "" {
		n := cp.DisplayName
		namePtr = &n
	}
	if cp.ErrorMsg != "" {
		e := cp.ErrorMsg
		errPtr = &e
	}
	return protocol.ChannelQrStatusResponse{
		SessionID:        cp.SessionID,
		Provider:         cp.Provider,
		Status:           cp.Status,
		BoundDisplayName: namePtr,
		Error:            errPtr,
		ExpiresAtMs:      cp.ExpiresAtMs,
	}, true
}

func (g *Gateway) persistConfirmedBinding(ctx context.Context, t *store.Tenant, accountID, provider, displayName, extID, mode string) []protocol.ChannelView {
	bindings := loadBindings(t)
	bindings[provider] = ChannelBindingState{
		Connected:        true,
		Status:           "online",
		BoundDisplayName: displayName,
		BoundExternalID:  extID,
		BoundAtMs:        store.NowMs(),
		Mode:             mode,
	}
	_ = saveBindings(t, bindings)
	overrides := map[string]bool{}
	_, _ = store.GetMetaJSON(t.DB, store.MetaChannelOverride, &overrides)
	overrides[provider] = true
	_ = store.SetMetaJSON(t.DB, store.MetaChannelOverride, overrides)
	if g.OnBindPersist != nil && accountID != "" {
		g.OnBindPersist(ctx, accountID, provider, extID, displayName)
	}
	views := g.List(t)
	_, _ = t.Ring.PublishDurable(t.DB, "system.status", map[string]any{"channels": views})
	return views
}

type pendingDecisionRow struct {
	DecisionID      string
	Title           string
	Body            string
	Status          string
	ResolutionLabel string
}

func listPendingDecisions(t *store.Tenant) []pendingDecisionRow {
	rows, err := t.DB.Query(`SELECT decision_id, title, body, status, COALESCE(resolution_label, '') FROM decisions WHERE status = 'pending' ORDER BY created_at ASC LIMIT 26`)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []pendingDecisionRow
	for rows.Next() {
		var r pendingDecisionRow
		if rows.Scan(&r.DecisionID, &r.Title, &r.Body, &r.Status, &r.ResolutionLabel) == nil {
			out = append(out, r)
		}
	}
	return out
}

func loadDecisionByID(t *store.Tenant, id string) (pendingDecisionRow, bool) {
	var r pendingDecisionRow
	err := t.DB.QueryRow(`SELECT decision_id, title, body, status, COALESCE(resolution_label, '') FROM decisions WHERE decision_id = ?`, id).
		Scan(&r.DecisionID, &r.Title, &r.Body, &r.Status, &r.ResolutionLabel)
	return r, err == nil
}

func resolveDecisionDB(t *store.Tenant, id, label string) bool {
	res, err := t.DB.Exec(`UPDATE decisions SET status = 'resolved', resolution_label = ? WHERE decision_id = ?`, label, id)
	if err != nil {
		return false
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return false
	}
	var oj string
	var d protocol.DecisionCard
	var k, st string
	var ac int
	if err := t.DB.QueryRow(`SELECT decision_id, task_id, thread_id, kind, status, title, body, allow_custom_input, options_json, resolution_label, created_at FROM decisions WHERE decision_id = ?`, id).
		Scan(&d.DecisionID, &d.TaskID, &d.ThreadID, &k, &st, &d.Title, &d.Body, &ac, &oj, &d.ResolutionLabel, &d.CreatedAt); err == nil {
		d.Kind = protocol.DecisionKind(k)
		d.Status = protocol.DecisionStatus(st)
		d.AllowCustomInput = ac != 0
		_ = json.Unmarshal([]byte(oj), &d.Options)
		_, _ = t.Ring.PublishDurable(t.DB, "decision.resolved", map[string]any{"decision": d})
	}
	return true
}

func wechatShortCode(idx int) string {
	letters := "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	letter := letters[(idx/9)%len(letters)]
	digit := (idx % 9) + 1
	return fmt.Sprintf("#%c%d", letter, digit)
}

func buildPendingCodes(t *store.Tenant) []map[string]any {
	decs := listPendingDecisions(t)
	codes := make([]map[string]any, 0, len(decs))
	for i, d := range decs {
		codes = append(codes, map[string]any{
			"code":       wechatShortCode(i),
			"decisionId": d.DecisionID,
			"title":      d.Title,
			"prompt":     d.Body,
		})
	}
	return codes
}

func buildFeishuCard(decisionID, title, body string, resolved bool, label string) map[string]any {
	cardJSON := map[string]any{
		"schema": "2.0",
		"header": map[string]any{
			"title": map[string]any{"tag": "plain_text", "content": title},
		},
		"body": map[string]any{
			"elements": []map[string]any{
				{"tag": "markdown", "content": body},
				{
					"tag": "column_set",
					"columns": []map[string]any{
						{"tag": "column", "elements": []map[string]any{{"tag": "button", "text": map[string]any{"tag": "plain_text", "content": "同意执行"}, "type": "primary", "value": map[string]any{"decision_id": decisionID, "option_id": "approve"}}}},
						{"tag": "column", "elements": []map[string]any{{"tag": "button", "text": map[string]any{"tag": "plain_text", "content": "拒绝"}, "type": "danger", "value": map[string]any{"decision_id": decisionID, "option_id": "reject"}}}},
					},
				},
			},
		},
	}
	return map[string]any{
		"decision_id":      decisionID,
		"card_json":        cardJSON,
		"resolved":         resolved,
		"resolution_label": label,
	}
}

func (g *Gateway) SimulateMock(t *store.Tenant, provider string, req protocol.ChannelMockSimulateRequest) (map[string]any, error) {
	if !g.MockEnabled && g.EffectiveMode(t, provider) != "mock" {
		return nil, fmt.Errorf("channel mock disabled")
	}
	action := strings.TrimSpace(req.Action)
	sid := ""
	if req.SessionID != nil {
		sid = strings.TrimSpace(*req.SessionID)
	}

	switch action {
	case "scan":
		if sid == "" {
			return nil, fmt.Errorf("sessionId required for scan")
		}
		g.mu.Lock()
		s, ok := g.sessions[sid]
		if !ok || (t != nil && s.WorkspaceID != t.WorkspaceID) {
			g.mu.Unlock()
			return nil, fmt.Errorf("QR session not found")
		}
		s.Status = "scanned"
		if req.DisplayName != nil && strings.TrimSpace(*req.DisplayName) != "" {
			s.DisplayName = strings.TrimSpace(*req.DisplayName)
		}
		payload := map[string]any{
			"sessionId": s.SessionID, "provider": s.Provider, "status": "scanned",
			"boundDisplayName": s.DisplayName, "expiresAtMs": s.ExpiresAtMs,
		}
		g.mu.Unlock()
		_, _ = t.Ring.PublishDurable(t.DB, "channel.qr_status", payload)
		return map[string]any{"ok": true, "status": "scanned", "sessionId": sid}, nil

	case "confirm":
		if sid == "" {
			return nil, fmt.Errorf("sessionId required for confirm")
		}
		displayName := provider + "_mock_user"
		if req.DisplayName != nil && strings.TrimSpace(*req.DisplayName) != "" {
			displayName = strings.TrimSpace(*req.DisplayName)
		}
		extID := "mock_" + provider + "_" + sid
		if req.ExternalUserID != nil && strings.TrimSpace(*req.ExternalUserID) != "" {
			extID = strings.TrimSpace(*req.ExternalUserID)
		}
		g.mu.Lock()
		s, ok := g.sessions[sid]
		if !ok || (t != nil && s.WorkspaceID != t.WorkspaceID) {
			g.mu.Unlock()
			return nil, fmt.Errorf("QR session not found")
		}
		if req.DisplayName == nil && s.DisplayName != "" {
			displayName = s.DisplayName
		}
		s.Status = "confirmed"
		s.DisplayName = displayName
		s.ExternalID = extID
		accID := s.AccountID
		if accID == "" {
			accID = t.GetAccountID()
		}
		qrPayload := map[string]any{
			"sessionId": s.SessionID, "provider": s.Provider, "status": "confirmed",
			"boundDisplayName": displayName, "expiresAtMs": s.ExpiresAtMs,
		}
		g.mu.Unlock()

		views := g.persistConfirmedBinding(context.Background(), t, accID, provider, displayName, extID, "mock")
		_, _ = t.Ring.PublishDurable(t.DB, "channel.qr_status", qrPayload)
		return map[string]any{"ok": true, "status": "confirmed", "channels": views}, nil

	case "simulate_inbound_chat":
		bindings := loadBindings(t)
		b, ok := bindings[provider]
		if !ok || !b.Connected {
			return nil, fmt.Errorf("channel %s is not connected", provider)
		}
		text := ""
		if req.Text != nil {
			text = strings.TrimSpace(*req.Text)
		}
		if text == "" {
			return nil, fmt.Errorf("text required for simulate_inbound_chat")
		}
		if g.StartInbound == nil {
			return nil, fmt.Errorf("inbound chat handler not configured")
		}
		msgID, taskID, err := g.StartInbound(context.Background(), t, t.GetAccountID(), provider, text)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"ok":        true,
			"messageId": msgID,
			"taskId":    taskID,
			"channel":   provider,
		}, nil

	case "get_feishu_card":
		decID := "mock_dec_preview"
		title := "审批确认（飞书卡片 2.0 预览）"
		body := "是否批准执行本次敏感操作？"
		resolved := false
		label := ""
		if req.DecisionID != nil && strings.TrimSpace(*req.DecisionID) != "" {
			decID = strings.TrimSpace(*req.DecisionID)
			if d, ok := loadDecisionByID(t, decID); ok {
				title = d.Title
				body = d.Body
				resolved = d.Status == "resolved"
				label = d.ResolutionLabel
			}
		}
		return map[string]any{"ok": true, "card": buildFeishuCard(decID, title, body, resolved, label)}, nil

	case "feishu_card_click":
		decID := "mock_dec_preview"
		title := "审批确认（飞书卡片 2.0）"
		body := "已完成卡片审批操作。"
		label := "同意执行"
		if req.OptionID != nil && strings.Contains(strings.ToLower(*req.OptionID), "reject") {
			label = "拒绝"
		}
		if req.DecisionID != nil && strings.TrimSpace(*req.DecisionID) != "" {
			decID = strings.TrimSpace(*req.DecisionID)
			if d, ok := loadDecisionByID(t, decID); ok {
				title = d.Title
				body = d.Body
				resolveDecisionDB(t, decID, label)
			}
		}
		return map[string]any{"ok": true, "card": buildFeishuCard(decID, title, body, true, label)}, nil

	case "list_wechat_codes":
		return map[string]any{"ok": true, "pendingCodes": buildPendingCodes(t)}, nil

	case "wechat_text_reply":
		raw := ""
		if req.Text != nil {
			raw = strings.TrimSpace(*req.Text)
		}
		codes := buildPendingCodes(t)
		upper := strings.ToUpper(raw)
		targetIdx := -1
		if strings.HasPrefix(upper, "#") {
			fields := strings.Fields(upper)
			codeTok := fields[0]
			for i, c := range codes {
				if c["code"] == codeTok {
					targetIdx = i
					break
				}
			}
		} else if len(codes) == 1 {
			targetIdx = 0
		}
		isApprove := strings.Contains(raw, "同意") || strings.Contains(strings.ToLower(raw), "approve") || strings.Contains(strings.ToLower(raw), "yes")
		isReject := strings.Contains(raw, "拒绝") || strings.Contains(strings.ToLower(raw), "reject") || strings.Contains(strings.ToLower(raw), "no")
		if targetIdx >= 0 && (isApprove || isReject) {
			lbl := "同意"
			if isReject {
				lbl = "拒绝"
			}
			did := codes[targetIdx]["decisionId"].(string)
			resolveDecisionDB(t, did, lbl)
			updated := buildPendingCodes(t)
			return map[string]any{
				"ok":           true,
				"reply":        fmt.Sprintf("已处理 %s：%s", codes[targetIdx]["code"], lbl),
				"status":       "resolved",
				"pendingCodes": updated,
			}, nil
		}
		if len(codes) > 1 && !strings.HasPrefix(upper, "#") {
			hints := make([]string, 0, len(codes))
			for _, c := range codes {
				hints = append(hints, c["code"].(string))
			}
			return map[string]any{
				"ok":           true,
				"reply":        fmt.Sprintf("当前有多个待审批项，请携带短码回复（例如 %s 同意）：%s", hints[0], strings.Join(hints, " / ")),
				"status":       "disambiguation_required",
				"pendingCodes": codes,
			}, nil
		}
		return map[string]any{
			"ok":           true,
			"reply":        "已收到消息：" + raw,
			"status":       "ignored",
			"pendingCodes": codes,
		}, nil

	default:
		if sid != "" {
			g.mu.Lock()
			if s, ok := g.sessions[sid]; ok && (t == nil || s.WorkspaceID == t.WorkspaceID) {
				s.Status = "confirmed"
				if req.DisplayName != nil && *req.DisplayName != "" {
					s.DisplayName = *req.DisplayName
				}
			}
			g.mu.Unlock()
		}
		return map[string]any{"ok": true, "provider": provider, "action": action, "channels": g.List(t)}, nil
	}
}
