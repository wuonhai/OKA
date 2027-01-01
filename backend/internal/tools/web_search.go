package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

const webSearchUserAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

type SearchResult struct {
	Title   string
	URL     string
	Snippet string
}

// WebSearch executes a public web search with zero API keys using a resilient
// fallback chain: DuckDuckGo HTML -> Bing CN HTML -> Wikipedia Search API.
func WebSearch(ctx context.Context, query string, maxResults int, pol protocol.SandboxPolicy) (string, error) {
	if pol.DenyNetwork {
		return "", errors.New("network access denied by sandbox policy")
	}
	q := strings.TrimSpace(query)
	if q == "" {
		return "", errors.New("search query must not be empty")
	}
	if maxResults <= 0 {
		maxResults = 6
	}
	if maxResults > 15 {
		maxResults = 15
	}
	tctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	client := NewSafeHTTPClient(12 * time.Second)

	var results []SearchResult
	var errs []string

	// 1. DuckDuckGo HTML
	if body, err := fetchSearchPage(tctx, client, "https://html.duckduckgo.com/html/?q="+url.QueryEscape(q)); err == nil {
		results = ParseDuckDuckGoHTML(body, maxResults)
	} else {
		errs = append(errs, "duckduckgo: "+err.Error())
	}

	// 2. Bing CN fallback
	if len(results) == 0 && tctx.Err() == nil {
		if body, err := fetchSearchPage(tctx, client, "https://cn.bing.com/search?q="+url.QueryEscape(q)); err == nil {
			results = ParseBingHTML(body, maxResults)
		} else {
			errs = append(errs, "bing: "+err.Error())
		}
	}

	// 3. Wikipedia API fallback (zh then en)
	if len(results) == 0 && tctx.Err() == nil {
		for _, host := range []string{"zh.wikipedia.org", "en.wikipedia.org"} {
			wikiURL := fmt.Sprintf("https://%s/w/api.php?action=query&list=search&srsearch=%s&format=json&srlimit=%d", host, url.QueryEscape(q), maxResults)
			if body, err := fetchSearchPage(tctx, client, wikiURL); err == nil {
				results = ParseWikipediaJSON(host, body, maxResults)
				if len(results) > 0 {
					break
				}
			} else {
				errs = append(errs, host+": "+err.Error())
			}
		}
	}

	if len(results) == 0 {
		if len(errs) > 0 {
			return "", fmt.Errorf("web_search returned no results (%s)", strings.Join(errs, "; "))
		}
		return "未找到相关搜索结果。", nil
	}
	return FormatSearchResults(results), nil
}

func fetchSearchPage(ctx context.Context, client *http.Client, targetURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", webSearchUserAgent)
	req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 512*1024))
	if err != nil {
		return "", err
	}
	return string(b), nil
}

var (
	htmlTagRe       = regexp.MustCompile(`<[^>]+>`)
	wsCollapseRe    = regexp.MustCompile(`\s+`)
	ddgAnchorRe     = regexp.MustCompile(`(?is)<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>(.*?)</a>`)
	ddgSnippetRe    = regexp.MustCompile(`(?is)<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>(.*?)</(?:a|div)>`)
	bingItemRe      = regexp.MustCompile(`(?is)<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>(.*?)</li>`)
	bingHeadingRe   = regexp.MustCompile(`(?is)<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>(.*?)</a>`)
	bingParagraphRe = regexp.MustCompile(`(?is)<p[^>]*>(.*?)</p>`)
)

func ParseDuckDuckGoHTML(raw string, maxResults int) []SearchResult {
	anchors := ddgAnchorRe.FindAllStringSubmatchIndex(raw, -1)
	if len(anchors) == 0 {
		return nil
	}
	var out []SearchResult
	for i, idx := range anchors {
		if maxResults > 0 && len(out) >= maxResults {
			break
		}
		href := decodeDDGURL(html.UnescapeString(raw[idx[2]:idx[3]]))
		title := stripHTMLText(raw[idx[4]:idx[5]])
		if title == "" || href == "" {
			continue
		}
		segEnd := len(raw)
		if i+1 < len(anchors) {
			segEnd = anchors[i+1][0]
		}
		seg := raw[idx[1]:segEnd]
		snip := ""
		if m := ddgSnippetRe.FindStringSubmatch(seg); len(m) >= 2 {
			snip = stripHTMLText(m[1])
		}
		out = append(out, SearchResult{Title: title, URL: href, Snippet: snip})
	}
	return out
}

func ParseBingHTML(raw string, maxResults int) []SearchResult {
	items := bingItemRe.FindAllStringSubmatch(raw, -1)
	if len(items) == 0 {
		return nil
	}
	var out []SearchResult
	for _, it := range items {
		if maxResults > 0 && len(out) >= maxResults {
			break
		}
		chunk := it[1]
		hm := bingHeadingRe.FindStringSubmatch(chunk)
		if len(hm) < 3 {
			continue
		}
		href := strings.TrimSpace(html.UnescapeString(hm[1]))
		title := stripHTMLText(hm[2])
		if title == "" || href == "" {
			continue
		}
		snip := ""
		if pm := bingParagraphRe.FindStringSubmatch(chunk); len(pm) >= 2 {
			snip = stripHTMLText(pm[1])
		}
		out = append(out, SearchResult{Title: title, URL: href, Snippet: snip})
	}
	return out
}

func ParseWikipediaJSON(host, raw string, maxResults int) []SearchResult {
	var parsed struct {
		Query struct {
			Search []struct {
				Title   string `json:"title"`
				Snippet string `json:"snippet"`
			} `json:"search"`
		} `json:"query"`
	}
	if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil
	}
	var out []SearchResult
	for _, item := range parsed.Query.Search {
		if maxResults > 0 && len(out) >= maxResults {
			break
		}
		title := strings.TrimSpace(item.Title)
		if title == "" {
			continue
		}
		wikiURL := fmt.Sprintf("https://%s/wiki/%s", host, url.PathEscape(strings.ReplaceAll(title, " ", "_")))
		out = append(out, SearchResult{
			Title:   title,
			URL:     wikiURL,
			Snippet: stripHTMLText(item.Snippet),
		})
	}
	return out
}

func FormatSearchResults(results []SearchResult) string {
	var sb strings.Builder
	for i, r := range results {
		snip := r.Snippet
		if snip == "" {
			snip = "（无摘要）"
		}
		fmt.Fprintf(&sb, "%d. %s | %s | %s\n", i+1, r.Title, r.URL, snip)
	}
	return strings.TrimSpace(sb.String())
}

func decodeDDGURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if strings.HasPrefix(raw, "//") {
		raw = "https:" + raw
	}
	if u, err := url.Parse(raw); err == nil {
		if target := u.Query().Get("uddg"); target != "" {
			return target
		}
	}
	return raw
}

func stripHTMLText(s string) string {
	s = htmlTagRe.ReplaceAllString(s, " ")
	s = html.UnescapeString(s)
	s = wsCollapseRe.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}
