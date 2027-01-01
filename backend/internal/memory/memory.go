// Package memory implements durable workspace memory with SHA-256 content
// hashing, 14-day deletion tombstones, CJK bigram + English BM25 search with
// UTF-8 rune-safe snippets, full pre-write/delete snapshots, real transactional
// rollback, and bounded snippet formatting for <system-reminder>.
package memory

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strings"
	"unicode"

	"github.com/google/uuid"
	"github.com/wuonhai/oka/internal/protocol"
)

const TombstoneTTLMs int64 = 14 * 24 * 3600 * 1000

type DocSnapshotEntry struct {
	Path     string `json:"path"`
	Title    string `json:"title"`
	Category string `json:"category"`
	Content  string `json:"content"`
	Revision uint32 `json:"revision"`
}

func ContentHash(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func shortID(prefix string) string {
	s := strings.ReplaceAll(uuid.NewString(), "-", "")
	return prefix + "_" + s[len(s)-10:]
}

func InferCategory(p string) protocol.MemoryDocCategory {
	up := strings.ToUpper(strings.TrimSpace(p))
	switch {
	case strings.HasPrefix(up, "USER"):
		return "user"
	case strings.HasPrefix(up, "RULE"):
		return "rules"
	default:
		return "topic"
	}
}

func snapshotAllTx(tx *sql.Tx, reason string, nowMs int64) (string, int, error) {
	rows, err := tx.Query(`SELECT path, title, category, content, revision FROM memory_docs ORDER BY path ASC`)
	if err != nil {
		return "", 0, err
	}
	var entries []DocSnapshotEntry
	for rows.Next() {
		var e DocSnapshotEntry
		if err := rows.Scan(&e.Path, &e.Title, &e.Category, &e.Content, &e.Revision); err == nil {
			entries = append(entries, e)
		}
	}
	_ = rows.Close()
	if entries == nil {
		entries = []DocSnapshotEntry{}
	}
	snapJSON, _ := json.Marshal(entries)
	id := shortID("msnap")
	_, err = tx.Exec(
		`INSERT INTO memory_snapshots (id, reason, doc_count, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?)`,
		id, reason, len(entries), string(snapJSON), nowMs,
	)
	return id, len(entries), err
}

// WriteDoc atomically snapshots all existing docs, clears any tombstone for path,
// and writes/revises the document inside one transaction.
func WriteDoc(db *sql.DB, p, content string, nowMs int64) (protocol.MemoryDocDetail, error) {
	p = strings.TrimPrefix(strings.TrimSpace(p), "/")
	tx, err := db.Begin()
	if err != nil {
		return protocol.MemoryDocDetail{}, err
	}
	defer func() { _ = tx.Rollback() }()

	if _, _, err := snapshotAllTx(tx, "write "+p, nowMs); err != nil {
		return protocol.MemoryDocDetail{}, err
	}
	var rev uint32
	_ = tx.QueryRow(`SELECT revision FROM memory_docs WHERE path = ?`, p).Scan(&rev)
	rev++
	cat := InferCategory(p)
	if _, err := tx.Exec(
		`INSERT INTO memory_docs (path, title, category, content, revision, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET title=excluded.title, category=excluded.category, content=excluded.content, revision=excluded.revision, updated_at=excluded.updated_at`,
		p, p, string(cat), content, rev, nowMs,
	); err != nil {
		return protocol.MemoryDocDetail{}, err
	}
	_, _ = tx.Exec(`DELETE FROM memory_tombstones WHERE path = ?`, p)
	if err := tx.Commit(); err != nil {
		return protocol.MemoryDocDetail{}, err
	}
	sum := protocol.MemoryDocSummary{
		Path: p, Title: p, Category: cat, Chars: len([]rune(content)), Revision: rev, UpdatedAt: nowMs,
	}
	return protocol.MemoryDocDetail{Summary: sum, Content: content}, nil
}

// DeleteDoc snapshots all existing docs, records a 14-day deletion tombstone, and deletes path.
func DeleteDoc(db *sql.DB, p string, nowMs int64) (bool, error) {
	p = strings.TrimPrefix(strings.TrimSpace(p), "/")
	tx, err := db.Begin()
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	var content string
	if err := tx.QueryRow(`SELECT content FROM memory_docs WHERE path = ?`, p).Scan(&content); err != nil {
		return false, nil
	}
	if _, _, err := snapshotAllTx(tx, "delete "+p, nowMs); err != nil {
		return false, err
	}
	if _, err := tx.Exec(`DELETE FROM memory_docs WHERE path = ?`, p); err != nil {
		return false, err
	}
	_, _ = tx.Exec(
		`INSERT INTO memory_tombstones (path, content_hash, deleted_at, expires_at) VALUES (?, ?, ?, ?)
		 ON CONFLICT(path) DO UPDATE SET content_hash=excluded.content_hash, deleted_at=excluded.deleted_at, expires_at=excluded.expires_at`,
		p, ContentHash(content), nowMs, nowMs+TombstoneTTLMs,
	)
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// IsTombstoned reports whether path has an active 14-day deletion tombstone.
func IsTombstoned(db *sql.DB, p string, nowMs int64) bool {
	var exp int64
	if err := db.QueryRow(`SELECT expires_at FROM memory_tombstones WHERE path = ?`, p).Scan(&exp); err != nil {
		return false
	}
	return exp > nowMs
}

// Rollback replaces memory_docs with the full state stored in snapshotID inside one transaction.
func Rollback(db *sql.DB, snapshotID string, nowMs int64) (int, error) {
	tx, err := db.Begin()
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback() }()

	var raw string
	if err := tx.QueryRow(`SELECT snapshot_json FROM memory_snapshots WHERE id = ?`, snapshotID).Scan(&raw); err != nil {
		return 0, err
	}
	var entries []DocSnapshotEntry
	if err := json.Unmarshal([]byte(raw), &entries); err != nil {
		return 0, err
	}
	if _, _, err := snapshotAllTx(tx, "pre-rollback "+snapshotID, nowMs); err != nil {
		return 0, err
	}
	if _, err := tx.Exec(`DELETE FROM memory_docs`); err != nil {
		return 0, err
	}
	for _, e := range entries {
		if _, err := tx.Exec(
			`INSERT INTO memory_docs (path, title, category, content, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
			e.Path, e.Title, e.Category, e.Content, e.Revision, nowMs,
		); err != nil {
			return 0, err
		}
		_, _ = tx.Exec(`DELETE FROM memory_tombstones WHERE path = ?`, e.Path)
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return len(entries), nil
}

// Tokenize produces lowercase English word tokens plus CJK bigrams (and unigrams for single CJK chars).
func Tokenize(text string) []string {
	var tokens []string
	var word strings.Builder
	var cjkRun []rune

	flushWord := func() {
		if word.Len() > 0 {
			tokens = append(tokens, word.String())
			word.Reset()
		}
	}
	flushCJK := func() {
		n := len(cjkRun)
		if n == 1 {
			tokens = append(tokens, string(cjkRun[0]))
		} else if n > 1 {
			for i := 0; i < n-1; i++ {
				tokens = append(tokens, string(cjkRun[i:i+2]))
			}
		}
		cjkRun = cjkRun[:0]
	}

	for _, r := range strings.ToLower(text) {
		switch {
		case unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul):
			flushWord()
			cjkRun = append(cjkRun, r)
		case unicode.IsLetter(r) || unicode.IsDigit(r):
			flushCJK()
			word.WriteRune(r)
		default:
			flushWord()
			flushCJK()
		}
	}
	flushWord()
	flushCJK()
	return tokens
}

// SearchBM25 executes CJK-bigram + English BM25 search with rune-safe snippets.
func SearchBM25(db *sql.DB, query string, topK int) ([]protocol.MemorySearchHit, error) {
	if topK <= 0 {
		topK = 10
	}
	rows, err := db.Query(`SELECT path, title, content FROM memory_docs`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	type docRec struct {
		path    string
		title   string
		content string
		tf      map[string]int
		length  int
	}
	var docs []docRec
	df := map[string]int{}
	totalLen := 0
	for rows.Next() {
		var p, title, content string
		if rows.Scan(&p, &title, &content) != nil {
			continue
		}
		toks := Tokenize(p + " " + title + " " + content)
		tf := make(map[string]int, len(toks))
		for _, tk := range toks {
			tf[tk]++
		}
		for tk := range tf {
			df[tk]++
		}
		docs = append(docs, docRec{path: p, title: title, content: content, tf: tf, length: len(toks)})
		totalLen += len(toks)
	}
	if len(docs) == 0 {
		return []protocol.MemorySearchHit{}, nil
	}

	qToks := Tokenize(query)
	if len(qToks) == 0 {
		out := make([]protocol.MemorySearchHit, 0, min(topK, len(docs)))
		for i := 0; i < len(docs) && i < topK; i++ {
			out = append(out, protocol.MemorySearchHit{
				Path: docs[i].path, Title: docs[i].title, Snippet: RuneSafeSnippet(docs[i].content, "", 120), Score: 1,
			})
		}
		return out, nil
	}

	nDocs := float64(len(docs))
	avgDL := float64(totalLen) / nDocs
	if avgDL <= 0 {
		avgDL = 1
	}
	const k1 = 1.5
	const b = 0.75

	hits := make([]protocol.MemorySearchHit, 0, min(topK, len(docs)))
	for _, d := range docs {
		var score float64
		for _, qt := range qToks {
			freq := float64(d.tf[qt])
			if freq == 0 {
				continue
			}
			docFreq := float64(df[qt])
			idf := math.Log(1.0 + (nDocs-docFreq+0.5)/(docFreq+0.5))
			denom := freq + k1*(1.0-b+b*(float64(d.length)/avgDL))
			score += idf * (freq * (k1 + 1.0)) / denom
		}
		if score > 0 {
			scaled := uint32(math.Round(score * 1000))
			if scaled == 0 {
				scaled = 1
			}
			hits = append(hits, protocol.MemorySearchHit{
				Path:    d.path,
				Title:   d.title,
				Snippet: RuneSafeSnippet(d.content, query, 120),
				Score:   scaled,
			})
		}
	}
	sort.Slice(hits, func(i, j int) bool {
		if hits[i].Score == hits[j].Score {
			return hits[i].Path < hits[j].Path
		}
		return hits[i].Score > hits[j].Score
	})
	if len(hits) > topK {
		hits = hits[:topK]
	}
	return hits, nil
}

// FormatReminderSnippets returns bounded Top-K memory hints for <system-reminder>.
func FormatReminderSnippets(db *sql.DB, query string, topK, maxRunes int) string {
	if strings.TrimSpace(query) == "" {
		return ""
	}
	hits, err := SearchBM25(db, query, topK)
	if err != nil || len(hits) == 0 {
		return ""
	}
	var sb strings.Builder
	for _, h := range hits {
		line := fmt.Sprintf("- [%s] %s\n", h.Path, h.Snippet)
		if len([]rune(sb.String()))+len([]rune(line)) > maxRunes {
			break
		}
		sb.WriteString(line)
	}
	return strings.TrimSpace(sb.String())
}

// RuneSafeSnippet slices a UTF-8 safe excerpt around query (never panicking on case-folding byte deltas).
func RuneSafeSnippet(text, query string, maxRunes int) string {
	clean := strings.Join(strings.Fields(text), " ")
	runes := []rune(clean)
	if len(runes) <= maxRunes {
		return clean
	}
	start := 0
	qRunes := []rune(strings.ToLower(strings.TrimSpace(query)))
	if len(qRunes) > 0 {
		lowRunes := []rune(strings.ToLower(clean))
		for i := 0; i <= len(lowRunes)-len(qRunes); i++ {
			match := true
			for j := range qRunes {
				if lowRunes[i+j] != qRunes[j] {
					match = false
					break
				}
			}
			if match {
				start = max(0, i-maxRunes/3)
				break
			}
		}
	}
	end := min(len(runes), start+maxRunes)
	if end-start < maxRunes {
		start = max(0, end-maxRunes)
	}
	out := string(runes[start:end])
	if start > 0 {
		out = "…" + out
	}
	if end < len(runes) {
		out += "…"
	}
	return out
}
