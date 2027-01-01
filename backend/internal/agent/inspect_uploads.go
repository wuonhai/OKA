package agent

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"

	"github.com/wuonhai/oka/internal/store"
	"github.com/wuonhai/oka/internal/tools"
)

// A single bounded read-only operation. No shell, arbitrary paths, nested
// actions, network or persisted script state. Partial errors are per source.
func inspectUploads(ctx context.Context, t *store.Tenant, raw string) (string, error) {
	var q struct {
		IDs   []string `json:"upload_ids"`
		Query string   `json:"query"`
	}
	d := json.NewDecoder(strings.NewReader(raw))
	d.DisallowUnknownFields()
	if err := d.Decode(&q); err != nil || len(q.IDs) < 2 || len(q.IDs) > 8 || len(q.Query) > 512 {
		return "", errors.New("expected 2–8 upload IDs and an optional short query")
	}
	type result struct {
		ID      string `json:"id"`
		Excerpt string `json:"excerpt,omitempty"`
		Error   string `json:"error,omitempty"`
	}
	rows := make([]result, 0, len(q.IDs))
	seen := make(map[string]bool)
	for _, id := range q.IDs {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		if id == "" || len(id) > 128 || id == "." || id == ".." || filepath.Base(id) != id || strings.ContainsAny(id, `/\:`) || seen[id] {
			return "", errors.New("provide unique upload IDs, not file paths")
		}
		seen[id] = true
		r := result{ID: id}
		var name string
		if err := t.Reader().QueryRowContext(ctx, "SELECT name FROM uploads WHERE id=?", id).Scan(&name); err != nil || tools.IsSensitivePath(name) {
			r.Error = "文件不可用"
		} else if text, err := inspectDocument(t, id, q.Query, 0, 0, 3); err != nil {
			r.Error = "无法读取，需单独检查原件"
		} else {
			r.Excerpt = truncateRunes(text, 420)
		}
		rows = append(rows, r)
	}
	b, err := json.Marshal(rows)
	return string(b), err
}
