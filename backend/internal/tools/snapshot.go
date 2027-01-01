package tools

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
)

// CreatePreWriteSnapshot records the pre-edit state of relPath inside
// workspace_snapshots, workspace_snapshot_files, and content-addressed blobs under
// <root>/.oka/snapshots/<sha256>.
func CreatePreWriteSnapshot(db *sql.DB, root, relPath, label string) (string, error) {
	if db == nil {
		return "", nil
	}
	safe, err := ResolveSafePath(root, relPath)
	if err != nil {
		return "", err
	}
	absRoot, _ := filepath.Abs(root)
	cleanRel, _ := filepath.Rel(absRoot, safe)
	cleanRel = filepath.ToSlash(cleanRel)

	existed := 0
	var hash string
	var size int64
	if raw, rerr := os.ReadFile(safe); rerr == nil {
		existed = 1
		size = int64(len(raw))
		sum := sha256.Sum256(raw)
		hash = hex.EncodeToString(sum[:])
		blobDir := filepath.Join(absRoot, ".oka", "snapshots")
		if err := os.MkdirAll(blobDir, 0o755); err != nil {
			return "", err
		}
		blobPath := filepath.Join(blobDir, hash)
		if _, err := os.Stat(blobPath); os.IsNotExist(err) {
			if err := os.WriteFile(blobPath, raw, 0o644); err != nil {
				return "", err
			}
		}
	}

	snapID := "wsnap_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	if strings.TrimSpace(label) == "" {
		label = "写前快照: " + cleanRel
	}
	now := time.Now().UnixMilli()
	tx, err := db.Begin()
	if err != nil {
		return "", err
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.Exec(
		`INSERT INTO workspace_snapshots (id, label, auto_pre_write, files_changed, created_at) VALUES (?, ?, 1, 1, ?)`,
		snapID, label, now,
	); err != nil {
		return "", err
	}
	if _, err := tx.Exec(
		`INSERT INTO workspace_snapshot_files (snapshot_id, rel_path, existed, content_hash, size) VALUES (?, ?, ?, ?, ?)`,
		snapID, cleanRel, existed, hash, size,
	); err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	return snapID, nil
}

// RestoreSnapshot restores all files recorded in workspace_snapshot_files for snapID.
func RestoreSnapshot(db *sql.DB, root, snapID string) (int, error) {
	if db == nil {
		return 0, errors.New("database unavailable")
	}
	var exists string
	if err := db.QueryRow(`SELECT id FROM workspace_snapshots WHERE id = ?`, snapID).Scan(&exists); err != nil {
		return 0, err
	}
	rows, err := db.Query(`SELECT rel_path, existed, content_hash FROM workspace_snapshot_files WHERE snapshot_id = ?`, snapID)
	if err != nil {
		return 0, err
	}
	type entry struct {
		rel     string
		existed int
		hash    string
	}
	var list []entry
	for rows.Next() {
		var e entry
		if rows.Scan(&e.rel, &e.existed, &e.hash) == nil {
			list = append(list, e)
		}
	}
	_ = rows.Close()

	absRoot, _ := filepath.Abs(root)
	restored := 0
	for _, e := range list {
		target, err := ResolveSafePath(absRoot, e.rel)
		if err != nil {
			return restored, err
		}
		if e.existed == 0 {
			_ = os.Remove(target)
			restored++
			continue
		}
		blobPath := filepath.Join(absRoot, ".oka", "snapshots", e.hash)
		raw, err := os.ReadFile(blobPath)
		if err != nil {
			return restored, err
		}
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return restored, err
		}
		if err := os.WriteFile(target, raw, 0o644); err != nil {
			return restored, err
		}
		restored++
	}
	return restored, nil
}
