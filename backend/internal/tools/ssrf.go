package tools

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var blockedCIDRs []*net.IPNet

func init() {
	for _, s := range []string{
		"0.0.0.0/8",
		"10.0.0.0/8",
		"100.64.0.0/10", // CGNAT incl. Aliyun metadata 100.100.100.200
		"127.0.0.0/8",
		"169.254.0.0/16",
		"172.16.0.0/12",
		"192.168.0.0/16",
		"198.18.0.0/15",
		"224.0.0.0/4",
		"240.0.0.0/4",
		"::/128",
		"::1/128",
		"fc00::/7",
		"fe80::/10",
		"ff00::/8",
	} {
		_, n, err := net.ParseCIDR(s)
		if err == nil {
			blockedCIDRs = append(blockedCIDRs, n)
		}
	}
}

// IsBlockedIP reports whether ip belongs to loopback, private RFC1918,
// link-local, multicast, unspecified, IPv4-mapped IPv6 private, or CGNAT
// (100.64.0.0/10, including cloud metadata 100.100.100.200).
func IsBlockedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if ip4 := ip.To4(); ip4 != nil {
		ip = ip4
	}
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsMulticast() || ip.IsUnspecified() {
		return true
	}
	for _, n := range blockedCIDRs {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

func isBlockedHostName(host string) bool {
	lc := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return lc == "" ||
		lc == "localhost" ||
		strings.HasSuffix(lc, ".localhost") ||
		strings.HasSuffix(lc, ".local") ||
		lc == "metadata.google.internal" ||
		lc == "metadata.goog"
}

// ValidatePublicURL blocks non-HTTP(S) schemes, private hostnames, and literal
// private/loopback/link-local/CGNAT/IPv4-mapped-IPv6 addresses.
func ValidatePublicURL(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return fmt.Errorf("invalid URL scheme")
	}
	host := u.Hostname()
	if host == "" {
		return fmt.Errorf("empty URL host")
	}
	if isBlockedHostName(host) {
		return fmt.Errorf("blocked private host %q", host)
	}
	if ip := net.ParseIP(host); ip != nil && IsBlockedIP(ip) {
		return fmt.Errorf("blocked private IP %q", host)
	}
	return nil
}

// NewSafeHTTPClient returns an http.Client hardened against SSRF and DNS
// rebinding: resolves DNS once inside DialContext, verifies every returned IP,
// dials the validated IP directly, enforces <=3 redirects with re-validation,
// and strips credentials on cross-origin redirects.
func NewSafeHTTPClient(timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	dialer := &net.Dialer{Timeout: 8 * time.Second, KeepAlive: 30 * time.Second}
	tr := &http.Transport{
		Proxy:                 nil, // never route through ambient HTTP_PROXY to bypass SSRF checks
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: timeout,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       30 * time.Second,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
			}
			if isBlockedHostName(host) {
				return nil, fmt.Errorf("SSRF blocked private host %q", host)
			}
			if ip := net.ParseIP(host); ip != nil {
				if IsBlockedIP(ip) {
					return nil, fmt.Errorf("SSRF blocked private IP %q", host)
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("DNS lookup returned no addresses for %q", host)
			}
			for _, ipAddr := range ips {
				if IsBlockedIP(ipAddr.IP) {
					return nil, fmt.Errorf("SSRF blocked resolved private IP %s for host %q", ipAddr.IP.String(), host)
				}
			}
			var lastErr error
			for _, ipAddr := range ips {
				target := net.JoinHostPort(ipAddr.IP.String(), port)
				conn, derr := dialer.DialContext(ctx, network, target)
				if derr == nil {
					return conn, nil
				}
				lastErr = derr
			}
			return nil, lastErr
		},
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 3 {
				return errors.New("SSRF guard: too many redirects (max 3)")
			}
			if err := ValidatePublicURL(req.URL.String()); err != nil {
				return fmt.Errorf("SSRF redirect blocked: %w", err)
			}
			if len(via) > 0 {
				orig := via[0].URL
				if !strings.EqualFold(req.URL.Scheme, orig.Scheme) || !strings.EqualFold(req.URL.Host, orig.Host) {
					req.Header.Del("Authorization")
					req.Header.Del("Cookie")
					req.Header.Del("Proxy-Authorization")
					req.Header.Del("X-API-Key")
				}
			}
			return nil
		},
	}
}
