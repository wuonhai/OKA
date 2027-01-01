package channels

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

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
		if workerBase == "" {
			workerBase = baseURL
		} else if g.HTTPClient == nil {
			if err := tools.ValidatePublicURL(workerBase); err != nil {
				workerBase = baseURL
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
		defer func() {
			cancel()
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
				select {
				case <-time.After(3 * time.Second):
				case <-wctx.Done():
					return
				}
				continue
			}
			var upd struct {
				GetUpdatesBuf string `json:"get_updates_buf"`
				Msgs          []struct {
					FromUserID   string `json:"from_user_id"`
					ContextToken string `json:"context_token"`
					ItemList     []struct {
						Type     int `json:"type"`
						TextItem *struct {
							Text string `json:"text"`
						} `json:"text_item"`
					} `json:"item_list"`
				} `json:"msgs"`
			}
			if json.Unmarshal(body, &upd) != nil {
				continue
			}
			if upd.GetUpdatesBuf != "" {
				cursor = upd.GetUpdatesBuf
			}
			for _, m := range upd.Msgs {
				var parts []string
				for _, it := range m.ItemList {
					if it.TextItem != nil && strings.TrimSpace(it.TextItem.Text) != "" {
						parts = append(parts, strings.TrimSpace(it.TextItem.Text))
					}
				}
				text := strings.Join(parts, "\n")
				if text == "" || g.WaitInbound == nil {
					continue
				}
				tn, rel, aerr := g.acquireTenant(wsID)
				if aerr != nil {
					continue
				}
				res, err := g.WaitInbound(wctx, tn, accountID, "wechat", text)
				rel()
				reply := res.ReplyText
				if err != nil {
					reply = "处理失败：" + err.Error()
				}
				if strings.TrimSpace(reply) != "" {
					g.sendWechatMessage(wctx, baseURL, botToken, m.FromUserID, m.ContextToken, reply)
				}
			}
		}
	}()
}

func (g *Gateway) sendWechatMessage(ctx context.Context, baseURL, botToken, toUserID, contextToken, text string) {
	payload, _ := json.Marshal(map[string]any{
		"msg": map[string]any{
			"to_user_id":    toUserID,
			"context_token": contextToken,
			"message_type":  2,
			"message_state": 2,
			"item_list": []map[string]any{
				{"type": 1, "text_item": map[string]any{"text": text}},
			},
		},
		"base_info": map[string]any{"channel_version": "2.0.0"},
	})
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
	if err == nil {
		_ = resp.Body.Close()
	}
}
