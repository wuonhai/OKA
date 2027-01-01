package channels

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/docs"
	"github.com/wuonhai/oka/internal/protocol"
	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
	"github.com/wuonhai/oka/internal/vault"
)

const ilinkUserAgent = "curl/8.4.0"

var (
	ilinkClientsMu     sync.Mutex
	ilinkClientsByDur  = map[time.Duration]*http.Client{}
	ilinkTLS12ByDur    = map[time.Duration]*http.Client{}
)

func newSafeILinkTransport(tls12, disableKeepAlive bool) *http.Transport {
	dialer := &net.Dialer{Timeout: 8 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:                 nil,
		ForceAttemptHTTP2:     false,
		TLSNextProto:          make(map[string]func(string, *tls.Conn) http.RoundTripper),
		DisableCompression:    true,
		DisableKeepAlives:     disableKeepAlive,
		TLSHandshakeTimeout:   10 * time.Second,
		IdleConnTimeout:       30 * time.Second,
		MaxIdleConnsPerHost:   4,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			if ip := net.ParseIP(host); ip != nil {
				if tools.IsBlockedIP(ip) {
					return nil, fmt.Errorf("SSRF blocked private IP %q", host)
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil || len(ips) == 0 {
				return nil, fmt.Errorf("DNS lookup failed for %q: %v", host, err)
			}
			for _, a := range ips {
				if tools.IsBlockedIP(a.IP) {
					return nil, fmt.Errorf("SSRF blocked resolved private IP %s for %q", a.IP.String(), host)
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	if tls12 {
		tr.TLSClientConfig = &tls.Config{
			MinVersion: tls.VersionTLS12,
			MaxVersion: tls.VersionTLS12,
		}
	}
	return tr
}

func safeILinkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 3 {
		return errors.New("SSRF guard: too many redirects")
	}
	return tools.ValidatePublicURL(req.URL.String())
}

// ilinkHTTPClient builds a dedicated SSRF-safe HTTP/1.1 client compatible with
// Tencent WeChat iLink gateways (disabling HTTP/2 ALPN and implicit gzip).
func ilinkHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	ilinkClientsMu.Lock()
	defer ilinkClientsMu.Unlock()
	if c, ok := ilinkClientsByDur[timeout]; ok {
		return c
	}
	c := &http.Client{
		Timeout:       timeout,
		Transport:     newSafeILinkTransport(false, false),
		CheckRedirect: safeILinkRedirect,
	}
	ilinkClientsByDur[timeout] = c
	return c
}

func ilinkTLS12FallbackClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	ilinkClientsMu.Lock()
	defer ilinkClientsMu.Unlock()
	if c, ok := ilinkTLS12ByDur[timeout]; ok {
		return c
	}
	c := &http.Client{
		Timeout:       timeout,
		Transport:     newSafeILinkTransport(true, true),
		CheckRedirect: safeILinkRedirect,
	}
	ilinkTLS12ByDur[timeout] = c
	return c
}

func isTransientEOF(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	return strings.Contains(err.Error(), "EOF")
}

func (g *Gateway) doILinkRequest(timeout time.Duration, build func() (*http.Request, error)) (*http.Response, error) {
	primary := g.HTTPClient
	usingCustom := primary != nil
	if primary == nil {
		primary = ilinkHTTPClient(timeout)
	}
	applyDefaults := func(req *http.Request) {
		if req.Header.Get("User-Agent") == "" {
			req.Header.Set("User-Agent", ilinkUserAgent)
		}
		if req.Header.Get("Accept") == "" {
			req.Header.Set("Accept", "*/*")
		}
		if req.Header.Get("iLink-App-ClientVersion") == "" {
			req.Header.Set("iLink-App-ClientVersion", "1")
		}
	}

	req, err := build()
	if err != nil {
		return nil, err
	}
	applyDefaults(req)
	resp, err := primary.Do(req)
	if err == nil || !isTransientEOF(err) {
		return resp, err
	}

	// Retry once on transient EOF with fresh non-keep-alive HTTP/1.1 + TLS 1.2 fallback
	req2, err2 := build()
	if err2 != nil {
		return nil, err
	}
	applyDefaults(req2)
	req2.Close = true
	retryClient := primary
	if !usingCustom {
		retryClient = ilinkTLS12FallbackClient(timeout)
	}
	return retryClient.Do(req2)
}

func (g *Gateway) wechatBaseURL(t *store.Tenant) string {
	if t != nil {
		cfgs := loadChannelConfigs(t)
		if rec, ok := cfgs["wechat"]; ok && strings.TrimSpace(rec.ILinkBaseURL) != "" {
			return strings.TrimRight(strings.TrimSpace(rec.ILinkBaseURL), "/")
		}
	}
	return DefaultILinkBaseURL
}

func randomWechatUIN() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	v := binary.LittleEndian.Uint32(b[:])
	return base64.StdEncoding.EncodeToString([]byte(strconv.FormatUint(uint64(v), 10)))
}

func (g *Gateway) startWechatILinkQR(ctx context.Context, t *store.Tenant, accountID string) (protocol.ChannelQrStartResponse, error) {
	baseURL := g.wechatBaseURL(t)
	if g.HTTPClient == nil {
		if err := tools.ValidatePublicURL(baseURL); err != nil {
			return protocol.ChannelQrStartResponse{}, fmt.Errorf("微信 iLink URL 被安全策略拦截 (%s): %w", baseURL, err)
		}
	}
	endpoint := baseURL + "/ilink/bot/get_bot_qrcode?bot_type=3"
	resp, err := g.doILinkRequest(15*time.Second, func() (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	})
	if err != nil {
		return protocol.ChannelQrStartResponse{}, fmt.Errorf("微信 iLink 上游不可达 (%s): %w", baseURL, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return protocol.ChannelQrStartResponse{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return protocol.ChannelQrStartResponse{}, fmt.Errorf("微信 iLink 获取二维码失败: HTTP %d", resp.StatusCode)
	}
	var parsed struct {
		QRCode           string `json:"qrcode"`
		QRCodeImgContent string `json:"qrcode_img_content"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || strings.TrimSpace(parsed.QRCode) == "" {
		return protocol.ChannelQrStartResponse{}, fmt.Errorf("微信 iLink 返回格式异常: %s", strings.TrimSpace(string(body)))
	}
	qrText := strings.TrimSpace(parsed.QRCodeImgContent)
	if qrText == "" {
		qrText = strings.TrimSpace(parsed.QRCode)
	}
	raw := make([]byte, 6)
	_, _ = rand.Read(raw)
	sid := "qr_" + hex.EncodeToString(raw)
	exp := store.NowMs() + 180_000
	s := &qrSession{
		SessionID:    sid,
		Provider:     "wechat",
		WorkspaceID:  t.WorkspaceID,
		AccountID:    accountID,
		Status:       "pending",
		Mode:         "live",
		ExpiresAtMs:  exp,
		ILinkQRToken: strings.TrimSpace(parsed.QRCode),
		ILinkBaseURL: baseURL,
	}
	g.mu.Lock()
	g.sweepExpiredLocked(store.NowMs())
	g.sessions[sid] = s
	g.mu.Unlock()
	img := GenerateQRDataURL(qrText)
	var imgPtr *string
	if img != "" {
		imgPtr = &img
	}
	return protocol.ChannelQrStartResponse{
		SessionID:      sid,
		Provider:       "wechat",
		QrPayload:      qrText,
		QrImageDataURL: imgPtr,
		ExpiresAtMs:    exp,
		Mode:           "live",
	}, nil
}

func (g *Gateway) pollWechatILinkQR(ctx context.Context, t *store.Tenant, sessionID string) *qrSession {
	g.mu.Lock()
	s, ok := g.sessions[sessionID]
	if !ok || (t != nil && s.WorkspaceID != t.WorkspaceID) {
		g.mu.Unlock()
		return nil
	}
	baseURL := s.ILinkBaseURL
	token := s.ILinkQRToken
	g.mu.Unlock()

	endpoint := baseURL + "/ilink/bot/get_qrcode_status?qrcode=" + url.QueryEscape(token)
	resp, err := g.doILinkRequest(15*time.Second, func() (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	})
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil || resp.StatusCode >= 400 {
		return nil
	}
	var parsed struct {
		Status      string `json:"status"`
		BotToken    string `json:"bot_token"`
		ILinkBotID  string `json:"ilink_bot_id"`
		ILinkUserID string `json:"ilink_user_id"`
		BaseURL     string `json:"baseurl"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil
	}
	mapped := ""
	switch strings.ToLower(strings.TrimSpace(parsed.Status)) {
	case "wait", "pending":
		mapped = "pending"
	case "scaned", "scanned":
		mapped = "scanned"
	case "expired":
		mapped = "expired"
	case "confirmed":
		mapped = "confirmed"
	default:
		return nil
	}

	g.mu.Lock()
	s, ok = g.sessions[sessionID]
	if !ok {
		g.mu.Unlock()
		return nil
	}
	s.Status = mapped
	if parsed.ILinkUserID != "" {
		s.DisplayName = parsed.ILinkUserID
	}
	if parsed.ILinkBotID != "" {
		s.ExternalID = parsed.ILinkBotID
	}
	cp := *s
	g.mu.Unlock()

	if mapped == "confirmed" && t != nil {
		if strings.TrimSpace(parsed.BotToken) != "" {
			var v vault.SQLiteVault
			_ = v.Put(t.DB, t.Cipher, VaultWechatILinkToken, []byte(strings.TrimSpace(parsed.BotToken)), store.NowMs())
		}
		disp := cp.DisplayName
		if disp == "" {
			disp = "wechat_user"
		}
		extID := cp.ExternalID
		if extID == "" {
			extID = "ilink_" + sessionID
		}
		workerBase := strings.TrimRight(strings.TrimSpace(parsed.BaseURL), "/")
		validAssignedBase := false
		if workerBase == "" {
			workerBase = baseURL
		} else if g.HTTPClient == nil {
			if err := tools.ValidatePublicURL(workerBase); err != nil {
				log.Printf("[wechat-ilink] rejected assigned baseurl=%q: %v", workerBase, err)
				workerBase = baseURL
			} else {
				validAssignedBase = true
			}
		} else {
			validAssignedBase = true
		}
		if validAssignedBase {
			cfgs := loadChannelConfigs(t)
			rec := cfgs["wechat"]
			if rec.ILinkBaseURL != workerBase {
				rec.ILinkBaseURL = workerBase
				cfgs["wechat"] = rec
				_ = saveChannelConfigs(t, cfgs)
			}
		}
		accID := cp.AccountID
		if accID == "" {
			accID = t.GetAccountID()
		}
		g.persistConfirmedBinding(ctx, t, accID, "wechat", disp, extID, "live")
		_, _ = t.Ring.PublishDurable(t.DB, "channel.qr_status", map[string]any{
			"sessionId": cp.SessionID, "provider": "wechat", "status": "confirmed",
			"boundDisplayName": disp, "expiresAtMs": cp.ExpiresAtMs,
		})
		if strings.TrimSpace(parsed.BotToken) != "" {
			g.startWechatWorker(t.WorkspaceID, accID, workerBase, strings.TrimSpace(parsed.BotToken))
		}
	}
	return &cp
}

func (g *Gateway) stopWechatWorker(wsID string) {
	g.mu.Lock()
	if w, ok := g.wechatWorkers[wsID]; ok {
		w.cancel()
		delete(g.wechatWorkers, wsID)
	}
	g.mu.Unlock()
}

func (g *Gateway) startWechatWorker(wsID, accountID, baseURL, botToken string) {
	if g.HTTPClient == nil {
		if err := tools.ValidatePublicURL(baseURL); err != nil {
			return
		}
	}
	wctx, cancel := context.WithCancel(context.Background())
	g.mu.Lock()
	if prev, ok := g.wechatWorkers[wsID]; ok {
		prev.cancel()
	}
	g.workerSeq++
	myID := g.workerSeq
	g.wechatWorkers[wsID] = wechatWorker{id: myID, cancel: cancel}
	g.mu.Unlock()

	go func() {
		log.Printf("[wechat-ilink] worker started ws=%s base=%s", wsID, baseURL)
		var turnWG sync.WaitGroup
		defer func() {
			cancel()
			turnWG.Wait()
			g.mu.Lock()
			if cur, ok := g.wechatWorkers[wsID]; ok && cur.id == myID {
				delete(g.wechatWorkers, wsID)
			}
			g.mu.Unlock()
		}()
		cursor := ""
		for {
			if wctx.Err() != nil {
				return
			}
			reqPayload, _ := json.Marshal(map[string]any{
				"get_updates_buf": cursor,
				"base_info":       map[string]any{"channel_version": "2.0.0"},
			})
			resp, err := g.doILinkRequest(40*time.Second, func() (*http.Request, error) {
				req, err := http.NewRequestWithContext(wctx, http.MethodPost, baseURL+"/ilink/bot/getupdates", bytes.NewReader(reqPayload))
				if err != nil {
					return nil, err
				}
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("AuthorizationType", "ilink_bot_token")
				req.Header.Set("Authorization", "Bearer "+botToken)
				req.Header.Set("iLink-App-Id", "bot")
				req.Header.Set("X-WECHAT-UIN", randomWechatUIN())
				return req, nil
			})
			if err != nil {
				if wctx.Err() != nil {
					return
				}
				log.Printf("[wechat-ilink] getupdates request error ws=%s: %v", wsID, err)
				select {
				case <-time.After(3 * time.Second):
				case <-wctx.Done():
					return
				}
				continue
			}
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024))
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				log.Printf("[wechat-ilink] getupdates HTTP %d ws=%s", resp.StatusCode, wsID)
				select {
				case <-time.After(3 * time.Second):
				case <-wctx.Done():
					return
				}
				continue
			}
			var upd struct {
				Ret           int    `json:"ret"`
				ErrCode       int    `json:"errcode"`
				ErrMsg        string `json:"errmsg"`
				GetUpdatesBuf string `json:"get_updates_buf"`
				Msgs          []struct {
					MessageType  int                `json:"message_type"`
					FromUserID   string             `json:"from_user_id"`
					ContextToken string             `json:"context_token"`
					ItemList     []ilinkMessageItem `json:"item_list"`
				} `json:"msgs"`
			}
			if json.Unmarshal(body, &upd) != nil {
				log.Printf("[wechat-ilink] getupdates invalid JSON ws=%s bytes=%d", wsID, len(body))
				continue
			}
			if upd.Ret != 0 || upd.ErrCode != 0 {
				if upd.ErrCode == -14 {
					log.Printf("[wechat-ilink] getupdates session expired ws=%s ret=%d errcode=%d errmsg=%q (please re-scan QR to re-bind)", wsID, upd.Ret, upd.ErrCode, upd.ErrMsg)
				} else {
					log.Printf("[wechat-ilink] getupdates error ws=%s ret=%d errcode=%d errmsg=%q", wsID, upd.Ret, upd.ErrCode, upd.ErrMsg)
				}
				select {
				case <-time.After(3 * time.Second):
				case <-wctx.Done():
					return
				}
				continue
			}
			if upd.GetUpdatesBuf != "" {
				cursor = upd.GetUpdatesBuf
			}
			for _, m := range upd.Msgs {
				if m.MessageType == 2 {
					continue
				}
				if g.WaitInbound == nil && g.WaitInboundWithAttachments == nil {
					continue
				}
				if m.FromUserID != "" {
					g.mu.Lock()
					g.wechatLastPeer[wsID] = wechatPeer{
						BaseURL:      baseURL,
						BotToken:     botToken,
						ToUserID:     m.FromUserID,
						ContextToken: m.ContextToken,
					}
					g.mu.Unlock()
				}
				tn, rel, aerr := g.acquireTenant(wsID)
				if aerr != nil {
					log.Printf("[wechat-ilink] acquire tenant failed ws=%s: %v", wsID, aerr)
					continue
				}
				ext := g.extractWechatInboundBody(wctx, tn, m.ItemList)
				log.Printf("[wechat-ilink] inbound ws=%s msg_type=%d item_types=%v voice_stt=%v attachments=%d runes=%d",
					wsID, m.MessageType, ext.ItemTypes, ext.VoiceHasSTT, len(ext.Attachments), utf8.RuneCountInString(ext.Text))

				if ext.VoiceNoSTT {
					rel()
					secs := max(1, (ext.VoicePlaytimeMs+500)/1000)
					log.Printf("[wechat-ilink] inbound voice_no_stt playtime_ms=%d", ext.VoicePlaytimeMs)
					hint := fmt.Sprintf("收到一段 %d 秒语音，但微信暂未返回语音转文字结果，请稍清晰再说一次或直接发文字。", secs)
					g.sendWechatMessage(wctx, baseURL, botToken, m.FromUserID, m.ContextToken, hint)
					continue
				}
				if ext.Text == "" && len(ext.Attachments) == 0 {
					rel()
					continue
				}

				// Handle inline approval replies BEFORE spawning a new turn so waiting turns unblock immediately!
				if g.ResolvePendingDecision != nil && strings.TrimSpace(ext.Text) != "" && len(ext.Attachments) == 0 {
					lbl, handled, rerr := g.ResolvePendingDecision(wctx, tn, ext.Text)
					if handled {
						rel()
						ack := fmt.Sprintf("已确认：%s，正在继续处理。", lbl)
						if rerr != nil {
							ack = "处理确认失败：" + rerr.Error()
						} else if lbl == "已拒绝" {
							ack = "已确认：已拒绝。"
						}
						g.sendWechatMessage(wctx, baseURL, botToken, m.FromUserID, m.ContextToken, ack)
						continue
					}
					// Not matched as approval reply -> fall through reusing acquired tenant tn.
				}

				// Dispatch turn asynchronously so getupdates keeps polling for approval replies!
				turnText := ext.Text
				turnAtts := ext.Attachments
				fromUser := m.FromUserID
				ctxTok := m.ContextToken
				turnTenant := tn
				turnRel := rel
				turnWG.Add(1)
				go func() {
					defer turnWG.Done()
					defer turnRel()
					typingTicket := g.getWechatTypingTicket(wctx, wsID, baseURL, botToken, fromUser, ctxTok)
					if typingTicket != "" {
						g.sendWechatTyping(wctx, baseURL, botToken, fromUser, typingTicket, 1)
						stopTyping := make(chan struct{})
						typingDone := make(chan struct{})
						go func() {
							defer close(typingDone)
							iv := wechatTypingKeepaliveInterval
							if iv <= 0 {
								iv = 25 * time.Second
							}
							tk := time.NewTicker(iv)
							defer tk.Stop()
							for {
								select {
								case <-tk.C:
									g.sendWechatTyping(wctx, baseURL, botToken, fromUser, typingTicket, 1)
								case <-stopTyping:
									return
								case <-wctx.Done():
									return
								}
							}
						}()
						defer func() {
							close(stopTyping)
							<-typingDone
							stopCtx, stopCancel := context.WithTimeout(context.Background(), 3*time.Second)
							defer stopCancel()
							g.sendWechatTyping(stopCtx, baseURL, botToken, fromUser, typingTicket, 2)
						}()
					}
					g.dispatchWithTwoStageAck(
						wctx,
						turnTenant,
						turnText,
						turnAtts,
						func() string {
							var (
								res InboundChatResult
								err error
							)
							if g.WaitInboundWithAttachments != nil {
								res, err = g.WaitInboundWithAttachments(wctx, turnTenant, accountID, "wechat", turnText, turnAtts)
							} else {
								res, err = g.WaitInbound(wctx, turnTenant, accountID, "wechat", turnText)
							}
							reply := res.ReplyText
							if err != nil {
								reply = "处理失败：" + err.Error()
							}
							log.Printf("[wechat-ilink] outbound prepared ws=%s reply_runes=%d err=%v", wsID, utf8.RuneCountInString(reply), err != nil)
							return reply
						},
						func(msg string) {
							g.sendWechatMessage(wctx, baseURL, botToken, fromUser, ctxTok, msg)
						},
					)
				}()
			}
		}
	}()
}

var wechatTypingKeepaliveInterval = 25 * time.Second

// PushWechatText sends a chunked plain-text reply to the most recently active
// WeChat user in wsID (used for delayed completion fallback after long tasks).
func (g *Gateway) PushWechatText(wsID, text string) {
	if strings.TrimSpace(text) == "" {
		return
	}
	g.mu.Lock()
	peer, ok := g.wechatLastPeer[wsID]
	g.mu.Unlock()
	if !ok || peer.ToUserID == "" || peer.BotToken == "" || peer.BaseURL == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	g.sendWechatMessage(ctx, peer.BaseURL, peer.BotToken, peer.ToUserID, peer.ContextToken, text)
}

// NotifyWechatDecision pushes a concise Markdown confirmation card with dynamic
// numbered choices to the most recently active WeChat user in wsID.
func (g *Gateway) NotifyWechatDecision(wsID string, d protocol.DecisionCard) {
	g.mu.Lock()
	peer, ok := g.wechatLastPeer[wsID]
	g.mu.Unlock()
	if !ok || peer.ToUserID == "" || peer.BotToken == "" || peer.BaseURL == "" {
		return
	}
	var sb strings.Builder
	fmt.Fprintf(&sb, "**需要您的确认：%s**\n\n操作：%s\n\n请直接回复数字或文字：", strings.TrimSpace(d.Title), strings.TrimSpace(d.Body))
	for i, opt := range d.Options {
		lbl := strings.TrimSpace(opt.Label)
		if strings.HasSuffix(lbl, "（推荐）") {
			prefix := strings.TrimSuffix(lbl, "（推荐）")
			lbl = "**" + prefix + "**（推荐）"
		} else if strings.HasSuffix(lbl, "(推荐)") {
			prefix := strings.TrimSuffix(lbl, "(推荐)")
			lbl = "**" + strings.TrimSpace(prefix) + "**（推荐）"
		}
		fmt.Fprintf(&sb, "\n%d. %s", i+1, lbl)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	g.sendWechatMessage(ctx, peer.BaseURL, peer.BotToken, peer.ToUserID, peer.ContextToken, sb.String())
}

const (
	wechatTypingTicketTTLMs int64 = 20 * 60 * 60 * 1000
	maxWechatChunkRunes           = 1800
)

type ilinkCDNMedia struct {
	EncryptQueryParam string `json:"encrypt_query_param"`
	AESKey            string `json:"aes_key"`
	EncryptType       int    `json:"encrypt_type"`
}

type ilinkMessageItem struct {
	Type     int `json:"type"` // 1=text, 2=image, 3=voice, 4=file, 5=video
	TextItem *struct {
		Text string `json:"text"`
	} `json:"text_item,omitempty"`
	VoiceItem *struct {
		Media         *ilinkCDNMedia `json:"media,omitempty"`
		EncodeType    int            `json:"encode_type,omitempty"`
		BitsPerSample int            `json:"bits_per_sample,omitempty"`
		SampleRate    int            `json:"sample_rate,omitempty"`
		Playtime      int            `json:"playtime,omitempty"`
		Text          string         `json:"text,omitempty"`
	} `json:"voice_item,omitempty"`
	ImageItem *struct {
		Media   *ilinkCDNMedia `json:"media,omitempty"`
		AESKey  string         `json:"aeskey,omitempty"`
		MidSize int            `json:"mid_size,omitempty"`
	} `json:"image_item,omitempty"`
	FileItem *struct {
		Media    *ilinkCDNMedia `json:"media,omitempty"`
		FileName string         `json:"file_name,omitempty"`
		MD5      string         `json:"md5,omitempty"`
		Len      string         `json:"len,omitempty"`
	} `json:"file_item,omitempty"`
	VideoItem *struct {
		Media      *ilinkCDNMedia `json:"media,omitempty"`
		PlayLength int            `json:"play_length,omitempty"`
		VideoSize  int            `json:"video_size,omitempty"`
	} `json:"video_item,omitempty"`
	RefMsg *struct {
		MessageItem *ilinkMessageItem `json:"message_item,omitempty"`
		Title       string            `json:"title,omitempty"`
	} `json:"ref_msg,omitempty"`
}

type extractedWechatInbound struct {
	Text            string
	Attachments     []protocol.ChatAttachmentRef
	ItemTypes       []int
	VoiceHasSTT     bool
	VoiceNoSTT      bool
	VoicePlaytimeMs int
}

func summarizeRefMsg(ref *struct {
	MessageItem *ilinkMessageItem `json:"message_item,omitempty"`
	Title       string            `json:"title,omitempty"`
}) string {
	if ref == nil {
		return ""
	}
	var parts []string
	if t := strings.TrimSpace(ref.Title); t != "" {
		parts = append(parts, t)
	}
	if mi := ref.MessageItem; mi != nil {
		switch mi.Type {
		case 1:
			if mi.TextItem != nil && strings.TrimSpace(mi.TextItem.Text) != "" {
				parts = append(parts, strings.TrimSpace(mi.TextItem.Text))
			}
		case 3:
			if mi.VoiceItem != nil && strings.TrimSpace(mi.VoiceItem.Text) != "" {
				parts = append(parts, strings.TrimSpace(mi.VoiceItem.Text))
			} else {
				parts = append(parts, "语音消息")
			}
		case 4:
			if mi.FileItem != nil && strings.TrimSpace(mi.FileItem.FileName) != "" {
				parts = append(parts, "文件："+strings.TrimSpace(mi.FileItem.FileName))
			} else {
				parts = append(parts, "文件")
			}
		case 2:
			parts = append(parts, "图片")
		case 5:
			parts = append(parts, "视频")
		}
	}
	joined := strings.Join(parts, " — ")
	r := []rune(joined)
	if len(r) > 200 {
		joined = string(r[:200]) + "…"
	}
	return joined
}

func (g *Gateway) cdnBaseURL() string {
	if strings.TrimSpace(g.ILinkCDNBaseURL) != "" {
		return strings.TrimRight(strings.TrimSpace(g.ILinkCDNBaseURL), "/")
	}
	return DefaultILinkCDNURL
}

func parseILinkAESKey(mediaKey, hexOverride string) ([]byte, error) {
	if h := strings.TrimSpace(hexOverride); h != "" {
		if b, err := hex.DecodeString(h); err == nil && len(b) == aes.BlockSize {
			return b, nil
		}
	}
	mk := strings.TrimSpace(mediaKey)
	if mk == "" {
		return nil, errors.New("missing aes_key")
	}
	if dec, err := base64.StdEncoding.DecodeString(mk); err == nil {
		if len(dec) == aes.BlockSize {
			return dec, nil
		}
		if len(dec) == 32 {
			if hb, herr := hex.DecodeString(string(dec)); herr == nil && len(hb) == aes.BlockSize {
				return hb, nil
			}
		}
	}
	if len(mk) == 32 {
		if hb, err := hex.DecodeString(mk); err == nil && len(hb) == aes.BlockSize {
			return hb, nil
		}
	}
	return nil, fmt.Errorf("unsupported AES-128 key format (len=%d)", len(mk))
}

func pkcs7Unpad(data []byte, blockSize int) ([]byte, error) {
	if len(data) == 0 || len(data)%blockSize != 0 {
		return nil, errors.New("invalid padded ciphertext length")
	}
	padLen := int(data[len(data)-1])
	if padLen < 1 || padLen > blockSize || padLen > len(data) {
		return nil, errors.New("invalid PKCS#7 padding size")
	}
	for i := len(data) - padLen; i < len(data); i++ {
		if data[i] != byte(padLen) {
			return nil, errors.New("invalid PKCS#7 padding byte")
		}
	}
	return data[:len(data)-padLen], nil
}

func decryptAES128ECB(ciphertext, key []byte) ([]byte, error) {
	if len(key) != aes.BlockSize {
		return nil, errors.New("AES-128 key must be 16 bytes")
	}
	if len(ciphertext) == 0 || len(ciphertext)%aes.BlockSize != 0 {
		return nil, errors.New("invalid AES-ECB ciphertext length")
	}
	blk, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	plain := make([]byte, len(ciphertext))
	for off := 0; off < len(ciphertext); off += aes.BlockSize {
		blk.Decrypt(plain[off:off+aes.BlockSize], ciphertext[off:off+aes.BlockSize])
	}
	return pkcs7Unpad(plain, aes.BlockSize)
}

func (g *Gateway) downloadAndDecryptILinkMedia(ctx context.Context, media *ilinkCDNMedia, hexKeyOverride, cdnBase string) ([]byte, error) {
	if media == nil || strings.TrimSpace(media.EncryptQueryParam) == "" {
		return nil, errors.New("missing encrypt_query_param")
	}
	key, err := parseILinkAESKey(media.AESKey, hexKeyOverride)
	if err != nil {
		return nil, err
	}
	dlURL := strings.TrimRight(cdnBase, "/") + "/download?encrypted_query_param=" + url.QueryEscape(strings.TrimSpace(media.EncryptQueryParam))
	if g.HTTPClient == nil {
		if err := tools.ValidatePublicURL(dlURL); err != nil {
			return nil, err
		}
	}
	resp, err := g.doILinkRequest(30*time.Second, func() (*http.Request, error) {
		return http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	})
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("CDN download HTTP %d", resp.StatusCode)
	}
	cipherBytes, err := io.ReadAll(io.LimitReader(resp.Body, docs.MaxUploadBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(cipherBytes)) > docs.MaxUploadBytes {
		return nil, errors.New("media exceeds 64 MiB limit")
	}
	return decryptAES128ECB(cipherBytes, key)
}

func storeWechatUpload(t *store.Tenant, origName string, data []byte) (protocol.ChatAttachmentRef, error) {
	if t == nil {
		return protocol.ChatAttachmentRef{}, errors.New("tenant unavailable")
	}
	if err := os.MkdirAll(t.UploadsDir, 0o755); err != nil {
		return protocol.ChatAttachmentRef{}, err
	}
	safeName := filepath.Base(strings.ReplaceAll(strings.TrimSpace(origName), "\\", "/"))
	if safeName == "" || safeName == "." || safeName == "/" {
		safeName = "wechat_media.bin"
	}
	upID := "up_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	dst := filepath.Join(t.UploadsDir, upID)
	if err := os.WriteFile(dst, data, 0o644); err != nil {
		return protocol.ChatAttachmentRef{}, err
	}
	mType := mime.TypeByExtension(strings.ToLower(filepath.Ext(safeName)))
	if mType == "" {
		mType = http.DetectContentType(data)
	}
	now := store.NowMs()
	if _, err := t.DB.Exec(
		`INSERT INTO uploads (id, name, mime, size, rel_path, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
		upID, safeName, mType, int64(len(data)), upID, now,
	); err != nil {
		_ = os.Remove(dst)
		return protocol.ChatAttachmentRef{}, err
	}
	kind, pmode := docs.ClassifyPreviewMode(safeName, mType)
	artID := "art_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	relPath := filepath.Join("..", "uploads_"+t.WorkspaceID, upID)
	if _, err := t.DB.Exec(
		`INSERT INTO artifacts (id, task_id, task_title, kind, title, rel_path, mime, size, preview_mode, created_at)
		 VALUES (?, 'upload', '微信附件', ?, ?, ?, ?, ?, ?, ?)`,
		artID, string(kind), safeName, relPath, mType, int64(len(data)), string(pmode), now,
	); err == nil {
		art := protocol.Artifact{
			ID: artID, TaskID: "upload", TaskTitle: "微信附件", Kind: kind, Title: safeName,
			RelPath: relPath, Mime: mType, Size: uint64(len(data)), Source: "user",
			PreviewMode: pmode, DownloadURL: fmt.Sprintf("/v1/artifacts/%s/download", artID), CreatedAt: now,
		}
		_, _ = t.Ring.PublishDurable(t.DB, "artifact.published", map[string]any{"artifact": art})
	}
	return protocol.ChatAttachmentRef{
		ID: upID, Name: safeName, Mime: mType, Size: uint64(len(data)),
	}, nil
}

func (g *Gateway) extractWechatInboundBody(ctx context.Context, t *store.Tenant, items []ilinkMessageItem) extractedWechatInbound {
	var (
		out      extractedWechatInbound
		parts    []string
		hasVoice bool
		hasVideo bool
		cdnBase  = g.cdnBaseURL()
	)
	for _, it := range items {
		out.ItemTypes = append(out.ItemTypes, it.Type)
		switch it.Type {
		case 1:
			txt := ""
			if it.TextItem != nil {
				txt = strings.TrimSpace(it.TextItem.Text)
			}
			if ref := summarizeRefMsg(it.RefMsg); ref != "" {
				if txt != "" {
					txt = "[引用: " + ref + "]\n" + txt
				} else {
					txt = "[引用: " + ref + "]"
				}
			}
			if txt != "" {
				parts = append(parts, txt)
			}
		case 3:
			hasVoice = true
			if it.VoiceItem != nil {
				if it.VoiceItem.Playtime > out.VoicePlaytimeMs {
					out.VoicePlaytimeMs = it.VoiceItem.Playtime
				}
				if vt := strings.TrimSpace(it.VoiceItem.Text); vt != "" {
					out.VoiceHasSTT = true
					parts = append(parts, vt)
				}
			}
		case 4:
			if it.FileItem != nil && it.FileItem.Media != nil {
				fname := strings.TrimSpace(it.FileItem.FileName)
				if fname == "" {
					fname = "wechat_file.bin"
				}
				plain, err := g.downloadAndDecryptILinkMedia(ctx, it.FileItem.Media, "", cdnBase)
				if err != nil {
					log.Printf("[wechat-ilink] file download/decrypt failed: %v", err)
					parts = append(parts, fmt.Sprintf("[收到文件: %s，但下载或解密失败]", fname))
					continue
				}
				att, serr := storeWechatUpload(t, fname, plain)
				if serr != nil {
					log.Printf("[wechat-ilink] file persist failed: %v", serr)
					continue
				}
				out.Attachments = append(out.Attachments, att)
			}
		case 2:
			if it.ImageItem != nil && it.ImageItem.Media != nil {
				plain, err := g.downloadAndDecryptILinkMedia(ctx, it.ImageItem.Media, it.ImageItem.AESKey, cdnBase)
				if err != nil {
					log.Printf("[wechat-ilink] image download/decrypt failed: %v", err)
					parts = append(parts, "[收到图片，但下载或解密失败]")
					continue
				}
				ext := ".jpg"
				switch ct := http.DetectContentType(plain); ct {
				case "image/png":
					ext = ".png"
				case "image/webp":
					ext = ".webp"
				case "image/gif":
					ext = ".gif"
				}
				fname := "wechat_image_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6] + ext
				att, serr := storeWechatUpload(t, fname, plain)
				if serr != nil {
					log.Printf("[wechat-ilink] image persist failed: %v", serr)
					continue
				}
				out.Attachments = append(out.Attachments, att)
			}
		case 5:
			hasVideo = true
			parts = append(parts, "[收到视频]")
		default:
			if it.TextItem != nil && strings.TrimSpace(it.TextItem.Text) != "" {
				parts = append(parts, strings.TrimSpace(it.TextItem.Text))
			}
		}
	}

	out.Text = strings.TrimSpace(strings.Join(parts, "\n"))
	if out.Text == "" && len(out.Attachments) > 0 {
		first := out.Attachments[0]
		if strings.HasPrefix(strings.ToLower(first.Mime), "image/") {
			out.Text = "请查看我发来的图片"
		} else {
			out.Text = "请查看我发来的文件：" + first.Name
		}
	}
	if hasVoice && !out.VoiceHasSTT && out.Text == "" && len(out.Attachments) == 0 && !hasVideo {
		out.VoiceNoSTT = true
	}
	return out
}

var typingTicketInflight sync.Map // key: "<gwPtr>:<wsID>:<userID>" -> chan struct{}

func (g *Gateway) getWechatTypingTicket(ctx context.Context, wsID, baseURL, botToken, userID, contextToken string) string {
	if userID == "" {
		return ""
	}
	now := store.NowMs()
	cacheKey := wsID + ":" + userID
	g.mu.Lock()
	g.sweepExpiredLocked(now)
	if tk, ok := g.typingTickets[cacheKey]; ok && tk.ExpiresAtMs > now && tk.Ticket != "" {
		g.mu.Unlock()
		return tk.Ticket
	}
	g.mu.Unlock()

	// Singleflight per (gateway, workspace, user) so concurrent async turns do not stampede getconfig.
	fk := fmt.Sprintf("%p:%s", g, cacheKey)
	done := make(chan struct{})
	if prev, loaded := typingTicketInflight.LoadOrStore(fk, done); loaded {
		select {
		case <-prev.(chan struct{}):
		case <-ctx.Done():
			return ""
		}
		now = store.NowMs()
		g.mu.Lock()
		if tk, ok := g.typingTickets[cacheKey]; ok && tk.ExpiresAtMs > now && tk.Ticket != "" {
			g.mu.Unlock()
			return tk.Ticket
		}
		g.mu.Unlock()
		return ""
	}
	defer func() {
		typingTicketInflight.Delete(fk)
		close(done)
	}()

	payload, _ := json.Marshal(map[string]any{
		"ilink_user_id": userID,
		"context_token": contextToken,
		"base_info":     map[string]any{"channel_version": "2.0.0"},
	})
	resp, err := g.doILinkRequest(8*time.Second, func() (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/ilink/bot/getconfig", bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("AuthorizationType", "ilink_bot_token")
		req.Header.Set("Authorization", "Bearer "+botToken)
		req.Header.Set("iLink-App-Id", "bot")
		req.Header.Set("X-WECHAT-UIN", randomWechatUIN())
		return req, nil
	})
	if err != nil {
		log.Printf("[wechat-ilink] getconfig error ws=%s: %v", wsID, err)
		return ""
	}
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		log.Printf("[wechat-ilink] getconfig HTTP %d ws=%s", resp.StatusCode, wsID)
		return ""
	}
	var parsed struct {
		Ret          int    `json:"ret"`
		TypingTicket string `json:"typing_ticket"`
	}
	if json.Unmarshal(raw, &parsed) != nil || parsed.Ret != 0 || strings.TrimSpace(parsed.TypingTicket) == "" {
		return ""
	}
	ticket := strings.TrimSpace(parsed.TypingTicket)
	g.mu.Lock()
	g.typingTickets[cacheKey] = wechatTypingTicket{Ticket: ticket, ExpiresAtMs: now + wechatTypingTicketTTLMs}
	g.mu.Unlock()
	return ticket
}

func (g *Gateway) sendWechatTyping(ctx context.Context, baseURL, botToken, userID, ticket string, status int) {
	payload, _ := json.Marshal(map[string]any{
		"ilink_user_id": userID,
		"typing_ticket": ticket,
		"status":        status,
		"base_info":     map[string]any{"channel_version": "2.0.0"},
	})
	resp, err := g.doILinkRequest(5*time.Second, func() (*http.Request, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/ilink/bot/sendtyping", bytes.NewReader(payload))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("AuthorizationType", "ilink_bot_token")
		req.Header.Set("Authorization", "Bearer "+botToken)
		req.Header.Set("iLink-App-Id", "bot")
		req.Header.Set("X-WECHAT-UIN", randomWechatUIN())
		return req, nil
	})
	if err != nil {
		log.Printf("[wechat-ilink] sendtyping status=%d err=%v", status, err)
		return
	}
	_ = resp.Body.Close()
}

var wxMultiNLRe = regexp.MustCompile(`\n{3,}`)

func formatWechatMarkdown(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = wxMultiNLRe.ReplaceAllString(s, "\n\n")
	return strings.TrimSpace(s)
}

func isMarkdownTableLine(ln string) bool {
	tr := strings.TrimSpace(ln)
	return strings.HasPrefix(tr, "|") && strings.Contains(tr[1:], "|")
}

func splitMarkdownBlocks(text string) []string {
	lines := strings.Split(text, "\n")
	var blocks []string
	i := 0
	for i < len(lines) {
		for i < len(lines) && strings.TrimSpace(lines[i]) == "" {
			i++
		}
		if i >= len(lines) {
			break
		}
		tr := strings.TrimSpace(lines[i])
		// Fenced code block: keep together until matching closing fence.
		if strings.HasPrefix(tr, "```") || strings.HasPrefix(tr, "~~~") {
			fence := tr[:3]
			start := i
			i++
			for i < len(lines) {
				if strings.HasPrefix(strings.TrimSpace(lines[i]), fence) {
					i++
					break
				}
				i++
			}
			blocks = append(blocks, strings.Join(lines[start:i], "\n"))
			continue
		}
		// Contiguous GFM table block: keep header + separator + rows together.
		if isMarkdownTableLine(lines[i]) {
			start := i
			i++
			for i < len(lines) && isMarkdownTableLine(lines[i]) {
				i++
			}
			blocks = append(blocks, strings.Join(lines[start:i], "\n"))
			continue
		}
		// Normal paragraph (stops before blank line, fence, or table).
		start := i
		i++
		for i < len(lines) {
			nt := strings.TrimSpace(lines[i])
			if nt == "" || strings.HasPrefix(nt, "```") || strings.HasPrefix(nt, "~~~") || isMarkdownTableLine(lines[i]) {
				break
			}
			i++
		}
		blocks = append(blocks, strings.Join(lines[start:i], "\n"))
	}
	return blocks
}

func splitWechatChunks(text string, maxRunes int) []string {
	if maxRunes <= 0 {
		maxRunes = maxWechatChunkRunes
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return nil
	}
	if utf8.RuneCountInString(text) <= maxRunes {
		return []string{text}
	}
	var chunks []string
	var cur strings.Builder
	curRunes := 0
	flush := func() {
		if s := strings.TrimSpace(cur.String()); s != "" {
			chunks = append(chunks, s)
		}
		cur.Reset()
		curRunes = 0
	}
	appendPiece := func(piece, sep string) {
		pr := utf8.RuneCountInString(piece)
		sepR := utf8.RuneCountInString(sep)
		if curRunes == 0 {
			if pr <= maxRunes {
				cur.WriteString(piece)
				curRunes = pr
				return
			}
		} else if curRunes+sepR+pr <= maxRunes {
			cur.WriteString(sep)
			cur.WriteString(piece)
			curRunes += sepR + pr
			return
		} else {
			flush()
			if pr <= maxRunes {
				cur.WriteString(piece)
				curRunes = pr
				return
			}
		}
		runes := []rune(piece)
		for len(runes) > 0 {
			take := min(maxRunes, len(runes))
			if s := strings.TrimSpace(string(runes[:take])); s != "" {
				chunks = append(chunks, s)
			}
			runes = runes[take:]
		}
	}

	for _, blk := range splitMarkdownBlocks(text) {
		blk = strings.TrimSpace(blk)
		if blk == "" {
			continue
		}
		if utf8.RuneCountInString(blk) <= maxRunes {
			appendPiece(blk, "\n\n")
			continue
		}
		flush()
		// Oversized single block: fall back cleanly to line packing / rune slicing.
		for _, ln := range strings.Split(blk, "\n") {
			appendPiece(ln, "\n")
		}
		flush()
	}
	flush()
	return chunks
}

func (g *Gateway) sendWechatMessage(ctx context.Context, baseURL, botToken, toUserID, contextToken, text string) {
	formatted := formatWechatMarkdown(text)
	chunks := splitWechatChunks(formatted, maxWechatChunkRunes)
	if len(chunks) == 0 {
		return
	}
	total := len(chunks)
	for i, chunk := range chunks {
		clientID := "oka-" + uuid.NewString()
		chunkRunes := utf8.RuneCountInString(chunk)
		payload, _ := json.Marshal(map[string]any{
			"msg": map[string]any{
				"from_user_id":  "",
				"to_user_id":    toUserID,
				"client_id":     clientID,
				"context_token": contextToken,
				"message_type":  2,
				"message_state": 2,
				"item_list": []map[string]any{
					{"type": 1, "text_item": map[string]any{"text": chunk}},
				},
			},
			"base_info": map[string]any{"channel_version": "2.0.0"},
		})

		for attempt := 1; attempt <= 2; attempt++ {
			resp, err := g.doILinkRequest(15*time.Second, func() (*http.Request, error) {
				req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/ilink/bot/sendmessage", bytes.NewReader(payload))
				if err != nil {
					return nil, err
				}
				req.Header.Set("Content-Type", "application/json")
				req.Header.Set("AuthorizationType", "ilink_bot_token")
				req.Header.Set("Authorization", "Bearer "+botToken)
				req.Header.Set("iLink-App-Id", "bot")
				req.Header.Set("X-WECHAT-UIN", randomWechatUIN())
				return req, nil
			})
			if err != nil {
				log.Printf("[wechat-ilink] sendmessage chunk=%d/%d attempt=%d client_id=%s runes=%d err=%v", i+1, total, attempt, clientID, chunkRunes, err)
				if attempt == 1 && ctx.Err() == nil {
					select {
					case <-time.After(500 * time.Millisecond):
					case <-ctx.Done():
						return
					}
					continue
				}
				break
			}
			rawResp, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
			_ = resp.Body.Close()
			var sr struct {
				Ret     int    `json:"ret"`
				ErrCode int    `json:"errcode"`
				ErrMsg  string `json:"errmsg"`
			}
			_ = json.Unmarshal(rawResp, &sr)
			log.Printf("[wechat-ilink] sendmessage chunk=%d/%d attempt=%d client_id=%s status=%d ret=%d errcode=%d errmsg=%q runes=%d",
				i+1, total, attempt, clientID, resp.StatusCode, sr.Ret, sr.ErrCode, sr.ErrMsg, chunkRunes)
			if resp.StatusCode >= 500 && attempt == 1 && ctx.Err() == nil {
				select {
				case <-time.After(500 * time.Millisecond):
				case <-ctx.Done():
					return
				}
				continue
			}
			break
		}
	}
}
