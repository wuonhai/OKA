package tools

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/wuonhai/oka/internal/protocol"
)

func TestToolsConfinementEditsSearchAndShell(t *testing.T) {
	dir := t.TempDir()

	if _, err := ResolveSafePath(dir, "../../etc/passwd"); err == nil {
		t.Fatal("expected path traversal rejection")
	}
	if _, err := WriteFile(dir, "notes/a.txt", "alpha\nbeta\ngamma\n"); err != nil {
		t.Fatal(err)
	}
	diff, err := ApplyEdits(dir, "notes/a.txt", []EditOp{{Old: "beta", New: "BETA"}, {Old: "gamma", New: "GAMMA"}})
	if err != nil || !strings.Contains(diff, "+BETA") {
		t.Fatalf("unexpected diff: %q err=%v", diff, err)
	}
	hits, err := GrepFiles(dir, "BETA", 10)
	if err != nil || len(hits) != 1 {
		t.Fatalf("unexpected grep hits: %v err=%v", hits, err)
	}
	files, err := FindFiles(dir, ".txt")
	if err != nil || len(files) != 1 {
		t.Fatalf("unexpected find: %v err=%v", files, err)
	}
	if collapsed := collapseCarriageReturns("10%\r50%\r100%\n"); collapsed != "100%\n" {
		t.Fatalf("expected carriage return collapse, got %q", collapsed)
	}
	res, err := RunShellWithPolicy(context.Background(), dir, "echo OKA_SHELL_OK", 10*time.Second, false, protocol.DefaultSandboxPolicy())
	if err != nil || !strings.Contains(res.Output, "OKA_SHELL_OK") || res.ExitCode != 0 {
		t.Fatalf("unexpected shell res: %+v err=%v", res, err)
	}
	if err := ValidatePublicURL("http://127.0.0.1:7788/health"); err == nil {
		t.Fatal("expected SSRF loopback block")
	}
	if lbl := ShortToolLabel("shell"); strings.Contains(lbl, "call_") {
		t.Fatalf("label leaked call id: %q", lbl)
	}
	if DefaultShellTimeout != 45*time.Second {
		t.Fatalf("expected 45s DefaultShellTimeout, got %s", DefaultShellTimeout)
	}
}

func TestWebSearchParsingAndDenyNetwork(t *testing.T) {
	if _, err := WebSearch(context.Background(), "golang", 3, protocol.SandboxPolicy{DenyNetwork: true}); err == nil {
		t.Fatal("expected DenyNetwork error")
	}

	ddgSample := `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fgo.dev%2F">The Go <b>Programming</b> Language</a><a class="result__snippet">Go is an open source language.</a></div>`
	ddg := ParseDuckDuckGoHTML(ddgSample, 5)
	if len(ddg) != 1 || ddg[0].URL != "https://go.dev/" || !strings.Contains(ddg[0].Title, "Programming") {
		t.Fatalf("unexpected ddg parse: %+v", ddg)
	}
	formatted := FormatSearchResults(ddg)
	if !strings.HasPrefix(formatted, "1. ") || !strings.Contains(formatted, "| https://go.dev/ |") {
		t.Fatalf("unexpected formatted search output: %q", formatted)
	}

	bingSample := `<li class="b_algo"><h2><a href="https://example.com/a">Example Title</a></h2><p>Example <b>snippet</b> here.</p></li>`
	bing := ParseBingHTML(bingSample, 5)
	if len(bing) != 1 || bing[0].URL != "https://example.com/a" || !strings.Contains(bing[0].Snippet, "snippet") {
		t.Fatalf("unexpected bing parse: %+v", bing)
	}

	wikiSample := `{"query":{"search":[{"title":"Go language","snippet":"Go is a <span>compiled</span> language."}]}}`
	wiki := ParseWikipediaJSON("en.wikipedia.org", wikiSample, 5)
	if len(wiki) != 1 || !strings.Contains(wiki[0].URL, "en.wikipedia.org/wiki/Go_language") {
		t.Fatalf("unexpected wiki parse: %+v", wiki)
	}
}

func TestCleanFetchedContentStripsHTMLAndTruncates(t *testing.T) {
	rawHTML := `<!DOCTYPE html><html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Go 1.27</h1>   <p>Fast &amp;   simple.</p></body></html>`
	got := CleanFetchedContent("text/html; charset=utf-8", rawHTML, MaxFetchRunes)
	if strings.Contains(got, "<") || strings.Contains(got, "alert(1)") || strings.Contains(got, "color:red") {
		t.Fatalf("HTML not stripped cleanly: %q", got)
	}
	if got != "Go 1.27 Fast & simple." {
		t.Fatalf("unexpected cleaned HTML: %q", got)
	}

	// Sniff HTML even without text/html Content-Type
	gotSniff := CleanFetchedContent("", "<html><body><p>Hi</p></body></html>", MaxFetchRunes)
	if gotSniff != "Hi" {
		t.Fatalf("expected sniffed HTML strip, got %q", gotSniff)
	}

	// Truncate strictly at 12,000 UTF-8 runes (CJK safe)
	longText := strings.Repeat("中", 13000)
	trunc := CleanFetchedContent("text/plain", longText, MaxFetchRunes)
	if !strings.HasSuffix(trunc, "\n...[truncated]") {
		t.Fatalf("expected truncation suffix")
	}
	prefix := strings.TrimSuffix(trunc, "\n...[truncated]")
	if len([]rune(prefix)) != MaxFetchRunes {
		t.Fatalf("expected %d runes before suffix, got %d", MaxFetchRunes, len([]rune(prefix)))
	}
}
